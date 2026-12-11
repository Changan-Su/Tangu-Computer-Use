#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <dwmapi.h>
#include <shobjidl.h>
#include <node_api.h>
#include <cstring>
#include <cwchar>
#include <vector>

namespace {
napi_value Fail(napi_env env, const char* reason) {
  napi_throw_error(env, nullptr, reason);
  return nullptr;
}

bool DedicatedRunner() {
  char env[64] = {};
  return GetEnvironmentVariableA("RUNNER_ENVIRONMENT", env, sizeof(env)) &&
    std::strcmp(env, "github-hosted") == 0 &&
    GetEnvironmentVariableA("GITHUB_JOB", env, sizeof(env)) &&
    std::strcmp(env, "virtual-desktop-research") == 0;
}

HWND OwnedHandle(napi_env env, napi_value value) {
  void* buffer = nullptr;
  size_t size = 0;
  if (napi_get_buffer_info(env, value, &buffer, &size) != napi_ok || size != sizeof(HWND)) return nullptr;
  HWND handle = nullptr;
  std::memcpy(&handle, buffer, sizeof(handle));
  DWORD pid = 0;
  GetWindowThreadProcessId(handle, &pid);
  return pid == GetCurrentProcessId() && IsWindow(handle) ? handle : nullptr;
}

napi_value Int(napi_env env, int32_t value) {
  napi_value result;
  napi_create_int32(env, value, &result);
  return result;
}

struct DesktopManager {
  HRESULT init = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  IVirtualDesktopManager* service = nullptr;
  DesktopManager() {
    constexpr CLSID clsid{0xaa509086, 0x5ca9, 0x4c25, {0x8f,0x95,0x58,0x9d,0x3c,0x07,0xb4,0x8a}};
    CoCreateInstance(clsid, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&service));
  }
  ~DesktopManager() {
    if (service) service->Release();
    if (SUCCEEDED(init)) CoUninitialize();
  }
};

napi_value State(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  const HWND handle = argc == 1 ? OwnedHandle(env, args[0]) : nullptr;
  if (!handle) return Fail(env, "The HWND is not an owned fixture");
  DesktopManager manager;
  if (!manager.service) return Fail(env, "Windows Virtual Desktop Manager is unavailable");
  GUID desktop;
  BOOL current = FALSE;
  if (FAILED(manager.service->GetWindowDesktopId(handle, &desktop)) ||
      FAILED(manager.service->IsWindowOnCurrentVirtualDesktop(handle, &current))) {
    return Fail(env, "Windows could not query the owned desktop");
  }
  wchar_t id[40] = {};
  StringFromGUID2(desktop, id, 40);
  napi_value result, desktopId;
  napi_create_object(env, &result);
  napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(id), NAPI_AUTO_LENGTH, &desktopId);
  napi_set_named_property(env, result, "desktop", desktopId);
  int cloak = -1;
  DwmGetWindowAttribute(handle, DWMWA_CLOAKED, &cloak, sizeof(cloak));
  napi_set_named_property(env, result, "current", Int(env, current));
  napi_set_named_property(env, result, "cloaked", Int(env, cloak));
  napi_set_named_property(env, result, "foreground", Int(env, GetForegroundWindow() == handle));
  return result;
}

napi_value Move(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  const HWND handle = argc == 2 ? OwnedHandle(env, args[0]) : nullptr;
  char16_t requested[40] = {};
  size_t written = 0;
  if (!handle || napi_get_value_string_utf16(env, args[1], requested, 40, &written) != napi_ok || written != 38)
    return Fail(env, "Move only accepts an owned window and a virtual desktop GUID");
  GUID id;
  if (FAILED(CLSIDFromString(reinterpret_cast<LPCOLESTR>(requested), &id))) return Fail(env, "Invalid desktop GUID");
  DesktopManager manager;
  if (!manager.service) return Fail(env, "Windows Virtual Desktop Manager is unavailable");
  return Int(env, manager.service->MoveWindowToDesktop(handle, id));
}

napi_value Chord(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  const HWND handle = argc == 2 ? OwnedHandle(env, args[0]) : nullptr;
  int32_t key = 0;
  if (!DedicatedRunner() || !handle || GetForegroundWindow() != handle ||
      napi_get_value_int32(env, args[1], &key) != napi_ok ||
      (key != 'D' && key != VK_LEFT && key != VK_RIGHT && key != VK_F4))
    return Fail(env, "The virtual-desktop key chord requires the owned foreground on a hosted runner");
  const DWORD extended = (key == VK_LEFT || key == VK_RIGHT) ? KEYEVENTF_EXTENDEDKEY : 0;
  keybd_event(VK_LWIN, 0, KEYEVENTF_EXTENDEDKEY, 0);
  keybd_event(VK_LCONTROL, 0, 0, 0);
  keybd_event(static_cast<BYTE>(key), 0, extended, 0);
  keybd_event(static_cast<BYTE>(key), 0, extended | KEYEVENTF_KEYUP, 0);
  keybd_event(VK_LCONTROL, 0, KEYEVENTF_KEYUP, 0);
  keybd_event(VK_LWIN, 0, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP, 0);
  return Int(env, 1);
}

napi_value ClickToActivate(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  const HWND handle = argc == 1 ? OwnedHandle(env, args[0]) : nullptr;
  if (!DedicatedRunner() || !handle) return Fail(env, "Only the active dedicated runner may click an owned window");
  if (GetForegroundWindow() == handle) return Int(env, 1);
  if (!SetWindowPos(handle, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)) return Int(env, 0);
  POINT point{18,19};
  if (!ClientToScreen(handle, &point) || GetAncestor(WindowFromPoint(point), GA_ROOT) != handle) return Int(env, 0);
  if (!SetCursorPos(point.x, point.y) || GetAncestor(WindowFromPoint(point), GA_ROOT) != handle) return Int(env, 0);
  mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
  mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
  return Int(env, 1);
}

BOOL CALLBACK FindChromium(HWND candidate, LPARAM data) {
  DWORD owner = 0;
  GetWindowThreadProcessId(candidate, &owner);
  wchar_t name[80] = {};
  GetClassNameW(candidate, name, 80);
  if (owner == GetCurrentProcessId() && std::wcscmp(name, L"Chrome_RenderWidgetHostHWND") == 0) {
    *reinterpret_cast<HWND*>(data) = candidate;
    return FALSE;
  }
  return TRUE;
}

napi_value PostClick(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  const HWND handle = argc == 4 ? OwnedHandle(env, args[0]) : nullptr;
  int32_t x = 0, y = 0, route = 0;
  if (!DedicatedRunner() || !handle || napi_get_value_int32(env, args[1], &x) != napi_ok ||
      napi_get_value_int32(env, args[2], &y) != napi_ok || napi_get_value_int32(env, args[3], &route) != napi_ok)
    return Fail(env, "The post test requires every input to name an owned window");
  HWND target = handle;
  if (route) {
    target = nullptr;
    EnumChildWindows(handle, FindChromium, reinterpret_cast<LPARAM>(&target));
    if (!target) return Int(env, -1);
  }
  POINT point{x,y};
  RECT bounds{};
  if (!GetClientRect(handle, &bounds) || !PtInRect(&bounds, point)) return Fail(env, "The click must stay inside the owned client area");
  if (target != handle) {
    ClientToScreen(handle, &point);
    ScreenToClient(target, &point);
  }
  const LPARAM position = MAKELPARAM(point.x, point.y);
  const BOOL down = PostMessageW(target, WM_LBUTTONDOWN, MK_LBUTTON, position);
  const BOOL up = PostMessageW(target, WM_LBUTTONUP, 0, position);
  return Int(env, down && up);
}

napi_value Print(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  HWND handle = argc == 2 ? OwnedHandle(env, args[0]) : nullptr;
  uint32_t flags = 0;
  if (!handle || napi_get_value_uint32(env, args[1], &flags) != napi_ok || (flags != 0 && flags != 2))
    return Fail(env, "PrintWindow must name an owned fixture and flag 0 or 2");
  RECT rect;
  if (!GetWindowRect(handle, &rect)) return Fail(env, "The fixture has no native bounds");
  const int width = rect.right - rect.left, height = rect.bottom - rect.top;
  if (width < 1 || height < 1 || width > 1500 || height > 1000) return Fail(env, "The fixture size is unsupported");
  BITMAPINFO bitmap{};
  bitmap.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bitmap.bmiHeader.biWidth = width;
  bitmap.bmiHeader.biHeight = -height;
  bitmap.bmiHeader.biPlanes = 1;
  bitmap.bmiHeader.biBitCount = 32;
  bitmap.bmiHeader.biCompression = BI_RGB;
  const DWORD bytes = static_cast<DWORD>(width * height * 4);
  void* pixels = nullptr;
  HDC dc = CreateCompatibleDC(nullptr);
  HBITMAP frame = CreateDIBSection(dc, &bitmap, DIB_RGB_COLORS, &pixels, nullptr, 0);
  if (!dc || !frame || !pixels) {
    if (frame) DeleteObject(frame);
    if (dc) DeleteDC(dc);
    return Fail(env, "Could not allocate the fixture bitmap");
  }
  HGDIOBJ previous = SelectObject(dc, frame);
  std::memset(pixels, 0, bytes);
  const BOOL ok = PrintWindow(handle, dc, flags);
  BITMAPFILEHEADER head{};
  head.bfType = 0x4d42;
  head.bfOffBits = sizeof(head) + sizeof(BITMAPINFOHEADER);
  head.bfSize = head.bfOffBits + bytes;
  std::vector<unsigned char> output(head.bfSize);
  std::memcpy(output.data(), &head, sizeof(head));
  std::memcpy(output.data() + sizeof(head), &bitmap.bmiHeader, sizeof(BITMAPINFOHEADER));
  std::memcpy(output.data() + head.bfOffBits, pixels, bytes);
  SelectObject(dc, previous);
  DeleteObject(frame);
  DeleteDC(dc);
  napi_value result, buffer;
  napi_create_object(env, &result);
  napi_create_buffer_copy(env, output.size(), output.data(), nullptr, &buffer);
  napi_set_named_property(env, result, "ok", Int(env, ok));
  napi_set_named_property(env, result, "bitmap", buffer);
  return result;
}
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor functions[] = {
    {"state", nullptr, State}, {"move", nullptr, Move}, {"chord", nullptr, Chord}, {"activate", nullptr, ClickToActivate},
    {"postClick", nullptr, PostClick}, {"print", nullptr, Print}
  };
  napi_define_properties(env, exports, sizeof(functions) / sizeof(*functions), functions);
  return exports;
}
