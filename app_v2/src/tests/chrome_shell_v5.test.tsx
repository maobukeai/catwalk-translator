import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, act } from "@testing-library/react";
import { TitleBar } from "../components/TitleBar";
import { Dock, DOCK_COMPACT_STORAGE_KEY } from "../components/Dock";
import {
  CommandPaletteModal,
  RECENT_COMMANDS_STORAGE_KEY,
} from "../components/CommandPaletteModal";
import { useSettingsStore } from "../stores/useSettingsStore";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import {
  ACCENT_PALETTES,
  ACCENT_STORAGE_KEY,
  applyAccentToDocument,
  readAccentPreference,
} from "../hooks/useAppAccent";
import * as tauriService from "../services/tauri";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: vi.fn().mockResolvedValue(undefined),
    isMaximized: vi.fn().mockResolvedValue(false),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    minimize: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
  }),
}));

describe("Wave 5 Chrome Shell Upgrade (TitleBar, Dock, CommandPaletteModal)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    applyAccentToDocument({ accent: "ocean", auroraIntensity: "balanced" });
    useSettingsStore.setState({
      settings: structuredClone(DEFAULT_SETTINGS),
      initialSettings: structuredClone(DEFAULT_SETTINGS),
      isDirty: false,
      hasLoadedSettings: true,
      isLoading: false,
    });
    vi.spyOn(tauriService, "cmdSaveSettings").mockResolvedValue(undefined);
    vi.spyOn(tauriService, "cmdSetWindowBlur").mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  // ── 1. TitleBar 主题一键循环 + 6 色强调色气泡点 + 纯净不变量 ──────────────────
  describe("TitleBar theme cycle, accent dot popover & purity invariant", () => {
    it("keeps no-props <TitleBar /> pure without utility pill controls", () => {
      render(<TitleBar />);

      expect(screen.getByAltText("猫步翻译")).toBeInTheDocument();
      expect(screen.getByTestId("titlebar-ocr-status")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "最小化窗口" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "最大化窗口" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "关闭窗口" })).toBeInTheDocument();

      expect(screen.queryByTestId("titlebar-theme-cycle-btn")).not.toBeInTheDocument();
      expect(screen.queryByTestId("titlebar-accent-dot")).not.toBeInTheDocument();
    });

    it("cycles theme mode light -> dark -> system -> light via titlebar-theme-cycle-btn", () => {
      useSettingsStore.setState({
        settings: {
          ...structuredClone(DEFAULT_SETTINGS),
          appearance: {
            ...DEFAULT_SETTINGS.appearance!,
            theme: "light",
          },
        },
      });

      render(<TitleBar onOpenAbout={vi.fn()} />);

      const themeBtn = screen.getByTestId("titlebar-theme-cycle-btn");
      expect(themeBtn).toHaveAttribute("data-theme-mode", "light");

      // light -> dark
      fireEvent.click(themeBtn);
      expect(useSettingsStore.getState().settings.appearance?.theme).toBe("dark");
      expect(screen.getByTestId("titlebar-theme-cycle-btn")).toHaveAttribute(
        "data-theme-mode",
        "dark"
      );

      // dark -> system
      fireEvent.click(screen.getByTestId("titlebar-theme-cycle-btn"));
      expect(useSettingsStore.getState().settings.appearance?.theme).toBe("system");
      expect(screen.getByTestId("titlebar-theme-cycle-btn")).toHaveAttribute(
        "data-theme-mode",
        "system"
      );

      // system -> light
      fireEvent.click(screen.getByTestId("titlebar-theme-cycle-btn"));
      expect(useSettingsStore.getState().settings.appearance?.theme).toBe("light");
      expect(screen.getByTestId("titlebar-theme-cycle-btn")).toHaveAttribute(
        "data-theme-mode",
        "light"
      );
    });

    it("opens compact 6-swatch accent popover, switches accent globally, and removes hardcoded sky/blue/indigo classes", () => {
      useSettingsStore.setState({
        settings: {
          ...structuredClone(DEFAULT_SETTINGS),
          appearance: {
            ...DEFAULT_SETTINGS.appearance!,
            theme: "dark",
          },
        },
      });

      const { container } = render(
        <TitleBar
          alwaysOnTop={true}
          onToggleAlwaysOnTop={vi.fn()}
          onOpenQuickWindow={vi.fn()}
          onQuickSearch={vi.fn()}
          onOpenCommandPalette={vi.fn()}
          onOpenAbout={vi.fn()}
        />
      );

      // Ensure no legacy hardcoded sky/blue/indigo Tailwind classes remain in TitleBar
      const html = container.innerHTML;
      expect(html).not.toMatch(/\b(?:bg|text|ring)-(?:sky|blue|indigo)-/);

      // Active alwaysOnTop button uses accent tokens
      const pinBtn = screen.getByRole("button", { name: "取消窗口置顶" });
      expect(pinBtn.className).toContain("var(--accent-soft)");
      expect(pinBtn.className).toContain("var(--accent-text)");

      // Accent dot popover
      const accentDot = screen.getByTestId("titlebar-accent-dot");
      expect(accentDot).toHaveAttribute("data-accent", "ocean");
      expect(screen.queryByTestId("titlebar-accent-popover")).not.toBeInTheDocument();

      fireEvent.click(accentDot);
      const popover = screen.getByTestId("titlebar-accent-popover");
      expect(popover).toBeInTheDocument();

      // All 6 palettes present
      for (const palette of ACCENT_PALETTES) {
        expect(
          within(popover).getByTestId(`titlebar-accent-option-${palette.id}`)
        ).toBeInTheDocument();
      }

      // Select rose palette
      fireEvent.click(screen.getByTestId("titlebar-accent-option-rose"));
      expect(screen.queryByTestId("titlebar-accent-popover")).not.toBeInTheDocument();
      expect(screen.getByTestId("titlebar-accent-dot")).toHaveAttribute("data-accent", "rose");
      expect(document.documentElement.dataset.accent).toBe("rose");
      expect(readAccentPreference().accent).toBe("rose");
      expect(JSON.parse(localStorage.getItem(ACCENT_STORAGE_KEY) || "{}").accent).toBe("rose");

      // Reopen and close with Escape
      fireEvent.click(screen.getByTestId("titlebar-accent-dot"));
      expect(screen.getByTestId("titlebar-accent-popover")).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("titlebar-accent-popover")).not.toBeInTheDocument();
    });
  });

  // ── 2. Dock 紧凑/标准双尺寸切换与持久化 ───────────────────────────────────────
  describe("Dock compact/standard size toggle & persistence", () => {
    const baseDockProps = {
      activeTab: "ai" as const,
      onTabChange: vi.fn(),
      onTriggerCapture: vi.fn(),
      onTriggerClipboard: vi.fn(),
      onTriggerSpotlight: vi.fn(),
      onOpenCheatSheet: vi.fn(),
      onOpenCommandPalette: vi.fn(),
    };

    it("toggles compact mode via context menu, persists to localStorage, and updates indicator geometry", () => {
      const { container, unmount } = render(<Dock {...baseDockProps} />);

      const nav = screen.getByRole("navigation", { name: "主导航" });
      expect(nav).toHaveAttribute("data-compact", "false");

      const indicator = container.querySelector(".dock-indicator") as HTMLElement;
      expect(indicator.style.width).toBe("42px");
      expect(indicator.style.height).toBe("42px");
      // activeTab = "ai" (index 2): standard left = 12 + 2 * (42 + 8) = 112px
      expect(indicator.style.transform).toBe("translate3d(112px, 8px, 0)");

      // Right-click Dock -> click compact menuitem
      fireEvent.contextMenu(nav);
      const compactItem = screen.getByTestId("dock-compact-menuitem");
      expect(compactItem).toHaveTextContent("切换紧凑/标准尺寸");
      fireEvent.click(compactItem);

      expect(nav).toHaveAttribute("data-compact", "true");
      expect(localStorage.getItem(DOCK_COMPACT_STORAGE_KEY)).toBe("true");
      expect(indicator.style.width).toBe("34px");
      expect(indicator.style.height).toBe("34px");
      // activeTab = "ai" (index 2): compact left = 8 + 2 * (34 + 5) = 86px
      expect(indicator.style.transform).toBe("translate3d(86px, 5px, 0)");

      // Remount restores persisted compact state
      unmount();
      const remounted = render(<Dock {...baseDockProps} />);
      const restoredNav = screen.getByRole("navigation", { name: "主导航" });
      expect(restoredNav).toHaveAttribute("data-compact", "true");
      const restoredIndicator = remounted.container.querySelector(".dock-indicator") as HTMLElement;
      expect(restoredIndicator.style.width).toBe("34px");

      // Toggle back to standard mode
      fireEvent.contextMenu(restoredNav);
      fireEvent.click(screen.getByTestId("dock-compact-menuitem"));
      expect(restoredNav).toHaveAttribute("data-compact", "false");
      expect(localStorage.getItem(DOCK_COMPACT_STORAGE_KEY)).toBe("false");
      expect(restoredIndicator.style.width).toBe("42px");
    });
  });

  // ── 3. CommandPaletteModal 最近执行置顶记忆 + 强调色/极光强度命令 ──────────────
  describe("CommandPaletteModal recent commands memory & accent/aurora commands", () => {
    const createPaletteProps = (overrides: Partial<React.ComponentProps<typeof CommandPaletteModal>> = {}) => ({
      isOpen: true,
      onClose: vi.fn(),
      settings: structuredClone(DEFAULT_SETTINGS),
      onNavigateTab: vi.fn(),
      onTriggerCapture: vi.fn(),
      onTriggerHover: vi.fn(),
      onTriggerSpotlight: vi.fn(),
      onTriggerClipboard: vi.fn(),
      onOpenQuickWindow: vi.fn(),
      onOpenCheatSheet: vi.fn(),
      ...overrides,
    });

    it("records up to 5 recent executed commands in localStorage and pins cmd-recent-group when query is empty", () => {
      const props = createPaletteProps();
      const { rerender } = render(<CommandPaletteModal {...props} />);

      // Initially no recent group
      expect(screen.queryByTestId("cmd-recent-group")).not.toBeInTheDocument();

      // Execute 6 distinct commands (only latest 5 should be kept)
      const idsToRun = [
        "nav-translate",
        "nav-search",
        "nav-ai",
        "nav-vocabulary",
        "nav-settings",
        "nav-about",
      ];

      for (const id of idsToRun) {
        fireEvent.click(screen.getByTestId(`cmd-item-${id}`));
        // Reopen palette
        rerender(<CommandPaletteModal {...props} isOpen={false} />);
        rerender(<CommandPaletteModal {...props} isOpen={true} />);
      }

      const persisted = JSON.parse(localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY) || "[]");
      expect(persisted).toEqual([
        "nav-about",
        "nav-settings",
        "nav-vocabulary",
        "nav-ai",
        "nav-search",
      ]);

      // Empty query renders 最近执行 at top with 5 items in MRU order
      const recentGroup = screen.getByTestId("cmd-recent-group");
      expect(recentGroup).toHaveTextContent("最近执行");
      const recentOptions = within(recentGroup).getAllByRole("option");
      expect(recentOptions).toHaveLength(5);
      expect(recentOptions[0]).toHaveAttribute("data-command-id", "nav-about");
      expect(recentOptions[4]).toHaveAttribute("data-command-id", "nav-search");

      // Typing a query hides 最近执行 group
      const input = screen.getByTestId("command-palette-input");
      fireEvent.change(input, { target: { value: "翻译" } });
      expect(screen.queryByTestId("cmd-recent-group")).not.toBeInTheDocument();

      // Executing fallback command must NOT pollute recent list
      fireEvent.click(screen.getByTestId("cmd-fallback-translate"));
      const afterFallback = JSON.parse(localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY) || "[]");
      expect(afterFallback).toEqual([
        "nav-about",
        "nav-settings",
        "nav-vocabulary",
        "nav-ai",
        "nav-search",
      ]);
    });

    it("executes all 6 accent palette commands and aurora intensity commands immediately via useAppAccent", () => {
      const props = createPaletteProps();
      const { rerender } = render(<CommandPaletteModal {...props} />);

      const expectedLabels: Record<string, string> = {
        ocean: "切换强调色：海洋蓝",
        violet: "切换强调色：星云紫",
        emerald: "切换强调色：翡翠绿",
        amber: "切换强调色：琥珀金",
        rose: "切换强调色：樱花玫",
        graphite: "切换强调色：钛晶灰",
      };

      for (const [paletteId, expectedTitle] of Object.entries(expectedLabels)) {
        const btn = screen.getByTestId(`cmd-item-accent-${paletteId}`);
        expect(btn).toHaveTextContent(expectedTitle);
        act(() => {
          fireEvent.click(btn);
        });
        expect(document.documentElement.dataset.accent).toBe(paletteId);
        expect(readAccentPreference().accent).toBe(paletteId);

        rerender(<CommandPaletteModal {...props} isOpen={false} />);
        rerender(<CommandPaletteModal {...props} isOpen={true} />);
      }

      // Aurora intensity: 关闭 & 绚丽
      const offBtn = screen.getByTestId("cmd-item-aurora-off");
      expect(offBtn).toHaveTextContent("极光流光：关闭");
      act(() => {
        fireEvent.click(offBtn);
      });
      expect(document.documentElement.dataset.aurora).toBe("off");
      expect(readAccentPreference().auroraIntensity).toBe("off");

      rerender(<CommandPaletteModal {...props} isOpen={false} />);
      rerender(<CommandPaletteModal {...props} isOpen={true} />);

      const vividBtn = screen.getByTestId("cmd-item-aurora-vivid");
      expect(vividBtn).toHaveTextContent("极光流光：绚丽");
      act(() => {
        fireEvent.click(vividBtn);
      });
      expect(document.documentElement.dataset.aurora).toBe("vivid");
      expect(readAccentPreference().auroraIntensity).toBe("vivid");
    });
  });
});
