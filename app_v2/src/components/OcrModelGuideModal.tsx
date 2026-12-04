import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Cpu, Download, Loader2, X, Zap } from 'lucide-react';
import { listen } from '@tauri-apps/api/event';
import { useAppTheme } from '../hooks/useAppTheme';
import {
  cmdDownloadOfflineModel,
  cmdOfflineModelsStatus,
  cmdSwitchOcrVersion,
  isTauri,
} from '../services/tauri';
import type { OfflineModelStatus } from '../services/types';

/**
 * 离线 OCR 模型新手引导弹窗。
 *
 * 触发条件（全部满足才出现，每个会话最多一次）：
 * 1. v6 Small / Tiny / Medium 均没有完整的「三件套」（det + rec + cls）——
 *    未装模型时 ONNX 不可用，OCR 会降到 WinRT；
 * 2. 本地存储中没有「不再提示」标记（勾选"不再提示"后永不再现）。
 *
 * 支持在弹窗内一键直装 PP-OCRv6 Small 三件套并热切换，或点击「去下载模型」跳到设置页管理全部档位。
 */
const DISMISS_KEY = 'catwalk.ocrGuideDismissed';

const V6_MODEL_STEPS: { id: string; label: string }[] = [
  { id: 'ppocrv6-det', label: '文字检测模型 (det)' },
  { id: 'ppocrv6-rec', label: '文字识别模型 (rec)' },
  { id: 'ppocrv6-cls', label: '方向分类模型 (cls)' },
];

/** 是否存在至少一个完整安装的模型版本（det + rec + cls 齐备）。 */
export function hasAnyCompleteModelSet(status: OfflineModelStatus[]): boolean {
  if (!status || status.length === 0) return false;
  const byVersion = new Map<string, { det: boolean; rec: boolean; cls: boolean }>();
  for (const m of status) {
    if (!m.installed || (m.version !== 'v6' && m.version !== 'v6t' && m.version !== 'v6m')) continue;
    const parts = byVersion.get(m.version) ?? { det: false, rec: false, cls: false };
    if (m.id.includes('-det')) parts.det = true;
    else if (m.id.includes('-rec')) parts.rec = true;
    else if (m.id.includes('-cls')) parts.cls = true;
    byVersion.set(m.version, parts);
  }
  for (const c of byVersion.values()) {
    if (c.det && c.rec && c.cls) return true;
  }
  return false;
}

export const OcrModelGuideModal: React.FC<{ onGoDownload: () => void; suppressed?: boolean }> = ({
  onGoDownload,
  suppressed = false,
}) => {
  const { isLight } = useAppTheme();
  const [open, setOpen] = useState(false);
  const [checkedOnce, setCheckedOnce] = useState(false);
  const [dismissForever, setDismissForever] = useState(false);

  // 弹窗内一键直装 PP-OCRv6 状态
  const [downloading, setDownloading] = useState(false);
  const [downloadDone, setDownloadDone] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [stepPercent, setStepPercent] = useState(0);
  const [statusLabel, setStatusLabel] = useState('');
  const activeStepIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (suppressed) return;
    let cancelled = false;
    (async () => {
      try {
        if (typeof window !== 'undefined' && window.localStorage.getItem(DISMISS_KEY) === '1') {
          return;
        }
        if (checkedOnce) return; // 本会话已提示过
        const status = await cmdOfflineModelsStatus();
        if (cancelled) return;
        if (!hasAnyCompleteModelSet(status)) {
          setCheckedOnce(true);
          setOpen(true);
        }
      } catch {
        // 状态拉取失败（如非 Tauri 环境）静默跳过，不打扰用户
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [checkedOnce, suppressed]);

  const close = () => {
    if (downloading) return;
    setOpen(false);
    if (dismissForever) {
      try { window.localStorage.setItem(DISMISS_KEY, '1'); } catch { /* 本次会话仍可关闭 */ }
    }
  };

  const handleInlineDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadDone(false);
    setDownloadError(null);
    setStepIndex(0);
    setStepPercent(0);

    let unlisten: (() => void) | null = null;
    if (isTauri()) {
      try {
        unlisten = await listen<{ modelId: string; received: number; total: number; done?: boolean }>(
          'model-download-progress',
          (event) => {
            const p = event.payload;
            if (!mountedRef.current || !p?.modelId || p.modelId !== activeStepIdRef.current) return;
            if (p.total > 0) {
              const frac = Math.min(1, Math.max(0, p.received / p.total));
              setStepPercent(Math.round(frac * 100));
            }
          }
        );
      } catch {
        // 非 Tauri 或事件监听不可用时优雅降级为按步骤进度
      }
    }

    try {
      for (let i = 0; i < V6_MODEL_STEPS.length; i += 1) {
        const step = V6_MODEL_STEPS[i];
        activeStepIdRef.current = step.id;
        if (mountedRef.current) {
          setStepIndex(i);
          setStepPercent(0);
          setStatusLabel(`正在下载 ${step.label} (${i + 1}/${V6_MODEL_STEPS.length})…`);
        }
        const ok = await cmdDownloadOfflineModel(step.id);
        if (!ok) {
          throw new Error(`下载 ${step.id} 未完成，请检查网络或代理设置后重试`);
        }
        if (mountedRef.current) {
          setStepPercent(100);
        }
      }

      activeStepIdRef.current = null;
      if (mountedRef.current) {
        setStatusLabel('正在切换并启用 PP-OCRv6 Small 引擎…');
      }
      await cmdSwitchOcrVersion('v6');
      if (mountedRef.current) {
        setDownloadDone(true);
        setStatusLabel('PP-OCRv6 Small 已安装并设为默认识别引擎');
      }
    } catch (err) {
      activeStepIdRef.current = null;
      if (mountedRef.current) {
        setDownloadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (unlisten) {
        try { unlisten(); } catch { /* ignore */ }
      }
      if (mountedRef.current) {
        setDownloading(false);
      }
    }
  };

  if (!open || suppressed) return null;

  const overallPercent = downloadDone
    ? 100
    : Math.min(
        99,
        Math.round(((stepIndex + stepPercent / 100) / V6_MODEL_STEPS.length) * 100)
      );

  return (
    <div className="fixed inset-0 z-[500] flex items-center justify-center p-4" data-testid="ocr-model-guide">
      <div className="vision-modal-backdrop absolute inset-0 animate-in fade-in duration-150" onClick={close} />
      <div
        className={`vision-modal-shell vision-modal-enter relative w-full max-w-md rounded-[26px] p-6 overflow-hidden ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ocr-guide-heading"
      >
        <button
          type="button"
          onClick={close}
          disabled={downloading}
          className={`absolute top-4 right-4 p-1.5 rounded-full transition cursor-pointer disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
            isLight ? 'text-slate-400 hover:bg-slate-200/70 hover:text-slate-700' : 'text-zinc-400 hover:bg-white/10 hover:text-zinc-100'
          }`}
          title="关闭"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] shadow-inner">
            <Cpu className="h-5 w-5" />
          </div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)] mb-2">
            首次使用提示
          </div>
          <h2 id="ocr-guide-heading" className="text-base font-bold leading-snug text-[var(--g-text-1)]">尚未安装本地 OCR 识别模型</h2>
        </div>

        <div
          className={`mt-4 rounded-2xl border p-3.5 space-y-2 text-[12.5px] leading-relaxed ${
            isLight
              ? 'bg-white/65 border-slate-200/70 text-slate-600'
              : 'bg-white/[0.04] border-white/[0.08] text-zinc-300'
          }`}
        >
          <p>
            截图划词翻译由<b className="text-[var(--g-text-1)]">本地离线 PP-OCR 模型</b>
            执行识别，模型由您自己下载安装（不占安装包体积）。未安装时 OCR 会降级到系统内置识别——实测对 UI 小字几乎无法识别。
          </p>
          <p>
            推荐先下载 <b className="text-[var(--g-text-1)]">PP-OCRv6 Small</b>（约 31MB，默认均衡档）；
            Tiny 更快但复杂文字可能漏读，Medium 可按需试用。可在下方直接一键安装，或前往设置页切换其他档位。
          </p>
        </div>

        {/* 实时内联下载进度条 */}
        {downloading && (
          <div
            data-testid="ocr-guide-inline-progress"
            className="mt-3.5 rounded-2xl border p-3 space-y-2 bg-[var(--accent-soft)] border-[var(--accent-border)]"
          >
            <div className="flex items-center justify-between gap-2 text-[11.5px] font-semibold text-[var(--accent-text)]">
              <span className="flex items-center gap-1.5 min-w-0 truncate">
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                <span className="truncate">{statusLabel || '准备下载 PP-OCRv6 Small…'}</span>
              </span>
              <span className="font-mono tabular-nums shrink-0">{overallPercent}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full overflow-hidden bg-black/15 dark:bg-white/10">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
                style={{ width: `${Math.max(6, overallPercent)}%` }}
              />
            </div>
          </div>
        )}

        {/* 下载完成反馈 */}
        {downloadDone && !downloading && (
          <div
            data-testid="ocr-guide-inline-done"
            className={`mt-3.5 flex items-center gap-2 rounded-2xl border px-3.5 py-2.5 text-xs font-semibold ${
              isLight
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
            }`}
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{statusLabel || 'PP-OCRv6 Small 已安装并设为默认识别引擎！'}</span>
          </div>
        )}

        {/* 下载失败提示 */}
        {downloadError && !downloading && (
          <div
            role="alert"
            data-testid="ocr-guide-inline-error"
            className={`mt-3.5 rounded-2xl border px-3.5 py-2 text-[11.5px] ${
              isLight
                ? 'bg-rose-50 border-rose-200 text-rose-700'
                : 'bg-rose-500/15 border-rose-400/30 text-rose-300'
            }`}
          >
            安装失败：{downloadError}
          </div>
        )}

        {/* 弹窗内一键直装按钮 */}
        <div className="mt-4">
          {downloadDone ? (
            <button
              type="button"
              onClick={close}
              className="w-full flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-full text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition cursor-pointer shadow-sm active:scale-97"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              开始使用离线识别
            </button>
          ) : (
            <button
              type="button"
              data-testid="ocr-guide-inline-download"
              disabled={downloading}
              onClick={() => void handleInlineDownload()}
              className="w-full flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-full text-xs font-bold bg-[var(--accent)] hover:brightness-110 text-white transition cursor-pointer disabled:opacity-60 shadow-sm active:scale-97 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
              style={{ boxShadow: '0 8px 20px -8px var(--accent)' }}
            >
              {downloading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
              {downloading ? '正在直装 PP-OCRv6 Small…' : '⚡ 在此直接下载 PP-OCRv6'}
            </button>
          )}
        </div>

        <div className="mt-3 flex justify-center">
          <label
            className={`inline-flex items-center gap-2 text-[11.5px] cursor-pointer select-none rounded-full px-3 py-1 border transition ${
              isLight
                ? 'bg-white/75 border-slate-200/80 text-slate-600 hover:bg-white'
                : 'bg-white/[0.05] border-white/10 text-zinc-300 hover:bg-white/[0.09]'
            }`}
          >
            <input
              type="checkbox"
              checked={dismissForever}
              onChange={(e) => setDismissForever(e.target.checked)}
              className="accent-[var(--accent)] cursor-pointer"
            />
            不再提示
          </label>
        </div>

        <div className="mt-3 flex items-center gap-2.5">
          <button
            type="button"
            onClick={close}
            disabled={downloading}
            className={`flex-1 px-4 py-2 rounded-full text-xs font-semibold border transition cursor-pointer disabled:opacity-50 active:scale-97 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? 'bg-white/85 border-slate-200/90 text-slate-600 hover:bg-white'
                : 'bg-white/[0.06] border-white/12 text-zinc-300 hover:bg-white/[0.12]'
            }`}
            data-testid="ocr-guide-dismiss"
          >
            稍后再说
          </button>
          <button
            type="button"
            data-testid="ocr-guide-download"
            disabled={downloading}
            onClick={() => {
              close();
              onGoDownload();
            }}
            className={`flex-1 flex items-center justify-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold border transition cursor-pointer disabled:opacity-50 active:scale-97 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)] hover:brightness-95'
                : 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)] hover:brightness-110'
            }`}
          >
            <Download className="h-3.5 w-3.5" />
            去下载模型
          </button>
        </div>
      </div>
    </div>
  );
};
