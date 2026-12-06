//! The action indicator is a separate, input-transparent window. Its z-order
//! follows the target so an obscuring application also obscures the indicator.
use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::{mpsc, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::*;

pub const WINDOW_CLASS: &str = "TanguComputerUseOverlay";
const KEY: COLORREF = COLORREF(0x010203);
const FOLLOW: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, PartialEq)]
struct Paint {
    fill: COLORREF,
    edge: COLORREF,
    point: Option<(i32, i32)>,
    scale: i32,
}

thread_local! {
    static PAINT: Cell<Option<Paint>> = const { Cell::new(None) };
}

struct Action {
    hwnd: isize,
    pid: u32,
    run: Option<String>,
    paint: Paint,
    reduced_motion: bool,
    started: Instant,
    completed: Option<Instant>,
    ended: Option<Instant>,
}

enum Event {
    Show(Action),
    Completed(Instant, bool),
    Disable,
    End(Option<String>),
}

static SENDER: OnceLock<Option<mpsc::Sender<Event>>> = OnceLock::new();

fn send(event: Event) {
    let sender = SENDER.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("cu-window-overlay".into())
            .spawn(move || run(rx))
            .ok()?;
        Some(tx)
    });
    if let Some(tx) = sender {
        let _ = tx.send(event);
    }
}

fn rgb(text: Option<&str>) -> Option<u32> {
    let hex = text?.strip_prefix('#')?;
    (hex.len() == 6)
        .then(|| u32::from_str_radix(hex, 16).ok())
        .flatten()
}

fn color(rgb: u32) -> COLORREF {
    let value = COLORREF(((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >> 16));
    if value == KEY {
        COLORREF(KEY.0 + 1)
    } else {
        value
    }
}

fn contrast(rgb: u32) -> u32 {
    let linear = |channel: u32| {
        let v = f64::from(channel & 255) / 255.0;
        if v <= 0.04045 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    let light = 0.2126 * linear(rgb >> 16) + 0.7152 * linear(rgb >> 8) + 0.0722 * linear(rgb);
    if light < 0.28 {
        0xffffff
    } else {
        0x1c1b1f
    }
}

/// Window-relative physical pixels remain valid when the window moves.
pub fn start(args: &Value, hwnd: isize, pid: u64, point: Option<(i32, i32)>) -> Option<Instant> {
    if args["cursorOverlay"].as_bool() != Some(true) {
        if args["cursorOverlay"] == false && SENDER.get().is_some() {
            send(Event::Disable);
        }
        return None;
    }
    let pid = u32::try_from(pid).ok()?;
    let started = Instant::now();
    let fill = rgb(args["overlayStyle"]["fill"].as_str()).unwrap_or(0x2c5f9e);
    let edge = rgb(args["overlayStyle"]["edge"].as_str()).unwrap_or_else(|| contrast(fill));
    send(Event::Show(Action {
        hwnd,
        pid,
        run: args["runId"].as_str().map(str::to_owned),
        paint: Paint {
            fill: color(fill),
            edge: color(edge),
            point,
            scale: 1,
        },
        reduced_motion: args["reduceMotion"].as_bool() == Some(true),
        started,
        completed: None,
        ended: None,
    }));
    Some(started)
}

pub fn complete(started: Option<Instant>, delivered: bool) {
    if let Some(started) = started {
        send(Event::Completed(started, delivered));
    }
}

pub fn end(run: Option<&str>) {
    send(Event::End(run.map(str::to_owned)));
}

fn opacity(action: &Action, now: Instant) -> u8 {
    let elapsed = now.duration_since(action.started).as_secs_f32();
    let in_turn = action.run.is_some();
    let since_completion = action
        .completed
        .map(|t| now.duration_since(t).as_secs_f32());
    let steady = if in_turn && since_completion.is_some_and(|s| s >= 0.3) {
        125.0
    } else {
        255.0
    };
    let remaining = match action.ended {
        Some(end) => 1.4 - now.duration_since(end).as_secs_f32(),
        None if in_turn || since_completion.is_none() => 45.4 - since_completion.unwrap_or(elapsed),
        None => 2.4 - since_completion.unwrap_or_default(),
    };
    if remaining <= 0.0 {
        return 0;
    }
    if action.reduced_motion {
        return steady as u8;
    }
    (steady * (remaining / 0.4).min(1.0) * ((elapsed + 0.05) / 0.2).min(1.0)) as u8
}

fn run(rx: mpsc::Receiver<Event>) {
    let mut current: Option<Action> = None;
    let mut window: Option<Indicator> = None;
    let mut ended_runs = VecDeque::new();
    loop {
        let event = if current.is_some() {
            match rx.recv_timeout(FOLLOW) {
                Ok(e) => Some(e),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(_) => break,
            }
        } else {
            rx.recv().ok()
        };
        match event {
            Some(Event::Show(new)) => {
                if !new.run.as_ref().is_some_and(|r| ended_runs.contains(r)) {
                    current = Some(new);
                }
            }
            Some(Event::End(id)) => {
                if let Some(active) = &mut current {
                    if active.run == id {
                        active.ended.get_or_insert_with(Instant::now);
                    }
                }
                if let Some(id) = id {
                    if !ended_runs.contains(&id) {
                        if ended_runs.len() >= 64 {
                            ended_runs.pop_front();
                        }
                        ended_runs.push_back(id);
                    }
                }
            }
            Some(Event::Completed(started, delivered)) => {
                if let Some(active) = &mut current {
                    if active.started == started {
                        if delivered {
                            active.completed = Some(Instant::now());
                        } else {
                            current = None;
                        }
                    }
                }
            }
            Some(Event::Disable) => current = None,
            None if current.is_none() => break,
            None => {}
        }
        unsafe {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = DispatchMessageW(&msg);
            }
            let visible = current.as_ref().is_some_and(|a| {
                let alpha = opacity(a, Instant::now());
                if alpha == 0 {
                    return false;
                }
                let Some((target, bounds, raw)) = bounds(a) else {
                    return false;
                };
                if window.is_none() {
                    window = Indicator::new();
                }
                window
                    .as_mut()
                    .is_some_and(|w| w.place(target, bounds, raw, a.paint, alpha))
            });
            if !visible {
                window = None;
                current = None;
            }
        }
    }
}

unsafe fn bounds(action: &Action) -> Option<(HWND, RECT, RECT)> {
    let hwnd = HWND(action.hwnd as *mut _);
    let mut pid = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid != action.pid || !crate::window::can_raise_for_input(hwnd) {
        return None;
    }
    let mut raw = RECT::default();
    GetWindowRect(hwnd, &mut raw).ok()?;
    let mut frame = raw;
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        (&mut frame as *mut RECT).cast(),
        std::mem::size_of::<RECT>() as u32,
    )
    .is_err()
    {
        frame = raw;
    }
    (frame.right > frame.left && frame.bottom > frame.top).then_some((hwnd, frame, raw))
}

struct Indicator {
    hwnd: HWND,
    target: HWND,
    rect: RECT,
    alpha: u8,
}

impl Indicator {
    unsafe fn new() -> Option<Self> {
        let class = w!("TanguComputerUseOverlay");
        let instance = HINSTANCE(GetModuleHandleW(None).ok()?.0);
        let _ = RegisterClassW(&WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            lpszClassName: class,
            ..Default::default()
        });
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            class,
            None,
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            instance,
            None,
        )
        .ok()?;
        Some(Self {
            hwnd,
            target: HWND::default(),
            rect: RECT::default(),
            alpha: 0,
        })
    }

    unsafe fn place(
        &mut self,
        target: HWND,
        frame: RECT,
        raw: RECT,
        mut paint: Paint,
        alpha: u8,
    ) -> bool {
        paint.scale = ((GetDpiForWindow(target).max(96) + 48) / 96) as i32;
        paint.point = paint.point.and_then(|(x, y)| {
            let x = x.checked_add(raw.left)?.checked_sub(frame.left)?;
            let y = y.checked_add(raw.top)?.checked_sub(frame.top)?;
            ((0..frame.right - frame.left).contains(&x)
                && (0..frame.bottom - frame.top).contains(&y))
            .then_some((x, y))
        });
        let changed = PAINT.with(|p| p.replace(Some(paint)) != Some(paint));
        if alpha != self.alpha {
            if SetLayeredWindowAttributes(self.hwnd, KEY, alpha, LWA_ALPHA | LWA_COLORKEY).is_err()
            {
                return false;
            }
            self.alpha = alpha;
        }
        let above = GetWindow(target, GW_HWNDPREV).unwrap_or_default();
        let topmost = |hwnd| GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0 != 0;
        let mut flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW;
        let mut after = above;
        if above == self.hwnd {
            flags |= SWP_NOZORDER;
        } else if topmost(target) && (above.is_invalid() || !topmost(above)) {
            after = HWND_TOPMOST;
        } else if !topmost(target) && (above.is_invalid() || topmost(above)) {
            after = if topmost(self.hwnd) {
                HWND_NOTOPMOST
            } else {
                HWND_TOP
            };
        }
        let moved = self.rect != frame || self.target != target;
        if moved || above != self.hwnd {
            if SetWindowPos(
                self.hwnd,
                after,
                frame.left,
                frame.top,
                frame.right - frame.left,
                frame.bottom - frame.top,
                flags,
            )
            .is_err()
            {
                return false;
            }
            self.rect = frame;
            self.target = target;
        }
        if moved || changed {
            let _ = InvalidateRect(self.hwnd, None, false);
            let _ = UpdateWindow(self.hwnd);
        }
        true
    }
}

impl Drop for Indicator {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let dc = BeginPaint(hwnd, &mut ps);
            let mut rect = RECT::default();
            if GetClientRect(hwnd, &mut rect).is_ok() {
                draw(dc, rect, PAINT.with(Cell::get));
            }
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

unsafe fn draw(dc: HDC, mut frame: RECT, paint: Option<Paint>) {
    let brush = HBRUSH(GetStockObject(DC_BRUSH).0);
    SetDCBrushColor(dc, KEY);
    FillRect(dc, &frame, brush);
    let Some(style) = paint else { return };
    for (color, width) in [(style.edge, style.scale), (style.fill, 2 * style.scale)] {
        SetDCBrushColor(dc, color);
        for _ in 0..width {
            FrameRect(dc, &frame, brush);
            frame.left += 1;
            frame.top += 1;
            frame.right -= 1;
            frame.bottom -= 1;
        }
    }
    if let Some((x, y)) = style.point {
        let s = style.scale;
        let vertices = [
            (0, 0),
            (0, 17),
            (4, 13),
            (7, 19),
            (10, 17),
            (7, 11),
            (13, 11),
        ]
        .map(|(a, b)| POINT {
            x: x + a * s,
            y: y + b * s,
        });
        let prev_pen = SelectObject(dc, GetStockObject(DC_PEN));
        let prev_brush = SelectObject(dc, brush);
        SetDCPenColor(dc, style.edge);
        SetDCBrushColor(dc, style.fill);
        let _ = Polygon(dc, &vertices);
        SelectObject(dc, prev_brush);
        SelectObject(dc, prev_pen);
    }
}
