import React, { useEffect, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  X,
  Download,
  CheckCircle2,
  Cpu,
  Zap,
  Search,
  BookOpen,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useAppTheme } from '../hooks/useAppTheme';
import { hasAnyCompleteModelSet } from './OcrModelGuideModal';
import {
  cmdOfflineModelsStatus,
  cmdDownloadOfflineModel,
  cmdSwitchOcrVersion,
} from '../services/tauri';

/** 新手引导步骤定义(内容与功能一一对应,避免营销话术) */
const STEPS: {
  icon: string;
  shortLabel: string;
  IconComp: React.ElementType;
  title: string;
  desc: string;
  hints: { kbd?: string; text: string }[];
}[] = [
  {
    icon: '⚡',
    shortLabel: '截图译文',
    IconComp: Zap,
    title: '截图划词翻译',
    desc: '按热键框选屏幕任意区域（软件界面 / 图片 / 视频字幕），识别后译文直接原位覆盖在原文上，背景与文字颜色自动匹配。',
    hints: [
      { kbd: 'F4', text: '开始框选(可在设置中改键)' },
      { kbd: 'B 键', text: '切换 4 档截图底板模式（原位覆盖 / 磨砂底板 / 暗色底板 / 纯净原图）' },
      { kbd: 'W', text: '区域监控:游戏数值/直播弹幕自动刷新翻译' },
    ],
  },
  {
    icon: '🔍',
    shortLabel: '即时查词',
    IconComp: Search,
    title: '即时查词与全局命令面板',
    desc: '除了截图,还有更快的查词与功能直达方式——选一种顺手的:',
    hints: [
      { kbd: 'Ctrl+Shift+P', text: '打开全局命令面板，快速搜索并直达任意功能与模式切换' },
      { kbd: 'Alt+Space', text: 'Spotlight 居中打字查词(词卡含音标/释义)' },
      { kbd: '划词 / Ctrl', text: '任意软件选中文字弹翻译，或按住 Ctrl 悬停屏幕查词' },
    ],
  },
  {
    icon: '📚',
    shortLabel: '词库字幕',
    IconComp: BookOpen,
    title: '专业词库 + 术语表 + 字幕保轴',
    desc: '内置 Blender / Substance / Unity / Unreal / Maya / Houdini 六大 CG 词库。自定义词条作为「术语强制表」，句子与批量字幕翻译均会严格遵循。',
    hints: [
      { kbd: '.srt 字幕', text: '批量翻译 .srt 视频字幕，严格保留原始时间轴零偏移导出' },
      { kbd: '设置', text: '专业词库 → 自定义专业词典（支持 CSV 批量导入导出）' },
    ],
  },
  {
    icon: '🛡️',
    shortLabel: '安全同步',
    IconComp: ShieldCheck,
    title: '数据安全与同步',
    desc: '所有配置(含引擎密钥、词库)本地存储,支持自动备份与 WebDAV 云同步(坚果云 / Nextcloud / Alist / 群晖等),多台设备术语一致。',
    hints: [
      { kbd: '设置', text: '备份与同步 → 一键套用 WebDAV 模板并测试保存' },
      { kbd: '脱敏导出', text: '随时打包 zip 迁移全部数据，或一键复制脱敏配置 JSON' },
    ],
  },
];

/**
 * 首次使用引导:四步走完核心功能,首次启动自动展示一次
 * (localStorage: catwalk_onboarding_v1),之后可从 设置→优先级→系统 手动重看。
 */
export const OnboardingModal: React.FC<{ isOpen: boolean; onClose: () => void }> = ({
  isOpen,
  onClose,
}) => {
  const [step, setStep] = useState(0);
  const { isLight } = useAppTheme();
  const [ocrStatus, setOcrStatus] = useState<{ installed: boolean; downloading: boolean; progress: number }>({
    installed: true,
    downloading: false,
    progress: 0,
  });

  useEffect(() => {
    if (!isOpen) return;
    cmdOfflineModelsStatus()
      .then((models) => {
        if (models && models.length > 0) {
          setOcrStatus((s) => ({ ...s, installed: hasAnyCompleteModelSet(models) }));
        }
      })
      .catch(() => {});
  }, [isOpen]);

  const handleQuickDownloadOcr = async () => {
    setOcrStatus((s) => ({ ...s, downloading: true, progress: 15 }));
    try {
      await cmdDownloadOfflineModel('ppocrv6t-det');
      setOcrStatus((s) => ({ ...s, progress: 45 }));
      await cmdDownloadOfflineModel('ppocrv6t-rec');
      setOcrStatus((s) => ({ ...s, progress: 85 }));
      await cmdDownloadOfflineModel('ppocrv6t-cls');
      if (!(await cmdSwitchOcrVersion('v6t'))) {
        throw new Error('PP-OCRv6 Tiny 模型未完整安装');
      }
      setOcrStatus((s) => ({ ...s, progress: 100, installed: true, downloading: false }));
    } catch {
      setOcrStatus((s) => ({ ...s, downloading: false }));
    }
  };

  useEffect(() => {
    if (isOpen) setStep(0);
  }, [isOpen]);

  // 键盘:→/Enter 下一步,← 上一步,Esc 关闭
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight' || e.key === 'Enter') {
        setStep((s) => (s < STEPS.length - 1 ? s + 1 : s));
        if (step === STEPS.length - 1 && (e.key === 'Enter' || e.key === 'ArrowRight')) onClose();
      } else if (e.key === 'ArrowLeft') setStep((s) => Math.max(0, s - 1));
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, step, onClose]);

  if (!isOpen) return null;

  const current = STEPS[step];
  const StepIcon = current.IconComp;
  const isLast = step === STEPS.length - 1;

  return (
    <div
      className="vision-modal-backdrop fixed inset-0 z-[400] flex items-center justify-center animate-in fade-in duration-150"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`vision-modal-shell vision-modal-enter w-full max-w-lg mx-4 rounded-[26px] overflow-hidden ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
        role="dialog"
        aria-modal="true"
      >
        {/* 头部 */}
        <div className="flex items-center justify-between px-5 pt-4 pb-3 border-b border-[var(--g-hairline)]">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-text)]">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <span className="text-sm font-bold text-[var(--g-text-1)]">
              欢迎使用猫步翻译
            </span>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]">
              {step + 1} / {STEPS.length}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className={`p-1.5 rounded-full transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? 'hover:bg-slate-200/70 text-slate-400 hover:text-slate-700'
                : 'hover:bg-white/10 text-zinc-400 hover:text-zinc-100'
            }`}
            title="跳过引导"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 步骤内容：方案 C Mac Sheet 居中图标 + 居中标题 */}
        <div className="px-6 py-5 min-h-[255px]">
          <div className="flex flex-col items-center text-center">
            <div className="mb-3 h-12 w-12 rounded-2xl bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] flex items-center justify-center shadow-inner">
              <StepIcon className="h-5 w-5" />
            </div>
            <h2 className="text-lg font-bold text-[var(--g-text-1)]">
              {current.title}
            </h2>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--g-text-2)] max-w-md">
              {current.desc}
            </p>
          </div>

          <div
            className={`mt-4 rounded-2xl border p-3 space-y-2 ${
              isLight
                ? 'bg-white/65 border-slate-200/75'
                : 'bg-white/[0.04] border-white/[0.08]'
            }`}
          >
            {current.hints.map((h, i) => (
              <div
                key={i}
                className="flex items-center gap-2.5 text-xs text-[var(--g-text-2)]"
              >
                {h.kbd && (
                  <kbd
                    className={`shrink-0 min-w-[68px] text-center px-2 py-1 rounded-lg font-mono text-[10px] font-semibold shadow-2xs border ${
                      isLight
                        ? 'bg-white border-slate-200 text-slate-700'
                        : 'bg-white/[0.07] border-white/10 text-zinc-200'
                    }`}
                  >
                    {h.kbd}
                  </kbd>
                )}
                <span>{h.text}</span>
              </div>
            ))}
          </div>

          {step === 0 && !ocrStatus.installed && (
            <div
              className={`mt-3.5 p-3 rounded-2xl border flex items-center justify-between gap-3 animate-in fade-in duration-200 ${
                isLight
                  ? 'bg-violet-50/85 border-violet-200/80 text-slate-800'
                  : 'bg-violet-950/25 border-violet-500/30 text-zinc-200'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-1.5 rounded-xl bg-violet-600/15 text-violet-500 shrink-0">
                  <Cpu className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold">
                    {ocrStatus.downloading ? `正在准备 PP-OCRv6 Tiny 离线引擎 (${ocrStatus.progress}%)` : '离线 OCR 引擎推荐就绪'}
                  </p>
                  <p className="text-[11px] opacity-75 truncate">
                    无需外网 · 极速毫秒级响应 (~16MB)
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={ocrStatus.downloading}
                onClick={handleQuickDownloadOcr}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-violet-600 hover:bg-violet-500 text-white shadow-sm shrink-0 transition cursor-pointer disabled:opacity-60"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{ocrStatus.downloading ? `${ocrStatus.progress}%` : '一键就绪'}</span>
              </button>
            </div>
          )}
          {step === 0 && ocrStatus.installed && (
            <div
              className={`mt-3 px-3.5 py-2 rounded-xl border flex items-center gap-2 text-xs font-medium animate-in fade-in duration-200 ${
                isLight
                  ? 'bg-emerald-50/85 border-emerald-200 text-emerald-700'
                  : 'bg-emerald-950/20 border-emerald-500/30 text-emerald-400'
              }`}
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>离线 OCR 原生引擎已就绪，随时可按 F4 极速截图翻译</span>
            </div>
          )}
        </div>

        {/* 底部：可点击跳转胶囊指示器 + 全圆角胶囊按钮组 */}
        <div
          className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-5 py-3.5 border-t border-[var(--g-hairline)] ${
            isLight ? 'bg-white/55' : 'bg-white/[0.025]'
          }`}
        >
          <div className="flex items-center gap-1.5 flex-wrap" role="tablist" aria-label="引导步骤">
            {STEPS.map((s, i) => {
              const active = i === step;
              const visited = i < step;
              return (
                <button
                  key={i}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-current={active ? 'step' : undefined}
                  aria-label={`第 ${i + 1} 步：${s.title}`}
                  data-testid={`onboarding-step-pill-${i}`}
                  onClick={() => setStep(i)}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold border transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                    active
                      ? 'bg-gradient-to-r from-[var(--accent)] to-indigo-600 text-white border-transparent shadow-xs'
                      : visited
                        ? isLight
                          ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)] hover:brightness-95'
                          : 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)] hover:brightness-110'
                        : isLight
                          ? 'bg-white/80 border-slate-200 text-slate-600 hover:border-slate-300 hover:text-slate-900'
                          : 'bg-white/[0.05] border-white/10 text-zinc-400 hover:bg-white/[0.1] hover:text-zinc-100'
                  }`}
                >
                  <span className="font-mono text-[10px]">{i + 1}</span>
                  {active && <span>{s.shortLabel}</span>}
                </button>
              );
            })}
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className={`px-3.5 py-1.5 rounded-full text-xs font-medium transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isLight
                  ? 'text-slate-500 hover:text-slate-800 hover:bg-slate-200/60'
                  : 'text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.08]'
              }`}
            >
              跳过
            </button>
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((s) => s - 1)}
                className={`flex items-center gap-1 px-3.5 py-1.5 rounded-full text-xs font-medium border transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? 'bg-white/85 border-slate-200 text-slate-700 hover:bg-white'
                    : 'bg-white/[0.06] border-white/12 text-zinc-200 hover:bg-white/[0.12]'
                }`}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一步
              </button>
            )}
            <button
              type="button"
              onClick={() => (isLast ? onClose() : setStep((s) => s + 1))}
              className="flex items-center gap-1 px-4.5 py-1.5 rounded-full text-xs font-semibold bg-gradient-to-r from-[var(--accent)] to-indigo-600 hover:brightness-110 text-white shadow-sm shadow-sky-500/20 transition cursor-pointer active:scale-97 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
            >
              {isLast ? '开始使用' : '下一步'}
              {!isLast && <ChevronRight className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
