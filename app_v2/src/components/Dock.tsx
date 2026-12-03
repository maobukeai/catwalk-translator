import React, { useEffect, useRef, useState } from "react";
import {
  Languages,
  Search,
  BookMarked,
  Settings,
  Camera,
  Bot,
  Clipboard,
  Keyboard,
  Zap,
  Command,
} from "lucide-react";
import { useSettingsStore } from "../stores/useSettingsStore";

export type AppTab = "translate" | "search" | "vocabulary" | "settings" | "ai" | "about";

interface DockProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  onTriggerCapture: () => void;
  onTriggerClipboard: () => void;
  onTriggerSpotlight: () => void;
  onOpenCheatSheet: () => void;
  onOpenCommandPalette?: () => void;
  hotkey?: string;
}

const DOCK_ITEMS: { id: AppTab; label: string; icon: React.ElementType }[] = [
  { id: "translate", label: "翻译器", icon: Languages },
  { id: "search", label: "查词", icon: Search },
  { id: "ai", label: "AI 对话", icon: Bot },
  { id: "vocabulary", label: "生词本", icon: BookMarked },
  { id: "settings", label: "系统设置", icon: Settings },
];

/** 右键快捷菜单动作 */
const CONTEXT_ACTIONS = [
  { id: "command-palette", label: "全局命令面板", icon: Command },
  { id: "capture", label: "截图翻译", icon: Camera },
  { id: "clipboard", label: "剪贴板翻译", icon: Clipboard },
  { id: "spotlight", label: "Spotlight 查词", icon: Zap },
  { id: "cheatsheet", label: "快捷键速查表", icon: Keyboard },
] as const;

export const Dock: React.FC<DockProps> = ({
  activeTab,
  onTabChange,
  onTriggerCapture,
  onTriggerClipboard,
  onTriggerSpotlight,
  onOpenCheatSheet,
  onOpenCommandPalette,
  hotkey = "F4",
}) => {
  const { settings } = useSettingsStore();
  const [menuOpen, setMenuOpen] = useState(false);
  const [isStretching, setIsStretching] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const prevTabRef = useRef<AppTab>(activeTab);

  // 点击 Dock 外部时关闭右键菜单
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (!dockRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menuOpen]);

  const hotkeyTip = (id: AppTab): string => {
    if (id === "translate") return settings.toggleWindowHotkey || "Alt+Q";
    if (id === "search") return settings.spotlightHotkey || "Alt+Space";
    if (id === "vocabulary") return "Ctrl+D 收藏";
    return "";
  };

  const handleContextAction = (id: typeof CONTEXT_ACTIONS[number]["id"]) => {
    setMenuOpen(false);
    if (id === "command-palette") onOpenCommandPalette?.();
    else if (id === "capture") onTriggerCapture();
    else if (id === "clipboard") onTriggerClipboard();
    else if (id === "spotlight") onTriggerSpotlight();
    else if (id === "cheatsheet") onOpenCheatSheet();
  };

  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicatorStyle, setIndicatorStyle] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
    visible: boolean;
  }>(() => {
    const activeIndex = DOCK_ITEMS.findIndex((item) => item.id === activeTab);
    return {
      left: activeIndex >= 0 ? 12 + activeIndex * (42 + 8) : 12,
      top: 8,
      width: 42,
      height: 42,
      visible: activeIndex >= 0,
    };
  });

  const updateIndicator = () => {
    const activeEl = itemRefs.current[activeTab];
    if (activeEl && activeEl.offsetWidth > 0) {
      setIndicatorStyle({
        left: activeEl.offsetLeft,
        top: activeEl.offsetTop,
        width: activeEl.offsetWidth,
        height: activeEl.offsetHeight || 42,
        visible: true,
      });
    } else {
      const activeIndex = DOCK_ITEMS.findIndex((item) => item.id === activeTab);
      if (activeIndex >= 0) {
        setIndicatorStyle({
          left: 12 + activeIndex * (42 + 8),
          top: 8,
          width: 42,
          height: 42,
          visible: true,
        });
      } else {
        setIndicatorStyle((prev) => ({ ...prev, visible: false }));
      }
    }
  };

  useEffect(() => {
    updateIndicator();
    if (prevTabRef.current !== activeTab) {
      prevTabRef.current = activeTab;
      setIsStretching(true);
      const timer = setTimeout(() => setIsStretching(false), 140);
      return () => clearTimeout(timer);
    }
  }, [activeTab]);

  useEffect(() => {
    window.addEventListener("resize", updateIndicator);
    return () => window.removeEventListener("resize", updateIndicator);
  }, [activeTab]);

  // macOS 高斯衰减磁力波浪（直接写入 CSS 变量，零 React 重渲染）
  const handleDockMouseMove = (e: React.MouseEvent<HTMLElement>) => {
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      return;
    }
    const cursorX = e.clientX;
    for (const btn of buttonRefs.current) {
      if (!btn) continue;
      const rect = btn.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const dist = Math.abs(cursorX - centerX);
      const factor = Math.exp(-(dist * dist) / 3000);
      const ty = (-9 * factor).toFixed(2);
      const scale = (1 + 0.32 * factor).toFixed(3);
      btn.style.setProperty("--mag-ty", `${ty}px`);
      btn.style.setProperty("--mag-scale", scale);
    }
  };

  const handleDockMouseLeave = () => {
    for (const btn of buttonRefs.current) {
      if (!btn) continue;
      btn.style.setProperty("--mag-ty", "0px");
      btn.style.setProperty("--mag-scale", "1");
    }
  };

  const indicatorPos = `translate3d(${indicatorStyle.left}px, ${indicatorStyle.top}px, 0)`;

  return (
    <div ref={dockRef} className="relative">
      {/* 右键快捷菜单（悬浮于 Dock 上方） */}
      {menuOpen && (
        <div className="dock-menu tooltip-pop flex flex-col" role="menu">
          {CONTEXT_ACTIONS.map((action) => {
            const Icon = action.icon;
            return (
              <button
                key={action.id}
                type="button"
                role="menuitem"
                onClick={() => handleContextAction(action.id)}
                className="flex items-center gap-2.5 px-3.5 py-2 text-left text-[12px] font-medium rounded-lg mx-1 transition cursor-pointer hover:bg-[var(--g-surface-2)] hover:text-[var(--accent-text)]"
                style={{ color: "var(--g-text-1)" }}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{action.label}</span>
              </button>
            );
          })}
        </div>
      )}

      <nav
        className="dock"
        aria-label="主导航"
        onMouseMove={handleDockMouseMove}
        onMouseLeave={handleDockMouseLeave}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuOpen((v) => !v);
        }}
      >
        {/* 丝滑果冻滑动高亮滑块与底部发光指示条 */}
        <div
          className={`dock-indicator ${isStretching ? "is-stretching" : ""}`}
          style={{
            "--dock-ind-pos": indicatorPos,
            transform: indicatorPos,
            width: `${indicatorStyle.width}px`,
            height: `${indicatorStyle.height}px`,
            opacity: indicatorStyle.visible ? 1 : 0,
          } as React.CSSProperties}
          aria-hidden
        >
          <span className="dock-dot" />
        </div>

        {DOCK_ITEMS.map((item, idx) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          const tip = hotkeyTip(item.id);
          return (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[item.id] = el;
                buttonRefs.current[idx] = el;
              }}
              type="button"
              onClick={() => onTabChange(item.id)}
              data-active={isActive}
              className="dock-item"
              aria-label={item.label}
              aria-current={isActive ? "page" : undefined}
            >
              <Icon className="h-[19px] w-[19px]" strokeWidth={isActive ? 2.2 : 1.9} />
              <span className="dock-tip">
                {item.label}
                {tip && <kbd>{tip}</kbd>}
              </span>
            </button>
          );
        })}

        <span className="dock-sep" aria-hidden />

        {/* 截图划词翻译 CTA（强调色） */}
        <button
          ref={(el) => {
            buttonRefs.current[DOCK_ITEMS.length] = el;
          }}
          type="button"
          onClick={onTriggerCapture}
          className="dock-item dock-cta"
          aria-label="划词翻译"
          title={`开启截图划词翻译选区（${hotkey} / F4）`}
        >
          <Camera className="h-[19px] w-[19px]" strokeWidth={2.1} />
          <span className="dock-tip">
            划词翻译
            <kbd>{hotkey}</kbd>
          </span>
        </button>
      </nav>
    </div>
  );
};
