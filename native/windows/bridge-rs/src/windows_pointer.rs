//! Background pointer actions for known native Win32 child controls.
//!
//! The selected window, rather than the desktop's current hit-test, defines
//! the search. No synthetic physical input or window activation is used.

use serde_json::{json, Value};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, IsWindowEnabled, VK_LBUTTON};
use windows::Win32::UI::WindowsAndMessaging::{
    ChildWindowFromPointEx, GetAncestor, GetClassNameW, GetClientRect, GetForegroundWindow,
    GetWindowLongW, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    SendMessageTimeoutW, BM_CLICK, CWP_SKIPINVISIBLE, ES_PASSWORD, GA_ROOT, GWL_EXSTYLE, GWL_STYLE,
    LB_GETCOUNT, LB_GETTOPINDEX, LB_SETTOPINDEX, SMTO_ABORTIFHUNG, SMTO_BLOCK, SMTO_ERRORONEXIT,
    WS_EX_NOACTIVATE,
};

use crate::error::{ErrorCode, ProtocolError};
use crate::input::{ActTarget, ParsedActRequest};

#[path = "windows_selection_drag.rs"]
mod selection_drag;

#[cfg(test)]
#[path = "windows_pointer_tests.rs"]
mod tests;

const MESSAGE_TIMEOUT_MS: u32 = 350;
const SCROLL_READBACK_TIMEOUT: Duration = Duration::from_millis(850);
const LVM_SCROLL: u32 = 0x1014;
const LVM_GETTOPINDEX: u32 = 0x1027;
const LVM_GETCOUNTPERPAGE: u32 = 0x1028;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ControlKind {
    PushButton,
    ListBox,
    ReportList,
    Edit,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Control {
    hwnd: HWND,
    thread: u32,
    kind: ControlKind,
    point: POINT,
}

struct Target {
    root: HWND,
    pid: u32,
    thread: u32,
    frame: RECT,
    point: POINT,
    foreground: HWND,
}

pub fn can_attempt(request: &ParsedActRequest) -> bool {
    request.policy == "background"
        && matches!(request.target, ActTarget::Point { .. })
        && matches!(
            request.action.as_str(),
            "click" | "press" | "scroll" | "drag"
        )
}

/// Deliver a semantic pointer action through the native control selected by an
/// observed screenshot. The caller supplies the exact, original HWND frame
/// and raw screenshot point. All delivered actions are scoped to this HWND.
pub fn act(
    request: &ParsedActRequest,
    hwnd: isize,
    pid: u64,
    frame: (f64, f64, f64, f64),
    image_size: (f64, f64),
) -> Result<Value, ProtocolError> {
    let ActTarget::Point { x, y } = request.target else {
        return Err(blocked("No screenshot point was supplied"));
    };
    if !can_attempt(request) {
        return Err(blocked("This background pointer policy is unavailable"));
    }
    let point = screen_point(frame, image_size, x, y)?;
    let (left, top, width, height) = frame;
    let pid = u32::try_from(pid).map_err(|_| stale())?;
    if pid == 0
        || request
            .pid
            .is_some_and(|requested| requested != u64::from(pid))
    {
        return Err(stale());
    }
    let root = HWND(hwnd as *mut _);
    let thread = window_thread(root, pid).ok_or_else(stale)?;
    let target = Target {
        root,
        pid,
        thread,
        frame: RECT {
            left: left as i32,
            top: top as i32,
            right: (left + width) as i32,
            bottom: (top + height) as i32,
        },
        point,
        foreground: unsafe { GetForegroundWindow() },
    };
    if request.action == "drag" {
        return selection_drag::act(request, &target, frame, image_size);
    }
    let control = target.resolve()?;
    if request.action == "scroll" {
        return scroll(request, &target, control);
    }
    if control.kind != ControlKind::PushButton
        || request
            .params
            .get("button")
            .is_some_and(|value| value.as_str() != Some("left"))
        || request
            .params
            .get("clickCount")
            .is_some_and(|value| value.as_u64() != Some(1))
    {
        return Err(needs_foreground(
            "Background clicks require a single left click on a supported native push button",
        ));
    }
    // A stock BM_CLICK can activate a covered window on the current desktop,
    // even when its root opts out of activation. Only the off-desktop
    // nonactivating route has been observed to preserve the foreground.
    if (unsafe { GetWindowLongW(target.root, GWL_EXSTYLE) } as u32) & WS_EX_NOACTIVATE.0 == 0 {
        return Err(needs_foreground(
            "This native button may activate its window",
        ));
    }
    if unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) } < 0 {
        return Err(blocked("The physical left button is already held"));
    }
    if crate::window::on_current_virtual_desktop(target.root) != Some(false) {
        return Err(needs_foreground(
            "This native button is not on a verified inactive virtual desktop",
        ));
    }
    target.check(&control)?;
    if (unsafe { GetWindowLongW(target.root, GWL_EXSTYLE) } as u32) & WS_EX_NOACTIVATE.0 == 0
        || crate::window::on_current_virtual_desktop(target.root) != Some(false)
    {
        return Err(stale());
    }
    let sent = send(control.hwnd, BM_CLICK, 0, 0);
    delivered(&target, sent.map(|_| false))
}

fn screen_point(
    frame: (f64, f64, f64, f64),
    image_size: (f64, f64),
    x: f64,
    y: f64,
) -> Result<POINT, ProtocolError> {
    let (left, top, width, height) = frame;
    let (image_width, image_height) = image_size;
    if ![left, top, width, height, image_width, image_height]
        .into_iter()
        .all(f64::is_finite)
        || width <= 0.0
        || height <= 0.0
        || !(0.0..image_width).contains(&x)
        || !(0.0..image_height).contains(&y)
    {
        return Err(blocked("The screenshot coordinates are out of bounds"));
    }
    Ok(POINT {
        x: (left + (width * x / image_width).floor()) as i32,
        y: (top + (height * y / image_height).floor()) as i32,
    })
}

impl Target {
    fn resolve(&self) -> Result<Control, ProtocolError> {
        self.resolve_at(self.point)
    }

    fn resolve_at(&self, at: POINT) -> Result<Control, ProtocolError> {
        let mut frame = RECT::default();
        if window_thread(self.root, self.pid) != Some(self.thread)
            || unsafe { GetAncestor(self.root, GA_ROOT) } != self.root
            || unsafe { IsIconic(self.root).as_bool() }
            || unsafe { GetWindowRect(self.root, &mut frame) }.is_err()
            || frame != self.frame
            || !contains(frame, at)
        {
            return Err(stale());
        }

        let mut hwnd = self.root;
        for _ in 0..32 {
            let thread = window_thread(hwnd, self.pid)
                .filter(|thread| *thread == self.thread)
                .ok_or_else(stale)?;
            if !unsafe { IsWindowVisible(hwnd).as_bool() && IsWindowEnabled(hwnd).as_bool() } {
                return Err(blocked(
                    "The control or one of its parents is hidden or disabled",
                ));
            }
            let mut point = at;
            let mut client = RECT::default();
            if !unsafe { ScreenToClient(hwnd, &mut point).as_bool() }
                || unsafe { GetClientRect(hwnd, &mut client) }.is_err()
                || !contains(client, point)
            {
                return Err(blocked(
                    "The screenshot point is outside the native client area",
                ));
            }
            let child = unsafe { ChildWindowFromPointEx(hwnd, point, CWP_SKIPINVISIBLE) };
            if child == hwnd {
                let kind = control_kind(hwnd)
                    .filter(|_| hwnd != self.root)
                    .ok_or_else(|| {
                        needs_foreground(
                            "No supported native background control is under this screenshot point",
                        )
                    })?;
                return Ok(Control {
                    hwnd,
                    thread,
                    kind,
                    point,
                });
            }
            if child.is_invalid() {
                return Err(stale());
            }
            hwnd = child;
        }
        Err(blocked("The child window hierarchy could not be verified"))
    }

    fn check(&self, control: &Control) -> Result<(), ProtocolError> {
        if self.resolve()? != *control || unsafe { GetForegroundWindow() } != self.foreground {
            return Err(stale());
        }
        Ok(())
    }
}

fn window_thread(hwnd: HWND, pid: u32) -> Option<u32> {
    let mut owner = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut owner)) };
    (thread != 0 && owner == pid).then_some(thread)
}

fn contains(rect: RECT, point: POINT) -> bool {
    point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom
}

fn control_kind(hwnd: HWND) -> Option<ControlKind> {
    let mut name = [0; 128];
    let len = unsafe { GetClassNameW(hwnd, &mut name) } as usize;
    let name = String::from_utf16_lossy(&name[..len]).to_ascii_lowercase();
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
    if name == "button" && style & 0xf <= 1 {
        Some(ControlKind::PushButton)
    } else if name == "listbox" || name.starts_with("windowsforms10.listbox.app.") {
        Some(ControlKind::ListBox)
    } else if (name == "syslistview32" || name.starts_with("windowsforms10.syslistview32.app."))
        && style & 3 == 1
    {
        Some(ControlKind::ReportList)
    } else if name == "edit" && style & ES_PASSWORD as u32 == 0 {
        Some(ControlKind::Edit)
    } else {
        None
    }
}

fn scroll(
    request: &ParsedActRequest,
    target: &Target,
    control: Control,
) -> Result<Value, ProtocolError> {
    let x = request
        .params
        .get("scrollX")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let y = request
        .params
        .get("scrollY")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    if x != 0.0
        || y == 0.0
        || !y.is_finite()
        || !matches!(control.kind, ControlKind::ListBox | ControlKind::ReportList)
    {
        return Err(needs_foreground(
            "Background scrolling requires vertical input over a supported native list",
        ));
    }
    let direction = if y > 0.0 { 1 } else { -1 };
    let top_message = match control.kind {
        ControlKind::ListBox => LB_GETTOPINDEX,
        _ => LVM_GETTOPINDEX,
    };
    let read = |message| {
        send(control.hwnd, message, 0, 0)
            .filter(|count| *count >= 0 && *count <= i32::MAX as isize)
            .map(|count| count as i32)
            .ok_or_else(|| blocked("The native list could not be read before scrolling"))
    };
    let before = read(top_message)?;
    let (message, wparam, lparam) = if control.kind == ControlKind::ListBox {
        let count = read(LB_GETCOUNT)?;
        if count == 0 || before >= count {
            return Err(blocked("The native list has no scrollable rows"));
        }
        let next = (before + direction).clamp(0, count - 1);
        if next == before {
            return Err(blocked(
                "The native list is already at its scrolling boundary",
            ));
        }
        (LB_SETTOPINDEX, next as usize, 0)
    } else {
        let rows = read(LVM_GETCOUNTPERPAGE)?;
        let mut rect = RECT::default();
        if rows == 0 || unsafe { GetClientRect(control.hwnd, &mut rect) }.is_err() {
            return Err(blocked("The native report list has no usable viewport"));
        }
        let line = ((rect.bottom - rect.top) / rows).max(1);
        (LVM_SCROLL, 0, (direction * line) as isize)
    };
    target.check(&control)?;
    let acknowledged = send(control.hwnd, message, wparam, lparam).is_some();
    // A timeout does not mean the control rejected the write. Read the exact
    // control once, independently of the dispatch acknowledgement, and never
    // send another mutation for this action.
    let deadline = Instant::now() + SCROLL_READBACK_TIMEOUT;
    let outcome = loop {
        if target.check(&control).is_err() {
            break None;
        }
        if let Ok(after) = read(top_message) {
            if target.check(&control).is_err() {
                break None;
            }
            let moved = (after - before).signum() == direction;
            if acknowledged || moved {
                break Some(moved);
            }
        }
        if Instant::now() >= deadline {
            break None;
        }
        thread::sleep(Duration::from_millis(25));
    };
    delivered(target, outcome)
}

fn send(hwnd: HWND, message: u32, wparam: usize, lparam: isize) -> Option<isize> {
    // The supported controls receive scalar arguments only. The normal OS
    // message permission checks apply, including UIPI. No retry on timeout.
    let mut result = 0;
    let sent = unsafe {
        SendMessageTimeoutW(
            hwnd,
            message,
            WPARAM(wparam),
            LPARAM(lparam),
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT,
            MESSAGE_TIMEOUT_MS,
            Some(&mut result),
        )
    };
    (sent.0 != 0).then_some(result as isize)
}

fn delivered(target: &Target, verified: Option<bool>) -> Result<Value, ProtocolError> {
    let mut response = json!({
        "outcome": if verified == Some(true) { "worked" } else { "unknown" },
        "performed": { "grounding": "coordinates", "delivery": "pid" },
    });
    let error = if unsafe { GetForegroundWindow() } != target.foreground {
        Some(("foreground_changed", "The foreground changed during targeted delivery. Inspect the result before taking another action."))
    } else if verified.is_none() {
        Some(("delivery_uncertain", "Windows did not confirm completion of the targeted action. Inspect the result and do not replay it automatically."))
    } else {
        None
    };
    if let Some((code, message)) = error {
        response["outcome"] = json!("unknown");
        response["error"] = json!({ "code": code, "message": message });
    }
    Ok(response)
}

fn blocked(detail: &str) -> ProtocolError {
    ProtocolError::new(
        format!("{detail}. No input sent."),
        ErrorCode::CoordinateBlocked,
    )
}

fn stale() -> ProtocolError {
    ProtocolError::new(
        "The observed window, its controls, or the foreground changed. No input sent. Observe the exact target again.",
        ErrorCode::StaleLook,
    )
}

fn needs_foreground(detail: &str) -> ProtocolError {
    ProtocolError::new(
        format!("{detail}. No input sent."),
        ErrorCode::ForegroundRequired,
    )
}
