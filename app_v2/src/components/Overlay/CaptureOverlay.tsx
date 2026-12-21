/**
 * CaptureOverlay — Ultra-fast invisible selection mask with instant in-place translation overlay.
 *
 * Performance-optimised flow (<200ms end-to-end):
 *  1. Hotkey -> Rust hides main window and expands transparent always-on-top selection window (0ms image transfer delay)
 *  2. User draws selection rect directly over real screen (spotlight mask + crosshair guides + corner brackets)
 *  3. On mouse release: Rust crops the pre-captured desktop BMP at the exact physical rect (<1ms)
 *     — physical scale is derived from BMP÷viewport geometry so mixed-DPI monitors map correctly
 *  4. Feed tiny region BMP to persistent RapidOCR daemon (<80ms) + sample background colors
 *  5. Render in-place translated text blocks directly at exact original screen coordinates
 *  6. Right-click or Esc to dismiss and restore main window (unless pinned)
 */
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import {
  cmdBeginCapture,
  cmdShowOverlay,
  cmdCloseOverlay,
  cmdRegionOcrLayout,
  cmdWatchTick,
  cmdCopyRegionImage,
  cmdSaveRegionImage,
  cmdSaveComposedImage,
  cmdCopyComposedImage,
  cmdGetRegionImageBase64,
  cmdHoverLookup,
  cmdTranslatePhrasesStyled,
  cmdLlmBatchRefine,
  cmdUniversalTranslate,
  cmdSnapRegion,
  cmdSaveCaptureSession,
  cmdOpenPin,
  saveTranslationHistory,
  isTauri,
} from '../../services/tauri';
import { matchesHotkey } from '../../services/hotkeys';
import { speakText, stopSpeech } from "../../services/tts";
import {
  estimateDenseProseColumnWidths,
  estimateDenseProseFontSizes,
  estimateDenseRowFontHeights,
  estimateSafeErasePadding,
  estimateSameRowRightLimits,
  resolveAABBCollisions,
} from '../../services/overlayLayout';
import { detectSpeechLang } from '../../services/langDetect';
import { buildCaptureEngineChoices, flattenCaptureEngineChoices, isCaptureOnlineEngine, resolveCaptureLlmConfig } from '../../services/engineOptions';
import { translateCaptureOnline } from '../../services/captureTranslation';
import type { OverlayBlock, OverlayResult, LanguageCode, TranslationResult } from '../../services/types';
import { useSettingsStore } from '../../stores/useSettingsStore';
import { CheatSheetModal } from './CheatSheetModal';
import {
  OverlayBlockCard,
  OverlayErasePlate,
  clampCardScale,
  measureTextWidth,
  type OverlayBackdropMode,
} from './OverlayBlockCard';
import { drawOverlaySnapshot, serializeOverlayRegion } from '../../services/overlaySnapshot';
import { SnippingToolbar, type AnnotationTool } from './SnippingToolbar';
import { memoKey, memoGet, memoPut, clearTranslationMemo } from './translationMemo';
import { YoudaoResultPanel } from './YoudaoResultPanel';
import { PipelineDiagnostics } from './PipelineDiagnostics';
import {
  classifyTranslationFailure,
  hasUsableTranslation,
  isSuccessfulLlmTier,
  shouldRefineCandidate,
  type PipelineDiagnosticsData,
} from '../../services/pipelineDiagnostics';
import { translatePhrasesProgressively, withDeadline } from '../../services/progressiveTranslation';

export interface AnnotationItem {
  id: string;
  type: AnnotationTool;
  color: string;
  strokeWidth: number;
  points?: { x: number; y: number }[];
  start?: { x: number; y: number };
  end?: { x: number; y: number };
  text?: string;
  x?: number;
  y?: number;
}

interface CaptureOverlayProps {
  isOpen: boolean;
  onClose: () => void;
  onSendToMainWindow?: (text: string) => void;
  /** Open directly in frozen-frame hover-lookup mode (global Ctrl+Alt+H). */
  openInHoverMode?: boolean;
}

/** Normalised selection rectangle in logical (overlay CSS) pixels. */
interface SelRect { x: number; y: number; width: number; height: number }

/** One hover-lookup bubble / pinned lookup card. */
interface HoverHit { x: number; y: number; width: number; height: number; text: string; translated: string; tier: string }

/** One deduplicated real-time subtitle entry captured during region watch mode. */
interface WatchFeedItem {
  id: string;
  timestamp: string;
  original: string;
  translated: string;
  key: string;
}

interface OverlaySession {
  status: 'open' | 'closing' | 'close-failed';
}

interface WatchTick {
  overlaySession: OverlaySession;
  cancelled: boolean;
  processEpoch?: number;
  restoringOverlay?: boolean;
  refreshAfterRestore?: () => void;
}

const MAX_WATCH_FEED_ITEMS = 30;

function formatWatchTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function computeWatchHudPosition(
  sel: SelRect | null,
  vw: number,
  vh: number,
  collapsed: boolean,
): { left: number; top: number; width: number } {
  const margin = 12;
  const width = Math.min(collapsed ? 276 : 344, Math.max(220, vw - margin * 2));
  const estH = collapsed ? 46 : 276;
  const clampLeft = (x: number) => Math.round(Math.max(margin, Math.min(vw - width - margin, x)));
  const clampTop = (y: number) => Math.round(Math.max(margin, Math.min(vh - estH - margin, y)));

  if (!sel || sel.width <= 0 || sel.height <= 0) {
    return { left: clampLeft(vw - width - 16), top: clampTop(16), width };
  }

  // 1. Prefer right of watched selection
  const rightX = sel.x + sel.width + 14;
  if (rightX + width <= vw - margin) {
    return { left: Math.round(rightX), top: clampTop(sel.y), width };
  }
  // 2. Otherwise left of watched selection
  const leftX = sel.x - width - 14;
  if (leftX >= margin) {
    return { left: Math.round(leftX), top: clampTop(sel.y), width };
  }
  // 3. Otherwise above watched selection
  const topY = sel.y - estH - 14;
  if (topY >= margin) {
    return { left: clampLeft(sel.x), top: Math.round(topY), width };
  }
  // 4. Otherwise below watched selection (clear of toolbar)
  const bottomY = sel.y + sel.height + 96;
  if (bottomY + estH <= vh - margin) {
    return { left: clampLeft(sel.x + sel.width - width), top: Math.round(bottomY), width };
  }
  // 5. Fallback for fullscreen selection: top-right corner
  return { left: clampLeft(vw - width - 16), top: clampTop(16), width };
}

export type StructuredTableFormat = 'markdown' | 'tsv';

/**
 * 将截图识别块按空间位置自动聚类为行列结构，导出为 Markdown 表格或 Excel 可直接粘贴的 TSV。
 *
 * 聚类规则：
 * 1. 计算每个块的纵向中心 `cy = logicalY + max(logicalH, 12) / 2`，按 `cy` 从上到下排序；
 * 2. 若当前块 `cy` 与上一行平均 `cy` 之差不超过动态行高容差 `max(8, avgH * 0.55)`，归入同行；
 * 3. 同行内按 `logicalX` 从左到右排序，自动补齐较短行的空单元格。
 */
export function formatBlocksAsStructuredTable(
  blocks: readonly OverlayBlock[],
  format: StructuredTableFormat = 'markdown',
  options?: { textMode?: 'translated' | 'original' | 'bilingual' }
): string {
  const mode = options?.textMode ?? 'translated';
  const normalized = blocks
    .map((b) => {
      const orig = (b.original || '').replace(/[\r\n\t]+/g, ' ').trim();
      const trans = (b.translated || '').replace(/[\r\n\t]+/g, ' ').trim();
      let cell = trans || orig;
      if (mode === 'original') {
        cell = orig || trans;
      } else if (mode === 'bilingual' && orig && trans && orig !== trans) {
        cell = `${orig} (${trans})`;
      }
      const h = Math.max(b.logicalH || 0, 12);
      const cy = (b.logicalY || 0) + h / 2;
      return {
        x: b.logicalX || 0,
        y: b.logicalY || 0,
        h,
        cy,
        cell,
      };
    })
    .filter((item) => item.cell.length > 0);

  if (normalized.length === 0) return '';

  normalized.sort((a, b) => (a.cy !== b.cy ? a.cy - b.cy : a.x - b.x));

  const rows: { avgCy: number; avgH: number; items: typeof normalized }[] = [];
  for (const item of normalized) {
    const lastRow = rows[rows.length - 1];
    if (lastRow) {
      const tolerance = Math.max(8, ((lastRow.avgH + item.h) / 2) * 0.55);
      if (Math.abs(item.cy - lastRow.avgCy) <= tolerance) {
        const count = lastRow.items.length;
        lastRow.avgCy = (lastRow.avgCy * count + item.cy) / (count + 1);
        lastRow.avgH = (lastRow.avgH * count + item.h) / (count + 1);
        lastRow.items.push(item);
        continue;
      }
    }
    rows.push({ avgCy: item.cy, avgH: item.h, items: [item] });
  }

  let maxCols = 1;
  const grid = rows.map((row) => {
    row.items.sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
    const cells = row.items.map((it) => it.cell);
    if (cells.length > maxCols) maxCols = cells.length;
    return cells;
  });

  const paddedGrid = grid.map((cells) => {
    if (cells.length >= maxCols) return cells;
    return [...cells, ...Array.from({ length: maxCols - cells.length }, () => '')];
  });

  if (format === 'tsv') {
    return paddedGrid.map((cells) => cells.join('\t')).join('\n');
  }

  const escapeMd = (cell: string) => cell.replace(/\|/g, '\\|');
  const formatRow = (cells: string[]) => `| ${cells.map(escapeMd).join(' | ')} |`;
  const separator = `| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`;
  const lines = [formatRow(paddedGrid[0]), separator, ...paddedGrid.slice(1).map(formatRow)];
  return lines.join('\n');
}

type Phase =
  | 'idle'          // not open
  | 'selecting'     // invisible mask open, user drawing selection
  | 'adjusting'     // selection frozen: resize handles / move / arrow-key nudge
  | 'hovering'      // frozen-frame hover lookup: rest the cursor on text
  | 'processing'    // region capture + OCR + translate running
  | 'overlay';      // transparent overlay displaying in-place translated blocks

const TARGET_LANG_OPTIONS: { code: LanguageCode; label: string }[] = [
  { code: 'zh-CN', label: '中' },
  { code: 'en', label: '英' },
  { code: 'ja', label: '日' },
  { code: 'ko', label: '韩' },
  { code: 'de', label: '德' },
  { code: 'fr', label: '法' },
  { code: 'es', label: '西' },
  { code: 'ru', label: '俄' },
  { code: 'zh-TW', label: '繁' },
  { code: 'it', label: '意' },
  { code: 'pt', label: '葡' },
  { code: 'ar', label: '阿' },
  { code: 'th', label: '泰' },
  { code: 'vi', label: '越' },
];

/** 8 resize handles around the adjusting rect: four corners + four edge midpoints. */
const ADJUST_HANDLES: { id: string; style: React.CSSProperties }[] = [
  { id: 'nw', style: { left: -5, top: -5 } },
  { id: 'n', style: { left: '50%', top: -5, marginLeft: -5 } },
  { id: 'ne', style: { right: -5, top: -5 } },
  { id: 'e', style: { right: -5, top: '50%', marginTop: -5 } },
  { id: 'se', style: { right: -5, bottom: -5 } },
  { id: 's', style: { left: '50%', bottom: -5, marginLeft: -5 } },
  { id: 'sw', style: { left: -5, bottom: -5 } },
  { id: 'w', style: { left: -5, top: '50%', marginTop: -5 } },
];

const HANDLE_CURSOR: Record<string, string> = {
  nw: 'nwse-resize', n: 'ns-resize', ne: 'nesw-resize', e: 'ew-resize',
  se: 'nwse-resize', s: 'ns-resize', sw: 'nesw-resize', w: 'ew-resize',
};

/** Hit-test a logical point against a selection rect (inclusive edges). */
const pointInRect = (p: { x: number; y: number }, r: SelRect): boolean =>
  p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;

/** Native crops take integer CSS coordinates. Keep both edges of the selected area. */
function encloseSelection(rect: SelRect): SelRect {
  const x = Math.floor(rect.x);
  const y = Math.floor(rect.y);
  return {
    x, y,
    width: Math.ceil(rect.x + rect.width) - x,
    height: Math.ceil(rect.y + rect.height) - y,
  };
}

/** Last processed selection rect (module scope: survives overlay re-opens),
 *  powering the R key "repeat last region" and the region-watch monitor.
 *  Mirrored into localStorage so R keeps working across app restarts. */
let LAST_SELECTION: SelRect | null = (() => {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem('catwalk_last_selection');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.x === 'number' && typeof parsed?.width === 'number') return parsed;
      }
    }
  } catch { /* corrupted entry — start fresh */ }
  return null;
})();

/** Test-only: clear module-level selection recall so specs start from a clean slate.
 *  `LAST_SELECTION` lives outside React, so unmounting a component does not reset it
 *  and one spec's selection can otherwise leak into the next. */
export function __resetLastSelectionForTests() {
  LAST_SELECTION = null;
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem('catwalk_last_selection');
  } catch { /* storage unavailable */ }
}

function rememberLastSelection(rect: SelRect) {
  LAST_SELECTION = { ...rect };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('catwalk_last_selection', JSON.stringify(LAST_SELECTION));
    }
  } catch { /* storage unavailable — in-memory only */ }
}

export { memoKey, memoGet, memoPut, __clearTranslationMemoForTests } from './translationMemo';

/** 归一化文本键用于模糊容错匹配，消除标点、序号或路径转义的微小偏差 */
function normalizeKeyForMatching(text: string): string {
  let s = text.trim();
  s = s.replace(/^[•·\-*▪※●]\s*/, '');
  s = s.replace(/^(\d+|[\(\[]\d+[\)\]])[\.、:：\s]+/, '');
  s = s.replace(/[:：;；.。!！\s]+$/, '');
  return s.replace(/\\\//g, '/').trim().toLowerCase();
}

/** 从翻译结果 map 中智能查找最佳匹配文本 */
function findBestTranslationMatch(phrase: string, map: Record<string, string>): string | undefined {
  const p = phrase.trim();
  if (!p) return undefined;
  if (map[p]) return map[p];
  if (map[p.toLowerCase()]) return map[p.toLowerCase()];
  const unescaped = p.replace(/\\\//g, '/');
  if (map[unescaped]) return map[unescaped];

  const normOrig = normalizeKeyForMatching(p);
  if (!normOrig) return undefined;

  for (const [k, v] of Object.entries(map)) {
    if (normalizeKeyForMatching(k) === normOrig && v && v.trim()) {
      return v;
    }
  }

  for (const [k, v] of Object.entries(map)) {
    const normK = normalizeKeyForMatching(k);
    if (normK && (normOrig.includes(normK) || normK.includes(normOrig)) && v && v.trim()) {
      const minLen = Math.min(normOrig.length, normK.length);
      const maxLen = Math.max(normOrig.length, normK.length);
      if (minLen / maxLen >= 0.6) {
        return v;
      }
    }
  }
  return undefined;
}

/** Region-watch refresh interval default (ms); user-configurable 1000–10000. */
const WATCH_INTERVAL_MS = 3000;

export const CaptureOverlay: React.FC<CaptureOverlayProps> = ({
  isOpen,
  onClose,
  onSendToMainWindow,
  openInHoverMode = false,
}) => {
  const { settings, setCaptureEngine, setOverlayViewMode } = useSettingsStore();

  // 自定义词库指纹(djb2):词库增删改后翻译 memo 缓存整体失效,
  // 与 Rust 侧翻译记忆的 ensure_glossary 守卫语义一致
  const glossaryFp = React.useMemo(() => {
    const items = settings.customDictItems;
    if (!items || items.length === 0) return '';
    let h = 5381;
    for (const it of items) {
      const s = `${it.original}|${it.translated}|`;
      for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    }
    return `g${h}`;
  }, [settings.customDictItems]);
  const enableAabb = settings.enableAabbAvoidance ?? true;
  // Region-watch refresh interval (user-configurable, clamped 1000–10000ms)
  const watchIntervalMs = Math.min(10000, Math.max(1000, settings.watchIntervalMs ?? WATCH_INTERVAL_MS));
  const watchIntervalSec = Math.round(watchIntervalMs / 100) / 10;

  const activeTheme = settings.appearance?.theme || 'system';
  const isSystemLight = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches;
  const isLight = activeTheme === 'light' || (activeTheme === 'system' && isSystemLight);

  const [phase, setPhase] = useState<Phase>('idle');
  const [vw, setVw] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1920));
  const [vh, setVh] = useState(() => (typeof window !== 'undefined' ? window.innerHeight : 1080));
  const [altPreview, setAltPreview] = useState(false);
  const [toolbarSize, setToolbarSize] = useState<{ width: number; height: number }>({ width: 480, height: 78 });
  const captureScaleRef = useRef(1);
  const readViewport = useCallback((): [
    scaleFactor: number, width: number | undefined, height: number | undefined,
  ] => {
    if (typeof window === 'undefined') return [captureScaleRef.current, undefined, undefined];
    const { devicePixelRatio, innerWidth, innerHeight } = window;
    const scale = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
      ? devicePixelRatio : captureScaleRef.current;
    return [scale, innerWidth, innerHeight];
  }, []);
  const [selectedEngine, setSelectedEngine] = useState<string>(settings.captureEngine || 'auto');
  const [targetLang, setTargetLang] = useState<LanguageCode>('auto');

  const memoConfigFp = React.useMemo(
    () =>
      JSON.stringify([
        settings.llmConfig?.id || settings.llmConfig?.model || '',
        (settings.llmConfigs || []).filter((c) => c.enabled !== false).map((c) => `${c.id}:${c.model}:${c.endpoint}`),
        settings.onlineEngines,
        settings.translationTiers,
        settings.enableLlmProgressiveRefine,
      ]),
    [settings.llmConfig, settings.llmConfigs, settings.onlineEngines, settings.translationTiers, settings.enableLlmProgressiveRefine]
  );
  const prevMemoConfigFpRef = useRef(memoConfigFp);
  useEffect(() => {
    if (prevMemoConfigFpRef.current !== memoConfigFp) {
      prevMemoConfigFpRef.current = memoConfigFp;
      clearTranslationMemo();
    }
  }, [memoConfigFp]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setVw(window.innerWidth);
      setVh(window.innerHeight);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!isOpen || phase !== 'overlay') {
      setAltPreview(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (textAnnotationDraftRef.current) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl && (targetEl.tagName === 'INPUT' || targetEl.tagName === 'TEXTAREA' || targetEl.isContentEditable)) {
        return;
      }
      if (e.key === 'Alt') setAltPreview(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltPreview(false);
    };
    const onBlur = () => setAltPreview(false);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [isOpen, phase]);

  // 速赢 5: Pin 锁定状态
  const [isPinned, setIsPinned] = useState(false);

  // 速赢 3: 降级提示关闭状态
  const [bannerDismissed, setBannerDismissed] = useState(false);

  // Selection box state (logical CSS pixels)
  const [startPos, setStartPos] = useState<{ x: number; y: number } | null>(null);
  const [currPos, setCurrPos] = useState<{ x: number; y: number } | null>(null);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // ── Adjust mode: released rect stays frozen for resize/move/nudge before
  // recognition (captureReleaseAction='adjust'). adjustHandle tracks which of
  // the 8 handles (or 'move') is being dragged; adjustStart anchors the gesture.
  const [adjustRect, setAdjustRect] = useState<SelRect | null>(null);
  const [adjustHandle, setAdjustHandle] = useState<string | null>(null);
  const adjustStartRef = useRef<{ mx: number; my: number; rect: SelRect } | null>(null);

  // ── 5大标注工具状态 (矩形/箭头/画笔/马赛克/文字) ─────────────────────────
  const [activeTool, setActiveTool] = useState<AnnotationTool>(null);
  const [annotationColor, setAnnotationColor] = useState<string>('#ef4444');
  const [annotationStrokeWidth, setAnnotationStrokeWidth] = useState<number>(3);
  const [annotations, setAnnotations] = useState<AnnotationItem[]>([]);
  const [drawingAnnotation, setDrawingAnnotation] = useState<AnnotationItem | null>(null);
  const drawingAnnotationRef = useRef<AnnotationItem | null>(null);
  const [textAnnotationDraft, setTextAnnotationDraft] = useState<{ x: number; y: number; text: string } | null>(null);
  const textAnnotationDraftRef = useRef<{ x: number; y: number; text: string } | null>(null);
  textAnnotationDraftRef.current = textAnnotationDraft;
  const textAnnotationInputRef = useRef<HTMLInputElement | null>(null);

  const commitTextAnnotationDraft = useCallback(
    (draftOverride?: { x: number; y: number; text: string } | null) => {
      const draft = draftOverride !== undefined ? draftOverride : textAnnotationDraftRef.current;
      if (!draft) return;
      const trimmed = draft.text.trim();
      if (trimmed) {
        setAnnotations((prev) => {
          const baseId = 'ann_' + Date.now();
          const id = prev.some((a) => a.id === baseId) ? `${baseId}_${prev.length}` : baseId;
          return [
            ...prev,
            {
              id,
              type: 'text',
              color: annotationColor,
              strokeWidth: annotationStrokeWidth,
              text: trimmed,
              x: draft.x,
              y: draft.y,
            },
          ];
        });
      }
      textAnnotationDraftRef.current = null;
      setTextAnnotationDraft(null);
    },
    [annotationColor, annotationStrokeWidth]
  );

  const cancelTextAnnotationDraft = useCallback(() => {
    textAnnotationDraftRef.current = null;
    setTextAnnotationDraft(null);
  }, []);

  useEffect(() => {
    if (activeTool !== 'text' || (phase !== 'adjusting' && phase !== 'overlay')) {
      textAnnotationDraftRef.current = null;
      setTextAnnotationDraft(null);
    }
  }, [activeTool, phase]);

  useEffect(() => {
    if (textAnnotationDraft) {
      textAnnotationInputRef.current?.focus();
    }
  }, [textAnnotationDraft?.x, textAnnotationDraft?.y]);

  // ── OCR 提取文本浮窗状态 ────────────────────────────────────────────────
  const [ocrModalText, setOcrModalText] = useState<string | null>(null);

  // ── 快慢双流渐进精翻状态 (Stage-3 AI 异步润色中) ──────────────────────────
  const [isAiRefining, setIsAiRefining] = useState(false);

  // ── Shift+drag multi-select: additional rects queued up, Enter processes all.
  const [pendingRects, setPendingRects] = useState<SelRect[]>([]);

  // ── Double-click snap busy indicator.
  const [snapping, setSnapping] = useState(false);
  // mousemove 高频路径读取 snapping 用 ref，避免把它加进 onMouseMove 依赖
  const snappingRef = useRef(false);

  // ── Cheat sheet modal (?/F1).
  const [cheatOpen, setCheatOpen] = useState(false);
  const cheatOpenRef = useRef(false);

  // ── Robustness: actionable toast (retry stage-1), per-card context menu,
  // cancelable processing (epoch guard), double-Esc force close.
  const [actionToast, setActionToast] = useState<{ message: string; actionLabel: string; onAction: () => void } | null>(null);
  const actionToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const processEpochRef = useRef(0);
  // 前台 3D/CG 软件自动识别（每次截图开始时由 Rust 下发，划词期间生效）
  const detectedPresetRef = useRef<{ preset: string; appName: string } | null>(null);
  const lastEscTsRef = useRef(0);
  const [cardMenu, setCardMenu] = useState<{ blockIndex: number; x: number; y: number } | null>(null);
  const [editingCard, setEditingCard] = useState<{
    blockIndex: number;
    original: string;
    translated: string;
    retranslating?: boolean;
  } | null>(null);
  const [dismissedBlockIndexes, setDismissedBlockIndexes] = useState<number[]>([]);

  // ── Reading experience: source/translation view cycle, per-card zoom,
  // active-card tracking for keyboard actions, real rendered card heights.
  const [cardViewMode, setCardViewMode] = useState<'translated' | 'original' | 'bilingual'>('translated');
  const [backdropMode, setBackdropMode] = useState<OverlayBackdropMode>('seamless');
  const [globalFontScale, setGlobalFontScale] = useState<number>(1.0);
  const [cardScales, setCardScales] = useState<Record<number, number>>({});
  const [renderedSizes, setRenderedSizes] = useState<Record<number, { width: number; height: number }>>({});
  // Only a fresh OCR layout replaces card identity. Collision avoidance can
  // move logicalX/Y after ResizeObserver fires; those derived coordinates must
  // never become React keys or the card remounts and loses its local state.
  const [cardLayoutGeneration, setCardLayoutGeneration] = useState(0);
  const [activeBlockIdx, setActiveBlockIdx] = useState<number | null>(null);

  // ── Hover lookup (frozen-frame word taking): debounced OCR at the cursor.
  const [hoverBubble, setHoverBubble] = useState<HoverHit | null>(null);
  const [pinnedLookups, setPinnedLookups] = useState<HoverHit[]>([]);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverEpochRef = useRef(0);
  const hoverBusyRef = useRef(false);

  // Recognition & translation result
  const [overlayResult, setOverlayResult] = useState<OverlayResult | null>(null);
  const overlayResultRef = useRef<OverlayResult | null>(null);
  overlayResultRef.current = overlayResult;
  const [emptyNotice, setEmptyNotice] = useState<string | null>(null);
  const [feedbackToast, setFeedbackToast] = useState<string | null>(null);

  // Progressive stage-2 state: translations streaming into already-rendered cards
  const [translatingProgress, setTranslatingProgress] = useState<{ done: number; total: number } | null>(null);
  const [pipelineDiagnostics, setPipelineDiagnostics] = useState<PipelineDiagnosticsData>({});
  const lastCaptureMsRef = useRef<number | undefined>(undefined);

  // ── Region watch mode: pin the last selection and auto re-OCR + re-translate
  // every few seconds (game HP bars, live chat, streaming logs...). ──────────
  const [watchMode, setWatchMode] = useState(false);
  const watchModeRef = useRef(false);
  const [watchPaused, setWatchPaused] = useState(false);
  const watchPausedRef = useRef(false);
  const [watchHudCollapsed, setWatchHudCollapsed] = useState(false);
  const [watchFeed, setWatchFeed] = useState<WatchFeedItem[]>([]);
  const [watchExported, setWatchExported] = useState(false);
  const [watchCopiedId, setWatchCopiedId] = useState<string | null>(null);
  const watchTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const watchExportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchFeedListRef = useRef<HTMLDivElement | null>(null);
  const watchSeqRef = useRef(0);
  const watchTickRef = useRef<WatchTick | null>(null);
  const watchViewportRef = useRef<ReturnType<typeof readViewport> | null>(null);
  const watchQuietFailuresRef = useRef(0);
  const lastWatchTextRef = useRef<string | null>(null);

  const appendWatchFeedBlocks = useCallback((blocks: OverlayBlock[]) => {
    if (!blocks || blocks.length === 0) return;
    const now = Date.now();
    const ts = formatWatchTime(now);
    const candidates: Array<{ original: string; translated: string; key: string }> = [];
    for (const b of blocks) {
      const orig = (b.original || '').trim();
      if (!orig) continue;
      const trans = (!b.translationFailed && b.translated?.trim()) || orig;
      const key = `${orig}::${trans}`;
      candidates.push({ original: orig, translated: trans, key });
    }
    if (candidates.length === 0) return;
    setWatchFeed((prev) => {
      const seen = new Set(prev.map((item) => item.key));
      const added: WatchFeedItem[] = [];
      for (const c of candidates) {
        if (seen.has(c.key)) continue;
        seen.add(c.key);
        watchSeqRef.current += 1;
        added.push({
          id: `watch_${watchSeqRef.current}_${now}`,
          timestamp: ts,
          original: c.original,
          translated: c.translated,
          key: c.key,
        });
      }
      if (added.length === 0) return prev;
      return [...prev, ...added].slice(-MAX_WATCH_FEED_ITEMS);
    });
  }, []);

  useEffect(() => {
    if (watchHudCollapsed || watchFeed.length === 0) return;
    const el = watchFeedListRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [watchFeed.length, watchHudCollapsed]);

  // ── Display mode: 'cover' = in-place translated cards over the original text
  // (default) | 'panel' = Youdao-style — keep the original text visible on
  // screen with dashed outlines, and show a result panel (source on top,
  // translation below, toolbar) docked next to the selection. ────────────────
  const [displayMode, setDisplayMode] = useState<'cover' | 'panel'>(
    (settings.overlayViewMode === 'tooltip' || settings.overlayViewMode === 'panel') ? 'panel' : 'cover'
  );
  const displayModeRef = useRef<'cover' | 'panel'>(displayMode);
  const [hoverBlockIndex, setHoverBlockIndex] = useState<number | null>(null);
  const [structuredTableFormat, setStructuredTableFormat] = useState<StructuredTableFormat>('markdown');

  const containerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false);
  const overlaySessionRef = useRef<OverlaySession | null>(null);
  const pendingNativeCloseRef = useRef<Promise<void> | null>(null);
  const closeNativeOverlay = useCallback(() => {
    // Native close is idempotent. Keep both attempts in the same promise so
    // an immediate reopen cannot race the retry and close the new overlay.
    const pending = cmdCloseOverlay().catch((error) => {
      console.warn('[CaptureOverlay] Retrying native close:', error);
      return cmdCloseOverlay();
    });
    pendingNativeCloseRef.current = pending;
    return pending;
  }, []);

  // Dense-text safety: when several OCR lines land close together the in-place
  // translated cards would overlap each other — resolve AABB collisions once per
  // result. `__i` carries the original overlayResult index through the internal
  // sort so per-card actions (context menu / retry) address the right block.
  const displayBlocks = React.useMemo(() => {
    if (!overlayResult || overlayResult.blocks.length === 0) {
      return [] as (OverlayBlock & { __i: number; fontLineHeight: number; proseFontSize?: number })[];
    }
    const fontLineHeights = estimateDenseRowFontHeights(overlayResult.blocks);
    const columnWidths = estimateDenseProseColumnWidths(overlayResult.blocks, fontLineHeights);
    const sameRowLimits = estimateSameRowRightLimits(overlayResult.blocks);
    const layoutBlocks = overlayResult.blocks.map((block, i) => {
      const colW = columnWidths[i];
      const rowW = sameRowLimits[i];
      const mergedMaxWidth = colW !== undefined && rowW !== undefined
        ? Math.min(colW, rowW)
        : (colW ?? rowW);
      return {
        ...block,
        layoutMaxWidth: mergedMaxWidth,
        layoutRight: overlayResult.selectionW > 0
          ? overlayResult.selectionX + overlayResult.selectionW : undefined,
        layoutTop: overlayResult.selectionH > 0 ? overlayResult.selectionY : undefined,
        layoutBottom: overlayResult.selectionH > 0
          ? overlayResult.selectionY + overlayResult.selectionH : undefined,
      };
    });
    const proseFontSizes = estimateDenseProseFontSizes(
      layoutBlocks, fontLineHeights, vw, measureTextWidth, cardViewMode === 'original',
    );
    const erasePaddings = estimateSafeErasePadding(overlayResult.blocks);
    const kept = layoutBlocks
      .map((block, i) => {
        const real = renderedSizes[i];
        const aabbH = real?.height && real.height > block.logicalH ? real.height : block.logicalH;
        const aabbW = real?.width && real.width > block.logicalW ? real.width : block.logicalW;
        return {
          ...block, aabbH, aabbW, fontLineHeight: fontLineHeights[i], proseFontSize: proseFontSizes[i], __i: i,
          sourceX: block.sourceX ?? block.logicalX,
          sourceY: block.sourceY ?? block.logicalY,
          sourceW: block.sourceW ?? block.logicalW,
          sourceH: block.sourceH ?? block.logicalH,
          erasePadding: erasePaddings[i],
        };
      })
      .filter((b) => !dismissedBlockIndexes.includes(b.__i));
    if (!enableAabb) return kept;
    return resolveAABBCollisions(kept, vw, vh, 4, {
      top: overlayResult.selectionY,
      bottom: overlayResult.selectionY + overlayResult.selectionH,
      left: overlayResult.selectionX,
      right: overlayResult.selectionX + overlayResult.selectionW,
    });
  }, [overlayResult, enableAabb, dismissedBlockIndexes, renderedSizes, cardViewMode, vw, vh]);

  // 定时器持有引用：连续 showFeedback 时先清旧 timer，
  // 防止新 toast 被上一个 toast 的定时器提前清除
  const feedbackToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const emptyNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showFeedback = (msg: string) => {
    setFeedbackToast(msg);
    if (feedbackToastTimerRef.current) clearTimeout(feedbackToastTimerRef.current);
    feedbackToastTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setFeedbackToast(null);
    }, 2200);
  };

  /** 生效词库：自动识别开启且检测到前台 CG 软件时优先其专业词库，否则用默认词库 */
  const effectivePreset = () =>
    (useSettingsStore.getState().settings.autoDetectPreset !== false && detectedPresetRef.current?.preset) ||
    settings.defaultPreset ||
    'blender';

  // OCR correction only uses a lexicon when foreground-app detection actually
  // identified the captured application; the default translation preset alone
  // is not evidence that the screenshot came from that application.
  const detectedOcrPreset = () =>
    useSettingsStore.getState().settings.autoDetectPreset !== false
      ? detectedPresetRef.current?.preset
      : undefined;

  /** Clipboard write that awaits and reports failures instead of fire-and-forget. */
  const copyTextSafely = useCallback(async (text: string, okMsg?: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showFeedback(okMsg || '📋 已复制到剪贴板');
    } catch {
      showFeedback('⚠️ 复制失败：剪贴板暂不可用');
    }
  }, []);

  const handleCopyStructuredTable = useCallback(
    async (overrideFormat?: StructuredTableFormat) => {
      if (!overlayResult || overlayResult.blocks.length < 2) return;
      const activeBlocks = overlayResult.blocks.filter((_, idx) => !dismissedBlockIndexes.includes(idx));
      const sourceBlocks = activeBlocks.length >= 2 ? activeBlocks : overlayResult.blocks;
      const fmt = overrideFormat ?? structuredTableFormat;
      const tableText = formatBlocksAsStructuredTable(sourceBlocks, fmt, { textMode: cardViewMode });
      if (!tableText) {
        showFeedback('暂无可导出为表格的识别内容');
        return;
      }
      const okMsg =
        fmt === 'tsv'
          ? '📊 已复制 Excel TSV 表格到剪贴板！'
          : '📊 已复制 Markdown 表格到剪贴板！';
      await copyTextSafely(tableText, okMsg);
    },
    [overlayResult, dismissedBlockIndexes, structuredTableFormat, cardViewMode, copyTextSafely]
  );

  /** Toast with an inline action button (e.g. stage-1 retry). Auto-expires in 5s. */
  const showActionToast = useCallback((t: { message: string; actionLabel: string; onAction: () => void }) => {
    if (actionToastTimerRef.current) clearTimeout(actionToastTimerRef.current);
    setActionToast(t);
    actionToastTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setActionToast(null);
    }, 5000);
  }, []);

  const cancelProcessing = useCallback(() => {
    // Invalidate any in-flight recognition result and return to the frozen rect
    processEpochRef.current += 1;
    setPhase((p) => (p === 'processing' ? ((settings.captureReleaseAction ?? 'auto') === 'adjust' && adjustRect ? 'adjusting' : 'selecting') : p));
    if ((settings.captureReleaseAction ?? 'auto') !== 'adjust') {
      setAdjustRect(null);
    }
  }, [adjustRect, settings.captureReleaseAction]);

  /** Hover lookup: OCR the line under the cursor, translate it, show a bubble. */
  const doHoverLookup = useCallback(async (x: number, y: number) => {
    if (hoverBusyRef.current) return;
    hoverBusyRef.current = true;
    const epoch = ++hoverEpochRef.current;
    try {
      const line = await withDeadline(cmdHoverLookup(x, y, ...readViewport()), 30_000, '文字识别超时');
      if (!mountedRef.current || epoch !== hoverEpochRef.current) return;
      if (!line || !line.text || line.text.trim().length < 2) {
        setHoverBubble(null);
        return;
      }
      let translated = '';
      let tier = '';
      try {
        const res = await withDeadline(cmdUniversalTranslate({
          text: line.text,
          sourceLang: 'auto',
          targetLang,
          preset: selectedEngine !== 'auto' ? selectedEngine : effectivePreset(),
          llmConfig: resolveCaptureLlmConfig(settings, selectedEngine),
          llmConfigs: settings.llmConfigs,
          presetDicts: settings.presetDicts,
          onlineEngines: settings.onlineEngines,
          translationTiers: settings.translationTiers,
          forcedEngine: selectedEngine === 'auto' ? undefined : selectedEngine,
          baiduAppId: settings.baiduAppId,
          baiduSecret: settings.baiduSecret,
          baiduLlmApiKey: settings.baiduLlmApiKey,
          deeplApiKey: settings.deeplApiKey,
          deeplCustomUrl: settings.deeplCustomUrl,
          volcengineAccessKey: settings.volcengineAccessKey,
          volcengineSecretKey: settings.volcengineSecretKey,
          yandexApiKey: settings.yandexApiKey,
          yandexFolderId: settings.yandexFolderId,
        }), 30_000, '翻译请求超时');
        translated = res.mainTranslation || '';
        tier = res.engines.find((entry) => entry.translated === translated)?.sourceTier || '';
      } catch { /* show the original text only */ }
      if (!mountedRef.current || epoch !== hoverEpochRef.current) return;
      setHoverBubble({
        x: line.x, y: line.y, width: line.width, height: line.height,
        text: line.text, translated, tier,
      });
    } catch {
      // transient OCR failure — the next hover retries
    } finally {
      if (epoch === hoverEpochRef.current) hoverBusyRef.current = false;
    }
  }, [readViewport, targetLang, selectedEngine, settings]);

  useEffect(() => {
    // The component stays mounted between captures. A previous frame's hover
    // must neither block the new frame nor publish when it eventually returns.
    hoverEpochRef.current += 1;
    hoverBusyRef.current = false;
    setHoverBubble(null);
  }, [isOpen, targetLang, selectedEngine]);

  useEffect(() => {
    if (settings.captureEngine) {
      setSelectedEngine(settings.captureEngine);
    }
  }, [settings.captureEngine]);

  // The component stays mounted between captures. Switch ownership at commit
  // time so pending native work cannot reopen a closed or replaced overlay.
  useLayoutEffect(() => {
    mountedRef.current = isOpen;
    if (!isOpen) return;
    overlaySessionRef.current = { status: 'open' };
    return () => {
      mountedRef.current = false;
      overlaySessionRef.current = null;
    };
  }, [isOpen, openInHoverMode]);

  // 卸载兜底清理（生产常驻不触发，测试环境/热重载会卸载）：
  // 防止 toast 定时器在环境销毁后仍 setState
  useEffect(() => {
    return () => {
      mountedRef.current = false;
      processEpochRef.current += 1;
      hoverEpochRef.current += 1;
      watchModeRef.current = false;
      watchPausedRef.current = false;
      if (feedbackToastTimerRef.current) clearTimeout(feedbackToastTimerRef.current);
      if (emptyNoticeTimerRef.current) clearTimeout(emptyNoticeTimerRef.current);
      if (actionToastTimerRef.current) clearTimeout(actionToastTimerRef.current);
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      if (watchTimerRef.current) clearInterval(watchTimerRef.current);
      if (watchExportTimerRef.current) clearTimeout(watchExportTimerRef.current);
      if (watchCopyTimerRef.current) clearTimeout(watchCopyTimerRef.current);
    };
  }, []);

  // ── Open / close lifecycle ───────────────────────────────────────────────────
  useEffect(() => {
    if (!isOpen) {
      setPhase('idle');
      setOverlayResult(null);
      setStartPos(null);
      setCurrPos(null);
      setCursorPos(null);
      setIsPinned(false);
      setBannerDismissed(false);
      setFeedbackToast(null);
      setEmptyNotice(null);
      if (feedbackToastTimerRef.current) clearTimeout(feedbackToastTimerRef.current);
      if (emptyNoticeTimerRef.current) clearTimeout(emptyNoticeTimerRef.current);
      if (actionToastTimerRef.current) clearTimeout(actionToastTimerRef.current);
      setTranslatingProgress(null);
      setIsAiRefining(false);
      setAdjustRect(null);
      setAdjustHandle(null);
      adjustStartRef.current = null;
      setPendingRects([]);
      setSnapping(false);
      snappingRef.current = false;
      setCheatOpen(false);
      cheatOpenRef.current = false;
      setActionToast(null);
      setCardMenu(null);
      setEditingCard(null);
      setDismissedBlockIndexes([]);
      setHoverBubble(null);
      setPinnedLookups([]);
      setGlobalFontScale(1.0);
      setCardScales({});
      setRenderedSizes({});
      setCardViewMode('translated');
      setBackdropMode('seamless');
      setAnnotations([]);
      textAnnotationDraftRef.current = null;
      setTextAnnotationDraft(null);
      setActiveTool(null);
      setOcrModalText(null);
      setPipelineDiagnostics({});
      setAltPreview(false);
      setWatchFeed([]);
      setWatchHudCollapsed(false);
      setWatchExported(false);
      setWatchCopiedId(null);
      if (watchExportTimerRef.current) clearTimeout(watchExportTimerRef.current);
      if (watchCopyTimerRef.current) clearTimeout(watchCopyTimerRef.current);
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      processEpochRef.current += 1;
      stopWatch();
      return;
    }

    const session = overlaySessionRef.current;
    const isCurrentOverlay = () => session?.status === 'open' && overlaySessionRef.current === session;
    const init = async () => {
      try {
        if (isTauri()) {
          // A replaced session may still be restoring the main window. Let
          // its close finish before starting a native capture for this one.
          const pendingClose = pendingNativeCloseRef.current;
          if (pendingClose) {
            try {
              await pendingClose;
            } catch {
              if (!isCurrentOverlay()) return;
              await closeNativeOverlay();
            }
            if (!isCurrentOverlay()) return;
            if (pendingNativeCloseRef.current === pendingClose) pendingNativeCloseRef.current = null;
          }
          const captureStartedAt = performance.now();
          const payload = await cmdBeginCapture();   // hides main window (0ms image transfer!)
          if (!isCurrentOverlay()) return;
          lastCaptureMsRef.current = performance.now() - captureStartedAt;
          captureScaleRef.current = payload.scaleFactor || 1;
          const detected = payload.detectedApp ?? null;
          if (detected && useSettingsStore.getState().settings.autoDetectPreset !== false) {
            detectedPresetRef.current = detected;
            showFeedback(`🎯 检测到 ${detected.appName} · 已自动启用其专业词库`);
          } else {
            detectedPresetRef.current = null;
          }
          await cmdShowOverlay();                    // expand translucent window to full screen
        } else {
          lastCaptureMsRef.current = undefined;
          captureScaleRef.current = 1;
        }
        if (isCurrentOverlay()) {
          setVw(window.innerWidth);
          setVh(window.innerHeight);
          setPhase(openInHoverMode ? 'hovering' : 'selecting');
          // One-time discoverability hint for the cheat sheet
          try {
            if (typeof localStorage !== 'undefined' && !localStorage.getItem('catwalk_cheatsheet_hinted')) {
              localStorage.setItem('catwalk_cheatsheet_hinted', '1');
              showFeedback(openInHoverMode
                ? '🖱 悬停取词模式：光标停在文字上即可翻译'
                : '❓ 随时按 ? 或 F1 查看快捷键速查表');
            }
          } catch { /* localStorage unavailable — skip hint */ }
        }
      } catch (err) {
        console.error('[CaptureOverlay] init failed:', err);
        if (isCurrentOverlay()) {
          setPhase('idle');
          onClose();
        }
      }
    };

    init();

    return () => {
      stopSpeech();
      if (isTauri() && session && session.status !== 'closing') {
        session.status = 'closing';
        closeNativeOverlay().catch(console.warn);
      }
    };
  }, [isOpen, openInHoverMode, closeNativeOverlay]);

  // ── 智能解析当前选中的 LLM 实例配置 ──────────────────────────────────────────
  const resolveLlmConfig = useCallback(
    (engine: string) => resolveCaptureLlmConfig(settings, engine),
    [settings]
  );

  // ── Re-translate existing blocks when targetLang / engine changes ────────────
  const retranslateEpochRef = useRef(0);

  const retranslateBlocks = useCallback(
    async (newTargetLang: LanguageCode, engine: string, bypassMemo = false) => {
      if (!overlayResult || overlayResult.blocks.length === 0) return;
      const translationStartedAt = performance.now();
      const total = overlayResult.blocks.length;
      const processEpoch = processEpochRef.current;
      retranslateEpochRef.current += 1;
      const currentEpoch = retranslateEpochRef.current;
      const stale = () => !mountedRef.current || retranslateEpochRef.current !== currentEpoch || processEpoch !== processEpochRef.current;

      setTranslatingProgress({ done: 0, total });
      setIsAiRefining(false);
      // A new language/engine owns these cards now. Old-language text must not
      // survive a failed request and appear to belong to the new selection.
      setOverlayResult((prev) => prev ? { ...prev, blocks: prev.blocks.map((block) => ({
        ...block, translated: '', sourceTier: 'OCR', translationFailed: false,
      })) } : prev);
      try {
        const activeLlm = resolveLlmConfig(engine);
        const preset = engine !== 'auto' ? engine : effectivePreset();
        const style = settings.translationStyle;
        const isForcedOnline = isCaptureOnlineEngine(engine);
        const memoPreset = isForcedOnline ? `forced:${preset}` : preset;

        // 1. 优先从前端 TranslationMemo 缓存中读取相同 targetLang 的结果 (明确点击重新翻译时跳过缓存)
        const phrases = overlayResult.blocks.map((b) => b.original);
        const memoHits = new Map<number, TranslationResult>();
        const misses: number[] = [];
        phrases.forEach((p, i) => {
          const hit = bypassMemo ? null : memoGet(memoKey(p, newTargetLang, memoPreset, style, glossaryFp));
          if (hasUsableTranslation(hit)) memoHits.set(i, hit!);
          else misses.push(i);
        });
        if (!stale()) setPipelineDiagnostics((prev) => ({ ...prev, translationMs: undefined, aiRefineMs: undefined, memoHits: memoHits.size, total, failure: undefined }));
        let completed = memoHits.size;
        const publishResult = (index: number, result: TranslationResult) => {
          if (stale()) return;
          setOverlayResult((prev) => prev ? {
            ...prev,
            blocks: prev.blocks.map((block, i) => i === index ? {
              ...block,
              translated: hasUsableTranslation(result) ? result.translated : block.original,
              sourceTier: result.sourceTier,
              translationFailed: !hasUsableTranslation(result),
            } : block),
          } : prev);
        };
        memoHits.forEach((hit, index) => publishResult(index, hit));
        if (!stale()) setTranslatingProgress({ done: completed, total });

        // 2. 当用户显式指定了第三方在线通道（如 DeepL/Baidu 等）
        if (isForcedOnline) {
          let done = memoHits.size;
          const updatedBlocks = overlayResult.blocks.map((block) => ({
            ...block, translated: '', sourceTier: 'OCR', translationFailed: false,
          }));
          
          memoHits.forEach((hit, idx) => {
            updatedBlocks[idx] = {
              ...updatedBlocks[idx],
              translated: hit.translated || updatedBlocks[idx].translated,
              sourceTier: hit.sourceTier || updatedBlocks[idx].sourceTier,
              translationFailed: !hasUsableTranslation(hit),
            };
          });
          if (!stale()) {
            setOverlayResult((prev) => prev ? { ...prev, blocks: [...updatedBlocks] } : prev);
            setTranslatingProgress({ done, total });
          }

          if (misses.length > 0) {
            await translatePhrasesProgressively(misses.map((idx) => phrases[idx]), {
              preset,
              // Each explicitly selected online engine uses its own request.
              // Keep requests bounded while publishing each completed card.
              batchSize: 1,
              isStale: stale,
              targetLang: newTargetLang,
              request: async (batch) => {
                return [await translateCaptureOnline(batch[0], engine, newTargetLang, effectivePreset(), settings)];
              },
              onResult: (missIndex, trResult) => {
                if (stale()) return;
                const idx = misses[missIndex];
                const block = overlayResult.blocks[idx];
                done += 1;
                if (hasUsableTranslation(trResult)) {
                  memoPut(memoKey(block.original, newTargetLang, memoPreset, style, glossaryFp), trResult);
                }
                updatedBlocks[idx] = {
                  ...block,
                  translated: hasUsableTranslation(trResult) ? trResult.translated : block.original,
                  sourceTier: trResult.sourceTier,
                  translationFailed: !hasUsableTranslation(trResult),
                };
                setOverlayResult((prev) => prev ? { ...prev, blocks: [...updatedBlocks] } : prev);
                setTranslatingProgress({ done, total });
              },
            });
          }
          if (stale()) return;
          setOverlayResult((prev) => (prev ? { ...prev, blocks: updatedBlocks } : null));
          setPipelineDiagnostics((prev) => ({ ...prev, translationMs: performance.now() - translationStartedAt }));
          showFeedback(`已切换至 ${engine} 重新翻译全部卡片`);
        } else {
          // 3. auto 模式或 LLM / 词典模式
          let translations: TranslationResult[];
          if (misses.length === 0) {
            // 全部命中缓存，0ms 瞬间完成！
            translations = phrases.map((_, i) => memoHits.get(i)!);
          } else {
            // 快通道（Stage-2）：仅 auto 智能模式跳过同步 LLM 并开启后台渐进润色；显式选中特定模型时直连该模型
            const isProgressive =
              settings.enableLlmProgressiveRefine !== false &&
              engine === 'auto';
            const fastLlmConfig = isProgressive ? null : activeLlm;

            const fetched = await translatePhrasesProgressively(misses.map((i) => phrases[i]), {
              preset, llmConfig: fastLlmConfig, style, targetLang: newTargetLang,
              batchSize: misses.length >= 16 ? 8 : undefined,
              isStale: stale,
              onResult: (missIndex, result) => {
                if (stale()) return;
                const index = misses[missIndex];
                if (hasUsableTranslation(result)) memoPut(memoKey(phrases[index], newTargetLang, memoPreset, style, glossaryFp), result);
                publishResult(index, result);
                setTranslatingProgress({ done: ++completed, total });
              },
            });
            if (stale()) return;

            const byIdx = new Map<number, TranslationResult>();
            misses.forEach((pi, k) => {
              const tr = fetched[k];
              if (tr) {
                byIdx.set(pi, tr);
                if (hasUsableTranslation(tr)) {
                  memoPut(memoKey(phrases[pi], newTargetLang, memoPreset, style, glossaryFp), tr);
                }
              }
            });
            translations = phrases.map(
              (_, i) => byIdx.get(i) ?? memoHits.get(i) ?? { original: phrases[i], translated: '', sourceTier: 'OCR' }
            );
          }

          const updatedBlocks = overlayResult.blocks.map((block, i) => {
            const res = translations[i];
            return {
              ...block,
              translated: hasUsableTranslation(res) ? res.translated : block.original,
              sourceTier: res?.sourceTier || block.sourceTier,
              translationFailed: !hasUsableTranslation(res),
            };
          });

          if (stale()) return;
          setOverlayResult((prev) => (prev ? { ...prev, blocks: updatedBlocks } : null));
          setPipelineDiagnostics((prev) => ({ ...prev, translationMs: performance.now() - translationStartedAt }));
          showFeedback(`已切换至 ${engine === 'auto' ? '智能回退' : engine} (${newTargetLang})`);

          // 4. 后台异步精翻（Stage-3）：仅 auto 智能模式启用异步大模型润色；显式指定单一引擎时尊重用户选择
          const isProgressive =
            settings.enableLlmProgressiveRefine !== false &&
            engine === 'auto';

          const candidateLlms: typeof settings.llmConfigs = [];
          if (
            activeLlm &&
            activeLlm.endpoint &&
            (activeLlm.apiKey || activeLlm.endpoint.includes('localhost') || activeLlm.endpoint.includes('127.0.0.1')) &&
            activeLlm.enabled !== false
          ) {
            candidateLlms.push(activeLlm);
          }
          (settings.llmConfigs || []).forEach((cfg) => {
            if (
              cfg.endpoint &&
              (cfg.apiKey || cfg.endpoint.includes('localhost') || cfg.endpoint.includes('127.0.0.1')) &&
              cfg.enabled !== false &&
              !candidateLlms.some((c) => c.id === cfg.id || (c.endpoint === cfg.endpoint && c.model === cfg.model))
            ) {
              candidateLlms.push(cfg);
            }
          });

          if (isProgressive && candidateLlms.length > 0) {
            const refineCandidates: { index: number; phrase: string }[] = [];
            updatedBlocks.forEach((block, idx) => {
              if (shouldRefineCandidate(block)) {
                refineCandidates.push({ index: idx, phrase: block.original.trim() });
              }
            });

            if (refineCandidates.length > 0) {
              (async () => {
                try {
                  setIsAiRefining(true);
                  const aiStartedAt = performance.now();
                  const phrasesToRefine = refineCandidates.map((c) => c.phrase);
                  let resultMap: Record<string, string> = {};
                  let usedLlm: (typeof candidateLlms)[0] | null = null;
                  for (const currentLlm of candidateLlms) {
                    if (stale()) return;
                    try {
                      const deadlineMs = Math.max(45_000, Math.min(120_000, Math.ceil(phrasesToRefine.length / 24) * 30_000));
                      const map = await withDeadline(cmdLlmBatchRefine(phrasesToRefine, currentLlm, style, newTargetLang), deadlineMs, 'AI 精翻超时');
                      if (map && Object.keys(map).length > 0) {
                        resultMap = map;
                        usedLlm = currentLlm;
                        break;
                      }
                    } catch (e) {
                      console.warn(`[CaptureOverlay] Retranslate LLM ${currentLlm.model || currentLlm.provider} failed:`, e);
                    }
                  }

                  if (stale()) return;

                  if (usedLlm && Object.keys(resultMap).length > 0) {
                    const tierLabel = `AI 精翻 ✨ (${usedLlm.provider || usedLlm.model})`;
                    const refinedByIdx = new Map<number, string>();
                    refineCandidates.forEach(({ index, phrase }) => {
                      const base = updatedBlocks[index];
                      if (!base) return;
                      const refined = findBestTranslationMatch(phrase, resultMap);
                      const trimmed = refined?.trim();
                      if (trimmed && trimmed !== base.original.trim() && trimmed !== base.translated) {
                        refinedByIdx.set(index, trimmed);
                        memoPut(
                          memoKey(base.original, newTargetLang, memoPreset, style, glossaryFp),
                          { original: base.original, translated: trimmed, sourceTier: tierLabel },
                        );
                      }
                    });
                    if (refinedByIdx.size > 0 && !stale()) {
                      setPipelineDiagnostics((prev) => ({ ...prev, aiRefineMs: performance.now() - aiStartedAt }));
                      setOverlayResult((prev) => {
                        if (!prev) return prev;
                        const nextBlocks = prev.blocks.map((b, i) => {
                          const trimmed = refinedByIdx.get(i);
                          if (!trimmed) return b;
                          return {
                            ...b,
                            translated: trimmed,
                            sourceTier: tierLabel,
                            translationFailed: false,
                          };
                        });
                        return { ...prev, blocks: nextBlocks };
                      });
                    }
                  }
                } finally {
                  if (!stale()) setIsAiRefining(false);
                }
              })();
            }
          }
        }
      } catch (err) {
        console.warn('[CaptureOverlay] Retranslate error:', err);
        if (!stale()) {
          setOverlayResult((prev) => prev ? { ...prev, blocks: prev.blocks.map((block) => ({
            ...block, translated: block.original, sourceTier: '翻译失败·点击重试', translationFailed: true,
          })) } : prev);
          setPipelineDiagnostics((prev) => ({ ...prev, translationMs: performance.now() - translationStartedAt, failure: classifyTranslationFailure(err) }));
          showFeedback('⚠️ 重译失败，可按 Tab 切换引擎后重试');
        }
      } finally {
        if (!stale()) setTranslatingProgress(null);
      }
    },
    [overlayResult, settings, effectivePreset, resolveLlmConfig, glossaryFp]
  );

  const handleLanguageChange = (lang: LanguageCode) => {
    setTargetLang(lang);
    if (phase === 'overlay' && overlayResult) {
      retranslateBlocks(lang, selectedEngine);
    }
  };

  const handleEngineChange = (engine: string) => {
    setSelectedEngine(engine);
    setCaptureEngine(engine);
    if (phase === 'overlay' && overlayResult) {
      retranslateBlocks(targetLang, engine);
    }
  };

  const handleCloseRef = useRef<(force?: boolean) => void | Promise<void>>(() => {});
  // Late-bound refs so the keydown effect (declared earlier) can call the
  // region pipeline / watch controls defined below it.
  const processSelectionRef = useRef<(sel: SelRect) => void | Promise<void>>(() => {});
  const processPendingRef = useRef<(override?: SelRect[]) => void | Promise<void>>(() => {});
  const toggleWatchRef = useRef<() => void>(() => {});
  const stopWatchRef = useRef<() => void>(() => {});
  const toggleDisplayModeRef = useRef<() => void>(() => {});
  const saveRegionImageRef = useRef<(rect: SelRect, options?: { forceComposed?: boolean }) => void | Promise<void>>(() => {});
  const handleOcrExtractRef = useRef<() => void | Promise<void>>(() => {});
  const handleUndoAnnotationRef = useRef<() => void>(() => {});
  const copyStructuredTableRef = useRef<(overrideFormat?: StructuredTableFormat) => void | Promise<void>>(() => {});
  copyStructuredTableRef.current = handleCopyStructuredTable;

  // ── Keyboard shortcuts handler (Overlay & Selection phase) ─────────────────
  // CaptureOverlay owns F4 / Esc / capture-hotkey while it is open, so the
  // App-level fallback listener stays out of the way (single handling, pin-aware).
  // Install the matching handler before the new phase is visible and interactive.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => {
      // The cheat sheet modal owns every key while open (its own listener
      // closes itself on Esc / ? / F1) — don't double-handle or close overlay.
      if (cheatOpenRef.current) return;
      if (ocrModalText !== null) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOcrModalText(null);
        }
        return;
      }

      if (editingCard !== null) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setEditingCard(null);
        }
        return;
      }

      // 内联文字标注草稿打开或事件源位于输入控件内时，放行普通按键，禁止误触覆盖层单键快捷键
      const targetEl = e.target as HTMLElement | null;
      const isEditableTarget =
        !!targetEl &&
        (targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'TEXTAREA' ||
          targetEl.isContentEditable ||
          !!targetEl.closest?.('input, textarea, [contenteditable="true"]'));
      if (textAnnotationDraftRef.current || isEditableTarget) {
        if (!isEditableTarget && textAnnotationDraftRef.current && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          textAnnotationDraftRef.current = null;
          setTextAnnotationDraft(null);
        }
        return;
      }

      // ? or F1: toggle the shortcut cheat sheet
      if (e.key === '?' || e.key === 'F1') {
        e.preventDefault();
        e.stopPropagation();
        cheatOpenRef.current = true;
        setCheatOpen(true);
        return;
      }

      // H: toggle frozen-frame hover lookup (划框 ↔ 悬停取词)
      if (e.key.toLowerCase() === 'h' && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (phase === 'hovering') {
          setHoverBubble(null);
          setPhase('selecting');
          showFeedback('📐 已切回划框模式');
        } else {
          if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
          // Invalidate any in-flight recognition so a late result can't yank
          // the UI out of hover mode.
          processEpochRef.current += 1;
          setHoverBubble(null);
          setAdjustRect(null);
          setPendingRects([]);
          stopWatchRef.current();
          setPhase('hovering');
          showFeedback('🖱 悬停取词：光标停在文字上即可翻译 (H 切回)');
        }
        return;
      }

      // F4 or the configured capture hotkey: pin-aware quick close
      if (!e.repeat && (matchesHotkey(e, 'F4') || matchesHotkey(e, settings.hotkey || 'F4'))) {
        e.preventDefault();
        e.stopPropagation();
        if (!isPinned) {
          handleCloseRef.current();
        } else {
          showFeedback('📌 当前处于锁定状态，请先解除锁定 (Ctrl+P)');
        }
        return;
      }

      // 速赢 5: Ctrl+P 切换锁定
      if (e.ctrlKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setIsPinned((prev) => {
          const next = !prev;
          showFeedback(next ? '📌 已固定卡片 (防误触退出)' : '🔓 已解除固定');
          return next;
        });
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        stopSpeech();
        // Adjust mode: the first Esc only discards the frozen rect
        if (phase === 'adjusting') {
          setAdjustRect(null);
          setAdjustHandle(null);
          adjustStartRef.current = null;
          setPhase('selecting');
          showFeedback('↩️ 已取消选区，可重新划框');
          return;
        }
        if (isPinned) {
          // Locked: pressing Esc twice within 800ms force-closes even when pinned
          const now = Date.now();
          if (now - lastEscTsRef.current <= 800) {
            lastEscTsRef.current = 0;
            showFeedback('🔓 连按两次 Esc，已强制退出');
            stopWatchRef.current();
            handleCloseRef.current(true);
          } else {
            lastEscTsRef.current = now;
            showFeedback('📌 已锁定 — 再按一次 Esc 强制退出，或 Ctrl+P 解锁');
          }
          return;
        }
        stopWatchRef.current();
        handleCloseRef.current();
        return;
      }

      // ── 调整模式：Enter 确认识别 / 方向键微调 (Shift = 10px) ────────────────
      if (phase === 'adjusting' && adjustRect) {
        if (e.key === 'Enter') {
          e.preventDefault();
          processSelectionRef.current({ ...adjustRect });
          return;
        }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const step = e.shiftKey ? 10 : 1;
          const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
          const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
          const vw = typeof window !== 'undefined' ? window.innerWidth : 1920;
          const vh = typeof window !== 'undefined' ? window.innerHeight : 1080;
          setAdjustRect((r) => (r ? {
            ...r,
            x: Math.max(0, Math.min(r.x + dx, vw - r.width)),
            y: Math.max(0, Math.min(r.y + dy, vh - r.height)),
          } : r));
          return;
        }
      }

      // ── 选区阶段快捷键 ──────────────────────────────────────────────────────
      if (phase === 'selecting') {
        // Enter: process Shift-accumulated multi selections, else full screen
        if (e.key === 'Enter') {
          e.preventDefault();
          if (pendingRects.length > 0) {
            processPendingRef.current();
            return;
          }
          const vw = typeof window !== 'undefined' ? window.innerWidth : 1920;
          const vh = typeof window !== 'undefined' ? window.innerHeight : 1080;
          showFeedback('🖥 已选定全屏区域');
          processSelectionRef.current({ x: 0, y: 0, width: vw, height: vh });
          return;
        }
      }

      // R: 重划上一次选区（选区/结果阶段均可用，跨会话记忆，限制在当前屏幕视口内）
      if ((phase === 'selecting' || phase === 'overlay') && e.key.toLowerCase() === 'r' && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (LAST_SELECTION) {
          const curVw = typeof window !== 'undefined' ? window.innerWidth : vw;
          const curVh = typeof window !== 'undefined' ? window.innerHeight : vh;
          const clampedW = Math.min(LAST_SELECTION.width, Math.max(20, curVw));
          const clampedH = Math.min(LAST_SELECTION.height, Math.max(20, curVh));
          const clampedX = Math.max(0, Math.min(LAST_SELECTION.x, curVw - clampedW));
          const clampedY = Math.max(0, Math.min(LAST_SELECTION.y, curVh - clampedH));
          showFeedback('🔁 重划上次选区');
          setAdjustRect(null);
          setPendingRects([]);
          processSelectionRef.current({ x: clampedX, y: clampedY, width: clampedW, height: clampedH });
        } else {
          showFeedback('暂无历史选区，请先划框或双击吸附');
        }
        return;
      }

      // Ctrl+Z: 撤销上一步标注（adjusting / overlay）
      if ((phase === 'adjusting' || phase === 'overlay') && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndoAnnotationRef.current();
        return;
      }

      // Ctrl+S: 保存选区图片（adjusting / overlay）
      if ((phase === 'adjusting' || phase === 'overlay') && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        const rectNow = adjustRect || (overlayResult ? {
          x: overlayResult.selectionX,
          y: overlayResult.selectionY,
          width: overlayResult.selectionW,
          height: overlayResult.selectionH,
        } : null);
        if (rectNow) void saveRegionImageRef.current(rectNow);
        return;
      }

      // A: 提取纯文本 (OCR)（adjusting / overlay，不在输入框中时生效）
      if ((phase === 'adjusting' || phase === 'overlay') && e.key.toLowerCase() === 'a' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
          e.preventDefault();
          void handleOcrExtractRef.current();
          return;
        }
      }

      // ── Digit 1~7: 快速切换目标语种（与顶部语种胶囊一一对应） ────────────────
      {
        const digit = /^Digit([1-7])$/.test(e.code)
          ? Number(e.code.slice(5))
          : /^[1-7]$/.test(e.key) ? Number(e.key) : null;
        if (digit !== null && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          const opt = TARGET_LANG_OPTIONS[digit - 1];
          if (opt) {
            handleLanguageChange(opt.code);
            showFeedback(`🌐 已切换目标语种：${opt.code} (${digit})`);
          }
          return;
        }
      }

      // W: 区域监控模式开关（须在 overlay 阶段）
      if (phase === 'overlay' && e.key.toLowerCase() === 'w' && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        toggleWatchRef.current();
        return;
      }

      // M: 切换原位覆盖 / 有道式结果面板
      if (phase === 'overlay' && e.key.toLowerCase() === 'm' && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        toggleDisplayModeRef.current();
        return;
      }

      // B: 一键循环切换 4 档复杂场景底板模式（无痕 → 毛玻璃 → 高对比 → 双描边）
      if (phase === 'overlay' && e.key.toLowerCase() === 'b' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        const modes: OverlayBackdropMode[] = ['seamless', 'glass', 'contrast', 'stroke'];
        const labels: Record<OverlayBackdropMode, string> = {
          seamless: '无痕融色',
          glass: '毛玻璃透景',
          contrast: '高对比护眼',
          stroke: '纯净双描边',
        };
        setBackdropMode((prev) => {
          const next = modes[(modes.indexOf(prev) + 1) % modes.length];
          showFeedback(`🎨 底板模式：${labels[next]} (B)`);
          return next;
        });
        return;
      }

      if (phase === 'overlay' && overlayResult && overlayResult.blocks.length > 0) {
        // Keyboard actions target the hovered/active card (↑↓ to move), falling
        // back to the first block — no longer hardcoded to blocks[0].
        const activeIdx = activeBlockIdx !== null && overlayResult.blocks[activeBlockIdx]
          ? activeBlockIdx
          : 0;
        const targetBlock = overlayResult.blocks[activeIdx];

        // O: cycle 译文 → 原文 → 双语对照
        if (e.key.toLowerCase() === 'o' && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          setCardViewMode((m) => (m === 'translated' ? 'original' : m === 'original' ? 'bilingual' : 'translated'));
          return;
        }

        // T: 一键按空间行列聚类复制表格（识别块 >= 2 且非编辑态）
        if (
          e.key.toLowerCase() === 't' &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.metaKey &&
          overlayResult.blocks.length >= 2
        ) {
          e.preventDefault();
          void copyStructuredTableRef.current();
          return;
        }

        // ↑/↓: move the active card (keyboard focus for Space / Ctrl+D)
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const maxIdx = overlayResult.blocks.length - 1;
          setActiveBlockIdx((prev) => {
            const cur = prev !== null && prev <= maxIdx ? prev : 0;
            const next = e.key === 'ArrowDown' ? Math.min(cur + 1, maxIdx) : Math.max(cur - 1, 0);
            return next;
          });
          return;
        }

        // Space: TTS Speech (language auto-detected from the source characters)
        if (e.code === 'Space' && (e.target as HTMLElement).tagName !== 'INPUT') {
          e.preventDefault();
          speakText(targetBlock.original, { lang: detectSpeechLang(targetBlock.original) });
          showFeedback(`🔊 正在朗读第 ${activeIdx + 1} 段原文...`);
          return;
        }

        // Tab / Shift+Tab: cycle AI model / translation engine both ways
        // 轮播列表与设置页下拉、工具栏下拉同源（services/engineOptions），按当前配置动态生成
        if (e.key === 'Tab') {
          e.preventDefault();
          const engines = flattenCaptureEngineChoices(buildCaptureEngineChoices(settings));
          const found = engines.findIndex((o) => o.value === selectedEngine);
          const currIdx = found === -1 ? 0 : found;
          const dir = e.shiftKey ? -1 : 1;
          const nextEngine = engines[(currIdx + dir + engines.length) % engines.length].value;
          handleEngineChange(nextEngine);
          return;
        }

        // Enter or Ctrl+C: copy all active translations — if the user manually
        // highlighted partial text in a card/panel, let native Ctrl+C copy that selection.
        if (e.key === 'Enter' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c')) {
          if (e.key.toLowerCase() === 'c' && typeof window !== 'undefined' && window.getSelection()?.toString().trim()) {
            return;
          }
          e.preventDefault();
          const activeBlocks = overlayResult.blocks.filter((_, idx) => !dismissedBlockIndexes.includes(idx));
          const translatedText = (activeBlocks.length > 0 ? activeBlocks : overlayResult.blocks).map((b) => b.translated).join('\n');
          void copyTextSafely(translatedText, '📋 全部译文已复制（Esc 关闭）');
          return;
        }

        // Ctrl+D: Add the ACTIVE card to favorite / vocabulary
        if (e.ctrlKey && e.key.toLowerCase() === 'd') {
          e.preventDefault();
          saveTranslationHistory(targetBlock.original, targetBlock.translated, `${targetBlock.sourceTier} (⭐已生词本)`, true).catch(console.warn);
          showFeedback(`⭐ 已收藏第 ${activeIdx + 1} 段至生词本 (Ctrl+D)`);
          return;
        }
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  // settings 整体入依赖：handler 内的引擎/词典/在线开关都来自 settings，
  // 之前只登记 settings.hotkey 会导致按 1-7 切语种时用旧配置重译
  }, [isOpen, phase, overlayResult, selectedEngine, isPinned, targetLang, settings, adjustRect, pendingRects, activeBlockIdx, ocrModalText, editingCard, dismissedBlockIndexes, vw, vh]);

  // ── Mouse handlers for selection phase ───────────────────────────────────────
  const onMouseDown = useCallback((e: React.MouseEvent) => {
    if (phase === 'hovering') {
      // Hover mode: bubbles/pinned cards handle their own clicks; right-click exits
      if (e.button === 2 && !isPinned) {
        handleCloseRef.current();
      }
      return;
    }
    if (phase !== 'selecting' && phase !== 'adjusting' && phase !== 'overlay') return;
    // Clicking anywhere outside the card context menu closes it
    if (!(e.target as HTMLElement).closest('.overlay-card-menu')) {
      setCardMenu(null);
    }
    if ((e.target as HTMLElement).closest('.overlay-text-annotation-box')) return;
    if ((e.target as HTMLElement).closest('.overlay-toolbar')) return;
    if ((e.target as HTMLElement).closest('.snipping-toolbar-container')) return;
    if (!activeTool && (e.target as HTMLElement).closest('.overlay-block')) return;
    if (!activeTool && (e.target as HTMLElement).closest('.overlay-panel')) return;

    // Right-click exits immediately (if not pinned)
    if (e.button === 2) {
      if (!isPinned) {
        handleCloseRef.current();
      } else {
        showFeedback('📌 当前处于固定状态，点击图钉或按 Ctrl+P 解锁');
      }
      return;
    }

    if (e.button === 0) {
      const r = containerRef.current?.getBoundingClientRect();
      if (!r) return;
      const pos = { x: e.clientX - r.left, y: e.clientY - r.top };

      const effectiveRect = adjustRect || (overlayResult ? {
        x: overlayResult.selectionX,
        y: overlayResult.selectionY,
        width: overlayResult.selectionW,
        height: overlayResult.selectionH,
      } : null);

      // 标注模式：若激活了标注工具且在调整选区阶段或翻译结果阶段，开始绘制标注
      if ((phase === 'adjusting' || phase === 'overlay') && effectiveRect && activeTool) {
        e.preventDefault();
        if (activeTool === 'pen') {
          const ann: AnnotationItem = {
            id: 'ann_' + Date.now(),
            type: 'pen',
            color: annotationColor,
            strokeWidth: annotationStrokeWidth,
            points: [pos],
          };
          drawingAnnotationRef.current = ann;
          setDrawingAnnotation(ann);
          return;
        }
        if (activeTool === 'rect' || activeTool === 'arrow' || activeTool === 'mosaic') {
          const ann: AnnotationItem = {
            id: 'ann_' + Date.now(),
            type: activeTool,
            color: annotationColor,
            strokeWidth: annotationStrokeWidth,
            start: pos,
            end: pos,
          };
          drawingAnnotationRef.current = ann;
          setDrawingAnnotation(ann);
          return;
        }
        if (activeTool === 'text') {
          if (textAnnotationDraftRef.current) {
            commitTextAnnotationDraft(textAnnotationDraftRef.current);
          }
          const nextDraft = { x: pos.x, y: pos.y, text: '' };
          textAnnotationDraftRef.current = nextDraft;
          setTextAnnotationDraft(nextDraft);
          return;
        }
      }

      // 若存在未关闭的内联文字标注草稿且点击了画布其它区域，非空草稿自动落字提交
      if (textAnnotationDraftRef.current) {
        commitTextAnnotationDraft(textAnnotationDraftRef.current);
      }

      // Adjust mode: grab a resize handle, or move the frozen rect from inside
      const handleEl = (e.target as HTMLElement).closest('[data-handle]');
      const handleId = handleEl ? handleEl.getAttribute('data-handle') : null;
      if (phase === 'adjusting' && adjustRect && (handleId || pointInRect(pos, adjustRect))) {
        e.preventDefault();
        setAdjustHandle(handleId || 'move');
        adjustStartRef.current = { mx: e.clientX, my: e.clientY, rect: { ...adjustRect } };
        return;
      }

      // A fresh drag discards the frozen rect; Shift keeps the multi-select queue
      // so shift-dragging can keep stacking regions.
      if (!e.shiftKey) {
        setAdjustRect(null);
        setPendingRects([]);
      }
      setStartPos(pos);
      setCurrPos(pos);
      setIsDragging(true);
      if (phase === 'overlay') {
        // Blank click no longer wipes results (misclick used to destroy them).
        // Dragging still starts a fresh selection; a bare click just hints.
        showFeedback('💡 按 R 重划上次选区 · Esc 退出');
      } else if (phase === 'adjusting') {
        setPhase('selecting');
      }
      e.preventDefault();
    }
  }, [phase, isPinned, adjustRect, overlayResult, activeTool, annotationColor, annotationStrokeWidth, commitTextAnnotationDraft]);

  const onMouseMove = useCallback((e: React.MouseEvent) => {
    if (!containerRef.current) return;
    const r = containerRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(e.clientX - r.left, r.width));
    const y = Math.max(0, Math.min(e.clientY - r.top, r.height));

    // cursorPos 只有吸附放大镜在消费：仅在 snapping 时 setState，
    // 避免普通移动时每次 mousemove 都重渲整棵 overlay（含全部译文卡片）。
    if (snappingRef.current) {
      setCursorPos({ x, y });
    }

    // 绘制标注中
    if (drawingAnnotationRef.current) {
      const cur = drawingAnnotationRef.current;
      if (cur.type === 'pen') {
        const next = { ...cur, points: [...(cur.points || []), { x, y }] };
        drawingAnnotationRef.current = next;
        setDrawingAnnotation(next);
        return;
      }
      if (
        cur.type === 'rect' ||
        cur.type === 'arrow' ||
        cur.type === 'mosaic'
      ) {
        const next = { ...cur, end: { x, y } };
        drawingAnnotationRef.current = next;
        setDrawingAnnotation(next);
        return;
      }
    }

    if (isDragging && startPos) {
      setCurrPos({ x, y });
    }

    // Hover mode: debounce a lookup at the resting cursor position
    if (phase === 'hovering') {
      setHoverBubble(null);
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      const cx = x;
      const cy = y;
      hoverTimerRef.current = setTimeout(() => {
        void doHoverLookup(cx, cy);
      }, 180);
    }

    // Adjust gesture: resize via one of the 8 handles or move the whole rect
    if (adjustHandle && adjustStartRef.current) {
      const { mx, my, rect } = adjustStartRef.current;
      const dx = e.clientX - mx;
      const dy = e.clientY - my;
      const minS = 12;
      const maxX = r.width;
      const maxY = r.height;

      if (adjustHandle === 'move') {
        setAdjustRect({
          x: Math.round(Math.max(0, Math.min(rect.x + dx, maxX - rect.width))),
          y: Math.round(Math.max(0, Math.min(rect.y + dy, maxY - rect.height))),
          width: rect.width,
          height: rect.height,
        });
      } else {
        let nx = rect.x;
        let ny = rect.y;
        let w = rect.width;
        let h = rect.height;
        if (adjustHandle.includes('w')) {
          const edge = Math.max(0, Math.min(rect.x + dx, rect.x + rect.width - minS));
          w = rect.width + (rect.x - edge);
          nx = edge;
        }
        if (adjustHandle.includes('e')) {
          w = Math.max(minS, Math.min(rect.width + dx, maxX - rect.x));
        }
        if (adjustHandle.includes('n')) {
          const edge = Math.max(0, Math.min(rect.y + dy, rect.y + rect.height - minS));
          h = rect.height + (rect.y - edge);
          ny = edge;
        }
        if (adjustHandle.includes('s')) {
          h = Math.max(minS, Math.min(rect.height + dy, maxY - rect.y));
        }
        setAdjustRect(encloseSelection({ x: nx, y: ny, width: w, height: h }));
      }
    }
  }, [isDragging, startPos, adjustHandle, phase, doHoverLookup]);

  // ── Shared region pipeline: used by mouse-drag selection, double-click snap,
  // Enter fullscreen, R repeat, and the region-watch monitor loop ──────────────
  const applyLayoutAndTranslate = useCallback(async (
    layout: import('../../services/types').OverlayResult,
    watchTick?: WatchTick,
  ) => {
    // 与 processSelection / processPendingRects / runWatchTick 共用 epoch：
    // 新选区开始、取消或 overlay 关闭都会 bump epoch，使旧 stage-2 的所有
    // 后续写入作废，防止旧译文按 index 错位覆盖新选区的卡片。
    const epoch = processEpochRef.current;
    const translationEpoch = ++retranslateEpochRef.current;
    const isWatch = watchTick !== undefined;
    const stale = () => !mountedRef.current
      || (watchTick && (watchTick.cancelled || overlaySessionRef.current !== watchTick.overlaySession))
      || epoch !== processEpochRef.current || translationEpoch !== retranslateEpochRef.current;
    const translationStartedAt = performance.now();
    setIsAiRefining(false);

    if (layout.blocks.length === 0) {
      if (isWatch) {
        // The watched region may have scrolled to a blank/loading frame. Never
        // leave translations from the previous frame floating over new content.
        setCardLayoutGeneration((generation) => generation + 1);
        setOverlayResult(layout);
        setRenderedSizes({});
        setActiveBlockIdx(null);
        setTranslatingProgress(null);
      } else {
        setEmptyNotice('未在选区内识别到清晰文本，请重新划框框选');
        if (emptyNoticeTimerRef.current) clearTimeout(emptyNoticeTimerRef.current);
        emptyNoticeTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setEmptyNotice(null);
        }, 2500);
        setPhase('selecting');
        setStartPos(null);
        setCurrPos(null);
      }
      return;
    }

    // Respect the user's chosen display mode. Dense text must not silently
    // change the default in-place overlay into a reading panel.
    const preferredMode = settings.overlayViewMode === 'panel' || settings.overlayViewMode === 'tooltip'
      ? 'panel' : 'cover';
    const nextMode = preferredMode;
    displayModeRef.current = nextMode;
    setDisplayMode(nextMode);

    // Cards/panel visible now with original text + translation placeholders
    const paintStartedAt = performance.now();
    const prevWatchBlocks = overlayResultRef.current?.blocks;
    const sameWatchStructure =
      isWatch &&
      !!prevWatchBlocks &&
      prevWatchBlocks.length === layout.blocks.length &&
      prevWatchBlocks.every((b, idx) => {
        const next = layout.blocks[idx];
        return (
          !!next &&
          b.original === next.original &&
          Math.abs(b.logicalX - next.logicalX) <= 4 &&
          Math.abs(b.logicalY - next.logicalY) <= 4 &&
          Math.abs(b.logicalW - next.logicalW) <= 4 &&
          Math.abs(b.logicalH - next.logicalH) <= 4
        );
      });
    if (!sameWatchStructure) {
      setCardLayoutGeneration((generation) => generation + 1);
    }
    setOverlayResult(layout);
    setPhase('overlay');
    setStartPos(null);
    setCurrPos(null);
    setDismissedBlockIndexes([]);
    // Per-index card state (zoom / measured heights / active) belongs to the
    // PREVIOUS result — stale values would mis-apply to new blocks at the
    // same index (wrong zoom, inflated collision heights).
    if (!sameWatchStructure) {
      setCardScales({});
      setRenderedSizes({});
      setActiveBlockIdx(null);
    }
    setTranslatingProgress({ done: 0, total: layout.blocks.length });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!stale()) setPipelineDiagnostics((prev) => ({ ...prev, firstPaintMs: performance.now() - paintStartedAt }));
    }));

    // ── Stage 2 (background): batched translation via the Rust pipeline
    // (dict cache → batched LLM → parallel online fallback), then swap each
    // card's text in place as soon as results arrive.
    const phrases = layout.blocks.map((b) => b.original);
    const preset = selectedEngine !== 'auto' ? selectedEngine : effectivePreset();
    const llmConfig = resolveLlmConfig(selectedEngine);
    const style = settings.translationStyle;
    const isForcedOnline = isCaptureOnlineEngine(selectedEngine);
    const memoPreset = isForcedOnline ? `forced:${preset}` : preset;

    try {
      // Memo partition: unchanged phrases (typical for region-watch ticks) come
      // back instantly; only misses hit the batched Rust pipeline.
      const memoHits = new Map<number, TranslationResult>();
      const misses: number[] = [];
      phrases.forEach((p, i) => {
        const hit = memoGet(memoKey(p, targetLang, memoPreset, style, glossaryFp));
        if (hasUsableTranslation(hit)) memoHits.set(i, hit!);
        else misses.push(i);
      });
      if (!stale()) setPipelineDiagnostics((prev) => ({ ...prev, memoHits: memoHits.size, total: phrases.length, failure: undefined }));
      let completed = memoHits.size;
      const publishResult = (index: number, result: TranslationResult) => {
        if (stale()) return;
        const usable = hasUsableTranslation(result);
        setOverlayResult((prev) => prev ? {
          ...prev,
          blocks: prev.blocks.map((block, i) => i === index ? {
            ...block,
            translated: usable ? result.translated : block.original,
            sourceTier: result.sourceTier,
            translationFailed: !usable,
          } : block),
        } : prev);
      };
      memoHits.forEach((hit, index) => publishResult(index, hit));
      if (!stale()) setTranslatingProgress({ done: completed, total: phrases.length });

      let translations: TranslationResult[];
      if (misses.length === 0) {
        translations = phrases.map((_, i) => memoHits.get(i)!);
      } else {
        // 快通道（Stage-2）：渐进精翻模式或自动模式下绝不阻塞等待大模型，传 null 确保只走本地词库 + 在线引擎并发大竞速（150ms 秒级上屏！）
        const isProgressive =
          settings.enableLlmProgressiveRefine !== false &&
          selectedEngine === 'auto';
        const fastLlmConfig = isProgressive ? null : llmConfig;

        const fetched = await translatePhrasesProgressively(misses.map((i) => phrases[i]), {
          preset, llmConfig: fastLlmConfig, style, targetLang,
          batchSize: isForcedOnline ? 1 : (misses.length >= 16 ? 8 : undefined),
          request: isForcedOnline
            ? async (batch) => [await translateCaptureOnline(batch[0], selectedEngine, targetLang, effectivePreset(), settings)]
            : undefined,
          isStale: stale,
          onResult: (missIndex, result) => {
            if (stale()) return;
            const index = misses[missIndex];
            if (hasUsableTranslation(result)) memoPut(memoKey(phrases[index], targetLang, memoPreset, style, glossaryFp), result);
            publishResult(index, result);
            setTranslatingProgress({ done: ++completed, total: phrases.length });
          },
        });
        if (stale()) return;
        const byIdx = new Map<number, TranslationResult>();
        misses.forEach((pi, k) => {
          const tr = fetched[k];
          if (tr) {
            byIdx.set(pi, tr);
            if (hasUsableTranslation(tr)) {
              memoPut(memoKey(phrases[pi], targetLang, memoPreset, style, glossaryFp), tr);
            }
          }
        });
        translations = phrases.map(
          (_, i) => byIdx.get(i) ?? memoHits.get(i) ?? { original: phrases[i], translated: '', sourceTier: 'OCR' },
        );
      }

      let translatedCount = 0;
      const updatedBlocks = layout.blocks.map((block, i) => {
        const tr = translations[i];
        if (hasUsableTranslation(tr)) {
          translatedCount += 1;
          return { ...block, translated: tr.translated, sourceTier: tr.sourceTier, translationFailed: false };
        }
        return { ...block, translated: block.original, sourceTier: tr?.sourceTier || block.sourceTier, translationFailed: true };
      });
      if (stale()) return;
      setOverlayResult((prev) => (prev ? { ...prev, blocks: updatedBlocks } : prev));
      if (isWatch && watchModeRef.current) {
        appendWatchFeedBlocks(updatedBlocks);
      }
      setPipelineDiagnostics((prev) => ({ ...prev, translationMs: performance.now() - translationStartedAt }));
      setTranslatingProgress({ done: layout.blocks.length, total: layout.blocks.length });
      if (translatedCount < layout.blocks.length && !isWatch) {
        showFeedback(`⚠️ ${layout.blocks.length - translatedCount} 段暂未译出，可在卡片上重试`);
      }

      // 截图整场划词会话通过 cmdSaveCaptureSession 归档至「截图划词回放」，
      // 不再将零散碎块无脑刷屏写入全局历史记录，单个词块由用户在卡片上点击 ⭐ 主动加入生词本。

      // 保存整场划词会话，供主窗口「划词回放」重看与导出（监控 tick 不重复存档）
      const captureSessionId = `sess_${Date.now()}`;
      if (!isWatch) {
        cmdSaveCaptureSession({
          id: captureSessionId,
          timestamp: new Date().toLocaleString(),
          targetLang,
          engine: selectedEngine,
          blocks: updatedBlocks,
        }).catch((e) => console.warn('Capture session save failed:', e));
      }

      // ── Stage-3: 快慢双流渐进增强 (Speculative Progressive Translation) ──
      // 在线引擎并发大竞速首版译文已 150ms 秒级上屏呈现。
      // 若用户配置了可用的大模型，且开启了渐进精翻开关，后台异步发起大模型深度精翻，
      // 推导完成后平滑无缝替换对应卡片，并标记 [Model AI 精翻 ✨]。
      const candidateLlms: typeof settings.llmConfigs = [];
      if (
        llmConfig &&
        llmConfig.endpoint &&
        (llmConfig.apiKey || llmConfig.endpoint.includes('localhost') || llmConfig.endpoint.includes('127.0.0.1')) &&
        llmConfig.enabled !== false
      ) {
        candidateLlms.push(llmConfig);
      }
      (settings.llmConfigs || []).forEach((cfg) => {
        if (
          cfg.endpoint &&
          (cfg.apiKey || cfg.endpoint.includes('localhost') || cfg.endpoint.includes('127.0.0.1')) &&
          cfg.enabled !== false &&
          !candidateLlms.some((c) => c.id === cfg.id || (c.endpoint === cfg.endpoint && c.model === cfg.model))
        ) {
          candidateLlms.push(cfg);
        }
      });

      const enableProgressive = settings.enableLlmProgressiveRefine !== false;
      const isAutoMode = selectedEngine === 'auto';

      if (enableProgressive && candidateLlms.length > 0 && isAutoMode && !isWatch) {
        const refineCandidates: { index: number; phrase: string }[] = [];
        updatedBlocks.forEach((block, idx) => {
          if (shouldRefineCandidate(block)) {
            refineCandidates.push({ index: idx, phrase: block.original.trim() });
          }
        });

        if (refineCandidates.length > 0) {
          (async () => {
            const aiStartedAt = performance.now();
            try {
              setIsAiRefining(true);
              const phrasesToRefine = refineCandidates.map((c) => c.phrase);
              let resultMap: Record<string, string> = {};
              let usedLlm: (typeof candidateLlms)[0] | null = null;
              let lastErr: any = null;

              // 逐个尝试候选模型，首选失败自动轮转备用模型（如商汤欠费自动无缝切到 Gemini）
              for (const currentLlm of candidateLlms) {
                if (stale()) return;
                try {
                  const deadlineMs = Math.max(45_000, Math.min(120_000, Math.ceil(phrasesToRefine.length / 24) * 30_000));
                  const map = await withDeadline(cmdLlmBatchRefine(phrasesToRefine, currentLlm, style, targetLang), deadlineMs, 'AI 精翻超时');
                  if (map && Object.keys(map).length > 0) {
                    resultMap = map;
                    usedLlm = currentLlm;
                    break;
                  }
                } catch (e) {
                  lastErr = e;
                  console.warn(`[CaptureOverlay] LLM ${currentLlm.model || currentLlm.provider} failed:`, e);
                }
              }

              if (stale()) return;

              if (!usedLlm) {
                if (lastErr) {
                  const errMsg = String(lastErr);
                  if (errMsg.includes('429') || errMsg.includes('quota')) {
                    showFeedback('⚠️ AI 精翻跳过：大模型额度已用尽 (429)');
                  }
                }
                return;
              }

              const modelName = usedLlm.model || usedLlm.provider || 'AI';
              const tierLabel = `${modelName} AI 精翻 ✨`;
              const refinedByIdx = new Map<number, string>();
              refineCandidates.forEach(({ index, phrase }) => {
                const base = updatedBlocks[index];
                if (!base) return;
                const aiText = findBestTranslationMatch(phrase, resultMap);
                const trimmedAi = aiText?.trim();
                if (trimmedAi && trimmedAi !== base.original) {
                  refinedByIdx.set(index, trimmedAi);
                  memoPut(
                    memoKey(base.original, targetLang, memoPreset, style, glossaryFp),
                    {
                      original: base.original,
                      translated: trimmedAi,
                      sourceTier: tierLabel,
                    },
                  );
                }
              });

              if (refinedByIdx.size > 0 && !stale()) {
                const latestBlocks = updatedBlocks.map((b, i) => {
                  const trimmedAi = refinedByIdx.get(i);
                  return trimmedAi
                    ? { ...b, translated: trimmedAi, sourceTier: tierLabel, translationFailed: false }
                    : b;
                });
                setOverlayResult((prev) => {
                  if (!prev) return prev;
                  const nextBlocks = prev.blocks.map((b, i) => {
                    const trimmedAi = refinedByIdx.get(i);
                    return trimmedAi
                      ? { ...b, translated: trimmedAi, sourceTier: tierLabel, translationFailed: false }
                      : b;
                  });
                  return { ...prev, blocks: nextBlocks };
                });
                setPipelineDiagnostics((prev) => ({ ...prev, aiRefineMs: performance.now() - aiStartedAt }));
                showFeedback(`✨ ${modelName} 深度精翻已就绪`);
                // 使用同一 sessionId 原地更新回放会话，避免同一次截图产生两条重复记录
                cmdSaveCaptureSession({
                  id: captureSessionId,
                  timestamp: new Date().toLocaleString(),
                  targetLang,
                  engine: `${modelName} (Progressive Refined)`,
                  blocks: latestBlocks,
                }).catch(console.warn);
              }
            } catch (refineErr) {
              console.warn('[CaptureOverlay] Progressive LLM refinement error:', refineErr);
            } finally {
              if (!stale()) setIsAiRefining(false);
            }
          })();
        }
      }
    } catch (err) {
      console.warn('[CaptureOverlay] Stage-2 translation failed, keeping OCR text:', err);
      if (!stale() && !isWatch) {
        setPipelineDiagnostics((prev) => ({ ...prev, translationMs: performance.now() - translationStartedAt, failure: classifyTranslationFailure(err) }));
        // Mark every card as failed so each shows its own inline retry button
        setOverlayResult((prev) => prev
          ? { ...prev, blocks: prev.blocks.map((b) => ({ ...b, translated: b.original, translationFailed: true })) }
          : prev);
        showFeedback('⚠️ 翻译通道暂不可用，卡片上可单块重试');
      }
    } finally {
      if (!stale()) setTranslatingProgress(null);
    }
  }, [selectedEngine, settings, targetLang]);

  /** Per-card retry for a stage-2 translation failure (single block, single call). */
  const retryBlockTranslation = useCallback(async (blockIndex: number) => {
    if (!overlayResult) return;
    const block = overlayResult.blocks[blockIndex];
    if (!block) return;
    const epoch = processEpochRef.current;
    const translationEpoch = retranslateEpochRef.current;
    const stale = () => !mountedRef.current || epoch !== processEpochRef.current || translationEpoch !== retranslateEpochRef.current;
    const preset = selectedEngine !== 'auto' ? selectedEngine : effectivePreset();
    const llmConfig = resolveLlmConfig(selectedEngine);
    try {
      const tr = await withDeadline(isCaptureOnlineEngine(selectedEngine)
        ? translateCaptureOnline(block.original, selectedEngine, targetLang, effectivePreset(), settings)
        : cmdTranslatePhrasesStyled([block.original], preset, llmConfig, settings.translationStyle, targetLang).then((results) => results[0]),
      llmConfig ? 30_000 : 12_000, '翻译请求超时，请重试');
      if (stale()) return;
      if (hasUsableTranslation(tr)) {
        const memoPreset = isCaptureOnlineEngine(selectedEngine) ? `forced:${preset}` : preset;
        memoPut(memoKey(block.original, targetLang, memoPreset, settings.translationStyle, glossaryFp), tr);
        setOverlayResult((prev) => prev ? {
          ...prev,
          blocks: prev.blocks.map((b, j) => (j === blockIndex
            ? { ...b, translated: tr.translated, sourceTier: tr.sourceTier, translationFailed: false }
            : b)),
        } : prev);
        showFeedback('✅ 该卡片重试成功');
        setPipelineDiagnostics((prev) => ({ ...prev, failure: undefined }));
      } else {
        showFeedback('⚠️ 仍失败 — 可按 Tab 换引擎后再试');
      }
    } catch {
      if (!stale()) showFeedback('⚠️ 重试失败：翻译通道不可用');
    }
  }, [overlayResult, selectedEngine, settings, targetLang]);

  /** 内联编辑原位卡片：保存译文并同步写入翻译记忆缓存，立即生效于 1:1 导出 */
  const handleSaveCardEdit = useCallback(() => {
    if (!editingCard || !overlayResult) return;
    const targetBlock = overlayResult.blocks[editingCard.blockIndex];
    if (!targetBlock) {
      setEditingCard(null);
      return;
    }
    const nextOriginal = editingCard.original.trim() || targetBlock.original;
    const nextTranslated = editingCard.translated.trim() || nextOriginal;
    const preset = selectedEngine !== 'auto' ? selectedEngine : effectivePreset();
    const memoPreset = isCaptureOnlineEngine(selectedEngine) ? `forced:${preset}` : preset;
    memoPut(
      memoKey(nextOriginal, targetLang, memoPreset, settings.translationStyle, glossaryFp),
      { original: nextOriginal, translated: nextTranslated, sourceTier: '手动修订' },
    );
    setOverlayResult((prev) =>
      prev
        ? {
            ...prev,
            blocks: prev.blocks.map((b, idx) =>
              idx === editingCard.blockIndex
                ? {
                    ...b,
                    original: nextOriginal,
                    translated: nextTranslated,
                    sourceTier: '手动修订',
                    translationFailed: false,
                  }
                : b,
            ),
          }
        : prev,
    );
    setRenderedSizes((prev) => {
      if (!(editingCard.blockIndex in prev)) return prev;
      const next = { ...prev };
      delete next[editingCard.blockIndex];
      return next;
    });
    setEditingCard(null);
    showFeedback('✅ 已更新卡片译文并写入缓存');
  }, [editingCard, overlayResult, selectedEngine, effectivePreset, targetLang, settings.translationStyle, glossaryFp]);

  /** 内联编辑原位卡片：按用户修改后的原文重新翻译并即时写回 */
  const handleRetranslateCardEdit = useCallback(async () => {
    if (!editingCard || !overlayResult) return;
    const sourceText = editingCard.original.trim();
    if (!sourceText) {
      showFeedback('⚠️ 原文不能为空');
      return;
    }
    const blockIndex = editingCard.blockIndex;
    const epoch = processEpochRef.current;
    const translationEpoch = retranslateEpochRef.current;
    const stale = () =>
      !mountedRef.current || epoch !== processEpochRef.current || translationEpoch !== retranslateEpochRef.current;
    setEditingCard((prev) => (prev ? { ...prev, retranslating: true } : prev));
    const preset = selectedEngine !== 'auto' ? selectedEngine : effectivePreset();
    const llmConfig = resolveLlmConfig(selectedEngine);
    try {
      const tr = await withDeadline(
        isCaptureOnlineEngine(selectedEngine)
          ? translateCaptureOnline(sourceText, selectedEngine, targetLang, effectivePreset(), settings)
          : cmdTranslatePhrasesStyled([sourceText], preset, llmConfig, settings.translationStyle, targetLang).then(
              (results) => results[0],
            ),
        llmConfig ? 30_000 : 12_000,
        '重译请求超时，请重试',
      );
      if (stale()) return;
      if (hasUsableTranslation(tr)) {
        const memoPreset = isCaptureOnlineEngine(selectedEngine) ? `forced:${preset}` : preset;
        memoPut(memoKey(sourceText, targetLang, memoPreset, settings.translationStyle, glossaryFp), tr);
        setEditingCard((prev) =>
          prev && prev.blockIndex === blockIndex
            ? { ...prev, original: sourceText, translated: tr.translated, retranslating: false }
            : prev,
        );
        setOverlayResult((prev) =>
          prev
            ? {
                ...prev,
                blocks: prev.blocks.map((b, idx) =>
                  idx === blockIndex
                    ? {
                        ...b,
                        original: sourceText,
                        translated: tr.translated,
                        sourceTier: tr.sourceTier,
                        translationFailed: false,
                      }
                    : b,
                ),
              }
            : prev,
        );
        setRenderedSizes((prev) => {
          if (!(blockIndex in prev)) return prev;
          const next = { ...prev };
          delete next[blockIndex];
          return next;
        });
        showFeedback('✅ 已按修改后原文重新翻译');
      } else {
        setEditingCard((prev) => (prev ? { ...prev, retranslating: false } : prev));
        showFeedback('⚠️ 重译未返回有效译文，请手动微调');
      }
    } catch {
      if (!stale()) {
        setEditingCard((prev) => (prev ? { ...prev, retranslating: false } : prev));
        showFeedback('⚠️ 重译失败：翻译通道不可用');
      }
    }
  }, [editingCard, overlayResult, selectedEngine, effectivePreset, resolveLlmConfig, targetLang, settings, glossaryFp]);

  /** 把整场译文渲染为分享卡片 PNG 保存到图片库 */
  const exportOverlayImage = async () => {
    if (!overlayResult || overlayResult.blocks.length === 0) return;
    showFeedback('🖼 正在生成分享图片…');
    try {
      const { exportTranslationImage } = await import('../../services/exportImage');
      const activeBlocks = overlayResult.blocks.filter((_, idx) => !dismissedBlockIndexes.includes(idx));
      const exportList = activeBlocks.length > 0 ? activeBlocks : overlayResult.blocks;
      const path = await exportTranslationImage({
        title: '划词译文',
        lines: exportList.map((b) => ({
          original: b.original,
          translated: b.translated || b.original,
        })),
      });
      showFeedback(`✅ 已导出到 ${path.slice(-40)}`);
    } catch (e) {
      showFeedback(`⚠️ 导出失败：${String(e).slice(0, 40)}`);
    }
  };

  /** 把译文块钉成桌面贴图（统一置顶小窗，overlay 关闭后仍常驻） */
  const pinOverlayBlocks = (
    pinBlocks: { original: string; translated: string; sourceTier: string }[],
    title: string,
    originX: number,
    originY: number,
  ) => {
    if (pinBlocks.length === 0) return;
    const id = `pin_${Date.now()}`;
    cmdOpenPin({
      id,
      title: title || "翻译结果",
      blocks: pinBlocks,
      x: Math.round((typeof window !== 'undefined' ? window.screenX : 0) + originX),
      y: Math.round((typeof window !== 'undefined' ? window.screenY : 0) + originY),
      width: 460,
      height: 520,
    })
      .then(() => showFeedback('📌 已贴图到桌面（可拖拽 / 滚轮缩放）'))
      .catch((e) => showFeedback(`⚠️ 贴图失败：${String(e).slice(0, 40)}`));
  };

  /** 离屏合成选区截图：按需将底图、原位翻译色块与译文、SVG 标注合成到一张高保真图 */
  const getComposedRegionDataUrl = useCallback(
    async (rect: SelRect, includeTranslations: boolean, includeAnnotations: boolean): Promise<string> => {
      // Freeze the displayed mode, zoom, wrapping and dragged positions at
      // click time, before IPC/image decoding can allow another render.
      const root = containerRef.current;
      if (includeTranslations && !root) throw new Error('原位显示已关闭，请重新截图');
      const overlaySnapshot = includeTranslations && root ? serializeOverlayRegion(root, rect) : null;
      const b64 = await cmdGetRegionImageBase64(rect, ...readViewport());
      if (!b64) throw new Error('无法读取选区底图');

      return new Promise<string>((resolve, reject) => {
        const img = new Image();
        img.onload = async () => {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('无法创建图片画布');

            // 1. 底层干净屏幕原图
            ctx.drawImage(img, 0, 0);

            const scaleX = img.width / Math.max(1, rect.width);
            const scaleY = img.height / Math.max(1, rect.height);

            // 2. Paint the actual visible in-place layers. Source erasures
            // remain below every card, just as on screen; panel/hidden modes
            // do not invent invisible cover cards during export.
            await drawOverlaySnapshot(ctx, overlaySnapshot, canvas.width, canvas.height);

            // 3. SVG 标注绘制（矩形、箭头、涂鸦画笔、马赛克、文字）
            if (includeAnnotations && annotations && annotations.length > 0) {
              for (const ann of annotations) {
                ctx.save();
                ctx.strokeStyle = ann.color;
                ctx.fillStyle = ann.color;
                ctx.lineWidth = Math.max(1, ann.strokeWidth * scaleX);

                if (ann.type === 'rect' && ann.start && ann.end) {
                  const x = (Math.min(ann.start.x, ann.end.x) - rect.x) * scaleX;
                  const y = (Math.min(ann.start.y, ann.end.y) - rect.y) * scaleY;
                  const w = Math.abs(ann.end.x - ann.start.x) * scaleX;
                  const h = Math.abs(ann.end.y - ann.start.y) * scaleY;
                  ctx.strokeRect(x, y, w, h);
                } else if (ann.type === 'arrow' && ann.start && ann.end) {
                  const x1 = (ann.start.x - rect.x) * scaleX;
                  const y1 = (ann.start.y - rect.y) * scaleY;
                  const x2 = (ann.end.x - rect.x) * scaleX;
                  const y2 = (ann.end.y - rect.y) * scaleY;

                  ctx.beginPath();
                  ctx.moveTo(x1, y1);
                  ctx.lineTo(x2, y2);
                  ctx.stroke();

                  const angle = Math.atan2(y2 - y1, x2 - x1);
                  const headLen = Math.max(10, 14 * scaleX);
                  ctx.beginPath();
                  ctx.moveTo(x2, y2);
                  ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
                  ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
                  ctx.closePath();
                  ctx.fill();
                } else if (ann.type === 'pen' && ann.points && ann.points.length > 1) {
                  ctx.beginPath();
                  const p0 = ann.points[0];
                  ctx.moveTo((p0.x - rect.x) * scaleX, (p0.y - rect.y) * scaleY);
                  for (let i = 1; i < ann.points.length; i++) {
                    const pt = ann.points[i];
                    ctx.lineTo((pt.x - rect.x) * scaleX, (pt.y - rect.y) * scaleY);
                  }
                  ctx.stroke();
                } else if (ann.type === 'mosaic' && ann.start && ann.end) {
                  const mx = Math.round((Math.min(ann.start.x, ann.end.x) - rect.x) * scaleX);
                  const my = Math.round((Math.min(ann.start.y, ann.end.y) - rect.y) * scaleY);
                  const mw = Math.round(Math.abs(ann.end.x - ann.start.x) * scaleX);
                  const mh = Math.round(Math.abs(ann.end.y - ann.start.y) * scaleY);
                  if (mw > 0 && mh > 0) {
                    const blockSize = Math.max(8, Math.round(12 * scaleX));
                    for (let px = mx; px < mx + mw; px += blockSize) {
                      for (let py = my; py < my + mh; py += blockSize) {
                        const sampleX = Math.max(0, Math.min(canvas.width - 1, px));
                        const sampleY = Math.max(0, Math.min(canvas.height - 1, py));
                        const drawX = Math.max(0, px);
                        const drawY = Math.max(0, py);
                        const blockW = Math.max(0, Math.min(blockSize, canvas.width - drawX, mx + mw - px));
                        const blockH = Math.max(0, Math.min(blockSize, canvas.height - drawY, my + mh - py));
                        if (blockW <= 0 || blockH <= 0) continue;
                        const imgData = ctx.getImageData(sampleX, sampleY, 1, 1);
                        const [r, g, b] = imgData.data;
                        ctx.fillStyle = `rgb(${r},${g},${b})`;
                        ctx.fillRect(drawX, drawY, blockW, blockH);
                      }
                    }
                  }
                } else if (ann.type === 'text' && ann.text && ann.x !== undefined && ann.y !== undefined) {
                  const tx = (ann.x - rect.x) * scaleX;
                  const ty = (ann.y - rect.y) * scaleY;
                  const textSize = Math.round(16 * scaleY);
                  ctx.font = `bold ${textSize}px sans-serif`;
                  ctx.fillText(ann.text, tx, ty);
                }
                ctx.restore();
              }
            }

            resolve(canvas.toDataURL('image/png'));
          } catch (error) {
            reject(error);
          }
        };
        img.onerror = () => reject(new Error('选区底图解码失败'));
        img.src = 'data:image/bmp;base64,' + b64;
      });
    },
    [readViewport, annotations]
  );

  /** Copy the selection region image (clean desktop BMP or composed with annotations/translations) to clipboard. */
  const copyRegionImage = useCallback(
    async (rect: SelRect, options?: { forceComposed?: boolean }) => {
      try {
        const hasAnnotations = annotations.length > 0;
        const hasTranslations = phase === 'overlay' && displayMode === 'cover' && !!overlayResult?.blocks?.length;

        const shouldCompose = options?.forceComposed ?? (hasAnnotations || hasTranslations);

        if (shouldCompose) {
          const dataUrl = await getComposedRegionDataUrl(rect, hasTranslations, hasAnnotations);
          if (dataUrl) {
            const ok = await cmdCopyComposedImage(dataUrl);
            showFeedback(ok ? '📷 1:1 原位视觉合成图已复制到剪贴板' : '⚠️ 图片复制失败');
            return;
          }
        }

        const ok = await cmdCopyRegionImage(rect, ...readViewport());
        showFeedback(ok ? '📷 选区图片已复制到剪贴板' : '⚠️ 图片复制失败');
      } catch (err) {
        showFeedback(`⚠️ 图片复制失败：${err instanceof Error ? err.message.slice(0, 40) : String(err)}`);
      }
    },
    [readViewport, annotations, phase, displayMode, overlayResult, getComposedRegionDataUrl, showFeedback]
  );

  /** Save the selection region image as PNG under Pictures/猫步翻译/. */
  const saveRegionImage = useCallback(
    async (rect: SelRect, options?: { forceComposed?: boolean }) => {
      try {
        const hasAnnotations = annotations.length > 0;
        const hasTranslations = phase === 'overlay' && displayMode === 'cover' && !!overlayResult?.blocks?.length;
        const shouldCompose = options?.forceComposed ?? (hasAnnotations || hasTranslations);

        if (shouldCompose) {
          const dataUrl = await getComposedRegionDataUrl(rect, hasTranslations, hasAnnotations);
          if (dataUrl) {
            const path = await cmdSaveComposedImage(dataUrl);
            showFeedback(`💾 1:1 视觉合成图已保存：…${path.slice(-46)}`);
            return;
          }
        }

        const path = await cmdSaveRegionImage(rect, ...readViewport());
        showFeedback(`💾 已保存：…${path.slice(-46)}`);
      } catch (err) {
        showFeedback(`⚠️ 图片保存失败：${err instanceof Error ? err.message.slice(0, 40) : String(err)}`);
      }
    },
    [readViewport, annotations, phase, displayMode, overlayResult, getComposedRegionDataUrl, showFeedback]
  );

  /** Stable callback: real card sizes join the AABB collision layout (monotonic max width prevents wrap oscillation). */
  const handleRenderedSize = useCallback((blockIndex: number, size: { width: number; height: number }) => {
    setRenderedSizes((prev) => {
      const cur = prev[blockIndex];
      const nextWidth = cur ? Math.max(cur.width, size.width) : size.width;
      // Cards already filter interior jitter. Do not filter a second time at
      // 2px and discard the small edge corrections they deliberately report.
      if (cur && Math.abs(cur.height - size.height) <= 0.5 && Math.abs(cur.width - nextWidth) <= 0.5) return prev;
      return { ...prev, [blockIndex]: { width: nextWidth, height: size.height } };
    });
  }, []);

  useEffect(() => {
    setRenderedSizes({});
  }, [cardViewMode, globalFontScale]);

  const cycleCardView = useCallback(() => {
    setCardViewMode((m) => (m === 'translated' ? 'original' : m === 'original' ? 'bilingual' : 'translated'));
  }, []);

  const handleZoomIn = useCallback(() => {
    setGlobalFontScale((prev) => Math.min(2.0, Math.max(0.6, +(prev + 0.1).toFixed(2))));
  }, []);

  const handleZoomOut = useCallback(() => {
    setGlobalFontScale((prev) => Math.min(2.0, Math.max(0.6, +(prev - 0.1).toFixed(2))));
  }, []);

  const handleZoomReset = useCallback(() => {
    setGlobalFontScale(1.0);
    showFeedback('🔤 字号已复位至 100%');
  }, []);

  const handleSpeechActive = useCallback(() => {
    if (!overlayResult || overlayResult.blocks.length === 0) return;

    // 若当前通过鼠标或键盘显式激活了某张卡片，优先朗读该卡片原文
    if (activeBlockIdx !== null && activeBlockIdx < overlayResult.blocks.length) {
      const targetBlock = overlayResult.blocks[activeBlockIdx];
      if (targetBlock && targetBlock.original) {
        const text = targetBlock.original.trim();
        if (text) {
          speakText(text, { lang: detectSpeechLang(text) });
          showFeedback(`🔊 正在朗读第 ${activeBlockIdx + 1} 段原文...`);
          return;
        }
      }
    }

    // 若无特定激活卡片，默认全文连续朗读整个选区内所有段落原文
    const textPieces = overlayResult.blocks
      .map((b) => b.original.trim())
      .filter(Boolean);

    if (textPieces.length === 0) return;

    const fullText = textPieces.join('\n');
    const firstPiece = textPieces[0];
    speakText(fullText, { lang: detectSpeechLang(firstPiece) });

    if (textPieces.length > 1) {
      showFeedback(`🔊 正在全文连续朗读 (共 ${textPieces.length} 段)...`);
    } else {
      showFeedback(`🔊 正在朗读原文...`);
    }
  }, [overlayResult, activeBlockIdx]);

  const processSelection = useCallback(async (selection: { x: number; y: number; width: number; height: number }) => {
    stopSpeech();
    // 记忆本次选区，供 R 键快速重划、监控模式复用与跨重启持久化
    rememberLastSelection(selection);
    // Cancel guard: bumping the epoch invalidates any in-flight recognition
    const epoch = ++processEpochRef.current;

    setAdjustRect(selection);
    setPhase('processing');
    setIsAiRefining(false);
    setTranslatingProgress(null);
    setBannerDismissed(false);
    setCardMenu(null);
    setPipelineDiagnostics({ captureMs: lastCaptureMsRef.current });

    try {
      // ── Stage 1 (fast, ~100-300ms): OCR + layout + background colors only.
      // Cards render immediately with the ORIGINAL text — the user sees the
      // capture landed exactly where they drew it, no dead spinner time.
      const ocrStartedAt = performance.now();
      const layout = await withDeadline(cmdRegionOcrLayout(
        selection,
        ...readViewport(),
        detectedOcrPreset(),
      ), 30_000, '文字识别超时，请缩小选区后重试');

      if (!mountedRef.current) return;
      if (epoch !== processEpochRef.current) return; // cancelled while awaiting
      setPipelineDiagnostics({ captureMs: lastCaptureMsRef.current, ocrLayoutMs: performance.now() - ocrStartedAt });

      await applyLayoutAndTranslate(layout);
    } catch (err) {
      if (typeof window === 'undefined' || !mountedRef.current || epoch !== processEpochRef.current) return;
      console.error('[CaptureOverlay] Region OCR failed:', err);
      setPipelineDiagnostics((prev) => ({ ...prev, failure: classifyTranslationFailure(err) }));
      setPhase((settings.captureReleaseAction ?? 'auto') === 'adjust' && adjustRect ? 'adjusting' : 'selecting');
      setStartPos(null);
      setCurrPos(null);
      if ((settings.captureReleaseAction ?? 'auto') !== 'adjust') {
        setAdjustRect(null);
      }
      const msg = err instanceof Error ? err.message : String(err);
      showActionToast({
        message: `⚠️ 识别失败：${msg.slice(0, 60)}`,
        actionLabel: '重试',
        onAction: () => {
          setActionToast(null);
          void processSelectionRef.current(selection);
        },
      });
    }
  }, [readViewport, applyLayoutAndTranslate, adjustRect, settings.captureReleaseAction, detectedOcrPreset]);

  // ── Shift multi-select: OCR every queued rect, merge into a single overlay ──
  const processPendingRects = useCallback(async (override?: SelRect[]) => {
    const rects = override ?? pendingRects;
    if (rects.length === 0) return;
    setPendingRects([]);
    setAdjustRect(null);

    setPhase('processing');
    setIsAiRefining(false);
    setTranslatingProgress(null);
    setBannerDismissed(false);
    const epoch = ++processEpochRef.current;
    setPipelineDiagnostics({ captureMs: lastCaptureMsRef.current });

    try {
      const viewport = readViewport();
      const ocrStartedAt = performance.now();
      const layouts = await withDeadline(Promise.all(
        rects.map((sel) => cmdRegionOcrLayout(sel, ...viewport, detectedOcrPreset())),
      ), 30_000, '多选区文字识别超时，请减少选区后重试');
      if (!mountedRef.current || epoch !== processEpochRef.current) return;
      setPipelineDiagnostics({ captureMs: lastCaptureMsRef.current, ocrLayoutMs: performance.now() - ocrStartedAt });

      const blocks = layouts.flatMap((l) => l.blocks);
      const unionX = Math.min(...rects.map((s) => s.x));
      const unionY = Math.min(...rects.map((s) => s.y));
      const unionR = Math.max(...rects.map((s) => s.x + s.width));
      const unionB = Math.max(...rects.map((s) => s.y + s.height));
      const union = { x: unionX, y: unionY, width: unionR - unionX, height: unionB - unionY };
      rememberLastSelection(union);

      if (blocks.length === 0) {
        setEmptyNotice('多个选区内均未识别到清晰文本，请重新划框');
        if (emptyNoticeTimerRef.current) clearTimeout(emptyNoticeTimerRef.current);
        emptyNoticeTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setEmptyNotice(null);
        }, 2500);
        setPhase('selecting');
        return;
      }

      const merged: OverlayResult = {
        blocks,
        selectionX: union.x,
        selectionY: union.y,
        selectionW: union.width,
        selectionH: union.height,
      };
      await applyLayoutAndTranslate(merged);
    } catch (err) {
      if (!mountedRef.current || epoch !== processEpochRef.current) return;
      console.error('[CaptureOverlay] Multi-region OCR failed:', err);
      setPhase('selecting');
      setStartPos(null);
      setCurrPos(null);
      const msg = err instanceof Error ? err.message : String(err);
      showActionToast({
        message: `⚠️ 多选区识别失败：${msg.slice(0, 50)}`,
        actionLabel: '重试',
        onAction: () => {
          setActionToast(null);
          void processPendingRects(rects);
        },
      });
    }
  }, [pendingRects, readViewport, applyLayoutAndTranslate, detectedOcrPreset]);

  // ── Region watch: refresh the pinned region on an interval ─────────────────
  const cancelWatchTick = useCallback(() => {
    const tick = watchTickRef.current;
    if (!tick || tick.cancelled) return;
    tick.cancelled = true;
    if (tick.processEpoch === processEpochRef.current) {
      lastWatchTextRef.current = null;
      setTranslatingProgress(null);
    }
  }, []);

  const stopWatch = useCallback(() => {
    cancelWatchTick();
    watchModeRef.current = false;
    watchPausedRef.current = false;
    watchViewportRef.current = null;
    setWatchMode(false);
    setWatchPaused(false);
    setWatchExported(false);
    if (watchTimerRef.current) {
      clearInterval(watchTimerRef.current);
      watchTimerRef.current = null;
    }
    lastWatchTextRef.current = null;
    watchQuietFailuresRef.current = 0;
  }, [cancelWatchTick]);

  const runWatchTick = useCallback(async function runWatchTick() {
    const overlaySession = overlaySessionRef.current;
    if (overlaySession?.status !== 'open' || !watchModeRef.current || watchPausedRef.current) return;
    const previous = watchTickRef.current;
    if (previous?.overlaySession === overlaySession) {
      if (!previous.cancelled) return;
      // Cancelled OCR/translation requests can finish in the background.
      // Only the hide/show pair must finish before we sample the screen again.
      if (previous.restoringOverlay) {
        previous.refreshAfterRestore = runWatchTick;
        return;
      }
    }
    const selection = LAST_SELECTION;
    const watchViewport = watchViewportRef.current;
    if (!selection || !watchViewport) return;
    const tick: WatchTick = { overlaySession, cancelled: false };
    watchTickRef.current = tick;
    // A poll without a frame change must not cancel translations still running
    // for this region. Invalidate them only when a replacement layout is ready.
    const epoch = processEpochRef.current;
    const ocrStartedAt = performance.now();
    const isCurrentOverlay = () => overlaySession.status === 'open' && overlaySessionRef.current === overlaySession;
    const isCurrentWatch = () =>
      !tick.cancelled && isCurrentOverlay() && epoch === processEpochRef.current;
    const desktopLayoutChanged = (error: unknown) => String(error).includes('显示器布局已变化');
    try {
      let layout: OverlayResult;
      const native = isTauri();
      const viewport = readViewport();
      // The watched selection is in CSS pixels from the moment watch starts.
      // A changed viewport or DPR would map those numbers to different pixels.
      const viewportChanged = (current: ReturnType<typeof readViewport>) =>
        native && current.some((value, axis) => value !== watchViewport[axis]);
      if (viewportChanged(viewport)) {
        await handleCloseRef.current(true);
        return;
      }
      if (native) {
        try {
          // Quiet path: Rust refreshes only the watched rect in place — the
          // overlay window never hides, so there is zero on-screen flicker.
          layout = await withDeadline(cmdWatchTick(selection, ...viewport, detectedOcrPreset()), 30_000, '区域监控识别超时');
          if (!isCurrentWatch()) return;
          if (!layout || !Array.isArray(layout.blocks)) {
            throw new Error('区域监控返回了无效 OCR 布局');
          }
          watchQuietFailuresRef.current = 0;
        } catch (error) {
          if (!isCurrentWatch()) return;
          if (desktopLayoutChanged(error)) {
            await handleCloseRef.current(true);
            return;
          }
          // Fallback: legacy refresh (hide overlay → capture → restore).
          // Persistent quiet-path failure auto-stops the watch instead of
          // degrading into the old flicker every tick.
          watchQuietFailuresRef.current += 1;
          if (watchQuietFailuresRef.current >= 3) {
            stopWatch();
            showFeedback('⚠️ 静默监控通道不可用，已停止区域监控');
            return;
          }
          tick.restoringOverlay = true;
          try {
            const payload = await cmdBeginCapture(true);
            // Begin has already hidden the window. Finish restoring this
            // overlay even if only the watch was stopped or paused.
            if (!isCurrentOverlay()) return;
            captureScaleRef.current = payload.scaleFactor || 1;
            await cmdShowOverlay();
          } catch (restoreError) {
            if (isCurrentOverlay()) {
              console.warn('[Watch] overlay restoration failed:', restoreError);
              await handleCloseRef.current(true);
            }
            return;
          } finally {
            tick.restoringOverlay = false;
          }
          if (!isCurrentOverlay()) return;
          const restoredViewport = readViewport();
          if (viewportChanged(restoredViewport)) {
            await handleCloseRef.current(true);
            return;
          }
          if (!isCurrentWatch()) return;
          layout = await withDeadline(cmdRegionOcrLayout(selection, ...restoredViewport, detectedOcrPreset()), 30_000, '区域监控识别超时');
        }
      } else {
        layout = await withDeadline(cmdRegionOcrLayout(selection, ...viewport, detectedOcrPreset()), 30_000, '区域监控识别超时');
      }
      if (!isCurrentWatch()) return;
      if (viewportChanged(readViewport())) {
        await handleCloseRef.current(true);
        return;
      }
      if (!layout || !Array.isArray(layout.blocks)) {
        throw new Error('区域监控回退后仍未得到有效 OCR 布局');
      }

      // Text alone is not a frame identity: after scrolling, identical text can
      // move while coordinates, dimensions and background patches all change.
      const fingerprint = JSON.stringify(layout.blocks.map((b) => [
        b.original,
        Math.round(b.logicalX / 4),
        Math.round(b.logicalY / 4),
        Math.round(b.logicalW / 4),
        Math.round(b.logicalH / 4),
        b.bgCss,
      ]));
      if (fingerprint === lastWatchTextRef.current) return;
      tick.processEpoch = ++processEpochRef.current;
      lastWatchTextRef.current = fingerprint;
      setPipelineDiagnostics({ ocrLayoutMs: performance.now() - ocrStartedAt });
      await applyLayoutAndTranslate(layout, tick);
    } catch (e) {
      if (isCurrentWatch() && desktopLayoutChanged(e)) {
        await handleCloseRef.current(true);
        return;
      }
      console.warn('[Watch] tick failed:', e);
    } finally {
      if (watchTickRef.current === tick) {
        watchTickRef.current = null;
        if (isCurrentOverlay()) tick.refreshAfterRestore?.();
      }
    }
  }, [readViewport, applyLayoutAndTranslate, detectedOcrPreset, stopWatch]);

  const toggleWatch = useCallback(() => {
    if (watchModeRef.current) {
      stopWatch();
      showFeedback('⏹ 已停止区域监控');
      return;
    }
    if (!LAST_SELECTION || phase !== 'overlay') {
      showFeedback('请先划选一个区域，再按 W 开启监控');
      return;
    }
    watchModeRef.current = true;
    watchPausedRef.current = false;
    watchViewportRef.current = readViewport();
    setWatchMode(true);
    setWatchPaused(false);
    setWatchHudCollapsed(false);
    setWatchExported(false);
    setWatchFeed([]);
    lastWatchTextRef.current = overlayResult && overlayResult.blocks.every((block) => block.translated)
      ? JSON.stringify(overlayResult.blocks.map((b) => [
          b.original,
          Math.round(b.logicalX / 4),
          Math.round(b.logicalY / 4),
          Math.round(b.logicalW / 4),
          Math.round(b.logicalH / 4),
          b.bgCss,
        ]))
      : null;
    showFeedback(`🔄 区域监控已开启 · 每 ${watchIntervalSec}s 自动重译 (W 停止)`);
    runWatchTick();
    // 定时器由下方 useEffect 统一创建，watchIntervalMs 变化时自动按新间隔重建
  }, [phase, overlayResult, readViewport, runWatchTick, stopWatch, watchIntervalSec]);

  const toggleWatchPause = useCallback(() => {
    if (!watchModeRef.current) return;
    const nextPaused = !watchPausedRef.current;
    watchPausedRef.current = nextPaused;
    setWatchPaused(nextPaused);
    if (nextPaused) {
      cancelWatchTick();
      if (watchTimerRef.current) {
        clearInterval(watchTimerRef.current);
        watchTimerRef.current = null;
      }
      showFeedback('⏸ 区域监控已暂停（保持监控态）');
    } else {
      showFeedback('▶ 区域监控已继续');
      void runWatchTick();
    }
  }, [cancelWatchTick, runWatchTick]);

  const handleCopyWatchItem = useCallback((item: WatchFeedItem) => {
    void copyTextSafely(item.translated || item.original, '📋 已复制该条监控记录');
    setWatchCopiedId(item.id);
    if (watchCopyTimerRef.current) clearTimeout(watchCopyTimerRef.current);
    watchCopyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setWatchCopiedId(null);
    }, 1500);
  }, [copyTextSafely]);

  const handleExportWatchLog = useCallback(async () => {
    if (watchFeed.length === 0) {
      showFeedback('⚠️ 当前监控流暂无可导出记录');
      return;
    }
    const mdLines = [
      '# 猫步区域监控日志',
      '',
      `- 导出时间：${new Date().toLocaleString()}`,
      `- 刷新间隔：${watchIntervalSec}s`,
      `- 记录条数：${watchFeed.length}`,
      '',
      ...watchFeed.map(
        (item, idx) => `${idx + 1}. **[${item.timestamp}]** ${item.translated}\n   > ${item.original}`,
      ),
    ];
    await copyTextSafely(mdLines.join('\n'), '✅ 已复制 Markdown 监控日志到剪贴板');
    setWatchExported(true);
    if (watchExportTimerRef.current) clearTimeout(watchExportTimerRef.current);
    watchExportTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setWatchExported(false);
    }, 2200);
  }, [watchFeed, watchIntervalSec, copyTextSafely]);

  const handleClearWatchFeed = useCallback(() => {
    setWatchFeed([]);
    setWatchExported(false);
    showFeedback('🧹 已清空监控实时流');
  }, []);

  // 监控定时器统一在此管理：开启监控时启动，关闭或暂停时清理；
  // 设置页修改刷新间隔后运行中的定时器立即热更新，无需关掉重开。
  useEffect(() => {
    if (!watchMode || watchPaused) return;
    watchTimerRef.current = setInterval(() => {
      runWatchTick();
    }, watchIntervalMs);
    return () => {
      if (watchTimerRef.current) clearInterval(watchTimerRef.current);
      watchTimerRef.current = null;
    };
  }, [watchMode, watchPaused, watchIntervalMs, runWatchTick]);

  // Youdao-style display mode toggle (persisted; M key shortcut)
  const toggleDisplayMode = useCallback(() => {
    const next = displayModeRef.current === 'cover' ? 'panel' : 'cover';
    displayModeRef.current = next;
    setDisplayMode(next);
    setOverlayViewMode(next === 'panel' ? 'panel' : 'cover');
    showFeedback(next === 'panel' ? '🪟 已切换为结果面板模式（有道式）' : '🃏 已切换为原位覆盖模式');
  }, [setOverlayViewMode]);

  processSelectionRef.current = processSelection;
  processPendingRef.current = processPendingRects;
  toggleWatchRef.current = toggleWatch;
  stopWatchRef.current = stopWatch;
  toggleDisplayModeRef.current = toggleDisplayMode;

  const handleUndoAnnotation = useCallback(() => {
    setAnnotations((prev) => prev.slice(0, -1));
  }, []);

  const handleOcrExtract = useCallback(async () => {
    if (phase === 'overlay' && overlayResult && overlayResult.blocks.length > 0) {
      const fullText = overlayResult.blocks.map((b) => b.original).join('\n');
      if (!fullText.trim()) {
        showFeedback('⚠️ 未在选区内识别到文字');
        return;
      }
      await copyTextSafely(fullText, '📋 文字已提取并复制到剪贴板！');
      setOcrModalText(fullText);
      return;
    }

    const rectToOcr = adjustRect || (overlayResult ? {
      x: overlayResult.selectionX,
      y: overlayResult.selectionY,
      width: overlayResult.selectionW,
      height: overlayResult.selectionH,
    } : null);

    if (!rectToOcr) return;
    const epoch = ++processEpochRef.current;
    setPhase('processing');
    try {
      const layout = await withDeadline(
        cmdRegionOcrLayout(rectToOcr, ...readViewport(), detectedOcrPreset()),
        30_000,
        '文字识别超时，请缩小选区后重试'
      );
      if (!mountedRef.current || epoch !== processEpochRef.current) return;
      const fullText = layout.blocks.map((b) => b.original).join('\n');
      if (!fullText.trim()) {
        showFeedback('⚠️ 未在选区内识别到文字');
        setPhase('adjusting');
        return;
      }
      await copyTextSafely(fullText, '📋 文字已提取并复制到剪贴板！');
      setOcrModalText(fullText);
      setPhase('adjusting');
    } catch (err) {
      if (!mountedRef.current || epoch !== processEpochRef.current) return;
      console.error('[CaptureOverlay] OCR extract failed:', err);
      showFeedback('⚠️ OCR 提取失败');
      setPhase('adjusting');
    }
  }, [phase, overlayResult, adjustRect, readViewport, copyTextSafely, detectedOcrPreset]);

  saveRegionImageRef.current = saveRegionImage;
  handleOcrExtractRef.current = handleOcrExtract;
  handleUndoAnnotationRef.current = handleUndoAnnotation;

  const onMouseUp = useCallback(async (e?: React.MouseEvent) => {
    // Finish an in-progress drawing annotation
    if (drawingAnnotationRef.current) {
      const finished = drawingAnnotationRef.current;
      drawingAnnotationRef.current = null;
      setAnnotations((prev) => [...prev, finished]);
      setDrawingAnnotation(null);
      return;
    }
    // Finish an adjust gesture (resize / move) — don't fall through to processing
    if (adjustHandle) {
      setAdjustHandle(null);
      adjustStartRef.current = null;
      return;
    }
    if (!isDragging || !startPos || !currPos) return;
    setIsDragging(false);

    const x = Math.min(startPos.x, currPos.x);
    const y = Math.min(startPos.y, currPos.y);
    const w = Math.abs(startPos.x - currPos.x);
    const h = Math.abs(startPos.y - currPos.y);

    if (w < 12 || h < 12) {
      setStartPos(null);
      setCurrPos(null);
      return;
    }

    const rect = encloseSelection({ x, y, width: w, height: h });
    setStartPos(null);
    setCurrPos(null);

    // Shift+release: queue this rect for multi-region recognition (Enter runs all)
    if (e && e.shiftKey) {
      setPendingRects((prev) => {
        const next = [...prev, rect];
        showFeedback(`＋ 已叠加 ${next.length} 个选区（Enter 一起识别）`);
        return next;
      });
      return;
    }

    // Manual adjust mode (user enabled in settings): freeze the rect for resize/move/nudge before recognition
    if (settings.captureReleaseAction === 'adjust') {
      setAdjustRect(rect);
      setPhase('adjusting');
      return;
    }

    // Default 'auto': trigger recognition immediately upon release
    setAdjustRect(rect);
    await processSelection(rect);
  }, [isDragging, startPos, currPos, processSelection, adjustHandle, settings.captureReleaseAction, drawingAnnotation]);

  // ── Double-click smart snap: OCR around the cursor and auto-fit the whole
  // paragraph — no precise dragging needed for a seamless capture experience.
  const onDoubleClick = useCallback(async (e: React.MouseEvent) => {
    if ((phase !== 'selecting' && phase !== 'adjusting') || isDragging) return;
    if ((e.target as HTMLElement).closest('.overlay-block')) return;
    if ((e.target as HTMLElement).closest('.overlay-text-annotation-box')) return;
    if ((e.target as HTMLElement).closest('.overlay-toolbar')) return;
    if ((e.target as HTMLElement).closest('.snipping-toolbar-container')) return;
    if ((e.target as HTMLElement).closest('.overlay-panel')) return;

    const r = containerRef.current?.getBoundingClientRect();
    if (!r) return;
    const lx = e.clientX - r.left;
    const ly = e.clientY - r.top;

    // Adjust mode + double-click inside the frozen rect = confirm recognition
    if (phase === 'adjusting' && adjustRect && pointInRect({ x: lx, y: ly }, adjustRect)) {
      e.preventDefault();
      await processSelection({ ...adjustRect });
      return;
    }

    setSnapping(true);
    snappingRef.current = true;
    const snapEpoch = processEpochRef.current;
    try {
      const snapped = await withDeadline(cmdSnapRegion(
        lx,
        ly,
        ...readViewport(),
      ), 30_000, '文本吸附超时');
      if (!mountedRef.current || snapEpoch !== processEpochRef.current) return;
      if (!snapped || snapped.width < 12 || snapped.height < 12) {
        showFeedback('🪄 此处未检测到可吸附的文本段落');
        return;
      }
      showFeedback('🪄 已智能吸附文本段落');
      setPendingRects([]);
      setAdjustRect(null);
      snappingRef.current = false;
      setSnapping(false);
      await processSelection(encloseSelection(snapped));
    } catch (err) {
      console.warn('[CaptureOverlay] Snap failed:', err);
      if (mountedRef.current && snapEpoch === processEpochRef.current) showFeedback('⚠️ 文本吸附失败，请手动划框重试');
    } finally {
      if (snapEpoch === processEpochRef.current) {
        snappingRef.current = false;
        if (mountedRef.current) setSnapping(false);
      }
    }
  }, [phase, isDragging, readViewport, processSelection, adjustRect]);

  const onContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    if (!isPinned) {
      handleCloseRef.current();
    } else {
      showFeedback('📌 卡片已锁定 (按 Ctrl+P 解锁)');
    }
  }, [isPinned]);

  const handleClose = async (force: boolean = false) => {
    stopSpeech();
    const session = overlaySessionRef.current;
    if ((isPinned && !force) || !session || session.status === 'closing') {
      return;
    }
    session.status = 'closing';
    mountedRef.current = false;
    hoverEpochRef.current += 1;
    hoverBusyRef.current = false;
    setPhase('idle');
    setOverlayResult(null);
    setStartPos(null);
    setCurrPos(null);
    setCursorPos(null);
    setIsPinned(false);
    setBannerDismissed(false);
    setFeedbackToast(null);
    setTranslatingProgress(null);
    setIsAiRefining(false);
    setPipelineDiagnostics({});
    setAdjustRect(null);
    setAdjustHandle(null);
    adjustStartRef.current = null;
    setPendingRects([]);
    setAnnotations([]);
    drawingAnnotationRef.current = null;
    setDrawingAnnotation(null);
    textAnnotationDraftRef.current = null;
    setTextAnnotationDraft(null);
    setActiveTool(null);
    setOcrModalText(null);
    setSnapping(false);
    snappingRef.current = false;
    setCheatOpen(false);
    cheatOpenRef.current = false;
    setActionToast(null);
    setCardMenu(null);
    setDismissedBlockIndexes([]);
    setHoverBubble(null);
    setPinnedLookups([]);
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    setCardScales({});
    setRenderedSizes({});
    setActiveBlockIdx(null);
    setCardViewMode('translated');
    processEpochRef.current += 1;
    stopWatch();
    if (isTauri()) {
      try {
        await closeNativeOverlay();
      } catch (e) {
        console.warn('cmdCloseOverlay error:', e);
        if (overlaySessionRef.current === session) {
          session.status = 'close-failed';
          if (actionToastTimerRef.current) clearTimeout(actionToastTimerRef.current);
          setActionToast({
            message: '未能退出截图，请重试或按 Esc。',
            actionLabel: '重试退出',
            onAction: () => void handleCloseRef.current(true),
          });
        }
        return;
      }
    }
    if (overlaySessionRef.current === session) onClose();
  };
  handleCloseRef.current = handleClose;

  const isAiRefined = useMemo(() => {
    return (
      overlayResult?.blocks.some(
        (b) => !b.translationFailed && !!b.sourceTier && isSuccessfulLlmTier(b.sourceTier)
      ) ?? false
    );
  }, [overlayResult]);

  const aiEngineName = useMemo(() => {
    if (!overlayResult) return '';
    const blockWithAi = overlayResult.blocks.find(
      (b) => !b.translationFailed && !!b.sourceTier && isSuccessfulLlmTier(b.sourceTier)
    );
    if (!blockWithAi?.sourceTier) return '';
    const tier = blockWithAi.sourceTier;
    const match = tier.match(/\(([^)]+)\)/);
    if (match) return match[1].trim();
    const cleaned = tier.replace(/✨|AI|精翻/g, '').trim();
    return cleaned || 'AI';
  }, [overlayResult]);

  if (!isOpen) return null;

  const selBox = startPos && currPos ? {
    x: Math.min(startPos.x, currPos.x),
    y: Math.min(startPos.y, currPos.y),
    w: Math.abs(startPos.x - currPos.x),
    h: Math.abs(startPos.y - currPos.y),
  } : null;

  // The box the mask should spotlight: live drag rect, or the frozen adjust rect / active processing rect
  const activeBox = selBox
    ? selBox
    : ((phase === 'adjusting' || phase === 'processing') && adjustRect
        ? { x: adjustRect.x, y: adjustRect.y, w: adjustRect.width, h: adjustRect.height }
        : null);

  // 降级感知检测（仅当用户在工具栏主动切换为 AI 大模型时，若大模型失败降级才提示）
  const isLlmEngine =
    selectedEngine.startsWith('llm:') ||
    ['deepseek', 'openai', 'ollama', 'glm', 'gemini', 'claude', 'qwen', 'moonshot', 'kimi', 'custom', 'siliconflow', 'groq', 'ai', 'llm'].some((k) =>
      selectedEngine.toLowerCase().includes(k)
    ) ||
    !!settings.llmConfigs?.some(
      (c) => c.id === selectedEngine || `llm:${c.id}` === selectedEngine || c.model?.toLowerCase() === selectedEngine.toLowerCase()
    );

  let isDowngraded = false;
  let effectiveEngineName = '公共备用通道';

  if (phase === 'overlay' && overlayResult && overlayResult.blocks.length > 0) {
    // Aggregate across ALL blocks (the old first-block-only check misreported
    // mixed-tier results): downgraded = not a single block came back via LLM.
    const anyLlmSuccess = overlayResult.blocks.some((b) => !b.translationFailed && isSuccessfulLlmTier(b.sourceTier || ''));
    const primaryTier =
      overlayResult.blocks.map((b) => b.sourceTier || '').find((t) => t && t !== 'OCR')
      || overlayResult.blocks[0].sourceTier
      || '';

    if (isLlmEngine && !anyLlmSuccess) {
      isDowngraded = true;
      if (primaryTier.includes('Preset') || primaryTier.includes('词库') || primaryTier.includes('词典') || primaryTier.includes('Blender')) {
        effectiveEngineName = '3D 本地词库';
      } else if (primaryTier.includes('Google') || primaryTier.includes('谷歌')) {
        effectiveEngineName = 'Google 翻译';
      } else if (primaryTier.includes('MyMemory')) {
        effectiveEngineName = 'MyMemory 记忆库';
      } else if (primaryTier.includes('Bing') || primaryTier.includes('微软')) {
        effectiveEngineName = 'Bing 翻译';
      } else if (primaryTier.includes('Online') || primaryTier.includes('Fallback')) {
        effectiveEngineName = '公共在线通道';
      } else {
        effectiveEngineName = primaryTier || '备用通道';
      }
    }
  }

  const maskOpacity = 'rgba(2, 6, 12, 0.30)';
  const effectiveRect = adjustRect || (overlayResult ? {
    x: overlayResult.selectionX,
    y: overlayResult.selectionY,
    width: overlayResult.selectionW,
    height: overlayResult.selectionH,
  } : null);

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-[100] overflow-hidden select-none border-none outline-none"
      style={{
        cursor: adjustHandle
          ? HANDLE_CURSOR[adjustHandle] || 'move'
          : phase === 'processing'
          ? 'wait'
          : phase === 'overlay'
          ? 'default'
          : phase === 'adjusting'
          ? 'move'
          : 'crosshair',
        background: 'transparent',
      }}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      {/* 屏幕朗读器无障碍引导 / DOM就绪标识 */}
      <span className="sr-only">猫步划词</span>
      {/* ── 选区阶段全屏遮罩（聚光灯模式：选框内部完全透亮，全屏遮罩 100% 均匀无十字阴影重叠） ── */}
      {(phase === 'selecting' || phase === 'adjusting' || phase === 'processing' || isDragging) && (
        <svg className="absolute inset-0 w-full h-full pointer-events-none overflow-hidden z-[101]">
          <defs>
            <mask id="spotlight-selection-mask">
              <rect x="-20" y="-20" width="120%" height="120%" fill="white" />
              {activeBox && activeBox.w > 4 && (
                <rect
                  x={activeBox.x}
                  y={activeBox.y}
                  width={activeBox.w}
                  height={activeBox.h}
                  fill="black"
                />
              )}
              {pendingRects.map((r, i) => (
                <rect key={`mask-pending-${i}`} x={r.x} y={r.y} width={r.width} height={r.height} fill="black" />
              ))}
            </mask>
          </defs>
          <rect
            x="-20"
            y="-20"
            width="120%"
            height="120%"
            fill={maskOpacity}
            mask="url(#spotlight-selection-mask)"
          />
        </svg>
      )}

      {/* ── 选区高亮、虚影与控制点层 ────────────────────────────────────────── */}
      {(phase === 'selecting' || phase === 'adjusting' || phase === 'processing' || isDragging) && (
        <div className="absolute inset-0 pointer-events-none overflow-hidden z-[104]">
          {/* Shift 多选已排队的虚影选区 */}
          {pendingRects.map((rect, i) => (
            <div
              key={`pending-${i}`}
              data-testid={`pending-rect-${i}`}
              style={{
                position: 'absolute',
                left: rect.x,
                top: rect.y,
                width: rect.width,
                height: rect.height,
                border: '1.5px dashed rgba(52,211,153,0.85)',
                background: 'rgba(52,211,153,0.08)',
                zIndex: 104,
              }}
              className="rounded-[2px] pointer-events-none"
            >
              <span className="absolute -top-5 -right-1 text-[10px] font-mono font-bold bg-emerald-600 text-white px-1.5 rounded shadow">
                {i + 1}
              </span>
            </div>
          ))}

          {/* 选区尺寸微胶囊（位于选区左上角外侧或框内顶部，非阻塞透传） */}
          {activeBox && activeBox.w > 24 && (
            <div
              data-testid="selection-size-badge"
              className="overlay-vision-pill rounded-full pointer-events-none px-2.5 py-0.5 text-[10.5px] font-mono font-semibold flex items-center gap-1.5 whitespace-nowrap"
              style={{
                position: 'absolute',
                left: Math.max(8, Math.min(activeBox.x, vw - 220)),
                top: activeBox.y >= 34 ? activeBox.y - 26 : activeBox.y + 8,
                zIndex: 112,
                color: 'var(--g-text-1)',
              }}
            >
              <span>{Math.round(activeBox.w)} × {Math.round(activeBox.h)} px</span>
              {phase === 'adjusting' && (
                <span className="opacity-70 font-sans">· 双击吸附 / Enter 翻译</span>
              )}
            </div>
          )}

          {/* 选区矩形框与控制点 (识别中为极光科技蓝扫描框，调整态为方案 A 天蓝柔光框与圆形控点) */}
          {activeBox && activeBox.w > 4 && (
            <div
              style={{
                position: 'absolute',
                left: activeBox.x,
                top: activeBox.y,
                width: activeBox.w,
                height: activeBox.h,
                pointerEvents: 'none',
                zIndex: 105,
                border: phase === 'processing' ? '2px solid #38bdf8' : '2px solid #38bdf8',
                borderRadius: 6,
                boxShadow: phase === 'processing'
                  ? '0 0 18px rgba(56,189,248,0.52), inset 0 0 12px rgba(56,189,248,0.22)'
                  : 'inset 0 0 0 1px rgba(255,255,255,0.45), 0 0 22px rgba(56,189,248,0.30), 0 8px 28px rgba(0,0,0,0.28)',
              }}
              className={phase === 'processing' ? 'breathing-scan-box overflow-hidden' : ''}
            >
              {/* 识别处理中的全息激光扫描束与科技角标 */}
              {phase === 'processing' && (
                <>
                  <div className="laser-scan-fill" />
                  <div className="laser-scan-line" />
                  <div className="absolute top-0 left-0 w-2.5 h-2.5 border-t-2 border-l-2 border-sky-300 pointer-events-none" />
                  <div className="absolute top-0 right-0 w-2.5 h-2.5 border-t-2 border-r-2 border-sky-300 pointer-events-none" />
                  <div className="absolute bottom-0 left-0 w-2.5 h-2.5 border-b-2 border-l-2 border-sky-300 pointer-events-none" />
                  <div className="absolute bottom-0 right-0 w-2.5 h-2.5 border-b-2 border-r-2 border-sky-300 pointer-events-none" />
                </>
              )}

              {/* 调整模式：8 个圆形天蓝边控制点 */}
              {phase === 'adjusting' && adjustRect && ADJUST_HANDLES.map((h) => (
                <div
                  key={h.id}
                  data-handle={h.id}
                  data-testid={`adjust-handle-${h.id}`}
                  style={{
                    position: 'absolute',
                    width: 10,
                    height: 10,
                    borderRadius: 999,
                    background: '#ffffff',
                    border: '2px solid #0ea5e9',
                    boxShadow: '0 2px 6px rgba(0,0,0,0.4)',
                    pointerEvents: 'auto',
                    cursor: HANDLE_CURSOR[h.id] || 'default',
                    zIndex: 110,
                    ...h.style,
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── 激活标注工具时的全屏绘制交互层 (z-[215]) ────────────────────────── */}
      {activeTool && (
        <div
          className="absolute inset-0 z-[215] pointer-events-auto"
          style={{ cursor: 'crosshair' }}
        />
      )}

      {/* ── 标注层 (Annotations Layer) ───────────────────────────────────────── */}
      {(annotations.length > 0 || drawingAnnotation) && (
        <svg
          className="absolute inset-0 pointer-events-none z-[225] w-full h-full"
          style={{ overflow: 'visible' }}
        >
          <defs>
            {Array.from(new Set([...annotations.map((a) => a.color), ...(drawingAnnotation ? [drawingAnnotation.color] : []), annotationColor])).map((c) => (
              <marker
                key={c}
                id={`arrowhead-${c.replace(/[^a-zA-Z0-9_-]/g, '')}`}
                markerWidth="10"
                markerHeight="7"
                refX="9"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 10 3.5, 0 7" fill={c} />
              </marker>
            ))}
            <pattern id="mosaic-pattern" width="10" height="10" patternUnits="userSpaceOnUse">
              <rect width="5" height="5" fill="rgba(0,0,0,0.4)" />
              <rect x="5" width="5" height="5" fill="rgba(255,255,255,0.4)" />
              <rect y="5" width="5" height="5" fill="rgba(255,255,255,0.4)" />
              <rect x="5" y="5" width="5" height="5" fill="rgba(0,0,0,0.4)" />
            </pattern>
          </defs>

          {[...annotations, ...(drawingAnnotation ? [drawingAnnotation] : [])].map((ann) => {
            if (ann.type === 'pen' && ann.points && ann.points.length > 1) {
              const d = ann.points.reduce(
                (acc, pt, idx) => (idx === 0 ? `M ${pt.x} ${pt.y}` : `${acc} L ${pt.x} ${pt.y}`),
                ''
              );
              return (
                <path
                  key={ann.id}
                  d={d}
                  stroke={ann.color}
                  strokeWidth={ann.strokeWidth}
                  fill="none"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              );
            }
            if (ann.type === 'rect' && ann.start && ann.end) {
              const rx = Math.min(ann.start.x, ann.end.x);
              const ry = Math.min(ann.start.y, ann.end.y);
              const rw = Math.abs(ann.start.x - ann.end.x);
              const rh = Math.abs(ann.start.y - ann.end.y);
              return (
                <rect
                  key={ann.id}
                  x={rx}
                  y={ry}
                  width={rw}
                  height={rh}
                  stroke={ann.color}
                  strokeWidth={ann.strokeWidth}
                  fill="none"
                  rx="3"
                />
              );
            }
            if (ann.type === 'arrow' && ann.start && ann.end) {
              return (
                <line
                  key={ann.id}
                  x1={ann.start.x}
                  y1={ann.start.y}
                  x2={ann.end.x}
                  y2={ann.end.y}
                  stroke={ann.color}
                  strokeWidth={ann.strokeWidth}
                  strokeLinecap="round"
                  markerEnd={`url(#arrowhead-${ann.color.replace(/[^a-zA-Z0-9_-]/g, '')})`}
                />
              );
            }
            if (ann.type === 'mosaic' && ann.start && ann.end) {
              const mx = Math.min(ann.start.x, ann.end.x);
              const my = Math.min(ann.start.y, ann.end.y);
              const mw = Math.abs(ann.start.x - ann.end.x);
              const mh = Math.abs(ann.start.y - ann.end.y);
              return (
                <rect
                  key={ann.id}
                  x={mx}
                  y={my}
                  width={mw}
                  height={mh}
                  fill="url(#mosaic-pattern)"
                  stroke="rgba(0,0,0,0.3)"
                  strokeWidth="1"
                  rx="2"
                />
              );
            }
            if (ann.type === 'text' && ann.x !== undefined && ann.y !== undefined) {
              return (
                <text
                  key={ann.id}
                  x={ann.x}
                  y={ann.y}
                  fill={ann.color}
                  fontSize="16"
                  fontWeight="bold"
                  style={{ textShadow: '0 1px 3px rgba(0,0,0,0.8)' }}
                >
                  {ann.text}
                </text>
              );
            }
            return null;
          })}
        </svg>
      )}

      {/* ── 内联画布文字标注浮层 (替代 WebView2 下易阻塞的 window.prompt) ────── */}
      {textAnnotationDraft && (
        <div
          className={`overlay-text-annotation-box vision-modal-shell absolute z-[235] rounded-2xl px-2.5 py-2 border backdrop-blur-xl shadow-2xl min-w-[220px] max-w-[320px] ${
            isLight
              ? 'bg-white/92 border-slate-200/90 text-slate-800'
              : 'bg-zinc-900/90 border-white/15 text-zinc-100'
          }`}
          style={{
            left: Math.min(Math.max(8, textAnnotationDraft.x), Math.max(8, vw - 260)),
            top: Math.min(Math.max(8, textAnnotationDraft.y - 18), Math.max(8, vh - 96)),
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <input
            ref={textAnnotationInputRef}
            data-testid="overlay-text-annotation-input"
            type="text"
            autoFocus
            value={textAnnotationDraft.text}
            onChange={(e) => {
              const nextVal = e.target.value;
              setTextAnnotationDraft((prev) => {
                if (!prev) return prev;
                const updated = { ...prev, text: nextVal };
                textAnnotationDraftRef.current = updated;
                return updated;
              });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                commitTextAnnotationDraft();
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancelTextAnnotationDraft();
                return;
              }
              e.stopPropagation();
            }}
            placeholder="输入标注文字…"
            className={`w-full rounded-xl px-2.5 py-1.5 text-sm font-bold outline-none border transition ${
              isLight
                ? 'bg-white/90 border-slate-300/80 focus:border-[var(--accent)] placeholder:text-slate-400'
                : 'bg-black/35 border-white/15 focus:border-[var(--accent)] placeholder:text-zinc-500'
            }`}
            style={{ color: annotationColor }}
          />
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] select-none">
            <span className={isLight ? 'text-slate-500' : 'text-zinc-400'}>
              Enter 确认 · Esc 取消
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="overlay-text-annotation-confirm"
                onClick={() => commitTextAnnotationDraft()}
                className="px-2 py-0.5 rounded-lg bg-[var(--accent)] text-white font-semibold hover:brightness-110 transition cursor-pointer"
                title="确认标注 (Enter)"
              >
                确认
              </button>
              <button
                type="button"
                data-testid="overlay-text-annotation-cancel"
                onClick={cancelTextAnnotationDraft}
                className={`px-1.5 py-0.5 rounded-lg font-medium transition cursor-pointer ${
                  isLight
                    ? 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                    : 'bg-white/10 text-zinc-300 hover:bg-white/15'
                }`}
                title="取消标注 (Esc)"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 现代选区悬浮工具条 (SnippingToolbar: 仅在已划定选区 adjusting/overlay 时在选区下方贴附展示，不再常驻屏幕顶部) ── */}
      {(phase === 'adjusting' || phase === 'overlay') && effectiveRect && (
        <SnippingToolbar
          testId="adjust-confirm-bar"
          activeTool={activeTool}
          onSelectTool={setActiveTool}
          selectedColor={annotationColor}
          onSelectColor={setAnnotationColor}
          strokeWidth={annotationStrokeWidth}
          onSelectStrokeWidth={setAnnotationStrokeWidth}
          onTranslate={() => {
            if (phase === 'overlay') {
              retranslateBlocks(targetLang, selectedEngine, true);
            } else if (effectiveRect) {
              processSelectionRef.current({ ...effectiveRect });
            } else {
              if (pendingRects.length > 0) {
                processPendingRef.current();
              } else {
                processSelectionRef.current({ x: 0, y: 0, width: vw, height: vh });
              }
            }
          }}
          onOcr={handleOcrExtract}
          onUndo={handleUndoAnnotation}
          canUndo={annotations.length > 0}
          onPin={() => {
            setIsPinned((prev) => {
              const next = !prev;
              showFeedback(next ? '📌 已锁定 (防误触退出)' : '🔓 已解除锁定');
              return next;
            });
          }}
          isPinned={isPinned}
          onSave={() => void saveRegionImage(effectiveRect || { x: 0, y: 0, width: vw, height: vh })}
          onCopy={() => {
            if (phase === 'overlay' && overlayResult && overlayResult.blocks.length > 0) {
              const fullTranslated = overlayResult.blocks.map((b) => b.translated).join('\n');
              void copyTextSafely(fullTranslated, '📋 全部译文已复制到剪贴板！');
            } else {
              void copyRegionImage(effectiveRect || { x: 0, y: 0, width: vw, height: vh });
            }
          }}
          onCancel={() => {
            if (phase === 'overlay') {
              handleClose(true);
            } else if (phase === 'adjusting') {
              setAdjustRect(null);
              setPendingRects([]);
              setAnnotations([]);
              textAnnotationDraftRef.current = null;
              setTextAnnotationDraft(null);
              setPhase('selecting');
            } else {
              handleClose(true);
            }
          }}
          onConfirm={async () => {
            if (phase === 'overlay' && overlayResult && overlayResult.blocks.length > 0) {
              const fullTranslated = overlayResult.blocks.map((b) => b.translated).join('\n');
              await copyTextSafely(fullTranslated, '📋 全部译文已复制并退出');
            } else {
              await copyRegionImage(effectiveRect || { x: 0, y: 0, width: vw, height: vh });
            }
            await handleClose(true);
          }}
          isProcessing={!!translatingProgress}
          targetLang={targetLang}
          onSelectLanguage={handleLanguageChange}
          selectedEngine={selectedEngine}
          onSelectEngine={handleEngineChange}
          settings={settings}
          watchMode={watchMode}
          onToggleWatch={() => toggleWatch()}
          onCheatSheet={() => setCheatOpen(true)}
          isDowngraded={isDowngraded}
          effectiveEngineName={effectiveEngineName}
          isAiRefined={isAiRefined}
          isAiRefining={isAiRefining}
          aiEngineName={aiEngineName}
          bannerDismissed={bannerDismissed}
          viewMode={cardViewMode}
          onSelectViewMode={setCardViewMode}
          backdropMode={backdropMode}
          onSelectBackdropMode={(mode) => {
            setBackdropMode(mode);
            const labels: Record<OverlayBackdropMode, string> = {
              seamless: '无痕融色',
              glass: '毛玻璃透景',
              contrast: '高对比护眼',
              stroke: '纯净双描边',
            };
            showFeedback(`🎨 底板模式：${labels[mode]}`);
          }}
          onSpeech={handleSpeechActive}
          fontScale={globalFontScale}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onZoomReset={handleZoomReset}
          onToolbarSizeChange={setToolbarSize}
          canCopyStructuredTable={
            phase === 'overlay' &&
            !!overlayResult &&
            overlayResult.blocks.filter((_, idx) => !dismissedBlockIndexes.includes(idx)).length >= 2
          }
          structuredTableFormat={structuredTableFormat}
          onCopyStructuredTable={(fmt) => void handleCopyStructuredTable(fmt)}
          onToggleStructuredTableFormat={() => {
            setStructuredTableFormat((prev) => {
              const next: StructuredTableFormat = prev === 'markdown' ? 'tsv' : 'markdown';
              showFeedback(next === 'tsv' ? '📊 表格复制格式：Excel TSV' : '📊 表格复制格式：Markdown');
              return next;
            });
          }}
          onReAdjust={
            phase === 'overlay' && overlayResult
              ? () => {
                  processEpochRef.current += 1;
                  stopWatchRef.current();
                  setAdjustRect({
                    x: overlayResult.selectionX,
                    y: overlayResult.selectionY,
                    width: overlayResult.selectionW,
                    height: overlayResult.selectionH,
                  });
                  setOverlayResult(null);
                  setTranslatingProgress(null);
                  setIsAiRefining(false);
                  setPhase('adjusting');
                }
              : undefined
          }
          style={{
            position: 'absolute',
            zIndex: 220,
            left: Math.max(
              12,
              Math.min(
                effectiveRect.x + (effectiveRect.width - Math.min(toolbarSize.width || 480, vw - 24)) / 2,
                Math.max(12, vw - Math.min(toolbarSize.width || 480, vw - 24) - 12)
              )
            ),
            top:
              effectiveRect.y + effectiveRect.height + 10 + (toolbarSize.height || 78) > vh - 10
                ? Math.max(10, effectiveRect.y - (toolbarSize.height || 78) - 10)
                : effectiveRect.y + effectiveRect.height + 10,
          }}
        />
      )}

      {/* ── 提取文字 (OCR) 浮窗 ────────────────────────────────────────────── */}
      {ocrModalText && (
        <div
          className="fixed inset-0 z-[250] flex items-center justify-center bg-black/45 backdrop-blur-sm animate-fade-in pointer-events-auto"
          onMouseDown={e => e.stopPropagation()}
          onMouseUp={e => e.stopPropagation()}
          onDoubleClick={e => e.stopPropagation()}
          onClick={() => setOcrModalText(null)}
        >
          <div
            className="vision-modal-shell animate-modal-pop max-w-md w-full mx-4 rounded-[22px] p-5 space-y-4"
            style={{ color: 'var(--g-text-1)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b pb-3" style={{ borderColor: 'var(--g-hairline)' }}>
              <div className="flex items-center gap-2">
                <span
                  className="px-2 py-1 rounded-xl font-bold text-xs"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                >
                  📄 OCR
                </span>
                <h3 className="font-bold text-sm">提取文本内容</h3>
              </div>
              <button
                type="button"
                onClick={() => setOcrModalText(null)}
                className="lg-btn lg-btn-ghost !p-1.5 !rounded-full cursor-pointer"
                title="关闭"
              >
                ✕
              </button>
            </div>

            <textarea
              value={ocrModalText}
              onChange={(e) => setOcrModalText(e.target.value)}
              rows={6}
              className="lg-input w-full p-3 !rounded-xl text-xs font-mono resize-none outline-none"
            />

            <div className="flex items-center justify-end gap-2">
              {onSendToMainWindow && (
                <button
                  type="button"
                  onClick={() => {
                    onSendToMainWindow(ocrModalText);
                    setOcrModalText(null);
                    void handleCloseRef.current(true);
                  }}
                  className="lg-btn !px-4 !py-2 !rounded-full font-semibold text-xs shadow-sm cursor-pointer flex items-center gap-1.5"
                >
                  ↗ 发送到主窗口
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  void copyTextSafely(ocrModalText, '📋 已复制到剪贴板');
                  setOcrModalText(null);
                }}
                className="lg-btn lg-btn-primary !px-4 !py-2 !rounded-full font-semibold text-xs shadow-sm cursor-pointer flex items-center gap-1.5"
              >
                📋 复制并关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 双击智能吸附进行中指示 ─────────────────────────────────────────────── */}
      {snapping && cursorPos && (
        <div
          data-testid="snap-loading"
          className="absolute pointer-events-none z-[214] flex items-center gap-2 rounded-full border border-sky-400/40 bg-slate-900/92 px-3 py-1.5 shadow-2xl backdrop-blur-md"
          style={{ left: cursorPos.x + 18, top: cursorPos.y + 18 }}
        >
          <svg className="animate-spin h-3.5 w-3.5 text-sky-400" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <span className="text-xs font-semibold text-sky-200">🪄 正在吸附文本段落…</span>
        </div>
      )}

      {/* ── 悬停取词模式：暗幕 + 底部提示 + 译文气泡 + 已钉住的词条 ─────────────── */}
      {phase === 'hovering' && (
        <div className="absolute inset-0 pointer-events-none z-[100]" style={{ background: 'rgba(2, 6, 12, 0.45)' }} />
      )}
      {phase === 'hovering' && (
        <div
          data-testid="hover-hint"
          className="absolute bottom-10 left-1/2 -translate-x-1/2 z-[240] pointer-events-none animate-fade-in"
        >
          <div className="flex items-center gap-2 rounded-full border border-violet-400/40 bg-slate-900/88 px-4 py-1.5 shadow-2xl text-xs font-semibold text-violet-200 backdrop-blur-md">
            🖱 悬停取词 · 光标停在文字上自动翻译 · 气泡内 📌 钉住 · H 切回划框 · Esc 退出
          </div>
        </div>
      )}
      {phase === 'hovering' && pinnedLookups.map((hit, i) => (
        <div
          key={`pinned-${i}`}
          data-testid={`pinned-lookup-${i}`}
          className="absolute z-[200] max-w-[380px] rounded-xl border border-violet-400/40 bg-slate-900/92 px-3 py-2 shadow-2xl backdrop-blur-md"
          style={{ left: Math.max(8, Math.min(hit.x, vw - 390)), top: Math.min(hit.y + hit.height + 6, vh - 100) }}
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-[10.5px] font-mono text-zinc-400 truncate">{hit.text}</p>
            <button
              type="button"
              onClick={() => setPinnedLookups((prev) => prev.filter((_, j) => j !== i))}
              className="text-zinc-400 hover:text-rose-400 transition cursor-pointer text-[11px] shrink-0"
              title="移除此词条"
            >
              ✕
            </button>
          </div>
          <p className="text-sm font-bold text-violet-200 break-words">{hit.translated || '（未翻译）'}</p>
        </div>
      ))}
      {phase === 'hovering' && hoverBubble && (
        <div
          data-testid="hover-bubble"
          className="absolute z-[230] max-w-[380px] rounded-xl border border-violet-400/60 bg-slate-900/95 px-3 py-2 shadow-2xl backdrop-blur-xl animate-fade-in"
          style={{
            left: Math.max(8, Math.min(hoverBubble.x, vw - 390)),
            top: Math.min(hoverBubble.y + hoverBubble.height + 8, vh - 110),
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <p className="text-[10.5px] font-mono text-zinc-400 break-all">{hoverBubble.text}</p>
              <p className="text-sm font-bold text-violet-200 break-words">
                {hoverBubble.translated || '翻译中…'}
              </p>
            </div>
            <div className="flex items-center gap-1 shrink-0 text-[11px]">
              <button
                type="button"
                title="钉住此词条"
                className="p-1 rounded-md text-zinc-300 hover:text-amber-300 hover:bg-white/10 transition cursor-pointer"
                onClick={() => {
                  setPinnedLookups((prev) => [...prev, hoverBubble]);
                  setHoverBubble(null);
                }}
              >
                📌
              </button>
              <button
                type="button"
                title="复制译文"
                className="p-1 rounded-md text-zinc-300 hover:text-sky-300 hover:bg-white/10 transition cursor-pointer"
                onClick={() => {
                  void copyTextSafely(hoverBubble.translated || hoverBubble.text, '📋 已复制');
                }}
              >
                📋
              </button>
              <button
                type="button"
                title="朗读原文"
                className="p-1 rounded-md text-zinc-300 hover:text-sky-300 hover:bg-white/10 transition cursor-pointer"
                onClick={() => {
                  speakText(hoverBubble.text, { lang: detectSpeechLang(hoverBubble.text) });
                }}
              >
                🔊
              </button>
              <button
                type="button"
                title="收藏到生词本"
                className="p-1 rounded-md text-zinc-300 hover:text-amber-300 hover:bg-white/10 transition cursor-pointer"
                onClick={() => {
                  saveTranslationHistory(hoverBubble.text, hoverBubble.translated, `${hoverBubble.tier || 'hover'} (⭐已生词本)`, true).catch(console.warn);
                  showFeedback('⭐ 已收藏至生词本');
                }}
              >
                ⭐
              </button>
            </div>
          </div>
          {hoverBubble.tier && (
            <span className="inline-block mt-1 text-[9px] font-mono text-zinc-500">{hoverBubble.tier}</span>
          )}
        </div>
      )}



      {/* ── CaptureOverlay 翻译中态微光全息指示胶囊 ─────────────────────────── */}
      {phase === 'processing' && (
        <div
          className="absolute z-[220] pointer-events-auto flex items-center justify-center animate-fade-in"
          style={
            activeBox && activeBox.w > 4
              ? {
                  position: 'absolute',
                  left: Math.max(16, Math.min(activeBox.x + activeBox.w / 2 - 140, vw - 300)),
                  top: activeBox.y + activeBox.h + 14 > vh - 60
                    ? Math.max(16, activeBox.y - 52)
                    : activeBox.y + activeBox.h + 14,
                }
              : {
                  position: 'absolute',
                  inset: 0,
                }
          }
        >
          <div
            className="overlay-vision-pill flex items-center gap-2.5 rounded-full px-4 py-2 transition-all duration-200"
            style={{ color: 'var(--g-text-1)' }}
          >
            {/* 脉冲星芒 AI 图标 */}
            <div className="relative flex items-center justify-center w-4 h-4 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-60" />
              <svg className="relative w-3.5 h-3.5 text-sky-500 animate-spin" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
            </div>

            <span className="font-bold text-xs tracking-wide bg-gradient-to-r from-sky-500 via-blue-500 to-indigo-500 bg-clip-text text-transparent" data-testid="processing-label">
              ✨ 正在极速识别并翻译…
            </span>

            <button
              type="button"
              data-testid="cancel-processing-btn"
              onClick={() => cancelProcessing()}
              className="lg-btn !ml-1 !px-2.5 !py-0.5 !rounded-full text-[11px] font-semibold cursor-pointer flex items-center gap-1 hover:text-rose-500"
              title="取消本次识别（回到选区）"
            >
              <span>✕</span>
              <span>取消</span>
            </button>
          </div>
        </div>
      )}

      {/* ── Empty OCR Notice Toast ──────────────────────────────────────────────── */}
      {emptyNotice && (
        <div className="absolute top-18 left-1/2 -translate-x-1/2 z-[130] pointer-events-none">
          <div className="flex items-center gap-2 bg-amber-950/90 border border-amber-500/40 rounded-full px-5 py-2 shadow-2xl text-xs font-semibold text-amber-200">
            <span>⚠️</span>
            <span>{emptyNotice}</span>
          </div>
        </div>
      )}

      {/* ── 🔴 区域监控实时字幕流 HUD（Liquid Glass 可折叠悬浮窗，避开选区） ── */}
      {phase === 'overlay' && watchMode && (() => {
        const hudPos = computeWatchHudPosition(effectiveRect || LAST_SELECTION, vw, vh, watchHudCollapsed);
        return (
          <aside
            data-testid="overlay-watch-hud"
            data-watch-paused={watchPaused ? 'true' : 'false'}
            data-collapsed={watchHudCollapsed ? 'true' : 'false'}
            className="overlay-toolbar vision-modal-shell animate-fade-in absolute z-[245] flex flex-col overflow-hidden rounded-2xl pointer-events-auto select-none"
            style={{
              left: hudPos.left,
              top: hudPos.top,
              width: hudPos.width,
              maxHeight: watchHudCollapsed ? 52 : Math.min(340, Math.max(180, vh - 32)),
              color: 'var(--g-text-1)',
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onMouseUp={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.stopPropagation()}
          >
            {/* HUD 顶栏：呼吸红点 + 状态/间隔 + 暂停继续 + 折叠 */}
            <div
              className="flex items-center justify-between gap-2 px-3 py-2 border-b shrink-0"
              style={{
                borderColor: watchHudCollapsed ? 'transparent' : 'var(--g-hairline)',
                background: 'var(--g-surface-2)',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
                  {!watchPaused && (
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-75" />
                  )}
                  <span
                    className={`relative inline-flex rounded-full h-2.5 w-2.5 ${
                      watchPaused
                        ? 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.6)]'
                        : 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.75)]'
                    }`}
                  />
                </span>
                <span className="text-[11px] font-bold tracking-tight truncate">
                  {watchPaused ? '监控已暂停' : '区域监控中'}
                </span>
                <span
                  className="text-[10px] font-mono px-1.5 py-0.5 rounded-full border shrink-0 tabular-nums"
                  style={{
                    background: 'var(--g-surface-3)',
                    borderColor: 'var(--g-border)',
                    color: 'var(--g-text-2)',
                  }}
                >
                  {watchIntervalSec}s · {watchFeed.length}/{MAX_WATCH_FEED_ITEMS}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  data-testid="watch-pause-toggle"
                  onClick={toggleWatchPause}
                  className="lg-btn !px-2 !py-0.5 !rounded-full text-[10px] font-semibold cursor-pointer whitespace-nowrap transition-all"
                  style={
                    watchPaused
                      ? {
                          background: 'rgba(16, 185, 129, 0.16)',
                          borderColor: 'rgba(16, 185, 129, 0.45)',
                          color: isLight ? '#047857' : '#34d399',
                        }
                      : {
                          background: 'rgba(244, 63, 94, 0.12)',
                          borderColor: 'rgba(244, 63, 94, 0.35)',
                          color: isLight ? '#be123c' : '#fb7185',
                        }
                  }
                  title={watchPaused ? '继续监控轮询' : '暂停轮询（保留监控态与字幕流）'}
                >
                  {watchPaused ? '▶ 继续' : '⏸ 暂停'}
                </button>
                <button
                  type="button"
                  data-testid="watch-hud-collapse-btn"
                  onClick={() => setWatchHudCollapsed((prev) => !prev)}
                  className="lg-btn lg-btn-ghost !px-1.5 !py-0.5 !rounded-full text-[10px] cursor-pointer"
                  title={watchHudCollapsed ? '展开实时字幕流' : '折叠实时字幕流'}
                  aria-label={watchHudCollapsed ? '展开监控 HUD' : '折叠监控 HUD'}
                >
                  {watchHudCollapsed ? '▾' : '▴'}
                </button>
              </div>
            </div>

            {/* 滚动去重实时变化流 */}
            {!watchHudCollapsed && (
              <>
                <div
                  ref={watchFeedListRef}
                  data-testid="watch-feed-list"
                  className="flex-1 min-h-0 max-h-[210px] overflow-y-auto scrollbar-thin px-2.5 py-2 space-y-1.5"
                >
                  {watchFeed.length === 0 ? (
                    <div
                      className="py-5 px-3 text-center text-[11px] rounded-xl border border-dashed"
                      style={{ borderColor: 'var(--g-border)', color: 'var(--g-text-3)' }}
                    >
                      等待监控选区文字变化（自动去重，最多保留 {MAX_WATCH_FEED_ITEMS} 条）…
                    </div>
                  ) : (
                    watchFeed.map((item) => {
                      const copied = watchCopiedId === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-testid="watch-feed-item"
                          onClick={() => handleCopyWatchItem(item)}
                          className="w-full text-left px-2.5 py-1.5 rounded-xl border transition-all cursor-pointer group hover:border-[var(--accent-border)]"
                          style={{
                            background: copied ? 'var(--accent-soft)' : 'var(--g-surface-1)',
                            borderColor: copied ? 'var(--accent-border)' : 'var(--g-hairline)',
                          }}
                          title="点击复制该条译文"
                        >
                          <div className="flex items-center justify-between gap-2 mb-0.5">
                            <span
                              className="text-[9.5px] font-mono tabular-nums px-1.5 py-0.5 rounded-md"
                              style={{ background: 'var(--g-surface-3)', color: 'var(--g-text-3)' }}
                            >
                              {item.timestamp}
                            </span>
                            <span
                              className="text-[9.5px] font-medium transition-opacity"
                              style={{ color: copied ? 'var(--accent-text)' : 'var(--g-text-3)', opacity: copied ? 1 : 0.75 }}
                            >
                              {copied ? '✓ 已复制' : '点击复制'}
                            </span>
                          </div>
                          <div
                            className="text-[10.5px] font-mono leading-snug break-words"
                            style={{ color: 'var(--g-text-3)' }}
                          >
                            {item.original}
                          </div>
                          <div
                            className="text-[12px] font-semibold leading-snug break-words mt-0.5"
                            style={{ color: 'var(--g-text-1)' }}
                          >
                            → {item.translated}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>

                {/* 底栏操作：导出监控日志 + 清空流 */}
                <div
                  className="flex items-center justify-between gap-2 px-3 py-1.5 border-t shrink-0"
                  style={{ borderColor: 'var(--g-hairline)', background: 'var(--g-surface-2)' }}
                >
                  <button
                    type="button"
                    data-testid="watch-export-log-btn"
                    disabled={watchFeed.length === 0}
                    onClick={() => void handleExportWatchLog()}
                    className="lg-btn !px-2.5 !py-1 !rounded-full text-[10.5px] font-semibold cursor-pointer disabled:opacity-40 transition-all"
                    style={
                      watchExported
                        ? {
                            background: 'rgba(16, 185, 129, 0.16)',
                            borderColor: 'rgba(16, 185, 129, 0.45)',
                            color: isLight ? '#047857' : '#34d399',
                          }
                        : {
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                            color: 'var(--accent-text)',
                          }
                    }
                    title="导出并复制 Markdown 时间轴监控日志"
                  >
                    {watchExported ? '✓ 已导出日志' : '📤 导出监控日志'}
                  </button>
                  <button
                    type="button"
                    data-testid="watch-clear-feed-btn"
                    disabled={watchFeed.length === 0}
                    onClick={handleClearWatchFeed}
                    className="lg-btn lg-btn-ghost !px-2 !py-1 !rounded-full text-[10.5px] font-medium cursor-pointer disabled:opacity-40 hover:text-rose-500 transition-colors"
                    title="清空当前监控变化流"
                  >
                    清空流
                  </button>
                </div>
              </>
            )}
          </aside>
        );
      })()}

      {/* ── Stage-2 non-blocking progress chip (translations streaming in) ────── */}
      {phase === 'overlay' && translatingProgress && (
        <div className="absolute bottom-10 left-1/2 -translate-x-1/2 z-[240] pointer-events-none animate-fade-in">
          <div className="overlay-vision-pill flex items-center gap-2.5 rounded-full px-4 py-1.5" style={{ color: 'var(--accent-text)' }}>
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-sky-400" />
            </span>
            <span className="text-xs font-bold font-mono">
              译文接管中 {translatingProgress.done}/{translatingProgress.total}
            </span>
          </div>
        </div>
      )}

      {/* ── Stage-3 progressive AI refinement chip ────────────────────────────── */}
      {phase === 'overlay' && isAiRefining && !translatingProgress && (
        <div className="absolute bottom-10 left-1/2 -translate-x-1/2 z-[240] pointer-events-none animate-fade-in">
          <div className="overlay-vision-pill flex items-center gap-2 rounded-full px-4 py-1.5" style={{ color: 'var(--accent-text)' }}>
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-indigo-400" />
            </span>
            <span className="text-xs font-bold font-mono">
              ⚡ 极速机翻已就绪 · AI 正在深度润色精翻...
            </span>
          </div>
        </div>
      )}

      {phase === 'overlay' && overlayResult && overlayResult.blocks.length > 0 && (
        <PipelineDiagnostics data={pipelineDiagnostics} blocks={overlayResult.blocks} isLight={isLight} />
      )}

      {/* ── Feedback Toast (Copy / Pin / Voice actions) ────────────────────────── */}
      {feedbackToast && (
        <div className="absolute bottom-10 left-1/2 -translate-x-1/2 z-[250] pointer-events-none animate-fade-in">
          <div className="overlay-vision-pill flex items-center gap-2 rounded-full px-4 py-1.5 text-xs font-bold" style={{ color: 'var(--g-text-1)' }}>
            <span>{feedbackToast}</span>
          </div>
        </div>
      )}

      {/* ── Actionable toast (stage-1 retry 等) ───────────────────────────────── */}
      {actionToast && (
        <div className="absolute bottom-24 left-1/2 -translate-x-1/2 z-[255] pointer-events-auto animate-fade-in" data-testid="action-toast">
          <div className="flex items-center gap-3 bg-slate-900/95 border border-amber-400/50 rounded-full px-4 py-1.5 shadow-2xl text-xs font-semibold text-amber-200 backdrop-blur-md">
            <span>{actionToast.message}</span>
            <button
              type="button"
              onClick={() => actionToast.onAction()}
              className="px-2.5 py-0.5 rounded-full bg-amber-500 text-white hover:bg-amber-400 transition cursor-pointer font-bold"
            >
              {actionToast.actionLabel}
            </button>
            <button
              type="button"
              onClick={() => setActionToast(null)}
              className="text-zinc-400 hover:text-white transition cursor-pointer"
              title="忽略"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* ── Card context menu（卡片右键：复制/朗读/收藏/隐藏，不再误关整场） ────── */}
      {cardMenu && overlayResult && overlayResult.blocks[cardMenu.blockIndex] && (
        <div
          className="overlay-card-menu vision-modal-shell animate-modal-pop absolute z-[260] rounded-2xl p-1.5 w-48 min-w-[184px] max-w-[210px] pointer-events-auto overflow-hidden"
          data-testid="card-context-menu"
          style={{
            left: Math.max(10, Math.min(cardMenu.x, vw - 210)),
            top: Math.max(10, Math.min(cardMenu.y, vh - 320)),
            color: 'var(--g-text-1)',
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {(() => {
            const mb = overlayResult.blocks[cardMenu.blockIndex];
            const items: { label: string; testId?: string; run: () => void }[] = [
              {
                label: '✏️ 编辑此卡片译文',
                testId: 'card-menu-edit',
                run: () => {
                  setEditingCard({
                    blockIndex: cardMenu.blockIndex,
                    original: mb.original,
                    translated: mb.translated || '',
                    retranslating: false,
                  });
                },
              },
              { label: '📋 复制译文', run: () => void copyTextSafely(mb.translated || mb.original, '📋 已复制译文') },
              { label: '📄 复制原文', run: () => void copyTextSafely(mb.original, '📋 已复制原文') },
              {
                label: '🔊 朗读原文',
                run: () => {
                  speakText(mb.original, { lang: detectSpeechLang(mb.original) });
                  showFeedback('🔊 正在朗读原文...');
                },
              },
              {
                label: '⭐ 收藏到生词本',
                run: () => {
                  saveTranslationHistory(mb.original, mb.translated, `${mb.sourceTier} (⭐已生词本)`, true).catch(console.warn);
                  showFeedback('⭐ 已收藏至生词本');
                },
              },
            ];
            items.push({ label: mb.translationFailed ? '🔄 重试翻译' : '🔄 重新翻译此段', run: () => void retryBlockTranslation(cardMenu.blockIndex) });
            items.push({
              label: '🚫 隐藏此卡片',
              run: () => setDismissedBlockIndexes((prev) => [...prev, cardMenu.blockIndex]),
            });
            const selRect: SelRect = {
              x: overlayResult.selectionX,
              y: overlayResult.selectionY,
              width: overlayResult.selectionW,
              height: overlayResult.selectionH,
            };
            items.push({
              label: '📌 贴图此卡片',
              run: () => pinOverlayBlocks(
                [{ original: mb.original, translated: mb.translated, sourceTier: mb.sourceTier }],
                '划词 · 单卡片',
                mb.logicalX,
                mb.logicalY + 24,
              ),
            });
            items.push({
              label: '📌 贴图全部译文',
              run: () => {
                const active = overlayResult.blocks.filter((_, idx) => !dismissedBlockIndexes.includes(idx));
                const list = active.length > 0 ? active : overlayResult.blocks;
                pinOverlayBlocks(
                  list.map((b) => ({ original: b.original, translated: b.translated, sourceTier: b.sourceTier })),
                  '划词译文',
                  overlayResult.selectionX + 24,
                  overlayResult.selectionY,
                );
              },
            });
            items.push({ label: '📷 复制选区图片', run: () => void copyRegionImage(selRect, { forceComposed: false }) });
            items.push({ label: '💾 保存选区图片 (PNG)', run: () => void saveRegionImage(selRect, { forceComposed: false }) });
            const hasOverlayOrAnnotations = !!overlayResult?.blocks?.length || annotations.length > 0;
            if (hasOverlayOrAnnotations) {
              items.push({ label: '🎨 复制 1:1 原位视觉图', run: () => void copyRegionImage(selRect, { forceComposed: true }) });
              items.push({ label: '💾 保存 1:1 原位视觉图 (PNG)', run: () => void saveRegionImage(selRect, { forceComposed: true }) });
            }
            return items.map((item) => (
              <button
                key={item.label}
                type="button"
                data-testid={item.testId}
                onClick={() => {
                  item.run();
                  setCardMenu(null);
                }}
                className="w-full text-left px-3 py-1.5 rounded-xl text-xs font-medium hover:bg-[var(--accent-soft)] transition cursor-pointer flex items-center gap-2 whitespace-nowrap"
                style={{ color: 'var(--g-text-1)' }}
              >
                {item.label}
              </button>
            ));
          })()}
        </div>
      )}

      {/* ── 原位卡片内联 Liquid Glass 编辑弹窗 ───────────────────────────────── */}
      {editingCard && overlayResult && overlayResult.blocks[editingCard.blockIndex] && (
        <div
          className="fixed inset-0 z-[270] flex items-center justify-center bg-black/35 backdrop-blur-xs pointer-events-auto"
          onMouseDown={(e) => {
            e.stopPropagation();
            if (e.target === e.currentTarget) setEditingCard(null);
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div
            data-testid="overlay-card-editor"
            className="vision-modal-shell animate-modal-pop w-[min(460px,calc(100vw-32px))] rounded-2xl p-4 flex flex-col gap-3 shadow-2xl"
            style={{ color: 'var(--g-text-1)' }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b" style={{ borderColor: 'var(--g-hairline)' }}>
              <div className="flex items-center gap-2">
                <span className="text-sm">✏️</span>
                <span className="text-sm font-bold">编辑卡片译文</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md" style={{ background: 'var(--g-surface-3)', color: 'var(--g-text-3)' }}>
                  #{editingCard.blockIndex + 1}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setEditingCard(null)}
                className="lg-btn lg-btn-ghost !p-1 !rounded-full text-xs hover:text-rose-500 cursor-pointer"
                title="关闭 (Esc)"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[11px] font-semibold" style={{ color: 'var(--g-text-2)' }}>
                原文（可修正 OCR 识别误差后重译）
              </label>
              <textarea
                data-testid="overlay-card-editor-original"
                value={editingCard.original}
                onChange={(e) => setEditingCard((prev) => (prev ? { ...prev, original: e.target.value } : prev))}
                rows={2}
                className="w-full rounded-xl px-3 py-2 text-xs font-mono border focus:outline-none focus:ring-2 focus:ring-sky-500/50 resize-y"
                style={{
                  background: 'var(--g-surface-2)',
                  borderColor: 'var(--g-border)',
                  color: 'var(--g-text-1)',
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[11px] font-semibold" style={{ color: 'var(--accent-text)' }}>
                译文（保存后即时更新原位卡片与 1:1 导出图）
              </label>
              <textarea
                data-testid="overlay-card-editor-translated"
                value={editingCard.translated}
                onChange={(e) => setEditingCard((prev) => (prev ? { ...prev, translated: e.target.value } : prev))}
                rows={3}
                className="w-full rounded-xl px-3 py-2 text-xs border focus:outline-none focus:ring-2 focus:ring-sky-500/50 resize-y"
                style={{
                  background: 'var(--g-surface-2)',
                  borderColor: 'var(--g-border)',
                  color: 'var(--g-text-1)',
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-2 border-t" style={{ borderColor: 'var(--g-hairline)' }}>
              <button
                type="button"
                data-testid="overlay-card-editor-retranslate"
                disabled={!!editingCard.retranslating}
                onClick={() => void handleRetranslateCardEdit()}
                className="lg-btn !px-3 !py-1.5 !rounded-full text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                {editingCard.retranslating ? '🔄 重译中…' : '🔄 按修改后原文重译'}
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditingCard(null)}
                  className="lg-btn !px-3 !py-1.5 !rounded-full text-xs cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="overlay-card-editor-save"
                  onClick={handleSaveCardEdit}
                  className="lg-btn lg-btn-primary !px-3.5 !py-1.5 !rounded-full text-xs font-semibold cursor-pointer"
                >
                  ✅ 保存译文
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── In-place translated text blocks (cover mode) ─────────────────────── */}
      {phase === 'overlay' && displayMode === 'cover' && (
        <div
          className="transition-opacity duration-75"
          style={{ opacity: altPreview ? 0 : 1, pointerEvents: altPreview ? 'none' : undefined }}
        >
          {backdropMode !== 'glass' && backdropMode !== 'stroke' && displayBlocks.map((block) => (
            <OverlayErasePlate key={`erase:${block.__i}`} block={block} />
          ))}
          {displayBlocks.map((block) => (
            <OverlayBlockCard
              key={`${cardLayoutGeneration}:${block.__i}`}
              block={block}
              blockIndex={block.__i}
              onClose={handleClose}
              isPinned={isPinned}
              onTogglePin={() => {
                setIsPinned((prev) => {
                  const next = !prev;
                  showFeedback(next ? '📌 已固定卡片' : '🔓 已解除固定');
                  return next;
                });
              }}
              onCopySingle={(text) => {
                void copyTextSafely(text, `📋 已复制: "${text.slice(0, 24)}${text.length > 24 ? '…' : ''}"`);
              }}
              onCardContextMenu={(e) => {
                const r = containerRef.current?.getBoundingClientRect();
                setCardMenu({
                  blockIndex: block.__i,
                  x: e.clientX - (r?.left ?? 0),
                  y: e.clientY - (r?.top ?? 0),
                });
              }}
              onRetry={block.translationFailed ? () => { void retryBlockTranslation(block.__i); } : undefined}
              translationPending={translatingProgress !== null}
              viewMode={cardViewMode}
              backdropMode={backdropMode}
              scale={(cardScales[block.__i] ?? 1.0) * globalFontScale}
              fontLineHeight={block.fontLineHeight}
              proseFontSize={block.proseFontSize}
              externalErase
              onScaleChange={(s) => {
                setCardScales((prev) => ({ ...prev, [block.__i]: clampCardScale(s / globalFontScale) }));
                setRenderedSizes((prev) => {
                  if (!(block.__i in prev)) return prev;
                  const next = { ...prev };
                  delete next[block.__i];
                  return next;
                });
              }}
              onViewCycle={cycleCardView}
              onActive={() => setActiveBlockIdx(block.__i)}
              onInactive={() => setActiveBlockIdx((prev) => (prev === block.__i ? null : prev))}
              isActive={activeBlockIdx === block.__i}
              onRenderedSize={handleRenderedSize}
            />
          ))}
        </div>
      )}

      {/* ── Youdao-style panel mode: dashed outlines keep the original text
          visible on screen; results live in a docked source/translation panel ── */}
      {phase === 'overlay' && displayMode === 'panel' && overlayResult && (
        <>
          {displayBlocks.map((block, dispIdx) => {
            const isSpotlighted = hoverBlockIndex === dispIdx;
            const isDimmed = hoverBlockIndex !== null && hoverBlockIndex !== dispIdx;
            return (
              <div
                key={block.__i}
                className="overlay-outline pointer-events-auto absolute rounded-[3px] transition-all duration-150"
                data-block-index={dispIdx}
                data-hovered={isSpotlighted ? 'true' : 'false'}
                style={{
                  left: (block.sourceX ?? block.logicalX) - 2,
                  top: (block.sourceY ?? block.logicalY) - 2,
                  width: (block.sourceW ?? block.logicalW) + 4,
                  height: (block.sourceH ?? block.logicalH) + 4,
                  border: `1.5px dashed ${isSpotlighted ? 'rgba(56,189,248,0.95)' : 'rgba(56,189,248,0.55)'}`,
                  background: isSpotlighted ? 'rgba(56,189,248,0.16)' : 'rgba(56,189,248,0.04)',
                  boxShadow: isSpotlighted ? '0 0 16px rgba(56,189,248,0.45)' : 'none',
                  opacity: isDimmed ? 0.45 : 1,
                  zIndex: isSpotlighted ? 165 : 150,
                }}
                onMouseEnter={() => setHoverBlockIndex(dispIdx)}
                onMouseLeave={() => setHoverBlockIndex((prev) => (prev === dispIdx ? null : prev))}
                title={`#${dispIdx + 1} ${block.original} → ${block.translated || '翻译中…'}`}
              >
                <span
                  data-testid={`overlay-outline-badge-${dispIdx}`}
                  className="pointer-events-none absolute -top-2.5 -left-2 px-1 py-0.5 rounded text-[9px] font-mono font-bold leading-none shadow-xs"
                  style={
                    isSpotlighted
                      ? { background: '#0284c7', color: '#ffffff' }
                      : { background: 'rgba(15, 23, 42, 0.82)', color: '#e2e8f0' }
                  }
                >
                  #{dispIdx + 1}
                </span>
              </div>
            );
          })}

          <YoudaoResultPanel
            blocks={displayBlocks}
            selectionX={overlayResult.selectionX}
            selectionY={overlayResult.selectionY}
            selectionW={overlayResult.selectionW}
            selectionH={overlayResult.selectionH}
            isLight={isLight}
            translating={!!translatingProgress}
            hoverIndex={hoverBlockIndex}
            targetLang={targetLang}
            onHover={setHoverBlockIndex}
            onCopyText={(text) => {
              void copyTextSafely(text, '📋 已复制到剪贴板');
            }}
            onSpeech={(text) => {
              speakText(text, { lang: detectSpeechLang(text) });
              showFeedback('🔊 正在朗读...');
            }}
            onRetranslate={() => retranslateBlocks(targetLang, selectedEngine, true)}
            onRetryBlock={(dispIdx) => {
              const origIdx = displayBlocks[dispIdx]?.__i ?? dispIdx;
              void retryBlockTranslation(origIdx);
            }}
            onSwitchMode={() => toggleDisplayModeRef.current()}
            onExportImage={() => void exportOverlayImage()}
            onStarAllFeedback={(msg) => showFeedback(msg)}
            onAskAi={(source, translation) => {
              window.dispatchEvent(
                new CustomEvent('catwalk:ask-ai', {
                  detail: { source, translation },
                }),
              );
              void handleCloseRef.current(true);
            }}
            onPin={() => pinOverlayBlocks(
              displayBlocks.map((b) => ({ original: b.original, translated: b.translated, sourceTier: b.sourceTier })),
              '划词译文',
              overlayResult.selectionX + 24,
              overlayResult.selectionY,
            )}
            onClose={() => handleCloseRef.current()}
          />
        </>
      )}

      {/* ── 快捷键速查面板 (?/F1) ─────────────────────────────────────────── */}
      <CheatSheetModal
        isOpen={cheatOpen}
        onClose={() => {
          cheatOpenRef.current = false;
          setCheatOpen(false);
        }}
      />
    </div>
  );
};
