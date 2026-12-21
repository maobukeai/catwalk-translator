import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Pin,
  PanelRightClose,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
  Trash2,
  X,
  Zap,
  MessageSquare,
  Search,
  Volume2,
  CornerDownLeft,
  Sparkles,
  Code2,
  FileText,
  Globe,
  ZoomIn,
  ZoomOut,
  Star,
  Eye,
  Languages,
  FileDown,
} from "lucide-react";
import {
  cmdClosePin,
  cmdGetPinPayload,
  cmdOpenPin,
  cmdSetPinAlwaysOnTop,
  cmdTranslatePhrasesStyled,
  cmdUniversalTranslate,
  fetchAiDeepTranslationAnalysis,
  cmdGetHistory,
  cmdAddHistory,
  cmdToggleFavorite,
  isTauri,
} from "../../services/tauri";
import { PinBlock, PinPayload, PinEngineOption, LlmConfig, HistoryItem } from "../../services/types";
import { speakText } from "../../services/tts";
import { isTranslationFailure } from "../../services/translationStatus";
import { FAST_TRANSLATION_TIMEOUT_MS, LLM_TRANSLATION_TIMEOUT_MS, withDeadline } from "../../services/progressiveTranslation";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { useAppTheme } from "../../hooks/useAppTheme";
import { useSlidingIndicator } from "../../hooks/useSlidingIndicator";
import { SlidingHighlight } from "../Common/SlidingHighlight";
import { WindowResizeHandles } from "../Common/WindowResizeHandles";
import { PinChatView } from "./PinChatView";

const QUICK_SCENARIOS = [
  { label: "网页快译", icon: Globe, query: "Artificial Intelligence" },
  { label: "CG/设计术语", icon: Sparkles, query: "Ambient Occlusion" },
  { label: "代码报错", icon: Code2, query: "SyntaxError: Unexpected token" },
  { label: "学术润色", icon: FileText, query: "In this paper, we propose" },
];

/**
 * 获取当前全局设置中激活可用的 LLM 配置
 */
function resolveActiveLlm(): LlmConfig | null {
  const settings = useSettingsStore.getState().settings;
  if (settings.llmConfigs && settings.llmConfigs.length > 0) {
    const readyFromPool = settings.llmConfigs.find(
      (c) =>
        c.enabled !== false &&
        c.endpoint &&
        (c.apiKey?.trim() ||
          c.endpoint.includes("localhost") ||
          c.endpoint.includes("127.0.0.1"))
    );
    if (readyFromPool) return readyFromPool;
  }
  if (
    settings.llmConfig?.enabled !== false &&
    settings.llmConfig?.endpoint &&
    (settings.llmConfig.apiKey?.trim() ||
      settings.llmConfig.endpoint.includes("localhost") ||
      settings.llmConfig.endpoint.includes("127.0.0.1"))
  ) {
    return settings.llmConfig;
  }
  return null;
}

/**
 * 贴图窗口根组件：仅在 label = pin_* 的独立置顶小窗中渲染（main.tsx 路由）。
 * - 单例快捷查词悬浮窗（label = pin_quick, hash = #pin=quick）与独立贴图（label = pin_{id}）共用
 * - 智能剪贴板预填：唤起时自动探测剪贴板内容（非空且 ≤300 字符直接秒查，否则自动聚焦输入条）
 * - 极简输入条：Enter 即翻，✕ 清空，支持随时二次修改查询
 * - 快慢双流竞赛呈现：本地词库/极速快译秒出，LLM AI 渐进精翻无缝平滑升级
 * - 📌 钉住与失焦生命周期：未钉住状态失焦或按 Esc 自动隐藏；钉住后置顶常驻；支持克隆为独立贴图保留桌面
 * - 💬 AI 对话模式：支持与大模型流式对话交流、提示词预设与翻译卡片一键引流追问
 */
function cleanEngineName(raw: string): string {
  if (!raw) return "";
  let name = raw.replace(/^🤖\s*/, "").trim();
  if (name === "Preset Dictionary" || name === "Offline Dict") return "预设词典";
  if (name === "Online Fallback") return "在线翻译";
  name = name.replace(/翻译$/, "");
  name = name.replace(/ \(文心版\)/, " (文心)");
  name = name.replace(/ \(OpenAI版\)/, " (OpenAI)");
  name = name.replace(/ \(Claude版\)/, " (Claude)");
  return name;
}

/** 贴图卡片底部多引擎对比滑块行：继承全站 SlidingHighlight 弹性动效 */
function PinEngineSwitcherRow({
  blockIndex,
  engineOptions,
  selectedEngineName,
  sourceTier,
  translated,
  isLight,
  onSelectEngine,
}: {
  blockIndex: number;
  engineOptions: PinEngineOption[];
  selectedEngineName?: string;
  sourceTier?: string;
  translated?: string;
  isLight: boolean;
  onSelectEngine: (idx: number, opt: PinEngineOption) => void;
}) {
  const activeIdx = engineOptions.findIndex(
    (opt) => (selectedEngineName || sourceTier) === opt.engineName || translated === opt.translated
  );
  const slider = useSlidingIndicator<HTMLDivElement>(activeIdx >= 0 ? String(activeIdx) : null, [
    engineOptions.length,
    isLight,
    translated,
  ]);

  return (
    <div
      ref={slider.containerRef}
      className="relative flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 select-none"
      data-testid="multi-engine-scroll-row"
    >
      <SlidingHighlight
        rect={slider.rect}
        isReady={slider.isReady}
        variant="glass"
        radiusClass="rounded-lg"
        testId="pin-engine-slider"
      />
      {engineOptions.map((opt, optIdx) => {
        const isSelected = optIdx === activeIdx;
        return (
          <button
            key={optIdx}
            ref={slider.registerItem(String(optIdx))}
            type="button"
            onClick={() => onSelectEngine(blockIndex, opt)}
            className={`relative z-10 shrink-0 flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[10.5px] transition-colors cursor-pointer select-none active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isSelected
                ? slider.isReady
                  ? isLight
                    ? "border-transparent text-[var(--accent-text)] font-bold"
                    : "border-transparent text-sky-300 font-bold"
                  : isLight
                    ? "bg-indigo-50 border-indigo-300 text-indigo-700 shadow-2xs font-bold"
                    : "bg-indigo-500/20 border-indigo-500/50 text-indigo-200 shadow-2xs font-bold"
                : isLight
                  ? "bg-white/60 hover:bg-white/90 text-slate-600 border-slate-200/70 font-medium"
                  : "bg-white/[0.04] hover:bg-white/[0.08] text-zinc-300 border-white/[0.07] font-medium"
            }`}
            title={`点击切换为主译文\n【${opt.engineName}】：${opt.translated}`}
            data-testid={`engine-option-${optIdx}`}
          >
            <span className="truncate max-w-[140px]">{opt.engineName}</span>
            {isSelected && <Check className="w-3 h-3 text-[var(--accent)] shrink-0" />}
          </button>
        );
      })}
    </div>
  );
}

const PIN_OPACITY_LEVELS = [1, 0.8, 0.6] as const;
const PIN_RACE_LRU_MAX = 50;

function safeTauriFn<T extends (...args: any[]) => any>(getter: () => T): T | null {
  try {
    const fn = getter();
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

export function PinWindowApp() {
  const { isLight } = useAppTheme();
  const [payload, setPayload] = useState<PinPayload | null>(null);
  const [fontScale, setFontScale] = useState(1);
  const [opacityIdx, setOpacityIdx] = useState(0);
  const currentOpacity = PIN_OPACITY_LEVELS[opacityIdx];
  const [starredMap, setStarredMap] = useState<Record<string, { id?: string; isFavorite: boolean }>>({});
  const [copied, setCopied] = useState(false);
  const [copiedBlockIdx, setCopiedBlockIdx] = useState<number | null>(null);
  const [translationOnly, setTranslationOnly] = useState(false);
  const [blockFilter, setBlockFilter] = useState("");
  const [exportedMd, setExportedMd] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [query, setQueryValue] = useState("");
  const [isTranslating, setIsTranslating] = useState(false);
  const [failedQuery, setFailedQuery] = useState<string | null>(null);

  // 双模态切换：'translate' 极速快译 / 'chat' AI 对话
  const [activeTab, setActiveTab] = useState<"translate" | "chat">("translate");
  const [chatContextTerm, setChatContextTerm] = useState<string | null>(null);
  const modeTabSlider = useSlidingIndicator<HTMLDivElement>(!collapsed ? activeTab : null, [collapsed, isLight]);

  // 获取 URL hash 中的 pin id
  const rawId = typeof window !== "undefined"
    ? new URLSearchParams(window.location.hash.replace(/^#/, "")).get("pin") || ""
    : "";
  const isQuick = rawId === "quick" || rawId === "pin_quick";

  const [isPinned, setIsPinned] = useState<boolean>(true);
  const isPinnedRef = useRef<boolean>(true);
  isPinnedRef.current = isPinned;

  const pinIdRef = useRef<string>(rawId);
  const isQuickRef = useRef<boolean>(isQuick);
  isQuickRef.current = isQuick;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const transSeqRef = useRef<number>(0);
  const queryRevisionRef = useRef(0);
  const setQuery = useCallback((value: string) => {
    queryRevisionRef.current += 1;
    setQueryValue(value);
  }, []);
  const wakeTimeRef = useRef<number>(Date.now());
  const historyQueriesRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number>(-1);
  const raceCacheRef = useRef<Map<string, PinBlock>>(new Map());

  // ── 屏幕边缘吸附与收纳状态 ──
  const [dockEdge, setDockEdge] = useState<"left" | "right" | null>(null);
  const dockEdgeRef = useRef<"left" | "right" | null>(null);
  dockEdgeRef.current = dockEdge;

  const [isHoverExpanded, setIsHoverExpanded] = useState<boolean>(false);
  const isHoverExpandedRef = useRef<boolean>(false);
  isHoverExpandedRef.current = isHoverExpanded;

  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragEdgeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedNormalGeometryRef = useRef<{
    width: number;
    height: number;
    y: number;
  }>({
    width: 460,
    height: 520,
    y: 100,
  });

  // 首页同款：词典与 AI 深度解析折叠状态映射 (key: block original, 默认 false 即展开)
  const [collapsedAnalysisMap, setCollapsedAnalysisMap] = useState<Record<string, boolean>>({});

  // 切换指定卡片的主译文至选中引擎
  const handleSwitchEngine = useCallback((blockIdx: number, opt: PinEngineOption) => {
    setPayload((prev) => {
      if (!prev) return prev;
      const newBlocks = [...prev.blocks];
      const target = newBlocks[blockIdx];
      if (!target) return prev;
      newBlocks[blockIdx] = {
        ...target,
        translated: opt.translated,
        sourceTier: opt.engineName,
        selectedEngineName: opt.engineName,
      };
      return {
        ...prev,
        blocks: newBlocks,
      };
    });
  }, []);

  // ── 同步已有生词收藏状态（安全降级，兼容部分 mock 环境） ──
  useEffect(() => {
    const getHistoryFn = safeTauriFn(() => cmdGetHistory);
    if (!payload?.blocks?.length || !getHistoryFn) return;
    let cancelled = false;
    getHistoryFn()
      .then((list) => {
        if (cancelled || !Array.isArray(list)) return;
        const next: Record<string, { id?: string; isFavorite: boolean }> = {};
        for (const item of list) {
          const key = item.original?.trim().toLowerCase();
          if (key) {
            next[key] = { id: item.id, isFavorite: Boolean(item.isFavorite) };
          }
        }
        setStarredMap((prev) => ({ ...prev, ...next }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [payload?.blocks?.length]);

  const handleToggleStarBlock = useCallback(
    async (block: PinBlock) => {
      const orig = (block.original || "").trim();
      if (!orig) return;
      const key = orig.toLowerCase();
      try {
        const getHistoryFn = safeTauriFn(() => cmdGetHistory);
        const toggleFavFn = safeTauriFn(() => cmdToggleFavorite);
        const addHistoryFn = safeTauriFn(() => cmdAddHistory);
        const historyList = getHistoryFn ? await getHistoryFn() : [];
        const existed = Array.isArray(historyList)
          ? historyList.find((item) => item.original?.trim().toLowerCase() === key)
          : undefined;

        if (existed && toggleFavFn) {
          const fav = await toggleFavFn(existed.id);
          setStarredMap((prev) => ({ ...prev, [key]: { id: existed.id, isFavorite: fav } }));
        } else if (starredMap[key]?.id && toggleFavFn) {
          const fav = await toggleFavFn(starredMap[key].id!);
          setStarredMap((prev) => ({ ...prev, [key]: { id: prev[key]?.id, isFavorite: fav } }));
        } else if (addHistoryFn) {
          const newHist: HistoryItem = {
            id: `hist_${crypto.randomUUID()}`,
            original: orig,
            translated: block.translated || orig,
            sourceTier: block.sourceTier || "贴图翻译",
            timestamp: new Date().toLocaleTimeString(),
            isFavorite: true,
          };
          await addHistoryFn(newHist);
          setStarredMap((prev) => ({ ...prev, [key]: { id: newHist.id, isFavorite: true } }));
        }
      } catch (err) {
        console.error("PinWindow toggle favorite failed:", err);
      }
    },
    [starredMap]
  );

  // ── 快慢双流竞赛翻译执行逻辑（带 50 条会话级 LRU 缓存） ──
  const executeRaceTranslation = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const seq = ++transSeqRef.current;

      const curSettings = useSettingsStore.getState().settings;
      const preset = curSettings.defaultPreset || "blender";
      const style = curSettings.translationStyle || "free";
      const cacheKey = JSON.stringify([trimmed, preset, style]);

      const cache = raceCacheRef.current;
      const cachedBlock = cache.get(cacheKey);
      if (cachedBlock) {
        cache.delete(cacheKey);
        cache.set(cacheKey, cachedBlock);
        setIsTranslating(false);
        setFailedQuery(null);
        setPayload((prev) => {
          const prevBlocks = prev?.blocks || [];
          const otherBlocks = prevBlocks.filter((b) => b.original !== trimmed);
          return {
            id: pinIdRef.current || (isQuick ? "quick" : `pin_${Date.now()}`),
            title: "贴图",
            blocks: [...otherBlocks, { ...cachedBlock, original: trimmed }],
            x: prev?.x || 0,
            y: prev?.y || 0,
            width: prev?.width || 460,
            height: prev?.height || 520,
          };
        });
        return;
      }

      let hasFullResult = false;
      setIsTranslating(true);
      setFailedQuery(null);

      // 1. Stage 0: 闪电先锋快通道 (本地术语表 / 离线词库 / 极速在线秒出 100ms 呈现)
      const flash = withDeadline(
        cmdTranslatePhrasesStyled([trimmed], preset, null, style, "auto"),
        FAST_TRANSLATION_TIMEOUT_MS,
      )
        .then(([flashRes]) => {
          if (seq !== transSeqRef.current || hasFullResult) return false;
          if (flashRes && !isTranslationFailure(flashRes.translated, flashRes.sourceTier)) {
            setPayload((prev) => {
              const fastBlock: PinBlock = {
                original: trimmed,
                translated: flashRes.translated,
                sourceTier: flashRes.sourceTier
                  ? `⚡ 极速快译 (${flashRes.sourceTier})`
                  : "⚡ 极速快译",
              };
              const prevBlocks = prev?.blocks || [];
              const otherBlocks = prevBlocks.filter((b) => b.original !== trimmed);
              return {
                id: pinIdRef.current || (isQuick ? "quick" : `pin_${Date.now()}`),
                title: "贴图",
                blocks: [...otherBlocks, fastBlock],
                x: prev?.x || 0,
                y: prev?.y || 0,
                width: prev?.width || 460,
                height: prev?.height || 520,
              };
            });
            return true;
          }
          return false;
        })
        .catch(() => false);

      // 2. Stage 1 & 2: 全引擎多源并发大竞速与大模型 AI 渐进精翻升级
      try {
        const univRes = await withDeadline(
          cmdUniversalTranslate({
            text: trimmed,
            sourceLang: "auto",
            targetLang: "auto",
            preset,
            llmConfig: curSettings.llmConfig,
            llmConfigs: curSettings.llmConfigs,
            presetDicts: curSettings.presetDicts,
            onlineEngines: curSettings.onlineEngines,
            translationTiers: curSettings.translationTiers,
            style,
            baiduAppId: curSettings.baiduAppId,
            baiduSecret: curSettings.baiduSecret,
            baiduLlmApiKey: curSettings.baiduLlmApiKey,
            deeplApiKey: curSettings.deeplApiKey,
            deeplCustomUrl: curSettings.deeplCustomUrl,
            volcengineAccessKey: curSettings.volcengineAccessKey,
            volcengineSecretKey: curSettings.volcengineSecretKey,
            yandexApiKey: curSettings.yandexApiKey,
            yandexFolderId: curSettings.yandexFolderId,
          }),
          LLM_TRANSLATION_TIMEOUT_MS,
        );

        if (seq !== transSeqRef.current) return;

        // 归一化对比键：去除首尾空白、引号与标点符号并转小写，避免 "Hello." 与 "Hello" 被误拆为两个卡片
        const normalizeKey = (s: string) =>
          s
            .trim()
            .replace(/^[\s"“'‘`]+|[\s"”'’`.,!?;:。，！？；：、~]+$/g, "")
            .toLowerCase();

        const translationGroups: Array<{
          original: string;
          translated: string;
          engineNames: string[];
          isMain: boolean;
        }> = [];

        // 首选优质/AI精翻主译文
        const usableEngines = univRes.engines.filter((engine) =>
          engine.translated && !isTranslationFailure(engine.translated, engine.sourceTier),
        );
        if (univRes.mainTranslation && !isTranslationFailure(univRes.mainTranslation)) {
          const mainKey = normalizeKey(univRes.mainTranslation);
          const matchesMain = (engine: (typeof univRes.engines)[number]) =>
            engine.translated && normalizeKey(engine.translated) === mainKey;
          const matchedEngine = usableEngines.find(matchesMain);
          // The universal fallback can copy a failed engine's original-text echo into mainTranslation.
          if (matchedEngine || !univRes.engines.some(matchesMain)) {
            const initialName = matchedEngine
              ? cleanEngineName(matchedEngine.engineName || matchedEngine.sourceTier)
              : "";
            translationGroups.push({
              original: trimmed,
              translated: univRes.mainTranslation,
              engineNames: initialName ? [initialName] : [],
              isMain: true,
            });
          }
        }

        // 附加其他有效引擎结果（排重合并同源，严格过滤异常报错）
        for (const eng of usableEngines) {
          const engCleanText = eng.translated.trim();
          const engKey = normalizeKey(engCleanText);
          const engName = cleanEngineName(eng.engineName || eng.sourceTier);

          const existingGroup = translationGroups.find(
            (g) => normalizeKey(g.translated) === engKey
          );

          if (existingGroup) {
            if (engName && !existingGroup.engineNames.includes(engName)) {
              existingGroup.engineNames.push(engName);
            }
          } else {
            translationGroups.push({
              original: trimmed,
              translated: eng.translated,
              engineNames: engName ? [engName] : [],
              isMain: false,
            });
          }
        }

        if (translationGroups.length > 0) {
          const primaryGroup = translationGroups[0];
          const altGroups = translationGroups.slice(1);

          let sourceTier = "";
          if (primaryGroup.engineNames.length === 0) {
            sourceTier = primaryGroup.isMain ? "综合精翻" : "在线翻译";
          } else if (primaryGroup.engineNames.length === 1) {
            sourceTier = primaryGroup.engineNames[0];
          } else {
            sourceTier = `${primaryGroup.engineNames.join(" · ")} (${primaryGroup.engineNames.length}源一致)`;
          }

          const alternatives: string[] = altGroups.map(
            (g) => `${g.translated} (${g.engineNames.join(" / ") || "候选"})`
          );

          // 构建精简多引擎对比选项（严格排重，支持点击切换主译文）
          const engineOptions: PinEngineOption[] = translationGroups.map((g) => ({
            engineName: g.engineNames.join(" / ") || (g.isMain ? "综合精翻" : "候选参考"),
            translated: g.translated,
            sourceTier: g.engineNames.join(" · ") || (g.isMain ? "综合精翻" : "候选参考"),
          }));

          const primaryEngineTitle =
            primaryGroup.engineNames.join(" / ") || (primaryGroup.isMain ? "综合精翻" : "在线翻译");

          const newBlock: PinBlock = {
            original: trimmed,
            translated: primaryGroup.translated,
            sourceTier,
            wordDetail: univRes.wordDetail || undefined,
            engineOptions: engineOptions.length > 0 ? engineOptions : undefined,
            selectedEngineName: primaryEngineTitle,
            alternatives: alternatives.length > 0 ? alternatives : undefined,
          };

          hasFullResult = true;
          if (cache.has(cacheKey)) cache.delete(cacheKey);
          cache.set(cacheKey, newBlock);
          if (cache.size > PIN_RACE_LRU_MAX) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey !== undefined) cache.delete(oldestKey);
          }
          setPayload((prev) => {
            const prevBlocks = prev?.blocks || [];
            const otherBlocks = prevBlocks.filter((b) => b.original !== trimmed);
            return {
              id: pinIdRef.current || (isQuick ? "quick" : `pin_${Date.now()}`),
              title: "贴图",
              blocks: [...otherBlocks, newBlock],
              x: prev?.x || 0,
              y: prev?.y || 0,
              width: prev?.width || 460,
              height: prev?.height || 520,
            };
          });
          // 首页同款：异步请求 AI 重点词汇拆解与地道例句，平滑注入卡片
          const activeLlm = resolveActiveLlm();
          const fetchDeepAnalysisFn = safeTauriFn(() => fetchAiDeepTranslationAnalysis);
          if (activeLlm && fetchDeepAnalysisFn) {
            fetchDeepAnalysisFn(trimmed, primaryGroup.translated, "auto", "auto", activeLlm, false)
              .then((analysis) => {
                if (analysis && ((analysis.vocabulary && analysis.vocabulary.length > 0) || (analysis.examples && analysis.examples.length > 0))) {
                  if (seq !== transSeqRef.current) return;
                  const existingCached = raceCacheRef.current.get(cacheKey);
                  if (existingCached) {
                    raceCacheRef.current.set(cacheKey, { ...existingCached, deepAnalysis: analysis });
                  }
                  setPayload((curr) => {
                    if (!curr) return curr;
                    const updatedBlocks = curr.blocks.map((blk) =>
                      blk.original === trimmed ? { ...blk, deepAnalysis: analysis } : blk
                    );
                    return { ...curr, blocks: updatedBlocks };
                  });
                }
              })
              .catch((err) => console.warn("[PinWindow] fetchAiDeepTranslationAnalysis fallback:", err));
          }
        }
      } catch (err) {
        if (seq === transSeqRef.current) console.warn("Race translation error:", err);
      } finally {
        if (seq === transSeqRef.current) {
          const succeeded = hasFullResult || await flash;
          if (seq === transSeqRef.current) {
            setIsTranslating(false);
            if (!succeeded) setFailedQuery(trimmed);
          }
        }
      }
    },
    [isQuick]
  );

  // ── 智能探测剪贴板内容 ──
  const probeClipboard = useCallback(async () => {
    wakeTimeRef.current = Date.now();
    const revision = ++queryRevisionRef.current;
    const focusInput = (select = false) => {
      const focusRevision = queryRevisionRef.current;
      setTimeout(() => {
        if (focusRevision !== queryRevisionRef.current) return;
        inputRef.current?.focus();
        if (select) inputRef.current?.select();
      }, 50);
    };
    if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
      focusInput();
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (revision !== queryRevisionRef.current) return;
      const trimmed = text ? text.trim() : "";
      if (trimmed && trimmed.length <= 300) {
        setQuery(trimmed);
        void executeRaceTranslation(trimmed);
        focusInput(true);
      } else {
        focusInput();
      }
    } catch {
      if (revision === queryRevisionRef.current) focusInput();
    }
  }, [executeRaceTranslation, setQuery]);

  // ── 挂载初始化与事件监听 ──
  useEffect(() => {
    const id = new URLSearchParams(
      typeof window !== "undefined" ? window.location.hash.replace(/^#/, "") : ""
    ).get("pin");

    if (!id) {
      if (isQuick) {
        setPayload({
          id: "quick",
          title: "贴图",
          blocks: [],
          x: 0,
          y: 0,
          width: 460,
          height: 520,
        });
        void probeClipboard();
      }
      return;
    }

    pinIdRef.current = id;
    let disposed = false;
    let receivedUpdate = false;
    const initialQueryRevision = queryRevisionRef.current;
    const initialTranslation = transSeqRef.current;

    // 先恢复窗口内容与翻译设置，再用剪贴板启动一次查询。
    Promise.all([
      cmdGetPinPayload(id).catch(() => null),
      useSettingsStore.getState().fetchSettings(),
    ]).then(([p]) => {
      if (disposed || receivedUpdate || initialTranslation !== transSeqRef.current) return;
      const canSeedInput = initialQueryRevision === queryRevisionRef.current;
      if (p) {
        setPayload(p);
        if (canSeedInput && isQuick && p.title && p.title !== "翻译结果" && p.title !== "贴图") setQuery(p.title);
      } else if (isQuick) {
        setPayload({ id: "quick", title: "贴图", blocks: [], x: 0, y: 0, width: 460, height: 520 });
      }
      // 截图贴图/已有块内容打开时不覆盖原图翻译内容，仅空 quick 查词窗探测剪贴板
      const hasPinnedBlocks = !!(p && p.blocks && p.blocks.length > 0);
      if (canSeedInput && isQuick && !hasPinnedBlocks) void probeClipboard();
    }).catch(console.warn);

    // 监听 Tauri 事件：贴图内容更新、快捷查词再次唤醒、全局设置热变更
    let unlistenUpdated: (() => void) | null = null;
    let unlistenTriggered: (() => void) | null = null;
    let unlistenSettings: (() => void) | null = null;

    if (isTauri()) {
      import("@tauri-apps/api/event").then(({ listen }) => {
        listen<PinPayload>("pin-updated", (event) => {
          if (!disposed && event.payload && (event.payload.id === pinIdRef.current || isQuickRef.current)) {
            receivedUpdate = true;
            queryRevisionRef.current += 1;
            transSeqRef.current += 1;
            setIsTranslating(false);
            setFailedQuery(null);
            setPayload(event.payload);
            if (event.payload.title && event.payload.title !== "翻译结果") {
              setQuery(event.payload.title);
            }
            setCollapsed(false);
          }
        }).then((u) => {
          if (disposed) u();
          else unlistenUpdated = u;
        });

        listen("quick-window-triggered", async () => {
          if (!disposed && isQuickRef.current) {
            const revision = ++queryRevisionRef.current;
            wakeTimeRef.current = Date.now();
            setCollapsed(false);
            setDockEdge(null);
            dockEdgeRef.current = null;
            setIsHoverExpanded(false);
            isHoverExpandedRef.current = false;
            await useSettingsStore.getState().fetchSettings();
            if (!disposed && revision === queryRevisionRef.current) void probeClipboard();
          }
        }).then((u) => {
          if (disposed) u();
          else unlistenTriggered = u;
        });

        listen("settings-updated", () => {
          if (!disposed) {
            void useSettingsStore.getState().fetchSettings();
          }
        }).then((u) => {
          if (disposed) u();
          else unlistenSettings = u;
        });
      });
    }

    return () => {
      disposed = true;
      queryRevisionRef.current += 1;
      transSeqRef.current++;
      if (unlistenUpdated) unlistenUpdated();
      if (unlistenTriggered) unlistenTriggered();
      if (unlistenSettings) unlistenSettings();
    };
  }, [isQuick, probeClipboard, setQuery]);

  // ── 模式与内容自适应窗口大小（翻译与对话模式窗口尺寸统一保持一致，均以对话窗口尺寸 460x520 起步，切换模式绝不缩放跳变） ──
  useEffect(() => {
    if (!isTauri() || typeof window === "undefined") return;
    if (dockEdgeRef.current && !isHoverExpandedRef.current) return;

    if (collapsed) {
      import("@tauri-apps/api/window").then(({ getCurrentWindow, LogicalSize }) => {
        getCurrentWindow().setSize(new LogicalSize(window.innerWidth, 38)).catch(() => undefined);
      });
      return;
    }

    // 翻译模式与对话模式统一采用对话窗口标准尺寸（宽至少 460，高至少 520）
    // 用户手动拉伸放大后，完全尊重并保留更大尺寸，两模式切换时绝不发生缩放跳变
    import("@tauri-apps/api/window").then(({ getCurrentWindow, LogicalSize }) => {
      const targetW = Math.max(window.innerWidth, 460);
      const targetH = Math.max(window.innerHeight, 520);
      if (window.innerWidth < 460 || window.innerHeight < 520) {
        getCurrentWindow().setSize(new LogicalSize(targetW, targetH)).catch(() => undefined);
      }
    });
  }, [collapsed, activeTab]);

  // ── 窗口关闭 / 隐藏处理 ──
  const handleClose = useCallback(async () => {
    const id = pinIdRef.current || payload?.id || "";
    queryRevisionRef.current += 1;
    transSeqRef.current += 1;
    setIsTranslating(false);
    if (isQuick) {
      if (isTauri()) {
        import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
          getCurrentWindow().hide().catch(() => undefined)
        );
      }
      return;
    }
    if (id) await cmdClosePin(id).catch(() => undefined);
    if (isTauri()) {
      import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
        getCurrentWindow().close().catch(() => undefined)
      );
    }
  }, [payload, isQuick]);

  // ── 📌 钉住状态切换 ──
  const togglePin = useCallback(async () => {
    const nextPinned = !isPinned;
    setIsPinned(nextPinned);
    isPinnedRef.current = nextPinned;

    if (isTauri()) {
      import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
        getCurrentWindow().setAlwaysOnTop(nextPinned).catch(() => undefined);
      });
      const label = isQuick
        ? "pin_quick"
        : pinIdRef.current.startsWith("pin_")
        ? pinIdRef.current
        : `pin_${pinIdRef.current}`;
      cmdSetPinAlwaysOnTop(label, nextPinned).catch(() => undefined);
    }
  }, [isPinned, isQuick]);

  // ── 失焦生命周期：未钉住状态下失焦自动隐藏 ──
  useEffect(() => {
    const handleBlur = () => {
      // 避免窗口刚被唤醒/创建时的瞬时焦点微弱抖动导致误关
      if (Date.now() - wakeTimeRef.current < 350) return;
      if (isQuickRef.current && !isPinnedRef.current) {
        void handleClose();
      }
    };
    window.addEventListener("blur", handleBlur);
    return () => window.removeEventListener("blur", handleBlur);
  }, [handleClose]);

  // ── Esc 快捷关闭 ──
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        void handleClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleClose]);

  // ── 导出当前贴图词条为 Markdown 对照表 ──
  const handleExportMarkdown = useCallback(async () => {
    const blocks = payload?.blocks || [];
    if (blocks.length === 0) return;
    const kw = blockFilter.trim().toLowerCase();
    const targetBlocks = kw
      ? blocks.filter(
          (b) =>
            (b.original || "").toLowerCase().includes(kw) ||
            (b.translated || "").toLowerCase().includes(kw) ||
            (b.sourceTier || "").toLowerCase().includes(kw) ||
            (b.wordDetail?.definition || "").toLowerCase().includes(kw)
        )
      : blocks;
    const list = targetBlocks.length > 0 ? targetBlocks : blocks;
    const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br/>").trim();
    const lines = [
      "| 原文 | 译文 | 来源 |",
      "| --- | --- | --- |",
      ...list.map(
        (b) =>
          `| ${esc(b.original || "-")} | ${esc(b.translated || b.original || "-")} | ${esc(b.sourceTier || "贴图翻译")} |`
      ),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setExportedMd(true);
      setTimeout(() => setExportedMd(false), 1800);
    } catch {
      setExportedMd(false);
    }
  }, [payload, blockFilter]);

  // ── 复制全部译文 ──
  const handleCopyAll = useCallback(async () => {
    if (!payload || payload.blocks.length === 0) return;
    const all = payload.blocks
      .map((b) => b.translated || b.original)
      .filter(Boolean)
      .join("\n");
    if (!all) return;
    try {
      await navigator.clipboard.writeText(all);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { setCopied(false); }
  }, [payload]);

  // ── 逐条复制 ──
  const handleCopyBlock = useCallback(async (text: string, index: number) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedBlockIdx(index);
      setTimeout(() => setCopiedBlockIdx((curr) => (curr === index ? null : curr)), 1500);
    } catch { setCopiedBlockIdx(null); }
  }, []);

  // ── 滚轮调整字号（需配合 Ctrl 键，避免劫持并阻断译文/对话文本正常上下滚动） ──
  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    const step = e.deltaY < 0 ? 0.1 : -0.1;
    setFontScale((s) =>
      Math.min(1.6, Math.max(0.7, Math.round((s + step) * 10) / 10))
    );
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onNativeWheel = (ev: WheelEvent) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      const step = ev.deltaY < 0 ? 0.1 : -0.1;
      setFontScale((s) =>
        Math.min(1.6, Math.max(0.7, Math.round((s + step) * 10) / 10))
      );
    };
    el.addEventListener("wheel", onNativeWheel, { passive: false });
    return () => el.removeEventListener("wheel", onNativeWheel);
  }, []);

  // ── 翻译会话滚动到底部与清空 ──
  useEffect(() => {
    if (activeTab === "translate" && typeof messagesEndRef.current?.scrollIntoView === "function") {
      messagesEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [payload?.blocks.length, isTranslating, activeTab]);

  const handleClearTranslateHistory = useCallback(() => {
    ++transSeqRef.current;
    setIsTranslating(false);
    setFailedQuery(null);
    setBlockFilter("");
    setPayload((p) => (p ? { ...p, blocks: [] } : null));
    setQuery("");
    inputRef.current?.focus();
  }, [setQuery]);

  // ── 靠边收起为边缘小胶囊 ──
  const shrinkToCapsule = useCallback(async (edgeParam?: "left" | "right") => {
    const targetEdge = edgeParam || dockEdgeRef.current || "right";
    setDockEdge(targetEdge);
    dockEdgeRef.current = targetEdge;
    setIsHoverExpanded(false);
    isHoverExpandedRef.current = false;

    if (!isTauri()) return;

    try {
      const { getCurrentWindow, PhysicalPosition, PhysicalSize, currentMonitor } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const monitor = await currentMonitor();
      if (!monitor) return;

      const scale = monitor.scaleFactor || 1.0;
      const currentPos = await win.outerPosition();
      const currentSize = await win.innerSize();

      // 记录正常模式时的视口尺寸
      if (currentSize.width > 100 * scale) {
        savedNormalGeometryRef.current = {
          width: Math.round(currentSize.width / scale),
          height: Math.round(currentSize.height / scale),
          y: Math.round(currentPos.y / scale),
        };
      }

      const monLeft = monitor.position.x;
      const monTop = monitor.position.y;
      const monRight = monitor.position.x + monitor.size.width;
      const monBottom = monitor.position.y + monitor.size.height;

      const capsulePhysW = Math.round(38 * scale);
      const capsulePhysH = Math.round(108 * scale);

      const targetX = targetEdge === "left" ? monLeft : monRight - capsulePhysW;
      const targetY = Math.max(monTop + 20, Math.min(monBottom - capsulePhysH - 60, currentPos.y));

      await win.setSize(new PhysicalSize(capsulePhysW, capsulePhysH));
      await win.setPosition(new PhysicalPosition(targetX, targetY));
    } catch (e) {
      console.error("shrinkToCapsule error:", e);
    }
  }, []);

  // ── 智能就近靠边 ──
  const handleDockToEdge = useCallback(async (edgeOverride?: "left" | "right") => {
    if (!isTauri()) {
      const target = edgeOverride || (dockEdgeRef.current === "left" ? "right" : "right");
      setDockEdge(target);
      dockEdgeRef.current = target;
      setIsHoverExpanded(false);
      isHoverExpandedRef.current = false;
      return;
    }

    try {
      const { getCurrentWindow, currentMonitor } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const monitor = await currentMonitor();
      if (!monitor) {
        void shrinkToCapsule(edgeOverride || "right");
        return;
      }

      let chosenEdge: "left" | "right" = edgeOverride || "right";
      if (!edgeOverride) {
        const currentPos = await win.outerPosition();
        const currentSize = await win.outerSize();
        const winCenterX = currentPos.x + currentSize.width / 2;
        const monCenterX = monitor.position.x + monitor.size.width / 2;
        chosenEdge = winCenterX < monCenterX ? "left" : "right";
      }

      void shrinkToCapsule(chosenEdge);
    } catch {
      void shrinkToCapsule("right");
    }
  }, [shrinkToCapsule]);

  // ── 鼠标悬停展开 ──
  const handleHoverExpand = useCallback(async () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setIsHoverExpanded(true);
    isHoverExpandedRef.current = true;

    if (!isTauri()) return;

    try {
      const { getCurrentWindow, PhysicalPosition, PhysicalSize, currentMonitor } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const monitor = await currentMonitor();
      if (!monitor) return;

      const scale = monitor.scaleFactor || 1.0;
      const currentPos = await win.outerPosition();
      const normW = Math.max(460, savedNormalGeometryRef.current.width);
      const normH = Math.max(520, savedNormalGeometryRef.current.height);
      const expandPhysW = Math.round(normW * scale);
      const expandPhysH = Math.round(normH * scale);

      const monLeft = monitor.position.x;
      const monTop = monitor.position.y;
      const monRight = monitor.position.x + monitor.size.width;
      const monBottom = monitor.position.y + monitor.size.height;

      const edge = dockEdgeRef.current || "right";
      const targetX = edge === "left" ? monLeft : monRight - expandPhysW;
      const targetY = Math.max(monTop + 10, Math.min(monBottom - expandPhysH - 40, currentPos.y));

      await win.setSize(new PhysicalSize(expandPhysW, expandPhysH));
      await win.setPosition(new PhysicalPosition(targetX, targetY));
    } catch (e) {
      console.error("handleHoverExpand error:", e);
    }
  }, []);

  // ── 解除靠边吸附 ──
  const handleUndock = useCallback(async () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    const prevEdge = dockEdgeRef.current;
    setDockEdge(null);
    dockEdgeRef.current = null;
    setIsHoverExpanded(false);
    isHoverExpandedRef.current = false;

    if (!isTauri()) return;

    try {
      const { getCurrentWindow, PhysicalPosition, PhysicalSize, currentMonitor } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const monitor = await currentMonitor();
      if (!monitor) return;

      const scale = monitor.scaleFactor || 1.0;
      const currentPos = await win.outerPosition();
      const normW = Math.max(460, savedNormalGeometryRef.current.width);
      const normH = Math.max(520, savedNormalGeometryRef.current.height);
      const physW = Math.round(normW * scale);
      const physH = Math.round(normH * scale);

      const monLeft = monitor.position.x;
      const monRight = monitor.position.x + monitor.size.width;

      const targetX = prevEdge === "left"
        ? monLeft + Math.round(48 * scale)
        : monRight - physW - Math.round(48 * scale);

      await win.setSize(new PhysicalSize(physW, physH));
      await win.setPosition(new PhysicalPosition(targetX, currentPos.y));
    } catch (e) {
      console.error("handleUndock error:", e);
    }
  }, []);

  // ── 监听窗口移动，检测拖拽贴近边缘吸附与拖离边框解除吸附 ──
  useEffect(() => {
    if (!isTauri()) return;
    let unlistenMove: (() => void) | null = null;
    let disposed = false;

    import("@tauri-apps/api/window").then(({ getCurrentWindow, currentMonitor }) => {
      if (disposed) return;
      const win = getCurrentWindow();
      win.onMoved(() => {
        if (dragEdgeTimeoutRef.current) clearTimeout(dragEdgeTimeoutRef.current);
        dragEdgeTimeoutRef.current = setTimeout(async () => {
          try {
            const monitor = await currentMonitor();
            if (!monitor) return;
            const currentPos = await win.outerPosition();
            const currentSize = await win.outerSize();
            const scale = monitor.scaleFactor || 1.0;
            const threshold = Math.max(45 * scale, 50);

            const monLeft = monitor.position.x;
            const monRight = monitor.position.x + monitor.size.width;

            const distLeft = currentPos.x - monLeft;
            const distRight = monRight - (currentPos.x + currentSize.width);

            if (dockEdgeRef.current === null) {
              if (distLeft <= threshold && distLeft >= -100) {
                void handleDockToEdge("left");
              } else if (distRight <= threshold && distRight >= -100) {
                void handleDockToEdge("right");
              }
            } else if (isHoverExpandedRef.current) {
              if (
                (dockEdgeRef.current === "left" && distLeft > 60 * scale) ||
                (dockEdgeRef.current === "right" && distRight > 60 * scale)
              ) {
                setDockEdge(null);
                dockEdgeRef.current = null;
                setIsHoverExpanded(false);
                isHoverExpandedRef.current = false;
              }
            }
          } catch (err) {
            console.error("[PinWindow] onMoved edge snap error:", err);
          }
        }, 100);
      }).then((u) => {
        if (disposed) u();
        else unlistenMove = u;
      });
    });

    return () => {
      disposed = true;
      if (dragEdgeTimeoutRef.current) clearTimeout(dragEdgeTimeoutRef.current);
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      if (unlistenMove) unlistenMove();
    };
  }, [handleDockToEdge]);

  // ── 监听全局快捷键切换事件：打开状态下吸附到侧边，侧边收纳态下弹出至光标位置 ──
  useEffect(() => {
    if (!isTauri() || !isQuick) return;
    let unlistenHotkeyToggle: (() => void) | null = null;
    let disposed = false;

    import("@tauri-apps/api/event").then(({ listen }) => {
      if (disposed) return;
      listen("quick-window-hotkey-toggle", async () => {
        wakeTimeRef.current = Date.now();
        // 1. 若当前处于侧边微型胶囊收纳态（没打开全部内容）：按快捷键触发“弹出”为正常完整窗口
        if (dockEdgeRef.current !== null && !isHoverExpandedRef.current) {
          setDockEdge(null);
          dockEdgeRef.current = null;
          setIsHoverExpanded(false);
          isHoverExpandedRef.current = false;
          try {
            const { cmdRepositionPinToCursor } = await import("../../services/tauri");
            await cmdRepositionPinToCursor("pin_quick");
          } catch (e) {
            console.error("cmdRepositionPinToCursor error:", e);
          }
          setTimeout(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
          }, 80);
          return;
        }

        // 2. 若当前处于正常打开状态（浮动窗或悬停展开态）：快捷键默认吸附到就近侧边并收缩为小胶囊
        void handleDockToEdge();
      }).then((u) => {
        if (disposed) u();
        else unlistenHotkeyToggle = u;
      });
    });

    return () => {
      disposed = true;
      if (unlistenHotkeyToggle) unlistenHotkeyToggle();
    };
  }, [isQuick, handleDockToEdge]);

  if (!payload && !isQuick) {
    return (
      <div className="flex h-screen w-screen items-center justify-center text-[11px] text-zinc-500">
        加载贴图内容…
      </div>
    );
  }

  const currentPayload = payload || {
    id: "quick",
    title: "快捷查词",
    blocks: [],
    x: 0,
    y: 0,
    width: 460,
    height: 520,
  };

  // ── 若处于靠边收纳态且未悬停展开：渲染方案 1 Vision 液态棱镜微胶囊拉手（预留透明安全区防阴影裁切） ──
  if (dockEdge && !isHoverExpanded) {
    return (
      <div
        className={`flex h-screen w-screen bg-transparent items-center select-none overflow-hidden ${
          dockEdge === "left" ? "justify-start py-2 pr-2" : "justify-end py-2 pl-2"
        }`}
      >
        <div
          className={`pin-dock-capsule ${
            dockEdge === "left"
              ? "pin-dock-capsule-left rounded-r-[16px] border-l-0"
              : "pin-dock-capsule-right rounded-l-[16px] border-r-0"
          } flex h-[92px] w-[30px] hover:w-[34px] cursor-pointer flex-col items-center justify-between py-2.5 px-1 bg-clip-padding ${
            isLight ? "text-slate-700" : "text-zinc-200"
          }`}
          onMouseEnter={() => void handleHoverExpand()}
          onClick={() => void handleHoverExpand()}
          title="猫步悬浮查词 · 鼠标移入自动滑出展开"
          data-testid="dock-handle-capsule"
        >
          {/* 顶部：精绘矢量猫爪 SVG（保留 sr-only 兼容无障碍与既有单测） */}
          <div className="flex items-center justify-center">
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={isLight ? "text-slate-700" : "text-zinc-200"}
              aria-hidden="true"
              data-testid="pin-dock-paw-icon"
            >
              <circle cx="11" cy="4" r="1.5" fill="currentColor" stroke="none" />
              <circle cx="18" cy="8" r="1.5" fill="currentColor" stroke="none" />
              <circle cx="20" cy="14" r="1.5" fill="currentColor" stroke="none" />
              <circle cx="5" cy="9" r="1.5" fill="currentColor" stroke="none" />
              <path
                d="M9 11a4.5 4.5 0 0 1 6.5 1.8c.9 1.7 1.3 4.2-.6 5.5-1.5 1-3-.2-4.6-.2s-3.1 1.2-4.4.1c-1.5-1.2-.5-4.1.8-5.5A4.5 4.5 0 0 1 9 11Z"
                fill="currentColor"
                fillOpacity="0.16"
              />
            </svg>
            <span className="sr-only">🐱</span>
          </div>

          {/* 中部：竖向呼吸微光灯柱（翻译态蓝光 / 对话态紫光） */}
          <span
            data-testid="pin-dock-light-bar"
            className={`pin-dock-breathe-bar w-[3px] h-[18px] rounded-full ${
              activeTab === "chat"
                ? "bg-gradient-to-b from-violet-400 to-indigo-500 shadow-[0_0_8px_rgba(139,92,246,0.75)]"
                : "bg-gradient-to-b from-sky-400 to-[var(--accent)] shadow-[0_0_8px_rgba(0,113,227,0.65)]"
            }`}
          />

          {/* 底部：细线矢量 Chevron 展开指示 */}
          <div className="flex items-center justify-center text-[var(--accent-text)]">
            {dockEdge === "left" ? (
              <ChevronRight className="w-3 h-3" strokeWidth={2.4} />
            ) : (
              <ChevronLeft className="w-3 h-3" strokeWidth={2.4} />
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      style={{ opacity: currentOpacity }}
      className={`pin-vision-shell relative flex h-full min-h-screen w-full flex-col overflow-hidden transition-[colors,opacity] duration-200 bg-clip-padding ${
        collapsed ? "rounded-full" : "rounded-[22px] min-h-[480px]"
      } ${isLight ? "text-slate-800" : "text-zinc-100"}`}
      onWheel={handleWheel}
      onMouseEnter={() => {
        if (leaveTimerRef.current) {
          clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = null;
        }
      }}
      onMouseLeave={() => {
        if (dockEdgeRef.current && !isPinnedRef.current) {
          if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = setTimeout(() => {
            void shrinkToCapsule();
          }, 350);
        }
      }}
    >
      {/* 无边框贴图浮窗 8 向缩放热区 */}
      <WindowResizeHandles enabled={!collapsed && !dockEdge} />

      {/* 标题栏：拖拽区 + Vision 状态指示 + 控制按钮 */}
      <div
        className={`pin-vision-header flex shrink-0 items-center justify-between gap-1.5 px-2.5 py-2 cursor-move select-none transition-colors ${
          isLight ? "text-slate-700" : "text-zinc-300"
        }`}
        data-tauri-drag-region
      >
        <div className="flex min-w-0 items-center gap-1.5" data-tauri-drag-region>
          {/* 📌 钉住按钮：保留单钉矢量图标与无障碍字符，消除鼠标点击双焦点蓝框 */}
          <button
            type="button"
            onClick={togglePin}
            className={`h-6 w-6 shrink-0 rounded-lg transition-all duration-200 flex items-center justify-center cursor-pointer select-none active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isPinned
                ? "bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] shadow-2xs"
                : isLight
                  ? "text-slate-400 hover:text-slate-700 hover:bg-slate-200/50"
                  : "text-zinc-500 hover:text-zinc-200 hover:bg-white/10"
            }`}
            title={isPinned ? "📌 已钉在桌面（常驻不失焦）" : "📌 点击钉在桌面（当前失焦自动关闭）"}
            data-testid="pin-toggle"
          >
            <Pin className={`w-3.5 h-3.5 transition-transform duration-200 ${isPinned ? "rotate-45 fill-current opacity-90" : ""}`} />
            <span className="sr-only">📌</span>
          </button>

          {/* 标题文本 */}
          <span
            className={`text-xs font-bold tracking-tight select-none whitespace-nowrap ${
              isLight ? "text-slate-800" : "text-zinc-100"
            } ${collapsed ? "truncate" : "shrink-0"}`}
            data-tauri-drag-region
            title="猫步翻译 · 桌面贴图"
          >
            {collapsed
              ? `贴图 · ${currentPayload.blocks.length} 段`
              : "贴图"}
          </span>
          {collapsed && (
            <span
              className={`truncate text-[10px] ${isLight ? "text-slate-500" : "text-zinc-400"}`}
              data-tauri-drag-region
            >
              {currentPayload.blocks[0]?.translated || currentPayload.blocks[0]?.original || ""}
            </span>
          )}

          {/* 双模态 Tabs 切换器：Vision 胶囊滑动轨道 */}
          {!collapsed && (
            <div
              ref={modeTabSlider.containerRef}
              className={`relative inline-flex shrink-0 whitespace-nowrap items-center h-6 rounded-full p-0.5 text-[10px] transition-colors ml-0.5 border ${
                isLight
                  ? "bg-slate-200/65 border-white/80 shadow-inner"
                  : "bg-white/[0.06] border-white/10"
              }`}
            >
              <SlidingHighlight
                rect={modeTabSlider.rect}
                isReady={modeTabSlider.isReady}
                variant="solid"
                radiusClass="rounded-full"
                testId="pin-mode-tab-slider"
              />
              <button
                ref={modeTabSlider.registerItem("translate")}
                type="button"
                onClick={() => setActiveTab("translate")}
                className={`relative z-10 h-5 px-2 shrink-0 whitespace-nowrap rounded-full font-medium transition-colors duration-200 cursor-pointer flex items-center gap-1 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] select-none ${
                  activeTab === "translate"
                    ? modeTabSlider.isReady
                      ? "text-white font-bold"
                      : "bg-[var(--accent)] text-white shadow-xs font-bold"
                    : isLight
                      ? "text-slate-600 hover:text-slate-900"
                      : "text-zinc-400 hover:text-zinc-200"
                }`}
                title="极速快译与词库双流查词"
                data-testid="tab-translate"
              >
                <Zap className={`w-3 h-3 shrink-0 ${activeTab === "translate" ? "text-amber-300 fill-amber-300" : "opacity-60"}`} />
                <span>翻译</span>
              </button>
              <button
                ref={modeTabSlider.registerItem("chat")}
                type="button"
                onClick={() => setActiveTab("chat")}
                className={`relative z-10 h-5 px-2 shrink-0 whitespace-nowrap rounded-full font-medium transition-colors duration-200 cursor-pointer flex items-center gap-1 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] select-none ${
                  activeTab === "chat"
                    ? modeTabSlider.isReady
                      ? "text-white font-bold"
                      : "bg-[var(--accent)] text-white shadow-xs font-bold"
                    : isLight
                      ? "text-slate-600 hover:text-slate-900"
                      : "text-zinc-400 hover:text-zinc-200"
                }`}
                title="LLM 大模型智能对话与深度追问"
                data-testid="tab-chat"
              >
                <MessageSquare className={`w-3 h-3 shrink-0 ${activeTab === "chat" ? "text-white fill-white/20" : "opacity-60"}`} />
                <span>对话</span>
              </button>
            </div>
          )}
        </div>

        {/* 右侧微晶统一操作工具组 */}
        <div className="flex shrink-0 items-center gap-0.5">
          {/* 透明度循环切换按钮（100% → 80% → 60% → 100%） */}
          <button
            type="button"
            onClick={() => setOpacityIdx((prev) => (prev + 1) % PIN_OPACITY_LEVELS.length)}
            className={`h-6 px-1.5 shrink-0 whitespace-nowrap rounded-lg flex items-center justify-center gap-0.5 text-[10px] font-mono font-semibold transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              currentOpacity < 1
                ? "bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]"
                : isLight
                  ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                  : "text-zinc-400 hover:bg-white/10 hover:text-white"
            }`}
            title={`贴图透明度 ${Math.round(currentOpacity * 100)}%（点击切换 100% / 80% / 60%）`}
            data-testid="pin-opacity-cycle-btn"
          >
            <Eye className="w-3 h-3 shrink-0" />
            <span>{Math.round(currentOpacity * 100)}%</span>
          </button>

          {/* 折叠/展开 */}
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className={`h-6 w-6 shrink-0 rounded-lg flex items-center justify-center transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                : "text-zinc-400 hover:bg-white/10 hover:text-white"
            }`}
            title={collapsed ? "展开全部内容" : "折叠（只留标题与首条译文）"}
            data-testid="pin-collapse"
          >
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
            <span className="sr-only">{collapsed ? "▸" : "▾"}</span>
          </button>

          {/* 靠边收起按钮 */}
          <button
            type="button"
            onClick={() => {
              if (dockEdge) {
                void handleUndock();
              } else {
                void handleDockToEdge();
              }
            }}
            className={`h-6 w-6 shrink-0 rounded-lg flex items-center justify-center transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              dockEdge
                ? "bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] font-bold"
                : isLight
                  ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                  : "text-zinc-400 hover:bg-white/10 hover:text-white"
            }`}
            title={dockEdge ? "解除靠边吸附" : "靠边收起 (也可直接拖拽至屏幕边缘)"}
            data-testid="pin-dock-edge"
          >
            <PanelRightClose className="w-3.5 h-3.5" />
            <span className="sr-only">{dockEdge ? "◨" : "⇥"}</span>
          </button>

          {!collapsed && (
            <>
              {/* 缩放控制 */}
              <button
                type="button"
                onClick={() =>
                  setFontScale((s) => Math.min(1.6, Math.round((s + 0.1) * 10) / 10))
                }
                className={`h-6 w-6 shrink-0 rounded-lg flex items-center justify-center transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                    : "text-zinc-400 hover:bg-white/10 hover:text-white"
                }`}
                title="放大字号 (也可按住 Ctrl+滚轮向上)"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  setFontScale((s) => Math.max(0.7, Math.round((s - 0.1) * 10) / 10))
                }
                className={`h-6 w-6 shrink-0 rounded-lg flex items-center justify-center transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                    : "text-zinc-400 hover:bg-white/10 hover:text-white"
                }`}
                title="缩小字号 (也可按住 Ctrl+滚轮向下)"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>

              {activeTab === "translate" && (
                <>
                  {/* 复制全部译文（窄宽 440-460px 收敛为纯图标防挤压左侧标题与标签） */}
                  <button
                    type="button"
                    onClick={handleCopyAll}
                    className={`h-6 w-6 min-[500px]:w-auto min-[500px]:px-2 shrink-0 whitespace-nowrap rounded-lg text-xs transition-all cursor-pointer flex items-center justify-center gap-1 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      copied
                        ? "text-emerald-500 font-bold bg-emerald-500/12"
                        : isLight
                          ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                          : "text-zinc-400 hover:bg-white/10 hover:text-white"
                    }`}
                    title="复制全部译文"
                  >
                    {copied ? <Check className="w-3.5 h-3.5 shrink-0 text-emerald-500" /> : <Copy className="w-3.5 h-3.5 shrink-0" />}
                    <span className="hidden min-[500px]:inline text-[10.5px] font-medium">{copied ? "已复制" : "复制"}</span>
                  </button>

                  {/* 清空翻译会话 */}
                  {currentPayload.blocks.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearTranslateHistory}
                      className={`h-6 w-6 shrink-0 rounded-lg flex items-center justify-center transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                        isLight
                          ? "text-slate-400 hover:bg-rose-500/10 hover:text-rose-600"
                          : "text-zinc-400 hover:bg-rose-500/15 hover:text-rose-400"
                      }`}
                      title="清空翻译会话"
                      data-testid="clear-translate-history"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span className="sr-only">🗑️</span>
                    </button>
                  )}
                </>
              )}
            </>
          )}

          {/* 关闭小窗 */}
          <button
            type="button"
            onClick={() => void handleClose()}
            className={`h-6 w-6 shrink-0 rounded-lg flex items-center justify-center transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? "text-slate-400 hover:bg-rose-500/12 hover:text-rose-600"
                : "text-zinc-400 hover:bg-rose-500/20 hover:text-rose-400"
            }`}
            title={isQuick && !isPinned ? "关闭 (Esc)" : "关闭贴图"}
            data-testid="pin-close"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 贴图二级紧凑毛玻璃工具条（不挤占 440–460px 窄顶栏） */}
      {!collapsed && activeTab === "translate" && currentPayload.blocks.length >= 1 && (
        <div
          data-testid="pin-subtoolbar"
          className={`shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--g-hairline)] backdrop-blur-md select-none transition-colors ${
            isLight ? "bg-white/55 text-slate-600" : "bg-white/[0.03] text-zinc-300"
          }`}
        >
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="pin-view-mode-toggle"
              aria-pressed={translationOnly}
              data-mode={translationOnly ? "translation-only" : "bilingual"}
              onClick={() => setTranslationOnly((v) => !v)}
              className={`h-6 px-2 rounded-lg border text-[10.5px] font-medium flex items-center gap-1 transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                translationOnly
                  ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold"
                  : isLight
                    ? "bg-white/75 hover:bg-white border-slate-200/80 text-slate-600 hover:text-[var(--accent-text)]"
                    : "bg-white/[0.05] hover:bg-white/[0.1] border-white/10 text-zinc-300 hover:text-white"
              }`}
              title={translationOnly ? "当前仅译文（点击恢复双语对照）" : "当前双语对照（点击切换为仅译文）"}
            >
              <Languages className="w-3 h-3 shrink-0" />
              <span>{translationOnly ? "仅译文" : "双语"}</span>
            </button>

            <button
              type="button"
              data-testid="pin-export-md-btn"
              data-exported={exportedMd ? "true" : "false"}
              onClick={() => void handleExportMarkdown()}
              className={`h-6 px-2 rounded-lg border text-[10.5px] font-medium flex items-center gap-1 transition-all cursor-pointer active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                exportedMd
                  ? "bg-emerald-500/15 border-emerald-400/50 text-emerald-500 font-semibold"
                  : isLight
                    ? "bg-white/75 hover:bg-white border-slate-200/80 text-slate-600 hover:text-[var(--accent-text)]"
                    : "bg-white/[0.05] hover:bg-white/[0.1] border-white/10 text-zinc-300 hover:text-white"
              }`}
              title="导出当前词条为 Markdown 对照表并复制到剪贴板"
            >
              {exportedMd ? (
                <>
                  <Check className="w-3 h-3 shrink-0 text-emerald-500" />
                  <span>已导出</span>
                </>
              ) : (
                <>
                  <FileDown className="w-3 h-3 shrink-0" />
                  <span>导出 MD</span>
                </>
              )}
            </button>
          </div>

          {currentPayload.blocks.length >= 3 ? (
            <div className="relative flex-1 min-w-[96px] max-w-[180px] flex items-center">
              <Search
                className={`absolute left-2 w-3 h-3 pointer-events-none ${
                  isLight ? "text-slate-400" : "text-zinc-500"
                }`}
              />
              <input
                type="text"
                data-testid="pin-blocks-filter"
                value={blockFilter}
                onChange={(e) => setBlockFilter(e.target.value)}
                placeholder="筛选词条..."
                className={`w-full h-6 pl-6 pr-5 rounded-lg border text-[10.5px] outline-none transition-colors ${
                  isLight
                    ? "bg-white/80 border-slate-200/80 text-slate-700 placeholder:text-slate-400 focus:border-[var(--accent-border)]"
                    : "bg-white/[0.06] border-white/10 text-zinc-200 placeholder:text-zinc-500 focus:border-[var(--accent-border)]"
                }`}
              />
              {blockFilter && (
                <button
                  type="button"
                  onClick={() => setBlockFilter("")}
                  className={`absolute right-1.5 text-[10px] leading-none cursor-pointer ${
                    isLight ? "text-slate-400 hover:text-slate-700" : "text-zinc-400 hover:text-white"
                  }`}
                  title="清空筛选"
                >
                  ✕
                </button>
              )}
            </div>
          ) : (
            <span className={`text-[10px] font-mono shrink-0 ${isLight ? "text-slate-400" : "text-zinc-500"}`}>
              {currentPayload.blocks.length} 条
            </span>
          )}
        </div>
      )}

      {/* 翻译模式内容区：对话式呈现（用户提问气泡在右，译文应答卡片在左），超出时内部平滑滚动 */}
      {!collapsed && activeTab === "translate" && (
        <div className="scrollbar-thin flex-1 space-y-3 overflow-y-auto px-3 py-3 overscroll-contain">
          {currentPayload.blocks.length === 0 && (
            <div className="relative flex flex-col items-center justify-center py-10 px-4 text-center select-none overflow-hidden">
              {/* 弥散极光体背景 */}
              <div className="pointer-events-none absolute -top-8 h-44 w-44 rounded-full bg-gradient-to-tr from-indigo-500/15 via-purple-500/15 to-transparent blur-3xl" />

              <div
                className={`relative flex h-14 w-14 items-center justify-center rounded-2xl mb-3 shadow-md transition-transform duration-300 hover:scale-105 border ${
                  isLight
                    ? "bg-gradient-to-br from-sky-50 via-white to-indigo-50/70 text-[var(--accent-text)] border-white/90 ring-4 ring-[var(--accent-soft)] shadow-sky-500/10"
                    : "bg-gradient-to-br from-sky-500/20 via-indigo-900/30 to-purple-900/20 text-sky-400 border-white/15 ring-4 ring-sky-500/10 shadow-black/40"
                }`}
              >
                <Zap className="h-7 w-7 text-[var(--accent)] fill-current opacity-85" />
                <span className="sr-only">⚡</span>
              </div>
              <p
                className={`text-sm font-bold tracking-tight ${
                  isLight ? "text-slate-800" : "text-zinc-100"
                }`}
              >
                对话式极速查词
              </p>
              <p
                className={`mt-1.5 text-xs max-w-[300px] leading-relaxed ${
                  isLight ? "text-slate-500" : "text-zinc-400"
                }`}
              >
                在下方输入单词或短语，按 Enter 即可快速发起多引擎竞赛翻译，支持多轮连续对照与一键深度追问。
              </p>

              {/* 灵动场景快捷芯片 */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2 max-w-[320px]">
                {QUICK_SCENARIOS.map((item, idx) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        setQuery(item.query);
                        void executeRaceTranslation(item.query);
                      }}
                      className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-all duration-200 cursor-pointer shadow-2xs hover:scale-105 active:scale-95 border focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                        isLight
                          ? "bg-white/85 border-white/90 text-slate-700 hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] shadow-slate-200/50"
                          : "bg-white/[0.06] border-white/10 text-zinc-300 hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-sky-300"
                      }`}
                      title={`点击快捷填入并翻译示例「${item.query}」`}
                    >
                      <Icon className="w-3 h-3 text-[var(--accent)]" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* 快捷键微标 */}
              <div className="mt-4 flex items-center gap-1.5 text-[10px] text-slate-400 dark:text-zinc-500">
                <span className="px-1.5 py-0.5 rounded bg-slate-100/80 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 font-mono">↵ Enter 翻译</span>
                <span>·</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-100/80 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 font-mono">Esc 关闭</span>
                <span>·</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-100/80 dark:bg-white/5 border border-slate-200/60 dark:border-white/10 font-mono">Alt+W 唤起</span>
              </div>
            </div>
          )}

          {(() => {
            const filterKw = blockFilter.trim().toLowerCase();
            const visibleEntries = currentPayload.blocks
              .map((block, origIdx) => ({ block, origIdx }))
              .filter(({ block }) => {
                if (!filterKw) return true;
                return (
                  (block.original || "").toLowerCase().includes(filterKw) ||
                  (block.translated || "").toLowerCase().includes(filterKw) ||
                  (block.sourceTier || "").toLowerCase().includes(filterKw) ||
                  (block.wordDetail?.definition || "").toLowerCase().includes(filterKw)
                );
              });

            if (currentPayload.blocks.length > 0 && visibleEntries.length === 0) {
              return (
                <div
                  data-testid="pin-filter-empty"
                  className={`py-8 px-4 text-center rounded-2xl border text-xs space-y-2 ${
                    isLight
                      ? "bg-white/60 border-slate-200/70 text-slate-500"
                      : "bg-white/[0.03] border-white/[0.08] text-zinc-400"
                  }`}
                >
                  <p>未找到包含「{blockFilter.trim()}」的贴图词条</p>
                  <button
                    type="button"
                    onClick={() => setBlockFilter("")}
                    className="px-2.5 py-1 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] text-[11px] font-medium cursor-pointer"
                  >
                    清除筛选
                  </button>
                </div>
              );
            }

            return visibleEntries.map(({ block: b, origIdx: i }, renderIdx) => {
              const prevVisible = renderIdx > 0 ? visibleEntries[renderIdx - 1].block : null;
              const isFirstOfGroup = !prevVisible || prevVisible.original !== b.original;
              return (
                <div key={i} className="space-y-2">
                  {/* 用户提问气泡（右对齐 Vision 渐变胶囊，仅译文模式下隐藏） */}
                  {!translationOnly && isFirstOfGroup && (
                    <div className="flex justify-end pt-1">
                      <div className="pin-vision-bubble-user max-w-[85%] rounded-2xl rounded-tr-xs px-3.5 py-2 text-xs select-text">
                        <div className="flex items-center justify-between gap-2.5">
                          <span className="break-words font-medium">{b.original}</span>
                          <button
                            type="button"
                            onClick={() => speakText(b.original)}
                            className="text-white/80 hover:text-white transition cursor-pointer text-[10.5px] shrink-0 active:scale-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60 rounded"
                            title="朗读原文"
                          >
                            <Volume2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                {/* 翻译应答卡片（左对齐 Vision 液态棱镜卡片） */}
                <div className="flex justify-start">
                  <div
                    className={`pin-vision-bubble-ai max-w-[92%] rounded-2xl rounded-tl-xs p-3.5 transition-all group ${
                      isLight ? "text-slate-800" : "text-zinc-100"
                    }`}
                  >
                    {/* 顶部助手徽标 + 引擎标签 */}
                    <div className="flex items-center justify-between gap-2 mb-1.5 text-[10px]">
                      <span className="flex items-center gap-1 font-bold text-[var(--accent-text)]">
                        <Zap className="w-3.5 h-3.5 text-amber-500 fill-amber-500" />
                        <span>译文</span>
                      </span>
                      {b.sourceTier && (
                        <span
                          className={`truncate px-2 py-0.5 rounded-full border text-[9.5px] max-w-[220px] font-medium ${
                            isLight
                              ? "bg-white/75 text-slate-600 border-slate-200/70"
                              : "bg-white/[0.06] text-zinc-400 border-white/[0.08]"
                          }`}
                          title={b.sourceTier}
                        >
                          {b.sourceTier}
                        </span>
                      )}
                    </div>

                    {/* 译文主显示 */}
                    <p
                      className={`font-semibold select-text break-words ${
                        isLight ? "text-slate-900" : "text-zinc-100"
                      }`}
                      style={{ fontSize: `${13 * fontScale}px`, lineHeight: 1.55 }}
                    >
                      {b.translated || b.original}
                    </p>

                    {/* ── 首页同款：词典释义与 AI 深度解析折叠展示（默认收起） ── */}
                    {(() => {
                      const isAnalysisCollapsed =
                        collapsedAnalysisMap[b.original || `${i}`] ?? true;
                      const hasWordDetail = Boolean(
                        b.wordDetail &&
                          (b.wordDetail.definition ||
                            b.wordDetail.phoneticUs ||
                            b.wordDetail.phoneticUk ||
                            b.wordDetail.cgDomainNote ||
                            (b.wordDetail.examples && b.wordDetail.examples.length > 0))
                      );
                      const hasDeepAnalysis = Boolean(
                        b.deepAnalysis &&
                          ((b.deepAnalysis.vocabulary && b.deepAnalysis.vocabulary.length > 0) ||
                            (b.deepAnalysis.examples && b.deepAnalysis.examples.length > 0))
                      );

                      if (!hasWordDetail && !hasDeepAnalysis) return null;

                      return (
                        <div
                          className={`mt-2.5 rounded-xl border transition-all overflow-hidden ${
                            isLight
                              ? "bg-slate-50/70 border-slate-200/70"
                              : "bg-white/[0.03] border-white/[0.08]"
                          }`}
                        >
                          {/* 解析折叠/展开标头 */}
                          <div
                            className={`flex items-center justify-between px-2.5 py-1.5 select-none ${
                              !isAnalysisCollapsed ? "border-b" : ""
                            } ${
                              isLight
                                ? "border-slate-200/60 bg-white/50"
                                : "border-white/[0.06] bg-white/[0.02]"
                            }`}
                          >
                            <div className="flex items-center gap-1.5 min-w-0 text-[10.5px] font-semibold">
                              <Sparkles className="w-3 h-3 text-[var(--accent)] shrink-0" />
                              <span className={isLight ? "text-slate-700" : "text-zinc-200"}>
                                {hasWordDetail && b.wordDetail?.cgDomainNote
                                  ? "术语与词典解析"
                                  : "深度解析与重点词汇"}
                              </span>
                              {b.wordDetail?.cgDomainNote && (
                                <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-400/30 shrink-0">
                                  ❄️ {b.wordDetail.cgDomainNote}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setCollapsedAnalysisMap((prev) => ({
                                  ...prev,
                                  [b.original || `${i}`]: !isAnalysisCollapsed,
                                }));
                              }}
                              className={`flex items-center gap-0.5 text-[10px] px-2 py-0.5 rounded-md cursor-pointer transition select-none active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                                isLight
                                  ? "text-slate-500 hover:text-[var(--accent-text)] hover:bg-[var(--accent-soft)]"
                                  : "text-zinc-400 hover:text-zinc-200 hover:bg-white/10"
                              }`}
                              title={isAnalysisCollapsed ? "展开完整解析详情" : "收起解析"}
                              data-testid={`toggle-analysis-btn-${i}`}
                            >
                              <span>{isAnalysisCollapsed ? "展开解析" : "收起解析"}</span>
                              {isAnalysisCollapsed ? (
                                <ChevronDown className="w-3 h-3" />
                              ) : (
                                <ChevronUp className="w-3 h-3" />
                              )}
                            </button>
                          </div>

                          {/* 展开内容 */}
                          {!isAnalysisCollapsed && (
                            <div className="p-2.5 space-y-2 text-xs">
                              {hasWordDetail && b.wordDetail && (
                                <div className="space-y-1">
                                  {(b.wordDetail.phoneticUs ||
                                    b.wordDetail.phoneticUk ||
                                    b.wordDetail.pos) && (
                                    <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                                      {(b.wordDetail.phoneticUs || b.wordDetail.phoneticUk) && (
                                        <span className="font-mono text-slate-500 dark:text-zinc-400">
                                          {b.wordDetail.phoneticUs && `美 ${b.wordDetail.phoneticUs}`}
                                          {b.wordDetail.phoneticUs && b.wordDetail.phoneticUk && "  |  "}
                                          {b.wordDetail.phoneticUk && `英 ${b.wordDetail.phoneticUk}`}
                                        </span>
                                      )}
                                      {b.wordDetail.pos && (
                                        <span className="px-1.5 py-0.2 rounded font-mono font-medium text-[9px] bg-slate-200/70 dark:bg-white/10 text-slate-600 dark:text-zinc-300">
                                          {b.wordDetail.pos}
                                        </span>
                                      )}
                                    </div>
                                  )}

                                  {b.wordDetail.definition && (
                                    <p
                                      className={`font-semibold text-xs leading-relaxed ${
                                        isLight ? "text-slate-800" : "text-zinc-200"
                                      }`}
                                    >
                                      {b.wordDetail.definition}
                                    </p>
                                  )}

                                  {b.wordDetail.examples && b.wordDetail.examples.length > 0 && (
                                    <div className="pt-0.5 space-y-0.5">
                                      {b.wordDetail.examples.slice(0, 2).map((ex, exIdx) => (
                                        <p
                                          key={exIdx}
                                          className="text-[10px] text-slate-500 dark:text-zinc-400 leading-normal"
                                        >
                                          • {ex}
                                        </p>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}

                              {hasDeepAnalysis &&
                                b.deepAnalysis?.vocabulary &&
                                b.deepAnalysis.vocabulary.length > 0 && (
                                  <div
                                    className={`space-y-1.5 ${
                                      hasWordDetail ? "pt-1.5 border-t border-[var(--g-hairline)]" : ""
                                    }`}
                                  >
                                    <div className="text-[10px] font-semibold text-slate-500 dark:text-zinc-400 flex items-center gap-1">
                                      <span>📚</span>
                                      <span>重点词汇拆解</span>
                                    </div>
                                    <div className="grid grid-cols-1 gap-1">
                                      {b.deepAnalysis.vocabulary.slice(0, 3).map((v, vIdx) => (
                                        <div
                                          key={vIdx}
                                          className={`p-1.5 rounded-lg border flex items-center justify-between gap-1 text-[10.5px] ${
                                            isLight
                                              ? "bg-white/90 border-slate-200/70 text-slate-700"
                                              : "bg-white/[0.03] border-white/[0.06] text-zinc-300"
                                          }`}
                                        >
                                          <div className="min-w-0 flex-1 flex items-center gap-1.5 flex-wrap">
                                            <span className="font-bold text-[var(--accent-text)]">
                                              {v.word}
                                            </span>
                                            {v.phonetic && (
                                              <span className="text-[9px] font-mono opacity-70">
                                                {v.phonetic}
                                              </span>
                                            )}
                                            {v.pos && (
                                              <span className="text-[8.5px] px-1 py-0.2 rounded bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-zinc-300">
                                                {v.pos}
                                              </span>
                                            )}
                                            <span className="opacity-85 truncate text-[10px]">
                                              {v.meaning}
                                            </span>
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}

                              {hasDeepAnalysis &&
                                b.deepAnalysis?.examples &&
                                b.deepAnalysis.examples.length > 0 && (
                                  <div className="pt-1.5 border-t border-[var(--g-hairline)] space-y-1">
                                    <div className="text-[10px] font-semibold text-slate-500 dark:text-zinc-400 flex items-center gap-1">
                                      <span>💡</span>
                                      <span>语境场景例句</span>
                                    </div>
                                    <div className="space-y-1 text-[10px]">
                                      {b.deepAnalysis.examples.slice(0, 2).map((ex, exIdx) => (
                                        <div
                                          key={exIdx}
                                          className={`p-1.5 rounded-lg border ${
                                            isLight
                                              ? "bg-white/75 border-slate-200/60 text-slate-700"
                                              : "bg-white/[0.03] border-white/[0.06] text-zinc-300"
                                          }`}
                                        >
                                          <p className="font-medium text-slate-800 dark:text-zinc-200">
                                            {ex.en || (ex as any).original}
                                          </p>
                                          <p className="opacity-75 text-slate-500 dark:text-zinc-400 mt-0.5">
                                            {ex.zh || (ex as any).translated}
                                          </p>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* ── 首页同款：精简多引擎滑动对比条（严格过滤报错，点击秒切主译） ── */}
                    {b.engineOptions && b.engineOptions.length > 1 && (
                      <div className="mt-2.5 pt-2 border-t border-[var(--g-hairline)]">
                        <div className="flex items-center justify-between text-[10px] mb-1.5 text-slate-400 dark:text-zinc-500 font-medium select-none">
                          <span className="flex items-center gap-1">
                            <Zap className="w-3 h-3 text-amber-500" />
                            <span>多引擎参考 ({b.engineOptions.length}) · 点击可切换主译</span>
                          </span>
                        </div>
                        <PinEngineSwitcherRow
                          blockIndex={i}
                          engineOptions={b.engineOptions}
                          selectedEngineName={b.selectedEngineName}
                          sourceTier={b.sourceTier}
                          translated={b.translated}
                          isLight={isLight}
                          onSelectEngine={handleSwitchEngine}
                        />
                      </div>
                    )}

                    {/* 兼容兜底：若未提供 engineOptions 则降级渲染平铺候选 */}
                    {!b.engineOptions && b.alternatives && b.alternatives.length > 0 && (
                      <div className="mt-2.5 pt-2 border-t border-[var(--g-hairline)] flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span
                          className={
                            isLight ? "text-slate-400 font-medium" : "text-zinc-500 font-medium"
                          }
                        >
                          其他参考:
                        </span>
                        {b.alternatives.map((alt, altIdx) => (
                          <span
                            key={altIdx}
                            onClick={() => {
                              const cleanAlt = alt.replace(/\s*\([^)]*\)$/, "");
                              navigator.clipboard.writeText(cleanAlt).catch(() => undefined);
                            }}
                            className={`px-1.5 py-0.5 rounded cursor-pointer transition select-text ${
                              isLight
                                ? "bg-slate-100 hover:bg-slate-200/80 text-slate-700"
                                : "bg-white/[0.06] hover:bg-white/10 text-zinc-300"
                            }`}
                            title="点击复制此参考译文"
                          >
                            {alt}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* 快捷操作栏：复制、朗读、收藏、追问 */}
                    <div className="mt-2.5 pt-2 border-t border-[var(--g-hairline)] flex items-center justify-between text-[10.5px]">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleCopyBlock(b.translated || b.original, i)}
                          className={`rounded-full px-2 py-0.5 transition cursor-pointer flex items-center gap-1 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                            copiedBlockIdx === i
                              ? "text-emerald-500 font-bold bg-emerald-500/12"
                              : isLight
                                ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                                : "text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
                          }`}
                          title="复制此条译文"
                        >
                          {copiedBlockIdx === i ? (
                            <Check className="w-3 h-3 text-emerald-500" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          <span>{copiedBlockIdx === i ? "已复制" : "复制"}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => speakText(b.translated || b.original)}
                          className={`rounded-full px-2 py-0.5 transition cursor-pointer flex items-center gap-1 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                            isLight
                              ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                              : "text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
                          }`}
                          title="朗读译文"
                        >
                          <Volume2 className="w-3 h-3" />
                          <span>朗读</span>
                        </button>
                        {(() => {
                          const starKey = (b.original || "").trim().toLowerCase();
                          const isStarred = Boolean(starredMap[starKey]?.isFavorite);
                          return (
                            <button
                              type="button"
                              data-testid={`pin-star-btn-${i}`}
                              aria-pressed={isStarred}
                              onClick={() => void handleToggleStarBlock(b)}
                              className={`rounded-full px-2 py-0.5 transition cursor-pointer flex items-center gap-1 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                                isStarred
                                  ? "text-amber-500 font-bold bg-amber-500/15"
                                  : isLight
                                    ? "text-slate-500 hover:bg-amber-500/10 hover:text-amber-600"
                                    : "text-zinc-400 hover:bg-amber-500/15 hover:text-amber-400"
                              }`}
                              title={isStarred ? "已收藏入生词本（点击取消）" : "收藏入生词本"}
                            >
                              <Star className={`w-3 h-3 ${isStarred ? "fill-amber-400 text-amber-400" : ""}`} />
                              <span>{isStarred ? "已收藏" : "收藏"}</span>
                            </button>
                          );
                        })()}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setChatContextTerm(b.original || b.translated);
                          setActiveTab("chat");
                        }}
                        className="rounded-full px-2.5 py-0.5 text-[10px] font-semibold transition-all duration-200 cursor-pointer flex items-center gap-1 shadow-2xs active:scale-95 bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] hover:brightness-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
                        title="💬 切换至 AI 对话深度追问该术语"
                        data-testid="pin-pursuit-btn"
                      >
                        <MessageSquare className="w-3 h-3" />
                        <span>追问</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              );
            });
          })()}

          {failedQuery && (
            <div role="alert" className="flex items-center gap-2 rounded-lg border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
              <span className="min-w-0 flex-1 break-words">「{failedQuery}」暂未译出</span>
              <button
                type="button"
                onClick={() => {
                  queryRevisionRef.current += 1;
                  void executeRaceTranslation(failedQuery);
                }}
                className="lg-btn !px-2 !py-1 shrink-0 text-xs"
              >
                重试
              </button>
            </div>
          )}

          {isTranslating && (
            <div className="flex justify-start">
              <div
                className={`pin-vision-bubble-ai flex items-center gap-2 rounded-2xl rounded-tl-xs px-3.5 py-2 text-xs ${
                  isLight ? "text-slate-600" : "text-zinc-300"
                }`}
              >
                <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--accent)] border-t-transparent" />
                <span>正在多引擎竞赛翻译中…</span>
              </div>
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>
      )}

      {/* 底部查词输入栏：Vision 液态玻璃输入舱 */}
      {!collapsed && activeTab === "translate" && (
        <div className="shrink-0 border-t border-[var(--g-hairline)] px-3 py-2.5 transition-colors">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = query.trim();
              if (trimmed) {
                if (historyQueriesRef.current[historyQueriesRef.current.length - 1] !== trimmed) {
                  historyQueriesRef.current.push(trimmed);
                }
                historyIndexRef.current = -1;
                void executeRaceTranslation(trimmed);
                setQuery("");
                setTimeout(() => inputRef.current?.focus(), 10);
              }
            }}
            className="flex items-center gap-2"
          >
            <div className="pin-vision-composer relative flex flex-1 items-center rounded-2xl group">
              <Search
                className={`absolute left-3 w-3.5 h-3.5 pointer-events-none transition-colors duration-200 ${
                  query
                    ? "text-[var(--accent)]"
                    : isLight
                      ? "text-slate-400 group-hover:text-slate-600"
                      : "text-zinc-500 group-hover:text-zinc-400"
                }`}
              />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onFocus={(e) => e.target.select()}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    const len = historyQueriesRef.current.length;
                    if (len > 0) {
                      const nextIdx = historyIndexRef.current === -1
                        ? len - 1
                        : Math.max(0, historyIndexRef.current - 1);
                      historyIndexRef.current = nextIdx;
                      setQuery(historyQueriesRef.current[nextIdx] || "");
                      setTimeout(() => inputRef.current?.select(), 10);
                    }
                  } else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    const len = historyQueriesRef.current.length;
                    if (len > 0 && historyIndexRef.current !== -1) {
                      const nextIdx = historyIndexRef.current + 1;
                      if (nextIdx >= len) {
                        historyIndexRef.current = -1;
                        setQuery("");
                      } else {
                        historyIndexRef.current = nextIdx;
                        setQuery(historyQueriesRef.current[nextIdx] || "");
                        setTimeout(() => inputRef.current?.select(), 10);
                      }
                    }
                  } else if (e.key === "Escape") {
                    e.stopPropagation();
                    if (query) {
                      setQuery("");
                    } else {
                      void handleClose();
                    }
                  }
                }}
                placeholder="输入单词或短语，按 Enter 极速翻译..."
                className={`w-full bg-transparent pl-9 pr-14 py-2 text-xs font-medium outline-none ${
                  isLight
                    ? "text-slate-800 placeholder-slate-400"
                    : "text-zinc-100 placeholder-zinc-500"
                }`}
                data-testid="quick-window-input"
              />
              <div className="absolute right-2.5 flex items-center gap-1.5">
                {query && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery("");
                      inputRef.current?.focus();
                    }}
                    className={`flex h-4 w-4 items-center justify-center rounded-full text-[10px] transition cursor-pointer active:scale-90 ${
                      isLight
                        ? "text-slate-400 hover:bg-slate-200/80 hover:text-slate-700"
                        : "text-zinc-400 hover:bg-white/15 hover:text-white"
                    }`}
                    title="清空当前输入"
                    data-testid="quick-window-clear"
                  >
                    ✕
                  </button>
                )}
                <kbd className="hidden sm:inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[9px] font-mono text-slate-400 dark:text-zinc-500 bg-slate-100/80 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 rounded select-none pointer-events-none">
                  <CornerDownLeft className="w-2.5 h-2.5" />
                </kbd>
              </div>
            </div>

            <button
              type="submit"
              disabled={!query.trim()}
              className="rounded-xl bg-gradient-to-r from-[var(--accent)] to-indigo-600 hover:brightness-110 active:scale-95 px-3.5 py-2 text-xs font-semibold text-white transition-all shadow-sm shadow-sky-500/20 disabled:opacity-40 disabled:cursor-not-allowed disabled:active:scale-100 cursor-pointer shrink-0 flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
              title="按 Enter 或点击翻译"
              data-testid="quick-window-submit"
            >
              <Zap className="w-3.5 h-3.5 fill-white/80 text-amber-300" />
              <span>翻译</span>
            </button>
          </form>
        </div>
      )}

      {/* AI 对话模式视图 */}
      {!collapsed && activeTab === "chat" && (
        <PinChatView
          contextTerm={chatContextTerm}
          onClearContextTerm={() => setChatContextTerm(null)}
          fontScale={fontScale}
          isLight={isLight}
        />
      )}

      {/* 底部状态条：呼吸灯 + 缩放指示 + 置顶提示 */}
      {!collapsed && (
        <div
          className={`shrink-0 flex items-center justify-between border-t border-[var(--g-hairline)] px-3 py-1.5 text-[10px] select-none cursor-move transition-colors ${
            isLight
              ? "bg-white/40 text-slate-500"
              : "bg-white/[0.02] text-zinc-400"
          }`}
          data-tauri-drag-region
        >
          <div className="flex items-center gap-1.5 min-w-0" data-tauri-drag-region>
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                isPinned
                  ? "bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.8)]"
                  : "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)]"
              } animate-pulse`}
            />
            <span className="truncate font-medium" data-tauri-drag-region>
              {activeTab === "chat"
                ? "💬 AI 对话模式 · 按 Enter 发送"
                : isPinned
                  ? "📌 已常驻置顶"
                  : "💡 失焦即隐 · 按 Esc 关闭"}
            </span>
          </div>

          <div className="shrink-0 flex items-center gap-1 text-[10px] font-mono" data-tauri-drag-region>
            <button
              type="button"
              onClick={() => setFontScale(1)}
              title="点击复位为 1.0x 标准字号 (也可按住 Ctrl+滚轮 缩放)"
              className="px-1.5 py-0.5 rounded transition cursor-pointer font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
            >
              {fontScale.toFixed(1)}x
            </button>
            <span className="text-slate-400 dark:text-zinc-500" data-tauri-drag-region>
              · Ctrl+滚轮缩放 · 拖拽移动
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
