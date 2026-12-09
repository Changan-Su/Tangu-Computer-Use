use crate::{window, ErrorCode, ProtocolError};
use serde_json::{json, Value};
use std::{thread, time::Duration};
use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
    System::Threading::{AttachThreadInput, GetCurrentThreadId},
    UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, GetGUIThreadInfo, GetWindowRect,
        GetWindowThreadProcessId, IsWindow, IsWindowVisible, PeekMessageW, SetForegroundWindow,
        SetWindowPos, GA_ROOT, GUITHREADINFO, MSG, PM_NOREMOVE, SWP_NOACTIVATE, SWP_NOOWNERZORDER,
        SWP_NOZORDER,
    },
};

pub fn dispatch(cmd: &str, args: &Value) -> Result<Value, ProtocolError> {
    match cmd {
        "getFrontmost" => Ok(json!({ "pid": window::foreground_pid() })),
        "focusDesktopWindow" => {
            let expected = args["expectedForegroundPid"].as_u64();
            let focused = exact_window(args)?.is_some_and(|target| {
                (unsafe { IsWindowVisible(target).as_bool() }) && focus(target, expected)
            });
            Ok(json!({ "focused": focused }))
        }
        "dockCandidates" => candidates(args),
        "dockProbe" => Ok(exact_window(args)?
            .map(probe)
            .unwrap_or_else(|| json!({ "exists": false }))),
        "setWindowFrame" => {
            let moved = exact_window(args)?
                .filter(|&target| window::can_raise_for_input(target))
                .is_some_and(|target| set_frame(target, args));
            Ok(json!({ "moved": moved }))
        }
        "selection" => Ok(exact_window(args)?
            .filter(|&target| window::can_raise_for_input(target))
            .map(read_selection)
            .unwrap_or_else(|| json!({}))),
        _ => Err(ProtocolError::new(
            "Unsupported desktop-window command",
            ErrorCode::UnsupportedCommand,
        )),
    }
}

fn number(args: &Value, field: &str) -> Result<u64, ProtocolError> {
    args[field]
        .as_u64()
        .filter(|&value| value != 0)
        .ok_or_else(|| ProtocolError::new(format!("Invalid {field}"), ErrorCode::InvalidRequest))
}

fn exact_window(args: &Value) -> Result<Option<HWND>, ProtocolError> {
    let pid = number(args, "pid")?;
    let target = HWND(number(args, "windowId")? as usize as *mut _);
    let mut owner = 0;
    unsafe {
        Ok((IsWindow(target).as_bool()
            && GetAncestor(target, GA_ROOT) == target
            && GetWindowThreadProcessId(target, Some(&mut owner)) != 0
            && pid == u64::from(owner))
        .then_some(target))
    }
}

fn candidates(args: &Value) -> Result<Value, ProtocolError> {
    let snapshot = window::list_named_windows(&mut crate::refs::RefStore::new(), None, true)?;
    let excluded = args["excludePids"].as_array();
    let windows = snapshot["windows"].as_array().into_iter().flatten().filter_map(|item| {
        let kind = item["kind"].as_str()?;
        let title = item["title"].as_str()?;
        let pid = item["pid"].as_u64()?;
        let id = item["windowId"].as_u64()?;
        let target = HWND(id as usize as *mut _);
        let style = item["metadata"]["exStyle"].as_u64().unwrap_or(0);
        if title.is_empty() || pid == 0 || excluded.is_some_and(|list| list.iter().any(|v| v.as_u64() == Some(pid)))
            || item["isOnscreen"].as_bool() != Some(true) || !matches!(kind, "window" | "dialog")
            || style & 0x80 != 0 || !window::can_raise_for_input(target) { return None; }
        let rect = frame(target)?;
        if rect.right - rect.left < 100 || rect.bottom - rect.top < 80 { return None; }
        Some(json!({
            "windowId": id, "pid": pid, "title": title,
            "app": item["metadata"]["appDisplayName"].as_str().unwrap_or(item["appName"].as_str()?),
            "x": rect.left, "y": rect.top, "w": rect.right - rect.left, "h": rect.bottom - rect.top
        }))
    }).take(40).collect::<Vec<_>>();
    Ok(json!({ "windows": windows }))
}

fn frame(target: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    let dwm = unsafe {
        DwmGetWindowAttribute(
            target,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
    };
    if dwm.is_err() || rect.left >= rect.right || rect.top >= rect.bottom {
        unsafe { GetWindowRect(target, &mut rect) }.ok()?;
    }
    Some(rect)
}

fn probe(target: HWND) -> Value {
    let Some(rect) = frame(target) else {
        return json!({ "exists": false });
    };
    json!({
        "exists": true, "onScreen": window::can_raise_for_input(target),
        "x": rect.left, "y": rect.top, "w": rect.right - rect.left, "h": rect.bottom - rect.top,
        "frontPid": window::foreground_pid(),
    })
}

fn set_frame(target: HWND, args: &Value) -> bool {
    let integer = |key| args[key].as_i64().and_then(|x| i32::try_from(x).ok());
    let (Some(x), Some(y)) = (integer("x"), integer("y")) else {
        return false;
    };
    let mut outer = RECT::default();
    let Some(visible) = frame(target) else {
        return false;
    };
    if unsafe { GetWindowRect(target, &mut outer) }.is_err() {
        return false;
    }
    // SetWindowPos uses the invisible sizing border as well. Include these
    // margins so the visible frame ends exactly at the panel seam.
    let left = visible.left - outer.left;
    let top = visible.top - outer.top;
    let mut flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER;
    let (width, height) = match (integer("width"), integer("height")) {
        (Some(w), Some(h)) if w > 0 && h > 0 => (
            w.saturating_add(left + outer.right - visible.right),
            h.saturating_add(top + outer.bottom - visible.bottom),
        ),
        (None, None) if args["width"].is_null() && args["height"].is_null() => {
            flags |= windows::Win32::UI::WindowsAndMessaging::SWP_NOSIZE;
            (0, 0)
        }
        _ => return false,
    };
    unsafe {
        SetWindowPos(
            target,
            HWND::default(),
            x.saturating_sub(left),
            y.saturating_sub(top),
            width,
            height,
            flags,
        )
    }
    .is_ok()
}

fn read_selection(target: HWND) -> Value {
    let thread = unsafe { GetWindowThreadProcessId(target, None) };
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    let focused = if unsafe {
        GetGUIThreadInfo(thread, &mut info).is_ok()
            && !info.hwndFocus.is_invalid()
            && GetAncestor(info.hwndFocus, GA_ROOT) == target
    } {
        info.hwndFocus
    } else {
        target
    };
    crate::uia::dock_selection(target, focused).unwrap_or_else(|_| json!({}))
}

fn focus(target: HWND, expected: Option<u64>) -> bool {
    if unsafe { GetForegroundWindow() == target } {
        return true;
    }
    let permitted = || expected.is_none_or(|pid| window::foreground_pid() == Some(pid));
    if !permitted() {
        return false;
    }
    unsafe {
        let _ = SetForegroundWindow(target);
    }
    if observe_focus(target, &permitted) {
        return true;
    }
    if !permitted() {
        return false;
    }
    // The current foreground queue may deny a cross-process activation. Use its
    // input queue for the handoff, then detach without emitting a click or key.
    let current = unsafe { GetCurrentThreadId() };
    let foreground = unsafe { GetForegroundWindow() };
    let front_thread = unsafe { GetWindowThreadProcessId(foreground, None) };
    if front_thread == 0 || front_thread == current {
        return false;
    }
    let mut message = MSG::default();
    unsafe {
        let _ = PeekMessageW(&mut message, HWND::default(), 0, 0, PM_NOREMOVE);
    }
    if unsafe { AttachThreadInput(current, front_thread, true).as_bool() } {
        if permitted() {
            unsafe {
                let _ = SetForegroundWindow(target);
            }
        }
        unsafe {
            let _ = AttachThreadInput(current, front_thread, false);
        }
    }
    observe_focus(target, &permitted)
}

fn observe_focus(target: HWND, permitted: &impl Fn() -> bool) -> bool {
    for _ in 0..8 {
        if unsafe { GetForegroundWindow() == target } {
            return true;
        }
        if !permitted() {
            return false;
        }
        thread::sleep(Duration::from_millis(10));
    }
    unsafe { GetForegroundWindow() == target }
}
