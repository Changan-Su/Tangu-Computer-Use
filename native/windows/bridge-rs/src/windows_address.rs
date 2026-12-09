//! Verified, foreground-only address bar navigation in an exact Chrome window.
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Ole::{
    SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound,
};
use windows::Win32::UI::Accessibility::*;

use super::{input, window, ErrorCode, LookRecord, ProtocolError};

#[derive(Eq, Hash, PartialEq)]
struct Scope {
    run: String,
    pid: u64,
    hwnd: isize,
}

struct Source {
    tab: Vec<i32>,
    url: String,
}

enum Phase {
    Unconfirmed,
    Focused {
        field: Vec<i32>,
        initial: String,
    },
    Typed {
        field: Vec<i32>,
        destination: String,
    },
    Submitted {
        destination: String,
        delivered: bool,
    },
}

struct Attempt {
    source: Option<Source>,
    phase: Phase,
    created: Instant,
}

type Attempts = HashMap<Scope, Attempt>;
static ATTEMPTS: OnceLock<Mutex<Attempts>> = OnceLock::new();

#[derive(Debug, PartialEq)]
enum Action<'a> {
    Focus,
    Type(&'a str),
    Submit,
    CombinedAddressFocus,
    CombinedReturn,
    Other,
}

fn action(request: &input::ParsedActRequest) -> Action<'_> {
    if request.action == "typeText" {
        return request.params["text"]
            .as_str()
            .map_or(Action::Other, Action::Type);
    }
    if request.action != "keypress" {
        return Action::Other;
    }
    let Some(keys) = request.params["keys"].as_array() else {
        return Action::Other;
    };
    let names: Vec<_> = keys
        .iter()
        .filter_map(Value::as_str)
        .map(|key| {
            key.split('+')
                .map(|part| part.trim().to_ascii_lowercase())
                .collect::<Vec<_>>()
                .join("+")
        })
        .collect();
    match names.as_slice() {
        [key] if matches!(key.as_str(), "enter" | "return") => Action::Submit,
        [key] if matches!(key.as_str(), "mod+l" | "ctrl+l" | "control+l") => Action::Focus,
        [modifier, key]
            if matches!(modifier.as_str(), "mod" | "ctrl" | "control") && key == "l" =>
        {
            Action::Focus
        }
        _ if names
            .iter()
            .any(|key| matches!(key.as_str(), "mod+l" | "ctrl+l" | "control+l")) =>
        {
            Action::CombinedAddressFocus
        }
        _ if names.iter().any(|key| {
            key.split('+')
                .any(|part| matches!(part, "enter" | "return"))
        }) =>
        {
            Action::CombinedReturn
        }
        _ => Action::Other,
    }
}

fn blocked(message: &'static str) -> ProtocolError {
    ProtocolError::new(message, ErrorCode::CaptureFailed)
}

fn receipt(outcome: &str, verification: &str, delivery: &str) -> Value {
    json!({
        "outcome": outcome,
        "performed": { "grounding": "keyboard-events", "delivery": delivery, "verification": verification }
    })
}

fn exact_http_url(url: &str) -> bool {
    if url.is_empty()
        || url.len() > 8192
        || url
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
    {
        return false;
    }
    let Some(rest) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
    else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty() && !host.contains('@')
}

/// `None` means ordinary tab content input and never means a failed address step.
pub(super) fn handle(
    args: &Value,
    request: &input::ParsedActRequest,
    record: &LookRecord,
) -> Result<Option<Value>, ProtocolError> {
    if !record.has_image
        || request.pid != Some(record.pid)
        || !window::is_chrome_process(record.pid as u32)
    {
        return Err(blocked(
            "No input sent. The exact Chrome screenshot window is unavailable.",
        ));
    }
    let action = action(request);
    if action == Action::CombinedAddressFocus {
        return Err(blocked(
            "No input sent. Send Chrome Mod+L as a separate action.",
        ));
    }
    if action == Action::Other {
        return Ok(None);
    }
    // Resolve the HWND again before interacting with any live UIA object.
    let frame = [
        record.frame_x,
        record.frame_y,
        record.frame_w,
        record.frame_h,
    ];
    window::check_observed_frame(record.hwnd, record.pid, frame)?;
    let scope = args["runId"]
        .as_str()
        .filter(|run| !run.is_empty() && run.len() <= 256)
        .map(|run| Scope {
            run: run.to_owned(),
            pid: record.pid,
            hwnd: record.hwnd,
        });
    let mut attempts = ATTEMPTS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| blocked("No input sent. The Chrome navigation state is unavailable."))?;
    let snapshot = || BrowserSnapshot::read(record.hwnd, record.pid);
    let send = |expected: Option<(&[i32], &str)>| {
        input::policy_allows_raw_input(request)?;
        window::check_observed_frame(record.hwnd, record.pid, frame)?;
        window::require_foreground(record.hwnd)?;
        if let Some((field, value)) = expected {
            if !focused_value_matches(record.hwnd, record.pid, field, value) {
                return Err(blocked(
                    "No input sent. Chrome address focus or value changed before delivery.",
                ));
            }
        }
        let mut request = args.clone();
        if let Some(object) = request.as_object_mut() {
            object.remove("resolvedPoint");
        }
        input::act(&request, record.hwnd)?;
        Ok::<_, ProtocolError>(())
    };

    if action == Action::Focus {
        let scope = scope.ok_or_else(|| {
            blocked("No input sent. Chrome address navigation requires an active Computer Use run.")
        })?;
        // A new attempt can replace this run's prior receipt, but a different HWND
        // or run must never consume it.
        attempts.remove(&scope);
        attempts.retain(|key, attempt| {
            key.run == scope.run || attempt.created.elapsed() < Duration::from_secs(120)
        });
        if attempts.len() >= 32 {
            // Keep once-only guarantees for outstanding submissions by refusing
            // new attempts rather than evicting their receipts.
            return Err(blocked(
                "No input sent. Too many Chrome navigation receipts are active.",
            ));
        }
        attempts.insert(
            Scope {
                run: scope.run.clone(),
                pid: scope.pid,
                hwnd: scope.hwnd,
            },
            Attempt {
                source: None,
                phase: Phase::Unconfirmed,
                created: Instant::now(),
            },
        );
        let before = snapshot()?;
        let source = before.source().ok_or_else(|| {
            blocked("No input sent. Chrome did not expose a unique selected tab and document URL.")
        })?;
        send(None)?;
        let mut check = "snapshot_unavailable";
        for _ in 0..5 {
            if let Ok(after) = snapshot() {
                check = if after.tab != source.tab {
                    "selected_tab_changed"
                } else if after.document.as_deref() != Some(&source.url) {
                    "document_not_confirmed"
                } else if !after.focused {
                    "omnibox_not_focused"
                } else {
                    "exact_focus"
                };
                if check == "exact_focus" {
                    attempts.insert(
                        scope,
                        Attempt {
                            source: Some(source),
                            phase: Phase::Focused {
                                field: after.field,
                                initial: after.value,
                            },
                            created: Instant::now(),
                        },
                    );
                    return Ok(Some(receipt("worked", "address_focus", "hid")));
                }
            }
            sleep(Duration::from_millis(30));
        }
        let mut unconfirmed = receipt("unknown", "address_focus_unconfirmed", "hid");
        unconfirmed["evidence"] = json!({ "addressCheck": check });
        return Ok(Some(unconfirmed));
    }

    if let Some(key) = &scope {
        if !attempts.contains_key(key) && attempts.keys().any(|existing| existing.run == key.run) {
            return Err(blocked(
                "No input sent. This Chrome window is outside the verified address attempt.",
            ));
        }
    }
    let attempt = scope.as_ref().and_then(|key| attempts.get_mut(key));
    let Some(attempt) = attempt else {
        return Ok(None);
    };
    if action == Action::CombinedReturn {
        return Err(blocked(
            "No input sent. Send Chrome Return as a separate action after the verified URL.",
        ));
    }
    let source = attempt
        .source
        .as_ref()
        .ok_or_else(|| blocked("No input sent. Chrome address focus was not verified."))?;

    if let Phase::Submitted {
        destination,
        delivered,
    } = &attempt.phase
    {
        if action != Action::Submit {
            return Err(blocked(
                "No input sent. Observe the navigation result or start a new attempt with Mod+L.",
            ));
        }
        let checked = read_navigation(&snapshot, source, destination, "none");
        if !delivered && checked["performed"]["verification"] == "address_pending" {
            return Ok(Some(receipt("unknown", "address_dispatch_unknown", "none")));
        }
        return Ok(Some(checked));
    }

    let before = snapshot()?;
    if !before.same_source(source) || !before.focused {
        return Err(blocked(
            "No input sent. The original Chrome tab, document or address focus changed.",
        ));
    }
    match (&attempt.phase, action) {
        (Phase::Focused { field, initial }, Action::Type(text))
            if before.field == *field && before.value == *initial =>
        {
            if !exact_http_url(text) {
                return Err(blocked(
                    "No input sent. Provide a complete HTTP(S) URL in one action.",
                ));
            }
            let field = field.clone();
            send(Some((&field, initial)))?;
            for _ in 0..8 {
                if let Ok(after) = snapshot() {
                    if !after.same_source(source) || !after.focused || after.field != field {
                        break;
                    }
                    if after.value == text {
                        attempt.phase = Phase::Typed {
                            field,
                            destination: text.to_owned(),
                        };
                        return Ok(Some(receipt("worked", "address_value", "hid")));
                    }
                }
                sleep(Duration::from_millis(25));
            }
            Ok(Some(receipt("unknown", "address_mismatch", "hid")))
        }
        (Phase::Typed { field, destination }, Action::Submit)
            if before.field == *field && before.value == *destination =>
        {
            let field = field.clone();
            let destination = destination.clone();
            attempt.phase = Phase::Submitted {
                destination: destination.clone(),
                delivered: false,
            };
            if source.url == destination {
                return Ok(Some(receipt("worked", "document_already_open", "none")));
            }
            // Mark the attempt before dispatch. An uncertain SendInput result
            // can only be followed by a read-only check.
            send(Some((&field, &destination)))?;
            attempt.phase = Phase::Submitted {
                destination: destination.clone(),
                delivered: true,
            };
            Ok(Some(read_navigation(
                &snapshot,
                source,
                &destination,
                "hid",
            )))
        }
        _ => Err(blocked(
            "No input sent. The Chrome address field does not have the verified URL or phase.",
        )),
    }
}

fn read_navigation(
    snapshot: &impl Fn() -> Result<BrowserSnapshot, ProtocolError>,
    source: &Source,
    destination: &str,
    delivery: &str,
) -> Value {
    if let Ok(current) = snapshot() {
        if current.tab == source.tab {
            if current.document.as_deref() == Some(destination) {
                return receipt("worked", "document_url", delivery);
            }
            if current
                .document
                .as_deref()
                .is_some_and(|url| url != source.url)
            {
                return receipt("unknown", "document_changed", delivery);
            }
        }
    }
    receipt("unknown", "address_pending", delivery)
}

struct Com;

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn focused_value_matches(hwnd: isize, pid: u64, field: &[i32], value: &str) -> bool {
    let focused = unsafe {
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
            return false;
        }
        let _com = Com;
        let result = (|| {
            let uia: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            configure_uia_timeout(&uia);
            let focus = uia.GetFocusedElement().ok()?;
            Some(
                focus.CurrentProcessId().ok()? as u64 == pid
                    && runtime_id(&focus)?.as_slice() == field
                    && read_value(&focus)? == value,
            )
        })();
        result.unwrap_or(false)
    };
    focused
        || BrowserSnapshot::read(hwnd, pid).is_ok_and(|current| {
            current.focused && current.field == field && current.value == value
        })
}

unsafe fn configure_uia_timeout(uia: &IUIAutomation) {
    if let Ok(timeout) = uia.cast::<IUIAutomation2>() {
        let _ = timeout.SetConnectionTimeout(600);
        let _ = timeout.SetTransactionTimeout(600);
    }
}

#[derive(Default)]
struct BrowserSnapshot {
    field: Vec<i32>,
    value: String,
    focused: bool,
    tab: Vec<i32>,
    document: Option<String>,
}

impl BrowserSnapshot {
    fn source(&self) -> Option<Source> {
        if self.tab.is_empty() || self.field.is_empty() {
            return None;
        }
        Some(Source {
            tab: self.tab.clone(),
            url: self.document.clone()?,
        })
    }

    fn same_source(&self, source: &Source) -> bool {
        self.tab == source.tab && self.document.as_deref() == Some(source.url.as_str())
    }

    fn read(hwnd: isize, pid: u64) -> Result<Self, ProtocolError> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }
            .map_err(|_| blocked("Chrome accessibility is unavailable."))?;
        let _com = Com;
        let result = unsafe { Self::scan(hwnd, pid) };
        result.ok_or_else(|| {
            blocked("No input sent. Chrome did not expose a verified address field.")
        })
    }

    unsafe fn scan(hwnd: isize, pid: u64) -> Option<Self> {
        let uia: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
        configure_uia_timeout(&uia);
        let root = uia.ElementFromHandle(HWND(hwnd as *mut _)).ok()?;
        if root.CurrentProcessId().ok()? as u64 != pid {
            return None;
        }
        let walker = uia.ControlViewWalker().ok()?;
        let focus = uia.GetFocusedElement().ok();
        let mut nodes = VecDeque::from([(root, 0)]);
        let mut seen = 0;
        let timer = Instant::now();
        let mut snapshot = Self::default();
        while let Some((element, depth)) = nodes.pop_front() {
            seen += 1;
            if seen > 400 || timer.elapsed() > Duration::from_millis(950) {
                return None;
            }
            let Ok(kind) = element.CurrentControlType() else {
                continue; // Chrome withdraws transient suggestion nodes while walking.
            };
            let visible = element
                .CurrentIsOffscreen()
                .is_ok_and(|value| !value.as_bool());
            if kind == UIA_DocumentControlTypeId {
                if visible
                    && element
                        .CurrentAutomationId()
                        .is_ok_and(|id| id.to_string() == "RootWebArea")
                {
                    if let Some(url) = read_value(&element).filter(|url| exact_http_url(url)) {
                        // Chrome suggestion WebUI documents may be visible
                        // here, but only an HTTP(S) renderer is a page baseline.
                        if snapshot.document.replace(url).is_some() {
                            return None;
                        }
                    }
                }
                // Do not trust tab/page controls supplied by the web document.
                continue;
            }
            if visible
                && kind == UIA_TabItemControlTypeId
                && element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
                    .ok()
                    .and_then(|entry| entry.CurrentIsSelected().ok())
                    .is_some_and(|selected| selected.as_bool())
            {
                if !snapshot.tab.is_empty() {
                    return None;
                }
                snapshot.tab = runtime_id(&element)?;
            }
            if visible
                && kind == UIA_EditControlTypeId
                && element
                    .CurrentClassName()
                    .is_ok_and(|name| name.to_string() == "OmniboxViewViews")
            {
                if !snapshot.field.is_empty() || element.CurrentProcessId().ok()? as u64 != pid {
                    return None;
                }
                snapshot.field = runtime_id(&element)?;
                snapshot.value = read_value(&element)?;
                snapshot.focused = element
                    .CurrentHasKeyboardFocus()
                    .is_ok_and(|value| value.as_bool())
                    || focus.as_ref().is_some_and(|focused| {
                        uia.CompareElements(&element, focused)
                            .is_ok_and(|same| same.as_bool())
                    });
            }
            if depth < 12 {
                let mut child = walker.GetFirstChildElement(&element).ok();
                while let Some(node) = child {
                    child = walker.GetNextSiblingElement(&node).ok();
                    nodes.push_back((node, depth + 1));
                    if nodes.len() + seen > 400 {
                        return None;
                    }
                }
            }
        }
        (!snapshot.field.is_empty()).then_some(snapshot)
    }
}

unsafe fn read_value(element: &IUIAutomationElement) -> Option<String> {
    element
        .GetCurrentPropertyValue(UIA_ValueValuePropertyId)
        .ok()
        .and_then(|value| BSTR::try_from(&value).ok())
        .map(|value| value.to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            element
                .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                    UIA_LegacyIAccessiblePatternId,
                )
                .ok()
                .and_then(|pattern| pattern.CurrentValue().ok())
                .map(|value| value.to_string())
        })
}

unsafe fn runtime_id(element: &IUIAutomationElement) -> Option<Vec<i32>> {
    let array = element.GetRuntimeId().ok()?;
    if array.is_null() {
        return None;
    }
    let result = (|| {
        let lower = SafeArrayGetLBound(array, 1).ok()?;
        let upper = SafeArrayGetUBound(array, 1).ok()?;
        if upper < lower || upper.saturating_sub(lower) >= 64 {
            return None;
        }
        (lower..=upper)
            .map(|index| {
                let mut value = 0i32;
                SafeArrayGetElement(array, &index, (&mut value as *mut i32).cast()).ok()?;
                Some(value)
            })
            .collect()
    })();
    let _ = SafeArrayDestroy(array);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(keys: Value) -> input::ParsedActRequest {
        input::parse_act_request(&json!({
            "lookId": "fixture-look", "pid": 42, "action": "keypress",
            "target": { "ref": "@w1" }, "params": { "keys": keys }
        }))
        .unwrap()
    }

    #[test]
    fn only_standalone_address_chords_begin_or_submit() {
        assert_eq!(action(&key(json!(["Mod+L"]))), Action::Focus);
        assert_eq!(action(&key(json!(["ctrl", "l"]))), Action::Focus);
        assert_eq!(action(&key(json!(["Return"]))), Action::Submit);
        assert_eq!(
            action(&key(json!([" Ctrl + L ", "Return"]))),
            Action::CombinedAddressFocus
        );
        assert_eq!(
            action(&key(json!(["Shift+Return"]))),
            Action::CombinedReturn
        );
    }

    #[test]
    fn reject_search_text_and_non_http_targets() {
        for text in [
            "chrome://settings",
            "example.test",
            "http://",
            "http://a.invalid\n",
            "http://user@host.invalid/",
            "https://host.invalid\\path",
        ] {
            assert!(!exact_http_url(text), "{text:?}");
        }
        assert!(exact_http_url("http://127.0.0.1:54000/fixture?q=a%20b"));
    }

    #[test]
    fn status_reads_require_the_same_tab_and_never_claim_delivery() {
        let source = Source {
            tab: vec![5, 7],
            url: "http://fixture.invalid/start".into(),
        };
        let destination = "http://fixture.invalid/finish";
        for (tab, url, verification) in [
            (vec![5, 7], destination, "document_url"),
            (vec![7, 5], destination, "address_pending"),
            (vec![5, 7], source.url.as_str(), "address_pending"),
            (
                vec![5, 7],
                "http://fixture.invalid/other",
                "document_changed",
            ),
        ] {
            let result = read_navigation(
                &|| {
                    Ok(BrowserSnapshot {
                        tab: tab.clone(),
                        document: Some(url.into()),
                        ..Default::default()
                    })
                },
                &source,
                destination,
                "none",
            );
            assert_eq!(result["performed"]["verification"], verification);
            assert_eq!(result["performed"]["delivery"], "none");
        }
    }
}
