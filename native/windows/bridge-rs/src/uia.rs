//! Read-only UIA (UI Automation) element extraction for Windows.
//!
//! On Windows, uses the [`windows`] crate to walk the UIA accessibility tree
//! of a given top-level window and extract semantic elements with their
//! properties.  On non-Windows platforms all entry points are stubbed out
//! and return empty results.
//!
//! UIA element extraction for model-visible outlines and element metadata.

use serde_json::Value;

use crate::refs::RefStore;

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

/// Extract UIA accessible elements from the window identified by `hwnd`.
///
/// Returns a `Vec` of JSON objects, each with shape:
/// ```json
/// {
///   "ref": "@e1",
///   "role": "edit",
///   "label": "Address bar",
///   "automationId": "1001",
///   "className": "Edit",
///   "bounds": { "x": 0, "y": 0, "width": 100, "height": 20 },
///   "capabilities": { "isEnabled": true, "isOffscreen": false }
/// }
/// ```
///
/// On non-Windows this always returns an empty `Vec`.
pub fn extract_elements(store: &mut RefStore, hwnd: isize) -> Vec<Value> {
    #[cfg(not(windows))]
    {
        let _ = store;
        let _ = hwnd;
        Vec::new()
    }

    #[cfg(windows)]
    {
        match uia_extract(store, hwnd) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[uia] WARN extraction skipped: {e}");
                Vec::new()
            }
        }
    }
}

/// Extract the subtree rooted at a previously observed element.
pub fn extract_elements_from(
    store: &mut RefStore,
    hwnd: isize,
    runtime_id: &[i32],
    automation_id: &str,
) -> Result<Vec<Value>, String> {
    #[cfg(not(windows))]
    {
        let _ = (store, hwnd, runtime_id, automation_id);
        Ok(Vec::new())
    }
    #[cfg(windows)]
    {
        native::uia_extract_from(store, hwnd, runtime_id, automation_id)
    }
}

// ---------------------------------------------------------------------------
// UIA control type → semantic role mapping
//
// These constants and the mapping function are always compiled because
// they are exercised by cross-platform unit tests, but on non-Windows the
// compiler flags them as dead code since they are only called from the
// `#[cfg(windows)] native` module.  We suppress the lint for that case.
// ---------------------------------------------------------------------------

#[cfg_attr(not(windows), allow(dead_code))]
const UIA_WINDOW_CONTROL: u32 = 50032;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_PANE_CONTROL: u32 = 50033;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_DOCUMENT_CONTROL: u32 = 50030;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_EDIT_CONTROL: u32 = 50004;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_BUTTON_CONTROL: u32 = 50000;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_CHECKBOX_CONTROL: u32 = 50002;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_RADIOBUTTON_CONTROL: u32 = 50007;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_COMBOBOX_CONTROL: u32 = 50003;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_LIST_CONTROL: u32 = 50008;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_LISTITEM_CONTROL: u32 = 50009;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TREE_CONTROL: u32 = 50020;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TREEITEM_CONTROL: u32 = 50021;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_MENUITEM_CONTROL: u32 = 50010;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TEXT_CONTROL: u32 = 50019;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_HYPERLINK_CONTROL: u32 = 50005;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TAB_CONTROL: u32 = 50018;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TABITEM_CONTROL: u32 = 50022;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_HEADER_CONTROL: u32 = 50034;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_HEADERITEM_CONTROL: u32 = 50035;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TABLE_CONTROL: u32 = 50036;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_IMAGE_CONTROL: u32 = 50031;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_SLIDER_CONTROL: u32 = 50013;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_PROGRESSBAR_CONTROL: u32 = 50006;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TOOLBAR_CONTROL: u32 = 50016;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_STATUSBAR_CONTROL: u32 = 50014;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_TOOLTIP_CONTROL: u32 = 50015;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_SCROLLBAR_CONTROL: u32 = 50011;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_GROUP_CONTROL: u32 = 50026;
#[cfg_attr(not(windows), allow(dead_code))]
const UIA_SEPARATOR_CONTROL: u32 = 50039;

/// Map a UIA control type ID to a semantic role string.
///
/// Returns `"unknown"` for unrecognised control type IDs.
#[cfg_attr(not(windows), allow(dead_code))]
fn control_type_to_role(ctrl_type: u32) -> &'static str {
    match ctrl_type {
        UIA_WINDOW_CONTROL => "window",
        UIA_PANE_CONTROL => "pane",
        UIA_DOCUMENT_CONTROL => "document",
        UIA_EDIT_CONTROL => "edit",
        UIA_BUTTON_CONTROL => "button",
        UIA_CHECKBOX_CONTROL => "checkbox",
        UIA_RADIOBUTTON_CONTROL => "radio",
        UIA_COMBOBOX_CONTROL => "comboBox",
        UIA_LIST_CONTROL => "list",
        UIA_LISTITEM_CONTROL => "listItem",
        UIA_TREE_CONTROL => "tree",
        UIA_TREEITEM_CONTROL => "treeItem",
        UIA_MENUITEM_CONTROL => "menuItem",
        UIA_TEXT_CONTROL => "text",
        UIA_HYPERLINK_CONTROL => "link",
        UIA_TAB_CONTROL => "tab",
        UIA_TABITEM_CONTROL => "tabItem",
        UIA_HEADER_CONTROL => "header",
        UIA_HEADERITEM_CONTROL => "headerItem",
        UIA_TABLE_CONTROL => "table",
        UIA_IMAGE_CONTROL => "image",
        UIA_SLIDER_CONTROL => "slider",
        UIA_PROGRESSBAR_CONTROL => "progressBar",
        UIA_TOOLBAR_CONTROL => "toolBar",
        UIA_STATUSBAR_CONTROL => "statusBar",
        UIA_TOOLTIP_CONTROL => "toolTip",
        UIA_SCROLLBAR_CONTROL => "scrollBar",
        UIA_GROUP_CONTROL => "group",
        UIA_SEPARATOR_CONTROL => "separator",
        _ => "unknown",
    }
}

#[derive(Clone, Debug, Default)]
pub struct ElementAnnotationSignals {
    pub invoke: bool,
    pub toggle: bool,
    pub selection_item: bool,
    pub expand_collapse: bool,
    pub legacy_default_action: bool,
    pub value: bool,
    pub text: bool,
    pub value_read_only: Option<bool>,
}

pub fn annotation_can_press(signals: &ElementAnnotationSignals) -> bool {
    signals.invoke
        || signals.toggle
        || signals.selection_item
        || signals.expand_collapse
        || signals.legacy_default_action
}

pub fn annotation_can_set_text(signals: &ElementAnnotationSignals) -> bool {
    signals.value && !signals.value_read_only.unwrap_or(false) || signals.text
}

// ---------------------------------------------------------------------------
// Windows implementation  (windows crate)
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod native {
    use serde_json::{json, Value};
    use std::collections::HashSet;

    use super::{
        annotation_can_press, annotation_can_set_text, control_type_to_role,
        ElementAnnotationSignals,
    };
    use crate::refs::{NativeHandle, RefStore};

    use windows::core::{BSTR, VARIANT};
    use windows::Win32::Foundation::*;
    use windows::Win32::System::Com::*;
    use windows::Win32::System::Ole::{
        SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound,
    };
    use windows::Win32::UI::Accessibility::*;
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetClassNameW, GetClientRect, GetWindowLongW, SendMessageTimeoutW, GA_PARENT, GWL_STYLE, SMTO_ABORTIFHUNG, SMTO_BLOCK, WM_SETTEXT, WS_DISABLED};

    const MAX_ELEMENTS: usize = 200;
    const MAX_TRUNCATION_SCAN: usize = 1_000;

    /// Entry point called from the public stub on cfg(windows).
    pub fn uia_extract(store: &mut RefStore, hwnd: isize) -> Result<Vec<Value>, String> {
        let _com = ComGuard::new()?;

        let uia: IUIAutomation = unsafe {
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance IUIAutomation: {e}"))?
        };

        let root = unsafe {
            uia.ElementFromHandle(HWND(hwnd as *mut _))
                .map_err(|e| format!("ElementFromHandle: {e}"))?
        };

        extract_from_root(store, &uia, &root)
    }

    pub fn uia_extract_from(
        store: &mut RefStore,
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<Vec<Value>, String> {
        let (_com, uia, root) = resolve(hwnd, runtime_id_target, automation_id)?;
        extract_from_root(store, &uia, &root)
    }

    fn extract_from_root(
        store: &mut RefStore,
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
    ) -> Result<Vec<Value>, String> {
        let condition = unsafe {
            uia.CreateTrueCondition()
                .map_err(|e| format!("CreateTrueCondition: {e}"))?
        };

        let found = unsafe {
            root.FindAll(TreeScope_Subtree, &condition)
                .map_err(|e| format!("FindAll: {e}"))?
        };

        let count = unsafe {
            found
                .Length()
                .map_err(|e| format!("ElementArray.Length: {e}"))?
        } as usize;

        let limit = count.min(MAX_ELEMENTS);
        let mut elements = Vec::with_capacity(limit);
        let walker = unsafe {
            uia.ControlViewWalker()
                .map_err(|e| format!("ControlViewWalker: {e}"))?
        };

        for i in 0..limit {
            let element = unsafe {
                found
                    .GetElement(i as _)
                    .map_err(|e| format!("GetElement({i}): {e}"))?
            };
            let parent_runtime_id = unsafe { walker.GetParentElement(&element).ok() }
                .and_then(|parent| runtime_id(&parent))
                .unwrap_or_default();
            if let Some(json_val) = element_to_json(store, &element, parent_runtime_id) {
                elements.push(json_val);
            }
        }

        if count > limit {
            let retained = elements
                .iter()
                .filter_map(|element| element.get("runtimeId").and_then(Value::as_array))
                .map(|runtime_id| {
                    runtime_id
                        .iter()
                        .filter_map(Value::as_i64)
                        .map(|value| value.to_string())
                        .collect::<Vec<_>>()
                        .join(".")
                })
                .collect::<HashSet<_>>();
            let mut truncated = HashSet::new();
            for i in limit..count.min(limit + MAX_TRUNCATION_SCAN) {
                let mut candidate = unsafe { found.GetElement(i as _).ok() };
                for _ in 0..64 {
                    let Some(element) = candidate else { break };
                    let Some(parent) = (unsafe { walker.GetParentElement(&element).ok() }) else {
                        break;
                    };
                    let key = runtime_id(&parent)
                        .unwrap_or_default()
                        .iter()
                        .map(i32::to_string)
                        .collect::<Vec<_>>()
                        .join(".");
                    if retained.contains(&key) {
                        truncated.insert(key);
                        break;
                    }
                    candidate = Some(parent);
                }
            }
            // If the omitted tail is larger than the bounded ancestry scan,
            // mark the retained extraction root as an honest coarse boundary.
            if count > limit + MAX_TRUNCATION_SCAN {
                let root_key = runtime_id(root)
                    .unwrap_or_default()
                    .iter()
                    .map(i32::to_string)
                    .collect::<Vec<_>>()
                    .join(".");
                truncated.insert(root_key);
            }
            for element in &mut elements {
                let key = element
                    .get("runtimeId")
                    .and_then(Value::as_array)
                    .map(|runtime_id| {
                        runtime_id
                            .iter()
                            .filter_map(Value::as_i64)
                            .map(|value| value.to_string())
                            .collect::<Vec<_>>()
                            .join(".")
                    })
                    .unwrap_or_default();
                if truncated.contains(&key) {
                    element["truncated"] = json!(true);
                }
            }
        }

        Ok(elements)
    }

    fn runtime_id(element: &IUIAutomationElement) -> Option<Vec<i32>> {
        let array = unsafe { element.GetRuntimeId().ok()? };
        if array.is_null() {
            return None;
        }
        let lower = unsafe { SafeArrayGetLBound(array, 1).ok()? };
        let upper = unsafe { SafeArrayGetUBound(array, 1).ok()? };
        let mut values = Vec::with_capacity((upper - lower + 1).max(0) as usize);
        for index in lower..=upper {
            let mut value = 0i32;
            unsafe {
                SafeArrayGetElement(
                    array,
                    &index,
                    &mut value as *mut i32 as *mut core::ffi::c_void,
                )
                .ok()?;
            }
            values.push(value);
        }
        Some(values)
    }

    /// Convert a single UIA element to its JSON representation.
    ///
    /// Returns `None` for elements that are offscreen, zero-sized, or
    /// otherwise uninteresting.
    fn element_to_json(
        store: &mut RefStore,
        element: &IUIAutomationElement,
        parent_runtime_id: Vec<i32>,
    ) -> Option<Value> {
        let ctrl_type = unsafe { element.CurrentControlType().ok()? };
        let role = control_type_to_role(ctrl_type.0 as u32);

        let name = unsafe { element.CurrentName().unwrap_or_default().to_string() };
        let automation_id = unsafe {
            element
                .CurrentAutomationId()
                .unwrap_or_default()
                .to_string()
        };
        let runtime_id = runtime_id(element).unwrap_or_default();
        let class_name = unsafe { element.CurrentClassName().unwrap_or_default().to_string() };

        // Bounding rectangle.
        let rect = unsafe { element.CurrentBoundingRectangle().ok()? };

        // Skip invisible / offscreen elements.
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            return None;
        }

        let is_offscreen = unsafe {
            element
                .CurrentIsOffscreen()
                .map(|value| value.as_bool())
                .unwrap_or(true)
        };
        if is_offscreen {
            return None;
        }

        // Capabilities.
        let is_enabled = unsafe {
            element
                .CurrentIsEnabled()
                .map(|value| value.as_bool())
                .unwrap_or(true)
        };
        let is_keyboard_focusable = unsafe {
            element
                .CurrentIsKeyboardFocusable()
                .map(|value| value.as_bool())
                .unwrap_or(false)
        };
        let is_password = unsafe {
            element
                .CurrentIsPassword()
                .map(|value| value.as_bool())
                .unwrap_or(false)
        };
        let value_pattern = unsafe {
            element
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
        };
        let value = value_pattern
            .as_ref()
            .and_then(|pattern| unsafe { pattern.CurrentValue().ok() })
            .map(|value| value.to_string())
            .unwrap_or_default();
        let value_read_only = value_pattern
            .as_ref()
            .and_then(|pattern| unsafe { pattern.CurrentIsReadOnly().ok() })
            .map(|read_only| read_only.as_bool());
        let signals = ElementAnnotationSignals {
            invoke: pattern_available(element, UIA_IsInvokePatternAvailablePropertyId),
            toggle: pattern_available(element, UIA_IsTogglePatternAvailablePropertyId),
            selection_item: pattern_available(
                element,
                UIA_IsSelectionItemPatternAvailablePropertyId,
            ),
            expand_collapse: pattern_available(
                element,
                UIA_IsExpandCollapsePatternAvailablePropertyId,
            ),
            legacy_default_action: legacy_default_action_available(element),
            value: pattern_available(element, UIA_IsValuePatternAvailablePropertyId),
            text: pattern_available(element, UIA_IsTextPatternAvailablePropertyId),
            value_read_only,
        };
        let can_press = annotation_can_press(&signals);
        let can_set_value = annotation_can_set_text(&signals);
        let can_scroll = pattern_available(element, UIA_IsScrollPatternAvailablePropertyId);

        let eref = store.insert_element(NativeHandle::new(0));

        Some(json!({
            "ref": eref.to_string(),
            "role": role,
            "label": name,
            "automationId": automation_id,
            "runtimeId": runtime_id,
            "parentRuntimeId": parent_runtime_id,
            "className": class_name,
            "value": value,
            "isPassword": is_password,
            "bounds": {
                "x": rect.left,
                "y": rect.top,
                "width": w,
                "height": h,
            },
            "capabilities": {
                "isEnabled": is_enabled,
                "isOffscreen": is_offscreen,
                "isKeyboardFocusable": is_keyboard_focusable,
                "canInvoke": signals.invoke,
                "canPress": can_press,
                "canSetValue": can_set_value,
                "canScroll": can_scroll,
            },
        }))
    }

    pub fn read_live_text(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<String, String> {
        let (_com, _uia, element) = resolve(hwnd, runtime_id_target, automation_id)?;
        Ok(read_text_from_element(&element))
    }

    pub fn live_elements(hwnd: isize) -> Result<Vec<Value>, String> {
        let mut store = RefStore::new();
        uia_extract(&mut store, hwnd)
    }

    pub struct ElementSnapshot {
        pub rect: (f64, f64, f64, f64),
        pub runtime_id: Vec<i32>,
    }

    pub enum PressResult {
        Invoked,
        Toggled(bool),
        Selected(bool),
        Expanded,
        LegacyDefaultAction,
        RequiresForeground,
        NoPattern,
    }

    pub enum SetTextResult {
        Set { value: String },
        Uncertain { reason: &'static str },
        NoPattern,
    }

    pub enum ScrollResult {
        Scrolled,
        Uncertain { reason: &'static str },
        RequiresForeground,
        NoPattern,
    }

    pub fn snapshot(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<ElementSnapshot, String> {
        let (_com, _uia, element) = resolve(hwnd, runtime_id_target, automation_id)?;
        let rect = unsafe {
            element
                .CurrentBoundingRectangle()
                .map_err(|e| format!("CurrentBoundingRectangle: {e}"))?
        };
        Ok(ElementSnapshot {
            rect: (
                f64::from(rect.left),
                f64::from(rect.top),
                f64::from(rect.right - rect.left),
                f64::from(rect.bottom - rect.top),
            ),
            runtime_id: runtime_id(&element).unwrap_or_default(),
        })
    }

    /// Name and value as extract_elements reports them.
    pub fn identity(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<(String, String), String> {
        let (_com, _uia, element) = resolve(hwnd, runtime_id_target, automation_id)?;
        let name = unsafe { element.CurrentName().unwrap_or_default().to_string() };
        let value = unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
            .and_then(|pattern| unsafe { pattern.CurrentValue() })
            .map(|value| value.to_string())
            .unwrap_or_default();
        Ok((name, value))
    }

    pub fn press(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
        background_only: bool,
    ) -> Result<PressResult, String> {
        let (_com, _uia, element) = resolve(hwnd, runtime_id_target, automation_id)?;
        // Both Invoke and Toggle of the stock Framework WPF provider activated
        // the target in real Windows checks. Refuse before either pattern runs.
        if background_only && unsafe { element.CurrentFrameworkId() }.map(|id| id.to_string() == "WPF").unwrap_or(false) {
            return Ok(PressResult::RequiresForeground);
        }
        if let Ok(pattern) = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        } {
            // Legacy WinForms Invoke selects/activates the window. Refuse that
            // provider in background policy; synthesizing BN_CLICKED would
            // bypass the app's normal focus/validation gates.
            if background_only && winforms_invoke_provider(hwnd, &element) {
                return Ok(PressResult::RequiresForeground);
            }
            unsafe {
                pattern.Invoke().map_err(|e| format!("Invoke: {e}"))?;
            }
            return Ok(PressResult::Invoked);
        }
        if let Ok(pattern) = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        } {
            unsafe {
                pattern.Toggle().map_err(|e| format!("Toggle: {e}"))?;
            }
            let state = unsafe {
                pattern
                    .CurrentToggleState()
                    .map(|s| s.0 != 0)
                    .unwrap_or(false)
            };
            return Ok(PressResult::Toggled(state));
        }
        if let Ok(pattern) = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            )
        } {
            unsafe {
                pattern.Select().map_err(|e| format!("Select: {e}"))?;
            }
            let selected = unsafe {
                pattern
                    .CurrentIsSelected()
                    .map(|b| b.as_bool())
                    .unwrap_or(false)
            };
            return Ok(PressResult::Selected(selected));
        }
        if let Ok(pattern) = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                UIA_ExpandCollapsePatternId,
            )
        } {
            unsafe {
                pattern.Expand().map_err(|e| format!("Expand: {e}"))?;
            }
            return Ok(PressResult::Expanded);
        }
        if let Ok(pattern) = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
        } {
            let default_action = unsafe {
                pattern
                    .CurrentDefaultAction()
                    .map(|s| s.to_string())
                    .unwrap_or_default()
            };
            if !default_action.trim().is_empty() {
                if background_only && winforms_invoke_provider(hwnd, &element) {
                    return Ok(PressResult::RequiresForeground);
                }
                unsafe {
                    pattern
                        .DoDefaultAction()
                        .map_err(|e| format!("DoDefaultAction: {e}"))?;
                }
                return Ok(PressResult::LegacyDefaultAction);
            }
        }
        Ok(PressResult::NoPattern)
    }

    fn pattern_available(element: &IUIAutomationElement, property_id: UIA_PROPERTY_ID) -> bool {
        unsafe {
            element
                .GetCurrentPropertyValue(property_id)
                .ok()
                .and_then(|value| bool::try_from(&value).ok())
                .unwrap_or(false)
        }
    }

    fn legacy_default_action_available(element: &IUIAutomationElement) -> bool {
        if !pattern_available(element, UIA_IsLegacyIAccessiblePatternAvailablePropertyId) {
            return false;
        }
        unsafe {
            element
                .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                    UIA_LegacyIAccessiblePatternId,
                )
                .ok()
                .and_then(|pattern| pattern.CurrentDefaultAction().ok())
                .map(|action| !action.to_string().trim().is_empty())
                .unwrap_or(false)
        }
    }

    pub fn set_text(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
        text: &str,
        background_only: bool,
    ) -> Result<SetTextResult, String> {
        let (_com, _uia, element) = resolve(hwnd, runtime_id_target, automation_id)?;
        if let Ok(pattern) =
            unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
        {
            if background_only {
                if let Some(control) = winforms_control(&element, "EDIT") {
                    if unsafe { pattern.CurrentIsReadOnly() }.map_err(|e| format!("IsReadOnly: {e}"))?.as_bool() {
                        return Err("Native input is read-only".to_owned());
                    }
                    let style = unsafe { GetWindowLongW(control, GWL_STYLE) } as u32;
                    ensure_control_enabled(control)?;
                    if style & 0x0800 != 0 { return Err("Native input is read-only".to_owned()); } // ES_READONLY
                    if text.contains('\0') { return Err("Native input text contains a NUL".to_owned()); }
                    let value: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
                    let Some(result) = send_control_message(control, WM_SETTEXT, WPARAM(0), LPARAM(value.as_ptr() as isize))? else {
                        return Ok(SetTextResult::Uncertain { reason: "Native text delivery timed out after dispatch; the value may have changed. Observe before retrying." });
                    };
                    if result == 0 { return Ok(SetTextResult::Uncertain { reason: "Native text delivery did not acknowledge completion; observe the value before retrying." }); }
                    let Ok(value) = (unsafe { pattern.CurrentValue() }) else {
                        return Ok(SetTextResult::Uncertain { reason: "Native text was dispatched but readback failed; observe before retrying." });
                    };
                    let value = value.to_string();
                    if value != text { return Ok(SetTextResult::Uncertain { reason: "The native input changed or normalized the dispatched value; observe before retrying." }); }
                    return Ok(SetTextResult::Set { value });
                }
            }
            let value = BSTR::from(text);
            unsafe {
                pattern
                    .SetValue(&value)
                    .map_err(|e| format!("SetValue: {e}"))?;
            }
            let value = unsafe {
                pattern
                    .CurrentValue()
                    .map(|s| s.to_string())
                    .unwrap_or_default()
            };
            return Ok(SetTextResult::Set { value });
        }
        Ok(SetTextResult::NoPattern)
    }

    fn winforms_control(element: &IUIAutomationElement, kind: &str) -> Option<HWND> {
        let hwnd = unsafe { element.CurrentNativeWindowHandle().ok()? };
        if hwnd.0.is_null() { return None; }
        let mut name = [0u16; 256];
        let len = unsafe { GetClassNameW(hwnd, &mut name) };
        let name = String::from_utf16_lossy(&name[..len.max(0) as usize]);
        name.starts_with(&format!("WindowsForms10.{kind}.")).then_some(hwnd)
    }

    fn winforms_root(hwnd: isize) -> bool {
        let mut name = [0u16; 256];
        let len = unsafe { GetClassNameW(HWND(hwnd as *mut _), &mut name) };
        // ElementHost's WPF Invoke also activates its WinForms root. The leaf
        // has no native HWND, so checking only WindowsForms10.BUTTON misses it.
        String::from_utf16_lossy(&name[..len.max(0) as usize]).starts_with("WindowsForms10.")
    }

    fn winforms_invoke_provider(hwnd: isize, element: &IUIAutomationElement) -> bool {
        // WindowsFormsHost can embed a WinForms button beneath a WPF root.
        // Root class alone cannot identify the activating leaf provider.
        winforms_root(hwnd)
            || winforms_control(element, "BUTTON").is_some()
            || unsafe { element.CurrentFrameworkId() }.map(|id| id.to_string() == "WinForm").unwrap_or(false)
    }

    fn ensure_control_enabled(mut hwnd: HWND) -> Result<(), String> {
        // GetAncestor(GA_PARENT) follows real parents, not the disabled owner
        // of an enabled modal dialog (which GetParent would also return).
        while !hwnd.0.is_null() {
            if (unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32) & WS_DISABLED.0 != 0 {
                return Err("Native input or its parent is disabled".to_owned());
            }
            let parent = unsafe { GetAncestor(hwnd, GA_PARENT) };
            if parent == hwnd { break; }
            hwnd = parent;
        }
        Ok(())
    }

    fn send_control_message(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> Result<Option<usize>, String> {
        let mut result = 0usize;
        let sent = unsafe { SendMessageTimeoutW(hwnd, message, wparam, lparam, SMTO_ABORTIFHUNG | SMTO_BLOCK, 1500, Some(&mut result)) };
        if sent.0 == 0 {
            let error = unsafe { GetLastError() };
            // A timed-out receiver may still be running its TextChanged handler.
            // Never label it undelivered and invite a repeated side effect.
            if error == ERROR_TIMEOUT || error == ERROR_SUCCESS { return Ok(None); }
            return Err(format!("Native control message failed: {error:?}"));
        }
        Ok(Some(result))
    }

    pub fn focus(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<(), String> {
        let (_com, uia, element) = resolve(hwnd, runtime_id_target, automation_id)?;
        let has_focus = || unsafe {
            let focused = uia.GetFocusedElement()?;
            uia.CompareElements(&focused, &element).map(|result| result.as_bool())
        };
        if has_focus().unwrap_or(false) {
            return Ok(());
        }
        unsafe { element.SetFocus().map_err(|e| format!("SetFocus: {e}"))? };
        for _ in 0..5 {
            if has_focus().unwrap_or(false) {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        Err("The referenced control did not receive keyboard focus".to_owned())
    }

    pub fn scroll(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
        x: f64,
        y: f64,
        background_only: bool,
    ) -> Result<ScrollResult, String> {
        let (_com, _uia, element) = resolve(hwnd, runtime_id_target, automation_id)?;
        if background_only {
            if let Some(control) = winforms_control(&element, "SysListView32") {
                ensure_control_enabled(control)?;
                // Only the native report view has the measured line-scroll
                // contract. LVM messages carry integers, never remote pointers.
                if (unsafe { GetWindowLongW(control, GWL_STYLE) } as u32) & 3 != 1 {
                    return Ok(ScrollResult::RequiresForeground);
                }
                let rows = send_control_message(control, 0x1028, WPARAM(0), LPARAM(0))?; // LVM_GETCOUNTPERPAGE
                let Some(rows) = rows.filter(|count| *count > 0) else {
                    return Err("Native list viewport is unavailable; no scroll was dispatched".to_owned());
                };
                let mut rect = RECT::default();
                unsafe { GetClientRect(control, &mut rect) }.map_err(|e| format!("GetClientRect: {e}"))?;
                let line = ((rect.bottom - rect.top) / rows.min(i32::MAX as usize) as i32).max(1);
                let dx = if x > 0.0 { 48isize } else if x < 0.0 { -48isize } else { 0 };
                let dy = if y > 0.0 { line as isize } else if y < 0.0 { -(line as isize) } else { 0 };
                let sent = send_control_message(control, 0x1014, WPARAM(dx as usize), LPARAM(dy))?; // LVM_SCROLL
                if sent.is_none() || sent == Some(0) {
                    return Ok(ScrollResult::Uncertain { reason: "Native list scrolling was dispatched without completion confirmation; observe before retrying." });
                }
                return Ok(ScrollResult::Scrolled);
            }
            if winforms_invoke_provider(hwnd, &element) || unsafe { element.CurrentFrameworkId() }.map(|id| id.to_string() == "WPF").unwrap_or(false) {
                return Ok(ScrollResult::RequiresForeground);
            }
        }
        if let Ok(pattern) = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
        } {
            let horizontal = if x > 0.0 {
                ScrollAmount_SmallIncrement
            } else if x < 0.0 {
                ScrollAmount_SmallDecrement
            } else {
                ScrollAmount_NoAmount
            };
            let vertical = if y > 0.0 {
                ScrollAmount_SmallIncrement
            } else if y < 0.0 {
                ScrollAmount_SmallDecrement
            } else {
                ScrollAmount_NoAmount
            };
            unsafe {
                pattern
                    .Scroll(horizontal, vertical)
                    .map_err(|e| format!("Scroll: {e}"))?;
            }
            return Ok(ScrollResult::Scrolled);
        }
        Ok(ScrollResult::NoPattern)
    }

    pub fn occlusion_ok(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
        x: f64,
        y: f64,
    ) -> Result<bool, String> {
        let (_com, uia, target) = resolve(hwnd, runtime_id_target, automation_id)?;
        let hit = unsafe {
            uia.ElementFromPoint(POINT {
                x: x.round() as i32,
                y: y.round() as i32,
            })
            .map_err(|e| format!("ElementFromPoint: {e}"))?
        };
        let target_id = runtime_id(&target).unwrap_or_default();
        let hit_id = runtime_id(&hit).unwrap_or_default();
        if !target_id.is_empty() && target_id == hit_id {
            return Ok(true);
        }
        let walker = unsafe {
            uia.ControlViewWalker()
                .map_err(|e| format!("ControlViewWalker: {e}"))?
        };
        Ok(is_ancestor(&walker, &target_id, hit) || is_ancestor(&walker, &hit_id, target))
    }

    fn is_ancestor(
        walker: &IUIAutomationTreeWalker,
        ancestor_id: &[i32],
        mut element: IUIAutomationElement,
    ) -> bool {
        if ancestor_id.is_empty() {
            return false;
        }
        for _ in 0..64 {
            let Some(parent) = (unsafe { walker.GetParentElement(&element).ok() }) else {
                return false;
            };
            let parent_id = runtime_id(&parent).unwrap_or_default();
            if parent_id == ancestor_id {
                return true;
            }
            element = parent;
        }
        false
    }

    fn resolve(
        hwnd: isize,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<(ComGuard, IUIAutomation, IUIAutomationElement), String> {
        let com = ComGuard::new()?;
        let uia: IUIAutomation = unsafe {
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance IUIAutomation: {e}"))?
        };
        let root = unsafe {
            uia.ElementFromHandle(HWND(hwnd as *mut _))
                .map_err(|e| format!("ElementFromHandle: {e}"))?
        };
        if runtime_id(&root).as_deref() == Some(runtime_id_target) {
            return Ok((com, uia, root));
        }
        // UIA RuntimeId is exposed as a SAFEARRAY and is not reliably accepted by
        // CreatePropertyCondition across providers/windows-rs VARIANT conversion,
        // so use AutomationId as the fast server-side lookup when available and
        // keep RuntimeId as the authoritative equality check/fallback scan.
        if !automation_id.is_empty() {
            let value = VARIANT::from(automation_id);
            if let Ok(condition) =
                unsafe { uia.CreatePropertyCondition(UIA_AutomationIdPropertyId, &value) }
            {
                if let Ok(element) = unsafe { root.FindFirst(TreeScope_Subtree, &condition) } {
                    if runtime_id(&element).as_deref() == Some(runtime_id_target)
                        || runtime_id_target.is_empty()
                    {
                        return Ok((com, uia, element));
                    }
                    let candidate_id = unsafe {
                        element
                            .CurrentAutomationId()
                            .unwrap_or_default()
                            .to_string()
                    };
                    if candidate_id == automation_id && runtime_id_target.is_empty() {
                        return Ok((com, uia, element));
                    }
                }
            }
        }

        let condition = unsafe {
            uia.CreateTrueCondition()
                .map_err(|e| format!("CreateTrueCondition: {e}"))?
        };
        let found = unsafe {
            root.FindAll(TreeScope_Subtree, &condition)
                .map_err(|e| format!("FindAll: {e}"))?
        };
        let count = unsafe {
            found
                .Length()
                .map_err(|e| format!("ElementArray.Length: {e}"))?
        };
        let mut automation_fallback = None;
        for i in 0..count {
            let element = unsafe {
                found
                    .GetElement(i)
                    .map_err(|e| format!("GetElement({i}): {e}"))?
            };
            if runtime_id(&element).as_deref() == Some(runtime_id_target) {
                return Ok((com, uia, element));
            }
            if !automation_id.is_empty() {
                let candidate_id = unsafe {
                    element
                        .CurrentAutomationId()
                        .unwrap_or_default()
                        .to_string()
                };
                if candidate_id == automation_id && automation_fallback.is_none() {
                    automation_fallback = Some(element);
                }
            }
        }
        if let Some(element) = automation_fallback {
            return Ok((com, uia, element));
        }
        Err("Element reference is stale".to_owned())
    }

    /// Read only UIA's selected ranges/items from the attached HWND. The GUI
    /// thread may retain a native focus control after the dock receives focus.
    pub fn dock_selection(target: HWND, focused: HWND) -> windows::core::Result<Value> {
        let _com = ComGuard::new().map_err(|e| windows::core::Error::new(E_FAIL, e))?;
        let uia: IUIAutomation = unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)? };
        unsafe {
            let root = uia.ElementFromHandle(target)?;
            let walker = uia.ControlViewWalker()?;
            let focused = uia.ElementFromHandle(focused).unwrap_or_else(|_| root.clone());
            if !non_password(&focused) {
                return Ok(json!({}));
            }
            let mut queue = std::collections::VecDeque::from([focused, root]);
            let mut items = Vec::new();
            for _ in 0..160 {
                let Some(element) = queue.pop_front() else { break };
                if !non_password(&element) { continue; }
                if let Ok(text) = element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
                    if let Ok(selection) = text.GetSelection() {
                        for i in 0..selection.Length().unwrap_or(0).min(20) {
                            if let Ok(range) = selection.GetElement(i) {
                                // Verify the selected range's enclosing element and its
                                // ancestors, so a provider cannot surface a secure edit
                                // via a non-secure text container.
                                if range.GetEnclosingElement().is_ok_and(|mut node| {
                                    for _ in 0..32 {
                                        if !non_password(&node) { return false; }
                                        if uia.CompareElements(&element, &node).is_ok_and(|v| v.as_bool()) { return true; }
                                        let Ok(parent) = walker.GetParentElement(&node) else { return false; };
                                        node = parent;
                                    }
                                    false
                                }) {
                                    let selected = range.GetText(20_000).unwrap_or_default().to_string();
                                    if !selected.trim().is_empty() {
                                        return Ok(json!({ "text": selected }));
                                    }
                                }
                            }
                        }
                    }
                }
                if items.is_empty() {
                    if let Ok(pattern) = element.GetCurrentPatternAs::<IUIAutomationSelectionPattern>(UIA_SelectionPatternId) {
                        if let Ok(selection) = pattern.GetCurrentSelection() {
                            items.extend((0..selection.Length().unwrap_or(0).min(20)).filter_map(|i| {
                                let item = selection.GetElement(i).ok()?;
                                if !non_password(&item) { return None; }
                                let name = item.CurrentName().ok()?.to_string();
                                (!name.trim().is_empty()).then_some(name)
                            }));
                        }
                    }
                }
                let mut child = walker.GetFirstChildElement(&element);
                while let Ok(node) = child {
                    if queue.len() >= 160 { break; }
                    child = walker.GetNextSiblingElement(&node);
                    queue.push_back(node);
                }
            }
            Ok(json!({ "items": items }))
        }
    }

    fn non_password(element: &IUIAutomationElement) -> bool {
        unsafe { element.CurrentIsPassword().is_ok_and(|value| !value.as_bool()) }
    }

    fn read_text_from_element(element: &IUIAutomationElement) -> String {
        if let Ok(pattern) =
            unsafe { element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) }
        {
            if let Ok(range) = unsafe { pattern.DocumentRange() } {
                if let Ok(value) = unsafe { range.GetText(-1) } {
                    let text = value.to_string();
                    if !text.is_empty() {
                        return text;
                    }
                }
            }
        }
        if let Ok(pattern) =
            unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
        {
            if let Ok(value) = unsafe { pattern.CurrentValue() } {
                let text = value.to_string();
                if !text.is_empty() {
                    return text;
                }
            }
        }
        unsafe { element.CurrentName().unwrap_or_default().to_string() }
    }

    // -----------------------------------------------------------------------
    // COM lifetime guard
    // -----------------------------------------------------------------------

    /// Calls `CoInitializeEx` on construction and `CoUninitialize` on drop.
    struct ComGuard;

    impl ComGuard {
        fn new() -> Result<Self, String> {
            // SAFETY: COM must be initialised for the calling thread before
            // any UIA calls.  S_OK (0) and S_FALSE (1) are both success
            // indicators; only a negative HRESULT means failure.
            let hr = unsafe { CoInitializeEx(Some(std::ptr::null()), COINIT_APARTMENTTHREADED) };
            if hr.0 < 0 {
                return Err(format!("CoInitializeEx failed: {:#010x}", hr.0));
            }
            Ok(Self)
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            // SAFETY: each successful CoInitializeEx (including S_FALSE) must
            // be balanced with a CoUninitialize.
            unsafe {
                CoUninitialize();
            }
        }
    }
}

#[cfg(windows)]
pub use native::{
    dock_selection, focus, identity, live_elements, occlusion_ok, press, read_live_text, scroll, set_text, snapshot,
    uia_extract, ElementSnapshot, PressResult, ScrollResult, SetTextResult,
};

#[cfg(not(windows))]
#[derive(Clone, Debug)]
pub struct ElementSnapshot {
    pub rect: (f64, f64, f64, f64),
    pub runtime_id: Vec<i32>,
}
#[cfg(not(windows))]
pub enum PressResult {
    Invoked,
    Toggled(bool),
    Selected(bool),
    Expanded,
    LegacyDefaultAction,
    RequiresForeground,
    NoPattern,
}
#[cfg(not(windows))]
pub enum SetTextResult {
    Set { value: String },
    Uncertain { reason: &'static str },
    NoPattern,
}
#[cfg(not(windows))]
pub enum ScrollResult {
    Scrolled,
    Uncertain { reason: &'static str },
    RequiresForeground,
    NoPattern,
}
#[cfg(not(windows))]
pub fn read_live_text(
    _hwnd: isize,
    _runtime_id: &[i32],
    _automation_id: &str,
) -> Result<String, String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn live_elements(_hwnd: isize) -> Result<Vec<Value>, String> {
    Ok(Vec::new())
}
#[cfg(not(windows))]
pub fn snapshot(
    _hwnd: isize,
    _runtime_id: &[i32],
    _automation_id: &str,
) -> Result<ElementSnapshot, String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn identity(
    _hwnd: isize,
    _runtime_id: &[i32],
    _automation_id: &str,
) -> Result<(String, String), String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn press(
    _hwnd: isize,
    _runtime_id: &[i32],
    _automation_id: &str,
    _background_only: bool,
) -> Result<PressResult, String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn set_text(
    _hwnd: isize,
    _runtime_id: &[i32],
    _automation_id: &str,
    _text: &str,
    _background_only: bool,
) -> Result<SetTextResult, String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn focus(_hwnd: isize, _runtime_id: &[i32], _automation_id: &str) -> Result<(), String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn scroll(
    _hwnd: isize,
    _runtime_id: &[i32],
    _automation_id: &str,
    _x: f64,
    _y: f64,
    _background_only: bool,
) -> Result<ScrollResult, String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn occlusion_ok(
    _hwnd: isize,
    _runtime_id: &[i32],
    _automation_id: &str,
    _x: f64,
    _y: f64,
) -> Result<bool, String> {
    Err("UIA is only supported on Windows".to_owned())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod unit_tests {
    use super::*;
    use crate::refs::NativeHandle;
    use serde_json::json;

    // -- Platform support check (non-Windows) -------------------------------

    #[test]
    #[cfg(not(windows))]
    fn test_extract_elements_empty_on_non_windows() {
        let mut store = RefStore::new();
        let result = extract_elements(&mut store, 0);
        assert!(result.is_empty());
    }

    // -- Role mapping (cross-platform) --------------------------------------

    #[test]
    fn test_control_type_to_role_edit() {
        assert_eq!(control_type_to_role(50004), "edit");
    }

    #[test]
    fn test_control_type_to_role_button() {
        assert_eq!(control_type_to_role(50000), "button");
    }

    #[test]
    fn test_control_type_to_role_checkbox() {
        assert_eq!(control_type_to_role(50002), "checkbox");
    }

    #[test]
    fn test_control_type_to_role_radio() {
        assert_eq!(control_type_to_role(50007), "radio");
    }

    #[test]
    fn test_control_type_to_role_window() {
        assert_eq!(control_type_to_role(50032), "window");
    }

    #[test]
    fn test_control_type_to_role_pane() {
        assert_eq!(control_type_to_role(50033), "pane");
    }

    #[test]
    fn test_control_type_to_role_menu_item() {
        assert_eq!(control_type_to_role(50010), "menuItem");
    }

    #[test]
    fn test_control_type_to_role_list_item() {
        assert_eq!(control_type_to_role(50009), "listItem");
    }

    #[test]
    fn test_control_type_to_role_document() {
        assert_eq!(control_type_to_role(50030), "document");
    }

    #[test]
    fn test_control_type_to_role_unknown() {
        assert_eq!(control_type_to_role(99999), "unknown");
        assert_eq!(control_type_to_role(0), "unknown");
    }

    // -- Element JSON shape (cross-platform) --------------------------------

    #[test]
    fn test_element_json_shape() {
        let mut store = RefStore::new();
        let eref = store.insert_element(NativeHandle::new(0));
        let ref_str = eref.to_string();

        let element = json!({
            "ref": ref_str,
            "role": "edit",
            "label": "Test Label",
            "automationId": "1001",
            "runtimeId": [42, 7, 9],
            "className": "Edit",
            "bounds": {
                "x": 10,
                "y": 20,
                "width": 100,
                "height": 30,
            },
            "capabilities": {
                "isEnabled": true,
                "isOffscreen": false,
                "isKeyboardFocusable": true,
            },
        });

        assert_eq!(element["ref"].as_str(), Some("@e1"));
        assert_eq!(element["role"].as_str(), Some("edit"));
        assert_eq!(element["label"].as_str(), Some("Test Label"));
        assert_eq!(element["automationId"].as_str(), Some("1001"));
        let runtime_id = element["runtimeId"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_i64().unwrap() as i32)
            .collect::<Vec<_>>();
        assert_eq!(runtime_id, vec![42, 7, 9]);
        assert_eq!(element["className"].as_str(), Some("Edit"));
        assert!(element["bounds"].is_object());
        assert_eq!(element["bounds"]["x"], 10);
        assert_eq!(element["bounds"]["y"], 20);
        assert_eq!(element["bounds"]["width"], 100);
        assert_eq!(element["bounds"]["height"], 30);
        assert!(element["capabilities"].is_object());
        assert_eq!(element["capabilities"]["isEnabled"], true);
        assert_eq!(element["capabilities"]["isOffscreen"], false);
        assert_eq!(element["capabilities"]["isKeyboardFocusable"], true);
    }

    #[test]
    fn pressability_annotation_matrix_matches_grounding_ladder() {
        let base = ElementAnnotationSignals::default();
        assert!(!annotation_can_press(&base));

        let cases = [
            ElementAnnotationSignals {
                invoke: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                toggle: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                selection_item: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                expand_collapse: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                legacy_default_action: true,
                ..base.clone()
            },
        ];
        for signals in cases {
            assert!(annotation_can_press(&signals));
        }
    }

    #[test]
    fn text_editable_annotation_matrix_matches_set_text_grounding() {
        assert!(!annotation_can_set_text(
            &ElementAnnotationSignals::default()
        ));
        assert!(annotation_can_set_text(&ElementAnnotationSignals {
            value: true,
            value_read_only: Some(false),
            ..Default::default()
        }));
        assert!(!annotation_can_set_text(&ElementAnnotationSignals {
            value: true,
            value_read_only: Some(true),
            ..Default::default()
        }));
        assert!(annotation_can_set_text(&ElementAnnotationSignals {
            text: true,
            ..Default::default()
        }));
    }

    #[test]
    fn test_ax_targets_response_shape() {
        // Simulate the screenshot response with axTargets.
        let mut store = RefStore::new();
        let eref = store.insert_element(NativeHandle::new(0));
        let ref_str = eref.to_string();

        let response = json!({
            "target": "@w1",
            "capture": {
                "stateId": "s-0",
                "width": 800,
                "height": 600,
                "imageFormat": "png",
                "imageBase64": "dummy",
            },
            "axTargets": [
                {
                    "ref": ref_str,
                    "role": "edit",
                    "label": "Address bar",
                    "automationId": "1001",
                    "className": "Edit",
                    "bounds": { "x": 0, "y": 0, "width": 800, "height": 30 },
                    "capabilities": {
                        "isEnabled": true,
                        "isOffscreen": false,
                        "isKeyboardFocusable": true,
                    },
                }
            ],
            "warnings": [],
        });

        assert_eq!(response["target"].as_str(), Some("@w1"));
        assert!(response["capture"].is_object());
        assert!(response["warnings"].is_array());
        assert!(response["axTargets"].is_array());

        let targets = response["axTargets"].as_array().unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0]["ref"].as_str(), Some("@e1"));
        assert_eq!(targets[0]["role"].as_str(), Some("edit"));
    }
}
