import React, { useState, useEffect, useRef } from "react";
import { X, Minus, Square, Command, Info, Pin, Sun, Moon, Monitor, Check } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "../services/tauri";
import { useAppTheme } from "../hooks/useAppTheme";
import { useAppAccent, ACCENT_PALETTES } from "../hooks/useAppAccent";
import { useOcrStatus } from "../hooks/useOcrStatus";
import { useSettingsStore } from "../stores/useSettingsStore";
import appIcon from "../assets/app_icon_v2.png";

type CycleThemeMode = "light" | "dark" | "system";

const THEME_CYCLE_ORDER: readonly CycleThemeMode[] = ["light", "dark", "system"];
const THEME_MODE_LABELS: Record<CycleThemeMode, string> = {
  light: "浅色主题",
  dark: "深色主题",
  system: "跟随系统",
};

interface TitleBarProps {
  onTriggerCapture?: () => void;
  hotkey?: string;
  onQuickSearch?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenAbout?: () => void;
  onRequestClose?: () => void;
  onOpenQuickWindow?: () => void;
  quickWindowHotkey?: string;
  isMaximized?: boolean;
  onToggleMaximize?: () => void;
  alwaysOnTop?: boolean;
  onToggleAlwaysOnTop?: () => void;
  ocrEngineSetting?: 'auto' | 'onnx' | 'winrt';
  onClickOcrStatus?: () => void;
}

const INTERACTIVE_DRAG_EXCLUDE =
  'button, input, textarea, a, select, [data-tauri-drag-region="false"]';

export const TitleBar: React.FC<TitleBarProps> = ({
  onQuickSearch,
  onOpenCommandPalette,
  onOpenAbout,
  onRequestClose,
  onOpenQuickWindow,
  quickWindowHotkey = "Alt+W",
  isMaximized: isMaximizedProp,
  onToggleMaximize,
  alwaysOnTop = false,
  onToggleAlwaysOnTop,
  ocrEngineSetting,
  onClickOcrStatus,
}) => {
  const [internalMaximized, setInternalMaximized] = useState(false);
  const isMaximized = isMaximizedProp !== undefined ? isMaximizedProp : internalMaximized;

  // 原生窗口拖拽处理（同步无延迟调用，双击让位给最大化/还原）
  const handleStartDrag = (e: React.MouseEvent) => {
    if (e.detail >= 2) return;
    // 仅在鼠标左键按下，并且未点击在交互控件上时触发拖拽
    if (e.button === 0 && !(e.target as HTMLElement).closest(INTERACTIVE_DRAG_EXCLUDE)) {
      if (isTauri()) {
        try {
          getCurrentWindow().startDragging();
        } catch (err) {
          console.warn('Window drag error:', err);
        }
      }
    }
  };

  // 监听并同步 Tauri 窗口最大化/还原状态
  useEffect(() => {
    if (!isTauri()) return;
    let unlistenResize: (() => void) | undefined;
    let disposed = false;

    const checkMaximized = async () => {
      try {
        const win = getCurrentWindow();
        const max = await win.isMaximized();
        if (!disposed) setInternalMaximized(max);
      } catch (err) {
        console.warn('Check maximized error:', err);
      }
    };

    checkMaximized();

    import('@tauri-apps/api/event').then(({ listen }) => {
      listen('tauri://resize', () => {
        checkMaximized();
      }).then((u) => {
        if (disposed) u(); else unlistenResize = u;
      });
    }).catch(() => {});

    return () => {
      disposed = true;
      if (unlistenResize) unlistenResize();
    };
  }, []);

  const handleMinimize = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isTauri()) {
      try {
        getCurrentWindow().minimize();
      } catch (err) {
        console.warn('Window minimize error:', err);
      }
    } else {
      console.log('[Browser Mode] Window minimize clicked');
    }
  };

  const handleMaximize = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onToggleMaximize) {
      onToggleMaximize();
      return;
    }
    if (isTauri()) {
      try {
        const win = getCurrentWindow();
        await win.toggleMaximize();
        const max = await win.isMaximized();
        setInternalMaximized(max);
      } catch (err) {
        console.warn('Window maximize error:', err);
      }
    } else {
      setInternalMaximized((prev) => !prev);
      console.log('[Browser Mode] Window maximize clicked');
    }
  };

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onRequestClose) {
      onRequestClose();
      return;
    }
    if (isTauri()) {
      try {
        getCurrentWindow().hide();
      } catch (err) {
        console.warn('Window close error:', err);
      }
    } else {
      console.log('[Browser Mode] Window close clicked');
    }
  };

  const handleHeaderDoubleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest(INTERACTIVE_DRAG_EXCLUDE)) return;
    void handleMaximize(e);
  };

  const { isLight, theme } = useAppTheme();
  const { accent, accentMeta, setAccent } = useAppAccent();
  const [accentPopoverOpen, setAccentPopoverOpen] = useState(false);
  const accentMenuRef = useRef<HTMLDivElement>(null);
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);
  const { status, detail } = useOcrStatus();

  const normalizedTheme: CycleThemeMode =
    theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system';
  const nextTheme: CycleThemeMode =
    THEME_CYCLE_ORDER[(THEME_CYCLE_ORDER.indexOf(normalizedTheme) + 1) % THEME_CYCLE_ORDER.length];

  const handleCycleTheme = (e: React.MouseEvent) => {
    e.stopPropagation();
    useSettingsStore.getState().setThemeMode(nextTheme);
  };

  useEffect(() => {
    if (!accentPopoverOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (!accentMenuRef.current?.contains(e.target as Node)) {
        setAccentPopoverOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAccentPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [accentPopoverOpen]);

  const ThemeIcon =
    normalizedTheme === 'light' ? Sun : normalizedTheme === 'dark' ? Moon : Monitor;

  const ocrDotColor =
    status === 'ready' ? 'var(--ok)' :
    status === 'warming' ? 'var(--warn)' :
    status === 'failed' ? 'var(--danger)' :
    'var(--g-text-3)';

  const isWinRtActive =
    status === 'ready' &&
    (ocrEngineSetting === 'winrt' ||
      (Boolean(detail) && detail.includes('WinRT') && detail.includes('ONNX 引擎待命')));

  const ocrStatusLabel =
    status === 'ready' ? (isWinRtActive ? 'WinRT 就绪' : 'ONNX 就绪') :
    status === 'warming' ? '预热中' :
    status === 'failed' ? 'OCR 异常' :
    'OCR 待机';

  const hasUtilityPill = Boolean(onToggleAlwaysOnTop || onOpenQuickWindow || onQuickSearch || onOpenCommandPalette || onOpenAbout);

  return (
    <header
      data-tauri-drag-region
      onMouseDown={handleStartDrag}
      onDoubleClick={handleHeaderDoubleClick}
      className="flex h-11 w-full shrink-0 items-center justify-between px-3 border-b select-none z-50 sticky top-0 cursor-default"
      style={{ borderColor: 'var(--g-hairline)' }}
    >
      {/* 左侧：品牌 Logo 与名称 + 唯一化 OCR 引擎状态胶囊 */}
      <div className="flex items-center gap-2.5" data-tauri-drag-region={false}>
        <button
          type="button"
          data-tauri-drag-region={false}
          onClick={onOpenAbout}
          className={`flex items-center gap-2 px-1.5 py-1 rounded-lg select-none transition cursor-pointer ${
            onOpenAbout
              ? (isLight ? 'hover:bg-black/5 active:bg-black/10' : 'hover:bg-white/10 active:bg-white/15')
              : 'pointer-events-none'
          }`}
          title={onOpenAbout ? "点击查看软件信息与架构" : undefined}
        >
          <img
            src={appIcon}
            className="h-7 w-7 object-contain select-none shrink-0 transition-transform group-hover:scale-105"
            alt="猫步翻译"
          />
          <span className={`text-[13.5px] font-bold tracking-tight ${isLight ? 'text-slate-800' : 'text-white/95'}`}>
            猫步翻译
          </span>
        </button>

        {/* 唯一化 OCR 引擎真实状态胶囊（可点击直达 OCR 模型设置） */}
        <button
          type="button"
          data-tauri-drag-region={false}
          onClick={onClickOcrStatus}
          className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border select-none transition ${
            onClickOcrStatus
              ? (isLight
                  ? 'cursor-pointer hover:bg-black/5 active:scale-95'
                  : 'cursor-pointer hover:bg-white/10 active:scale-95')
              : 'pointer-events-none'
          }`}
          style={{
            background: 'var(--g-surface)',
            borderColor: 'var(--g-hairline)',
          }}
          title={
            onClickOcrStatus
              ? `OCR 引擎：${detail || status || '未知'}（点击管理 OCR 模型）`
              : `OCR 引擎：${detail || status || '未知'}`
          }
          data-testid="titlebar-ocr-status"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full shrink-0 ${status === 'warming' ? 'ocr-dot-warming' : ''}`}
            style={{ background: ocrDotColor, boxShadow: `0 0 8px ${ocrDotColor}` }}
          />
          <span className={`text-[11px] font-medium tabular-nums ${isLight ? 'text-slate-600' : 'text-white/75'}`}>
            {ocrStatusLabel}
          </span>
        </button>
      </div>

      {/* 中间：原生窗口可拖拽区域 */}
      <div data-tauri-drag-region className="flex-1 h-full min-w-8" />

      {/* 右侧：统一轻磨砂功能胶囊（主题循环 + 强调色球 + 置顶 + 贴图 + ⌘K + 关于） + Windows 11 Fluent 窗口控制三件套 */}
      <div className="flex items-center gap-2" data-tauri-drag-region={false}>
        {hasUtilityPill && (
          <div
            className="flex items-center p-0.5 rounded-full border"
            style={{
              background: 'var(--g-surface)',
              borderColor: 'var(--g-hairline)',
              boxShadow: 'var(--g-inset-top)',
            }}
          >
            {/* 昼夜主题一键循环（light → dark → system） */}
            <button
              type="button"
              data-tauri-drag-region={false}
              data-testid="titlebar-theme-cycle-btn"
              data-theme-mode={normalizedTheme}
              onClick={handleCycleTheme}
              aria-label={`切换主题（当前：${THEME_MODE_LABELS[normalizedTheme]}）`}
              title={`当前主题：${THEME_MODE_LABELS[normalizedTheme]}（点击切换至${THEME_MODE_LABELS[nextTheme]}）`}
              className={`group flex items-center justify-center rounded-full px-2 py-1 text-[11px] font-medium transition-all duration-150 cursor-pointer active:scale-95 ${
                isLight
                  ? 'text-slate-600 hover:text-[var(--accent-text)] hover:bg-[var(--accent-soft)]'
                  : 'text-zinc-300 hover:text-[var(--accent-text)] hover:bg-[var(--accent-soft)]'
              }`}
            >
              <ThemeIcon
                className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 group-hover:scale-110"
                style={{ color: 'var(--accent-text)' }}
              />
            </button>

            {/* 6 色强调色极速切换圆点与气泡 */}
            <div ref={accentMenuRef} className="relative flex items-center" data-tauri-drag-region={false}>
              <button
                type="button"
                data-tauri-drag-region={false}
                data-testid="titlebar-accent-dot"
                data-accent={accent}
                aria-haspopup="menu"
                aria-expanded={accentPopoverOpen}
                aria-label={`切换强调色（当前：${accentMeta.label}）`}
                title={`强调色：${accentMeta.label}（点击切换 6 套主题色）`}
                onClick={(e) => {
                  e.stopPropagation();
                  setAccentPopoverOpen((prev) => !prev);
                }}
                className={`group flex items-center justify-center rounded-full px-1.5 py-1 transition-all duration-150 cursor-pointer active:scale-95 ${
                  accentPopoverOpen
                    ? 'bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]'
                    : isLight
                      ? 'hover:bg-black/5'
                      : 'hover:bg-white/10'
                }`}
              >
                <span
                  className="h-3 w-3 rounded-full shrink-0 transition-transform duration-150 group-hover:scale-110"
                  style={{
                    background: accentMeta.swatchGradient,
                    boxShadow: '0 0 0 1.5px var(--accent-border), 0 0 8px var(--accent-soft)',
                  }}
                />
              </button>

              {accentPopoverOpen && (
                <div
                  data-testid="titlebar-accent-popover"
                  data-tauri-drag-region={false}
                  role="menu"
                  aria-label="选择强调色"
                  onClick={(e) => e.stopPropagation()}
                  className="tooltip-pop absolute right-0 top-[calc(100%+8px)] z-[120] flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 backdrop-blur-xl"
                  style={{
                    background: 'var(--g-dock-bg)',
                    borderColor: 'var(--g-dock-border)',
                    boxShadow: 'var(--g-dock-shadow)',
                  }}
                >
                  {ACCENT_PALETTES.map((palette) => {
                    const isSelected = palette.id === accent;
                    return (
                      <button
                        key={palette.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        data-testid={`titlebar-accent-option-${palette.id}`}
                        data-active={isSelected ? 'true' : 'false'}
                        aria-label={`强调色：${palette.label}`}
                        title={`${palette.label} (${palette.subLabel})`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setAccent(palette.id);
                          setAccentPopoverOpen(false);
                        }}
                        className={`relative flex h-5 w-5 items-center justify-center rounded-full transition-transform duration-150 cursor-pointer hover:scale-115 active:scale-95 ${
                          isSelected ? 'ring-2 ring-offset-1 ring-[var(--accent-border)]' : 'opacity-85 hover:opacity-100'
                        }`}
                        style={{
                          background: palette.swatchGradient,
                          boxShadow: isSelected ? '0 0 10px var(--accent-soft)' : undefined,
                        }}
                      >
                        {isSelected && <Check className="h-2.5 w-2.5 text-white drop-shadow" strokeWidth={3} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className={`mx-0.5 h-3 w-px ${isLight ? 'bg-black/10' : 'bg-white/12'}`} aria-hidden />

            {/* 主窗口置顶一键开关 */}
            {onToggleAlwaysOnTop && (
              <button
                type="button"
                data-tauri-drag-region={false}
                onClick={onToggleAlwaysOnTop}
                aria-label={alwaysOnTop ? "取消窗口置顶" : "置顶主窗口"}
                aria-pressed={alwaysOnTop}
                data-active={alwaysOnTop ? "true" : "false"}
                title={alwaysOnTop ? "取消窗口置顶" : "置顶主窗口"}
                className={`group flex items-center justify-center rounded-full px-2 py-1 text-[11px] font-medium transition-all duration-150 cursor-pointer active:scale-95 ${
                  alwaysOnTop
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent-border)]'
                    : isLight
                      ? 'text-slate-600 hover:text-slate-900 hover:bg-black/5'
                      : 'text-zinc-300 hover:text-white hover:bg-white/10'
                }`}
              >
                <Pin
                  className={`h-3 w-3 shrink-0 transition-transform duration-150 ${
                    alwaysOnTop ? 'rotate-45 fill-current' : ''
                  }`}
                />
              </button>
            )}

            {/* 贴图 顶部快捷入口 */}
            {onOpenQuickWindow && (
              <button
                type="button"
                data-tauri-drag-region={false}
                onClick={onOpenQuickWindow}
                className={`group flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all duration-150 cursor-pointer active:scale-95 ${
                  isLight
                    ? 'text-slate-600 hover:text-slate-900 hover:bg-black/5'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10'
                }`}
                title={`打开/收起桌面贴图 (${quickWindowHotkey})`}
                aria-label="贴图"
              >
                <Pin
                  className="h-3 w-3 shrink-0 opacity-85 transition-opacity group-hover:opacity-100"
                  style={{ color: 'var(--accent-text)' }}
                />
                <span>贴图</span>
              </button>
            )}

            {/* ⌘K 快速查词入口 */}
            {onQuickSearch && (
              <button
                type="button"
                data-tauri-drag-region={false}
                onClick={onQuickSearch}
                className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all duration-150 cursor-pointer active:scale-95 ${
                  isLight
                    ? 'text-slate-600 hover:text-slate-900 hover:bg-black/5'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10'
                }`}
                title="快速查词（Spotlight）"
                aria-label="快速查词"
              >
                {isMac ? (
                  <>
                    <Command className="h-3 w-3" />
                    <span>K</span>
                  </>
                ) : (
                  <span className="font-mono text-[10.5px]">Ctrl+K</span>
                )}
              </button>
            )}

            {/* 全局命令面板入口（Ctrl+Shift+P / F2） */}
            {onOpenCommandPalette && (
              <button
                type="button"
                data-tauri-drag-region={false}
                data-testid="titlebar-command-palette-btn"
                onClick={onOpenCommandPalette}
                className={`group flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium transition-all duration-150 cursor-pointer active:scale-95 ${
                  isLight
                    ? 'text-slate-600 hover:text-slate-900 hover:bg-black/5'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10'
                }`}
                title="全局命令面板 (Ctrl+Shift+P / F2)"
                aria-label="全局命令面板"
              >
                <Command
                  className="h-3 w-3 shrink-0 opacity-85 transition-opacity group-hover:opacity-100"
                  style={{ color: 'var(--accent-text)' }}
                />
                <span className="hidden sm:inline">命令</span>
              </button>
            )}

            {/* 软件信息 / 关于 顶部快捷按钮 */}
            {onOpenAbout && (
              <button
                type="button"
                data-tauri-drag-region={false}
                onClick={onOpenAbout}
                className={`group flex items-center justify-center rounded-full px-2 py-1 text-[11px] font-medium transition-all duration-150 cursor-pointer active:scale-95 ${
                  isLight
                    ? 'text-slate-600 hover:text-slate-900 hover:bg-black/5'
                    : 'text-zinc-300 hover:text-white hover:bg-white/10'
                }`}
                title="查看软件信息、版本更新与技术架构"
                aria-label="软件信息"
              >
                <Info
                  className="h-3.5 w-3.5 shrink-0 opacity-85 transition-opacity group-hover:opacity-100"
                  style={{ color: 'var(--accent-text)' }}
                />
              </button>
            )}
          </div>
        )}

        {/* 微细分割线 */}
        <div className={`h-3.5 w-px ${isLight ? 'bg-black/10' : 'bg-white/10'}`} />

        {/* Windows 控制按钮三件套（最右侧） */}
        <div className="flex items-center gap-0.5" data-tauri-drag-region={false}>
          {/* 最小化 */}
          <button
            type="button"
            data-tauri-drag-region={false}
            onClick={handleMinimize}
            className={`inline-flex items-center justify-center h-7 w-9 rounded-[6px] transition-colors duration-150 cursor-default ${
              isLight
                ? 'text-slate-600 hover:bg-black/5 hover:text-slate-900 active:bg-black/10'
                : 'text-white/70 hover:bg-white/10 hover:text-white active:bg-white/15'
            }`}
            title="最小化"
            aria-label="最小化窗口"
          >
            <Minus className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>

          {/* 最大化 / 还原 */}
          <button
            type="button"
            data-tauri-drag-region={false}
            onClick={handleMaximize}
            className={`inline-flex items-center justify-center h-7 w-9 rounded-[6px] transition-colors duration-150 cursor-default ${
              isLight
                ? 'text-slate-600 hover:bg-black/5 hover:text-slate-900 active:bg-black/10'
                : 'text-white/70 hover:bg-white/10 hover:text-white active:bg-white/15'
            }`}
            title={isMaximized ? "向下还原" : "最大化"}
            aria-label={isMaximized ? "向下还原窗口" : "最大化窗口"}
          >
            {isMaximized ? (
              <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <path d="M5.5 3.5H12.5V10.5" strokeLinecap="round" strokeLinejoin="round" />
                <rect x="3.5" y="5.5" width="7" height="7" rx="0.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : (
              <Square className="h-3 w-3" strokeWidth={1.5} />
            )}
          </button>

          {/* 关闭 */}
          <button
            type="button"
            data-tauri-drag-region={false}
            onClick={handleClose}
            className={`inline-flex items-center justify-center h-7 w-9 rounded-[6px] transition-colors duration-150 cursor-default ${
              isLight ? 'text-slate-600' : 'text-white/70'
            } hover:bg-[#c42b1c] hover:text-white active:bg-[#b52618] active:text-white`}
            title="关闭"
            aria-label="关闭窗口"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>
        </div>
      </div>
    </header>
  );
};
