//! When did someone other than this helper last use a window? An action taken from a look that is older than that is
//! not sent, because the screenshot no longer describes the window.
//!
//! Low-level mouse and keyboard hooks, installed on the first look and removed after 30 minutes without one. Only the
//! window and the time are kept, in memory: no key codes, no positions. Input sent by this helper carries OWN_INPUT.
//! When nothing is known (hooks refused, input into an elevated window) actions go ahead.

use std::collections::HashMap;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;

/// dwExtraInfo of everything this helper sends ("TCU1").
pub const OWN_INPUT: usize = 0x5443_5531;
const IDLE: Duration = Duration::from_secs(30 * 60);
const MAX_WINDOWS: usize = 64;

/// The time of the last look while the hooks are installed.
static WATCHING: Mutex<Option<Instant>> = Mutex::new(None);
/// The window that got the last button press: the release belongs to it wherever the pointer is by then.
static PRESSED: AtomicIsize = AtomicIsize::new(0);

fn touched() -> &'static Mutex<HashMap<isize, Instant>> {
    static TOUCHED: OnceLock<Mutex<HashMap<isize, Instant>>> = OnceLock::new();
    TOUCHED.get_or_init(Mutex::default)
}

/// Call before a look starts, so that everything after it is seen.
pub fn watch() {
    let mut watching = WATCHING.lock().unwrap_or_else(|e| e.into_inner());
    let installed = watching.replace(Instant::now()).is_some();
    if installed {
        return;
    }
    let (ready, installed) = mpsc::channel();
    thread::spawn(move || run(ready));
    if installed.recv_timeout(Duration::from_millis(500)) == Ok(false) {
        *watching = None;
    }
}

pub fn since(hwnd: isize, looked_at: Instant) -> bool {
    let touched = touched().lock().unwrap_or_else(|e| e.into_inner());
    touched.get(&hwnd).is_some_and(|at| *at > looked_at)
}

fn note(window: HWND) {
    if window.is_invalid() {
        return;
    }
    let now = Instant::now();
    // A menu or dialog changes the window that owns it.
    let (root, owner) = unsafe { (GetAncestor(window, GA_ROOT), GetAncestor(window, GA_ROOTOWNER)) };
    let mut touched = touched().lock().unwrap_or_else(|e| e.into_inner());
    for window in [root, owner] {
        if !window.is_invalid() {
            touched.insert(window.0 as isize, now);
        }
    }
    while touched.len() > MAX_WINDOWS {
        let Some(oldest) = touched.iter().min_by_key(|(_, at)| **at).map(|(window, _)| *window) else { break };
        touched.remove(&oldest);
    }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
        if info.dwExtraInfo != OWN_INPUT {
            let at = |point: POINT| WindowFromPoint(point);
            match wparam.0 as u32 {
                WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN => {
                    let window = at(info.pt);
                    PRESSED.store(window.0 as isize, Ordering::Relaxed);
                    note(window);
                }
                WM_LBUTTONUP | WM_RBUTTONUP | WM_MBUTTONUP | WM_XBUTTONUP => {
                    note(HWND(PRESSED.swap(0, Ordering::Relaxed) as *mut _));
                }
                WM_MOUSEWHEEL | WM_MOUSEHWHEEL => note(at(info.pt)),
                _ => {}
            }
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN) {
        let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        // Shift, Ctrl, Alt and Win change nothing by themselves.
        let modifier = matches!(info.vkCode, 0x10..=0x12 | 0xA0..=0xA5 | 0x5B | 0x5C);
        if info.dwExtraInfo != OWN_INPUT && !modifier {
            note(GetForegroundWindow());
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

fn run(ready: mpsc::Sender<bool>) {
    unsafe {
        let instance = HINSTANCE(GetModuleHandleW(None).unwrap_or_default().0);
        let hooks = [
            SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), instance, 0),
            SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), instance, 0),
        ];
        let installed = hooks.iter().any(|hook| hook.is_ok());
        let _ = ready.send(installed);
        if !installed {
            return;
        }
        SetTimer(None, 0, 60_000, None);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            if message.message == WM_TIMER {
                let mut watching = WATCHING.lock().unwrap_or_else(|e| e.into_inner());
                if watching.is_none_or(|last| last.elapsed() > IDLE) {
                    *watching = None;
                    break;
                }
            }
        }
        for hook in hooks.into_iter().flatten() {
            let _ = UnhookWindowsHookEx(hook);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_later_input_makes_a_look_old() {
        let before = Instant::now();
        touched().lock().unwrap().insert(-42, before + Duration::from_millis(5));
        assert!(since(-42, before));
        assert!(!since(-42, before + Duration::from_millis(5)));
        assert!(!since(-43, before));
    }
}
