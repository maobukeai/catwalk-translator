import React, { useState, useEffect, useRef } from 'react';
import type { OverlayBlock } from '../../services/types';
import { getOverlayCardMaxWidth } from '../../services/overlayLayout';

// ── OverlayBlockCard: a single translated text block rendered in-place ─────────
export type CardViewMode = 'translated' | 'original' | 'bilingual';
export type OverlayBackdropMode = 'seamless' | 'glass' | 'contrast' | 'stroke';

export const FALLBACK_FONT_FAMILY =
  '"Segoe UI Variable", "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif';

/**
 * 用 canvas measureText 在应用字体下量出文本的真实渲染宽度（基准 100px 再等比折算）。
 * 返回 0 表示测宽不可用（如 JSDOM 测试环境），调用方回退到字符数启发式。
 * 相比按字符数×平均字宽估算，实测宽度让字号收缩一步到位，排版更贴近原位。
 */
let measureCtxState: { ctx: CanvasRenderingContext2D | null; family: string } | undefined;
const measuredWidths = new Map<string, number>();
const MAX_MEASURED_WIDTHS = 512;

export function measureTextWidth(text: string, fontSize: number, fontWeight = 400): number {
  try {
    let family = FALLBACK_FONT_FAMILY;
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      const configured = getComputedStyle(document.documentElement)
        .getPropertyValue('--app-font-family')
        .trim();
      if (configured) family = configured;
    }
    if (!measureCtxState) {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext && canvas.getContext('2d');
      measureCtxState = {
        ctx: ctx && typeof ctx.measureText === 'function' ? ctx : null,
        family,
      };
    }
    const { ctx } = measureCtxState;
    if (!ctx || !text) return 0;
    if (measureCtxState.family !== family) {
      measureCtxState.family = family;
      measuredWidths.clear();
    }
    const key = `${family}\u0000${fontWeight}\u0000${text}`;
    let baseWidth = measuredWidths.get(key);
    if (baseWidth === undefined) {
      ctx.font = `${fontWeight} 100px ${family}`;
      baseWidth = ctx.measureText(text).width;
      if (!Number.isFinite(baseWidth) || baseWidth <= 0) return 0;
      if (measuredWidths.size >= MAX_MEASURED_WIDTHS) {
        measuredWidths.delete(measuredWidths.keys().next().value!);
      }
      measuredWidths.set(key, baseWidth);
    }
    return (baseWidth * fontSize) / 100;
  } catch {
    return 0;
  }
}

interface OverlayBlockCardProps {
  block: OverlayBlock;
  /** Original index inside overlayResult.blocks (stable across re-sorts). */
  blockIndex: number;
  onClose: (force?: boolean) => void;
  isPinned: boolean;
  onTogglePin: () => void;
  onCopySingle?: (text: string) => void;
  /** Right-click opens the per-card context menu instead of closing the overlay. */
  onCardContextMenu?: (e: React.MouseEvent) => void;
  /** Present when this block's translation failed — shows an inline retry. */
  onRetry?: () => void;
  /** Explicit pipeline state: empty translated text alone does not mean loading. */
  translationPending?: boolean;
  /** 译文 / 原文 / 双语对照 (global O key cycles). */
  viewMode?: CardViewMode;
  /** 复杂场景自适应底板模式（无痕 / 毛玻璃 / 高对比 / 双描边），默认 seamless。 */
  backdropMode?: OverlayBackdropMode;
  /** Per-card zoom multiplier (Ctrl+wheel / A± buttons), clamped 0.6–2.0. */
  scale?: number;
  /** Row-normalized OCR line height used for stable source-matched font sizing. */
  fontLineHeight?: number;
  /** Shared fitted font size for physical lines of the same paragraph. */
  proseFontSize?: number;
  /** Development visual fixtures can emulate the captured desktop width. */
  viewportWidth?: number;
  /** Parent paints all source erasures below all translated cards. */
  externalErase?: boolean;
  onScaleChange?: (scale: number) => void;
  onViewCycle?: () => void;
  /** Hover marks this card as the active keyboard target (Space / Ctrl+D / ↑↓). */
  onActive?: () => void;
  /** Hover leaves card, clearing active focus when mouse moves away. */
  onInactive?: () => void;
  isActive?: boolean;
  /** Reports the real rendered size so wrapped/wide cards avoid overlapping. */
  onRenderedSize?: (blockIndex: number, size: { width: number; height: number }) => void;
}

export const clampCardScale = (s: number) => Math.min(2.0, Math.max(0.6, s));

/**
 * 将采样背景色转换为 100% 实色不透明背景（彻底遮盖底层文字，杜绝透字重叠 Bug）。
 * 若未提供背景色或为 transparent，根据文字色/亮度回退至实深色 #0d1117 或实白色 #ffffff。
 */
export function toSolidBg(bgCss?: string, fgCss?: string): string {
  if (!bgCss || !bgCss.trim() || bgCss === 'transparent') {
    return isLightBg(bgCss, fgCss) ? '#ffffff' : '#0d1117';
  }
  const str = bgCss.trim();

  // Match rgb(r, g, b) or rgba(r, g, b, a) -> return solid rgb(r, g, b)
  const rgbMatch = str.match(/^rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*[\d.]+%?)?\s*\)$/i);
  if (rgbMatch) {
    const [, r, g, b] = rgbMatch;
    return `rgb(${r}, ${g}, ${b})`;
  }

  // Match hex #RGB, #RGBA, #RRGGBB, #RRGGBBAA -> return solid #RRGGBB
  if (str.startsWith('#')) {
    let hex = str.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      hex = hex.split('').map((c) => c + c).join('');
    }
    if (hex.length >= 6) {
      return `#${hex.slice(0, 6)}`;
    }
  }

  // Match hsl(h, s, l) or hsla(h, s, l, a) -> return solid hsl(h, s, l)
  const hslMatch = str.match(/^hsla?\s*\(\s*([\d.]+)\s*,\s*([\d.]+%)\s*,\s*([\d.]+%)(?:\s*,\s*[\d.]+%?)?\s*\)$/i);
  if (hslMatch) {
    const [, h, s, l] = hslMatch;
    return `hsl(${h}, ${s}, ${l})`;
  }

  return str;
}

/**
 * 将采样背景色转换为高质感半透明层（支持 hex, rgb, rgba, hsl 等各种格式）。
 * 默认透明度 0.78，配合 backdropFilter 磨砂模糊可达到极佳的视觉融入感。
 */
export function toTranslucentBg(bgCss?: string, alpha = 0.78): string {
  if (!bgCss || !bgCss.trim() || bgCss === 'transparent') {
    return `rgba(18, 24, 38, ${alpha})`;
  }
  const str = bgCss.trim();

  // Match rgb(r, g, b) or rgba(r, g, b, a)
  const rgbMatch = str.match(/^rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*[\d.]+%?)?\s*\)$/i);
  if (rgbMatch) {
    const [, r, g, b] = rgbMatch;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  // Match hex #RGB, #RGBA, #RRGGBB, #RRGGBBAA
  if (str.startsWith('#')) {
    let hex = str.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      hex = hex.split('').map((c) => c + c).join('');
    }
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (!isNaN(r) && !isNaN(g) && !isNaN(b)) {
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
    }
  }

  // Match hsl(h, s, l) or hsla(h, s, l, a)
  const hslMatch = str.match(/^hsla?\s*\(\s*([\d.]+)\s*,\s*([\d.]+%)\s*,\s*([\d.]+%)(?:\s*,\s*[\d.]+%?)?\s*\)$/i);
  if (hslMatch) {
    const [, h, s, l] = hslMatch;
    return `hsla(${h}, ${s}, ${l}, ${alpha})`;
  }

  return str;
}

/** OCR samples are RGB; also support the hex and named neutral fallbacks. */
function parseSampledColor(color?: string): [number, number, number, number] | null {
  if (!color || color === 'transparent') return null;
  const value = color.trim().toLowerCase();
  if (value === 'black') return [0, 0, 0, 1];
  if (value === 'white') return [255, 255, 255, 1];
  const rgbMatch = value.match(/^rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(\d*\.?\d+)(%)?)?\s*\)$/i);
  if (rgbMatch) {
    const r = Math.min(255, Number(rgbMatch[1]));
    const g = Math.min(255, Number(rgbMatch[2]));
    const b = Math.min(255, Number(rgbMatch[3]));
    const alpha = rgbMatch[4] === undefined ? 1
      : Math.min(1, Number(rgbMatch[4]) / (rgbMatch[5] ? 100 : 1));
    return [r, g, b, alpha];
  }
  if (value.startsWith('#')) {
    let hex = value.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      hex = hex.split('').map((c) => c + c).join('');
    }
    if (/^[\da-f]{6}(?:[\da-f]{2})?$/.test(hex)) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const alpha = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, alpha];
    }
  }
  return null;
}

function cssLuminance(color?: string): number | null {
  const rgb = parseSampledColor(color);
  return rgb ? 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] : null;
}

// sRGB relative luminance, not the legacy brightness cutoff used for borders.
// https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
function relativeLuminance(rgb: number[]): number {
  const linear = rgb.slice(0, 3).map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/** Shared source layer: every erase plate sits below every translated card. */
export const OverlayErasePlate: React.FC<{ block: OverlayBlock }> = ({ block }) => {
  const hasPatch = !!block.patchPng && (block.patchW ?? 0) > 0;
  const padding = block.erasePadding ?? { left: 5, right: 5, top: 8, bottom: 8 };
  const left = hasPatch ? (block.patchX ?? block.sourceX ?? block.logicalX)
    : (block.sourceX ?? block.logicalX) - padding.left;
  const top = hasPatch ? (block.patchY ?? block.sourceY ?? block.logicalY)
    : (block.sourceY ?? block.logicalY) - padding.top;
  const width = hasPatch ? (block.patchW ?? block.logicalW)
    : (block.sourceW ?? block.logicalW) + padding.left + padding.right;
  const height = hasPatch ? (block.patchH ?? block.logicalH)
    : (block.sourceH ?? block.logicalH) + padding.top + padding.bottom;
  return <div
    aria-hidden
    data-overlay-erase-plate
    className="pointer-events-none absolute"
    style={{
      left, top, width, height, zIndex: 190,
      backgroundColor: toSolidBg(block.bgCss, block.fgCss),
      backgroundImage: hasPatch ? `url(data:image/png;base64,${block.patchPng})` : undefined,
      backgroundSize: '100% 100%',
      backgroundRepeat: 'no-repeat',
      borderRadius: hasPatch ? 0 : 3,
    }}
  />;
};

/** The sampled background is authoritative; an erroneous dark ink sample
 * must not turn an actually dark image into a falsely light card. */
export function isLightBg(bgCss?: string, fgCss?: string): boolean {
  const background = cssLuminance(bgCss);
  if (background !== null) return background > 140;
  const foreground = cssLuminance(fgCss);
  return foreground !== null && foreground < 140;
}

/** Preserve readable sampled ink; repair low contrast against the actual erase
 * background. An absolute brightness cutoff incorrectly whitened green logs
 * and blackened blue links even when their source colors were legible. */
export function getCardTextColor(bgCss?: string, fgCss?: string): string {
  const background = parseSampledColor(toSolidBg(bgCss, fgCss));
  if (!background) return isLightBg(bgCss, fgCss) ? '#000000' : '#ffffff';
  const backgroundLuminance = relativeLuminance(background);
  const foreground = parseSampledColor(fgCss);
  if (foreground) {
    const alpha = foreground[3];
    const composited = foreground.slice(0, 3).map((channel, i) =>
      channel * alpha + background[i] * (1 - alpha));
    const foregroundLuminance = relativeLuminance(composited);
    const contrast = (Math.max(backgroundLuminance, foregroundLuminance) + 0.05)
      / (Math.min(backgroundLuminance, foregroundLuminance) + 0.05);
    if (contrast >= 4.5) return fgCss!.trim();
  }
  const blackContrast = (backgroundLuminance + 0.05) / 0.05;
  const whiteContrast = 1.05 / (backgroundLuminance + 0.05);
  return blackContrast >= whiteContrast ? '#000000' : '#ffffff';
}


export const OverlayBlockCard: React.FC<OverlayBlockCardProps> = ({
  block,
  blockIndex,
  isPinned,
  onTogglePin,
  onCopySingle,
  onCardContextMenu,
  onRetry,
  translationPending = false,
  viewMode = 'translated',
  backdropMode = 'seamless',
  scale = 1,
  fontLineHeight,
  proseFontSize,
  viewportWidth,
  externalErase = false,
  onScaleChange,
  onViewCycle,
  onActive,
  onInactive,
  isActive,
  onRenderedSize,
}) => {
  const [dragging, setDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ mx: 0, my: 0, ox: 0, oy: 0 });
  const [pos, setPos] = useState({ x: block.logicalX, y: block.logicalY });
  const [isHovered, setIsHovered] = useState(false);
  const [shiftHeld, setShiftHeld] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const draggingRef = useRef(false);
  const userDraggedRef = useRef(false);
  const wasAutoPositionedRef = useRef(false);

  // 仅在卡片悬停期间监听 Shift 按键，使按住 Shift 悬停任意卡片都能即时唤出高清双语放大浮标
  useEffect(() => {
    if (!isHovered) {
      setShiftHeld(false);
      return;
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Shift' || ev.shiftKey) setShiftHeld(true);
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === 'Shift' || !ev.shiftKey) setShiftHeld(false);
    };
    const onBlur = () => setShiftHeld(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [isHovered]);

  // Follow external re-layout (AABB push after rendered-height reports, watch
  // refreshes) unless the user manually dragged this card somewhere.
  useEffect(() => {
    if (userDraggedRef.current) return;
    // Keep the watch-jitter dead zone in the interior, but never discard a
    // 1–2px edge correction: that would leave a feasible card clipped even
    // after its parent had computed a valid position.
    const crossesEdge = (Number.isFinite(block.layoutTop) && pos.y < block.layoutTop!)
      || (Number.isFinite(block.layoutBottom) && pos.y + Math.max(block.logicalH, block.aabbH ?? 0) > block.layoutBottom!)
      || (Number.isFinite(block.layoutRight) && pos.x + Math.max(block.logicalW, block.aabbW ?? 0) > block.layoutRight!);
    // A correction can propagate to an interior predecessor as well. Follow
    // computed positions (and the later return to the source) precisely while
    // retaining the jitter tolerance for unadjusted OCR/watch coordinates.
    const autoPositioned = (block.sourceY !== undefined && Math.abs(block.logicalY - block.sourceY) > 0.1)
      || (block.sourceX !== undefined && Math.abs(block.logicalX - block.sourceX) > 0.1);
    const threshold = crossesEdge || autoPositioned || wasAutoPositionedRef.current ? 0.1 : 2;
    wasAutoPositionedRef.current = autoPositioned;
    if (Math.abs(pos.x - block.logicalX) > threshold || Math.abs(pos.y - block.logicalY) > threshold) {
      setPos({ x: block.logicalX, y: block.logicalY });
    }
  }, [block.logicalX, block.logicalY, block.logicalW, block.logicalH, block.aabbW, block.aabbH,
    block.layoutTop, block.layoutBottom, block.layoutRight, block.sourceX, block.sourceY, pos.x, pos.y]);

  // Real rendered size feeds the parent's AABB collision avoidance so wrapped
  // (multi-line/taller) cards push neighbours down instead of covering them.
  // Measure text spans, not the card's scrollWidth: absolute-positioned erase
  // plates may reach back to the source box after a collision shift and must
  // never be mistaken for translated ink width (which causes feedback drift).
  const lastReportedSizeRef = useRef({ w: 0, h: 0 });
  const layoutBoundsRef = useRef({ ...pos, right: block.layoutRight, bottom: block.layoutBottom });
  layoutBoundsRef.current = { ...pos, right: block.layoutRight, bottom: block.layoutBottom };
  const reportRenderedSize = React.useCallback((fallback?: { width?: number; height?: number }) => {
    const el = cardRef.current;
    if (!el || !onRenderedSize) return;
    const mainText = el.querySelector<HTMLElement>('[data-overlay-main-text]');
    const secondaryText = el.querySelector<HTMLElement>('[data-overlay-secondary-text]');
    const h = fallback?.height || el.clientHeight || 0;
    const w = Math.max(
      el.clientWidth,
      mainText?.scrollWidth ?? 0,
      secondaryText?.scrollWidth ?? 0,
      fallback?.width ?? 0,
    );
    const last = lastReportedSizeRef.current;
    const bounds = layoutBoundsRef.current;
    const crossesEdge = (Number.isFinite(bounds.bottom) && bounds.y + h > bounds.bottom! + 0.1)
      || (Number.isFinite(bounds.right) && bounds.x + w > bounds.right! + 0.1);
    const threshold = crossesEdge ? 0.5 : 2;
    if (h > 0 && (Math.abs(h - last.h) > threshold || Math.abs(w - last.w) > threshold)) {
      lastReportedSizeRef.current = { w, h };
      onRenderedSize(blockIndex, { width: w, height: h });
    }
  }, [blockIndex, onRenderedSize]);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !cardRef.current || !onRenderedSize) return;
    const el = cardRef.current;
    const ro = new ResizeObserver((entries) => {
      reportRenderedSize(entries[0]?.contentRect);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [onRenderedSize, reportRenderedSize]);
  // A nowrap line can change its ink width without changing the card's own
  // max-width, so also measure once when text/mode/zoom changes.
  useEffect(() => {
    reportRenderedSize();
  }, [block.original, block.translated, viewMode, scale, reportRenderedSize]);

  // Ctrl+wheel zooms this card's font (native listener: wheel must be
  // non-passive to preventDefault the browser page zoom).
  useEffect(() => {
    const el = cardRef.current;
    if (!el || !onScaleChange) return;
    const onWheel = (ev: WheelEvent) => {
      if (!ev.ctrlKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      const factor = ev.deltaY < 0 ? 1.1 : 0.9;
      onScaleChange(clampCardScale(scaleRef.current * factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onScaleChange]);

  // 动态字号与排版计算：
  // 1. 根据原文与译文长度/字符集，计算理想贴合字号，使得译文在原文位置区域内自然缩放对齐；
  // 2. 避免译文较长时产生巨大字号导致多行膨胀与错位。
  const vw = viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : 1920);
  const isPending = translationPending && !block.translated && !block.translationFailed
    && viewMode !== 'original';
  const displayText = block.translated || block.original;
  const primaryText = viewMode === 'original' ? block.original : displayText;
  // A source bullet can remain visibly outside the OCR erasure patch even
  // though the recognizer prepended it to the text box. Preserve the physical
  // bullet and suppress only its duplicate in the cover card; copied OCR text
  // and translation input stay unchanged.
  const coverText = block.preserveLeadingBullet
    ? primaryText.replace(/^\s*[•·●◦]\s*/, '') : primaryText;
  const rawLines = (block.original || '').split('\n').filter(Boolean);
  const lineCount = Math.max(1, rawLines.length);
  // 原文单行时,显示文本里的换行(LLM 偶尔在译文中返回换行符)合并为空格,
  // 否则译文会被直接渲染成两行
  const renderText =
    lineCount === 1 ? coverText.replace(/\s*\n+\s*/g, ' ').trim() : coverText;
  const nonSpaceLen = Math.max(1, block.original.replace(/\s/g, '').length);
  const isVerticalBox = lineCount === 1 && block.logicalH > block.logicalW * 1.8 && nonSpaceLen >= 2;
  const singleLineH = isVerticalBox
    ? Math.max(10, Math.min(block.logicalW, 36))
    : Math.max(10, fontLineHeight ?? block.logicalH / lineCount);
  const cjkCount = (block.original.match(/[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length;
  const isProse = proseFontSize !== undefined
    || (block.logicalW >= 280 && block.original.replace(/\s/g, '').length >= 26);
  const isCompactControl = block.logicalH <= 20 && block.logicalW <= 140
    && block.original.replace(/\s/g, '').length <= 16;
  // OCR 检测框天然包含行距与 DBNet unclip 安全扩展，真实印刷字高约占框高的 68%~72%。
  // 采用 0.72 (CJK) 与 0.66 (西文) 使渲染字号与原图真实字号 1:1 贴合，彻底消除字体臃肿、冲出边框与上下挤压。
  // Large proportional Latin headings have a substantially taller visible
  // glyph than body copy relative to the OCR box. Reusing the body ratio made
  // a 43px source title render as roughly 35px in the real password dialog.
  // Keep compact controls, paragraphs and terminal rows on their old path.
  const emFactor = cjkCount / nonSpaceLen > 0.3 ? 0.72
    : lineCount === 1 && singleLineH >= 40 && block.logicalW >= 280 ? 0.79 : 0.66;
  const baseFontSize = singleLineH * emFactor;

  // 自适应字号缩放计算 (Auto Font-Fit Calculation)
  // 识别阶段(显示原文)同样应用：原文字体被替换为应用字体后常比 OCR 框更宽，
  // 若不收缩会把卡片撑高、经 AABB 连锁推挤邻居，表现为「识别阶段排布凌乱」。
  // 多行块（original 含 \n）按最长一行估宽，避免按总长度过度缩小字号。
  // 卡片宽度允许适度扩展，并始终钳制在当前视口内。
  const manuallyMoved = dragging || userDraggedRef.current;
  const cardMaxWidth = getOverlayCardMaxWidth(block, vw, pos.x, manuallyMoved);
  let targetFontSize = baseFontSize;
  // 原文单行 → 无条件锁定单行渲染(nowrap),不只限于触发了字号收缩的情况:
  // 未收缩分支下 canvas 度量稍有偏差也会在 maxWidth 处折行
  let singleLineLock = lineCount === 1;
  let estimatedWidth = 0;
  if (renderText) {
    const displayLines = renderText.split('\n').filter(Boolean);
    const longestLen = displayLines.reduce((m, l) => Math.max(m, l.length), 1);
    const dispCjkCount = (renderText.match(/[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length;
    const dispIsCjk = dispCjkCount / Math.max(1, renderText.replace(/\s/g, '').length) > 0.3;
    // 优先用 canvas 实测最长一行的真实渲染宽度；不可用时退回字符数×平均字宽
    // 启发式（CJK 约 1.05em，西文约 0.52em）
    const measureWeight = isCompactControl ? 500 : 400;
    for (const line of displayLines) {
      const w = measureTextWidth(line, baseFontSize, measureWeight);
      if (w > estimatedWidth) estimatedWidth = w;
    }
    if (estimatedWidth <= 0) {
      const charWidthRatio = dispIsCjk ? 1.05 : 0.52;
      estimatedWidth = longestLen * charWidthRatio * baseFontSize;
    }
    // 译文贴合原文:允许超出 5%（紧凑单行控件在右侧空闲时允许扩展至 ~1.45× 避免同列字体骤缩到 9px）；
    // 贴屏边或邻框边界时仍以 cardMaxWidth（含 layoutRight）为准。
    const compactLabel = !isProse && lineCount === 1 && block.logicalW <= 220;
    const allowedWidth = Math.min(
      Math.max(block.logicalW * (compactLabel ? 1.45 : 1.05), compactLabel ? 96 : 60),
      Math.max(cardMaxWidth - 4, 40)
    );

    if (estimatedWidth > allowedWidth) {
      if (lineCount === 1) {
        // 原文单行 → 译文强制单行自适应缩放,绝不折行。
        // 3% 安全余量抵消字体度量误差。
        const fitSize = baseFontSize * (allowedWidth / estimatedWidth) * 0.97;
        // Never trade readability for geometric purity. If a translation would
        // need sub-9px text, allow it to wrap and let the AABB resolver move
        // neighbours using the measured height. Cap fallback wrap size at 18px
        // so oversized headings or vertical boxes don't jump unexpectedly.
        if (fitSize < 9) {
          singleLineLock = false;
          targetFontSize = Math.max(9, Math.min(baseFontSize * 0.72, 18));
        } else {
          targetFontSize = Math.min(baseFontSize, fitSize);
        }
      } else {
        // 多行原文:按双行预算分配,保留可读下限
        const minSafeFontSize = Math.max(8, singleLineH * 0.5);
        const twoLineFitSize = baseFontSize * ((allowedWidth * 1.6) / estimatedWidth);
        targetFontSize = Math.max(minSafeFontSize, Math.min(baseFontSize * 0.88, twoLineFitSize));
      }
    }
  }
  if (proseFontSize !== undefined) {
    targetFontSize = proseFontSize;
    // A common size must never clip a longer physical line. Let that card
    // wrap and report its actual height to the AABB resolver instead.
    const widthAtCommonSize = baseFontSize > 0
      ? estimatedWidth * (proseFontSize / baseFontSize) : estimatedWidth;
    if (widthAtCommonSize > Math.min(Math.max(block.logicalW * 1.05, 60), Math.max(cardMaxWidth - 4, 40))) {
      singleLineLock = false;
    }
  }
  // Unlock nowrap for explicit column constraints or multi-line prose near the
  // selection boundary; compact single-line UI controls keep nowrap unless they
  // genuinely exceed cardMaxWidth - 4 (checked right after rounding below).
  if (block.layoutMaxWidth !== undefined
    || (Number.isFinite(block.layoutRight) && !manuallyMoved)) {
    singleLineLock = false;
  }

  // 所有模式统一保持 9px 可读下限；放不下时改为换行。
  const scaledFontSize = Math.min(64, Math.max(9, targetFontSize)) * scale;
  // A common fitted paragraph size such as 11.5px must not round back up to
  // 12px: that can turn one nearly-fitting word into a whole extra line. Keep
  // the same fractional size for every line, including short continuations.
  const fontSize = Math.max(9, proseFontSize !== undefined
    ? Math.round(scaledFontSize * 10) / 10 : Math.round(scaledFontSize));
  // Font fitting used the unrounded, unzoomed size. Recheck the final ink
  // budget so rounding or Ctrl+wheel cannot leave an overflowing nowrap row.
  if (baseFontSize > 0 && estimatedWidth * fontSize / baseFontSize > cardMaxWidth - 4) {
    singleLineLock = false;
  }
  // 使用前面计算出的视口安全宽度。
  const maxWidth = cardMaxWidth;
  const isLight = isLightBg(block.bgCss, block.fgCss);
  const hasPatch = !!block.patchPng && (block.patchW ?? 0) > 0;
  const solidBg = toSolidBg(block.bgCss, block.fgCss);
  const isMoved = dragging || userDraggedRef.current;
  // `fontSize` already includes the user's zoom. Dividing by `scale` here
  // cancels that zoom, so enlarged text can spill outside the erased patch
  // while the card incorrectly remains transparent.
  const renderedTextW = baseFontSize > 0 ? estimatedWidth * (fontSize / baseFontSize) : estimatedWidth;
  const patchW = block.patchW ?? block.logicalW;
  const patchH = block.patchH ?? block.logicalH;
  const isOverflowingPatch = hasPatch && (
    patchW < Math.min(maxWidth, renderedTextW)
    || patchH < Math.max(block.logicalH, block.aabbH ?? 0)
  );
  const movedFromSource = Math.abs(pos.x - (block.sourceX ?? pos.x)) > 1
    || Math.abs(pos.y - (block.sourceY ?? pos.y)) > 1;
  const isOverflowingSource = !hasPatch && (
    renderedTextW > (block.sourceW ?? block.logicalW)
    || (block.aabbH ?? 0) > (block.sourceH ?? block.logicalH)
  );
  const seamlessCardBg = isMoved || isOverflowingPatch || viewMode === 'bilingual'
    || (externalErase ? (movedFromSource || isOverflowingSource) : !hasPatch)
    ? solidBg : undefined;
  const seamlessTextColor = getCardTextColor(block.bgCss, block.fgCss);
  const textIsLight = (cssLuminance(seamlessTextColor) ?? 255) > 150;
  const erasePadding = block.erasePadding ?? { left: 5, right: 5, top: 8, bottom: 8 };

  const isGlassMode = backdropMode === 'glass';
  const isContrastMode = backdropMode === 'contrast';
  const isStrokeMode = backdropMode === 'stroke';
  const hideInternalErase = isGlassMode || isStrokeMode;

  const cardBg = isGlassMode
    ? (isLight ? 'rgba(255, 255, 255, 0.82)' : 'rgba(15, 23, 42, 0.76)')
    : isContrastMode
    ? (isLight ? '#ffffff' : '#111827')
    : isStrokeMode
    ? 'transparent'
    : seamlessCardBg;

  const finalTextColor = isGlassMode
    ? (isLight ? '#0f172a' : '#f8fafc')
    : isContrastMode
    ? (isLight ? '#0f172a' : '#f8fafc')
    : isStrokeMode
    ? (isLight ? '#0f172a' : '#ffffff')
    : seamlessTextColor;

  const cardBorder = isGlassMode
    ? (isLight ? '1px solid rgba(15, 23, 42, 0.14)' : '1px solid rgba(255, 255, 255, 0.18)')
    : isContrastMode
    ? (isLight ? '1px solid rgba(15, 23, 42, 0.18)' : '1px solid rgba(248, 250, 252, 0.18)')
    : 'none';

  const cardBorderRadius = isGlassMode
    ? 6
    : isContrastMode
    ? 4
    : (isMoved ? 6 : 2);

  const cardPadding = isMoved
    ? '3px 8px'
    : (isGlassMode || isContrastMode)
    ? '1px 6px'
    : '0 2px 0 0';

  const cardTextShadow = isStrokeMode
    ? (isLight
      ? '-1.5px -1.5px 0 #fff, 1.5px -1.5px 0 #fff, -1.5px 1.5px 0 #fff, 1.5px 1.5px 0 #fff, 0 -1.5px 0 #fff, 0 1.5px 0 #fff, -1.5px 0 0 #fff, 1.5px 0 0 #fff, 0 1px 4px rgba(255, 255, 255, 0.9)'
      : '-1.5px -1.5px 0 #000, 1.5px -1.5px 0 #000, -1.5px 1.5px 0 #000, 1.5px 1.5px 0 #000, 0 -1.5px 0 #000, 0 1.5px 0 #000, -1.5px 0 0 #000, 1.5px 0 0 #000, 0 2px 6px rgba(0, 0, 0, 0.9)')
    : isContrastMode
    ? 'none'
    : isGlassMode
    ? (isLight ? 'none' : '0 1px 2px rgba(0, 0, 0, 0.45)')
    : (isProse ? 'none' : textIsLight
      ? '0 0 1.5px rgba(0, 0, 0, 0.85), 0 1px 2px rgba(0, 0, 0, 0.6)'
      : '0 0 1px rgba(255, 255, 255, 0.25)');

  const cardFontWeight = isStrokeMode ? 600 : (isCompactControl ? 500 : 400);
  const cardBackdropFilter = isGlassMode ? 'blur(10px) saturate(150%)' : undefined;
  const showHdLoupe = isHovered && !dragging && !isPending && (fontSize <= 10.5 || shiftHeld);
  const loupeBelow = pos.y < 96;
  const loupeAlignRight = pos.x > vw - 320;

  const onDragStart = (e: React.MouseEvent | React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 2) {
      // Right-click is handled by onContextMenu to avoid duplicate calls
      return;
    }
    if (e.button === 0) {
      if (draggingRef.current || dragging) return;
      e.stopPropagation();
      draggingRef.current = true;
      userDraggedRef.current = true;
      setDragging(true);
      setDragStart({ mx: e.clientX, my: e.clientY, ox: pos.x, oy: pos.y });
      if ('setPointerCapture' in e.currentTarget && 'pointerId' in e) {
        try {
          (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
        } catch {}
      }
    }
  };

  const onDragMove = (e: React.MouseEvent | React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current && !dragging) return;
    e.stopPropagation();
    setPos({
      x: dragStart.ox + (e.clientX - dragStart.mx),
      y: dragStart.oy + (e.clientY - dragStart.my),
    });
  };

  const onDragEnd = (e: React.MouseEvent | React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current || dragging) {
      e.stopPropagation();
      draggingRef.current = false;
      setDragging(false);
      if ('releasePointerCapture' in e.currentTarget && 'pointerId' in e) {
        try {
          (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
        } catch {}
      }
    }
  };

  // 悬停/固定/失败态一律用 boxShadow 描边——不占布局空间，卡片默认态
  // 保持零边框、零内边距，文字与 OCR 框逐像素对齐。
  const defaultModeBoxShadow = isGlassMode
    ? (isLight ? '0 4px 14px rgba(15, 23, 42, 0.12)' : '0 4px 14px rgba(0, 0, 0, 0.28)')
    : isContrastMode
    ? '0 2px 8px rgba(0, 0, 0, 0.14)'
    : 'none';
  const cardBoxShadow = isPinned
    ? '0 0 0 1.5px rgba(245, 158, 11, 0.8), 0 2px 8px rgba(0, 0, 0, 0.15)'
    : dragging
    ? '0 8px 24px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(56, 189, 248, 0.4)'
    : block.translationFailed
    ? '0 0 0 1.5px rgba(248, 113, 113, 0.75), 0 2px 8px rgba(0, 0, 0, 0.15)'
    : isActive
    ? '0 0 8px rgba(56, 189, 248, 0.25), 0 2px 8px rgba(0, 0, 0, 0.15)'
    : isHovered
    ? (isLight ? '0 0 0 1px rgba(0, 0, 0, 0.28)' : '0 0 0 1px rgba(56, 189, 248, 0.6)')
    : defaultModeBoxShadow;

  // 密集场景悬停/激活置顶：确保当前阅读卡高于普通卡片(200)和固定卡片(210)，不被邻卡遮挡
  const cardZIndex = dragging ? 230 : (isHovered || isActive) ? 225 : isPinned ? 210 : 200;

  return (
    <div
      ref={cardRef}
      data-backdrop-mode={backdropMode}
      className="overlay-block group absolute flex flex-col justify-center transition-shadow duration-150"
      style={{
        boxSizing: 'border-box',
        left: pos.x,
        top: pos.y,
        width: 'fit-content',
        maxWidth,
        minHeight: block.logicalH,
        height: 'auto',
        backgroundColor: cardBg,
        color: finalTextColor,
        fontSize: `${fontSize}px`,
        fontFamily: 'var(--app-font-family, "Segoe UI Variable Text", "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif)',
        fontWeight: cardFontWeight,
        WebkitFontSmoothing: 'antialiased',
        MozOsxFontSmoothing: 'grayscale',
        textRendering: 'optimizeLegibility',
        letterSpacing: '0',
        lineHeight: isProse ? 1.1 : 1.2,
        cursor: dragging ? 'grabbing' : 'move',
        zIndex: cardZIndex,
        borderRadius: cardBorderRadius,
        border: cardBorder,
        backdropFilter: cardBackdropFilter,
        WebkitBackdropFilter: cardBackdropFilter,
        boxShadow: cardBoxShadow,
        textShadow: cardTextShadow,
        // pre-wrap：合并块 original 里的 \n 必须真实换行（normal 会折叠成空格
        // 导致整段在 maxWidth 处乱换行、卡片被撑高）
        // 单行锁定时用 nowrap 双保险:配合已收缩的字号,度量误差也绝不折行
        whiteSpace: singleLineLock ? 'nowrap' : 'pre-wrap',
        wordBreak: 'break-word',
        overflowWrap: 'break-word',
        // 仅保留侧边余量，左/上 padding 为 0：文字与 OCR 框逐像素对齐
        padding: cardPadding,
      }}
      title={`${block.original} → ${block.translated || (block.translationFailed ? '翻译失败' : translationPending ? '翻译中…' : '暂无译文')} [${block.sourceTier}]`}
      onPointerDown={onDragStart}
      onPointerMove={onDragMove}
      onPointerUp={onDragEnd}
      onPointerCancel={onDragEnd}
      onMouseDown={onDragStart}
      onMouseMove={(e) => {
        onDragMove(e);
        if (e.shiftKey !== shiftHeld) setShiftHeld(e.shiftKey);
      }}
      onMouseUp={onDragEnd}
      onMouseEnter={(e) => {
        setIsHovered(true);
        setShiftHeld(e.shiftKey);
        onActive?.();
      }}
      onMouseLeave={() => {
        setIsHovered(false);
        setShiftHeld(false);
        onInactive?.();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onCardContextMenu?.(e);
      }}
    >
      {/* 保底实色抹除底板：与插值 patch 边界完全重合（作为 PNG 加载失败的兜底）。
          任何外扩都会在渐变/纹理背景上露出中位数色边——即用户看到的「不干净」色边 */}
      {!externalErase && !hideInternalErase && <div
        aria-hidden
        className="pointer-events-none absolute"
        style={
          hasPatch
            ? {
                // 锚定屏幕坐标而非卡片坐标：卡片被 AABB 推挤或拖动时，patch 若
                // 跟着移动会把「别处的背景」盖到新位置上——横穿邻行字形，呈现
                // 为一条划掉邻文的横线。绝对定位内 left/top 用屏幕值减 pos 即可。
                top: (block.patchY ?? pos.y) - pos.y,
                left: (block.patchX ?? pos.x) - pos.x,
                width: block.patchW ?? block.logicalW,
                height: block.patchH ?? block.logicalH,
                background: toSolidBg(block.bgCss, block.fgCss),
                borderRadius: 0,
                zIndex: 0,
              }
            : {
                // When background reconstruction is unavailable, erase the
                // entire OCR source rectangle, not merely the translated
                // card's intrinsic width. Otherwise the English tail remains
                // visible behind a shorter Chinese translation.
                // Preserve the OCR source position after card re-layout, and
                // never extend into an adjacent line, label or icon.
                top: (block.sourceY ?? pos.y) - pos.y - erasePadding.top,
                left: (block.sourceX ?? pos.x) - pos.x - erasePadding.left,
                width: (block.sourceW ?? block.logicalW) + erasePadding.left + erasePadding.right,
                height: (block.sourceH ?? block.logicalH) + erasePadding.top + erasePadding.bottom,
                background: toSolidBg(block.bgCss, block.fgCss),
                borderRadius: 3,
                zIndex: 0,
              }
        }
      />}

      {/* 抹除补丁：OCR 框外扩区域经背景插值抹掉字形后的 PNG。边缘像素与
          屏幕真实背景逐像素衔接，实现"原文被抹除、译文嵌入背景"的效果。 */}
      {hasPatch && !externalErase && !hideInternalErase && (
        <div
          aria-hidden
          className="pointer-events-none absolute"
          style={{
            // 同底板：锚定屏幕坐标，卡片被推挤/拖动后 patch 仍精确盖住它
            // 所来源的屏幕区域（其像素本就是从那里插值来的）
            left: (block.patchX ?? pos.x) - pos.x,
            top: (block.patchY ?? pos.y) - pos.y,
            width: block.patchW ?? block.logicalW,
            height: block.patchH ?? block.logicalH,
            backgroundImage: `url(data:image/png;base64,${block.patchPng})`,
            backgroundSize: '100% 100%',
            backgroundRepeat: 'no-repeat',
            // patch 边缘需与屏幕真实背景逐像素衔接，圆角会裁掉对齐的边角出现接缝
            borderRadius: 0,
            zIndex: 1,
          }}
        />
      )}

      {/* Stage-2 pending shimmer: original text is visible under a moving sheen */}
      {isPending && (
        <span
          className={`${isLight ? 'overlay-shimmer overlay-shimmer-light' : 'overlay-shimmer'} pointer-events-none absolute inset-0 z-[2]`}
          aria-hidden
        />
      )}

      {/* 双语对照：原文小字灰字在上，译文主体在下 */}
      {viewMode === 'bilingual' && (
        <span
          data-overlay-secondary-text
          className="relative z-[2] leading-snug"
          style={{ fontSize: '0.72em', opacity: 0.72, userSelect: 'text', cursor: 'text' }}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {block.original}
        </span>
      )}
      <span
        data-overlay-main-text
        className={`relative z-[2] transition-opacity duration-200 ${isPending ? 'opacity-80' : 'tooltip-pop'}`}
        style={{ userSelect: 'text', lineHeight: 'inherit', cursor: 'text' }}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {renderText}
      </span>

      {block.translationFailed && onRetry && (
        <button
          type="button"
          aria-label="重试此段翻译"
          title="翻译失败，点击只重试这一段"
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); onRetry(); }}
          className="absolute right-0 top-0 z-30 -translate-y-1/2 rounded-full border border-rose-300 bg-rose-700 px-2 py-0.5 text-[10px] font-semibold text-white shadow-md cursor-pointer"
        >
          重试
        </button>
      )}


      {/* 微缩密集卡片悬停高清双语放大浮标：不带 ✨，不使用 aria-hidden 避免被 1:1 导出快照捕获 */}
      {showHdLoupe && (
        <div
          role="tooltip"
          data-testid="overlay-card-hd-loupe"
          className="pointer-events-none absolute z-40 flex flex-col gap-1 rounded-xl px-3 py-2 shadow-xl"
          style={{
            ...(loupeBelow ? { top: 'calc(100% + 6px)' } : { bottom: 'calc(100% + 6px)' }),
            ...(loupeAlignRight ? { right: 0 } : { left: 0 }),
            minWidth: 180,
            maxWidth: 360,
            width: 'max-content',
            backgroundColor: isLight ? 'rgba(255, 255, 255, 0.96)' : 'rgba(15, 23, 42, 0.94)',
            color: isLight ? '#0f172a' : '#f8fafc',
            border: isLight ? '1px solid rgba(15, 23, 42, 0.14)' : '1px solid rgba(148, 163, 184, 0.28)',
            backdropFilter: 'blur(12px) saturate(140%)',
            WebkitBackdropFilter: 'blur(12px) saturate(140%)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            textShadow: 'none',
            fontWeight: 400,
          }}
        >
          <span
            data-testid="overlay-card-hd-loupe-translated"
            style={{ fontSize: '13.5px', lineHeight: 1.4, fontWeight: 600 }}
          >
            {block.translated || block.original}
          </span>
          <span
            data-testid="overlay-card-hd-loupe-original"
            style={{
              fontSize: '11px',
              lineHeight: 1.35,
              opacity: 0.72,
              borderTop: isLight ? '1px solid rgba(15, 23, 42, 0.08)' : '1px solid rgba(255, 255, 255, 0.1)',
              paddingTop: 3,
            }}
          >
            {block.original}
          </span>
        </div>
      )}

      {/* 📌 Pin indicator on card top-right when pinned */}
      {isPinned && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
          }}
          className="absolute -top-2 -right-2 z-30 flex items-center justify-center w-4.5 h-4.5 rounded-full text-[9px] shadow-sm transition-all duration-150 cursor-pointer bg-amber-500 text-white scale-100 opacity-100 ring-1 ring-white/70 shadow-amber-500/40"
          title="已固定（点击或按 Ctrl+P 解除）"
        >
          📌
        </button>
      )}
    </div>
  );
};
