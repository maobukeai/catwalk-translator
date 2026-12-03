import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act, within } from "@testing-library/react";
import App from "../App";
import { CheatSheetModal } from "../components/Overlay/CheatSheetModal";
import { LookupPopupApp, type LookupPayload } from "../components/Lookup/LookupPopup";
import { ClipboardToast } from "../components/ClipboardToast";
import * as tauriService from "../services/tauri";
import * as ttsService from "../services/tts";
import { useSettingsStore } from "../stores/useSettingsStore";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import { createMockIpcHarness, getActiveHarness } from "./harness/tauriIpcMock";
import type { PinPayload, UserGlossaryEntry } from "../services/types";

const eventListeners = vi.hoisted(() => new Map<string, (ev: { payload: any }) => void>());

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: any }) => void) => {
    eventListeners.set(eventName, cb);
    return () => {
      eventListeners.delete(eventName);
    };
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startResizeDragging: vi.fn().mockResolvedValue(undefined),
    startDragging: vi.fn().mockResolvedValue(undefined),
    isMaximized: vi.fn().mockResolvedValue(false),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    minimize: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  }),
}));

describe("Wave 3 Command Hub & Desktop Shell v3 Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    eventListeners.clear();
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("catwalk_onboarding_v1", "1");
    useSettingsStore.setState({
      settings: structuredClone(DEFAULT_SETTINGS),
      initialSettings: structuredClone(DEFAULT_SETTINGS),
      isDirty: false,
      hasLoadedSettings: true,
      isLoading: false,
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
    vi.spyOn(tauriService, "cmdGetCustomGlossary").mockResolvedValue([]);
    vi.spyOn(tauriService, "cmdCheckAppUpdate").mockResolvedValue({
      has_update: false,
      current_version: "2.0.0",
      latest: null,
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).__TAURI_INTERNALS__;
    localStorage.clear();
    sessionStorage.clear();
  });

  // ── 1. CommandPaletteModal 唤出入口与 Ctrl+K 不变量 ─────────────────────────────
  describe("CommandPaletteModal triggers & invariants", () => {
    it("opens via Ctrl+Shift+P, Cmd+Shift+P, F2 (non-typing), TitleBar button, and Dock context menu while keeping Ctrl+K for Spotlight", async () => {
      render(<App />);
      await screen.findByRole("textbox", { name: "原文输入" });

      // 1) Ctrl+K must still open Spotlight (NOT Command Palette)
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      expect(await screen.findByTestId("spotlight-shell")).toBeInTheDocument();
      expect(screen.queryByTestId("command-palette-modal")).not.toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByTestId("spotlight-shell")).not.toBeInTheDocument();
      });

      // 2) Ctrl+Shift+P opens Command Palette with 20+ commands
      fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true });
      const modal = await screen.findByTestId("command-palette-modal");
      expect(modal).toHaveAttribute("role", "dialog");
      expect(modal).toHaveAttribute("aria-label", "全局命令面板");
      const options = within(modal).getAllByRole("option");
      expect(options.length).toBeGreaterThanOrEqual(20);

      // Escape closes it
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByTestId("command-palette-modal")).not.toBeInTheDocument();
      });

      // 3) Cmd+Shift+P opens and clicking backdrop closes
      fireEvent.keyDown(window, { key: "p", metaKey: true, shiftKey: true });
      expect(await screen.findByTestId("command-palette-modal")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("command-palette-backdrop"));
      await waitFor(() => {
        expect(screen.queryByTestId("command-palette-modal")).not.toBeInTheDocument();
      });

      // 4) F2 inside input does NOT open; F2 outside input opens
      const sourceInput = screen.getByRole("textbox", { name: "原文输入" });
      fireEvent.keyDown(sourceInput, { key: "F2" });
      expect(screen.queryByTestId("command-palette-modal")).not.toBeInTheDocument();

      fireEvent.keyDown(window, { key: "F2" });
      expect(await screen.findByTestId("command-palette-modal")).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });

      // 5) TitleBar button triggers Command Palette
      const titleBarBtn = screen.getByTestId("titlebar-command-palette-btn");
      fireEvent.click(titleBarBtn);
      expect(await screen.findByTestId("command-palette-modal")).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });

      // 6) Dock right-click context menu contains 「全局命令面板」 and opens it
      const dockNav = screen.getByRole("navigation", { name: "主导航" });
      fireEvent.contextMenu(dockNav);
      const menuItem = await screen.findByRole("menuitem", { name: "全局命令面板" });
      fireEvent.click(menuItem);
      expect(await screen.findByTestId("command-palette-modal")).toBeInTheDocument();
    });
  });

  // ── 2. CommandPaletteModal 检索、键盘导航、设置直达与快捷投递 ──────────────────
  describe("CommandPaletteModal search, keyboard navigation, settings jump & fallbacks", () => {
    it("supports fuzzy search, ArrowDown/ArrowUp keyboard navigation, Enter execution, and theme/window toggles", async () => {
      render(<App />);
      await screen.findByRole("textbox", { name: "原文输入" });

      fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
      const input = await screen.findByTestId("command-palette-input");

      // Search for dark theme and navigate via ArrowDown / ArrowUp
      fireEvent.change(input, { target: { value: "深色" } });
      const darkBtn = screen.getByTestId("cmd-item-theme-dark");
      expect(darkBtn).toHaveAttribute("data-selected", "true");

      // ArrowDown moves selection to fallback-translate, ArrowUp returns to theme-dark
      fireEvent.keyDown(window, { key: "ArrowDown" });
      expect(screen.getByTestId("cmd-fallback-translate")).toHaveAttribute("data-selected", "true");
      fireEvent.keyDown(window, { key: "ArrowUp" });
      expect(darkBtn).toHaveAttribute("data-selected", "true");

      // Press Enter to execute theme switch and auto-close
      fireEvent.keyDown(window, { key: "Enter" });
      await waitFor(() => {
        expect(screen.queryByTestId("command-palette-modal")).not.toBeInTheDocument();
      });
      expect(useSettingsStore.getState().settings.appearance?.theme).toBe("dark");

      // Toggle Always on Top via command palette
      fireEvent.click(screen.getByTestId("titlebar-command-palette-btn"));
      const input2 = await screen.findByTestId("command-palette-input");
      fireEvent.change(input2, { target: { value: "aot" } });
      fireEvent.click(screen.getByTestId("cmd-item-toggle-always-on-top"));
      expect(useSettingsStore.getState().settings.alwaysOnTop).toBe(true);
    });

    it("jumps directly to glossary settings category via catwalk:open-settings-category and switches categories while already in settings", async () => {
      const eventSpy = vi.fn();
      window.addEventListener("catwalk:open-settings-category", eventSpy);

      render(<App />);
      await screen.findByRole("textbox", { name: "原文输入" });

      // Open palette and fuzzy-search glossary via abbreviation "gl"
      fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
      const input = await screen.findByTestId("command-palette-input");
      fireEvent.change(input, { target: { value: "gl" } });
      fireEvent.click(screen.getByTestId("cmd-item-settings-glossary"));

      expect(eventSpy).toHaveBeenCalledTimes(1);
      expect((eventSpy.mock.calls[0][0] as CustomEvent).detail).toEqual({
        category: "glossary",
        focusOcr: false,
      });

      // Settings dashboard mounts on glossary category (heading matches active panel)
      await screen.findByTestId("settings-workspace-sidebar");
      expect(await screen.findByRole("heading", { name: "专属术语库" })).toBeInTheDocument();

      // While already on settings tab, jump to backup via Command Palette ("wd" -> WebDAV)
      fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
      const input2 = await screen.findByTestId("command-palette-input");
      fireEvent.change(input2, { target: { value: "wd" } });
      fireEvent.click(screen.getByTestId("cmd-item-settings-backup"));

      expect((eventSpy.mock.calls[1][0] as CustomEvent).detail).toEqual({
        category: "backup",
        focusOcr: false,
      });
      expect(await screen.findByRole("heading", { name: "备份与同步" })).toBeInTheDocument();

      window.removeEventListener("catwalk:open-settings-category", eventSpy);
    });

    it("delivers arbitrary query via cmd-fallback-translate and cmd-fallback-ask-ai", async () => {
      const aiReadySpy = vi.fn();
      window.addEventListener("catwalk:ai-context-ready", aiReadySpy);

      render(<App />);
      await screen.findByRole("textbox", { name: "原文输入" });

      // Switch to Settings first so we confirm fallback-translate returns to Translate tab
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await screen.findByTestId("settings-workspace-sidebar");

      fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
      const input = await screen.findByTestId("command-palette-input");
      fireEvent.change(input, { target: { value: "Displacement Map" } });

      const translateFallback = screen.getByTestId("cmd-fallback-translate");
      expect(translateFallback).toHaveTextContent("用主翻译器翻译「Displacement Map」");
      fireEvent.click(translateFallback);

      const translatorInput = await screen.findByRole("textbox", { name: "原文输入" });
      expect(translatorInput).toHaveValue("Displacement Map");
      expect(screen.queryByTestId("command-palette-modal")).not.toBeInTheDocument();

      // Ask AI fallback
      fireEvent.keyDown(window, { key: "p", ctrlKey: true, shiftKey: true });
      const input2 = await screen.findByTestId("command-palette-input");
      fireEvent.change(input2, { target: { value: "Explain PBR metallic workflow" } });

      const askAiFallback = screen.getByTestId("cmd-fallback-ask-ai");
      expect(askAiFallback).toHaveTextContent("向 AI 助手提问「Explain PBR metallic workflow」");
      fireEvent.click(askAiFallback);

      expect(aiReadySpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sessionStorage.getItem("catwalk_pending_ai_context") || "{}")).toEqual({
        source: "Explain PBR metallic workflow",
      });

      window.removeEventListener("catwalk:ai-context-ready", aiReadySpy);
    });
  });

  // ── 3. CheatSheetModal 搜索过滤、新热键条目与按键隔离 ─────────────────────────
  describe("CheatSheetModal search filter & updated hotkeys", () => {
    it("displays newly added hotkeys, filters instantly, shows empty state, ignores '?' while typing in search, and always closes on Esc", () => {
      const handleClose = vi.fn();
      render(<CheatSheetModal isOpen={true} onClose={handleClose} />);

      // Verify all 4 newly added entries are present
      expect(screen.getByText("B 切换浮层底板模式")).toBeInTheDocument();
      expect(screen.getByText("Shift 悬停微卡高清放大镜")).toBeInTheDocument();
      expect(screen.getByText("Ctrl+Shift+P 全局命令面板")).toBeInTheDocument();
      expect(screen.getByText("Alt+1~5 快速切换主导航")).toBeInTheDocument();

      const searchInput = screen.getByTestId("cheatsheet-search-input") as HTMLInputElement;
      expect(searchInput.placeholder).toBe("搜索快捷键或功能（如：底板、放大镜、命令）...");

      // Filter by 「底板」
      fireEvent.change(searchInput, { target: { value: "底板" } });
      expect(screen.getByText("B 切换浮层底板模式")).toBeInTheDocument();
      expect(screen.queryByText("拖拽划词")).not.toBeInTheDocument();

      // Filter by unmatched term -> empty state
      fireEvent.change(searchInput, { target: { value: "不存在的快捷键XYZ" } });
      expect(screen.getByTestId("cheatsheet-empty-state")).toBeInTheDocument();

      // Focus search input and press '?' -> must NOT close modal
      searchInput.focus();
      fireEvent.keyDown(searchInput, { key: "?", bubbles: true });
      expect(handleClose).not.toHaveBeenCalled();

      // Pressing Escape while focused in search input MUST close modal
      fireEvent.keyDown(window, { key: "Escape" });
      expect(handleClose).toHaveBeenCalledTimes(1);
    });
  });

  // ── 4. LookupPopup 记入术语库 & 主窗打开 ─────────────────────────────────────
  describe("LookupPopup glossary upsert & open-in-main actions", () => {
    function wireLookupIpc(initialPayload: LookupPayload) {
      createMockIpcHarness();
      const glossarySaved: UserGlossaryEntry[] = [];
      let showMainCount = 0;
      let hideCount = 0;

      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === "cmd_get_settings") return useSettingsStore.getState().settings;
        if (cmd === "cmd_get_lookup_payload") return initialPayload;
        if (cmd === "cmd_upsert_custom_glossary_entry") {
          glossarySaved.push(args.entry);
          return undefined;
        }
        if (cmd === "cmd_show_main_window") {
          showMainCount += 1;
          return undefined;
        }
        if (cmd === "cmd_hide_lookup_popup") {
          hideCount += 1;
          return undefined;
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};
      return {
        glossarySaved,
        getShowMainCount: () => showMainCount,
        getHideCount: () => hideCount,
      };
    }

    it("saves lookup term to custom glossary with visual feedback and opens term in main window", async () => {
      const payload: LookupPayload = {
        kind: "hover",
        text: "  Subsurface Scattering  ",
        wordDetail: {
          pos: "n.",
          definition: "次表面散射",
          phoneticUs: "",
          phoneticUk: "",
          examples: [],
          cgDomainNote: "",
        },
        tsMs: 9001,
      };
      const { glossarySaved, getShowMainCount, getHideCount } = wireLookupIpc(payload);
      const openEvents: string[] = [];
      const onOpen = (e: Event) => openEvents.push((e as CustomEvent<{ text: string }>).detail.text);
      window.addEventListener("catwalk:open-in-translator", onOpen);

      render(<LookupPopupApp />);
      expect(await screen.findByText("Subsurface Scattering")).toBeInTheDocument();

      // 1) Add to custom glossary
      const glossaryBtn = screen.getByTestId("lookup-add-glossary-btn");
      expect(glossaryBtn).toHaveAttribute("data-saved", "false");
      fireEvent.click(glossaryBtn);

      await waitFor(() => {
        expect(glossaryBtn).toHaveAttribute("data-saved", "true");
      });
      expect(glossarySaved).toHaveLength(1);
      expect(glossarySaved[0]).toMatchObject({
        source: "Subsurface Scattering",
        target: "次表面散射",
        category: "划词摘录",
      });
      expect(typeof glossarySaved[0].id).toBe("string");
      expect(typeof glossarySaved[0].createdAt).toBe("number");

      // 2) Open in main window
      const openMainBtn = screen.getByTestId("lookup-open-main-btn");
      fireEvent.click(openMainBtn);

      await waitFor(() => {
        expect(getShowMainCount()).toBe(1);
        expect(getHideCount()).toBe(1);
      });
      expect(openEvents).toEqual(["Subsurface Scattering"]);

      window.removeEventListener("catwalk:open-in-translator", onOpen);
    });
  });

  // ── 5. ClipboardToast 固定贴图 & 朗读 ────────────────────────────────────────
  describe("ClipboardToast pin & TTS actions", () => {
    it("pins clipboard result as a 440x300 Pin window and speaks text via speakText", async () => {
      createMockIpcHarness();
      const openedPins: PinPayload[] = [];
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === "cmd_open_pin") {
          openedPins.push(args.payload);
          return undefined;
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      const speakSpy = vi.spyOn(ttsService, "speakText").mockImplementation(() => {});
      const onClose = vi.fn();

      render(
        <ClipboardToast
          payload={{
            id: "clip_v3_1",
            original: "Ambient Occlusion",
            translated: "环境光遮蔽",
            sourceTier: "Preset",
          }}
          onClose={onClose}
        />
      );

      // 1) TTS button invokes speakText
      const ttsBtn = screen.getByTestId("clipboard-tts-btn");
      fireEvent.click(ttsBtn);
      expect(speakSpy).toHaveBeenCalledTimes(1);
      expect(speakSpy).toHaveBeenCalledWith("Ambient Occlusion", { lang: "en-US" });

      // 2) Pin button opens 440x300 pin window and closes toast
      const pinBtn = screen.getByTestId("clipboard-pin-btn");
      fireEvent.click(pinBtn);
      await waitFor(() => {
        expect(openedPins).toHaveLength(1);
        expect(onClose).toHaveBeenCalledTimes(1);
      });
      expect(openedPins[0]).toMatchObject({
        width: 440,
        height: 300,
      });
      expect(openedPins[0].blocks[0]).toMatchObject({
        original: "Ambient Occlusion",
        translated: "环境光遮蔽",
        sourceTier: "Preset",
      });
    });
  });
});
