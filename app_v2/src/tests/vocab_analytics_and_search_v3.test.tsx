import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { HistoryPanel } from "../components/Vocabulary/HistoryPanel";
import { SearchPanel } from "../components/MainWindow/SearchPanel";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import * as tauriService from "../services/tauri";
import { createMockIpcHarness, getActiveHarness } from "./harness/tauriIpcMock";
import type { CaptureSession, HistoryItem, TextQueryResponse } from "../services/types";

const REVIEW_KEY = "maobu_review_progress_v1";
const RECENT_SEARCHES_KEY = "catwalk_recent_searches_v1";

const VOCAB_SEED: HistoryItem[] = [
  { id: "w0", original: "Principled BSDF", translated: "原理化 BSDF", sourceTier: "Blender", timestamp: "2026/10/01 10:00", isFavorite: true },
  { id: "w1", original: "Subsurface Scattering", translated: "次表面散射", sourceTier: "Blender", timestamp: "2026/10/01 10:01", isFavorite: true },
  { id: "w2", original: "Roughness", translated: "粗糙度", sourceTier: "Preset", timestamp: "2026/10/01 10:02", isFavorite: true },
  { id: "w3", original: "Ambient Occlusion", translated: "环境光遮蔽", sourceTier: "Blender", timestamp: "2026/10/01 10:03", isFavorite: true },
  { id: "w5", original: "Normal Map", translated: "法线贴图", sourceTier: "Preset", timestamp: "2026/10/01 10:04", isFavorite: true },
  { id: "h_nonfav", original: "Transient Term", translated: "临时词条", sourceTier: "Online", timestamp: "2026/10/01 10:05", isFavorite: false },
];

const CLIPBOARD_SEED = [
  { original: "Anisotropic", translated: "各向异性", sourceTier: "Preset", atMs: 1730000001000 },
  { original: "Displacement Map", translated: "置换贴图", sourceTier: "DeepL", atMs: 1730000002000 },
  { original: "Volumetric Fog", translated: "体积雾", sourceTier: "Bing", atMs: 1730000003000 },
];

const SESSIONS_SEED: CaptureSession[] = [
  {
    id: "sess_blender",
    timestamp: "2026/10/01 11:00",
    engine: "DeepL",
    targetLang: "zh-CN",
    blocks: [
      {
        original: "Shader Editor",
        translated: "着色器编辑器",
        sourceTier: "DeepL",
        logicalX: 10,
        logicalY: 20,
        logicalW: 120,
        logicalH: 24,
        bgCss: "#111",
        fgCss: "#fff",
      },
      {
        original: "Specular IOR Level",
        translated: "高光折射率层级",
        sourceTier: "Preset",
        logicalX: 10,
        logicalY: 60,
        logicalW: 160,
        logicalH: 24,
        bgCss: "#111",
        fgCss: "#fff",
      },
    ],
  },
  {
    id: "sess_unreal",
    timestamp: "2026/10/01 12:30",
    engine: "Google",
    targetLang: "zh-CN",
    blocks: [
      {
        original: "Nanite Virtualized Geometry",
        translated: "Nanite 虚拟化几何体",
        sourceTier: "Google",
        logicalX: 20,
        logicalY: 30,
        logicalW: 200,
        logicalH: 26,
        bgCss: "#111",
        fgCss: "#fff",
      },
    ],
  },
];

function setupHistoryPanelIpc(options?: {
  items?: HistoryItem[];
  clipboard?: typeof CLIPBOARD_SEED;
  sessions?: CaptureSession[];
}) {
  const items = (options?.items ?? VOCAB_SEED).map((x) => ({ ...x }));
  const clipboard = (options?.clipboard ?? CLIPBOARD_SEED).map((x) => ({ ...x }));
  const sessions = (options?.sessions ?? SESSIONS_SEED).map((x) => ({
    ...x,
    blocks: x.blocks.map((b) => ({ ...b })),
  }));
  const addedHistory: HistoryItem[] = [];

  createMockIpcHarness();
  (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
    switch (cmd) {
      case "cmd_get_history":
        return items.map((x) => ({ ...x }));
      case "cmd_add_history":
        if (args?.item) {
          addedHistory.push(args.item);
          items.unshift(args.item);
        }
        return null;
      case "cmd_get_clipboard_history":
        return clipboard.map((x) => ({ ...x }));
      case "cmd_get_capture_sessions":
        return sessions;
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
  return { addedHistory };
}

describe("Wave 3: HistoryPanel Mastery Analytics, Clipboard/Replay Boost & SearchPanel Upgrades", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).__TAURI_INTERNALS__;
    localStorage.clear();
  });

  describe("1. HistoryPanel Leitner 5-box mastery dashboard & box filtering", () => {
    it("displays 6-level mastery metrics and filters vocab list by clickable Leitner box pills", async () => {
      const now = Date.now();
      localStorage.setItem(
        REVIEW_KEY,
        JSON.stringify({
          // w0 omitted -> Box 0 (new & due)
          w1: { box: 1, lastReviewedAt: now }, // Box 1 (consolidating, not due)
          w2: { box: 2, lastReviewedAt: now - 5 * 86_400_000 }, // Box 2 (consolidating, overdue -> due)
          w3: { box: 3, lastReviewedAt: now }, // Box 3 (familiar, not due)
          w5: { box: 5, lastReviewedAt: now }, // Box 5 (mastered, not due)
        })
      );
      setupHistoryPanelIpc();
      render(<HistoryPanel />);

      await screen.findByText("Principled BSDF");
      const dashboard = screen.getByTestId("vocab-mastery-dashboard");
      expect(dashboard).toHaveTextContent("盒 0 新词 1");
      expect(dashboard).toHaveTextContent("盒 1–2 巩固中 2");
      expect(dashboard).toHaveTextContent("盒 3–4 熟悉 1");
      expect(dashboard).toHaveTextContent("盒 5 已掌握 1");
      expect(dashboard).toHaveTextContent("今日待复习 2");

      // Filter pills counts
      expect(screen.getByTestId("leitner-box-filter-all")).toHaveTextContent("全部 (5)");
      expect(screen.getByTestId("leitner-box-filter-0")).toHaveTextContent("盒 0 (1)");
      expect(screen.getByTestId("leitner-box-filter-1")).toHaveTextContent("盒 1 (1)");
      expect(screen.getByTestId("leitner-box-filter-2")).toHaveTextContent("盒 2 (1)");
      expect(screen.getByTestId("leitner-box-filter-3")).toHaveTextContent("盒 3 (1)");
      expect(screen.getByTestId("leitner-box-filter-4")).toHaveTextContent("盒 4 (0)");
      expect(screen.getByTestId("leitner-box-filter-5")).toHaveTextContent("盒 5 (1)");

      // Click Box 5 -> only Normal Map shown
      fireEvent.click(screen.getByTestId("leitner-box-filter-5"));
      expect(screen.getByTestId("leitner-box-filter-5")).toHaveAttribute("aria-pressed", "true");
      const denseList = screen.getByTestId("vocab-dense-list");
      expect(within(denseList).getByText("Normal Map")).toBeInTheDocument();
      expect(within(denseList).queryByText("Principled BSDF")).toBeNull();
      expect(within(denseList).queryByText("Roughness")).toBeNull();

      // Click Box 0 -> only Principled BSDF shown
      fireEvent.click(screen.getByTestId("leitner-box-filter-0"));
      expect(within(screen.getByTestId("vocab-dense-list")).getByText("Principled BSDF")).toBeInTheDocument();
      expect(within(screen.getByTestId("vocab-dense-list")).queryByText("Normal Map")).toBeNull();

      // Click empty Box 4 -> shows empty guidance with reset button
      fireEvent.click(screen.getByTestId("leitner-box-filter-4"));
      expect(screen.queryByTestId("vocab-dense-list")).toBeNull();
      expect(screen.getByText(/Leitner 盒 4 中暂无匹配词条/)).toBeInTheDocument();

      // Reset via pill "all" -> all 5 starred words restored
      fireEvent.click(screen.getByTestId("leitner-box-filter-all"));
      expect(within(screen.getByTestId("vocab-dense-list")).getByText("Principled BSDF")).toBeInTheDocument();
      expect(within(screen.getByTestId("vocab-dense-list")).getByText("Normal Map")).toBeInTheDocument();
    });
  });

  describe("2. HistoryPanel clipboard search, favorite to vocab & send to translator", () => {
    it("filters clipboard history, adds entry to vocabulary via cmdAddHistory, and dispatches open-in-translator", async () => {
      const { addedHistory } = setupHistoryPanelIpc();
      render(<HistoryPanel />);

      await screen.findByText("Principled BSDF");
      fireEvent.click(screen.getByTestId("subtab-clipboard"));

      expect(await screen.findByText("各向异性")).toBeInTheDocument();
      expect(screen.getByText("置换贴图")).toBeInTheDocument();
      expect(screen.getByText("体积雾")).toBeInTheDocument();

      // Search by engine/text
      const searchInput = screen.getByTestId("clipboard-history-search");
      fireEvent.change(searchInput, { target: { value: "DeepL" } });
      expect(screen.getByText("置换贴图")).toBeInTheDocument();
      expect(screen.queryByText("各向异性")).toBeNull();
      expect(screen.queryByText("体积雾")).toBeNull();

      // Favorite filtered entry #0 ("Displacement Map") -> calls cmdAddHistory
      const favBtn = screen.getByTestId("clip-fav-btn-0");
      expect(favBtn).toHaveTextContent("加入生词本");
      fireEvent.click(favBtn);

      await waitFor(() => {
        expect(addedHistory).toHaveLength(1);
        expect(addedHistory[0]).toMatchObject({
          original: "Displacement Map",
          translated: "置换贴图",
          sourceTier: "DeepL",
          isFavorite: true,
        });
        expect(screen.getByTestId("clip-fav-btn-0")).toHaveTextContent("已加入");
      });

      // Send filtered entry #0 to translator -> dispatches catwalk:open-in-translator
      const openSpy = vi.fn();
      window.addEventListener("catwalk:open-in-translator", openSpy);
      try {
        fireEvent.click(screen.getByTestId("clip-open-translator-btn-0"));
        expect(openSpy).toHaveBeenCalledTimes(1);
        const evt = openSpy.mock.calls[0][0] as CustomEvent<{ text: string }>;
        expect(evt.detail).toEqual({ text: "Displacement Map" });
      } finally {
        window.removeEventListener("catwalk:open-in-translator", openSpy);
      }
    });
  });

  describe("3. HistoryPanel replay session search, Markdown export & Ask AI", () => {
    it("filters capture replay sessions, exports Markdown table, and dispatches catwalk:ask-ai for full session", async () => {
      setupHistoryPanelIpc();
      let capturedBlob: Blob | null = null;
      const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((b: any) => {
        capturedBlob = b as Blob;
        return "blob:replay-md";
      });
      const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

      render(<HistoryPanel />);
      await screen.findByText("Principled BSDF");

      fireEvent.click(screen.getByTestId("subtab-replay"));
      expect(await screen.findByText(/Shader Editor/)).toBeInTheDocument();
      expect(screen.getByText(/Nanite Virtualized Geometry/)).toBeInTheDocument();

      // Filter by engine "DeepL"
      const replaySearch = screen.getByTestId("replay-session-search");
      fireEvent.change(replaySearch, { target: { value: "DeepL" } });
      expect(screen.getByText(/Shader Editor/)).toBeInTheDocument();
      expect(screen.queryByText(/Nanite Virtualized Geometry/)).toBeNull();

      // Open replay detail modal
      fireEvent.click(screen.getByTestId("replay-session-card-sess_blender"));
      const exportMdBtn = await screen.findByTestId("replay-export-md-btn");
      fireEvent.click(exportMdBtn);

      expect(createUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeUrlSpy).toHaveBeenCalledWith("blob:replay-md");
      expect(capturedBlob).not.toBeNull();
      const mdContent = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      expect(mdContent).toContain("# 猫步翻译 · 划词回放笔记");
      expect(mdContent).toContain("| 1 | Shader Editor | 着色器编辑器 | DeepL |");
      expect(mdContent).toContain("| 2 | Specular IOR Level | 高光折射率层级 | Preset |");

      // Ask AI for full session -> dispatches catwalk:ask-ai with concatenated blocks
      const askSpy = vi.fn();
      window.addEventListener("catwalk:ask-ai", askSpy);
      try {
        fireEvent.click(screen.getByTestId("replay-ask-ai-btn"));
        expect(askSpy).toHaveBeenCalledTimes(1);
        const evt = askSpy.mock.calls[0][0] as CustomEvent<{ source: string; translation: string }>;
        expect(evt.detail).toEqual({
          source: "Shader Editor\nSpecular IOR Level",
          translation: "着色器编辑器\n高光折射率层级",
        });
      } finally {
        window.removeEventListener("catwalk:ask-ai", askSpy);
      }
    });
  });

  describe("4. SearchPanel recent searches bar, add to glossary & AI deep follow-up", () => {
    const mockLookup = (term: string): TextQueryResponse => ({
      original: term,
      wordDetail: {
        phoneticUs: "",
        phoneticUk: "",
        pos: "Shader Node",
        definition: `主释义:${term}`,
        examples: [],
        cgDomainNote: "CG 术语 [BLENDER]",
      },
      results: [
        {
          engineName: "Blender 内置词典",
          translated: `引擎译文:${term}`,
          sourceTier: "Preset Dictionary",
        },
      ],
    });

    it("persists deduped recent searches (max 10) without button name collision, clears them, upserts glossary and dispatches catwalk:ask-ai", async () => {
      const querySpy = vi.spyOn(tauriService, "cmdQueryText").mockImplementation(async (t) => mockLookup(t));
      vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdAddHistory").mockResolvedValue();
      const glossarySpy = vi.spyOn(tauriService, "cmdUpsertCustomGlossaryEntry").mockResolvedValue();

      // Pre-seed 10 items to verify max-10 cap + dedup
      const seeded = Array.from({ length: 10 }, (_, i) => `Term${i + 1}`);
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(seeded));

      render(<SearchPanel settings={DEFAULT_SETTINGS} />);

      // Verify single textbox invariant
      expect(screen.getAllByRole("textbox")).toHaveLength(1);

      // Search "Principled BSDF" via built-in quick term button
      fireEvent.click(screen.getByRole("button", { name: "Principled BSDF" }));
      expect(await screen.findByText("主释义:Principled BSDF")).toBeInTheDocument();
      expect(querySpy).toHaveBeenCalledTimes(1);

      // Recent search bar shows "Principled BSDF" first, capped at 10, with safe aria-label
      const recentBar = screen.getByTestId("search-recent-bar");
      const recentChip = within(recentBar).getByRole("button", { name: "最近查询: Principled BSDF" });
      expect(recentChip).toBeInTheDocument();

      const storedAfter = JSON.parse(localStorage.getItem(RECENT_SEARCHES_KEY) || "[]") as string[];
      expect(storedAfter).toHaveLength(10);
      expect(storedAfter[0]).toBe("Principled BSDF");
      expect(storedAfter).not.toContain("Term10");

      // Clear search to return to empty state -> built-in "Principled BSDF" button must remain unique!
      fireEvent.click(screen.getByTitle("清空"));
      expect(screen.getByRole("button", { name: "Principled BSDF" })).toBeInTheDocument();

      // Click recent chip -> 0ms cached re-lookup (no additional cmdQueryText call)
      fireEvent.click(screen.getByRole("button", { name: "最近查询: Principled BSDF" }));
      expect(await screen.findByText("主释义:Principled BSDF")).toBeInTheDocument();
      expect(querySpy).toHaveBeenCalledTimes(1);

      // Click "+ 记入术语库" -> calls cmdUpsertCustomGlossaryEntry and updates button state
      const glossaryBtn = screen.getByTestId("search-add-glossary-btn");
      expect(glossaryBtn).toHaveTextContent("+ 记入术语库");
      fireEvent.click(glossaryBtn);
      await waitFor(() => {
        expect(glossarySpy).toHaveBeenCalledTimes(1);
        expect(glossarySpy).toHaveBeenCalledWith(
          expect.objectContaining({
            source: "Principled BSDF",
            target: "主释义:Principled BSDF",
          })
        );
        expect(screen.getByTestId("search-add-glossary-btn")).toHaveTextContent("已记入术语库");
      });

      // Click "✨ AI 深度追问" -> dispatches catwalk:ask-ai
      const askAiSpy = vi.fn();
      window.addEventListener("catwalk:ask-ai", askAiSpy);
      try {
        fireEvent.click(screen.getByTestId("search-ask-ai-btn"));
        expect(askAiSpy).toHaveBeenCalledTimes(1);
        const evt = askAiSpy.mock.calls[0][0] as CustomEvent<{ source: string; translation: string }>;
        expect(evt.detail).toEqual({
          source: "Principled BSDF",
          translation: "主释义:Principled BSDF",
        });
      } finally {
        window.removeEventListener("catwalk:ask-ai", askAiSpy);
      }

      // Clear recent search history
      fireEvent.click(screen.getByTestId("search-recent-clear"));
      expect(screen.queryByTestId("search-recent-bar")).toBeNull();
      expect(localStorage.getItem(RECENT_SEARCHES_KEY)).toBeNull();
    });
  });
});
