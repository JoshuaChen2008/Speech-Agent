#include <node_api.h>

#include <windows.h>
#include <commctrl.h>

#include <cstdint>
#include <cstring>
#include <cwchar>
#include <exception>
#include <mutex>
#include <unordered_map>
#include <unordered_set>

namespace {

constexpr uint64_t kBindingMagic = 0x43415054554E4954ULL;

struct Binding {
  uint64_t magic = kBindingMagic;
  HWND hwnd = nullptr;
  UINT_PTR subclass_id = 0;
  bool correct = true;
  bool attached = false;
  uint32_t mouse_activate_count = 0;
  uint32_t client_left_down_count = 0;
  uint32_t swallowed_count = 0;
  uint32_t corrected_count = 0;
  int32_t last_result = 0;
};

std::mutex bindings_mutex;
std::unordered_map<HWND, Binding*> bindings;
std::unordered_set<Binding*> live_bindings;

bool get_external(napi_env env, napi_value value, Binding** out) {
  if (out == nullptr) return false;
  *out = nullptr;
  void* data = nullptr;
  if (napi_get_value_external(env, value, &data) != napi_ok || data == nullptr) return false;
  auto* candidate = static_cast<Binding*>(data);
  std::lock_guard<std::mutex> lock(bindings_mutex);
  if (live_bindings.find(candidate) == live_bindings.end() || candidate->magic != kBindingMagic) {
    return false;
  }
  *out = candidate;
  return true;
}

LRESULT CALLBACK CaptionSubclassProc(HWND hwnd, UINT message, WPARAM w_param,
                                     LPARAM l_param, UINT_PTR subclass_id,
                                     DWORD_PTR ref_data) {
  auto* binding = reinterpret_cast<Binding*>(ref_data);
  if (message == WM_NCDESTROY && binding != nullptr) {
    RemoveWindowSubclass(hwnd, CaptionSubclassProc, subclass_id);
    {
      std::lock_guard<std::mutex> lock(bindings_mutex);
      auto found = bindings.find(hwnd);
      if (found != bindings.end() && found->second == binding) bindings.erase(found);
      binding->attached = false;
    }
    return DefSubclassProc(hwnd, message, w_param, l_param);
  }

  LRESULT result = DefSubclassProc(hwnd, message, w_param, l_param);

  if (binding != nullptr && message == WM_MOUSEACTIVATE) {
    binding->mouse_activate_count += 1;
    binding->last_result = static_cast<int32_t>(result);
    const bool client_left_down = LOWORD(l_param) == HTCLIENT &&
      HIWORD(l_param) == WM_LBUTTONDOWN;
    if (client_left_down) binding->client_left_down_count += 1;
    if (result == MA_NOACTIVATEANDEAT) binding->swallowed_count += 1;
    if (binding->correct && client_left_down && result == MA_NOACTIVATEANDEAT) {
      binding->corrected_count += 1;
      result = MA_NOACTIVATE;
    }
  }

  return result;
}

void finalize_binding(napi_env /*env*/, void* data, void* /*hint*/) {
  auto* binding = static_cast<Binding*>(data);
  if (binding == nullptr) return;
  bool attached = false;
  {
    std::lock_guard<std::mutex> lock(bindings_mutex);
    attached = binding->attached;
    binding->attached = false;
    binding->magic = 0;
    live_bindings.erase(binding);
    auto found = bindings.find(binding->hwnd);
    if (found != bindings.end() && found->second == binding) bindings.erase(found);
  }
  if (attached && binding->hwnd != nullptr) {
    RemoveWindowSubclass(binding->hwnd, CaptionSubclassProc, binding->subclass_id);
  }
  delete binding;
}

napi_value make_error(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}

bool read_hwnd(napi_env env, napi_value value, HWND* out) {
  bool is_buffer = false;
  if (napi_is_buffer(env, value, &is_buffer) != napi_ok || !is_buffer) return false;
  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &data, &length) != napi_ok ||
      data == nullptr || length != sizeof(HWND)) return false;
  uintptr_t raw = 0;
  std::memcpy(&raw, data, sizeof(raw));
  *out = reinterpret_cast<HWND>(raw);
  return *out != nullptr;
}

// The two overlay HWNDs belong to Electron's per-monitor DPI aware UI thread.
constexpr UINT_PTR kGestureSubclass = 1;
constexpr UINT kTranslationFlags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;

struct OverlayGesture {
  HWND source = nullptr;
  HWND companion = nullptr;
  POINT origin = {};
  POINT last = {};
  RECT source_start = {};
  RECT companion_start = {};
  POINT dock_offset_dip = {};
  UINT source_dpi = 0;
  UINT companion_dpi = 0;
  bool cancelled = false;
  bool dpi_changed = false;
};

thread_local OverlayGesture gesture;

LRESULT CALLBACK GestureSubclassProc(HWND hwnd, UINT message, WPARAM w_param,
                                      LPARAM l_param, UINT_PTR id, DWORD_PTR) {
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, GestureSubclassProc, id);
    if (gesture.source == hwnd) gesture.source = nullptr;
    if (gesture.companion == hwnd) gesture.companion = nullptr;
    gesture.cancelled = true;
  } else if (message == WM_CANCELMODE || message == WM_CAPTURECHANGED) {
    gesture.cancelled = true;
  } else if (message == WM_DPICHANGED) {
    gesture.dpi_changed = true;
  }
  return DefSubclassProc(hwnd, message, w_param, l_param);
}

void clear_gesture() {
  if (gesture.source) RemoveWindowSubclass(gesture.source, GestureSubclassProc, kGestureSubclass);
  if (gesture.companion) RemoveWindowSubclass(gesture.companion, GestureSubclassProc, kGestureSubclass);
  gesture = {};
}

bool read_overlay_hwnd(napi_env env, napi_value value, HWND* out) {
  DWORD pid = 0;
  return read_hwnd(env, value, out) &&
    GetWindowThreadProcessId(*out, &pid) == GetCurrentThreadId() &&
    pid == GetCurrentProcessId() && GetAncestor(*out, GA_ROOT) == *out;
}

bool gesture_active() {
  return gesture.source && !gesture.cancelled &&
    IsWindowVisible(gesture.source) && !IsIconic(gesture.source) &&
    (!gesture.companion || (IsWindowVisible(gesture.companion) && !IsIconic(gesture.companion))) &&
    (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;
}

napi_value boolean_result(napi_env env, bool value) {
  napi_value result = nullptr;
  napi_get_boolean(env, value, &result);
  return result;
}

napi_value begin_overlay_gesture(napi_env env, napi_callback_info info) {
  napi_value argv[5];
  size_t argc = 5;
  HWND source = nullptr, companion = nullptr;
  int32_t offset_x = 0, offset_y = 0;
  napi_valuetype companion_type;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 4 ||
      !read_overlay_hwnd(env, argv[0], &source) ||
      napi_typeof(env, argv[1], &companion_type) != napi_ok ||
      (companion_type != napi_null && !read_overlay_hwnd(env, argv[1], &companion)) ||
      companion == source ||
      napi_get_value_int32(env, argv[2], &offset_x) != napi_ok ||
      napi_get_value_int32(env, argv[3], &offset_y) != napi_ok) {
    return make_error(env, "overlay gesture requires distinct overlay HWNDs and a DIP offset");
  }

  clear_gesture();
  gesture.source = source;
  gesture.companion = companion;
  gesture.dock_offset_dip = {offset_x, offset_y};
  gesture.source_dpi = GetDpiForWindow(source);
  gesture.companion_dpi = companion ? GetDpiForWindow(companion) : 0;
  if (!gesture_active() || !GetCursorPos(&gesture.origin) ||
      !GetWindowRect(source, &gesture.source_start) ||
      (companion && !GetWindowRect(companion, &gesture.companion_start))) {
    clear_gesture();
    return boolean_result(env, false);
  }
  gesture.last = gesture.origin;
  if (!SetWindowSubclass(source, GestureSubclassProc, kGestureSubclass, 0) ||
      (companion && !SetWindowSubclass(companion, GestureSubclassProc, kGestureSubclass, 0))) {
    clear_gesture();
    return make_error(env, "overlay gesture subclass installation failed");
  }
  return boolean_result(env, true);
}

bool translate_batch(POINT source, POINT companion) {
  HDWP batch = BeginDeferWindowPos(gesture.companion ? 2 : 1);
  if (!batch) return false;
  batch = DeferWindowPos(batch, gesture.source, nullptr, source.x, source.y, 0, 0, kTranslationFlags);
  if (!batch) return false;
  if (gesture.companion) {
    batch = DeferWindowPos(batch, gesture.companion, nullptr, companion.x, companion.y, 0, 0, kTranslationFlags);
    if (!batch) return false;
  }
  return EndDeferWindowPos(batch) != FALSE;
}

bool update_dpi() {
  const UINT source_dpi = GetDpiForWindow(gesture.source);
  const UINT companion_dpi = gesture.companion ? GetDpiForWindow(gesture.companion) : 0;
  const bool changed = gesture.dpi_changed || source_dpi != gesture.source_dpi ||
    companion_dpi != gesture.companion_dpi;
  gesture.source_dpi = source_dpi;
  gesture.companion_dpi = companion_dpi;
  gesture.dpi_changed = false;
  return changed;
}

napi_value tick_overlay_drag(napi_env env, napi_callback_info) {
  int32_t result = -1; // End the gesture on release or any failed native write.
  POINT cursor = {};
  if (gesture_active() && GetCursorPos(&cursor)) {
    const bool moved = cursor.x != gesture.last.x || cursor.y != gesture.last.y;
    const bool dpi_changed = update_dpi();
    const LONG dx = cursor.x - gesture.origin.x;
    const LONG dy = cursor.y - gesture.origin.y;
    if (!moved || translate_batch(
        {gesture.source_start.left + dx, gesture.source_start.top + dy},
        {gesture.companion_start.left + dx, gesture.companion_start.top + dy})) {
      result = moved ? 1 : 0;
      gesture.last = cursor;
      const bool dpi_changed_after_translation = update_dpi();
      if ((dpi_changed || dpi_changed_after_translation) && gesture_active()) {
        // Read the real post-DPI position. Windows may have applied its suggested
        // rectangle during the batch. Only the companion needs another move.
        if (GetWindowRect(gesture.source, &gesture.source_start)) {
          gesture.origin = cursor;
          if (gesture.companion) {
            const auto dpi = gesture.source_dpi;
            const LONG x = gesture.source_start.left + MulDiv(gesture.dock_offset_dip.x, dpi, 96);
            const LONG y = gesture.source_start.top + MulDiv(gesture.dock_offset_dip.y, dpi, 96);
            HDWP batch = BeginDeferWindowPos(1);
            if (batch) batch = DeferWindowPos(batch, gesture.companion, nullptr, x, y, 0, 0, kTranslationFlags);
            if (!batch || !EndDeferWindowPos(batch) ||
                !GetWindowRect(gesture.companion, &gesture.companion_start)) result = -1;
            gesture.companion_dpi = GetDpiForWindow(gesture.companion);
            gesture.dpi_changed = false;
          }
        } else {
          result = -1;
        }
      }
    }
  }
  napi_value output = nullptr;
  napi_create_int32(env, result, &output);
  return output;
}

napi_value overlay_gesture_active(napi_env env, napi_callback_info) {
  return boolean_result(env, gesture_active());
}

napi_value end_overlay_gesture(napi_env env, napi_callback_info) {
  clear_gesture();
  return boolean_result(env, true);
}

napi_value attach(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t argc = 3;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1 || argc > 2) {
    return make_error(env, "caption input attach requires one HWND buffer");
  }
  Binding* binding = nullptr;
  try {
    HWND hwnd = nullptr;
    if (!read_hwnd(env, argv[0], &hwnd) || !IsWindow(hwnd)) {
      return make_error(env, "caption input attach received an invalid HWND");
    }
    DWORD process_id = 0;
    const DWORD window_thread = GetWindowThreadProcessId(hwnd, &process_id);
    if (process_id != GetCurrentProcessId() || window_thread != GetCurrentThreadId()) {
      return make_error(env, "caption input HWND must belong to the current process thread");
    }
    {
      std::lock_guard<std::mutex> lock(bindings_mutex);
      if (bindings.find(hwnd) != bindings.end()) {
        return make_error(env, "caption input HWND is already attached");
      }
    }
    binding = new Binding();
    binding->hwnd = hwnd;
    binding->subclass_id = reinterpret_cast<UINT_PTR>(binding);
    if (argc == 2) {
      bool correct = true;
      if (napi_get_value_bool(env, argv[1], &correct) != napi_ok) {
        delete binding;
        return make_error(env, "caption input attach mode must be boolean");
      }
      binding->correct = correct;
    }
    if (!SetWindowSubclass(hwnd, CaptionSubclassProc, binding->subclass_id,
                           reinterpret_cast<DWORD_PTR>(binding))) {
      delete binding;
      return make_error(env, "caption input SetWindowSubclass failed");
    }
    binding->attached = true;
    {
      std::lock_guard<std::mutex> lock(bindings_mutex);
      bindings.emplace(hwnd, binding);
      live_bindings.emplace(binding);
    }
    napi_value external = nullptr;
    if (napi_create_external(env, binding, finalize_binding, nullptr, &external) != napi_ok) {
      finalize_binding(env, binding, nullptr);
      return make_error(env, "caption input binding allocation failed");
    }
    return external;
  } catch (const std::exception&) {
    if (binding != nullptr) finalize_binding(env, binding, nullptr);
    return make_error(env, "caption input native binding failed");
  } catch (...) {
    if (binding != nullptr) finalize_binding(env, binding, nullptr);
    return make_error(env, "caption input native binding failed");
  }
}

napi_value is_attached(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = 1;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
    return make_error(env, "caption input isAttached requires a binding");
  }
  Binding* binding = nullptr;
  if (!get_external(env, argv[0], &binding)) return make_error(env, "invalid caption input binding");
  napi_value result = nullptr;
  if (napi_get_boolean(env, binding->attached, &result) != napi_ok) return nullptr;
  return result;
}

napi_value detach(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = 1;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
    return make_error(env, "caption input detach requires a binding");
  }
  Binding* binding = nullptr;
  if (!get_external(env, argv[0], &binding)) return make_error(env, "invalid caption input binding");
  if (binding->attached && binding->hwnd != nullptr) {
    RemoveWindowSubclass(binding->hwnd, CaptionSubclassProc, binding->subclass_id);
    binding->attached = false;
    std::lock_guard<std::mutex> lock(bindings_mutex);
    auto found = bindings.find(binding->hwnd);
    if (found != bindings.end() && found->second == binding) bindings.erase(found);
  }
  napi_value result = nullptr;
  napi_get_undefined(env, &result);
  return result;
}

napi_value get_stats(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = 1;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
    return make_error(env, "caption input getStats requires a binding");
  }
  Binding* binding = nullptr;
  if (!get_external(env, argv[0], &binding)) return make_error(env, "invalid caption input binding");
  napi_value result = nullptr;
  napi_create_object(env, &result);
  napi_value value = nullptr;
  napi_create_uint32(env, binding->mouse_activate_count, &value);
  napi_set_named_property(env, result, "mouseActivateCount", value);
  napi_create_uint32(env, binding->client_left_down_count, &value);
  napi_set_named_property(env, result, "clientLeftDownCount", value);
  napi_create_uint32(env, binding->swallowed_count, &value);
  napi_set_named_property(env, result, "swallowedCount", value);
  napi_create_uint32(env, binding->corrected_count, &value);
  napi_set_named_property(env, result, "correctedCount", value);
  napi_create_int32(env, binding->last_result, &value);
  napi_set_named_property(env, result, "lastResult", value);
  napi_get_boolean(env, binding->correct, &value);
  napi_set_named_property(env, result, "correct", value);
  return result;
}

napi_value normalize_mouse_activate(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t argc = 3;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3) {
    return make_error(env, "normalizeMouseActivate requires result, hit test and message");
  }
  int32_t result = 0;
  int32_t hit_test = 0;
  int32_t mouse_message = 0;
  if (napi_get_value_int32(env, argv[0], &result) != napi_ok ||
      napi_get_value_int32(env, argv[1], &hit_test) != napi_ok ||
      napi_get_value_int32(env, argv[2], &mouse_message) != napi_ok) {
    return make_error(env, "normalizeMouseActivate arguments must be integers");
  }
  if (result == MA_NOACTIVATEANDEAT && hit_test == HTCLIENT &&
      mouse_message == WM_LBUTTONDOWN) result = MA_NOACTIVATE;
  napi_value output = nullptr;
  if (napi_create_int32(env, result, &output) != napi_ok) return nullptr;
  return output;
}

napi_value inspect_window(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = 1;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
    return make_error(env, "inspectWindow requires an HWND buffer");
  }
  HWND hwnd = nullptr;
  if (!read_hwnd(env, argv[0], &hwnd) || !IsWindow(hwnd)) {
    return make_error(env, "inspectWindow received an invalid HWND");
  }
  DWORD process_id = 0;
  const DWORD thread_id = GetWindowThreadProcessId(hwnd, &process_id);
  napi_value result = nullptr;
  napi_create_object(env, &result);
  napi_value value = nullptr;
  napi_get_boolean(env, process_id == GetCurrentProcessId(), &value);
  napi_set_named_property(env, result, "sameProcess", value);
  napi_get_boolean(env, thread_id == GetCurrentThreadId(), &value);
  napi_set_named_property(env, result, "sameThread", value);
  napi_get_boolean(env, (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_NOACTIVATE) != 0, &value);
  napi_set_named_property(env, result, "noActivateStyle", value);
  napi_get_boolean(env, (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TRANSPARENT) != 0, &value);
  napi_set_named_property(env, result, "transparentStyle", value);
  return result;
}

napi_value probe_mouse_activate(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t argc = 3;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3) {
    return make_error(env, "probeMouseActivate requires a binding, hit test and message");
  }
  Binding* binding = nullptr;
  if (!get_external(env, argv[0], &binding) || binding == nullptr ||
      !binding->attached || binding->hwnd == nullptr || !IsWindow(binding->hwnd)) {
    return make_error(env, "probeMouseActivate received an inactive binding");
  }
  int32_t hit_test = 0;
  int32_t mouse_message = 0;
  if (napi_get_value_int32(env, argv[1], &hit_test) != napi_ok ||
      napi_get_value_int32(env, argv[2], &mouse_message) != napi_ok) {
    return make_error(env, "probeMouseActivate hit test and message must be integers");
  }
  const LPARAM packed = static_cast<LPARAM>(
    (static_cast<uintptr_t>(static_cast<uint16_t>(mouse_message)) << 16) |
    static_cast<uint16_t>(hit_test));
  const LRESULT result = SendMessageW(binding->hwnd, WM_MOUSEACTIVATE, 0, packed);
  napi_value output = nullptr;
  if (napi_create_int32(env, static_cast<int32_t>(result), &output) != napi_ok) return nullptr;
  return output;
}

napi_value read_shortcut_keys(napi_env env, napi_callback_info info) {
  // Read only the current high bit. The low 'pressed since last call' bit is
  // shared with other processes and is not a reliable edge detector.
  HDESK input_desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  if (input_desktop == nullptr) return make_error(env, "shortcut input desktop is unavailable");
  wchar_t active_name[256] = {}, thread_name[256] = {};
  DWORD needed = 0;
  const bool readable = GetUserObjectInformationW(input_desktop, UOI_NAME, active_name, sizeof(active_name), &needed) &&
      GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), UOI_NAME, thread_name, sizeof(thread_name), &needed) &&
      wcscmp(active_name, thread_name) == 0;
  CloseDesktop(input_desktop);
  if (!readable) return make_error(env, "shortcut input desktop is unavailable");
  napi_value result = nullptr;
  if (napi_create_array(env, &result) != napi_ok) return nullptr;
  uint32_t count = 0;
  for (int vk = 1; vk < 255; ++vk) {
    // Generic modifier aliases would duplicate the physical left/right keys.
    if (vk == VK_SHIFT || vk == VK_CONTROL || vk == VK_MENU) continue;
    if ((GetAsyncKeyState(vk) & 0x8000) == 0) continue;
    napi_value value = nullptr;
    if (napi_create_int32(env, vk, &value) != napi_ok || napi_set_element(env, result, count++, value) != napi_ok) return nullptr;
  }
  return result;
}

// Send bounded, transient key edges to the existing shortcut controller on a
// later event-loop turn. Never execute JS inside the low-level input callback.
thread_local HHOOK shortcut_hook = nullptr;
thread_local napi_threadsafe_function shortcut_events = nullptr;
thread_local bool shortcut_edges_lost = false;

void stop_shortcut_observation() {
  if (shortcut_hook) UnhookWindowsHookEx(shortcut_hook);
  shortcut_hook = nullptr;
  if (shortcut_events) napi_release_threadsafe_function(shortcut_events, napi_tsfn_abort);
  shortcut_events = nullptr;
}

void dispatch_shortcut_edge(napi_env env, napi_value callback, void*, void* data) {
  if (!env || !callback) return;
  const auto edge = shortcut_edges_lost ? 0 : reinterpret_cast<uintptr_t>(data);
  napi_value global = nullptr, args[2];
  if (napi_get_undefined(env, &global) != napi_ok ||
      napi_create_uint32(env, static_cast<uint32_t>(edge >> 1), &args[0]) != napi_ok ||
      napi_get_boolean(env, (edge & 1) != 0, &args[1]) != napi_ok) return;
  napi_call_function(env, global, callback, 2, args, nullptr);
}

LRESULT CALLBACK ShortcutHookProc(int code, WPARAM message, LPARAM data) {
  const LRESULT next = CallNextHookEx(nullptr, code, message, data);
  if (code == HC_ACTION && shortcut_events) {
    const DWORD key = reinterpret_cast<const KBDLLHOOKSTRUCT*>(data)->vkCode;
    const bool down = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
    const auto edge = (static_cast<uintptr_t>(key) << 1) | (down ? 1 : 0);
    if (napi_call_threadsafe_function(shortcut_events, reinterpret_cast<void*>(edge),
                                      napi_tsfn_nonblocking) == napi_queue_full) {
      shortcut_edges_lost = true;
    }
  }
  return next;
}

napi_value observe_shortcut_keys(napi_env env, napi_callback_info info) {
  napi_value args[2], name = nullptr;
  size_t argc = 2;
  napi_valuetype type;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_typeof(env, args[0], &type) != napi_ok || type != napi_function || shortcut_events) {
    return make_error(env, "observeShortcutKeys requires one active observer");
  }
  if (napi_create_string_utf8(env, "CaptionLockShortcut", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      napi_create_threadsafe_function(env, args[0], nullptr, name, 256, 1, nullptr, nullptr,
        nullptr, dispatch_shortcut_edge, &shortcut_events) != napi_ok) {
    return make_error(env, "shortcut observer allocation failed");
  }
  shortcut_edges_lost = false;
  napi_unref_threadsafe_function(env, shortcut_events);
  HMODULE module = nullptr;
  if (GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                        reinterpret_cast<LPCWSTR>(&ShortcutHookProc), &module)) {
    shortcut_hook = SetWindowsHookExW(WH_KEYBOARD_LL, ShortcutHookProc, module, 0);
  }
  if (!shortcut_hook) {
    stop_shortcut_observation();
    return make_error(env, "shortcut hook installation failed");
  }
  return boolean_result(env, true);
}

napi_value unobserve_shortcut_keys(napi_env env, napi_callback_info) {
  stop_shortcut_observation();
  return boolean_result(env, true);
}

void cleanup_overlay_input(void*) {
  clear_gesture();
  stop_shortcut_observation();
}

napi_value init(napi_env env, napi_value exports) {
  if (napi_add_env_cleanup_hook(env, cleanup_overlay_input, nullptr) != napi_ok) return nullptr;
  napi_property_descriptor properties[] = {
      {"beginOverlayGesture", nullptr, begin_overlay_gesture, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"tickOverlayDrag", nullptr, tick_overlay_drag, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"overlayGestureActive", nullptr, overlay_gesture_active, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"endOverlayGesture", nullptr, end_overlay_gesture, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"observeShortcutKeys", nullptr, observe_shortcut_keys, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"unobserveShortcutKeys", nullptr, unobserve_shortcut_keys, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"attach", nullptr, attach, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"isAttached", nullptr, is_attached, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"detach", nullptr, detach, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readShortcutKeys", nullptr, read_shortcut_keys, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getStats", nullptr, get_stats, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"normalizeMouseActivate", nullptr, normalize_mouse_activate, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"inspectWindow", nullptr, inspect_window, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"probeMouseActivate", nullptr, probe_mouse_activate, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) {
    return nullptr;
  }
  return exports;
}

}  // namespace

NAPI_MODULE_INIT() { return init(env, exports); }
