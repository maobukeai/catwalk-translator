import React, { useEffect, useState } from 'react';
import { BookOpen, Download, Trash2, Loader2, Search, ChevronDown, ChevronUp, Sparkles, Clock } from 'lucide-react';
import {
  cmdGeneralDictStatus,
  cmdGeneralDictInstall,
  cmdGeneralDictUninstall,
  cmdQueryText,
  type GeneralDictStatus,
} from '../../../services/tauri';
import { useAppTheme } from '../../../hooks/useAppTheme';

interface DictTestResult {
  query: string;
  translation: string;
  tier: string;
  latencyMs: number;
}

const SAMPLE_WORDS = ['albedo', 'roughness', 'subsurface'];

/**
 * 通用离线英汉词典（ECDICT，MIT）卡片：
 * 一次性下载完整库（~63MB）→ 本地精简为高频词条缓存（仅数 MB），
 * 之后查普通英文单词完全离线秒出（自动并入查词与翻译优先级链路）。
 */
export const GeneralDictCard: React.FC = () => {
  const { isLight } = useAppTheme();
  const [status, setStatus] = useState<GeneralDictStatus>({ installed: false, entries: 0, installedAt: '' });
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 内置离线秒查沙盒状态
  const [testOpen, setTestOpen] = useState(false);
  const [testInput, setTestInput] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<DictTestResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    cmdGeneralDictStatus().then((s) => {
      if (!cancelled) setStatus(s);
    }).catch((e) => {
      if (!cancelled) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await cmdGeneralDictInstall((_downloaded, _total, phase, detail) => {
        setProgress(phase === 'download' ? `下载中 ${detail}` : phase === 'parse' ? '解析筛选高频词条…' : detail);
      });
      setStatus(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const uninstall = async () => {
    setBusy(true);
    setError(null);
    try {
      await cmdGeneralDictUninstall();
      setStatus({ installed: false, entries: 0, installedAt: '' });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const runQuickLookup = async (wordOverride?: string) => {
    const query = (wordOverride ?? testInput).trim();
    if (!query || testBusy) return;
    if (wordOverride !== undefined) setTestInput(wordOverride);
    setTestBusy(true);
    setTestError(null);
    const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      const res = await cmdQueryText(query, 'general', null, { skipLlm: true });
      const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const latencyMs = Math.max(0, Math.round(end - start));
      const first = res.results?.[0];
      const translation =
        first?.translated?.trim() ||
        res.wordDetail?.definition?.trim() ||
        '未命中本地或离线释义';
      const tier = first?.sourceTier || first?.engineName || 'Offline Dict';
      setTestResult({ query, translation, tier, latencyMs });
    } catch (e) {
      setTestResult(null);
      setTestError(e instanceof Error ? e.message : String(e));
    } finally {
      setTestBusy(false);
    }
  };

  return (
    <div className="settings-glass-card p-4 sm:p-5" data-testid="general-dict-card">
      <div className="mb-3 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
            <BookOpen className="h-3.5 w-3.5" />
          </div>
          <span className="text-sm font-bold text-[var(--g-text-1)]">通用离线英汉词典</span>
          <span
            className={`shrink-0 rounded-full border px-2 py-0.5 text-[9.5px] font-medium ${
              status.installed
                ? isLight
                  ? 'bg-emerald-100 border-emerald-300 text-emerald-700'
                  : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                : 'bg-[var(--g-surface-2)] border-[var(--g-border)] text-[var(--g-text-3)]'
            }`}
          >
            {status.installed ? `已安装 · ${status.entries.toLocaleString()} 词条` : '未安装'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            data-testid="general-dict-test-toggle"
            aria-expanded={testOpen}
            onClick={() => setTestOpen((prev) => !prev)}
            className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition cursor-pointer ${
              testOpen
                ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)]'
                : 'bg-[var(--g-surface-2)] border-[var(--g-border)] text-[var(--g-text-2)] hover:bg-[var(--g-surface-3)] hover:text-[var(--g-text-1)]'
            }`}
          >
            <Search className="h-3 w-3" />
            <span>🔍 离线秒查测试</span>
            {testOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>

          {status.installed ? (
            <button
              type="button"
              onClick={() => void uninstall()}
              disabled={busy}
              className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition cursor-pointer disabled:opacity-50 ${
                isLight
                  ? 'bg-slate-100 hover:bg-rose-50 text-rose-600 border-slate-300'
                  : 'bg-white/[0.06] hover:bg-rose-500/15 text-rose-400 border-white/10'
              }`}
            >
              <Trash2 className="h-3 w-3" />
              卸载
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void install()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg bg-[var(--accent)] hover:brightness-110 px-3 py-1.5 text-[11px] font-bold text-white transition cursor-pointer disabled:opacity-60 border border-[var(--accent-border)] shadow-sm"
              style={{ boxShadow: '0 6px 16px -6px var(--accent)' }}
              data-testid="general-dict-install"
            >
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
              {busy ? '安装中…' : '下载安装 (~63MB)'}
            </button>
          )}
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-[var(--g-text-2)]">
        收录 ECDICT（MIT 协议）高频英汉词条。安装后查询普通英文单词无需联网——
        CG 专业词库未命中时自动走该词典，查词页与划词翻译均生效。首次安装需下载完整词库并本地精简，之后不再消耗流量。
      </p>

      {/* 可折叠离线秒查测试沙盒 */}
      {testOpen && (
        <div
          className="mt-3 rounded-xl border p-3 space-y-2.5 transition-all"
          style={{
            background: 'var(--g-surface-2)',
            borderColor: 'var(--g-border)',
          }}
          data-testid="general-dict-test-sandbox"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] font-semibold text-[var(--g-text-1)] flex items-center gap-1.5">
              <Sparkles className="h-3 w-3 text-[var(--accent-text)]" />
              离线词典秒查沙盒
            </span>
            <div className="flex items-center gap-1 flex-wrap">
              {SAMPLE_WORDS.map((word) => (
                <button
                  key={word}
                  type="button"
                  onClick={() => void runQuickLookup(word)}
                  disabled={testBusy}
                  className="px-2 py-0.5 rounded-full text-[10px] font-mono border transition cursor-pointer bg-[var(--g-surface-1)] border-[var(--g-border)] text-[var(--g-text-2)] hover:border-[var(--accent-border)] hover:text-[var(--accent-text)] disabled:opacity-50"
                >
                  {word}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={testInput}
              onChange={(e) => setTestInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void runQuickLookup();
                }
              }}
              placeholder="输入英文词条试查（例如 shader / roughness）…"
              spellCheck={false}
              data-testid="general-dict-test-input"
              className="flex-1 min-w-0 rounded-lg border px-3 py-1.5 text-xs font-mono outline-none transition bg-[var(--g-surface-1)] border-[var(--g-border)] text-[var(--g-text-1)] focus:border-[var(--accent)]"
            />
            <button
              type="button"
              data-testid="general-dict-test-submit"
              onClick={() => void runQuickLookup()}
              disabled={testBusy || !testInput.trim()}
              className="shrink-0 flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold text-white bg-[var(--accent)] hover:brightness-110 transition cursor-pointer disabled:opacity-50"
            >
              {testBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />}
              <span>查询</span>
            </button>
          </div>

          {testResult && (
            <div
              data-testid="general-dict-test-result"
              className="rounded-lg border p-2.5 space-y-1.5 bg-[var(--g-surface-1)] border-[var(--g-border)]"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-bold font-mono text-[var(--g-text-1)]">
                  {testResult.query}
                </span>
                <div className="flex items-center gap-1.5">
                  <span
                    data-testid="general-dict-test-tier"
                    className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]"
                  >
                    {testResult.tier}
                  </span>
                  <span
                    data-testid="general-dict-test-latency"
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold border ${
                      isLight
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                        : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                    }`}
                  >
                    <Clock className="h-2.5 w-2.5" />
                    {testResult.latencyMs} ms
                  </span>
                </div>
              </div>
              <p className="text-xs leading-relaxed text-[var(--g-text-2)] whitespace-pre-wrap">
                {testResult.translation}
              </p>
            </div>
          )}

          {testError && (
            <div
              role="alert"
              className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                isLight ? 'border-rose-200 bg-rose-50 text-rose-600' : 'border-rose-400/30 bg-rose-500/10 text-rose-400'
              }`}
            >
              试查失败：{testError}
            </div>
          )}
        </div>
      )}

      {progress && (
        <div
          className="mt-2.5 flex items-center gap-2 rounded-lg border px-3 py-1.5 text-[11px] bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)]"
        >
          <Loader2 className="h-3 w-3 animate-spin" />
          <span className="font-mono">{progress}</span>
        </div>
      )}
      {error && (
        <div
          role="alert"
          className={`mt-2.5 rounded-lg border px-3 py-1.5 text-[11px] ${
            isLight ? 'border-rose-200 bg-rose-50 text-rose-600' : 'border-rose-400/30 bg-rose-500/10 text-rose-400'
          }`}
        >
          安装失败：{error}（可稍后重试，或检查代理设置）
        </div>
      )}
      {status.installed && status.installedAt && (
        <p className="mt-2.5 text-[10px] font-mono text-[var(--g-text-3)]">
          安装于 {status.installedAt} · 数据来源 github.com/skywind3000/ECDICT (MIT)
        </p>
      )}
    </div>
  );
};
