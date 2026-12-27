pub mod app_detect;
pub mod backup;
pub mod capture;
pub mod clipboard_history;
pub mod clipboard_watch;
pub mod diagnose;
pub mod general_dict;
pub mod commands;
pub mod commands_capture;
pub mod commands_chat;
pub mod commands_history;
pub mod inpaint;
pub mod lookup_monitor;
pub mod models;
pub mod ocr;
pub mod offline;
pub mod pin;
pub mod persistence;
pub mod offline_models;
pub mod onnx_ocr;
pub mod reconstruction;
pub mod sampler;
pub mod translator;
pub mod updater;
pub mod uia_ocr;
pub mod webdav;
pub mod anki;
pub mod glossary;
pub mod autostart;
pub mod webview_power;
mod window_state;

use commands::AppState;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// 显式退出标志：仅用户主动退出时置 true，防止销毁闲置 WebView2 窗口时 Tauri 误退进程。
static EXPLICIT_EXIT: AtomicBool = AtomicBool::new(false);

pub fn is_explicit_exit() -> bool {
    EXPLICIT_EXIT.load(Ordering::SeqCst)
}

/// 统一显式退出入口：保存几何状态、仅在管线已初始化时持久化翻译记忆，再退出进程。
pub fn request_app_exit(app: &tauri::AppHandle) {
    EXPLICIT_EXIT.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        window_state::save_main_window_geometry(app, &window);
    }
    crate::translator::save_tm_if_initialized();
    app.exit(0);
}

/// 底层构建并配置主窗口（调用方必须确保处于 `setup()` 或非主线程 + 已持有 `WEBVIEW_LIFECYCLE_GATE`）。
/// 严禁在 `on_tray_icon_event`、`on_menu_event`、`global_shortcut`、`single_instance` 等主线程
/// `WndProc` 同步回调里直接调用，否则 `webview2_com::wait_with_pump` 重入会造成永久自死锁。
fn build_and_configure_main_window(
    app: &tauri::AppHandle,
    show_immediately: bool,
) -> Option<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window("main") {
        webview_power::resume_window(&window);
        if show_immediately {
            bring_window_to_front(&window);
        }
        return Some(window);
    }

    webview_power::mark_main_webview_unready();
    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        "main",
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("猫步翻译 - 桌面 AI 截图与划词翻译器")
    .inner_size(960.0, 720.0)
    .min_inner_size(760.0, 580.0)
    .center()
    .focused(show_immediately)
    .visible(false)
    .decorations(false)
    .shadow(false)
    .transparent(true)
    .skip_taskbar(false)
    .disable_drag_drop_handler();

    #[cfg(target_os = "windows")]
    {
        // 所有 WebView2 窗口必须使用完全一致的启动参数，防止共享 UserDataFolder 时触发 0x8007139F 建窗静默失败
        builder = builder.additional_browser_args(webview_power::SHARED_WEBVIEW2_BROWSER_ARGS);
    }

    let window = match builder.build() {
        Ok(w) => w,
        Err(err) => {
            eprintln!("[Window] 按需创建主窗口失败: {}", err);
            return None;
        }
    };

    // FIFO 同步屏障：在非主线程调用时，等待主事件循环彻底执行完 CreateWindow + WebView2 初始化
    // 并释放 wry 内部 web_context 锁，同时核验底层 Win32 HWND 确实创建成功，杜绝无句柄僵尸窗口。
    #[cfg(target_os = "windows")]
    if let Err(err) = window.hwnd() {
        eprintln!("[Window] 主窗口底层 WebView2 句柄创建失败: {:?}", err);
        let _ = window.destroy();
        return None;
    }

    if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")) {
        let _ = window.set_icon(icon);
    }

    let current_settings = app
        .try_state::<AppState>()
        .and_then(|st| st.settings.lock().ok().map(|s| s.clone()))
        .unwrap_or_default();

    #[cfg(target_os = "windows")]
    crate::set_windows_dwm_blur(
        &window,
        commands::glass_enabled_for_settings(&current_settings),
        commands::is_dark_for_settings(&current_settings),
    );

    if current_settings.always_on_top.unwrap_or(false) {
        let _ = window.set_always_on_top(true);
    }

    window_state::restore_main_window_geometry(app, &window, show_immediately);

    if show_immediately {
        bring_window_to_front(&window);
    }

    Some(window)
}

/// 异步安全地确保主窗口 WebView2 存在（全运行期唯一推荐入口）：
/// 1. 立即取消任何待执行的闲置销毁任务；
/// 2. 获取全局 `WEBVIEW_LIFECYCLE_GATE` 串行闸门；
/// 3. 将阻塞式 `build()` + `hwnd()` FIFO 屏障卸载到 `spawn_blocking` 线程，绝不阻塞主线程或 Tokio worker。
pub async fn ensure_main_window_async(
    app: &tauri::AppHandle,
    show_immediately: bool,
) -> Option<tauri::WebviewWindow> {
    webview_power::cancel_window_suspend("main");
    let _gate = webview_power::lock_webview_lifecycle().await;
    let app_owned = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        build_and_configure_main_window(&app_owned, show_immediately)
    })
    .await
    .ok()
    .flatten()
}

/// 非阻塞投递主窗口唤起/重建任务（供托盘、菜单、单实例、热键等主线程同步回调安全调用）。
pub fn spawn_ensure_main_window(app: tauri::AppHandle, show_immediately: bool) {
    webview_power::cancel_window_suspend("main");
    tauri::async_runtime::spawn(async move {
        let _ = ensure_main_window_async(&app, show_immediately).await;
    });
}

/// 将主窗口安全唤起至前台并聚焦。
/// 当截图覆盖层处于激活态时跳过尺寸/显隐干预，避免干扰全屏划词覆盖层。
pub fn bring_window_to_front(window: &tauri::WebviewWindow) {
    if commands::is_overlay_active() {
        return;
    }
    commands::set_was_main_window_visible(true);
    webview_power::resume_window(window);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{
                BringWindowToTop, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
            };
            let h = HWND(hwnd.0 as _);
            if IsIconic(h).as_bool() {
                let _ = ShowWindow(h, SW_RESTORE);
            } else {
                let _ = ShowWindow(h, SW_SHOW);
            }
            let _ = BringWindowToTop(h);
            let _ = SetForegroundWindow(h);
        }
    }
}

fn wake_window_and_dispatch(app_h: tauri::AppHandle, event_name: &'static str) {
    webview_power::cancel_window_suspend("main");
    tauri::async_runtime::spawn(async move {
        let was_ready =
            app_h.get_webview_window("main").is_some() && webview_power::is_main_webview_ready();
        if !was_ready {
            webview_power::enqueue_pending_main_event(event_name, None);
        }
        let Some(window) = ensure_main_window_async(&app_h, true).await else {
            return;
        };
        if !was_ready {
            return;
        }
        let eval_js = format!("window.dispatchEvent(new CustomEvent('{}'))", event_name);
        let _ = window.eval(&eval_js);
        // Pulse 1: 0ms
        let _ = app_h.emit(event_name, ());
        // Pulse 2: 50ms
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let _ = app_h.emit(event_name, ());
        if let Some(window) = app_h.get_webview_window("main") {
            let _ = window.eval(&eval_js);
        }
        // Pulse 3: 150ms (50ms + 100ms)
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let _ = app_h.emit(event_name, ());
        if let Some(window) = app_h.get_webview_window("main") {
            let _ = window.eval(&eval_js);
        }
    });
}

fn dispatch_overlay_event(app_h: tauri::AppHandle, event_name: &'static str) {
    webview_power::cancel_window_suspend("main");
    tauri::async_runtime::spawn(async move {
        let existing = app_h.get_webview_window("main");
        let was_ready = existing.is_some() && webview_power::is_main_webview_ready();

        if let Some(window) = existing {
            webview_power::resume_window(&window);
            if !commands::is_overlay_active() {
                let was_vis = window.is_visible().unwrap_or(false)
                    && !window.is_minimized().unwrap_or(false);
                commands::set_was_main_window_visible(was_vis);
            }
            if !was_ready {
                webview_power::enqueue_pending_main_event(event_name, None);
                return;
            }
            let eval_js = format!("window.dispatchEvent(new CustomEvent('{}'))", event_name);
            let _ = window.eval(&eval_js);
        } else {
            // 主窗口尚未创建或已闲置销毁：在后台异步冷建隐藏主窗，前端挂载完成立即拉取截图事件，零闪屏零死锁
            if !commands::is_overlay_active() {
                commands::set_was_main_window_visible(false);
            }
            webview_power::enqueue_pending_main_event(event_name, None);
            let _ = ensure_main_window_async(&app_h, false).await;
            return;
        }

        // Pulse 1: 0ms
        let _ = app_h.emit(event_name, ());
        // Pulse 2: 50ms
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let _ = app_h.emit(event_name, ());
        if let Some(window) = app_h.get_webview_window("main") {
            let eval_js = format!("window.dispatchEvent(new CustomEvent('{}'))", event_name);
            let _ = window.eval(&eval_js);
        }
        // Pulse 3: 150ms (50ms + 100ms)
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let _ = app_h.emit(event_name, ());
        if let Some(window) = app_h.get_webview_window("main") {
            let eval_js = format!("window.dispatchEvent(new CustomEvent('{}'))", event_name);
            let _ = window.eval(&eval_js);
        }
    });
}

/// 异步处理全局快捷键按下事件（已脱离 `global_hotkey_proc` 与 `shortcuts_` Mutex 锁）。
async fn handle_global_shortcut_pressed(app: tauri::AppHandle, shortcut: Shortcut) {
    let settings_opt = match app.try_state::<AppState>() {
        Some(app_state) => match app_state.settings.lock() {
            Ok(lock) => Some(lock.clone()),
            Err(_) => None,
        },
        None => None,
    };

    let Some(settings) = settings_opt else {
        return;
    };

    // Match capture hotkey (only matches configured hotkey; defaults to F4 when empty)
    if settings.capture_hotkey_enabled.unwrap_or(true) {
        let hk = effective_capture_hotkey(&settings.hotkey);
        let is_capture_match = match parse_hotkey(hk) {
            Ok(s) => s == shortcut,
            Err(_) => false,
        };

        if is_capture_match {
            dispatch_overlay_event(app, "trigger-capture");
            return;
        }
    }

    // Match spotlight hotkey
    if settings.spotlight_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .spotlight_hotkey
            .as_deref()
            .unwrap_or("Alt+Space");
        if !hk.trim().is_empty() {
            if let Ok(s) = parse_hotkey(hk) {
                if s == shortcut {
                    wake_window_and_dispatch(app, "trigger-spotlight");
                    return;
                }
            }
        }
    }

    // Match clipboard hotkey
    if settings.clipboard_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .clipboard_hotkey
            .as_deref()
            .unwrap_or("Ctrl+Shift+C");
        if !hk.trim().is_empty() {
            if let Ok(s) = parse_hotkey(hk) {
                if s == shortcut {
                    wake_window_and_dispatch(app, "trigger-clipboard");
                    return;
                }
            }
        }
    }

    // Match toggle window hotkey
    if settings.toggle_window_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .toggle_window_hotkey
            .as_deref()
            .unwrap_or("Alt+Q");
        if !hk.trim().is_empty() {
            if let Ok(s) = parse_hotkey(hk) {
                if s == shortcut {
                    if let Some(window) = app.get_webview_window("main") {
                        let is_vis = window.is_visible().unwrap_or(false);
                        let is_focused = window.is_focused().unwrap_or(false);
                        if is_vis && is_focused {
                            let _ = window.hide();
                            webview_power::schedule_window_suspend(&window, 800);
                        } else {
                            wake_window_and_dispatch(app, "trigger-toggle-window");
                        }
                    } else {
                        wake_window_and_dispatch(app, "trigger-toggle-window");
                    }
                    return;
                }
            }
        }
    }

    // Match quick lookup window hotkey
    if settings.quick_window_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .quick_window_hotkey
            .as_deref()
            .unwrap_or("Alt+W");
        if !hk.trim().is_empty() {
            if let Ok(s) = parse_hotkey(hk) {
                if s == shortcut {
                    let _ = pin::open_or_show_quick_window_async(app).await;
                    return;
                }
            }
        }
    }

    // Match the fixed hover-lookup hotkey (Ctrl+Alt+H)
    if let Ok(s) = parse_hotkey("Ctrl+Alt+H") {
        if s == shortcut {
            dispatch_overlay_event(app, "trigger-hover");
        }
    }
}

pub fn effective_capture_hotkey(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "F4"
    } else {
        trimmed
    }
}

fn parse_code_string(s: &str) -> Option<Code> {
    let trimmed = s.trim();
    let s_upper = trimmed.to_uppercase();

    // 1. Direct from_str attempts
    if let Ok(c) = Code::from_str(trimmed) {
        return Some(c);
    }
    if let Ok(c) = Code::from_str(&s_upper) {
        return Some(c);
    }

    // 2. Explicit mappings for common names and special keys
    match s_upper.as_str() {
        "SPACE" | "SPACEBAR" => return Some(Code::Space),
        "ENTER" | "RETURN" => return Some(Code::Enter),
        "TAB" => return Some(Code::Tab),
        "ESC" | "ESCAPE" => return Some(Code::Escape),
        "BACKSPACE" => return Some(Code::Backspace),
        "DELETE" | "DEL" => return Some(Code::Delete),
        "INSERT" | "INS" => return Some(Code::Insert),
        "HOME" => return Some(Code::Home),
        "END" => return Some(Code::End),
        "PAGEUP" | "PGUP" => return Some(Code::PageUp),
        "PAGEDOWN" | "PGDN" => return Some(Code::PageDown),
        "UP" | "ARROWUP" | "ARROW_UP" => return Some(Code::ArrowUp),
        "DOWN" | "ARROWDOWN" | "ARROW_DOWN" => return Some(Code::ArrowDown),
        "LEFT" | "ARROWLEFT" | "ARROW_LEFT" => return Some(Code::ArrowLeft),
        "RIGHT" | "ARROWRIGHT" | "ARROW_RIGHT" => return Some(Code::ArrowRight),
        "CAPSLOCK" | "CAPS" => return Some(Code::CapsLock),
        "MINUS" | "-" => return Some(Code::Minus),
        "EQUAL" | "=" => return Some(Code::Equal),
        "COMMA" | "," => return Some(Code::Comma),
        "PERIOD" | "." => return Some(Code::Period),
        "SLASH" | "/" => return Some(Code::Slash),
        "BACKSLASH" | "\\" => return Some(Code::Backslash),
        "SEMICOLON" | ";" => return Some(Code::Semicolon),
        "QUOTE" | "'" => return Some(Code::Quote),
        "BACKQUOTE" | "`" => return Some(Code::Backquote),
        _ => {}
    }

    // 3. Function keys F1-F24
    if let Some(rest) = s_upper.strip_prefix('F') {
        if let Ok(num) = rest.parse::<u8>() {
            if (1..=24).contains(&num) {
                if let Ok(c) = Code::from_str(&format!("F{}", num)) {
                    return Some(c);
                }
            }
        }
    }

    // 4. Letters (KeyA - KeyZ)
    if let Ok(c) = Code::from_str(&format!("Key{}", s_upper)) {
        return Some(c);
    }

    // 5. Digits (Digit0 - Digit9)
    if let Ok(c) = Code::from_str(&format!("Digit{}", s_upper)) {
        return Some(c);
    }

    // 6. Single character fallbacks
    if s_upper.len() == 1 {
        let ch = s_upper.chars().next().unwrap();
        if ch.is_ascii_uppercase() {
            return Code::from_str(&format!("Key{}", ch)).ok();
        }
        if ch.is_ascii_digit() {
            return Code::from_str(&format!("Digit{}", ch)).ok();
        }
    }

    None
}

pub fn parse_hotkey(hotkey_str: &str) -> Result<Shortcut, String> {
    if let Ok(s) = Shortcut::from_str(hotkey_str) {
        return Ok(s);
    }

    let parts: Vec<&str> = hotkey_str.split('+').collect();
    let mut mods = Modifiers::empty();
    let mut code: Option<Code> = None;

    for part in parts {
        let p = part.trim();
        match p.to_uppercase().as_str() {
            "CTRL" | "CONTROL" => mods |= Modifiers::CONTROL,
            "ALT" => mods |= Modifiers::ALT,
            "SHIFT" => mods |= Modifiers::SHIFT,
            "WIN" | "SUPER" | "META" => mods |= Modifiers::SUPER,
            other => {
                code = parse_code_string(other);
            }
        }
    }

    if let Some(c) = code {
        let modifier_opt = if mods.is_empty() { None } else { Some(mods) };
        Ok(Shortcut::new(modifier_opt, c))
    } else {
        Err(format!("Could not parse key code from: {}", hotkey_str))
    }
}

pub fn register_all_user_shortcuts(
    app_handle: &tauri::AppHandle,
    settings: &models::AppSettings,
) -> Result<(), String> {
    let _ = app_handle.global_shortcut().unregister_all();

    // 1. Capture hotkey (only falls back to "F4" when settings.hotkey is empty)
    if settings.capture_hotkey_enabled.unwrap_or(true) {
        let hk = effective_capture_hotkey(&settings.hotkey);
        match parse_hotkey(hk) {
            Ok(s) => {
                if let Err(err) = app_handle.global_shortcut().register(s) {
                    eprintln!(
                        "[Hotkeys] Failed to register capture hotkey '{}': {}",
                        hk, err
                    );
                }
            }
            Err(err) => {
                eprintln!("[Hotkeys] Could not parse capture hotkey '{}': {}", hk, err);
            }
        }
    }

    // 2. Spotlight hotkey
    if settings.spotlight_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .spotlight_hotkey
            .as_deref()
            .unwrap_or("Alt+Space");
        if !hk.trim().is_empty() {
            match parse_hotkey(hk) {
                Ok(s) => {
                    if let Err(err) = app_handle.global_shortcut().register(s) {
                        eprintln!(
                            "[Hotkeys] Failed to register spotlight hotkey '{}': {}",
                            hk, err
                        );
                    }
                }
                Err(err) => {
                    eprintln!("[Hotkeys] Could not parse spotlight hotkey '{}': {}", hk, err);
                }
            }
        }
    }

    // 3. Clipboard hotkey
    if settings.clipboard_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .clipboard_hotkey
            .as_deref()
            .unwrap_or("Ctrl+Shift+C");
        if !hk.trim().is_empty() {
            match parse_hotkey(hk) {
                Ok(s) => {
                    if let Err(err) = app_handle.global_shortcut().register(s) {
                        eprintln!(
                            "[Hotkeys] Failed to register clipboard hotkey '{}': {}",
                            hk, err
                        );
                    }
                }
                Err(err) => {
                    eprintln!("[Hotkeys] Could not parse clipboard hotkey '{}': {}", hk, err);
                }
            }
        }
    }

    // 4. Toggle Window hotkey
    if settings.toggle_window_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .toggle_window_hotkey
            .as_deref()
            .unwrap_or("Alt+Q");
        if !hk.trim().is_empty() {
            match parse_hotkey(hk) {
                Ok(s) => {
                    if let Err(err) = app_handle.global_shortcut().register(s) {
                        eprintln!(
                            "[Hotkeys] Failed to register toggle_window hotkey '{}': {}",
                            hk, err
                        );
                    }
                }
                Err(err) => {
                    eprintln!("[Hotkeys] Could not parse toggle_window hotkey '{}': {}", hk, err);
                }
            }
        }
    }

    // 5. Quick lookup window hotkey (default Alt+W, default disabled)
    if settings.quick_window_hotkey_enabled.unwrap_or(false) {
        let hk = settings
            .quick_window_hotkey
            .as_deref()
            .unwrap_or("Alt+W");
        if !hk.trim().is_empty() {
            match parse_hotkey(hk) {
                Ok(s) => {
                    if let Err(err) = app_handle.global_shortcut().register(s) {
                        eprintln!(
                            "[Hotkeys] Failed to register quick_window hotkey '{}': {}",
                            hk, err
                        );
                    }
                }
                Err(err) => {
                    eprintln!("[Hotkeys] Could not parse quick_window hotkey '{}': {}", hk, err);
                }
            }
        }
    }

    // 6. Hover lookup hotkey (fixed Ctrl+Alt+H, opens the overlay in hover mode)
    match parse_hotkey("Ctrl+Alt+H") {
        Ok(s) => {
            if let Err(err) = app_handle.global_shortcut().register(s) {
                eprintln!(
                    "[Hotkeys] Failed to register hover lookup hotkey 'Ctrl+Alt+H': {}",
                    err
                );
            }
        }
        Err(err) => {
            eprintln!("[Hotkeys] Could not parse hover lookup hotkey 'Ctrl+Alt+H': {}", err);
        }
    }

    Ok(())
}

pub fn run() {
    // 桌面工具无需在高核数 CPU 上起满 20+ 个 Tokio 工作线程：限制为 4 worker + 8 blocking 上限，
    // 大幅减少常驻后台线程数与栈内存占用。
    let _tokio_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .max_blocking_threads(8)
        .enable_all()
        .build()
        .expect("failed to build compact tokio runtime");
    tauri::async_runtime::set(_tokio_rt.handle().clone());

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart", "--minimized"]),
        ))
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 严禁在 WM_COPYDATA 跨进程 SendMessage 期间同步建窗，立即异步投递并返回
            spawn_ensure_main_window(app.clone(), true);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    // 严禁在 global_hotkey_proc 持 shortcuts_ Mutex 锁期间同步建窗或阻塞，
                    // 立即卸载到后台异步任务，微秒级返回释放锁。
                    if event.state() == ShortcutState::Pressed {
                        let app_clone = app.clone();
                        let shortcut_copy = *shortcut;
                        tauri::async_runtime::spawn(async move {
                            handle_global_shortcut_pressed(app_clone, shortcut_copy).await;
                        });
                    }
                })
                .build(),
        )
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let app = window.app_handle();
                    if !commands::is_overlay_active() {
                        if let Some(main_win) = app.get_webview_window("main") {
                            window_state::save_main_window_geometry(app, &main_win);
                        }
                    }
                    let close_action = app
                        .try_state::<AppState>()
                        .and_then(|st| st.settings.lock().ok().map(|s| s.close_action.clone()))
                        .flatten()
                        .unwrap_or_else(|| "ask".to_string());
                    match close_action.as_str() {
                        "exit" => {
                            request_app_exit(app);
                        }
                        "minimize" => {
                            commands::set_was_main_window_visible(false);
                            let _ = window.hide();
                            if let Some(main_win) = app.get_webview_window("main") {
                                webview_power::schedule_window_suspend(&main_win, 800);
                            }
                        }
                        _ => {
                            if let Some(main_win) = app.get_webview_window("main") {
                                bring_window_to_front(&main_win);
                                let _ = main_win.eval(
                                    "window.dispatchEvent(new CustomEvent('request-close-confirm'))",
                                );
                            }
                            let _ = app.emit("request-close-confirm", ());
                        }
                    }
                } else if window.label() == pin::PIN_QUICK_LABEL {
                    api.prevent_close();
                    let _ = window.hide();
                    if let Some(pin_win) = window.app_handle().get_webview_window(pin::PIN_QUICK_LABEL) {
                        webview_power::schedule_window_suspend(&pin_win, 800);
                    }
                }
            }
        })
        .setup(|app| {
            // Load persistent settings & history from disk
            let app_state = AppState::load_from_disk(app.handle());
            let current_settings = {
                if let Ok(lock) = app_state.settings.lock() {
                    lock.clone()
                } else {
                    models::AppSettings::default()
                }
            };
            app.manage(app_state);

            // Register all 4 global shortcuts with OS
            let _ = register_all_user_shortcuts(app.handle(), &current_settings);

            // 翻译记忆持久化：启动加载历史缓存（跨重启复用，重复划词零网络延迟）
            // 启动时优先应用网络配置（三态代理模式 + 国内直连分流 + 重试预设），
            // 确保后续 shared_pipeline() 初始化时使用正确的代理与超时配置
            translator::set_network_config_from_settings(&current_settings);

            translator::set_tm_path(
                commands::get_app_config_dir(app.handle()).join("translation_memory.json"),
            );
            // 仅缓存凭据不急切初始化 shared_pipeline()，避免静默启动加载 HTTP/TLS/词典/509KB 翻译记忆
            translator::set_online_credentials(translator::OnlineCredentials {
                baidu_app_id: current_settings.baidu_app_id.clone(),
                baidu_secret: current_settings.baidu_secret.clone(),
                baidu_llm_api_key: current_settings.baidu_llm_api_key.clone(),
                deepl_api_key: current_settings.deepl_api_key.clone(),
                deepl_custom_url: current_settings.deepl_custom_url.clone(),
                volcengine_access_key: current_settings.volcengine_access_key.clone(),
                volcengine_secret_key: current_settings.volcengine_secret_key.clone(),
                yandex_api_key: current_settings.yandex_api_key.clone(),
                yandex_folder_id: current_settings.yandex_folder_id.clone(),
            });

            // Passive clipboard watch (off by default; purely settings-driven)
            if current_settings.clipboard_watch_enabled.unwrap_or(false) {
                clipboard_watch::start_clipboard_watch(app.handle().clone());
            }

            // 无感查词:划词即弹窗 / 修饰键悬停取词(设置驱动)
            if current_settings.selection_lookup_enabled.unwrap_or(false)
                || current_settings.hover_lookup_enabled.unwrap_or(false)
            {
                lookup_monitor::start_lookup_monitor(app.handle().clone());
            }

            // Periodic local auto-backup (purely settings-driven)
            backup::ensure_auto_backup_thread(app.handle().clone());

            // Local OCR model downloads land in the app-data models directory
            onnx_ocr::set_models_dir_override(
                commands::get_app_config_dir(app.handle()).join("models"),
            );

            if let Some(ref ver) = current_settings.ocr_version {
                let effective = onnx_ocr::best_available_version(ver)
                    .unwrap_or_else(|| match ver.as_str() {
                        "v6" => "v6",
                        "v6m" => "v6m",
                        _ => "v6t",
                    }.to_string());
                onnx_ocr::set_active_version(&effective);
                if &effective != ver {
                    eprintln!(
                        "[OCR] requested PP-OCR{} is not installed; using installed PP-OCR{}",
                        ver.to_uppercase(),
                        effective.to_uppercase()
                    );
                    // Keep persisted/UI state honest after recovering an invalid
                    // saved model selection (for example after uninstalling v6).
                    if let Some(state) = app.try_state::<AppState>() {
                        if let Ok(mut settings) = state.settings.lock() {
                            settings.ocr_version = Some(effective);
                            if let Err(e) = commands::save_settings_file(app.handle(), &settings) {
                                eprintln!("[OCR] 保存恢复后的模型设置失败: {e}");
                            }
                        }
                    }
                }
            }

            // System Tray setup
            let show_item = MenuItemBuilder::with_id("show_settings", "显示主界面").build(app)?;
            let capture_item = MenuItemBuilder::with_id("tray_capture", "截图划词翻译").build(app)?;
            let quick_pin_item = MenuItemBuilder::with_id("tray_quick_pin", "桌面贴图查词").build(app)?;
            let spotlight_item = MenuItemBuilder::with_id("tray_spotlight", "Spotlight 快速查词").build(app)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let settings_item = MenuItemBuilder::with_id("tray_settings", "系统偏好设置").build(app)?;
            let reset_size_item = MenuItemBuilder::with_id("reset_size", "重置默认窗口大小 (960×720)").build(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "退出猫步翻译").build(app)?;

            let tray_menu = MenuBuilder::new(app)
                .items(&[
                    &show_item,
                    &capture_item,
                    &quick_pin_item,
                    &spotlight_item,
                    &sep1,
                    &settings_item,
                    &reset_size_item,
                    &sep2,
                    &quit_item,
                ])
                .build()?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("猫步翻译软件");

            // 猫步翻译全新苹果极简纯白底主图标 (W1 Aurora Lens White Cat)
            let app_icon_opt =
                tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")).ok();

            if let Some(ref icon) = app_icon_opt {
                tray_builder = tray_builder.icon(icon.clone());
            } else if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }

            let _tray = tray_builder
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        // 脱离 tray.event_listeners Mutex 锁后再在后台线程安全建窗/唤起
                        spawn_ensure_main_window(tray.app_handle().clone(), true);
                    }
                })
                .on_menu_event(|app_handle, event| match event.id().as_ref() {
                    "show_settings" => {
                        spawn_ensure_main_window(app_handle.clone(), true);
                    }
                    "tray_capture" => {
                        dispatch_overlay_event(app_handle.clone(), "trigger-capture");
                    }
                    "tray_quick_pin" => {
                        let app_owned = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = pin::open_or_show_quick_window_async(app_owned).await;
                        });
                    }
                    "tray_spotlight" => {
                        wake_window_and_dispatch(app_handle.clone(), "trigger-spotlight");
                    }
                    "tray_settings" => {
                        let app_owned = app_handle.clone();
                        webview_power::cancel_window_suspend("main");
                        tauri::async_runtime::spawn(async move {
                            let was_ready = app_owned.get_webview_window("main").is_some()
                                && webview_power::is_main_webview_ready();
                            if !was_ready {
                                webview_power::enqueue_pending_main_event(
                                    "navigate-tab",
                                    Some("settings".to_string()),
                                );
                            }
                            if let Some(window) = ensure_main_window_async(&app_owned, true).await {
                                if was_ready {
                                    let _ = window.eval(
                                        "window.dispatchEvent(new CustomEvent('navigate-tab', { detail: 'settings' }))",
                                    );
                                    let _ = app_owned.emit("navigate-tab", "settings");
                                }
                            }
                        });
                    }
                    "reset_size" => {
                        let app_owned = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(window) = ensure_main_window_async(&app_owned, true).await {
                                let _ = commands::cmd_reset_window_size(window).await;
                            }
                        });
                    }
                    "quit" => {
                        request_app_exit(app_handle);
                    }
                    _ => {}
                })
                .build(app)?;

            let is_silent_launch =
                std::env::args().any(|arg| autostart::is_silent_launch_arg(&arg));
            if is_silent_launch {
                // 零 WebView2 静默驻留托盘：完全不创建主窗口，0 个 msedgewebview2 进程！
                // 用户点击托盘或按下任意全局快捷键时再按需创建主窗口。
                eprintln!("[Startup] Launched with autostart/silent flag: zero-WebView2 tray mode (0 browser processes).");
                commands::set_was_main_window_visible(false);
                webview_power::mark_main_webview_unready();
                webview_power::trim_process_working_set();
            } else {
                // setup() 在事件循环启动前执行，无外部事件回调锁，直接构建初始主窗口
                let _ = build_and_configure_main_window(app.handle(), true);
            }

            // OCR 引擎采用完全按需懒加载 + 空闲自动卸载策略：
            // 启动阶段不预热 WinRT / ONNX / Python daemon，避免未启用任何功能时
            // 占用数百 MB 内存与 GPU 驱动常驻开销；首次截图或查词时再即时加载。

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::cmd_begin_capture,
            commands::cmd_show_overlay,
            commands::cmd_close_overlay,
            commands::cmd_reset_window_size,
            commands::cmd_capture_and_ocr,
            commands::cmd_region_ocr_layout,
            commands::cmd_region_ocr_translate,
            commands::cmd_region_image,
            commands::cmd_watch_tick,
            commands::cmd_copy_region_image,
            commands::cmd_save_region_image,
            commands::cmd_save_composed_image,
            commands::cmd_copy_composed_image,
            commands::cmd_hover_lookup,
            offline_models::cmd_offline_models_status,
            offline_models::cmd_download_offline_model,
            offline_models::cmd_delete_offline_model,
            offline_models::cmd_get_active_ocr_version,
            offline_models::cmd_switch_ocr_version,
            commands::cmd_translate_phrases_styled,
            commands::cmd_llm_batch_refine,
            commands::cmd_snap_region,
            commands::cmd_save_capture_session,
            commands::cmd_get_capture_sessions,
            commands::cmd_clear_capture_sessions,
            commands::cmd_universal_translate,
            commands::cmd_translate_phrases,
            commands::cmd_sample_colors,
            commands::cmd_set_window_blur,
            commands::cmd_save_settings,
            commands::cmd_get_settings,
            commands::cmd_query_text,
            commands::cmd_get_history,
            commands::cmd_add_history,
            commands::cmd_toggle_favorite,
            commands::cmd_delete_history,
            commands::cmd_delete_history_entries,
            commands::cmd_batch_set_favorite,
            commands::cmd_clear_history,
            commands::cmd_clear_unfavorited_history,
            commands::cmd_ocr_engine_status,
            commands::cmd_export_anki,
            commands::cmd_anki_check_connection,
            commands::cmd_anki_sync_notes,
            commands::cmd_anki_export_file,
            commands::cmd_get_custom_glossary,
            commands::cmd_import_custom_glossary,
            commands::cmd_parse_glossary_text,
            commands::cmd_upsert_custom_glossary_entry,
            commands::cmd_delete_custom_glossary_entry,
            commands::cmd_clear_custom_glossary,
            commands::cmd_export_custom_glossary,
            commands::cmd_fetch_llm_models,
            commands::cmd_chat_llm,
            commands::cmd_chat_llm_stream,
            commands::cmd_cancel_chat_stream,
            commands::cmd_offline_install,
            commands::cmd_offline_uninstall,
            commands::cmd_offline_status,
            commands::cmd_image_ocr_translate,
            commands::cmd_exit_app,
            commands::cmd_hide_main_window,
            commands::cmd_show_main_window,
            commands::cmd_fetch_tts_audio,
            lookup_monitor::cmd_get_lookup_payload,
            lookup_monitor::cmd_hide_lookup_popup,
            pin::cmd_open_pin,
            pin::cmd_get_pin_payload,
            pin::cmd_close_pin,
            pin::cmd_open_quick_window,
            pin::cmd_reposition_pin_to_cursor,
            pin::cmd_set_pin_always_on_top,
            diagnose::cmd_network_diagnose,
            general_dict::cmd_general_dict_status,
            general_dict::cmd_general_dict_install,
            general_dict::cmd_general_dict_uninstall,
            general_dict::cmd_general_dict_lookup,
            clipboard_history::cmd_get_clipboard_history,
            clipboard_history::cmd_clear_clipboard_history,
            commands::cmd_save_export_png,
            backup::cmd_create_backup,
            backup::cmd_list_backups,
            backup::cmd_delete_backup,
            backup::cmd_restore_backup,
            backup::cmd_open_backup_dir,
            backup::cmd_export_backup_base64,
            backup::cmd_import_backup_base64,
            webdav::cmd_webdav_test,
            webdav::cmd_webdav_upload,
            webdav::cmd_webdav_list,
            webdav::cmd_webdav_restore,
            webdav::cmd_webdav_delete,
            updater::cmd_check_app_update,
            updater::cmd_get_app_info,
            updater::cmd_open_external_url,
            updater::cmd_download_and_install_update,
            autostart::cmd_get_autostart,
            autostart::cmd_set_autostart,
            webview_power::cmd_main_webview_ready,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, event| {
            // 当全部 WebView2 窗口因长期闲置被自动销毁时，阻止 Tauri 默认退出进程，
            // 保持纯 Rust 托盘与全局热键常驻；仅显式退出请求（托盘退出/关闭退出/更新重启）才真正退出。
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() && !is_explicit_exit() {
                    api.prevent_exit();
                }
            }
        });
}

#[cfg(target_os = "windows")]
pub fn set_windows_dwm_blur(window: &tauri::WebviewWindow, enable: bool, is_dark: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWINDOWATTRIBUTE};

    if let Ok(raw_hwnd) = window.hwnd() {
        let hwnd = HWND(raw_hwnd.0 as _);
        unsafe {
            // 1. Windows 11 DWM System Backdrop:
            // 38 = DWMWA_SYSTEMBACKDROP_TYPE: 3 = DWMSBT_TRANSIENTWINDOW (Acrylic 亚克力毛玻璃磨砂), 1 = DWMSBT_NONE
            let backdrop_type: u32 = if enable { 3 } else { 1 };
            let hr_backdrop = DwmSetWindowAttribute(
                hwnd,
                DWMWINDOWATTRIBUTE(38),
                &backdrop_type as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );

            // 20 = DWMWA_USE_IMMERSIVE_DARK_MODE: 1 for dark, 0 for light
            let dark_mode: u32 = if is_dark { 1 } else { 0 };
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWINDOWATTRIBUTE(20),
                &dark_mode as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );

            // 34 = DWMWA_BORDER_COLOR: 0xFFFFFFFE = DWMWA_COLOR_NONE (彻底消除 Windows 11 默认的 1px 矩形黑边/灰边)
            let border_color: u32 = 0xFFFFFFFE;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWINDOWATTRIBUTE(34),
                &border_color as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );

            // 33 = DWMWA_WINDOW_CORNER_PREFERENCE: 2 = DWMWCP_ROUND (Win11 硬件级标准大圆角裁切，与 CSS 8px 完美对齐)
            // 开启毛玻璃时设置 DWMWCP_ROUND，让 DWM Acrylic 磨砂层与窗口边界严格同步裁切为标准圆角；
            // 严禁设置 DWMWCP_DONOTROUND 避免 90 度直角方角外露！
            let corner_pref: u32 = if enable { 2 } else { 1 };
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWINDOWATTRIBUTE(33),
                &corner_pref as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );

            // 2. Windows 10 SetWindowCompositionAttribute fallback
            // 在 Windows 10 下彻底禁用系统级硬直角 Accent 模糊，设为 accent_state: 0，
            // 确保 Windows 10 下由前端 CSS 与极光喷砂呈现平滑圆角，杜绝 Win10 直角外溢
            if hr_backdrop.is_err() {
                #[repr(C)]
                struct ACCENT_POLICY {
                    accent_state: u32,
                    accent_flags: u32,
                    gradient_color: u32,
                    animation_id: u32,
                }

                #[repr(C)]
                #[allow(non_camel_case_types, clippy::upper_case_acronyms)]
                struct WINDOWCOMPOSITIONATTRIBDATA {
                    attribute: u32,
                    data: *mut std::ffi::c_void,
                    size_of_data: usize,
                }

                type SetWindowCompositionAttributeFn =
                    unsafe extern "system" fn(HWND, *mut WINDOWCOMPOSITIONATTRIBDATA) -> i32;

                if let Ok(user32) =
                    windows::Win32::System::LibraryLoader::LoadLibraryA(windows::core::s!("user32.dll"))
                {
                    if let Some(proc) = windows::Win32::System::LibraryLoader::GetProcAddress(
                        user32,
                        windows::core::s!("SetWindowCompositionAttribute"),
                    ) {
                        let set_window_composition_attribute: SetWindowCompositionAttributeFn =
                            std::mem::transmute(proc);

                        // 注意：在 Windows 10 上，必须设为 accent_state: 0 且 accent_flags: 0！
                        // 绝对不能在 Win 10 强制开启 4 (ACCENT_ENABLE_ACRYLICBLURBEHIND)，
                        // 否则 Windows 10 DWM 会在整个直角 HWND 铺满硬性直角模糊，破坏前端平滑大圆角并引发拖拽掉帧；
                        // 将其设为 0（透明通道释放），由 WebView2 DirectComposition 与前端 CSS 呈现抗锯齿平滑大圆角！
                        let mut accent = ACCENT_POLICY {
                            accent_state: 0,
                            accent_flags: 0,
                            gradient_color: 0,
                            animation_id: 0,
                        };

                        let mut data = WINDOWCOMPOSITIONATTRIBDATA {
                            attribute: 19, // WCA_ACCENT_POLICY
                            data: &mut accent as *mut _ as _,
                            size_of_data: std::mem::size_of::<ACCENT_POLICY>(),
                        };

                        let _ = set_window_composition_attribute(hwnd, &mut data);
                    }
                }
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_windows_dwm_blur(_window: &tauri::WebviewWindow, _enable: bool, _is_dark: bool) {}

pub fn enable_windows_dwm_blur(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    set_windows_dwm_blur(window, true, true);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_hotkeys() {
        assert!(parse_hotkey("F4").is_ok());
        assert!(parse_hotkey("Ctrl+Alt+D").is_ok());
        assert!(parse_hotkey("Ctrl+Shift+K").is_ok());
        assert!(parse_hotkey("Alt+F11").is_ok());
    }

    #[test]
    fn test_effective_capture_hotkey_respects_rebind_without_forcing_f4() {
        assert_eq!(effective_capture_hotkey(""), "F4");
        assert_eq!(effective_capture_hotkey("   "), "F4");
        assert_eq!(effective_capture_hotkey("F4"), "F4");
        assert_eq!(effective_capture_hotkey("Ctrl+Alt+A"), "Ctrl+Alt+A");
        assert_ne!(
            parse_hotkey(effective_capture_hotkey("Ctrl+Alt+A")).unwrap(),
            parse_hotkey("F4").unwrap()
        );
    }

    #[tokio::test]
    async fn test_universal_translate_chinese() {
        // Offline-safe: only local preset dictionaries enabled, no network engines.
        let req = models::UniversalTranslationRequest {
            text: "Roughness".to_string(),
            source_lang: "auto".to_string(),
            target_lang: "zh-CN".to_string(),
            preset: Some("blender".to_string()),
            llm_config: None,
            llm_configs: None,
            preset_dicts: Some(models::PresetDicts {
                blender: true,
                substance: true,
                unity: true,
                unreal: false,
                maya: false,
                houdini: false,
            }),
            online_engines: Some(models::OnlineEngines {
                google: Some(false),
                bing: Some(false),
                youdao: Some(false),
                deepl: Some(false),
                my_memory: Some(false),
                baidu: Some(false),
                tencent: Some(false),
                ..Default::default()
            }),
            translation_tiers: None,
            style: None,
            forced_engine: None,
            baidu_app_id: None,
            baidu_secret: None,
            deepl_api_key: None,
            deepl_custom_url: None,
            volcengine_access_key: None,
            volcengine_secret_key: None,
            yandex_api_key: None,
            yandex_folder_id: None,
            ..Default::default()
        };
        let res = translator::execute_universal_translate(req, &[]).await;
        assert!(res.is_ok());
        let val = res.unwrap();
        assert!(
            val.engines
                .iter()
                .any(|e| e.engine_name.contains("词库") || e.translated.contains("粗糙度"))
                || val.main_translation == "粗糙度",
            "expected offline dict hit, got: {:?}",
            val.engines
                .iter()
                .map(|e| e.translated.clone())
                .collect::<Vec<_>>()
        );
    }
}
