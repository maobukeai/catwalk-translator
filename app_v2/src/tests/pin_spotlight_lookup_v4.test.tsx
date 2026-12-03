import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import {
  SpotlightModal,
  clearSpotlightLookupCache,
  evaluateSpotlightQuickCalc,
  SPOTLIGHT_RECENT_STORAGE_KEY,
} from "../components/SpotlightModal";
import { PinWindowApp } from "../components/Pin/PinWindow";
import { LookupPopupApp, type LookupPayload } from "../components/Lookup/LookupPopup";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import * as tauriService from "../services/tauri";
import type { PinPayload, TextQueryResponse } from "../services/types";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const MOCK_SPOTLIGHT_RES: TextQueryResponse = {
  original: "Ambient Occlusion",
  wordDetail: {
    phoneticUs: "/ˈæmbiənt əˈkluːʒən/",
    phoneticUk: "",
    pos: "CG Term",
    definition: "环境光遮蔽",
    examples: [],
    cgDomainNote: "CG 渲染 [BLENDER]",
  },
  results: [
    {
      engineName: "Blender 内置词典",
      translated: "环境光遮蔽 (AO)",
      sourceTier: "Preset Dictionary",
    },
    {
      engineName: "DeepL",
      translated: "环境遮挡",
      sourceTier: "Online",
    },
  ],
};

function makePinPayload(count: number): PinPayload {
  const catalog = [
    { original: "Roughness", translated: "粗糙度", sourceTier: "Preset (Blender)" },
    { original: "Normal Map", translated: "法线贴图", sourceTier: "LLM API" },
    { original: "Subsurface Scattering", translated: "次表面散射", sourceTier: "DeepL" },
    { original: "Displacement", translated: "置换贴图", sourceTier: "Bing" },
  ];
  return {
    id: `pin_v4_${count}`,
    title: "贴图对照",
    blocks: catalog.slice(0, count),
    x: 120,
    y: 120,
    width: 440,
    height: 520,
  };
}

describe("Wave 4 · Spotlight, PinWindow & LookupPopup UI Upgrades", () => {
  let writeTextMock: ReturnType<typeof vi.fn>;
  let readTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    clearSpotlightLookupCache();
    localStorage.clear();
    window.location.hash = "";
    delete (window as any).__TAURI_INTERNALS__;

    writeTextMock = vi.fn().mockResolvedValue(undefined);
    readTextMock = vi.fn().mockResolvedValue("");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: writeTextMock,
        readText: readTextMock,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    window.location.hash = "";
    delete (window as any).__TAURI_INTERNALS__;
  });

  describe("1. SpotlightModal · 零 eval 极速算式/进制/单位换算、最近快译胶囊与分引擎即拷", () => {
    it("evaluates arithmetic, radix, and CSS/3D unit conversions accurately without eval", () => {
      // Arithmetic
      expect(evaluateSpotlightQuickCalc("1920/16*9")?.value).toBe("1080");
      expect(evaluateSpotlightQuickCalc("2048*0.75")?.value).toBe("1536");
      expect(evaluateSpotlightQuickCalc("(100 + 50) * 2")?.value).toBe("300");
      expect(evaluateSpotlightQuickCalc("10 % 3")?.value).toBe("1");
      expect(evaluateSpotlightQuickCalc("10 / 0")).toBeNull();
      expect(evaluateSpotlightQuickCalc("42")).toBeNull();
      expect(evaluateSpotlightQuickCalc("Subsurface Scattering")).toBeNull();

      // Radix conversions
      expect(evaluateSpotlightQuickCalc("0xff")?.value).toBe("255");
      expect(evaluateSpotlightQuickCalc("255 in hex")?.value).toBe("0xFF");
      expect(evaluateSpotlightQuickCalc("0b1010")?.value).toBe("10");
      expect(evaluateSpotlightQuickCalc("255 to bin")?.value).toBe("0b11111111");
      expect(evaluateSpotlightQuickCalc("0o755")?.value).toBe("493");

      // CSS & 3D unit conversions
      expect(evaluateSpotlightQuickCalc("24px to rem")?.value).toBe("1.5rem");
      expect(evaluateSpotlightQuickCalc("90deg to rad")?.value).toBe("1.5708 rad");
      expect(evaluateSpotlightQuickCalc("100cm to inch")?.value).toBe("39.37 in");
    });

    it("renders live quick-calc card in SpotlightModal and supports one-click copy", async () => {
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      render(<SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);

      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "1920/16*9" } });

      const calcCard = await screen.findByTestId("spotlight-quick-calc");
      expect(calcCard).toBeInTheDocument();
      expect(screen.getByTestId("spotlight-quick-calc-value")).toHaveTextContent("1080");

      fireEvent.click(screen.getByTestId("spotlight-quick-calc-copy"));
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith("1080");
        expect(screen.getByTestId("spotlight-quick-calc-copy")).toHaveTextContent("已复制");
      });

      // Switch to unit conversion
      fireEvent.change(input, { target: { value: "24px to rem" } });
      expect(screen.getByTestId("spotlight-quick-calc-value")).toHaveTextContent("1.5rem");

      // Switch to radix conversion
      fireEvent.change(input, { target: { value: "255 in hex" } });
      expect(screen.getByTestId("spotlight-quick-calc-value")).toHaveTextContent("0xFF");
    });

    it("persists up to 8 recent Spotlight queries, renders recent bar when empty, clicks to search, and clears", async () => {
      const seeded = [
        "Ambient Occlusion",
        "Roughness",
        "Normal Map",
        "Specular",
        "Metallic",
        "Displacement",
        "Subsurface",
        "Anisotropic",
      ];
      localStorage.setItem(SPOTLIGHT_RECENT_STORAGE_KEY, JSON.stringify(seeded));

      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdAddHistory").mockResolvedValue();
      vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([]);
      const querySpy = vi.spyOn(tauriService, "cmdQueryText").mockResolvedValue(MOCK_SPOTLIGHT_RES);

      const { rerender } = render(
        <SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />
      );

      // Recent bar visible when input is empty
      const recentBar = screen.getByTestId("spotlight-recent-bar");
      expect(recentBar).toBeInTheDocument();
      expect(within(recentBar).getByRole("button", { name: "Ambient Occlusion" })).toBeInTheDocument();
      expect(within(recentBar).getByRole("button", { name: "Anisotropic" })).toBeInTheDocument();

      // Typing non-empty query hides recent bar
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Lumen" } });
      expect(screen.queryByTestId("spotlight-recent-bar")).toBeNull();

      // Clear input brings recent bar back
      fireEvent.change(input, { target: { value: "" } });
      expect(screen.getByTestId("spotlight-recent-bar")).toBeInTheDocument();

      // Clicking a recent chip immediately fills & triggers lookup
      fireEvent.click(within(screen.getByTestId("spotlight-recent-bar")).getByRole("button", { name: "Ambient Occlusion" }));
      expect(await screen.findByText("环境光遮蔽")).toBeInTheDocument();
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(querySpy.mock.calls[0][0]).toBe("Ambient Occlusion");

      // Search a 9th unique term -> trims persisted list to max 8 with newest first
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Volumetric Fog" } });
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem(SPOTLIGHT_RECENT_STORAGE_KEY) || "[]");
        expect(stored).toHaveLength(8);
        expect(stored[0]).toBe("Volumetric Fog");
        expect(stored).not.toContain("Anisotropic");
      });

      // Reopen Spotlight and clear recent history
      rerender(<SpotlightModal isOpen={false} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);
      rerender(<SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);

      expect(screen.getByTestId("spotlight-recent-bar")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("spotlight-recent-clear"));
      expect(screen.queryByTestId("spotlight-recent-bar")).toBeNull();
      expect(localStorage.getItem(SPOTLIGHT_RECENT_STORAGE_KEY)).toBeNull();
    });

    it("supports click-to-copy on individual Spotlight engine cards with copied feedback", async () => {
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdAddHistory").mockResolvedValue();
      vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdQueryText").mockResolvedValue(MOCK_SPOTLIGHT_RES);

      render(<SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Ambient Occlusion" } });
      fireEvent.keyDown(input, { key: "Enter" });

      const engineCard0 = await screen.findByTestId("spotlight-engine-copy-0");
      const engineCard1 = screen.getByTestId("spotlight-engine-copy-1");
      expect(screen.getByTestId("spotlight-pin-btn")).toBeInTheDocument();
      expect(screen.getByTestId("spotlight-open-main-btn")).toBeInTheDocument();

      fireEvent.click(engineCard1);
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith("环境遮挡");
        expect(engineCard1).toHaveAttribute("data-copied", "true");
        expect(engineCard1).toHaveTextContent("已复制");
      });

      fireEvent.click(engineCard0);
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith("环境光遮蔽 (AO)");
        expect(engineCard0).toHaveAttribute("data-copied", "true");
      });
    });
  });

  describe("2. PinWindow · 二级紧凑工具条（双语/仅译文、导出 MD、>=3 卡筛选与窄顶栏隔离）", () => {
    it("toggles bilingual/translation-only mode and exports Markdown table without bloating the header", async () => {
      window.location.hash = "#pin=pin_v4_2";
      vi.spyOn(tauriService, "cmdGetPinPayload").mockResolvedValue(makePinPayload(2));
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);

      const { container } = render(<PinWindowApp />);
      expect(await screen.findByText("粗糙度")).toBeInTheDocument();

      // Secondary toolbar exists OUTSIDE .pin-vision-header (keeps 440-460px header single-line)
      const header = container.querySelector(".pin-vision-header")!;
      const subtoolbar = screen.getByTestId("pin-subtoolbar");
      expect(header).not.toContainElement(subtoolbar);
      expect(screen.getByTestId("pin-opacity-cycle-btn")).toBeInTheDocument();

      // Only 2 blocks (<3) -> filter input should not render
      expect(screen.queryByTestId("pin-blocks-filter")).toBeNull();

      // Bilingual by default: original bubble text is visible
      expect(screen.getByText("Roughness")).toBeInTheDocument();
      const modeToggle = screen.getByTestId("pin-view-mode-toggle");
      expect(modeToggle).toHaveAttribute("data-mode", "bilingual");

      // Switch to translation-only: original bubbles hidden, translations stay visible
      fireEvent.click(modeToggle);
      expect(modeToggle).toHaveAttribute("data-mode", "translation-only");
      expect(modeToggle).toHaveTextContent("仅译文");
      expect(screen.queryByText("Roughness")).toBeNull();
      expect(screen.getByText("粗糙度")).toBeInTheDocument();
      expect(screen.getByText("法线贴图")).toBeInTheDocument();

      // Toggle back to bilingual
      fireEvent.click(modeToggle);
      expect(screen.getByText("Roughness")).toBeInTheDocument();

      // Export MD table
      const exportBtn = screen.getByTestId("pin-export-md-btn");
      fireEvent.click(exportBtn);
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledTimes(1);
        const exported = writeTextMock.mock.calls[0][0] as string;
        expect(exported).toContain("| 原文 | 译文 | 来源 |");
        expect(exported).toContain("| Roughness | 粗糙度 | Preset (Blender) |");
        expect(exported).toContain("| Normal Map | 法线贴图 | LLM API |");
        expect(exportBtn).toHaveAttribute("data-exported", "true");
        expect(exportBtn).toHaveTextContent("已导出");
      });
    });

    it("shows compact keyword filter when blocks.length >= 3 and filters cards live", async () => {
      window.location.hash = "#pin=pin_v4_4";
      vi.spyOn(tauriService, "cmdGetPinPayload").mockResolvedValue(makePinPayload(4));
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);

      render(<PinWindowApp />);
      expect(await screen.findByText("次表面散射")).toBeInTheDocument();

      const filterInput = screen.getByTestId("pin-blocks-filter") as HTMLInputElement;
      expect(filterInput).toBeInTheDocument();

      // Filter by Chinese translation keyword
      fireEvent.change(filterInput, { target: { value: "散射" } });
      expect(screen.getByText("次表面散射")).toBeInTheDocument();
      expect(screen.queryByText("粗糙度")).toBeNull();
      expect(screen.queryByText("法线贴图")).toBeNull();

      // Filter by unmatched term -> empty filter state
      fireEvent.change(filterInput, { target: { value: "不存在词条XYZ" } });
      expect(screen.getByTestId("pin-filter-empty")).toBeInTheDocument();

      // Clear filter restores all cards
      fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
      expect(screen.getByText("粗糙度")).toBeInTheDocument();
      expect(screen.getByText("置换贴图")).toBeInTheDocument();
    });
  });

  describe("3. LookupPopup · 12s 悬停暂停流光倒计时细条与多源引擎点按即拷", () => {
    it("pauses life-bar on hover and copies individual engine translations on click", async () => {
      (window as any).__TAURI_INTERNALS__ = {};
      const payload: LookupPayload = {
        kind: "hover",
        text: "Subsurface",
        wordDetail: {
          phoneticUs: "/ˌsʌbˈsɜːrfɪs/",
          phoneticUk: "/ˌsʌbˈsɜːfɪs/",
          pos: "adj.",
          definition: "次表面的；表层以下的",
          examples: [],
          cgDomainNote: "用于 Blender Principled BSDF 次表面散射参数",
        },
        engines: [
          { engineName: "DeepL", translated: "次表层的", sourceTier: "Online" },
          { engineName: "有道词典", translated: "表面下的", sourceTier: "Online" },
        ],
        tsMs: 123456,
      };
      vi.spyOn(tauriService, "cmdGetLookupPayload").mockResolvedValue(payload);
      vi.spyOn(tauriService, "cmdHideLookupPopup").mockResolvedValue(undefined);

      const { container } = render(<LookupPopupApp />);
      expect(await screen.findByText("Subsurface")).toBeInTheDocument();

      // Existing action buttons remain intact
      expect(screen.getByTestId("lookup-header")).toBeInTheDocument();
      expect(screen.getByTestId("lookup-favorite-btn")).toBeInTheDocument();
      expect(screen.getByTestId("lookup-add-glossary-btn")).toBeInTheDocument();
      expect(screen.getByTestId("lookup-open-main-btn")).toBeInTheDocument();
      expect(screen.getByTestId("lookup-pin-btn")).toBeInTheDocument();

      // Life bar renders inside .lookup-vision-shell and pauses on hover
      const shell = container.querySelector(".lookup-vision-shell")!;
      const lifeBar = screen.getByTestId("lookup-life-bar");
      expect(shell).toContainElement(lifeBar);
      expect(lifeBar).toHaveAttribute("data-paused", "false");

      const outerWrapper = container.firstElementChild as HTMLElement;
      fireEvent.mouseEnter(outerWrapper);
      expect(lifeBar).toHaveAttribute("data-paused", "true");
      expect((lifeBar.firstElementChild as HTMLElement).style.animationPlayState).toBe("paused");

      fireEvent.mouseLeave(outerWrapper);
      expect(lifeBar).toHaveAttribute("data-paused", "false");
      expect((lifeBar.firstElementChild as HTMLElement).style.animationPlayState).toBe("running");

      // Multi-engine click-to-copy rows
      const row0 = screen.getByTestId("lookup-engine-copy-0");
      const row1 = screen.getByTestId("lookup-engine-copy-1");

      fireEvent.click(row1);
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith("表面下的");
        expect(row1).toHaveAttribute("data-copied", "true");
        expect(row1).toHaveTextContent("已复制");
      });

      fireEvent.click(row0);
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith("次表层的");
        expect(row0).toHaveAttribute("data-copied", "true");
      });
    });
  });
});
