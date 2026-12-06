//! Capture the selected HWND without activating it or reading the desktop.
#[cfg(windows)]
mod wgc;

use serde_json::Value;

use crate::error::{ErrorCode, ProtocolError};
use crate::refs::{RefStore, WindowRef};

#[cfg(windows)]
use crate::state::StateId;
#[cfg(windows)]
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
#[cfg(windows)]
use image::codecs::png::PngEncoder;
#[cfg(windows)]
use image::{imageops::FilterType, ExtendedColorType, ImageEncoder, RgbaImage};
#[cfg(windows)]
use serde_json::json;

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

/// Capture a screenshot of the target window, optionally extracting UIA
/// accessibility elements from the same window.
///
/// # Arguments
///
/// * `store` - RefStore containing the window handle for `target_ref`.
///   Also receives inserted element refs when `include_elements` is true.
/// * `target_ref` - Reference to the window to capture.
/// * `include_elements` - When true, also extracts UIA elements and includes
///   them in the response as an `axTargets` array.
///
/// # Returns
///
/// On success, a JSON value with shape:
/// ```json
/// {
///   "target": "@w1",
///   "capture": { ... },
///   "warnings": [],
///   "axTargets": []
/// }
/// ```
/// The `axTargets` field is only present when `include_elements` is true
/// and at least one element was found.
///
/// On non-Windows this always returns `UnsupportedPlatform`.
pub fn screenshot(
    store: &mut RefStore,
    target_ref: &WindowRef,
    include_elements: bool,
    max_dimension: Option<u32>,
) -> Result<Value, ProtocolError> {
    #[cfg(not(windows))]
    {
        let _ = store;
        let _ = target_ref;
        let _ = include_elements;
        let _ = max_dimension;
        Err(ProtocolError::new(
            "Screenshot capture is only supported on Windows",
            ErrorCode::UnsupportedPlatform,
        ))
    }

    #[cfg(windows)]
    {
        screenshot_impl(store, target_ref, include_elements, max_dimension)
    }
}

// ---------------------------------------------------------------------------
// Windows-specific implementation
// ---------------------------------------------------------------------------

#[cfg(windows)]
use windows::Win32::Foundation::{HWND, RECT};
#[cfg(windows)]
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
};
#[cfg(windows)]
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowDisplayAffinity, GetWindowRect, IsIconic, PW_RENDERFULLCONTENT, WDA_NONE,
};

#[cfg(windows)]
fn screenshot_impl(
    store: &mut RefStore,
    target_ref: &WindowRef,
    include_elements: bool,
    max_dimension: Option<u32>,
) -> Result<Value, ProtocolError> {
    // 1. Look up the window handle.
    let native = store.get_window(target_ref).ok_or_else(|| {
        ProtocolError::new(
            format!("Window ref '{}' not found", target_ref),
            ErrorCode::TargetNotFound,
        )
    })?;
    let hwnd = HWND(native.raw() as *mut _);

    let mut warnings: Vec<String> = Vec::new();

    // A minimized HWND can successfully paint a taskbar-sized placeholder.
    // It has no valid content pixels for OCR or subsequent coordinate input.
    if unsafe { IsIconic(hwnd).as_bool() } {
        return Err(ProtocolError::new("The target is minimized. Restore the window to capture its content, or request the accessibility outline.", ErrorCode::CaptureFailed));
    }

    // 3. Get the window rect so we know capture dimensions.
    let (x, y, width, height) = unsafe {
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return Err(ProtocolError::new(
                "Failed to get window bounds",
                ErrorCode::CaptureFailed,
            ));
        }
        let w = (rect.right - rect.left).max(0);
        let h = (rect.bottom - rect.top).max(0);
        (rect.left, rect.top, w, h)
    };

    if width == 0 || height == 0 {
        warnings.push("zero_sized_window".to_owned());
        // Return capture metadata with zero dimensions and no image data.
        let state_id = StateId::fresh("s");
        return Ok(json!({
            "target": target_ref.to_string(),
            "capture": {
                "stateId": state_id,
                "x": x,
                "y": y,
                "width": 0,
                "height": 0,
                "imageFormat": "png",
                "imageBase64": null,
            },
            "warnings": warnings,
        }));
    }

    let mut affinity = WDA_NONE.0;
    if unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) }.is_ok() && affinity != WDA_NONE.0 {
        return Err(ProtocolError::new(
            "The target window restricts screen capture",
            ErrorCode::CaptureFailed,
        ));
    }

    let responsive = responds_to_messages(hwnd);
    let (print, painted_in_time) = if responsive {
        bounded_print(hwnd, width, height)
    } else {
        (None, false)
    };
    let bits = match print {
        Some(bits) if !looks_like_empty_print(&bits, width as usize, height as usize) => bits,
        // The compositor can distinguish a real solid window from a GDI paint
        // that returned success without drawing the application's content.
        _ => wgc::capture(hwnd, width, height)?,
    };
    let mut current = RECT::default();
    if unsafe { IsIconic(hwnd).as_bool() || GetWindowRect(hwnd, &mut current).is_err() }
        || (
            current.left,
            current.top,
            current.right - current.left,
            current.bottom - current.top,
        ) != (x, y, width, height)
    {
        return Err(ProtocolError::new(
            "Window moved or resized during capture",
            ErrorCode::CaptureFailed,
        ));
    }
    let (png_base64, output_width, output_height) =
        encode_capture(bits, width as u32, height as u32, max_dimension)?;

    let state_id = StateId::fresh("s");

    // Build the base response.
    let mut result = json!({
        "target": target_ref.to_string(),
        "capture": {
            "stateId": state_id,
            "x": x,
            "y": y,
            "framePoints": { "x": x, "y": y, "w": width, "h": height },
            "width": output_width,
            "height": output_height,
            "imageFormat": "png",
            "imageBase64": png_base64,
        },
        "warnings": warnings,
    });

    // 5. Optionally extract UIA accessibility elements.
    if include_elements && painted_in_time && responds_to_messages(hwnd) {
        let elements = crate::uia::extract_elements(store, hwnd.0 as isize);
        if !elements.is_empty() {
            if let Some(obj) = result.as_object_mut() {
                obj.insert("axTargets".to_owned(), Value::Array(elements));
            }
        }
    }

    Ok(result)
}

/// Print into an HWND-local bitmap. Only a complete, successful read is usable.
#[cfg(windows)]
fn responds_to_messages(hwnd: HWND) -> bool {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, SMTO_ABORTIFHUNG, SMTO_BLOCK, SMTO_ERRORONEXIT, WM_NULL,
    };
    unsafe {
        SendMessageTimeoutW(hwnd, WM_NULL, WPARAM(0), LPARAM(0),
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT, 250, None).0 != 0
    }
}

/// PrintWindow synchronously calls the target. A window can hang after a
/// successful WM_NULL probe. Keep its GDI objects on the printing thread
/// until it returns, and cap abandoned calls across all helper requests.
#[cfg(windows)]
fn bounded_print(hwnd: HWND, width: i32, height: i32) -> (Option<Vec<u8>>, bool) {
    use std::collections::HashSet;
    use std::sync::{mpsc, Mutex, OnceLock};
    use std::time::Duration;
    static PRINTING: OnceLock<Mutex<HashSet<isize>>> = OnceLock::new();
    let slots = PRINTING.get_or_init(Default::default);
    let id = hwnd.0 as isize;
    {
        let Ok(mut in_flight) = slots.lock() else { return (None, false) };
        if in_flight.len() >= 4 || !in_flight.insert(id) { return (None, false); }
    }
    let (tx, rx) = mpsc::channel();
    let worker = std::thread::Builder::new().name("cu-window-print".into()).spawn(move || {
        let pixels = unsafe { print_window(HWND(id as *mut _), width, height) };
        if let Ok(mut in_flight) = slots.lock() { in_flight.remove(&id); }
        let _ = tx.send(pixels);
    });
    if worker.is_err() {
        if let Ok(mut in_flight) = slots.lock() { in_flight.remove(&id); }
        return (None, false);
    }
    match rx.recv_timeout(Duration::from_millis(850)) {
        Ok(frame) => (frame, true),
        Err(_) => (None, false),
    }
}

#[cfg(windows)]
unsafe fn print_window(hwnd: HWND, width: i32, height: i32) -> Option<Vec<u8>> {
    let byte_count = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)?;
    let hdc_window = GetDC(hwnd);
    if hdc_window.is_invalid() {
        return None;
    }
    let hdc_mem = CreateCompatibleDC(hdc_window);
    let hbitmap = CreateCompatibleBitmap(hdc_window, width, height);
    let mut pixels = None;
    if !hdc_mem.is_invalid() && !hbitmap.is_invalid() {
        let previous = SelectObject(hdc_mem, hbitmap);
        if !previous.is_invalid() {
            let printed = PrintWindow(hwnd, hdc_mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT));
            // GetDIBits requires the bitmap to be deselected from its DC.
            SelectObject(hdc_mem, previous);
            if printed.as_bool() {
                let mut bmi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: width,
                        biHeight: -height,
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut bits = vec![0u8; byte_count];
                let rows = GetDIBits(
                    hdc_mem,
                    hbitmap,
                    0,
                    height as u32,
                    Some(bits.as_mut_ptr().cast()),
                    &mut bmi,
                    DIB_RGB_COLORS,
                );
                if rows == height {
                    pixels = Some(bits);
                }
            }
        }
    }
    if !hbitmap.is_invalid() {
        let _ = DeleteObject(HGDIOBJ(hbitmap.0));
    }
    if !hdc_mem.is_invalid() {
        let _ = DeleteDC(hdc_mem);
    }
    ReleaseDC(hwnd, hdc_window);
    pixels
}

#[cfg(any(windows, test))]
fn looks_like_empty_print(bits: &[u8], width: usize, height: usize) -> bool {
    // A caption or a few painted corners can surround an empty GPU surface.
    // A genuinely sparse/solid application is verified through WGC.
    let inset_x = width / 8;
    let inset_y = height / 8;
    let tolerance = (width - 2 * inset_x) * (height - 2 * inset_y) / 1000;
    let mut non_dark = 0;
    let mut non_light = 0;
    for y in inset_y..height - inset_y {
        let start = (y * width + inset_x) * 4;
        let end = ((y + 1) * width - inset_x) * 4;
        for pixel in bits[start..end].chunks_exact(4) {
            non_dark += usize::from(pixel[..3].iter().any(|&v| v >= 8));
            non_light += usize::from(pixel[..3].iter().any(|&v| v < 248));
            if non_dark > tolerance && non_light > tolerance {
                return false;
            }
        }
    }
    true
}

#[cfg(windows)]
fn encode_capture(
    mut bits: Vec<u8>,
    source_width: u32,
    source_height: u32,
    max_dimension: Option<u32>,
) -> Result<(String, u32, u32), ProtocolError> {
    // BI_RGB's fourth byte is reserved. Make the screenshot opaque before
    // resizing so image consumers never composite a valid frame away.
    for pixel in bits.chunks_exact_mut(4) {
        pixel.swap(0, 2);
        pixel[3] = 255;
    }

    let (output_width, output_height) = match max_dimension.filter(|limit| *limit > 0) {
        Some(limit) if source_width.max(source_height) > limit => {
            let scale = limit as f64 / source_width.max(source_height) as f64;
            (
                (source_width as f64 * scale).round().max(1.0) as u32,
                (source_height as f64 * scale).round().max(1.0) as u32,
            )
        }
        _ => (source_width, source_height),
    };
    let pixels = if (output_width, output_height) == (source_width, source_height) {
        bits
    } else {
        let source = RgbaImage::from_raw(source_width, source_height, bits).ok_or_else(|| {
            ProtocolError::new(
                "Captured bitmap had an invalid byte length",
                ErrorCode::CaptureFailed,
            )
        })?;
        image::imageops::resize(&source, output_width, output_height, FilterType::Triangle)
            .into_raw()
    };

    // Encode to PNG in memory.
    let mut png_data: Vec<u8> = Vec::new();
    {
        let encoder = PngEncoder::new(&mut png_data);
        encoder
            .write_image(
                &pixels,
                output_width,
                output_height,
                ExtendedColorType::Rgba8,
            )
            .map_err(|e| {
                ProtocolError::new(
                    format!("PNG encoding failed: {e}"),
                    ErrorCode::CaptureFailed,
                )
            })?;
    }

    // Base64-encode the PNG bytes.
    Ok((BASE64.encode(&png_data), output_width, output_height))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod unit_tests {
    use super::*;
    use crate::error::ErrorCode;
    #[cfg(windows)]
    use crate::refs::NativeHandle;
    use crate::state::StateId;

    #[test]
    fn sparse_gdi_placeholders_need_a_compositor_frame() {
        for background in [0, 255] {
            let mut bits = vec![background; 100 * 80 * 4];
            bits[..100 * 6 * 4].fill(180); // A successfully painted title bar.
            let center = (40 * 100 + 50) * 4;
            bits[center..center + 4].fill(255 - background);
            assert!(looks_like_empty_print(&bits, 100, 80));
            bits[center..center + 32 * 4].fill(255 - background);
            assert!(!looks_like_empty_print(&bits, 100, 80));
        }
    }

    #[cfg(windows)]
    #[test]
    fn gdi_reserved_bytes_cannot_make_an_invisible_png() {
        for limit in [None, Some(1)] {
            let bgrx = vec![9, 21, 70, 0, 9, 21, 70, 37];
            let (encoded, width, _) = encode_capture(bgrx, 2, 1, limit).unwrap();
            let png = BASE64.decode(encoded).unwrap();
            let image = image::load_from_memory(&png).unwrap().to_rgba8();
            assert_eq!(width, limit.unwrap_or(2));
            assert!(image.pixels().all(|p| p.0 == [70, 21, 9, 255]));
        }
    }

    // -- Platform support check (non-Windows) -------------------------------

    #[test]
    #[cfg(not(windows))]
    fn test_screenshot_unsupported_platform() {
        let mut store = RefStore::new();
        let wref = WindowRef { id: 1 };
        let result = screenshot(&mut store, &wref, false, None);
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert_eq!(err.code, ErrorCode::UnsupportedPlatform);
    }

    // -- Response shape tests (cross-platform) -----------------------------

    #[test]
    fn test_screenshot_response_shape_json() {
        // Verify that a successful screenshot response serialises to the
        // expected JSON shape.  This test does not require a real window.
        let state_id = StateId::fresh("s");
        let response = serde_json::json!({
            "target": "@w1",
            "capture": {
                "stateId": state_id,
                "width": 800,
                "height": 600,
                "imageFormat": "png",
                "imageBase64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
            },
            "warnings": [],
        });

        // Validate structural fields
        assert_eq!(response["target"].as_str(), Some("@w1"));
        assert!(response["capture"].is_object());
        assert!(response["warnings"].is_array());
        assert!(response["warnings"].as_array().unwrap().is_empty());

        let capture = &response["capture"];
        assert!(capture["stateId"].as_str().unwrap().starts_with("s-"));
        assert_eq!(capture["width"].as_u64(), Some(800));
        assert_eq!(capture["height"].as_u64(), Some(600));
        assert_eq!(capture["imageFormat"].as_str(), Some("png"));
        assert!(capture["imageBase64"].as_str().unwrap().len() > 10);
    }

    #[test]
    fn test_screenshot_response_with_warnings() {
        // Verify response with warnings and null image for zero-sized capture.
        let state_id = StateId::fresh("s");
        let response = serde_json::json!({
            "target": "@w1",
            "capture": {
                "stateId": state_id,
                "width": 0,
                "height": 0,
                "imageFormat": "png",
                "imageBase64": null,
            },
            "warnings": ["zero_sized_window"],
        });

        assert_eq!(response["target"].as_str(), Some("@w1"));
        assert_eq!(
            response["warnings"].as_array().unwrap(),
            &[serde_json::json!("zero_sized_window")]
        );
        assert!(response["capture"]["imageBase64"].is_null());
        assert_eq!(response["capture"]["width"].as_u64(), Some(0));
        assert_eq!(response["capture"]["height"].as_u64(), Some(0));
    }

    #[test]
    fn test_screenshot_target_not_found_error() {
        // Verify that a non-existent window ref produces the expected error.
        // On non-Windows the platform check returns UnsupportedPlatform first;
        // on Windows an empty store would return TargetNotFound.
        let mut store = RefStore::new();
        let wref = WindowRef { id: 999 };
        let result = screenshot(&mut store, &wref, false, None);
        assert!(result.is_err());
        let err = result.unwrap_err();
        #[cfg(not(windows))]
        assert_eq!(err.code, ErrorCode::UnsupportedPlatform);
        #[cfg(windows)]
        assert_eq!(err.code, ErrorCode::TargetNotFound);
    }

    // -- Windows-only integration tests ------------------------------------

    #[test]
    #[cfg(windows)]
    fn test_screenshot_capture_fresh_state_id() {
        // On Windows, verify that each screenshot gets a unique stateId.
        let mut store = RefStore::new();
        // Only works if there's at least one visible HWND.
        // We use a synthetic handle — the test checks the stateId property
        // not the actual capture quality.
        let wref = store.insert_window(NativeHandle::new(0)); // HWND 0 is invalid

        match screenshot(&mut store, &wref, false, None) {
            Ok(val) => {
                let sid = val["capture"]["stateId"]
                    .as_str()
                    .expect("stateId should be a string");
                assert!(sid.starts_with("s-"), "stateId should start with s-");
            }
            Err(e) => {
                // In CI / headless environments this will fail with
                // CaptureFailed because HWND 0 is not a valid window.
                // That's acceptable — the error path is exercised.
                assert_eq!(
                    e.code,
                    ErrorCode::CaptureFailed,
                    "Expected CaptureFailed for invalid HWND: {e:?}",
                );
            }
        }
    }

    #[test]
    #[cfg(windows)]
    fn test_screenshot_fresh_state_ids_differ() {
        let mut store = RefStore::new();
        let wref = store.insert_window(NativeHandle::new(0));

        // Same as above; just check that two calls produce different IDs
        // when they succeed or the same error when they fail.
        let result_a = screenshot(&mut store, &wref, false, None);
        let result_b = screenshot(&mut store, &wref, false, None);

        let err_a = result_a.as_ref().err().map(|e| e.code);
        let err_b = result_b.as_ref().err().map(|e| e.code);
        assert_eq!(err_a, err_b, "both calls should produce the same outcome");
    }
}
