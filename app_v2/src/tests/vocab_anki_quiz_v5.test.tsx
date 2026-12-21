import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { HistoryPanel } from "../components/Vocabulary/HistoryPanel";
import { AnkiSyncModal } from "../components/Vocabulary/AnkiSyncModal";
import { SearchPanel } from "../components/MainWindow/SearchPanel";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import * as tauriService from "../services/tauri";
import { createMockIpcHarness, getActiveHarness } from "./harness/tauriIpcMock";
import type { HistoryItem, TextQueryResponse } from "../services/types";

const REVIEW_KEY = "maobu_review_progress_v1";
const VOCAB_NOTES_KEY = "catwalk_vocab_notes_v1";

const SAMPLE_VOCAB: HistoryItem[] = [
  {
    id: "q1",
    original: "Subsurface Scattering",
    translated: "次表面散射",
    sourceTier: "Blender",
    timestamp: "2026/12/01 10:00",
    isFavorite: true,
  },
  {
    id: "q2",
    original: "Roughness",
    translated: "粗糙度",
    sourceTier: "Preset",
    timestamp: "2026/12/01 10:01",
    isFavorite: true,
  },
  {
    id: "q3",
    original: "Normal Map",
    translated: "法线贴图",
    sourceTier: "Preset",
    timestamp: "2026/12/01 10:02",
    isFavorite: true,
  },
];

function setupHistoryIpc(items: HistoryItem[] = SAMPLE_VOCAB) {
  createMockIpcHarness();
  (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string) => {
    switch (cmd) {
      case "cmd_get_history":
        return items.map((x) => ({ ...x }));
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

const pressWindowKey = (key: string, code: string) =>
  fireEvent(window, new KeyboardEvent("keydown", { key, code, bubbles: true }));

describe("Wave 5: Vocab 4-Choice Quiz, Personal Notes, Anki Live Preview & Search Morphology", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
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
    localStorage.clear();
  });

  describe("1. HistoryPanel 四选一极速词义闯关模式（点击 + 1–4 键 + 连击 + Leitner 自动推进）", () => {
    it("generates 4 unique Chinese options, supports click & 1–4 key answers, tracks streak and updates Leitner boxes", async () => {
      setupHistoryIpc();
      render(<HistoryPanel />);

      await screen.findByText("Subsurface Scattering");
      fireEvent.click(screen.getByText(/开始复习/).closest("button")!);
      await screen.findByText("生词复习");

      // 切换至「🎯 四选一闯关」模式
      const quizToggle = screen.getByTestId("review-quiz-toggle");
      fireEvent.click(quizToggle);
      expect(quizToggle).toHaveAttribute("aria-pressed", "true");

      // 初始连对为 0
      expect(screen.getByTestId("review-quiz-streak")).toHaveTextContent("🔥 连对 0");

      // 验证生成 4 个去重中文选项
      const optionsBox1 = screen.getByTestId("review-quiz-options");
      const btns1 = within(optionsBox1).getAllByRole("button");
      expect(btns1).toHaveLength(4);
      const uniqueTexts1 = new Set(btns1.map((b) => b.textContent?.replace(/^[1-4]/, "").trim()));
      expect(uniqueTexts1.size).toBe(4);

      // 第 1 题：点击正确答案 -> 绿高亮 + 🔥 连对 1 + Leitner 盒晋级 >= 1
      const correctBtn1 = btns1.find((b) => b.getAttribute("data-correct") === "true")!;
      fireEvent.click(correctBtn1);
      expect(correctBtn1).toHaveAttribute("data-quiz-state", "correct");
      expect(screen.getByTestId("review-quiz-streak")).toHaveTextContent("🔥 连对 1");

      const storedAfterQ1 = JSON.parse(localStorage.getItem(REVIEW_KEY) || "{}");
      expect(storedAfterQ1.q1?.box).toBe(1);

      // 立刻进入第 2 题
      fireEvent.click(screen.getByTestId("review-quiz-next-btn"));
      await waitFor(() => expect(screen.getByText("2 / 3")).toBeInTheDocument());

      // 第 2 题：通过数字键 1–4 作答正确答案 -> 🔥 连对 2 + Leitner 盒晋级
      const btns2 = within(screen.getByTestId("review-quiz-options")).getAllByRole("button");
      const correctIdx2 = btns2.findIndex((b) => b.getAttribute("data-correct") === "true");
      expect(correctIdx2).toBeGreaterThanOrEqual(0);
      pressWindowKey(String(correctIdx2 + 1), `Digit${correctIdx2 + 1}`);

      expect(btns2[correctIdx2]).toHaveAttribute("data-quiz-state", "correct");
      expect(screen.getByTestId("review-quiz-streak")).toHaveTextContent("🔥 连对 2");

      const storedAfterQ2 = JSON.parse(localStorage.getItem(REVIEW_KEY) || "{}");
      expect(storedAfterQ2.q2?.box).toBe(1);

      // 立刻进入第 3 题
      fireEvent.click(screen.getByTestId("review-quiz-next-btn"));
      await waitFor(() => expect(screen.getByText("3 / 3")).toBeInTheDocument());

      // 第 3 题：通过数字键 1–4 选错答案 -> 红高亮 + 正确答案绿高亮 + 连对归零 + Leitner 盒置 0
      const btns3 = within(screen.getByTestId("review-quiz-options")).getAllByRole("button");
      const wrongIdx3 = btns3.findIndex((b) => b.getAttribute("data-correct") === "false");
      const correctIdx3 = btns3.findIndex((b) => b.getAttribute("data-correct") === "true");
      pressWindowKey(String(wrongIdx3 + 1), `Digit${wrongIdx3 + 1}`);

      expect(btns3[wrongIdx3]).toHaveAttribute("data-quiz-state", "wrong");
      expect(btns3[correctIdx3]).toHaveAttribute("data-quiz-state", "correct");
      expect(screen.getByTestId("review-quiz-streak")).toHaveTextContent("🔥 连对 0");

      const storedAfterQ3 = JSON.parse(localStorage.getItem(REVIEW_KEY) || "{}");
      expect(storedAfterQ3.q3?.box).toBe(0);

      // 推进至结算画面，展示最高连对 🔥 2
      fireEvent.click(screen.getByTestId("review-quiz-next-btn"));
      expect(await screen.findByText("本轮复习完成")).toBeInTheDocument();
      expect(screen.getByText(/最高连对/)).toBeInTheDocument();
    });
  });

  describe("2. HistoryPanel 生词个人记忆笔记（localStorage 持久化 + Markdown 同步导出）", () => {
    it("keeps a failed note edit open and preserves the draft for retry", async () => {
      setupHistoryIpc();
      const setItem = Storage.prototype.setItem;
      let rejectNotes = true;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
        if (rejectNotes && key === VOCAB_NOTES_KEY) throw new DOMException("Storage full", "QuotaExceededError");
        setItem.call(this, key, value);
      });
      const { unmount } = render(<HistoryPanel />);
      fireEvent.click(await screen.findByTestId("vocab-note-btn-q1"));
      const note = "皮肤与玉石材质必开 SSS 通道";
      const input = screen.getByTestId("vocab-note-input-q1");
      fireEvent.change(input, { target: { value: note } });
      fireEvent.click(screen.getByTestId("vocab-note-save-q1"));

      expect(screen.getByRole("alert")).toHaveTextContent("笔记保存失败");
      expect(input).toBeInTheDocument();
      expect(input).toHaveValue(note);
      expect(localStorage.getItem(VOCAB_NOTES_KEY)).toBeNull();

      rejectNotes = false;
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      unmount();
      render(<HistoryPanel />);
      expect(await screen.findByTestId("vocab-note-display-q1")).toHaveTextContent(note);
    });

    it("opens inline note editor, persists to catwalk_vocab_notes_v1, renders below card, and exports into Markdown", async () => {
      setupHistoryIpc();
      let capturedBlob: Blob | null = null;
      vi.spyOn(URL, "createObjectURL").mockImplementation((b: any) => {
        capturedBlob = b as Blob;
        return "blob:mock-notes-md";
      });
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

      const { unmount } = render(<HistoryPanel />);
      await screen.findByText("Subsurface Scattering");

      // 点击 📝 记忆笔记 展开行内编辑框
      fireEvent.click(screen.getByTestId("vocab-note-btn-q1"));
      const noteInput = screen.getByTestId("vocab-note-input-q1") as HTMLInputElement;
      fireEvent.change(noteInput, { target: { value: "皮肤与玉石材质必开 SSS 通道" } });
      fireEvent.click(screen.getByTestId("vocab-note-save-q1"));

      // 卡片下方优雅呈现并持久化至 localStorage
      expect(screen.getByTestId("vocab-note-display-q1")).toHaveTextContent("皮肤与玉石材质必开 SSS 通道");
      const persisted = JSON.parse(localStorage.getItem(VOCAB_NOTES_KEY) || "{}");
      expect(persisted.q1).toBe("皮肤与玉石材质必开 SSS 通道");

      // 同步导出至 Markdown 笔记表格
      fireEvent.click(screen.getByTestId("vocab-export-md-btn"));
      expect(capturedBlob).not.toBeNull();
      const mdText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      expect(mdText).toContain("记忆笔记");
      expect(mdText).toContain("皮肤与玉石材质必开 SSS 通道");

      // 重新挂载后笔记依然持久化展示
      unmount();
      render(<HistoryPanel />);
      await screen.findByText("Subsurface Scattering");
      expect(screen.getByTestId("vocab-note-display-q1")).toHaveTextContent("皮肤与玉石材质必开 SSS 通道");
    });
  });

  describe("3. AnkiSyncModal 正反面实时翻转预览 + 3 套制卡模板 + 快捷标签胶囊", () => {
    it("flips live card preview, switches 3 card templates, and toggles quick tags into preview & sync payload", async () => {
      createMockIpcHarness();
      let capturedSyncArgs: any = null;
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === "cmd_anki_check_connection") {
          return {
            connected: true,
            version: 6,
            decks: ["Catwalk Vocabulary"],
            models: ["Basic"],
            message: "OK",
          };
        }
        if (cmd === "cmd_anki_sync_notes") {
          capturedSyncArgs = args;
          return { total: args?.notes?.length || 0, added: 3, skipped: 0, errors: [] };
        }
        return null;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      render(<AnkiSyncModal isOpen={true} onClose={vi.fn()} items={SAMPLE_VOCAB} />);
      expect(await screen.findByText(/AnkiConnect 已连接 \(API v6\)/)).toBeInTheDocument();

      // 预览正面显示首条待同步生词
      const preview = screen.getByTestId("anki-card-preview");
      expect(preview).toHaveAttribute("data-flipped", "false");
      expect(preview).toHaveTextContent("Subsurface Scattering");

      // 点击翻转至背面，显示译文与分类
      fireEvent.click(preview);
      expect(preview).toHaveAttribute("data-flipped", "true");
      expect(preview).toHaveTextContent("次表面散射");
      expect(preview).toHaveTextContent("Blender");

      // 再次点击翻回正面
      fireEvent.click(preview);
      expect(preview).toHaveAttribute("data-flipped", "false");

      // 切换 3 套制卡模板：CG 专业详卡 / 拼写填空卡 / 经典双语卡
      const tplSelector = screen.getByTestId("anki-template-selector");
      expect(within(tplSelector).getByText("经典双语卡")).toBeInTheDocument();
      expect(within(tplSelector).getByText("CG 专业详卡")).toBeInTheDocument();
      expect(within(tplSelector).getByText("拼写填空卡")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("anki-template-cloze"));
      expect(preview).toHaveAttribute("data-template", "cloze");
      expect(preview).toHaveTextContent("S________ S________");
      expect(preview).toHaveTextContent("提示释义：次表面散射");

      fireEvent.click(screen.getByTestId("anki-template-cg_pro"));
      expect(preview).toHaveAttribute("data-template", "cg_pro");
      expect(preview).toHaveTextContent("CG 领域 · Blender");

      // 点击快捷标签胶囊 #CG、#Blender、#高频、#学术
      fireEvent.click(screen.getByTestId("anki-quick-tag-CG"));
      fireEvent.click(screen.getByTestId("anki-quick-tag-Blender"));
      fireEvent.click(screen.getByTestId("anki-quick-tag-高频"));
      fireEvent.click(screen.getByTestId("anki-quick-tag-学术"));
      expect(preview).toHaveTextContent("#CG");
      expect(preview).toHaveTextContent("#Blender");

      // 一键同步校验 payload 保留原词/译文并携带追加的快捷标签
      fireEvent.click(screen.getByRole("button", { name: /一键同步至 Anki \(3\)/ }));
      expect(await screen.findByText(/🎉 同步成功！/)).toBeInTheDocument();
      expect(capturedSyncArgs?.notes[0]?.original).toBe("Subsurface Scattering");
      expect(capturedSyncArgs?.notes[0]?.translated).toBe("次表面散射");
      expect(capturedSyncArgs?.notes[0]?.tags).toEqual(
        expect.arrayContaining(["CG", "Blender", "高频", "学术"])
      );
    });
  });

  describe("4. SearchPanel 0ms 离线英语构词法与词缀速记卡 + 锁定不变量", () => {
    const buildResp = (term: string, def: string): TextQueryResponse => ({
      original: term,
      wordDetail: {
        phoneticUs: "",
        phoneticUk: "",
        pos: "CG Term",
        definition: def,
        examples: [],
        cgDomainNote: "CG 术语 [BLENDER]",
      },
      results: [
        {
          engineName: "Blender 内置词典",
          translated: def,
          sourceTier: "Preset Dictionary",
        },
      ],
    });

    it("renders 0ms offline morphology breakdown for prefixed/suffixed/hyphenated/compound English terms while keeping single textbox invariant", async () => {
      vi.spyOn(tauriService, "cmdTranslatePhrasesStyled").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdGetHistory").mockResolvedValue([]);
      vi.spyOn(tauriService, "cmdAddHistory").mockResolvedValue();
      vi.spyOn(tauriService, "cmdQueryText").mockImplementation(async (term) =>
        buildResp(term, `释义:${term}`)
      );

      render(<SearchPanel settings={DEFAULT_SETTINGS} />);
      expect(screen.getAllByRole("textbox")).toHaveLength(1);

      const queryAndCheck = async (term: string, expectedPieces: string[]) => {
        const input = screen.getByRole("textbox");
        fireEvent.change(input, { target: { value: term } });
        fireEvent.keyDown(input, { key: "Enter" });
        const card = await screen.findByTestId("search-morphology-card");
        for (const piece of expectedPieces) {
          expect(card).toHaveTextContent(piece);
        }
        // 全页面始终只有一个 textbox
        expect(screen.getAllByRole("textbox")).toHaveLength(1);
      };

      await queryAndCheck("Subsurface Scattering", ["sub-", "surface", "scatter", "-ing"]);
      await queryAndCheck("Reconstruction", ["re-", "construct", "-tion"]);
      await queryAndCheck("Anti-aliasing", ["anti-", "alias", "-ing"]);
      await queryAndCheck("Roughness", ["rough", "-ness"]);

      // 验证最近查词胶囊仍保有防重名碰撞的 aria-label
      expect(screen.getByRole("button", { name: "最近查询: Roughness" })).toBeInTheDocument();

      // 纯中文查询不展示英文构词法卡片
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "次表面散射" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await screen.findAllByText("释义:次表面散射");
      expect(screen.queryByTestId("search-morphology-card")).toBeNull();
    });
  });
});
