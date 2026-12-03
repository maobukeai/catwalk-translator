import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Search,
  Volume2,
  Star,
  Copy,
  Sparkles,
  Layers,
  Check,
  X,
  Clock,
  TextCursorInput,
  MousePointer2,
  Keyboard,
  Settings,
  RotateCw,
  Lightbulb,
  Tag,
  ChevronRight,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  BookPlus,
  Dna,
} from "lucide-react";
import {
  cmdQueryText,
  cmdGetHistory,
  cmdAddHistory,
  cmdToggleFavorite,
  cmdTranslatePhrasesStyled,
  cmdUniversalTranslate,
  fetchAiWordContext,
  cmdOpenPin,
  cmdUpsertCustomGlossaryEntry,
} from "../../services/tauri";
import { speakText } from "../../services/tts";
import { detectSpeechLang } from "../../services/langDetect";
import { hasUsableTranslation } from "../../services/pipelineDiagnostics";
import type {
  TextQueryResponse,
  AppSettings,
  HistoryItem,
  AiWordContext,
  LlmConfig,
  UserGlossaryEntry,
} from "../../services/types";
import { useAppTheme } from "../../hooks/useAppTheme";

interface SearchPanelProps {
  settings: AppSettings;
  onOpenSettings?: () => void;
}

/** 空状态常用术语快捷标签（点按即查） */
const CG_QUICK_TERMS = [
  "Principled BSDF",
  "Subsurface Scattering",
  "Normal Map",
  "PBR",
  "Lumen",
  "Nanite",
  "Topology",
  "Roughness",
];

const RECENT_SEARCHES_KEY = "catwalk_recent_searches_v1";
const MAX_RECENT_SEARCHES = 10;

function loadRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
      if (out.length >= MAX_RECENT_SEARCHES) break;
    }
    return out;
  } catch {
    return [];
  }
}

function persistRecentSearches(terms: string[]): void {
  try {
    localStorage.setItem(
      RECENT_SEARCHES_KEY,
      JSON.stringify(terms.slice(0, MAX_RECENT_SEARCHES))
    );
  } catch {
    /* ignore storage errors */
  }
}

interface MorphPart {
  kind: "prefix" | "root" | "suffix" | "compound";
  text: string;
  meaning: string;
}

interface MorphWordAnalysis {
  word: string;
  parts: MorphPart[];
}

const MORPH_PREFIXES: { key: string; label: string; meaning: string; minRest: number }[] = [
  { key: "inter", label: "inter-", meaning: "相互 / 之间", minRest: 3 },
  { key: "trans", label: "trans-", meaning: "跨越 / 穿透 / 转换", minRest: 3 },
  { key: "multi", label: "multi-", meaning: "多重 / 多个", minRest: 3 },
  { key: "super", label: "super-", meaning: "超级 / 之上", minRest: 3 },
  { key: "under", label: "under-", meaning: "之下 / 不足", minRest: 3 },
  { key: "micro", label: "micro-", meaning: "微观 / 微小", minRest: 3 },
  { key: "macro", label: "macro-", meaning: "宏观 / 宏大", minRest: 3 },
  { key: "anti", label: "anti-", meaning: "抗 / 消除 / 反向", minRest: 3 },
  { key: "auto", label: "auto-", meaning: "自动 / 自身", minRest: 3 },
  { key: "over", label: "over-", meaning: "过度 / 之上 / 覆盖", minRest: 3 },
  { key: "sub", label: "sub-", meaning: "次级 / 之下 / 细分", minRest: 3 },
  { key: "pre", label: "pre-", meaning: "预先 / 在…之前", minRest: 3 },
  { key: "non", label: "non-", meaning: "非 / 无", minRest: 3 },
  { key: "dis", label: "dis-", meaning: "分离 / 去除 / 反向", minRest: 4 },
  { key: "re", label: "re-", meaning: "重新 / 再次 / 还原", minRest: 4 },
  { key: "un", label: "un-", meaning: "取消 / 非 / 展开", minRest: 4 },
];

const MORPH_SUFFIXES: { key: string; label: string; meaning: string; minStem: number }[] = [
  { key: "ation", label: "-tion", meaning: "名词 · 动作/过程/结果", minStem: 3 },
  { key: "ition", label: "-tion", meaning: "名词 · 动作/过程/结果", minStem: 3 },
  { key: "tion", label: "-tion", meaning: "名词 · 动作/过程/结果", minStem: 3 },
  { key: "sion", label: "-sion", meaning: "名词 · 状态/结果", minStem: 3 },
  { key: "ment", label: "-ment", meaning: "名词 · 行为/产物", minStem: 3 },
  { key: "ness", label: "-ness", meaning: "名词 · 性质/程度/状态", minStem: 3 },
  { key: "able", label: "-able", meaning: "形容词 · 可…的/具备能力", minStem: 3 },
  { key: "ible", label: "-ible", meaning: "形容词 · 可…的/易…的", minStem: 3 },
  { key: "ing", label: "-ing", meaning: "动名词 · 过程/技术/现象", minStem: 3 },
  { key: "ity", label: "-ity", meaning: "名词 · 特性/属性/度", minStem: 3 },
  { key: "ive", label: "-ive", meaning: "形容词 · 具有…倾向/性质", minStem: 3 },
  { key: "al", label: "-al", meaning: "形容词 · 与…相关的", minStem: 4 },
  { key: "er", label: "-er", meaning: "名词 · 执行者/器/模块", minStem: 3 },
  { key: "or", label: "-or", meaning: "名词 · 装置/器/执行者", minStem: 3 },
  { key: "ed", label: "-ed", meaning: "分词 · 已…的/经处理的", minStem: 4 },
];

const MORPH_ROOTS: Record<string, string> = {
  surface: "表面",
  scatter: "散射 / 分散",
  construct: "构建 / 构造",
  struct: "结构 / 构造",
  alias: "锯齿 / 混叠",
  rough: "粗糙",
  normal: "法线 / 标准",
  norm: "标准 / 法线",
  map: "贴图 / 映射",
  shade: "着色 / 明暗",
  shad: "着色 / 明暗",
  render: "渲染 / 呈现",
  textur: "纹理 / 贴图",
  texture: "纹理 / 贴图",
  light: "光照",
  shadow: "阴影",
  ray: "光线 / 射线",
  trace: "追踪",
  mesh: "网格",
  vertex: "顶点",
  poly: "多边形",
  scale: "缩放 / 比例",
  space: "空间",
  frame: "帧 / 框架",
  buffer: "缓冲",
  blend: "混合",
  wrap: "包裹 / 展开",
  place: "置放 / 位置",
  expose: "曝光 / 暴露",
  expos: "曝光",
  occlud: "遮蔽",
  occlus: "遮蔽",
  ambient: "环境",
  reflect: "反射",
  refract: "折射",
  diffus: "漫射 / 扩散",
  specul: "镜面 / 高光",
  volum: "体积 / 容积",
  metal: "金属",
  metall: "金属",
  sampl: "采样",
  sample: "采样",
  filter: "滤波 / 过滤",
  pixel: "像素",
  voxel: "体素",
  principl: "原理 / 核心",
  principle: "原理 / 核心",
  topo: "拓扑 / 位置",
  bake: "烘焙",
  noise: "噪波",
  blur: "模糊",
  bloom: "辉光",
  color: "色彩",
  tone: "色调",
  depth: "深度",
  field: "场 / 景",
  motion: "运动",
  vector: "矢量 / 向量",
  matrix: "矩阵",
  node: "节点",
  pass: "通道",
  mask: "遮罩",
  layer: "图层",
  curve: "曲线",
  smooth: "平滑",
  sharp: "锐利",
  bump: "凹凸",
  height: "高度",
  gloss: "光泽",
  coat: "涂层",
  emit: "发射 / 自发光",
  emiss: "自发光",
  opac: "不透明",
  alpha: "透明通道",
  wire: "线框",
  view: "视图",
  port: "端口 / 窗口",
  comput: "计算",
  compute: "计算",
  miss: "传送 / 穿透",
  mit: "传送 / 穿透",
  act: "交互 / 作用",
  edit: "编辑",
  divid: "划分 / 细分",
  divide: "划分 / 细分",
  align: "对齐",
  orient: "朝向 / 定向",
  resolut: "分辨 / 解析",
  transform: "变换",
  form: "形态 / 构成",
  generat: "生成",
  animat: "动画 / 驱动",
  simulat: "模拟 / 仿真",
  interpolat: "插值",
};

function lookupRootMeaning(stem: string): { display: string; meaning: string } | null {
  const lower = stem.toLowerCase();
  if (MORPH_ROOTS[lower]) return { display: stem, meaning: MORPH_ROOTS[lower] };
  if (MORPH_ROOTS[`${lower}e`]) return { display: `${stem}e`, meaning: MORPH_ROOTS[`${lower}e`] };
  if (MORPH_ROOTS[`${lower}t`]) return { display: `${stem}t`, meaning: MORPH_ROOTS[`${lower}t`] };
  if (lower.length > 3 && lower[lower.length - 1] === lower[lower.length - 2]) {
    const trimmed = lower.slice(0, -1);
    if (MORPH_ROOTS[trimmed]) return { display: stem.slice(0, -1), meaning: MORPH_ROOTS[trimmed] };
  }
  return null;
}

function analyzeSingleEnglishToken(token: string): MorphWordAnalysis | null {
  const clean = token.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "");
  if (!clean || clean.length < 2 || !/^[A-Za-z-]+$/.test(clean)) return null;

  // 处理带连字符的复合词（如 Anti-aliasing, Multi-sampling）
  const hyphenSegs = clean.split("-").filter(Boolean);
  if (hyphenSegs.length > 1) {
    const parts: MorphPart[] = [];
    for (let i = 0; i < hyphenSegs.length; i++) {
      const seg = hyphenSegs[i];
      const lowerSeg = seg.toLowerCase();
      if (i === 0) {
        const pref = MORPH_PREFIXES.find((p) => p.key === lowerSeg);
        if (pref) {
          parts.push({ kind: "prefix", text: pref.label, meaning: pref.meaning });
          continue;
        }
      }
      const sub = analyzeSingleEnglishToken(seg);
      if (sub && sub.parts.length > 0) {
        parts.push(...sub.parts);
      } else {
        const rootHit = lookupRootMeaning(seg);
        parts.push({
          kind: rootHit ? "root" : "compound",
          text: rootHit ? rootHit.display : seg,
          meaning: rootHit ? rootHit.meaning : "复合词组件",
        });
      }
    }
    return parts.length >= 2 ? { word: clean, parts } : null;
  }

  let working = clean.toLowerCase();
  const parts: MorphPart[] = [];
  let matchedAffix = false;

  // 1. 匹配前缀
  for (const pref of MORPH_PREFIXES) {
    if (working.startsWith(pref.key) && working.length - pref.key.length >= pref.minRest) {
      parts.push({ kind: "prefix", text: pref.label, meaning: pref.meaning });
      working = working.slice(pref.key.length);
      matchedAffix = true;
      break;
    }
  }

  // 2. 匹配后缀
  let suffixPart: MorphPart | null = null;
  for (const suf of MORPH_SUFFIXES) {
    if (working.endsWith(suf.key) && working.length - suf.key.length >= suf.minStem) {
      suffixPart = { kind: "suffix", text: suf.label, meaning: suf.meaning };
      working = working.slice(0, working.length - suf.key.length);
      matchedAffix = true;
      break;
    }
  }

  // 3. 词根识别
  const rootHit = lookupRootMeaning(working);
  if (matchedAffix) {
    parts.push({
      kind: "root",
      text: rootHit ? rootHit.display : working,
      meaning: rootHit ? rootHit.meaning : "核心词干",
    });
    if (suffixPart) parts.push(suffixPart);
    return { word: clean, parts };
  }

  if (rootHit) {
    return {
      word: clean,
      parts: [{ kind: "root", text: clean, meaning: rootHit.meaning }],
    };
  }

  return null;
}

function analyzeEnglishMorphology(rawText: string): MorphWordAnalysis[] {
  const trimmed = rawText.trim();
  if (!trimmed || /[\u4e00-\u9fa5]/.test(trimmed)) return [];
  const rawTokens = trimmed.split(/\s+/).filter(Boolean).slice(0, 6);
  const analyses: MorphWordAnalysis[] = [];
  let hasAffixOrRoot = false;

  for (const tok of rawTokens) {
    const analyzed = analyzeSingleEnglishToken(tok);
    if (analyzed) {
      if (analyzed.parts.some((p) => p.kind === "prefix" || p.kind === "suffix" || p.kind === "root")) {
        hasAffixOrRoot = true;
      }
      analyses.push(analyzed);
    } else if (/^[A-Za-z][A-Za-z0-9-]{1,}$/.test(tok) && rawTokens.length > 1) {
      analyses.push({
        word: tok,
        parts: [{ kind: "compound", text: tok, meaning: "专业复合词组件" }],
      });
    }
  }

  // 单一纯词且无前后缀也无已知词根时不强行展示空白卡
  if (!hasAffixOrRoot && analyses.length < 2) return [];
  return analyses;
}

function isReadyLlm(cfg?: LlmConfig | null): cfg is LlmConfig {
  if (!cfg || cfg.enabled === false) return false;
  const ep = cfg.endpoint?.trim() || "";
  const isLocal = ep.includes("localhost") || ep.includes("127.0.0.1");
  return Boolean(cfg.apiKey?.trim() || (ep && isLocal));
}

function highlightQueryTerm(text: string, term: string, transTerm?: string) {
  if (!text || (!term?.trim() && !transTerm?.trim())) return text;
  const termsToHighlight = [term, transTerm]
    .filter(Boolean)
    .map((t) => t!.trim())
    .filter((t) => t.length > 1);
  if (termsToHighlight.length === 0) return text;

  const escaped = termsToHighlight
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const regex = new RegExp(`(${escaped})`, "gi");
  const parts = text.split(regex);

  return parts.map((part, i) => {
    const isMatched = termsToHighlight.some(
      (t) => t.toLowerCase() === part.toLowerCase()
    );
    return isMatched ? (
      <span
        key={i}
        className="font-bold px-1 py-0.5 rounded transition"
        style={{
          color: "var(--accent-text)",
          background: "var(--accent-soft)",
        }}
      >
        {part}
      </span>
    ) : (
      part
    );
  });
}

export const SearchPanel: React.FC<SearchPanelProps> = ({ settings, onOpenSettings }) => {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [result, setResult] = useState<TextQueryResponse | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [isFavorite, setIsFavorite] = useState(false);
  const [starAnimKey, setStarAnimKey] = useState(0);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [recent, setRecent] = useState<HistoryItem[]>([]);
  const [recentTerms, setRecentTerms] = useState<string[]>(() => loadRecentSearches());
  const [glossarySavedTerm, setGlossarySavedTerm] = useState<string | null>(null);
  const [isSavingGlossary, setIsSavingGlossary] = useState(false);
  const [aiContext, setAiContext] = useState<AiWordContext | null>(null);
  const [aiContextLoading, setAiContextLoading] = useState(false);
  const [copiedAiKey, setCopiedAiKey] = useState<string | null>(null);
  const [isAiDrawerOpen, setIsAiDrawerOpen] = useState(true);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const querySeqRef = useRef(0);
  const contextSeqRef = useRef(0);
  const searchCacheRef = useRef<Map<string, TextQueryResponse>>(new Map());
  const SEARCH_CACHE_MAX = 60;

  const getSearchCacheKey = (q: string) =>
    `${q.trim().toLowerCase()}|${settings.defaultPreset || ""}|${settings.translationStyle || ""}`;

  const getCachedSearch = (key: string): TextQueryResponse | undefined => {
    const cache = searchCacheRef.current;
    const hit = cache.get(key);
    if (!hit) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  };

  const setCachedSearch = (key: string, value: TextQueryResponse): void => {
    const cache = searchCacheRef.current;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);
    if (cache.size > SEARCH_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  const { isLight } = useAppTheme();

  const activeLlm = useMemo<LlmConfig | null>(() => {
    const pool =
      settings.llmConfigs && settings.llmConfigs.length > 0
        ? settings.llmConfigs
        : settings.llmConfig
        ? [settings.llmConfig]
        : [];
    return pool.find(isReadyLlm) || null;
  }, [settings.llmConfigs, settings.llmConfig]);
  const hasActiveLlm = Boolean(activeLlm);

  // 最近查询：历史按最新在前存储，去重后取前 6 条作为一键回查入口
  const loadRecent = async () => {
    try {
      const all = await cmdGetHistory();
      const list = Array.isArray(all) ? all : [];
      const seen = new Set<string>();
      const dedup: HistoryItem[] = [];
      for (const item of list) {
        const key = item.original.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        dedup.push(item);
        if (dedup.length >= 6) break;
      }
      setRecent(dedup);
    } catch (err) {
      console.error("Load recent failed:", err);
    }
  };

  useEffect(() => {
    loadRecent();
    return () => {
      ++querySeqRef.current;
      ++contextSeqRef.current;
    };
  }, []);

  // 按 / 键快速聚焦搜索框（非输入状态下）
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);

  const loadAiContext = async (
    word: string,
    mainTrans: string,
    bypassCache: boolean = false
  ) => {
    const seq = ++contextSeqRef.current;
    if (!word.trim()) return;
    if (!activeLlm) {
      setAiContext(null);
      setAiContextLoading(false);
      return;
    }

    setAiContextLoading(true);
    try {
      const ctx = await fetchAiWordContext(
        word,
        mainTrans,
        activeLlm,
        settings.defaultPreset,
        bypassCache
      );
      if (seq === contextSeqRef.current) setAiContext(ctx);
    } catch (err) {
      console.warn("Failed to load AI word context:", err);
    } finally {
      if (seq === contextSeqRef.current) setAiContextLoading(false);
    }
  };

  const handleCopyAiText = (key: string, text: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedAiKey(key);
    setTimeout(() => setCopiedAiKey(null), 2000);
  };

  const recordRecentSearch = (term: string) => {
    const cleaned = term.trim();
    if (!cleaned) return;
    setRecentTerms((prev) => {
      const lower = cleaned.toLowerCase();
      const next = [cleaned, ...prev.filter((t) => t.toLowerCase() !== lower)].slice(
        0,
        MAX_RECENT_SEARCHES
      );
      persistRecentSearches(next);
      return next;
    });
  };

  const handleClearRecentSearches = () => {
    setRecentTerms([]);
    try {
      localStorage.removeItem(RECENT_SEARCHES_KEY);
    } catch {
      /* ignore storage errors */
    }
  };

  const handleSearch = async (textToSearch?: string) => {
    const trimmed = (textToSearch !== undefined ? textToSearch : query).trim();
    if (!trimmed) return;
    if (textToSearch !== undefined) setQuery(trimmed);
    recordRecentSearch(trimmed);

    const seq = ++querySeqRef.current;
    ++contextSeqRef.current;
    const cacheKey = getSearchCacheKey(trimmed);
    const cached = getCachedSearch(cacheKey);
    if (cached) {
      setLoading(false);
      setQueryError(null);
      setResult(cached);
      setIsFavorite(false);
      setAiContext(null);
      setAiContextLoading(false);
      if (cached.wordDetail) {
        loadAiContext(cached.original, cached.wordDetail.definition, false);
      }
      cmdGetHistory()
        .then((current) => {
          if (seq !== querySeqRef.current) return;
          const existed = current.find((i) => i.original === cached.original);
          setIsFavorite(Boolean(existed?.isFavorite));
        })
        .catch(() => {});
      return;
    }

    let mainResolved = false;
    let hasFlashResult = false;
    setLoading(true);
    setResult(null);
    setQueryError(null);
    setIsFavorite(false);
    setAiContext(null);
    setAiContextLoading(false);

    // Stage-0 闪电先锋快通道：毫秒级竞速直出首屏释义，不等待全量引擎
    const hasChinese = /[\u4e00-\u9fa5]/.test(trimmed);
    const flashTarget = hasChinese ? "en" : "zh-CN";
    cmdTranslatePhrasesStyled(
      [trimmed],
      settings.defaultPreset,
      null,
      settings.translationStyle,
      flashTarget
    )
      .then(([flash]) => {
        if (mainResolved || seq !== querySeqRef.current) return;
        const trans = flash?.translated?.trim();
        if (!trans || !hasUsableTranslation(flash)) return;
        hasFlashResult = true;
        setQueryError(null);
        const isShort = hasChinese ? trimmed.length <= 15 : trimmed.split(/\s+/).length <= 5;
        setResult({
          original: trimmed,
          wordDetail: isShort
            ? {
                phoneticUs: "",
                phoneticUk: "",
                pos: hasChinese ? "常用词条 / 表达" : "通用 / 专业术语",
                definition: trans,
                examples: [],
                cgDomainNote: `极速直出 [${(settings.defaultPreset || "GENERAL").toUpperCase()}]`,
              }
            : null,
          results: [
            {
              engineName: flash.sourceTier ? `⚡ 极速快译 (${flash.sourceTier})` : "⚡ 极速快译",
              translated: trans,
              sourceTier: flash.sourceTier || "Online Fallback",
            },
          ],
        });
        setLoading(false);
      })
      .catch(() => {});

    try {
      const res = await cmdQueryText(trimmed, settings.defaultPreset, activeLlm || settings.llmConfig, {
        skipLlm: true,
        onlineEngines: settings.onlineEngines,
        presetDicts: settings.presetDicts,
        translationTiers: settings.translationTiers,
        style: settings.translationStyle,
      });
      if (seq !== querySeqRef.current) return;
      const bestResult = res.results.find(hasUsableTranslation);
      if (bestResult) {
        mainResolved = true;
        setCachedSearch(cacheKey, res);
        setResult(res);
      } else if (!hasFlashResult) {
        setQueryError("没有找到可用释义，请检查翻译通道或换一个词条。");
      }
      setLoading(false);

      if (res.wordDetail && bestResult) {
        loadAiContext(res.original, res.wordDetail.definition, false);
      }

      // 历史读写改为异步后台执行，不阻塞结果卡片上屏
      cmdGetHistory()
        .then(async (current) => {
          if (seq !== querySeqRef.current) return;
          const existed = current.find((i) => i.original === res.original);
          setIsFavorite(Boolean(existed?.isFavorite));

          if (bestResult && !existed) {
            const newHist: HistoryItem = {
              id: `hist_${crypto.randomUUID()}`,
              original: res.original,
              translated: bestResult.translated,
              sourceTier: bestResult.sourceTier,
              timestamp: new Date().toLocaleTimeString(),
              isFavorite: false,
            };
            await cmdAddHistory(newHist);
            if (seq === querySeqRef.current) loadRecent();
          }
        })
        .catch((err) => console.warn("History sync failed:", err));

      // Stage-2：若已配置 AI 大模型且允许渐进精翻，后台无感追加 AI 深度对照卡
      if (activeLlm && settings.enableLlmProgressiveRefine !== false) {
        cmdUniversalTranslate({
          text: res.original,
          sourceLang: "auto",
          targetLang: "auto",
          preset: settings.defaultPreset,
          llmConfig: activeLlm,
          llmConfigs: settings.llmConfigs,
          style: settings.translationStyle,
          forcedEngine: "llm",
        })
          .then((aiRes) => {
            if (seq !== querySeqRef.current) return;
            const aiEngine = aiRes.engines?.find(
              (e) =>
                (e.sourceTier === "LLM API" ||
                  e.engineName.includes("深度翻译") ||
                  e.engineName.includes("AI")) &&
                hasUsableTranslation(e)
            );
            if (!aiEngine) return;
            mainResolved = true;
            setQueryError(null);
            const formattedAi = {
              ...aiEngine,
              engineName: aiEngine.engineName.includes("✨")
                ? aiEngine.engineName
                : `✨ ${aiEngine.engineName}`,
            };
            setResult((prev) => {
              const base = prev ?? res;
              if (base.original !== res.original) return prev;
              const filtered = base.results.filter(
                (e) =>
                  e.sourceTier !== "LLM API" &&
                  !e.engineName.includes("深度翻译") &&
                  !e.engineName.includes("AI 深度")
              );
              const updated: TextQueryResponse = {
                ...base,
                results: [formattedAi, ...filtered],
              };
              setCachedSearch(cacheKey, updated);
              return updated;
            });
          })
          .catch(() => {});
      }
    } catch (err) {
      if (seq !== querySeqRef.current) return;
      console.error("Query failed:", err);
      if (!hasFlashResult) setQueryError(`查询失败：${err instanceof Error ? err.message : String(err)}`);
      setLoading(false);
    }
  };

  const clearSearch = () => {
    ++querySeqRef.current;
    ++contextSeqRef.current;
    setQuery("");
    setResult(null);
    setLoading(false);
    setAiContext(null);
    setAiContextLoading(false);
    setQueryError(null);
  };

  const handleSpeech = (text: string) => {
    setIsSpeaking(true);
    speakText(text, { lang: detectSpeechLang(text), onEnd: () => setIsSpeaking(false) });
  };

  const handleCopy = (text: string, index: number) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedIndex(index);
    setTimeout(() => setCopiedIndex(null), 2000);
  };

  const handleToggleFavorite = async () => {
    const topResult = result?.results.find(hasUsableTranslation);
    if (!result || !topResult) return;
    const seq = querySeqRef.current;
    try {
      const current = await cmdGetHistory();
      const existed = current.find((i) => i.original === result.original);
      let fav: boolean;
      if (existed) {
        fav = await cmdToggleFavorite(existed.id);
      } else {
        const newHist: HistoryItem = {
          id: `hist_${crypto.randomUUID()}`,
          original: result.original,
          translated: topResult.translated,
          sourceTier: topResult.sourceTier,
          timestamp: new Date().toLocaleTimeString(),
          isFavorite: true,
        };
        await cmdAddHistory(newHist);
        fav = true;
      }
      if (seq !== querySeqRef.current) return;
      setIsFavorite(fav);
      if (fav) setStarAnimKey((k) => k + 1);
      loadRecent();
    } catch (err) {
      console.error("Toggle favorite failed:", err);
    }
  };

  const handlePinCard = async () => {
    if (!result) return;
    const topResult = result.results.find(hasUsableTranslation) || result.results[0];
    const primaryTranslated = result.wordDetail?.definition || topResult?.translated || result.original;
    const engineOptions = result.results
      .filter(hasUsableTranslation)
      .map((r) => ({
        engineName: r.engineName,
        translated: r.translated,
        sourceTier: r.sourceTier,
      }));
    try {
      await cmdOpenPin({
        id: `pin_search_${Date.now()}`,
        title: result.original,
        blocks: [
          {
            original: result.original,
            translated: primaryTranslated,
            sourceTier: topResult?.sourceTier || "划词查词",
            wordDetail: result.wordDetail || undefined,
            engineOptions: engineOptions.length > 0 ? engineOptions : undefined,
            selectedEngineName: topResult?.engineName,
          },
        ],
        x: Math.max(8, (typeof window !== "undefined" ? window.screenX : 0) + 120),
        y: Math.max(8, (typeof window !== "undefined" ? window.screenY : 0) + 160),
        width: 460,
        height: 520,
      });
    } catch (err) {
      console.error("Pin search card failed:", err);
    }
  };

  const isAddedToGlossary = Boolean(result && glossarySavedTerm === result.original);

  const handleAddToGlossary = async () => {
    if (!result || isSavingGlossary) return;
    const topResult = result.results.find(hasUsableTranslation) || result.results[0];
    const target = (result.wordDetail?.definition || topResult?.translated || "").trim();
    const source = result.original.trim();
    if (!source || !target) return;
    setIsSavingGlossary(true);
    try {
      const entry: UserGlossaryEntry = {
        id: `search_glossary_${Date.now()}`,
        source,
        target,
        category: (settings.defaultPreset || "通用").toUpperCase(),
        note: result.wordDetail?.cgDomainNote || topResult?.engineName || undefined,
        createdAt: Date.now(),
      };
      await cmdUpsertCustomGlossaryEntry(entry);
      setGlossarySavedTerm(result.original);
    } catch (err) {
      console.error("Add to custom glossary failed:", err);
    } finally {
      setIsSavingGlossary(false);
    }
  };

  const handleAskAi = () => {
    if (!result) return;
    const topResult = result.results.find(hasUsableTranslation) || result.results[0];
    const translation = (result.wordDetail?.definition || topResult?.translated || "").trim();
    window.dispatchEvent(
      new CustomEvent("catwalk:ask-ai", {
        detail: {
          source: result.original,
          translation,
        },
      })
    );
  };

  const morphologyBreakdown = useMemo(
    () => (result ? analyzeEnglishMorphology(result.original) : []),
    [result]
  );

  // 空状态无感查词提示（依据设置动态生成）
  const hoverModLabel =
    settings.hoverLookupModifier === "alt" ? "Alt" : settings.hoverLookupModifier === "shift" ? "Shift" : "Ctrl";
  const emptyTips: { icon: React.ReactNode; text: string }[] = [
    ...(settings.selectionLookupEnabled
      ? [{ icon: <TextCursorInput className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />, text: "划选屏幕文字，自动弹出翻译词卡" }]
      : []),
    ...(settings.hoverLookupEnabled
      ? [{ icon: <MousePointer2 className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />, text: `按住 ${hoverModLabel} 悬停屏幕文字取词` }]
      : []),
    { icon: <Keyboard className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />, text: `${settings.spotlightHotkey || "Alt+Space"} 随时呼出查词窗` },
  ];
  if (!settings.selectionLookupEnabled || !settings.hoverLookupEnabled) {
    emptyTips.push({ icon: <Settings className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />, text: "设置中可开启划词 / 悬停无感查词" });
  }

  return (
    <div className="space-y-4 max-w-6xl mx-auto pb-24">
      {/* Slim Page Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2.5">
          <span
            className="flex h-8 w-8 items-center justify-center rounded-xl border transition-all shadow-xs"
            style={{
              background: "var(--accent-soft)",
              borderColor: "var(--accent-border)",
              color: "var(--accent-text)",
            }}
          >
            <Search className="h-4 w-4" />
          </span>
          <div className="flex items-baseline gap-2.5 flex-wrap">
            <h1 className={`text-base font-bold tracking-tight ${isLight ? "text-slate-900" : "text-white"}`}>划词查词</h1>
            <p className={`text-xs ${isLight ? "text-slate-500 font-medium" : "text-zinc-400"}`}>
              单词 · 短语 · CG 术语即时释义与多源对照
            </p>
          </div>
        </div>

        <span
          className="hidden sm:inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-mono border"
          style={{
            background: "var(--g-surface-2)",
            borderColor: "var(--g-hairline)",
            color: "var(--g-text-3)",
          }}
        >
          按 / 聚焦查词
        </span>
      </div>

      {/* 方案 C 顶部搜索行：液态玻璃 Hero 搜索栏 + 内联 AI 语境副驾抽屉开关 */}
      <div className="flex items-center gap-2.5 flex-wrap sm:flex-nowrap">
        <div className="search-hero-shell flex-1 min-w-0 flex items-center !rounded-2xl p-1.5">
          <Search className="h-4.5 w-4.5 ml-3 shrink-0" style={{ color: "var(--accent-text)" }} />
          <input
            ref={searchInputRef}
            type="text"
            className={`flex-1 bg-transparent px-3 py-2 text-sm focus:outline-none ${
              isLight ? "text-slate-900 placeholder-slate-400" : "text-zinc-100 placeholder-zinc-400"
            }`}
            placeholder="输入词条、CG 材质术语或短语 (如 Principled BSDF, Lumen)..."
            value={query}
            onChange={(e) => e.target.value ? setQuery(e.target.value) : clearSearch()}
            onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && handleSearch()}
          />
          {query && (
            <button
              type="button"
              onClick={clearSearch}
              className={`p-1.5 rounded-lg transition mr-1 cursor-pointer ${
                isLight ? "hover:bg-black/5 text-slate-400 hover:text-slate-700" : "hover:bg-white/10 text-zinc-400 hover:text-white"
              }`}
              title="清空"
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => handleSearch()}
            disabled={loading}
            className="lg-btn lg-btn-primary px-4 py-2 rounded-xl text-xs font-semibold shrink-0 cursor-pointer disabled:opacity-50"
          >
            {loading ? (
              <span className="inline-block animate-spin rounded-full h-3.5 w-3.5 border-2 border-white border-t-transparent" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            <span>查询词条</span>
          </button>
        </div>

        {result?.wordDetail && (
          <button
            type="button"
            data-testid="search-ai-drawer-toggle"
            onClick={() => setIsAiDrawerOpen((p) => !p)}
            className="lg-btn px-3.5 py-2.5 rounded-2xl text-xs font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
            title={isAiDrawerOpen ? "收起右侧 AI 语境副驾抽屉" : "展开右侧 AI 语境副驾抽屉"}
          >
            {isAiDrawerOpen ? (
              <>
                <PanelRightClose className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                <span>收起 AI 语境副驾</span>
              </>
            ) : (
              <>
                <PanelRightOpen className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                <span>展开 AI 语境副驾</span>
              </>
            )}
          </button>
        )}
      </div>

      {/* 紧凑「最近查词」历史胶囊栏（持久化 localStorage，0ms 一键重查） */}
      {recentTerms.length > 0 && (
        <div
          data-testid="search-recent-bar"
          className="flex items-center justify-between gap-2 flex-wrap px-1"
        >
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            <span
              className="inline-flex items-center gap-1 text-[11px] font-semibold shrink-0"
              style={{ color: "var(--g-text-3)" }}
            >
              <Clock className="h-3 w-3" style={{ color: "var(--accent-text)" }} />
              <span>最近查词</span>
            </span>
            {recentTerms.map((term) => (
              <button
                key={term}
                type="button"
                aria-label={`最近查询: ${term}`}
                onClick={() => handleSearch(term)}
                className="px-2.5 py-1 rounded-full border text-[11px] font-medium transition cursor-pointer hover:bg-[var(--g-surface-3)] active:scale-95 max-w-[180px] truncate"
                style={{
                  background: "var(--g-surface-2)",
                  borderColor: "var(--g-hairline)",
                  color: "var(--g-text-1)",
                }}
                title={`点击重查: ${term}`}
              >
                {term}
              </button>
            ))}
          </div>
          <button
            type="button"
            data-testid="search-recent-clear"
            aria-label="清空最近查词"
            title="清空最近查词"
            onClick={handleClearRecentSearches}
            className="text-[11px] font-medium px-2 py-0.5 rounded-full hover:bg-[var(--g-surface-3)] transition cursor-pointer shrink-0"
            style={{ color: "var(--g-text-3)" }}
          >
            清空历史
          </button>
        </div>
      )}

      {queryError && <p role="alert" className="text-sm text-red-600 dark:text-red-300">{queryError}</p>}

      {/* 加载态：流光液态骨架屏 */}
      {loading && (
        <div className="translator-pane rounded-2xl p-6 space-y-3 animate-card-in">
          <div className="flex items-center gap-2 text-xs font-medium" style={{ color: "var(--accent-text)" }}>
            <Sparkles className="h-3.5 w-3.5 animate-pulse" />
            <span>正在检索专业词库与多源引擎释义...</span>
          </div>
          <div className="liquid-shimmer-bar h-6 rounded-lg w-1/3" />
          <div className="liquid-shimmer-bar h-4 rounded-md w-2/3" />
          <div className="liquid-shimmer-bar h-4 rounded-md w-1/2" />
        </div>
      )}

      {/* 空状态：快捷术语 + 最近查询 + 无感查词提示 */}
      {!result && !loading && (
        <div className="translator-pane rounded-2xl p-5 space-y-5 animate-card-in">
          {/* 常用术语快捷标签 */}
          <div className="space-y-2.5">
            <div className={`flex items-center space-x-1.5 px-0.5 text-xs font-semibold ${isLight ? "text-slate-600" : "text-zinc-300"}`}>
              <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
              <span>常用术语 · 点按即查</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {CG_QUICK_TERMS.map((term) => (
                <button
                  key={term}
                  type="button"
                  onClick={() => handleSearch(term)}
                  className="flex items-center space-x-1.5 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-all duration-150 cursor-pointer hover:-translate-y-0.5 active:scale-95 hover:bg-[var(--g-surface-3)]"
                  style={{
                    background: "var(--g-surface-2)",
                    borderColor: "var(--g-hairline)",
                    color: "var(--g-text-1)",
                  }}
                >
                  <Search className="h-3 w-3 opacity-60" />
                  <span>{term}</span>
                </button>
              ))}
            </div>
          </div>

          {/* 最近查询（一键回查） */}
          {recent.length > 0 && (
            <div className="space-y-2.5">
              <div className={`flex items-center space-x-1.5 px-0.5 text-xs font-semibold ${isLight ? "text-slate-600" : "text-zinc-300"}`}>
                <Clock className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                <span>最近查询</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {recent.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSearch(item.original)}
                    className="p-3.5 rounded-xl border text-left space-y-1 transition-all duration-150 cursor-pointer hover:-translate-y-0.5 active:scale-[0.98] hover:bg-[var(--g-surface-3)]"
                    style={{
                      background: "var(--g-surface-2)",
                      borderColor: "var(--g-hairline)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className={`text-sm font-bold truncate ${isLight ? "text-slate-900" : "text-white"}`}>
                        {item.original}
                      </span>
                      {item.isFavorite && <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-400" />}
                    </div>
                    <p className={`text-xs truncate ${isLight ? "text-slate-500" : "text-zinc-400"}`}>{item.translated}</p>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 无感查词提示条 */}
          <div
            className={`flex flex-wrap items-center justify-center gap-x-5 gap-y-2 rounded-2xl border px-5 py-3 text-xs select-none ${
              isLight ? "text-slate-600" : "text-zinc-300"
            }`}
            style={{
              background: "var(--g-surface-2)",
              borderColor: "var(--g-hairline)",
            }}
          >
            {emptyTips.map((tip, idx) => (
              <span key={idx} className="flex items-center space-x-1.5">
                {tip.icon}
                <span>{tip.text}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 方案 C：左沉浸词头 + 多源对照整合卡 | 右可折叠 AI 语境副驾抽屉（780px+ 桌面默认并排展示） */}
      {result && !loading && (
        <div className="flex flex-col min-[780px]:flex-row gap-4 items-start">
          {/* 左侧主玻璃卡：沉浸大词头 + 释义 + 多源引擎并行对照 */}
          <div
            className={`flex-1 min-w-0 w-full translator-pane animate-trans-in rounded-2xl p-5 sm:p-6 space-y-5 ${
              isLight ? "text-slate-800" : "text-zinc-100"
            }`}
          >
            {result.wordDetail && (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className="text-[11px] px-2.5 py-0.5 rounded-full font-mono font-semibold border"
                        style={{
                          background: "var(--accent-soft)",
                          borderColor: "var(--accent-border)",
                          color: "var(--accent-text)",
                        }}
                      >
                        {result.wordDetail.cgDomainNote}
                      </span>
                      {result.wordDetail.pos && (
                        <span
                          className="text-[11px] px-2 py-0.5 rounded-md font-sans border"
                          style={{
                            background: "var(--g-surface-2)",
                            borderColor: "var(--g-hairline)",
                            color: "var(--g-text-2)",
                          }}
                        >
                          {result.wordDetail.pos}
                        </span>
                      )}
                    </div>

                    <h2 className={`text-2xl sm:text-[26px] font-extrabold tracking-tight break-words ${isLight ? "text-slate-900" : "text-white"}`}>
                      {result.original}
                    </h2>

                    {(result.wordDetail.phoneticUs || result.wordDetail.phoneticUk) && (
                      <div className={`flex items-center flex-wrap gap-3 text-sm font-mono ${isLight ? "text-slate-500" : "text-zinc-400"}`}>
                        {result.wordDetail.phoneticUs ? (
                          <button
                            type="button"
                            onClick={() => handleSpeech(result.original)}
                            className="hover:text-[var(--accent-text)] transition cursor-pointer"
                            title="点击朗读美音"
                          >
                            美 {result.wordDetail.phoneticUs}
                          </button>
                        ) : null}
                        {result.wordDetail.phoneticUk ? (
                          <button
                            type="button"
                            onClick={() => handleSpeech(result.original)}
                            className="hover:text-[var(--accent-text)] transition cursor-pointer"
                            title="点击朗读英音"
                          >
                            英 {result.wordDetail.phoneticUk}
                          </button>
                        ) : null}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                    <button
                      type="button"
                      onClick={() => handleSpeech(result.original)}
                      className={`px-3 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1.5 transition cursor-pointer ${
                        isSpeaking
                          ? "animate-speak-ripple"
                          : "hover:bg-[var(--g-surface-3)]"
                      }`}
                      style={
                        isSpeaking
                          ? {
                              background: "var(--accent-soft)",
                              borderColor: "var(--accent-border)",
                              color: "var(--accent-text)",
                            }
                          : {
                              background: "var(--g-surface-2)",
                              borderColor: "var(--g-hairline)",
                              color: "var(--g-text-1)",
                            }
                      }
                      title="美式发音朗读"
                    >
                      <Volume2 className={`h-3.5 w-3.5 ${isSpeaking ? "animate-pulse" : ""}`} />
                      <span>{isSpeaking ? "朗读中" : "朗读"}</span>
                    </button>
                    <button
                      key={starAnimKey}
                      type="button"
                      onClick={handleToggleFavorite}
                      disabled={!result.results.some(hasUsableTranslation)}
                      className={`px-3 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1.5 transition cursor-pointer ${
                        isFavorite
                          ? "bg-amber-500/20 border-amber-400/50 text-amber-500 shadow-sm"
                          : "hover:bg-[var(--g-surface-3)]"
                      } ${isFavorite && starAnimKey > 0 ? "animate-star-bounce" : ""}`}
                      style={
                        !isFavorite
                          ? {
                              background: "var(--g-surface-2)",
                              borderColor: "var(--g-hairline)",
                              color: "var(--g-text-1)",
                            }
                          : undefined
                      }
                      title={isFavorite ? "已加入生词本" : "加入生词本"}
                    >
                      <Star className={`h-3.5 w-3.5 ${isFavorite ? "fill-amber-400 text-amber-400" : ""}`} />
                      <span>{isFavorite ? "已收藏" : "收藏"}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="search-add-glossary-btn"
                      onClick={() => void handleAddToGlossary()}
                      disabled={isSavingGlossary || !(result.wordDetail?.definition || result.results.some(hasUsableTranslation))}
                      className={`px-3 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1.5 transition cursor-pointer disabled:opacity-45 ${
                        isAddedToGlossary
                          ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
                          : "hover:bg-[var(--g-surface-3)]"
                      }`}
                      style={
                        !isAddedToGlossary
                          ? {
                              background: "var(--g-surface-2)",
                              borderColor: "var(--g-hairline)",
                              color: "var(--g-text-1)",
                            }
                          : undefined
                      }
                      title={isAddedToGlossary ? "已记入个人术语库" : "将当前词条一键记入个人术语库"}
                    >
                      {isAddedToGlossary ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                          <span>已记入术语库</span>
                        </>
                      ) : (
                        <>
                          <BookPlus className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                          <span>+ 记入术语库</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      data-testid="search-ask-ai-btn"
                      onClick={handleAskAi}
                      className="px-3 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1.5 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                      style={{
                        background: "var(--g-surface-2)",
                        borderColor: "var(--g-hairline)",
                        color: "var(--g-text-1)",
                      }}
                      title="携带当前词条与主释义前往 AI 对话深度追问"
                    >
                      <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                      <span>✨ AI 深度追问</span>
                    </button>
                    <button
                      type="button"
                      data-testid="search-pin-card-btn"
                      onClick={() => void handlePinCard()}
                      className="px-3 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1.5 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                      style={{
                        background: "var(--g-surface-2)",
                        borderColor: "var(--g-hairline)",
                        color: "var(--g-text-1)",
                      }}
                      title="将当前词卡与多源译文钉到桌面"
                    >
                      <Pin className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                      <span>贴图此词卡</span>
                    </button>
                  </div>
                </div>

                {/* 核心释义卡片 */}
                <div
                  className={`p-4 rounded-xl border ${isLight ? "text-slate-800" : "text-zinc-100"}`}
                  style={{
                    background: "var(--g-surface-2)",
                    borderColor: "var(--g-hairline)",
                  }}
                >
                  <div className="text-[11px] font-semibold uppercase tracking-wider mb-1" style={{ color: "var(--g-text-3)" }}>
                    释义
                  </div>
                  <p className="text-base font-bold leading-relaxed">{result.wordDetail.definition}</p>
                </div>

                {!isAiDrawerOpen && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => setIsAiDrawerOpen(true)}
                      className="text-xs font-medium flex items-center gap-1 cursor-pointer hover:underline"
                      style={{ color: "var(--accent-text)" }}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>展开右侧 AI 语境例句与高频搭配 →</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* 🧬 0ms 离线英语构词法与词缀速记卡 */}
            {morphologyBreakdown.length > 0 && (
              <div
                data-testid="search-morphology-card"
                className="rounded-xl border p-3.5 space-y-2.5 animate-fade-in"
                style={{
                  background: "var(--g-surface-2)",
                  borderColor: "var(--accent-border)",
                }}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span
                    className="inline-flex items-center gap-1.5 text-xs font-bold"
                    style={{ color: "var(--accent-text)" }}
                  >
                    <Dna className="h-3.5 w-3.5" />
                    <span>🧬 构词法与词缀速记卡</span>
                  </span>
                  <span
                    className="text-[10px] font-mono px-2 py-0.5 rounded-full border"
                    style={{
                      background: "var(--accent-soft)",
                      borderColor: "var(--accent-border)",
                      color: "var(--accent-text)",
                    }}
                  >
                    0ms 本地离线拆解
                  </span>
                </div>

                <div className="space-y-2">
                  {morphologyBreakdown.map((item, wIdx) => (
                    <div
                      key={`${item.word}_${wIdx}`}
                      className="flex items-center gap-2 flex-wrap text-xs"
                    >
                      <span
                        className="font-mono font-bold text-[11.5px] px-2 py-0.5 rounded-md border shrink-0"
                        style={{
                          background: "var(--g-surface)",
                          borderColor: "var(--g-hairline)",
                          color: "var(--g-text-1)",
                        }}
                      >
                        {item.word}
                      </span>
                      <span className="text-[11px]" style={{ color: "var(--g-text-3)" }}>
                        =
                      </span>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {item.parts.map((part, pIdx) => {
                          const roleLabel =
                            part.kind === "prefix"
                              ? "前缀"
                              : part.kind === "suffix"
                              ? "后缀"
                              : part.kind === "root"
                              ? "词根"
                              : "组件";
                          const isAffix = part.kind === "prefix" || part.kind === "suffix";
                          return (
                            <React.Fragment key={`${part.text}_${pIdx}`}>
                              {pIdx > 0 && (
                                <span className="text-[11px] font-bold" style={{ color: "var(--g-text-3)" }}>
                                  +
                                </span>
                              )}
                              <span
                                data-morph-kind={part.kind}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px]"
                                style={
                                  isAffix
                                    ? {
                                        background: "var(--accent-soft)",
                                        borderColor: "var(--accent-border)",
                                        color: "var(--accent-text)",
                                      }
                                    : {
                                        background: "var(--g-surface)",
                                        borderColor: "var(--g-hairline)",
                                        color: "var(--g-text-1)",
                                      }
                                }
                              >
                                <span className="text-[9.5px] opacity-75">{roleLabel}</span>
                                <strong className="font-mono">{part.text}</strong>
                                <span
                                  className="text-[10.5px] pl-1 border-l"
                                  style={{
                                    borderColor: isAffix ? "var(--accent-border)" : "var(--g-hairline)",
                                    color: isAffix ? "var(--accent-text)" : "var(--g-text-2)",
                                  }}
                                >
                                  {part.meaning}
                                </span>
                              </span>
                            </React.Fragment>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 多通道引擎对照结果（整合进主词头玻璃卡下半区，聚焦对照） */}
            {result.results.length > 0 && (
              <div
                className={`space-y-3 ${result.wordDetail ? "pt-4 border-t" : ""}`}
                style={result.wordDetail ? { borderColor: "var(--g-hairline)" } : undefined}
              >
                <div className={`flex items-center justify-between px-0.5 text-xs ${isLight ? "text-slate-600" : "text-zinc-300"}`}>
                  <span className="font-semibold flex items-center space-x-1.5">
                    <Layers className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                    <span>多通道引擎对照结果 ({result.results.length})</span>
                  </span>
                  {!result.wordDetail && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        data-testid="search-add-glossary-btn"
                        onClick={() => void handleAddToGlossary()}
                        disabled={isSavingGlossary || !result.results.some(hasUsableTranslation)}
                        className={`px-2.5 py-1 rounded-xl border text-xs font-medium flex items-center gap-1 transition cursor-pointer disabled:opacity-45 ${
                          isAddedToGlossary
                            ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
                            : "hover:bg-[var(--g-surface-3)]"
                        }`}
                        style={
                          !isAddedToGlossary
                            ? {
                                background: "var(--g-surface-2)",
                                borderColor: "var(--g-hairline)",
                                color: "var(--g-text-1)",
                              }
                            : undefined
                        }
                        title={isAddedToGlossary ? "已记入个人术语库" : "将当前词条一键记入个人术语库"}
                      >
                        {isAddedToGlossary ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
                            <span>已记入术语库</span>
                          </>
                        ) : (
                          <>
                            <BookPlus className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                            <span>+ 记入术语库</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        data-testid="search-ask-ai-btn"
                        onClick={handleAskAi}
                        className="px-2.5 py-1 rounded-xl border text-xs font-medium flex items-center gap-1 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                        style={{
                          background: "var(--g-surface-2)",
                          borderColor: "var(--g-hairline)",
                          color: "var(--g-text-1)",
                        }}
                        title="携带当前词条与主释义前往 AI 对话深度追问"
                      >
                        <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                        <span>✨ AI 深度追问</span>
                      </button>
                      <button
                        type="button"
                        data-testid="search-pin-card-btn"
                        onClick={() => void handlePinCard()}
                        className="px-2.5 py-1 rounded-xl border text-xs font-medium flex items-center gap-1 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                        style={{
                          background: "var(--g-surface-2)",
                          borderColor: "var(--g-hairline)",
                          color: "var(--g-text-1)",
                        }}
                        title="将当前词卡与多源译文钉到桌面"
                      >
                        <Pin className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                        <span>贴图此词卡</span>
                      </button>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {result.results.map((res, idx) => (
                    <div
                      key={idx}
                      className={`animate-card-in p-3.5 rounded-xl border space-y-2 transition-all duration-150 hover:-translate-y-0.5 ${
                        isLight ? "text-slate-800" : "text-zinc-100"
                      }`}
                      style={{
                        background: "var(--g-surface-2)",
                        borderColor: "var(--g-hairline)",
                      }}
                    >
                      <div className="flex items-center justify-between text-xs gap-2">
                        <span
                          className="font-semibold px-2 py-0.5 rounded-md border text-[11px] truncate"
                          style={{
                            background: "var(--accent-soft)",
                            borderColor: "var(--accent-border)",
                            color: "var(--accent-text)",
                          }}
                        >
                          {res.engineName}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopy(res.translated, idx)}
                          className="flex items-center space-x-1 px-2 py-1 rounded-md border text-[11px] transition cursor-pointer hover:bg-[var(--g-surface-3)] shrink-0"
                          style={{
                            background: "var(--g-surface)",
                            borderColor: "var(--g-hairline)",
                            color: "var(--g-text-2)",
                          }}
                        >
                          {copiedIndex === idx ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-500" />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>复制</span>
                            </>
                          )}
                        </button>
                      </div>
                      <p className={`text-sm font-medium leading-relaxed ${isLight ? "text-slate-800" : "text-zinc-100"}`}>
                        {res.translated}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 右侧可折叠「AI 语境副驾抽屉」 */}
          {result.wordDetail && isAiDrawerOpen && (
            <aside
              data-testid="search-ai-copilot-drawer"
              className="translator-pane animate-card-in w-full min-[780px]:w-[290px] lg:w-[325px] xl:w-[360px] shrink-0 rounded-2xl p-4 flex flex-col gap-3 min-[780px]:sticky min-[780px]:top-2"
            >
              <div className="flex items-center justify-between gap-2 pb-2 border-b" style={{ borderColor: "var(--g-hairline)" }}>
                <div className="text-xs font-bold tracking-tight flex items-center space-x-1.5" style={{ color: "var(--accent-text)" }}>
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>AI 语境副驾抽屉</span>
                </div>
                {hasActiveLlm && (
                  <button
                    type="button"
                    onClick={() => loadAiContext(result.original, result.wordDetail!.definition, true)}
                    disabled={aiContextLoading}
                    className="flex items-center space-x-1 text-[11px] font-medium px-2.5 py-1 rounded-lg border transition cursor-pointer hover:bg-[var(--g-surface-3)] disabled:opacity-50 shrink-0"
                    style={{
                      background: "var(--g-surface-2)",
                      borderColor: "var(--g-hairline)",
                      color: "var(--g-text-2)",
                    }}
                    title="重新请求大模型生成另一组例句与搭配"
                  >
                    <RotateCw
                      className={`h-3 w-3 ${aiContextLoading ? "animate-spin" : ""}`}
                      style={aiContextLoading ? { color: "var(--accent-text)" } : undefined}
                    />
                    <span>{aiContextLoading ? "AI 生成中..." : "换一批"}</span>
                  </button>
                )}
              </div>

              {/* AI Loading Skeleton */}
              {aiContextLoading && (
                <div
                  className="p-3.5 rounded-xl border space-y-2.5"
                  style={{
                    background: "var(--g-surface-2)",
                    borderColor: "var(--accent-border)",
                  }}
                >
                  <div className="flex items-center space-x-2 text-xs font-medium" style={{ color: "var(--accent-text)" }}>
                    <Sparkles className="h-3.5 w-3.5 animate-spin" />
                    <span>AI 大模型正在提炼专业地道例句与场景搭配...</span>
                  </div>
                  <div className="space-y-2 pt-1">
                    <div className="liquid-shimmer-bar h-3 rounded-md w-4/5" />
                    <div className="liquid-shimmer-bar h-3 rounded-md w-3/5" />
                  </div>
                </div>
              )}

              {/* AI Context Card */}
              {!aiContextLoading && aiContext && (
                <div className="space-y-3">
                  <div className="space-y-2">
                    {aiContext.examples.map((ex, idx) => {
                      const copyKey = `ex_${idx}`;
                      const isCopied = copiedAiKey === copyKey;
                      return (
                        <div
                          key={idx}
                          className="group relative p-3 rounded-xl border transition"
                          style={{
                            background: "var(--g-surface-2)",
                            borderColor: "var(--g-hairline)",
                          }}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="space-y-1 pr-1 flex-1 min-w-0">
                              <p className={`text-[13px] font-medium leading-relaxed font-sans ${isLight ? "text-slate-900" : "text-zinc-100"}`}>
                                {highlightQueryTerm(ex.en, result.original, result.wordDetail?.definition)}
                              </p>
                              <p className={`text-xs leading-relaxed ${isLight ? "text-slate-500" : "text-zinc-400"}`}>
                                {ex.zh}
                              </p>
                            </div>
                            <div className="flex items-center space-x-1 shrink-0 opacity-85 group-hover:opacity-100 transition">
                              <button
                                type="button"
                                onClick={() => speakText(ex.en, { lang: "en-US" })}
                                className="p-1 rounded-md border transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                                style={{
                                  background: "var(--g-surface)",
                                  borderColor: "var(--g-hairline)",
                                  color: "var(--g-text-2)",
                                }}
                                title="朗读英文例句"
                              >
                                <Volume2 className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleCopyAiText(copyKey, `${ex.en}\n${ex.zh}`)}
                                className="p-1 rounded-md border transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                                style={{
                                  background: "var(--g-surface)",
                                  borderColor: "var(--g-hairline)",
                                  color: "var(--g-text-2)",
                                }}
                                title="复制双语例句"
                              >
                                {isCopied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Collocations */}
                  {aiContext.collocations && aiContext.collocations.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className={`text-[11px] font-semibold uppercase tracking-wider flex items-center space-x-1 ${isLight ? "text-slate-500" : "text-zinc-400"}`}>
                        <Tag className="h-3 w-3" />
                        <span>常用搭配 / 场景短语（点击即查）</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {aiContext.collocations.map((col, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => handleSearch(col.phrase)}
                            className="flex items-center space-x-1.5 px-2.5 py-1 rounded-lg border text-xs transition cursor-pointer active:scale-95 hover:bg-[var(--g-surface-3)]"
                            style={{
                              background: "var(--g-surface-2)",
                              borderColor: "var(--g-hairline)",
                              color: "var(--g-text-1)",
                            }}
                            title={`查询短语: ${col.phrase}`}
                          >
                            <span className="font-medium">{col.phrase}</span>
                            <span className={`text-[11px] opacity-75 border-l pl-1.5 ${isLight ? "border-slate-300" : "border-white/15"}`}>
                              {col.trans}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Usage Tip */}
                  {aiContext.usageTip && (
                    <div
                      className={`p-3 rounded-xl border flex items-start space-x-2 text-xs leading-relaxed ${
                        isLight ? "bg-amber-50/70 border-amber-200/80 text-amber-900" : "bg-amber-500/[0.08] border-amber-400/20 text-amber-200"
                      }`}
                    >
                      <Lightbulb className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                      <div className="space-y-0.5 flex-1">
                        <span className="font-semibold text-amber-600 dark:text-amber-400">语境辨析与用法提示：</span>
                        <span>{aiContext.usageTip}</span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Fallback Local Sentences */}
              {!aiContextLoading && !aiContext && result.wordDetail.examples.length > 0 && (
                <div className="space-y-2">
                  {result.wordDetail.examples.map((ex, idx) => (
                    <div
                      key={idx}
                      className="p-3 rounded-xl border text-xs leading-relaxed"
                      style={{
                        background: "var(--g-surface-2)",
                        borderColor: "var(--g-hairline)",
                        color: "var(--g-text-2)",
                      }}
                    >
                      <p className={`font-mono ${isLight ? "text-slate-900" : "text-zinc-200"}`}>{ex}</p>
                    </div>
                  ))}
                </div>
              )}

              {/* Unconfigured LLM Banner Guide */}
              {!aiContextLoading && !aiContext && !hasActiveLlm && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="w-full p-3 rounded-xl border flex items-center justify-between gap-2 text-xs transition cursor-pointer group text-left hover:opacity-95 shadow-xs"
                  style={{
                    background: "var(--accent-soft)",
                    borderColor: "var(--accent-border)",
                    color: "var(--accent-text)",
                  }}
                >
                  <div className="flex items-center space-x-2">
                    <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent-text)" }} />
                    <span className="font-medium leading-relaxed">连接 AI 大模型，即可自动解锁专业地道例句、高频短语搭配与深度语境辨析</span>
                  </div>
                  <div className="flex items-center space-x-1 font-semibold group-hover:translate-x-0.5 transition-transform shrink-0">
                    <span>去配置</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </div>
                </button>
              )}
            </aside>
          )}
        </div>
      )}
    </div>
  );
};
