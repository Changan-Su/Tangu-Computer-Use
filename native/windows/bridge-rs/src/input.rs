use serde_json::{json, Value};

use crate::error::{ErrorCode, ProtocolError};

#[derive(Debug, Clone, PartialEq)]
pub enum ActTarget {
    Ref(String),
    Point { x: f64, y: f64 },
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedActRequest {
    pub look_id: String,
    pub pid: Option<u64>,
    pub action: String,
    pub policy: String,
    pub target: ActTarget,
    pub params: Value,
}

pub fn parse_act_request(args: &Value) -> Result<ParsedActRequest, ProtocolError> {
    let look_id = args
        .get("lookId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("act requires lookId"))?
        .to_owned();
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("act requires action"))?
        .to_owned();
    let policy = args
        .get("policy")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_owned();
    let target_value = args
        .get("target")
        .ok_or_else(|| invalid("act requires target"))?;
    let target = if let Some(reference) = target_value.get("ref").and_then(Value::as_str) {
        ActTarget::Ref(reference.to_owned())
    } else if let (Some(x), Some(y)) = (
        target_value.get("x").and_then(Value::as_f64),
        target_value.get("y").and_then(Value::as_f64),
    ) {
        ActTarget::Point { x, y }
    } else {
        return Err(invalid("act target must include ref or x/y"));
    };
    Ok(ParsedActRequest {
        look_id,
        pid: args.get("pid").and_then(Value::as_u64),
        action,
        policy,
        target,
        params: args.get("params").cloned().unwrap_or_else(|| json!({})),
    })
}

pub fn policy_allows_raw_input(request: &ParsedActRequest) -> Result<(), ProtocolError> {
    if request.policy != "foreground" {
        Err(ProtocolError::new(
            "Background policy blocks global Windows coordinate/raw input grounding",
            if request.policy == "ax_only" {
                ErrorCode::CoordinateBlocked
            } else {
                ErrorCode::ForegroundRequired
            },
        ))
    } else {
        Ok(())
    }
}

pub fn response_with_delta(mut response: Value, source: &str, delta: Vec<Value>) -> Value {
    if !response
        .get("performed")
        .map(Value::is_object)
        .unwrap_or(false)
    {
        response["performed"] = json!({});
    }
    response["performed"]["deltaSource"] = json!(source);
    if !delta.is_empty() {
        response["rootDelta"] = Value::Array(delta);
    }
    response
}

pub fn open_browser_location(hwnd: isize, url: &str) -> Result<(), ProtocolError> {
    #[cfg(not(windows))]
    {
        let _ = (hwnd, url);
        Ok(())
    }
    #[cfg(windows)]
    {
        native::open_browser_location(hwnd, url)
    }
}

pub fn act(args: &Value, hwnd: isize) -> Result<Value, ProtocolError> {
    let request = parse_act_request(args)?;
    let grounding = args
        .get("resolvedPoint")
        .map(|_| "coordinates")
        .unwrap_or("description");

    if matches!(
        request.action.as_str(),
        "typeText" | "keypress" | "drag" | "moveMouse"
    ) {
        policy_allows_raw_input(&request)?;
    }
    if grounding == "coordinates" {
        policy_allows_raw_input(&request)?;
    }

    #[cfg(not(windows))]
    {
        Ok(json!({
            "outcome": "unknown",
            "performed": { "grounding": grounding, "delivery": if grounding == "description" { "ax" } else { "hid" } },
            "evidence": { "platform": "non-windows-test-stub" }
        }))
    }

    #[cfg(windows)]
    {
        native::act(&request, args, grounding, hwnd)
    }
}

fn invalid(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(message.into(), ErrorCode::InvalidRequest)
}

// SendInput absolute coordinates address the whole physical virtual desktop,
// including monitors left of the primary. Aim at the centre of each pixel.
#[cfg(any(windows, test))]
fn absolute_axis(pixel: i32, origin: i32, extent: i32) -> i32 {
    (((pixel as i64 - origin as i64) * 65536 + 32768) / extent as i64)
        .clamp(0, 65535) as i32
}

#[cfg(any(windows, test))]
fn drag_motion(points: &[(i32, i32)]) -> Vec<(i32, i32)> {
    let mut motion = Vec::new();
    for segment in points.windows(2) {
        let (x, y) = segment[0];
        let dx = segment[1].0 as f64 - x as f64;
        let dy = segment[1].1 as f64 - y as f64;
        // Small initial movements let native drag sources enter their drag loop
        // before the pointer reaches the destination. Preserve every vertex.
        let steps = (dx.hypot(dy) / 12.0).ceil().clamp(1.0, 64.0) as usize;
        for step in 1..=steps {
            let fraction = step as f64 / steps as f64;
            motion.push(((x as f64 + dx * fraction).round() as i32,
                         (y as f64 + dy * fraction).round() as i32));
        }
    }
    motion
}

// Windows 11 Notepad stalls after a word boundary (whitespace or punctuation)
// and then resolves every queued VK_PACKET to the newest injected character, so
// text typed through SendInput drops and repeats characters. Standard Win32 edit
// controls take WM_CHAR posted to the focused control instead: the character
// travels in the message and stays in order however long the stall lasts.
// Other controls get one paced SendInput per character, with a longer wait after
// each boundary. That lowers the failure rate but cannot rule it out.
// Surrogate pairs stay together.
//
// Posted messages can be processed ahead of SendInput events still queued for
// the same thread, so a click or Ctrl+A that prepares the field must settle
// before focus is sampled and characters are posted.
#[cfg(any(windows, test))]
const TEXT_INPUT_GAP_MS: u64 = 10;
#[cfg(any(windows, test))]
const TEXT_BOUNDARY_GAP_MS: u64 = 150;
#[cfg(any(windows, test))]
const INPUT_SETTLE_MS: u64 = 400;
// The client gives an action 15 s by default; stop typing well before it
// abandons the reply so nothing keeps arriving after a reported timeout.
const COMMAND_BUDGET_MS: u64 = 12_000;
#[cfg(any(windows, test))]
const DEADLINE_MARGIN_MS: u64 = 1_000;

// A request runs start to finish on one worker thread while other workers keep
// serving live-view frames, so each thread keeps the deadline of its own command.
thread_local! {
    static COMMAND_DEADLINE: std::cell::Cell<Option<std::time::Instant>> = const { std::cell::Cell::new(None) };
}

pub fn start_command() {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(COMMAND_BUDGET_MS);
    COMMAND_DEADLINE.with(|current| current.set(Some(deadline)));
}

#[cfg(any(windows, test))]
fn command_deadline() -> std::time::Instant {
    COMMAND_DEADLINE
        .with(|current| current.get())
        .unwrap_or_else(|| std::time::Instant::now() + std::time::Duration::from_millis(COMMAND_BUDGET_MS))
}

#[cfg(any(windows, test))]
fn accepts_posted_chars(class: &str) -> bool {
    let class = class.to_ascii_lowercase();
    class == "edit" || class.starts_with("richedit")
}

// WM_CHAR uses a carriage return for Enter; a bare line feed is Ctrl+Enter.
#[cfg(any(windows, test))]
fn posted_char_units(text: &str) -> Vec<u16> {
    text.replace("\r\n", "\r").replace('\n', "\r").encode_utf16().collect()
}

#[cfg(any(windows, test))]
fn text_characters(text: &str) -> Vec<(Vec<u16>, u64)> {
    let mut characters = Vec::new();
    let mut buffer = [0u16; 2];
    for ch in text.chars() {
        let gap = if ch.is_alphanumeric() { TEXT_INPUT_GAP_MS } else { TEXT_BOUNDARY_GAP_MS };
        characters.push((ch.encode_utf16(&mut buffer).to_vec(), gap));
    }
    characters
}

// Shrinks every gap by the same factor when the paced text would otherwise run
// past the available time.
#[cfg(any(windows, test))]
fn fit_gaps(characters: &mut [(Vec<u16>, u64)], available_ms: u64) {
    let total: u64 = characters.iter().map(|(_, gap)| *gap).sum();
    if total > available_ms {
        for (_, gap) in characters.iter_mut() {
            *gap = *gap * available_ms / total;
        }
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetClassNameW, GetGUIThreadInfo, GetSystemMetrics, GetWindowThreadProcessId, PostMessageW,
        SendMessageTimeoutW, SetCursorPos, GA_ROOT, GUITHREADINFO, SMTO_ABORTIFHUNG, SM_CXVIRTUALSCREEN,
        SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, WM_CHAR, WM_NULL,
    };

    static LAST_SEND_INPUT: Mutex<Option<Instant>> = Mutex::new(None);

    pub fn open_browser_location(hwnd: isize, url: &str) -> Result<(), ProtocolError> {
        // Browser address bars are not Win32 edit controls, and this command has
        // a 10 s client deadline, so the URL goes in one ordered batch.
        hotkey(hwnd, &[VK_CONTROL], VK_L)?;
        let mut inputs = Vec::new();
        for unit in url.encode_utf16() {
            inputs.push(unicode(unit, false));
            inputs.push(unicode(unit, true));
        }
        crate::window::require_foreground(hwnd)?;
        if !inputs.is_empty() {
            send(&inputs)?;
        }
        crate::window::require_foreground(hwnd)?;
        send(&[key(VK_RETURN, false), key(VK_RETURN, true)])
    }

    pub fn act(
        request: &ParsedActRequest,
        args: &Value,
        grounding: &str,
        hwnd: isize,
    ) -> Result<Value, ProtocolError> {
        let point = args.get("resolvedPoint").and_then(point_value);
        match request.action.as_str() {
            "press" | "click" => {
                let (x, y) = point.ok_or_else(|| invalid("click requires resolvedPoint"))?;
                click(
                    hwnd, x,
                    y,
                    request
                        .params
                        .get("button")
                        .and_then(Value::as_str)
                        .unwrap_or("left"),
                    request.params.get("clickCount").and_then(Value::as_u64).unwrap_or(1).clamp(1, 3),
                )?;
                ok("unknown", grounding, "hid")
            }
            "moveMouse" => {
                let (x, y) = point.ok_or_else(|| invalid("moveMouse requires resolvedPoint"))?;
                crate::window::require_pointer_target(hwnd, x, y)?;
                unsafe { SetCursorPos(x, y) }.map_err(input_failed)?;
                crate::foreground::took_foreground();
                ok("unknown", "coordinates", "hid")
            }
            "drag" => {
                let path = args
                    .get("resolvedPath")
                    .and_then(Value::as_array)
                    .ok_or_else(|| invalid("drag requires resolvedPath"))?;
                let points = path
                    .iter()
                    .map(point_value_required)
                    .collect::<Result<Vec<_>, _>>()?;
                let uncertain = drag(hwnd, &points)?;
                let mut response = ok("unknown", "coordinates", "hid")?;
                if let Some(error) = uncertain {
                    response["evidence"]["reason"] = json!(error.message);
                    response["error"] = json!(error);
                }
                Ok(response)
            }
            "scroll" => {
                let (x, y) = point.ok_or_else(|| invalid("scroll requires resolvedPoint"))?;
                let dy = request
                    .params
                    .get("scrollY")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                let dx = request
                    .params
                    .get("scrollX")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                crate::window::require_pointer_target(hwnd, x, y)?;
                scroll(x, y, dx, dy)?;
                ok("unknown", grounding, "hid")
            }
            "typeText" => {
                let route = send_text(
                    hwnd, request
                        .params
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                )?;
                Ok(json!({
                    "outcome": "unknown",
                    "performed": { "grounding": "coordinates", "delivery": "hid" },
                    "evidence": { "textInput": route }
                }))
            }
            "setText" => {
                if let Some((x, y)) = point {
                    click(hwnd, x, y, "left", 1)?;
                }
                hotkey(hwnd, &[VK_CONTROL], VK_A)?;
                let text = request
                    .params
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let route = send_text(hwnd, text)?;
                Ok(
                    json!({ "outcome": "unknown", "performed": { "grounding": grounding, "delivery": "hid" }, "evidence": { "value": text, "textInput": route } }),
                )
            }
            "keypress" => {
                let keys = request
                    .params
                    .get("keys")
                    .and_then(Value::as_array)
                    .ok_or_else(|| invalid("keypress requires keys"))?;
                send_keys(hwnd, keys)?;
                ok("unknown", "coordinates", "hid")
            }
            other => Err(ProtocolError::new(
                format!("Unsupported Windows action '{other}'"),
                ErrorCode::UnsupportedCommand,
            )),
        }
    }

    fn ok(outcome: &str, grounding: &str, delivery: &str) -> Result<Value, ProtocolError> {
        Ok(
            json!({ "outcome": outcome, "performed": { "grounding": grounding, "delivery": delivery } }),
        )
    }

    fn input_failed(error: impl std::fmt::Display) -> ProtocolError {
        ProtocolError::new(format!("Input failed: {error}"), ErrorCode::CaptureFailed)
    }

    fn point_value(value: &Value) -> Option<(i32, i32)> {
        Some((
            value.get("x")?.as_f64()?.round() as i32,
            value.get("y")?.as_f64()?.round() as i32,
        ))
    }

    fn point_value_required(value: &Value) -> Result<(i32, i32), ProtocolError> {
        point_value(value).ok_or_else(|| invalid("point requires x and y"))
    }

    fn send(inputs: &[INPUT]) -> Result<(), ProtocolError> {
        // Marked as ours, so that touches.rs does not take it for the user.
        let marked = inputs.iter().map(|input| {
            let mut input = *input;
            if input.r#type == INPUT_KEYBOARD {
                input.Anonymous.ki.dwExtraInfo = crate::touches::OWN_INPUT;
            } else {
                input.Anonymous.mi.dwExtraInfo = crate::touches::OWN_INPUT;
            }
            input
        }).collect::<Vec<_>>();
        let sent = unsafe { SendInput(&marked, std::mem::size_of::<INPUT>() as i32) };
        if sent != 0 {
            *LAST_SEND_INPUT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
            crate::foreground::took_foreground();
        }
        if sent == inputs.len() as u32 {
            Ok(())
        } else {
            Err(input_failed(format!(
                "SendInput inserted {sent}/{} events",
                inputs.len()
            )))
        }
    }

    fn mouse(flags: MOUSE_EVENT_FLAGS, data: u32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dwFlags: flags,
                    mouseData: data,
                    ..Default::default()
                },
            },
        }
    }

    fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    },
                    ..Default::default()
                },
            },
        }
    }

    fn unicode(ch: u16, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wScan: ch,
                    dwFlags: KEYEVENTF_UNICODE
                        | if up {
                            KEYEVENTF_KEYUP
                        } else {
                            KEYBD_EVENT_FLAGS(0)
                        },
                    ..Default::default()
                },
            },
        }
    }

    fn click(hwnd: isize, x: i32, y: i32, button: &str, count: u64) -> Result<(), ProtocolError> {
        crate::window::require_pointer_target(hwnd, x, y)?;
        unsafe { SetCursorPos(x, y) }.map_err(input_failed)?;
        let (down, up) = match button {
            "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
            _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        };
        for index in 0..count {
            crate::window::require_pointer_target(hwnd, x, y)?;
            if index > 0 {
                let mut cursor = windows::Win32::Foundation::POINT::default();
                unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut cursor) }
                    .map_err(input_failed)?;
                if (cursor.x, cursor.y) != (x, y) {
                    return Err(input_failed("The pointer moved during the click sequence"));
                }
            }
            send(&[mouse(down, 0), mouse(up, 0)])?;
        }
        Ok(())
    }

    fn drag(hwnd: isize, points: &[(i32, i32)]) -> Result<Option<ProtocolError>, ProtocolError> {
        if points.len() < 2 {
            return Err(invalid("drag requires at least two points"));
        }
        // Do not take over or release a button that was already held by a user.
        if unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) } < 0 {
            return Err(invalid("drag requires the left mouse button to be released"));
        }
        let (left, top, width, height) = unsafe {
            (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
             GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN))
        };
        if width <= 0 || height <= 0 {
            return Err(input_failed("Virtual desktop has no usable bounds"));
        }
        let motion = drag_motion(points);
        let move_to = |(x, y): (i32, i32)| {
            send(&[INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: absolute_axis(x, left, width),
                        dy: absolute_axis(y, top, height),
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE
                            | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE_NOCOALESCE,
                        ..Default::default()
                    },
                },
            }])
        };
        crate::window::require_pointer_target(hwnd, points[0].0, points[0].1)?;
        move_to(points[0])?;
        crate::window::require_pointer_target(hwnd, points[0].0, points[0].1)?;
        send(&[mouse(MOUSEEVENTF_LEFTDOWN, 0)])?;
        let moved = (|| {
            std::thread::sleep(Duration::from_millis(40));
            let started = Instant::now();
            for (index, &point) in motion.iter().enumerate() {
                // A single bounded timeline avoids per-point sleep rounding
                // accumulating into a helper timeout on long caller paths.
                let due = Duration::from_secs_f64(0.4 * (index + 1) as f64 / motion.len() as f64);
                if let Some(wait) = due.checked_sub(started.elapsed()) {
                    std::thread::sleep(wait);
                }
                crate::window::require_foreground(hwnd)?;
                move_to(point)?;
            }
            std::thread::sleep(Duration::from_millis(40));
            Ok::<(), ProtocolError>(())
        })();
        // Release even after a movement failure. Once down was dispatched, the
        // gesture may have affected the app: report unknown, never undelivered.
        let released = send(&[mouse(MOUSEEVENTF_LEFTUP, 0)]);
        Ok(match (moved, released) {
            (Ok(()), Ok(())) => None,
            (Err(move_error), Ok(())) => Some(input_failed(format!("Drag partially dispatched: {move_error}"))),
            (_, Err(release_error)) => Some(input_failed(format!("Drag release uncertain: {release_error}"))),
        })
    }

    fn scroll(x: i32, y: i32, dx: f64, dy: f64) -> Result<(), ProtocolError> {
        unsafe { SetCursorPos(x, y) }.map_err(input_failed)?;
        let mut inputs = Vec::new();
        if dy != 0.0 {
            inputs.push(mouse(
                MOUSEEVENTF_WHEEL,
                (-dy * 120.0).round() as i32 as u32,
            ));
        }
        if dx != 0.0 {
            inputs.push(mouse(
                MOUSEEVENTF_HWHEEL,
                (dx * 120.0).round() as i32 as u32,
            ));
        }
        if inputs.is_empty() {
            return Ok(());
        }
        send(&inputs)
    }

    fn focused_control(hwnd: isize) -> Option<HWND> {
        let root = HWND(hwnd as *mut _);
        let thread = unsafe { GetWindowThreadProcessId(root, None) };
        let mut info = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
        unsafe { GetGUIThreadInfo(thread, &mut info) }.ok()?;
        let focus = info.hwndFocus;
        if focus.is_invalid() || unsafe { GetAncestor(focus, GA_ROOT) } != root {
            return None;
        }
        Some(focus)
    }

    fn focused_text_control(hwnd: isize) -> Option<HWND> {
        let focus = focused_control(hwnd)?;
        let mut class = [0u16; 64];
        let len = unsafe { GetClassNameW(focus, &mut class) } as usize;
        accepts_posted_chars(&String::from_utf16_lossy(&class[..len])).then_some(focus)
    }

    fn stopped(sent: usize, total: usize, reason: &str, code: ErrorCode) -> ProtocolError {
        ProtocolError::new(
            format!("Text input stopped after {sent}/{total} characters because {reason}; observe it again."),
            code,
        )
    }

    // Lets SendInput events that prepared the field (click, Ctrl+A) reach the
    // target before characters are posted past them, then waits for the target
    // thread to answer a sent message so it is back in its message loop.
    fn settle_queued_input(hwnd: isize) {
        let last = *LAST_SEND_INPUT.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(wait) = last.and_then(|at| Duration::from_millis(INPUT_SETTLE_MS).checked_sub(at.elapsed())) {
            std::thread::sleep(wait);
        }
        unsafe {
            SendMessageTimeoutW(HWND(hwnd as *mut _), WM_NULL, WPARAM(0), LPARAM(0), SMTO_ABORTIFHUNG, 1_000, None);
        }
    }

    fn post_text(hwnd: isize, control: HWND, text: &str) -> Result<(), ProtocolError> {
        let units = posted_char_units(text);
        let total = units.len();
        let deadline = command_deadline();
        for (index, &unit) in units.iter().enumerate() {
            if index > 0 && index % 1_000 == 0 {
                std::thread::sleep(Duration::from_millis(20));
                if focused_text_control(hwnd) != Some(control) {
                    return Err(stopped(index, total, "the focused field changed", ErrorCode::ForegroundRequired));
                }
            }
            // A full message queue (10,000 posts) rejects the post; wait for the
            // control to drain it instead of dropping the rest of the text.
            while unsafe { PostMessageW(control, WM_CHAR, WPARAM(unit as usize), LPARAM(1)) }.is_err() {
                if Instant::now() >= deadline {
                    return Err(stopped(index, total, "the target stopped accepting characters", ErrorCode::CaptureFailed));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        crate::foreground::took_foreground();
        std::thread::sleep(Duration::from_millis(TEXT_BOUNDARY_GAP_MS));
        Ok(())
    }

    fn send_text(hwnd: isize, text: &str) -> Result<&'static str, ProtocolError> {
        crate::window::require_foreground(hwnd)?;
        if text.is_empty() {
            return Ok("none");
        }
        settle_queued_input(hwnd);
        crate::window::require_foreground(hwnd)?;
        if let Some(control) = focused_text_control(hwnd) {
            post_text(hwnd, control, text)?;
            return Ok("message");
        }
        let field = focused_control(hwnd);
        let deadline = command_deadline();
        let mut characters = text_characters(text);
        let available = deadline
            .checked_duration_since(Instant::now())
            .map_or(0, |left| left.as_millis() as u64)
            .saturating_sub(DEADLINE_MARGIN_MS);
        fit_gaps(&mut characters, available);
        for (index, (units, gap)) in characters.iter().enumerate() {
            if index > 0 {
                let total = characters.len();
                crate::window::require_foreground(hwnd)
                    .map_err(|_| stopped(index, total, "the target window lost focus", ErrorCode::ForegroundRequired))?;
                if focused_control(hwnd) != field {
                    return Err(stopped(index, total, "the focused field changed", ErrorCode::ForegroundRequired));
                }
                if Instant::now() >= deadline {
                    return Err(stopped(index, total, "it ran out of time", ErrorCode::CaptureFailed));
                }
            }
            let mut inputs = Vec::with_capacity(units.len() * 2);
            for &unit in units {
                inputs.push(unicode(unit, false));
                inputs.push(unicode(unit, true));
            }
            send(&inputs)?;
            std::thread::sleep(Duration::from_millis(*gap));
        }
        Ok("sendInput")
    }

    fn send_keys(hwnd: isize, keys: &[Value]) -> Result<(), ProtocolError> {
        let names = keys
            .iter()
            .map(|value| value.as_str().ok_or_else(|| invalid("Expected a key name")))
            .collect::<Result<Vec<_>, _>>()?;
        if names.is_empty() {
            return Err(invalid("keypress requires at least one key"));
        }
        let grouped = if names.len() > 1 && names[..names.len() - 1].iter().all(|name| modifier(name).is_some()) {
            vec![names]
        } else {
            names.iter().map(|&name| {
                if name == "+" {
                    vec![name]
                } else {
                    name.split('+').map(str::trim).collect()
                }
            }).collect()
        };

        // Resolve the entire sequence against the target's keyboard layout before sending anything.
        let thread = unsafe { GetWindowThreadProcessId(windows::Win32::Foundation::HWND(hwnd as *mut _), None) };
        let layout = unsafe { GetKeyboardLayout(thread) };
        let mut chords = Vec::new();
        for parts in grouped {
            let (last, names) = parts.split_last().ok_or_else(|| invalid("Missing key"))?;
            let mut mods = names.iter()
                .map(|name| modifier(name).ok_or_else(|| invalid(format!("Unknown modifier '{name}'"))))
                .collect::<Result<Vec<_>, _>>()?;
            let vk = if let Some(key) = vk_for(last) {
                key
            } else {
                let mut units = last.encode_utf16();
                let key = units.next().filter(|_| units.next().is_none())
                    .map(|unit| unsafe { VkKeyScanExW(unit, layout) })
                    .filter(|key| *key >= 0 && key & !0x7ff == 0)
                    .ok_or_else(|| invalid(format!("Unsupported key '{last}'")))?;
                for (mask, modifier) in [(0x100, VK_SHIFT), (0x200, VK_CONTROL), (0x400, VK_MENU)] {
                    if key & mask != 0 && !mods.contains(&modifier) {
                        mods.push(modifier);
                    }
                }
                VIRTUAL_KEY((key & 0xff) as u16)
            };
            chords.push((mods, vk));
        }
        for (mods, key) in chords {
            hotkey(hwnd, &mods, key)?;
        }
        Ok(())
    }

    fn modifier(name: &str) -> Option<VIRTUAL_KEY> {
        match name.to_ascii_lowercase().as_str() {
            "ctrl" | "control" | "mod" => Some(VK_CONTROL),
            "shift" => Some(VK_SHIFT),
            "alt" | "option" => Some(VK_MENU),
            "cmd" | "win" | "meta" | "command" => Some(VK_LWIN),
            _ => None,
        }
    }

    fn hotkey(hwnd: isize, mods: &[VIRTUAL_KEY], key_vk: VIRTUAL_KEY) -> Result<(), ProtocolError> {
        let mut events = Vec::with_capacity(mods.len() * 2 + 2);
        events.extend(mods.iter().map(|&vk| key(vk, false)));
        events.push(key(key_vk, false));
        events.push(key(key_vk, true));
        events.extend(mods.iter().rev().map(|&vk| key(vk, true)));
        crate::window::require_foreground(hwnd)?;
        send(&events)
    }

    fn vk_for(name: &str) -> Option<VIRTUAL_KEY> {
        match name.to_ascii_lowercase().as_str() {
            "enter" | "return" => Some(VK_RETURN),
            "escape" | "esc" => Some(VK_ESCAPE),
            "tab" => Some(VK_TAB),
            "backspace" => Some(VK_BACK),
            "delete" => Some(VK_DELETE),
            "space" => Some(VK_SPACE),
            "left" | "arrowleft" => Some(VK_LEFT),
            "right" | "arrowright" => Some(VK_RIGHT),
            "up" | "arrowup" => Some(VK_UP),
            "down" | "arrowdown" => Some(VK_DOWN),
            "home" => Some(VK_HOME),
            "end" => Some(VK_END),
            "pageup" => Some(VK_PRIOR),
            "pagedown" => Some(VK_NEXT),
            "ctrl" | "control" => Some(VK_CONTROL),
            "shift" => Some(VK_SHIFT),
            "alt" | "option" => Some(VK_MENU),
            "cmd" | "win" | "meta" => Some(VK_LWIN),
            key if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => {
                Some(VIRTUAL_KEY(key.as_bytes()[0].to_ascii_uppercase() as u16))
            }
            key if key.starts_with('f') => key[1..]
                .parse::<u16>()
                .ok()
                .filter(|n| (1..=24).contains(n))
                .map(|n| VIRTUAL_KEY(VK_F1.0 + n - 1)),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absolute_drag_coordinates_cover_negative_monitor_origins() {
        for (origin, width) in [(-1920, 3840), (-3200, 3200), (0, 1920), (0, 1)] {
            for pixel in [origin, origin + width / 2, origin + width - 1] {
                let absolute = absolute_axis(pixel, origin, width);
                assert_eq!(origin + ((absolute as i64 * width as i64) / 65536) as i32, pixel);
            }
        }
        assert_eq!(absolute_axis(i32::MIN, 0, 1920), 0);
        assert_eq!(absolute_axis(i32::MAX, 0, 1920), 65535);
    }

    #[test]
    fn drag_motion_keeps_bends_and_endpoint_with_held_intermediate_moves() {
        let motion = drag_motion(&[(0, 0), (120, 0), (120, -120)]);
        assert_eq!(motion.len(), 20);
        assert_eq!(motion[0], (12, 0));
        assert_eq!(motion[9], (120, 0));
        assert_eq!(motion.last(), Some(&(120, -120)));
        assert_eq!(drag_motion(&[(5, 6), (5, 6)]), vec![(5, 6)]);
        assert_eq!(drag_motion(&[(i32::MIN, 0), (i32::MAX, 0)]).len(), 64);
    }

    #[test]
    fn parses_discriminated_click_request() {
        let parsed = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"default","target":{"ref":"@e1"},"params":{"button":"left"}})).unwrap();
        assert_eq!(parsed.action, "click");
        assert_eq!(parsed.target, ActTarget::Ref("@e1".to_owned()));
    }

    #[test]
    fn non_foreground_policies_block_raw_input() {
        let parsed = parse_act_request(&json!({"lookId":"look_1","action":"typeText","policy":"ax_only","target":{"ref":"@e1"},"params":{"text":"x"}})).unwrap();
        let err = policy_allows_raw_input(&parsed).unwrap_err();
        assert_eq!(err.code, ErrorCode::CoordinateBlocked);
        let background = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"background","target":{"x":1,"y":1},"params":{}})).unwrap();
        assert_eq!(
            policy_allows_raw_input(&background).unwrap_err().code,
            ErrorCode::ForegroundRequired
        );
        let default_policy = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"default","target":{"x":1,"y":1},"params":{}})).unwrap();
        assert_eq!(
            policy_allows_raw_input(&default_policy).unwrap_err().code,
            ErrorCode::ForegroundRequired
        );
        let foreground = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"foreground","target":{"x":1,"y":1},"params":{}})).unwrap();
        assert!(policy_allows_raw_input(&foreground).is_ok());
    }

    #[test]
    fn attaches_delta_source_and_delta() {
        let out = response_with_delta(
            json!({"outcome":"worked","performed":{}}),
            "snapshot",
            vec![json!({"change":"focused","kind":"window","pid":1})],
        );
        assert_eq!(out["performed"]["deltaSource"], "snapshot");
        assert_eq!(out["rootDelta"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn raw_coordinate_actions_do_not_claim_worked() {
        let actions = ["click", "moveMouse", "scroll", "typeText", "keypress"];
        for action in actions {
            let params = match action {
                "typeText" => json!({"text":"abc"}),
                "keypress" => json!({"keys":["enter"]}),
                "scroll" => json!({"scrollY":1,"scrollX":0}),
                _ => json!({}),
            };
            let result = act(&json!({"lookId":"look_1","action":action,"policy":"foreground","target":{"x":1,"y":1},"params":params,"resolvedPoint":{"x":1,"y":1}}), 0);
            #[cfg(windows)]
            assert_eq!(result.unwrap_err().code, ErrorCode::ForegroundRequired);
            #[cfg(not(windows))]
            assert_ne!(
                result.unwrap()["outcome"], "worked",
                "{action} must not report worked without verification"
            );
        }
    }

    #[test]
    fn text_input_sends_one_character_at_a_time_and_waits_after_boundaries() {
        let characters = text_characters("Hi, 你好。😀a");
        let units: Vec<Vec<u16>> = characters.iter().map(|(units, _)| units.clone()).collect();
        assert_eq!(units.len(), 9);
        assert_eq!(units[7], "😀".encode_utf16().collect::<Vec<_>>(), "surrogate pair stays in one injection");
        let gaps: Vec<u64> = characters.iter().map(|(_, gap)| *gap).collect();
        let (short, long) = (TEXT_INPUT_GAP_MS, TEXT_BOUNDARY_GAP_MS);
        assert_eq!(gaps, vec![short, short, long, long, short, short, long, long, short]);
        assert!(text_characters("").is_empty());
    }

    #[test]
    fn only_win32_edit_controls_take_posted_characters() {
        for class in ["Edit", "RichEditD2DPT", "RICHEDIT50W", "RichEdit20W"] {
            assert!(accepts_posted_chars(class), "{class}");
        }
        for class in ["Chrome_RenderWidgetHostHWND", "_WwG", "Windows.UI.Core.CoreWindow", "Scintilla", ""] {
            assert!(!accepts_posted_chars(class), "{class}");
        }
    }

    #[test]
    fn posted_characters_use_carriage_return_for_new_lines() {
        assert_eq!(posted_char_units("a\r\nb\nc"), "a\rb\rc".encode_utf16().collect::<Vec<_>>());
        assert_eq!(posted_char_units("😀").len(), 2);
    }

    #[test]
    fn paced_text_fits_the_remaining_command_time() {
        let mut characters = text_characters("a b c");
        fit_gaps(&mut characters, 10_000);
        assert_eq!(characters.iter().map(|(_, gap)| *gap).sum::<u64>(), 330, "short text keeps its pacing");
        let mut characters = text_characters(&". ".repeat(100));
        fit_gaps(&mut characters, 6_000);
        assert!(characters.iter().map(|(_, gap)| *gap).sum::<u64>() <= 6_000);
        let mut characters = text_characters("a.");
        fit_gaps(&mut characters, 0);
        assert!(characters.iter().all(|(_, gap)| *gap == 0));
    }

    #[test]
    fn a_command_on_another_worker_does_not_move_this_deadline() {
        start_command();
        let deadline = command_deadline();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::thread::spawn(start_command).join().unwrap();
        assert_eq!(command_deadline(), deadline);
    }
}
