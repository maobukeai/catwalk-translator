//! Windows WebView2 后台节能与休眠管理模块。
//!
//! 当主窗口或常驻悬浮窗隐藏到系统托盘（或 `--autostart --minimized` 静默启动）时，
//! 仅调用 `window.hide()` 并不会自动停止 WebView2 的 Chromium 合成器与 GPU 进程。
//! 本模块在窗口隐藏后：
//! 1. 立即通过事件通知前端进入 `data-window-hidden="true"` 冻结 CSS 动画并暂停低优先级轮询；
//! 2. 延迟指定毫秒后（避开截图瞬隐或用户快速重开），在主线程将 `ICoreWebView2Controller`
//!    设为不可见 (`SetIsVisible(false)`)，切换 `COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW`，
//!    并调用 `ICoreWebView2_3::TrySuspend()` 彻底挂起渲染/GPU 进程；
//! 3. 任何唤起窗口或派发快捷键事件前调用 `resume_window`，立即取消挂起并恢复正常状态。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::Emitter;

#[derive(Default)]
struct WindowPowerBook {
    generations: HashMap<String, u64>,
}

impl WindowPowerBook {
    fn bump(&mut self, label: &str) -> u64 {
        let next = self.generations.get(label).copied().unwrap_or(0).wrapping_add(1);
        self.generations.insert(label.to_string(), next);
        next
    }

    fn is_current(&self, label: &str, generation: u64) -> bool {
        self.generations.get(label).copied() == Some(generation)
    }
}

static POWER_BOOK: OnceLock<Mutex<WindowPowerBook>> = OnceLock::new();

fn power_book() -> &'static Mutex<WindowPowerBook> {
    POWER_BOOK.get_or_init(|| Mutex::new(WindowPowerBook::default()))
}

fn bump_generation(label: &str) -> u64 {
    power_book()
        .lock()
        .map(|mut book| book.bump(label))
        .unwrap_or(1)
}

fn is_generation_current(label: &str, generation: u64) -> bool {
    power_book()
        .lock()
        .map(|book| book.is_current(label, generation))
        .unwrap_or(false)
}

/// 窗口隐藏后立即停止 WebView2 合成输出并切入低内存模式，延迟后挂起进程。
/// `delay_ms` 用于给前端初始化（如静默启动）或快速切回留出缓冲。
pub fn schedule_window_suspend(window: &tauri::WebviewWindow, delay_ms: u64) {
    let label = window.label().to_string();
    // 截图覆盖层期间主窗口会短暂 hide 120ms 再全屏 show，严禁触发休眠。
    if label == "main" && crate::commands::is_overlay_active() {
        return;
    }

    let generation = bump_generation(&label);
    let _ = window.emit_to(&label, "catwalk:window-visibility", false);
    // 原生窗口已隐藏：立刻置 IsVisible(false) + LOW 内存，无需等待延迟才停帧
    apply_webview_low_power_invisible(window, generation);

    let win_clone = window.clone();
    tauri::async_runtime::spawn(async move {
        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        if !is_generation_current(&label, generation) {
            return;
        }
        if label == "main" && crate::commands::is_overlay_active() {
            return;
        }
        if win_clone.is_visible().unwrap_or(false) {
            return;
        }
        apply_webview_suspend(&win_clone, generation);
    });
}

/// 窗口即将显示或接收全局快捷键事件前立即唤醒 WebView2。
pub fn resume_window(window: &tauri::WebviewWindow) {
    let label = window.label().to_string();
    let _ = bump_generation(&label);
    apply_webview_resume(window);
    let _ = window.emit_to(&label, "catwalk:window-visibility", true);
}

#[cfg(target_os = "windows")]
fn apply_webview_low_power_invisible(window: &tauri::WebviewWindow, generation: u64) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    };
    use windows_core::Interface;

    let label = window.label().to_string();
    let win_check = window.clone();
    let _ = window.with_webview(move |platform_webview| {
        if !is_generation_current(&label, generation) {
            return;
        }
        if label == "main" && crate::commands::is_overlay_active() {
            return;
        }
        if win_check.is_visible().unwrap_or(false) {
            return;
        }

        let controller = platform_webview.controller();
        unsafe {
            if let Err(err) = controller.SetIsVisible(false) {
                eprintln!("[WebViewPower] SetIsVisible(false) for '{}' failed: {:?}", label, err);
            }
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let _ = wv19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
                }
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn apply_webview_low_power_invisible(_window: &tauri::WebviewWindow, _generation: u64) {}

#[cfg(target_os = "windows")]
fn apply_webview_suspend(window: &tauri::WebviewWindow, generation: u64) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, ICoreWebView2_3, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;

    let label = window.label().to_string();
    let win_check = window.clone();
    let _ = window.with_webview(move |platform_webview| {
        // 再次在 UI 线程核对代际与可见性，彻底消除竞态窗口
        if !is_generation_current(&label, generation) {
            return;
        }
        if label == "main" && crate::commands::is_overlay_active() {
            return;
        }
        if win_check.is_visible().unwrap_or(false) {
            return;
        }

        let controller = platform_webview.controller();
        unsafe {
            // 1. 先标记 WebView2 Controller 不可见：Chromium 立即停止帧提交与 GPU 合成
            if let Err(err) = controller.SetIsVisible(false) {
                eprintln!("[WebViewPower] SetIsVisible(false) for '{}' failed: {:?}", label, err);
            }
            if let Ok(core) = controller.CoreWebView2() {
                // 2. 切入低内存目标级别，主动回收闲置堆与纹理缓存
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let _ = wv19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
                }
                // 3. 挂起 WebView2（微软规范要求在 IsVisible=false 之后调用）
                if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                    let lbl = label.clone();
                    let handler = TrySuspendCompletedHandler::create(Box::new(
                        move |hr, is_successful| {
                            if let Err(err) = hr {
                                eprintln!(
                                    "[WebViewPower] TrySuspend for '{}' failed: {:?}",
                                    lbl, err
                                );
                            } else if is_successful {
                                eprintln!(
                                    "[WebViewPower] WebView2 '{}' suspended (idle background mode)",
                                    lbl
                                );
                            }
                            Ok(())
                        },
                    ));
                    let _ = wv3.TrySuspend(&handler);
                }
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn apply_webview_suspend(_window: &tauri::WebviewWindow, _generation: u64) {}

#[cfg(target_os = "windows")]
fn apply_webview_resume(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, ICoreWebView2_3, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;

    let label = window.label().to_string();
    let _ = window.with_webview(move |platform_webview| {
        let controller = platform_webview.controller();
        unsafe {
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                    let _ = wv3.Resume();
                }
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let _ =
                        wv19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
                }
            }
            if let Err(err) = controller.SetIsVisible(true) {
                eprintln!("[WebViewPower] SetIsVisible(true) for '{}' failed: {:?}", label, err);
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn apply_webview_resume(_window: &tauri::WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::WindowPowerBook;

    #[test]
    fn newer_resume_or_hide_cancels_previous_suspend_generation() {
        let mut book = WindowPowerBook::default();
        let g1 = book.bump("main");
        assert!(book.is_current("main", g1));

        let g2 = book.bump("main");
        assert!(!book.is_current("main", g1));
        assert!(book.is_current("main", g2));

        // Independent windows track separate generations
        let p1 = book.bump("pin_quick");
        assert!(book.is_current("main", g2));
        assert!(book.is_current("pin_quick", p1));
    }
}
