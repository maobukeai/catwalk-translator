import React, { useState } from 'react';
import {
  RotateCcw, CheckCircle2, Sparkles, Palette, Sun, Moon, Monitor, Check, Wand2,
} from 'lucide-react';
import { useSettingsStore } from '../../../stores/useSettingsStore';
import { useAppTheme } from '../../../hooks/useAppTheme';
import {
  useAppAccent,
  ACCENT_PALETTES,
  AURORA_INTENSITY_OPTIONS,
  type AccentPalette,
  type AuroraIntensity,
} from '../../../hooks/useAppAccent';
import { useSlidingIndicator } from '../../../hooks/useSlidingIndicator';
import { SlidingHighlight } from '../../Common/SlidingHighlight';
import { cmdResetWindowSize } from '../../../services/tauri';
import type {
  AppearanceSettings,
  ThemeMode,
  FontFamilyOption,
  FontSizeOption,
} from '../../../services/types';

const DEFAULT_APPEARANCE_FALLBACK: AppearanceSettings = {
  theme: 'system',
  enableBlur: true,
  blurAmount: 24,
  enableTransparency: true,
  windowOpacity: 85,
  fontFamily: 'system',
  fontSize: 'medium',
};

interface AestheticStylePreset {
  id: 'frost-day' | 'midnight-nebula' | 'forest-calm' | 'minimal-solid';
  name: string;
  spec: string;
  previewBg: string;
  swatchColor: string;
  appearance: Partial<AppearanceSettings>;
  accent: AccentPalette;
  auroraIntensity: AuroraIntensity;
}

export const APPEARANCE_STYLE_PRESETS: readonly AestheticStylePreset[] = [
  {
    id: 'frost-day',
    name: '冰透昼景',
    spec: '浅色 · 海洋蓝 · 24px · 85%',
    previewBg: 'linear-gradient(135deg, #e0f2fe 0%, #f8fafc 55%, #e0e7ff 100%)',
    swatchColor: '#0071e3',
    appearance: {
      theme: 'light',
      enableBlur: true,
      blurAmount: 24,
      enableTransparency: true,
      windowOpacity: 85,
    },
    accent: 'ocean',
    auroraIntensity: 'balanced',
  },
  {
    id: 'midnight-nebula',
    name: '极夜星云',
    spec: '深色 · 星云紫 · 28px · 82%',
    previewBg: 'linear-gradient(135deg, #1e1b4b 0%, #0f172a 55%, #3b0764 100%)',
    swatchColor: '#8b5cf6',
    appearance: {
      theme: 'dark',
      enableBlur: true,
      blurAmount: 28,
      enableTransparency: true,
      windowOpacity: 82,
    },
    accent: 'violet',
    auroraIntensity: 'vivid',
  },
  {
    id: 'forest-calm',
    name: '森系护眼',
    spec: '深色 · 翡翠绿 · 20px · 90%',
    previewBg: 'linear-gradient(135deg, #064e3b 0%, #0f172a 55%, #115e59 100%)',
    swatchColor: '#10b981',
    appearance: {
      theme: 'dark',
      enableBlur: true,
      blurAmount: 20,
      enableTransparency: true,
      windowOpacity: 90,
    },
    accent: 'emerald',
    auroraIntensity: 'subtle',
  },
  {
    id: 'minimal-solid',
    name: '极简纯色',
    spec: '钛晶灰 · 磨砂关 · 100%',
    previewBg: 'linear-gradient(135deg, #334155 0%, #475569 52%, #94a3b8 100%)',
    swatchColor: '#64748b',
    appearance: {
      enableBlur: false,
      enableTransparency: false,
      windowOpacity: 100,
    },
    accent: 'graphite',
    auroraIntensity: 'off',
  },
] as const;

/** 外观与个性化：视觉美学工作台（主题、强调色与极光、预设、磨砂玻璃、透明度、字体） */
export const AppearancePanel: React.FC = () => {
  const [geometryError, setGeometryError] = useState<string | null>(null);
  const { isLight } = useAppTheme();
  const {
    accent,
    auroraIntensity,
    auroraMultiplier,
    accentMeta,
    setAccent,
    setAuroraIntensity,
    setAccentPreference,
  } = useAppAccent();
  const {
    settings,
    setAppearance,
    setThemeMode,
    setEnableBlur,
    setBlurAmount,
    setEnableTransparency,
    setWindowOpacity,
    setFontFamilyOption,
    setFontSizeOption,
  } = useSettingsStore();

  const appearance = settings.appearance || DEFAULT_APPEARANCE_FALLBACK;
  const enableBlur = appearance.enableBlur ?? true;
  const blurAmount = appearance.blurAmount ?? 24;
  const enableTransparency = appearance.enableTransparency ?? true;
  const windowOpacity = appearance.windowOpacity ?? 85;
  const previewAlpha = enableTransparency
    ? Math.max(0.4, Math.min(1, windowOpacity / 100))
    : 1;
  const activeTheme =
    (appearance.theme as string) === 'fluent-dark' ? 'dark' : (appearance.theme || 'system');
  const activeAuroraMeta =
    AURORA_INTENSITY_OPTIONS.find((item) => item.id === auroraIntensity) ??
    AURORA_INTENSITY_OPTIONS[2];

  const themeSlider = useSlidingIndicator<HTMLDivElement>(activeTheme, [isLight, accent]);
  const auroraSlider = useSlidingIndicator<HTMLDivElement>(auroraIntensity, [isLight, accent]);
  const fontFamilySlider = useSlidingIndicator<HTMLDivElement>(
    appearance.fontFamily || 'system',
    [isLight, accent]
  );
  const fontSizeSlider = useSlidingIndicator<HTMLDivElement>(
    appearance.fontSize || 'medium',
    [isLight, accent]
  );

  const isPresetActive = (preset: AestheticStylePreset): boolean => {
    if (accent !== preset.accent || auroraIntensity !== preset.auroraIntensity) {
      return false;
    }
    if (preset.appearance.theme && activeTheme !== preset.appearance.theme) {
      return false;
    }
    if (
      preset.appearance.enableBlur !== undefined &&
      enableBlur !== preset.appearance.enableBlur
    ) {
      return false;
    }
    if (
      preset.appearance.blurAmount !== undefined &&
      blurAmount !== preset.appearance.blurAmount
    ) {
      return false;
    }
    if (
      preset.appearance.enableTransparency !== undefined &&
      enableTransparency !== preset.appearance.enableTransparency
    ) {
      return false;
    }
    if (
      preset.appearance.windowOpacity !== undefined &&
      windowOpacity !== preset.appearance.windowOpacity
    ) {
      return false;
    }
    return true;
  };

  const applyStylePreset = (preset: AestheticStylePreset) => {
    setAppearance(preset.appearance);
    setAccentPreference({
      accent: preset.accent,
      auroraIntensity: preset.auroraIntensity,
    });
  };

  return (
    <>
      <div className="space-y-4 animate-in fade-in duration-150">
        <div
          className={`settings-glass-card p-5 space-y-5 transition-colors ${
            isLight ? 'text-slate-800' : 'text-zinc-100'
          }`}
        >
          <div>
            <div
              className={`flex items-center space-x-2 text-sm font-bold ${
                isLight ? 'text-slate-800' : 'text-white'
              }`}
            >
              <Palette className="h-4 w-4" style={{ color: 'var(--accent-text)' }} />
              <span>外观与视觉美学工作台</span>
            </div>
            <p className={`mt-1 text-xs ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
              主题、强调色、极光、磨砂与全局字体设置
            </p>
          </div>

          {/* 1. Live Preview Card 实时效果预览（联动主题、强调色、极光、磨砂与透明度） */}
          <div
            className="lg-panel relative overflow-hidden rounded-xl p-3 space-y-2.5 transition-all"
            style={{ background: 'var(--g-surface-2)' }}
          >
            <div
              className={`flex flex-wrap items-center justify-between gap-1.5 border-b pb-2 relative z-10 ${
                isLight ? 'border-slate-200' : 'border-white/[0.08]'
              }`}
            >
              <div
                className={`flex items-center space-x-1.5 text-xs font-bold ${
                  isLight ? 'text-slate-800' : 'text-zinc-200'
                }`}
              >
                <Sparkles
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: 'var(--accent-text)' }}
                />
                <span>效果预览</span>
              </div>

              {/* 状态徽章 (紧凑高对比度) */}
              <div className="flex flex-wrap items-center gap-1 text-[10px] font-mono">
                <span
                  className={`px-2 py-0.5 rounded-full font-semibold border shadow-xs ${
                    isLight
                      ? 'bg-blue-100 text-blue-800 border-blue-300'
                      : 'bg-blue-500/20 text-blue-300 border-blue-400/30'
                  }`}
                >
                  主题:{' '}
                  {appearance.theme === 'dark' || appearance.theme === ('fluent-dark' as any)
                    ? '深色'
                    : appearance.theme === 'light'
                    ? '浅色'
                    : '跟随系统'}
                </span>
                <span
                  data-testid="appearance-accent-badge"
                  className="px-2 py-0.5 rounded-full font-semibold border shadow-xs inline-flex items-center gap-1"
                  style={{
                    background: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                    borderColor: 'var(--accent-border)',
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full shrink-0"
                    style={{ background: accentMeta.swatchGradient }}
                  />
                  强调色: {accentMeta.label}
                </span>
                <span
                  data-testid="appearance-aurora-badge"
                  className={`px-2 py-0.5 rounded-full font-semibold border shadow-xs ${
                    isLight
                      ? 'bg-indigo-100 text-indigo-800 border-indigo-300'
                      : 'bg-indigo-500/20 text-indigo-300 border-indigo-400/30'
                  }`}
                >
                  极光: {activeAuroraMeta.label}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full font-semibold border shadow-xs ${
                    isLight
                      ? 'bg-purple-100 text-purple-800 border-purple-300'
                      : 'bg-purple-500/20 text-purple-300 border-purple-400/30'
                  }`}
                >
                  字体:{' '}
                  {appearance.fontFamily === 'yahei'
                    ? '微软雅黑'
                    : appearance.fontFamily === 'segoe'
                    ? 'Segoe UI'
                    : appearance.fontFamily === 'inter'
                    ? 'Inter'
                    : appearance.fontFamily === 'mono'
                    ? 'JetBrains Mono'
                    : '系统默认'}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full font-semibold border shadow-xs ${
                    isLight
                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                      : 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30'
                  }`}
                >
                  字号:{' '}
                  {appearance.fontSize === 'small'
                    ? '13px'
                    : appearance.fontSize === 'medium'
                    ? '14px'
                    : appearance.fontSize === 'large'
                    ? '16px'
                    : '18px'}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full font-semibold border shadow-xs ${
                    isLight
                      ? 'bg-amber-100 text-amber-800 border-amber-300'
                      : 'bg-amber-500/20 text-amber-300 border-amber-400/30'
                  }`}
                >
                  磨砂: {enableBlur ? `${blurAmount}px` : '禁用'}
                </span>
                <span
                  data-testid="appearance-opacity-badge"
                  className={`px-2 py-0.5 rounded-full font-semibold border shadow-xs ${
                    isLight
                      ? 'bg-cyan-100 text-cyan-800 border-cyan-300'
                      : 'bg-cyan-500/20 text-cyan-300 border-cyan-400/30'
                  }`}
                >
                  透明度: {enableTransparency ? `${windowOpacity}%` : '实底'}
                </span>
              </div>
            </div>

            {/* 紧凑模拟舞台 */}
            <div className="relative rounded-lg overflow-hidden h-20 sm:h-22 min-h-0 flex items-center justify-center p-2 border border-slate-300/60 dark:border-white/10">
              {/* 底层：实时跟随当前强调色与极光强度的极光图谱 */}
              <div
                aria-hidden
                data-testid="appearance-preview-aurora"
                data-accent={accent}
                data-aurora-intensity={auroraIntensity}
                className="absolute inset-0 pointer-events-none overflow-hidden select-none transition-opacity duration-300"
                style={{
                  opacity: auroraIntensity === 'off' ? 0 : Math.min(1, Number((0.72 * auroraMultiplier).toFixed(2))),
                  filter: enableBlur ? `blur(${(blurAmount * 0.85).toFixed(1)}px)` : 'none',
                }}
              >
                <div
                  className="absolute inset-0 opacity-35"
                  style={{
                    backgroundImage: `radial-gradient(${isLight ? accentMeta.lightAccent : accentMeta.darkAccent} 1.4px, transparent 1.4px)`,
                    backgroundSize: '16px 16px',
                  }}
                />
                <div
                  className="absolute -top-8 -left-6 w-52 h-32 rounded-3xl opacity-85 transform -rotate-12 transition-all duration-300"
                  style={{
                    backgroundImage: accentMeta.previewBlob1,
                  }}
                />
                <div
                  className="absolute -bottom-8 -right-6 w-52 h-32 rounded-3xl opacity-80 transform rotate-12 transition-all duration-300"
                  style={{
                    backgroundImage: accentMeta.previewBlob2,
                  }}
                />
              </div>

              {/* 顶层：划词与对译磨砂玻璃悬浮卡片 (联动强调色徽章与按钮色调) */}
              <div
                data-testid="appearance-preview-card"
                data-accent={accent}
                data-aurora-intensity={auroraIntensity}
                className={`relative z-10 w-full max-w-xl overflow-hidden rounded-lg px-3 py-1.5 sm:py-2 border flex items-center justify-between gap-2.5 shadow-md ${
                  isLight
                    ? 'text-slate-900 border-white/80 shadow-slate-900/10'
                    : 'text-zinc-100 border-white/20 shadow-black/40'
                }`}
                style={{
                  backgroundColor: isLight
                    ? `rgba(255, 255, 255, ${previewAlpha.toFixed(2)})`
                    : `rgba(15, 18, 26, ${previewAlpha.toFixed(2)})`,
                  backdropFilter: enableBlur
                    ? `blur(${blurAmount}px) saturate(160%)`
                    : 'none',
                  WebkitBackdropFilter: enableBlur
                    ? `blur(${blurAmount}px) saturate(160%)`
                    : 'none',
                  fontFamily:
                    appearance.fontFamily === 'yahei'
                      ? '"Microsoft YaHei", sans-serif'
                      : appearance.fontFamily === 'segoe'
                      ? '"Segoe UI", sans-serif'
                      : appearance.fontFamily === 'inter'
                      ? '"Inter", sans-serif'
                      : appearance.fontFamily === 'mono'
                      ? '"JetBrains Mono", monospace'
                      : 'system-ui, sans-serif',
                }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-sm shrink-0">🐱</span>
                  <div className="min-w-0">
                    <div
                      className={`font-mono text-[11px] opacity-75 truncate leading-tight ${
                        isLight ? 'text-slate-700' : 'text-zinc-300'
                      }`}
                    >
                      Principled BSDF
                    </div>
                    <div
                      className={`font-bold tracking-tight truncate leading-snug ${
                        isLight ? 'text-slate-950' : 'text-white'
                      } ${
                        appearance.fontSize === 'small'
                          ? 'text-xs'
                          : appearance.fontSize === 'medium'
                          ? 'text-sm'
                          : appearance.fontSize === 'large'
                          ? 'text-base'
                          : 'text-base font-extrabold'
                      }`}
                    >
                      原理化 BSDF 材质节点
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <span
                    data-testid="appearance-preview-accent-pill"
                    className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded-full border shadow-xs whitespace-nowrap hidden sm:inline-flex items-center gap-1"
                    style={{
                      background: 'var(--accent-soft)',
                      color: 'var(--accent-text)',
                      borderColor: 'var(--accent-border)',
                    }}
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: accentMeta.swatchGradient }}
                    />
                    {accentMeta.label} · CG 词库
                  </span>
                  <span
                    data-testid="appearance-preview-accent-btn"
                    className="text-[10px] font-semibold px-2.5 py-1 rounded-md text-white shadow-xs whitespace-nowrap"
                    style={{
                      background: 'var(--accent)',
                    }}
                  >
                    复制译文
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* 2. 一键美学预设 (Style Presets) */}
          <div className={`space-y-2 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Wand2 className="h-3.5 w-3.5" style={{ color: 'var(--accent-text)' }} />
                <label className={`text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                  一键美学预设
                </label>
              </div>
              <span className={`text-[10px] ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                主题 · 强调色 · 磨砂 · 极光协同切换
              </span>
            </div>
            <div
              data-testid="appearance-style-presets"
              className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2"
            >
              {APPEARANCE_STYLE_PRESETS.map((preset) => {
                const active = isPresetActive(preset);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`style-preset-${preset.id}`}
                    data-active={active ? 'true' : 'false'}
                    aria-pressed={active}
                    onClick={() => applyStylePreset(preset)}
                    className={`group relative flex flex-col items-start p-2.5 rounded-xl border text-left transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      active
                        ? 'shadow-sm'
                        : isLight
                        ? 'bg-[var(--g-surface-2)] border-[var(--g-border-strong)] text-slate-800 hover:bg-[var(--g-surface-3)]'
                        : 'bg-[var(--g-surface)] border-[var(--g-border)] text-zinc-200 hover:bg-[var(--g-surface-2)]'
                    }`}
                    style={
                      active
                        ? {
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                          }
                        : undefined
                    }
                  >
                    <div className="flex items-center justify-between w-full gap-2">
                      <span
                        className="h-5 w-9 rounded-md border border-white/30 shadow-inner flex items-center justify-end pr-1"
                        style={{ background: preset.previewBg }}
                      >
                        <span
                          className="h-2.5 w-2.5 rounded-full ring-1 ring-white/70"
                          style={{ backgroundColor: preset.swatchColor }}
                        />
                      </span>
                      {active && (
                        <CheckCircle2
                          className="h-3.5 w-3.5 shrink-0"
                          style={{ color: 'var(--accent-text)' }}
                        />
                      )}
                    </div>
                    <div
                      className={`mt-2 text-xs font-bold ${
                        isLight ? 'text-slate-900' : 'text-white'
                      }`}
                    >
                      {preset.name}
                    </div>
                    <div
                      className={`text-[10px] mt-0.5 leading-tight ${
                        isLight ? 'text-slate-600' : 'text-zinc-400'
                      }`}
                    >
                      {preset.spec}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. 界面强调色与极光色板 (Accent Swatches) */}
          <div className={`space-y-2.5 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <div className="flex items-center justify-between">
              <label className={`text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                界面强调色与极光色板
              </label>
              <span
                className="text-[11px] font-semibold"
                style={{ color: 'var(--accent-text)' }}
              >
                当前：{accentMeta.label} ({accentMeta.subLabel})
              </span>
            </div>
            <div
              data-testid="appearance-accent-picker"
              className="grid grid-cols-3 lg:grid-cols-6 gap-2"
            >
              {ACCENT_PALETTES.map((item) => {
                const isSelected = accent === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`accent-swatch-${item.id}`}
                    data-active={isSelected ? 'true' : 'false'}
                    aria-pressed={isSelected}
                    aria-label={`强调色：${item.label}`}
                    onClick={() => setAccent(item.id)}
                    className={`group relative flex flex-col items-center justify-center py-2.5 px-2 rounded-xl border transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      isSelected
                        ? 'shadow-sm'
                        : isLight
                        ? 'bg-[var(--g-surface-2)] border-[var(--g-border-strong)] hover:bg-[var(--g-surface-3)]'
                        : 'bg-[var(--g-surface)] border-[var(--g-border)] hover:bg-[var(--g-surface-2)]'
                    }`}
                    style={
                      isSelected
                        ? {
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                          }
                        : undefined
                    }
                  >
                    {/* 液态玻璃色球 */}
                    <span
                      className="relative flex items-center justify-center h-8 w-8 rounded-full transition-transform duration-200 group-hover:scale-105"
                      style={{
                        background: item.swatchGradient,
                        boxShadow: isSelected
                          ? `0 0 0 2px ${isLight ? '#ffffff' : '#14161f'}, 0 0 0 4px ${isLight ? item.lightAccent : item.darkAccent}, inset 0 1.5px 2px rgba(255,255,255,0.65)`
                          : 'inset 0 1.5px 2px rgba(255,255,255,0.55), 0 3px 10px rgba(15,23,42,0.18)',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute top-0.5 left-1.5 h-2 w-4 rounded-full bg-white/45 blur-[0.5px]"
                      />
                      {isSelected && (
                        <Check
                          data-testid={`accent-swatch-check-${item.id}`}
                          className="relative z-10 h-4 w-4 text-white drop-shadow-xs"
                          strokeWidth={3}
                        />
                      )}
                    </span>
                    <span
                      className={`mt-2 text-[11px] font-bold leading-none ${
                        isSelected
                          ? isLight
                            ? 'text-slate-950'
                            : 'text-white'
                          : isLight
                          ? 'text-slate-700'
                          : 'text-zinc-300'
                      }`}
                    >
                      {item.label}
                    </span>
                    <span
                      className={`mt-0.5 text-[9px] font-mono leading-none ${
                        isLight ? 'text-slate-500' : 'text-zinc-400'
                      }`}
                    >
                      {item.subLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. 极光背景流光强度 (Aurora Intensity) */}
          <div className={`space-y-2 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <div className="flex items-center justify-between">
              <label className={`text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                极光背景流光强度
              </label>
              <span className={`text-[11px] ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                {enableBlur ? activeAuroraMeta.desc : '当前磨砂已关闭，开启磨砂后生效'}
              </span>
            </div>
            <div
              ref={auroraSlider.containerRef}
              data-testid="appearance-aurora-intensity"
              className={`relative flex items-center space-x-1.5 p-1.5 rounded-xl border ${
                isLight ? 'bg-slate-200/80 border-slate-300/80' : 'bg-zinc-950/80 border-white/[0.08]'
              }`}
            >
              <SlidingHighlight
                rect={auroraSlider.rect}
                isReady={auroraSlider.isReady}
                variant="solid"
                radiusClass="rounded-lg"
                testId="appearance-aurora-slider"
              />
              {AURORA_INTENSITY_OPTIONS.map((opt) => {
                const isSelected = auroraIntensity === opt.id;
                return (
                  <button
                    key={opt.id}
                    ref={auroraSlider.registerItem(opt.id)}
                    type="button"
                    data-testid={`aurora-intensity-${opt.id}`}
                    data-active={isSelected ? 'true' : 'false'}
                    aria-pressed={isSelected}
                    onClick={() => setAuroraIntensity(opt.id)}
                    className={`relative z-10 flex-1 py-1.5 px-1.5 sm:px-3 rounded-lg text-[11px] sm:text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      isSelected
                        ? auroraSlider.isReady
                          ? 'text-white font-bold'
                          : 'text-white shadow-sm font-bold'
                        : isLight
                        ? 'text-slate-600 hover:text-slate-900 hover:bg-slate-300/60'
                        : 'text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.06]'
                    }`}
                    style={
                      isSelected && !auroraSlider.isReady
                        ? { background: 'var(--accent)' }
                        : undefined
                    }
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 5. Theme Selector (3 Tiles with 2D Sliding Card Highlight) */}
          <div className={`space-y-2 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <label className={`block text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
              视觉主题模式
            </label>
            <div ref={themeSlider.containerRef} className="relative grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <SlidingHighlight
                rect={themeSlider.rect}
                isReady={themeSlider.isReady}
                variant="card"
                radiusClass="rounded-xl"
                testId="appearance-theme-slider"
              />
              {[
                { id: 'system', name: '跟随系统', sub: 'System', icon: Monitor, desc: '自动同步 OS 模式' },
                { id: 'light', name: '明亮浅色', sub: 'Light', icon: Sun, desc: '清爽通透苹果浅色' },
                { id: 'dark', name: '经典深色', sub: 'Dark', icon: Moon, desc: '高级深邃苹果暗黑' },
              ].map((item) => {
                const isSelected = activeTheme === item.id;
                const ItemIcon = item.icon;
                return (
                  <button
                    key={item.id}
                    ref={themeSlider.registerItem(item.id)}
                    type="button"
                    onClick={() => setThemeMode(item.id as ThemeMode)}
                    className={`relative z-10 flex flex-col items-start p-3.5 rounded-xl border text-left transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      isSelected
                        ? themeSlider.isReady
                          ? 'border-transparent bg-transparent'
                          : isLight
                          ? 'border-2 shadow-md'
                          : 'text-white shadow-md'
                        : isLight
                        ? 'bg-[var(--g-surface-2)] border-[var(--g-border-strong)] text-slate-800 hover:bg-[var(--g-surface-3)]'
                        : 'bg-[var(--g-surface)] border-[var(--g-border)] text-zinc-300 hover:bg-[var(--g-surface-2)] hover:border-zinc-700'
                    }`}
                    style={
                      isSelected && !themeSlider.isReady
                        ? {
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent)',
                          }
                        : undefined
                    }
                  >
                    <div className="flex items-center justify-between w-full">
                      <ItemIcon
                        className={`h-4 w-4 ${
                          isSelected ? '' : isLight ? 'text-slate-500' : 'text-zinc-400'
                        }`}
                        style={isSelected ? { color: 'var(--accent-text)' } : undefined}
                      />
                      {isSelected && (
                        <CheckCircle2
                          className="h-3.5 w-3.5"
                          style={{ color: 'var(--accent-text)' }}
                        />
                      )}
                    </div>
                    <div
                      className={`mt-2 text-xs font-bold ${
                        isLight
                          ? isSelected
                            ? 'text-slate-950 font-extrabold'
                            : 'text-slate-900'
                          : 'text-white'
                      }`}
                    >
                      {item.name}
                    </div>
                    <div
                      className={`text-[10px] mt-0.5 ${
                        isLight
                          ? isSelected
                            ? 'text-slate-700 font-semibold'
                            : 'text-slate-600 font-medium'
                          : 'text-zinc-400'
                      }`}
                    >
                      {item.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 6. Frosted Glass Blur Intensity & Window Transparency Control */}
          <div className={`space-y-3 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <div className="flex items-center justify-between">
              <div>
                <div className={`text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                  开启背景磨砂玻璃材质
                </div>
                <div className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-600 font-medium' : 'text-zinc-400'}`}>
                  开启或关闭主界面与面板的高斯模糊磨砂
                </div>
              </div>

              <label className="relative inline-flex items-center cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={enableBlur}
                  onChange={(e) => setEnableBlur(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-9 h-5 bg-zinc-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[var(--accent)]"></div>
              </label>
            </div>

            {enableBlur && (
              <div
                className={`lg-inset space-y-2 p-3.5 rounded-xl transition-colors ${
                  isLight ? 'text-slate-900' : 'text-zinc-300'
                }`}
              >
                <div className="flex justify-between text-xs">
                  <span className="font-semibold">磨砂模糊程度调节 (Frosted Glass Blur)</span>
                  <span className="font-mono font-bold" style={{ color: 'var(--accent-text)' }}>
                    {blurAmount}px (
                    {blurAmount === 0 ? '无模糊' : blurAmount > 30 ? '重度磨砂' : '标准磨砂'})
                  </span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="40"
                  value={blurAmount}
                  onChange={(e) => setBlurAmount(Number(e.target.value))}
                  className="w-full h-1.5 bg-zinc-300 dark:bg-zinc-800 rounded-lg appearance-none cursor-pointer accent-[var(--accent)]"
                />
                <div
                  className={`flex justify-between text-[10px] pt-0.5 ${
                    isLight ? 'text-slate-600 font-medium' : 'text-zinc-400'
                  }`}
                >
                  <span>0px (清晰透视)</span>
                  <span>24px (默认磨砂)</span>
                  <span>40px (重度模糊)</span>
                </div>
              </div>
            )}

            {/* 窗口透明背景与不透明度控制 */}
            <div className="flex items-center justify-between pt-2">
              <div>
                <div className={`text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                  开启窗口透明背景
                </div>
                <div className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-600 font-medium' : 'text-zinc-400'}`}>
                  关闭后切换为不透明实底，适合高对比阅读
                </div>
              </div>

              <label className="relative inline-flex items-center cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  aria-label="开启窗口透明背景"
                  data-testid="window-transparency-toggle"
                  checked={enableTransparency}
                  onChange={(e) => setEnableTransparency(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-9 h-5 bg-slate-300 dark:bg-zinc-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[var(--accent)]"></div>
              </label>
            </div>

            <div
              className={`lg-inset space-y-2 p-3.5 rounded-xl transition-all ${
                isLight ? 'text-slate-900' : 'text-zinc-300'
              } ${enableTransparency ? '' : 'opacity-55'}`}
            >
              <div className="flex justify-between text-xs">
                <span className="font-semibold">窗口背景不透明度 (Window Opacity)</span>
                <span className="font-mono font-bold" style={{ color: 'var(--accent-text)' }}>
                  {enableTransparency ? `${windowOpacity}%` : '实底 (100%)'}
                </span>
              </div>
              <input
                type="range"
                min="40"
                max="100"
                step="5"
                aria-label="窗口背景不透明度"
                data-testid="window-opacity-slider"
                disabled={!enableTransparency}
                value={windowOpacity}
                onChange={(e) => setWindowOpacity(Number(e.target.value))}
                className="w-full h-1.5 bg-zinc-300 dark:bg-zinc-800 rounded-lg appearance-none cursor-pointer disabled:cursor-not-allowed accent-[var(--accent)]"
              />
              <div
                className={`flex justify-between text-[10px] pt-0.5 ${
                  isLight ? 'text-slate-600 font-medium' : 'text-zinc-400'
                }`}
              >
                <span>40% (高透视)</span>
                <span>85% (默认推荐)</span>
                <span>100% (实底不透)</span>
              </div>
            </div>
          </div>

          {/* 7. Font Family Selector (2D Sliding Card Highlight) */}
          <div className={`space-y-2 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <label className={`block text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
              字体样式 (Font Family)
            </label>
            <div ref={fontFamilySlider.containerRef} className="relative grid grid-cols-2 lg:grid-cols-5 gap-2">
              <SlidingHighlight
                rect={fontFamilySlider.rect}
                isReady={fontFamilySlider.isReady}
                variant="card"
                radiusClass="rounded-xl"
                testId="appearance-font-slider"
              />
              {[
                {
                  id: 'system',
                  name: '系统默认',
                  sub: 'System UI',
                  fontStyle:
                    "'Segoe UI Variable Text', system-ui, -apple-system, Segoe UI, Roboto, 'Microsoft YaHei UI', 'PingFang SC', sans-serif",
                },
                {
                  id: 'yahei',
                  name: '微软雅黑',
                  sub: 'Microsoft YaHei',
                  fontStyle: "'Microsoft YaHei UI', 'Microsoft YaHei', '微软雅黑', 'PingFang SC', sans-serif",
                },
                {
                  id: 'segoe',
                  name: 'Segoe UI',
                  sub: 'Segoe UI',
                  fontStyle: "'Segoe UI Variable Text', 'Segoe UI', -apple-system, sans-serif",
                },
                {
                  id: 'inter',
                  name: 'Inter',
                  sub: '现代无衬线',
                  fontStyle: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
                },
                {
                  id: 'mono',
                  name: '等宽字体',
                  sub: 'JetBrains Mono',
                  fontStyle:
                    "'JetBrains Mono', 'Cascadia Code', 'Fira Code', ui-monospace, Consolas, Monaco, monospace",
                },
              ].map((f) => {
                const isSelected = appearance.fontFamily === f.id;
                return (
                  <button
                    key={f.id}
                    ref={fontFamilySlider.registerItem(f.id)}
                    type="button"
                    onClick={() => setFontFamilyOption(f.id as FontFamilyOption)}
                    className={`relative z-10 p-2.5 rounded-xl border text-center transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      isSelected
                        ? fontFamilySlider.isReady
                          ? 'border-transparent bg-transparent'
                          : isLight
                          ? 'border-2 shadow-md'
                          : 'text-white shadow-sm'
                        : isLight
                        ? 'bg-[var(--g-surface-2)] border-[var(--g-border-strong)] text-slate-800 hover:bg-[var(--g-surface-3)]'
                        : 'bg-[var(--g-surface)] border-[var(--g-border)] text-zinc-300 hover:bg-[var(--g-surface-2)] hover:border-zinc-700'
                    }`}
                    style={
                      isSelected && !fontFamilySlider.isReady
                        ? {
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent)',
                          }
                        : undefined
                    }
                  >
                    <div
                      className={`text-xs font-bold truncate ${
                        isLight
                          ? isSelected
                            ? 'text-slate-950 font-extrabold'
                            : 'text-slate-900'
                          : 'text-white'
                      }`}
                      style={{ fontFamily: f.fontStyle }}
                    >
                      {f.name}
                    </div>
                    <div
                      className={`text-[10px] mt-0.5 truncate ${
                        isLight
                          ? isSelected
                            ? 'text-slate-700 font-semibold'
                            : 'text-slate-600 font-medium'
                          : 'text-zinc-400'
                      }`}
                    >
                      {f.sub}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 8. Font Size Selector (Sliding Segmented Pill) */}
          <div className={`space-y-2 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <label className={`block text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
              字号大小 (Font Size)
            </label>
            <div
              ref={fontSizeSlider.containerRef}
              className={`relative flex items-center space-x-1.5 p-1.5 rounded-xl border ${
                isLight ? 'bg-slate-200/80 border-slate-300/80' : 'bg-zinc-950/80 border-white/[0.08]'
              }`}
            >
              <SlidingHighlight
                rect={fontSizeSlider.rect}
                isReady={fontSizeSlider.isReady}
                variant="solid"
                radiusClass="rounded-lg"
                testId="appearance-fontsize-slider"
              />
              {[
                { id: 'small', label: '小 (13px)' },
                { id: 'medium', label: '标准 (14px)' },
                { id: 'large', label: '大 (16px)' },
                { id: 'xlarge', label: '超大 (18px)' },
              ].map((s) => {
                const isSelected = appearance.fontSize === s.id;
                return (
                  <button
                    key={s.id}
                    ref={fontSizeSlider.registerItem(s.id)}
                    type="button"
                    onClick={() => setFontSizeOption(s.id as FontSizeOption)}
                    className={`relative z-10 flex-1 py-1.5 px-1.5 sm:px-3 rounded-lg text-[11px] sm:text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      isSelected
                        ? fontSizeSlider.isReady
                          ? 'text-white font-bold'
                          : 'text-white shadow-sm font-bold'
                        : isLight
                        ? 'text-slate-600 hover:text-slate-900 hover:bg-slate-300/60'
                        : 'text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.06]'
                    }`}
                    style={
                      isSelected && !fontSizeSlider.isReady
                        ? { background: 'var(--accent)' }
                        : undefined
                    }
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 9. Window Geometry & Sizing Controls */}
          <div className={`space-y-2 pt-3 border-t ${isLight ? 'border-slate-200' : 'border-white/10'}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <label className={`block text-xs font-bold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                  窗口尺寸恢复 (Window Geometry)
                </label>
                <p className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                  一键重置窗口为标准尺寸并屏幕居中
                </p>
              </div>
              <button
                type="button"
                onClick={async () => {
                  setGeometryError(null);
                  try {
                    await cmdResetWindowSize();
                  } catch (e) {
                    setGeometryError(`恢复窗口尺寸失败：${String(e)}`);
                  }
                }}
                className={`inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border shadow-xs transition-colors cursor-pointer shrink-0 ${
                  isLight
                    ? 'bg-white hover:bg-slate-50 border-slate-300 text-slate-700 active:bg-slate-100'
                    : 'bg-zinc-800 hover:bg-zinc-700 border-white/10 text-zinc-200 active:bg-zinc-600'
                }`}
                title="重置为主窗口标准尺寸 960 × 720 并居中"
              >
                <RotateCcw className="h-3.5 w-3.5" style={{ color: 'var(--accent-text)' }} />
                <span>恢复默认尺寸 (960×720)</span>
              </button>
            </div>
            {geometryError && (
              <p role="alert" className="text-xs text-rose-500">
                {geometryError}
              </p>
            )}
          </div>
        </div>
      </div>
    </>
  );
};
