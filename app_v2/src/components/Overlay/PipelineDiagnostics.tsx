import React, { useState } from 'react';
import type { OverlayBlock } from '../../services/types';
import { failureLabel, summarizeTranslationSources, type PipelineDiagnosticsData } from '../../services/pipelineDiagnostics';

interface Props {
  data: PipelineDiagnosticsData;
  blocks: OverlayBlock[];
  isLight: boolean;
}

const ms = (value: number | undefined) => (value === undefined ? '—' : `${Math.round(value)} ms`);

type PerfLevel = 'fast' | 'medium' | 'slow';

function resolvePerfLevel(data: PipelineDiagnosticsData, failures: number): PerfLevel {
  if (failures > 0 || data.failure) return 'slow';
  const totalMs = (data.ocrLayoutMs ?? 0) + (data.translationMs ?? 0);
  if (totalMs >= 1500) return 'slow';
  if (totalMs >= 600) return 'medium';
  return 'fast';
}

const PERF_DOT_STYLE: Record<PerfLevel, { dotClass: string; label: string }> = {
  fast: {
    dotClass: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]',
    label: '极速',
  },
  medium: {
    dotClass: 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.65)]',
    label: '正常',
  },
  slow: {
    dotClass: 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.7)]',
    label: '偏慢/异常',
  },
};

export const PipelineDiagnostics: React.FC<Props> = ({ data, blocks, isLight }) => {
  const [open, setOpen] = useState(false);
  const sources = summarizeTranslationSources(blocks);
  const failures = blocks.filter((block) => block.translationFailed).length;
  const perfLevel = resolvePerfLevel(data, failures);
  const perfMeta = PERF_DOT_STYLE[perfLevel];

  return (
    <div
      className={`overlay-toolbar overlay-vision-pill absolute bottom-3 right-3 z-[255] max-w-[min(340px,calc(100vw-24px))] text-[11px] pointer-events-auto transition-all duration-200 ${
        open ? 'rounded-2xl' : 'rounded-full'
      } ${isLight ? 'text-slate-700' : 'text-slate-200'}`}
      style={{ color: 'var(--g-text-1)' }}
      data-testid="pipeline-diagnostics"
      data-perf-level={perfLevel}
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        data-testid="pipeline-diagnostics-pill"
        data-perf-level={perfLevel}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((value) => !value);
        }}
        aria-expanded={open}
        aria-label="查看本次识别与翻译诊断"
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 font-medium cursor-pointer rounded-full hover:bg-[var(--g-surface-3)]/40 transition-colors"
      >
        <span className="flex items-center gap-2 min-w-0">
          <span
            data-testid="pipeline-diagnostics-dot"
            data-perf-level={perfLevel}
            title={`延迟状态：${perfMeta.label}`}
            className={`inline-block h-2 w-2 rounded-full shrink-0 ${perfMeta.dotClass}`}
          />
          <span className="truncate font-mono tabular-nums">
            {failures > 0 ? `⚠ ${failures} 段翻译失败` : '本次耗时与来源'} · {ms(data.ocrLayoutMs)} / {ms(data.translationMs)}
          </span>
        </span>
        <span
          className="text-[9px] opacity-60 shrink-0 transition-transform duration-150"
          style={{ transform: open ? 'rotate(180deg)' : 'rotate(0deg)' }}
          aria-hidden="true"
        >
          ▾
        </span>
      </button>
      {open && (
        <div
          className="border-t px-3 py-2.5 space-y-1.5 font-mono tabular-nums"
          style={{ borderColor: 'var(--g-hairline)' }}
          data-testid="pipeline-diagnostics-details"
        >
          <div className="grid grid-cols-1 gap-0.5 text-[11px]">
            <div>截图准备：{ms(data.captureMs)}</div>
            <div>识别＋排版：{ms(data.ocrLayoutMs)}</div>
            <div>首屏绘制等待：{ms(data.firstPaintMs)}</div>
            <div>首轮翻译：{ms(data.translationMs)}</div>
            {data.aiRefineMs !== undefined && <div>AI 精翻：{ms(data.aiRefineMs)}</div>}
            {data.total !== undefined && <div>复用缓存：{data.memoHits ?? 0}/{data.total} 段</div>}
          </div>
          {data.failure && (
            <div className="rounded-lg px-2 py-1 text-amber-500 bg-amber-500/10 border border-amber-500/25 font-sans">
              最近失败：{failureLabel[data.failure]}（可单段重试）
            </div>
          )}
          <div className="pt-1 border-t font-sans font-semibold text-[11px]" style={{ borderColor: 'var(--g-hairline)' }}>
            实际翻译来源
          </div>
          <div className="space-y-0.5 font-sans">
            {sources.map(({ name, count }) => (
              <div key={name} className="break-all">
                {name} · {count} 段
              </div>
            ))}
          </div>
          <div className="opacity-60 font-sans text-[10px] leading-snug pt-0.5">
            耗时在本机测得；绘制为从提交卡片到下次画帧的等待时间，不等同 GPU 纯绘制耗时。
          </div>
        </div>
      )}
    </div>
  );
};
