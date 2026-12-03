import React, { useState, useEffect, useRef, useMemo } from "react";
import { Volume2, Star, Copy, X, Sparkles, Layers, Check, Clock, Search, Pin, ArrowUpRight, Clipboard, Calculator, Trash2 } from "lucide-react";
import {
  cmdQueryText,
  cmdGetHistory,
  cmdAddHistory,
  cmdToggleFavorite,
  cmdTranslatePhrasesStyled,
  cmdOpenPin,
} from "../services/tauri";
import { speakText } from "../services/tts";
import { detectSpeechLang } from "../services/langDetect";
import { isTranslationFailure } from "../services/translationStatus";
import type { TextQueryResponse, AppSettings, HistoryItem, LlmConfig } from "../services/types";
import { useAppTheme } from "../hooks/useAppTheme";

interface SpotlightModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
}

export const SPOTLIGHT_RECENT_STORAGE_KEY = "catwalk_spotlight_recent_v1";
const SPOTLIGHT_RECENT_MAX = 8;

const SPOTLIGHT_FALLBACK_TERMS = [
  "Principled BSDF",
  "Subsurface Scattering",
  "Lumen",
  "Roughness",
];

export interface SpotlightQuickCalcResult {
  kind: "math" | "radix" | "unit";
  label: string;
  expression: string;
  value: string;
  detail?: string;
}

function formatCalcNumber(num: number, maxDecimals = 6): string {
  if (!Number.isFinite(num)) return "";
  const normalized = Math.abs(num) < 1e-12 ? 0 : num;
  const fixed = normalized.toFixed(maxDecimals);
  return fixed.replace(/\.?0+$/, "");
}

type CalcToken =
  | { type: "num"; value: number }
  | { type: "op"; value: "+" | "-" | "*" | "/" | "%" }
  | { type: "lparen" }
  | { type: "rparen" };

function tokenizeArithmetic(input: string): CalcToken[] | null {
  const tokens: CalcToken[] = [];
  let i = 0;
  let hasBinaryOp = false;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i++;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "×" || ch === "÷") {
      const normalizedOp: "+" | "-" | "*" | "/" | "%" =
        ch === "×" ? "*" : ch === "÷" ? "/" : ch;
      if (tokens.length > 0 && tokens[tokens.length - 1].type !== "lparen" && tokens[tokens.length - 1].type !== "op") {
        hasBinaryOp = true;
      }
      tokens.push({ type: "op", value: normalizedOp });
      i++;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let numStr = "";
      let dotCount = 0;
      while (i < input.length && ((input[i] >= "0" && input[i] <= "9") || input[i] === ".")) {
        if (input[i] === ".") dotCount++;
        if (dotCount > 1) return null;
        numStr += input[i++];
      }
      if (numStr === ".") return null;
      const val = Number(numStr);
      if (!Number.isFinite(val)) return null;
      tokens.push({ type: "num", value: val });
      continue;
    }
    return null;
  }
  if (!hasBinaryOp || tokens.length < 3) return null;
  return tokens;
}

function parseArithmeticExpression(input: string): number | null {
  if (input.length > 120) return null;
  const tokens = tokenizeArithmetic(input);
  if (!tokens) return null;
  let pos = 0;
  let depth = 0;

  const peek = (): CalcToken | undefined => tokens[pos];

  const parsePrimary = (): number | null => {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === "num") {
      pos++;
      return tok.value;
    }
    if (tok.type === "lparen") {
      if (++depth > 32) return null;
      pos++;
      const inner = parseExpr();
      const closeTok = peek();
      if (inner === null || !closeTok || closeTok.type !== "rparen") return null;
      pos++;
      depth--;
      return inner;
    }
    return null;
  };

  const parseUnary = (): number | null => {
    const tok = peek();
    if (tok && tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
      if (++depth > 32) return null;
      pos++;
      const operand = parseUnary();
      depth--;
      if (operand === null) return null;
      return tok.value === "-" ? -operand : operand;
    }
    return parsePrimary();
  };

  const parseTerm = (): number | null => {
    let left = parseUnary();
    if (left === null) return null;
    while (pos < tokens.length) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "*" && tok.value !== "/" && tok.value !== "%")) {
        break;
      }
      pos++;
      const right = parseUnary();
      if (right === null) return null;
      if (tok.value === "*") {
        left = left * right;
      } else if (tok.value === "/") {
        if (right === 0) return null;
        left = left / right;
      } else {
        if (right === 0) return null;
        left = left % right;
      }
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };

  const parseExpr = (): number | null => {
    let left = parseTerm();
    if (left === null) return null;
    while (pos < tokens.length) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "+" && tok.value !== "-")) {
        break;
      }
      pos++;
      const right = parseTerm();
      if (right === null) return null;
      left = tok.value === "+" ? left + right : left - right;
      if (!Number.isFinite(left)) return null;
    }
    return left;
  };

  const value = parseExpr();
  if (value === null || pos !== tokens.length || !Number.isFinite(value)) return null;
  return value;
}

function parseRadixInt(raw: string): { value: number; base: 2 | 8 | 10 | 16 } | null {
  const s = raw.trim().toLowerCase();
  if (/^0x[0-9a-f]+$/.test(s)) {
    const v = parseInt(s.slice(2), 16);
    return Number.isSafeInteger(v) ? { value: v, base: 16 } : null;
  }
  if (/^0b[01]+$/.test(s)) {
    const v = parseInt(s.slice(2), 2);
    return Number.isSafeInteger(v) ? { value: v, base: 2 } : null;
  }
  if (/^0o[0-7]+$/.test(s)) {
    const v = parseInt(s.slice(2), 8);
    return Number.isSafeInteger(v) ? { value: v, base: 8 } : null;
  }
  if (/^\d+$/.test(s)) {
    const v = parseInt(s, 10);
    return Number.isSafeInteger(v) ? { value: v, base: 10 } : null;
  }
  return null;
}

const UNIT_DEFINITIONS: Record<
  string,
  { group: "css" | "angle" | "length"; factor: number; canonical: string; attachUnit?: boolean }
> = {
  px: { group: "css", factor: 1, canonical: "px", attachUnit: true },
  rem: { group: "css", factor: 16, canonical: "rem", attachUnit: true },
  em: { group: "css", factor: 16, canonical: "em", attachUnit: true },
  pt: { group: "css", factor: 4 / 3, canonical: "pt", attachUnit: true },
  deg: { group: "angle", factor: 1, canonical: "deg" },
  degree: { group: "angle", factor: 1, canonical: "deg" },
  degrees: { group: "angle", factor: 1, canonical: "deg" },
  rad: { group: "angle", factor: 180 / Math.PI, canonical: "rad" },
  radian: { group: "angle", factor: 180 / Math.PI, canonical: "rad" },
  radians: { group: "angle", factor: 180 / Math.PI, canonical: "rad" },
  turn: { group: "angle", factor: 360, canonical: "turn" },
  turns: { group: "angle", factor: 360, canonical: "turn" },
  mm: { group: "length", factor: 1, canonical: "mm" },
  cm: { group: "length", factor: 10, canonical: "cm" },
  m: { group: "length", factor: 1000, canonical: "m" },
  meter: { group: "length", factor: 1000, canonical: "m" },
  meters: { group: "length", factor: 1000, canonical: "m" },
  km: { group: "length", factor: 1_000_000, canonical: "km" },
  in: { group: "length", factor: 25.4, canonical: "in" },
  inch: { group: "length", factor: 25.4, canonical: "in" },
  inches: { group: "length", factor: 25.4, canonical: "in" },
  ft: { group: "length", factor: 304.8, canonical: "ft" },
  foot: { group: "length", factor: 304.8, canonical: "ft" },
  feet: { group: "length", factor: 304.8, canonical: "ft" },
};

export function evaluateSpotlightQuickCalc(rawInput: string): SpotlightQuickCalcResult | null {
  const input = rawInput.trim();
  if (!input || input.length > 120) return null;

  // 1. 进制直出：0xff / 0b1010 / 0o755 -> 十进制
  if (/^0[xbo][0-9a-f]+$/i.test(input)) {
    const parsed = parseRadixInt(input);
    if (!parsed) return null;
    const dec = String(parsed.value);
    const hex = `0x${parsed.value.toString(16).toUpperCase()}`;
    const bin = `0b${parsed.value.toString(2)}`;
    const oct = `0o${parsed.value.toString(8)}`;
    const extras = [
      parsed.base !== 16 ? `HEX ${hex}` : null,
      parsed.base !== 2 ? `BIN ${bin}` : null,
      parsed.base !== 8 ? `OCT ${oct}` : null,
    ].filter(Boolean);
    return {
      kind: "radix",
      label: "进制换算",
      expression: input,
      value: dec,
      detail: extras.join(" · "),
    };
  }

  // 2. 显式进制转换：255 in hex / 255 to bin / 0xff in dec
  const radixMatch = input.match(/^((?:0[xbo])?[0-9a-f]+)\s+(?:in|to|->)\s+(hex|dec|bin|oct)$/i);
  if (radixMatch) {
    const parsed = parseRadixInt(radixMatch[1]);
    if (!parsed) return null;
    const target = radixMatch[2].toLowerCase();
    let value = "";
    if (target === "hex") value = `0x${parsed.value.toString(16).toUpperCase()}`;
    else if (target === "bin") value = `0b${parsed.value.toString(2)}`;
    else if (target === "oct") value = `0o${parsed.value.toString(8)}`;
    else value = String(parsed.value);
    return {
      kind: "radix",
      label: "进制换算",
      expression: `${radixMatch[1]} → ${target.toUpperCase()}`,
      value,
      detail: `DEC ${parsed.value} · HEX 0x${parsed.value.toString(16).toUpperCase()}`,
    };
  }

  // 3. CSS / 3D 单位换算：24px to rem / 90deg to rad / 100cm to inch
  const unitMatch = input.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([a-zA-Z]+)\s+(?:to|in|->)\s+([a-zA-Z]+)$/i);
  if (unitMatch) {
    const num = Number(unitMatch[1]);
    const fromDef = UNIT_DEFINITIONS[unitMatch[2].toLowerCase()];
    const toDef = UNIT_DEFINITIONS[unitMatch[3].toLowerCase()];
    if (Number.isFinite(num) && fromDef && toDef && fromDef.group === toDef.group && fromDef.canonical !== toDef.canonical) {
      const converted = (num * fromDef.factor) / toDef.factor;
      const decimals =
        fromDef.group === "angle"
          ? 4
          : fromDef.group === "length"
            ? Math.abs(converted) >= 1
              ? 2
              : 4
            : 4;
      const formattedNum = formatCalcNumber(converted, decimals);
      const formattedVal = toDef.attachUnit
        ? `${formattedNum}${toDef.canonical}`
        : `${formattedNum} ${toDef.canonical}`;
      const detail =
        fromDef.group === "css"
          ? "CSS 基准 1rem = 16px"
          : fromDef.group === "angle"
            ? "3D 弧度/角度换算"
            : "物理/3D 尺度换算";
      return {
        kind: "unit",
        label: "单位换算",
        expression: `${unitMatch[1]}${fromDef.canonical} → ${toDef.canonical}`,
        value: formattedVal,
        detail,
      };
    }
  }

  // 4. 递归下降四则浮点算式：1920/16*9 / 2048*0.75 / (100+20)%7
  const mathVal = parseArithmeticExpression(input);
  if (mathVal !== null) {
    return {
      kind: "math",
      label: "算式计算",
      expression: input,
      value: formatCalcNumber(mathVal, 6),
      detail: Number.isInteger(mathVal) && mathVal >= 0 && mathVal <= 0xffffff
        ? `HEX 0x${mathVal.toString(16).toUpperCase()}`
        : undefined,
    };
  }

  return null;
}

function readPersistedSpotlightRecent(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(SPOTLIGHT_RECENT_STORAGE_KEY);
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
      if (out.length >= SPOTLIGHT_RECENT_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}

function writePersistedSpotlightRecent(items: string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (items.length === 0) {
      localStorage.removeItem(SPOTLIGHT_RECENT_STORAGE_KEY);
    } else {
      localStorage.setItem(SPOTLIGHT_RECENT_STORAGE_KEY, JSON.stringify(items.slice(0, SPOTLIGHT_RECENT_MAX)));
    }
  } catch {
    /* ignore storage quota errors */
  }
}

const SPOTLIGHT_LRU_MAX = 60;
const spotlightLookupCache = new Map<string, TextQueryResponse>();

export function clearSpotlightLookupCache(): void {
  spotlightLookupCache.clear();
}

function buildSpotlightCacheKey(q: string, preset?: string, style?: string): string {
  return `${q.trim().toLowerCase()}|${preset || ""}|${style || ""}`;
}

function getSpotlightCache(key: string): TextQueryResponse | undefined {
  const hit = spotlightLookupCache.get(key);
  if (!hit) return undefined;
  spotlightLookupCache.delete(key);
  spotlightLookupCache.set(key, hit);
  return hit;
}

function setSpotlightCache(key: string, value: TextQueryResponse): void {
  if (spotlightLookupCache.has(key)) {
    spotlightLookupCache.delete(key);
  }
  spotlightLookupCache.set(key, value);
  if (spotlightLookupCache.size > SPOTLIGHT_LRU_MAX) {
    const oldestKey = spotlightLookupCache.keys().next().value;
    if (oldestKey !== undefined) {
      spotlightLookupCache.delete(oldestKey);
    }
  }
}

function resolveSpotlightLlm(settings: AppSettings): LlmConfig | null {
  const pool =
    settings.llmConfigs && settings.llmConfigs.length > 0
      ? settings.llmConfigs
      : settings.llmConfig
      ? [settings.llmConfig]
      : [];
  const match = pool.find((c) => {
    if (c.enabled === false) return false;
    const ep = c.endpoint?.trim() || "";
    const isLocal = ep.includes("localhost") || ep.includes("127.0.0.1");
    return Boolean(c.apiKey?.trim() || (ep && isLocal));
  });
  return match || settings.llmConfig || null;
}

export const SpotlightModal: React.FC<SpotlightModalProps> = ({ isOpen, onClose, settings }) => {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<TextQueryResponse | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [calcCopied, setCalcCopied] = useState(false);
  const [isFavorite, setIsFavorite] = useState(false);
  const [starAnimKey, setStarAnimKey] = useState(0);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [recentTerms, setRecentTerms] = useState<string[]>([]);
  const [savedRecentTerms, setSavedRecentTerms] = useState<string[]>(() => readPersistedSpotlightRecent());
  const [clipboardText, setClipboardText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const querySeqRef = useRef(0);

  const { isLight } = useAppTheme();
  const activeLlm = useMemo(() => resolveSpotlightLlm(settings), [settings]);
  const quickCalcResult = useMemo(() => evaluateSpotlightQuickCalc(query), [query]);

  useEffect(() => {
    setCalcCopied(false);
  }, [query]);

  useEffect(() => {
    if (!isOpen) {
      ++querySeqRef.current;
      return;
    }
    ++querySeqRef.current;
    setLoading(false);
    setError("");
    setQuery("");
    setResult(null);
    setIsFavorite(false);
    setCopiedIndex(null);
    setCalcCopied(false);
    setIsSpeaking(false);
    setClipboardText("");
    setSavedRecentTerms(readPersistedSpotlightRecent());

    let cancelled = false;
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
      navigator.clipboard
        .readText()
        .then((raw) => {
          if (cancelled) return;
          const cleaned = (raw || "").trim();
          if (cleaned && cleaned.length <= 120) {
            setClipboardText(cleaned);
          }
        })
        .catch(() => {});
    }

    cmdGetHistory()
      .then((list) => {
        if (cancelled) return;
        const arr = Array.isArray(list) ? list : [];
        const seen = new Set<string>();
        const picks: string[] = [];
        for (const item of arr) {
          const val = item.original?.trim();
          const key = val?.toLowerCase();
          if (!val || !key || seen.has(key)) continue;
          seen.add(key);
          picks.push(val);
          if (picks.length >= 4) break;
        }
        setRecentTerms(picks);
      })
      .catch(() => {
        if (!cancelled) setRecentTerms([]);
      });

    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 50);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen]);

  const recordRecentQuery = (term: string) => {
    const cleaned = term.trim();
    if (!cleaned) return;
    setSavedRecentTerms((prev) => {
      const lower = cleaned.toLowerCase();
      const next = [cleaned, ...prev.filter((item) => item.toLowerCase() !== lower)].slice(0, SPOTLIGHT_RECENT_MAX);
      writePersistedSpotlightRecent(next);
      return next;
    });
  };

  const handleClearRecent = () => {
    writePersistedSpotlightRecent([]);
    setSavedRecentTerms([]);
  };

  const handleCopyCalc = async () => {
    if (!quickCalcResult) return;
    const seq = querySeqRef.current;
    try {
      await navigator.clipboard.writeText(quickCalcResult.value);
      if (seq !== querySeqRef.current) return;
      setCalcCopied(true);
      setTimeout(() => {
        if (seq === querySeqRef.current) setCalcCopied(false);
      }, 1600);
    } catch {
      if (seq === querySeqRef.current) setError("复制失败，请选择结果后手动复制。");
    }
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "c") {
        if (result) {
          const firstDef = result.wordDetail?.definition || result.results[0]?.translated || "";
          if (firstDef) {
            e.preventDefault();
            void handleCopy(firstDef, 0);
          }
        } else if (quickCalcResult) {
          e.preventDefault();
          void handleCopyCalc();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, result, quickCalcResult]);

  const handleSearch = async (text?: string) => {
    const q = (text !== undefined ? text : query).trim();
    if (!q) return;
    if (text !== undefined) setQuery(q);
    recordRecentQuery(q);

    const seq = ++querySeqRef.current;
    const cacheKey = buildSpotlightCacheKey(q, settings.defaultPreset, settings.translationStyle);
    const cached = getSpotlightCache(cacheKey);
    if (cached) {
      setLoading(false);
      setError("");
      setResult(cached);
      setIsFavorite(false);
      setCopiedIndex(null);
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
    setLoading(true);
    setError("");
    setResult(null);
    setIsFavorite(false);
    setCopiedIndex(null);

    // Stage-0 闪电先锋快通道：毫秒级先行展示首屏释义
    const hasChinese = /[\u4e00-\u9fa5]/.test(q);
    const flashTarget = hasChinese ? "en" : "zh-CN";
    cmdTranslatePhrasesStyled(
      [q],
      settings.defaultPreset,
      null,
      settings.translationStyle,
      flashTarget
    )
      .then(([flash]) => {
        if (mainResolved || seq !== querySeqRef.current) return;
        const trans = flash?.translated?.trim();
        if (!trans || isTranslationFailure(trans, flash.sourceTier)) return;
        const isShort = hasChinese ? q.length <= 15 : q.split(/\s+/).length <= 5;
        setError("");
        setResult({
          original: q,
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
      const res = await cmdQueryText(q, settings.defaultPreset, activeLlm, {
        skipLlm: true,
        onlineEngines: settings.onlineEngines,
        presetDicts: settings.presetDicts,
        translationTiers: settings.translationTiers,
        style: settings.translationStyle,
      });
      if (seq !== querySeqRef.current) return;
      setLoading(false);
      if (!res.results.length) {
        setError("未取得完整释义，请检查翻译源后重试。");
        return;
      }
      mainResolved = true;
      setSpotlightCache(cacheKey, res);
      setResult(res);

      cmdGetHistory()
        .then(async (current) => {
          if (seq !== querySeqRef.current) return;
          const existed = current.find((i) => i.original === res.original);
          setIsFavorite(Boolean(existed?.isFavorite));

          if (res.results.length > 0 && !existed) {
            const topResult = res.results[0];
            const newHist: HistoryItem = {
              id: `hist_${crypto.randomUUID()}`,
              original: res.original,
              translated: topResult.translated,
              sourceTier: topResult.sourceTier,
              timestamp: new Date().toLocaleTimeString(),
              isFavorite: false,
            };
            await cmdAddHistory(newHist);
          }
        })
        .catch(() => {});
    } catch (err) {
      if (seq !== querySeqRef.current) return;
      mainResolved = true;
      console.error("Spotlight search error:", err);
      setError("查词失败，请稍后重试。");
      setLoading(false);
    }
  };

  const handleSpeech = (text: string) => {
    if (!text) return;
    setIsSpeaking(true);
    speakText(text, { lang: detectSpeechLang(text), onEnd: () => setIsSpeaking(false) });
  };

  const handleToggleFavorite = async () => {
    if (!result || result.results.length === 0) return;
    const seq = querySeqRef.current;
    try {
      const current = await cmdGetHistory();
      const existed = current.find((i) => i.original === result.original);
      let fav: boolean;
      if (existed) {
        fav = await cmdToggleFavorite(existed.id);
      } else {
        const topResult = result.results[0];
        const newHist: HistoryItem = {
          id: `hist_${crypto.randomUUID()}`,
          original: result.original,
          translated: result.wordDetail?.definition || topResult.translated,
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
    } catch (err) {
      console.error("Spotlight favorite toggle failed:", err);
    }
  };

  const handleCopy = async (text: string, idx: number) => {
    const seq = querySeqRef.current;
    try {
      await navigator.clipboard.writeText(text);
      if (seq !== querySeqRef.current) return;
      setCopiedIndex(idx);
      setTimeout(() => { if (seq === querySeqRef.current) setCopiedIndex(null); }, 1800);
    } catch {
      if (seq === querySeqRef.current) setError("复制失败，请选择译文后手动复制。");
    }
  };

  const handlePinResult = async () => {
    if (!result) return;
    const top = result.results[0];
    const primaryTranslated = result.wordDetail?.definition || top?.translated || result.original;
    const engineOptions = result.results.map((r) => ({
      engineName: r.engineName,
      translated: r.translated,
      sourceTier: r.sourceTier,
    }));
    try {
      await cmdOpenPin({
        id: `pin_spot_${Date.now()}`,
        title: result.original,
        blocks: [
          {
            original: result.original,
            translated: primaryTranslated,
            sourceTier: top?.sourceTier || "Spotlight",
            wordDetail: result.wordDetail || undefined,
            engineOptions: engineOptions.length > 0 ? engineOptions : undefined,
            selectedEngineName: top?.engineName,
          },
        ],
        x: Math.max(8, (typeof window !== "undefined" ? window.screenX : 0) + 120),
        y: Math.max(8, (typeof window !== "undefined" ? window.screenY : 0) + 140),
        width: 460,
        height: 520,
      });
    } catch (err) {
      console.error("Spotlight pin failed:", err);
    } finally {
      onClose();
    }
  };

  const handleOpenInMain = () => {
    if (!result) return;
    window.dispatchEvent(
      new CustomEvent("catwalk:open-in-translator", {
        detail: { text: result.original },
      })
    );
    onClose();
  };

  if (!isOpen) return null;

  const isExpanded = Boolean(result || loading || error || quickCalcResult);
  const quickSuggestions = recentTerms.length > 0 ? recentTerms : SPOTLIGHT_FALLBACK_TERMS;

  return (
    <div
      className={`fixed inset-0 z-[300] flex flex-col items-center justify-start pt-[14vh] p-4 transition-colors animate-fade-in ${
        isLight ? "bg-slate-900/20 backdrop-blur-sm" : "bg-black/60 backdrop-blur-md"
      }`}
      onClick={() => {
        if (settings.miniWindowCloseAction !== "minimize") {
          onClose();
        }
      }}
    >
      {/* 方案 C：未查词时为悬浮单行灵动胶囊，查词或触发算式/换算后弹性向下展开 */}
      <div
        data-testid="spotlight-shell"
        className={`spotlight-shell animate-spotlight-in w-full border transition-all duration-200 ${
          isExpanded
            ? "max-w-2xl rounded-[24px] p-5 space-y-4"
            : "max-w-xl rounded-full px-4 py-2"
        }`}
        style={{
          background: isLight
            ? "linear-gradient(180deg, rgba(255, 255, 255, 0.94) 0%, rgba(248, 250, 252, 0.88) 100%)"
            : "linear-gradient(180deg, rgba(28, 31, 45, 0.94) 0%, rgba(18, 20, 30, 0.92) 100%)",
          borderColor: isLight ? "rgba(255, 255, 255, 0.85)" : "rgba(255, 255, 255, 0.12)",
          boxShadow: isLight
            ? "0 24px 64px -16px rgba(15, 23, 42, 0.22), 0 8px 24px -8px rgba(15, 23, 42, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.9)"
            : "0 28px 72px -12px rgba(0, 0, 0, 0.68), 0 8px 28px -6px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.10)",
          backdropFilter: "blur(var(--glass-blur)) saturate(180%)",
          WebkitBackdropFilter: "blur(var(--glass-blur)) saturate(180%)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶部搜索输入行 */}
        <div
          className={`flex items-center space-x-3 ${
            isExpanded ? "border-b pb-3" : ""
          }`}
          style={isExpanded ? { borderColor: "var(--g-hairline)" } : undefined}
        >
          <div
            className={`flex shrink-0 items-center justify-center ${
              isExpanded ? "h-8 w-8 rounded-xl" : "h-7 w-7 rounded-full"
            }`}
            style={{ background: "var(--accent-soft)", color: "var(--accent-text)" }}
          >
            {quickCalcResult ? <Calculator className="h-4 w-4" /> : <Sparkles className="h-4 w-4" />}
          </div>
          <div className="flex-1 relative min-w-0">
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) handleSearch();
              }}
              placeholder="键入词条/短语，或算式与单位换算 (如 24px to rem、0xff)..."
              className={`w-full bg-transparent text-sm font-medium outline-none pr-7 ${
                isLight ? "text-slate-900 placeholder:text-slate-400" : "text-white placeholder:text-zinc-500"
              }`}
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  ++querySeqRef.current;
                  setLoading(false);
                  setError("");
                  setQuery("");
                  setResult(null);
                  setIsFavorite(false);
                  setCalcCopied(false);
                  inputRef.current?.focus();
                }}
                className={`absolute right-0 top-1/2 -translate-y-1/2 cursor-pointer ${
                  isLight ? "text-slate-400 hover:text-slate-700" : "text-zinc-400 hover:text-white"
                }`}
                title="清空词条"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => handleSearch()}
            disabled={loading || !query.trim()}
            className={`lg-btn lg-btn-primary !px-3.5 !py-1.5 !text-xs cursor-pointer shrink-0 ${
              !isExpanded ? "!rounded-full" : ""
            }`}
          >
            {loading ? "检索中..." : "查词"}
          </button>
          <button
            type="button"
            onClick={onClose}
            title="关闭 (Esc)"
            className={`p-1.5 rounded-full transition cursor-pointer shrink-0 ${
              isLight ? "text-slate-400 hover:text-slate-700 hover:bg-black/5" : "text-zinc-400 hover:text-white hover:bg-white/10"
            }`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* ⚡ 极速算式与单位换算器（零 eval 实时直出） */}
        {quickCalcResult && (
          <div
            data-testid="spotlight-quick-calc"
            className="flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border transition-all animate-fade-in"
            style={{
              background: isLight
                ? "linear-gradient(135deg, rgba(239, 246, 255, 0.92), rgba(245, 243, 255, 0.86))"
                : "linear-gradient(135deg, rgba(30, 58, 138, 0.24), rgba(76, 29, 149, 0.20))",
              borderColor: "var(--accent-border)",
            }}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold border"
                  style={{
                    background: "var(--accent-soft)",
                    borderColor: "var(--accent-border)",
                    color: "var(--accent-text)",
                  }}
                >
                  <Calculator className="h-3 w-3" />
                  <span>⚡ {quickCalcResult.label}</span>
                </span>
                <span className={`text-xs font-mono truncate ${isLight ? "text-slate-500" : "text-zinc-400"}`}>
                  {quickCalcResult.expression}
                </span>
              </div>
              <div className="flex items-baseline gap-2.5 flex-wrap">
                <span
                  data-testid="spotlight-quick-calc-value"
                  className={`text-2xl font-extrabold font-mono tracking-tight select-all ${
                    isLight ? "text-slate-900" : "text-white"
                  }`}
                >
                  {quickCalcResult.value}
                </span>
                {quickCalcResult.detail && (
                  <span className={`text-[11px] font-mono ${isLight ? "text-slate-500" : "text-zinc-400"}`}>
                    {quickCalcResult.detail}
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              data-testid="spotlight-quick-calc-copy"
              onClick={() => void handleCopyCalc()}
              className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition cursor-pointer active:scale-95 ${
                calcCopied
                  ? "bg-emerald-500/15 border-emerald-400/50 text-emerald-500"
                  : isLight
                    ? "bg-white/90 hover:bg-white border-slate-200/80 text-slate-700 shadow-2xs"
                    : "bg-white/[0.08] hover:bg-white/[0.14] border-white/15 text-zinc-100"
              }`}
              title="一键复制计算结果"
            >
              {calcCopied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>复制结果</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* 展开后的加载态或结果区 */}
        {error && <p role="alert" className="select-text text-xs text-rose-500">{error}</p>}
        {isExpanded && (
          <div className="animate-spotlight-expand space-y-4">
            {loading ? (
              <div className="space-y-2.5 py-2">
                <div className="flex items-center gap-1.5 text-xs font-medium" style={{ color: "var(--accent-text)" }}>
                  <Sparkles className="h-3.5 w-3.5 animate-pulse" />
                  <span>正在检索词库与多源释义...</span>
                </div>
                <div className="liquid-shimmer-bar h-5 rounded-lg w-1/2" />
                <div className="liquid-shimmer-bar h-4 rounded-md w-4/5" />
                <div className="liquid-shimmer-bar h-4 rounded-md w-2/3" />
              </div>
            ) : result ? (
              <div className="max-h-[55vh] overflow-y-auto space-y-4 pr-1 scrollbar-thin">
                {result.wordDetail && (
                  <div
                    className="p-4 rounded-2xl border space-y-2.5"
                    style={{
                      background: "var(--g-surface-2)",
                      borderColor: "var(--g-hairline)",
                    }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-lg font-extrabold tracking-tight" style={{ color: "var(--accent-text)" }}>
                            {result.original}
                          </h3>
                          <span
                            className={`text-[11px] px-2 py-0.5 rounded-full font-mono border ${
                              isLight
                                ? "bg-blue-50 border-blue-200 text-blue-700"
                                : "bg-blue-500/15 border-blue-400/30 text-sky-300"
                            }`}
                          >
                            {result.wordDetail.cgDomainNote}
                          </span>
                        </div>
                        {(result.wordDetail.phoneticUs || result.wordDetail.phoneticUk || result.wordDetail.pos) && (
                          <div className="flex items-center flex-wrap gap-2.5 text-xs font-mono" style={{ color: "var(--g-text-2)" }}>
                            {result.wordDetail.phoneticUs ? <span>美 {result.wordDetail.phoneticUs}</span> : null}
                            {result.wordDetail.phoneticUk ? <span>英 {result.wordDetail.phoneticUk}</span> : null}
                            {result.wordDetail.pos ? <span className="font-sans opacity-80">{result.wordDetail.pos}</span> : null}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                        <button
                          type="button"
                          data-testid="spotlight-speak-btn"
                          onClick={() => handleSpeech(result.original)}
                          className={`p-2 rounded-xl border transition cursor-pointer ${
                            isSpeaking ? "animate-speak-ripple bg-blue-600/20 border-blue-400 text-blue-500" : "hover:bg-[var(--g-surface-3)]"
                          }`}
                          style={
                            !isSpeaking
                              ? {
                                  background: "var(--g-surface)",
                                  borderColor: "var(--g-hairline)",
                                  color: "var(--g-text-1)",
                                }
                              : undefined
                          }
                          title="朗读词条"
                        >
                          <Volume2 className={`h-4 w-4 ${isSpeaking ? "animate-pulse" : ""}`} />
                        </button>
                        <button
                          key={starAnimKey}
                          type="button"
                          data-testid="spotlight-fav-btn"
                          onClick={handleToggleFavorite}
                          className={`p-2 rounded-xl border transition cursor-pointer ${
                            isFavorite ? "bg-amber-500/20 border-amber-400/50 text-amber-500" : "hover:bg-[var(--g-surface-3)]"
                          } ${isFavorite && starAnimKey > 0 ? "animate-star-bounce" : ""}`}
                          style={
                            !isFavorite
                              ? {
                                  background: "var(--g-surface)",
                                  borderColor: "var(--g-hairline)",
                                  color: "var(--g-text-1)",
                                }
                              : undefined
                          }
                          title={isFavorite ? "已加入生词本" : "加入生词本"}
                        >
                          <Star className={`h-4 w-4 ${isFavorite ? "fill-amber-400 text-amber-400" : ""}`} />
                        </button>
                        <button
                          type="button"
                          data-testid="spotlight-pin-btn"
                          onClick={() => void handlePinResult()}
                          className="px-2.5 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                          style={{
                            background: "var(--g-surface)",
                            borderColor: "var(--g-hairline)",
                            color: "var(--g-text-1)",
                          }}
                          title="钉到桌面贴图"
                        >
                          <Pin className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                          <span>贴图</span>
                        </button>
                        <button
                          type="button"
                          data-testid="spotlight-open-main-btn"
                          onClick={handleOpenInMain}
                          className="px-2.5 py-1.5 rounded-xl border text-xs font-medium flex items-center gap-1 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                          style={{
                            background: "var(--g-surface)",
                            borderColor: "var(--g-hairline)",
                            color: "var(--accent-text)",
                          }}
                          title="在主窗口翻译台深度翻译"
                        >
                          <ArrowUpRight className="h-3.5 w-3.5" />
                          <span>主窗深译</span>
                        </button>
                      </div>
                    </div>

                    <p className={`text-sm font-semibold leading-relaxed ${isLight ? "text-slate-900" : "text-zinc-100"}`}>
                      {result.wordDetail.definition}
                    </p>
                  </div>
                )}

                {result.results.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="text-xs font-bold flex items-center space-x-1.5" style={{ color: "var(--g-text-2)" }}>
                        <Layers className="h-3.5 w-3.5" style={{ color: "var(--accent-text)" }} />
                        <span>多源对照 ({result.results.length})</span>
                      </div>
                      {!result.wordDetail && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            data-testid="spotlight-speak-btn"
                            onClick={() => handleSpeech(result.original)}
                            className="p-1.5 rounded-lg border transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                            style={{ background: "var(--g-surface)", borderColor: "var(--g-hairline)", color: "var(--g-text-1)" }}
                            title="朗读词条"
                          >
                            <Volume2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            data-testid="spotlight-fav-btn"
                            onClick={handleToggleFavorite}
                            className={`p-1.5 rounded-lg border transition cursor-pointer ${
                              isFavorite ? "bg-amber-500/20 border-amber-400/50 text-amber-500" : "hover:bg-[var(--g-surface-3)]"
                            }`}
                            style={!isFavorite ? { background: "var(--g-surface)", borderColor: "var(--g-hairline)", color: "var(--g-text-1)" } : undefined}
                            title={isFavorite ? "已加入生词本" : "加入生词本"}
                          >
                            <Star className={`h-3.5 w-3.5 ${isFavorite ? "fill-amber-400 text-amber-400" : ""}`} />
                          </button>
                          <button
                            type="button"
                            data-testid="spotlight-pin-btn"
                            onClick={() => void handlePinResult()}
                            className="px-2 py-1 rounded-lg border text-[11px] font-medium flex items-center gap-1 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                            style={{ background: "var(--g-surface)", borderColor: "var(--g-hairline)", color: "var(--g-text-1)" }}
                            title="钉到桌面贴图"
                          >
                            <Pin className="h-3 w-3" style={{ color: "var(--accent-text)" }} />
                            <span>贴图</span>
                          </button>
                          <button
                            type="button"
                            data-testid="spotlight-open-main-btn"
                            onClick={handleOpenInMain}
                            className="px-2 py-1 rounded-lg border text-[11px] font-medium flex items-center gap-1 transition cursor-pointer hover:bg-[var(--g-surface-3)]"
                            style={{ background: "var(--g-surface)", borderColor: "var(--g-hairline)", color: "var(--accent-text)" }}
                            title="在主窗口翻译台深度翻译"
                          >
                            <ArrowUpRight className="h-3 w-3" />
                            <span>主窗深译</span>
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {result.results.map((res, idx) => (
                        <div
                          key={idx}
                          role="button"
                          tabIndex={0}
                          data-testid={`spotlight-engine-copy-${idx}`}
                          data-copied={copiedIndex === idx ? "true" : "false"}
                          onClick={() => void handleCopy(res.translated, idx)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              void handleCopy(res.translated, idx);
                            }
                          }}
                          className={`group p-3 rounded-xl border space-y-1.5 cursor-pointer transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                            copiedIndex === idx
                              ? "ring-1 ring-emerald-400/50"
                              : isLight
                                ? "hover:border-[var(--accent-border)] hover:bg-white/95"
                                : "hover:border-[var(--accent-border)] hover:bg-white/[0.06]"
                          }`}
                          style={{
                            background: copiedIndex === idx
                              ? isLight
                                ? "rgba(236, 253, 245, 0.85)"
                                : "rgba(16, 185, 129, 0.12)"
                              : "var(--g-surface-2)",
                            borderColor: copiedIndex === idx ? "rgba(52, 211, 153, 0.55)" : "var(--g-hairline)",
                          }}
                          title="复制译文"
                        >
                          <div className="flex items-center justify-between text-[11px] gap-2">
                            <span className="font-semibold truncate" style={{ color: "var(--accent-text)" }}>
                              {res.engineName}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 text-[10.5px] shrink-0 transition ${
                                copiedIndex === idx
                                  ? "text-emerald-500 font-semibold"
                                  : isLight
                                    ? "text-slate-400 group-hover:text-[var(--accent-text)]"
                                    : "text-zinc-400 group-hover:text-sky-300"
                              }`}
                            >
                              {copiedIndex === idx ? (
                                <>
                                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                                  <span>已复制</span>
                                </>
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </span>
                          </div>
                          <p className={`text-xs leading-relaxed font-medium ${isLight ? "text-slate-800" : "text-zinc-100"}`}>
                            {res.translated}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            <div
              className="flex items-center justify-between gap-2 flex-wrap text-[11px] pt-2.5 border-t"
              style={{ borderColor: "var(--g-hairline)", color: "var(--g-text-3)" }}
            >
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1">
                  <kbd
                    className={`px-1.5 py-0.5 rounded-md border font-mono text-[10px] ${
                      isLight ? "bg-slate-100/90 border-slate-200 text-slate-600" : "bg-white/[0.06] border-white/10 text-zinc-300"
                    }`}
                  >
                    Enter
                  </kbd>
                  <span>查词</span>
                </span>
                <span className="opacity-40">·</span>
                <span className="inline-flex items-center gap-1">
                  <kbd
                    className={`px-1.5 py-0.5 rounded-md border font-mono text-[10px] ${
                      isLight ? "bg-slate-100/90 border-slate-200 text-slate-600" : "bg-white/[0.06] border-white/10 text-zinc-300"
                    }`}
                  >
                    Ctrl+Shift+C
                  </kbd>
                  <span>{result ? "复制首条释义" : "复制计算结果"}</span>
                </span>
                {result && (
                  <>
                    <span className="opacity-40">·</span>
                    <span>点击引擎卡即拷</span>
                  </>
                )}
              </div>
              <span className="inline-flex items-center gap-1">
                <kbd
                  className={`px-1.5 py-0.5 rounded-md border font-mono text-[10px] ${
                    isLight ? "bg-slate-100/90 border-slate-200 text-slate-600" : "bg-white/[0.06] border-white/10 text-zinc-300"
                  }`}
                >
                  Esc
                </kbd>
                <span>关闭</span>
              </span>
            </div>
          </div>
        )}
      </div>

      {/* 剪贴板快捷查词胶囊（仅非空且 <= 120 字符时展示） */}
      {!isExpanded && clipboardText && (
        <div
          className="mt-2.5 max-w-xl w-full flex justify-center animate-fade-in"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            data-testid="spotlight-clipboard-chip"
            onClick={() => handleSearch(clipboardText)}
            className="inline-flex items-center gap-1.5 max-w-full px-3 py-1 rounded-full text-xs font-medium border transition-all duration-150 cursor-pointer hover:-translate-y-0.5 active:scale-95 backdrop-blur-md shadow-sm"
            style={{
              background: isLight ? "rgba(239,246,255,0.92)" : "rgba(30,58,138,0.45)",
              borderColor: "var(--accent-border)",
              color: isLight ? "#1d4ed8" : "#bfdbfe",
            }}
            title={`一键粘贴并查询：${clipboardText}`}
          >
            <Clipboard className="h-3 w-3 shrink-0" />
            <span className="truncate">
              📋 粘贴查词: &quot;{clipboardText.length > 36 ? `${clipboardText.slice(0, 36)}…` : clipboardText}&quot;
            </span>
          </button>
        </div>
      )}

      {/* 最近快译持久化胶囊条（输入框为空且存在最近 8 条记录时展示） */}
      {!isExpanded && !query.trim() && savedRecentTerms.length > 0 && (
        <div
          data-testid="spotlight-recent-bar"
          className="mt-2.5 max-w-xl w-full flex flex-wrap items-center justify-center gap-1.5 animate-fade-in"
          onClick={(e) => e.stopPropagation()}
        >
          <span
            className="text-[11px] font-medium flex items-center gap-1 mr-0.5"
            style={{ color: isLight ? "rgba(255,255,255,0.92)" : "var(--g-text-3)" }}
          >
            <Clock className="h-3 w-3" />
            <span>最近快译:</span>
          </span>
          {savedRecentTerms.map((term) => (
            <button
              key={term}
              type="button"
              onClick={() => handleSearch(term)}
              className="px-2.5 py-1 rounded-full text-[11.5px] font-medium border transition-all duration-150 cursor-pointer hover:-translate-y-0.5 active:scale-95 backdrop-blur-md max-w-[160px] truncate"
              style={{
                background: isLight ? "rgba(255,255,255,0.88)" : "rgba(26,29,42,0.84)",
                borderColor: "var(--g-border)",
                color: isLight ? "#0f172a" : "#e2e8f0",
              }}
              title={`点击瞬查：${term}`}
            >
              {term}
            </button>
          ))}
          <button
            type="button"
            data-testid="spotlight-recent-clear"
            onClick={handleClearRecent}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10.5px] font-medium border transition-all duration-150 cursor-pointer hover:text-rose-500 active:scale-95 backdrop-blur-md"
            style={{
              background: isLight ? "rgba(255,255,255,0.72)" : "rgba(24,26,38,0.72)",
              borderColor: "var(--g-hairline)",
              color: isLight ? "#64748b" : "#94a3b8",
            }}
            title="清空最近快译历史"
          >
            <Trash2 className="h-3 w-3" />
            <span>清空</span>
          </button>
        </div>
      )}

      {/* 未展开时的轻量悬浮联想标签条（贴合单行胶囊下方，点按瞬查） */}
      {!isExpanded && savedRecentTerms.length === 0 && (
        <div
          data-testid="spotlight-quick-chips"
          className="mt-3 max-w-xl w-full flex flex-wrap items-center justify-center gap-1.5 animate-fade-in"
          onClick={(e) => e.stopPropagation()}
        >
          <span
            className="text-[11px] font-medium flex items-center gap-1 mr-1"
            style={{ color: isLight ? "rgba(255,255,255,0.9)" : "var(--g-text-3)" }}
          >
            {recentTerms.length > 0 ? <Clock className="h-3 w-3" /> : <Search className="h-3 w-3" />}
            <span>{recentTerms.length > 0 ? "最近:" : "热词:"}</span>
          </span>
          {quickSuggestions.map((term) => (
            <button
              key={term}
              type="button"
              onClick={() => handleSearch(term)}
              className="px-2.5 py-1 rounded-full text-[11.5px] font-medium border transition-all duration-150 cursor-pointer hover:-translate-y-0.5 active:scale-95 backdrop-blur-md"
              style={{
                background: isLight ? "rgba(255,255,255,0.82)" : "rgba(24,26,38,0.78)",
                borderColor: "var(--g-border)",
                color: isLight ? "#0f172a" : "#e2e8f0",
              }}
            >
              {term}
            </button>
          ))}
          <span
            className="text-[10.5px] font-mono ml-1 px-2 py-0.5 rounded-full border backdrop-blur-md"
            style={{
              background: isLight ? "rgba(255,255,255,0.68)" : "rgba(24,26,38,0.65)",
              borderColor: "var(--g-hairline)",
              color: isLight ? "#334155" : "var(--g-text-3)",
            }}
          >
            Esc 退出
          </span>
        </div>
      )}
    </div>
  );
};
