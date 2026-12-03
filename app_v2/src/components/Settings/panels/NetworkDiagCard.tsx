import React, { useMemo, useState } from 'react';
import { Activity, RefreshCw, CheckCircle2, XCircle, ArrowRight, Copy, Check } from 'lucide-react';
import { cmdNetworkDiagnose, type DiagItem } from '../../../services/tauri';
import { useAppTheme } from '../../../hooks/useAppTheme';

const KIND_LABEL: Record<string, string> = {
  engine: '在线引擎',
  llm: 'LLM 端点',
  update: '更新/数据源',
  proxy: '代理',
};

/** 网络诊断卡片：并发探测各引擎/端点可达性与延迟，区分网络问题与配置问题 */
export const NetworkDiagCard: React.FC = () => {
  const { isLight } = useAppTheme();
  const [items, setItems] = useState<DiagItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedReport, setCopiedReport] = useState(false);

  const run = async () => {
    setBusy(true);
    setItems(null);
    setCopiedReport(false);
    try {
      setItems(await cmdNetworkDiagnose());
    } catch (e) {
      console.warn('网络诊断失败:', e);
    } finally {
      setBusy(false);
    }
  };

  const summary = useMemo(() => {
    if (!items || items.length === 0) return null;
    const activeTargets = items.filter((it) => it.kind !== 'proxy' && !it.skipped);
    const targets = activeTargets.length > 0 ? activeTargets : items;
    const total = targets.length;
    const okItems = targets.filter((it) => it.ok);
    const okCount = okItems.length;
    const avgLatencyMs =
      okItems.length > 0
        ? Math.round(okItems.reduce((sum, it) => sum + it.latencyMs, 0) / okItems.length)
        : 0;
    const ratio = total > 0 ? Math.round((okCount / total) * 100) : 0;
    return { total, okCount, avgLatencyMs, ratio };
  }, [items]);

  const handleCopyReport = async () => {
    if (!items || items.length === 0) return;
    const summaryText = summary
      ? `连通 ${summary.okCount}/${summary.total} (${summary.ratio}%) · 平均延迟 ${summary.avgLatencyMs}ms`
      : '无诊断数据';
    const header = [
      '# 猫步翻译 · 网络诊断报告',
      '',
      `- 诊断时间：${new Date().toISOString()}`,
      `- 诊断总览：${summaryText}`,
      '',
      '| 节点名称 | 类型 | 状态 | 延迟 | 详情 |',
      '| --- | --- | --- | --- | --- |',
    ];
    const rows = items.map((it) => {
      const kind = KIND_LABEL[it.kind] || it.kind;
      const status = it.ok ? '✅ 正常' : '❌ 失败';
      const latency = it.kind === 'proxy' ? '—' : `${it.latencyMs}ms`;
      const detail = (it.detail || '').replace(/\|/g, '\\|');
      return `| ${it.name} | ${kind} | ${status} | ${latency} | ${detail} |`;
    });
    const report = [...header, ...rows].join('\n');
    try {
      await navigator.clipboard?.writeText(report);
      setCopiedReport(true);
      window.setTimeout(() => setCopiedReport(false), 2000);
    } catch (e) {
      console.warn('复制网络诊断报告失败:', e);
    }
  };

  const latencyColor = (ms: number, ok: boolean) =>
    !ok ? 'text-rose-500' : ms < 500 ? 'text-emerald-500' : ms < 1500 ? 'text-amber-500' : 'text-orange-500';

  const summaryTone = !summary
    ? ''
    : summary.ratio === 100
      ? isLight
        ? 'bg-emerald-50/85 border-emerald-200 text-emerald-800'
        : 'bg-emerald-500/12 border-emerald-400/30 text-emerald-200'
      : summary.ratio >= 60
        ? isLight
          ? 'bg-amber-50/85 border-amber-200 text-amber-800'
          : 'bg-amber-500/12 border-amber-400/30 text-amber-200'
        : isLight
          ? 'bg-rose-50/85 border-rose-200 text-rose-800'
          : 'bg-rose-500/12 border-rose-400/30 text-rose-200';

  return (
    <div className="settings-glass-card p-4 sm:p-5" data-testid="network-diag-card">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="h-4 w-4 text-emerald-500 shrink-0" />
          <span className={`text-sm font-bold shrink-0 ${isLight ? 'text-slate-800' : 'text-white'}`}>网络诊断</span>
          <span className={`text-[10px] truncate ${isLight ? 'text-slate-500' : 'text-zinc-500'}`}>
            翻译全挂？先看这里区分网络问题与配置问题
          </span>
        </div>
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50 shrink-0 ${
            isLight
              ? 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'
              : 'bg-white/[0.06] hover:bg-white/[0.12] text-zinc-200 border-white/10'
          }`}
          data-testid="network-diag-run"
        >
          <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} />
          {busy ? '探测中…' : items ? '重新诊断' : '开始诊断'}
        </button>
      </div>

      {items && summary && (
        <div
          data-testid="network-diag-summary"
          className={`mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${summaryTone}`}
        >
          <div className="flex items-center gap-2 font-semibold">
            <span className="font-mono">
              连通 {summary.okCount}/{summary.total} · 平均延迟 {summary.avgLatencyMs}ms
            </span>
            <span
              className={`rounded-full px-1.5 py-0.2 text-[10px] font-mono border ${
                isLight ? 'bg-white/75 border-current/20' : 'bg-black/25 border-current/25'
              }`}
            >
              {summary.ratio}%
            </span>
          </div>
          <button
            type="button"
            data-testid="network-diag-copy-btn"
            onClick={() => void handleCopyReport()}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[10.5px] font-semibold transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? 'bg-white/90 hover:bg-white border-slate-300/80 text-slate-700'
                : 'bg-white/[0.08] hover:bg-white/[0.15] border-white/15 text-zinc-100'
            }`}
          >
            {copiedReport ? (
              <>
                <Check className="h-3 w-3 text-emerald-500" />
                <span>已复制报告</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>复制诊断报告</span>
              </>
            )}
          </button>
        </div>
      )}

      {items && (
        <div className="space-y-1" data-testid="network-diag-results">
          {items.map((it) => (
            <div
              key={it.name}
              className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs ${
                isLight ? 'border-slate-200 bg-slate-50/60' : 'border-white/[0.05] bg-white/[0.02]'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                {it.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                )}
                <span className={`shrink-0 font-semibold ${isLight ? 'text-slate-700' : 'text-zinc-200'}`}>
                  {it.name}
                </span>
                <span className={`shrink-0 rounded px-1 text-[9px] ${
                  isLight ? 'bg-slate-200/70 text-slate-500' : 'bg-white/[0.06] text-zinc-500'
                }`}>
                  {KIND_LABEL[it.kind] || it.kind}
                </span>
                <span className={`min-w-0 truncate text-[10.5px] ${isLight ? 'text-slate-500' : 'text-zinc-500'}`}>
                  {it.detail}
                </span>
              </div>
              <span className={`shrink-0 font-mono text-[11px] font-bold ${latencyColor(it.latencyMs, it.ok)}`}>
                {it.kind === 'proxy' ? <ArrowRight className="h-3 w-3" /> : `${it.latencyMs}ms`}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
