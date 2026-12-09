//! Native selection gestures for the system Edit control. Mouse messages to
//! an arbitrary HWND can activate the window, capture the mouse, or start an
//! OLE drag loop. The Edit protocol models the selection anchor and each
//! waypoint without sending mouse messages or claiming those effects.

use std::sync::Mutex;
use windows::Win32::UI::WindowsAndMessaging::{IsWindowUnicode, WM_GETTEXTLENGTH};

use super::*;

const EM_GETSEL: u32 = 0x00b0;
const EM_SETSEL: u32 = 0x00b1;
const EM_CHARFROMPOS: u32 = 0x00d7;
const EM_GETPASSWORDCHAR: u32 = 0x00d2;
const MAX_WAYPOINTS: usize = 64;
const TRANSACTION_TIMEOUT: Duration = Duration::from_secs(2);
static SELECTION_DRAG_LOCK: Mutex<()> = Mutex::new(());

pub(super) fn act(
    request: &ParsedActRequest,
    target: &Target,
    frame: (f64, f64, f64, f64),
    image_size: (f64, f64),
) -> Result<Value, ProtocolError> {
    if request
        .params
        .get("button")
        .is_some_and(|button| button.as_str() != Some("left"))
    {
        return Err(needs_foreground(
            "Background Edit selection requires a left-button drag",
        ));
    }

    let path = request.params["path"].as_array().ok_or_else(invalid_path)?;
    if !(2..=MAX_WAYPOINTS).contains(&path.len()) {
        return Err(invalid_path());
    }
    let points = path
        .iter()
        .map(|point| {
            let x = point["x"].as_f64().ok_or_else(invalid_path)?;
            let y = point["y"].as_f64().ok_or_else(invalid_path)?;
            screen_point(frame, image_size, x, y)
        })
        .collect::<Result<Vec<_>, _>>()?;
    if points[0] != target.point {
        return Err(ProtocolError::new(
            "The first drag waypoint must match the screenshot target. No input sent.",
            ErrorCode::InvalidRequest,
        ));
    }
    let _guard = SELECTION_DRAG_LOCK
        .try_lock()
        .map_err(|_| blocked("Another background selection drag is in progress"))?;
    let edit = target.resolve()?;
    if edit.kind != ControlKind::Edit || !unsafe { IsWindowUnicode(edit.hwnd).as_bool() } {
        return Err(unsupported_edit());
    }
    if crate::window::on_current_virtual_desktop(target.root) != Some(true) {
        return Err(needs_foreground(
            "Background Edit selection requires a verified current virtual desktop",
        ));
    }
    let deadline = Instant::now() + TRANSACTION_TIMEOUT;
    if send(edit.hwnd, EM_GETPASSWORDCHAR, 0, 0) != Some(0) {
        return Err(unsupported_edit());
    }
    let length = send(edit.hwnd, WM_GETTEXTLENGTH, 0, 0)
        .and_then(|value| u16::try_from(value).ok())
        .filter(|length| (1..u16::MAX).contains(length))
        .ok_or_else(|| blocked("The native Edit text length could not be verified"))?;
    let indices = points
        .iter()
        .map(|point| {
            let control = check_waypoint(target, edit, *point)?;
            if Instant::now() >= deadline {
                return Err(blocked("The Edit drag preflight timed out"));
            }
            let x = i16::try_from(control.point.x).map_err(|_| invalid_path())?;
            let y = i16::try_from(control.point.y).map_err(|_| invalid_path())?;
            send(edit.hwnd, EM_CHARFROMPOS, 0, pack_words(x as u16, y as u16))
                .map(|result| result as u16)
                .filter(|index| *index <= length)
                .ok_or_else(|| blocked("The Edit position could not be mapped to a character"))
        })
        .collect::<Result<Vec<_>, _>>()?;

    let anchor = indices[0];
    let original = send(edit.hwnd, EM_GETSEL, 0, 0)
        .map(|value| value as u32)
        .filter(|value| *value != u32::MAX)
        .ok_or_else(|| blocked("The native Edit selection could not be read"))?;
    if (original as u16..(original >> 16) as u16).contains(&anchor) {
        return Err(needs_foreground(
            "A drag starting on selected text may move text and requires foreground",
        ));
    }
    let mut confirmed = 0;
    for (&point, &index) in points.iter().zip(&indices) {
        // Validate before each mutation. Once any input is attempted, an
        // interruption is uncertain and callers must not replay the path.
        let ready = check_waypoint(target, edit, point).and_then(|_| {
            if Instant::now() >= deadline {
                return Err(blocked("The Edit drag dispatch timed out"));
            }
            if unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) } < 0 {
                return Err(blocked("The physical left button is already held"));
            }
            Ok(())
        });
        if let Err(error) = ready {
            if confirmed == 0 {
                return Err(error);
            }
            break;
        }
        let expected = pack_words(anchor.min(index), anchor.max(index));
        if send(edit.hwnd, EM_SETSEL, usize::from(anchor), index as isize).is_none()
            || send(edit.hwnd, EM_GETSEL, 0, 0).map(|value| value as u32) != Some(expected as u32)
            || check_waypoint(target, edit, point).is_err()
        {
            break;
        }
        confirmed += 1;
    }
    let complete = confirmed == points.len()
        && crate::window::on_current_virtual_desktop(target.root) == Some(true);
    let mut response = delivered(target, complete.then_some(true))?;
    response["performed"]["semanticAction"] = json!("edit_selection");
    response["evidence"]["confirmedWaypoints"] = json!(confirmed);
    response["evidence"]["requestedWaypoints"] = json!(points.len());
    Ok(response)
}

fn check_waypoint(target: &Target, edit: Control, point: POINT) -> Result<Control, ProtocolError> {
    target.check(&edit)?;
    let control = target.resolve_at(point)?;
    if control.hwnd != edit.hwnd || control.kind != edit.kind || control.thread != edit.thread {
        return Err(unsupported_edit());
    }
    Ok(control)
}

fn pack_words(low: u16, high: u16) -> isize {
    (u32::from(low) | (u32::from(high) << 16)) as isize
}

fn invalid_path() -> ProtocolError {
    ProtocolError::new(
        format!(
            "Background dragging requires 2 to {MAX_WAYPOINTS} screenshot coordinate pairs. No input sent."
        ),
        ErrorCode::InvalidRequest,
    )
}

fn unsupported_edit() -> ProtocolError {
    needs_foreground("Background selection requires all drag waypoints in one native Edit control")
}
