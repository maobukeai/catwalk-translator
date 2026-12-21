import React, { useEffect, useMemo, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { Star, Search, Clock, Volume2, Trash2, Trash, Inbox, Play, X, Copy, Check, Camera, FileText, GraduationCap, Eye, RotateCcw, ClipboardList, CheckSquare, AlertCircle, ArrowUpRight, Download, PenLine, BarChart3, Sparkles, Target, Flame, StickyNote, ChevronRight, Layers } from "lucide-react";
import { cmdGetHistory, cmdAddHistory, cmdToggleFavorite, cmdDeleteHistoryEntry, cmdDeleteHistoryEntries, cmdBatchSetFavorite, cmdClearHistory, cmdClearUnfavoritedHistory, cmdGetCaptureSessions, cmdClearCaptureSessions, cmdGetClipboardHistory, cmdClearClipboardHistory, type ClipboardHistoryEntry } from "../../services/tauri";
import { speakText } from "../../services/tts";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { useAppTheme } from "../../hooks/useAppTheme";
import { useSlidingIndicator } from "../../hooks/useSlidingIndicator";
import { SlidingHighlight } from "../Common/SlidingHighlight";
import { detectSpeechLang } from "../../services/langDetect";
import type { HistoryItem, CaptureSession } from "../../services/types";
import { AnkiSyncModal } from "./AnkiSyncModal";

/* ── 复习模式：Leitner 盒子间隔重复（localStorage 轻量持久化） ──────────────── */

interface ReviewProgress {
  box: number; // 0~5，盒子越高间隔越长
  lastReviewedAt: number;
}

/** 各盒子的复习间隔（天）；盒 0 立即到期 */
const REVIEW_INTERVAL_DAYS = [0, 1, 2, 4, 7, 15];
const REVIEW_KEY = "maobu_review_progress_v1";
const VOCAB_NOTES_KEY = "catwalk_vocab_notes_v1";
const MAX_REVIEW_QUEUE = 30;

/** 内置 CG / 技术术语中文干扰项池（确保四选一闯关始终有 4 个去重选项） */
const BUILTIN_QUIZ_DISTRACTORS: string[] = [
  "次表面散射",
  "环境光遮蔽",
  "法线贴图",
  "粗糙度",
  "各向异性",
  "置换贴图",
  "全局光照",
  "体积雾",
  "菲涅尔效应",
  "光线追踪",
  "顶点权重",
  "布尔运算",
  "细分曲面",
  "烘焙贴图",
  "镜面反射",
  "抗锯齿",
  "视锥剔除",
  "骨骼蒙皮",
  "物理着色",
  "色调映射",
  "景深模糊",
  "焦散效果",
  "拓扑重构",
  "原理化着色器",
];

type ReviewMode = "flip" | "dictation" | "quiz";

interface QuizOption {
  text: string;
  isCorrect: boolean;
}

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function buildQuizOptions(item: HistoryItem, pool: HistoryItem[]): QuizOption[] {
  const correct = item.translated.trim();
  const seen = new Set<string>([correct.toLowerCase()]);
  const distractorPool: string[] = [];

  for (const candidate of pool) {
    if (candidate.id === item.id) continue;
    const text = candidate.translated.trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    distractorPool.push(text);
  }
  for (const fallback of BUILTIN_QUIZ_DISTRACTORS) {
    const text = fallback.trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    distractorPool.push(text);
  }

  // 基于词条 ID 确定性排序，避免无关重渲染导致选项跳动
  const seed = stableHash(`${item.id}|${item.original}`);
  const rankedDistractors = distractorPool
    .map((text, idx) => ({ text, score: stableHash(`${seed}|${idx}|${text}`) }))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
    .map((d) => ({ text: d.text, isCorrect: false }));

  const options: QuizOption[] = [
    { text: correct, isCorrect: true },
    ...rankedDistractors,
  ];

  // 确定性洗牌（Fisher-Yates）
  let state = seed || 1;
  for (let i = options.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = options[i];
    options[i] = options[j];
    options[j] = tmp;
  }
  return options;
}

function loadVocabNotes(): Record<string, string> {
  try {
    const raw = localStorage.getItem(VOCAB_NOTES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.trim()) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function loadReviewProgress(): Record<string, ReviewProgress> {
  try {
    const raw = localStorage.getItem(REVIEW_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? obj : {};
  } catch {
    return {};
  }
}

function persistReviewProgress(progress: Record<string, ReviewProgress>) {
  try {
    localStorage.setItem(REVIEW_KEY, JSON.stringify(progress));
  } catch {
    /* 存储不可用时静默降级为会话内记忆 */
  }
}

function isReviewDue(progress: Record<string, ReviewProgress>, id: string): boolean {
  const p = progress[id];
  if (!p) return true;
  const intervalDays = REVIEW_INTERVAL_DAYS[Math.min(p.box, REVIEW_INTERVAL_DAYS.length - 1)];
  if (intervalDays === 0) return true;
  return Date.now() >= p.lastReviewedAt + intervalDays * 86_400_000;
}

/** Humanised next-due label for the vocab list badges. */
function nextDueText(progress: Record<string, ReviewProgress>, id: string): string {
  if (!progress[id]) return "新词";
  if (isReviewDue(progress, id)) return "待复习";
  const intervalDays = REVIEW_INTERVAL_DAYS[Math.min(progress[id].box, REVIEW_INTERVAL_DAYS.length - 1)];
  const nextAt = progress[id].lastReviewedAt + intervalDays * 86_400_000;
  const days = Math.max(1, Math.ceil((nextAt - Date.now()) / 86_400_000));
  return days <= 1 ? "明天到期" : `${days} 天后`;
}

interface DictationDiffSegment {
  text: string;
  ok: boolean;
}

function evaluateDictation(rawInput: string, rawTarget: string): {
  isExact: boolean;
  isWordLevel: boolean;
  segments: DictationDiffSegment[];
} {
  const inputTrim = rawInput.trim();
  const targetTrim = rawTarget.trim();
  const isExact = inputTrim.length > 0 && inputTrim.toLowerCase() === targetTrim.toLowerCase();
  const targetWords = targetTrim.split(/\s+/).filter(Boolean);
  if (targetWords.length > 1) {
    const inputWords = inputTrim.split(/\s+/).filter(Boolean);
    const segments = targetWords.map((word, idx) => ({
      text: word,
      ok: (inputWords[idx] || "").toLowerCase() === word.toLowerCase(),
    }));
    return { isExact, isWordLevel: true, segments };
  }
  const segments = Array.from(targetTrim).map((ch, idx) => ({
    text: ch,
    ok: (inputTrim[idx] || "").toLowerCase() === ch.toLowerCase(),
  }));
  return { isExact, isWordLevel: false, segments };
}

function escapeMdCell(val: string): string {
  return (val || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export const HistoryPanel: React.FC = () => {
  const { settings } = useSettingsStore();
  const { isLight } = useAppTheme();

  const [history, setHistory] = useState<HistoryItem[]>([]);
  const historyLoadId = useRef(0);
  const [historyLoadFailed, setHistoryLoadFailed] = useState(false);
  const [pendingFavorites, setPendingFavorites] = useState<Set<string>>(() => new Set());
  const [favoriteErrorId, setFavoriteErrorId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [leitnerBoxFilter, setLeitnerBoxFilter] = useState<"all" | 0 | 1 | 2 | 3 | 4 | 5>("all");
  const [clipSearchQuery, setClipSearchQuery] = useState("");
  const [replaySearchQuery, setReplaySearchQuery] = useState("");
  const [pendingClipFavorite, setPendingClipFavorite] = useState<string | null>(null);
  const [clipFavoriteError, setClipFavoriteError] = useState(false);
  const [visibleCount, setVisibleCount] = useState(30);
  const [visibleClipCount, setVisibleClipCount] = useState(20);
  const [visibleSessionCount, setVisibleSessionCount] = useState(10);
  // ── 生词本与查询历史彻底解耦（我的生词本 / 查询历史 / 剪贴板 / 划词回放）───────────
  const [activeSubTab, setActiveSubTab] = useState<'vocabulary' | 'history' | 'clipboard' | 'replay'>('vocabulary');
  const [showAnkiModal, setShowAnkiModal] = useState(false);
  const subTabSlider = useSlidingIndicator<HTMLDivElement>(activeSubTab);

  // ── 批量操作状态 ──────────────────────────────────────────────────────────
  const [isBatchMode, setIsBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isBatchProcessing, setIsBatchProcessing] = useState(false);

  // ── 跨平台安全确认弹窗状态（消除 window.confirm 在 WebView2 下被阻断的问题） ──
  const [confirmModal, setConfirmModal] = useState<{
    title: string;
    body: string;
    confirmText?: string;
    danger?: boolean;
    onConfirm: () => Promise<void> | void;
  } | null>(null);

  useEffect(() => {
    setSelectedIds(new Set());
    setVisibleCount(30);
  }, [searchQuery, activeSubTab, leitnerBoxFilter]);

  // ── 划词回放：整场截图翻译会话 ────────────────────────────────────────────
  const [sessions, setSessions] = useState<CaptureSession[]>([]);

  // ── 剪贴板翻译历史：被动监听翻译成功的条目（上限 200 条） ─────────────────
  const [clipHistory, setClipHistory] = useState<ClipboardHistoryEntry[]>([]);
  useEffect(() => {
    cmdGetClipboardHistory().then((list) => setClipHistory(list ?? [])).catch(() => undefined);
  }, []);
  const [replay, setReplay] = useState<CaptureSession | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ key: string; status: "copying" | "copied" | "failed" } | null>(null);
  const copyAttemptRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copying = copyFeedback?.status === "copying";
  const replayCopyStatus = replay && copyFeedback?.key === `replay:${replay.id}` ? copyFeedback.status : null;

  useEffect(() => {
    return () => {
      copyAttemptRef.current += 1;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (quizAdvanceTimerRef.current) clearTimeout(quizAdvanceTimerRef.current);
    };
  }, []);

  // ── 复习模式状态 ──────────────────────────────────────────────────────────
  const [reviewProgress, setReviewProgress] = useState<Record<string, ReviewProgress>>({});
  const [reviewQueue, setReviewQueue] = useState<HistoryItem[]>([]);
  const [reviewIndex, setReviewIndex] = useState(0);
  const [reviewRevealed, setReviewRevealed] = useState(false);
  const [reviewStats, setReviewStats] = useState({ known: 0, fuzzy: 0, forgot: 0 });
  const [reviewFinished, setReviewFinished] = useState(false);
  const [reviewMode, setReviewMode] = useState<ReviewMode>("flip");
  const dictationMode = reviewMode === "dictation";
  const quizMode = reviewMode === "quiz";
  const [dictationInput, setDictationInput] = useState("");
  const [dictationSubmitted, setDictationSubmitted] = useState(false);
  const dictationInputRef = useRef<HTMLInputElement | null>(null);

  // ── 四选一极速闯关状态 ─────────────────────────────────────────────────────
  const [quizSelectedIdx, setQuizSelectedIdx] = useState<number | null>(null);
  const [quizStreak, setQuizStreak] = useState(0);
  const [quizBestStreak, setQuizBestStreak] = useState(0);
  const quizAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── 生词个人记忆笔记（localStorage 轻量持久化） ────────────────────────────
  const [vocabNotes, setVocabNotes] = useState<Record<string, string>>(() => loadVocabNotes());
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaveFailed, setNoteSaveFailed] = useState(false);

  useEffect(() => {
    setReviewProgress(loadReviewProgress());
    setVocabNotes(loadVocabNotes());
  }, []);

  const loadSessions = async () => {
    try {
      setSessions(await cmdGetCaptureSessions());
    } catch (err) {
      console.error("Failed to load capture sessions:", err);
    }
  };

  useEffect(() => {
    loadSessions();
  }, []);

  const handleExportReplay = (session: CaptureSession) => {
    const lines = session.blocks.map(
      (b) => `${b.original}\n${b.translated}  [${b.sourceTier}]`
    );
    const content = `猫步翻译 · 划词回放 ${session.timestamp} (引擎: ${session.engine} → ${session.targetLang})\n${"=".repeat(48)}\n\n${lines.join("\n\n")}\n`;
    const blob = new Blob([content], { type: "text/plain;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `capture_replay_${session.id}.txt`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleExportReplayMarkdown = (session: CaptureSession) => {
    const rows = session.blocks.map(
      (b, idx) =>
        `| ${idx + 1} | ${escapeMdCell(b.original)} | ${escapeMdCell(b.translated || "（未翻译）")} | ${escapeMdCell(b.sourceTier || session.engine)} |`
    );
    const content = [
      "# 猫步翻译 · 划词回放笔记",
      "",
      `> 回放时间：${session.timestamp} · 引擎：${session.engine} → ${session.targetLang} · 共 ${session.blocks.length} 个文本块`,
      "",
      "| # | 原文 | 译文 | 来源 |",
      "| :--- | :--- | :--- | :--- |",
      ...rows,
      "",
    ].join("\n");
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `capture_replay_${session.id}.md`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleAskAiReplay = (session: CaptureSession) => {
    if (!session.blocks || session.blocks.length === 0) return;
    const source = session.blocks
      .map((b) => b.original.trim())
      .filter(Boolean)
      .join("\n");
    const translation = session.blocks
      .map((b) => (b.translated || "").trim())
      .filter(Boolean)
      .join("\n");
    if (!source && !translation) return;
    window.dispatchEvent(
      new CustomEvent("catwalk:ask-ai", {
        detail: {
          source,
          translation,
        },
      })
    );
    setReplay(null);
  };

  const copyHistoryText = async (key: string, text: string) => {
    if (copying) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    const attempt = ++copyAttemptRef.current;
    setCopyFeedback({ key, status: "copying" });
    try {
      await navigator.clipboard.writeText(text);
      if (attempt !== copyAttemptRef.current) return;
      setCopyFeedback({ key, status: "copied" });
      copyTimerRef.current = setTimeout(() => setCopyFeedback(null), 1800);
    } catch {
      if (attempt === copyAttemptRef.current) setCopyFeedback({ key, status: "failed" });
    }
  };

  const handleClearSessions = () => {
    if (sessions.length === 0) return;
    setConfirmModal({
      title: "清空划词回放记录",
      body: `确定要清空全部 ${sessions.length} 场划词回放记录吗？`,
      confirmText: "清空回放",
      danger: true,
      onConfirm: async () => {
        try {
          await cmdClearCaptureSessions();
          setSessions([]);
          setReplay(null);
        } catch (err) {
          console.error("Failed to clear capture sessions:", err);
        }
      },
    });
  };

  const loadHistory = async () => {
    const id = ++historyLoadId.current;
    try {
      const items = await cmdGetHistory();
      if (id !== historyLoadId.current) return;
      setHistory(items);
      setHistoryLoadFailed(false);
    } catch (err) {
      if (id === historyLoadId.current) setHistoryLoadFailed(true);
      console.error("Failed to load history:", err);
    }
  };

  useEffect(() => {
    void loadHistory();
  }, []);

  const handleToggleFav = async (id: string) => {
    if (pendingFavorites.has(id)) return;
    setFavoriteErrorId((previous) => previous === id ? null : previous);
    setPendingFavorites((prev) => new Set(prev).add(id));
    try {
      const isFavorite = await cmdToggleFavorite(id);
      setHistory((prev) => prev.map((item) => item.id === id ? { ...item, isFavorite } : item));
      await loadHistory();
    } catch (err) {
      setFavoriteErrorId(id);
      console.error("Failed to toggle favorite:", err);
    } finally {
      setPendingFavorites((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const handleSpeech = (text: string) => {
    speakText(text, { lang: detectSpeechLang(text) });
  };

  const handleDelete = async (id: string) => {
    try {
      await cmdDeleteHistoryEntry(id);
      await loadHistory();
    } catch (err) {
      console.error("Failed to delete history entry:", err);
    }
  };

  const handleClearUnfavorited = () => {
    const unfavoritedCount = history.filter((i) => !i.isFavorite).length;
    if (unfavoritedCount === 0) return;
    setConfirmModal({
      title: "清空未收藏历史记录",
      body: `确定要清空 ${unfavoritedCount} 条未收藏的临时查询历史吗？\n\n您的生词本（${favoriteCount} 条已收藏生词 ⭐）将受到永久完整保护。`,
      confirmText: `清空 ${unfavoritedCount} 条历史`,
      danger: true,
      onConfirm: async () => {
        try {
          await cmdClearUnfavoritedHistory();
          await loadHistory();
        } catch (err) {
          console.error("Failed to clear unfavorited history:", err);
        }
      },
    });
  };

  const handleClearAll = () => {
    if (history.length === 0) return;
    setConfirmModal({
      title: "清空全部历史与生词本",
      body: `确定要清空全部 ${history.length} 条记录（包括生词本中收藏的 ${favoriteCount} 个生词）吗？\n\n此操作不可撤销，请谨慎操作。`,
      confirmText: "全部彻底清空",
      danger: true,
      onConfirm: async () => {
        try {
          await cmdClearHistory();
          await loadHistory();
        } catch (err) {
          console.error("Failed to clear history:", err);
        }
      },
    });
  };

  const handleClearClipboardHistory = () => {
    if (clipHistory.length === 0) return;
    setConfirmModal({
      title: "清空剪贴板翻译历史",
      body: `确定要清空全部 ${clipHistory.length} 条剪贴板翻译历史记录吗？此操作不可撤销。`,
      confirmText: "清空记录",
      danger: true,
      onConfirm: async () => {
        try {
          await cmdClearClipboardHistory();
          setClipHistory([]);
        } catch (err) {
          console.warn("Failed to clear clipboard history:", err);
        }
      },
    });
  };

  const favoriteOriginals = useMemo(
    () => new Set(history.filter((item) => item.isFavorite).map((item) => item.original)),
    [history]
  );

  const handleFavoriteClipboardEntry = async (entry: ClipboardHistoryEntry) => {
    if (pendingClipFavorite !== null || favoriteOriginals.has(entry.original)) return;
    setPendingClipFavorite(entry.original);
    setClipFavoriteError(false);
    const newHist: HistoryItem = {
      id: `clip_${crypto.randomUUID()}`,
      original: entry.original,
      translated: entry.translated,
      sourceTier: entry.sourceTier || "剪贴板",
      timestamp: new Date(entry.atMs || Date.now()).toLocaleString(),
      isFavorite: true,
    };
    try {
      await cmdAddHistory(newHist);
      await loadHistory();
    } catch (err) {
      setClipFavoriteError(true);
      console.error("Failed to favorite clipboard entry:", err);
    } finally {
      setPendingClipFavorite(null);
    }
  };

  const query = searchQuery.trim().toLowerCase();
  const filteredItems = history.filter((item) => {
    // 生词本视图：100% 严格仅展示用户主动点亮 ⭐ 收藏的生词
    if (activeSubTab === "vocabulary") {
      if (!item.isFavorite) return false;
      if (leitnerBoxFilter !== "all") {
        const itemBox = Math.min(Math.max(reviewProgress[item.id]?.box ?? 0, 0), 5);
        if (itemBox !== leitnerBoxFilter) return false;
      }
    }
    if (query) {
      return item.original.toLowerCase().includes(query) || item.translated.toLowerCase().includes(query);
    }
    return true;
  });

  const clipQuery = clipSearchQuery.trim().toLowerCase();
  const filteredClipHistory = clipQuery
    ? clipHistory.filter(
        (e) =>
          e.original.toLowerCase().includes(clipQuery) ||
          e.translated.toLowerCase().includes(clipQuery) ||
          (e.sourceTier || "").toLowerCase().includes(clipQuery)
      )
    : clipHistory;

  const replayQuery = replaySearchQuery.trim().toLowerCase();
  const filteredSessions = replayQuery
    ? sessions.filter(
        (s) =>
          (s.engine || "").toLowerCase().includes(replayQuery) ||
          (s.targetLang || "").toLowerCase().includes(replayQuery) ||
          (s.timestamp || "").toLowerCase().includes(replayQuery) ||
          s.blocks.some(
            (b) =>
              b.original.toLowerCase().includes(replayQuery) ||
              (b.translated || "").toLowerCase().includes(replayQuery) ||
              (b.sourceTier || "").toLowerCase().includes(replayQuery)
          )
      )
    : sessions;

  /* ── 批量操作逻辑 ────────────────────────────────────────────────────────── */
  const handleToggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const allVisibleSelected = filteredItems.length > 0 && filteredItems.every((i) => selectedIds.has(i.id));

  const handleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredItems.map((i) => i.id)));
    }
  };

  const handleBatchUnfavorite = async () => {
    if (selectedIds.size === 0) return;
    setIsBatchProcessing(true);
    try {
      await cmdBatchSetFavorite(Array.from(selectedIds), false);
      await loadHistory();
      setSelectedIds(new Set());
    } catch (err) {
      console.error("Failed to batch unfavorite:", err);
    } finally {
      setIsBatchProcessing(false);
    }
  };

  const handleBatchFavorite = async () => {
    if (selectedIds.size === 0) return;
    setIsBatchProcessing(true);
    try {
      await cmdBatchSetFavorite(Array.from(selectedIds), true);
      await loadHistory();
      setSelectedIds(new Set());
    } catch (err) {
      console.error("Failed to batch favorite:", err);
    } finally {
      setIsBatchProcessing(false);
    }
  };

  const handleBatchDelete = () => {
    if (selectedIds.size === 0) return;
    const count = selectedIds.size;
    setConfirmModal({
      title: activeSubTab === "vocabulary" ? "彻底删除生词记录" : "彻底删除查询历史",
      body:
        activeSubTab === "vocabulary"
          ? `确定要彻底删除已选中的 ${count} 条生词记录吗？\n\n⚠️ 该操作将同时从查询历史与生词本中永久抹除，不可撤销。\n\n💡 提示：如仅希望不在生词本中显示，建议使用「移出生词本」保留查词历史。`
          : `确定要彻底删除已选中的 ${count} 条查询历史记录吗？此操作不可撤销。`,
      confirmText: `彻底删除 (${count})`,
      danger: true,
      onConfirm: async () => {
        setIsBatchProcessing(true);
        try {
          await cmdDeleteHistoryEntries(Array.from(selectedIds));
          await loadHistory();
          setSelectedIds(new Set());
        } catch (err) {
          console.error("Failed to batch delete:", err);
        } finally {
          setIsBatchProcessing(false);
        }
      },
    });
  };

  /* ── 复习模式逻辑 ─────────────────────────────────────────────────────── */

  // Review pool = starred words ONLY (falling back to raw history would quiz
  // users on transient lookups they never chose to memorise)
  const reviewPool = history.filter((i) => i.isFavorite);
  const favoriteCount = reviewPool.length;
  const dueCount = reviewPool.filter((i) => isReviewDue(reviewProgress, i.id)).length;

  const clearQuizTimer = () => {
    if (quizAdvanceTimerRef.current) {
      clearTimeout(quizAdvanceTimerRef.current);
      quizAdvanceTimerRef.current = null;
    }
  };

  const startReview = () => {
    const queue = reviewPool
      .filter((i) => isReviewDue(reviewProgress, i.id))
      .sort((a, b) => (reviewProgress[a.id]?.box ?? -1) - (reviewProgress[b.id]?.box ?? -1))
      .slice(0, MAX_REVIEW_QUEUE);
    if (queue.length === 0) return;
    clearQuizTimer();
    setReviewQueue(queue);
    setReviewIndex(0);
    setReviewRevealed(false);
    setReviewStats({ known: 0, fuzzy: 0, forgot: 0 });
    setReviewFinished(false);
    setReviewMode("flip");
    setDictationInput("");
    setDictationSubmitted(false);
    setQuizSelectedIdx(null);
    setQuizStreak(0);
    setQuizBestStreak(0);
  };

  const applyLeitnerGrade = (item: HistoryItem, grade: "known" | "fuzzy" | "forgot") => {
    const prev = reviewProgress[item.id];
    const box = grade === "known"
      ? Math.min((prev?.box ?? 0) + 1, REVIEW_INTERVAL_DAYS.length - 1)
      : grade === "forgot"
        ? 0
        : (prev?.box ?? 0);
    const next = { ...reviewProgress, [item.id]: { box, lastReviewedAt: Date.now() } };
    setReviewProgress(next);
    persistReviewProgress(next);
    setReviewStats((s) => ({
      known: s.known + (grade === "known" ? 1 : 0),
      fuzzy: s.fuzzy + (grade === "fuzzy" ? 1 : 0),
      forgot: s.forgot + (grade === "forgot" ? 1 : 0),
    }));
  };

  const gradeCurrent = (grade: "known" | "fuzzy" | "forgot") => {
    const item = reviewQueue[reviewIndex];
    if (!item) return;
    clearQuizTimer();
    applyLeitnerGrade(item, grade);

    setDictationInput("");
    setDictationSubmitted(false);
    setQuizSelectedIdx(null);
    if (reviewIndex + 1 >= reviewQueue.length) {
      setReviewFinished(true);
    } else {
      setReviewIndex((i) => i + 1);
      setReviewRevealed(false);
    }
  };

  const advanceQuizCard = () => {
    clearQuizTimer();
    setQuizSelectedIdx(null);
    if (reviewIndex + 1 >= reviewQueue.length) {
      setReviewFinished(true);
    } else {
      setReviewIndex((i) => i + 1);
      setReviewRevealed(false);
    }
  };

  const exitReview = () => {
    clearQuizTimer();
    setReviewQueue([]);
    setReviewIndex(0);
    setReviewRevealed(false);
    setReviewFinished(false);
    setReviewMode("flip");
    setDictationInput("");
    setDictationSubmitted(false);
    setQuizSelectedIdx(null);
    setQuizStreak(0);
    setQuizBestStreak(0);
  };

  const handleOpenNoteEditor = (itemId: string) => {
    setNoteSaveFailed(false);
    if (editingNoteId === itemId) {
      setEditingNoteId(null);
      setNoteDraft("");
      return;
    }
    setEditingNoteId(itemId);
    setNoteDraft(vocabNotes[itemId] || "");
  };

  const handleSaveNote = (itemId: string) => {
    const trimmed = noteDraft.trim();
    const next = { ...vocabNotes };
    if (trimmed) next[itemId] = trimmed;
    else delete next[itemId];
    try {
      localStorage.setItem(VOCAB_NOTES_KEY, JSON.stringify(next));
    } catch {
      setNoteSaveFailed(true);
      return;
    }
    setVocabNotes(next);
    setNoteSaveFailed(false);
    setEditingNoteId(null);
    setNoteDraft("");
  };

  const handleExportMarkdown = () => {
    if (reviewPool.length === 0) return;
    const now = new Date();
    const dateTag = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    const rows = reviewPool.map((item) => {
      const dueLabel = nextDueText(reviewProgress, item.id);
      const box = reviewProgress[item.id]?.box;
      const status = box !== undefined ? `${dueLabel} (盒 ${box})` : dueLabel;
      const note = vocabNotes[item.id]?.trim() || "-";
      return `| ${escapeMdCell(item.original)} | ${escapeMdCell(item.translated)} | ${escapeMdCell(item.sourceTier)} | ${escapeMdCell(status)} | ${escapeMdCell(item.timestamp)} | ${escapeMdCell(note)} |`;
    });
    const content = [
      "# 猫步翻译 · 生词学习笔记",
      "",
      `> 导出时间：${now.toLocaleString()} · 共 ${reviewPool.length} 条收藏生词`,
      "",
      "| 原词 / 术语 | 译文 / 释义 | 来源 | 复习状态 | 收藏时间 | 记忆笔记 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- |",
      ...rows,
      "",
    ].join("\n");
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `catwalk_vocab_notes_${dateTag}.md`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleOpenInTranslator = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    window.dispatchEvent(
      new CustomEvent("catwalk:open-in-translator", {
        detail: { text: trimmed },
      })
    );
  };

  const currentReviewItem = reviewQueue[reviewIndex];

  const quizOptions = useMemo<QuizOption[]>(() => {
    if (!currentReviewItem) return [];
    const orderedPool = [...reviewPool, ...history.filter((h) => !h.isFavorite)];
    return buildQuizOptions(currentReviewItem, orderedPool);
  }, [currentReviewItem, reviewPool, history]);

  const handleQuizAnswer = (optIdx: number) => {
    if (!currentReviewItem || quizSelectedIdx !== null) return;
    const picked = quizOptions[optIdx];
    if (!picked) return;
    clearQuizTimer();
    setQuizSelectedIdx(optIdx);
    if (picked.isCorrect) {
      setQuizStreak((prev) => {
        const nextStreak = prev + 1;
        setQuizBestStreak((best) => Math.max(best, nextStreak));
        return nextStreak;
      });
      applyLeitnerGrade(currentReviewItem, "known");
      quizAdvanceTimerRef.current = setTimeout(() => {
        advanceQuizCard();
      }, 650);
    } else {
      setQuizStreak(0);
      applyLeitnerGrade(currentReviewItem, "forgot");
      quizAdvanceTimerRef.current = setTimeout(() => {
        advanceQuizCard();
      }, 1150);
    }
  };

  useEffect(() => {
    if (dictationMode && reviewQueue.length > 0 && !reviewFinished && !dictationSubmitted) {
      const timer = setTimeout(() => dictationInputRef.current?.focus(), 30);
      return () => clearTimeout(timer);
    }
  }, [dictationMode, reviewIndex, reviewQueue.length, reviewFinished, dictationSubmitted]);

  // ── 复习键盘流：经典翻面(空格/1-3) · 四选一闯关(1-4) · Esc 退出（输入时屏蔽单键） ─
  useEffect(() => {
    if (reviewQueue.length === 0 || reviewFinished || confirmModal || showAnkiModal ||
        (activeSubTab !== "vocabulary" && activeSubTab !== "history")) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const activeEl = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
      const isEditingInput = Boolean(
        target?.isContentEditable ||
        target?.closest?.("input, textarea, select") ||
        activeEl?.isContentEditable ||
        activeEl?.closest?.("input, textarea, select")
      );
      if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || isEditingInput) return;
      if (e.key === "Escape") {
        exitReview();
        return;
      }
      if (quizMode) {
        if (quizSelectedIdx === null && (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4")) {
          e.preventDefault();
          handleQuizAnswer(Number(e.key) - 1);
          return;
        }
        if (quizSelectedIdx !== null && (e.key === "Enter" || e.code === "Space")) {
          e.preventDefault();
          advanceQuizCard();
        }
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        setReviewRevealed((v) => !v);
        return;
      }
      if (reviewRevealed && (e.key === "1" || e.key === "2" || e.key === "3")) {
        e.preventDefault();
        gradeCurrent(e.key === "1" ? "forgot" : e.key === "2" ? "fuzzy" : "known");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  /* ── 渲染 ─────────────────────────────────────────────────────────────── */

  const masteredCount = Math.max(0, favoriteCount - dueCount);
  const masteredPct = favoriteCount > 0 ? Math.round((masteredCount / favoriteCount) * 100) : 0;

  // Leitner 5 盒分布统计（0=新词 / 1-2=巩固中 / 3-4=熟悉 / 5=已掌握）
  const boxCounts = [0, 0, 0, 0, 0, 0];
  for (const item of reviewPool) {
    const b = Math.min(Math.max(reviewProgress[item.id]?.box ?? 0, 0), 5);
    boxCounts[b] += 1;
  }
  const newWordsCount = boxCounts[0];
  const consolidatingCount = boxCounts[1] + boxCounts[2];
  const familiarCount = boxCounts[3] + boxCounts[4];
  const masteredBoxCount = boxCounts[5];
  const totalForBar = Math.max(favoriteCount, 1);

  return (
    <div className="flex flex-col min-[720px]:flex-row items-start gap-3.5 max-w-6xl mx-auto pb-4">
      {/* 左侧常驻毛玻璃学习工作台导轨 */}
      <aside
        data-testid="vocab-workspace-sidebar"
        className="w-full min-[720px]:w-[218px] lg:w-[232px] shrink-0 translator-pane rounded-[22px] p-3.5 space-y-3 min-[720px]:sticky min-[720px]:top-1"
      >
        {/* Leitner 掌握度进度环 + 待复习计数 */}
        <div className="text-center pt-1 pb-0.5 space-y-2">
          <div
            className="w-[74px] h-[74px] rounded-full p-[6px] mx-auto shadow-inner transition-all"
            style={{
              background: `conic-gradient(var(--accent) ${masteredPct}%, var(--g-hairline) 0)`,
            }}
          >
            <div
              className="w-full h-full rounded-full flex flex-col items-center justify-center"
              style={{ background: "var(--g-surface-solid)" }}
            >
              <span
                className="text-base font-extrabold leading-none tabular-nums"
                style={{ color: dueCount > 0 ? (isLight ? "#dc2626" : "#ff8a80") : "var(--accent-text)" }}
              >
                {dueCount}
              </span>
              <span className="text-[10px] font-semibold mt-0.5" style={{ color: "var(--g-text-3)" }}>
                待复习
              </span>
            </div>
          </div>
          <p className="text-[11px] font-medium" style={{ color: "var(--g-text-2)" }}>
            {favoriteCount > 0 ? `已掌握 ${masteredCount} / ${favoriteCount} 词` : "收藏生词后即可开始复习"}
          </p>
        </div>

        {/* 核心学习操作按钮 */}
        <div className="space-y-2">
          <button
            type="button"
            onClick={startReview}
            disabled={dueCount === 0}
            className="lg-btn lg-btn-primary w-full justify-center !py-2 !text-xs !rounded-full disabled:cursor-not-allowed cursor-pointer"
            title={
              favoriteCount === 0
                ? "先在列表或翻译结果里点亮 ⭐ 收藏生词，才会进入复习队列"
                : dueCount > 0
                  ? `开始复习 ${Math.min(dueCount, MAX_REVIEW_QUEUE)} 个到期生词`
                  : "当前没有到期生词"
            }
          >
            <GraduationCap className="h-3.5 w-3.5" />
            <span>开始复习{dueCount > 0 ? ` (${Math.min(dueCount, MAX_REVIEW_QUEUE)})` : ""}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowAnkiModal(true)}
            disabled={activeSubTab === "vocabulary" ? favoriteCount === 0 : history.length === 0}
            className="lg-btn w-full justify-center !py-1.5 !text-xs !rounded-full cursor-pointer disabled:opacity-45"
            title={
              activeSubTab === "vocabulary"
                ? "通过 AnkiConnect 直连同步生词，或一键导出 Anki 卡片"
                : "将查询历史同步至 Anki 或导出文件"
            }
          >
            <GraduationCap className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
            <span>同步至 Anki</span>
          </button>
        </div>

        {/* 模块纵向切换导航（带弹性滑动胶囊） */}
        <div
          ref={subTabSlider.containerRef}
          className="relative pt-2.5 border-t space-y-1"
          style={{ borderColor: "var(--g-hairline)" }}
        >
          <SlidingHighlight
            rect={subTabSlider.rect}
            isReady={subTabSlider.isReady}
            variant="solid"
            radiusClass="rounded-xl"
            testId="vocab-subtab-slider"
          />
          <button
            ref={subTabSlider.registerItem("vocabulary")}
            type="button"
            data-testid="subtab-vocabulary"
            onClick={() => setActiveSubTab("vocabulary")}
            className={`relative z-10 w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              activeSubTab === "vocabulary"
                ? subTabSlider.isReady
                  ? "text-white"
                  : "bg-[var(--accent)] text-white shadow-sm"
                : "hover:bg-[var(--g-surface-2)] text-[var(--g-text-2)]"
            }`}
          >
            <span className="flex items-center gap-2 truncate">
              <Star className={`h-3.5 w-3.5 shrink-0 ${activeSubTab === "vocabulary" ? "fill-current" : ""}`} />
              <span>我的生词本</span>
            </span>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.2 rounded-full ${
                activeSubTab === "vocabulary" ? "bg-white/20 text-white" : "bg-[var(--g-surface-3)] text-[var(--g-text-3)]"
              }`}
            >
              {favoriteCount}
            </span>
          </button>

          <button
            ref={subTabSlider.registerItem("history")}
            type="button"
            data-testid="subtab-history"
            onClick={() => setActiveSubTab("history")}
            className={`relative z-10 w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              activeSubTab === "history"
                ? subTabSlider.isReady
                  ? "text-white"
                  : "bg-[var(--accent)] text-white shadow-sm"
                : "hover:bg-[var(--g-surface-2)] text-[var(--g-text-2)]"
            }`}
          >
            <span className="flex items-center gap-2 truncate">
              <Clock className="h-3.5 w-3.5 shrink-0" />
              <span>查询历史</span>
            </span>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.2 rounded-full ${
                activeSubTab === "history" ? "bg-white/20 text-white" : "bg-[var(--g-surface-3)] text-[var(--g-text-3)]"
              }`}
            >
              {history.length}
            </span>
          </button>

          <button
            ref={subTabSlider.registerItem("clipboard")}
            type="button"
            data-testid="subtab-clipboard"
            onClick={() => setActiveSubTab("clipboard")}
            className={`relative z-10 w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              activeSubTab === "clipboard"
                ? subTabSlider.isReady
                  ? "text-white"
                  : "bg-[var(--accent)] text-white shadow-sm"
                : "hover:bg-[var(--g-surface-2)] text-[var(--g-text-2)]"
            }`}
          >
            <span className="flex items-center gap-2 truncate">
              <ClipboardList className="h-3.5 w-3.5 shrink-0" />
              <span>剪贴板翻译</span>
            </span>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.2 rounded-full ${
                activeSubTab === "clipboard" ? "bg-white/20 text-white" : "bg-[var(--g-surface-3)] text-[var(--g-text-3)]"
              }`}
            >
              {clipHistory.length}
            </span>
          </button>

          <button
            ref={subTabSlider.registerItem("replay")}
            type="button"
            data-testid="subtab-replay"
            onClick={() => setActiveSubTab("replay")}
            className={`relative z-10 w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              activeSubTab === "replay"
                ? subTabSlider.isReady
                  ? "text-white"
                  : "bg-[var(--accent)] text-white shadow-sm"
                : "hover:bg-[var(--g-surface-2)] text-[var(--g-text-2)]"
            }`}
          >
            <span className="flex items-center gap-2 truncate">
              <Camera className="h-3.5 w-3.5 shrink-0" />
              <span>划词回放</span>
            </span>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.2 rounded-full ${
                activeSubTab === "replay" ? "bg-white/20 text-white" : "bg-[var(--g-surface-3)] text-[var(--g-text-3)]"
              }`}
            >
              {sessions.length}
            </span>
          </button>
        </div>
      </aside>

      {/* 右侧专注浏览与管理主舞台 */}
      <div className="flex-1 min-w-0 w-full space-y-3">
      {historyLoadFailed && (
        <div role="alert" className="flex items-center gap-2 text-xs" style={{ color: "var(--danger)" }}>
          暂时无法刷新查询记录
          <button type="button" className="lg-btn lg-btn-ghost" onClick={() => void loadHistory()}>重新加载</button>
        </div>
      )}
      {/* 生词本 / 查询历史主视图 */}
      {(activeSubTab === "vocabulary" || activeSubTab === "history") && (
        <>
          {/* 紧凑摘要 + 历史清理操作 */}
          <div className="translator-pane rounded-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {activeSubTab === "vocabulary" ? (
                <Star className="h-4 w-4 text-amber-500 fill-amber-500 shrink-0" />
              ) : (
                <Clock className="h-4 w-4 shrink-0" style={{ color: "var(--accent-text)" }} />
              )}
              <h2 className="text-sm font-bold shrink-0">
                {activeSubTab === "vocabulary" ? "我的生词本" : "查询历史记录"}
              </h2>
              <span className="text-xs truncate" style={{ color: "var(--g-text-3)" }}>
                {activeSubTab === "vocabulary"
                  ? `已收藏 ${favoriteCount} 条生词${dueCount > 0 ? ` (当前 ${dueCount} 条待复习)` : " · 暂无到期生词"}`
                  : `已保存 ${history.length} 条查询记录 (收藏 ${favoriteCount} 条)`}
              </span>
            </div>

            {activeSubTab === "vocabulary" && (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="vocab-export-md-btn"
                  onClick={handleExportMarkdown}
                  disabled={favoriteCount === 0}
                  className="lg-btn lg-btn-ghost !px-2.5 !py-1 !text-[11px] !rounded-full cursor-pointer disabled:opacity-40"
                  title="将当前生词本导出为结构化 Markdown 表格学习笔记"
                >
                  <Download className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                  <span>导出笔记 (.md)</span>
                </button>
              </div>
            )}

            {activeSubTab === "history" && (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={handleClearUnfavorited}
                  disabled={history.filter((i) => !i.isFavorite).length === 0}
                  className="lg-btn lg-btn-ghost !px-2.5 !py-1 !text-[11px] !rounded-full cursor-pointer disabled:opacity-40"
                  title="仅清空未收藏的临时查询记录，完整保留生词本中的所有收藏"
                >
                  <Trash className="h-3.5 w-3.5" />
                  <span>清空未收藏历史</span>
                </button>

                <button
                  type="button"
                  onClick={handleClearAll}
                  disabled={history.length === 0}
                  className="lg-btn lg-btn-ghost !px-2.5 !py-1 !text-[11px] !rounded-full text-red-500/85 hover:text-red-500 cursor-pointer disabled:opacity-30"
                  title="清空全部历史记录与生词本"
                >
                  <span>清空全部</span>
                </button>
              </div>
            )}
          </div>

          {/* 📊 Leitner 5 盒记忆掌握度看板（生词本专属） */}
          {activeSubTab === "vocabulary" && (
            <div
              data-testid="vocab-mastery-dashboard"
              className="translator-pane rounded-2xl p-3.5 space-y-3"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5">
                  <BarChart3 className="h-4 w-4" style={{ color: "var(--accent-text)" }} />
                  <span className="text-xs font-bold">Leitner 5 盒记忆掌握度矩阵</span>
                </div>
                <div className="flex items-center gap-2 text-[11px] flex-wrap">
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--g-text-2)" }}>
                    <span className="h-2 w-2 rounded-full bg-rose-400" />
                    盒 0 新词 <strong className="tabular-nums">{newWordsCount}</strong>
                  </span>
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--g-text-2)" }}>
                    <span className="h-2 w-2 rounded-full bg-amber-400" />
                    盒 1–2 巩固中 <strong className="tabular-nums">{consolidatingCount}</strong>
                  </span>
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--g-text-2)" }}>
                    <span className="h-2 w-2 rounded-full bg-sky-500" />
                    盒 3–4 熟悉 <strong className="tabular-nums">{familiarCount}</strong>
                  </span>
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--g-text-2)" }}>
                    <span className="h-2 w-2 rounded-full bg-emerald-500" />
                    盒 5 已掌握 <strong className="tabular-nums">{masteredBoxCount}</strong>
                  </span>
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold tabular-nums"
                    style={{
                      color: dueCount > 0 ? (isLight ? "#dc2626" : "#ff8a80") : "var(--ok)",
                      background: dueCount > 0 ? "rgba(239, 68, 68, 0.1)" : "rgba(16, 185, 129, 0.1)",
                    }}
                  >
                    今日待复习 {dueCount}
                  </span>
                </div>
              </div>

              {/* 可视化分段进度条 */}
              <div
                className="h-2 w-full rounded-full overflow-hidden flex"
                style={{ background: "var(--g-surface-3)" }}
                aria-label="Leitner 记忆分布进度条"
              >
                {favoriteCount > 0 && (
                  <>
                    {newWordsCount > 0 && (
                      <div
                        className="h-full bg-rose-400 transition-all duration-300"
                        style={{ width: `${(newWordsCount / totalForBar) * 100}%` }}
                        title={`盒 0 新词：${newWordsCount}`}
                      />
                    )}
                    {consolidatingCount > 0 && (
                      <div
                        className="h-full bg-amber-400 transition-all duration-300"
                        style={{ width: `${(consolidatingCount / totalForBar) * 100}%` }}
                        title={`盒 1–2 巩固中：${consolidatingCount}`}
                      />
                    )}
                    {familiarCount > 0 && (
                      <div
                        className="h-full bg-sky-500 transition-all duration-300"
                        style={{ width: `${(familiarCount / totalForBar) * 100}%` }}
                        title={`盒 3–4 熟悉：${familiarCount}`}
                      />
                    )}
                    {masteredBoxCount > 0 && (
                      <div
                        className="h-full bg-emerald-500 transition-all duration-300"
                        style={{ width: `${(masteredBoxCount / totalForBar) * 100}%` }}
                        title={`盒 5 已掌握：${masteredBoxCount}`}
                      />
                    )}
                  </>
                )}
              </div>

              {/* 可点击的盒级筛选胶囊 */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  data-testid="leitner-box-filter-all"
                  aria-pressed={leitnerBoxFilter === "all"}
                  onClick={() => setLeitnerBoxFilter("all")}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                    leitnerBoxFilter === "all"
                      ? "bg-[var(--accent)] text-white border-[var(--accent)] shadow-xs"
                      : "hover:bg-[var(--g-surface-3)]"
                  }`}
                  style={
                    leitnerBoxFilter !== "all"
                      ? { background: "var(--g-surface-2)", borderColor: "var(--g-hairline)", color: "var(--g-text-2)" }
                      : undefined
                  }
                >
                  全部 ({favoriteCount})
                </button>
                {([0, 1, 2, 3, 4, 5] as const).map((boxNum) => {
                  const active = leitnerBoxFilter === boxNum;
                  return (
                    <button
                      key={boxNum}
                      type="button"
                      data-testid={`leitner-box-filter-${boxNum}`}
                      aria-pressed={active}
                      onClick={() => setLeitnerBoxFilter(boxNum)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer tabular-nums ${
                        active
                          ? "bg-[var(--accent)] text-white border-[var(--accent)] shadow-xs"
                          : "hover:bg-[var(--g-surface-3)]"
                      }`}
                      style={
                        !active
                          ? { background: "var(--g-surface-2)", borderColor: "var(--g-hairline)", color: "var(--g-text-2)" }
                          : undefined
                      }
                      title={`筛选 Leitner 盒 ${boxNum}（间隔 ${REVIEW_INTERVAL_DAYS[boxNum]} 天）`}
                    >
                      盒 {boxNum} ({boxCounts[boxNum]})
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* 圆角搜索框 + 批量管理切换 */}
          <div className="flex items-center gap-2">
            <div className="search-hero-shell relative flex-1 rounded-full">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5" style={{ color: "var(--g-text-3)" }} />
              <input
                type="text"
                placeholder={activeSubTab === "vocabulary" ? "在我的生词本中搜索..." : "在查询历史记录中搜索..."}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-transparent border-0 focus:outline-none focus:ring-0 pl-9 pr-8 py-2 text-xs"
                style={{ color: "var(--g-text-1)" }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded-full hover:bg-[var(--g-surface-3)] cursor-pointer"
                  style={{ color: "var(--g-text-3)" }}
                  title="清空搜索"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <button
              type="button"
              data-testid="batch-mode-toggle"
              onClick={() => {
                setIsBatchMode((prev) => {
                  if (prev) setSelectedIds(new Set());
                  return !prev;
                });
              }}
              className={`lg-btn !px-3 !py-2 !rounded-full !text-xs cursor-pointer transition shrink-0 ${
                isBatchMode
                  ? "bg-[var(--accent)] text-white shadow-sm"
                  : "hover:bg-[var(--g-surface-2)]"
              }`}
              title={isBatchMode ? "退出批量操作" : "开启批量管理"}
            >
              <CheckSquare className="h-3.5 w-3.5" />
              <span>{isBatchMode ? "退出批量" : "批量管理"}</span>
            </button>
          </div>

          {/* 3D 翻面 / 默写 / 四选一闯关 Leitner 复习卡片模式 */}
          {reviewQueue.length > 0 && (
            <div className="translator-pane rounded-[22px] p-5 sm:p-6 relative overflow-hidden">
              <div className="flex items-center justify-between gap-2 flex-wrap mb-3.5">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <GraduationCap className="h-5 w-5" style={{ color: "var(--accent-text)" }} />
                  <h3 className="text-sm font-bold">生词复习</h3>
                  <span className="lg-pill">
                    {reviewFinished ? reviewQueue.length : reviewIndex + 1} / {reviewQueue.length}
                  </span>
                  {quizMode && !reviewFinished && (
                    <span
                      data-testid="review-quiz-streak"
                      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold border tabular-nums transition-all ${
                        quizStreak > 0
                          ? "bg-amber-500/15 border-amber-500/40 text-amber-600 dark:text-amber-300 shadow-xs"
                          : "border-[var(--g-hairline)] bg-[var(--g-surface-2)] text-[var(--g-text-3)]"
                      }`}
                    >
                      <Flame className={`h-3 w-3 ${quizStreak > 0 ? "text-orange-500" : ""}`} />
                      <span>🔥 连对 {quizStreak}</span>
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {!reviewFinished && (
                    <>
                      <button
                        type="button"
                        data-testid="review-flip-toggle"
                        aria-pressed={reviewMode === "flip"}
                        onClick={() => {
                          clearQuizTimer();
                          setReviewMode("flip");
                          setDictationInput("");
                          setDictationSubmitted(false);
                          setQuizSelectedIdx(null);
                          setReviewRevealed(false);
                        }}
                        className={`lg-btn !py-1.5 !px-3 !text-[11px] !rounded-full cursor-pointer transition ${
                          reviewMode === "flip"
                            ? "bg-[var(--accent)] text-white shadow-sm"
                            : ""
                        }`}
                        title="经典 3D 翻面闪卡模式"
                      >
                        <Layers className="h-3.5 w-3.5" />
                        <span>经典翻转</span>
                      </button>
                      <button
                        type="button"
                        data-testid="review-dictation-toggle"
                        aria-pressed={dictationMode}
                        onClick={() => {
                          clearQuizTimer();
                          setReviewMode((prev) => (prev === "dictation" ? "flip" : "dictation"));
                          setDictationInput("");
                          setDictationSubmitted(false);
                          setQuizSelectedIdx(null);
                          setReviewRevealed(false);
                        }}
                        className={`lg-btn !py-1.5 !px-3 !text-[11px] !rounded-full cursor-pointer transition ${
                          dictationMode
                            ? "bg-[var(--accent)] text-white shadow-sm"
                            : ""
                        }`}
                        title="切换闪卡翻面 / 拼写默写模式"
                      >
                        <PenLine className="h-3.5 w-3.5" />
                        <span>✍️ 拼写默写</span>
                      </button>
                      <button
                        type="button"
                        data-testid="review-quiz-toggle"
                        aria-pressed={quizMode}
                        onClick={() => {
                          clearQuizTimer();
                          setReviewMode((prev) => (prev === "quiz" ? "flip" : "quiz"));
                          setDictationInput("");
                          setDictationSubmitted(false);
                          setQuizSelectedIdx(null);
                          setReviewRevealed(false);
                        }}
                        className={`lg-btn !py-1.5 !px-3 !text-[11px] !rounded-full cursor-pointer transition ${
                          quizMode
                            ? "bg-[var(--accent)] text-white shadow-sm"
                            : ""
                        }`}
                        title="四选一极速词义闯关（支持 1–4 键作答并自动推进 Leitner 盒）"
                      >
                        <Target className="h-3.5 w-3.5" />
                        <span>🎯 四选一闯关</span>
                      </button>
                      {!quizMode && (
                        <button
                          type="button"
                          onClick={() => setReviewRevealed((v) => !v)}
                          className="lg-btn !py-1.5 !px-3 !text-[11px] !rounded-full cursor-pointer"
                        >
                          {reviewRevealed ? <RotateCcw className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          <span>{reviewRevealed ? "重新遮挡" : "显示答案"}</span>
                        </button>
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    onClick={exitReview}
                    className="lg-btn lg-btn-ghost !p-2 !rounded-full cursor-pointer"
                    title="退出复习"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* 进度条 */}
              <div className="lg-inset h-1.5 !rounded-full overflow-hidden mb-3">
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${((reviewFinished ? reviewQueue.length : reviewIndex) / reviewQueue.length) * 100}%`,
                    background: "var(--accent)",
                  }}
                />
              </div>

              {!reviewFinished && (
                <p className="text-[10.5px] text-center mb-4" style={{ color: "var(--g-text-3)" }} data-testid="review-kbd-hint">
                  {quizMode
                    ? "按数字键 1–4 极速作答 · 即时反馈并自动推进 Leitner 盒 · Esc 退出"
                    : "空格 翻面 · 1 不认识 · 2 模糊 · 3 认识 · Esc 退出"}
                </p>
              )}

              {reviewFinished ? (
                <div className="text-center py-7 space-y-4">
                  <div className="lg-inset inline-flex h-14 w-14 items-center justify-center !rounded-2xl">
                    <Check className="h-7 w-7" style={{ color: "var(--ok)" }} />
                  </div>
                  <div>
                    <h4 className="text-sm font-bold">本轮复习完成</h4>
                    <p className="text-xs mt-1.5" style={{ color: "var(--g-text-2)" }}>
                      认识 <strong style={{ color: "var(--ok)" }}>{reviewStats.known}</strong> ·
                      模糊 <strong style={{ color: "var(--warn)" }}>{reviewStats.fuzzy}</strong> ·
                      不认识 <strong style={{ color: "var(--danger)" }}>{reviewStats.forgot}</strong>
                      {quizBestStreak > 0 && (
                        <>
                          {" · "}最高连对 <strong style={{ color: "var(--accent-text)" }}>🔥 {quizBestStreak}</strong>
                        </>
                      )}
                      　已按艾宾浩斯间隔安排下一轮
                    </p>
                  </div>
                  <div className="flex items-center justify-center gap-2">
                    <button type="button" onClick={exitReview} className="lg-btn lg-btn-primary !px-5 !rounded-full cursor-pointer">返回生词本</button>
                  </div>
                </div>
              ) : currentReviewItem && (
                <div className="py-2 space-y-5 flex flex-col items-center">
                  {quizMode ? (
                    <div
                      data-testid="review-quiz-card"
                      className="w-full max-w-lg rounded-2xl border p-5 space-y-4 text-center"
                      style={{
                        background: "var(--g-surface-2)",
                        borderColor: "var(--g-hairline)",
                      }}
                    >
                      <div className="flex items-center justify-center gap-2 flex-wrap">
                        <span className="lg-pill font-mono">{currentReviewItem.sourceTier}</span>
                        <span className="text-[11px] font-medium" style={{ color: "var(--g-text-3)" }}>
                          选出最匹配的中文释义（快捷键 1–4）
                        </span>
                      </div>

                      <p className="text-2xl font-extrabold tracking-tight break-words">
                        {currentReviewItem.original}
                      </p>

                      {vocabNotes[currentReviewItem.id]?.trim() && (
                        <p
                          className="text-[11px] px-3 py-1 rounded-lg inline-block"
                          style={{
                            background: "var(--accent-soft)",
                            color: "var(--accent-text)",
                          }}
                        >
                          📝 {vocabNotes[currentReviewItem.id]}
                        </p>
                      )}

                      <div className="flex justify-center">
                        <button
                          type="button"
                          onClick={() => handleSpeech(currentReviewItem.original)}
                          className="lg-btn lg-btn-ghost !px-3 !py-1.5 !rounded-full !text-xs cursor-pointer"
                          title="朗读原词"
                        >
                          <Volume2 className="h-3.5 w-3.5" />
                          <span>朗读发音</span>
                        </button>
                      </div>

                      <div
                        data-testid="review-quiz-options"
                        className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-left"
                      >
                        {quizOptions.map((opt, optIdx) => {
                          const answered = quizSelectedIdx !== null;
                          const isPicked = quizSelectedIdx === optIdx;
                          let stateAttr: "idle" | "correct" | "wrong" = "idle";
                          let optionCls = "hover:bg-[var(--g-surface-3)] hover:border-[var(--accent-border)]";
                          if (answered) {
                            if (opt.isCorrect) {
                              stateAttr = "correct";
                              optionCls = "bg-emerald-500/15 border-emerald-500 text-emerald-600 dark:text-emerald-300 shadow-xs";
                            } else if (isPicked) {
                              stateAttr = "wrong";
                              optionCls = "bg-rose-500/15 border-rose-500 text-rose-600 dark:text-rose-300 shadow-xs";
                            } else {
                              optionCls = "opacity-55";
                            }
                          }
                          return (
                            <button
                              key={`${currentReviewItem.id}_opt_${optIdx}`}
                              type="button"
                              data-testid={`review-quiz-option-${optIdx}`}
                              data-correct={opt.isCorrect ? "true" : "false"}
                              data-quiz-state={stateAttr}
                              disabled={answered}
                              onClick={() => handleQuizAnswer(optIdx)}
                              className={`flex items-center gap-2.5 px-3.5 py-3 rounded-xl border text-xs font-semibold transition-all cursor-pointer disabled:cursor-default ${optionCls}`}
                              style={
                                stateAttr === "idle"
                                  ? {
                                      background: "var(--g-surface)",
                                      borderColor: "var(--g-hairline)",
                                      color: "var(--g-text-1)",
                                    }
                                  : undefined
                              }
                            >
                              <span
                                className="inline-flex items-center justify-center w-5 h-5 rounded-md font-mono text-[11px] font-bold shrink-0 border"
                                style={{
                                  background: stateAttr === "idle" ? "var(--g-surface-2)" : "transparent",
                                  borderColor: stateAttr === "idle" ? "var(--g-hairline)" : "currentColor",
                                }}
                              >
                                {optIdx + 1}
                              </span>
                              <span className="flex-1 min-w-0 break-words leading-snug">{opt.text}</span>
                              {answered && opt.isCorrect && <Check className="h-4 w-4 shrink-0" />}
                              {answered && isPicked && !opt.isCorrect && <X className="h-4 w-4 shrink-0" />}
                            </button>
                          );
                        })}
                      </div>

                      {quizSelectedIdx !== null && (
                        <div
                          data-testid="review-quiz-feedback"
                          className="flex items-center justify-between gap-2 pt-1 text-xs animate-fade-in"
                        >
                          <span
                            className={`font-bold ${
                              quizOptions[quizSelectedIdx]?.isCorrect
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-rose-600 dark:text-rose-400"
                            }`}
                          >
                            {quizOptions[quizSelectedIdx]?.isCorrect
                              ? `回答正确 ✅ 已晋级 Leitner 盒 ${reviewProgress[currentReviewItem.id]?.box ?? 1}`
                              : `答错了 ❌ 正确释义：${currentReviewItem.translated}（已重置回盒 0）`}
                          </span>
                          <button
                            type="button"
                            data-testid="review-quiz-next-btn"
                            onClick={advanceQuizCard}
                            className="lg-btn lg-btn-primary !px-3 !py-1 !text-[11px] !rounded-full cursor-pointer shrink-0"
                          >
                            <span>{reviewIndex + 1 >= reviewQueue.length ? "查看结算" : "下一题"}</span>
                            <ChevronRight className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  ) : dictationMode ? (
                    <div
                      data-testid="review-dictation-card"
                      className="w-full max-w-lg rounded-2xl border p-5 space-y-4 text-center"
                      style={{
                        background: "var(--g-surface-2)",
                        borderColor: "var(--g-hairline)",
                      }}
                    >
                      <div className="flex items-center justify-center gap-2">
                        <span className="lg-pill font-mono">{currentReviewItem.sourceTier}</span>
                        <span className="text-[11px] font-medium" style={{ color: "var(--g-text-3)" }}>
                          看译文默写英文原词
                        </span>
                      </div>

                      <p
                        className="text-xl font-bold break-words"
                        style={{ color: isLight ? "#059669" : "#34d399" }}
                      >
                        {currentReviewItem.translated}
                      </p>

                      <div className="flex justify-center">
                        <button
                          type="button"
                          onClick={() => handleSpeech(currentReviewItem.original)}
                          className="lg-btn lg-btn-ghost !px-3 !py-1.5 !rounded-full !text-xs cursor-pointer"
                          title="听发音提示"
                        >
                          <Volume2 className="h-3.5 w-3.5" />
                          <span>朗读发音</span>
                        </button>
                      </div>

                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          setDictationSubmitted(true);
                          setReviewRevealed(true);
                        }}
                        className="flex items-center gap-2"
                      >
                        <input
                          ref={dictationInputRef}
                          type="text"
                          data-testid="review-dictation-input"
                          value={dictationInput}
                          onChange={(e) => {
                            setDictationInput(e.target.value);
                            if (dictationSubmitted) setDictationSubmitted(false);
                          }}
                          placeholder="输入对应英文原词，按 Enter 自动核对..."
                          className={`flex-1 rounded-xl border px-3.5 py-2 text-sm font-medium outline-none focus:ring-2 focus:ring-[var(--accent-border)] ${
                            isLight
                              ? "bg-white/90 text-slate-900 border-slate-200 placeholder:text-slate-400"
                              : "bg-black/25 text-zinc-100 border-white/15 placeholder:text-zinc-500"
                          }`}
                        />
                        <button
                          type="submit"
                          data-testid="review-dictation-check-btn"
                          className="lg-btn lg-btn-primary !px-4 !py-2 !rounded-xl !text-xs cursor-pointer shrink-0"
                        >
                          核对
                        </button>
                      </form>

                      {(dictationSubmitted || reviewRevealed) && (() => {
                        const evalRes = evaluateDictation(dictationInput, currentReviewItem.original);
                        return (
                          <div
                            data-testid="review-dictation-feedback"
                            className={`rounded-xl border p-3 text-left space-y-2 animate-fade-in ${
                              evalRes.isExact
                                ? "bg-emerald-500/10 border-emerald-500/35"
                                : "bg-amber-500/10 border-amber-500/35"
                            }`}
                          >
                            {evalRes.isExact ? (
                              <div className="flex items-center justify-between gap-2 text-xs font-bold text-emerald-600 dark:text-emerald-400">
                                <span>完全正确 ✅</span>
                                <span className="font-mono">{currentReviewItem.original}</span>
                              </div>
                            ) : (
                              <>
                                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
                                  <span>拼写对照提示</span>
                                  <span className="text-[11px]" style={{ color: "var(--g-text-2)" }}>
                                    正确答案：<strong className="font-mono text-[var(--g-text-1)]">{currentReviewItem.original}</strong>
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center gap-1 font-mono text-xs">
                                  {evalRes.segments.map((seg, segIdx) => (
                                    <span
                                      key={segIdx}
                                      className={`rounded px-1 py-0.5 ${
                                        seg.ok
                                          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 font-semibold"
                                          : "bg-rose-500/15 text-rose-600 dark:text-rose-300 font-bold underline decoration-wavy"
                                      }`}
                                    >
                                      {seg.text}
                                    </span>
                                  ))}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  ) : (
                    <div className="vocab-flip-scene w-full max-w-lg">
                      <div
                        data-testid="review-flip-card"
                        onClick={() => setReviewRevealed((v) => !v)}
                        className={`vocab-flip-card cursor-pointer select-none ${reviewRevealed ? "is-flipped" : ""}`}
                      >
                        {/* 正面：原文 */}
                        <div className="vocab-flip-face space-y-3 text-center">
                          <span className="lg-pill font-mono">{currentReviewItem.sourceTier}</span>
                          <p className="text-2xl font-bold tracking-tight break-words">{currentReviewItem.original}</p>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSpeech(currentReviewItem.original);
                            }}
                            className="lg-btn lg-btn-ghost !px-3 !py-1.5 !rounded-full !text-xs cursor-pointer"
                            title="朗读原词"
                          >
                            <Volume2 className="h-3.5 w-3.5" />
                            <span>朗读发音</span>
                          </button>
                          <span className="text-[11px]" style={{ color: "var(--g-text-3)" }}>
                            点击卡片或按空格键翻看释义
                          </span>
                        </div>

                        {/* 背面：译文 */}
                        <div className="vocab-flip-face vocab-flip-face-back space-y-2.5 text-center">
                          <span className="text-xs font-medium" style={{ color: "var(--g-text-3)" }}>
                            {currentReviewItem.original}
                          </span>
                          <p className="text-xl font-bold break-words" style={{ color: isLight ? "#059669" : "#34d399" }}>
                            {currentReviewItem.translated}
                          </p>
                          <span className="lg-pill font-mono">{currentReviewItem.sourceTier}</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* 非四选一模式：未翻面显示「显示答案」，翻面后显示三枚评分按钮 */}
                  {!quizMode && (!reviewRevealed ? (
                    <button
                      type="button"
                      onClick={() => setReviewRevealed(true)}
                      className="lg-btn lg-btn-primary !px-6 !py-2 !rounded-full cursor-pointer"
                    >
                      <Eye className="h-4 w-4" />
                      <span>显示答案</span>
                    </button>
                  ) : (
                    <div className="flex items-center justify-center gap-2.5 animate-fade-in">
                      <button
                        type="button"
                        onClick={() => gradeCurrent("forgot")}
                        className="lg-btn !px-5 !rounded-full cursor-pointer"
                        style={{ color: "var(--danger)", borderColor: "color-mix(in srgb, var(--danger) 40%, transparent)" }}
                      >
                        <span>不认识</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => gradeCurrent("fuzzy")}
                        className="lg-btn !px-5 !rounded-full cursor-pointer"
                        style={{ color: "var(--warn)", borderColor: "color-mix(in srgb, var(--warn) 40%, transparent)" }}
                      >
                        <span>模糊</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => gradeCurrent("known")}
                        className="lg-btn lg-btn-primary !px-5 !rounded-full cursor-pointer"
                      >
                        <Check className="h-4 w-4" />
                        <span>认识</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 单一内联批量操作条（消除上下重复栏） */}
          {isBatchMode && (activeSubTab === "vocabulary" || activeSubTab === "history") && (
            <div className="translator-pane px-3.5 py-2.5 rounded-2xl border border-[var(--accent-border)] bg-[var(--accent-soft)] flex items-center justify-between gap-2.5 flex-wrap animate-fade-in">
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleSelectAll}
                  data-testid="batch-select-all"
                  className="lg-btn !text-xs !py-1.5 !px-3 !rounded-full cursor-pointer font-medium shadow-xs"
                >
                  <CheckSquare className="h-3.5 w-3.5 text-[var(--accent-text)]" />
                  <span>{allVisibleSelected ? "取消全选" : `全选当前 (${filteredItems.length})`}</span>
                </button>

                <span
                  data-testid="batch-selected-count"
                  className="text-xs font-semibold tabular-nums"
                  style={{ color: "var(--g-text-2)" }}
                >
                  已选 <span className="font-bold text-[var(--accent-text)] text-sm">{selectedIds.size}</span> / {filteredItems.length} 项
                </span>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {activeSubTab === "vocabulary" ? (
                  <>
                    <button
                      type="button"
                      disabled={selectedIds.size === 0 || isBatchProcessing}
                      onClick={() => setShowAnkiModal(true)}
                      data-testid="batch-anki-btn"
                      className="lg-btn lg-btn-primary !text-xs !py-1.5 !px-3 !rounded-full cursor-pointer disabled:opacity-40 font-semibold"
                      title="将选中的生词同步至 Anki"
                    >
                      <GraduationCap className="h-3.5 w-3.5" />
                      <span>同步至 Anki{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}</span>
                    </button>

                    <button
                      type="button"
                      disabled={selectedIds.size === 0 || isBatchProcessing}
                      onClick={handleBatchUnfavorite}
                      data-testid="batch-unfavorite-btn"
                      className="lg-btn !text-xs !py-1.5 !px-3 !rounded-full cursor-pointer disabled:opacity-40 font-semibold"
                      title="从生词本中移出（保留在查询历史中，防误删）"
                    >
                      <Star className="h-3.5 w-3.5 text-amber-500 fill-amber-500" />
                      <span>移出生词本{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}</span>
                    </button>

                    <button
                      type="button"
                      disabled={selectedIds.size === 0 || isBatchProcessing}
                      onClick={handleBatchDelete}
                      data-testid="batch-delete-btn"
                      className="lg-btn lg-btn-ghost text-red-500 hover:bg-red-500/10 !text-xs !py-1.5 !px-3 !rounded-full cursor-pointer disabled:opacity-40 font-semibold border border-red-500/30"
                      title="彻底抹除所选记录（从生词本与查询历史中彻底删除）"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>彻底删除{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={selectedIds.size === 0 || isBatchProcessing}
                      onClick={handleBatchFavorite}
                      data-testid="batch-favorite-btn"
                      className="lg-btn lg-btn-primary !text-xs !py-1.5 !px-3 !rounded-full cursor-pointer disabled:opacity-40 font-semibold"
                      title="将所选记录批量加入生词本"
                    >
                      <Star className="h-3.5 w-3.5 fill-current" />
                      <span>加入生词本{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}</span>
                    </button>

                    <button
                      type="button"
                      disabled={selectedIds.size === 0 || isBatchProcessing}
                      onClick={handleBatchDelete}
                      data-testid="batch-delete-btn"
                      className="lg-btn lg-btn-ghost text-red-500 hover:bg-red-500/10 !text-xs !py-1.5 !px-3 !rounded-full cursor-pointer disabled:opacity-40 font-semibold border border-red-500/30"
                      title="从查询历史中彻底删除"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>彻底删除{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setIsBatchMode(false);
                    setSelectedIds(new Set());
                  }}
                  className="lg-btn lg-btn-ghost !text-xs !py-1.5 !px-2.5 !rounded-full cursor-pointer"
                  title="完成并退出批量操作"
                >
                  <X className="h-3.5 w-3.5" />
                  <span>退出批量</span>
                </button>
              </div>
            </div>
          )}

          {/* 单列高密度词条列表 */}
          <div>
            {filteredItems.length === 0 ? (
              <div className="translator-pane rounded-2xl text-center py-14 space-y-3" style={{ color: "var(--g-text-3)" }}>
                <Inbox className="h-10 w-10 mx-auto opacity-60" />
                <p className="text-xs">
                  {activeSubTab === "vocabulary"
                    ? (favoriteCount === 0
                        ? "生词本暂无收藏。在首页翻译或查询历史中点击 ⭐ 即可加入生词本"
                        : leitnerBoxFilter !== "all"
                          ? `Leitner 盒 ${leitnerBoxFilter} 中暂无匹配词条`
                          : "生词本中未找到匹配的词条")
                    : (history.length === 0
                        ? "暂无任何历史记录，去「翻译」或「查词」页进行首次翻译吧"
                        : "查询历史中未找到匹配的记录")}
                </p>
                {activeSubTab === "vocabulary" && leitnerBoxFilter !== "all" && favoriteCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setLeitnerBoxFilter("all")}
                    className="lg-btn lg-btn-ghost !text-xs !px-3.5 !py-1.5 !rounded-full cursor-pointer"
                  >
                    查看全部生词
                  </button>
                )}
              </div>
            ) : (
              <>
                <div data-testid="vocab-dense-list" className="space-y-1.5">
                  {filteredItems.slice(0, visibleCount).map((item, idx) => {
                    const box = reviewProgress[item.id]?.box;
                    const isSelected = selectedIds.has(item.id);
                    const due = isReviewDue(reviewProgress, item.id);
                    const savedNote = vocabNotes[item.id] || "";
                    const isEditingNote = editingNoteId === item.id;
                    return (
                      <div
                        key={item.id}
                        onClick={isBatchMode ? () => handleToggleSelect(item.id) : undefined}
                        style={{ animationDelay: `${Math.min(idx, 12) * 16}ms` }}
                        className={`vocab-card-glass animate-card-in rounded-xl px-3.5 py-2.5 flex flex-col gap-2 ${
                          isBatchMode ? "cursor-pointer select-none" : ""
                        } ${
                          isSelected
                            ? "ring-2 ring-[var(--accent)]/60 bg-[var(--accent-soft)] border-[var(--accent)]/50"
                            : ""
                        }`}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            {isBatchMode && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleToggleSelect(item.id);
                                }}
                                data-testid={`batch-checkbox-${item.id}`}
                                className={`w-4.5 h-4.5 rounded-md flex items-center justify-center transition-all shrink-0 cursor-pointer ${
                                  isSelected
                                    ? "bg-[var(--accent)] text-white shadow-xs border border-[var(--accent)]"
                                    : "border-2 border-[var(--g-border-strong)] hover:border-[var(--accent)] bg-[var(--g-surface)]"
                                }`}
                                title={isSelected ? "取消选择" : "选择此项"}
                              >
                                {isSelected && <Check className="h-3 w-3 stroke-[3]" />}
                              </button>
                            )}

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-semibold text-[14px] leading-snug truncate max-w-[260px]" title={item.original}>
                                  {item.original}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    if (isBatchMode) e.stopPropagation();
                                    handleSpeech(item.original);
                                  }}
                                  className="p-0.5 rounded-full transition hover:bg-[var(--g-surface-3)] hover:opacity-90 shrink-0 cursor-pointer"
                                  style={{ color: "var(--g-text-3)" }}
                                  title="朗读原词"
                                >
                                  <Volume2 className="h-3.5 w-3.5" />
                                </button>
                                <span className="text-[13px] font-bold truncate" style={{ color: isLight ? "#059669" : "#34d399" }}>
                                  {item.translated}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                            <span className="lg-pill font-mono">{item.sourceTier}</span>
                            {(item.isFavorite || box !== undefined) && (
                              <span
                                className="lg-pill"
                                data-testid={`due-badge-${item.id}`}
                                title={`Leitner 盒 ${box ?? 0}/5 · 间隔 ${REVIEW_INTERVAL_DAYS[Math.min(box ?? 0, 5)]} 天 · 下次复习：${nextDueText(reviewProgress, item.id)}`}
                                style={
                                  due
                                    ? {
                                        color: isLight ? "#dc2626" : "#ff8a80",
                                        background: isLight ? "rgba(239, 68, 68, 0.08)" : "rgba(255, 69, 58, 0.16)",
                                        borderColor: isLight ? "rgba(239, 68, 68, 0.28)" : "rgba(255, 138, 128, 0.35)",
                                      }
                                    : undefined
                                }
                              >
                                <GraduationCap className="h-3 w-3" />
                                {nextDueText(reviewProgress, item.id)}
                                {box !== undefined ? ` · 盒 ${box}` : ""}
                              </span>
                            )}
                            <span className="hidden lg:inline-flex items-center gap-1 text-[10.5px] pl-0.5" style={{ color: "var(--g-text-3)" }}>
                              <Clock className="h-3 w-3" />
                              <span>{item.timestamp}</span>
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenNoteEditor(item.id);
                              }}
                              data-testid={`vocab-note-btn-${item.id}`}
                              aria-expanded={isEditingNote}
                              className="lg-btn lg-btn-ghost !px-2 !py-1 !rounded-full !text-[11px] cursor-pointer transition"
                              style={
                                savedNote || isEditingNote
                                  ? {
                                      color: "var(--accent-text)",
                                      background: "var(--accent-soft)",
                                    }
                                  : { color: "var(--g-text-2)" }
                              }
                              title={savedNote ? "编辑个人记忆笔记" : "添加个人记忆笔记"}
                            >
                              <StickyNote className="h-3 w-3" />
                              <span>📝 记忆笔记</span>
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                if (isBatchMode) e.stopPropagation();
                                handleOpenInTranslator(item.original);
                              }}
                              data-testid={`open-in-translator-${item.id}`}
                              className="lg-btn lg-btn-ghost !px-2 !py-1 !rounded-full !text-[11px] cursor-pointer"
                              style={{ color: "var(--accent-text)" }}
                              title="送回翻译台深度翻译"
                            >
                              <ArrowUpRight className="h-3 w-3" />
                              <span>送回翻译台</span>
                            </button>

                            <button
                              type="button"
                              onClick={(e) => {
                                if (isBatchMode) e.stopPropagation();
                                handleToggleFav(item.id);
                              }}
                              data-testid={`fav-toggle-${item.id}`}
                              disabled={pendingFavorites.has(item.id)}
                              aria-pressed={item.isFavorite}
                              className={`lg-btn lg-btn-ghost !p-1.5 !rounded-full cursor-pointer ${item.isFavorite ? "animate-star-bounce" : ""}`}
                              style={item.isFavorite ? { color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 14%, transparent)" } : undefined}
                              title={item.isFavorite ? "从生词本移除" : "加入生词本"}
                            >
                              <Star className={`h-3.5 w-3.5 ${item.isFavorite ? "fill-current" : ""}`} />
                            </button>

                            <button
                              type="button"
                              onClick={(e) => {
                                if (isBatchMode) e.stopPropagation();
                                handleDelete(item.id);
                              }}
                              className="lg-btn lg-btn-ghost !p-1.5 !rounded-full cursor-pointer"
                              style={{ color: "var(--danger)" }}
                              title="删除该条记录"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {favoriteErrorId === item.id && (
                          <span role="alert" className="text-xs" style={{ color: "var(--danger)" }}>收藏状态保存失败，请重试</span>
                        )}
                        {/* 按需展开的行内记忆笔记编辑器 */}
                        {isEditingNote ? (
                          <div
                            data-testid={`vocab-note-editor-${item.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-2 border-t animate-fade-in"
                            style={{ borderColor: "var(--g-hairline)" }}
                          >
                            <input
                              type="text"
                              data-testid={`vocab-note-input-${item.id}`}
                              value={noteDraft}
                              onChange={(e) => setNoteDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  handleSaveNote(item.id);
                                } else if (e.key === "Escape") {
                                  setEditingNoteId(null);
                                  setNoteDraft("");
                                }
                              }}
                              placeholder="记下助记口诀、软件菜单路径或语境例句（留空保存即清除）..."
                              className="lg-input flex-1 !px-3 !py-1.5 text-xs"
                              autoFocus
                            />
                            {noteSaveFailed && (
                              <span role="alert" className="text-xs" style={{ color: "var(--danger)" }}>笔记保存失败，请重试</span>
                            )}
                            <div className="flex items-center gap-1.5 shrink-0 justify-end">
                              <button
                                type="button"
                                data-testid={`vocab-note-save-${item.id}`}
                                onClick={() => handleSaveNote(item.id)}
                                className="lg-btn lg-btn-primary !px-3 !py-1 !text-[11px] !rounded-full cursor-pointer"
                              >
                                <Check className="h-3 w-3" />
                                <span>保存</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingNoteId(null);
                                  setNoteDraft("");
                                }}
                                className="lg-btn lg-btn-ghost !px-2.5 !py-1 !text-[11px] !rounded-full cursor-pointer"
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : savedNote ? (
                          <div
                            data-testid={`vocab-note-display-${item.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleOpenNoteEditor(item.id);
                            }}
                            className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[11.5px] leading-snug border-l-2 cursor-pointer transition hover:opacity-90"
                            style={{
                              background: "var(--accent-soft)",
                              borderColor: "var(--accent)",
                              color: "var(--g-text-2)",
                            }}
                            title="点击修改个人记忆笔记"
                          >
                            <span className="shrink-0">📝</span>
                            <span className="flex-1 min-w-0 break-words">{savedNote}</span>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                {filteredItems.length > visibleCount && (
                  <div className="text-center pt-3">
                    <button
                      type="button"
                      onClick={() => setVisibleCount((prev) => prev + 30)}
                      className="lg-btn lg-btn-ghost text-xs px-5 py-2 !rounded-full hover:bg-[var(--g-surface-2)] transition cursor-pointer"
                    >
                      加载更多记录 (还有 {filteredItems.length - visibleCount} 条)
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}

      {/* ── 剪贴板翻译历史 ─────────────────────────────────────────────────── */}
      {activeSubTab === "clipboard" && (
        <div className="translator-pane rounded-2xl p-4 sm:p-5 animate-fade-in" data-testid="clipboard-history-section">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <ClipboardList className="h-4 w-4" style={{ color: "var(--accent-text)" }} />
              剪贴板翻译历史
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-full border" style={{ color: "var(--g-text-3)", borderColor: "var(--g-border)" }}>
                {clipQuery ? `${filteredClipHistory.length} / ${clipHistory.length}` : clipHistory.length}
              </span>
            </h3>
            {clipHistory.length > 0 && (
              <button
                type="button"
                onClick={handleClearClipboardHistory}
                className="lg-btn lg-btn-ghost !px-2.5 !py-1 !text-[11px] !rounded-full hover:bg-rose-500/10 hover:text-rose-500 cursor-pointer"
                style={{ color: "var(--g-text-3)" }}
              >
                <Trash className="h-3 w-3" />
                <span>清空</span>
              </button>
            )}
          </div>

          <div className="search-hero-shell relative rounded-full mb-3">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5" style={{ color: "var(--g-text-3)" }} />
            <input
              type="text"
              data-testid="clipboard-history-search"
              placeholder="搜索剪贴板原文、译文或来源..."
              value={clipSearchQuery}
              onChange={(e) => {
                setClipSearchQuery(e.target.value);
                setVisibleClipCount(20);
              }}
              className="w-full bg-transparent border-0 focus:outline-none focus:ring-0 pl-9 pr-8 py-2 text-xs"
              style={{ color: "var(--g-text-1)" }}
            />
            {clipSearchQuery && (
              <button
                type="button"
                onClick={() => setClipSearchQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded-full hover:bg-[var(--g-surface-3)] cursor-pointer"
                style={{ color: "var(--g-text-3)" }}
                aria-label="清除搜索词"
                title="清除搜索词"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {clipFavoriteError && (
            <p role="alert" className="text-xs" style={{ color: "var(--danger)" }}>
              无法确认是否已加入生词本，请重试。
            </p>
          )}
          {clipHistory.length === 0 ? (
            <p className="text-xs py-6 text-center" style={{ color: "var(--g-text-3)" }}>
              在设置中开启「剪贴板静默翻译」后，复制的外文会自动翻译并记录在这里
            </p>
          ) : filteredClipHistory.length === 0 ? (
            <p className="text-xs py-6 text-center" style={{ color: "var(--g-text-3)" }}>
              未找到匹配「{clipSearchQuery}」的剪贴板记录
            </p>
          ) : (
            <div className="max-h-[62vh] space-y-2 overflow-y-auto pr-1 scrollbar-thin">
              {filteredClipHistory.slice(0, visibleClipCount).map((entry, idx) => {
                const copyKey = `clipboard:${entry.atMs}:${entry.original}`;
                const copyStatus = copyFeedback?.key === copyKey ? copyFeedback.status : null;
                const favAdded = favoriteOriginals.has(entry.original);
                const isAdding = pendingClipFavorite === entry.original;
                return (
                  <div
                    key={copyKey}
                    className="vocab-card-glass rounded-xl px-3.5 py-2.5 text-xs"
                    data-testid="clipboard-history-item"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="font-mono truncate min-w-0 flex-1" style={{ color: "var(--g-text-3)" }}>{entry.original}</span>
                      <div className="flex shrink-0 items-center gap-1.5 flex-wrap">
                        <span className="lg-pill font-mono">
                          {entry.sourceTier}
                        </span>
                        <button
                          type="button"
                          data-testid={`clip-fav-btn-${idx}`}
                          disabled={favAdded || pendingClipFavorite !== null}
                          aria-busy={isAdding}
                          onClick={() => void handleFavoriteClipboardEntry(entry)}
                          className={`lg-btn lg-btn-ghost !px-2 !py-0.5 !rounded-full !text-[11px] enabled:cursor-pointer ${
                            favAdded ? "animate-star-bounce" : ""
                          }`}
                          style={
                            favAdded
                              ? { color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 14%, transparent)" }
                              : { color: "var(--g-text-2)" }
                          }
                          title={favAdded ? "已加入生词本" : "加入生词本"}
                        >
                          <Star className={`h-3 w-3 ${favAdded ? "fill-current" : ""}`} />
                          <span>{favAdded ? "已加入" : isAdding ? "正在加入…" : "加入生词本"}</span>
                        </button>
                        <button
                          type="button"
                          data-testid={`clip-open-translator-btn-${idx}`}
                          onClick={() => handleOpenInTranslator(entry.original)}
                          className="lg-btn lg-btn-ghost !px-2 !py-0.5 !rounded-full !text-[11px] cursor-pointer"
                          style={{ color: "var(--accent-text)" }}
                          title="送回翻译台深度翻译"
                        >
                          <ArrowUpRight className="h-3 w-3" />
                          <span>送回翻译台</span>
                        </button>
                        <button
                          type="button"
                          disabled={copying}
                          aria-busy={copyStatus === "copying"}
                          onClick={() => void copyHistoryText(copyKey, entry.translated)}
                          className="rounded-full p-1 transition enabled:cursor-pointer hover:bg-[var(--g-surface-3)]"
                          style={{ color: copyStatus === "copied" ? "var(--ok)" : "var(--g-text-3)" }}
                          title={copyStatus === "copied" ? "已复制译文" : "复制译文"}
                        >
                          {copyStatus === "copied" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        </button>
                        {copyStatus === "failed" && (
                          <span role="alert" className="text-[11px]" style={{ color: "var(--danger)" }}>复制失败，请重试</span>
                        )}
                      </div>
                    </div>
                    <div className="mt-1 font-bold text-[13px] truncate" style={{ color: isLight ? "#059669" : "#34d399" }}>{entry.translated}</div>
                  </div>
                );
              })}
              {filteredClipHistory.length > visibleClipCount && (
                <div className="text-center pt-1">
                  <button
                    type="button"
                    onClick={() => setVisibleClipCount((prev) => prev + 20)}
                    className="text-[11px] font-medium px-3 py-1 rounded-full hover:bg-[var(--g-surface-2)] transition cursor-pointer"
                    style={{ color: "var(--g-text-3)" }}
                  >
                    查看更多剪贴板记录 (还有 {filteredClipHistory.length - visibleClipCount} 条)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── 划词回放：整场截图翻译会话时间线 ───────────────────────────────── */}
      {activeSubTab === "replay" && (
        <div className="translator-pane rounded-2xl p-4 sm:p-5 animate-fade-in">
          <div className="flex items-center justify-between pb-3 border-b" style={{ borderColor: "var(--g-hairline)" }}>
            <div className="flex items-center space-x-2.5">
              <Camera className="h-5 w-5" style={{ color: "var(--accent-text)" }} />
              <h3 className="text-sm font-bold">划词回放</h3>
              <span className="text-[11px]" style={{ color: "var(--g-text-2)" }}>
                {sessions.length > 0
                  ? replayQuery
                    ? `匹配 ${filteredSessions.length} / ${sessions.length} 场截图翻译`
                    : `${sessions.length} 场截图翻译可重看`
                  : "使用划词翻译后会自动保存整场会话"}
              </span>
            </div>
            {sessions.length > 0 && (
              <button type="button" onClick={handleClearSessions} className="lg-btn lg-btn-ghost !px-2.5 !py-1.5 !text-[11px] !rounded-full cursor-pointer" style={{ color: "var(--danger)" }}>
                <Trash className="h-3.5 w-3.5" />
                <span>清空回放</span>
              </button>
            )}
          </div>

          <div className="search-hero-shell relative rounded-full mt-3">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5" style={{ color: "var(--g-text-3)" }} />
            <input
              type="text"
              data-testid="replay-session-search"
              placeholder="搜索回放原文、译文或引擎..."
              value={replaySearchQuery}
              onChange={(e) => {
                setReplaySearchQuery(e.target.value);
                setVisibleSessionCount(10);
              }}
              className="w-full bg-transparent border-0 focus:outline-none focus:ring-0 pl-9 pr-8 py-2 text-xs"
              style={{ color: "var(--g-text-1)" }}
            />
            {replaySearchQuery && (
              <button
                type="button"
                onClick={() => setReplaySearchQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded-full hover:bg-[var(--g-surface-3)] cursor-pointer"
                style={{ color: "var(--g-text-3)" }}
                aria-label="清除搜索词"
                title="清除搜索词"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {sessions.length === 0 ? (
            <div className="flex flex-col items-center py-8 text-xs space-y-2" style={{ color: "var(--g-text-3)" }}>
              <Play className="h-8 w-8 opacity-50" />
              <p>按 {settings.hotkey || "F4"} 截图划词后，这里会出现可回放的翻译现场</p>
            </div>
          ) : filteredSessions.length === 0 ? (
            <div className="flex flex-col items-center py-8 text-xs space-y-2" style={{ color: "var(--g-text-3)" }}>
              <Inbox className="h-8 w-8 opacity-50" />
              <p>未找到匹配「{replaySearchQuery}」的截图回放会话</p>
            </div>
          ) : (
            <div className="space-y-2 pt-3">
              {filteredSessions.slice(0, visibleSessionCount).map((session) => (
                <div
                  key={session.id}
                  data-testid={`replay-session-card-${session.id}`}
                  className="vocab-card-glass rounded-2xl flex items-center justify-between gap-3 p-3 cursor-pointer transition group"
                  onClick={() => setReplay(session)}
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <span className="lg-pill !p-2 shrink-0 group-hover:scale-105 transition-transform">
                      <Play className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-bold">{session.timestamp}</span>
                        <span className="lg-pill font-mono">
                          {session.engine} → {session.targetLang}
                        </span>
                        <span className="text-[10px]" style={{ color: "var(--g-text-3)" }}>
                          {session.blocks.length} 个文本块
                        </span>
                      </div>
                      <p className="text-[11px] truncate mt-0.5" style={{ color: "var(--g-text-2)" }}>
                        {session.blocks.map((b) => b.original).join(" · ")}
                      </p>
                    </div>
                  </div>
                  <span className="text-[10px] shrink-0 opacity-0 group-hover:opacity-100 transition font-semibold" style={{ color: "var(--accent-text)" }}>
                    点击回放 →
                  </span>
                </div>
              ))}
              {filteredSessions.length > visibleSessionCount && (
                <div className="text-center pt-1">
                  <button
                    type="button"
                    onClick={() => setVisibleSessionCount((prev) => prev + 10)}
                    className="text-[11px] font-medium px-3 py-1 rounded-full hover:bg-[var(--g-surface-2)] transition cursor-pointer"
                    style={{ color: "var(--g-text-3)" }}
                  >
                    查看更多回放记录 (还有 {filteredSessions.length - visibleSessionCount} 场)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── 回放弹窗：原位卡片重演 + 文本对照 ─────────────────────────────── */}
      {replay && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[500] flex items-center justify-center p-6">
          <div
            className="vision-modal-backdrop absolute inset-0 transition-colors animate-fade-in"
            onClick={() => setReplay(null)}
          />
          <div
            className="vision-modal-shell animate-modal-pop relative rounded-[22px] w-full max-w-3xl max-h-[85vh] overflow-y-auto scrollbar-thin"
            style={{ color: 'var(--g-text-1)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap px-5 py-3.5 border-b sticky top-0 z-10 backdrop-blur-xl" style={{ borderColor: "var(--g-hairline)", background: "var(--g-surface-2)" }}>
              <div className="flex items-center gap-2.5">
                <Play className="h-4 w-4" style={{ color: "var(--accent-text)" }} />
                <span className="text-sm font-bold">
                  划词回放 · {replay.timestamp}
                </span>
                <span className="lg-pill font-mono">
                  {replay.engine} → {replay.targetLang}
                </span>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={copying}
                  aria-busy={replayCopyStatus === "copying"}
                  onClick={() => void copyHistoryText(`replay:${replay.id}`, replay.blocks.map((block) => block.translated).join("\n"))}
                  className="lg-btn lg-btn-primary !px-3 !py-1.5 !text-xs !rounded-full enabled:cursor-pointer"
                >
                  {replayCopyStatus === "copied" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>{replayCopyStatus === "copied" ? "已复制" : replayCopyStatus === "copying" ? "正在复制…" : "复制全部"}</span>
                </button>
                {replayCopyStatus === "failed" && (
                  <span role="alert" className="text-xs" style={{ color: "var(--danger)" }}>复制失败，请重试</span>
                )}
                <button type="button" onClick={() => handleExportReplay(replay)} className="lg-btn !px-3 !py-1.5 !text-xs !rounded-full cursor-pointer">
                  <FileText className="h-3.5 w-3.5" />
                  <span>导出 TXT</span>
                </button>
                <button
                  type="button"
                  data-testid="replay-export-md-btn"
                  onClick={() => handleExportReplayMarkdown(replay)}
                  className="lg-btn !px-3 !py-1.5 !text-xs !rounded-full cursor-pointer"
                  title="将整场截图回放导出为双语对照 Markdown 表格"
                >
                  <Download className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                  <span>导出 Markdown</span>
                </button>
                <button
                  type="button"
                  data-testid="replay-ask-ai-btn"
                  onClick={() => handleAskAiReplay(replay)}
                  disabled={replay.blocks.length === 0}
                  className="lg-btn !px-3 !py-1.5 !text-xs !rounded-full cursor-pointer disabled:opacity-40"
                  title="将整场截图文本块拼接并送入 AI 对话助手追问"
                >
                  <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                  <span>AI 追问整场</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReplay(null)}
                  className="lg-btn lg-btn-ghost !p-2 !rounded-full cursor-pointer"
                  style={{ color: "var(--danger)" }}
                  title="关闭回放"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="p-5 space-y-5">
              {/* 原位卡片微缩重演：以真实文本包围盒为基准自适应缩放居中 */}
              {(() => {
                if (!replay.blocks || replay.blocks.length === 0) return null;
                const xs = replay.blocks.map((b) => b.logicalX);
                const ys = replay.blocks.map((b) => b.logicalY);
                const minX = Math.min(...xs);
                const minY = Math.min(...ys);
                const maxX = Math.max(...replay.blocks.map((b) => b.logicalX + b.logicalW));
                const maxY = Math.max(...replay.blocks.map((b) => b.logicalY + b.logicalH));
                const pad = 24;
                const rawW = Math.max(maxX - minX, 1);
                const rawH = Math.max(maxY - minY, 1);
                const contentW = rawW + pad * 2;
                const contentH = rawH + pad * 2;
                const scale = Math.min(1.25, Math.max(0.35, Math.min(680 / contentW, 320 / contentH)));
                const boxW = Math.round(contentW * scale);
                const boxH = Math.round(contentH * scale);

                return (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] px-1" style={{ color: "var(--g-text-3)" }}>
                      <span>原位划词分布微缩还原 (共 {replay.blocks.length} 处译文)</span>
                      <span className="font-mono">缩放比例: {Math.round(scale * 100)}%</span>
                    </div>
                    <div
                      className="lg-inset relative mx-auto !rounded-xl overflow-hidden border shadow-inner transition-all flex items-center justify-center"
                      style={{
                        width: boxW,
                        height: boxH,
                        background: isLight ? 'rgba(0,0,0,0.03)' : 'rgba(0,0,0,0.25)',
                        borderColor: 'var(--g-hairline)',
                      }}
                    >
                      {replay.blocks.map((b, i) => (
                        <div
                          key={i}
                          className="absolute flex items-center justify-center rounded-[4px] overflow-hidden whitespace-nowrap text-ellipsis border transition-all"
                          style={{
                            left: (b.logicalX - minX + pad) * scale,
                            top: (b.logicalY - minY + pad) * scale,
                            width: Math.max(b.logicalW * scale, 22),
                            height: Math.max(b.logicalH * scale, 14),
                            background: b.bgCss || (isLight ? '#ffffff' : '#1e293b'),
                            color: b.fgCss || (isLight ? '#0f172a' : '#f8fafc'),
                            borderColor: 'rgba(0,0,0,0.12)',
                            fontSize: Math.max(10, Math.min(15, b.logicalH * scale * 0.72)),
                            fontWeight: 600,
                            padding: '0 4px',
                            boxShadow: '0 2px 6px rgba(0,0,0,0.18)',
                          }}
                          title={`${b.original} → ${b.translated}`}
                        >
                          <span className="truncate">{b.translated || b.original}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}

              {/* 文本对照列表 */}
              <div className="space-y-2">
                {replay.blocks.map((b, i) => (
                  <div key={i} className="lg-inset flex items-start gap-3 p-3 text-xs">
                    <span className="lg-pill !p-0 !w-5 !h-5 shrink-0 mt-0.5 font-mono font-bold justify-center" style={{ color: "var(--accent-text)" }}>
                      {i + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="font-mono" style={{ color: "var(--g-text-2)" }}>{b.original}</p>
                      <p className="font-semibold mt-0.5">
                        {b.translated || "（未翻译）"}
                        <span className="ml-2 text-[10px] font-mono" style={{ color: "var(--g-text-3)" }}>[{b.sourceTier}]</span>
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* 跨平台安全确认弹窗 */}
      {confirmModal && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          <div
            className="vision-modal-backdrop absolute inset-0 animate-fade-in"
            onClick={() => setConfirmModal(null)}
          />
          <div
            className="vision-modal-shell animate-modal-pop relative w-full max-w-sm rounded-[22px] p-5 space-y-4"
            style={{ color: "var(--g-text-1)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start space-x-3">
              <div className="p-2 rounded-xl bg-red-500/12 text-red-500 shrink-0">
                <AlertCircle className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-bold">{confirmModal.title}</div>
                <p className="mt-2 text-xs leading-relaxed whitespace-pre-line" style={{ color: "var(--g-text-2)" }}>
                  {confirmModal.body}
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirmModal(null)}
                className="lg-btn lg-btn-ghost !text-xs !py-1.5 !px-3.5 !rounded-full cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="confirm-dialog-submit"
                onClick={async () => {
                  const action = confirmModal.onConfirm;
                  setConfirmModal(null);
                  await action();
                }}
                className={`flex items-center space-x-1.5 rounded-full px-4 py-1.5 text-xs font-semibold text-white shadow-sm transition cursor-pointer ${
                  confirmModal.danger
                    ? "bg-red-600 hover:bg-red-500 border border-red-400/40"
                    : "bg-[var(--accent)] hover:opacity-90"
                }`}
              >
                <span>{confirmModal.confirmText || "确定"}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Anki 同步与导出闭环弹窗 */}
      <AnkiSyncModal
        isOpen={showAnkiModal}
        onClose={() => setShowAnkiModal(false)}
        items={activeSubTab === "vocabulary" ? history.filter((i) => i.isFavorite) : history}
        selectedIds={selectedIds.size > 0 ? selectedIds : undefined}
      />
      </div>
    </div>
  );
};
