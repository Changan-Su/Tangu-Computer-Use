//! Local recognition of text in the exact window image returned by capture.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::imageops::FilterType;
use serde_json::{json, Value};
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;

use crate::winrt::WinRt;

pub fn picture_text(encoded: &str) -> Result<Vec<Value>, Box<dyn std::error::Error>> {
    let _apartment = WinRt::initialize()?;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()?;
    let limit = OcrEngine::MaxImageDimension()?;
    let png = STANDARD.decode(encoded)?;
    let source = image::load_from_memory_with_format(&png, image::ImageFormat::Png)?;
    let (original_w, original_h) = (source.width(), source.height());
    let gray = if original_w.max(original_h) > limit {
        source.resize(limit, limit, FilterType::Triangle).into_luma8()
    } else {
        source.into_luma8()
    };
    let (width, height) = gray.dimensions();
    let writer = DataWriter::new()?;
    writer.WriteBytes(gray.as_raw())?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
        &writer.DetachBuffer()?, BitmapPixelFormat::Gray8, width as i32, height as i32,
    )?;
    let result = engine.RecognizeAsync(&bitmap)?.get()?;
    let (scale_x, scale_y) = (original_w as f32 / width as f32, original_h as f32 / height as f32);
    let mut nodes = Vec::new();
    for line in result.Lines()? {
        let text = line.Text()?.to_string_lossy();
        let mut left = f32::MAX;
        let mut top = f32::MAX;
        let mut right: f32 = 0.0;
        let mut bottom: f32 = 0.0;
        for word in line.Words()? {
            let rect = word.BoundingRect()?;
            left = left.min(rect.X);
            top = top.min(rect.Y);
            right = right.max(rect.X + rect.Width);
            bottom = bottom.max(rect.Y + rect.Height);
        }
        if text.trim().is_empty() || left >= right || top >= bottom {
            continue;
        }
        nodes.push(json!({
            "ref": format!("pic_{}", nodes.len() + 1), "role": "Image", "pictureOnly": true,
            "title": text, "rect": {
                "x": left * scale_x, "y": top * scale_y,
                "w": (right - left) * scale_x, "h": (bottom - top) * scale_y
            }
        }));
    }
    Ok(nodes)
}

/// Drop protected fields and labels already present in the same part of the UIA tree.
fn suppressed(node: &Value, pic: &Value) -> bool {
    let a = &node["rect"];
    let b = &pic["rect"];
    let n = |r: &Value, key: &str| r[key].as_f64().unwrap_or(0.0);
    let intersects = n(a, "x") < n(b, "x") + n(b, "w") && n(b, "x") < n(a, "x") + n(a, "w")
        && n(a, "y") < n(b, "y") + n(b, "h") && n(b, "y") < n(a, "y") + n(a, "h");
    if intersects && (node["isPassword"] == true || ["title", "value"].iter().any(|&k| node[k] == pic["title"])) {
        return true;
    }
    node["children"].as_array().is_some_and(|items| items.iter().any(|child| suppressed(child, pic)))
}

pub fn attach(outline: &mut Value, mut nodes: Vec<Value>) {
    nodes.retain(|pic| !suppressed(outline, pic));
    if let Some(children) = outline["children"].as_array_mut() {
        children.extend(nodes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protects_secure_regions_and_keeps_distinct_repeated_labels() {
        let rect = json!({ "x": 10, "y": 8, "w": 150, "h": 23 });
        let mut root = json!({ "children": [
            { "title": "Open", "rect": rect },
            { "isPassword": true, "rect": { "x": 10, "y": 80, "w": 150, "h": 23 } }
        ] });
        attach(&mut root, vec![
            json!({ "title": "Open", "rect": rect }),
            json!({ "title": "protected", "rect": { "x": 12, "y": 83, "w": 120, "h": 14 } }),
            json!({ "title": "Open", "rect": { "x": 10, "y": 180, "w": 120, "h": 14 } }),
        ]);
        assert_eq!(root["children"].as_array().unwrap().len(), 3);
        assert_eq!(root["children"][2]["rect"]["y"], 180);
    }

    #[test]
    #[ignore = "requires an installed Windows OCR language"]
    fn reads_printed_line_within_image_coordinates() {
        let data = STANDARD.encode(include_bytes!("../tests/fixtures/printed-line.png"));
        let nodes = picture_text(&data).expect("recognize the fixture using Windows OCR");
        let line = nodes.iter().find(|node| {
            node["title"].as_str().unwrap_or("").to_lowercase().replace(' ', "").contains("windowcapture428")
        }).expect("expected the printed line");
        let rect = &line["rect"];
        assert!(rect["x"].as_f64().unwrap() < 40.0 && rect["y"].as_f64().unwrap() < 50.0);
        assert!(rect["w"].as_f64().unwrap() > 300.0 && rect["h"].as_f64().unwrap() > 20.0);
    }
}
