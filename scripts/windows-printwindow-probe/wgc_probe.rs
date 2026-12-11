// The manual P1 workflow copies this binary source into the native crate's src/bin.
// It calls the actual WGC adapter without the product's PrintWindow or UIA fallbacks.
#[path = "../error.rs"]
mod error;
#[path = "../winrt.rs"]
mod winrt;
#[path = "../capture/wgc.rs"]
mod wgc;

use std::ffi::c_void;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

fn main() {
    assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
    assert_eq!(std::env::var("RUNNER_ENVIRONMENT").as_deref(), Ok("github-hosted"));
    assert_eq!(std::env::var("CU_PRINTWINDOW_DEDICATED_DESKTOP").as_deref(), Ok("true"));
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let [hwnd, pid, width, height, pixels, reason] = arguments.as_slice() else {
        std::process::exit(2);
    };
    let window = HWND(hwnd.parse::<usize>().unwrap() as *mut c_void);
    let mut actual_pid = 0;
    let tid = unsafe { GetWindowThreadProcessId(window, Some(&mut actual_pid)) };
    assert_ne!(tid, 0);
    assert_eq!(actual_pid, pid.parse::<u32>().unwrap());
    match wgc::capture(window, width.parse().unwrap(), height.parse().unwrap()) {
        Ok(data) => std::fs::write(pixels, data).unwrap(),
        Err(error) => {
            std::fs::write(reason, error.to_string()).unwrap();
            std::process::exit(1);
        }
    }
}
