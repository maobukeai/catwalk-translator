//! Windows WebView2 两级后台节能、零常驻销毁与防死锁生命周期闸门模块。
//!
//! ## 核心防死锁设计（针对 Tauri v2 + Wry + WebView2 Windows 架构）
//! 在 Windows 上，`WebviewWindowBuilder::build()` 会触发 `webview2_com::wait_with_pump`
//! 嵌套 Win32 消息循环。若在主线程事件回调（`on_tray_icon_event`、`on_menu_event`、
//! `global_shortcut::with_handler`、`single_instance` `WM_COPYDATA`）中同步建窗，
//! 嵌套消息泵会重入同一 `WndProc` 并再次争抢 Tauri / `global-shortcut` 内部持有的
//! `std::sync::Mutex`，导致主线程 100% 永久自死锁（托盘/菜单/快捷键全部失灵）。
//!
//! 因此本模块强制执行三条铁律：
//! 1. **主线程回调零建窗**：所有托盘、菜单、热键、单实例回调立即 `spawn` 卸载到后台异步任务并立刻返回；
//! 2. **全局串行生命周期闸门 (`WEBVIEW_LIFECYCLE_GATE`)**：所有动态创建与闲置销毁操作均在后台线程
//!    串行持锁执行，建窗后通过 `window.hwnd()` FIFO 屏障确认主线程 `CreateWindow` 彻底完成
//!    （释放 `wry` 内部 `web_context` 锁）后再释放闸门；
//! 3. **销毁前先唤醒 + 完整注销屏障**：对已 `TrySuspend()` 的 WebView2 销毁前先 `Resume()`，
//!    并等待 `get_webview_window(&label)` 变为 `None` 后才释放闸门，杜绝半死窗口竞态。

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{Emitter, Manager};

/// 主窗口隐藏后进入深度销毁回收的默认闲置时间（秒）。
const DEFAULT_MAIN_DESTROY_IDLE_SECS: u64 = 180;
/// 副窗口（pin_quick / lookup_popup）隐藏后自动销毁的默认闲置时间（秒）。
const DEFAULT_AUX_DESTROY_IDLE_SECS: u64 = 120;

/// 全应用所有 WebView2 窗口（`main` / `pin_quick` / `pin_*` / `lookup_popup`）必须共享的
/// 浏览器启动参数。
///
/// ## 关键约束（WebView2 `ERROR_INVALID_STATE` / `0x8007139F`）
/// WebView2 要求共享同一 UserDataFolder 的所有窗口必须传入**完全一致**的
/// `additional_browser_args`。若任意窗口漏传（退回 wry 默认值）或传参不同，
/// 后创建的窗口会在 `CreateCoreWebView2EnvironmentWithOptions` 阶段静默失败，
/// 并在 Tauri Manager 中残留无 HWND 的僵尸窗口，导致后续托盘点击/热键全部失效。
pub const SHARED_WEBVIEW2_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,OptimizationHints";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMainEvent {
    pub event: String,
    pub detail: Option<String>,
}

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
static MAIN_WEBVIEW_READY: AtomicBool = AtomicBool::new(false);
static PENDING_MAIN_EVENTS: OnceLock<Mutex<Vec<PendingMainEvent>>> = OnceLock::new();
static WEBVIEW_LIFECYCLE_GATE: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();

fn power_book() -> &'static Mutex<WindowPowerBook> {
    POWER_BOOK.get_or_init(|| Mutex::new(WindowPowerBook::default()))
}

fn pending_events() -> &'static Mutex<Vec<PendingMainEvent>> {
    PENDING_MAIN_EVENTS.get_or_init(|| Mutex::new(Vec::new()))
}

fn lifecycle_gate() -> &'static Arc<tokio::sync::Mutex<()>> {
    WEBVIEW_LIFECYCLE_GATE.get_or_init(|| Arc::new(tokio::sync::Mutex::new(())))
}

/// 获取全局 WebView2 创建/销毁串行闸门（跨所有动态建窗与自动回收路径共享）。
pub async fn lock_webview_lifecycle() -> tokio::sync::OwnedMutexGuard<()> {
    Arc::clone(lifecycle_gate()).lock_owned().await
}

/// 非阻塞尝试获取生命周期闸门：若此刻已有建窗/唤醒操作正在执行，闲置销毁立即让位取消。
fn try_lock_webview_lifecycle() -> Option<tokio::sync::OwnedMutexGuard<()>> {
    Arc::clone(lifecycle_gate()).try_lock_owned().ok()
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

/// 立即取消指定窗口任何正在排队中的延迟休眠/闲置销毁任务。
pub fn cancel_window_suspend(label: &str) {
    let _ = bump_generation(label);
}

fn destroy_idle_delay_for_label(label: &str) -> Option<Duration> {
    if let Ok(raw) = std::env::var("CATWALK_WEBVIEW_DESTROY_IDLE_SECS") {
        if let Ok(secs) = raw.trim().parse::<u64>() {
            return (secs > 0).then(|| Duration::from_secs(secs));
        }
    }
    let default_secs = if label == "main" {
        DEFAULT_MAIN_DESTROY_IDLE_SECS
    } else {
        DEFAULT_AUX_DESTROY_IDLE_SECS
    };
    Some(Duration::from_secs(default_secs))
}

/// 标记主窗口 WebView 尚未就绪（新建或销毁主窗口时调用）。
pub fn mark_main_webview_unready() {
    MAIN_WEBVIEW_READY.store(false, Ordering::SeqCst);
}

/// 主窗口前端 React 事件监听器是否已经挂载完毕，可直接实时收发事件。
pub fn is_main_webview_ready() -> bool {
    MAIN_WEBVIEW_READY.load(Ordering::SeqCst)
}

/// 将事件暂存到待派发队列（按 event+detail 去重），待主窗口冷启动完成立即消费。
pub fn enqueue_pending_main_event(event: impl Into<String>, detail: Option<String>) {
    let item = PendingMainEvent {
        event: event.into(),
        detail,
    };
    if let Ok(mut queue) = pending_events().lock() {
        if !queue.iter().any(|existing| existing == &item) {
            queue.push(item);
        }
    }
}

/// 原子标记主窗口已就绪，并取出全部待派发事件。
pub fn mark_main_webview_ready_and_drain() -> Vec<PendingMainEvent> {
    MAIN_WEBVIEW_READY.store(true, Ordering::SeqCst);
    pending_events()
        .lock()
        .map(|mut queue| std::mem::take(&mut *queue))
        .unwrap_or_default()
}

/// 前端 `App.tsx` 完成全局监听器挂载后调用，拉取冷重建期间暂存的快捷键/托盘事件。
#[tauri::command]
pub fn cmd_main_webview_ready() -> Vec<PendingMainEvent> {
    mark_main_webview_ready_and_drain()
}

/// 提示 Windows 内存管理器回收当前进程不再活跃的只读/冷工作集页。
#[cfg(target_os = "windows")]
pub fn trim_process_working_set() {
    use windows::Win32::System::Threading::{GetCurrentProcess, SetProcessWorkingSetSize};
    unsafe {
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn trim_process_working_set() {}

/// 窗口隐藏后调度两级节能（同步部分零 COM/零阻塞，全部工作在异步任务中执行）：
/// 1. 立即发隐藏事件、`SetIsVisible(false)` + 低内存模式，延迟 `delay_ms` 后 `TrySuspend()`；
/// 2. 持续隐藏超过闲置阈值后，在生命周期闸门保护下先 `Resume()` 再 `destroy()` 销毁 WebView2，
///    并等待注销完成后整理主进程工作集。
pub fn schedule_window_suspend(window: &tauri::WebviewWindow, delay_ms: u64) {
    let label = window.label().to_string();
    // 截图覆盖层期间主窗口会短暂 hide 120ms 再全屏 show，严禁触发休眠或销毁。
    if label == "main" && crate::commands::is_overlay_active() {
        return;
    }

    let generation = bump_generation(&label);
    let win_clone = window.clone();
    let app_handle = window.app_handle().clone();

    tauri::async_runtime::spawn(async move {
        let _ = win_clone.emit_to(&label, "catwalk:window-visibility", false);
        apply_webview_low_power_invisible(&win_clone, generation);

        // 阶段 1：延迟后 TrySuspend 挂起 WebView2（保留短时切回的 0ms 秒开）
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
        trim_process_working_set();

        // 阶段 2：长期闲置后销毁 WebView2 窗口，归还全部 Chromium 子进程内存
        let Some(destroy_after) = destroy_idle_delay_for_label(&label) else {
            return;
        };
        let remaining = destroy_after.saturating_sub(Duration::from_millis(delay_ms));
        if !remaining.is_zero() {
            tokio::time::sleep(remaining).await;
        }
        if !is_generation_current(&label, generation) {
            return;
        }
        if label == "main" && crate::commands::is_overlay_active() {
            return;
        }

        // 若此刻闸门正被占用（可能是用户正在唤醒另一窗口，也可能是多窗口同时到达闲置销毁点）：
        // 不阻塞排队抢锁，而是短退避重试；若期间本窗口被唤醒，generation 变更后会立刻退出让位。
        let _gate = loop {
            if let Some(guard) = try_lock_webview_lifecycle() {
                break guard;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
            if !is_generation_current(&label, generation) {
                return;
            }
            if label == "main" && crate::commands::is_overlay_active() {
                return;
            }
        };
        if !is_generation_current(&label, generation) {
            return;
        }
        if label == "main" && crate::commands::is_overlay_active() {
            return;
        }
        let Some(live_win) = app_handle.get_webview_window(&label) else {
            return;
        };
        if live_win.is_visible().unwrap_or(false) {
            return;
        }

        // 先对已 TrySuspend 的 WebView2 执行 Resume，避免对冻结态 Controller 直接 Close 引发滞留
        apply_webview_resume_only(&live_win);
        tokio::time::sleep(Duration::from_millis(80)).await;

        // 80ms 缓冲后再次确认未被用户重新唤醒
        if !is_generation_current(&label, generation) {
            return;
        }
        if label == "main" && crate::commands::is_overlay_active() {
            return;
        }
        let Some(live_win) = app_handle.get_webview_window(&label) else {
            return;
        };
        if live_win.is_visible().unwrap_or(false) {
            return;
        }

        if label == "main" {
            mark_main_webview_unready();
        }
        match live_win.destroy() {
            Ok(()) => {
                // 等待主事件循环完成 WindowMessage::Destroy 并从 Manager 移除窗口后再释放闸门
                for _ in 0..80 {
                    if app_handle.get_webview_window(&label).is_none() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                eprintln!(
                    "[WebViewPower] WebView2 '{}' destroyed after {}s idle (zero-WebView2 tray mode)",
                    label,
                    destroy_after.as_secs()
                );
                drop(_gate);
                tokio::time::sleep(Duration::from_millis(300)).await;
                trim_process_working_set();
            }
            Err(err) => {
                eprintln!("[WebViewPower] Failed to destroy idle WebView2 '{}': {}", label, err);
            }
        }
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

/// 仅解除 WebView2 挂起态（不设可见），用于销毁前优雅唤醒 Controller。
#[cfg(target_os = "windows")]
fn apply_webview_resume_only(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use windows_core::Interface;

    let _ = window.with_webview(move |platform_webview| {
        let controller = platform_webview.controller();
        unsafe {
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                    let _ = wv3.Resume();
                }
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn apply_webview_resume_only(_window: &tauri::WebviewWindow) {}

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
    use super::{
        cancel_window_suspend, enqueue_pending_main_event, is_main_webview_ready,
        lock_webview_lifecycle, mark_main_webview_ready_and_drain, mark_main_webview_unready,
        try_lock_webview_lifecycle, PendingMainEvent, WindowPowerBook,
    };

    #[test]
    fn newer_resume_or_hide_cancels_previous_suspend_generation() {
        let mut book = WindowPowerBook::default();
        let g1 = book.bump("main");
        assert!(book.is_current("main", g1));

        let g2 = book.bump("main");
        assert!(!book.is_current("main", g1));
        assert!(book.is_current("main", g2));

        let p1 = book.bump("pin_quick");
        assert!(book.is_current("main", g2));
        assert!(book.is_current("pin_quick", p1));
    }

    #[test]
    fn pending_events_deduplicate_and_drain_on_ready() {
        mark_main_webview_unready();
        assert!(!is_main_webview_ready());

        enqueue_pending_main_event("trigger-capture", None);
        enqueue_pending_main_event("trigger-capture", None);
        enqueue_pending_main_event("navigate-tab", Some("settings".into()));

        let drained = mark_main_webview_ready_and_drain();
        assert!(is_main_webview_ready());
        assert_eq!(
            drained,
            vec![
                PendingMainEvent {
                    event: "trigger-capture".into(),
                    detail: None,
                },
                PendingMainEvent {
                    event: "navigate-tab".into(),
                    detail: Some("settings".into()),
                },
            ]
        );
        assert!(mark_main_webview_ready_and_drain().is_empty());
    }

    #[tokio::test]
    async fn lifecycle_gate_serializes_create_and_yields_idle_destroy() {
        let guard = lock_webview_lifecycle().await;
        // 建窗持锁期间，闲置销毁的非阻塞 try_lock 必须立即让位，不得抢占或阻塞
        assert!(try_lock_webview_lifecycle().is_none());
        drop(guard);
        assert!(try_lock_webview_lifecycle().is_some());
        cancel_window_suspend("main");
    }

    #[test]
    fn shared_webview2_browser_args_keeps_wry_defaults_and_power_flags() {
        let args = super::SHARED_WEBVIEW2_BROWSER_ARGS;
        for flag in [
            "msWebOOUI",
            "msPdfOOUI",
            "msSmartScreenProtection",
            "Translate",
            "OptimizationHints",
        ] {
            assert!(args.contains(flag), "missing expected WebView2 flag: {flag}");
        }
    }
}
