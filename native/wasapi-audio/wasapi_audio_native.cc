#include <node_api.h>
#ifdef _WIN32
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <functiondiscoverykeys_devpkey.h>
#include <wrl/client.h>
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <memory>
#include <string>

using Microsoft::WRL::ComPtr;
namespace {
constexpr UINT32 kRate = 16000;

napi_value Fail(napi_env env, const char* code) {
  napi_throw_error(env, code, code);
  return nullptr;
}
const char* AudioError(HRESULT hr, const char* otherwise) {
  if (hr == E_ACCESSDENIED) return "AUDIO_PERMISSION_DENIED";
  if (hr == AUDCLNT_E_DEVICE_IN_USE || hr == AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED)
    return "AUDIO_DEVICE_BUSY";
  if (hr == AUDCLNT_E_DEVICE_INVALIDATED || hr == AUDCLNT_E_RESOURCES_INVALIDATED)
    return "AUDIO_DEVICE_DISCONNECTED";
  return otherwise;
}
napi_value Bool(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}
napi_value String(napi_env env, const wchar_t* value) {
  napi_value result;
  napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(value), NAPI_AUTO_LENGTH, &result);
  return result;
}
void Set(napi_env env, napi_value item, const char* key, napi_value value) {
  napi_set_named_property(env, item, key, value);
}
bool ReadStringValue(napi_env env, napi_value value, std::wstring& result) {
  size_t size = 0;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &size) != napi_ok ||
      size == 0 || size > 2048) return false;
  result.resize(size + 1);
  napi_get_value_string_utf16(env, value, reinterpret_cast<char16_t*>(result.data()), size + 1, &size);
  result.resize(size);
  return result.find(wchar_t{0}) == std::wstring::npos;
}
bool ReadString(napi_env env, napi_value object, const char* key, std::wstring& result) {
  napi_value value;
  if (napi_get_named_property(env, object, key, &value) != napi_ok) return false;
  return ReadStringValue(env, value, result);
}
std::wstring DeviceId(IMMDevice* device) {
  LPWSTR raw = nullptr;
  if (!device || FAILED(device->GetId(&raw)) || !raw) return {};
  const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> owned(raw, CoTaskMemFree);
  return owned.get();
}
std::wstring DefaultId(IMMDeviceEnumerator* enumerator, EDataFlow flow, ERole role) {
  ComPtr<IMMDevice> device;
  enumerator->GetDefaultAudioEndpoint(flow, role, &device);
  return DeviceId(device.Get());
}

class Notifications final : public IMMNotificationClient {
 public:
  explicit Notifications(std::wstring watched = {}) : watched_(std::move(watched)) {}
  std::atomic<bool> changed{false};
  std::atomic<bool> lost{false};
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** object) override {
    if (!object) return E_POINTER;
    *object = nullptr;
    if (id != __uuidof(IUnknown) && id != __uuidof(IMMNotificationClient)) return E_NOINTERFACE;
    *object = static_cast<IMMNotificationClient*>(this);
    AddRef();
    return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG count = --refs_;
    if (!count) delete this;
    return count;
  }
  HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return Changed(); }
  HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR id) override { return Invalidated(id); }
  HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR id, DWORD state) override {
    return state == DEVICE_STATE_ACTIVE ? Changed() : Invalidated(id);
  }
  HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow, ERole, LPCWSTR) override { return Changed(); }
  HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return Changed(); }
 private:
  HRESULT Changed() {
    changed = true;
    return S_OK;
  }
  HRESULT Invalidated(LPCWSTR id) {
    if (id && watched_ == id) lost = true;
    return Changed();
  }
  const std::wstring watched_;
  std::atomic<ULONG> refs_{1};
};

struct CaptureSlot {
  bool watchingCapture = false;
  bool running = false;
  ComPtr<Notifications> captureWatch;
  ComPtr<IAudioClient> client;
  ComPtr<IAudioCaptureClient> capture;

  void Stop(IMMDeviceEnumerator* enumerator) {
    if (running && client) client->Stop();
    running = false;
    capture.Reset();
    client.Reset();
    if (watchingCapture && enumerator && captureWatch) {
      enumerator->UnregisterEndpointNotificationCallback(captureWatch.Get());
    }
    watchingCapture = false;
    captureWatch.Reset();
  }
};

struct State {
  bool uninitialize = false;
  bool watchingCatalog = false;
  ComPtr<IMMDeviceEnumerator> enumerator;
  ComPtr<Notifications> catalog;
  CaptureSlot loopback;
  CaptureSlot mic;

  HRESULT Connect() {
    if (enumerator) return S_OK;
    const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(com) && com != RPC_E_CHANGED_MODE) return com;
    uninitialize = SUCCEEDED(com);
    const HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(&enumerator));
    if (FAILED(hr) && uninitialize) {
      CoUninitialize();
      uninitialize = false;
    }
    return hr;
  }
  CaptureSlot* SlotForKind(const std::wstring& kind) {
    if (kind == L"loopback") return &loopback;
    if (kind == L"mic") return &mic;
    return nullptr;
  }
  void Stop(const std::wstring& kind = {}) {
    if (kind.empty()) {
      loopback.Stop(enumerator.Get());
      mic.Stop(enumerator.Get());
      return;
    }
    if (auto* slot = SlotForKind(kind)) slot->Stop(enumerator.Get());
  }
  ~State() {
    Stop();
    if (watchingCatalog && enumerator) enumerator->UnregisterEndpointNotificationCallback(catalog.Get());
    catalog.Reset();
    enumerator.Reset();
    if (uninitialize) CoUninitialize();
  }
};

State& GetState(napi_env env) {
  void* value = nullptr;
  napi_get_instance_data(env, &value);
  return *static_cast<State*>(value);
}

napi_value Enumerate(napi_env env, napi_callback_info) {
  auto& state = GetState(env);
  if (FAILED(state.Connect())) return Fail(env, "AUDIO_NATIVE_UNAVAILABLE");
  if (!state.watchingCatalog) {
    state.catalog.Attach(new Notifications());
    if (FAILED(state.enumerator->RegisterEndpointNotificationCallback(state.catalog.Get())))
      return Fail(env, "AUDIO_NATIVE_UNAVAILABLE");
    state.watchingCatalog = true;
  }
  napi_value result;
  napi_create_array(env, &result);
  uint32_t index = 0;
  for (const auto flow : {eRender, eCapture}) {
    ComPtr<IMMDeviceCollection> devices;
    auto* enumerator = state.enumerator.Get();
    if (FAILED(enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &devices)))
      return Fail(env, "AUDIO_ENUMERATION_FAILED");
    const auto defaultId = DefaultId(enumerator, flow, eConsole);
    const auto communicationsId = DefaultId(enumerator, flow, eCommunications);
    UINT count = 0;
    if (FAILED(devices->GetCount(&count))) return Fail(env, "AUDIO_ENUMERATION_FAILED");
    for (UINT i = 0; i < count; ++i) {
      ComPtr<IMMDevice> device;
      if (FAILED(devices->Item(i, &device))) continue;
      const auto id = DeviceId(device.Get());
      if (id.empty()) continue;
      ComPtr<IPropertyStore> properties;
      PROPVARIANT label;
      PropVariantInit(&label);
      if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, &properties)))
        properties->GetValue(PKEY_Device_FriendlyName, &label);
      napi_value item;
      napi_create_object(env, &item);
      Set(env, item, "endpointId", String(env, id.c_str()));
      Set(env, item, "label", String(env, label.vt == VT_LPWSTR && label.pwszVal ? label.pwszVal : L""));
      PropVariantClear(&label);
      Set(env, item, "kind", String(env, flow == eRender ? L"loopback" : L"mic"));
      Set(env, item, "isDefault", Bool(env, id == defaultId));
      Set(env, item, "isCommunicationsDefault", Bool(env, id == communicationsId));
      napi_set_element(env, result, index++, item);
    }
  }
  return result;
}

napi_value TakeDeviceChange(napi_env env, napi_callback_info) {
  const auto& catalog = GetState(env).catalog;
  return Bool(env, catalog && catalog->changed.exchange(false));
}

bool IsMissingOptionalArg(napi_env env, napi_value value) {
  napi_valuetype type = napi_undefined;
  return napi_typeof(env, value, &type) != napi_ok || type == napi_undefined || type == napi_null;
}

napi_value StartCapture(napi_env env, napi_callback_info info) {
  auto& state = GetState(env);
  size_t count = 1;
  napi_value target;
  napi_get_cb_info(env, info, &count, &target, nullptr, nullptr);
  std::wstring mode, kind, exactId;
  if (count != 1 || !ReadString(env, target, "mode", mode)) return Fail(env, "AUDIO_TARGET_INVALID");
  if (mode == L"process-loopback") return Fail(env, "AUDIO_TARGET_UNSUPPORTED");
  if (!ReadString(env, target, "kind", kind) || (kind != L"loopback" && kind != L"mic") ||
      (mode != L"default-endpoint" && mode != L"endpoint") ||
      (mode == L"endpoint" && !ReadString(env, target, "endpointId", exactId)))
    return Fail(env, "AUDIO_TARGET_INVALID");
  auto* slot = state.SlotForKind(kind);
  if (!slot) return Fail(env, "AUDIO_TARGET_INVALID");
  if (slot->running) return Fail(env, "AUDIO_DEVICE_BUSY");
  if (FAILED(state.Connect())) return Fail(env, "AUDIO_NATIVE_UNAVAILABLE");
  const auto flow = kind == L"loopback" ? eRender : eCapture;
  ComPtr<IMMDevice> device;
  HRESULT hr = mode == L"endpoint"
      ? state.enumerator->GetDevice(exactId.c_str(), &device)
      : state.enumerator->GetDefaultAudioEndpoint(flow, eConsole, &device);
  if (FAILED(hr)) return Fail(env, AudioError(hr, "AUDIO_DEVICE_NOT_FOUND"));
  DWORD deviceState = 0;
  EDataFlow actualFlow;
  ComPtr<IMMEndpoint> endpoint;
  const auto id = DeviceId(device.Get());
  if (id.empty() || (mode == L"endpoint" && exactId != id) ||
      FAILED(device.As(&endpoint)) || FAILED(endpoint->GetDataFlow(&actualFlow)) || actualFlow != flow ||
      FAILED(device->GetState(&deviceState)) || deviceState != DEVICE_STATE_ACTIVE)
    return Fail(env, "AUDIO_DEVICE_NOT_FOUND");

  slot->captureWatch.Attach(new Notifications(id));
  hr = state.enumerator->RegisterEndpointNotificationCallback(slot->captureWatch.Get());
  if (SUCCEEDED(hr)) {
    slot->watchingCapture = true;
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr,
        reinterpret_cast<void**>(slot->client.GetAddressOf()));
  }
  if (SUCCEEDED(hr)) {
    // Shared mode uses the system channel mixer and sample-rate converter.
    WAVEFORMATEX format{WAVE_FORMAT_PCM, 1, kRate, kRate * 2, 2, 16, 0};
    DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    if (flow == eRender) flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
    hr = slot->client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2000000, 0, &format, nullptr);
  }
  if (SUCCEEDED(hr)) hr = slot->client->GetService(IID_PPV_ARGS(&slot->capture));
  if (SUCCEEDED(hr)) hr = slot->client->Start();
  slot->running = SUCCEEDED(hr);
  if (FAILED(hr) || slot->captureWatch->lost) {
    const char* code = slot->captureWatch->lost ? "AUDIO_DEVICE_DISCONNECTED" : AudioError(hr, "AUDIO_CAPTURE_FAILED");
    slot->Stop(state.enumerator.Get());
    return Fail(env, code);
  }
  return String(env, id.c_str());
}

napi_value ReadCapture(napi_env env, napi_callback_info info) {
  auto& state = GetState(env);
  size_t argCount = 1;
  napi_value arg = nullptr;
  napi_get_cb_info(env, info, &argCount, &arg, nullptr, nullptr);
  CaptureSlot* slot = nullptr;
  if (argCount == 0 || IsMissingOptionalArg(env, arg)) {
    if (state.loopback.running && state.mic.running) return Fail(env, "AUDIO_TARGET_INVALID");
    if (state.loopback.running) slot = &state.loopback;
    else if (state.mic.running) slot = &state.mic;
    else return Fail(env, "AUDIO_CAPTURE_FAILED");
  } else {
    std::wstring kind;
    if (!ReadStringValue(env, arg, kind)) return Fail(env, "AUDIO_TARGET_INVALID");
    slot = state.SlotForKind(kind);
    if (!slot) return Fail(env, "AUDIO_TARGET_INVALID");
    if (!slot->running) return Fail(env, "AUDIO_CAPTURE_FAILED");
  }
  if (slot->captureWatch && slot->captureWatch->lost) {
    slot->Stop(state.enumerator.Get());
    return Fail(env, "AUDIO_DEVICE_DISCONNECTED");
  }
  // Bound each drain. The same utility thread pairs GetBuffer and ReleaseBuffer.
  UINT32 size = 0;
  HRESULT hr = slot->capture->GetNextPacketSize(&size);
  float samples[kRate];
  UINT32 count = 0;
  while (SUCCEEDED(hr) && size && size <= kRate - count) {
    BYTE* data = nullptr;
    DWORD flags = 0;
    UINT32 frames = 0;
    hr = slot->capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
    if (hr == AUDCLNT_S_BUFFER_EMPTY || FAILED(hr)) break;
    const bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) || !data;
    const auto decoded = reinterpret_cast<const int16_t*>(data);
    for (UINT32 i = 0; i < std::min(frames, kRate - count); ++i)
      samples[count + i] = silent ? 0.0f : decoded[i] / 32768.0f;
    count += std::min(frames, kRate - count);
    hr = slot->capture->ReleaseBuffer(frames);
    if (SUCCEEDED(hr)) hr = slot->capture->GetNextPacketSize(&size);
  }
  if (FAILED(hr) || size > kRate) {
    slot->Stop(state.enumerator.Get());
    return Fail(env, AudioError(hr, "AUDIO_CAPTURE_FAILED"));
  }
  napi_value buffer, result;
  void* data = nullptr;
  napi_create_arraybuffer(env, count * sizeof(float), &data, &buffer);
  if (count) std::copy_n(samples, count, static_cast<float*>(data));
  napi_create_typedarray(env, napi_float32_array, count, buffer, 0, &result);
  return result;
}
napi_value StopCapture(napi_env env, napi_callback_info info) {
  auto& state = GetState(env);
  size_t argCount = 1;
  napi_value arg = nullptr;
  napi_get_cb_info(env, info, &argCount, &arg, nullptr, nullptr);
  if (argCount == 0 || IsMissingOptionalArg(env, arg)) {
    state.Stop();
    return Bool(env, true);
  }
  std::wstring kind;
  if (!ReadStringValue(env, arg, kind) || !state.SlotForKind(kind)) {
    return Fail(env, "AUDIO_TARGET_INVALID");
  }
  state.Stop(kind);
  return Bool(env, true);
}
}  // namespace
#endif

NAPI_MODULE_INIT() {
#ifdef _WIN32
  napi_set_instance_data(env, new State(), [](napi_env, void* data, void*) {
    delete static_cast<State*>(data);
  }, nullptr);
  const napi_property_descriptor methods[] = {
    {"enumerateDevices", nullptr, Enumerate, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"takeDeviceChange", nullptr, TakeDeviceChange, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"startCapture", nullptr, StartCapture, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"readCapture", nullptr, ReadCapture, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"stopCapture", nullptr, StopCapture, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  Set(env, exports, "supportsProcessLoopback", Bool(env, false));
#endif
  return exports;
}
