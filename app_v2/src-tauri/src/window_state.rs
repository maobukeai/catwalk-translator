//! Exact main-window state for the temporary screenshot overlay.
//!
//! In particular, a maximized window's current rectangle is not its restore
//! rectangle. Windows already maintains both in WINDOWPLACEMENT; keep that
//! instead of guessing whether a window is "too big" using the primary screen.

#[derive(Clone)]
pub(crate) struct MainWindowState {
    #[cfg(not(target_os = "windows"))]
    position: tauri::PhysicalPosition<i32>,
    #[cfg(not(target_os = "windows"))]
    size: tauri::PhysicalSize<u32>,
    fullscreen: bool,
    #[cfg(not(target_os = "windows"))]
    maximized: bool,
    #[cfg(not(target_os = "windows"))]
    minimized: bool,
    always_on_top: bool,
    resizable: bool,
    #[cfg(target_os = "windows")]
    placement: windows::Win32::UI::WindowsAndMessaging::WINDOWPLACEMENT,
}

impl MainWindowState {
    pub(crate) fn capture(window: &tauri::WebviewWindow) -> Result<Self, String> {
        #[cfg(target_os = "windows")]
        let placement = {
            use windows::Win32::Foundation::HWND;
            let hwnd = window.hwnd().map_err(|e| e.to_string())?;
            read_placement(HWND(hwnd.0 as _))?
        };
        Ok(Self {
            #[cfg(not(target_os = "windows"))]
            position: window.outer_position().map_err(|e| e.to_string())?,
            #[cfg(not(target_os = "windows"))]
            size: window.inner_size().map_err(|e| e.to_string())?,
            fullscreen: window.is_fullscreen().map_err(|e| e.to_string())?,
            #[cfg(not(target_os = "windows"))]
            maximized: window.is_maximized().map_err(|e| e.to_string())?,
            #[cfg(not(target_os = "windows"))]
            minimized: window.is_minimized().map_err(|e| e.to_string())?,
            always_on_top: window.is_always_on_top().map_err(|e| e.to_string())?,
            resizable: window.is_resizable().map_err(|e| e.to_string())?,
            #[cfg(target_os = "windows")]
            placement,
        })
    }

    pub(crate) async fn restore(
        &self,
        window: &tauri::WebviewWindow,
        show_main: bool,
    ) -> Result<(), String> {
        // Run the entire transition on the owning UI thread. Moving between
        // monitors can synchronously change DPI; resize only after that move.
        let snapshot = self.clone();
        let restore_window = window.clone();
        let (send, receive) = tokio::sync::oneshot::channel();
        window.run_on_main_thread(move || {
            let result = (|| -> Result<(), String> {
                let w = &restore_window;
                w.hide().map_err(|e| e.to_string())?;
                w.set_fullscreen(false).map_err(|e| e.to_string())?;
                w.unmaximize().map_err(|e| e.to_string())?;
                w.set_resizable(snapshot.resizable).map_err(|e| e.to_string())?;
                w.set_always_on_top(snapshot.always_on_top).map_err(|e| e.to_string())?;

                #[cfg(target_os = "windows")]
                {
                    use windows::Win32::Foundation::HWND;
                    let hwnd = w.hwnd().map_err(|e| e.to_string())?;
                    restore_placement(HWND(hwnd.0 as _), snapshot.placement, show_main)?;
                }
                #[cfg(not(target_os = "windows"))]
                {
                    w.set_position(snapshot.position).map_err(|e| e.to_string())?;
                    w.set_size(snapshot.size).map_err(|e| e.to_string())?;
                    if snapshot.maximized { w.maximize().map_err(|e| e.to_string())?; }
                    if snapshot.minimized && !show_main {
                        w.minimize().map_err(|e| e.to_string())?;
                    }
                }

                if snapshot.fullscreen { w.set_fullscreen(true).map_err(|e| e.to_string())?; }
                if show_main {
                    w.show().map_err(|e| e.to_string())?;
                    w.unminimize().map_err(|e| e.to_string())?;
                    // Focus can be denied even when the window is restored.
                    let _ = w.set_focus();
                } else {
                    w.hide().map_err(|e| e.to_string())?;
                }
                Ok(())
            })();
            let _ = send.send(result);
        }).map_err(|e| e.to_string())?;
        receive.await.map_err(|e| e.to_string())?
    }

    /// Last resort if native placement fails repeatedly. Attempt visibility
    /// even when a style operation failed, and never surface a tray window.
    pub(crate) fn recover(
        &self,
        window: &tauri::WebviewWindow,
        show_main: bool,
    ) -> Result<(), String> {
        use tauri::Manager;
        let _ = window.set_fullscreen(false);
        let _ = window.unmaximize();
        let _ = window.set_resizable(self.resizable);
        let _ = window.set_always_on_top(self.always_on_top);
        restore_main_window_geometry(window.app_handle(), window, show_main);
        if !show_main {
            return window.hide().map_err(|e| e.to_string());
        }
        window.show().map_err(|e| e.to_string())?;
        window.unminimize().map_err(|e| e.to_string())?;
        let _ = window.set_focus();
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn read_placement(
    hwnd: windows::Win32::Foundation::HWND,
) -> Result<windows::Win32::UI::WindowsAndMessaging::WINDOWPLACEMENT, String> {
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, WINDOWPLACEMENT};
    let mut placement = WINDOWPLACEMENT {
        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe { GetWindowPlacement(hwnd, &mut placement) }.map_err(|e| e.to_string())?;
    Ok(placement)
}

#[cfg(target_os = "windows")]
fn restore_placement(
    hwnd: windows::Win32::Foundation::HWND,
    placement: windows::Win32::UI::WindowsAndMessaging::WINDOWPLACEMENT,
    show_main: bool,
) -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPlacement, ShowWindow,
        GWL_EXSTYLE, SW_HIDE, WS_EX_NOACTIVATE,
    };
    // SetWindowPlacement restores the normal rectangle as well as minimized /
    // maximized state. Keep its show command intact: replacing it with SW_HIDE
    // discards the maximized state of a window that was hidden in the tray.
    // The immediate hide runs in the same UI turn, before React can repaint.
    unsafe {
        let previous_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        // Restoring a tray window must not take focus from the user's editor or
        // game, even though Windows needs its original show command to retain
        // maximized/minimized state.
        if !show_main {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, previous_style | WS_EX_NOACTIVATE.0 as isize);
        }
        let result = SetWindowPlacement(hwnd, &placement).map_err(|e| e.to_string());
        if !show_main { let _ = ShowWindow(hwnd, SW_HIDE); }
        if !show_main { SetWindowLongPtrW(hwnd, GWL_EXSTYLE, previous_style); }
        result?;
    }
    Ok(())
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use windows::{core::w, Win32::{Foundation::HWND, UI::WindowsAndMessaging::*}};

    #[test]
    fn native_restore_keeps_full_height_and_negative_origin_geometry_and_is_repeatable() {
        // An independent native window exercises real Windows placement, with
        // no Tauri runtime, model download, network, or visible interactive UI.
        unsafe {
            for (x, y, width, height) in [
                (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)),
                (-100, 80, 1300, 900),
            ] {
                let hwnd = CreateWindowExW(
                    WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, w!("STATIC"), w!("Catwalk window regression"),
                    WS_POPUP, x, y, width, height, None, None, None, None,
                ).unwrap();
                struct Cleanup(HWND);
                impl Drop for Cleanup { fn drop(&mut self) { unsafe { let _ = DestroyWindow(self.0); } } }
                let _cleanup = Cleanup(hwnd);
                let before = read_placement(hwnd).unwrap();
                for _ in 0..3 {
                    SetWindowPos(hwnd, None, 0, 0, 3000, 1500, SWP_NOZORDER | SWP_NOACTIVATE).unwrap();
                    restore_placement(hwnd, before, false).unwrap();
                    let after = read_placement(hwnd).unwrap();
                    assert_eq!(after.rcNormalPosition, before.rcNormalPosition);
                    assert!(!IsWindowVisible(hwnd).as_bool());
                }
            }
        }
    }

    #[test]
    fn native_restore_retains_maximized_and_minimized_state_without_showing_window() {
        unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, w!("STATIC"), w!("Catwalk state regression"),
                WS_POPUP, 200, 200, 900, 650, None, None, None, None,
            ).unwrap();
            struct Cleanup(HWND);
            impl Drop for Cleanup { fn drop(&mut self) { unsafe { let _ = DestroyWindow(self.0); } } }
            let _cleanup = Cleanup(hwnd);
            let normal = read_placement(hwnd).unwrap();
            for show in [SW_SHOWMAXIMIZED, SW_SHOWMINIMIZED] {
                let mut before = normal;
                before.showCmd = show.0 as u32;
                SetWindowPlacement(hwnd, &before).unwrap();
                let _ = ShowWindow(hwnd, SW_HIDE);
                let before = read_placement(hwnd).unwrap();
                let was_maximized = IsZoomed(hwnd).as_bool();
                let was_minimized = IsIconic(hwnd).as_bool();
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = ShowWindow(hwnd, SW_HIDE);
                SetWindowPos(hwnd, None, 0, 0, 3000, 1500, SWP_NOZORDER | SWP_NOACTIVATE).unwrap();
                restore_placement(hwnd, before, false).unwrap();
                assert_eq!(IsZoomed(hwnd).as_bool(), was_maximized);
                assert_eq!(IsIconic(hwnd).as_bool(), was_minimized);
                assert_eq!(read_placement(hwnd).unwrap().rcNormalPosition, before.rcNormalPosition);
                assert!(!IsWindowVisible(hwnd).as_bool());
            }
        }
    }
}

// ── 主窗口跨重启几何记忆 (window_geometry.json) ───────────────────────────────

pub const WINDOW_GEOMETRY_FILE: &str = "window_geometry.json";
const MIN_PERSIST_WIDTH: u32 = 600;
const MIN_PERSIST_HEIGHT: u32 = 450;
const MIN_VISIBLE_OVERLAP_W: i64 = 120;
const MIN_VISIBLE_OVERLAP_H: i64 = 80;
const DEFAULT_MAIN_LOGICAL_WIDTH: f64 = 960.0;
const DEFAULT_MAIN_LOGICAL_HEIGHT: f64 = 720.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PersistedWindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

/// 校验持久化几何是否满足最小尺寸 (>= 600×450) 且与当前虚拟桌面至少有 120×80 像素可见交集。
pub fn is_geometry_within_virtual_screen(
    geom: &PersistedWindowGeometry,
    virtual_screen: (i32, i32, i32, i32),
) -> bool {
    if geom.width < MIN_PERSIST_WIDTH || geom.height < MIN_PERSIST_HEIGHT {
        return false;
    }
    let (vx, vy, vw, vh) = virtual_screen;
    if vw <= 0 || vh <= 0 {
        return false;
    }
    let g_left = geom.x as i64;
    let g_top = geom.y as i64;
    let g_right = g_left + geom.width as i64;
    let g_bottom = g_top + geom.height as i64;

    let v_left = vx as i64;
    let v_top = vy as i64;
    let v_right = v_left + vw as i64;
    let v_bottom = v_top + vh as i64;

    let overlap_w = g_right.min(v_right) - g_left.max(v_left);
    let overlap_h = g_bottom.min(v_bottom) - g_top.max(v_top);

    overlap_w >= MIN_VISIBLE_OVERLAP_W && overlap_h >= MIN_VISIBLE_OVERLAP_H
}

#[cfg(target_os = "windows")]
pub fn virtual_screen_bounds() -> (i32, i32, i32, i32) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

#[cfg(not(target_os = "windows"))]
pub fn virtual_screen_bounds() -> (i32, i32, i32, i32) {
    (0, 0, 1920, 1080)
}

pub fn geometry_file_path(app: &tauri::AppHandle) -> std::path::PathBuf {
    crate::commands::get_app_config_dir(app).join(WINDOW_GEOMETRY_FILE)
}

pub fn read_geometry_from_path(path: &std::path::Path) -> Option<PersistedWindowGeometry> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<PersistedWindowGeometry>(&raw).ok()
}

pub fn write_geometry_to_path(
    path: &std::path::Path,
    geom: &PersistedWindowGeometry,
) -> Result<(), String> {
    if geom.width < MIN_PERSIST_WIDTH || geom.height < MIN_PERSIST_HEIGHT {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(geom).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

/// 仅在非截图覆盖层且窗口尺寸 >= 600×450 时持久化主窗口几何。
pub fn save_main_window_geometry(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    if crate::commands::is_overlay_active() {
        return;
    }
    if window.is_fullscreen().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let path = geometry_file_path(app);
    let is_max = window.is_maximized().unwrap_or(false);

    if is_max {
        // 最大化时优先保留上次保存的正常还原尺寸，仅更新 maximized 标志；
        // 若此前未保存过，在 Windows 下从 WINDOWPLACEMENT 读取还原矩形。
        if let Some(mut prev) = read_geometry_from_path(&path) {
            prev.maximized = true;
            let _ = write_geometry_to_path(&path, &prev);
            return;
        }
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            if let Ok(placement) = read_placement(windows::Win32::Foundation::HWND(hwnd.0 as _)) {
                let r = placement.rcNormalPosition;
                let w = (r.right - r.left).max(0) as u32;
                let h = (r.bottom - r.top).max(0) as u32;
                if w >= MIN_PERSIST_WIDTH && h >= MIN_PERSIST_HEIGHT {
                    let geom = PersistedWindowGeometry {
                        x: r.left,
                        y: r.top,
                        width: w,
                        height: h,
                        maximized: true,
                    };
                    let _ = write_geometry_to_path(&path, &geom);
                }
            }
        }
        return;
    }

    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    if size.width < MIN_PERSIST_WIDTH || size.height < MIN_PERSIST_HEIGHT {
        return;
    }
    let geom = PersistedWindowGeometry {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: false,
    };
    let _ = write_geometry_to_path(&path, &geom);
}

pub fn clear_main_window_geometry(app: &tauri::AppHandle) {
    let path = geometry_file_path(app);
    let _ = std::fs::remove_file(path);
}

/// 启动时恢复主窗口几何；若缺失或越界（与虚拟桌面交集 < 120×80）则回退默认居中 960×720。
pub fn restore_main_window_geometry(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    allow_maximize: bool,
) -> bool {
    let path = geometry_file_path(app);
    if let Some(geom) = read_geometry_from_path(&path) {
        if is_geometry_within_virtual_screen(&geom, virtual_screen_bounds()) {
            let _ = window.set_position(tauri::PhysicalPosition::new(geom.x, geom.y));
            let _ = window.set_size(tauri::PhysicalSize::new(geom.width, geom.height));
            if geom.maximized && allow_maximize {
                let _ = window.maximize();
            }
            return true;
        }
    }
    let _ = window.set_size(tauri::LogicalSize::new(
        DEFAULT_MAIN_LOGICAL_WIDTH,
        DEFAULT_MAIN_LOGICAL_HEIGHT,
    ));
    let _ = window.center();
    false
}

#[cfg(test)]
mod geometry_tests {
    use super::*;

    #[test]
    fn accepts_normal_window_inside_primary_monitor() {
        let geom = PersistedWindowGeometry {
            x: 120,
            y: 80,
            width: 960,
            height: 720,
            maximized: false,
        };
        assert!(is_geometry_within_virtual_screen(&geom, (0, 0, 1920, 1080)));
    }

    #[test]
    fn accepts_window_on_negative_origin_secondary_monitor() {
        let geom = PersistedWindowGeometry {
            x: -1400,
            y: 100,
            width: 1000,
            height: 700,
            maximized: false,
        };
        assert!(is_geometry_within_virtual_screen(
            &geom,
            (-1920, 0, 3840, 1080)
        ));
    }

    #[test]
    fn rejects_undersized_window_geometry() {
        let too_narrow = PersistedWindowGeometry {
            x: 100,
            y: 100,
            width: 599,
            height: 600,
            maximized: false,
        };
        let too_short = PersistedWindowGeometry {
            x: 100,
            y: 100,
            width: 800,
            height: 449,
            maximized: false,
        };
        assert!(!is_geometry_within_virtual_screen(
            &too_narrow,
            (0, 0, 1920, 1080)
        ));
        assert!(!is_geometry_within_virtual_screen(
            &too_short,
            (0, 0, 1920, 1080)
        ));
    }

    #[test]
    fn enforces_minimum_120x80_virtual_desktop_overlap() {
        // Disconnected right monitor: window sits entirely outside 1920x1080
        let offscreen = PersistedWindowGeometry {
            x: 2400,
            y: 120,
            width: 960,
            height: 720,
            maximized: false,
        };
        assert!(!is_geometry_within_virtual_screen(
            &offscreen,
            (0, 0, 1920, 1080)
        ));

        // Only 119px horizontal overlap -> rejected
        let narrow_overlap = PersistedWindowGeometry {
            x: 1920 - 119,
            y: 100,
            width: 960,
            height: 720,
            maximized: false,
        };
        assert!(!is_geometry_within_virtual_screen(
            &narrow_overlap,
            (0, 0, 1920, 1080)
        ));

        // Only 79px vertical overlap -> rejected
        let short_overlap = PersistedWindowGeometry {
            x: 100,
            y: 1080 - 79,
            width: 960,
            height: 720,
            maximized: false,
        };
        assert!(!is_geometry_within_virtual_screen(
            &short_overlap,
            (0, 0, 1920, 1080)
        ));

        // Exactly 120x80 overlap -> accepted
        let exact_threshold = PersistedWindowGeometry {
            x: 1920 - 120,
            y: 1080 - 80,
            width: 960,
            height: 720,
            maximized: false,
        };
        assert!(is_geometry_within_virtual_screen(
            &exact_threshold,
            (0, 0, 1920, 1080)
        ));
    }

    #[test]
    fn persists_and_reads_geometry_roundtrip_and_skips_too_small() {
        let dir = std::env::temp_dir().join(format!(
            "catwalk_geom_test_{}",
            std::process::id()
        ));
        let path = dir.join(WINDOW_GEOMETRY_FILE);
        let _ = std::fs::remove_file(&path);

        let too_small = PersistedWindowGeometry {
            x: 10,
            y: 10,
            width: 300,
            height: 200,
            maximized: false,
        };
        write_geometry_to_path(&path, &too_small).unwrap();
        assert!(read_geometry_from_path(&path).is_none());

        let valid = PersistedWindowGeometry {
            x: 160,
            y: 90,
            width: 1100,
            height: 760,
            maximized: true,
        };
        write_geometry_to_path(&path, &valid).unwrap();
        assert_eq!(read_geometry_from_path(&path), Some(valid));

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }
}
