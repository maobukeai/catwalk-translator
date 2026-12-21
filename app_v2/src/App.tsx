import { lazy, Suspense, useEffect, useRef, useState, useCallback } from "react";
import { TitleBar } from "./components/TitleBar";
import { Dock, type AppTab } from "./components/Dock";
import { DualPaneTranslator } from "./components/MainWindow/DualPaneTranslator";
import type { SettingsCategoryKey } from "./components/CommandPaletteModal";
import { ClipboardToast, type ClipboardPayload } from "./components/ClipboardToast";
import { WindowResizeHandles } from "./components/Common/WindowResizeHandles";
import { isTauri, cmdQueryText, cmdSetWindowBlur, cmdExitApp, cmdHideMainWindow, cmdShowMainWindow, cmdOpenQuickWindow, cmdCheckAppUpdate, cmdMainWebviewReady } from "./services/tauri";
import type { UpdateInfo } from "./services/types";
import { matchesHotkey } from "./services/hotkeys";
import { useSettingsStore } from "./stores/useSettingsStore";
import { useAppTheme } from "./hooks/useAppTheme";
import { useAppAccent } from "./hooks/useAppAccent";
import { Camera } from "lucide-react";
import { listen } from "@tauri-apps/api/event";

const AboutPanel = lazy(() => import("./components/MainWindow/AboutPanel").then(m => ({ default: m.AboutPanel })));
const SearchPanel = lazy(() => import("./components/MainWindow/SearchPanel").then(m => ({ default: m.SearchPanel })));
const AiChatPanel = lazy(() => import("./components/MainWindow/AiChatPanel").then(m => ({ default: m.AiChatPanel })));
const HistoryPanel = lazy(() => import("./components/Vocabulary/HistoryPanel").then(m => ({ default: m.HistoryPanel })));
const SettingsDashboard = lazy(() => import("./components/Settings/SettingsDashboard").then(m => ({ default: m.SettingsDashboard })));
// 低频/重型弹层按需懒加载且仅在打开时挂载，显著降低 WebView2 首屏与常驻 V8 堆占用
const CaptureOverlay = lazy(() => import("./components/Overlay/CaptureOverlay").then(m => ({ default: m.CaptureOverlay })));
const CheatSheetModal = lazy(() => import("./components/Overlay/CheatSheetModal").then(m => ({ default: m.CheatSheetModal })));
const SpotlightModal = lazy(() => import("./components/SpotlightModal").then(m => ({ default: m.SpotlightModal })));
const CommandPaletteModal = lazy(() => import("./components/CommandPaletteModal").then(m => ({ default: m.CommandPaletteModal })));
const OnboardingModal = lazy(() => import("./components/OnboardingModal").then(m => ({ default: m.OnboardingModal })));
const OcrModelGuideModal = lazy(() => import("./components/OcrModelGuideModal").then(m => ({ default: m.OcrModelGuideModal })));
const CloseConfirmModal = lazy(() => import("./components/CloseConfirmModal").then(m => ({ default: m.CloseConfirmModal })));
const UpdateModal = lazy(() => import("./components/UpdateModal").then(m => ({ default: m.UpdateModal })));

const TAB_ORDER: Record<AppTab, number> = {
  translate: 0,
  search: 1,
  ai: 2,
  vocabulary: 3,
  settings: 4,
  about: 5,
};

function App() {
  const [activeTab, setActiveTab] = useState<AppTab>("translate");
  const [navDirection, setNavDirection] = useState<"none" | "right" | "left">("none");
  const activeTabRef = useRef<AppTab>("translate");
  const mainRef = useRef<HTMLElement>(null);
  activeTabRef.current = activeTab;

  const handleTabChange = useCallback((nextTab: AppTab) => {
    const prevTab = activeTabRef.current;
    if (prevTab === nextTab) return;
    if (mainRef.current) mainRef.current.scrollTop = 0;
    if (nextTab !== "settings") {
      setSettingsInitialCategory(undefined);
      setSettingsFocusOcr(false);
    }
    setNavDirection(TAB_ORDER[nextTab] >= TAB_ORDER[prevTab] ? "right" : "left");
    setActiveTab(nextTab);
  }, []);

  const [triggerToast, setTriggerToast] = useState<string | null>(null);
  const [isOverlayOpen, setIsOverlayOpen] = useState(false);
  const [isSpotlightOpen, setIsSpotlightOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [isCheatSheetOpen, setIsCheatSheetOpen] = useState(false);
  // 首次使用引导:localStorage 记忆只展示一次;设置页可发 open-onboarding 重看
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(false);
  useEffect(() => {
    try {
      if (!localStorage.getItem("catwalk_onboarding_v1")) setIsOnboardingOpen(true);
    } catch {
      /* localStorage 不可用则不展示 */
    }
    const reopen = () => setIsOnboardingOpen(true);
    window.addEventListener("open-onboarding", reopen);
    return () => window.removeEventListener("open-onboarding", reopen);
  }, []);



  const closeOnboarding = () => {
    try {
      localStorage.setItem("catwalk_onboarding_v1", "1");
    } catch {
      /* 忽略写入失败 */
    }
    setIsOnboardingOpen(false);
  };
  const [isCloseConfirmOpen, setIsCloseConfirmOpen] = useState(false);
  // 设置页子分类直达（含专属术语库 glossary、OCR 模型引导弹窗「去下载」及全局命令面板跳转）
  const [settingsInitialCategory, setSettingsInitialCategory] = useState<SettingsCategoryKey | undefined>(undefined);
  const [settingsFocusOcr, setSettingsFocusOcr] = useState(false);
  const [settingsNavSeq, setSettingsNavSeq] = useState(0);
  const goDownloadOcrModels = () => {
    setSettingsInitialCategory('dicts');
    setSettingsFocusOcr(true);
    setSettingsNavSeq((n) => n + 1);
    handleTabChange('settings');
  };
  const [clipboardPayload, setClipboardPayload] = useState<ClipboardPayload | null>(null);
  // seq 保证从划词 overlay 二次发送「相同文本」时也能强制重挂载 DualPaneTranslator
  const [transferred, setTransferred] = useState<{ text: string; seq: number }>({ text: "", seq: 0 });
  const [openInHoverMode, setOpenInHoverMode] = useState(false);
  const { settings, fetchSettings, setClipboardWatchEnabled } = useSettingsStore();
  const { isLight } = useAppTheme();
  const { auroraIntensity, auroraMultiplier } = useAppAccent();

  // CaptureOverlay owns F4 / Esc / capture-hotkey while it is open (pin-aware);
  // this ref keeps the App-level fallback listener out of its way.
  const isOverlayOpenRef = useRef(false);
  isOverlayOpenRef.current = isOverlayOpen;

  const [isMaximized, setIsMaximized] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [pendingUpdate, setPendingUpdate] = useState<UpdateInfo | null>(null);

  // 窗口隐藏 / 托盘常驻时在 <html> 标注 data-window-hidden="true"，
  // 冻结全页 CSS 动画并暂停后台低优先级轮询，消除 WebView2 GPU 空转。
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const applyHiddenState = (hidden: boolean) => {
      document.documentElement.dataset.windowHidden = hidden ? 'true' : 'false';
      window.dispatchEvent(new CustomEvent('catwalk:window-visibility', { detail: { visible: !hidden } }));
    };
    const syncDocVisibility = () => {
      applyHiddenState(Boolean(document.hidden));
    };
    applyHiddenState(Boolean(document.hidden));
    document.addEventListener('visibilitychange', syncDocVisibility);

    let disposed = false;
    let unlistenVisibility: (() => void) | undefined;
    if (isTauri()) {
      listen<boolean>('catwalk:window-visibility', (event) => {
        if (!disposed) {
          applyHiddenState(!event.payload);
        }
      }).then((u) => {
        if (disposed) u(); else unlistenVisibility = u;
      }).catch(() => {});
    }

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', syncDocVisibility);
      if (unlistenVisibility) unlistenVisibility();
      delete document.documentElement.dataset.windowHidden;
    };
  }, []);

  useEffect(() => {
    fetchSettings();
    if (isTauri()) {
      let unlistenResize: (() => void) | undefined;
      let disposed = false;
      import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        win.isMaximized().then((max) => { if (!disposed) setIsMaximized(max); }).catch(() => {});
      }).catch(() => {});

      import('@tauri-apps/api/event').then(({ listen }) => {
        listen('tauri://resize', async () => {
          try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            const max = await getCurrentWindow().isMaximized();
            if (!disposed) setIsMaximized(max);
          } catch {}
        }).then((u) => {
          if (disposed) u(); else unlistenResize = u;
        });
      }).catch(() => {});

      return () => {
        disposed = true;
        if (unlistenResize) unlistenResize();
      };
    }
  }, [fetchSettings]);

  useEffect(() => {
    // 启动时延迟 3 秒静默探测新版本（避开冷启动 I/O 竞争高峰）
    const timer = setTimeout(async () => {
      const curSettings = useSettingsStore.getState().settings;
      if (curSettings.autoCheckUpdate !== false) {
        try {
          const res = await cmdCheckAppUpdate();
          if (res.has_update && res.latest) {
            setPendingUpdate(res.latest);
            setUpdateModalOpen(true);
          }
        } catch (err) {
          console.log('[AutoUpdater] Startup check skipped/failed:', err);
        }
      }
    }, 3000);

    const handleOpenUpdate = (e: CustomEvent<UpdateInfo>) => {
      if (e.detail) {
        setPendingUpdate(e.detail);
      }
      setUpdateModalOpen(true);
    };
    window.addEventListener('open-update-modal' as any, handleOpenUpdate);

    return () => {
      clearTimeout(timer);
      window.removeEventListener('open-update-modal' as any, handleOpenUpdate);
    };
  }, []);

  const isFloatingWindow = !isOverlayOpen && !isMaximized;

  // Debounce refs to prevent double-execution from safe wake-up event emissions
  const lastCaptureTimeRef = useRef(0);
  const lastSpotlightTimeRef = useRef(0);
  const lastClipboardTimeRef = useRef(0);
  const lastHoverTimeRef = useRef(0);

  // Handle instant clipboard translation
  // seq 序号防止并发触发时慢的旧请求后到覆盖新结果
  const clipboardReqSeqRef = useRef(0);
  const handleTriggerClipboard = useCallback(async () => {
    const seq = ++clipboardReqSeqRef.current;
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        const curSettings = useSettingsStore.getState().settings;
        const res = await cmdQueryText(text.trim(), curSettings.defaultPreset, curSettings.llmConfig, {
          onlineEngines: curSettings.onlineEngines,
          presetDicts: curSettings.presetDicts,
          translationTiers: curSettings.translationTiers,
          style: curSettings.translationStyle,
        });
        if (seq !== clipboardReqSeqRef.current) return;
        if (res.results && res.results.length > 0) {
          const top = res.results[0];
          setClipboardPayload({
            id: `clip_${Date.now()}`,
            original: res.original,
            translated: top.translated,
            sourceTier: top.sourceTier,
          });
        }
      }
    } catch (err) {
      console.warn('Clipboard read error:', err);
    }
  }, []);

  const triggerCapture = useCallback(() => {
    const now = Date.now();
    if (now - lastCaptureTimeRef.current < 250) return;
    lastCaptureTimeRef.current = now;
    const timeStr = new Date().toLocaleTimeString();
    setTriggerToast(`全局划词选区已启动 [${timeStr}]`);
    setOpenInHoverMode(false);
    setIsOverlayOpen(true);
    setTimeout(() => setTriggerToast(null), 3000);
  }, []);

  const triggerSpotlight = useCallback(() => {
    const now = Date.now();
    if (now - lastSpotlightTimeRef.current < 250) return;
    lastSpotlightTimeRef.current = now;
    setIsSpotlightOpen((prev) => !prev);
  }, []);

  const triggerClipboard = useCallback(() => {
    const now = Date.now();
    if (now - lastClipboardTimeRef.current < 250) return;
    lastClipboardTimeRef.current = now;
    void handleTriggerClipboard();
  }, [handleTriggerClipboard]);

  const triggerHover = useCallback(() => {
    const now = Date.now();
    if (now - lastHoverTimeRef.current < 250) return;
    lastHoverTimeRef.current = now;
    setIsOverlayOpen((prev) => {
      if (prev) return prev;
      setOpenInHoverMode(true);
      return true;
    });
  }, []);

  const handleRequestClose = useCallback(() => {
    const curCloseAction = useSettingsStore.getState().settings.closeAction;
    if (curCloseAction === 'exit') {
      if (isTauri()) {
        void cmdExitApp().catch(() =>
          import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().close())
        ).catch(console.warn);
      }
    } else if (curCloseAction === 'minimize') {
      if (isTauri()) {
        void cmdHideMainWindow().catch(() =>
          import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().hide().catch(() => {}))
        );
      }
    } else {
      setIsCloseConfirmOpen(true);
    }
  }, []);

  const handleOpenQuickWindow = useCallback(async () => {
    if (isTauri()) {
      await cmdOpenQuickWindow();
    } else {
      setTriggerToast("快捷查词小窗 (仅在桌面端独立运行)");
      setTimeout(() => setTriggerToast(null), 2000);
    }
  }, []);

  // Browser-level hotkey listener fallback (matches exact configured hotkey strings)
  // 依赖数组只登记 handler 实际读取的快捷键标量，避免 settings 任意字段
  // 变化（如拖动模糊滑杆）都重挂 window 级监听器。
  const captureHotkeyEnabled = settings.captureHotkeyEnabled ?? true;
  const captureHotkey = settings.hotkey?.trim() || 'F4';
  const spotlightHotkeyEnabled = settings.spotlightHotkeyEnabled ?? false;
  const spotlightHotkey = settings.spotlightHotkey || 'Alt+Space';
  const clipboardHotkeyEnabled = settings.clipboardHotkeyEnabled ?? false;
  const clipboardHotkey = settings.clipboardHotkey || 'Ctrl+Shift+C';
  const quickWindowHotkeyEnabled = settings.quickWindowHotkeyEnabled ?? false;
  const quickWindowHotkey = settings.quickWindowHotkey || 'Alt+W';

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      // While the capture overlay is open it handles every key itself
      // (F4 / Esc / capture hotkey are pin-aware there) — do not double-handle.
      if (isOverlayOpenRef.current) return;
      if (e.repeat || e.isComposing || e.defaultPrevented) return;

      // ? / F1 唤出快捷键速查表（输入控件聚焦时让位给文本输入）
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        typeof target.closest === 'function' &&
        !!target.closest('input, textarea, select, [contenteditable="true"]');
      if ((e.key === '?' || e.key === 'F1') && !typing && !isCheatSheetOpen) {
        e.preventDefault();
        setIsCheatSheetOpen(true);
        return;
      }

      // 全局命令面板：Ctrl/Cmd+Shift+P（任意焦点）或非输入态 F2
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
        return;
      }
      if (e.key === 'F2' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
        return;
      }

      // 主窗口内置桌面快捷键：Ctrl/Cmd+K 切换 Spotlight，Ctrl/Cmd+, 打开设置
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const lowerKey = e.key.toLowerCase();
        if (lowerKey === 'k') {
          e.preventDefault();
          triggerSpotlight();
          return;
        }
        if (e.key === ',') {
          e.preventDefault();
          handleTabChange('settings');
          return;
        }
      }

      // 非输入态 Alt+1..5 快速切换主导航页签
      if (!typing && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const altTabMap: Record<string, AppTab> = {
          '1': 'translate',
          '2': 'search',
          '3': 'ai',
          '4': 'vocabulary',
          '5': 'settings',
        };
        const targetTab = altTabMap[e.key];
        if (targetTab) {
          e.preventDefault();
          handleTabChange(targetTab);
          return;
        }
      }

      // Capture Overlay hotkey (strictly matches configured captureHotkey, defaults to F4)
      if (captureHotkeyEnabled && matchesHotkey(e, captureHotkey)) {
        e.preventDefault();
        triggerCapture();
        return;
      }

      // Spotlight hotkey
      if (spotlightHotkeyEnabled && matchesHotkey(e, spotlightHotkey)) {
        e.preventDefault();
        triggerSpotlight();
        return;
      }

      // Clipboard hotkey（走 triggerClipboard 的 250ms 防抖，避免连按并发）
      if (clipboardHotkeyEnabled && matchesHotkey(e, clipboardHotkey)) {
        e.preventDefault();
        triggerClipboard();
        return;
      }

      // Quick Window hotkey (browser/dev fallback parity when not in Tauri)
      if (!isTauri() && quickWindowHotkeyEnabled && matchesHotkey(e, quickWindowHotkey)) {
        e.preventDefault();
        void cmdOpenQuickWindow();
        return;
      }

      // Hover-lookup hotkey (fixed Ctrl+Alt+H, browser/dev fallback parity)
      if (matchesHotkey(e, 'Ctrl+Alt+H')) {
        e.preventDefault();
        if (isOverlayOpenRef.current) return;
        setOpenInHoverMode(true);
        setIsOverlayOpen(true);
        return;
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [captureHotkeyEnabled, captureHotkey, spotlightHotkeyEnabled, spotlightHotkey, clipboardHotkeyEnabled, clipboardHotkey, quickWindowHotkeyEnabled, quickWindowHotkey, isCheatSheetOpen, triggerClipboard, triggerCapture, triggerSpotlight, handleTabChange]);

  // OS-level Tauri global shortcut and DOM CustomEvent listeners (dual insurance for wakeup from tray/sleep)
  useEffect(() => {
    const VALID_TABS: ReadonlySet<string> = new Set([
      'translate',
      'search',
      'ai',
      'vocabulary',
      'settings',
      'about',
    ]);

    // 1. Direct DOM event listeners (fired directly from Rust window.eval or cross-component bus)
    const onDomCapture = () => triggerCapture();
    const onDomSpotlight = () => triggerSpotlight();
    const onDomClipboard = () => triggerClipboard();
    const onDomHover = () => triggerHover();
    const onDomQuickWindow = () => void cmdOpenQuickWindow();
    const onDomRequestCloseConfirm = () => setIsCloseConfirmOpen(true);
    const onDomNavigateTab = (e: Event) => {
      const tab = (e as CustomEvent<string>).detail;
      if (typeof tab === 'string' && VALID_TABS.has(tab)) {
        handleTabChange(tab as AppTab);
      }
    };
    const openInTranslator = (detail?: { text?: string }) => {
      if (detail && typeof detail.text === 'string') {
        const text = detail.text;
        setTransferred((t) => ({ text, seq: t.seq + 1 }));
        handleTabChange('translate');
        if (isTauri()) {
          void cmdShowMainWindow().catch(() => {});
        }
      }
    };
    const onOpenInTranslator = (e: Event) => {
      openInTranslator((e as CustomEvent<{ text?: string }>).detail);
    };
    const onAskAi = (e: Event) => {
      const detail = (e as CustomEvent<{ source?: string; translation?: string }>).detail;
      if (detail && typeof detail.source === 'string') {
        try {
          sessionStorage.setItem('catwalk_pending_ai_context', JSON.stringify(detail));
        } catch {
          /* ignore sessionStorage write failures */
        }
        handleTabChange('ai');
        window.dispatchEvent(new CustomEvent('catwalk:ai-context-ready', { detail }));
      }
    };

    const VALID_SETTINGS_CATEGORIES: ReadonlySet<string> = new Set([
      'appearance',
      'hotkey',
      'online',
      'glossary',
      'dicts',
      'preference',
      'backup',
    ]);
    const onOpenSettingsCategory = (e: Event) => {
      const detail = (e as CustomEvent<{ category?: string; focusOcr?: boolean }>).detail;
      if (detail && typeof detail.category === 'string' && VALID_SETTINGS_CATEGORIES.has(detail.category)) {
        setSettingsInitialCategory(detail.category as SettingsCategoryKey);
        setSettingsFocusOcr(Boolean(detail.focusOcr));
        setSettingsNavSeq((n) => n + 1);
        handleTabChange('settings');
      }
    };

    window.addEventListener('trigger-capture', onDomCapture);
    window.addEventListener('trigger-spotlight', onDomSpotlight);
    window.addEventListener('trigger-clipboard', onDomClipboard);
    window.addEventListener('trigger-hover', onDomHover);
    window.addEventListener('trigger-quick-window', onDomQuickWindow);
    window.addEventListener('request-close-confirm', onDomRequestCloseConfirm);
    window.addEventListener('navigate-tab', onDomNavigateTab);
    window.addEventListener('catwalk:open-in-translator', onOpenInTranslator);
    window.addEventListener('catwalk:ask-ai', onAskAi);
    window.addEventListener('catwalk:open-settings-category', onOpenSettingsCategory);

    // 2. Tauri event listeners
    // listen() 异步 resolve；若 effect 在 resolve 前被清理（StrictMode 双挂载必现），
    // 迟到的 unlisten 必须立即执行，否则监听器残留导致热键双触发。
    let disposed = false;
    const unlistens: (() => void)[] = [];
    const trackUnlisten = (u: () => void) => {
      if (disposed) {
        u();
      } else {
        unlistens.push(u);
      }
    };
    if (isTauri()) {
      listen('trigger-capture', () => triggerCapture()).then(trackUnlisten);
      listen('trigger-spotlight', () => triggerSpotlight()).then(trackUnlisten);
      listen('trigger-clipboard', () => triggerClipboard()).then(trackUnlisten);
      listen('trigger-hover', () => triggerHover()).then(trackUnlisten);
      listen<string>('navigate-tab', (event) => {
        const tab = event.payload;
        if (typeof tab === 'string' && VALID_TABS.has(tab)) {
          handleTabChange(tab as AppTab);
        }
      }).then(trackUnlisten);
      listen('request-close-confirm', () => {
        setIsCloseConfirmOpen(true);
      }).then(trackUnlisten);
      listen<{ text: string }>('catwalk:open-in-translator', ({ payload }) => {
        if (!disposed) openInTranslator(payload);
      }, { target: 'main' }).then(trackUnlisten).catch(console.warn);

      // Passive clipboard watch: Rust translated a freshly copied text.
      // Suppressed while the capture overlay is open (its own copy actions
      // would otherwise bounce straight back as toasts).
      listen<{ original: string; translated: string; sourceTier: string }>('clipboard-watched', (event) => {
        if (isOverlayOpenRef.current) return;
        const p = event.payload;
        if (!p || !p.translated) return;
        setClipboardPayload({
          id: `clip_watch_${Date.now()}`,
          original: p.original,
          translated: p.translated,
          sourceTier: p.sourceTier,
          fromWatch: true,
        });
      }).then(trackUnlisten);

      // 主窗口冷重建握手：监听器就绪后拉取并回放重建期间暂存的快捷键/托盘事件
      void cmdMainWebviewReady().then((pending) => {
        if (disposed || !pending.length) return;
        for (const item of pending) {
          switch (item.event) {
            case 'trigger-capture':
              triggerCapture();
              break;
            case 'trigger-spotlight':
              triggerSpotlight();
              break;
            case 'trigger-clipboard':
              triggerClipboard();
              break;
            case 'trigger-hover':
              triggerHover();
              break;
            case 'request-close-confirm':
              setIsCloseConfirmOpen(true);
              break;
            case 'navigate-tab':
              if (item.detail && VALID_TABS.has(item.detail)) {
                handleTabChange(item.detail as AppTab);
              }
              break;
            default:
              break;
          }
        }
      });
    }

    return () => {
      disposed = true;
      window.removeEventListener('trigger-capture', onDomCapture);
      window.removeEventListener('trigger-spotlight', onDomSpotlight);
      window.removeEventListener('trigger-clipboard', onDomClipboard);
      window.removeEventListener('trigger-hover', onDomHover);
      window.removeEventListener('trigger-quick-window', onDomQuickWindow);
      window.removeEventListener('request-close-confirm', onDomRequestCloseConfirm);
      window.removeEventListener('navigate-tab', onDomNavigateTab);
      window.removeEventListener('catwalk:open-in-translator', onOpenInTranslator);
      window.removeEventListener('catwalk:ask-ai', onAskAi);
      window.removeEventListener('catwalk:open-settings-category', onOpenSettingsCategory);
      unlistens.forEach((u) => u());
    };
  }, [triggerCapture, triggerSpotlight, triggerClipboard, triggerHover, handleTabChange]);

  const appearance = settings.appearance || {
    theme: 'system',
    enableBlur: true,
    blurAmount: 24,
    enableTransparency: true,
    windowOpacity: 85,
    fontFamily: 'system',
    fontSize: 'medium',
  };

  const activeTheme = appearance.theme || 'system';

  const blurEnabled = appearance.enableBlur ?? true;
  const blurPx = Math.max(0, Math.min(40, appearance.blurAmount ?? 24));
  const enableTransparency = appearance.enableTransparency ?? true;
  const opacityPct = Math.max(40, Math.min(100, appearance.windowOpacity ?? 85));
  // 磨砂开关关闭才切为不透明纯色；开启磨砂但滑到 0px 时为「清晰透视」半透明态
  const isSolid = !blurEnabled;
  const isClearGlass = blurEnabled && blurPx === 0;
  const dwmBlurActive = blurEnabled && blurPx > 0;
  const frostRatio = blurEnabled ? blurPx / 40 : 0;
  const glassState: 'off' | 'clear' | 'frosted' = isSolid ? 'off' : isClearGlass ? 'clear' : 'frosted';

  useEffect(() => {
    if (!isOverlayOpen) {
      void cmdSetWindowBlur(dwmBlurActive, !isLight);
    }
  }, [dwmBlurActive, isLight, isOverlayOpen]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--glass-blur', `${blurEnabled ? blurPx : 0}px`);
      document.documentElement.style.setProperty('--glass-frost-ratio', frostRatio.toFixed(3));
      document.documentElement.dataset.glass = glassState;
    }
  }, [blurEnabled, blurPx, frostRatio, glassState]);

  // Dynamic style calculation for realistic Frosted Glass / Clear Translucency / Solid
  // 底色透明度随 0~40px 磨砂强度与 40~100% 不透明度平滑联动（85% 与既有默认通透感一致）
  const baseGlassAlpha = isClearGlass
    ? (isLight ? 0.22 : 0.24)
    : (isLight ? 0.22 + frostRatio * 0.44 : 0.26 + frostRatio * 0.46);
  const maxGlassAlpha = isLight ? 0.94 : 0.95;
  const effectiveGlassAlpha = !enableTransparency
    ? maxGlassAlpha
    : opacityPct <= 85
    ? (() => {
        const minAlpha = Math.max(0.08, baseGlassAlpha * 0.35);
        const ratio = (opacityPct - 40) / 45;
        return minAlpha + (baseGlassAlpha - minAlpha) * ratio;
      })()
    : (() => {
        const ratio = (opacityPct - 85) / 15;
        return baseGlassAlpha + (maxGlassAlpha - baseGlassAlpha) * ratio;
      })();

  const windowBgColor = isSolid
    ? (isLight ? '#f8fafc' : '#0f1015')
    : (isLight
        ? `rgba(255, 255, 255, ${effectiveGlassAlpha.toFixed(3)})`
        : `rgba(15, 20, 34, ${effectiveGlassAlpha.toFixed(3)})`);

  const dynamicBgStyle: React.CSSProperties = isOverlayOpen
    ? {
        backgroundColor: 'transparent',
        backdropFilter: 'none',
        WebkitBackdropFilter: 'none',
        boxShadow: 'none',
      }
    : {
        backgroundColor: windowBgColor,
        backdropFilter: 'none',
        WebkitBackdropFilter: 'none',
        boxShadow: isFloatingWindow && !isOverlayOpen
          ? (isLight
              ? 'inset 0 1px 0 rgba(255, 255, 255, 0.85)'
              : 'inset 0 1px 0 rgba(255, 255, 255, 0.24)')
          : 'none',
      };

  const textColorClass = isLight ? 'text-slate-800' : 'text-zinc-100';
  const fontClass = `font-${appearance.fontFamily || 'system'}`;
  const fontSizeClass = `font-scale-${appearance.fontSize || 'medium'}`;

  // Blur amount as a CSS variable so every glass surface (titlebar, dock,
  // panels, cards, inputs) follows the user's slider — not just the backdrop.
  const glassVars = {
    '--glass-blur': `${blurEnabled ? blurPx : 0}px`,
    '--glass-frost-ratio': frostRatio.toFixed(3),
  } as React.CSSProperties;
  const glassRootStyle = { ...dynamicBgStyle, ...glassVars };

  const baseAuroraOpacity = isClearGlass
    ? 0.06
    : (isLight ? 0.14 : 0.12) + frostRatio * 0.22;
  const scaledAuroraOpacity = Math.min(
    0.85,
    Number((baseAuroraOpacity * auroraMultiplier).toFixed(3))
  );

  const pageAnimClass =
    navDirection === "right"
      ? "page-in-right"
      : navDirection === "left"
      ? "page-in-left"
      : "page-in";

  return (
    <div
      style={glassRootStyle}
      className={`relative h-screen w-screen flex flex-col antialiased selection:bg-[var(--accent)] selection:text-white overflow-hidden select-none transition-[border-radius,border-color,background-color] duration-150 ${fontClass} ${fontSizeClass} ${textColorClass} ${
        isOverlayOpen
          ? 'bg-transparent'
          : isFloatingWindow
          ? 'rounded-[8px] border border-black/[0.08] dark:border-white/[0.16]'
          : 'rounded-none border-none'
      }`}
    >
      {/* Aurora Backdrop — clean Vision prism glow strictly clipped within window shell.
          使用静态径向渐变光晕（无 60fps 无限漂移动画与全屏 filter: blur），
          避免透明窗口 + 多层 backdrop-filter 在静置与后台托盘时持续驱动 GPU 进程重绘。 */}
      {!isOverlayOpen && !isSolid && auroraIntensity !== 'off' && (
        <div
          aria-hidden
          data-testid="app-aurora-backdrop"
          data-aurora-intensity={auroraIntensity}
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
        >
          <div
            data-testid="app-aurora-field"
            className="absolute inset-0 transition-opacity duration-300 aurora-field"
            style={{
              opacity: scaledAuroraOpacity,
              transform: 'scale(1.04)',
              transitionProperty: 'opacity',
              transitionDuration: '300ms',
              transitionTimingFunction: 'ease',
            }}
          >
            {/* 极光双球消费全局 --aurora-blob-1 / --aurora-blob-2 令牌，强度随磨砂滑杆与极光档位联动 */}
            <div
              data-testid="app-aurora-blob-1"
              className="absolute -top-24 -left-20 h-[32rem] w-[32rem] rounded-full aurora-blob pointer-events-none"
              style={{
                backgroundImage: 'var(--aurora-blob-1)',
              }}
            />
            <div
              data-testid="app-aurora-blob-2"
              className="absolute -bottom-24 -right-16 h-[30rem] w-[30rem] rounded-full aurora-blob pointer-events-none"
              style={{
                backgroundImage: 'var(--aurora-blob-2)',
              }}
            />
          </div>
        </div>
      )}

      {/* Subtle Physical Prism Grain Layer — scales with frost intensity */}
      {dwmBlurActive && !isOverlayOpen && (
        <div
          className="glass-noise-tex pointer-events-none absolute inset-0 z-[1]"
          style={{ opacity: Number((0.015 + frostRatio * 0.025).toFixed(3)) }}
        />
      )}

      {/* 无边框透明主窗 8 向缩放热区 */}
      <WindowResizeHandles enabled={isFloatingWindow} />

      {/* Hide the chrome during capture without destroying form/chat/settings
          state. Cancelling a screenshot must preserve the user's input. */}
      <div className={isOverlayOpen ? 'hidden' : 'contents'} aria-hidden={isOverlayOpen || undefined}>
          <TitleBar
            onTriggerCapture={() => setIsOverlayOpen(true)}
            hotkey={settings.hotkey || "F4"}
            onQuickSearch={() => setIsSpotlightOpen((v) => !v)}
            onOpenCommandPalette={() => setIsCommandPaletteOpen((v) => !v)}
            onOpenAbout={() => handleTabChange("about")}
            onRequestClose={handleRequestClose}
            onOpenQuickWindow={handleOpenQuickWindow}
            quickWindowHotkey={quickWindowHotkey}
            isMaximized={isMaximized}
            alwaysOnTop={settings.alwaysOnTop ?? false}
            onToggleAlwaysOnTop={() =>
              useSettingsStore
                .getState()
                .setAlwaysOnTop(!(useSettingsStore.getState().settings.alwaysOnTop ?? false))
            }
            ocrEngineSetting={settings.ocrEngine}
            onClickOcrStatus={goDownloadOcrModels}
            onToggleMaximize={() => {
              if (isTauri()) {
                import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
                  const win = getCurrentWindow();
                  win.toggleMaximize().then(() => win.isMaximized().then(setIsMaximized)).catch(() => {});
                }).catch(() => {});
              } else {
                setIsMaximized((prev) => !prev);
              }
            }}
          />

          {/* Global Hotkey Trigger Toast */}
          {triggerToast && (
            <div className="fixed top-12 left-1/2 -translate-x-1/2 z-[90] flex items-center space-x-2.5 rounded-full px-5 py-2 text-sm font-semibold shadow-xl shadow-black/15 border animate-toast-in lg-panel"
              style={{ background: 'var(--g-surface-solid)', color: 'var(--g-text-1)' }}>
              <Camera className="h-4 w-4" style={{ color: 'var(--accent-text)' }} />
              <span>{triggerToast}</span>
            </div>
          )}

          {/* 主内容区：悬浮玻璃卡岛（宽屏自适应，底部为 Dock 让位留足呼吸空间） */}
          <main
            ref={mainRef}
            className="relative flex-1 min-w-0 overflow-y-auto overflow-x-hidden scrollbar-thin px-4 sm:px-6 pt-2 pb-[116px]"
            style={{ overscrollBehavior: 'contain' }}
          >
            <div hidden={activeTab !== "translate"} className={`${pageAnimClass} mx-auto w-full max-w-[1600px]`}>
              <DualPaneTranslator
                key={`transfer_${transferred.seq}`}
                settings={settings}
                initialText={transferred.text}
                onOpenSettings={() => handleTabChange("settings")}
              />
            </div>
            {activeTab !== "translate" && (
              <Suspense fallback={<div role="status" className="p-4 text-sm text-[var(--g-text-3)]">正在加载页面…</div>}>
                <div
                  key={activeTab}
                  className={`${pageAnimClass} w-full ${
                    activeTab === "ai" ? "h-full" : ""
                  } ${activeTab === "settings" ? "" : "mx-auto max-w-[1600px]"}`}
                >
                  {activeTab === "ai" && <AiChatPanel onOpenSettings={() => handleTabChange("settings")} />}
                  {activeTab === "vocabulary" && <HistoryPanel />}
                  {activeTab === "search" && (
                    <SearchPanel settings={settings} onOpenSettings={() => handleTabChange("settings")} />
                  )}
                  {activeTab === "about" && (
                    <AboutPanel onOpenSettings={() => handleTabChange("settings")} />
                  )}
                  {activeTab === "settings" && (
                    <SettingsDashboard
                      key={`settings-${settingsNavSeq}`}
                      initialCategory={settingsInitialCategory}
                      focusOcrModels={settingsFocusOcr}
                      onInitialApplied={() => {
                        setSettingsInitialCategory(undefined);
                        setSettingsFocusOcr(false);
                      }}
                      onStartCapture={() => setIsOverlayOpen(true)}
                      onTriggerSpotlight={() => setIsSpotlightOpen(true)}
                      onTriggerClipboard={handleTriggerClipboard}
                      onOpenAbout={() => handleTabChange("about")}
                      onToggleWindow={() => {
                        if (isTauri()) void cmdHideMainWindow();
                        else {
                          setTriggerToast("窗口显隐测试仅在桌面端可用");
                          setTimeout(() => setTriggerToast(null), 3000);
                        }
                      }}
                    />
                  )}
                </div>
              </Suspense>
            )}
          </main>

          {/* 底部悬浮 macOS Dock */}
          <div className="pointer-events-none absolute inset-x-0 bottom-4 z-40 flex justify-center">
            <div className="pointer-events-auto">
              <Dock
                activeTab={activeTab}
                onTabChange={handleTabChange}
                onTriggerCapture={() => setIsOverlayOpen(true)}
                onTriggerClipboard={handleTriggerClipboard}
                onTriggerSpotlight={() => setIsSpotlightOpen(true)}
                onOpenCheatSheet={() => setIsCheatSheetOpen(true)}
                onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
                hotkey={settings.hotkey || "F4"}
              />
            </div>
          </div>
      </div>

      {/* Screen Selection & Translation Overlay — 仅在打开时按需挂载，关闭即释放 */}
      {isOverlayOpen && (
        <Suspense fallback={null}>
          <CaptureOverlay
            isOpen={isOverlayOpen}
            openInHoverMode={openInHoverMode}
            onClose={() => {
              setIsOverlayOpen(false);
              setOpenInHoverMode(false);
            }}
            onSendToMainWindow={(text) => {
              setTransferred((t) => ({ text, seq: t.seq + 1 }));
              handleTabChange("translate");
            }}
          />
        </Suspense>
      )}

      {/* 首次使用引导 */}
      {isOnboardingOpen && (
        <Suspense fallback={null}>
          <OnboardingModal isOpen={isOnboardingOpen} onClose={closeOnboarding} />
        </Suspense>
      )}

      {/* 离线 OCR 模型未安装时的新手引导（待首次引导关闭后再弹出，避免双弹窗叠加） */}
      <Suspense fallback={null}>
        <OcrModelGuideModal onGoDownload={goDownloadOcrModels} suppressed={isOnboardingOpen} />
      </Suspense>

      {/* Spotlight Instant Search Float Window */}
      {isSpotlightOpen && (
        <Suspense fallback={null}>
          <SpotlightModal
            isOpen={isSpotlightOpen}
            onClose={() => setIsSpotlightOpen(false)}
            settings={settings}
          />
        </Suspense>
      )}

      {/* 全局命令面板（Ctrl+Shift+P / F2 唤出） */}
      {isCommandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPaletteModal
            isOpen={isCommandPaletteOpen}
            onClose={() => setIsCommandPaletteOpen(false)}
            settings={settings}
            onNavigateTab={handleTabChange}
            onTriggerCapture={triggerCapture}
            onTriggerHover={triggerHover}
            onTriggerSpotlight={triggerSpotlight}
            onTriggerClipboard={triggerClipboard}
            onOpenQuickWindow={handleOpenQuickWindow}
            onOpenCheatSheet={() => setIsCheatSheetOpen(true)}
          />
        </Suspense>
      )}

      {/* 全局快捷键速查表（? / F1 唤出） */}
      {isCheatSheetOpen && (
        <Suspense fallback={null}>
          <CheatSheetModal
            isOpen={isCheatSheetOpen}
            onClose={() => setIsCheatSheetOpen(false)}
          />
        </Suspense>
      )}

      {/* Clipboard Instant Translate Toast */}
      {clipboardPayload && (
        <ClipboardToast
          payload={clipboardPayload}
          onClose={(dismissed) => setClipboardPayload((current) => current === dismissed ? null : current)}
          onDisableWatch={() => setClipboardWatchEnabled(false)}
        />
      )}

      {/* 关闭窗口行为确认弹窗 */}
      {isCloseConfirmOpen && (
        <Suspense fallback={null}>
          <CloseConfirmModal
            isOpen={isCloseConfirmOpen}
            onClose={() => setIsCloseConfirmOpen(false)}
          />
        </Suspense>
      )}

      {/* 自动检查更新与升级弹窗 */}
      {updateModalOpen && (
        <Suspense fallback={null}>
          <UpdateModal
            isOpen={updateModalOpen}
            onClose={() => setUpdateModalOpen(false)}
            updateInfo={pendingUpdate}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
