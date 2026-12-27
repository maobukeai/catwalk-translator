pub use crate::models::{
    AppSettings, BoundingBox, CaptureSession, CaptureSessionBlock, ColorSample, HistoryItem,
    LlmConfig, MultiEngineTranslation, OcrResult, OnlineEngines, OverlayBlock, OverlayResult,
    PhysicalRect, PresetDicts, TextBlock, TextQueryResponse, TranslationResult,
    UniversalTranslationRequest, UniversalTranslationResponse, WordDetail,
};
use std::sync::Mutex;
use tauri::{Emitter, Manager, State};


// 命令按领域拆分到子模块,统一从这里 re-export,lib.rs 注册表无需感知拆分
pub use crate::commands_capture::*;
pub use crate::commands_chat::*;
pub use crate::commands_history::*;
#[tauri::command]
pub async fn cmd_universal_translate(
    state: State<'_, AppState>,
    mut req: UniversalTranslationRequest,
) -> Result<UniversalTranslationResponse, String> {
    // 自动使用后端已加载的 settings 兜底补齐前端可能未传递或未准备好的凭据与配置
    if let Ok(st) = state.settings.lock() {
        if req.baidu_app_id.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.baidu_app_id = st.baidu_app_id.clone();
        }
        if req.baidu_secret.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.baidu_secret = st.baidu_secret.clone();
        }
        if req.baidu_llm_api_key.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.baidu_llm_api_key = st.baidu_llm_api_key.clone();
        }
        if req.deepl_api_key.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.deepl_api_key = st.deepl_api_key.clone();
        }
        if req.deepl_custom_url.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.deepl_custom_url = st.deepl_custom_url.clone();
        }
        if req.volcengine_access_key.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.volcengine_access_key = st.volcengine_access_key.clone();
        }
        if req.volcengine_secret_key.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.volcengine_secret_key = st.volcengine_secret_key.clone();
        }
        if req.yandex_api_key.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.yandex_api_key = st.yandex_api_key.clone();
        }
        if req.yandex_folder_id.as_deref().map_or(true, |s| s.trim().is_empty()) {
            req.yandex_folder_id = st.yandex_folder_id.clone();
        }
        if req.llm_config.is_none() {
            req.llm_config = st.llm_config.clone();
        }
        if req.llm_configs.is_none() {
            req.llm_configs = Some(st.llm_configs.clone());
        }
        if req.online_engines.is_none() {
            req.online_engines = st.online_engines.clone();
        }
        if req.preset_dicts.is_none() {
            req.preset_dicts = Some(st.preset_dicts.clone());
        }
    }
    let glossary = get_active_glossary_pairs(&state);
    crate::translator::execute_universal_translate(req, &glossary).await
}


use std::fs;
use std::path::PathBuf;

pub fn get_app_config_dir(app_handle: &tauri::AppHandle) -> PathBuf {
    use tauri::Manager;
    if let Ok(dir) = app_handle.path().app_config_dir() {
        let _ = fs::create_dir_all(&dir);
        return dir;
    }
    let fallback = std::env::temp_dir().join("cg_translator_config");
    let _ = fs::create_dir_all(&fallback);
    fallback
}

/// 把前端 canvas 生成的 PNG dataURL 保存到 图片库/猫步翻译/exports/（译文导出图片）。
#[tauri::command]
pub async fn cmd_save_export_png(
    app_handle: tauri::AppHandle,
    data_url: String,
    suggested_name: String,
) -> Result<String, String> {
    use base64::Engine as _;
    let b64 = data_url
        .strip_prefix("data:image/png;base64,")
        .ok_or("仅支持 PNG dataURL")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("PNG 解码失败: {}", e))?;
    if bytes.len() < 100 {
        return Err("导出内容为空".to_string());
    }
    let dir = pictures_export_dir(&app_handle);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败: {}", e))?;
    let safe = suggested_name
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect::<String>();
    let name = if safe.is_empty() {
        format!("export_{}.png", crate::backup::backup_timestamp_string())
    } else {
        format!("{}_{}.png", safe, crate::backup::backup_timestamp_string())
    };
    let path = dir.join(name);
    std::fs::write(&path, bytes).map_err(|e| format!("写入 PNG 失败: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

fn pictures_export_dir(app_handle: &tauri::AppHandle) -> std::path::PathBuf {
    use tauri::Manager;
    app_handle
        .path()
        .picture_dir()
        .map(|d| d.join("猫步翻译").join("exports"))
        .unwrap_or_else(|_| std::env::temp_dir().join("maobu_exports"))
}

pub fn save_settings_file(app_handle: &tauri::AppHandle, settings: &AppSettings) -> Result<(), String> {
    let path = get_app_config_dir(app_handle).join("settings.json");
    crate::persistence::write_json(&path, settings)
}

pub fn load_settings_file(app_handle: &tauri::AppHandle) -> AppSettings {
    let path = get_app_config_dir(app_handle).join("settings.json");
    if path.exists() {
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(settings) = serde_json::from_str::<AppSettings>(&content) {
                return settings;
            }
        }
    }
    let default_s = AppSettings::default();
    // Do not overwrite an unreadable/corrupt configuration with defaults.
    if !path.exists() {
        if let Err(e) = save_settings_file(app_handle, &default_s) {
            eprintln!("[settings] {e}");
        }
    }
    default_s
}

pub fn save_history_file(app_handle: &tauri::AppHandle, history: &[HistoryItem]) -> Result<(), String> {
    let path = get_app_config_dir(app_handle).join("history.json");
    crate::persistence::write_json(&path, history)
}

pub fn load_history_file(app_handle: &tauri::AppHandle) -> Vec<HistoryItem> {
    load_history_from_dir(&get_app_config_dir(app_handle))
}

fn load_history_from_dir(config_dir: &std::path::Path) -> Vec<HistoryItem> {
    let path = config_dir.join("history.json");
    if path.exists() {
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(hist) = serde_json::from_str::<Vec<HistoryItem>>(&content) {
                return hist;
            }
        }
    }
    vec![]
}

pub fn save_capture_sessions_file(app_handle: &tauri::AppHandle, sessions: &[CaptureSession]) -> Result<(), String> {
    let path = get_app_config_dir(app_handle).join("capture_sessions.json");
    crate::persistence::write_json(&path, sessions)
}

fn load_capture_sessions_from_dir(config_dir: &std::path::Path) -> Vec<CaptureSession> {
    let path = config_dir.join("capture_sessions.json");
    if path.exists() {
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(s) = serde_json::from_str::<Vec<CaptureSession>>(&content) {
                return s;
            }
        }
    }
    vec![]
}

pub struct AppState {
    pub settings: Mutex<AppSettings>,
    pub history: Mutex<Vec<HistoryItem>>,
    pub capture_sessions: Mutex<Vec<CaptureSession>>,
    pub glossary_store: crate::glossary::GlossaryStore,
    config_dir: std::path::PathBuf,
    history_loaded: std::sync::atomic::AtomicBool,
    sessions_loaded: std::sync::atomic::AtomicBool,
}

impl AppState {
    pub fn load_from_disk(app_handle: &tauri::AppHandle) -> Self {
        let settings = load_settings_file(app_handle);
        let config_dir = get_app_config_dir(app_handle);
        let glossary_store = crate::glossary::GlossaryStore::new(&config_dir);

        // 自动兼容迁移历史 custom_dict_items
        if !config_dir.join("custom_glossary.json").exists() && !settings.custom_dict_items.is_empty() {
            let migrated: Vec<crate::glossary::UserGlossaryEntry> = settings
                .custom_dict_items
                .iter()
                .enumerate()
                .map(|(idx, c)| crate::glossary::UserGlossaryEntry {
                    id: if c.id.is_empty() { format!("term-legacy-{}", idx + 1) } else { c.id.clone() },
                    source: c.original.clone(),
                    target: c.translated.clone(),
                    category: if c.category.is_empty() { "通用".to_string() } else { c.category.clone() },
                    note: c.note.clone(),
                    created_at: 0,
                })
                .collect();
            let _ = glossary_store.import_entries(migrated, "merge");
        }

        // history.json 与 capture_sessions.json 采用首次访问按需懒加载，
        // 避免静默启动到托盘时白白解析 1MB+ 历史记录并长期占用堆内存。
        Self {
            settings: Mutex::new(settings),
            history: Mutex::new(Vec::new()),
            capture_sessions: Mutex::new(Vec::new()),
            glossary_store,
            config_dir,
            history_loaded: std::sync::atomic::AtomicBool::new(false),
            sessions_loaded: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub fn lock_history(&self) -> Result<std::sync::MutexGuard<'_, Vec<HistoryItem>>, String> {
        let mut guard = self
            .history
            .lock()
            .map_err(|e| format!("Failed to lock history: {}", e))?;
        if !self.history_loaded.load(std::sync::atomic::Ordering::Acquire) {
            *guard = load_history_from_dir(&self.config_dir);
            self.history_loaded
                .store(true, std::sync::atomic::Ordering::Release);
        }
        Ok(guard)
    }

    pub fn lock_capture_sessions(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, Vec<CaptureSession>>, String> {
        let mut guard = self
            .capture_sessions
            .lock()
            .map_err(|e| format!("Failed to lock capture sessions: {}", e))?;
        if !self.sessions_loaded.load(std::sync::atomic::Ordering::Acquire) {
            *guard = load_capture_sessions_from_dir(&self.config_dir);
            self.sessions_loaded
                .store(true, std::sync::atomic::Ordering::Release);
        }
        Ok(guard)
    }
}

impl Default for AppState {
    fn default() -> Self {
        let fallback_dir = std::env::temp_dir().join("cg_translator_config");
        Self {
            settings: Mutex::new(AppSettings::default()),
            history: Mutex::new(vec![]),
            capture_sessions: Mutex::new(vec![]),
            glossary_store: crate::glossary::GlossaryStore::new(&fallback_dir),
            config_dir: fallback_dir,
            history_loaded: std::sync::atomic::AtomicBool::new(true),
            sessions_loaded: std::sync::atomic::AtomicBool::new(true),
        }
    }
}

pub fn get_active_glossary_pairs(state: &AppState) -> Vec<(String, String)> {
    let mut pairs = state.glossary_store.get_pairs();
    if let Ok(s) = state.settings.lock() {
        if !s.custom_dict_items.is_empty() {
            let mut sources: std::collections::HashSet<_> =
                pairs.iter().map(|(src, _)| src.to_ascii_lowercase()).collect();
            for pair in crate::translator::glossary_from_settings(&s.custom_dict_items) {
                if sources.insert(pair.0.to_ascii_lowercase()) {
                    pairs.push(pair);
                }
            }
        }
    }
    pairs
}



pub fn phrase_options_from_state(state: &AppState) -> crate::translator::PhraseTranslationOptions {
    state
        .settings
        .lock()
        .ok()
        .map(|st| crate::translator::PhraseTranslationOptions {
            online_engines: st.online_engines.clone(),
            preset_dicts: Some(st.preset_dicts.clone()),
            translation_tiers: (!st.translation_tiers.is_empty()).then(|| st.translation_tiers.clone()),
        })
        .unwrap_or_default()
}

#[tauri::command]
pub async fn cmd_translate_phrases(
    state: State<'_, AppState>,
    phrases: Vec<String>,
    preset: String,
    llm_config: Option<LlmConfig>,
) -> Result<Vec<TranslationResult>, String> {
    if phrases.is_empty() {
        return Ok(vec![]);
    }

    let pipeline = crate::translator::shared_pipeline();
    let glossary = get_active_glossary_pairs(&state);
    let options = phrase_options_from_state(&state);

    let results = pipeline
        .translate_phrases_styled_with_options(
            &phrases,
            &preset,
            llm_config.as_ref(),
            None,
            &glossary,
            None,
            &options,
        )
        .await;
    Ok(results)
}

/// Style-aware variant used by the capture overlay: same pipeline as
/// `cmd_translate_phrases` but forwards the user's translation style
/// ("literal" | "free" | "terminology") into LLM prompts.
#[tauri::command]
pub async fn cmd_translate_phrases_styled(
    state: State<'_, AppState>,
    phrases: Vec<String>,
    preset: String,
    llm_config: Option<LlmConfig>,
    style: Option<String>,
    target_lang: Option<String>,
) -> Result<Vec<TranslationResult>, String> {
    if phrases.is_empty() {
        return Ok(vec![]);
    }

    let pipeline = crate::translator::shared_pipeline();
    let glossary = get_active_glossary_pairs(&state);
    let options = phrase_options_from_state(&state);

    let results = pipeline
        .translate_phrases_styled_with_options(
            &phrases,
            &preset,
            llm_config.as_ref(),
            style.as_deref(),
            &glossary,
            target_lang.as_deref(),
            &options,
        )
        .await;
    Ok(results)
}

/// 专属大模型批量精翻接口（供截图翻译渐进增强快慢双流使用）
#[tauri::command]
pub async fn cmd_llm_batch_refine(
    state: State<'_, AppState>,
    phrases: Vec<String>,
    config: LlmConfig,
    style: Option<String>,
    target_lang: Option<String>,
) -> Result<std::collections::HashMap<String, String>, String> {
    if phrases.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let pipeline = crate::translator::shared_pipeline();
    let glossary = get_active_glossary_pairs(&state);

    let raw_map = pipeline
        .translate_via_llm_with_style(
            &phrases,
            &config,
            style.as_deref(),
            &glossary,
            target_lang.as_deref(),
        )
        .await?;

    // 关键对齐：针对 LLM 经常去除前缀序号(1./•)、改动冒号分号或转义路径，
    // 以原始输入短语为基准自动对齐注入，确保前端能 100% 命中键值。
    let mut aligned_map = raw_map.clone();
    for p in &phrases {
        let trimmed = p.trim();
        if !aligned_map.contains_key(trimmed) {
            if let Some(matched_trans) = crate::translator::match_from_translation_map(trimmed, &raw_map) {
                aligned_map.insert(trimmed.to_string(), matched_trans);
            }
        }
    }

    Ok(aligned_map)
}


/// Decide whether native DWM Acrylic should be ON for the main window.
/// The user's frosted-glass toggle is the single source of truth — any theme
/// can be glassy; theme only picks the color palette.
pub fn glass_enabled_for_settings(settings: &AppSettings) -> bool {
    match &settings.appearance {
        Some(ap) => ap.enable_blur && ap.blur_amount > 0,
        None => true,
    }
}

/// Decide whether the active theme is a dark theme.
pub fn is_dark_for_settings(settings: &AppSettings) -> bool {
    let theme_str = settings
        .appearance
        .as_ref()
        .map(|a| a.theme.as_str())
        .unwrap_or(settings.theme.as_str());
    !matches!(theme_str, "light" | "fluent-light")
}

/// Toggle native Windows DWM Acrylic blur on the main window at runtime.
#[tauri::command]
pub async fn cmd_set_window_blur(
    window: tauri::WebviewWindow,
    enable: Option<bool>,
    is_dark: Option<bool>,
) -> Result<(), String> {
    let enable = enable.unwrap_or(true);
    let is_dark = is_dark.unwrap_or(true);
    #[cfg(target_os = "windows")]
    crate::set_windows_dwm_blur(&window, enable, is_dark);
    Ok(())
}

/// 设置生效后的运行时副作用：重注册全局快捷键、同步 DWM 模糊、启停剪贴板监听。
/// cmd_save_settings 与备份恢复管线共用。
pub fn apply_settings_side_effects(
    app_handle: &tauri::AppHandle,
    window: Option<&tauri::WebviewWindow>,
    settings: &AppSettings,
    previous: &AppSettings,
) {
    fn shortcuts(settings: &AppSettings) -> [(Option<&str>, bool); 5] {
        [
            (Some(&settings.hotkey), settings.capture_hotkey_enabled.unwrap_or(true)),
            (settings.spotlight_hotkey.as_deref(), settings.spotlight_hotkey_enabled.unwrap_or(false)),
            (settings.clipboard_hotkey.as_deref(), settings.clipboard_hotkey_enabled.unwrap_or(false)),
            (settings.toggle_window_hotkey.as_deref(), settings.toggle_window_hotkey_enabled.unwrap_or(false)),
            (settings.quick_window_hotkey.as_deref(), settings.quick_window_hotkey_enabled.unwrap_or(false)),
        ]
    }
    if shortcuts(settings) != shortcuts(previous) {
        if let Err(err) = crate::register_all_user_shortcuts(app_handle, settings) {
            eprintln!(">>> Warning when registering global shortcuts: {}", err);
        }
    }

    // Sync native DWM Acrylic with the freshly saved appearance settings
    if let Some(win) = window {
        #[cfg(target_os = "windows")]
        crate::set_windows_dwm_blur(
            win,
            glass_enabled_for_settings(settings),
            is_dark_for_settings(settings),
        );
    }

    // Passive clipboard watch follows the saved setting (default off)
    if settings.clipboard_watch_enabled.unwrap_or(false) {
        crate::clipboard_watch::start_clipboard_watch(app_handle.clone());
    } else {
        crate::clipboard_watch::stop_clipboard_watch();
    }

    // 无感查词(划词即弹窗 / 悬停取词):任一开启则启动监控线程
    if settings.selection_lookup_enabled.unwrap_or(false)
        || settings.hover_lookup_enabled.unwrap_or(false)
    {
        crate::lookup_monitor::start_lookup_monitor(app_handle.clone());
    } else {
        crate::lookup_monitor::stop_lookup_monitor();
    }

    // 应用网络配置（三态代理模式 system/direct/manual + 国内直连分流 + 重试预设）
    crate::translator::set_network_config_from_settings(settings);

    // 实时热同步在线翻译凭据（百度/DeepL/火山/Yandex）至底层全局管线
    let creds = crate::translator::OnlineCredentials {
        baidu_app_id: settings.baidu_app_id.clone(),
        baidu_secret: settings.baidu_secret.clone(),
        baidu_llm_api_key: settings.baidu_llm_api_key.clone(),
        deepl_api_key: settings.deepl_api_key.clone(),
        deepl_custom_url: settings.deepl_custom_url.clone(),
        volcengine_access_key: settings.volcengine_access_key.clone(),
        volcengine_secret_key: settings.volcengine_secret_key.clone(),
        yandex_api_key: settings.yandex_api_key.clone(),
        yandex_folder_id: settings.yandex_folder_id.clone(),
    };
    crate::translator::set_online_credentials(creds);

    // 主窗口置顶跟随设置
    if let Some(win) = window {
        let _ = win.set_always_on_top(settings.always_on_top.unwrap_or(false));
    }
}

#[tauri::command]
pub async fn cmd_save_settings(
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<(), String> {
    eprintln!(
        ">>> cmd_save_settings CALLED! hotkey = '{}', appearance = {:?}",
        settings.hotkey, settings.appearance
    );

    let mut lock = state
        .settings
        .lock()
        .map_err(|e| format!("Failed to lock settings: {}", e))?;

    save_settings_file(&app_handle, &settings)?;
    let previous = std::mem::replace(&mut *lock, settings.clone());
    drop(lock);
    let main_window = app_handle.get_webview_window("main");
    apply_settings_side_effects(&app_handle, main_window.as_ref(), &settings, &previous);
    let _ = app_handle.emit("settings-updated", window.label());

    eprintln!(">>> Settings saved successfully to disk and credentials synced.");
    Ok(())
}

#[tauri::command]
pub async fn cmd_get_settings(state: State<'_, AppState>) -> Result<AppSettings, String> {
    let lock = state
        .settings
        .lock()
        .map_err(|e| format!("Failed to lock settings: {}", e))?;
    Ok(lock.clone())
}

#[tauri::command]
pub async fn cmd_query_text(
    state: State<'_, AppState>,
    app_handle: tauri::AppHandle,
    text: String,
    preset: String,
    llm_config: Option<LlmConfig>,
) -> Result<TextQueryResponse, String> {
    if text.trim().is_empty() {
        return Ok(TextQueryResponse {
            original: text,
            word_detail: None,
            results: vec![],
        });
    }

    let pipeline = crate::translator::shared_pipeline();
    let glossary = get_active_glossary_pairs(&state);

    let mut res = pipeline
        .query_text_detail_with_options(&text, &preset, llm_config.as_ref(), &glossary, &phrase_options_from_state(&state))
        .await;

    // 通用离线词典（ECDICT）增强：CG 词库未命中且是单词/短语时注入离线结果，
    // 并用真实音标与中文释义补全词卡。已安装词典前查普通单词完全离线秒出。
    let cg_dict_hit = res
        .results
        .iter()
        .any(|r| r.engine_name.contains("离线词库") || r.engine_name.contains("通用离线词典 ("));
    if !cg_dict_hit {
        if let Some(hit) = crate::general_dict::lookup(&app_handle, text.trim()) {
            if !hit.definitions.is_empty() {
                let translated = hit.definitions.join("；");
                res.results.insert(
                    0,
                    MultiEngineTranslation {
                        engine_name: "通用离线词典 (ECDICT)".to_string(),
                        translated: translated.clone(),
                        source_tier: "Offline ECDICT".to_string(),
                    },
                );
                if let Some(wd) = res.word_detail.as_mut() {
                    if !hit.phonetic.is_empty() {
                        wd.phonetic_us = format!("/ {} /", hit.phonetic);
                        wd.phonetic_uk = format!("/ {} /", hit.phonetic);
                    }
                    wd.definition = translated;
                    wd.cg_domain_note = "通用离线词典 (ECDICT · 离线可用)".to_string();
                }
            }
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn cmd_offline_install() -> Result<crate::models::OfflineModelStatus, String> {
    crate::offline::install_offline()
}

#[tauri::command]
pub async fn cmd_offline_uninstall() -> Result<crate::models::OfflineModelStatus, String> {
    crate::offline::uninstall_offline()
}

#[tauri::command]
pub async fn cmd_offline_status() -> Result<crate::models::OfflineModelStatus, String> {
    Ok(crate::offline::status())
}


/// Report the runtime status of the RapidOCR daemon (idle / warming / ready / failed).
#[tauri::command]
pub async fn cmd_ocr_engine_status() -> Result<crate::models::OcrEngineStatus, String> {
    Ok(crate::ocr::runtime_status())
}


pub struct TestReportFormatter;

impl TestReportFormatter {
    pub fn format_summary(settings: &AppSettings) -> String {
        format!(
            "Theme: {}, Preset: {}, Hotkey: {}",
            settings.theme, settings.default_preset, settings.hotkey
        )
    }
}

pub struct EnvironmentChecker;

impl EnvironmentChecker {
    pub fn check_runtime_environment(settings: &AppSettings) -> bool {
        !settings.translation_tiers.is_empty()
    }
}


#[tauri::command]
pub fn cmd_exit_app(app: tauri::AppHandle) {
    crate::request_app_exit(&app);
}

#[tauri::command]
pub fn cmd_hide_main_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if !crate::commands::is_overlay_active() {
            crate::window_state::save_main_window_geometry(&app, &win);
        }
        crate::commands::set_was_main_window_visible(false);
        let _ = win.hide();
        crate::webview_power::schedule_window_suspend(&win, 800);
    }
}

#[tauri::command]
pub async fn cmd_show_main_window(app: tauri::AppHandle) {
    let _ = crate::ensure_main_window_async(&app, true).await;
}

#[tauri::command]
pub async fn cmd_fetch_tts_audio(
    text: String,
    lang: Option<String>,
    rate: Option<f32>,
) -> Result<String, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("Empty text".to_string());
    }

    let raw_lang = lang.unwrap_or_else(|| "en-US".to_string()).to_lowercase();
    let baidu_lang = if raw_lang.starts_with("zh") {
        "zh"
    } else if raw_lang.starts_with("ja") || raw_lang.starts_with("jp") {
        "jp"
    } else if raw_lang.starts_with("ko") {
        "kor"
    } else if raw_lang.starts_with("fr") {
        "fra"
    } else if raw_lang.starts_with("de") {
        "de"
    } else if raw_lang.starts_with("ru") {
        "ru"
    } else if raw_lang.starts_with("es") {
        "spa"
    } else {
        "en"
    };

    let spd = match rate {
        Some(r) if r <= 0.7 => "3",
        Some(r) if r >= 1.5 => "7",
        Some(r) if r >= 1.2 => "6",
        _ => "5",
    };

    let client = crate::translator::shared_pipeline().client();

    let encoded_text = crate::translator::urlencoding_encode(trimmed);

    // 优先 1：官方高保真真人发音通道 (毫秒级直连，播音级自然人声)
    let url = format!(
        "https://fanyi.baidu.com/gettts?lan={}&text={}&spd={}&source=web",
        baidu_lang,
        encoded_text,
        spd
    );

    let resp = crate::translator::send_request_with_retry(|| {
        client
            .get(&url)
            .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
            .header("Referer", "https://fanyi.baidu.com/")
    })
    .await;

    if let Ok(r) = resp {
        if r.status().is_success() {
            if let Ok(bytes) = r.bytes().await {
                if bytes.len() > 100 {
                    use base64::Engine;
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                    return Ok(format!("data:audio/mp3;base64,{}", b64));
                }
            }
        }
    }

    // 优先 2：如果是英语，回退到有道词典高保真真人原声
    if baidu_lang == "en" {
        let yd_url = format!(
            "https://dict.youdao.com/dictvoice?audio={}&type=2",
            encoded_text
        );
        if let Ok(r) = crate::translator::send_request_with_retry(|| {
            client
                .get(&yd_url)
                .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        })
        .await
        {
            if r.status().is_success() {
                if let Ok(bytes) = r.bytes().await {
                    if bytes.len() > 100 {
                        use base64::Engine;
                        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                        return Ok(format!("data:audio/mp3;base64,{}", b64));
                    }
                }
            }
        }
    }

    Err("TTS service unavailable".to_string())
}

// ─── Anki 互通 Commands ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn cmd_anki_check_connection(
    state: State<'_, AppState>,
    endpoint: Option<String>,
) -> Result<crate::anki::AnkiCheckResult, String> {
    let ep = endpoint
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            state.settings.lock().ok().and_then(|s| {
                s.anki_settings
                    .as_ref()
                    .and_then(|a| a.endpoint.clone())
                    .filter(|e| !e.trim().is_empty())
            })
        })
        .unwrap_or_else(crate::anki::default_anki_endpoint);

    Ok(crate::anki::check_anki_status(&ep).await)
}

#[tauri::command]
pub async fn cmd_anki_sync_notes(
    state: State<'_, AppState>,
    notes: Vec<crate::anki::AnkiNotePayload>,
    deck_name: Option<String>,
    endpoint: Option<String>,
) -> Result<crate::anki::AnkiSyncResult, String> {
    let ep = endpoint
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            state.settings.lock().ok().and_then(|s| {
                s.anki_settings
                    .as_ref()
                    .and_then(|a| a.endpoint.clone())
                    .filter(|e| !e.trim().is_empty())
            })
        })
        .unwrap_or_else(crate::anki::default_anki_endpoint);

    let deck = deck_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            state.settings.lock().ok().and_then(|s| {
                s.anki_settings
                    .as_ref()
                    .and_then(|a| a.deck_name.clone())
                    .filter(|d| !d.trim().is_empty())
            })
        })
        .unwrap_or_else(|| "Catwalk".to_string());

    crate::anki::sync_notes_to_anki(&ep, &deck, &notes).await
}

#[tauri::command]
pub fn cmd_anki_export_file(
    notes: Vec<crate::anki::AnkiNotePayload>,
) -> Result<String, String> {
    Ok(crate::anki::format_anki_tsv_export(&notes))
}

// ─── 专业术语库 Commands ────────────────────────────────────────────────────────

#[tauri::command]
pub fn cmd_get_custom_glossary(
    state: State<'_, AppState>,
) -> Result<Vec<crate::glossary::UserGlossaryEntry>, String> {
    Ok(state.glossary_store.get_all())
}

#[tauri::command]
pub fn cmd_import_custom_glossary(
    state: State<'_, AppState>,
    entries: Vec<crate::glossary::UserGlossaryEntry>,
    mode: Option<String>,
) -> Result<crate::glossary::GlossaryImportSummary, String> {
    let m = mode.as_deref().unwrap_or("merge");
    state.glossary_store.import_entries(entries, m)
}

#[tauri::command]
pub fn cmd_parse_glossary_text(
    content: String,
    format: Option<String>,
) -> Result<Vec<crate::glossary::UserGlossaryEntry>, String> {
    let fmt = format.as_deref().unwrap_or("csv");
    if fmt == "txt" {
        Ok(crate::glossary::parse_txt_glossary(&content))
    } else {
        Ok(crate::glossary::parse_csv_or_tsv(&content))
    }
}

#[tauri::command]
pub fn cmd_upsert_custom_glossary_entry(
    state: State<'_, AppState>,
    entry: crate::glossary::UserGlossaryEntry,
) -> Result<(), String> {
    state.glossary_store.upsert_entry(entry)
}

#[tauri::command]
pub fn cmd_delete_custom_glossary_entry(
    state: State<'_, AppState>,
    id: String,
) -> Result<bool, String> {
    state.glossary_store.delete_entry(&id)
}

#[tauri::command]
pub fn cmd_clear_custom_glossary(
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.glossary_store.clear_all()
}

#[tauri::command]
pub fn cmd_export_custom_glossary(
    state: State<'_, AppState>,
) -> Result<String, String> {
    let entries = state.glossary_store.get_all();
    Ok(crate::glossary::export_to_csv(&entries))
}

