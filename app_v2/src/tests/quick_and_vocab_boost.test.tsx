import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { SpotlightModal, clearSpotlightLookupCache } from "../components/SpotlightModal";
import { SearchPanel } from "../components/MainWindow/SearchPanel";
import { PinWindowApp } from "../components/Pin/PinWindow";
import { HistoryPanel } from "../components/Vocabulary/HistoryPanel";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import * as tauriService from "../services/tauri";
import { createMockIpcHarness, getActiveHarness } from "./harness/tauriIpcMock";
import type { HistoryItem, TextQueryResponse } from "../services/types";

const MOCK_QUERY_RES: TextQueryResponse = {
  original: "Subsurface Scattering",
  wordDetail: {
    phoneticUs: "/ˈsʌbsɜːrfɪs ˈskætərɪŋ/",
    phoneticUk: "",
    pos: "CG Term",
    definition: "次表面散射 (主释义)",
    examples: ["Enable Subsurface Scattering for realistic skin shading."],
    cgDomainNote: "CG 材质 [BLENDER]",
  },
  results: [
    {
      engineName: "Blender 内置词典",
      translated: "次表面散射",
      sourceTier: "Preset Dictionary",
    },
    {
      engineName: "Google 翻译",
      translated: "次表面散射效应",
      sourceTier: "Online Fallback",
    },
  ],
};

describe("Quick Lookup, PinWindow, SearchPanel & Vocabulary Boost", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearSpotlightLookupCache();
    localStorage.clear();
    window.location.hash = "";
    (window as any).speechSynthesis = { cancel: vi.fn(), speak: vi.fn() };
    (window as any).SpeechSynthesisUtterance = class {
      text = "";
      lang = "";
      constructor(t: string) {
        this.text = t;
      }
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).__TAURI_INTERNALS__;
    window.location.hash = "";
    localStorage.clear();
  });

  describe("1. SpotlightModal LRU cache, clipboard chip, pin/main actions & Ctrl+Shift+C", () => {
    it("shows clipboard quick chip for <=120 chars, searches on click, and serves repeat lookups from 0ms LRU cache", async () => {
      const readText = vi.fn().mockResolvedValue("  Subsurface Scattering  ");
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText, writeText },
      });

      const querySpy = vi.spyOn(tauriService, "cmdQueryText").mockResolvedValue(MOCK_QUERY_RES);
      const flashSpy = vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdAddHistory").mockResolvedValue();

      const onClose = vi.fn();
      const { rerender } = render(
        <SpotlightModal isOpen={true} onClose={onClose} settings={DEFAULT_SETTINGS} />
      );

      // Clipboard quick chip appears and triggers search on click
      const chip = await screen.findByTestId("spotlight-clipboard-chip");
      expect(chip).toHaveTextContent("粘贴查词");
      expect(chip).toHaveTextContent("Subsurface Scattering");

      fireEvent.click(chip);
      expect(await screen.findByText("次表面散射 (主释义)")).toBeInTheDocument();
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(flashSpy).toHaveBeenCalledTimes(1);

      // Ctrl+Shift+C copies primary definition
      fireEvent.keyDown(window, { key: "C", ctrlKey: true, shiftKey: true });
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("次表面散射 (主释义)");
      });

      // Reopen Spotlight and query same term -> hits module-level LRU cache (0 additional network calls)
      rerender(<SpotlightModal isOpen={false} onClose={onClose} settings={DEFAULT_SETTINGS} />);
      rerender(<SpotlightModal isOpen={true} onClose={onClose} settings={DEFAULT_SETTINGS} />);

      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "subsurface scattering" } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(await screen.findByText("次表面散射 (主释义)")).toBeInTheDocument();
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(flashSpy).toHaveBeenCalledTimes(1);
    });

    it("hides clipboard chip when clipboard text exceeds 120 characters", async () => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue("X".repeat(121)), writeText: vi.fn() },
      });
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);

      render(<SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByTestId("spotlight-clipboard-chip")).toBeNull();
    });

    it("pins result via cmdOpenPin and dispatches catwalk:open-in-translator from header actions", async () => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue(""), writeText: vi.fn() },
      });
      vi.spyOn(tauriService, "cmdQueryText").mockResolvedValue(MOCK_QUERY_RES);
      vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdAddHistory").mockResolvedValue();
      const pinSpy = vi.spyOn(tauriService, "cmdOpenPin").mockResolvedValue();

      const onClose = vi.fn();
      render(<SpotlightModal isOpen={true} onClose={onClose} settings={DEFAULT_SETTINGS} />);

      fireEvent.click(screen.getByRole("button", { name: "Subsurface Scattering" }));
      await screen.findByText("次表面散射 (主释义)");

      // Pin button invokes cmdOpenPin and closes modal
      fireEvent.click(screen.getByTestId("spotlight-pin-btn"));
      await waitFor(() => {
        expect(pinSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Subsurface Scattering",
            blocks: expect.arrayContaining([
              expect.objectContaining({
                original: "Subsurface Scattering",
                translated: "次表面散射 (主释义)",
                engineOptions: expect.arrayContaining([
                  expect.objectContaining({ engineName: "Blender 内置词典" }),
                ]),
              }),
            ]),
          })
        );
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      // Open in main translator dispatches CustomEvent and closes modal
      const eventSpy = vi.fn();
      window.addEventListener("catwalk:open-in-translator", eventSpy);
      try {
        fireEvent.click(screen.getByTestId("spotlight-open-main-btn"));
        expect(eventSpy).toHaveBeenCalledTimes(1);
        const evt = eventSpy.mock.calls[0][0] as CustomEvent<{ text: string }>;
        expect(evt.detail).toEqual({ text: "Subsurface Scattering" });
        expect(onClose).toHaveBeenCalledTimes(2);
      } finally {
        window.removeEventListener("catwalk:open-in-translator", eventSpy);
      }
    });
  });

  describe("2. PinWindow opacity cycle, card star favorite & session LRU cache", () => {
    it("cycles container opacity 100% -> 80% -> 60% -> 100%, stars a card into vocabulary, and caches race translations", async () => {
      window.location.hash = "#pin=quick";
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: vi.fn().mockResolvedValue(""), writeText: vi.fn() },
      });

      vi.spyOn(tauriService, "cmdGetPinPayload").mockResolvedValue(null);
      const flashSpy = vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([
        { original: "Roughness", translated: "快译粗糙度", sourceTier: "Flash" },
      ]);
      const univSpy = vi.spyOn(tauriService, "cmdUniversalTranslate").mockImplementation(
        async ({ text }) => ({
          original: text,
          detectedLang: "en",
          mainTranslation: `精翻:${text}`,
          engines: [
            { engineName: "DeepL", translated: `精翻:${text}`, sourceTier: "Online" },
          ],
        })
      );
      vi.spyOn(tauriService, "fetchAiDeepTranslationAnalysis").mockResolvedValue(null);

      let storedHistory: HistoryItem[] = [];
      vi.spyOn(tauriService, "cmdGetHistory").mockImplementation(async () => storedHistory.map((i) => ({ ...i })));
      const addHistSpy = vi.spyOn(tauriService, "cmdAddHistory").mockImplementation(async (item) => {
        storedHistory = [item, ...storedHistory];
      });
      const toggleFavSpy = vi.spyOn(tauriService, "cmdToggleFavorite").mockImplementation(async (id) => {
        let nextFav = false;
        storedHistory = storedHistory.map((item) => {
          if (item.id === id) {
            nextFav = !item.isFavorite;
            return { ...item, isFavorite: nextFav };
          }
          return item;
        });
        return nextFav;
      });

      render(<PinWindowApp />);

      // Opacity cycling: 100% -> 80% -> 60% -> 100%
      const opacityBtn = await screen.findByTestId("pin-opacity-cycle-btn");
      const rootEl = opacityBtn.closest(".pin-vision-shell") as HTMLElement;
      expect(opacityBtn).toHaveTextContent("100%");
      expect(rootEl.style.opacity).toBe("1");

      // Header pills and title must keep shrink-0 + whitespace-nowrap to prevent wrapping at 440-460px
      expect(screen.getByTestId("tab-translate").className).toContain("whitespace-nowrap");
      expect(screen.getByTestId("tab-translate").className).toContain("shrink-0");
      expect(screen.getByTestId("tab-chat").className).toContain("whitespace-nowrap");
      expect(screen.getByTestId("tab-chat").className).toContain("shrink-0");
      expect(screen.getByTitle("复制全部译文").className).toContain("w-6");

      fireEvent.click(opacityBtn);
      expect(opacityBtn).toHaveTextContent("80%");
      expect(rootEl.style.opacity).toBe("0.8");

      fireEvent.click(opacityBtn);
      expect(opacityBtn).toHaveTextContent("60%");
      expect(rootEl.style.opacity).toBe("0.6");

      fireEvent.click(opacityBtn);
      expect(opacityBtn).toHaveTextContent("100%");
      expect(rootEl.style.opacity).toBe("1");

      // Submit first term
      const input = screen.getByTestId("quick-window-input") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "Roughness" } });
      fireEvent.submit(screen.getByTestId("quick-window-submit"));
      expect(await screen.findByText("精翻:Roughness")).toBeInTheDocument();
      expect(univSpy).toHaveBeenCalledTimes(1);

      // Star button adds to vocabulary and toggles favorite
      const starBtn = screen.getByTestId("pin-star-btn-0");
      expect(starBtn).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(starBtn);
      await waitFor(() => {
        expect(addHistSpy).toHaveBeenCalledTimes(1);
        expect(starBtn).toHaveAttribute("aria-pressed", "true");
        expect(starBtn).toHaveTextContent("已收藏");
      });

      // Clicking star again toggles off via cmdToggleFavorite
      fireEvent.click(starBtn);
      await waitFor(() => {
        expect(toggleFavSpy).toHaveBeenCalledTimes(1);
        expect(starBtn).toHaveAttribute("aria-pressed", "false");
      });

      // Submit a second term, then press ArrowUp twice to recall "Roughness" -> 0 extra network calls
      fireEvent.change(input, { target: { value: "Metallic" } });
      fireEvent.submit(screen.getByTestId("quick-window-submit"));
      expect(await screen.findByText("精翻:Metallic")).toBeInTheDocument();
      expect(univSpy).toHaveBeenCalledTimes(2);

      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(input.value).toBe("Metallic");
      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(input.value).toBe("Roughness");
      fireEvent.submit(screen.getByTestId("quick-window-submit"));

      expect(await screen.findByText("精翻:Roughness")).toBeInTheDocument();
      expect(univSpy).toHaveBeenCalledTimes(2);
      expect(flashSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("3. SearchPanel session LRU cache & pin card button", () => {
    it("serves repeat lookups from session LRU cache and pins card via cmdOpenPin", async () => {
      const querySpy = vi.spyOn(tauriService, "cmdQueryText").mockResolvedValue(MOCK_QUERY_RES);
      const flashSpy = vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdAddHistory").mockResolvedValue();
      const pinSpy = vi.spyOn(tauriService, "cmdOpenPin").mockResolvedValue();

      render(<SearchPanel settings={DEFAULT_SETTINGS} />);

      fireEvent.click(screen.getByRole("button", { name: "Subsurface Scattering" }));
      expect(await screen.findByText("次表面散射 (主释义)")).toBeInTheDocument();
      expect(querySpy).toHaveBeenCalledTimes(1);

      // Pin card button calls cmdOpenPin
      fireEvent.click(screen.getByTestId("search-pin-card-btn"));
      await waitFor(() => {
        expect(pinSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Subsurface Scattering",
            blocks: expect.arrayContaining([
              expect.objectContaining({
                original: "Subsurface Scattering",
                translated: "次表面散射 (主释义)",
              }),
            ]),
          })
        );
      });

      // Clear and re-click the same quick term -> 0ms cache hit, zero extra cmdQueryText calls
      fireEvent.click(screen.getByTitle("清空"));
      fireEvent.click(screen.getByRole("button", { name: "Subsurface Scattering" }));
      expect(await screen.findByText("次表面散射 (主释义)")).toBeInTheDocument();
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(flashSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("4. HistoryPanel dictation mode, Markdown export & open-in-translator", () => {
    const VOCAB_ITEMS: HistoryItem[] = [
      {
        id: "v1",
        original: "Roughness",
        translated: "粗糙度",
        sourceTier: "Preset",
        timestamp: "2026/09/10 10:00",
        isFavorite: true,
      },
      {
        id: "v2",
        original: "Normal Map",
        translated: "法线贴图",
        sourceTier: "Preset",
        timestamp: "2026/09/10 10:01",
        isFavorite: true,
      },
    ];

    function setupHistoryIpc(items = VOCAB_ITEMS) {
      createMockIpcHarness();
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string) => {
        switch (cmd) {
          case "cmd_get_history":
            return items.map((i) => ({ ...i }));
          case "cmd_get_capture_sessions":
            return [];
          case "cmd_get_clipboard_history":
            return [];
          case "cmd_get_settings":
            return {
              theme: "system",
              hotkey: "F4",
              defaultPreset: "blender",
              llmConfig: null,
              translationTiers: [],
              presetDicts: {},
            };
          default:
            return null;
        }
      });
      (window as any).__TAURI_INTERNALS__ = {};
    }

    it("supports Leitner dictation mode with keyboard shortcut isolation while typing", async () => {
      setupHistoryIpc();
      render(<HistoryPanel />);
      await screen.findByText("Roughness");

      // Enter review mode
      fireEvent.click(screen.getByText(/开始复习/).closest("button")!);
      await screen.findByText("生词复习");

      // Switch to dictation mode
      fireEvent.click(screen.getByTestId("review-dictation-toggle"));
      const input = (await screen.findByTestId("review-dictation-input")) as HTMLInputElement;
      expect(screen.getByTestId("review-dictation-card")).toHaveTextContent("粗糙度");

      // Focus input and dispatch Space / 1 / 2 / 3 -> must NOT flip or grade!
      input.focus();
      fireEvent(window, new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }));
      fireEvent(window, new KeyboardEvent("keydown", { key: "3", code: "Digit3", bubbles: true }));
      expect(screen.queryByTestId("review-dictation-feedback")).toBeNull();
      expect(screen.getByText("1 / 2")).toBeInTheDocument();

      // Enter case-insensitive exact match with extra whitespace -> 完全正确 ✅
      fireEvent.change(input, { target: { value: "  roughness  " } });
      fireEvent.submit(input.closest("form")!);

      const feedback = await screen.findByTestId("review-dictation-feedback");
      expect(feedback).toHaveTextContent("完全正确 ✅");

      // Click 认识 to move to second word
      fireEvent.click(screen.getByRole("button", { name: "认识" }));
      await waitFor(() => expect(screen.getByText("2 / 2")).toBeInTheDocument());

      // Enter misspelled word on second card -> shows diff & correct answer
      const input2 = screen.getByTestId("review-dictation-input") as HTMLInputElement;
      fireEvent.change(input2, { target: { value: "Normal Mpp" } });
      fireEvent.submit(input2.closest("form")!);

      const feedback2 = await screen.findByTestId("review-dictation-feedback");
      expect(feedback2).toHaveTextContent("拼写对照提示");
      expect(feedback2).toHaveTextContent("Normal Map");
    });

    it("exports favorited vocabulary to structured Markdown table and dispatches open-in-translator", async () => {
      setupHistoryIpc();
      let capturedBlob: Blob | null = null;
      const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((b: any) => {
        capturedBlob = b as Blob;
        return "blob:mock-md";
      });
      const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

      render(<HistoryPanel />);
      await screen.findByText("Roughness");

      // Export Markdown notes
      const exportBtn = screen.getByTestId("vocab-export-md-btn");
      fireEvent.click(exportBtn);

      expect(createUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeUrlSpy).toHaveBeenCalledWith("blob:mock-md");
      expect(capturedBlob).not.toBeNull();
      const mdText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      expect(mdText).toContain("# 猫步翻译 · 生词学习笔记");
      expect(mdText).toContain("| Roughness | 粗糙度 | Preset |");
      expect(mdText).toContain("| Normal Map | 法线贴图 | Preset |");

      // Click ↗ 送回翻译台 on v1
      const eventSpy = vi.fn();
      window.addEventListener("catwalk:open-in-translator", eventSpy);
      try {
        fireEvent.click(screen.getByTestId("open-in-translator-v1"));
        expect(eventSpy).toHaveBeenCalledTimes(1);
        const evt = eventSpy.mock.calls[0][0] as CustomEvent<{ text: string }>;
        expect(evt.detail).toEqual({ text: "Roughness" });
      } finally {
        window.removeEventListener("catwalk:open-in-translator", eventSpy);
      }
    });
  });
});
