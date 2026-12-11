#include <node_api.h>

#include <windows.h>
#include <commctrl.h>
#include <dwmapi.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <exception>
#include <memory>
#include <mutex>
#include <thread>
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

// The overlay and auxiliary HWNDs belong to Electron's per-monitor DPI aware UI thread.
constexpr UINT_PTR kGestureSubclass = 1;
constexpr UINT_PTR kAuxSizeMoveSubclass = 2;
constexpr UINT kOverlayGestureTickMsg = WM_APP + 0x41;
constexpr UINT kTranslationFlags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;
constexpr UINT kResizeFlags = SWP_NOZORDER | SWP_NOACTIVATE;
constexpr UINT kStackFlags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;

constexpr uint32_t kEdgeN = 1;
constexpr uint32_t kEdgeS = 2;
constexpr uint32_t kEdgeE = 4;
constexpr uint32_t kEdgeW = 8;

constexpr int32_t kToolbarDockRightInsetDip = 624;
constexpr int32_t kToolbarDockTopInsetDip = 24;
constexpr DWORD kDwmSystemBackdropTypeAttr = 38;

enum class GestureMode : uint8_t {
  Drag = 0,
  Resize = 1
};

struct PacerControl {
  HWND target_hwnd = nullptr;
  uint32_t seq = 0;
  std::atomic<bool> stop{false};
  std::atomic<bool> tick_pending{false};
  std::thread thread;
};

struct GestureEventPayload {
  uint8_t kind = 0; // 0 = move, 1 = end
  bool moved = false;
  int32_t width = 0;
  int32_t height = 0;
};

struct OverlayGesture {
  bool active = false;
  bool self_paced = false;
  GestureMode mode = GestureMode::Drag;
  uint32_t seq = 0;
  HWND source = nullptr;
  HWND companion = nullptr;
  POINT origin = {};
  POINT last = {};
  RECT source_start = {};
  RECT companion_start = {};
  POINT dock_offset_dip = {};
  UINT source_dpi = 0;
  UINT companion_dpi = 0;
  uint32_t edge_mask = 0;
  int32_t start_w_dip = 0;
  int32_t start_h_dip = 0;
  int32_t min_w_dip = 0;
  int32_t max_w_dip = 0;
  int32_t min_h_dip = 0;
  int32_t max_h_dip = 0;
  int32_t last_w_dip = 0;
  int32_t last_h_dip = 0;
  bool moved = false;
  bool move_notified = false;
  bool cancelled = false;
  bool dpi_changed = false;
  bool probe_mode = false;
  int32_t probe_ticks_remaining = 0;
  int32_t probe_step_x = 0;
  int32_t probe_step_y = 0;
  int32_t probe_ticks_executed = 0;
  napi_threadsafe_function event_tsfn = nullptr;
  std::shared_ptr<PacerControl> pacer;
};

thread_local OverlayGesture gesture;
thread_local uint32_t next_gesture_seq = 0;
thread_local int32_t last_probe_ticks_executed = 0;

LRESULT CALLBACK GestureSubclassProc(HWND hwnd, UINT message, WPARAM w_param,
                                     LPARAM l_param, UINT_PTR id, DWORD_PTR);

void dispatch_gesture_event(napi_env env, napi_value callback, void*, void* data) {
  std::unique_ptr<GestureEventPayload> payload(static_cast<GestureEventPayload*>(data));
  if (!env || !callback || !payload) return;
  napi_value obj = nullptr, val = nullptr, global = nullptr;
  if (napi_create_object(env, &obj) != napi_ok) return;
  if (napi_create_string_utf8(env, payload->kind == 0 ? "move" : "end", NAPI_AUTO_LENGTH, &val) != napi_ok ||
      napi_set_named_property(env, obj, "type", val) != napi_ok) return;
  if (napi_get_boolean(env, payload->moved, &val) != napi_ok ||
      napi_set_named_property(env, obj, "moved", val) != napi_ok) return;
  if (payload->width > 0 && payload->height > 0) {
    if (napi_create_int32(env, payload->width, &val) != napi_ok ||
        napi_set_named_property(env, obj, "width", val) != napi_ok) return;
    if (napi_create_int32(env, payload->height, &val) != napi_ok ||
        napi_set_named_property(env, obj, "height", val) != napi_ok) return;
  }
  if (napi_get_undefined(env, &global) != napi_ok) return;
  napi_call_function(env, global, callback, 1, &obj, nullptr);
}

void emit_gesture_event(napi_threadsafe_function tsfn, uint8_t kind, bool moved, int32_t width, int32_t height) {
  if (!tsfn) return;
  auto* payload = new GestureEventPayload{kind, moved, width, height};
  if (napi_call_threadsafe_function(tsfn, payload, napi_tsfn_nonblocking) != napi_ok) {
    delete payload;
  }
}

void stop_pacer_and_subclasses(OverlayGesture& g) {
  if (g.pacer) {
    g.pacer->stop.store(true, std::memory_order_release);
    if (g.pacer->thread.joinable()) {
      g.pacer->thread.join();
    }
    g.pacer.reset();
  }
  if (g.source) RemoveWindowSubclass(g.source, GestureSubclassProc, kGestureSubclass);
  if (g.companion) RemoveWindowSubclass(g.companion, GestureSubclassProc, kGestureSubclass);
  g.source = nullptr;
  g.companion = nullptr;
}

void clear_gesture() {
  gesture.active = false;
  gesture.cancelled = true;
  stop_pacer_and_subclasses(gesture);
  if (gesture.event_tsfn) {
    napi_release_threadsafe_function(gesture.event_tsfn, napi_tsfn_abort);
    gesture.event_tsfn = nullptr;
  }
  gesture = {};
}

void finish_gesture_and_notify(bool emit_end) {
  if (!gesture.active) return;
  gesture.active = false;
  const bool moved = gesture.moved;
  const int32_t width = gesture.last_w_dip;
  const int32_t height = gesture.last_h_dip;
  if (gesture.probe_mode) {
    last_probe_ticks_executed = gesture.probe_ticks_executed;
  }
  napi_threadsafe_function tsfn = gesture.event_tsfn;
  gesture.event_tsfn = nullptr;
  stop_pacer_and_subclasses(gesture);
  gesture = {};
  if (tsfn) {
    if (emit_end) {
      emit_gesture_event(tsfn, 1, moved, width, height);
      napi_release_threadsafe_function(tsfn, napi_tsfn_release);
    } else {
      napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
    }
  }
}

bool read_overlay_hwnd(napi_env env, napi_value value, HWND* out) {
  DWORD pid = 0;
  return read_hwnd(env, value, out) &&
    IsWindow(*out) &&
    GetWindowThreadProcessId(*out, &pid) == GetCurrentThreadId() &&
    pid == GetCurrentProcessId() && GetAncestor(*out, GA_ROOT) == *out;
}

bool gesture_active() {
  if (!gesture.source || gesture.cancelled) return false;
  if (gesture.probe_mode) {
    return IsWindow(gesture.source) && !IsIconic(gesture.source) &&
      (!gesture.companion || (IsWindow(gesture.companion) && !IsIconic(gesture.companion))) &&
      gesture.probe_ticks_remaining > 0;
  }
  return IsWindowVisible(gesture.source) && !IsIconic(gesture.source) &&
    (!gesture.companion || (IsWindowVisible(gesture.companion) && !IsIconic(gesture.companion))) &&
    (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;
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

bool resize_batch(int32_t left_px, int32_t top_px, int32_t w_px, int32_t h_px,
                  int32_t companion_x, int32_t companion_y) {
  HDWP batch = BeginDeferWindowPos(gesture.companion ? 2 : 1);
  if (!batch) return false;
  batch = DeferWindowPos(batch, gesture.source, nullptr, left_px, top_px, w_px, h_px, kResizeFlags);
  if (!batch) return false;
  if (gesture.companion) {
    batch = DeferWindowPos(batch, gesture.companion, nullptr, companion_x, companion_y, 0, 0, kTranslationFlags);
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

int32_t apply_drag_tick(POINT cursor) {
  if (!gesture_active()) return -1;
  const bool moved = cursor.x != gesture.last.x || cursor.y != gesture.last.y;
  const bool dpi_changed = update_dpi();
  const LONG dx = cursor.x - gesture.origin.x;
  const LONG dy = cursor.y - gesture.origin.y;
  if (moved) {
    if (!translate_batch(
        {gesture.source_start.left + dx, gesture.source_start.top + dy},
        {gesture.companion_start.left + dx, gesture.companion_start.top + dy})) {
      return -1;
    }
    gesture.moved = true;
    gesture.last = cursor;
    if (gesture.self_paced && !gesture.move_notified) {
      gesture.move_notified = true;
      emit_gesture_event(gesture.event_tsfn, 0, true, 0, 0);
    }
  }
  const bool dpi_changed_after = update_dpi();
  if ((dpi_changed || dpi_changed_after) && gesture_active()) {
    // Read the real post-DPI position. Windows may have applied its suggested
    // rectangle during the batch. Only the companion needs another move.
    if (!GetWindowRect(gesture.source, &gesture.source_start)) return -1;
    gesture.origin = cursor;
    if (gesture.companion) {
      const auto dpi = gesture.source_dpi;
      const LONG x = gesture.source_start.left + MulDiv(gesture.dock_offset_dip.x, dpi, 96);
      const LONG y = gesture.source_start.top + MulDiv(gesture.dock_offset_dip.y, dpi, 96);
      HDWP batch = BeginDeferWindowPos(1);
      if (batch) batch = DeferWindowPos(batch, gesture.companion, nullptr, x, y, 0, 0, kTranslationFlags);
      if (!batch || !EndDeferWindowPos(batch) ||
          !GetWindowRect(gesture.companion, &gesture.companion_start)) {
        return -1;
      }
      gesture.companion_dpi = GetDpiForWindow(gesture.companion);
      gesture.dpi_changed = false;
    }
  }
  return moved ? 1 : 0;
}

int32_t apply_resize_tick(POINT cursor) {
  if (!gesture_active()) return -1;
  const bool cursor_moved = cursor.x != gesture.last.x || cursor.y != gesture.last.y;
  const bool dpi_changed = update_dpi();
  if (!cursor_moved && !dpi_changed) return 0;

  const int32_t dpi = static_cast<int32_t>(gesture.source_dpi > 0 ? gesture.source_dpi : 96);
  const int32_t dx_dip = MulDiv(cursor.x - gesture.origin.x, 96, dpi);
  const int32_t dy_dip = MulDiv(cursor.y - gesture.origin.y, 96, dpi);

  int32_t w_dip = gesture.start_w_dip;
  int32_t h_dip = gesture.start_h_dip;
  if (gesture.edge_mask & kEdgeE) w_dip += dx_dip;
  if (gesture.edge_mask & kEdgeW) w_dip -= dx_dip;
  if (gesture.edge_mask & kEdgeS) h_dip += dy_dip;
  if (gesture.edge_mask & kEdgeN) h_dip -= dy_dip;
  if (gesture.edge_mask & (kEdgeE | kEdgeW)) {
    w_dip = std::clamp(w_dip, gesture.min_w_dip, gesture.max_w_dip);
  }
  if (gesture.edge_mask & (kEdgeN | kEdgeS)) {
    h_dip = std::clamp(h_dip, gesture.min_h_dip, gesture.max_h_dip);
  }

  gesture.last = cursor;
  if (w_dip == gesture.last_w_dip && h_dip == gesture.last_h_dip && !dpi_changed) {
    return 0;
  }

  const int32_t w_px = ((gesture.edge_mask & (kEdgeE | kEdgeW)) || dpi_changed)
    ? MulDiv(w_dip, dpi, 96)
    : static_cast<int32_t>(gesture.source_start.right - gesture.source_start.left);
  const int32_t h_px = ((gesture.edge_mask & (kEdgeN | kEdgeS)) || dpi_changed)
    ? MulDiv(h_dip, dpi, 96)
    : static_cast<int32_t>(gesture.source_start.bottom - gesture.source_start.top);
  const int32_t left_px = (gesture.edge_mask & kEdgeW)
    ? static_cast<int32_t>(gesture.source_start.right) - w_px
    : static_cast<int32_t>(gesture.source_start.left);
  const int32_t top_px = (gesture.edge_mask & kEdgeN)
    ? static_cast<int32_t>(gesture.source_start.bottom) - h_px
    : static_cast<int32_t>(gesture.source_start.top);

  int32_t companion_x = 0;
  int32_t companion_y = 0;
  if (gesture.companion) {
    if (dpi_changed) {
      companion_x = left_px + w_px - MulDiv(kToolbarDockRightInsetDip, dpi, 96);
      companion_y = top_px + MulDiv(kToolbarDockTopInsetDip, dpi, 96);
    } else {
      const int32_t right_delta_px = (left_px + w_px) - static_cast<int32_t>(gesture.source_start.right);
      const int32_t top_delta_px = top_px - static_cast<int32_t>(gesture.source_start.top);
      companion_x = static_cast<int32_t>(gesture.companion_start.left) + right_delta_px;
      companion_y = static_cast<int32_t>(gesture.companion_start.top) + top_delta_px;
    }
  }

  if (!resize_batch(left_px, top_px, w_px, h_px, companion_x, companion_y)) {
    return -1;
  }

  const bool size_changed = w_dip != gesture.last_w_dip || h_dip != gesture.last_h_dip;
  gesture.last_w_dip = w_dip;
  gesture.last_h_dip = h_dip;
  if (size_changed) {
    gesture.moved = true;
    if (gesture.self_paced && !gesture.move_notified) {
      gesture.move_notified = true;
      emit_gesture_event(gesture.event_tsfn, 0, true, w_dip, h_dip);
    }
  }

  if ((dpi_changed || update_dpi()) && gesture_active() && gesture.companion) {
    const int32_t post_dpi = static_cast<int32_t>(gesture.source_dpi > 0 ? gesture.source_dpi : 96);
    RECT current_source = {};
    if (!GetWindowRect(gesture.source, &current_source)) return -1;
    const int32_t aligned_x = static_cast<int32_t>(current_source.right) - MulDiv(kToolbarDockRightInsetDip, post_dpi, 96);
    const int32_t aligned_y = static_cast<int32_t>(current_source.top) + MulDiv(kToolbarDockTopInsetDip, post_dpi, 96);
    HDWP batch = BeginDeferWindowPos(1);
    if (batch) batch = DeferWindowPos(batch, gesture.companion, nullptr, aligned_x, aligned_y, 0, 0, kTranslationFlags);
    if (!batch || !EndDeferWindowPos(batch) ||
        !GetWindowRect(gesture.companion, &gesture.companion_start)) {
      return -1;
    }
    gesture.companion_dpi = GetDpiForWindow(gesture.companion);
    gesture.dpi_changed = false;
  }

  return size_changed ? 1 : 0;
}

void handle_self_paced_tick() {
  if (!gesture.active || !gesture.self_paced) return;
  // Ending the gesture may reset its pacer before this tick returns.
  const struct PendingTick {
    std::shared_ptr<PacerControl> pacer;
    ~PendingTick() {
      if (pacer) pacer->tick_pending.store(false, std::memory_order_release);
    }
  } pending{gesture.pacer};
  POINT cursor = {};
  if (gesture.probe_mode) {
    gesture.probe_ticks_executed += 1;
    gesture.probe_ticks_remaining -= 1;
    cursor.x = gesture.origin.x + gesture.probe_ticks_executed * gesture.probe_step_x;
    cursor.y = gesture.origin.y + gesture.probe_ticks_executed * gesture.probe_step_y;
    const int32_t saved_remaining = gesture.probe_ticks_remaining;
    gesture.probe_ticks_remaining = saved_remaining + 1;
    const int32_t step_result = gesture.mode == GestureMode::Resize
      ? apply_resize_tick(cursor)
      : apply_drag_tick(cursor);
    gesture.probe_ticks_remaining = saved_remaining;
    if (step_result < 0 || saved_remaining <= 0) {
      finish_gesture_and_notify(true);
    }
    return;
  }

  if (!GetCursorPos(&cursor)) {
    finish_gesture_and_notify(true);
    return;
  }
  const int32_t step_result = gesture.mode == GestureMode::Resize
    ? apply_resize_tick(cursor)
    : apply_drag_tick(cursor);
  if (step_result < 0) {
    finish_gesture_and_notify(true);
  }
}

LRESULT CALLBACK GestureSubclassProc(HWND hwnd, UINT message, WPARAM w_param,
                                     LPARAM l_param, UINT_PTR id, DWORD_PTR) {
  if (message == kOverlayGestureTickMsg) {
    if (gesture.active && gesture.self_paced && gesture.source == hwnd &&
        static_cast<uint32_t>(w_param) == gesture.seq) {
      handle_self_paced_tick();
      return 0;
    }
    return DefSubclassProc(hwnd, message, w_param, l_param);
  }
  if (message == WM_GETMINMAXINFO && gesture.active &&
      gesture.mode == GestureMode::Resize && hwnd == gesture.source) {
    const LRESULT res = DefSubclassProc(hwnd, message, w_param, l_param);
    auto* mmi = reinterpret_cast<MINMAXINFO*>(l_param);
    if (mmi != nullptr) {
      const int32_t dpi = static_cast<int32_t>(gesture.source_dpi > 0 ? gesture.source_dpi : 96);
      mmi->ptMinTrackSize.x = MulDiv(gesture.min_w_dip, dpi, 96);
      mmi->ptMinTrackSize.y = MulDiv(gesture.min_h_dip, dpi, 96);
      mmi->ptMaxTrackSize.x = MulDiv(gesture.max_w_dip, dpi, 96);
      mmi->ptMaxTrackSize.y = MulDiv(gesture.max_h_dip, dpi, 96);
    }
    return res;
  }
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, GestureSubclassProc, id);
    if (gesture.source == hwnd) gesture.source = nullptr;
    if (gesture.companion == hwnd) gesture.companion = nullptr;
    gesture.cancelled = true;
    finish_gesture_and_notify(true);
  } else if (message == WM_CANCELMODE ||
             (message == WM_CAPTURECHANGED && l_param != reinterpret_cast<LPARAM>(hwnd))) {
    gesture.cancelled = true;
    if (gesture.self_paced) finish_gesture_and_notify(true);
  } else if (message == WM_DPICHANGED) {
    gesture.dpi_changed = true;
  }
  return DefSubclassProc(hwnd, message, w_param, l_param);
}

bool start_pacer_thread(OverlayGesture& g) {
  auto ctrl = std::make_shared<PacerControl>();
  ctrl->target_hwnd = g.source;
  ctrl->seq = g.seq;
  g.pacer = ctrl;
  try {
    ctrl->thread = std::thread([ctrl]() {
      while (!ctrl->stop.load(std::memory_order_acquire)) {
        const auto t0 = std::chrono::steady_clock::now();
        const HRESULT hr = DwmFlush();
        const auto elapsed_ns = std::chrono::duration_cast<std::chrono::nanoseconds>(
          std::chrono::steady_clock::now() - t0).count();
        if (ctrl->stop.load(std::memory_order_acquire)) break;
        if (FAILED(hr) || elapsed_ns < 1000000LL) {
          Sleep(4);
          if (ctrl->stop.load(std::memory_order_acquire)) break;
        }
        if (!ctrl->tick_pending.exchange(true, std::memory_order_acq_rel)) {
          if (!PostMessageW(ctrl->target_hwnd, kOverlayGestureTickMsg,
                            static_cast<WPARAM>(ctrl->seq), 0)) {
            ctrl->tick_pending.store(false, std::memory_order_release);
          }
        }
      }
    });
  } catch (...) {
    g.pacer.reset();
    return false;
  }
  return true;
}

napi_value boolean_result(napi_env env, bool value) {
  napi_value result = nullptr;
  napi_get_boolean(env, value, &result);
  return result;
}

bool create_gesture_tsfn(napi_env env, napi_value callback, napi_threadsafe_function* out) {
  napi_value name = nullptr;
  if (napi_create_string_utf8(env, "OverlayGestureEvent", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      napi_create_threadsafe_function(env, callback, nullptr, name, 64, 1, nullptr, nullptr,
        nullptr, dispatch_gesture_event, out) != napi_ok) {
    return false;
  }
  napi_unref_threadsafe_function(env, *out);
  return true;
}

napi_value begin_overlay_gesture(napi_env env, napi_callback_info info) {
  napi_value argv[5];
  size_t argc = 5;
  HWND source = nullptr, companion = nullptr;
  int32_t offset_x = 0, offset_y = 0;
  napi_valuetype companion_type, cb_type = napi_undefined;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      (argc != 4 && argc != 5) ||
      !read_overlay_hwnd(env, argv[0], &source) ||
      napi_typeof(env, argv[1], &companion_type) != napi_ok ||
      (companion_type != napi_null && !read_overlay_hwnd(env, argv[1], &companion)) ||
      companion == source ||
      napi_get_value_int32(env, argv[2], &offset_x) != napi_ok ||
      napi_get_value_int32(env, argv[3], &offset_y) != napi_ok) {
    return make_error(env, "overlay gesture requires distinct overlay HWNDs and a DIP offset");
  }
  bool has_callback = false;
  if (argc == 5) {
    if (napi_typeof(env, argv[4], &cb_type) != napi_ok ||
        (cb_type != napi_undefined && cb_type != napi_null && cb_type != napi_function)) {
      return make_error(env, "overlay gesture callback must be a function");
    }
    has_callback = (cb_type == napi_function);
  }

  clear_gesture();
  gesture.active = true;
  gesture.self_paced = has_callback;
  gesture.mode = GestureMode::Drag;
  gesture.seq = ++next_gesture_seq;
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
  if (has_callback && !create_gesture_tsfn(env, argv[4], &gesture.event_tsfn)) {
    clear_gesture();
    return make_error(env, "overlay gesture callback allocation failed");
  }
  if (!SetWindowSubclass(source, GestureSubclassProc, kGestureSubclass, 0) ||
      (companion && !SetWindowSubclass(companion, GestureSubclassProc, kGestureSubclass, 0))) {
    clear_gesture();
    return make_error(env, "overlay gesture subclass installation failed");
  }
  if (has_callback && !start_pacer_thread(gesture)) {
    clear_gesture();
    return make_error(env, "overlay gesture pacer startup failed");
  }
  return boolean_result(env, true);
}

napi_value begin_overlay_resize(napi_env env, napi_callback_info info) {
  napi_value argv[10];
  size_t argc = 10;
  HWND source = nullptr, companion = nullptr;
  uint32_t edge_mask = 0;
  int32_t start_w = 0, start_h = 0, min_w = 0, max_w = 0, min_h = 0, max_h = 0;
  napi_valuetype companion_type, cb_type;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 10 ||
      !read_overlay_hwnd(env, argv[0], &source) ||
      napi_typeof(env, argv[1], &companion_type) != napi_ok ||
      (companion_type != napi_null && !read_overlay_hwnd(env, argv[1], &companion)) ||
      companion == source ||
      napi_get_value_uint32(env, argv[2], &edge_mask) != napi_ok ||
      napi_get_value_int32(env, argv[3], &start_w) != napi_ok ||
      napi_get_value_int32(env, argv[4], &start_h) != napi_ok ||
      napi_get_value_int32(env, argv[5], &min_w) != napi_ok ||
      napi_get_value_int32(env, argv[6], &max_w) != napi_ok ||
      napi_get_value_int32(env, argv[7], &min_h) != napi_ok ||
      napi_get_value_int32(env, argv[8], &max_h) != napi_ok ||
      napi_typeof(env, argv[9], &cb_type) != napi_ok || cb_type != napi_function) {
    return make_error(env, "overlay resize requires valid HWNDs, edge mask, bounds and callback");
  }
  if (edge_mask == 0 || (edge_mask & ~(kEdgeN | kEdgeS | kEdgeE | kEdgeW)) != 0 ||
      (edge_mask & (kEdgeN | kEdgeS)) == (kEdgeN | kEdgeS) ||
      (edge_mask & (kEdgeE | kEdgeW)) == (kEdgeE | kEdgeW) ||
      start_w <= 0 || start_h <= 0 || min_w <= 0 || max_w < min_w || min_h <= 0 || max_h < min_h) {
    return make_error(env, "overlay resize parameters are invalid");
  }

  clear_gesture();
  gesture.active = true;
  gesture.self_paced = true;
  gesture.mode = GestureMode::Resize;
  gesture.seq = ++next_gesture_seq;
  gesture.source = source;
  gesture.companion = companion;
  gesture.dock_offset_dip = {start_w - kToolbarDockRightInsetDip, kToolbarDockTopInsetDip};
  gesture.source_dpi = GetDpiForWindow(source);
  gesture.companion_dpi = companion ? GetDpiForWindow(companion) : 0;
  gesture.edge_mask = edge_mask;
  gesture.start_w_dip = start_w;
  gesture.start_h_dip = start_h;
  gesture.min_w_dip = min_w;
  gesture.max_w_dip = max_w;
  gesture.min_h_dip = min_h;
  gesture.max_h_dip = max_h;
  gesture.last_w_dip = start_w;
  gesture.last_h_dip = start_h;
  if (!gesture_active() || !GetCursorPos(&gesture.origin) ||
      !GetWindowRect(source, &gesture.source_start) ||
      (companion && !GetWindowRect(companion, &gesture.companion_start))) {
    clear_gesture();
    return boolean_result(env, false);
  }
  gesture.last = gesture.origin;
  if (!create_gesture_tsfn(env, argv[9], &gesture.event_tsfn)) {
    clear_gesture();
    return make_error(env, "overlay resize callback allocation failed");
  }
  if (!SetWindowSubclass(source, GestureSubclassProc, kGestureSubclass, 0) ||
      (companion && !SetWindowSubclass(companion, GestureSubclassProc, kGestureSubclass, 0))) {
    clear_gesture();
    return make_error(env, "overlay resize subclass installation failed");
  }
  if (!start_pacer_thread(gesture)) {
    clear_gesture();
    return make_error(env, "overlay resize pacer startup failed");
  }
  return boolean_result(env, true);
}

// Diagnostic-only hidden-window DwmFlush probe using the exact same pacer + UI subclass + DeferWindowPos path.
napi_value begin_overlay_gesture_probe(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  size_t argc = 4;
  HWND source = nullptr, companion = nullptr;
  napi_valuetype companion_type, opts_type, cb_type;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 4 ||
      !read_overlay_hwnd(env, argv[0], &source) ||
      napi_typeof(env, argv[1], &companion_type) != napi_ok ||
      (companion_type != napi_null && !read_overlay_hwnd(env, argv[1], &companion)) ||
      companion == source ||
      napi_typeof(env, argv[2], &opts_type) != napi_ok || opts_type != napi_object ||
      napi_typeof(env, argv[3], &cb_type) != napi_ok || cb_type != napi_function) {
    return make_error(env, "overlay gesture probe requires HWNDs, options object, and callback");
  }

  auto read_opt_int32 = [&](const char* key, int32_t fallback) -> int32_t {
    bool has = false;
    napi_value prop = nullptr;
    if (napi_has_named_property(env, argv[2], key, &has) != napi_ok || !has) return fallback;
    if (napi_get_named_property(env, argv[2], key, &prop) != napi_ok) return fallback;
    int32_t out = fallback;
    if (napi_get_value_int32(env, prop, &out) != napi_ok) return fallback;
    return out;
  };
  bool is_resize = false;
  napi_value mode_val = nullptr;
  if (napi_get_named_property(env, argv[2], "mode", &mode_val) == napi_ok && mode_val) {
    char mode_buf[16] = {};
    size_t mode_len = 0;
    if (napi_get_value_string_utf8(env, mode_val, mode_buf, sizeof(mode_buf), &mode_len) == napi_ok) {
      is_resize = std::strcmp(mode_buf, "resize") == 0;
    }
  }

  clear_gesture();
  last_probe_ticks_executed = 0;
  gesture.active = true;
  gesture.self_paced = true;
  gesture.probe_mode = true;
  gesture.mode = is_resize ? GestureMode::Resize : GestureMode::Drag;
  gesture.seq = ++next_gesture_seq;
  gesture.source = source;
  gesture.companion = companion;
  gesture.dock_offset_dip = {read_opt_int32("offsetX", 0), read_opt_int32("offsetY", 0)};
  gesture.source_dpi = GetDpiForWindow(source);
  gesture.companion_dpi = companion ? GetDpiForWindow(companion) : 0;
  gesture.probe_ticks_remaining = std::max<int32_t>(1, read_opt_int32("ticks", 26));
  gesture.probe_step_x = read_opt_int32("stepX", 2);
  gesture.probe_step_y = read_opt_int32("stepY", 1);
  if (is_resize) {
    gesture.edge_mask = static_cast<uint32_t>(read_opt_int32("edgeMask", kEdgeE));
    gesture.start_w_dip = read_opt_int32("startW", 920);
    gesture.start_h_dip = read_opt_int32("startH", 190);
    gesture.min_w_dip = read_opt_int32("minW", 480);
    gesture.max_w_dip = read_opt_int32("maxW", 1600);
    gesture.min_h_dip = read_opt_int32("minH", 140);
    gesture.max_h_dip = read_opt_int32("maxH", 420);
    gesture.last_w_dip = gesture.start_w_dip;
    gesture.last_h_dip = gesture.start_h_dip;
  }
  gesture.origin = {500, 500};
  gesture.last = gesture.origin;
  if (!gesture_active() ||
      !GetWindowRect(source, &gesture.source_start) ||
      (companion && !GetWindowRect(companion, &gesture.companion_start))) {
    clear_gesture();
    return boolean_result(env, false);
  }
  if (!create_gesture_tsfn(env, argv[3], &gesture.event_tsfn)) {
    clear_gesture();
    return make_error(env, "overlay gesture probe callback allocation failed");
  }
  if (!SetWindowSubclass(source, GestureSubclassProc, kGestureSubclass, 0) ||
      (companion && !SetWindowSubclass(companion, GestureSubclassProc, kGestureSubclass, 0))) {
    clear_gesture();
    return make_error(env, "overlay gesture probe subclass failed");
  }
  if (!start_pacer_thread(gesture)) {
    clear_gesture();
    return make_error(env, "overlay gesture probe pacer failed");
  }
  return boolean_result(env, true);
}

napi_value get_overlay_probe_ticks(napi_env env, napi_callback_info) {
  napi_value out = nullptr;
  napi_create_int32(env, last_probe_ticks_executed, &out);
  return out;
}

napi_value tick_overlay_drag(napi_env env, napi_callback_info) {
  int32_t result = -1; // End the gesture on release or any failed native write.
  POINT cursor = {};
  if (gesture_active() && GetCursorPos(&cursor)) {
    result = apply_drag_tick(cursor);
  }
  napi_value output = nullptr;
  napi_create_int32(env, result, &output);
  return output;
}

napi_value overlay_gesture_active(napi_env env, napi_callback_info) {
  return boolean_result(env, gesture.active && gesture_active());
}

napi_value end_overlay_gesture(napi_env env, napi_callback_info) {
  const bool moved = gesture.moved;
  const int32_t width = gesture.last_w_dip;
  const int32_t height = gesture.last_h_dip;
  clear_gesture();
  napi_value obj = nullptr, val = nullptr;
  if (napi_create_object(env, &obj) != napi_ok) return boolean_result(env, true);
  if (napi_get_boolean(env, true, &val) == napi_ok) napi_set_named_property(env, obj, "ok", val);
  if (napi_get_boolean(env, moved, &val) == napi_ok) napi_set_named_property(env, obj, "moved", val);
  if (width > 0 && height > 0) {
    if (napi_create_int32(env, width, &val) == napi_ok) napi_set_named_property(env, obj, "width", val);
    if (napi_create_int32(env, height, &val) == napi_ok) napi_set_named_property(env, obj, "height", val);
  }
  return obj;
}

bool is_window_above_hw(HWND upper, HWND lower) {
  if (!upper || !lower || upper == lower || !IsWindow(upper) || !IsWindow(lower)) return false;
  for (HWND cur = GetWindow(upper, GW_HWNDNEXT); cur != nullptr; cur = GetWindow(cur, GW_HWNDNEXT)) {
    if (cur == lower) return true;
  }
  return false;
}

napi_value is_window_above(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  size_t argc = 2;
  HWND upper = nullptr, lower = nullptr;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !read_overlay_hwnd(env, argv[0], &upper) || !read_overlay_hwnd(env, argv[1], &lower)) {
    return make_error(env, "isWindowAbove requires two valid process HWNDs");
  }
  return boolean_result(env, is_window_above_hw(upper, lower));
}

bool is_topmost(HWND hwnd) {
  return (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
}

napi_value restore_overlays_topmost(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  size_t argc = 2;
  HWND toolbar = nullptr, caption = nullptr;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !read_overlay_hwnd(env, argv[0], &toolbar) || !read_overlay_hwnd(env, argv[1], &caption) ||
      toolbar == caption) {
    return make_error(env, "restoreOverlaysTopmost requires two distinct process HWNDs");
  }
  if (is_topmost(toolbar) && is_topmost(caption) && is_window_above_hw(toolbar, caption)) {
    return boolean_result(env, true);
  }
  HDWP batch = BeginDeferWindowPos(2);
  if (!batch) return boolean_result(env, false);
  batch = DeferWindowPos(batch, caption, HWND_TOPMOST, 0, 0, 0, 0, kStackFlags);
  if (!batch) return boolean_result(env, false);
  batch = DeferWindowPos(batch, toolbar, HWND_TOPMOST, 0, 0, 0, 0, kStackFlags);
  if (!batch || !EndDeferWindowPos(batch)) return boolean_result(env, false);
  return boolean_result(env, is_topmost(toolbar) && is_topmost(caption) && is_window_above_hw(toolbar, caption));
}

napi_value is_overlay_point_occluded(napi_env env, napi_callback_info info) {
  napi_value argv[5];
  size_t argc = 5;
  HWND target = nullptr, ignored = nullptr;
  napi_valuetype ignored_type;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      (argc != 2 && argc != 4 && argc != 5) || !read_overlay_hwnd(env, argv[0], &target) ||
      napi_typeof(env, argv[1], &ignored_type) != napi_ok ||
      (ignored_type != napi_null && !read_overlay_hwnd(env, argv[1], &ignored))) {
    return make_error(env, "isOverlayPointOccluded requires valid process HWNDs");
  }
  POINT point = {};
  bool include_hidden = false;
  if (argc >= 4) {
    int32_t x = 0, y = 0;
    if (napi_get_value_int32(env, argv[2], &x) != napi_ok ||
        napi_get_value_int32(env, argv[3], &y) != napi_ok ||
        (argc == 5 && napi_get_value_bool(env, argv[4], &include_hidden) != napi_ok)) {
      return make_error(env, "isOverlayPointOccluded probe point is invalid");
    }
    point = {x, y};
  } else if (!GetCursorPos(&point)) {
    return boolean_result(env, true);
  }
  for (HWND cur = GetTopWindow(nullptr); cur != nullptr; cur = GetWindow(cur, GW_HWNDNEXT)) {
    if (cur == target) return boolean_result(env, false);
    if (cur == ignored || IsIconic(cur)) continue;
    if (!IsWindowVisible(cur)) {
      DWORD pid = 0;
      if (!include_hidden || IsWindowVisible(target) ||
          GetWindowThreadProcessId(cur, &pid) != GetCurrentThreadId() || pid != GetCurrentProcessId()) continue;
    }
    RECT rect = {};
    if (!GetWindowRect(cur, &rect) || !PtInRect(&rect, point) ||
        (GetWindowLongPtrW(cur, GWL_EXSTYLE) & WS_EX_TRANSPARENT) != 0) continue;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(cur, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) continue;
    return boolean_result(env, true);
  }
  return boolean_result(env, true);
}

napi_value place_overlays_behind(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t argc = 3;
  HWND focused_aux = nullptr, toolbar = nullptr, caption = nullptr;
  napi_valuetype tb_type, cap_type;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      !read_overlay_hwnd(env, argv[0], &focused_aux) ||
      napi_typeof(env, argv[1], &tb_type) != napi_ok ||
      (tb_type != napi_null && !read_overlay_hwnd(env, argv[1], &toolbar)) ||
      napi_typeof(env, argv[2], &cap_type) != napi_ok ||
      (cap_type != napi_null && !read_overlay_hwnd(env, argv[2], &caption))) {
    return make_error(env, "placeOverlaysBehind requires valid process HWNDs");
  }
  if (!toolbar && !caption) return boolean_result(env, false);
  if (focused_aux == toolbar || focused_aux == caption || (toolbar && caption && toolbar == caption)) {
    return make_error(env, "placeOverlaysBehind requires distinct HWNDs");
  }
  if ((GetWindowLongPtrW(focused_aux, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) {
    return make_error(env, "focused auxiliary window must not be topmost");
  }

  if (toolbar && (GetWindowLongPtrW(toolbar, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) {
    SetWindowPos(toolbar, HWND_NOTOPMOST, 0, 0, 0, 0, kStackFlags);
  }
  if (caption && (GetWindowLongPtrW(caption, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0) {
    SetWindowPos(caption, HWND_NOTOPMOST, 0, 0, 0, 0, kStackFlags);
  }

  HDWP batch = BeginDeferWindowPos((toolbar ? 1 : 0) + (caption ? 1 : 0));
  if (!batch) return boolean_result(env, false);
  if (toolbar) {
    batch = DeferWindowPos(batch, toolbar, focused_aux, 0, 0, 0, 0, kStackFlags);
    if (!batch) return boolean_result(env, false);
  }
  if (caption) {
    HWND after = toolbar ? toolbar : focused_aux;
    batch = DeferWindowPos(batch, caption, after, 0, 0, 0, 0, kStackFlags);
    if (!batch) return boolean_result(env, false);
  }
  if (!EndDeferWindowPos(batch)) return boolean_result(env, false);

  if (toolbar && !is_window_above_hw(focused_aux, toolbar)) {
    SetWindowPos(toolbar, focused_aux, 0, 0, 0, 0, kStackFlags);
  }
  if (caption && toolbar && !is_window_above_hw(toolbar, caption)) {
    SetWindowPos(caption, toolbar, 0, 0, 0, 0, kStackFlags);
  } else if (caption && !toolbar && !is_window_above_hw(focused_aux, caption)) {
    SetWindowPos(caption, focused_aux, 0, 0, 0, 0, kStackFlags);
  }

  const bool toolbar_ok = !toolbar ||
    ((GetWindowLongPtrW(toolbar, GWL_EXSTYLE) & WS_EX_TOPMOST) == 0 &&
     is_window_above_hw(focused_aux, toolbar));
  const bool caption_ok = !caption ||
    ((GetWindowLongPtrW(caption, GWL_EXSTYLE) & WS_EX_TOPMOST) == 0 &&
     (toolbar ? is_window_above_hw(toolbar, caption) : is_window_above_hw(focused_aux, caption)));
  return boolean_result(env, toolbar_ok && caption_ok);
}

struct AuxSizeMoveEntry {
  HWND hwnd = nullptr;
  bool active = false;
  napi_threadsafe_function tsfn = nullptr;
};

std::mutex aux_sizemove_mutex;
std::unordered_map<HWND, AuxSizeMoveEntry> aux_sizemove_entries;
std::atomic<uint32_t> aux_sizemove_active_count{0};

void dispatch_aux_sizemove(napi_env env, napi_value callback, void*, void* data) {
  if (!env || !callback) return;
  const bool active = reinterpret_cast<uintptr_t>(data) != 0;
  napi_value global = nullptr, arg = nullptr;
  if (napi_get_undefined(env, &global) != napi_ok ||
      napi_get_boolean(env, active, &arg) != napi_ok) return;
  napi_call_function(env, global, callback, 1, &arg, nullptr);
}

void update_aux_sizemove_state(HWND hwnd, bool next_active, bool remove_entry, bool abort_tsfn) {
  napi_threadsafe_function tsfn_to_call = nullptr;
  napi_threadsafe_function tsfn_to_release = nullptr;
  {
    std::lock_guard<std::mutex> lock(aux_sizemove_mutex);
    auto it = aux_sizemove_entries.find(hwnd);
    if (it == aux_sizemove_entries.end()) return;
    const bool prev_entry = it->second.active;
    it->second.active = next_active;
    if (remove_entry) {
      tsfn_to_release = it->second.tsfn;
      it->second.tsfn = nullptr;
    }
    uint32_t active_count = 0;
    for (const auto& kv : aux_sizemove_entries) {
      if (kv.second.active) active_count += 1;
    }
    aux_sizemove_active_count.store(active_count, std::memory_order_release);
    if (!remove_entry && prev_entry != next_active && it->second.tsfn) {
      tsfn_to_call = it->second.tsfn;
    } else if (remove_entry && prev_entry && tsfn_to_release && !abort_tsfn) {
      tsfn_to_call = tsfn_to_release;
    }
    if (remove_entry) {
      aux_sizemove_entries.erase(it);
    }
  }
  if (tsfn_to_call) {
    napi_call_threadsafe_function(
      tsfn_to_call,
      reinterpret_cast<void*>(static_cast<uintptr_t>(next_active ? 1 : 0)),
      napi_tsfn_nonblocking
    );
  }
  if (tsfn_to_release) {
    napi_release_threadsafe_function(tsfn_to_release, abort_tsfn ? napi_tsfn_abort : napi_tsfn_release);
  }
}

LRESULT CALLBACK AuxSizeMoveSubclassProc(HWND hwnd, UINT message, WPARAM w_param,
                                         LPARAM l_param, UINT_PTR id, DWORD_PTR) {
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, AuxSizeMoveSubclassProc, id);
    update_aux_sizemove_state(hwnd, false, true, false);
    return DefSubclassProc(hwnd, message, w_param, l_param);
  }
  if (message == WM_ENTERSIZEMOVE) {
    update_aux_sizemove_state(hwnd, true, false, false);
  } else if (message == WM_EXITSIZEMOVE || message == WM_CANCELMODE ||
             (message == WM_CAPTURECHANGED && l_param != reinterpret_cast<LPARAM>(hwnd))) {
    update_aux_sizemove_state(hwnd, false, false, false);
  }
  return DefSubclassProc(hwnd, message, w_param, l_param);
}

void cleanup_all_aux_sizemove() {
  std::unordered_map<HWND, AuxSizeMoveEntry> entries;
  {
    std::lock_guard<std::mutex> lock(aux_sizemove_mutex);
    entries.swap(aux_sizemove_entries);
    aux_sizemove_active_count.store(0, std::memory_order_release);
  }
  for (auto& kv : entries) {
    if (kv.first && IsWindow(kv.first)) {
      RemoveWindowSubclass(kv.first, AuxSizeMoveSubclassProc, kAuxSizeMoveSubclass);
    }
    if (kv.second.tsfn) {
      napi_release_threadsafe_function(kv.second.tsfn, napi_tsfn_abort);
    }
  }
}

napi_value observe_auxiliary_size_move(napi_env env, napi_callback_info info) {
  napi_value argv[2], name = nullptr;
  size_t argc = 2;
  HWND hwnd = nullptr;
  napi_valuetype cb_type;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !read_overlay_hwnd(env, argv[0], &hwnd) ||
      napi_typeof(env, argv[1], &cb_type) != napi_ok || cb_type != napi_function) {
    return make_error(env, "observeAuxiliarySizeMove requires a valid HWND and callback");
  }
  napi_threadsafe_function tsfn = nullptr;
  if (napi_create_string_utf8(env, "AuxiliarySizeMove", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      napi_create_threadsafe_function(env, argv[1], nullptr, name, 64, 1, nullptr, nullptr,
        nullptr, dispatch_aux_sizemove, &tsfn) != napi_ok) {
    return make_error(env, "auxiliary size-move observer allocation failed");
  }
  napi_unref_threadsafe_function(env, tsfn);

  bool already_registered = false;
  {
    std::lock_guard<std::mutex> lock(aux_sizemove_mutex);
    already_registered = aux_sizemove_entries.find(hwnd) != aux_sizemove_entries.end();
  }
  if (already_registered) {
    RemoveWindowSubclass(hwnd, AuxSizeMoveSubclassProc, kAuxSizeMoveSubclass);
    update_aux_sizemove_state(hwnd, false, true, true);
  }

  if (!SetWindowSubclass(hwnd, AuxSizeMoveSubclassProc, kAuxSizeMoveSubclass, 0)) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
    return make_error(env, "auxiliary size-move subclass installation failed");
  }
  {
    std::lock_guard<std::mutex> lock(aux_sizemove_mutex);
    aux_sizemove_entries.emplace(hwnd, AuxSizeMoveEntry{hwnd, false, tsfn});
  }
  return boolean_result(env, true);
}

napi_value unobserve_auxiliary_size_move(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = 1;
  HWND hwnd = nullptr;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      !read_hwnd(env, argv[0], &hwnd)) {
    return boolean_result(env, false);
  }
  bool existed = false;
  {
    std::lock_guard<std::mutex> lock(aux_sizemove_mutex);
    existed = aux_sizemove_entries.find(hwnd) != aux_sizemove_entries.end();
  }
  if (!existed) return boolean_result(env, false);
  if (IsWindow(hwnd)) {
    RemoveWindowSubclass(hwnd, AuxSizeMoveSubclassProc, kAuxSizeMoveSubclass);
  }
  update_aux_sizemove_state(hwnd, false, true, true);
  return boolean_result(env, true);
}

napi_value auxiliary_size_move_active(napi_env env, napi_callback_info) {
  return boolean_result(env, aux_sizemove_active_count.load(std::memory_order_acquire) > 0);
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
  const LONG_PTR ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  DWORD backdrop = 0;
  const HRESULT backdrop_hr = DwmGetWindowAttribute(
    hwnd, kDwmSystemBackdropTypeAttr, &backdrop, sizeof(backdrop));
  napi_value result = nullptr;
  napi_create_object(env, &result);
  napi_value value = nullptr;
  napi_get_boolean(env, process_id == GetCurrentProcessId(), &value);
  napi_set_named_property(env, result, "sameProcess", value);
  napi_get_boolean(env, thread_id == GetCurrentThreadId(), &value);
  napi_set_named_property(env, result, "sameThread", value);
  napi_get_boolean(env, (ex_style & WS_EX_NOACTIVATE) != 0, &value);
  napi_set_named_property(env, result, "noActivateStyle", value);
  napi_get_boolean(env, (ex_style & WS_EX_TRANSPARENT) != 0, &value);
  napi_set_named_property(env, result, "transparentStyle", value);
  napi_get_boolean(env, (ex_style & WS_EX_TOPMOST) != 0, &value);
  napi_set_named_property(env, result, "topmostStyle", value);
  napi_get_boolean(env, IsWindowVisible(hwnd) != FALSE, &value);
  napi_set_named_property(env, result, "visibleStyle", value);
  napi_create_int32(env, SUCCEEDED(backdrop_hr) ? static_cast<int32_t>(backdrop) : -1, &value);
  napi_set_named_property(env, result, "dwmBackdrop", value);
  RECT rect = {};
  if (GetWindowRect(hwnd, &rect)) {
    napi_value rect_obj = nullptr, coord = nullptr;
    if (napi_create_object(env, &rect_obj) == napi_ok) {
      if (napi_create_int32(env, rect.left, &coord) == napi_ok) napi_set_named_property(env, rect_obj, "left", coord);
      if (napi_create_int32(env, rect.top, &coord) == napi_ok) napi_set_named_property(env, rect_obj, "top", coord);
      if (napi_create_int32(env, rect.right, &coord) == napi_ok) napi_set_named_property(env, rect_obj, "right", coord);
      if (napi_create_int32(env, rect.bottom, &coord) == napi_ok) napi_set_named_property(env, rect_obj, "bottom", coord);
      if (napi_create_int32(env, rect.right - rect.left, &coord) == napi_ok) napi_set_named_property(env, rect_obj, "width", coord);
      if (napi_create_int32(env, rect.bottom - rect.top, &coord) == napi_ok) napi_set_named_property(env, rect_obj, "height", coord);
      napi_set_named_property(env, result, "rect", rect_obj);
    }
  }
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

napi_value probe_send_window_message(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  size_t argc = 4;
  HWND hwnd = nullptr;
  uint32_t message = 0;
  int32_t w_param = 0, l_param = 0;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      (argc != 2 && argc != 4) ||
      !read_overlay_hwnd(env, argv[0], &hwnd) ||
      napi_get_value_uint32(env, argv[1], &message) != napi_ok) {
    return make_error(env, "probeSendWindowMessage requires a valid HWND and message");
  }
  if (message != WM_ENTERSIZEMOVE && message != WM_EXITSIZEMOVE &&
      message != WM_CANCELMODE) {
    return make_error(env, "probeSendWindowMessage supports only size-move lifecycle probe messages");
  }
  if (argc == 4) {
    napi_get_value_int32(env, argv[2], &w_param);
    napi_get_value_int32(env, argv[3], &l_param);
  }
  const LRESULT res = SendMessageW(hwnd, message, static_cast<WPARAM>(w_param), static_cast<LPARAM>(l_param));
  napi_value output = nullptr;
  napi_create_int32(env, static_cast<int32_t>(res), &output);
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
  cleanup_all_aux_sizemove();
  stop_shortcut_observation();
}

napi_value init(napi_env env, napi_value exports) {
  if (napi_add_env_cleanup_hook(env, cleanup_overlay_input, nullptr) != napi_ok) return nullptr;
  napi_property_descriptor properties[] = {
      {"beginOverlayGesture", nullptr, begin_overlay_gesture, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"beginOverlayResize", nullptr, begin_overlay_resize, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"beginOverlayGestureProbe", nullptr, begin_overlay_gesture_probe, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getOverlayProbeTicks", nullptr, get_overlay_probe_ticks, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"tickOverlayDrag", nullptr, tick_overlay_drag, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"overlayGestureActive", nullptr, overlay_gesture_active, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"endOverlayGesture", nullptr, end_overlay_gesture, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"placeOverlaysBehind", nullptr, place_overlays_behind, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"restoreOverlaysTopmost", nullptr, restore_overlays_topmost, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"isOverlayPointOccluded", nullptr, is_overlay_point_occluded, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"isWindowAbove", nullptr, is_window_above, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"observeAuxiliarySizeMove", nullptr, observe_auxiliary_size_move, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"unobserveAuxiliarySizeMove", nullptr, unobserve_auxiliary_size_move, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"auxiliarySizeMoveActive", nullptr, auxiliary_size_move_active, nullptr, nullptr, nullptr, napi_default, nullptr},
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
      {"probeSendWindowMessage", nullptr, probe_send_window_message, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) {
    return nullptr;
  }
  return exports;
}

}  // namespace

NAPI_MODULE_INIT() { return init(env, exports); }
