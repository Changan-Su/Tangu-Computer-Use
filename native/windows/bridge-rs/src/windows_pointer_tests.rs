use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::Duration;

use windows::core::w;
use windows::Win32::Foundation::{HINSTANCE, HMODULE, LRESULT};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::*;

use super::*;

static PRESSES: AtomicUsize = AtomicUsize::new(0);
static FIXTURE_LOCK: Mutex<()> = Mutex::new(());

unsafe extern "system" fn fixture_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_COMMAND && (wparam.0 & 0xffff) == 101 && wparam.0 >> 16 == 0 {
        PRESSES.fetch_add(1, Ordering::SeqCst);
        LRESULT(0)
    } else {
        DefWindowProcW(hwnd, message, wparam, lparam)
    }
}

struct Fixture {
    root: HWND,
    stop: mpsc::Sender<()>,
    worker: Option<thread::JoinHandle<()>>,
}

impl Fixture {
    fn start(no_activate: bool) -> Self {
        let (ready, receiver) = mpsc::sync_channel(1);
        let (stop, done) = mpsc::channel();
        let worker = thread::spawn(move || unsafe {
            let HMODULE(instance) = GetModuleHandleW(None).unwrap();
            let instance = HINSTANCE(instance);
            let class = w!("TanguScopedPointerFixture");
            assert_ne!(
                RegisterClassW(&WNDCLASSW {
                    hInstance: instance,
                    lpszClassName: class,
                    lpfnWndProc: Some(fixture_proc),
                    ..Default::default()
                }),
                0
            );
            let root_style = if no_activate {
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
            } else {
                WS_EX_TOOLWINDOW
            };
            let root = CreateWindowExW(
                root_style,
                class,
                w!("Scoped pointer target"),
                WS_OVERLAPPEDWINDOW,
                32,
                72,
                240,
                210,
                None,
                None,
                instance,
                None,
            )
            .unwrap();
            let cover = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE,
                class,
                w!("Scoped pointer cover"),
                WS_POPUP,
                29,
                69,
                248,
                218,
                None,
                None,
                instance,
                None,
            )
            .unwrap();
            let _ = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("Button"),
                w!("Press fixture"),
                WS_CHILD | WS_VISIBLE,
                12,
                12,
                96,
                32,
                root,
                HMENU(101usize as *mut _),
                instance,
                None,
            )
            .unwrap();
            let list = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("ListBox"),
                w!("List fixture"),
                WS_CHILD | WS_VISIBLE | WS_VSCROLL,
                12,
                56,
                154,
                102,
                root,
                HMENU(102usize as *mut _),
                instance,
                None,
            )
            .unwrap();
            for _ in 0..20 {
                SendMessageW(
                    list,
                    LB_ADDSTRING,
                    WPARAM(0),
                    LPARAM(w!("A distinct list row").as_ptr() as isize),
                );
            }
            let _ = ShowWindow(root, SW_SHOWNOACTIVATE);
            let _ = ShowWindow(cover, SW_SHOWNOACTIVATE);
            ready.send(root.0 as isize).unwrap();
            let mut message = MSG::default();
            loop {
                while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                match done.recv_timeout(Duration::from_millis(10)) {
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    _ => break,
                }
            }
            DestroyWindow(cover).unwrap();
            DestroyWindow(root).unwrap();
            UnregisterClassW(class, instance).unwrap();
        });
        let root = HWND(receiver.recv_timeout(Duration::from_secs(3)).unwrap() as *mut _);
        Self {
            root,
            stop,
            worker: Some(worker),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            worker.join().unwrap();
        }
    }
}

#[test]
#[ignore = "requires a dedicated interactive Windows desktop"]
fn covered_native_controls_receive_only_verified_target_messages() {
    let _guard = FIXTURE_LOCK.lock().unwrap();
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let initial_foreground = unsafe { GetForegroundWindow() };
    let fixture = Fixture::start(true);
    let mut root_rect = RECT::default();
    unsafe { GetWindowRect(fixture.root, &mut root_rect) }.unwrap();
    let frame = (
        f64::from(root_rect.left),
        f64::from(root_rect.top),
        f64::from(root_rect.right - root_rect.left),
        f64::from(root_rect.bottom - root_rect.top),
    );
    // The observed screenshot is half-size. Prove scale and target-relative
    // coordinate mapping, and that physical hit testing would hit the cover.
    let image = (frame.2 / 2.0, frame.3 / 2.0);
    let pid = u64::from(std::process::id());
    let send_action = |kind: &str, client_y: i32, params, owner, frame| {
        let mut point = POINT { x: 38, y: client_y };
        assert!(unsafe { ClientToScreen(fixture.root, &mut point).as_bool() });
        let hit = unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) };
        assert_ne!(
            hit, fixture.root,
            "The selected HWND is not physically hit-testable"
        );
        let parsed = ParsedActRequest {
            look_id: "fixture-look".to_owned(),
            pid: Some(owner),
            action: kind.to_owned(),
            policy: "background".to_owned(),
            params,
            target: ActTarget::Point {
                x: f64::from(point.x - root_rect.left) / 2.0,
                y: f64::from(point.y - root_rect.top) / 2.0,
            },
        };
        act(&parsed, fixture.root.0 as isize, pid, frame, image)
    };
    let refused = send_action("click", 28, json!({"clickCount":2}), pid, frame).unwrap_err();
    assert_eq!(refused.code, ErrorCode::ForegroundRequired);
    let stale_pid = send_action("click", 28, json!({}), pid + 1, frame).unwrap_err();
    assert_eq!(stale_pid.code, ErrorCode::StaleLook);
    let stale_frame = (frame.0 + 1.0, frame.1, frame.2, frame.3);
    let stale_geometry = send_action("click", 28, json!({}), pid, stale_frame).unwrap_err();
    assert_eq!(stale_geometry.code, ErrorCode::StaleLook);
    assert_eq!(PRESSES.load(Ordering::SeqCst), 0);

    let click = send_action("click", 28, json!({"clickCount":1}), pid, frame).unwrap();
    assert_eq!(click["performed"]["delivery"], "pid");
    assert_eq!(click["outcome"], "unknown");
    assert!(click.get("error").is_none(), "{click}");
    assert_eq!(PRESSES.load(Ordering::SeqCst), 1);
    let scroll = send_action("scroll", 80, json!({"scrollY":3}), pid, frame).unwrap();
    assert_eq!(scroll["performed"]["delivery"], "pid");
    assert_eq!(scroll["outcome"], "worked", "{scroll}");
    assert_eq!(unsafe { GetForegroundWindow() }, initial_foreground);
}

#[test]
#[ignore = "requires a dedicated interactive Windows desktop"]
fn ordinary_button_requests_foreground_without_delivering_click() {
    let _guard = FIXTURE_LOCK.lock().unwrap();
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let initial_foreground = unsafe { GetForegroundWindow() };
    let fixture = Fixture::start(false);
    let mut root_rect = RECT::default();
    unsafe { GetWindowRect(fixture.root, &mut root_rect) }.unwrap();
    let width = f64::from(root_rect.right - root_rect.left);
    let height = f64::from(root_rect.bottom - root_rect.top);
    let mut point = POINT { x: 38, y: 28 };
    assert!(unsafe { ClientToScreen(fixture.root, &mut point).as_bool() });
    let pid = u64::from(std::process::id());
    let before = PRESSES.load(Ordering::SeqCst);
    let mut request = ParsedActRequest {
        look_id: "fixture-look".to_owned(),
        pid: Some(pid),
        action: "click".to_owned(),
        policy: "background".to_owned(),
        params: json!({}),
        target: ActTarget::Point {
            x: f64::from(point.x - root_rect.left),
            y: f64::from(point.y - root_rect.top),
        },
    };
    let refused = act(
        &request,
        fixture.root.0 as isize,
        pid,
        (
            f64::from(root_rect.left),
            f64::from(root_rect.top),
            width,
            height,
        ),
        (width, height),
    )
    .unwrap_err();
    assert_eq!(refused.code, ErrorCode::ForegroundRequired);
    assert_eq!(PRESSES.load(Ordering::SeqCst), before);
    request.action = "scroll".to_owned();
    request.params = json!({ "scrollY": 3 });
    request.target = ActTarget::Point {
        x: f64::from(point.x - root_rect.left),
        y: f64::from(point.y - root_rect.top + 52),
    };
    let result = act(
        &request,
        fixture.root.0 as isize,
        pid,
        (
            f64::from(root_rect.left),
            f64::from(root_rect.top),
            width,
            height,
        ),
        (width, height),
    )
    .unwrap();
    assert_eq!(result["outcome"], "worked", "{result}");
    assert_eq!(unsafe { GetForegroundWindow() }, initial_foreground);
}
