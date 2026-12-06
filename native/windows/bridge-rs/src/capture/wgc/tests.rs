use std::sync::mpsc;

use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, PAINTSTRUCT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::*;

use super::*;

unsafe extern "system" fn fixture_window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            let dc = BeginPaint(hwnd, &mut paint);
            let mut left = RECT::default();
            if GetClientRect(hwnd, &mut left).is_ok() {
                let mut right = left;
                left.right /= 2;
                right.left = left.right;
                for (rect, color) in [(left, COLORREF(0x197cd1)), (right, COLORREF(0xce7640))] {
                    let brush = CreateSolidBrush(color);
                    FillRect(dc, &rect, brush);
                    let _ = DeleteObject(brush);
                }
            }
            let _ = EndPaint(hwnd, &paint);
            LRESULT(0)
        }
        // The fixture deliberately provides no pixels to GDI PrintWindow.
        WM_PRINT | WM_PRINTCLIENT => LRESULT(0),
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

#[test]
#[ignore = "requires an interactive Windows desktop and Windows Graphics Capture"]
fn captures_gpu_composited_window_pixels_without_activation() {
    unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }.unwrap();
    let (ready, window) = mpsc::sync_channel(1);
    let (stop, done) = mpsc::channel();
    let foreground = unsafe { GetForegroundWindow() };
    let fixture = thread::spawn(move || unsafe {
        let instance = HINSTANCE(GetModuleHandleW(None).unwrap().0);
        let class = w!("TanguWgcCaptureFixture");
        assert_ne!(
            RegisterClassW(&WNDCLASSW {
                hInstance: instance,
                lpszClassName: class,
                lpfnWndProc: Some(fixture_window_proc),
                ..Default::default()
            }),
            0
        );
        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            class,
            w!("Tangu WGC capture fixture"),
            WS_OVERLAPPEDWINDOW,
            36,
            72,
            260,
            168,
            None,
            None,
            instance,
            None,
        )
        .unwrap();
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = windows::Win32::Graphics::Gdi::UpdateWindow(hwnd);
        if ready.send(hwnd.0 as usize).is_ok() {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut message = MSG::default();
            while Instant::now() < deadline {
                while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                match done.recv_timeout(FRAME_POLL_INTERVAL) {
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    _ => break,
                }
            }
        }
        DestroyWindow(hwnd).unwrap();
        UnregisterClassW(class, instance).unwrap();
    });
    let hwnd = HWND(window.recv_timeout(Duration::from_secs(3)).unwrap() as *mut c_void);
    let result = (|| unsafe {
        let geometry = Geometry::read(hwnd)?;
        let width = geometry.window.right - geometry.window.left;
        let height = geometry.window.bottom - geometry.window.top;
        let pixels = capture(hwnd, width, height)?;
        let mut client = RECT::default();
        GetClientRect(hwnd, &mut client).unwrap();
        let colors = [client.right / 4, client.right * 3 / 4].map(|x| {
            let mut point = windows::Win32::Foundation::POINT {
                x,
                y: client.bottom / 2,
            };
            assert!(windows::Win32::Graphics::Gdi::ClientToScreen(hwnd, &mut point).as_bool());
            let offset = ((point.y - geometry.window.top) * width + point.x - geometry.window.left)
                as usize
                * 4;
            <[u8; 3]>::try_from(&pixels[offset..offset + 3]).unwrap()
        });
        Ok::<_, ProtocolError>((pixels.len(), width as usize * height as usize * 4, colors))
    })();
    let _ = stop.send(());
    fixture.join().unwrap();
    let (captured_size, expected_size, colors) = result.unwrap();
    assert_eq!(captured_size, expected_size);
    eprintln!("WGC returned {captured_size} bytes, sampled client colors {colors:?}");
    assert_eq!(colors, [[0x19, 0x7c, 0xd1], [0xce, 0x76, 0x40]]);
    assert_eq!(unsafe { GetForegroundWindow() }, foreground);
}
