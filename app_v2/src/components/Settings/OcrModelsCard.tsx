import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Download,
  CheckCircle2,
  Trash2,
  Cpu,
  AlertTriangle,
  Zap,
  RefreshCw,
} from 'lucide-react';
import { listen } from '@tauri-apps/api/event';
import {
  cmdOfflineModelsStatus,
  cmdDownloadOfflineModel,
  cmdDeleteOfflineModel,
  cmdGetActiveOcrVersion,
  cmdSwitchOcrVersion,
  isTauri,
  type OfflineModelStatus,
} from '../../services/tauri';
import { useAppTheme } from '../../hooks/useAppTheme';
import { useSettingsStore } from '../../stores/useSettingsStore';
import { useSlidingIndicator } from '../../hooks/useSlidingIndicator';
import { SlidingHighlight } from '../Common/SlidingHighlight';

interface ProgressInfo {
  received: number;
  total: number;
  done?: boolean;
}

type OcrVersion = 'v6' | 'v6t' | 'v6m';

interface VersionTabConfig {
  id: OcrVersion;
  label: string;
  badge: string;
  badgeLight: string;
  badgeDark: string;
  desc: string;
  recommendNote: string;
}

const VERSION_CONFIGS: VersionTabConfig[] = [
  {
    id: 'v6',
    label: 'PP-OCRv6 Small',
    badge: '均衡 · 精度优先',
    badgeLight: 'bg-amber-50 text-amber-700 border-amber-300/90',
    badgeDark: 'bg-amber-500/15 text-amber-300 border-amber-400/35',
    desc: '精度优先 · 约 31MB；复杂界面仍可能漏字，必要时与 Tiny / 系统 OCR 局部互补',
    recommendNote: '精度优先',
  },
  {
    id: 'v6t',
    label: 'PP-OCRv6 Tiny',
    badge: '最快 · 6MB',
    badgeLight: 'bg-cyan-50 text-cyan-700 border-cyan-300/90',
    badgeDark: 'bg-cyan-500/15 text-cyan-300 border-cyan-400/35',
    desc: '速度优先 · 约 6MB；密排小字可能漏读，必要时由 Small / 系统 OCR 局部复查',
    recommendNote: '速度优先',
  },
  {
    id: 'v6m',
    label: 'PP-OCRv6 Medium',
    badge: '可选 · 密集文字',
    badgeLight: 'bg-violet-50 text-violet-700 border-violet-300/90',
    badgeDark: 'bg-violet-500/15 text-violet-300 border-violet-400/35',
    desc: '约 139MB；终端密集文字可能更准，但 CPU 速度明显慢，其他截图不一定优于 Small。仅建议按需启用。',
    recommendNote: '高精度试用',
  },
];

const getModelVersion = (m: OfflineModelStatus): OcrVersion | null => {
  if (
    m.version === 'v6' ||
    m.version === 'v6t' ||
    m.version === 'v6m'
  ) {
    return m.version;
  }
  // 后备匹配按长前缀优先，避免 Medium/Tiny 被归到 Small。
  if (m.id.includes('v6m') || m.fileName.includes('v6_medium')) return 'v6m';
  if (m.id.includes('v6t') || m.fileName.includes('v6_tiny')) return 'v6t';
  if (m.id.includes('v6') || m.fileName.includes('v6')) return 'v6';
  return null;
};

/**
 * Local OCR model manager: supports PP-OCRv6 Tiny / Small / Medium
 * multi-version switching, streaming progress download, Windows lock-safe deletion,
 * and hot reloading without client restart.
 */
export const OcrModelsCard: React.FC = () => {
  const { isLight } = useAppTheme();
  const setOcrDefaultModel = useSettingsStore((s) => s.setOcrDefaultModel);
  const ocrEngine = useSettingsStore((s) => s.settings.ocrEngine);
  const [models, setModels] = useState<OfflineModelStatus[]>([]);
  const [activeVersion, setActiveVersion] = useState<OcrVersion>('v6');
  const [selectedTab, setSelectedTab] = useState<OcrVersion>('v6');
  const [progress, setProgress] = useState<Record<string, ProgressInfo>>({});
  const [isBatchDownloading, setIsBatchDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initializedSelection = useRef(false);
  const refreshSequence = useRef(0);
  const localDownloads = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    try {
      const fetchedModels = await cmdOfflineModelsStatus();
      let activeVer: string = 'v6';
      try {
        const rawVer = await cmdGetActiveOcrVersion();
        if (typeof rawVer === 'string' && rawVer.trim().length > 0) {
          activeVer = rawVer.trim();
        }
      } catch {
        activeVer = 'v6';
      }

      if (sequence !== refreshSequence.current) return;
      setModels(fetchedModels || []);

      let cleanActive: OcrVersion = 'v6';
      const lower = activeVer.toLowerCase();
      // Longer variant names must be checked before plain v6.
      if (lower.includes('v6m')) cleanActive = 'v6m';
      else if (lower.includes('v6t')) cleanActive = 'v6t';
      else if (lower.includes('v6')) cleanActive = 'v6';
      else cleanActive = 'v6';
      if (!initializedSelection.current) {
        setSelectedTab(cleanActive);
        initializedSelection.current = true;
      }

      setActiveVersion(cleanActive);
    } catch (err) {
      if (sequence === refreshSequence.current) setError(`读取模型状态失败：${String(err)}`);
    }
  }, []);

  useEffect(() => {
    void refresh();
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    try {
      listen<{ modelId: string; received: number; total: number; done?: boolean }>(
        'model-download-progress',
        (event) => {
          const p = event.payload;
          if (!p?.modelId || disposed) return;
          if (!localDownloads.current.has(p.modelId)) {
            if (p.done) void refresh();
            return;
          }
          setProgress((prev) => ({
            ...prev,
            [p.modelId]: { received: p.received, total: p.total, done: p.done },
          }));
        }
      )
        .then((u) => {
          if (disposed) u();
          else unlisten = u;
        })
        .catch(() => {});
    } catch {
      // ignore
    }
    return () => {
      disposed = true;
      ++refreshSequence.current;
      if (unlisten) unlisten();
    };
  }, [refresh]);

  const downloadFile = async (id: string) => {
    localDownloads.current.add(id);
    setProgress((prev) => ({ ...prev, [id]: { received: 0, total: 0 } }));
    try {
      const installed = await cmdDownloadOfflineModel(id);
      if (!installed) throw new Error('模型正在下载，完成后会自动刷新');
    } finally {
      localDownloads.current.delete(id);
      setProgress((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleDownload = async (id: string) => {
    setError(null);
    try {
      await downloadFile(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      await refresh();
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      await cmdDeleteOfflineModel(id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message.slice(0, 120) : String(err));
    }
  };

  const handleSwitchVersion = async (version: OcrVersion) => {
    setError(null);
    try {
      const switched = await cmdSwitchOcrVersion(version);
      if (!switched) {
        setError(`PP-OCR${version.toUpperCase()} 模型未完整安装，请先下载该版本的检测与识别模型。`);
        await refresh();
        return;
      }
      setActiveVersion(version);
      setOcrDefaultModel(version);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message.slice(0, 120) : String(err));
    }
  };

  const handleDownloadAll = async (version: OcrVersion) => {
    const toDownload = models.filter(
      (m) => getModelVersion(m) === version && !m.installed && !progress[m.id]
    );
    if (toDownload.length === 0) return;
    setIsBatchDownloading(true);
    setError(null);
    try {
      for (const m of toDownload) {
        await downloadFile(m.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      await refresh();
      setIsBatchDownloading(false);
    }
  };

  const activeTabModels = models.filter((m) => getModelVersion(m) === selectedTab);
  const activeTabInstalledCount = activeTabModels.filter((m) => m.installed).length;
  const activeTabTotalCount = activeTabModels.length;
  const activeTabReadinessPct =
    activeTabTotalCount > 0 ? Math.round((activeTabInstalledCount / activeTabTotalCount) * 100) : 0;
  const isActiveTabFullyInstalled =
    activeTabTotalCount > 0 && activeTabInstalledCount === activeTabTotalCount;
  const isCurrentTabActive = isActiveTabFullyInstalled && activeVersion === selectedTab && ocrEngine !== 'winrt';
  const versionTabSlider = useSlidingIndicator<HTMLDivElement>(selectedTab, [models.length, activeVersion]);

  const currentTabConfig =
    VERSION_CONFIGS.find((c) => c.id === selectedTab) || VERSION_CONFIGS[0];
  const activeVersionConfig =
    VERSION_CONFIGS.find((c) => c.id === activeVersion) || VERSION_CONFIGS[0];

  return (
    <div
      className={`settings-glass-card p-4 sm:p-5 space-y-4 ${
        isLight ? 'text-slate-800' : 'text-zinc-100'
      }`}
      id="ocr-models-card-anchor"
      data-testid="ocr-models-card"
    >
      {/* ── Card Header ── */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className={`p-2 rounded-xl border ${
            isLight
              ? 'bg-violet-50 text-violet-600 border-violet-200/90'
              : 'bg-violet-500/15 text-violet-300 border-violet-400/30'
          }`}>
            <Cpu className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className={`font-bold text-xs ${isLight ? 'text-slate-800' : 'text-white'}`}>
                离线 OCR 引擎模型管理
              </span>
              <span
                className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded-full border ${
                  isLight ? activeVersionConfig.badgeLight : activeVersionConfig.badgeDark
                }`}
              >
                当前默认: {activeVersionConfig.label}
              </span>
            </div>
            <p className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
              基于 Rust 原生 ONNX Runtime 推理，纯离线零外网依赖，支持多版本热切换
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => { setError(null); void refresh(); }}
          className={`p-1.5 rounded-lg border transition cursor-pointer ${
            isLight
              ? 'text-slate-500 border-slate-200/80 bg-white/75 hover:bg-white hover:text-slate-800'
              : 'text-zinc-400 border-white/10 bg-white/[0.04] hover:bg-white/[0.1] hover:text-white'
          }`}
          title="刷新模型状态"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* ── Version Tabs (with Sliding Card Highlight) ── */}
      <div ref={versionTabSlider.containerRef} className="relative grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <SlidingHighlight
          rect={versionTabSlider.rect}
          isReady={versionTabSlider.isReady}
          variant="card"
          radiusClass="rounded-xl"
          testId="ocr-version-tab-slider"
        />
        {VERSION_CONFIGS.map((cfg) => {
          const tabModels = models.filter((m) => getModelVersion(m) === cfg.id);
          const installedCount = tabModels.filter((m) => m.installed).length;
          const isFullyInstalled = tabModels.length > 0 && installedCount === tabModels.length;
          const isSelected = selectedTab === cfg.id;
          const isThisActive = activeVersion === cfg.id;

          return (
            <button
              key={cfg.id}
              ref={versionTabSlider.registerItem(cfg.id)}
              type="button"
              onClick={() => {
                initializedSelection.current = true;
                setSelectedTab(cfg.id);
              }}
              className={`relative z-10 flex flex-col p-3 rounded-xl border text-left transition-colors duration-200 cursor-pointer overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isThisActive
                  ? isSelected && versionTabSlider.isReady
                    ? 'border-transparent bg-transparent'
                    : (isLight
                        ? 'border-emerald-500/80 bg-emerald-50/75 shadow-sm ring-2 ring-emerald-500/20'
                        : 'border-emerald-400/70 bg-emerald-500/12 shadow-sm ring-2 ring-emerald-500/20')
                  : isSelected
                  ? versionTabSlider.isReady
                    ? 'border-transparent bg-transparent'
                    : (isLight
                        ? 'border-violet-500 bg-violet-50/70 shadow-xs'
                        : 'border-violet-400/75 bg-violet-500/12 shadow-xs')
                  : (isLight
                      ? 'border-slate-200/90 hover:border-slate-300 bg-white/75 hover:bg-white'
                      : 'border-white/10 hover:border-white/20 bg-white/[0.035] hover:bg-white/[0.07]')
              }`}
            >
              <div className="flex items-center justify-between gap-1 w-full">
                <span
                  className={`text-xs font-bold ${
                    isThisActive
                      ? isLight ? 'text-emerald-700' : 'text-emerald-300'
                      : isSelected
                      ? isLight ? 'text-violet-700' : 'text-violet-300'
                      : isLight ? 'text-slate-800' : 'text-zinc-100'
                  }`}
                >
                  {cfg.label}
                </span>
                {isThisActive ? (
                  <span className={`text-[9.5px] font-bold px-1.5 py-0.5 rounded-full border flex items-center gap-1 shadow-2xs ${
                    isLight
                      ? 'bg-emerald-100 text-emerald-700 border-emerald-300'
                      : 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40'
                  }`}>
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    当前默认
                  </span>
                ) : isFullyInstalled ? (
                  <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${
                    isLight
                      ? 'bg-slate-100 text-slate-600 border-slate-200'
                      : 'bg-white/10 text-zinc-300 border-white/12'
                  }`}>
                    可设默认
                  </span>
                ) : (
                  <span className={`text-[9px] font-semibold px-1.5 py-0.5 rounded border ${
                    isLight
                      ? 'bg-amber-50 text-amber-700 border-amber-200'
                      : 'bg-amber-500/15 text-amber-300 border-amber-400/30'
                  }`}>
                    需下载
                  </span>
                )}
              </div>

              <div className="flex items-center justify-between gap-1 mt-2 w-full">
                <span className={`text-[10px] ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                  {cfg.recommendNote}
                </span>
                <span className={`text-[10.5px] font-mono font-semibold ${isLight ? 'text-slate-600' : 'text-zinc-300'}`}>
                  {tabModels.length > 0 ? `${installedCount}/${tabModels.length}` : '0/3'}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {/* ── Current Version Banner & Actions ── */}
      <div
        className={`rounded-xl p-3.5 border space-y-2.5 ${
          isLight
            ? 'bg-white/75 border-slate-200/90'
            : 'bg-white/[0.035] border-white/[0.09]'
        }`}
      >
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="space-y-0.5 flex-1 min-w-[200px]">
            <div className="flex items-center gap-2 flex-wrap">
              <span className={`text-xs font-bold ${isLight ? 'text-slate-800' : 'text-zinc-100'}`}>
                {currentTabConfig.label}
              </span>
              <span
                className={`text-[9.5px] px-2 py-0.5 rounded-full border font-semibold ${
                  isLight ? currentTabConfig.badgeLight : currentTabConfig.badgeDark
                }`}
              >
                {currentTabConfig.badge}
              </span>
            </div>
            <p className={`text-[11px] leading-relaxed ${isLight ? 'text-slate-600' : 'text-zinc-400'}`}>
              {currentTabConfig.desc}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {/* Switch Active Version Button */}
            {isActiveTabFullyInstalled && !isCurrentTabActive && (
              <button
                type="button"
                onClick={() => void handleSwitchVersion(selectedTab)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white transition cursor-pointer shadow-sm"
                title={`将 ${currentTabConfig.label} 设为当前 OCR 推理版本`}
              >
                <Zap className="h-3.5 w-3.5" />
                <span>设为默认并启用</span>
              </button>
            )}

            {isCurrentTabActive && (
              <span className={`flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1 rounded-xl border ${
                isLight
                  ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                  : 'text-emerald-300 bg-emerald-500/15 border-emerald-400/30'
              }`}>
                <CheckCircle2 className="h-3.5 w-3.5" />
                当前默认并使用
              </span>
            )}

            {/* Download Entire Set Button */}
            {!isActiveTabFullyInstalled && (
              <button
                type="button"
                disabled={isBatchDownloading || activeTabModels.length === 0}
                onClick={() => void handleDownloadAll(selectedTab)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[11px] font-semibold bg-violet-600 hover:bg-violet-500 text-white transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
                title="仅下载 det + rec + cls；下载完成后可手动设为默认"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{isBatchDownloading ? '下载中...' : '一键下载整套'}</span>
              </button>
            )}
          </div>
        </div>

        {/* 版本完整度细进度条 */}
        {activeTabTotalCount > 0 && (
          <div className="flex items-center gap-2.5 pt-0.5">
            <div
              className={`flex-1 h-1.5 rounded-full overflow-hidden ${
                isLight ? 'bg-slate-200/80' : 'bg-white/10'
              }`}
            >
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${activeTabReadinessPct}%`,
                  background: isActiveTabFullyInstalled
                    ? 'linear-gradient(90deg, #10b981, #34d399)'
                    : 'linear-gradient(90deg, #8b5cf6, #6366f1)',
                }}
              />
            </div>
            <span className={`text-[10px] font-mono font-semibold shrink-0 ${
              isActiveTabFullyInstalled
                ? isLight ? 'text-emerald-700' : 'text-emerald-300'
                : isLight ? 'text-slate-500' : 'text-zinc-400'
            }`}>
              就绪 {activeTabInstalledCount}/{activeTabTotalCount}
            </span>
          </div>
        )}
      </div>

      {/* ── Models List for Current Version ── */}
      <div className="space-y-2.5">
        {activeTabModels.map((m) => {
          const p = progress[m.id];
          const pct =
            p && p.total > 0
              ? Math.min(100, Math.round((p.received / p.total) * 100))
              : 0;

          return (
            <div
              key={m.id}
              className={`flex items-center justify-between gap-3 p-3 rounded-xl border transition-colors ${
                isLight
                  ? 'bg-white/75 border-slate-200/85 hover:border-slate-300'
                  : 'bg-white/[0.03] border-white/[0.08] hover:border-white/[0.15]'
              }`}
              data-testid={`ocr-model-${m.id}`}
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className={`text-xs font-semibold ${isLight ? 'text-slate-800' : 'text-zinc-100'}`}>
                    {m.name}
                  </span>
                  <span
                    className={`text-[10px] font-mono px-1.5 py-0.2 rounded border ${
                      isLight
                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                        : 'bg-white/[0.06] text-zinc-300 border-white/10'
                    }`}
                  >
                    {((m.installed ? m.sizeBytes : m.approxBytes) / 1_000_000).toFixed(1)} MB
                  </span>
                  {m.installed ? (
                    <span
                      className={`text-[10px] font-bold flex items-center gap-1 ${
                        isLight ? 'text-emerald-700' : 'text-emerald-400'
                      }`}
                      data-testid={`ocr-status-${m.id}`}
                    >
                      <CheckCircle2 className="h-3 w-3" /> 已安装
                    </span>
                  ) : (
                    <span
                      className={`text-[10px] font-medium ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}
                      data-testid={`ocr-status-${m.id}`}
                    >
                      未下载
                    </span>
                  )}
                </div>

                <div
                  className={`text-[10px] font-mono truncate mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}
                  title={m.fileName}
                >
                  {m.fileName}
                </div>

                {p && (
                  <div className="mt-2 space-y-1">
                    <div className="flex items-center justify-between text-[10px] font-mono">
                      <span className={isLight ? 'text-violet-700 font-semibold' : 'text-violet-300 font-semibold'}>
                        正在下载 {pct}%
                      </span>
                      {p.total > 0 && (
                        <span className={isLight ? 'text-slate-500' : 'text-zinc-400'}>
                          {(p.received / 1_000_000).toFixed(1)} / {(p.total / 1_000_000).toFixed(1)} MB
                        </span>
                      )}
                    </div>
                    <div
                      className={`h-2 rounded-full overflow-hidden border ${
                        isLight
                          ? 'bg-slate-200/80 border-slate-300/60'
                          : 'bg-white/10 border-white/10'
                      }`}
                    >
                      <div
                        className="h-full rounded-full transition-all duration-200 shadow-[0_0_8px_rgba(139,92,246,0.45)]"
                        data-testid={`ocr-progress-${m.id}`}
                        style={{
                          width: `${pct}%`,
                          background: 'linear-gradient(90deg, var(--accent, #8b5cf6), #6366f1, #a855f7)',
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {m.installed ? (
                <button
                  type="button"
                  onClick={() => {
                    void handleDelete(m.id);
                  }}
                  className={`p-1.5 rounded-lg border transition cursor-pointer ${
                    isLight
                      ? 'border-transparent hover:border-rose-200 hover:bg-rose-50 text-rose-600'
                      : 'border-transparent hover:border-rose-500/30 hover:bg-rose-500/15 text-rose-400'
                  }`}
                  title="删除已下载的模型文件"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    void handleDownload(m.id);
                  }}
                  disabled={!!p || isBatchDownloading}
                  data-testid={`ocr-download-${m.id}`}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[11px] font-semibold bg-violet-600 hover:bg-violet-500 text-white transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
                  title="从镜像下载（hf-mirror 优先）"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>{p ? `${pct}%` : '下载'}</span>
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* ── Error Banner ── */}
      {error && (
        <div
          className={`flex items-center gap-2 p-2.5 rounded-xl border text-[11px] ${
            isLight
              ? 'bg-rose-50 border-rose-200 text-rose-700'
              : 'bg-rose-500/12 border-rose-500/30 text-rose-300'
          }`}
          data-testid="ocr-models-error"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
    </div>
  );
};
