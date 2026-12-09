use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::NonNull;
use std::slice;
use std::thread;
use std::time::{Duration, Instant};

use windows::core::{factory, IInspectable, Interface};
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{E_NOINTERFACE, HMODULE, HWND, RECT, RPC_E_CHANGED_MODE};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_FLAG_DO_NOT_WAIT,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Dxgi::{IDXGIDevice, DXGI_ERROR_WAS_STILL_DRAWING};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{
    RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED, RO_INIT_SINGLETHREADED,
};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, GetWindowThreadProcessId, IsIconic};

use crate::error::{ErrorCode, ProtocolError};

#[cfg(test)]
mod tests;

const FRAME_TIMEOUT: Duration = Duration::from_millis(900);
const FRAME_POLL_INTERVAL: Duration = Duration::from_millis(12);

fn capture_failure(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(message.into(), ErrorCode::CaptureFailed)
}

fn winrt_error(error: windows::core::Error) -> ProtocolError {
    capture_failure(format!("Windows Graphics Capture: {error}"))
}

struct WinRt;

impl WinRt {
    fn initialize() -> windows::core::Result<Self> {
        unsafe {
            match RoInitialize(RO_INIT_MULTITHREADED) {
                Err(error) if error.code() == RPC_E_CHANGED_MODE => {
                    RoInitialize(RO_INIT_SINGLETHREADED)?
                }
                result => result?,
            }
        }
        Ok(Self)
    }
}

impl Drop for WinRt {
    fn drop(&mut self) {
        // Every successful RoInitialize must be paired on this thread.
        unsafe { RoUninitialize() }
    }
}

struct FramePool(Direct3D11CaptureFramePool);

impl Drop for FramePool {
    fn drop(&mut self) {
        let _ = self.0.Close();
    }
}

struct Session(GraphicsCaptureSession);

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.0.Close();
    }
}

#[derive(PartialEq)]
struct Geometry {
    window: RECT,
    visible: Option<RECT>,
    pid: u32,
    thread_id: u32,
}

impl Geometry {
    fn read(hwnd: HWND) -> Result<Self, ProtocolError> {
        let mut window = RECT::default();
        let mut visible = RECT::default();
        let mut pid = 0;
        unsafe {
            let thread_id = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if thread_id == 0 || IsIconic(hwnd).as_bool() {
                return Err(capture_failure("Target window is unavailable for capture"));
            }
            GetWindowRect(hwnd, &mut window).map_err(winrt_error)?;
            let has_visible_rect = DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut visible as *mut RECT).cast::<c_void>(),
                size_of::<RECT>() as u32,
            )
            .is_ok();
            Ok(Self {
                window,
                visible: has_visible_rect.then_some(visible),
                pid,
                thread_id,
            })
        }
    }

    fn frame_offset(&self, width: i32, height: i32) -> Option<(usize, usize)> {
        let window = self.window;
        if window.right - window.left == width && window.bottom - window.top == height {
            return Some((0, 0));
        }
        // DWM can omit the invisible resize border included by GetWindowRect.
        // Preserve window-relative coordinates by padding only known insets.
        let visible = self.visible?;
        if visible.right - visible.left == width
            && visible.bottom - visible.top == height
            && visible.left >= window.left
            && visible.top >= window.top
            && visible.right <= window.right
            && visible.bottom <= window.bottom
        {
            return Some((
                (visible.left - window.left) as usize,
                (visible.top - window.top) as usize,
            ));
        }
        None
    }
}

/// Returns top-down BGRX pixels in the coordinates of GetWindowRect.
pub(super) fn capture(hwnd: HWND, width: i32, height: i32) -> Result<Vec<u8>, ProtocolError> {
    let geometry = Geometry::read(hwnd)?;
    if width <= 0
        || height <= 0
        || geometry.window.right - geometry.window.left != width
        || geometry.window.bottom - geometry.window.top != height
    {
        return Err(capture_failure(
            "Window bounds changed before graphics capture",
        ));
    }

    let _winrt = WinRt::initialize().map_err(winrt_error)?;
    let (device, context) = create_device(D3D_DRIVER_TYPE_HARDWARE)
        .or_else(|_| create_device(D3D_DRIVER_TYPE_WARP))
        .map_err(winrt_error)?;
    let dxgi: IDXGIDevice = device.cast().map_err(winrt_error)?;
    let inspectable: IInspectable =
        unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }.map_err(winrt_error)?;
    let graphics_device: IDirect3DDevice = inspectable.cast().map_err(winrt_error)?;

    let interop =
        factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(winrt_error)?;
    let item: GraphicsCaptureItem =
        unsafe { interop.CreateForWindow(hwnd) }.map_err(winrt_error)?;
    let size = item.Size().map_err(winrt_error)?;
    let offset = geometry
        .frame_offset(size.Width, size.Height)
        .ok_or_else(|| capture_failure("Window graphics capture does not match its bounds"))?;
    if size.Width <= 0 || size.Height <= 0 {
        return Err(capture_failure("Window graphics capture has empty bounds"));
    }

    let pool = FramePool(
        Direct3D11CaptureFramePool::CreateFreeThreaded(
            &graphics_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            1,
            size,
        )
        .map_err(winrt_error)?,
    );
    let session = Session(pool.0.CreateCaptureSession(&item).map_err(winrt_error)?);
    if let Err(error) = session.0.SetIsCursorCaptureEnabled(false) {
        // Windows 10 1903/1909 exposes window capture before cursor control.
        if error.code() != E_NOINTERFACE {
            return Err(winrt_error(error));
        }
    }
    session.0.StartCapture().map_err(winrt_error)?;
    let deadline = Instant::now() + FRAME_TIMEOUT;
    let frame = loop {
        if let Ok(frame) = pool.0.TryGetNextFrame() {
            break frame;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(capture_failure(
                "Timed out waiting for a window graphics frame",
            ));
        }
        thread::sleep(remaining.min(FRAME_POLL_INTERVAL));
    };
    let frame_size = frame.ContentSize().map_err(winrt_error)?;
    if frame_size.Width != size.Width || frame_size.Height != size.Height {
        return Err(capture_failure(
            "Window bounds changed during graphics capture",
        ));
    }
    let mut pixels = vec![0; width as usize * height as usize * 4];
    let result = read_frame(
        &frame,
        &device,
        &context,
        &mut pixels,
        width as usize,
        offset,
    );
    let _ = frame.Close();
    result?;
    if Geometry::read(hwnd)? != geometry {
        return Err(capture_failure(
            "Window bounds changed during graphics capture",
        ));
    }
    Ok(pixels)
}

fn create_device(
    driver_type: D3D_DRIVER_TYPE,
) -> windows::core::Result<(ID3D11Device, ID3D11DeviceContext)> {
    let mut device = None;
    let mut context = None;
    unsafe {
        D3D11CreateDevice(
            None,
            driver_type,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
    }
    device
        .zip(context)
        .ok_or_else(windows::core::Error::from_win32)
}

fn read_frame(
    frame: &Direct3D11CaptureFrame,
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
    pixels: &mut [u8],
    width: usize,
    (left, top): (usize, usize),
) -> Result<(), ProtocolError> {
    let surface = frame.Surface().map_err(winrt_error)?;
    let access: IDirect3DDxgiInterfaceAccess = surface.cast().map_err(winrt_error)?;
    let texture: ID3D11Texture2D = unsafe { access.GetInterface() }.map_err(winrt_error)?;
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { texture.GetDesc(&mut desc) };
    let size = frame.ContentSize().map_err(winrt_error)?;
    if desc.Width != size.Width as u32 || desc.Height != size.Height as u32 {
        return Err(capture_failure(
            "Window graphics texture does not match its frame",
        ));
    }
    let row_bytes = desc.Width as usize * 4;
    let row_count = desc.Height as usize;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    desc.MiscFlags = 0;
    let mut staging = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut staging)) }.map_err(winrt_error)?;
    let staging =
        staging.ok_or_else(|| capture_failure("Window graphics staging texture missing"))?;
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    unsafe {
        context.CopyResource(&staging, &texture);
        context.Flush();
    }
    let deadline = Instant::now() + FRAME_TIMEOUT;
    loop {
        let result = unsafe {
            context.Map(
                &staging,
                0,
                D3D11_MAP_READ,
                D3D11_MAP_FLAG_DO_NOT_WAIT.0 as u32,
                Some(&mut mapped),
            )
        };
        match result {
            Ok(()) => break,
            Err(error) if error.code() == DXGI_ERROR_WAS_STILL_DRAWING => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(capture_failure("Timed out reading a window graphics frame"));
                }
                thread::sleep(remaining.min(FRAME_POLL_INTERVAL));
            }
            Err(error) => return Err(winrt_error(error)),
        }
    }
    let pitch = mapped.RowPitch as usize;
    let result = if let Some(data) =
        NonNull::new(mapped.pData.cast::<u8>()).filter(|_| pitch >= row_bytes)
    {
        // Read only the valid pixel bytes from each mapped GPU row.
        for row in 0..row_count {
            let source =
                unsafe { slice::from_raw_parts(data.as_ptr().add(row * pitch), row_bytes) };
            let start = ((top + row) * width + left) * 4;
            pixels[start..start + row_bytes].copy_from_slice(source);
        }
        Ok(())
    } else {
        Err(capture_failure(
            "Window graphics texture has invalid row data",
        ))
    };
    unsafe { context.Unmap(&staging, 0) };
    result
}
