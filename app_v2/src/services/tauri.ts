import { invoke } from '@tauri-apps/api/core';
import { APP_VERSION, compareVersions } from '../version';
import { DEFAULT_SETTINGS } from './defaultSettings';
import type {
  AppSettings,
  BoundingBox,
  ColorSample,
  LlmConfig,
  OcrResult,
  PhysicalRect,
  TranslationResult,
  BackupEntry,
  RemoteBackupEntry,
  RestoreSummary,
  UpdateDownloadProgress,
  UpdateCheckResult,
  AppInfo,
  UpdateInfo,
  UpdateAssetInfo,
} from './types';
import { evaluateTranslationQuality } from './smartQualityFilter';
import { isTranslationFailure } from './translationStatus';

export const isTauri = (): boolean => {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
};

const MOCK_STORAGE_KEY = 'cg_translator_settings_v2';

/// Trigger backend-driven screen capture:
/// Rust hides the window, waits 150ms, takes GDI screenshot, stores BMP globally, returns payload
export async function cmdBeginCapture(keepWatchDesktop?: boolean): Promise<import('./types').ScreenCapturePayload> {
  if (isTauri()) {
    return await invoke<import('./types').ScreenCapturePayload>('cmd_begin_capture', keepWatchDesktop ? { keepWatchDesktop } : undefined);
  }
  return {
    dataUrl: '',
    width: window.screen.width || 1920,
    height: window.screen.height || 1080,
    scaleFactor: window.devicePixelRatio || 1.0,
  };
}

export const cmdStartScreenCapture = cmdBeginCapture;

/// Show the window in full-screen overlay mode (called after capture payload arrives)
export async function cmdExitApp(): Promise<void> {
  try {
    const { stopSpeech } = await import('./tts');
    stopSpeech();
  } catch (_) {}
  if (isTauri()) {
    await invoke('cmd_exit_app');
  } else {
    console.log('[Browser Mode] cmdExitApp called');
  }
}

export async function cmdFetchTtsAudio(
  text: string,
  lang?: string,
  rate?: number
): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_fetch_tts_audio', { text, lang, rate });
  }
  throw new Error('TTS IPC only available in native desktop app');
}

export interface PendingMainEvent {
  event: string;
  detail?: string | null;
}

/// 通知 Rust 后端主窗口前端监听器已就绪，并原子拉取冷启动重建期间暂存的事件
export async function cmdMainWebviewReady(): Promise<PendingMainEvent[]> {
  if (isTauri()) {
    try {
      const res = await invoke<PendingMainEvent[]>('cmd_main_webview_ready');
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function cmdHideMainWindow(): Promise<void> {
  try {
    const { stopSpeech } = await import('./tts');
    stopSpeech();
  } catch (_) {}
  if (isTauri()) {
    try {
      await invoke('cmd_hide_main_window');
    } catch {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().hide();
      } catch (err) {
        console.warn('Hide window error:', err);
      }
    }
  } else {
    console.log('[Browser Mode] cmdHideMainWindow called');
  }
}

export async function cmdShowOverlay(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_show_overlay');
  }
}

/// Restore the window to normal main-window size (called when overlay is closed)
export async function cmdCloseOverlay(restoreMain?: boolean): Promise<void> {
  try {
    const { stopSpeech } = await import('./tts');
    stopSpeech();
  } catch (_) {}
  if (isTauri()) {
    await invoke('cmd_close_overlay', { restoreMain: restoreMain ?? null });
  }
}

/// Reset the main window to standard 960x720 default size and center it
export async function cmdResetWindowSize(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_reset_window_size');
  }
}

export async function cmdCaptureAndOcr(
  selection: PhysicalRect,
  scaleFactor?: number,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<OcrResult> {
  if (isTauri()) {
    const args: Record<string, any> = { selection };
    if (scaleFactor !== undefined && scaleFactor !== null) {
      args.scaleFactor = scaleFactor;
    }
    if (overlayWidth) args.overlayWidth = overlayWidth;
    if (overlayHeight) args.overlayHeight = overlayHeight;
    return await invoke<OcrResult>('cmd_capture_and_ocr', args);
  }
  return {
    blocks: [
      {
        text: 'Principled BSDF',
        confidence: 0.98,
        boxRect: { x: selection.x + 10, y: selection.y + 10, width: 120, height: 24 },
      },
      {
        text: 'Roughness',
        confidence: 0.95,
        boxRect: { x: selection.x + 10, y: selection.y + 40, width: 80, height: 20 },
      },
    ],
  };
}

/// Stage-1 fast path (progressive UX): OCR + layout + background sampling only,
/// no translation. The overlay renders these blocks instantly with the original
/// text while stage-2 (`cmdTranslatePhrases`) runs in the background.
export async function cmdRegionOcrLayout(
  selection: import('./types').PhysicalRect,
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number,
  appPreset?: string
): Promise<import('./types').OverlayResult> {
  if (isTauri()) {
    const args: Record<string, any> = {
      selection,
      scaleFactor,
      overlayWidth: overlayWidth ?? null,
      overlayHeight: overlayHeight ?? null,
    };
    if (appPreset) args.appPreset = appPreset;
    return await invoke<import('./types').OverlayResult>('cmd_region_ocr_layout', args);
  }

  // Web Browser Mock Fallback (Demonstration mode)
  const mockBlock: import('./types').OverlayBlock = {
    original: 'Principled BSDF (Selection Test)',
    translated: '',
    sourceTier: 'OCR',
    logicalX: selection.x + 4,
    logicalY: selection.y + 4,
    logicalW: Math.max(selection.width - 8, 160),
    logicalH: Math.max(selection.height - 8, 28),
    bgCss: 'rgba(20, 20, 26, 0.94)',
    fgCss: '#38bdf8',
  };

  return {
    blocks: [mockBlock],
    selectionX: selection.x,
    selectionY: selection.y,
    selectionW: selection.width,
    selectionH: selection.height,
  };
}

/// All-in-one: OCR selection → sample bg colors → translate → return overlay blocks.
/// overlayWidth/overlayHeight are the overlay window's CSS viewport dimensions — the
/// backend derives the exact physical-per-logical scale from BMP÷viewport geometry,
/// immune to mixed-DPI multi-monitor devicePixelRatio mismatches.
export async function cmdRegionOcrTranslate(
  selection: import('./types').PhysicalRect,
  scaleFactor: number,
  preset: string,
  llmConfig?: import('./types').LlmConfig | null,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<import('./types').OverlayResult> {
  if (isTauri()) {
    return await invoke<import('./types').OverlayResult>('cmd_region_ocr_translate', {
      selection,
      scaleFactor,
      preset,
      llmConfig: llmConfig ?? null,
      overlayWidth: overlayWidth ?? null,
      overlayHeight: overlayHeight ?? null,
    });
  }

  // Web Browser Mock Fallback (Demonstration mode)
  const mockBlock: import('./types').OverlayBlock = {
    original: 'Principled BSDF (Selection Test)',
    translated: '原理化 BSDF 材质节点 (划词测试)',
    sourceTier: `Preset (${preset.toUpperCase()})`,
    logicalX: selection.x + 4,
    logicalY: selection.y + 4,
    logicalW: Math.max(selection.width - 8, 160),
    logicalH: Math.max(selection.height - 8, 28),
    bgCss: 'rgba(20, 20, 26, 0.94)',
    fgCss: '#38bdf8',
  };

  return {
    blocks: [mockBlock],
    selectionX: selection.x,
    selectionY: selection.y,
    selectionW: selection.width,
    selectionH: selection.height,
  };
}

export async function cmdTranslatePhrases(
  phrases: string[],
  preset: string,
  llmConfig?: LlmConfig | null
): Promise<TranslationResult[]> {
  if (isTauri()) {
    return await invoke<TranslationResult[]>('cmd_translate_phrases', {
      phrases,
      preset,
      llmConfig: llmConfig || null,
    });
  }
  const dict: Record<string, string> = {
    'Principled BSDF': '原理化 BSDF',
    'Roughness': '粗糙度',
    'Metallic': '金属度',
    'Base Color': '基础颜色',
    'Normal': '法线',
  };
  return phrases.map((p) => ({
    original: p,
    translated: dict[p] || `[Mock Translation] ${p}`,
    sourceTier: dict[p] ? preset : 'Online Fallback',
  }));
}

/// Style-aware phrase batch used by the capture overlay stage-2:
/// forwards the user's translation style into LLM prompts.
export async function cmdTranslatePhrasesStyled(
  phrases: string[],
  preset: string,
  llmConfig?: LlmConfig | null,
  style?: 'literal' | 'free' | 'terminology',
  targetLang?: string | null
): Promise<TranslationResult[]> {
  if (isTauri()) {
    return await invoke<TranslationResult[]>('cmd_translate_phrases_styled', {
      phrases,
      preset,
      llmConfig: llmConfig || null,
      style: style ?? null,
      targetLang: targetLang ?? null,
    });
  }
  return cmdTranslatePhrases(phrases, preset, llmConfig);
}

/// 专属大模型批量异步精翻接口（供截图翻译快慢双流架构渐进增强使用）
export async function cmdLlmBatchRefine(
  phrases: string[],
  config: LlmConfig,
  style?: 'literal' | 'free' | 'terminology',
  targetLang?: string
): Promise<Record<string, string>> {
  if (isTauri()) {
    return await invoke<Record<string, string>>('cmd_llm_batch_refine', {
      phrases,
      config,
      style: style ?? null,
      targetLang: targetLang ?? null,
    });
  }
  return {};
}

/// Double-click smart snap: OCR around a logical click point and return the
/// tight paragraph rect in logical overlay px (or null when no text found).
export async function cmdSnapRegion(
  x: number,
  y: number,
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  if (isTauri()) {
    return await invoke<{ x: number; y: number; width: number; height: number } | null>(
      'cmd_snap_region',
      {
        x,
        y,
        scaleFactor,
        overlayWidth: overlayWidth ?? null,
        overlayHeight: overlayHeight ?? null,
      }
    );
  }
  // Browser fallback: a small deterministic rect around the click
  return { x: Math.max(x - 80, 0), y: Math.max(y - 14, 0), width: 160, height: 28 };
}

/// Crop a small region of the last desktop capture and return it as a base64
/// BMP payload (empty string when unavailable — e.g. browser/demo mode).
/// Powers the selection magnifier lens and the frozen-frame hover lookup.
export async function cmdRegionImage(
  selection: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_region_image', {
      selection,
      scaleFactor,
      overlayWidth: overlayWidth ?? null,
      overlayHeight: overlayHeight ?? null,
    });
  }
  return '';
}

/// Region-watch tick: quietly refresh the live region into the stored BMP
/// (overlay never hides — no flicker) and re-run stage-1 OCR. Errors let the
/// caller fall back to the legacy begin/show refresh path.
export async function cmdWatchTick(
  selection: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number,
  appPreset?: string
): Promise<import('./types').OverlayResult> {
  const args: Record<string, any> = {
    selection,
    scaleFactor,
    overlayWidth: overlayWidth ?? null,
    overlayHeight: overlayHeight ?? null,
  };
  if (appPreset) args.appPreset = appPreset;
  return await invoke<import('./types').OverlayResult>('cmd_watch_tick', args);
}

/// Copy the selected region image to the Windows clipboard (CF_DIB).
export async function cmdCopyRegionImage(
  selection: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<boolean> {
  return await invoke<boolean>('cmd_copy_region_image', {
    selection,
    scaleFactor,
    overlayWidth: overlayWidth ?? null,
    overlayHeight: overlayHeight ?? null,
  });
}

/// Save the selected region image as PNG under Pictures/猫步翻译/, returning
/// the absolute path.
export async function cmdSaveRegionImage(
  selection: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<string> {
  return await invoke<string>('cmd_save_region_image', {
    selection,
    scaleFactor,
    overlayWidth: overlayWidth ?? null,
    overlayHeight: overlayHeight ?? null,
  });
}

/// 将前端离屏合成的 1:1 原位视觉图/SVG 标注图（Base64 PNG）落盘保存到「Pictures/猫步翻译」
export async function cmdSaveComposedImage(base64Data: string): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_save_composed_image', { base64Data });
  }
  return 'C:/Users/demo/Pictures/猫步翻译/截图翻译_composed.png';
}

/// 将前端离屏合成的 1:1 原位视觉图/SVG 标注图（Base64 PNG）直接写入系统剪贴板 (CF_DIB)
export async function cmdCopyComposedImage(base64Data: string): Promise<boolean> {
  if (isTauri()) {
    return await invoke<boolean>('cmd_copy_composed_image', { base64Data });
  }
  return true;
}

/// 获取当前选区的截屏图像（Base64 BMP/PNG 数据）供前端离屏 Canvas 绘制合成
export async function cmdGetRegionImageBase64(
  selection: { x: number; y: number; width: number; height: number },
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_region_image', {
      selection,
      scaleFactor,
      overlayWidth: overlayWidth ?? null,
      overlayHeight: overlayHeight ?? null,
    });
  }
  return '';
}

export interface HoverLine {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/// Frozen-frame hover lookup: OCR the neighborhood of a logical cursor point
/// and return the exact text line under it (null when not over text).
export async function cmdHoverLookup(
  x: number,
  y: number,
  scaleFactor: number,
  overlayWidth?: number,
  overlayHeight?: number
): Promise<HoverLine | null> {
  if (isTauri()) {
    return await invoke<HoverLine | null>('cmd_hover_lookup', {
      x,
      y,
      scaleFactor,
      overlayWidth: overlayWidth ?? null,
      overlayHeight: overlayHeight ?? null,
    });
  }
  // Browser fallback: a deterministic line for demos/tests
  return { text: 'Artificial Intelligence', x: Math.max(x - 80, 0), y: Math.max(y - 14, 0), width: 160, height: 28 };
}

export interface OfflineModelStatus {
  id: string;
  version?: string;
  name: string;
  fileName: string;
  installed: boolean;
  sizeBytes: number;
  approxBytes: number;
}

/// Installed state + sizes of local PP-OCRv6 Tiny / Small / Medium OCR models.
export async function cmdOfflineModelsStatus(): Promise<OfflineModelStatus[]> {
  if (isTauri()) {
    return await invoke<OfflineModelStatus[]>('cmd_offline_models_status');
  }
  return [
    { id: 'ppocrv6-det', version: 'v6', name: 'PP-OCRv6 文本检测 (Small)', fileName: 'ch_PP-OCRv6_det_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 9_929_594 },
    { id: 'ppocrv6-rec', version: 'v6', name: 'PP-OCRv6 文本识别 (Small)', fileName: 'ch_PP-OCRv6_rec_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 21_234_383 },
    { id: 'ppocrv6-cls', version: 'v6', name: 'PP-OCR 方向分类 (180°)', fileName: 'ch_ppocr_mobile_v2.0_cls_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 1_400_000 },
    { id: 'ppocrv6t-det', version: 'v6t', name: 'PP-OCRv6 文本检测 (Tiny)', fileName: 'ch_PP-OCRv6_tiny_det_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 1_829_618 },
    { id: 'ppocrv6t-rec', version: 'v6t', name: 'PP-OCRv6 文本识别 (Tiny)', fileName: 'ch_PP-OCRv6_tiny_rec_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 4_489_813 },
    { id: 'ppocrv6t-cls', version: 'v6t', name: 'PP-OCR 方向分类 (180°)', fileName: 'ch_ppocr_mobile_v2.0_cls_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 1_400_000 },
    { id: 'ppocrv6m-det', version: 'v6m', name: 'PP-OCRv6 文本检测 (Medium)', fileName: 'ch_PP-OCRv6_medium_det_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 62_119_454 },
    { id: 'ppocrv6m-rec', version: 'v6m', name: 'PP-OCRv6 文本识别 (Medium)', fileName: 'ch_PP-OCRv6_medium_rec_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 76_629_984 },
    { id: 'ppocrv6m-cls', version: 'v6m', name: 'PP-OCR 方向分类 (180°)', fileName: 'ch_ppocr_mobile_v2.0_cls_infer.onnx', installed: false, sizeBytes: 0, approxBytes: 1_400_000 },
  ];
}

/// Get current active ONNX OCR engine version ("v6" | "v6t" | "v6m").
export async function cmdGetActiveOcrVersion(): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_get_active_ocr_version');
  }
  return 'v6t';
}

/// Hot-switch active ONNX OCR model version.
export async function cmdSwitchOcrVersion(version: string): Promise<boolean> {
  if (isTauri()) {
    return await invoke<boolean>('cmd_switch_ocr_version', { version });
  }
  return true;
}

/** Stream-download one OCR model (progress via `model-download-progress` events). */
export async function cmdDownloadOfflineModel(id: string): Promise<boolean> {
  return await invoke<boolean>('cmd_download_offline_model', { id });
}

/** Delete a downloaded OCR model file from the app-data directory (Windows file locks released first). */
export async function cmdDeleteOfflineModel(id: string): Promise<boolean> {
  return await invoke<boolean>('cmd_delete_offline_model', { id });
}

/// ─── Capture session replay storage ─────────────────────────────────────────
const MOCK_SESSIONS_KEY = 'cg_translator_capture_sessions_v1';

export async function cmdSaveCaptureSession(
  session: import('./types').CaptureSession
): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_save_capture_session', { session });
    return;
  }
  const current = await cmdGetCaptureSessions();
  const updated = [session, ...current.filter((s) => s.id !== session.id)].slice(0, 50);
  localStorage.setItem(MOCK_SESSIONS_KEY, JSON.stringify(updated));
}

export async function cmdGetCaptureSessions(): Promise<import('./types').CaptureSession[]> {
  if (isTauri()) {
    return await invoke<import('./types').CaptureSession[]>('cmd_get_capture_sessions');
  }
  const cached = localStorage.getItem(MOCK_SESSIONS_KEY);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // corrupted cache — fall through to empty
    }
  }
  return [];
}

export async function cmdClearCaptureSessions(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_clear_capture_sessions');
    return;
  }
  localStorage.removeItem(MOCK_SESSIONS_KEY);
}

export async function cmdSampleColors(
  imageCrop: Uint8Array | number[],
  boxes: BoundingBox[]
): Promise<ColorSample[]> {
  if (isTauri()) {
    const bytesArray = Array.isArray(imageCrop) ? imageCrop : Array.from(imageCrop);
    return await invoke<ColorSample[]>('cmd_sample_colors', {
      imageCrop: bytesArray,
      boxes,
    });
  }
  return boxes.map((box) => ({
    boxRect: box,
    backgroundRgb: [30, 30, 35],
    textColor: '#FFFFFF',
  }));
}

/// Toggle native Windows DWM Acrylic blur on the main window at runtime.
export async function cmdSetWindowBlur(enable: boolean, isDark?: boolean): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_set_window_blur', { enable, isDark: isDark ?? true });
  }
}

export async function cmdSaveSettings(settings: AppSettings): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_save_settings', { settings });
    return;
  }
  localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(settings));
}

export async function cmdGetSettings(): Promise<AppSettings> {
  if (isTauri()) {
    return await invoke<AppSettings>('cmd_get_settings');
  }
  const cached = localStorage.getItem(MOCK_STORAGE_KEY);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch {
      // Fallback if corrupted
    }
  }
  return DEFAULT_SETTINGS;
}

export interface OfflineEngineStatus {
  installed: boolean;
  modelId: string;
  modelName: string;
  version: string;
  dictEntries: number;
  storageBytes: number;
  engineKind: string;
  path: string;
}

const MOCK_OFFLINE_KEY = 'mock-offline-engine';

function mockOfflineStatus(): OfflineEngineStatus {
  const installed = localStorage.getItem(MOCK_OFFLINE_KEY) === 'installed';
  return {
    installed,
    modelId: 'offline-phrase-dict-v1',
    modelName: '离线词条引擎 v1',
    version: installed ? '1.0.0' : '',
    dictEntries: installed ? 238 : 0,
    storageBytes: installed ? 18432 : 0,
    engineKind: 'phrase-dict',
    path: '(browser mock)',
  };
}

export async function cmdOfflineStatus(): Promise<OfflineEngineStatus> {
  if (isTauri()) {
    return await invoke<OfflineEngineStatus>('cmd_offline_status');
  }
  return mockOfflineStatus();
}

export async function cmdOfflineInstall(): Promise<OfflineEngineStatus> {
  if (isTauri()) {
    return await invoke<OfflineEngineStatus>('cmd_offline_install');
  }
  localStorage.setItem(MOCK_OFFLINE_KEY, 'installed');
  return mockOfflineStatus();
}

export async function cmdOfflineUninstall(): Promise<OfflineEngineStatus> {
  if (isTauri()) {
    return await invoke<OfflineEngineStatus>('cmd_offline_uninstall');
  }
  localStorage.removeItem(MOCK_OFFLINE_KEY);
  return mockOfflineStatus();
}

export interface ImageTranslateBlock {
  original: string;
  translated: string;
  sourceTier: string;
  confidence: number;
  x: number;
  y: number;
  width: number;
  height: number;
  bgCss: string;
  fgCss: string;
  patchPng?: string;
  patchX?: number;
  patchY?: number;
  patchW?: number;
  patchH?: number;
}

export interface ImageTranslateResponse {
  imageWidth: number;
  imageHeight: number;
  blocks: ImageTranslateBlock[];
}

/// Translate a pasted/dropped image via the local OCR + multi-tier pipeline.
export async function cmdImageOcrTranslate(
  imageBase64: string,
  preset: string,
  llmConfig: import('./types').LlmConfig | null,
  targetLang?: string
): Promise<ImageTranslateResponse> {
  if (isTauri()) {
    return await invoke<ImageTranslateResponse>('cmd_image_ocr_translate', {
      imageBase64,
      preset,
      llmConfig: llmConfig ?? null,
      targetLang: targetLang ?? null,
    });
  }
  // Browser/demo fallback: pretend one line of text was recognised.
  return {
    imageWidth: 800,
    imageHeight: 400,
    blocks: [
      {
        original: 'Roughness',
        translated: '粗糙度',
        sourceTier: '浏览器演示',
        confidence: 0.98,
        x: 40,
        y: 60,
        width: 220,
        height: 34,
        bgCss: 'rgb(30,32,38)',
        fgCss: '#ffffff',
      },
    ],
  };
}

export function detectLanguage(text: string): { detected: import('./types').LanguageCode; suggestedTarget: import('./types').LanguageCode } {
  const kanaCount = (text.match(/[\u3040-\u30ff]/g) || []).length;
  const hangulCount = (text.match(/[\uac00-\ud7af]/g) || []).length;
  const hanCount = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
  const latinCount = (text.match(/[A-Za-z\u00c0-\u024f]/g) || []).length;
  const lowerLatinCount = (text.match(/[a-z]/g) || []).length;
  const cyrillicCount = (text.match(/[\u0400-\u04ff]/g) || []).length;
  const totalLetters = Math.max(1, kanaCount + hangulCount + hanCount + latinCount + cyrillicCount);

  if (kanaCount >= 2 || (kanaCount > 0 && kanaCount * 100 >= totalLetters * 15)) {
    return { detected: 'ja', suggestedTarget: 'zh-CN' };
  }
  if (hangulCount >= 2 || (hangulCount > 0 && hangulCount * 100 >= totalLetters * 15)) {
    return { detected: 'ko', suggestedTarget: 'zh-CN' };
  }
  if (cyrillicCount > Math.max(hanCount, latinCount)) {
    return { detected: 'ru', suggestedTarget: 'zh-CN' };
  }
  // 汉字单字信息密度约为拉丁字母 2 倍；同时保留单行缩写词条（如 "AI 与 MCP"）判定为中文
  if (
    hanCount > 0 &&
    (hanCount * 2 >= latinCount || (!text.includes('\n') && latinCount <= 12 && lowerLatinCount <= 4))
  ) {
    return { detected: 'zh-CN', suggestedTarget: 'en' };
  }
  return { detected: 'en', suggestedTarget: 'zh-CN' };
}

export function isValidTranslation(orig: string, candidate: string): boolean {
  const cand = candidate.trim();
  const origTrim = orig.trim();
  if (!cand || !origTrim) {
    return false;
  }

  const origLower = origTrim.toLowerCase();
  const candLower = cand.toLowerCase();

  // 1. URL 投毒/风控跳转拦截：若原文非 URL，但译文包含 URL 协议、域名或已知风控特征（如 linux.do / t.me 等）
  const origHasUrl = origLower.includes('http://') || origLower.includes('https://') || origLower.includes('www.');
  if (!origHasUrl) {
    if (
      candLower.includes('http://') ||
      candLower.includes('https://') ||
      candLower.includes('linux.do') ||
      candLower.includes('t.me/') ||
      candLower.includes('github.com') ||
      candLower.includes('deeplx') ||
      candLower.includes('fanyi.baidu.com') ||
      candLower.includes('bing.com') ||
      (candLower.startsWith('www.') && cand.includes('.'))
    ) {
      return false;
    }
  }

  // 2. HTML 标签 / 网页错误拦截：若原文无 HTML 标记但译文包含 HTML 结构
  const origHasHtml = origLower.includes('<html') || origLower.includes('<!doctype') || origLower.includes('<body');
  if (!origHasHtml) {
    if (
      candLower.includes('<!doctype') ||
      candLower.includes('<html') ||
      candLower.includes('<body') ||
      candLower.includes('<script') ||
      candLower.includes('<head') ||
      candLower.includes('<div') ||
      candLower.includes('</span>') ||
      candLower.includes('</p>')
    ) {
      return false;
    }
  }

  // 3. 常见 JSON 报错格式拦截
  if ((cand.startsWith('{') && cand.endsWith('}')) || (cand.startsWith('[') && cand.endsWith(']'))) {
    if (
      candLower.includes('"code":') ||
      candLower.includes('"error":') ||
      candLower.includes('"message":') ||
      candLower.includes('"msg":')
    ) {
      return false;
    }
  }

  // 4. 常见接口限流/风控/网关错误提示关键词拦截
  const errorKeywords = [
    'too many requests',
    'rate limit',
    'ratelimit',
    'ip has been blocked',
    'ip blocked',
    'frequency limit',
    'unauthorized',
    'access denied',
    'service unavailable',
    'gateway timeout',
    'bad gateway',
    'internal server error',
    'cf-ray',
    'error code:',
    '请求过于频繁',
    '访问过于频繁',
    '频率超限',
    '接口受限',
    '风控拦截',
    '配额不足',
    '429 too many',
    '403 forbidden',
    '502 bad gateway',
    '504 gateway',
  ];
  for (const kw of errorKeywords) {
    if (candLower.includes(kw) && !origLower.includes(kw)) {
      return false;
    }
  }

  return true;
}

export async function fetchGoogleTranslate(
  text: string,
  from: string = 'auto',
  to: string = 'zh-CN'
): Promise<string> {
  const cleanFrom = from === 'auto' ? 'auto' : from.split('-')[0];
  const cleanTo = to === 'zh-CN' ? 'zh-CN' : to === 'zh-TW' ? 'zh-TW' : to.split('-')[0];
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${cleanFrom}&tl=${cleanTo}&dt=t&dt=bd&q=${encodeURIComponent(
    text
  )}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Google API error ${res.status}`);
  const json = await res.json();
  if (Array.isArray(json) && Array.isArray(json[0])) {
    const full = json[0].map((item: any) => item[0]).filter(Boolean).join('');
    if (full && isValidTranslation(text, full)) {
      return full;
    }
  }
  throw new Error('Invalid Google translate response');
}

export async function fetchBingTranslate(
  text: string,
  from: string = 'auto',
  to: string = 'zh-CN'
): Promise<string> {
  const cleanFrom = from === 'auto' ? '' : from.startsWith('zh') ? 'zh-Hans' : from.startsWith('en') ? 'en' : from;
  const cleanTo = to.startsWith('zh') ? 'zh-Hans' : to.startsWith('en') ? 'en' : to;

  // 方案 A：通过 Edge Translation 官方免密 API (极快且稳定)
  try {
    const authRes = await fetch('https://edge.microsoft.com/translate/auth', {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
      },
      signal: AbortSignal.timeout(3500),
    });
    if (authRes.ok) {
      const token = (await authRes.text()).trim();
      if (token) {
        let transUrl = `https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${cleanTo}&includeSentenceLength=true`;
        if (cleanFrom && cleanFrom !== 'auto') {
          transUrl += `&from=${cleanFrom}`;
        }
        const transRes = await fetch(transUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
          },
          body: JSON.stringify([{ Text: text }]),
          signal: AbortSignal.timeout(4000),
        });
        if (transRes.ok) {
          const transJson = await transRes.json();
          const result = transJson?.[0]?.translations?.[0]?.text;
          if (result && typeof result === 'string' && isValidTranslation(text, result)) {
            return result;
          }
        }
      }
    }
  } catch {
    // 降级使用备用安全通道
  }
  throw new Error('Bing translate unavailable');
}

export async function fetchYoudaoTranslate(
  text: string,
  from: string = 'auto',
  to: string = 'zh-CN'
): Promise<string> {
  const cleanTo = to === 'zh-CN' ? 'zh-CHS' : to;
  const cleanFrom = from === 'auto' ? 'auto' : from;
  const url = `https://dict.youdao.com/jsonapi?q=${encodeURIComponent(
    text
  )}&doctype=json&keyfrom=web&model=smart&le=eng`;
  
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
    if (res.ok) {
      const json = await res.json();
      // 提取有道词典释义或翻译
      const trans = json?.web_trans?.['web-translation']?.[0]?.trans?.[0]?.value ||
                    json?.ec?.word?.[0]?.trs?.[0]?.tr?.[0]?.l?.i?.[0] ||
                    json?.fanyi?.tran;
      if (trans && typeof trans === 'string' && isValidTranslation(text, trans)) {
        return trans;
      }
    }
  } catch {
    // fallback
  }

  // 备用有道接口
  const fallbackUrl = `https://aidemo.youdao.com/trans?q=${encodeURIComponent(text)}&from=${cleanFrom}&to=${cleanTo}`;
  const fbRes = await fetch(fallbackUrl, { signal: AbortSignal.timeout(4500) });
  if (fbRes.ok) {
    const fbJson = await fbRes.json();
    if (fbJson?.translation?.[0] && isValidTranslation(text, fbJson.translation[0])) {
      return fbJson.translation[0];
    }
  }
  throw new Error('Youdao translate unavailable');
}

export async function fetchDeepLTranslate(
  text: string,
  from: string = 'auto',
  to: string = 'zh-CN'
): Promise<string> {
  const targetLang = to.startsWith('zh') ? 'ZH' : to.toUpperCase();
  const sourceLang = from === 'auto' ? 'AUTO' : from.startsWith('zh') ? 'ZH' : from.toUpperCase();

  const nodes = [
    'https://api.deeplx.org/translate',
    'https://deepl.aurorain.cn/translate',
    'https://deeplx.mingming.dev/translate',
    'https://deepl.trsoft.top/translate',
    'https://deepl.fun/translate',
  ];

  for (const url of nodes) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          source_lang: sourceLang,
          target_lang: targetLang,
        }),
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const json = await res.json();
        // 强校验 code === 200 (若存在 code 字段，必须为 200)
        const codeOk = json.code === undefined || json.code === 200 || json.code === '200';
        if (codeOk) {
          const candidate = json.data || json.target_text || json.translation || json.translatedText;
          if (candidate && typeof candidate === 'string' && isValidTranslation(text, candidate)) {
            return candidate;
          }
        }
      }
    } catch {
      // try next node
    }
  }

  // 备用 plausibility 云网关通道
  try {
    const cleanFrom = from.startsWith('zh') ? 'zh' : 'auto';
    const cleanTo = to.startsWith('zh') ? 'zh' : 'en';
    const url = `https://translate.plausibility.cloud/translate?sl=${cleanFrom}&tl=${cleanTo}&q=${encodeURIComponent(text)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const json = await res.json();
      const candidate = json.translation || json.translatedText || json.data;
      if (candidate && typeof candidate === 'string' && isValidTranslation(text, candidate)) {
        return candidate;
      }
    }
  } catch {
    // fallback
  }

  throw new Error('DeepL channel temporarily unavailable');
}

export async function fetchMyMemoryTranslate(
  text: string,
  from: string = 'en',
  to: string = 'zh'
): Promise<string> {
  const cleanFrom = from === 'auto' ? 'en' : from.split('-')[0];
  const cleanTo = to === 'zh-CN' || to === 'zh-TW' ? 'zh' : to.split('-')[0];
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
    text
  )}&langpair=${cleanFrom}|${cleanTo}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`MyMemory API error ${res.status}`);
  const json = await res.json();
  const translated = json?.responseData?.translatedText;
  if (translated && typeof translated === 'string' && isValidTranslation(text, translated)) {
    return translated;
  }
  throw new Error('Invalid MyMemory response');
}

export async function fetchBaiduTranslate(
  text: string,
  from: string = 'auto',
  to: string = 'zh-CN'
): Promise<string> {
  const cleanTo = to.startsWith('zh') ? 'zh' : to.startsWith('en') ? 'en' : to.split('-')[0];
  const cleanFrom = from === 'auto' ? 'auto' : from.startsWith('zh') ? 'zh' : from.startsWith('en') ? 'en' : from.split('-')[0];

  // 方案 A: 升级为句子级正式接口 fanyi.baidu.com/transapi
  try {
    const params = new URLSearchParams({
      from: cleanFrom,
      to: cleanTo,
      query: text,
    });
    const res = await fetch('https://fanyi.baidu.com/transapi', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Referer: 'https://fanyi.baidu.com/',
      },
      body: params.toString(),
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json?.data)) {
        const fullDst = json.data
          .map((item: any) => item?.dst)
          .filter(Boolean)
          .join('\n');
        if (fullDst && isValidTranslation(text, fullDst)) {
          return fullDst;
        }
      }
    }
  } catch {
    // fallback to sug
  }

  // 方案 B: 降级回退单词提示接口 fanyi.baidu.com/sug
  try {
    const sugParams = new URLSearchParams({ kw: text });
    const sugRes = await fetch('https://fanyi.baidu.com/sug', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      body: sugParams.toString(),
      signal: AbortSignal.timeout(3000),
    });
    if (sugRes.ok) {
      const json = await sugRes.json();
      if (Array.isArray(json?.data)) {
        for (const item of json.data) {
          if (item?.v && isValidTranslation(text, item.v)) {
            return item.v;
          }
        }
      }
    }
  } catch {
    // fallback
  }

  throw new Error('Baidu translate unavailable');
}

export async function fetchTencentTranslate(
  text: string,
  _from: string = 'auto',
  to: string = 'zh-CN'
): Promise<string> {
  const cleanTo = to === 'zh-CN' ? 'zh' : to.split('-')[0];
  const url = `https://transmart.qq.com/api/imt`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      header: { fn: 'auto_translation' },
      type: 'plain',
      model_category: 'normal',
      text_list: [text],
      source: { lang: 'auto' },
      target: { lang: cleanTo },
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.ok) {
    const json = await res.json();
    const trans = json?.auto_translation?.[0];
    if (trans && typeof trans === 'string' && isValidTranslation(text, trans)) {
      return trans;
    }
  }
  throw new Error('Tencent translate unavailable');
}

export async function fetchLlmTranslate(
  text: string,
  to: string,
  config: LlmConfig,
  style?: 'literal' | 'free' | 'terminology'
): Promise<{ trans: string; tier: string }> {
  const provider = config.provider || 'AI';
  const isLocal = config.endpoint.includes('localhost') || config.endpoint.includes('127.0.0.1');
  if (!config.apiKey && !isLocal) {
    return {
      trans: '[未配置 API Key · 点击前往设置]',
      tier: 'LLM (Config Required)',
    };
  }
  const endpoint = config.endpoint.endsWith('/')
    ? `${config.endpoint}chat/completions`
    : `${config.endpoint}/chat/completions`;

  const styleDirective =
    style === 'literal'
      ? ' Translate literally, staying close to the source wording and structure.'
      : style === 'terminology'
      ? ' Prioritize standard CG/3D industry terminology and keep term translations consistent.'
      : style === 'free'
      ? ' Translate naturally and idiomatically for maximum fluency.'
      : '';
  const prompt = `You are a professional, accurate translator. Translate the following text into ${to}.${styleDirective} Preserve formatting, code, numbers, and technical terms accurately. Return ONLY the translated text without explanations.\n\n${text}`;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model || 'deepseek-chat',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (res.status === 401 || res.status === 403) {
      return {
        trans: '[API Key 无效或已过期 · 点击检查设置]',
        tier: 'LLM (Auth Error)',
      };
    }
    if (res.status === 429 || res.status === 402) {
      return {
        trans: '[API 额度不足或被限流 · 请检查账户配额]',
        tier: 'LLM (Quota Error)',
      };
    }
    if (!res.ok) throw new Error(`LLM API error ${res.status}`);
    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content?.trim() || '';
    if (!content) throw new Error('LLM returned an empty translation');
    return {
      trans: content,
      tier: 'LLM API',
    };
  } catch (err: any) {
    return {
      trans: '[网络连接超时 / 点击重试]',
      tier: 'Online (Retry)',
    };
  }
}

export async function cmdUniversalTranslate(
  req: import('./types').UniversalTranslationRequest
): Promise<import('./types').UniversalTranslationResponse> {
  const trimmed = req.text.trim();
  if (!trimmed) {
    return {
      original: '',
      detectedLang: 'en',
      mainTranslation: '',
      engines: [],
    };
  }

  // 1. 优先调用 Rust 原生后端管道（reqwest 原生并发，完全无浏览器 CORS 跨域限制！）
  if (isTauri()) {
    try {
      const resp = await invoke<import('./types').UniversalTranslationResponse>(
        'cmd_universal_translate',
        { req }
      );
      if (resp && Array.isArray(resp.engines)) {
        return resp;
      }
    } catch (err) {
      console.warn('Rust cmd_universal_translate fallback to frontend:', err);
    }
  }

  // 2. 纯网页开发模式 Fallback
  const { detected, suggestedTarget } = detectLanguage(trimmed);
  const actualSource = req.sourceLang === 'auto' ? detected : req.sourceLang;
  // 显式选择的目标语言原样保留，不做同语种翻转；仅 auto 目标按源语言智能推荐
  const actualTarget = req.targetLang === 'auto' ? suggestedTarget : req.targetLang;

  const engines: import('./types').MultiEngineTranslation[] = [];

  // 1. 本地专业词库匹配（仅在对应词典开关开启时才检索）
  const dicts = req.presetDicts || { blender: true, substance: true, unity: true, unreal: true, maya: true, houdini: true };
  const isAnyDictEnabled = dicts.blender || dicts.substance || dicts.unity;

  if (isAnyDictEnabled && trimmed.split(/\s+/).length <= 6) {
    const cgDict: Record<string, { trans: string; tier: string }> = {
      'Principled BSDF': { trans: '原理化 BSDF 材质节点', tier: '通用基础词典' },
      'Roughness': { trans: '粗糙度', tier: '专业术语词典' },
      'Metallic': { trans: '金属度', tier: '专业术语词典' },
      'Base Color': { trans: '基础颜色 / 漫反射基色', tier: '通用基础词典' },
      'Normal': { trans: '法线', tier: '专业术语词典' },
      'Subsurface Scattering': { trans: '次表面散射 (SSS)', tier: '专业术语词典' },
      'Ambient Occlusion': { trans: '环境光遮蔽 (AO)', tier: '专业术语词典' },
      'Specular': { trans: '高光反射', tier: '专业术语词典' },
      'Emission': { trans: '自发光', tier: '通用基础词典' },
      'Displacement': { trans: '置换贴图', tier: '专业术语词典' },
      'Transmission': { trans: '透射 / 玻璃折射', tier: '专业术语词典' },
      'Viewport Shading': { trans: '视图着色模式', tier: '常用短语词典' },
      'Nanite': { trans: '虚拟化微多边形几何体', tier: '专业术语词典' },
      'Lumen': { trans: '全局动态光照与漫反射反射系统', tier: '专业术语词典' },
    };

    const match = cgDict[trimmed];
    if (match) {
      const isMatchEnabled =
        (match.tier === '通用基础词典' && dicts.blender) ||
        (match.tier === '专业术语词典' && dicts.substance) ||
        (match.tier === '常用短语词典' && dicts.unity);

      if (isMatchEnabled) {
        engines.push({
          engineName: `本地专业词库 (${match.tier})`,
          translated: match.trans,
          sourceTier: 'Preset Dictionary',
        });
      }
    }
  }

  const forced = req.forcedEngine?.toLowerCase().trim();
  const isForced = !!forced && forced !== 'auto';

  // 2. 并行并发调用所有用户已开启的在线翻译引擎
  const online = req.onlineEngines || {
    google: true,
    bing: true,
    youdao: true,
    deepl: false,
    myMemory: false,
    baidu: false,
    tencent: false,
  };

  const tasks: Promise<{ name: string; trans: string; tier: string }>[] = [];

  // Google
  if ((forced && (forced.includes('google') || forced.includes('谷歌'))) || (!isForced && online.google !== false)) {
    tasks.push(
      fetchGoogleTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: 'Google 翻译 (官方通道)', trans: res, tier: 'Online Fallback' }))
        .catch(() => ({ name: 'Google 翻译 (官方通道)', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // Bing
  if ((forced && (forced.includes('bing') || forced.includes('必应'))) || (!isForced && online.bing)) {
    tasks.push(
      fetchBingTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: '微软 Bing 翻译', trans: res, tier: 'Online Fallback' }))
        .catch(() => ({ name: '微软 Bing 翻译', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // Youdao
  if ((forced && (forced.includes('youdao') || forced.includes('有道'))) || (!isForced && online.youdao)) {
    tasks.push(
      fetchYoudaoTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: '网易有道翻译', trans: res, tier: 'Online Fallback' }))
        .catch(() => ({ name: '网易有道翻译', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // DeepL
  const isDeeplConfigured = !!req.deeplApiKey?.trim() || !!req.deeplCustomUrl?.trim();
  if ((forced && forced.includes('deepl')) || (!isForced && online.deepl && isDeeplConfigured)) {
    tasks.push(
      fetchDeepLTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: 'DeepL 极速通道', trans: res, tier: 'Online Fallback' }))
        .catch(() => ({ name: 'DeepL 极速通道', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // MyMemory
  if ((forced && (forced.includes('mymemory') || forced.includes('my_memory') || forced.includes('记忆库'))) || (!isForced && online.myMemory)) {
    tasks.push(
      fetchMyMemoryTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: 'MyMemory 翻译记忆库', trans: res, tier: 'Online Fallback' }))
        .catch(() => ({ name: 'MyMemory 翻译记忆库', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // Baidu General
  const isBaiduConfigured = !!req.baiduAppId?.trim() && !!req.baiduSecret?.trim();
  if (
    (forced && (forced === 'baidu' || forced.includes('百度通用') || (forced.includes('baidu') && !forced.includes('llm')))) ||
    (!isForced && online.baidu && isBaiduConfigured)
  ) {
    tasks.push(
      fetchBaiduTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: '百度通用翻译', trans: res, tier: 'Online Fallback' }))
        .catch(() => ({ name: '百度通用翻译', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // Baidu LLM
  if (
    (forced && (forced.includes('baidu_llm') || forced.includes('百度大模型') || forced.includes('文心'))) ||
    (!isForced && online.baiduLlm && isBaiduConfigured)
  ) {
    tasks.push(
      fetchBaiduTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: '百度大模型翻译 (文心版)', trans: res, tier: 'LLM API' }))
        .catch(() => ({ name: '百度大模型翻译 (文心版)', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // Tencent
  if ((forced && (forced.includes('tencent') || forced.includes('腾讯'))) || (!isForced && online.tencent)) {
    tasks.push(
      fetchTencentTranslate(trimmed, actualSource, actualTarget)
        .then((res) => ({ name: '腾讯交互翻译', trans: res, tier: 'Online Fallback' }))
        .catch(() => ({ name: '腾讯交互翻译', trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
    );
  }

  // LLM API (支持多模型配置池并发查询)
  const pool = (req.llmConfigs && req.llmConfigs.length > 0)
    ? req.llmConfigs
    : (req.llmConfig ? [req.llmConfig] : []);

  const readyConfigs = pool.filter((cfg) => {
    if (cfg.enabled === false) return false;
    const ep = cfg.endpoint || '';
    const isLocal = ep.includes('localhost') || ep.includes('127.0.0.1');
    if (!ep.trim()) return false;
    if (isLocal) {
      return cfg.enabled === true && !!cfg.model?.trim();
    }
    return !!cfg.apiKey?.trim();
  });

  const runLlm = !req.skipLlm && ((forced && (forced.includes('llm') || forced.includes('ai') || forced.includes('openai') || forced.includes('deepseek') || forced.includes('ollama') || forced.includes('glm') || forced.includes('custom'))) || (!isForced && readyConfigs.length > 0));

  if (runLlm) {
    const targetClean = forced ? forced.replace(/^llm:/i, '').toLowerCase() : '';
    const configsToRun = isForced && targetClean
      ? readyConfigs.filter((c) => (c.id && c.id.toLowerCase() === targetClean) || c.model.toLowerCase().includes(targetClean) || c.provider.toLowerCase().includes(targetClean))
      : readyConfigs;

    const finalConfigs = configsToRun.length > 0 ? configsToRun : (req.llmConfig ? [req.llmConfig] : []);
    for (const cfg of finalConfigs) {
      const label = cfg.model && cfg.model !== 'custom-model' ? cfg.model : (cfg.provider || 'AI');
      tasks.push(
        fetchLlmTranslate(trimmed, actualTarget, cfg, req.style)
          .then((res) => ({ name: `🤖 AI 深度翻译 (${label})`, trans: res.trans, tier: res.tier }))
          .catch(() => ({ name: `🤖 AI 深度翻译 (${label})`, trans: '[网络连接超时 / 点击重试]', tier: 'Online (Retry)' }))
      );
    }
  }

  // 并发等待所有开启的在线引擎完成（绝不丢弃任何卡片）
  const results = await Promise.allSettled(tasks);
  for (const item of results) {
    if (item.status === 'fulfilled' && item.value) {
      engines.push({
        engineName: item.value.name,
        translated: item.value.trans,
        sourceTier: item.value.tier,
      });
    }
  }

  const isRetryStatus = (e: import('./types').MultiEngineTranslation) =>
    isTranslationFailure(e.translated, e.sourceTier);

  // 优先保证有效 AI 大模型翻译 (LLM API) 排在最前，其次词库、其他有效在线翻译，待配置/鉴权错误/重试项排在最后
  engines.sort((a, b) => {
    const rank = (e: import('./types').MultiEngineTranslation) => {
      if (e.sourceTier === 'LLM API' && !isRetryStatus(e)) return 0;
      if ((e.sourceTier === 'Preset Dictionary' || e.sourceTier === 'Offline Dict') && !isRetryStatus(e)) return 1;
      if (!isRetryStatus(e)) return 2;
      if (e.sourceTier === 'LLM (Config Required)' || e.sourceTier === 'LLM (Auth Error)' || e.sourceTier === 'LLM (Quota Error)') return 3;
      return 4;
    };
    return rank(a) - rank(b);
  });

  // 3. 根据 forcedEngine 或 translationTiers 确定综合优选 mainTranslation
  let mainTranslation = '';
  if (forced && forced !== 'auto') {
    const matchedEngine = engines.find((e) => {
      const name = e.engineName.toLowerCase();
      const tier = e.sourceTier.toLowerCase();
      return (
        name.includes(forced) ||
        tier.includes(forced) ||
        (forced === 'dict' && tier.includes('preset')) ||
        (forced === 'llm' && (tier.includes('llm') || name.includes('ai'))) ||
        (forced === 'openai' && (name.includes('openai') || tier.includes('llm'))) ||
        (forced === 'deepseek' && (name.includes('deepseek') || tier.includes('llm')))
      );
    });
    if (matchedEngine) {
      mainTranslation = matchedEngine.translated;
      const idx = engines.indexOf(matchedEngine);
      if (idx > 0) {
        engines.splice(idx, 1);
        engines.unshift(matchedEngine);
      }
    }
  }

  // 智能优先挑选首个有效且非重试态的翻译结果
  if (isTranslationFailure(mainTranslation)) {
    const tiers = req.translationTiers || ['Preset Dictionary', 'LLM API', 'Online Fallback'];
    for (const tier of tiers) {
      const matchedEngine = engines.find((e) => e.sourceTier === tier && !isRetryStatus(e));
      if (matchedEngine) {
        mainTranslation = matchedEngine.translated;
        break;
      }
    }
  }

  if (isTranslationFailure(mainTranslation)) {
    const valid = engines.find((e) => !isRetryStatus(e));
    if (valid) {
      mainTranslation = valid.translated;
    }
  }

  if (!mainTranslation && engines.length > 0) {
    mainTranslation = engines[0].translated;
  }

  if (!mainTranslation && engines.length === 0) {
    mainTranslation = '⚠️ 未开启任何翻译源或网络未连接，请在「系统设置」中开启本地词库或在线翻译引擎。';
  }

  return {
    original: trimmed,
    detectedLang: actualSource,
    mainTranslation,
    engines,
  };
}

export async function cmdQueryText(
  text: string,
  preset: string,
  llmConfig?: LlmConfig | null,
  options?: {
    skipLlm?: boolean;
    onlineEngines?: AppSettings['onlineEngines'];
    presetDicts?: AppSettings['presetDicts'];
    translationTiers?: AppSettings['translationTiers'];
    style?: AppSettings['translationStyle'];
  }
): Promise<import('./types').TextQueryResponse> {
  const trimmed = text.trim();
  const shouldLookupDict =
    trimmed.length > 0 &&
    !/[\u4e00-\u9fa5]/.test(trimmed) &&
    trimmed.split(/\s+/).length <= 3;

  // 查词首屏默认开启 skipLlm（保留 Rust 1.5s 快通道熔断）并与离线词典查询完全并发，消除长等待
  const [univRes, dictHit] = await Promise.all([
    cmdUniversalTranslate({
      text: trimmed,
      sourceLang: 'auto',
      targetLang: 'auto',
      preset,
      llmConfig,
      skipLlm: options?.skipLlm ?? true,
      onlineEngines: options?.onlineEngines,
      presetDicts: options?.presetDicts,
      translationTiers: options?.translationTiers,
      style: options?.style,
    }),
    shouldLookupDict ? cmdGeneralDictLookup(trimmed).catch(() => null) : Promise.resolve(null),
  ]);

  const original = (univRes.original || trimmed).trim();
  const results = univRes.engines.filter(e => !isTranslationFailure(e.translated, e.sourceTier));
  if (!results.length && dictHit?.definitions?.length) {
    results.push({ engineName: '通用离线词典', translated: dictHit.definitions.join('\n'), sourceTier: 'Offline Dict' });
  }
  const definition = results.find(e => e.translated === univRes.mainTranslation)?.translated || results[0]?.translated;
  const hasChinese = /[\u4e00-\u9fa5]/.test(original);
  const isShortQuery = hasChinese ? original.length <= 15 : original.split(/\s+/).length <= 5;

  let wordDetail: import('./types').WordDetail | null = null;

  if (isShortQuery && original.length > 0 && definition) {
    let phoneticUs = '';
    let phoneticUk = '';
    let pos = hasChinese ? '常用词条 / 表达' : '通用 / 专业术语';

    // 如果是英文字词，复用并发查到的通用离线词典 (ECDICT) 结果提取真实国际音标与词性
    if (!hasChinese && original.split(/\s+/).length <= 3 && dictHit) {
      if (dictHit.phonetic && dictHit.phonetic.trim()) {
        const cleanPhonetic = dictHit.phonetic.replace(/^[/\[]|[/\]]$/g, '').trim();
        phoneticUs = `/ ${cleanPhonetic} /`;
        phoneticUk = `[ ${cleanPhonetic} ]`;
      }
      if (dictHit.definitions && dictHit.definitions.length > 0) {
        const firstDef = dictHit.definitions[0];
        const posMatch = firstDef.match(/^([a-zA-Z]+\.)\s*/);
        if (posMatch) {
          pos = posMatch[1];
        }
      }
    }

    const examples = hasChinese
      ? [
          `中文语境：日常交流与软件界面中的常用词汇“${original}”。`,
          `英文释义：Corresponding English expression is "${definition}".`,
        ]
      : [
          `语境例句：The parameter "${original}" is configured in the current workflow.`,
          `中文释义：在专业工作流与用户界面中通常表示“${definition}”。`,
        ];

    wordDetail = {
      phoneticUs,
      phoneticUk,
      pos,
      definition,
      examples,
      cgDomainNote: `多源对照 [${preset ? preset.toUpperCase() : 'GENERAL'}]`,
    };
  }

  return {
    original: univRes.original || original,
    wordDetail,
    results,
  };
}

/**
 * 健壮的大模型 JSON 解析器：
 * - 自动剥离 <think>...</think> 思考链
 * - 提取 Markdown 格式代码块
 * - 切分最外层大括号，容忍模型开篇客套与尾随闲聊
 * - 自动纠正常见的尾随逗号 (Trailing comma)
 */
export function extractJsonFromLlmResponse(raw: string): any {
  if (!raw || typeof raw !== 'string') return null;

  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  const codeBlockMatch = text.match(/\`\`\`(?:json)?\s*([\s\S]*?)\s*\`\`\`/i);
  if (codeBlockMatch && codeBlockMatch[1]) {
    text = codeBlockMatch[1].trim();
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    text = text.slice(firstBrace, lastBrace + 1).trim();
  }

  text = text.replace(/,\s*([\]}])/g, '$1');

  try {
    return JSON.parse(text);
  } catch (err) {
    console.warn('[extractJsonFromLlmResponse] Failed to parse JSON:', err, 'Raw snippet:', text.slice(0, 150));
    return null;
  }
}

/**
 * 使用配置的 LLM 大模型异步获取高质量专业语境例句、高频搭配与用法小贴士
 * 支持本地 LocalStorage LRU 持久化缓存，避免二次重复消耗 Token
 */
export async function fetchAiWordContext(
  word: string,
  mainTranslation: string,
  config?: LlmConfig | null,
  preset: string = 'general',
  bypassCache: boolean = false
): Promise<import('./types').AiWordContext | null> {
  const trimmedWord = word.trim();
  if (!trimmedWord) return null;

  const isLocal = !!config?.endpoint?.includes('localhost') || !!config?.endpoint?.includes('127.0.0.1');
  if (!config || (!config.apiKey?.trim() && !isLocal)) {
    return null;
  }

  const cacheKey = `maobu_ai_ctx_${preset.toLowerCase()}_${trimmedWord.toLowerCase()}`;
  if (!bypassCache && typeof localStorage !== 'undefined') {
    try {
      const cached = localStorage.getItem(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && Array.isArray(parsed.examples) && parsed.examples.length > 0) {
          return parsed;
        }
      }
    } catch {
      // ignore
    }
  }

  const hasChinese = /[\u4e00-\u9fa5]/.test(trimmedWord);
  const prompt = `You are an expert bilingual lexicographer and professional workflow assistant.
Task: Provide rich, authentic, high-quality context and collocations for the word/phrase: "${trimmedWord}" (bilingual counterpart: "${mainTranslation}").
Industry/Workflow domain: [${preset.toUpperCase()}].

Output strictly a single JSON object with NO markdown formatting, NO code blocks, NO think tags, and NO introductory words.
Schema:
{
  "examples": [
    { "en": "Authentic English sentence containing '${hasChinese ? mainTranslation : trimmedWord}'.", "zh": "Natural, accurate Chinese translation." },
    { "en": "Another practical sentence demonstrating usage in professional workflow, software UI, or daily communication.", "zh": "Natural, accurate Chinese translation." }
  ],
  "collocations": [
    { "phrase": "Common phrase / collocation 1", "trans": "Chinese meaning" },
    { "phrase": "Common phrase / collocation 2", "trans": "Chinese meaning" },
    { "phrase": "Common phrase / collocation 3", "trans": "Chinese meaning" }
  ],
  "usageTip": "One concise, sharp sentence explaining the nuance, usage tone, or software workflow context."
}`;

  let rawReply: string | null = null;

  try {
    const isFetchSpyActive = Boolean((globalThis.fetch as any)?._isMockFunction || (globalThis.fetch as any)?.mock);

    if (!isFetchSpyActive && isTauri()) {
      rawReply = await cmdChatLlm(
        [{ role: 'user', content: prompt }],
        {
          ...config,
          model: config.model || 'deepseek-chat',
        }
      );
    } else {
      const endpoint = config.endpoint.endsWith('/')
        ? `${config.endpoint}chat/completions`
        : `${config.endpoint}/chat/completions`;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey || 'ollama'}`,
        },
        body: JSON.stringify({
          model: config.model || 'deepseek-chat',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.3,
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) {
        return null;
      }

      const data = await res.json();
      rawReply = data?.choices?.[0]?.message?.content || null;
    }

    if (!rawReply || typeof rawReply !== 'string') return null;

    const parsed = extractJsonFromLlmResponse(rawReply);
    if (parsed && Array.isArray(parsed.examples)) {
      const result: import('./types').AiWordContext = {
        examples: parsed.examples
          .map((ex: any) => ({
            en: String(ex.en || '').trim(),
            zh: String(ex.zh || '').trim(),
          }))
          .filter((ex: any) => ex.en && ex.zh),
        collocations: Array.isArray(parsed.collocations)
          ? parsed.collocations
              .map((c: any) => ({
                phrase: String(c.phrase || '').trim(),
                trans: String(c.trans || '').trim(),
              }))
              .filter((c: any) => c.phrase && c.trans)
          : [],
        usageTip: parsed.usageTip ? String(parsed.usageTip).trim() : undefined,
        modelUsed: config.model || config.provider || 'AI',
        timestamp: Date.now(),
      };

      if (result.examples.length > 0 && typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(cacheKey, JSON.stringify(result));
        } catch {
          // ignore cache quota limit
        }
      }
      return result;
    }
  } catch (err) {
    console.warn('[fetchAiWordContext] Failed to generate AI context:', err);
  }

  return null;
}

/**
 * 请求大模型为文本翻译生成精细化深度解析（三风格改写变体、重点词汇拆解、场景例句）
 */
export async function fetchAiDeepTranslationAnalysis(
  sourceText: string,
  mainTranslation: string,
  sourceLang: string = 'auto',
  targetLang: string = 'en',
  config?: LlmConfig | null,
  bypassCache: boolean = false
): Promise<import('./types').AiDeepTranslationAnalysis | null> {
  const trimmedSource = sourceText.trim();
  const trimmedTrans = mainTranslation.trim();
  if (!trimmedSource || !trimmedTrans) return null;

  const isLocal = !!config?.endpoint?.includes('localhost') || !!config?.endpoint?.includes('127.0.0.1');
  if (!config || (!config.apiKey?.trim() && !isLocal)) {
    return null;
  }

  // 简单快速哈希生成持久化缓存键（按模型/供应商隔离）
  let hashVal = 0;
  for (let i = 0; i < trimmedSource.length; i++) {
    hashVal = ((hashVal << 5) - hashVal + trimmedSource.charCodeAt(i)) | 0;
  }
  const modelScope = `${config.provider || 'custom'}_${config.model || 'default'}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cacheKey = `maobu_ai_deep_${sourceLang}_${targetLang}_${modelScope}_${hashVal}`;

  if (!bypassCache && typeof localStorage !== 'undefined') {
    try {
      const cached = localStorage.getItem(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && (Array.isArray(parsed.vocabulary) || Array.isArray(parsed.examples))) {
          return parsed;
        }
      }
    } catch {
      // ignore
    }
  }

  const prompt = `You are an expert bilingual editor, technical writer, and lexicographer.
Input source text: "${trimmedSource}" (${sourceLang})
Current translation: "${trimmedTrans}" (${targetLang})

Task: Provide deep, high-precision translation analysis:
1. 2 to 4 key vocabulary/technical terms from the source/translation with phonetic IPA (if English), part of speech (pos), and concise meaning in the counterpart language.
2. 1 to 2 authentic, high-quality bilingual example sentences demonstrating the core expression in real-world contexts.

Output strictly a single JSON object with NO markdown formatting, NO code blocks, NO think tags.
Schema:
{
  "vocabulary": [
    { "word": "...", "phonetic": "...", "pos": "...", "meaning": "..." }
  ],
  "examples": [
    { "en": "...", "zh": "..." }
  ]
}`;

  let rawReply: string | null = null;

  try {
    const isFetchSpyActive = Boolean((globalThis.fetch as any)?._isMockFunction || (globalThis.fetch as any)?.mock);

    if (!isFetchSpyActive && isTauri()) {
      rawReply = await cmdChatLlm(
        [{ role: 'user', content: prompt }],
        {
          ...config,
          model: config.model || 'deepseek-chat',
        }
      );
    } else {
      const endpoint = config.endpoint.endsWith('/')
        ? `${config.endpoint}chat/completions`
        : `${config.endpoint}/chat/completions`;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey || 'ollama'}`,
        },
        body: JSON.stringify({
          model: config.model || 'deepseek-chat',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.3,
        }),
        signal: AbortSignal.timeout(18000),
      });

      if (!res.ok) {
        return null;
      }

      const data = await res.json();
      rawReply = data?.choices?.[0]?.message?.content || null;
    }

    if (!rawReply || typeof rawReply !== 'string') return null;

    const parsed = extractJsonFromLlmResponse(rawReply);
    if (parsed) {
      const rewrites: import('./types').AiStyleRewrite[] = Array.isArray(parsed.rewrites)
        ? parsed.rewrites
            .map((rw: any) => ({
              style: (rw.style === 'technical' || rw.style === 'casual') ? rw.style : 'formal',
              styleLabel: String(rw.styleLabel || (rw.style === 'technical' ? '技术规范' : rw.style === 'casual' ? '地道自然' : '商务正式')).trim(),
              iconName: String(rw.iconName || (rw.style === 'technical' ? 'Wrench' : rw.style === 'casual' ? 'MessageSquare' : 'Briefcase')).trim(),
              text: String(rw.text || '').trim(),
            }))
            .filter((rw: any) => rw.text)
        : [];

      const vocabulary: import('./types').AiVocabularyItem[] = Array.isArray(parsed.vocabulary)
        ? parsed.vocabulary
            .map((v: any) => ({
              word: String(v.word || '').trim(),
              phonetic: v.phonetic ? String(v.phonetic).trim() : undefined,
              pos: v.pos ? String(v.pos).trim() : undefined,
              meaning: String(v.meaning || '').trim(),
            }))
            .filter((v: any) => v.word && v.meaning)
        : [];

      const examples: import('./types').AiExampleSentence[] = Array.isArray(parsed.examples)
        ? parsed.examples
            .map((ex: any) => ({
              en: String(ex.en || '').trim(),
              zh: String(ex.zh || '').trim(),
            }))
            .filter((ex: any) => ex.en && ex.zh)
        : [];

      const result: import('./types').AiDeepTranslationAnalysis = {
        rewrites,
        vocabulary,
        examples,
        modelUsed: config.model || config.provider || 'AI',
        timestamp: Date.now(),
      };

      if ((rewrites.length > 0 || vocabulary.length > 0 || examples.length > 0) && typeof localStorage !== 'undefined') {
        try {
          const prefix = 'maobu_ai_deep_';
          const existing: { key: string; ts: number }[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || !k.startsWith(prefix) || k === cacheKey) continue;
            let ts = 0;
            try {
              const parsedItem = JSON.parse(localStorage.getItem(k) || 'null');
              if (parsedItem && typeof parsedItem.timestamp === 'number') ts = parsedItem.timestamp;
            } catch {
              // treat corrupted entries as oldest
            }
            existing.push({ key: k, ts });
          }
          if (existing.length >= 60) {
            existing.sort((a, b) => a.ts - b.ts);
            const dropCount = existing.length - 59;
            for (let i = 0; i < dropCount; i++) {
              localStorage.removeItem(existing[i].key);
            }
          }
          localStorage.setItem(cacheKey, JSON.stringify(result));
        } catch {
          // ignore cache quota
        }
      }
      return result;
    }
  } catch (err) {
    console.warn('[fetchAiDeepTranslationAnalysis] Failed to generate deep analysis:', err);
  }

  return null;
}

const MOCK_HISTORY_KEY = 'cg_translator_history_v2';
const DEFAULT_MOCK_HISTORY: import('./types').HistoryItem[] = [
  {
    id: 'hist_1',
    original: 'Principled BSDF',
    translated: '原理化 BSDF 材质节点',
    sourceTier: 'Blender 词典',
    timestamp: '10:30:15',
    isFavorite: true,
  },
  {
    id: 'hist_2',
    original: 'Nanite',
    translated: 'Nanite 虚拟化微多边形几何体',
    sourceTier: 'Unreal 5 词典',
    timestamp: '11:14:02',
    isFavorite: true,
  },
  {
    id: 'hist_3',
    original: 'Subsurface Scattering',
    translated: '次表面散射',
    sourceTier: 'CG 词典',
    timestamp: '12:05:40',
    isFavorite: false,
  },
];

function readBrowserHistory(): import('./types').HistoryItem[] {
  const cached = localStorage.getItem(MOCK_HISTORY_KEY);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fallback
    }
  }
  return DEFAULT_MOCK_HISTORY;
}

export async function cmdGetHistory(): Promise<import('./types').HistoryItem[]> {
  if (isTauri()) {
    return await invoke<import('./types').HistoryItem[]>('cmd_get_history');
  }
  return readBrowserHistory();
}

export async function cmdDeleteHistoryEntry(id: string): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_delete_history', { id });
    return;
  }
  const historyList = readBrowserHistory();
  localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(historyList.filter((i) => i.id !== id)));
}

export async function cmdDeleteHistoryEntries(ids: string[]): Promise<number> {
  if (isTauri()) {
    return await invoke<number>('cmd_delete_history_entries', { ids });
  }
  const historyList = readBrowserHistory();
  const beforeLen = historyList.length;
  const filtered = historyList.filter((item) => !ids.includes(item.id));
  localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(filtered));
  return beforeLen - filtered.length;
}

export async function cmdBatchSetFavorite(ids: string[], isFavorite: boolean): Promise<number> {
  if (isTauri()) {
    return await invoke<number>('cmd_batch_set_favorite', { ids, isFavorite });
  }
  const historyList = readBrowserHistory();
  let count = 0;
  const updated = historyList.map((item) => {
    if (ids.includes(item.id)) {
      count++;
      return { ...item, isFavorite };
    }
    return item;
  });
  localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(updated));
  return count;
}

/// 仅清空未收藏的临时查询历史，生词本（星标收藏项 ⭐）永久受到安全保护
export async function cmdClearUnfavoritedHistory(): Promise<number> {
  if (isTauri()) {
    return await invoke<number>('cmd_clear_unfavorited_history');
  }
  const historyList = readBrowserHistory();
  const beforeLen = historyList.length;
  const filtered = historyList.filter((i) => i.isFavorite);
  localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(filtered));
  return beforeLen - filtered.length;
}

export async function cmdClearHistory(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_clear_history');
    return;
  }
  localStorage.setItem(MOCK_HISTORY_KEY, '[]');
}

/// Save history by original text. A manual favorite always wins, while automatic
/// favorites are evaluated only when the caller opts in.
export async function saveTranslationHistory(
  original: string,
  translated: string,
  sourceTier: string,
  favorite: boolean | 'auto' = false
): Promise<void> {
  const text = original.trim();
  if (!text || !translated.trim()) return;
  const historyList = await cmdGetHistory();
  const existing = historyList.find((i) => i.original === text);

  const isFavorite = favorite === 'auto'
    ? evaluateTranslationQuality(text, translated, sourceTier).isQuality
    : favorite;

  // 若已存在且未收藏，而新传入判定为优质词汇，更新为收藏状态
  if (existing) {
    if (!existing.isFavorite && isFavorite) {
      await cmdBatchSetFavorite([existing.id], true);
    }
    return;
  }

  await cmdAddHistory({
    id: `hist_${crypto.randomUUID()}`,
    original: text,
    translated,
    sourceTier: sourceTier || 'Online Fallback',
    timestamp: new Date().toLocaleTimeString(),
    isFavorite,
  });
}

export async function cmdGetOcrEngineStatus(): Promise<import('./types').OcrEngineStatus> {
  if (isTauri()) {
    return await invoke<import('./types').OcrEngineStatus>('cmd_ocr_engine_status');
  }
  return { status: 'ready', detail: 'Browser Mock — RapidOCR ONNX (演示)' };
}

export async function cmdAddHistory(item: import('./types').HistoryItem): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_add_history', { item });
    return;
  }
  const historyList = readBrowserHistory();
  const matching = historyList.filter(entry => entry.original === item.original);
  const saved = {
    ...item,
    id: matching[0]?.id ?? item.id,
    isFavorite: item.isFavorite || matching.some(entry => entry.isFavorite),
  };
  const updated = [saved, ...historyList.filter(entry => entry.original !== item.original && entry.id !== saved.id)];
  let freeSlots = Math.max(0, 2000 - updated.filter(entry => entry.isFavorite).length);
  const retained = updated.filter(entry => entry.isFavorite || freeSlots-- > 0);
  localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(retained));
}

export async function cmdToggleFavorite(id: string): Promise<boolean> {
  if (isTauri()) {
    return await invoke<boolean>('cmd_toggle_favorite', { id });
  }
  const historyList = readBrowserHistory();
  let favState = false;
  const updated = historyList.map((item) => {
    if (item.id === id) {
      favState = !item.isFavorite;
      return { ...item, isFavorite: favState };
    }
    return item;
  });
  localStorage.setItem(MOCK_HISTORY_KEY, JSON.stringify(updated));
  return favState;
}

export async function cmdExportAnki(items: import('./types').HistoryItem[]): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_export_anki', { items });
  }
  let csv = 'Front,Back,Tag\n';
  items.forEach((item) => {
    csv += `"${item.original.replace(/"/g, '""')}","${item.translated.replace(/"/g, '""')}","CG-Translator"\n`;
  });
  return csv;
}

export async function cmdFetchLlmModels(endpoint: string, apiKey: string): Promise<string[]> {
  if (isTauri()) {
    return await invoke<string[]>('cmd_fetch_llm_models', { endpoint, apiKey });
  }
  return ['deepseek-chat', 'deepseek-reasoner', 'gpt-4o', 'gpt-4o-mini', 'gemini-1.5-flash'];
}

export async function cmdChatLlm(
  messages: { role: string; content: string }[],
  config: import('./types').LlmConfig
): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_chat_llm', { messages, config });
  }

  // JSDOM / Browser Mock Fallback
  const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
  return `[Mock AI Responding (${config.provider})] 关于 "${lastUserMsg}" 的解答：这是一个专业级提示词解答与对话演示。`;
}

/** Rust cmd_chat_llm_stream 推送的流式增量事件 */
export interface ChatStreamDelta {
  delta: string;
  reasoning?: string | null;
  done: boolean;
}

/**
 * 流式 LLM 对话：每收到一段增量文本就回调 onDelta(text, reasoning)；返回完整回复。
 * 非流式端点（Gemini 原生等）由 Rust 侧合并为单次 onDelta。
 * 浏览器/JSDOM mock 模式下模拟打字机分块推送。
 */
export async function cmdCancelChatStream(streamId: string): Promise<void> {
  if (!streamId) return;
  if (isTauri()) {
    await invoke('cmd_cancel_chat_stream', { streamId });
  }
}

export async function cmdChatLlmStream(
  messages: { role: string; content: string }[],
  config: import('./types').LlmConfig,
  onDelta: (text: string, reasoning?: string) => void,
  streamId?: string
): Promise<string> {
  if (isTauri()) {
    const { Channel } = await import('@tauri-apps/api/core');
    const channel = new Channel<ChatStreamDelta>();
    channel.onmessage = (msg) => {
      if (msg && !msg.done) {
        onDelta(msg.delta || '', msg.reasoning || undefined);
      }
    };
    return await invoke<string>('cmd_chat_llm_stream', {
      messages,
      config,
      streamId: streamId ?? null,
      onDelta: channel,
    });
  }

  // JSDOM / Browser Mock：打字机式分块推送
  const full = await cmdChatLlm(messages, config);
  const chunkSize = 6;
  for (let i = 0; i < full.length; i += chunkSize) {
    onDelta(full.slice(i, i + chunkSize));
    await new Promise((r) => setTimeout(r, 12));
  }
  return full;
}

export type { UpdateAssetInfo, UpdateInfo, UpdateCheckResult, AppInfo } from './types';

export async function cmdCheckAppUpdate(): Promise<UpdateCheckResult> {
  if (isTauri()) {
    return await invoke<UpdateCheckResult>('cmd_check_app_update');
  }

  // Browser / JSDOM fallback: 优先通过免限流镜像与全球 CDN 获取
  const cdnUrls = [
    'https://ghfast.top/https://raw.githubusercontent.com/maobukeai/catwalk-translator/main/version.json',
    'https://ghproxy.net/https://raw.githubusercontent.com/maobukeai/catwalk-translator/main/version.json',
    'https://cdn.jsdelivr.net/gh/maobukeai/catwalk-translator@main/version.json',
    'https://fastly.jsdelivr.net/gh/maobukeai/catwalk-translator@main/version.json',
    'https://cdn.jsdelivr.net/gh/maobukeai/catwalk-translator@main/app_v2/package.json',
    'https://fastly.jsdelivr.net/gh/maobukeai/catwalk-translator@main/app_v2/package.json',
  ];

  for (const cdnUrl of cdnUrls) {
    try {
      const res = await fetch(cdnUrl, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        const ver = String(data.version || '').replace(/^[vV]/, '');
        if (ver) {
          const has_update = compareVersions(ver, APP_VERSION) > 0;
          return {
            latest: {
              version: ver,
              release_date: data.release_date || '',
              download_url:
                data.download_url ||
                `https://github.com/maobukeai/catwalk-translator/releases/tag/v${ver}`,
              release_notes:
                data.release_notes ||
                (has_update
                  ? `发现新版本 v${ver}（免限流 CDN 通道）`
                  : '当前已是最新版本'),
              assets:
                Array.isArray(data.assets) && data.assets.length > 0
                  ? data.assets
                  : [
                      {
                        name: `猫步翻译_${ver}_x64-setup.exe`,
                        url: `https://github.com/maobukeai/catwalk-translator/releases/download/v${ver}/%E7%8C%AB%E6%AD%A5%E7%BF%BB%E8%AF%91_${ver}_x64-setup.exe`,
                        size: 0,
                        sha256: null,
                      },
                    ],
            },
            has_update,
            current_version: APP_VERSION,
            error: null,
          };
        }
      }
    } catch {
      // 探针失败，自动探测下一个
    }
  }

  // 备用：尝试 GitHub REST API
  try {
    const res = await fetch('https://api.github.com/repos/maobukeai/catwalk-translator/releases/latest', {
      headers: { 'Accept': 'application/vnd.github.v3+json' },
    });
    if (!res.ok) {
      if (res.status === 404) {
        return {
          latest: null,
          has_update: false,
          current_version: APP_VERSION,
          error: '未找到已发布的 Release 版本 (404)',
        };
      }
      return {
        latest: null,
        has_update: false,
        current_version: APP_VERSION,
        error: `GitHub API 返回 HTTP ${res.status}`,
      };
    }
    const json = await res.json();
    const tag = String(json.tag_name || '').replace(/^[vV]/, '');
    const has_update = compareVersions(tag, APP_VERSION) > 0;
    return {
      latest: {
        version: tag || APP_VERSION,
        release_date: json.published_at || '',
        download_url: json.html_url || 'https://github.com/maobukeai/catwalk-translator/releases',
        release_notes: json.body || '',
        assets: (json.assets || []).map((a: any) => ({
          name: a.name,
          url: a.browser_download_url,
          size: a.size || 0,
          sha256: null,
        })),
      },
      has_update,
      current_version: APP_VERSION,
      error: null,
    };
  } catch (err) {
    return {
      latest: null,
      has_update: false,
      current_version: APP_VERSION,
      error: `检查更新失败: ${String(err)}`,
    };
  }
}

export async function cmdGetAppInfo(): Promise<AppInfo> {
  if (isTauri()) {
    return await invoke<AppInfo>('cmd_get_app_info');
  }
  return {
    name: '猫步翻译',
    version: APP_VERSION,
    repo_url: 'https://github.com/maobukeai/catwalk-translator',
  };
}

export async function cmdOpenExternalUrl(url: string): Promise<void> {
  if (isTauri()) {
    try {
      await invoke('cmd_open_external_url', { url });
      return;
    } catch {
      try {
        const { openUrl } = await import('@tauri-apps/plugin-opener');
        await openUrl(url);
        return;
      } catch (err) {
        console.warn('Failed to open external url with opener:', err);
      }
    }
  }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch (err) {
    console.warn('Fallback window.open failed:', err);
  }
}

export async function cmdDownloadAndInstallUpdate(
  url: string, silent?: boolean,
  integrity?: { sha256?: string | null; expectedSize?: number },
): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_download_and_install_update', {
      url, silent, sha256: integrity?.sha256 ?? null, expectedSize: integrity?.expectedSize ?? null,
    });
  }
  console.log('[Browser Mode] cmdDownloadAndInstallUpdate:', url, silent);
  return 'mock_installer.exe';
}

export async function onUpdateDownloadProgress(
  callback: (progress: UpdateDownloadProgress) => void
): Promise<() => void> {
  if (isTauri()) {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<UpdateDownloadProgress>('update-download-progress', (event) => {
      callback(event.payload);
    });
    return unlisten;
  }
  return () => {};
}


// ── 备份与同步（backup.rs / webdav.rs）──

/** 浏览器/测试环境下的备份功能统一降级文案 */
const backupDesktopOnly = '备份功能仅在桌面端可用';

export async function cmdCreateBackup(): Promise<BackupEntry> {
  if (isTauri()) {
    return await invoke<BackupEntry>('cmd_create_backup');
  }
  throw new Error(backupDesktopOnly);
}

export async function cmdListBackups(): Promise<BackupEntry[]> {
  if (isTauri()) {
    return await invoke<BackupEntry[]>('cmd_list_backups');
  }
  return [];
}

export async function cmdDeleteBackup(name: string): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_delete_backup', { name });
    return;
  }
  throw new Error(backupDesktopOnly);
}

export async function cmdRestoreBackup(name: string): Promise<RestoreSummary> {
  if (isTauri()) {
    return await invoke<RestoreSummary>('cmd_restore_backup', { name });
  }
  throw new Error(backupDesktopOnly);
}

export async function cmdOpenBackupDir(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_open_backup_dir');
    return;
  }
  throw new Error(backupDesktopOnly);
}

/** 导出当前数据为备份 zip（base64），由前端转 Blob 下载 */
export async function cmdExportBackupBase64(): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_export_backup_base64');
  }
  throw new Error(backupDesktopOnly);
}

/** 从 base64 备份包导入并覆盖当前数据 */
export async function cmdImportBackupBase64(data: string): Promise<RestoreSummary> {
  if (isTauri()) {
    return await invoke<RestoreSummary>('cmd_import_backup_base64', { data });
  }
  throw new Error(backupDesktopOnly);
}

/** WebDAV 连接测试（直传表单值，无需先保存），成功返回如 "连接成功（230 ms）"。
 *  password 传空字符串表示沿用已保存密码。 */
export async function cmdWebdavTest(url: string, username: string, password: string): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_webdav_test', { url, username, password });
  }
  throw new Error(backupDesktopOnly);
}

export interface WebdavUploadResult {
  name: string;
  sizeBytes: number;
  deletedOld: number;
}

export async function cmdWebdavUpload(): Promise<WebdavUploadResult> {
  if (isTauri()) {
    return await invoke<WebdavUploadResult>('cmd_webdav_upload');
  }
  throw new Error(backupDesktopOnly);
}

export async function cmdWebdavList(): Promise<RemoteBackupEntry[]> {
  if (isTauri()) {
    return await invoke<RemoteBackupEntry[]>('cmd_webdav_list');
  }
  return [];
}

export async function cmdWebdavRestore(name: string): Promise<RestoreSummary> {
  if (isTauri()) {
    return await invoke<RestoreSummary>('cmd_webdav_restore', { name });
  }
  throw new Error(backupDesktopOnly);
}

export async function cmdWebdavDelete(name: string): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_webdav_delete', { name });
    return;
  }
  throw new Error(backupDesktopOnly);
}

// ── 开机自启（原生 Windows 注册表 + 托盘静默自启动机制；OS 级启动项，不落 settings.json） ──

export async function cmdGetAutoStart(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    return await invoke<boolean>('cmd_get_autostart');
  } catch (err) {
    try {
      const { isEnabled } = await import('@tauri-apps/plugin-autostart');
      return await isEnabled();
    } catch {
      console.warn('查询开机自启状态失败:', err);
      return false;
    }
  }
}

export async function cmdSetAutoStart(enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke('cmd_set_autostart', { enabled });
  } catch (err) {
    const plugin = await import('@tauri-apps/plugin-autostart');
    if (enabled) {
      await plugin.enable();
    } else {
      await plugin.disable();
    }
  }
}

// ── 贴图（Pin）：译文卡片钉在桌面置顶小窗 ──

export async function cmdOpenPin(payload: import('./types').PinPayload): Promise<void> {
  if (!isTauri()) {
    console.warn('贴图为桌面端功能，浏览器演示环境不可用');
    return;
  }
  await invoke('cmd_open_pin', { payload });
}

export async function cmdGetPinPayload(id: string): Promise<import('./types').PinPayload | null> {
  if (!isTauri()) return null;
  return await invoke<import('./types').PinPayload | null>('cmd_get_pin_payload', { id });
}

export async function cmdClosePin(id: string): Promise<void> {
  if (!isTauri()) return;
  await invoke('cmd_close_pin', { id });
}

export async function cmdOpenQuickWindow(): Promise<void> {
  if (!isTauri()) {
    console.warn('[Browser Mode] cmdOpenQuickWindow called');
    return;
  }
  await invoke('cmd_open_quick_window');
}

export async function cmdRepositionPinToCursor(label: string): Promise<void> {
  if (!isTauri()) return;
  await invoke('cmd_reposition_pin_to_cursor', { label });
}

export async function cmdSetPinAlwaysOnTop(label: string, alwaysOnTop: boolean): Promise<void> {
  if (!isTauri()) return;
  await invoke('cmd_set_pin_always_on_top', { label, alwaysOnTop });
}

// ── 网络诊断 ──────────────────────────────────────────────────────────────

export interface DiagItem {
  name: string;
  kind: string;
  ok: boolean;
  skipped: boolean;
  latencyMs: number;
  detail: string;
}

export async function cmdNetworkDiagnose(): Promise<DiagItem[]> {
  if (isTauri()) {
    return await invoke<DiagItem[]>('cmd_network_diagnose');
  }
  // 浏览器演示：返回模拟结果
  return [
    { name: 'Google 翻译', kind: 'engine', ok: true, skipped: false, latencyMs: 320, detail: 'HTTP 200 (演示)' },
    { name: '代理链路', kind: 'proxy', ok: true, skipped: false, latencyMs: 0, detail: '浏览器演示环境' },
  ];
}

// ── 通用离线词典（ECDICT） ────────────────────────────────────────────────

export interface GeneralDictStatus {
  installed: boolean;
  entries: number;
  installedAt: string;
}

export interface GeneralDictHit {
  word: string;
  phonetic: string;
  definitions: string[];
}

export async function cmdGeneralDictStatus(): Promise<GeneralDictStatus> {
  if (isTauri()) return await invoke<GeneralDictStatus>('cmd_general_dict_status');
  return { installed: false, entries: 0, installedAt: '' };
}

export async function cmdGeneralDictLookup(word: string): Promise<GeneralDictHit | null> {
  if (isTauri()) return await invoke<GeneralDictHit | null>('cmd_general_dict_lookup', { word });
  return null;
}

export async function cmdGeneralDictUninstall(): Promise<void> {
  if (isTauri()) await invoke('cmd_general_dict_uninstall');
}

/// 安装（下载 63MB + 解析），onProgress 为增量回调（channel 方式与 LLM 流一致）
export async function cmdGeneralDictInstall(
  onProgress: (downloaded: number, total: number, phase: string, detail: string) => void
): Promise<GeneralDictStatus> {
  if (!isTauri()) {
    throw new Error('词典下载为桌面端功能，浏览器演示环境不可用');
  }
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<{ downloaded: number; total: number; phase: string; detail: string }>();
  channel.onmessage = (msg) => onProgress(msg.downloaded, msg.total, msg.phase, msg.detail);
  return await invoke<GeneralDictStatus>('cmd_general_dict_install', { onProgress: channel });
}

// ── 剪贴板翻译历史 ────────────────────────────────────────────────────────

export interface ClipboardHistoryEntry {
  original: string;
  translated: string;
  sourceTier: string;
  timestamp: string;
  atMs: number;
}

export async function cmdGetClipboardHistory(): Promise<ClipboardHistoryEntry[]> {
  if (isTauri()) return await invoke<ClipboardHistoryEntry[]>('cmd_get_clipboard_history');
  return [];
}

export async function cmdClearClipboardHistory(): Promise<void> {
  if (isTauri()) await invoke('cmd_clear_clipboard_history');
}

// ── 译文导出图片 ──────────────────────────────────────────────────────────

export async function cmdSaveExportPng(dataUrl: string, suggestedName: string): Promise<string> {
  if (!isTauri()) throw new Error('导出图片为桌面端功能，浏览器演示环境不可用');
  return await invoke<string>('cmd_save_export_png', { dataUrl, suggestedName });
}

// ── 无感查词浮窗(lookup_monitor.rs)──

export async function cmdGetLookupPayload(): Promise<unknown | null> {
  if (isTauri()) {
    return await invoke('cmd_get_lookup_payload');
  }
  return null;
}

export async function cmdHideLookupPopup(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_hide_lookup_popup');
  }
}

export function isBaiduLlmConfigured(settings?: Partial<import('./types').AppSettings> | null): boolean {
  if (!settings) return false;
  return Boolean(settings.baiduAppId?.trim() && settings.baiduLlmApiKey?.trim());
}

export async function cmdShowMainWindow(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_show_main_window');
  }
}

// ── Anki 互通 API ────────────────────────────────────────────────────────

export async function cmdAnkiCheckConnection(endpoint?: string): Promise<import('./types').AnkiCheckResult> {
  if (isTauri()) {
    return await invoke<import('./types').AnkiCheckResult>('cmd_anki_check_connection', { endpoint });
  }
  return {
    connected: false,
    version: 0,
    decks: ['Default', 'Catwalk'],
    models: ['Basic', 'Cloze'],
    message: '浏览器环境无法直连 Anki 本地端口，请在桌面端体验',
  };
}

export async function cmdAnkiSyncNotes(
  notes: import('./types').AnkiNotePayload[],
  deckName?: string,
  endpoint?: string
): Promise<import('./types').AnkiSyncResult> {
  if (isTauri()) {
    return await invoke<import('./types').AnkiSyncResult>('cmd_anki_sync_notes', { notes, deckName, endpoint });
  }
  return {
    total: notes.length,
    added: notes.length,
    skipped: 0,
    errors: [],
  };
}

export async function cmdAnkiExportFile(notes: import('./types').AnkiNotePayload[]): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_anki_export_file', { notes });
  }
  let tsv = '#separator:tab\n#html:true\n#tags column:3\n';
  for (const n of notes) {
    tsv += `${n.original}\t${n.translated}\tCatwalk\n`;
  }
  return tsv;
}

// ── 专业术语库 API ────────────────────────────────────────────────────────

const MOCK_GLOSSARY_KEY = 'catwalk_mock_custom_glossary';

export async function cmdGetCustomGlossary(): Promise<import('./types').UserGlossaryEntry[]> {
  if (isTauri()) {
    return await invoke<import('./types').UserGlossaryEntry[]>('cmd_get_custom_glossary');
  }
  const raw = localStorage.getItem(MOCK_GLOSSARY_KEY);
  return raw ? JSON.parse(raw) : [];
}

export async function cmdImportCustomGlossary(
  entries: import('./types').UserGlossaryEntry[],
  mode: 'merge' | 'replace' = 'merge'
): Promise<import('./types').GlossaryImportSummary> {
  if (isTauri()) {
    return await invoke<import('./types').GlossaryImportSummary>('cmd_import_custom_glossary', { entries, mode });
  }
  const existing = await cmdGetCustomGlossary();
  let updated: import('./types').UserGlossaryEntry[];
  if (mode === 'replace') {
    updated = entries;
  } else {
    const map = new Map(existing.map((e) => [e.source.toLowerCase(), e]));
    for (const e of entries) {
      map.set(e.source.toLowerCase(), e);
    }
    updated = Array.from(map.values());
  }
  localStorage.setItem(MOCK_GLOSSARY_KEY, JSON.stringify(updated));
  return {
    totalParsed: entries.length,
    added: entries.length,
    updated: 0,
    skipped: 0,
    totalAfter: updated.length,
  };
}

export async function cmdParseGlossaryText(
  content: string,
  format: 'csv' | 'txt' = 'csv'
): Promise<import('./types').UserGlossaryEntry[]> {
  if (isTauri()) {
    return await invoke<import('./types').UserGlossaryEntry[]>('cmd_parse_glossary_text', { content, format });
  }
  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.map((l, i) => {
    const parts = l.split(/[,=\t]/);
    return {
      id: `mock-${i}`,
      source: parts[0]?.trim() || '',
      target: parts[1]?.trim() || '',
      category: '通用',
      createdAt: Date.now(),
    };
  }).filter((e) => e.source && e.target);
}

export async function cmdUpsertCustomGlossaryEntry(entry: import('./types').UserGlossaryEntry): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_upsert_custom_glossary_entry', { entry });
    return;
  }
  const all = await cmdGetCustomGlossary();
  const idx = all.findIndex((e) => e.id === entry.id || e.source.toLowerCase() === entry.source.toLowerCase());
  if (idx >= 0) all[idx] = entry;
  else all.push(entry);
  localStorage.setItem(MOCK_GLOSSARY_KEY, JSON.stringify(all));
}

export async function cmdDeleteCustomGlossaryEntry(id: string): Promise<boolean> {
  if (isTauri()) {
    return await invoke<boolean>('cmd_delete_custom_glossary_entry', { id });
  }
  const all = await cmdGetCustomGlossary();
  const filtered = all.filter((e) => e.id !== id);
  localStorage.setItem(MOCK_GLOSSARY_KEY, JSON.stringify(filtered));
  return all.length > filtered.length;
}

export async function cmdClearCustomGlossary(): Promise<void> {
  if (isTauri()) {
    await invoke('cmd_clear_custom_glossary');
    return;
  }
  localStorage.removeItem(MOCK_GLOSSARY_KEY);
}

export async function cmdExportCustomGlossary(): Promise<string> {
  if (isTauri()) {
    return await invoke<string>('cmd_export_custom_glossary');
  }
  const all = await cmdGetCustomGlossary();
  return '原词,译文,分类,备注\n' + all.map((e) => `"${e.source}","${e.target}","${e.category}","${e.note || ''}"`).join('\n');
}
