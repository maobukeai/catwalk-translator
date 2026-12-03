import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import type { OverlayBlock } from '../../services/types';
import { isDenseProseLayout } from '../../services/overlayDisplayPolicy';
import { isSuccessfulLlmTier } from '../../services/pipelineDiagnostics';

interface YoudaoResultPanelProps {
  blocks: OverlayBlock[];
  selectionX: number;
  selectionY: number;
  selectionW: number;
  selectionH: number;
  isLight: boolean;
  translating: boolean;
  hoverIndex: number | null;
  targetLang: string;
  onHover: (idx: number | null) => void;
  onCopyText: (text: string) => void;
  onSpeech: (text: string) => void;
  onRetranslate: () => void;
  onRetryBlock?: (index: number) => void;
  onSwitchMode: () => void;
  onPin: () => void;
  onExportImage: () => void;
  onAskAi?: (source: string, translation: string) => void;
  onClose: () => void;
}

const YoudaoResultPanel: React.FC<YoudaoResultPanelProps> = ({
  blocks,
  selectionX,
  selectionY,
  selectionW,
  selectionH,
  isLight,
  translating,
  hoverIndex,
  targetLang,
  onHover,
  onCopyText,
  onSpeech,
  onRetranslate,
  onRetryBlock,
  onSwitchMode,
  onPin,
  onExportImage,
  onAskAi,
  onClose,
}) => {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1920;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 1080;

  // Web-Youdao-style dual-column panel needs room; fall back to stacked
  // (source above, translation below) when the viewport is narrow.
  const maxAvailW = vw - 16;
  const denseProse = isDenseProseLayout(blocks);
  const dualColumn = maxAvailW >= 560 && !denseProse;
  const panelW = denseProse ? Math.min(760, maxAvailW) : Math.max(
    dualColumn ? 520 : 320,
    Math.min(dualColumn ? 720 : 480, Math.max(selectionW, dualColumn ? 520 : 320), maxAvailW)
  );
  const estH = denseProse
    ? Math.min(Math.max(420, blocks.length * 92), Math.floor(vh * 0.75))
    : Math.min(Math.max(180 + blocks.length * 46, 240), Math.floor(vh * 0.7));
  let baseTop = selectionY + selectionH + 12;
  if (baseTop + estH > vh - 8) {
    const flipped = selectionY - estH - 12;
    baseTop = flipped >= 8 ? flipped : Math.max(8, vh - estH - 8);
  }
  const baseLeft = Math.max(8, Math.min(selectionX, vw - panelW - 8));

  // ── 面板拖拽与视口边界钳制（双击标题栏复位） ───────────────────────────────
  const panelRef = useRef<HTMLDivElement>(null);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const measuredRect = panelRef.current?.getBoundingClientRect();
  const actualW = measuredRect && measuredRect.width > 0 ? measuredRect.width : panelW;
  const actualH = measuredRect && measuredRect.height > 0 ? measuredRect.height : estH;
  const maxLeft = Math.max(8, vw - actualW - 8);
  const maxTop = Math.max(8, vh - actualH - 8);
  const left = Math.round(Math.max(8, Math.min(maxLeft, baseLeft + dragOffset.x)));
  const top = Math.round(Math.max(8, Math.min(maxTop, baseTop + dragOffset.y)));

  const handleHeaderDragStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, input, textarea, select')) return;
      e.preventDefault();
      e.stopPropagation();

      dragCleanupRef.current?.();
      setIsDragging(true);

      const startX = e.clientX;
      const startY = e.clientY;
      const initX = dragOffset.x;
      const initY = dragOffset.y;
      const rect = panelRef.current?.getBoundingClientRect();
      const w = rect && rect.width > 0 ? rect.width : panelW;
      const h = rect && rect.height > 0 ? rect.height : estH;
      const curVw = typeof window !== 'undefined' ? window.innerWidth : vw;
      const curVh = typeof window !== 'undefined' ? window.innerHeight : vh;
      const minOffsetX = 8 - baseLeft;
      const maxOffsetX = Math.max(8, curVw - w - 8) - baseLeft;
      const minOffsetY = 8 - baseTop;
      const maxOffsetY = Math.max(8, curVh - h - 8) - baseTop;

      const onMove = (ev: MouseEvent) => {
        const nextX = Math.max(minOffsetX, Math.min(maxOffsetX, initX + (ev.clientX - startX)));
        const nextY = Math.max(minOffsetY, Math.min(maxOffsetY, initY + (ev.clientY - startY)));
        setDragOffset({ x: nextX, y: nextY });
      };

      const cleanup = () => {
        setIsDragging(false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', cleanup);
        dragCleanupRef.current = null;
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', cleanup);
    },
    [dragOffset.x, dragOffset.y, baseLeft, baseTop, panelW, estH, vw, vh],
  );

  const handleHeaderDoubleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, select')) return;
    e.stopPropagation();
    setDragOffset({ x: 0, y: 0 });
  }, []);

  // ── 即时筛选（当段落数 >= 6 时展示） ─────────────────────────────────────
  const [filterQuery, setFilterQuery] = useState('');
  const showFilter = blocks.length >= 6;
  const normalizedQuery = filterQuery.trim().toLowerCase();
  const visibleEntries = useMemo(() => {
    const entries = blocks.map((block, origIndex) => ({ block, origIndex }));
    if (!showFilter || !normalizedQuery) return entries;
    return entries.filter(({ block }) => {
      const origMatch = (block.original || '').toLowerCase().includes(normalizedQuery);
      const transMatch = (block.translated || '').toLowerCase().includes(normalizedQuery);
      return origMatch || transMatch;
    });
  }, [blocks, showFilter, normalizedQuery]);

  const sourceText = blocks.map((b) => b.original).join('\n');
  const translatedText = blocks.map((b) => (!b.translationFailed && b.translated) || b.original).join('\n');
  const allTranslated = blocks.length > 0 && blocks.every((b) => !!b.translated && !b.translationFailed);

  const handleAskAiClick = useCallback(() => {
    if (onAskAi) {
      onAskAi(sourceText, translatedText);
      return;
    }
    window.dispatchEvent(
      new CustomEvent('catwalk:ask-ai', {
        detail: {
          source: sourceText,
          translation: translatedText,
        },
      }),
    );
    onClose();
  }, [onAskAi, onClose, sourceText, translatedText]);
  // Real source-language detection for the header pill (supports CJK / JA / KO / RU / EN)
  const combinedSource = blocks.map((b) => b.original).join(' ');
  const srcHasKana = /[\u3040-\u30ff]/.test(combinedSource);
  const srcHasHangul = /[\uac00-\ud7af]/.test(combinedSource);
  const srcHasCyrillic = /[\u0400-\u04ff]/.test(combinedSource);
  const srcHasHan = /[\u3400-\u4dbf\u4e00-\u9fff]/.test(combinedSource);
  const srcLabel = srcHasKana
    ? '日文'
    : srcHasHangul
    ? '韩文'
    : srcHasCyrillic
    ? '俄文'
    : srcHasHan
    ? '中文'
    : 'English';
  const targetLabel = targetLang === 'auto' ? (srcHasHan && !srcHasKana ? 'English' : '中文') : targetLang;
  const isAiRefined = blocks.some(
    (b) => !b.translationFailed && !!b.sourceTier && isSuccessfulLlmTier(b.sourceTier)
  );

  return (
    <div
      ref={panelRef}
      data-testid="youdao-result-panel"
      className="overlay-panel vision-modal-shell animate-modal-pop absolute flex flex-col overflow-hidden rounded-[20px]"
      style={{ left, top, width: panelW, maxHeight: estH, zIndex: 230, color: 'var(--g-text-1)' }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Panel header (draggable, double-click to reset position) */}
      <div
        data-testid="youdao-panel-drag-handle"
        className={`flex items-center justify-between gap-2 px-4 py-2.5 border-b shrink-0 select-none ${
          isDragging ? 'cursor-grabbing' : 'cursor-grab'
        }`}
        style={{ borderColor: 'var(--g-hairline)', background: 'var(--g-surface-2)' }}
        title="按住拖拽移动对照面板 · 双击标题栏复位"
        onMouseDown={handleHeaderDragStart}
        onDoubleClick={handleHeaderDoubleClick}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm">🖼️</span>
          <span className="text-xs font-bold">截图翻译</span>
          <span
            className="text-[10px] font-mono px-2 py-0.5 rounded-full border font-semibold"
            style={{
              background: 'var(--accent-soft)',
              borderColor: 'var(--accent-border)',
              color: 'var(--accent-text)',
            }}
          >
            {srcLabel} → {targetLabel}
          </span>
          {isAiRefined && (
            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-gradient-to-r from-amber-500/15 to-indigo-500/15 border border-amber-500/30 text-amber-500 dark:text-amber-400 shrink-0 select-none shadow-xs">
              ✨ AI 精翻
            </span>
          )}
          {translating && (
            <span className="text-[10px] font-mono animate-pulse" style={{ color: 'var(--accent-text)' }}>翻译中…</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onSwitchMode}
            className="lg-btn !px-2.5 !py-1 !rounded-full text-[10px] font-semibold cursor-pointer"
            title="切换为原位覆盖模式 (M)"
          >
            🃏 原位模式
          </button>
          <button
            type="button"
            onClick={onClose}
            className="lg-btn lg-btn-ghost !p-1.5 !rounded-full hover:text-rose-500 transition cursor-pointer"
            title="关闭划词 (Esc)"
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      {/* 即时筛选条（密集截图 >= 6 段时出现） */}
      {showFilter && (
        <div
          className="flex items-center gap-2 px-4 py-2 border-b shrink-0"
          style={{ borderColor: 'var(--g-hairline)', background: 'var(--g-surface-1)' }}
        >
          <input
            type="text"
            data-testid="youdao-panel-filter"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={`筛选 ${blocks.length} 段原文或译文关键词…`}
            className="flex-1 min-w-0 px-2.5 py-1 rounded-lg text-xs border focus:outline-none focus:ring-1 focus:ring-sky-500/60"
            style={{
              background: 'var(--g-surface-2)',
              borderColor: 'var(--g-border)',
              color: 'var(--g-text-1)',
            }}
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => setFilterQuery('')}
              className="px-2 py-0.5 rounded-full text-[10px] hover:bg-[var(--g-surface-3)] transition cursor-pointer"
              style={{ color: 'var(--g-text-3)' }}
              title="清空筛选"
            >
              ✕
            </button>
          )}
          <span className="text-[10px] font-mono shrink-0" style={{ color: 'var(--g-text-3)' }}>
            {visibleEntries.length}/{blocks.length}
          </span>
        </div>
      )}

      {/* Body — web-Youdao style: row-paired source | translation grid so every sentence aligns horizontally */}
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin">
        {dualColumn && (
          <div
            className="grid grid-cols-[2fr_3fr] sticky top-0 z-10 border-b text-[10px] font-mono font-bold uppercase tracking-wider"
            style={{ borderColor: 'var(--g-hairline)', background: isLight ? 'rgba(241, 245, 249, 0.94)' : 'rgba(24, 24, 27, 0.94)' }}
          >
            <div className="px-4 py-1.5 border-r flex items-center gap-1.5" style={{ borderColor: 'var(--g-hairline)', color: 'var(--g-text-3)' }}>
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-slate-400" />
              原文
            </div>
            <div className="px-4 py-1.5 flex items-center gap-1.5" style={{ color: 'var(--accent-text)' }}>
              <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: 'var(--accent)' }} />
              译文
            </div>
          </div>
        )}
        <div className="divide-y" style={{ borderColor: 'var(--g-hairline)' }}>
          {visibleEntries.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs" style={{ color: 'var(--g-text-3)' }}>
              未找到匹配 “{filterQuery}” 的段落
            </div>
          ) : visibleEntries.map(({ block: b, origIndex: i }) => {
            const hovered = hoverIndex === i;
            const failed = !!b.translationFailed;
            const hasTrans = !!b.translated && !failed;
            return (
              <div
                key={i}
                data-hovered={hovered ? 'true' : 'false'}
                className={dualColumn ? 'grid grid-cols-[2fr_3fr]' : 'flex flex-col'}
                style={{ borderColor: 'var(--g-hairline)' }}
              >
                <div
                  data-row-index={i}
                  data-row-side="src"
                  className={`px-4 py-2 transition-all cursor-default border-l-2 flex items-start gap-2 ${dualColumn ? 'border-r' : 'border-b'}`}
                  style={{
                    borderRightColor: 'var(--g-hairline)',
                    borderBottomColor: 'var(--g-hairline)',
                    borderLeftColor: hovered ? 'var(--accent)' : 'transparent',
                    background: hovered
                      ? 'var(--accent-soft)'
                      : isLight
                      ? 'rgba(15, 23, 42, 0.025)'
                      : 'rgba(0, 0, 0, 0.16)',
                  }}
                  onMouseEnter={() => onHover(i)}
                  onMouseLeave={() => onHover(null)}
                >
                  <span
                    data-testid={`youdao-row-badge-${i}`}
                    className="shrink-0 mt-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-mono font-bold leading-none select-none transition-colors"
                    style={
                      hovered
                        ? { background: 'var(--accent)', color: '#ffffff' }
                        : { background: 'var(--g-surface-3)', color: 'var(--g-text-3)' }
                    }
                  >
                    #{i + 1}
                  </span>
                  <p
                    className={`min-w-0 flex-1 ${denseProse ? 'text-[13px] font-normal break-words' : 'text-[11.5px] font-mono break-all'} leading-relaxed`}
                    style={{ color: 'var(--g-text-2)' }}
                  >
                    {b.original}
                  </p>
                </div>

                <div
                  data-row-index={i}
                  data-row-side="dst"
                  className="px-4 py-2 transition-all cursor-default border-l-2 flex items-start justify-between gap-2"
                  style={
                    hovered
                      ? { background: 'var(--accent-soft)', borderColor: 'var(--accent)' }
                      : { borderColor: 'transparent' }
                  }
                  onMouseEnter={() => onHover(i)}
                  onMouseLeave={() => onHover(null)}
                >
                  <p
                    className={`min-w-0 flex-1 ${denseProse ? 'text-[14px] font-normal' : 'text-[15px] font-semibold'} leading-relaxed break-words ${
                      failed ? 'text-rose-500 text-xs font-medium' : hasTrans ? '' : 'italic opacity-60'
                    }`}
                    style={failed ? undefined : { color: hasTrans ? 'var(--g-text-1)' : 'var(--g-text-3)' }}
                  >
                    {failed ? (b.translated || '⚠️ 翻译失败，请重试') : b.translated || '识别完成，翻译接管中…'}
                  </p>
                  {failed && onRetryBlock && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRetryBlock(i);
                      }}
                      className="shrink-0 px-2 py-0.5 rounded-full text-[10px] font-semibold border border-rose-500/40 bg-rose-500/12 text-rose-500 hover:bg-rose-500/20 cursor-pointer transition"
                      title="重新翻译此段"
                    >
                      🔄 重试
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Toolbar */}
      <div
        className="flex items-center justify-between gap-2 px-4 py-2.5 border-t shrink-0"
        style={{ borderColor: 'var(--g-hairline)', background: 'var(--g-surface-2)' }}
      >
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => onCopyText(translatedText)}
            className="lg-btn lg-btn-primary !px-3 !py-1.5 !rounded-full text-[11px] font-semibold cursor-pointer"
            title="复制全部译文"
          >
            📋 复制译文
          </button>
          <button
            type="button"
            onClick={() => onCopyText(sourceText)}
            className="lg-btn !px-2.5 !py-1.5 !rounded-full text-[11px] font-medium cursor-pointer"
            title="复制全部原文"
          >
            📄 原文
          </button>
          <button
            type="button"
            onClick={() => onSpeech(allTranslated ? translatedText : sourceText)}
            className="lg-btn !px-2.5 !py-1.5 !rounded-full text-[11px] font-medium cursor-pointer"
            title="朗读"
          >
            🔊
          </button>
          <button
            type="button"
            onClick={onRetranslate}
            className="lg-btn !px-2.5 !py-1.5 !rounded-full text-[11px] font-medium cursor-pointer"
            title="重新翻译"
          >
            🔄
          </button>
          <button
            type="button"
            onClick={onPin}
            className="lg-btn !px-2.5 !py-1.5 !rounded-full text-[11px] font-medium cursor-pointer"
            title="贴图到桌面（置顶小窗，可拖拽/滚轮缩放）"
            data-testid="pin-all-button"
          >
            📌 贴图
          </button>
          <button
            type="button"
            onClick={() => void onExportImage()}
            className="lg-btn !px-2.5 !py-1.5 !rounded-full text-[11px] font-medium cursor-pointer"
            title="导出为分享图片（保存到 图片库/猫步翻译/exports）"
          >
            🖼 导出图片
          </button>
          <button
            type="button"
            data-testid="youdao-panel-ask-ai"
            onClick={handleAskAiClick}
            className="lg-btn !px-2.5 !py-1.5 !rounded-full text-[11px] font-semibold cursor-pointer"
            style={{
              background: 'var(--accent-soft)',
              borderColor: 'var(--accent-border)',
              color: 'var(--accent-text)',
            }}
            title="将整屏原文与译文送往主窗 AI 助手深入追问"
          >
            💬 AI 追问整屏
          </button>
        </div>
        <span className="text-[10px] font-mono shrink-0" style={{ color: 'var(--g-text-3)' }}>
          {blocks.length} 段 · 悬停联动原文位置
        </span>
      </div>
    </div>
  );
};

export { YoudaoResultPanel };
