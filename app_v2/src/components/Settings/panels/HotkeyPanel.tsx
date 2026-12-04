import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, Zap, Sparkles, Keyboard } from 'lucide-react';
import { useSettingsStore } from '../../../stores/useSettingsStore';
import { useAppTheme } from '../../../hooks/useAppTheme';
import { cmdOpenQuickWindow } from '../../../services/tauri';
import { normalizeHotkeyForCompare, recordedKey } from '../../../services/hotkeys';
import { buildCaptureEngineChoices, findEngineOption } from '../../../services/engineOptions';
import { LlmProviderConfigCard } from './LlmProviderConfigCard';
import { GlassSelect } from '../../Common/GlassSelect';
import { useSlidingIndicator } from '../../../hooks/useSlidingIndicator';
import { SlidingHighlight } from '../../Common/SlidingHighlight';

type HotkeyTarget = 'capture' | 'spotlight' | 'clipboard' | 'toggleWindow' | 'quickWindow';

const DEFAULT_HOTKEYS: Record<HotkeyTarget, string> = {
  capture: 'F4',
  spotlight: 'Alt+Space',
  clipboard: 'Ctrl+Shift+C',
  toggleWindow: 'Alt+Q',
  quickWindow: 'Alt+W',
};

const BUILTIN_SHORTCUTS = [
  { keys: 'Ctrl+Shift+P', label: '全局命令面板' },
  { keys: 'Ctrl+K', label: 'Spotlight 查词' },
  { keys: 'Alt+1~5', label: '页签切换' },
  { keys: 'B', label: '截图 4 模底板' },
  { keys: '?', label: '速查表' },
] as const;

interface HotkeyPanelProps {
  onStartCapture?: () => void;
  onTriggerSpotlight?: () => void;
  onTriggerClipboard?: () => void;
  onToggleWindow?: () => void;
  onTriggerQuickWindow?: () => void;
}

/** 快捷键与 AI 模型：五个全局热键录制(含冲突检测与单键恢复默认)、拟物机械键帽、LLM 多模型池与连接测试 */
export const HotkeyPanel: React.FC<HotkeyPanelProps> = ({
  onStartCapture,
  onTriggerSpotlight,
  onTriggerClipboard,
  onToggleWindow,
  onTriggerQuickWindow,
}) => {
  const { isLight } = useAppTheme();
  const {
    settings,
    setHotkey,
    setSpotlightHotkey,
    setClipboardHotkey,
    setToggleWindowHotkey,
    setQuickWindowHotkey,
    setCaptureHotkeyEnabled,
    setSpotlightHotkeyEnabled,
    setClipboardHotkeyEnabled,
    setToggleWindowHotkeyEnabled,
    setQuickWindowHotkeyEnabled,
    setCaptureEngine,
    setCaptureReleaseAction,
    setClipboardWatchEnabled,
    setWatchIntervalMs,
    setSelectionLookupEnabled,
    setHoverLookupEnabled,
    setHoverLookupModifier,
  } = useSettingsStore();

  const [recordingTarget, setRecordingTarget] = useState<HotkeyTarget | null>(null);

  // 快捷键冲突提示（录制到与其他功能重复的组合时显示，4 秒后自动消失）
  const [hotkeyConflictNotice, setHotkeyConflictNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!hotkeyConflictNotice) return;
    const timer = setTimeout(() => setHotkeyConflictNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [hotkeyConflictNotice]);

  const applyHotkeyWithConflictCheck = (target: HotkeyTarget, combo: string): boolean => {
    const normalizedCombo = normalizeHotkeyForCompare(combo);
    const conflict = (
      [
        { target: 'capture', label: '全局划词选区', value: settings.hotkey || DEFAULT_HOTKEYS.capture },
        { target: 'spotlight', label: 'Spotlight 查词', value: settings.spotlightHotkey || DEFAULT_HOTKEYS.spotlight },
        { target: 'clipboard', label: '剪贴板静默翻译', value: settings.clipboardHotkey || DEFAULT_HOTKEYS.clipboard },
        { target: 'toggleWindow', label: '唤醒/隐藏主程序', value: settings.toggleWindowHotkey || DEFAULT_HOTKEYS.toggleWindow },
        { target: 'quickWindow', label: '桌面贴图悬浮窗', value: settings.quickWindowHotkey || DEFAULT_HOTKEYS.quickWindow },
      ] as { target: HotkeyTarget; label: string; value: string }[]
    ).find(
      (o) => o.target !== target && normalizeHotkeyForCompare(o.value) === normalizedCombo
    );
    if (conflict) {
      setHotkeyConflictNotice(`⚠️ 「${combo}」已绑定于「${conflict.label}」（${conflict.value}），请换一组组合`);
      return false;
    }
    setHotkeyConflictNotice(null);

    if (target === 'capture') setHotkey(combo);
    else if (target === 'spotlight') setSpotlightHotkey(combo);
    else if (target === 'clipboard') setClipboardHotkey(combo);
    else if (target === 'toggleWindow') setToggleWindowHotkey(combo);
    else if (target === 'quickWindow') setQuickWindowHotkey(combo);
    return true;
  };

  useEffect(() => {
    if (!recordingTarget) return;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        setRecordingTarget(null);
        return;
      }

      if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) {
        return;
      }

      const keys: string[] = [];
      if (e.ctrlKey) keys.push('Ctrl');
      if (e.altKey) keys.push('Alt');
      if (e.shiftKey) keys.push('Shift');
      if (e.metaKey) keys.push('Win');

      const mainKey = recordedKey(e);

      if (mainKey && !['CONTROL', 'ALT', 'SHIFT', 'META'].includes(mainKey)) {
        if (!keys.includes(mainKey)) {
          keys.push(mainKey);
        }
      }

      if (keys.length > 0) {
        const combo = keys.join('+');
        applyHotkeyWithConflictCheck(recordingTarget, combo);
        setRecordingTarget(null);
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown, true);
    };
  }, [recordingTarget, setHotkey, setSpotlightHotkey, setClipboardHotkey, setToggleWindowHotkey, setQuickWindowHotkey, settings.hotkey, settings.spotlightHotkey, settings.clipboardHotkey, settings.toggleWindowHotkey, settings.quickWindowHotkey]);

  const releaseSlider = useSlidingIndicator<HTMLDivElement>(settings.captureReleaseAction ?? 'auto');

  const getKeycapClass = (accent: 'blue' | 'purple' | 'emerald' | 'amber' | 'indigo', isRecording: boolean, enabled: boolean) => {
    const accentStyles = {
      blue: {
        rec: 'bg-blue-600/20 text-blue-700 dark:text-blue-200 border-blue-500 border-b-blue-600 animate-pulse ring-2 ring-blue-500/25',
        light: 'bg-gradient-to-b from-white via-slate-50 to-slate-100 text-blue-700 border-slate-300 border-b-slate-400/90 hover:border-blue-400 hover:border-b-blue-500 shadow-[0_2px_0_rgba(148,163,184,0.45),inset_0_1px_0_rgba(255,255,255,0.95)]',
        dark: 'bg-gradient-to-b from-zinc-800 via-zinc-900 to-zinc-950 text-sky-300 border-white/15 border-b-black/90 hover:border-sky-400/60 shadow-[0_2px_0_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.14)]',
      },
      purple: {
        rec: 'bg-purple-600/20 text-purple-700 dark:text-purple-200 border-purple-500 border-b-purple-600 animate-pulse ring-2 ring-purple-500/25',
        light: 'bg-gradient-to-b from-white via-slate-50 to-slate-100 text-purple-700 border-slate-300 border-b-slate-400/90 hover:border-purple-400 hover:border-b-purple-500 shadow-[0_2px_0_rgba(148,163,184,0.45),inset_0_1px_0_rgba(255,255,255,0.95)]',
        dark: 'bg-gradient-to-b from-zinc-800 via-zinc-900 to-zinc-950 text-purple-300 border-white/15 border-b-black/90 hover:border-purple-400/60 shadow-[0_2px_0_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.14)]',
      },
      emerald: {
        rec: 'bg-emerald-600/20 text-emerald-700 dark:text-emerald-200 border-emerald-500 border-b-emerald-600 animate-pulse ring-2 ring-emerald-500/25',
        light: 'bg-gradient-to-b from-white via-slate-50 to-slate-100 text-emerald-700 border-slate-300 border-b-slate-400/90 hover:border-emerald-400 hover:border-b-emerald-500 shadow-[0_2px_0_rgba(148,163,184,0.45),inset_0_1px_0_rgba(255,255,255,0.95)]',
        dark: 'bg-gradient-to-b from-zinc-800 via-zinc-900 to-zinc-950 text-emerald-300 border-white/15 border-b-black/90 hover:border-emerald-400/60 shadow-[0_2px_0_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.14)]',
      },
      amber: {
        rec: 'bg-amber-600/20 text-amber-700 dark:text-amber-200 border-amber-500 border-b-amber-600 animate-pulse ring-2 ring-amber-500/25',
        light: 'bg-gradient-to-b from-white via-slate-50 to-slate-100 text-amber-700 border-slate-300 border-b-slate-400/90 hover:border-amber-400 hover:border-b-amber-500 shadow-[0_2px_0_rgba(148,163,184,0.45),inset_0_1px_0_rgba(255,255,255,0.95)]',
        dark: 'bg-gradient-to-b from-zinc-800 via-zinc-900 to-zinc-950 text-amber-300 border-white/15 border-b-black/90 hover:border-amber-400/60 shadow-[0_2px_0_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.14)]',
      },
      indigo: {
        rec: 'bg-indigo-600/20 text-indigo-700 dark:text-indigo-200 border-indigo-500 border-b-indigo-600 animate-pulse ring-2 ring-indigo-500/25',
        light: 'bg-gradient-to-b from-white via-slate-50 to-slate-100 text-indigo-700 border-slate-300 border-b-slate-400/90 hover:border-indigo-400 hover:border-b-indigo-500 shadow-[0_2px_0_rgba(148,163,184,0.45),inset_0_1px_0_rgba(255,255,255,0.95)]',
        dark: 'bg-gradient-to-b from-zinc-800 via-zinc-900 to-zinc-950 text-indigo-300 border-white/15 border-b-black/90 hover:border-indigo-400/60 shadow-[0_2px_0_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.14)]',
      },
    }[accent];

    return `inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-mono font-bold tracking-wide transition-all cursor-pointer border border-b-2 active:translate-y-[1px] active:shadow-none select-none ${
      isRecording ? accentStyles.rec : isLight ? accentStyles.light : accentStyles.dark
    } ${!enabled ? 'opacity-45 line-through' : ''}`;
  };

  const renderResetButton = (target: HotkeyTarget, currentValue: string) => {
    const defVal = DEFAULT_HOTKEYS[target];
    if (normalizeHotkeyForCompare(currentValue) === normalizeHotkeyForCompare(defVal)) {
      return null;
    }
    return (
      <button
        type="button"
        data-testid={`hotkey-reset-${target}`}
        onClick={() => applyHotkeyWithConflictCheck(target, defVal)}
        className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10.5px] font-semibold border transition cursor-pointer ${
          isLight
            ? 'bg-amber-50 border-amber-200 text-amber-700 hover:bg-amber-100'
            : 'bg-amber-500/15 border-amber-400/30 text-amber-300 hover:bg-amber-500/25'
        }`}
        title={`恢复默认快捷键 (${defVal})`}
      >
        <RotateCcw className="h-2.5 w-2.5" />
        <span>恢复默认</span>
      </button>
    );
  };

  const captureValue = settings.hotkey || DEFAULT_HOTKEYS.capture;
  const spotlightValue = settings.spotlightHotkey || DEFAULT_HOTKEYS.spotlight;
  const clipboardValue = settings.clipboardHotkey || DEFAULT_HOTKEYS.clipboard;
  const toggleWindowValue = settings.toggleWindowHotkey || DEFAULT_HOTKEYS.toggleWindow;
  const quickWindowValue = settings.quickWindowHotkey || DEFAULT_HOTKEYS.quickWindow;

  const itemCardBase = (hoverLight: string, hoverDark: string) =>
    `flex flex-wrap lg:flex-nowrap items-center justify-between gap-2.5 p-3 rounded-xl border transition-all ${
      isLight
        ? `bg-white/80 border-slate-200/90 shadow-2xs ${hoverLight}`
        : `bg-white/[0.04] border-white/[0.09] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] ${hoverDark}`
    }`;

  return (
    <>
        <div className="space-y-4 animate-in fade-in duration-150">
          <div className={`settings-glass-card p-4 sm:p-5 space-y-3.5 ${
            isLight ? 'text-slate-800' : 'text-zinc-100'
          }`}>
            <div>
              <div className={`flex items-center space-x-2 text-sm font-bold ${isLight ? 'text-slate-800' : 'text-white'}`}>
                <Zap className="h-4 w-4 text-blue-500" />
                <span>全局划词快捷键</span>
              </div>
              <p className={`mt-0.5 text-xs ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                点击键帽可直接重录，偏离默认值可一键恢复
              </p>
            </div>

            {hotkeyConflictNotice && (
              <div className={`rounded-lg border px-3 py-2 text-[11px] font-medium ${
                isLight ? 'bg-amber-50 border-amber-300 text-amber-800' : 'bg-amber-500/10 border-amber-500/40 text-amber-300'
              }`} data-testid="hotkey-conflict-notice">
                {hotkeyConflictNotice}
              </div>
            )}

            {/* 全局快捷键控制中心 - 窄屏单列宽松，2xl 双列 */}
            <div className="grid grid-cols-1 2xl:grid-cols-2 gap-2.5">
              {/* 1. 全局划词选区 */}
              <div className={itemCardBase('hover:border-blue-300', 'hover:border-blue-400/35')}>
                <div className="flex items-center gap-2.5 min-w-[140px] flex-1">
                  <span className={`text-xs p-1.5 rounded-lg shrink-0 select-none ${
                    isLight ? 'bg-blue-50 text-blue-600 border border-blue-200/80' : 'bg-blue-500/15 text-blue-400 border border-blue-500/30'
                  }`}>📸</span>
                  <div className="min-w-0">
                    <div className={`text-xs font-bold leading-tight ${isLight ? 'text-slate-800' : 'text-zinc-100'} truncate`}>全局划词选区</div>
                    <div className={`text-[10px] ${isLight ? 'text-slate-500' : 'text-zinc-400'} truncate mt-0.5`}>全屏鼠标划词与擦除</div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                  <kbd
                    onClick={() => setRecordingTarget(recordingTarget === 'capture' ? null : 'capture')}
                    className={getKeycapClass('blue', recordingTarget === 'capture', settings.captureHotkeyEnabled ?? true)}
                    title="点击开始录制按键"
                  >
                    {recordingTarget === 'capture' ? '⌨️ 请按下按键...' : captureValue}
                  </kbd>

                  {renderResetButton('capture', captureValue)}

                  <button
                    type="button"
                    onClick={() => setRecordingTarget(recordingTarget === 'capture' ? null : 'capture')}
                    className={`px-1.5 py-0.5 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                      recordingTarget === 'capture'
                        ? 'bg-rose-500/20 text-rose-600 border-rose-300'
                        : (isLight ? 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50' : 'bg-white/[0.07] text-zinc-200 border-white/12 hover:bg-white/[0.14]')
                    }`}
                  >
                    {recordingTarget === 'capture' ? '取消' : '重新录制'}
                  </button>

                  {onStartCapture && (
                    <button
                      type="button"
                      onClick={onStartCapture}
                      className="px-1.5 py-0.5 rounded-md bg-blue-600/10 hover:bg-blue-600/20 text-blue-600 dark:text-sky-400 text-[11px] font-semibold border border-blue-500/30 transition cursor-pointer"
                    >
                      🚀 测试
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setCaptureHotkeyEnabled(!(settings.captureHotkeyEnabled ?? true))}
                    className={`relative inline-flex h-4.5 w-8 items-center rounded-full transition-colors cursor-pointer shrink-0 ml-0.5 ${
                      (settings.captureHotkeyEnabled ?? true) ? 'bg-blue-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                    }`}
                    title="开启或关闭该快捷键"
                  >
                    <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                      (settings.captureHotkeyEnabled ?? true) ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`} />
                  </button>
                </div>
              </div>

              {/* 2. Spotlight 居中查词 */}
              <div className={itemCardBase('hover:border-purple-300', 'hover:border-purple-400/35')}>
                <div className="flex items-center gap-2.5 min-w-[140px] flex-1">
                  <span className={`text-xs p-1.5 rounded-lg shrink-0 select-none ${
                    isLight ? 'bg-purple-50 text-purple-600 border border-purple-200/80' : 'bg-purple-500/15 text-purple-400 border border-purple-500/30'
                  }`}>🔍</span>
                  <div className="min-w-0">
                    <div className={`text-xs font-bold leading-tight ${isLight ? 'text-slate-800' : 'text-zinc-100'} truncate`}>Spotlight 居中查词</div>
                    <div className={`text-[10px] ${isLight ? 'text-slate-500' : 'text-zinc-400'} truncate mt-0.5`}>中央弹框打字查词</div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                  <kbd
                    onClick={() => setRecordingTarget(recordingTarget === 'spotlight' ? null : 'spotlight')}
                    className={getKeycapClass('purple', recordingTarget === 'spotlight', settings.spotlightHotkeyEnabled ?? false)}
                    title="点击开始录制按键"
                  >
                    {recordingTarget === 'spotlight' ? '⌨️ 请按下按键...' : spotlightValue}
                  </kbd>

                  {renderResetButton('spotlight', spotlightValue)}

                  <button
                    type="button"
                    onClick={() => setRecordingTarget(recordingTarget === 'spotlight' ? null : 'spotlight')}
                    className={`px-1.5 py-0.5 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                      recordingTarget === 'spotlight'
                        ? 'bg-rose-500/20 text-rose-600 border-rose-300'
                        : (isLight ? 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50' : 'bg-white/[0.07] text-zinc-200 border-white/12 hover:bg-white/[0.14]')
                    }`}
                  >
                    {recordingTarget === 'spotlight' ? '取消' : '重新录制'}
                  </button>

                  {onTriggerSpotlight && (
                    <button
                      type="button"
                      onClick={onTriggerSpotlight}
                      className="px-1.5 py-0.5 rounded-md bg-purple-600/10 hover:bg-purple-600/20 text-purple-600 dark:text-purple-400 text-[11px] font-semibold border border-purple-500/30 transition cursor-pointer"
                    >
                      🚀 测试
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setSpotlightHotkeyEnabled(!(settings.spotlightHotkeyEnabled ?? false))}
                    className={`relative inline-flex h-4.5 w-8 items-center rounded-full transition-colors cursor-pointer shrink-0 ml-0.5 ${
                      (settings.spotlightHotkeyEnabled ?? false) ? 'bg-purple-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                    }`}
                    title="开启或关闭该快捷键"
                  >
                    <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                      (settings.spotlightHotkeyEnabled ?? false) ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`} />
                  </button>
                </div>
              </div>

              {/* 3. 剪贴板静默翻译 */}
              <div className={itemCardBase('hover:border-emerald-300', 'hover:border-emerald-400/35')}>
                <div className="flex items-center gap-2.5 min-w-[140px] flex-1">
                  <span className={`text-xs p-1.5 rounded-lg shrink-0 select-none ${
                    isLight ? 'bg-emerald-50 text-emerald-600 border border-emerald-200/80' : 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                  }`}>📋</span>
                  <div className="min-w-0">
                    <div className={`text-xs font-bold leading-tight ${isLight ? 'text-slate-800' : 'text-zinc-100'} truncate`}>剪贴板静默翻译</div>
                    <div className={`text-[10px] ${isLight ? 'text-slate-500' : 'text-zinc-400'} truncate mt-0.5`}>剪贴板译文右下角弹出</div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                  <kbd
                    onClick={() => setRecordingTarget(recordingTarget === 'clipboard' ? null : 'clipboard')}
                    className={getKeycapClass('emerald', recordingTarget === 'clipboard', settings.clipboardHotkeyEnabled ?? false)}
                    title="点击开始录制按键"
                  >
                    {recordingTarget === 'clipboard' ? '⌨️ 请按下按键...' : clipboardValue}
                  </kbd>

                  {renderResetButton('clipboard', clipboardValue)}

                  <button
                    type="button"
                    onClick={() => setRecordingTarget(recordingTarget === 'clipboard' ? null : 'clipboard')}
                    className={`px-1.5 py-0.5 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                      recordingTarget === 'clipboard'
                        ? 'bg-rose-500/20 text-rose-600 border-rose-300'
                        : (isLight ? 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50' : 'bg-white/[0.07] text-zinc-200 border-white/12 hover:bg-white/[0.14]')
                    }`}
                  >
                    {recordingTarget === 'clipboard' ? '取消' : '重新录制'}
                  </button>

                  {onTriggerClipboard && (
                    <button
                      type="button"
                      onClick={onTriggerClipboard}
                      className="px-1.5 py-0.5 rounded-md bg-emerald-600/10 hover:bg-emerald-600/20 text-emerald-600 dark:text-emerald-400 text-[11px] font-semibold border border-emerald-500/30 transition cursor-pointer"
                    >
                      🚀 测试
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setClipboardHotkeyEnabled(!(settings.clipboardHotkeyEnabled ?? false))}
                    className={`relative inline-flex h-4.5 w-8 items-center rounded-full transition-colors cursor-pointer shrink-0 ml-0.5 ${
                      (settings.clipboardHotkeyEnabled ?? false) ? 'bg-emerald-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                    }`}
                    title="开启或关闭该快捷键"
                  >
                    <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                      (settings.clipboardHotkeyEnabled ?? false) ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`} />
                  </button>
                </div>
              </div>

              {/* 4. 唤醒 / 隐藏主程序 */}
              <div className={itemCardBase('hover:border-amber-300', 'hover:border-amber-400/35')}>
                <div className="flex items-center gap-2.5 min-w-[140px] flex-1">
                  <span className={`text-xs p-1.5 rounded-lg shrink-0 select-none ${
                    isLight ? 'bg-amber-50 text-amber-600 border border-amber-200/80' : 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
                  }`}>⚡</span>
                  <div className="min-w-0">
                    <div className={`text-xs font-bold leading-tight ${isLight ? 'text-slate-800' : 'text-zinc-100'} truncate`}>唤醒 / 隐藏主程序</div>
                    <div className={`text-[10px] ${isLight ? 'text-slate-500' : 'text-zinc-400'} truncate mt-0.5`}>托盘与主窗口一键切换</div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                  <kbd
                    onClick={() => setRecordingTarget(recordingTarget === 'toggleWindow' ? null : 'toggleWindow')}
                    className={getKeycapClass('amber', recordingTarget === 'toggleWindow', settings.toggleWindowHotkeyEnabled ?? false)}
                    title="点击开始录制按键"
                  >
                    {recordingTarget === 'toggleWindow' ? '⌨️ 请按下按键...' : toggleWindowValue}
                  </kbd>

                  {renderResetButton('toggleWindow', toggleWindowValue)}

                  <button
                    type="button"
                    onClick={() => setRecordingTarget(recordingTarget === 'toggleWindow' ? null : 'toggleWindow')}
                    className={`px-1.5 py-0.5 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                      recordingTarget === 'toggleWindow'
                        ? 'bg-rose-500/20 text-rose-600 border-rose-300'
                        : (isLight ? 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50' : 'bg-white/[0.07] text-zinc-200 border-white/12 hover:bg-white/[0.14]')
                    }`}
                  >
                    {recordingTarget === 'toggleWindow' ? '取消' : '重新录制'}
                  </button>

                  {onToggleWindow && (
                    <button
                      type="button"
                      onClick={onToggleWindow}
                      className="px-1.5 py-0.5 rounded-md bg-amber-600/10 hover:bg-amber-600/20 text-amber-600 dark:text-amber-400 text-[11px] font-semibold border border-amber-500/30 transition cursor-pointer"
                    >
                      🚀 测试
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setToggleWindowHotkeyEnabled(!(settings.toggleWindowHotkeyEnabled ?? false))}
                    className={`relative inline-flex h-4.5 w-8 items-center rounded-full transition-colors cursor-pointer shrink-0 ml-0.5 ${
                      (settings.toggleWindowHotkeyEnabled ?? false) ? 'bg-amber-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                    }`}
                    title="开启或关闭该快捷键"
                  >
                    <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                      (settings.toggleWindowHotkeyEnabled ?? false) ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`} />
                  </button>
                </div>
              </div>

              {/* 5. 桌面贴图悬浮窗 */}
              <div className={itemCardBase('hover:border-indigo-300', 'hover:border-indigo-400/35')}>
                <div className="flex items-center gap-2.5 min-w-[140px] flex-1">
                  <span className={`text-xs p-1.5 rounded-lg shrink-0 select-none ${
                    isLight ? 'bg-indigo-50 text-indigo-600 border border-indigo-200/80' : 'bg-indigo-500/15 text-indigo-400 border border-indigo-500/30'
                  }`}>📌</span>
                  <div className="min-w-0">
                    <div className={`text-xs font-bold leading-tight ${isLight ? 'text-slate-800' : 'text-zinc-100'} truncate`}>桌面贴图悬浮窗</div>
                    <div className={`text-[10px] ${isLight ? 'text-slate-500' : 'text-zinc-400'} truncate mt-0.5`}>光标处弹出贴图并可贴边</div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                  <kbd
                    onClick={() => setRecordingTarget(recordingTarget === 'quickWindow' ? null : 'quickWindow')}
                    className={getKeycapClass('indigo', recordingTarget === 'quickWindow', settings.quickWindowHotkeyEnabled ?? false)}
                    title="点击开始录制按键"
                  >
                    {recordingTarget === 'quickWindow' ? '⌨️ 请按下按键...' : quickWindowValue}
                  </kbd>

                  {renderResetButton('quickWindow', quickWindowValue)}

                  <button
                    type="button"
                    onClick={() => setRecordingTarget(recordingTarget === 'quickWindow' ? null : 'quickWindow')}
                    className={`px-1.5 py-0.5 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                      recordingTarget === 'quickWindow'
                        ? 'bg-rose-500/20 text-rose-600 border-rose-300'
                        : (isLight ? 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50' : 'bg-white/[0.07] text-zinc-200 border-white/12 hover:bg-white/[0.14]')
                    }`}
                  >
                    {recordingTarget === 'quickWindow' ? '取消' : '重新录制'}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (onTriggerQuickWindow) onTriggerQuickWindow();
                      else void cmdOpenQuickWindow();
                    }}
                    className="px-1.5 py-0.5 rounded-md bg-indigo-600/10 hover:bg-indigo-600/20 text-indigo-600 dark:text-indigo-400 text-[11px] font-semibold border border-indigo-500/30 transition cursor-pointer"
                  >
                    🚀 测试
                  </button>

                  <button
                    type="button"
                    onClick={() => setQuickWindowHotkeyEnabled(!(settings.quickWindowHotkeyEnabled ?? false))}
                    className={`relative inline-flex h-4.5 w-8 items-center rounded-full transition-colors cursor-pointer shrink-0 ml-0.5 ${
                      (settings.quickWindowHotkeyEnabled ?? false) ? 'bg-indigo-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                    }`}
                    title="开启或关闭该快捷键"
                  >
                    <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                      (settings.quickWindowHotkeyEnabled ?? false) ? 'translate-x-3.5' : 'translate-x-0.5'
                    }`} />
                  </button>
                </div>
              </div>
            </div>

            {/* 截图划词首选翻译引擎 / AI大模型选择器 */}
            <div className={`pt-2 border-t space-y-1.5 ${isLight ? 'border-slate-200/80' : 'border-white/10'}`}>
              <label className={`block text-xs font-semibold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                截图划词首选 AI 模型 / 翻译通道
              </label>
              {(() => {
                const choices = buildCaptureEngineChoices(settings);
                const legacy = settings.captureEngine && !findEngineOption(choices, settings.captureEngine)
                  ? { value: settings.captureEngine, label: `⚙️ ${settings.captureEngine}（旧版通道，重新选择即更新）` }
                  : null;

                return (
                  <GlassSelect
                    value={settings.captureEngine || 'auto'}
                    options={[choices.auto, ...(legacy ? [legacy] : [])]}
                    groups={choices.groups.map((g) => ({
                      key: g.key,
                      label: `── ${g.label} ──`,
                      options: g.options.map((o) => ({ value: o.value, label: o.label })),
                    }))}
                    onChange={setCaptureEngine}
                    fullWidth
                    size="md"
                    menuMinWidth={280}
                  />
                );
              })()}
              <p className={`text-[11px] ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                框选截图默认走此通道，浮层顶部可随时切换
              </p>
            </div>

            {/* 截图翻译体验：松手行为 + 区域监控间隔 */}
            <div className={`pt-2 border-t space-y-3 ${isLight ? 'border-slate-200/80' : 'border-white/10'}`}>
              <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <label className={`block text-xs font-semibold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                    划框松手后的行为
                  </label>
                  <p className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                    「先调整」微调选区后按 Enter 识别；「立即识别」松手即译
                  </p>
                </div>
                <div
                  ref={releaseSlider.containerRef}
                  className={`relative flex items-center p-0.5 rounded-xl border shrink-0 ${
                    isLight ? 'border-slate-200 bg-slate-100/70' : 'border-white/10 bg-white/[0.04]'
                  }`}
                >
                  <SlidingHighlight
                    rect={releaseSlider.rect}
                    isReady={releaseSlider.isReady}
                    variant="solid"
                    radiusClass="rounded-lg"
                    testId="hotkey-release-slider"
                  />
                  {([
                    { value: 'adjust', label: '⏸ 先调整' },
                    { value: 'auto', label: '⚡ 立即识别' },
                  ] as const).map((opt) => {
                    const isSelected = (settings.captureReleaseAction ?? 'auto') === opt.value;
                    return (
                      <button
                        key={opt.value}
                        ref={releaseSlider.registerItem(opt.value)}
                        type="button"
                        data-testid={`release-action-${opt.value}`}
                        onClick={() => setCaptureReleaseAction(opt.value)}
                        className={`relative z-10 px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                          isSelected
                            ? releaseSlider.isReady
                              ? 'text-white'
                              : 'bg-sky-500 text-white shadow'
                            : (isLight ? 'text-slate-600 hover:bg-slate-100' : 'text-zinc-300 hover:bg-white/10')
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <label className={`block text-xs font-semibold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                    剪贴板被动监听（复制即翻译）
                  </label>
                  <p className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                    复制外文自动弹出译文 Toast，忽略数字与重复项
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="clipboard-watch-toggle"
                  role="switch"
                  aria-checked={settings.clipboardWatchEnabled ?? false}
                  onClick={() => setClipboardWatchEnabled(!(settings.clipboardWatchEnabled ?? false))}
                  className={`relative w-11 h-6 rounded-full transition shrink-0 cursor-pointer ${
                    (settings.clipboardWatchEnabled ?? false) ? 'bg-emerald-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                  }`}
                  title="开启后：在任意软件中复制外文文本即自动翻译"
                >
                  <span className={`absolute top-1 inline-block h-4 w-4 rounded-full bg-white transition-all cursor-pointer ${
                    (settings.clipboardWatchEnabled ?? false) ? 'left-6' : 'left-1'
                  }`} />
                </button>
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <label className={`block text-xs font-semibold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                    划词即弹窗（选中即翻译）
                  </label>
                  <p className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                    拖选或双击文字自动弹出浮窗，取词后恢复剪贴板
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="selection-lookup-toggle"
                  role="switch"
                  aria-checked={settings.selectionLookupEnabled ?? false}
                  onClick={() => setSelectionLookupEnabled(!(settings.selectionLookupEnabled ?? false))}
                  className={`relative w-11 h-6 rounded-full transition shrink-0 cursor-pointer ${
                    (settings.selectionLookupEnabled ?? false) ? 'bg-emerald-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                  }`}
                  title="开启后：拖选/双击选中文字即自动弹出翻译浮窗"
                >
                  <span className={`absolute top-1 inline-block h-4 w-4 rounded-full bg-white transition-all cursor-pointer ${
                    (settings.selectionLookupEnabled ?? false) ? 'left-6' : 'left-1'
                  }`} />
                </button>
              </div>

              <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <label className={`block text-xs font-semibold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                    修饰键悬停取词
                  </label>
                  <p className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                    按住修饰键悬停屏幕文字，OCR 实时弹出词卡
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <GlassSelect
                    value={settings.hoverLookupModifier ?? 'ctrl'}
                    options={[
                      { value: 'ctrl', label: 'Ctrl' },
                      { value: 'alt', label: 'Alt' },
                      { value: 'shift', label: 'Shift' },
                    ]}
                    onChange={(val) => setHoverLookupModifier(val as 'ctrl' | 'alt' | 'shift')}
                    title="悬停取词使用的修饰键"
                    size="xs"
                    menuMinWidth={110}
                    align="right"
                  />
                  <button
                    type="button"
                    data-testid="hover-lookup-toggle"
                    role="switch"
                    aria-checked={settings.hoverLookupEnabled ?? false}
                    onClick={() => setHoverLookupEnabled(!(settings.hoverLookupEnabled ?? false))}
                    className={`relative w-11 h-6 rounded-full transition shrink-0 cursor-pointer ${
                      (settings.hoverLookupEnabled ?? false) ? 'bg-emerald-600' : (isLight ? 'bg-slate-300' : 'bg-zinc-700')
                    }`}
                    title="开启后：按住修饰键悬停屏幕文字即弹出词卡"
                  >
                    <span className={`absolute top-1 inline-block h-4 w-4 rounded-full bg-white transition-all cursor-pointer ${
                      (settings.hoverLookupEnabled ?? false) ? 'left-6' : 'left-1'
                    }`} />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <label className={`block text-xs font-semibold ${isLight ? 'text-slate-900' : 'text-zinc-200'}`}>
                    区域监控刷新间隔 (W 键)
                  </label>
                  <p className={`text-[11px] mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                    监控游戏数值或弹幕时的自动重译周期
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <input
                    type="range"
                    min={1000}
                    max={10000}
                    step={500}
                    value={settings.watchIntervalMs ?? 3000}
                    onChange={(e) => setWatchIntervalMs(Number(e.target.value))}
                    className="w-32 accent-sky-500 cursor-pointer"
                    data-testid="watch-interval-slider"
                  />
                  <span className={`text-xs font-mono font-bold w-12 text-right ${isLight ? 'text-slate-700' : 'text-zinc-200'}`} data-testid="watch-interval-label">
                    {((settings.watchIntervalMs ?? 3000) / 1000).toFixed(1)}s
                  </span>
                </div>
              </div>
            </div>

            <div className={`rounded-xl border p-3.5 text-xs space-y-2 ${
              isLight ? 'bg-blue-50/75 border-blue-200/90 text-blue-900' : 'bg-gradient-to-br from-blue-500/[0.08] to-indigo-500/[0.06] border-blue-400/20 text-zinc-300'
            }`}>
              <div className="flex items-center space-x-2 font-semibold text-blue-600 dark:text-sky-400">
                <Sparkles className="h-4 w-4 text-blue-500" />
                <span>快捷键与划词提示：</span>
              </div>
              <ul className={`space-y-1 leading-relaxed ${isLight ? 'text-blue-800' : 'text-zinc-400'}`}>
                <li className="flex items-center space-x-2">
                  <span className="h-1.5 w-1.5 rounded-full bg-blue-500 shrink-0"></span>
                  <span>推荐 <kbd className="text-blue-700 dark:text-sky-300 bg-white/90 dark:bg-white/10 border border-blue-300 dark:border-white/15 border-b-2 px-1.5 py-0.5 rounded-md font-mono text-[11px]">F8</kbd> 或 <kbd className="text-blue-700 dark:text-sky-300 bg-white/90 dark:bg-white/10 border border-blue-300 dark:border-white/15 border-b-2 px-1.5 py-0.5 rounded-md font-mono text-[11px]">Ctrl+Shift+D</kbd> 等无冲突组合键</span>
                </li>
                <li className="flex items-center space-x-2">
                  <span className="h-1.5 w-1.5 rounded-full bg-blue-500 shrink-0"></span>
                  <span>划词浮层顶部支持随时切换 AI 模型与通道</span>
                </li>
              </ul>
            </div>

            {/* 内置效率热键一览条 */}
            <div
              data-testid="builtin-shortcuts-summary"
              className={`rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] ${
                isLight
                  ? 'bg-white/75 border-slate-200/90 text-slate-600'
                  : 'bg-white/[0.035] border-white/[0.09] text-zinc-300'
              }`}
            >
              <span className={`inline-flex items-center gap-1.5 font-bold shrink-0 ${isLight ? 'text-slate-700' : 'text-zinc-200'}`}>
                <Keyboard className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                <span>内置效率热键</span>
              </span>
              <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
                {BUILTIN_SHORTCUTS.map((sc) => (
                  <span key={sc.keys} className="inline-flex items-center gap-1.5">
                    <kbd
                      className={`px-1.5 py-0.5 rounded-md font-mono text-[10.5px] font-bold border border-b-2 leading-none ${
                        isLight
                          ? 'bg-gradient-to-b from-white to-slate-100 text-slate-700 border-slate-300 border-b-slate-400/80 shadow-[0_1px_0_rgba(148,163,184,0.35)]'
                          : 'bg-gradient-to-b from-zinc-800 to-zinc-900 text-zinc-100 border-white/15 border-b-black/80 shadow-[0_1px_0_rgba(0,0,0,0.7)]'
                      }`}
                    >
                      {sc.keys}
                    </kbd>
                    <span className={isLight ? 'text-slate-500' : 'text-zinc-400'}>{sc.label}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* AI 大语言模型服务配置 (1 供应商多模型体系) */}
          <LlmProviderConfigCard isLight={isLight} />

        </div>

      {recordingTarget && typeof document !== 'undefined' && createPortal(
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div
            className="vision-modal-backdrop absolute inset-0"
            onClick={() => setRecordingTarget(null)}
          />
          <div
            className={`vision-modal-shell vision-modal-enter relative rounded-[26px] p-6 max-w-md w-full text-center space-y-4 overflow-hidden ${
              isLight ? 'text-slate-900' : 'text-zinc-100'
            }`}
          >
            <div className={`h-12 w-12 rounded-full border flex items-center justify-center mx-auto text-2xl animate-bounce ${
              isLight ? 'bg-blue-50 border-blue-200' : 'bg-blue-500/20 border-blue-400/50'
            }`}>
              ⌨️
            </div>
            <div className="space-y-1.5">
              <h3 className={`text-base font-bold ${isLight ? 'text-slate-900' : 'text-white'}`}>
                正在录制【
                {recordingTarget === 'capture'
                  ? '全局划词选区'
                  : recordingTarget === 'spotlight'
                  ? 'Spotlight 居中查词'
                  : recordingTarget === 'clipboard'
                  ? '剪贴板静默翻译'
                  : recordingTarget === 'quickWindow'
                  ? '桌面贴图悬浮窗'
                  : '唤醒 / 隐藏主程序'}
                】快捷键
              </h3>
              <p className={`text-xs leading-relaxed ${isLight ? 'text-slate-600' : 'text-blue-200/90'}`}>
                请直接按下按键或组合键（如{' '}
                <kbd className={`px-1.5 py-0.5 rounded font-mono font-bold ${isLight ? 'bg-slate-100 text-blue-700 border border-slate-300' : 'bg-blue-500/25 text-white border border-blue-400/30'}`}>F1</kbd>、
                <kbd className={`px-1.5 py-0.5 rounded font-mono font-bold ${isLight ? 'bg-slate-100 text-blue-700 border border-slate-300' : 'bg-blue-500/25 text-white border border-blue-400/30'}`}>Alt+Space</kbd>）
              </p>
            </div>
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setRecordingTarget(null)}
                className={`px-5 py-2 rounded-xl text-xs font-bold border transition cursor-pointer ${
                  isLight
                    ? 'bg-rose-50 hover:bg-rose-100 text-rose-600 border-rose-200'
                    : 'bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border-rose-500/40'
                }`}
              >
                取消录制 (Esc)
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

    </>
  );
};
