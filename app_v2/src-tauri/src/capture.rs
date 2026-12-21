pub use crate::models::PhysicalRect;
use std::sync::{Arc, Mutex};
use serde::{Deserialize, Serialize};

pub(crate) const DESKTOP_LAYOUT_CHANGED: &str = "显示器布局已变化，请重新截图";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenCapturePayload {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    /// 截图瞬间检测到的前台 3D/CG 软件（用于自动切换专业词库）
    #[serde(default)]
    pub detected_app: Option<crate::app_detect::DetectedApp>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct LogicalRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub trait ScreenCapturer {
    fn capture_rect(&self, rect: PhysicalRect) -> Result<Vec<u8>, String>;
}

pub struct CoordinateMapper;

impl CoordinateMapper {
    pub fn logical_to_physical(logical: LogicalRect, scale_factor: f64) -> PhysicalRect {
        PhysicalRect {
            x: (logical.x * scale_factor).round() as i32,
            y: (logical.y * scale_factor).round() as i32,
            width: (logical.width * scale_factor).round() as u32,
            height: (logical.height * scale_factor).round() as u32,
        }
    }

    pub fn physical_to_logical(physical: PhysicalRect, scale_factor: f64) -> LogicalRect {
        LogicalRect {
            x: (physical.x as f64) / scale_factor,
            y: (physical.y as f64) / scale_factor,
            width: (physical.width as f64) / scale_factor,
            height: (physical.height as f64) / scale_factor,
        }
    }

    pub fn normalize_drag_points(p1: (f64, f64), p2: (f64, f64)) -> LogicalRect {
        let x = p1.0.min(p2.0);
        let y = p1.1.min(p2.1);
        let width = (p1.0 - p2.0).abs();
        let height = (p1.1 - p2.1).abs();
        LogicalRect {
            x,
            y,
            width,
            height,
        }
    }

    pub fn contains_point(bounds: PhysicalRect, point: (i32, i32)) -> bool {
        let (px, py) = point;
        px >= bounds.x
            && px < bounds.x + (bounds.width as i32)
            && py >= bounds.y
            && py < bounds.y + (bounds.height as i32)
    }

    pub fn clamp_rect(req: PhysicalRect, max_bounds: PhysicalRect) -> PhysicalRect {
        let min_x = req.x.max(max_bounds.x);
        let min_y = req.y.max(max_bounds.y);
        let max_x = (req.x + req.width as i32).min(max_bounds.x + max_bounds.width as i32);
        let max_y = (req.y + req.height as i32).min(max_bounds.y + max_bounds.height as i32);

        let width = (max_x - min_x).max(0) as u32;
        let height = (max_y - min_y).max(0) as u32;

        PhysicalRect {
            x: min_x,
            y: min_y,
            width,
            height,
        }
    }
}

pub fn encode_base64(bytes: &[u8]) -> String {
    const CHARSET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };

        let n = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
        out.push(CHARSET[((n >> 18) & 63) as usize] as char);
        out.push(CHARSET[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(CHARSET[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(CHARSET[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

// ─── Global in-memory storage for latest desktop screenshot ───────────────────

#[derive(Clone)]
pub struct CaptureData {
    pub bmp: Arc<Vec<u8>>,
    pub desktop: PhysicalRect,
    pub scale_factor: f64,
    pub target_hwnd: isize,
}

struct CaptureStore {
    generation: u64,
    frame: Option<CaptureData>,
}

static LATEST_CAPTURE: Mutex<CaptureStore> = Mutex::new(CaptureStore {
    generation: 0,
    frame: None,
});

pub fn get_latest_capture() -> Option<CaptureData> {
    LATEST_CAPTURE.lock().ok()?.frame.clone()
}

/// 关闭截图覆盖层时立即释放静态整屏 32bpp BMP 缓存（4K/多屏可达 30~66MB），
/// 同时递增 generation 防止任何过期的 watch/patch 写入旧帧。
pub fn clear_latest_capture() {
    if let Ok(mut store) = LATEST_CAPTURE.lock() {
        store.generation = store.generation.wrapping_add(1);
        store.frame = None;
    }
}

#[cfg(any(target_os = "windows", test))]
impl CaptureStore {
    fn patch_region(
        &mut self,
        generation: u64,
        rect: PhysicalRect,
        region_bmp: &[u8],
    ) -> Result<CaptureData, String> {
        if generation != self.generation {
            return Err("Desktop capture changed during region refresh".into());
        }
        let frame = self.frame.as_mut().ok_or("No desktop capture available in memory")?;
        let x = rect.x.max(0) as usize;
        let y = rect.y.max(0) as usize;
        let width = frame.desktop.width as usize;
        let height = frame.desktop.height as usize;
        let copy_width = rect.width as usize;
        let copy_height = rect.height as usize;
        const BMP_HEADER: usize = 54;
        const PIXEL_BYTES: usize = 4;
        if rect.x < 0
            || rect.y < 0
            || copy_width == 0
            || copy_height == 0
            || x + copy_width > width
            || y + copy_height > height
            || frame.bmp.len() < BMP_HEADER + width * height * PIXEL_BYTES
            || region_bmp.len() < BMP_HEADER + copy_width * copy_height * PIXEL_BYTES
        {
            return Err("Invalid desktop capture region".into());
        }

        // Existing OCR/export readers keep their snapshot. With no active
        // reader, the region is written directly into the same backing buffer.
        let full_bmp = Arc::make_mut(&mut frame.bmp);
        let row_bytes = copy_width * PIXEL_BYTES;
        for (row, pixels) in region_bmp[BMP_HEADER..]
            .chunks_exact(row_bytes)
            .take(copy_height)
            .enumerate()
        {
            let start = BMP_HEADER + ((y + row) * width + x) * PIXEL_BYTES;
            full_bmp[start..start + row_bytes].copy_from_slice(pixels);
        }
        Ok(frame.clone())
    }
}

// ─── Windows Native Implementation ────────────────────────────────────────────

#[cfg(target_os = "windows")]
pub(crate) fn current_desktop_bounds() -> Option<PhysicalRect> {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN,
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    let (x, y, width, height) = unsafe {
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if width > 0 && height > 0 {
            (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), width, height)
        } else {
            (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN))
        }
    };
    (width > 0 && height > 0).then_some(PhysicalRect {
        x, y, width: width as u32, height: height as u32,
    })
}

#[cfg(target_os = "windows")]
#[allow(non_camel_case_types, clippy::upper_case_acronyms)]
pub fn capture_desktop_payload(
    target_hwnd: isize,
    expected_desktop: Option<PhysicalRect>,
) -> Result<ScreenCapturePayload, String> {
    type HDC = *mut std::ffi::c_void;
    type HBITMAP = *mut std::ffi::c_void;
    type HGDIOBJ = *mut std::ffi::c_void;
    type HWND = *mut std::ffi::c_void;
    type BOOL = i32;

    #[repr(C)]
    struct BITMAPINFOHEADER {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    struct BITMAPINFO {
        bmi_header: BITMAPINFOHEADER,
        bmi_colors: [u32; 1],
    }

    const SRCCOPY: u32 = 0x00CC0020;
    const CAPTUREBLT: u32 = 0x40000000;
    const DIB_RGB_COLORS: u32 = 0;
    // GetDeviceCaps constants for DPI
    const LOGPIXELSX: i32 = 88;

    #[link(name = "user32")]
    extern "system" {
        fn GetDC(h_wnd: HWND) -> HDC;
        fn ReleaseDC(h_wnd: HWND, h_dc: HDC) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn GetDeviceCaps(hdc: HDC, index: i32) -> i32;
        fn CreateCompatibleDC(h_dc: HDC) -> HDC;
        fn CreateCompatibleBitmap(h_dc: HDC, cx: i32, cy: i32) -> HBITMAP;
        fn SelectObject(h_dc: HDC, h: HGDIOBJ) -> HGDIOBJ;
        fn BitBlt(
            hdc: HDC,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: HDC,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> BOOL;
        fn GetDIBits(
            hdc: HDC,
            hbm: HBITMAP,
            start: u32,
            c_lines: u32,
            lpv_bits: *mut u8,
            lpbmi: *mut BITMAPINFO,
            usage: u32,
        ) -> i32;
        fn DeleteDC(hdc: HDC) -> BOOL;
        fn DeleteObject(ho: HGDIOBJ) -> BOOL;
    }

    let desktop = current_desktop_bounds().ok_or("Failed to query screen metrics")?;
    if expected_desktop.is_some_and(|expected| expected != desktop) {
        return Err(DESKTOP_LAYOUT_CHANGED.into());
    }
    let PhysicalRect { x: vx, y: vy, width: w, height: h } = desktop;
    let (width, height) = (w as i32, h as i32);
    unsafe {
        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return Err("GetDC failed".to_string());
        }

        // Prefer the DPI of the virtual-desktop origin monitor (where the
        // overlay window anchors on multi-monitor setups), falling back to primary DC DPI.
        let origin_dpi_scale = {
            use windows::Win32::Foundation::POINT;
            use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONEAREST};
            use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
            let monitor = MonitorFromPoint(POINT { x: vx, y: vy }, MONITOR_DEFAULTTONEAREST);
            let mut dpi_x: u32 = 96;
            let mut _dpi_y: u32 = 96;
            if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut _dpi_y).is_ok()
                && dpi_x >= 48
            {
                Some(dpi_x as f64 / 96.0)
            } else {
                None
            }
        };
        let dpi = GetDeviceCaps(screen_dc, LOGPIXELSX);
        let scale_factor = origin_dpi_scale.unwrap_or_else(|| (dpi as f64) / 96.0);

        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateCompatibleDC failed".to_string());
        }

        let h_bitmap = CreateCompatibleBitmap(screen_dc, width, height);
        if h_bitmap.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateCompatibleBitmap failed".to_string());
        }

        let old_obj = SelectObject(mem_dc, h_bitmap);
        let blt_ok = BitBlt(
            mem_dc,
            0,
            0,
            width,
            height,
            screen_dc,
            vx,
            vy,
            SRCCOPY | CAPTUREBLT,
        );
        if blt_ok == 0 {
            SelectObject(mem_dc, old_obj);
            DeleteObject(h_bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("BitBlt desktop capture failed".to_string());
        }

        let mut bmi = BITMAPINFO {
            bmi_header: BITMAPINFOHEADER {
                bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                bi_width: width,
                bi_height: -height, // top-down
                bi_planes: 1,
                bi_bit_count: 32,
                bi_compression: 0,
                bi_size_image: w * h * 4,
                bi_x_pels_per_meter: 0,
                bi_y_pels_per_meter: 0,
                bi_clr_used: 0,
                bi_clr_important: 0,
            },
            bmi_colors: [0],
        };

        let pixel_bytes_len = (w * h * 4) as usize;
        let file_size = 54 + pixel_bytes_len;
        let mut bmp_data = vec![0u8; file_size];

        // BMP File Header (14 bytes)
        bmp_data[0] = b'B';
        bmp_data[1] = b'M';
        bmp_data[2..6].copy_from_slice(&(file_size as u32).to_le_bytes());
        bmp_data[10..14].copy_from_slice(&54u32.to_le_bytes());

        // DIB Header (40 bytes)
        bmp_data[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp_data[18..22].copy_from_slice(&width.to_le_bytes());
        bmp_data[22..26].copy_from_slice(&(-height).to_le_bytes());
        bmp_data[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp_data[28..30].copy_from_slice(&32u16.to_le_bytes());
        bmp_data[34..38].copy_from_slice(&(pixel_bytes_len as u32).to_le_bytes());

        let scan_lines = GetDIBits(
            mem_dc,
            h_bitmap,
            0,
            h,
            bmp_data[54..].as_mut_ptr(),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        if scan_lines != height {
            SelectObject(mem_dc, old_obj);
            DeleteObject(h_bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err(format!(
                "GetDIBits returned {} of {} desktop rows",
                scan_lines, height
            ));
        }

        SelectObject(mem_dc, old_obj);
        DeleteObject(h_bitmap);
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);

        if current_desktop_bounds() != Some(desktop) {
            return Err(DESKTOP_LAYOUT_CHANGED.into());
        }
        // Keep the exact origin and foreground window used for these pixels
        // together with the bitmap, including for in-flight OCR readers.
        let mut store = LATEST_CAPTURE.lock().map_err(|error| error.to_string())?;
        store.generation += 1;
        store.frame = Some(CaptureData { bmp: Arc::new(bmp_data), desktop, scale_factor, target_hwnd });

        Ok(ScreenCapturePayload {
            data_url: String::new(),
            width: w,
            height: h,
            scale_factor,
            detected_app: None,
        })
    }
}

#[cfg(target_os = "windows")]
#[allow(non_camel_case_types, clippy::upper_case_acronyms)]
pub fn capture_region_bmp(rect: PhysicalRect) -> Result<(Vec<u8>, u32, u32, f64), String> {
    type HDC = *mut std::ffi::c_void;
    type HBITMAP = *mut std::ffi::c_void;
    type HGDIOBJ = *mut std::ffi::c_void;
    type HWND = *mut std::ffi::c_void;
    type BOOL = i32;

    #[repr(C)]
    struct BITMAPINFOHEADER {
        bi_size: u32,
        bi_width: i32,
        bi_height: i32,
        bi_planes: u16,
        bi_bit_count: u16,
        bi_compression: u32,
        bi_size_image: u32,
        bi_x_pels_per_meter: i32,
        bi_y_pels_per_meter: i32,
        bi_clr_used: u32,
        bi_clr_important: u32,
    }

    #[repr(C)]
    struct BITMAPINFO {
        bmi_header: BITMAPINFOHEADER,
        bmi_colors: [u32; 1],
    }

    const SRCCOPY: u32 = 0x00CC0020;
    const CAPTUREBLT: u32 = 0x40000000;
    const DIB_RGB_COLORS: u32 = 0;
    const LOGPIXELSX: i32 = 88;

    #[link(name = "user32")]
    extern "system" {
        fn GetDC(h_wnd: HWND) -> HDC;
        fn ReleaseDC(h_wnd: HWND, h_dc: HDC) -> i32;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn GetDeviceCaps(hdc: HDC, index: i32) -> i32;
        fn CreateCompatibleDC(h_dc: HDC) -> HDC;
        fn CreateCompatibleBitmap(h_dc: HDC, cx: i32, cy: i32) -> HBITMAP;
        fn SelectObject(h_dc: HDC, h: HGDIOBJ) -> HGDIOBJ;
        fn BitBlt(
            hdc: HDC,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            hdc_src: HDC,
            x1: i32,
            y1: i32,
            rop: u32,
        ) -> BOOL;
        fn GetDIBits(
            hdc: HDC,
            hbm: HBITMAP,
            start: u32,
            c_lines: u32,
            lpv_bits: *mut u8,
            lpbmi: *mut BITMAPINFO,
            usage: u32,
        ) -> i32;
        fn DeleteDC(hdc: HDC) -> BOOL;
        fn DeleteObject(ho: HGDIOBJ) -> BOOL;
    }

    unsafe {
        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return Err("GetDC failed".to_string());
        }

        let monitor_dpi_scale = {
            use windows::Win32::Foundation::POINT;
            use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONEAREST};
            use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
            let cx = rect.x + (rect.width as i32) / 2;
            let cy = rect.y + (rect.height as i32) / 2;
            let monitor = MonitorFromPoint(POINT { x: cx, y: cy }, MONITOR_DEFAULTTONEAREST);
            let mut dpi_x: u32 = 96;
            let mut _dpi_y: u32 = 96;
            if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut _dpi_y).is_ok()
                && dpi_x >= 48
            {
                Some(dpi_x as f64 / 96.0)
            } else {
                None
            }
        };
        let dpi = GetDeviceCaps(screen_dc, LOGPIXELSX);
        let scale_factor = monitor_dpi_scale.unwrap_or_else(|| (dpi as f64) / 96.0);

        let rx = rect.x;
        let ry = rect.y;
        let rw = rect.width.max(1) as i32;
        let rh = rect.height.max(1) as i32;

        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateCompatibleDC failed".to_string());
        }

        let h_bitmap = CreateCompatibleBitmap(screen_dc, rw, rh);
        if h_bitmap.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateCompatibleBitmap failed".to_string());
        }

        let old_obj = SelectObject(mem_dc, h_bitmap);
        let blt_ok = BitBlt(
            mem_dc,
            0,
            0,
            rw,
            rh,
            screen_dc,
            rx,
            ry,
            SRCCOPY | CAPTUREBLT,
        );
        if blt_ok == 0 {
            SelectObject(mem_dc, old_obj);
            DeleteObject(h_bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("BitBlt region capture failed".to_string());
        }

        let w = rw as u32;
        let h = rh as u32;

        let mut bmi = BITMAPINFO {
            bmi_header: BITMAPINFOHEADER {
                bi_size: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                bi_width: rw,
                bi_height: -rh, // top-down
                bi_planes: 1,
                bi_bit_count: 32,
                bi_compression: 0,
                bi_size_image: w * h * 4,
                bi_x_pels_per_meter: 0,
                bi_y_pels_per_meter: 0,
                bi_clr_used: 0,
                bi_clr_important: 0,
            },
            bmi_colors: [0],
        };

        let pixel_bytes_len = (w * h * 4) as usize;
        let file_size = 54 + pixel_bytes_len;
        let mut bmp_data = vec![0u8; file_size];

        bmp_data[0] = b'B';
        bmp_data[1] = b'M';
        bmp_data[2..6].copy_from_slice(&(file_size as u32).to_le_bytes());
        bmp_data[10..14].copy_from_slice(&54u32.to_le_bytes());

        bmp_data[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp_data[18..22].copy_from_slice(&rw.to_le_bytes());
        bmp_data[22..26].copy_from_slice(&(-rh).to_le_bytes());
        bmp_data[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp_data[28..30].copy_from_slice(&32u16.to_le_bytes());
        bmp_data[34..38].copy_from_slice(&(pixel_bytes_len as u32).to_le_bytes());

        let scan_lines = GetDIBits(
            mem_dc,
            h_bitmap,
            0,
            h,
            bmp_data[54..].as_mut_ptr(),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        if scan_lines != rh {
            SelectObject(mem_dc, old_obj);
            DeleteObject(h_bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err(format!(
                "GetDIBits returned {} of {} region rows",
                scan_lines, rh
            ));
        }

        SelectObject(mem_dc, old_obj);
        DeleteObject(h_bitmap);
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);

        Ok((bmp_data, w, h, scale_factor))
    }
}

#[cfg(not(target_os = "windows"))]
pub fn capture_desktop_payload(
    _target_hwnd: isize,
    _expected_desktop: Option<PhysicalRect>,
) -> Result<ScreenCapturePayload, String> {
    Err("Screen capture only supported on Windows".to_string())
}

/// Geometry and identity of the stored full-desktop BMP, without a pixel snapshot.
pub fn latest_capture_info() -> Option<(PhysicalRect, f64, u64)> {
    let capture = LATEST_CAPTURE.lock().ok()?;
    let frame = capture.frame.as_ref()?;
    Some((frame.desktop, frame.scale_factor, capture.generation))
}

#[cfg(any(target_os = "windows", test))]
fn watch_screen_rect(
    desktop: PhysicalRect,
    live_desktop: Option<PhysicalRect>,
    local: PhysicalRect,
) -> Result<PhysicalRect, String> {
    if live_desktop != Some(desktop) {
        return Err(DESKTOP_LAYOUT_CHANGED.into());
    }
    if local.x < 0 || local.y < 0 || local.width == 0 || local.height == 0
        || i64::from(local.x) + i64::from(local.width) > i64::from(desktop.width)
        || i64::from(local.y) + i64::from(local.height) > i64::from(desktop.height)
    {
        return Err("Invalid desktop capture region".into());
    }
    Ok(PhysicalRect {
        x: desktop.x.checked_add(local.x).ok_or("Invalid desktop capture region")?,
        y: desktop.y.checked_add(local.y).ok_or("Invalid desktop capture region")?,
        ..local
    })
}

/// Region-watch support: re-read a physical rect of the LIVE screen into the
/// stored full-desktop BMP without hiding/showing the overlay window (the old
/// hide → capture → show dance caused a visible flash every tick).
///
/// The overlay window is made fully transparent (WS_EX_LAYERED + alpha 0) for
/// the duration of one BitBlt so we never capture our own translated cards.
/// If anything fails the caller can fall back to the legacy refresh path.
#[cfg(target_os = "windows")]
pub fn refresh_capture_region_quietly(
    hwnd_raw: isize,
    rect: PhysicalRect,
    generation: u64,
) -> Result<(CaptureData, Vec<u8>), String> {
    use windows::Win32::Foundation::{GetLastError, SetLastError, COLORREF, ERROR_SUCCESS, HWND};
    use windows::Win32::Graphics::Dwm::DwmFlush;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetLayeredWindowAttributes, GetWindowLongPtrW, SetLayeredWindowAttributes,
        SetWindowLongPtrW, GWL_EXSTYLE, LAYERED_WINDOW_ATTRIBUTES_FLAGS, LWA_ALPHA, WS_EX_LAYERED,
    };

    let (desktop, _, current_generation) = latest_capture_info().ok_or("No desktop capture available in memory")?;
    if generation != current_generation {
        return Err("Desktop capture changed during region refresh".into());
    }
    let screen_rect = watch_screen_rect(desktop, current_desktop_bounds(), rect)?;
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    let (region_bmp, _, _, _) = unsafe {
        let check_style = |value: isize, operation: &str| {
            let error = GetLastError();
            if value == 0 && error != ERROR_SUCCESS {
                Err(format!("{operation}: Win32 error {}", error.0))
            } else {
                Ok(value)
            }
        };
        let read_style = || {
            SetLastError(ERROR_SUCCESS);
            check_style(GetWindowLongPtrW(hwnd, GWL_EXSTYLE), "Read overlay window style")
        };
        let write_style = |style| {
            SetLastError(ERROR_SUCCESS);
            check_style(SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style), "Set overlay window style").map(|_| ())
        };
        let style = read_style()?;
        let layered_bit = WS_EX_LAYERED.0 as isize;
        let original_layer = if style & layered_bit != 0 {
            let mut color_key = COLORREF(0);
            let mut alpha = 0;
            let mut flags = LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
            // A window managed through UpdateLayeredWindow can have no
            // readable attributes. Leave it untouched and use the fallback.
            GetLayeredWindowAttributes(hwnd, Some(&mut color_key), Some(&mut alpha), Some(&mut flags))
                .map_err(|error| format!("Read original overlay transparency: {error}"))?;
            Some((color_key, alpha, flags))
        } else {
            write_style(style | layered_bit)?;
            None
        };

        let result = (|| {
            SetLayeredWindowAttributes(hwnd, COLORREF(0), 0, LWA_ALPHA)
                .map_err(|error| format!("Hide overlay for region capture: {error}"))?;
            // Let the compositor apply the transparency before reading pixels.
            for _ in 0..2 {
                DwmFlush().map_err(|error| format!("Flush hidden overlay: {error}"))?;
            }
            capture_region_bmp(screen_rect)
        })();

        // Restore before propagating a hide, compositor, or capture error.
        let restored = if let Some((color_key, alpha, flags)) = original_layer {
            SetLayeredWindowAttributes(hwnd, color_key, alpha, flags)
                .map_err(|error| format!("Restore overlay transparency: {error}"))
        } else {
            let restored = read_style().and_then(|current| write_style(current & !layered_bit));
            if restored.is_err() {
                // If the temporary style could not be removed, try to at
                // least make the originally non-layered window visible.
                let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
            }
            restored
        };
        let flushed = DwmFlush().map_err(|error| format!("Flush restored overlay: {error}"));
        restored?;
        flushed?;
        result?
    };
    if current_desktop_bounds() != Some(desktop) {
        return Err(DESKTOP_LAYOUT_CHANGED.into());
    }

    let frame = LATEST_CAPTURE.lock()
        .map_err(|e| e.to_string())?
        .patch_region(generation, rect, &region_bmp)?;
    Ok((frame, region_bmp))
}

#[cfg(test)]
mod capture_store_tests {
    use super::*;

    fn desktop() -> CaptureStore {
        CaptureStore {
            generation: 3,
            frame: Some(CaptureData {
                bmp: Arc::new(vec![0; 54 + 4 * 3 * 4]),
                desktop: PhysicalRect { x: -4, y: 0, width: 4, height: 3 },
                scale_factor: 1.25,
                target_hwnd: 17,
            }),
        }
    }

    #[test]
    fn region_patch_reuses_the_buffer_and_preserves_active_readers() {
        let mut desktop = desktop();
        let start_address = desktop.frame.as_ref().unwrap().bmp.as_ptr();
        let rect = PhysicalRect { x: 1, y: 1, width: 2, height: 2 };
        let mut region = vec![0; 54 + 2 * 2 * 4];
        region[54..62].fill(7);
        region[62..70].fill(9);

        let old_frame = desktop.patch_region(3, rect, &region).unwrap();
        assert_eq!(old_frame.bmp.as_ptr(), start_address);
        assert_eq!(&old_frame.bmp[70..86], &[0, 0, 0, 0, 7, 7, 7, 7, 7, 7, 7, 7, 0, 0, 0, 0]);
        assert_eq!(&old_frame.bmp[86..102], &[0, 0, 0, 0, 9, 9, 9, 9, 9, 9, 9, 9, 0, 0, 0, 0]);

        region[54..].fill(5);
        let new_frame = desktop.patch_region(3, rect, &region).unwrap();
        assert!(!Arc::ptr_eq(&old_frame.bmp, &new_frame.bmp));
        assert_eq!(&old_frame.bmp[74..82], &[7; 8]);
        assert_eq!(&new_frame.bmp[74..82], &[5; 8]);
        assert_eq!(new_frame.desktop, old_frame.desktop);
        assert_eq!(new_frame.scale_factor, 1.25);
        assert_eq!(new_frame.target_hwnd, 17);
    }

    #[test]
    fn stale_or_truncated_region_cannot_mutate_the_desktop() {
        let mut desktop = desktop();
        let rect = PhysicalRect { x: 1, y: 1, width: 2, height: 2 };
        let region = vec![5; 54 + 2 * 2 * 4];

        assert!(desktop.patch_region(2, rect, &region).is_err());
        assert!(desktop.patch_region(3, rect, &region[..region.len() - 1]).is_err());
        assert!(desktop.frame.unwrap().bmp.iter().all(|pixel| *pixel == 0));
    }

    #[test]
    fn watch_rect_uses_the_captured_virtual_origin_and_rejects_changed_bounds() {
        let captured = PhysicalRect { x: -2560, y: -1440, width: 4480, height: 2520 };
        let local = PhysicalRect { x: 2500, y: 1430, width: 140, height: 50 };
        assert_eq!(watch_screen_rect(captured, Some(captured), local).unwrap(), PhysicalRect {
            x: -60, y: -10, width: 140, height: 50,
        });

        let shifted = PhysicalRect { x: -1920, ..captured };
        let resized = PhysicalRect { height: 2400, ..captured };
        assert!(watch_screen_rect(captured, Some(shifted), local).is_err());
        assert!(watch_screen_rect(captured, Some(resized), local).is_err());
        assert!(watch_screen_rect(captured, None, local).is_err());
    }

    #[test]
    fn clear_latest_capture_releases_frame_and_advances_generation() {
        let prev_gen = {
            let mut store = LATEST_CAPTURE.lock().unwrap();
            let g = store.generation.wrapping_add(1);
            store.generation = g;
            store.frame = Some(CaptureData {
                bmp: Arc::new(vec![1; 128]),
                desktop: PhysicalRect { x: 0, y: 0, width: 4, height: 4 },
                scale_factor: 1.0,
                target_hwnd: 0,
            });
            g
        };
        assert!(get_latest_capture().is_some());
        clear_latest_capture();
        assert!(get_latest_capture().is_none());
        let after_gen = LATEST_CAPTURE.lock().unwrap().generation;
        assert_eq!(after_gen, prev_gen.wrapping_add(1));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn fallback_capture_rejects_a_displaced_desktop_before_reading_pixels() {
        let Some(desktop) = current_desktop_bounds() else { return };
        let displaced = PhysicalRect { x: desktop.x ^ 1, ..desktop };
        let result = capture_desktop_payload(0, Some(displaced));
        assert_eq!(result.unwrap_err(), DESKTOP_LAYOUT_CHANGED);
    }
}
