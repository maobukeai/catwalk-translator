import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { WindowResizeHandles } from "../components/Common/WindowResizeHandles";
import { CheatSheetModal } from "../components/Overlay/CheatSheetModal";
import { PinWindowApp } from "../components/Pin/PinWindow";
import App from "../App";
import * as tauriService from "../services/tauri";
import { useSettingsStore } from "../stores/useSettingsStore";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";

const mockStartResizeDragging = vi.fn().mockResolvedValue(undefined);
const mockStartDragging = vi.fn().mockResolvedValue(undefined);

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startResizeDragging: mockStartResizeDragging,
    startDragging: mockStartDragging,
    isMaximized: vi.fn().mockResolvedValue(false),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    minimize: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    onMoved: vi.fn().mockResolvedValue(() => {}),
    onFocusChanged: vi.fn().mockResolvedValue(() => {}),
    outerPosition: vi.fn().mockResolvedValue({ x: 100, y: 100 }),
    outerSize: vi.fn().mockResolvedValue({ width: 460, height: 520 }),
    scaleFactor: vi.fn().mockResolvedValue(1),
    setSize: vi.fn().mockResolvedValue(undefined),
    setPosition: vi.fn().mockResolvedValue(undefined),
  }),
  currentMonitor: vi.fn().mockResolvedValue(null),
  LogicalSize: class LogicalSize {
    constructor(public width: number, public height: number) {}
  },
  PhysicalPosition: class PhysicalPosition {
    constructor(public x: number, public y: number) {}
  },
}));

describe("Desktop Shell Upgrade Test Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("catwalk_onboarding_v1", "1");
    useSettingsStore.setState({
      settings: structuredClone(DEFAULT_SETTINGS),
      initialSettings: structuredClone(DEFAULT_SETTINGS),
      isDirty: false,
    });
    vi.spyOn(tauriService, "cmdGetSettings").mockImplementation(async () =>
      structuredClone(useSettingsStore.getState().settings)
    );
    vi.spyOn(tauriService, "cmdSaveSettings").mockResolvedValue(undefined);
    vi.spyOn(tauriService, "cmdSetWindowBlur").mockResolvedValue(undefined);
    vi.spyOn(tauriService, "cmdGetOcrEngineStatus").mockResolvedValue({
      status: "ready",
      detail: "Rust 原生 PP-OCRv6 引擎已就绪",
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("WindowResizeHandles renders 8 invisible handles only when enabled and invokes startResizeDragging in Tauri", () => {
    const isTauriSpy = vi.spyOn(tauriService, "isTauri").mockReturnValue(true);

    const { rerender } = render(<WindowResizeHandles enabled={false} />);
    expect(screen.queryByTestId("window-resize-North")).not.toBeInTheDocument();

    rerender(<WindowResizeHandles enabled={true} />);
    const directions = [
      "North",
      "South",
      "East",
      "West",
      "NorthEast",
      "NorthWest",
      "SouthEast",
      "SouthWest",
    ] as const;

    for (const dir of directions) {
      const handle = screen.getByTestId(`window-resize-${dir}`);
      expect(handle).toBeInTheDocument();
      fireEvent.mouseDown(handle, { button: 0 });
      expect(mockStartResizeDragging).toHaveBeenCalledWith(dir);
    }

    // Right-click must not trigger resize
    mockStartResizeDragging.mockClear();
    fireEvent.mouseDown(screen.getByTestId("window-resize-SouthEast"), { button: 2 });
    expect(mockStartResizeDragging).not.toHaveBeenCalled();

    isTauriSpy.mockRestore();
  });

  it("App consumes appearance.enableTransparency and appearance.windowOpacity smoothly", async () => {
    const extractAlpha = (bg: string): number => {
      const m = bg.match(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*([0-9.]+)\s*\)/);
      return m ? parseFloat(m[1]) : 1;
    };

    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        appearance: {
          ...DEFAULT_SETTINGS.appearance!,
          enableBlur: true,
          blurAmount: 24,
          enableTransparency: true,
          windowOpacity: 40,
        },
      },
    });
    const { container } = render(<App />);
    const rootEl = container.firstElementChild as HTMLElement;
    const alpha40 = extractAlpha(rootEl.style.backgroundColor);

    await act(async () => {
      useSettingsStore.getState().setWindowOpacity(85);
    });
    const alpha85 = extractAlpha(rootEl.style.backgroundColor);

    await act(async () => {
      useSettingsStore.getState().setWindowOpacity(100);
    });
    const alpha100 = extractAlpha(rootEl.style.backgroundColor);

    await act(async () => {
      useSettingsStore.getState().setWindowOpacity(50);
      useSettingsStore.getState().setEnableTransparency(false);
    });
    const alphaDisabled = extractAlpha(rootEl.style.backgroundColor);

    expect(alpha40).toBeLessThan(alpha85);
    expect(alpha85).toBeLessThan(alpha100);
    expect(alphaDisabled).toBeGreaterThanOrEqual(0.9);
    expect(rootEl.style.getPropertyValue("--glass-blur")).toBe("24px");
  });

  it("App handles Ctrl+K, Ctrl+,, Alt+1..5 and does not hijack F4 when capture hotkey is rebound", async () => {
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        hotkey: "Ctrl+Alt+A",
        captureHotkeyEnabled: true,
      },
    });

    render(<App />);
    await screen.findByRole("textbox", { name: "原文输入" });

    // Rebound capture hotkey: F4 must NOT open capture overlay
    fireEvent.keyDown(window, { key: "F4", code: "F4" });
    expect(screen.queryByText(/猫步划词/)).not.toBeInTheDocument();

    // Ctrl+, switches to Settings
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    await screen.findByTestId("settings-workspace-sidebar");

    // Alt+1 switches back to Translate
    fireEvent.keyDown(window, { key: "1", altKey: true });
    await screen.findByRole("textbox", { name: "原文输入" });

    // Typing inside input: Alt+5 must NOT switch away
    const input = screen.getByRole("textbox", { name: "原文输入" });
    fireEvent.keyDown(input, { key: "5", altKey: true });
    expect(screen.getByRole("textbox", { name: "原文输入" })).toBeVisible();

    // Ctrl+K toggles Spotlight modal
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByTestId("spotlight-shell")).toBeInTheDocument();
    });
  });

  it("App handles catwalk:open-in-translator, catwalk:ask-ai and request-close-confirm event bus", async () => {
    const showMainSpy = vi.spyOn(tauriService, "cmdShowMainWindow").mockResolvedValue(undefined);
    const aiReadySpy = vi.fn();
    window.addEventListener("catwalk:ai-context-ready", aiReadySpy);

    render(<App />);
    await screen.findByRole("textbox", { name: "原文输入" });

    // Switch to settings first so we verify open-in-translator switches back to translate
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    await screen.findByTestId("settings-workspace-sidebar");

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("catwalk:open-in-translator", {
          detail: { text: "Subsurface Scattering" },
        })
      );
    });
    const input = await screen.findByRole("textbox", { name: "原文输入" });
    expect(input).toHaveValue("Subsurface Scattering");

    // catwalk:ask-ai persists pending context, switches to AI tab and dispatches ai-context-ready
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("catwalk:ask-ai", {
          detail: { source: "Ambient Occlusion", translation: "环境光遮蔽" },
        })
      );
    });
    expect(JSON.parse(sessionStorage.getItem("catwalk_pending_ai_context") || "{}")).toEqual({
      source: "Ambient Occlusion",
      translation: "环境光遮蔽",
    });
    expect(aiReadySpy).toHaveBeenCalledTimes(1);

    // request-close-confirm DOM fallback opens CloseConfirmModal
    await act(async () => {
      window.dispatchEvent(new CustomEvent("request-close-confirm"));
    });
    expect(await screen.findByText("关闭窗口时希望做什么？")).toBeInTheDocument();

    window.removeEventListener("catwalk:ai-context-ready", aiReadySpy);
    showMainSpy.mockRestore();
  });

  it("CheatSheetModal includes main window shortcuts while retaining all 4 category testIds", () => {
    render(<CheatSheetModal isOpen={true} onClose={vi.fn()} />);

    expect(screen.getByTestId("category-selection")).toBeInTheDocument();
    expect(screen.getByTestId("category-card")).toBeInTheDocument();
    expect(screen.getByTestId("category-channel")).toBeInTheDocument();
    expect(screen.getByTestId("category-help")).toBeInTheDocument();

    const helpCard = screen.getByTestId("category-help");
    expect(helpCard).toHaveTextContent("Spotlight 查词");
    expect(helpCard).toHaveTextContent("打开系统设置");
    expect(helpCard).toHaveTextContent("立即重译");
    expect(helpCard).toHaveTextContent("互换语种");
  });

  it("PinWindow mounts WindowResizeHandles when expanded and hides them when collapsed", async () => {
    window.location.hash = "#pin=quick";
    vi.spyOn(tauriService, "cmdGetPinPayload").mockResolvedValue({
      id: "quick",
      title: "贴图",
      blocks: [{ original: "Normal Map", translated: "法线贴图", sourceTier: "Preset" }],
      x: 100,
      y: 100,
      width: 460,
      height: 520,
    });

    render(<PinWindowApp />);
    expect(await screen.findByTestId("window-resize-SouthEast")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("pin-collapse"));
    expect(screen.queryByTestId("window-resize-SouthEast")).not.toBeInTheDocument();
  });
});
