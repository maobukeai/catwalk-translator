import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import {
  Languages,
  ArrowRightLeft,
  Copy,
  Check,
  Volume2,
  X,
  Clipboard,
  RotateCcw,
  Layers,
  ChevronLeft,
  ChevronRight,
  Globe,
  Hexagon,
  BookOpen,
  PawPrint,
  Brain,
  Zap,
  Bird,
  Bot,
  Snowflake,
  Sparkles,
  Pin,
  Image as ImageIcon,
  Settings,
  Flame,
  MessageSquare,
  AlertCircle,
  Briefcase,
  Wrench,
  ChevronUp,
  ChevronDown,
  Loader2,
  Eye,
  Type,
  Maximize2,
  FileText,
  Download,
  Pencil,
  ZoomIn,
  ZoomOut,
  Tag,
  Code2,
  Bookmark,
  Trash2,
  Search,
  Minimize2,
  Plus,
  ArrowUpRight,
} from "lucide-react";
import * as tauriService from "../../services/tauri";
import { isTauri, cmdUniversalTranslate, cmdTranslatePhrasesStyled, detectLanguage, saveTranslationHistory, cmdImageOcrTranslate, cmdOpenPin } from "../../services/tauri";
import { exportTranslationImage } from "../../services/exportImage";
import { tryDownloadText } from "../../services/textExport";
import { BilingualExportButton } from "./BilingualExportButton";
import { composeTranslatedImageDataUrl, dataUrlToBlob } from "../../services/composeTranslatedImage";
import { diffTokens, type DiffToken } from "../../services/textDiffHighlight";
import {
  parseSubtitleTimeline,
  subtitleTranslationSource,
  extractAlignedSubtitleParagraphs,
  alignTranslatedCues,
  formatTranslatedSubtitle,
  formatBilingualSubtitle,
  buildSubtitleExportFilename,
  type SubtitleDocument,
} from "../../services/subtitleTranslator";
import { hasUsableTranslation } from "../../services/pipelineDiagnostics";
import { speakText } from "../../services/tts";
import { detectSpeechLang } from "../../services/langDetect";
import type { ImageTranslateResponse } from "../../services/tauri";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { DEFAULT_SETTINGS, isConfiguredLlm } from "../../services/defaultSettings";
import { useAppTheme } from "../../hooks/useAppTheme";
import { buildCaptureEngineChoices, buildImageTranslateEngineChoices, isLlmChannelReady } from "../../services/engineOptions";
import { toTranslucentBg, toSolidBg, isLightBg, getCardTextColor } from "../Overlay/OverlayBlockCard";
import type {
  AppSettings,
  LanguageCode,
  LanguageOption,
  UniversalTranslationResponse,
  MultiEngineTranslation,
  AiDeepTranslationAnalysis,
  AiStyleRewrite,
  AiVocabularyItem,
  LlmConfig,
  UserGlossaryEntry,
} from "../../services/types";
import { LanguageDropdown } from "./LanguageDropdown";
import { TranslationStyleDropdown } from "./TranslationStyleDropdown";
import { GlassSelect } from "../Common/GlassSelect";
import { useSlidingIndicator } from "../../hooks/useSlidingIndicator";
import { SlidingHighlight } from "../Common/SlidingHighlight";

function hasTranslatedMain(response: UniversalTranslationResponse) {
  const matching = response.engines.filter((e) => e.translated === response.mainTranslation);
  return Boolean(response.mainTranslation.trim()) &&
    (matching.length ? matching : response.engines).some(hasUsableTranslation);
}

function isCompletedTranslation(engine: MultiEngineTranslation | undefined): engine is MultiEngineTranslation {
  return !!engine && engine.sourceTier !== 'LLM (Generating)' && hasUsableTranslation(engine);
}

function getCompletedTranslation(response: UniversalTranslationResponse): MultiEngineTranslation | undefined {
  const usableEngines = response.engines.filter(isCompletedTranslation);
  return usableEngines.find((engine) => engine.translated === response.mainTranslation) ?? usableEngines[0];
}

function saveMainTranslation(original: string, response: UniversalTranslationResponse, autoFavorite?: boolean) {
  const tier = response.engines.find((engine) =>
    engine.translated === response.mainTranslation && isCompletedTranslation(engine)
  )?.sourceTier || 'Online Fallback';
  return saveTranslationHistory(original, response.mainTranslation, tier, autoFavorite ? 'auto' : false);
}

export const SUPPORTED_DOC_EXTENSIONS = [
  '.txt', '.md', '.markdown', '.srt', '.vtt', '.ass', '.ssa', '.lrc',
  '.csv', '.tsv', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.html', '.htm', '.log', '.rst', '.tex', '.po',
  '.py', '.js', '.ts', '.tsx', '.jsx', '.rs', '.c', '.cpp', '.h', '.cs', '.java', '.go',
] as const;
export const MAX_IMPORTED_DOC_CHARS = 20_000;

export interface ParsedDocumentResult {
  text: string;
  truncated: boolean;
  originalLength: number;
  isSubtitle: boolean;
  subtitleDoc: SubtitleDocument | null;
}

export function isSupportedDocFile(file: Pick<File, 'name'>): boolean {
  const lower = (file.name || '').toLowerCase();
  return SUPPORTED_DOC_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** 纯函数文档与字幕解析器：智能清洗 .srt/.vtt 时间轴与序号，并对超长文本做安全截断 */
export function parseImportedDocumentContent(
  filename: string,
  rawContent: string,
  maxChars: number = MAX_IMPORTED_DOC_CHARS
): ParsedDocumentResult {
  const lower = (filename || '').toLowerCase();
  const isSubtitle = lower.endsWith('.srt') || lower.endsWith('.vtt');
  const timeline = isSubtitle ? parseSubtitleTimeline(filename, rawContent) : null;
  const cleaned = timeline
    ? subtitleTranslationSource(timeline)
    : (rawContent || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  const originalLength = cleaned.length;
  const truncated = originalLength > maxChars;
  const preview = truncated ? cleaned.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '') : cleaned;
  return {
    text: preview,
    truncated,
    originalLength,
    isSubtitle,
    subtitleDoc: timeline,
  };
}

export { buildBilingualMarkdown } from "../../services/textExport";

const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const LIST_ITEM_PREFIX_RE = /^(?:[-*•·▪▸‣◦]|\d+[.)、]|[a-zA-Z][.)])\s+/;

/**
 * 纯函数 PDF / 论文断行净化器：
 * - 保留空行分段（\n\n）与列表项行首（- / • / 1. 等）
 * - 自动缝合英文行尾断词连字符（word-\nwrap → wordwrap）
 * - 智能合并段落内硬换行（中文接中文不加空格，英文接英文加单空格）
 */
export function cleanPdfLineBreaks(text: string): string {
  if (!text) return '';
  const normalized = text.replace(/\r\n?/g, '\n');
  const rawParagraphs = normalized.split(/\n[ \t]*\n+/);
  const cleanedParagraphs: string[] = [];

  for (const para of rawParagraphs) {
    const rawLines = para.split('\n');
    const mergedLines: string[] = [];

    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (mergedLines.length === 0) {
        mergedLines.push(line);
        continue;
      }

      if (LIST_ITEM_PREFIX_RE.test(line)) {
        mergedLines.push(line);
        continue;
      }

      const prev = mergedLines[mergedLines.length - 1];
      if (/[A-Za-z]-$/.test(prev) && /^[A-Za-z]/.test(line)) {
        mergedLines[mergedLines.length - 1] = prev.slice(0, -1) + line;
        continue;
      }

      const lastChar = prev[prev.length - 1] || '';
      const firstChar = line[0] || '';
      const joinWithSpace = !CJK_CHAR_RE.test(lastChar) && !CJK_CHAR_RE.test(firstChar);
      mergedLines[mergedLines.length - 1] = joinWithSpace ? `${prev} ${line}` : `${prev}${line}`;
    }

    if (mergedLines.length > 0) {
      cleanedParagraphs.push(mergedLines.join('\n'));
    }
  }

  return cleanedParagraphs.join('\n\n');
}

/**
 * 纯函数空格与空行压缩器：
 * - 收敛网页/PDF 复制产生的多余连续空行（>=3 个换行折叠为标准分段 \n\n）
 * - 收敛行内连续半角/全角/不间断空格与制表符，并清理行首尾多余空白
 */
export function compactWhitespace(text: string): string {
  if (!text) return '';
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[\t \u00A0\u3000]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const TRANSLATOR_SNIPPETS_STORAGE_KEY = 'catwalk_translator_snippets_v1';

export interface TranslatorSnippet {
  id: string;
  title: string;
  content: string;
  createdAt: number;
}

export const DEFAULT_TRANSLATOR_SNIPPETS: TranslatorSnippet[] = [
  {
    id: 'preset_cg_shader',
    title: 'CG 材质节点说明',
    content:
      'Subsurface Scattering controls how light penetrates and diffuses beneath a translucent surface such as skin, wax, or marble.',
    createdAt: 1700000001000,
  },
  {
    id: 'preset_business_followup',
    title: '商务邮件礼貌跟进',
    content:
      'Hi team,\n\nJust following up on our previous discussion. Could you please share the latest timeline and next steps?\n\nBest regards,',
    createdAt: 1700000002000,
  },
  {
    id: 'preset_code_review',
    title: '代码评审意见模板',
    content:
      'This implementation looks clean overall. Could we add edge-case unit tests and clarify the error handling path before merging?',
    createdAt: 1700000003000,
  },
];

export function loadTranslatorSnippets(): TranslatorSnippet[] {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_TRANSLATOR_SNIPPETS;
    const raw = localStorage.getItem(TRANSLATOR_SNIPPETS_STORAGE_KEY);
    if (!raw) return DEFAULT_TRANSLATOR_SNIPPETS;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_TRANSLATOR_SNIPPETS;
    const valid = parsed
      .filter(
        (item): item is TranslatorSnippet =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          typeof item.title === 'string' &&
          typeof item.content === 'string' &&
          item.content.trim().length > 0
      )
      .map((item) => ({
        id: item.id,
        title: item.title.trim() || item.content.trim().slice(0, 18),
        content: item.content,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      }));
    return valid;
  } catch {
    return DEFAULT_TRANSLATOR_SNIPPETS;
  }
}

export function saveTranslatorSnippets(snippets: TranslatorSnippet[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(TRANSLATOR_SNIPPETS_STORAGE_KEY, JSON.stringify(snippets));
  } catch (err) {
    console.warn('保存常用短语失败:', err);
  }
}

export interface BilingualPair {
  source: string;
  translated: string;
}

function splitSentencesSmart(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const matches = trimmed.match(/[^.!?。！？；;\n]+(?:[.!?。！？；;]+|$)/g);
  if (!matches) return [trimmed];
  return matches.map((s) => s.trim()).filter(Boolean);
}

/** 将原文与译文按段落或句子优雅配对，供译文栏双语对照模式展示 */
export function buildBilingualPairs(source: string, translated: string): BilingualPair[] {
  const srcTrim = (source || '').trim();
  const transTrim = (translated || '').trim();
  if (!srcTrim && !transTrim) return [];

  const srcParas = srcTrim.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const transParas = transTrim.split(/\n+/).map((s) => s.trim()).filter(Boolean);

  let srcSegments = srcParas;
  let transSegments = transParas;

  if (srcParas.length <= 1 && transParas.length <= 1) {
    const srcSents = splitSentencesSmart(srcTrim);
    const transSents = splitSentencesSmart(transTrim);
    if (srcSents.length > 1 || transSents.length > 1) {
      srcSegments = srcSents;
      transSegments = transSents;
    }
  }

  const count = Math.max(srcSegments.length, transSegments.length);
  const pairs: BilingualPair[] = [];
  for (let i = 0; i < count; i++) {
    pairs.push({
      source: srcSegments[i] || '',
      translated: transSegments[i] || '',
    });
  }
  return pairs;
}

const MAX_TRANSLATION_LRU_ENTRIES = 80;

export interface TranslatorTextStats {
  chars: number;
  words: number;
  lines: number;
}

/** 实时文本统计：精确统计字符数、词数（兼容中英文混排）与行数 */
export function computeTextStats(text: string): TranslatorTextStats {
  if (!text) return { chars: 0, words: 0, lines: 0 };
  const chars = text.length;
  const lines = text.replace(/\r\n?/g, '\n').split('\n').length;
  const tokenMatches = text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g);
  const words = tokenMatches
    ? tokenMatches.length
    : text.trim()
    ? text.trim().split(/\s+/).length
    : 0;
  return { chars, words, lines };
}

export interface NamingCaseVariants {
  source: string;
  camelCase: string;
  PascalCase: string;
  snake_case: string;
  CONSTANT_CASE: string;
  'kebab-case': string;
}

const NAMING_CASE_KEYS: ReadonlyArray<keyof Omit<NamingCaseVariants, 'source'>> = [
  'camelCase',
  'PascalCase',
  'snake_case',
  'CONSTANT_CASE',
  'kebab-case',
];

function extractNamingTokens(raw: string): string[] | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.length > 60 || trimmed.includes('\n')) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _\-./]*$/.test(trimmed)) return null;
  if (!/[A-Za-z]/.test(trimmed)) return null;

  const spaced = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const tokens = spaced
    .split(/[\s_\-./]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);

  if (tokens.length < 1 || tokens.length > 6) return null;
  return tokens;
}

/** 开发者 / CG 命名格式转换：对短词组或标识符（1-60 字符、≤6 个英文词）生成 5 种常见命名格式 */
export function buildNamingCaseVariants(
  sourceText: string,
  translationText: string
): NamingCaseVariants | null {
  const srcTokens = extractNamingTokens(sourceText);
  const tokens = srcTokens ?? extractNamingTokens(translationText);
  if (!tokens) return null;
  const candidateSource = srcTokens ? sourceText.trim() : translationText.trim();
  const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : '');
  return {
    source: candidateSource,
    camelCase: tokens[0] + tokens.slice(1).map(cap).join(''),
    PascalCase: tokens.map(cap).join(''),
    snake_case: tokens.join('_'),
    CONSTANT_CASE: tokens.map((t) => t.toUpperCase()).join('_'),
    'kebab-case': tokens.join('-'),
  };
}

interface NormalizedGlossaryTerm {
  id: string;
  source: string;
  target: string;
  category: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchGlossaryTerms(
  sourceText: string,
  terms: readonly NormalizedGlossaryTerm[],
  maxHits = 12
): NormalizedGlossaryTerm[] {
  const text = (sourceText || '').trim();
  if (!text || terms.length === 0) return [];
  const lowerText = text.toLowerCase();

  const seen = new Set<string>();
  const hits: { item: NormalizedGlossaryTerm; pos: number }[] = [];

  for (const item of terms) {
    const src = item.source.trim();
    const tgt = item.target.trim();
    if (!src || !tgt) continue;
    const lowerSrc = src.toLowerCase();
    if (seen.has(lowerSrc)) continue;

    let pos = -1;
    const isShortAscii = src.length <= 3 && /^[A-Za-z0-9]+$/.test(src);
    if (isShortAscii) {
      const re = new RegExp(`(^|[^A-Za-z0-9])(${escapeRegExp(src)})(?=$|[^A-Za-z0-9])`, 'i');
      const m = re.exec(text);
      if (m) {
        pos = m.index + (m[1]?.length || 0);
      }
    } else {
      pos = lowerText.indexOf(lowerSrc);
    }

    if (pos >= 0) {
      seen.add(lowerSrc);
      hits.push({ item: { ...item, source: src, target: tgt }, pos });
    }
  }

  hits.sort((a, b) => a.pos - b.pos || b.item.source.length - a.item.source.length);
  return hits.slice(0, maxHits).map((h) => h.item);
}

function buildCompactTermDraft(raw: string): string {
  const firstLine =
    (raw || '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) || '';
  return firstLine.length > 80 ? firstLine.slice(0, 80).trim() : firstLine;
}

function buildTranslationCacheKey(
  trimmed: string,
  src: LanguageCode,
  tgt: LanguageCode,
  style: string | undefined,
  preset: string | undefined,
  prefEngine: string
): string {
  return [
    trimmed,
    src,
    tgt,
    style || 'free',
    preset || 'auto',
    prefEngine || 'auto',
  ].join('\u0000');
}

function isCacheableTranslationResponse(res: UniversalTranslationResponse | null | undefined): res is UniversalTranslationResponse {
  if (!res || !hasTranslatedMain(res)) return false;
  if (!Array.isArray(res.engines) || res.engines.length === 0) return false;
  return res.engines.every(
    (e) =>
      e.sourceTier !== 'Online (Retry)' &&
      e.sourceTier !== 'LLM (Generating)' &&
      !e.engineName.includes('⚡')
  );
}

function clampZoomScale(scale: number): number {
  return Math.round(Math.min(3.0, Math.max(0.5, scale)) * 100) / 100;
}

async function readDocumentBytes(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error || new Error('读取文档失败'));
    reader.onabort = () => reject(new Error('文档读取已取消'));
    reader.readAsArrayBuffer(file);
  });
}

async function readFileAsText(file: File): Promise<string> {
  const bytes = new Uint8Array(await readDocumentBytes(file));
  const utf16Encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : null;
  const hasUtf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let text: string;
  try {
    text = new TextDecoder(utf16Encoding ?? 'utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (utf16Encoding || hasUtf8Bom) throw error;
    // Windows Chinese text and older subtitle files may use GBK/GB18030 without a BOM.
    text = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
  if (text.includes('\u0000')) throw new Error('文档包含二进制数据');
  return text;
}

/** 汉化与精简来源渠道标签，让用户对当前使用的具体模型一目了然 */
export function formatSourceTier(tier?: string): { label: string; isLlm: boolean; isDict: boolean } {
  if (!tier) return { label: '智能通道', isLlm: false, isDict: false };
  const lower = tier.toLowerCase();
  if (lower.includes('llm') || lower.includes('ai') || lower.includes('deepseek') || lower.includes('gpt') || lower.includes('claude') || lower.includes('qwen')) {
    const clean = tier.replace(/LLM API\s*/i, '').replace(/[()]/g, '').trim();
    return { label: clean ? `AI: ${clean}` : 'AI 大模型', isLlm: true, isDict: false };
  }
  if (lower.includes('dict') || lower.includes('词库') || lower.includes('ecdict') || lower.includes('术语') || lower.includes('cg')) {
    const clean = tier.replace(/Preset\s*/i, '').replace(/[()]/g, '').trim();
    return { label: clean || '专业词库', isLlm: false, isDict: true };
  }
  if (lower.includes('fallback') || lower.includes('online')) {
    return { label: '在线通道', isLlm: false, isDict: false };
  }
  if (lower.includes('google')) return { label: 'Google 翻译', isLlm: false, isDict: false };
  if (lower.includes('bing')) return { label: '微软 Bing', isLlm: false, isDict: false };
  if (lower.includes('youdao') || lower.includes('有道')) return { label: '网易有道', isLlm: false, isDict: false };
  if (lower.includes('deepl')) return { label: 'DeepL 翻译', isLlm: false, isDict: false };
  return { label: tier, isLlm: false, isDict: false };
}

/** 批量图片翻译队列中的单张图片条目 */
interface ImageQueueItem {
  id: string;
  name: string;
  dataUrl: string;
  result: ImageTranslateResponse | null;
  error: string | null;
  isTranslating?: boolean;
}

interface DualPaneTranslatorProps {
  settings: AppSettings;
  initialText?: string;
  onOpenSettings?: () => void;
}

/** 引擎 → lucide 图标映射（取代旧 emoji 徽章，统一苹果极简视觉） */
function getEngineIcon(shortName: string): React.ElementType {
  const n = shortName || '';
  if (n.includes('AI') || n.includes('LLM') || n.includes('深度翻译')) return Bot;
  if (n.includes('Lingva')) return Globe;
  if (n.includes('Google')) return Globe;
  if (n.includes('Bing')) return Hexagon;
  if (n.includes('有道')) return BookOpen;
  if (n.includes('大模型') || n.includes('文心')) return Bot;
  if (n.includes('百度')) return PawPrint;
  if (n.includes('MyMemory')) return Brain;
  if (n.includes('DeepL')) return Zap;
  if (n.includes('腾讯')) return Bird;
  if (n.includes('彩云')) return Sparkles;
  if (n.includes('Urban') || n.includes('俚语')) return MessageSquare;
  if (n.includes('火山')) return Flame;
  if (n.includes('Yandex')) return Globe;
  if (n.includes('CG') || n.includes('词库')) return Snowflake;
  return Sparkles;
}

export const SUPPORTED_LANGUAGES: LanguageOption[] = [
  { code: "auto", name: "自动检测语种" },
  { code: "zh-CN", name: "简体中文 (Chinese)" },
  { code: "zh-TW", name: "繁体中文 (Chinese Traditional)" },
  { code: "en", name: "英语 (English)" },
  { code: "ja", name: "日语 (日本語)" },
  { code: "ko", name: "韩语 (한국어)" },
  { code: "fr", name: "法语 (Français)" },
  { code: "de", name: "德语 (Deutsch)" },
  { code: "es", name: "西班牙语 (Español)" },
  { code: "ru", name: "俄语 (Русский)" },
  { code: "it", name: "意大利语 (Italiano)" },
  { code: "pt", name: "葡萄牙语 (Português)" },
  { code: "nl", name: "荷兰语 (Nederlands)" },
  { code: "pl", name: "波兰语 (Polski)" },
  { code: "ar", name: "阿拉伯语 (العربية)" },
  { code: "th", name: "泰语 (ไทย)" },
  { code: "vi", name: "越南语 (Tiếng Việt)" },
  { code: "id", name: "印尼语 (Bahasa Indonesia)" },
  { code: "tr", name: "土耳其语 (Türkçe)" },
  { code: "hi", name: "印地语 (हिन्दी)" },
  { code: "uk", name: "乌克兰语 (Українська)" },
  { code: "sv", name: "瑞典语 (Svenska)" },
  { code: "cs", name: "捷克语 (Čeština)" },
  { code: "el", name: "希腊语 (Ελληνικά)" },
  { code: "he", name: "希伯来语 (עברי特)" },
  { code: "da", name: "丹麦语 (Dansk)" },
  { code: "fi", name: "芬兰语 (Suomi)" },
  { code: "no", name: "挪威语 (Norsk)" },
  { code: "hu", name: "匈牙利语 (Magyar)" },
  { code: "ro", name: "罗马尼亚语 (Română)" },
];

export interface MultiLangOption {
  code: LanguageCode;
  label: string;
}

export const MULTILANG_MATRIX_OPTIONS: MultiLangOption[] = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'de', label: '德语' },
  { code: 'fr', label: '法语' },
  { code: 'es', label: '西班牙语' },
  { code: 'ru', label: '俄语' },
  { code: 'zh-TW', label: '繁體中文' },
];

export const DEFAULT_MULTILANG_TARGETS: LanguageCode[] = ['zh-CN', 'en', 'ja'];

export interface MultiLangCardResult {
  status: 'idle' | 'loading' | 'done' | 'error';
  translated: string;
  engineName?: string;
  latencyMs?: number;
  error?: string;
}

function getCompletedMultiLangText(entry: MultiLangCardResult | undefined): string {
  return entry?.status === 'done' ? entry.translated.trim() : '';
}

export function buildMultiLangI18nJson(
  source: string,
  targets: LanguageCode[],
  results: Record<string, MultiLangCardResult>
): string {
  const translations: Record<string, string> = {};
  for (const code of targets) {
    const translated = getCompletedMultiLangText(results[code]);
    if (translated) translations[code] = translated;
  }
  return JSON.stringify(
    {
      source: source.trim(),
      translations,
    },
    null,
    2
  );
}

export function buildMultiLangMarkdownTable(
  source: string,
  targets: LanguageCode[],
  results: Record<string, MultiLangCardResult>
): string {
  const escapeCell = (val: string) =>
    val.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br/>').trim();
  const lines = [
    `> 原文：${source.trim()}`,
    '',
    '| 语种 | 代码 | 译文 |',
    '| --- | --- | --- |',
  ];
  for (const code of targets) {
    const opt = MULTILANG_MATRIX_OPTIONS.find((o) => o.code === code);
    const label = opt?.label || code;
    const translated = getCompletedMultiLangText(results[code]) || '—';
    lines.push(`| ${escapeCell(label)} | \`${code}\` | ${escapeCell(translated)} |`);
  }
  return lines.join('\n');
}

export function resolveBackTranslateTargetLang(
  sourceLang: LanguageCode,
  detectedLang: LanguageCode | undefined,
  sourceText: string,
  targetLang: LanguageCode
): LanguageCode {
  if (sourceLang && sourceLang !== 'auto') {
    return sourceLang;
  }
  if (detectedLang && detectedLang !== 'auto' && detectedLang !== targetLang) {
    return detectedLang;
  }
  if (sourceText.trim()) {
    const { detected } = detectLanguage(sourceText.trim());
    if (detected && detected !== 'auto' && detected !== targetLang) {
      return detected;
    }
  }
  return targetLang === 'zh-CN' || targetLang === 'zh-TW' ? 'en' : 'zh-CN';
}

function getShortEngineName(fullName: string): string {
  if (!fullName) return '';
  if (fullName.includes('AI') || fullName.includes('LLM') || fullName.includes('深度翻译')) {
    const match = fullName.match(/[\(（](.*?)[\)）]/);
    const label = match ? match[1].trim() : 'AI';
    return `${label} 深度翻译`;
  }
  if (fullName.includes('Lingva')) return 'Lingva';
  if (fullName.includes('Google') || fullName.includes('谷歌')) return 'Google';
  if (fullName.includes('Bing') || fullName.includes('微软')) return 'Bing';
  if (fullName.includes('有道')) return '有道';
  if (fullName.includes('大模型') || fullName.includes('文心')) return '百度大模型';
  if (fullName.includes('Baidu') || fullName.includes('百度')) return '百度';
  if (fullName.includes('MyMemory')) return 'MyMemory';
  if (fullName.includes('DeepL')) return 'DeepL';
  if (fullName.includes('腾讯') || fullName.includes('Transmart')) return '腾讯';
  if (fullName.includes('彩云')) return '彩云';
  if (fullName.includes('Urban') || fullName.includes('俚语')) return 'Urban 俚语';
  if (fullName.includes('火山')) return '火山翻译';
  if (fullName.includes('Yandex')) return 'Yandex';
  if (fullName.includes('词库') || fullName.includes('Preset')) return 'CG 词库';
  return fullName.replace(/（.*?）|\(.*?\)/g, '').trim();
}

function isCgTermSource(sourceTier?: string, engineName?: string): boolean {
  const s = `${sourceTier || ''} ${engineName || ''}`.toLowerCase();
  return (
    s.includes('preset') ||
    s.includes('custom_dict') ||
    s.includes('cg') ||
    s.includes('blender') ||
    s.includes('substance') ||
    s.includes('unity') ||
    s.includes('unreal') ||
    s.includes('maya') ||
    s.includes('houdini') ||
    s.includes('3d') ||
    s.includes('词库') ||
    s.includes('词典')
  );
}

function getCgSoftwareHint(original: string, translated: string): string {
  const term = (original || '').toLowerCase();
  if (term.includes('bsdf') || term.includes('principled')) {
    return 'Blender Shader Editor / 材质节点：基于物理属性的能量守恒 Principled BSDF 主着色器。';
  }
  if (term.includes('subsurface') || term.includes('sss')) {
    return '3D 节点材质：次表面散射，用于仿真玉石、皮肤、蜡质等半透明介质内部漫射。';
  }
  if (term.includes('roughness') || term.includes('rough')) {
    return '3D PBR 材质规范：粗糙度通道（0.0 镜面高光 ~ 1.0 漫反射）。';
  }
  if (term.includes('metallic') || term.includes('metalness')) {
    return '3D PBR 材质规范：金属度遮罩（非金属 0.0 ~ 导电金属 1.0）。';
  }
  if (term.includes('normal') || term.includes('bump')) {
    return '3D 视口与渲染：法线贴图 / 凹凸凹陷细节高阶着色计算。';
  }
  if (term.includes('ambient') || term.includes('occlusion') || term.includes('ao')) {
    return '3D 视口与烘焙：环境光遮蔽（AO），计算缝隙角落暗部遮挡。';
  }
  if (term.includes('albedo') || term.includes('diffuse')) {
    return '3D PBR 材质规范：基础物理原色 / 漫反射色彩贴图。';
  }
  if (term.includes('uv') || term.includes('unwrap')) {
    return '3D 建模与纹理：UV 展开 / 纹理坐标映射平面拆分。';
  }
  if (term.includes('bake') || term.includes('baking')) {
    return 'Substance / Blender 纹理烘焙：将高模细节与光照贴图渲染导出至低模贴图。';
  }
  return `通用 3D/CG 软件（Blender, Substance Painter, Maya, Unity）标准专业定名；英文 "${original || 'Term'}" 对应行业规范译名 "${translated || '译名'}"。`;
}

function normalizeForcedEngineKey(pref: string): string {
  if (pref === '百度大模型') return 'baidu_llm';
  if (pref === '百度') return 'baidu';
  if (pref === 'CG 词库') return 'dict';
  if (pref === '离线词库') return 'offline';
  if (pref === '火山翻译') return 'volcengine';
  if (pref === 'Lingva') return 'lingva';
  return pref;
}

function isLlmChannelName(
  name: string,
  llmConfigs?: LlmConfig[],
  llmConfig?: LlmConfig | null
): boolean {
  const lower = (name || '').toLowerCase();
  if (!lower || lower === 'auto') return false;
  if (lower.includes('深度翻译') || lower.includes('ai') || lower.includes('llm')) {
    return true;
  }
  const pool = llmConfigs && llmConfigs.length > 0 ? llmConfigs : llmConfig ? [llmConfig] : [];
  return pool.some(
    (c) =>
      (c.model && lower.includes(c.model.toLowerCase())) ||
      (c.provider && lower.includes(c.provider.toLowerCase()))
  );
}

interface ImageTranslateCardViewerProps {
  item: ImageQueueItem;
  viewMode: 'overlay' | 'original' | 'bilingual' | 'text';
  isLight: boolean;
  copiedBlockIndex: string | null;
  onCopyBlock: (blockKey: string, text: string) => void;
  hoveredBlockKey: string | null;
  onHoverBlock: (blockKey: string | null) => void;
  onOpenZoom?: (item: ImageQueueItem) => void;
  isModal?: boolean;
}

/** 统一的图片翻译卡片/大图模态框渲染器：支持原位覆写、双语对照、纯原图切换与自适应折行防截断 */
const ImageTranslateCardViewer: React.FC<ImageTranslateCardViewerProps> = ({
  item,
  viewMode,
  isLight,
  copiedBlockIndex,
  onCopyBlock,
  hoveredBlockKey,
  onHoverBlock,
  onOpenZoom,
  isModal = false,
}) => {
  return (
    <div
      className={`relative w-full overflow-hidden block select-none ${!isModal && onOpenZoom ? 'cursor-zoom-in' : ''}`}
      style={{ containerType: 'inline-size' }}
      onClick={() => {
        if (!isModal && onOpenZoom) {
          onOpenZoom(item);
        }
      }}
      title={!isModal ? "点击图片放大查看完整高清译文与原位覆写" : undefined}
    >
      {/* 底层原始图片：设置 pointer-events-none 彻底禁止 Edge/WebView2 注入右下角伪放大浮标 */}
      <img
        src={item.dataUrl}
        alt={item.name}
        className={`w-full h-auto block select-none pointer-events-none ${isModal ? 'max-h-[75vh] object-contain mx-auto' : ''}`}
        draggable={false}
        data-edge-no-hover="true"
      />

      {/* 右上角快捷放大查看大图（常显微件，点击进入原位大图查看器） */}
      {!isModal && onOpenZoom && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenZoom(item);
          }}
          className={`absolute top-2 right-2 flex items-center gap-1 px-2 py-1 rounded-lg backdrop-blur-md opacity-90 hover:opacity-100 transition-opacity cursor-pointer shadow-md z-30 ${
            isLight ? 'bg-white/95 text-slate-700 hover:bg-white border border-slate-200/80 shadow-slate-900/10' : 'bg-black/75 text-zinc-200 hover:bg-black/90 border border-white/15'
          }`}
          title="查看大图"
        >
          <Maximize2 className="h-3.5 w-3.5 text-sky-500" />
          <span className="text-[10.5px] font-semibold">大图</span>
        </button>
      )}

      {/* 处于原图模式时的轻量友好提示条 */}
      {!isModal && viewMode === 'original' && (
        <div className="absolute bottom-2 left-2 right-2 z-20 pointer-events-none">
          <div className={`px-2.5 py-1 rounded-lg text-[10px] font-medium backdrop-blur-md flex items-center justify-between shadow-sm border ${
            isLight ? 'bg-white/90 border-slate-200 text-slate-600' : 'bg-black/80 border-white/10 text-zinc-300'
          }`}>
            <span>👁️ 纯原图比对模式中 (译文已隐藏)</span>
            <span className="text-sky-500 font-bold">点击顶部【覆写】恢复</span>
          </div>
        </div>
      )}

      {/* 覆写图层：当模式不是 original 纯原图时展示 */}
      {viewMode !== 'original' && (
        <div className="absolute inset-0 pointer-events-none">
          {(item.result?.blocks || []).map((b, bi) => {
            const allBlocks = item.result?.blocks || [];
            const sx = item.result ? 100 / item.result.imageWidth : 0;
            const sy = item.result ? 100 / item.result.imageHeight : 0;
            const blockKey = `${item.id}-${bi}`;
            const isCopied = copiedBlockIndex === blockKey;
            const isHovered = hoveredBlockKey === blockKey;
            const hasPatch = !!b.patchPng && (b.patchW ?? 0) > 0;
            const isLightCard = isLightBg(b.bgCss, b.fgCss);

            const isBilingual = viewMode === 'bilingual';
            const isOverlay = viewMode === 'overlay';

            // ── 1. 邻近行与垂直碰撞检测（杜绝密集多行文字相互踩踏重叠） ──
            // 查找在 b 下方紧邻的行：y 坐标在 b 下方，且水平投影重叠（同列或缩进段落）
            const blocksBelow = allBlocks.filter((other, oi) =>
              oi !== bi &&
              other.y > b.y &&
              other.y < b.y + b.height * 2.8 &&
              Math.max(b.x, other.x) < Math.min(b.x + b.width, other.x + other.width) + 60
            );
            const hasBlockBelow = blocksBelow.length > 0;
            // 距离下一行的垂直净距（物理像素）
            const minDistY = hasBlockBelow
              ? Math.min(...blocksBelow.map((o) => o.y - b.y))
              : b.height * 2.2;

            // 查找右侧是否有同行阻挡元素
            const blocksToRight = allBlocks.filter((other, oi) =>
              oi !== bi &&
              other.x > b.x + b.width * 0.35 &&
              Math.abs(other.y - b.y) < b.height * 0.8
            );
            const hasBlockToRight = blocksToRight.length > 0;
            const nearestRightX = hasBlockToRight
              ? Math.min(...blocksToRight.map((o) => o.x))
              : (item.result ? item.result.imageWidth * 0.96 : b.x + b.width * 2.5);

            // 右侧充裕可用物理像素宽度（若右侧为空白，则向右合理延展，杜绝不必要的局促狭窄折行）
            const availableWidthPx = Math.max(b.width * 1.1, nearestRightX - b.x - 6);
            const maxAvailablePercent = Math.max(0, 100 - b.x * sx - 0.5);
            const targetBoxPercent = Math.min(maxAvailablePercent, availableWidthPx * sx);

            // ── 2. 自适应字号与折行计算 ──
            const renderText = b.translated || b.original;
            const lineCount = (b.original.match(/\n/g) || []).length + 1;
            const cjkCount = (b.original.match(/[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length;
            const emFactor = cjkCount / Math.max(1, b.original.length) > 0.3 ? 1.05 : 0.92;
            const baseFontSize = b.height * emFactor;

            const dispCjkCount = renderText ? (renderText.match(/[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length : 0;
            const dispIsCjk = dispCjkCount / Math.max(1, (renderText || '').replace(/\s/g, '').length) > 0.3;
            const charWidthRatio = dispIsCjk ? 1.05 : 0.52;
            const estimatedWidth = (renderText || '').length * charWidthRatio * baseFontSize;

            // 如果下方紧邻另一行（多行段落），当前块垂直可用高度严格受限为 minDistY
            // 此时最多允许的折行数
            const allowedLines = hasBlockBelow
              ? Math.max(1, Math.floor((minDistY * 0.94) / (baseFontSize * 1.12)))
              : 3;

            let targetFontSize = baseFontSize;
            let singleLineLock = lineCount === 1 && !isBilingual && (allowedLines === 1 || estimatedWidth <= availableWidthPx * 1.12);

            if (renderText && estimatedWidth > availableWidthPx) {
              if (singleLineLock || allowedLines === 1) {
                // 必须在单行内完整显示：字号缩小适应
                const fitSize = baseFontSize * (availableWidthPx / estimatedWidth) * 0.98;
                targetFontSize = Math.max(7, Math.min(baseFontSize, fitSize));
                singleLineLock = true;
              } else {
                // 允许在安全行数内折行，同时缩小字号确保不超过 minDistY
                const multiLineFitSize = baseFontSize * ((availableWidthPx * allowedLines) / estimatedWidth) * 0.92;
                targetFontSize = Math.max(7.5, Math.min(baseFontSize * 0.92, multiLineFitSize));
              }
            }

            // 采用 cqi 容器查询单位实现绝对像素级等比缩放
            const fontInCqi = item.result ? ((targetFontSize / item.result.imageWidth) * 100).toFixed(3) : '1.5';
            const fontSizeStyle = `clamp(${isModal ? '9px' : '7px'}, ${fontInCqi}cqi, 44px)`;

            // ── 3. 悬停边框与阴影 ──
            const cardBoxShadow = isCopied
              ? '0 0 0 1.5px rgba(16, 185, 129, 0.8), 0 2px 8px rgba(0, 0, 0, 0.15)'
              : isHovered
              ? (isLightCard ? '0 0 0 1.5px rgba(0, 0, 0, 0.35), 0 2px 6px rgba(0,0,0,0.1)' : '0 0 0 1.5px rgba(56, 189, 248, 0.8), 0 2px 6px rgba(0,0,0,0.4)')
              : 'none';

            const patchLeft = (hasPatch && typeof b.patchX === 'number' ? b.patchX : b.x) * sx;
            const patchTop = (hasPatch && typeof b.patchY === 'number' ? b.patchY : b.y) * sy;
            const patchWidth = Math.max(
              (hasPatch && typeof b.patchW === 'number' ? b.patchW : b.width) * sx,
              b.width * sx
            );
            const patchHeight = Math.max(
              (hasPatch && typeof b.patchH === 'number' ? b.patchH : b.height) * sy,
              b.height * sy
            );

            return (
              <React.Fragment key={bi}>
                {/* 实色抹除底板：遮蔽原文字迹 */}
                <div
                  aria-hidden
                  className="pointer-events-none absolute"
                  style={{
                    left: `${patchLeft}%`,
                    top: `${patchTop}%`,
                    width: `${patchWidth}%`,
                    height: `${patchHeight}%`,
                    background: toSolidBg(b.bgCss, b.fgCss),
                    borderRadius: hasPatch ? 0 : 2,
                    zIndex: 1,
                  }}
                />

                {/* Inpainting 补丁层 */}
                {hasPatch && b.patchPng && (
                  <div
                    aria-hidden
                    className="pointer-events-none absolute"
                    style={{
                      left: `${patchLeft}%`,
                      top: `${patchTop}%`,
                      width: `${patchWidth}%`,
                      height: `${patchHeight}%`,
                      backgroundImage: `url(data:image/png;base64,${b.patchPng})`,
                      backgroundSize: '100% 100%',
                      backgroundRepeat: 'no-repeat',
                      borderRadius: 0,
                      zIndex: 2,
                    }}
                  />
                )}

                {/* 原位文字卡片 */}
                <div
                  onMouseEnter={() => onHoverBlock(blockKey)}
                  onMouseLeave={() => onHoverBlock(null)}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (b.translated) {
                      onCopyBlock(blockKey, b.translated);
                    }
                  }}
                  className="overlay-block group absolute flex flex-col justify-center transition-all duration-150 cursor-pointer pointer-events-auto"
                  style={{
                    boxSizing: 'border-box',
                    left: `${b.x * sx}%`,
                    top: `${b.y * sy}%`,
                    width: 'fit-content',
                    maxWidth: `${targetBoxPercent}%`,
                    minHeight: `${b.height * sy}%`,
                    maxHeight: hasBlockBelow ? `${(minDistY * 0.96) * sy}%` : 'none',
                    height: (isOverlay && singleLineLock) ? `${b.height * sy}%` : 'auto',
                    overflow: 'hidden',
                    color: getCardTextColor(b.bgCss, b.fgCss),
                    fontSize: fontSizeStyle,
                    fontFamily: 'var(--app-font-family, "Segoe UI Variable Text", "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif)',
                    fontWeight: 600,
                    WebkitFontSmoothing: 'antialiased',
                    letterSpacing: '0.015em',
                    lineHeight: 1.16,
                    zIndex: isHovered || isCopied ? 30 : 10,
                    borderRadius: (!singleLineLock || isBilingual) ? 4 : 2,
                    border: 'none',
                    boxShadow: cardBoxShadow,
                    background: toSolidBg(b.bgCss, b.fgCss),
                    textShadow: isLightCard
                      ? '0 0 1px rgba(0, 0, 0, 0.15)'
                      : '0 0 1.5px rgba(0, 0, 0, 0.85), 0 1px 2px rgba(0, 0, 0, 0.6)',
                    whiteSpace: singleLineLock ? 'nowrap' : 'pre-wrap',
                    wordBreak: 'break-word',
                    overflowWrap: 'break-word',
                    padding: (!singleLineLock || isBilingual) ? '1px 4px' : '0 2px',
                  }}
                  title={`${b.original}\n➔ ${b.translated}\n点击复制译文`}
                >
                  {/* 双语对照：原文小字灰字在上 */}
                  {isBilingual && (
                    <span
                      className="relative z-[3] leading-snug pb-0.5"
                      style={{ fontSize: '0.75em', opacity: 0.72, userSelect: 'text' }}
                    >
                      {b.original}
                    </span>
                  )}
                  <span
                    className="relative z-[3]"
                    style={{ userSelect: 'text', lineHeight: 'inherit' }}
                  >
                    {isCopied ? (
                      <span className="text-[10px] font-bold text-emerald-400 flex items-center gap-0.5 animate-pulse">
                        <Check className="h-3 w-3" /> 已复制
                      </span>
                    ) : (
                      renderText
                    )}
                  </span>

                  {/* 悬停 Tooltip 气泡 */}
                  {isHovered && !isCopied && (
                    <div
                      className={`absolute left-0 bottom-[calc(100%+6px)] z-50 p-2.5 rounded-xl shadow-2xl border text-left min-w-[220px] max-w-[360px] pointer-events-none animate-in fade-in zoom-in-95 duration-150 ${
                        isLight ? 'bg-white/95 border-slate-200 text-slate-800' : 'bg-zinc-900/95 border-white/15 text-zinc-100'
                      }`}
                      style={{ backdropFilter: 'blur(8px)' }}
                    >
                      <div className="text-[10px] font-mono text-slate-400 dark:text-zinc-500 mb-1 flex items-center justify-between">
                        <span>原文</span>
                        <span>{formatSourceTier(b.sourceTier).label}</span>
                      </div>
                      <div className="text-[11px] font-mono opacity-80 break-words mb-1.5 leading-snug">
                        {b.original}
                      </div>
                      <div className="text-[10px] font-mono text-sky-500 mb-0.5">译文 (点击复制)</div>
                      <div className="text-xs font-bold break-words leading-relaxed text-sky-600 dark:text-sky-400">
                        {b.translated || b.original}
                      </div>
                    </div>
                  )}
                </div>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const DualPaneTranslator: React.FC<DualPaneTranslatorProps> = ({
  settings: propsSettings,
  initialText = "",
  onOpenSettings,
}) => {
  const { setTranslationStyle } = useSettingsStore();
  const storeSettings = useSettingsStore((s) => s.settings);
  const settings = propsSettings || storeSettings || DEFAULT_SETTINGS;
  const autoFavoriteRef = useRef(settings.autoFavoriteQualityTerms);
  autoFavoriteRef.current = settings.autoFavoriteQualityTerms;
  const [sourceText, setSourceTextState] = useState(() => {
    if (initialText) return initialText;
    if (isTauri()) {
      try {
        return localStorage.getItem('catwalk_translator_draft_v1') || '';
      } catch {
        return '';
      }
    }
    return '';
  });
  // 仅在桌面端持久化草稿：主窗口因托盘长期闲置被自动销毁并重建后，用户输入内容无缝恢复
  useEffect(() => {
    if (!isTauri()) return;
    const timer = window.setTimeout(() => {
      try {
        if (sourceText.trim()) {
          localStorage.setItem('catwalk_translator_draft_v1', sourceText.slice(0, 50_000));
        } else {
          localStorage.removeItem('catwalk_translator_draft_v1');
        }
      } catch {
        /* 忽略存储受限异常 */
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [sourceText]);
  const documentImportSeqRef = useRef(0);
  const setSourceText = useCallback((text: string) => {
    // A later edit or replacement supersedes any file still being read.
    ++documentImportSeqRef.current;
    setSourceTextState(text);
  }, []);
  const [sourceLang, setSourceLang] = useState<LanguageCode>("auto");
  const [targetLang, setTargetLang] = useState<LanguageCode>(() => {
    if (initialText && initialText.trim()) {
      const { detected } = detectLanguage(initialText.trim());
      if (detected === 'zh-CN') return 'en';
      if (detected === 'en') return 'zh-CN';
    }
    return 'zh-CN';
  });
  const [detectedLangName, setDetectedLangName] = useState<string>("");

  const [loading, setLoading] = useState(false);
  const [translationError, setTranslationError] = useState<string | null>(null);
  const [response, setResponse] = useState<UniversalTranslationResponse | null>(null);
  const [selectedEngineIndex, setSelectedEngineIndex] = useState<number>(0);
  const [preferredEngine, setPreferredEngine] = useState<string>(() => {
    try {
      return localStorage.getItem('maobu_preferred_engine') || 'auto';
    } catch {
      return 'auto';
    }
  });
  const preferredEngineRef = useRef<string>(preferredEngine);
  const updatePreferredEngine = useCallback((next: string) => {
    preferredEngineRef.current = next;
    setPreferredEngine(next);
    try {
      localStorage.setItem('maobu_preferred_engine', next);
    } catch {}
  }, []);
  const responseRef = useRef<UniversalTranslationResponse | null>(response);
  responseRef.current = response;
  const selectedEngineIndexRef = useRef<number>(selectedEngineIndex);
  selectedEngineIndexRef.current = selectedEngineIndex;
  const [retryingEngines, setRetryingEngines] = useState<Record<string, boolean>>({});
  const [isAiRefining, setIsAiRefining] = useState(false);

  const [copied, setCopied] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [hoveredCgCardIndex, setHoveredCgCardIndex] = useState<number | null>(null);
  const [hoveredMainCg, setHoveredMainCg] = useState<boolean>(false);

  // 图片翻译（Ctrl+V 粘贴 / 拖拽图片文件触发，走本地 OCR + 多级翻译管线）
  // ── 批量图片翻译队列：粘贴 / 拖入多张图片，逐张排队识别翻译 ──
  const [imageItems, setImageItems] = useState<ImageQueueItem[]>([]);
  const [imageTranslateEngine, setImageTranslateEngine] = useState<string>('auto');
  const [imageViewMode, setImageViewMode] = useState<'overlay' | 'original' | 'bilingual' | 'text'>('overlay');
  const imageViewModeSlider = useSlidingIndicator<HTMLDivElement>(imageViewMode, [imageItems.length]);
  const [copiedBlockIndex, setCopiedBlockIndex] = useState<string | null>(null);
  const [hoveredBlockKey, setHoveredBlockKey] = useState<string | null>(null);
  const [zoomModalItem, setZoomModalItem] = useState<ImageQueueItem | null>(null);
  const [zoomModalMode, setZoomModalMode] = useState<'overlay' | 'original' | 'bilingual' | 'text'>('overlay');
  const [zoomModalCopied, setZoomModalCopied] = useState(false);
  const [zoomScale, setZoomScale] = useState<number>(1.0);
  const [zoomHoldOriginal, setZoomHoldOriginal] = useState<boolean>(false);
  const [editingBlock, setEditingBlock] = useState<{ itemId: string; blockIndex: number } | null>(null);
  const [editingBlockDraft, setEditingBlockDraft] = useState<string>('');
  const [composedFeedback, setComposedFeedback] = useState<
    Record<string, { action: 'download' | 'copy'; status: 'busy' | 'success' | 'error'; message: string }>
  >({});
  const composedFeedbackTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [outputViewMode, setOutputViewMode] = useState<'translation' | 'bilingual'>('translation');
  const [copiedBilingualPairIdx, setCopiedBilingualPairIdx] = useState<number | null>(null);
  const [copiedBilingualBothIdx, setCopiedBilingualBothIdx] = useState<number | null>(null);
  const [hoveredBilingualPairIdx, setHoveredBilingualPairIdx] = useState<number | null>(null);
  const [speakingBilingualPairIdx, setSpeakingBilingualPairIdx] = useState<number | null>(null);
  const [isEngineDiffEnabled, setIsEngineDiffEnabled] = useState(false);
  const [adoptedEngineIndex, setAdoptedEngineIndex] = useState<number | null>(null);
  const adoptedEngineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [compactedNotice, setCompactedNotice] = useState(false);
  const compactedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isSnippetsOpen, setIsSnippetsOpen] = useState(false);
  const [snippets, setSnippets] = useState<TranslatorSnippet[]>(() => loadTranslatorSnippets());
  const [snippetTitleDraft, setSnippetTitleDraft] = useState('');
  const [snippetSavedNotice, setSnippetSavedNotice] = useState(false);
  const snippetNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snippetsMenuRef = useRef<HTMLDivElement>(null);

  // Wave 5: 多语种矩阵同时广播翻译状态
  const [isMultiLangOpen, setIsMultiLangOpen] = useState(false);
  const [multiLangTargets, setMultiLangTargets] = useState<LanguageCode[]>(DEFAULT_MULTILANG_TARGETS);
  const [multiLangRunning, setMultiLangRunning] = useState(false);
  const [multiLangResults, setMultiLangResults] = useState<Record<string, MultiLangCardResult>>({});
  const [multiLangCopiedCode, setMultiLangCopiedCode] = useState<string | null>(null);
  const [multiLangExportedJson, setMultiLangExportedJson] = useState(false);
  const [multiLangCopiedMd, setMultiLangCopiedMd] = useState(false);
  const [multiLangAiRefine, setMultiLangAiRefine] = useState(false);
  const multiLangSeqRef = useRef(0);
  const multiLangCacheRef = useRef<Map<string, { translated: string; engineName?: string; latencyMs: number }>>(new Map());
  const multiLangJsonTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const multiLangMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 回译校验状态
  const [backTranslateState, setBackTranslateState] = useState<{
    status: 'loading' | 'done' | 'error';
    targetLang: LanguageCode;
    text: string;
    similarity: number;
    diff: DiffToken[];
    error?: string;
  } | null>(null);
  const [backTranslateCopied, setBackTranslateCopied] = useState(false);
  const backTranslateSeqRef = useRef(0);

  const openZoomModal = useCallback(
    (item: ImageQueueItem, mode: 'overlay' | 'original' | 'bilingual' | 'text') => {
      setZoomModalItem(item);
      setZoomModalMode(mode);
      setZoomScale(1.0);
      setZoomHoldOriginal(false);
    },
    []
  );

  const closeZoomModal = useCallback(() => {
    setZoomModalItem(null);
    setZoomScale(1.0);
    setZoomHoldOriginal(false);
  }, []);

  // 保留兼容别名，确保任何历史调用或闭包平滑运行
  const zoomModalImage = zoomModalItem ? { url: zoomModalItem.dataUrl, name: zoomModalItem.name } : null;
  const setZoomModalImage = (img: { url: string; name: string } | null) => {
    if (!img) {
      closeZoomModal();
    } else {
      const match = imageItems.find((it) => it.dataUrl === img.url) || {
        id: 'legacy-zoom',
        name: img.name,
        dataUrl: img.url,
        result: null,
        error: null,
      };
      openZoomModal(match, imageViewMode === 'bilingual' ? 'bilingual' : imageViewMode === 'text' ? 'text' : 'overlay');
    }
  };
  const [imageDragOver, setImageDragOver] = useState(false);
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  const fileNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showFileNotice = useCallback((message: string | null) => {
    if (fileNoticeTimerRef.current) clearTimeout(fileNoticeTimerRef.current);
    setFileNotice(message);
    fileNoticeTimerRef.current = message ? setTimeout(() => {
      setFileNotice(null);
      fileNoticeTimerRef.current = null;
    }, 4500) : null;
  }, []);
  const [deepAnalysis, setDeepAnalysis] = useState<AiDeepTranslationAnalysis | null>(null);
  const [deepLoading, setDeepLoading] = useState(false);
  const [deepError, setDeepError] = useState<string | null>(null);
  const [deepSectionCollapsed, setDeepSectionCollapsed] = useState({
    rewrites: false,
    vocab: false,
    examples: false,
  });
  const [copiedDeepKey, setCopiedDeepKey] = useState<string | null>(null);
  const [customAppliedText, setCustomAppliedText] = useState<string | null>(null);
  const [isComparisonCollapsed, setIsComparisonCollapsed] = useState(false);
  const [isSwappingLang, setIsSwappingLang] = useState(false);
  const [isCopilotOpen, setIsCopilotOpen] = useState(true);
  const [copyAnimKey, setCopyAnimKey] = useState(0);
  const swapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deepAnalysisTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deepAnalysisSeqRef = useRef(0);
  const [imageCopied, setImageCopied] = useState(false);
  const [exportingImage, setExportingImage] = useState(false);
  const imageFileInputRef = useRef<HTMLInputElement>(null);
  const docFileInputRef = useRef<HTMLInputElement>(null);
  const [importedDoc, setImportedDoc] = useState<{
    name: string;
    truncated: boolean;
    originalLength: number;
    isSubtitle: boolean;
  } | null>(null);
  const [subtitleDoc, setSubtitleDocState] = useState<SubtitleDocument | null>(null);
  const [subtitleExportState, setSubtitleExportState] = useState<{
    mode: 'target' | 'bilingual';
    status: 'busy' | 'success' | 'error';
    message: string;
  } | null>(null);
  const subtitleExportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const subtitleExportSeqRef = useRef(0);
  const setSubtitleDoc = useCallback((doc: SubtitleDocument | null) => {
    ++subtitleExportSeqRef.current;
    if (subtitleExportTimerRef.current) clearTimeout(subtitleExportTimerRef.current);
    subtitleExportTimerRef.current = null;
    setSubtitleDocState(doc);
    setSubtitleExportState(null);
  }, []);

  // 实时术语命中透视 + 一键记入术语浮层
  const [customGlossary, setCustomGlossary] = useState<UserGlossaryEntry[]>([]);
  const [copiedGlossaryId, setCopiedGlossaryId] = useState<string | null>(null);
  const copiedGlossaryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isQuickAddTermOpen, setIsQuickAddTermOpen] = useState(false);
  const [quickTermSource, setQuickTermSource] = useState('');
  const [quickTermTarget, setQuickTermTarget] = useState('');
  const [quickTermSaving, setQuickTermSaving] = useState(false);
  const [quickTermError, setQuickTermError] = useState<string | null>(null);
  const [quickTermSavedNotice, setQuickTermSavedNotice] = useState(false);
  const quickTermNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 开发者 / CG 命名转换复制反馈
  const [copiedCaseKey, setCopiedCaseKey] = useState<string | null>(null);
  const copiedCaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 挂载时异步加载用户专属术语库
  useEffect(() => {
    let cancelled = false;
    tauriService
      .cmdGetCustomGlossary()
      .then((entries) => {
        if (!cancelled && Array.isArray(entries)) {
          setCustomGlossary(entries);
        }
      })
      .catch((err) => {
        console.warn('加载专属术语库失败:', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 卸载时统一清理本组件新增定时器
  useEffect(() => {
    return () => {
      ++documentImportSeqRef.current;
      ++subtitleExportSeqRef.current;
      if (subtitleExportTimerRef.current) clearTimeout(subtitleExportTimerRef.current);
      if (copiedGlossaryTimerRef.current) clearTimeout(copiedGlossaryTimerRef.current);
      if (quickTermNoticeTimerRef.current) clearTimeout(quickTermNoticeTimerRef.current);
      if (copiedCaseTimerRef.current) clearTimeout(copiedCaseTimerRef.current);
      if (adoptedEngineTimerRef.current) clearTimeout(adoptedEngineTimerRef.current);
      if (compactedTimerRef.current) clearTimeout(compactedTimerRef.current);
      if (snippetNoticeTimerRef.current) clearTimeout(snippetNoticeTimerRef.current);
      if (fileNoticeTimerRef.current) clearTimeout(fileNoticeTimerRef.current);
    };
  }, []);

  // 常用短语浮层点击外部 / 按 Esc 自动收起
  useEffect(() => {
    if (!isSnippetsOpen) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (snippetsMenuRef.current && !snippetsMenuRef.current.contains(event.target as Node)) {
        setIsSnippetsOpen(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsSnippetsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [isSnippetsOpen]);

  const mergedGlossaryTerms = React.useMemo<NormalizedGlossaryTerm[]>(() => {
    const list: NormalizedGlossaryTerm[] = [];
    const seen = new Set<string>();
    for (const entry of customGlossary) {
      const src = (entry.source || '').trim();
      const tgt = (entry.target || '').trim();
      if (!src || !tgt) continue;
      const key = src.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: entry.id || `g_${key}`,
        source: src,
        target: tgt,
        category: entry.category || '术语库',
      });
    }
    for (const item of settings.customDictItems || []) {
      const src = (item.original || '').trim();
      const tgt = (item.translated || '').trim();
      if (!src || !tgt) continue;
      const key = src.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: item.id || `d_${key}`,
        source: src,
        target: tgt,
        category: item.category || '自定义词典',
      });
    }
    return list;
  }, [customGlossary, settings.customDictItems]);

  const matchedGlossaryTerms = React.useMemo(
    () => matchGlossaryTerms(sourceText, mergedGlossaryTerms, 12),
    [sourceText, mergedGlossaryTerms]
  );

  const textStats = React.useMemo(() => computeTextStats(sourceText), [sourceText]);

  // 图片翻译通道列表：严格仅包含智能并发、已配置AI大模型与已开启在线通道，排除词库与词典
  const imageEngineChoices = React.useMemo(() => buildImageTranslateEngineChoices(settings), [settings]);

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevDetectedLangRef = useRef<LanguageCode | null>(
    initialText && initialText.trim() ? detectLanguage(initialText.trim()).detected : null
  );
  // 翻译请求序号：防止并发触发（切语言/交换/重译）时慢的旧请求覆盖新结果
  const translationSeqRef = useRef(0);
  const stage1DoneSeqRef = useRef(0);
  const imageRequestSeqRef = useRef(new Map<string, number>());
  // 组件内 0ms 瞬时结果 LRU 缓存（最多 80 条，仅缓存含有效译文且非重试态的完整响应）
  const translationLruCacheRef = useRef(new Map<string, {
    response: UniversalTranslationResponse;
    favoriteHandled: boolean;
  }>());
  const immediateTranslateTextRef = useRef<string | null>(null);

  const writeTranslationLruCache = useCallback(
    (key: string, value: UniversalTranslationResponse) => {
      if (!isCacheableTranslationResponse(value)) return;
      const cache = translationLruCacheRef.current;
      if (cache.has(key)) {
        cache.delete(key);
      } else if (cache.size >= MAX_TRANSLATION_LRU_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
          cache.delete(oldestKey);
        }
      }
      cache.set(key, { response: value, favoriteHandled: autoFavoriteRef.current === true });
    },
    []
  );

  // Tab row scroll refs & helpers
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const engineTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const animFrameRef = useRef<number | null>(null);
  const [isEngineMenuOpen, setIsEngineMenuOpen] = useState(false);
  const engineMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isEngineMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (engineMenuRef.current && !engineMenuRef.current.contains(e.target as Node)) {
        setIsEngineMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsEngineMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isEngineMenuOpen]);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const isDraggingRef = useRef(false);
  const hasDraggedRef = useRef(false);
  const startXRef = useRef(0);
  const scrollLeftRef = useRef(0);

  const updateScrollState = useCallback(() => {
    if (!tabsRef.current) return;
    const { scrollLeft, scrollWidth, clientWidth } = tabsRef.current;
    setCanScrollLeft(scrollLeft > 2);
    setCanScrollRight(scrollLeft < scrollWidth - clientWidth - 2);
  }, []);

  useEffect(() => {
    updateScrollState();
    window.addEventListener("resize", updateScrollState);
    const el = tabsRef.current;
    const ro =
      el && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => updateScrollState())
        : null;
    if (el && ro) {
      ro.observe(el);
    }
    return () => {
      window.removeEventListener("resize", updateScrollState);
      ro?.disconnect();
    };
  }, [response, isCopilotOpen, updateScrollState]);

  useEffect(() => {
    return () => {
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
      Object.values(composedFeedbackTimersRef.current).forEach((t) => clearTimeout(t));
      composedFeedbackTimersRef.current = {};
    };
  }, []);

  // Native non-passive wheel event listener to prevent vertical page scroll
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;

    const handleNativeWheel = (e: WheelEvent) => {
      if (e.deltaY !== 0) {
        e.preventDefault();
        e.stopPropagation();
        el.scrollLeft += e.deltaY * 0.85;
        updateScrollState();
      }
    };

    el.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleNativeWheel);
    };
  }, [updateScrollState]);


  const handleElasticScroll = (amount: number) => {
    if (!tabsRef.current) return;
    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);

    const start = tabsRef.current.scrollLeft;
    const maxScroll = tabsRef.current.scrollWidth - tabsRef.current.clientWidth;
    const target = Math.max(0, Math.min(start + amount, maxScroll));
    const startTime = performance.now();
    const duration = 380;

    const step = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / duration, 1);
      const ease = 1 - Math.pow(1 - progress, 4) * Math.cos(progress * Math.PI * 1.5);
      if (tabsRef.current) {
        tabsRef.current.scrollLeft = start + (target - start) * ease;
        updateScrollState();
      }
      if (progress < 1) {
        animFrameRef.current = requestAnimationFrame(step);
      }
    };

    animFrameRef.current = requestAnimationFrame(step);
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!tabsRef.current) return;
    isDraggingRef.current = true;
    hasDraggedRef.current = false;
    startXRef.current = e.pageX - tabsRef.current.offsetLeft;
    scrollLeftRef.current = tabsRef.current.scrollLeft;
  };

  const handleMouseLeaveOrUp = () => {
    isDraggingRef.current = false;
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDraggingRef.current || !tabsRef.current) return;
    const x = e.pageX - tabsRef.current.offsetLeft;
    if (Math.abs(x - startXRef.current) > 4) {
      hasDraggedRef.current = true;
    }
    e.preventDefault();
    const walk = (x - startXRef.current) * 1.5;
    tabsRef.current.scrollLeft = scrollLeftRef.current - walk;
    updateScrollState();
  };

  // ── 智能多模型与激活大模型通道解析 ──
  const resolveActiveLlm = useCallback((): LlmConfig | null => {
    // 1. 如果当前选中的引擎 Tab 是大模型/AI，尝试从选中的引擎名称匹配对应配置
    const curEngine = responseRef.current?.engines?.[selectedEngineIndexRef.current];
    if (curEngine && (curEngine.sourceTier?.toLowerCase().includes('llm') || curEngine.engineName.includes('AI') || curEngine.engineName.includes('大模型') || curEngine.engineName.includes('深度翻译'))) {
      if (settings.llmConfigs && settings.llmConfigs.length > 0) {
        const match = settings.llmConfigs.find(c =>
          isLlmChannelReady(c) &&
          ((c.model && curEngine.engineName.includes(c.model)) ||
           (c.name && curEngine.engineName.includes(c.name)) ||
           (c.provider && curEngine.engineName.includes(c.provider)))
        );
        if (match) {
          return match;
        }
      }
    }

    // 2. 检查多模型池中首个启用的有效模型
    if (settings.llmConfigs && settings.llmConfigs.length > 0) {
      const readyFromPool = settings.llmConfigs.find(
        c => c.enabled !== false && c.endpoint && (c.apiKey?.trim() || c.endpoint.includes('localhost') || c.endpoint.includes('127.0.0.1'))
      );
      if (readyFromPool) return readyFromPool;
    }

    // 3. 回退至传统单一 llmConfig
    if (settings.llmConfig && isLlmChannelReady(settings.llmConfig)) {
      return settings.llmConfig;
    }

    return null;
  }, [settings.llmConfigs, settings.llmConfig]);

  const activeLlm = resolveActiveLlm();
  const hasActiveLlm = Boolean(activeLlm);

  const loadDeepAnalysis = useCallback(
    async (src: string, trans: string, sLang: string, tLang: string, bypassCache: boolean = false) => {
      const seq = ++deepAnalysisSeqRef.current;
      const trimmedSrc = src.trim();
      const trimmedTrans = trans.trim();
      if (!trimmedSrc || !trimmedTrans || trimmedTrans === '...') {
        setDeepAnalysis(null);
        setDeepLoading(false);
        setDeepError(null);
        return;
      }

      const currentLlm = resolveActiveLlm();
      if (!currentLlm) {
        setDeepAnalysis(null);
        setDeepLoading(false);
        setDeepError(null);
        return;
      }

      setDeepLoading(true);
      setDeepError(null);
      try {
        const res = await tauriService.fetchAiDeepTranslationAnalysis(
          trimmedSrc,
          trimmedTrans,
          sLang,
          tLang,
          currentLlm,
          bypassCache
        );
        if (seq !== deepAnalysisSeqRef.current) return;
        if (res && ((res.rewrites && res.rewrites.length > 0) || (res.vocabulary && res.vocabulary.length > 0) || (res.examples && res.examples.length > 0))) {
          setDeepAnalysis(res);
          setDeepError(null);
        } else {
          setDeepAnalysis(null);
          setDeepError('AI 深度解析未返回有效结构化内容，可点击重新解析重试');
        }
      } catch (err: any) {
        if (seq !== deepAnalysisSeqRef.current) return;
        console.warn('[DualPaneTranslator] loadDeepAnalysis error:', err);
        setDeepAnalysis(null);
        setDeepError(err?.message || '请求 AI 模型超时或解析异常');
      } finally {
        if (seq === deepAnalysisSeqRef.current) setDeepLoading(false);
      }
    },
    [resolveActiveLlm]
  );

  const handleApplyRewrite = (text: string) => {
    setCustomAppliedText(text);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
  };

  const handleCopyDeepText = (key: string, text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedDeepKey(key);
    setTimeout(() => setCopiedDeepKey((k) => (k === key ? null : k)), 1500);
  };

  useEffect(() => {
    if (deepAnalysisTimerRef.current) {
      clearTimeout(deepAnalysisTimerRef.current);
    }

    if (!sourceText.trim() || !response?.mainTranslation || loading || isAiRefining) {
      if (!sourceText.trim() || !response?.mainTranslation) {
        setDeepAnalysis(null);
        setDeepLoading(false);
        setDeepError(null);
      }
      return;
    }
    const enginesList = response.engines || [];
    if (
      enginesList.length > 0 &&
      enginesList.every((e) => e.engineName.includes('⚡') || e.sourceTier === 'LLM (Generating)')
    ) {
      return;
    }

    deepAnalysisTimerRef.current = setTimeout(() => {
      loadDeepAnalysis(sourceText, response.mainTranslation, sourceLang, targetLang, false);
    }, 200);

    return () => {
      ++deepAnalysisSeqRef.current;
      if (deepAnalysisTimerRef.current) {
        clearTimeout(deepAnalysisTimerRef.current);
      }
    };
  }, [response?.mainTranslation, response?.engines, loading, isAiRefining, sourceText, sourceLang, targetLang, loadDeepAnalysis]);

  // 单卡内联重试：携带 forcedEngine 单独重新请求该引擎更新该卡片
  const handleRetrySingleEngine = useCallback(
    async (engineName: string) => {
      const trimmed = sourceText.trim();
      if (!trimmed || retryingEngines[engineName]) return;
      const seq = translationSeqRef.current;

      setRetryingEngines((prev) => ({ ...prev, [engineName]: true }));
      try {
        const res = await tauriService.cmdUniversalTranslate({
          text: trimmed,
          sourceLang,
          targetLang,
          preset: settings.defaultPreset,
          llmConfig: settings.llmConfig,
          llmConfigs: settings.llmConfigs,
          presetDicts: settings.presetDicts,
          onlineEngines: settings.onlineEngines,
          translationTiers: settings.translationTiers,
          style: settings.translationStyle,
          forcedEngine: engineName,
          baiduAppId: settings.baiduAppId,
          baiduSecret: settings.baiduSecret,
          baiduLlmApiKey: settings.baiduLlmApiKey,
          deeplApiKey: settings.deeplApiKey,
          deeplCustomUrl: settings.deeplCustomUrl,
          volcengineAccessKey: settings.volcengineAccessKey,
          volcengineSecretKey: settings.volcengineSecretKey,
          yandexApiKey: settings.yandexApiKey,
          yandexFolderId: settings.yandexFolderId,
        });

        if (seq !== translationSeqRef.current) return;
        const updatedEngine =
          res.engines.find(
            (e) =>
              e.engineName === engineName ||
              getShortEngineName(e.engineName) === getShortEngineName(engineName)
          ) || res.engines[0];

        if (updatedEngine) {
          setResponse((prev) => {
            if (!prev) return prev;
            const updatedList = prev.engines.map((eng) => {
              if (
                eng.engineName === engineName ||
                getShortEngineName(eng.engineName) === getShortEngineName(engineName)
              ) {
                return updatedEngine;
              }
              return eng;
            });

            let newMain = prev.mainTranslation;
            const isMainRetry = !hasTranslatedMain(prev);
            if (
              isMainRetry &&
              hasUsableTranslation(updatedEngine)
            ) {
              newMain = updatedEngine.translated;
            }

            return {
              ...prev,
              mainTranslation: newMain,
              engines: updatedList,
            };
          });
        }
      } catch (err) {
        console.error(`Retry error for engine ${engineName}:`, err);
      } finally {
        if (seq === translationSeqRef.current) {
          setRetryingEngines((prev) => ({ ...prev, [engineName]: false }));
        }
      }
    },
    [
      sourceText,
      sourceLang,
      targetLang,
      settings.defaultPreset,
      settings.llmConfig,
      settings.llmConfigs,
      settings.presetDicts,
      settings.onlineEngines,
      settings.translationTiers,
      settings.translationStyle,
      settings.baiduAppId,
      settings.baiduSecret,
      settings.baiduLlmApiKey,
      settings.deeplApiKey,
      settings.deeplCustomUrl,
      settings.volcengineAccessKey,
      settings.volcengineSecretKey,
      settings.yandexApiKey,
      settings.yandexFolderId,
      retryingEngines,
    ]
  );

  // Execute translation
  const performTranslation = useCallback(
    async (
      text: string,
      src: LanguageCode,
      tgt: LanguageCode,
      options?: { bypassCache?: boolean }
    ) => {
      const seq = ++translationSeqRef.current;
      setRetryingEngines({});
      const trimmed = text.trim();
      if (!trimmed) {
        setResponse(null);
        setLoading(false);
        setIsAiRefining(false);
        setDetectedLangName("");
        return;
      }

      const currentPref =
        preferredEngineRef.current ||
        (() => {
          try {
            return localStorage.getItem('maobu_preferred_engine') || 'auto';
          } catch {
            return 'auto';
          }
        })();

      const cacheKey = buildTranslationCacheKey(
        trimmed,
        src,
        tgt,
        settings.translationStyle,
        settings.defaultPreset,
        currentPref
      );

      const findTargetIdx = (enginesList: MultiEngineTranslation[], pref: string, mainText: string) => {
        let idx = -1;
        const prefLower = pref.toLowerCase();
        const prefIsLlm = pref !== 'auto' && isLlmChannelName(pref, settings.llmConfigs, settings.llmConfig);

        if (pref && pref !== 'auto') {
          if (prefIsLlm) {
            idx = enginesList.findIndex(
              (e) =>
                getShortEngineName(e.engineName).toLowerCase() === prefLower &&
                (e.sourceTier === 'LLM (Generating)' || hasUsableTranslation(e))
            );
            if (idx === -1) {
              idx = enginesList.findIndex(
                (e) => e.sourceTier === 'LLM (Generating)' || e.sourceTier === 'LLM API'
              );
            }
          } else {
            idx = enginesList.findIndex((e) => {
              const short = getShortEngineName(e.engineName).toLowerCase();
              return short === prefLower && hasUsableTranslation(e);
            });
          }
        }

        if (idx === -1) {
          idx = enginesList.findIndex(
            (e) =>
              e.translated === mainText &&
              e.sourceTier !== 'LLM (Generating)' &&
              hasUsableTranslation(e)
          );
        }

        if (idx === -1) {
          idx = enginesList.findIndex(
            (e) => e.sourceTier !== 'LLM (Generating)' && hasUsableTranslation(e)
          );
        }

        return idx >= 0 ? idx : 0;
      };

      // 0ms 瞬时结果 LRU 缓存命中（Ctrl+Enter 强制重译或单引擎重试时跳过）
      if (!options?.bypassCache) {
        const cache = translationLruCacheRef.current;
        const entry = cache.get(cacheKey);
        if (entry) {
          // 刷新 LRU 活跃序
          cache.delete(cacheKey);
          cache.set(cacheKey, entry);
          if (seq !== translationSeqRef.current) return;
          const cached = entry.response;
          // Revisit a result first seen with auto-favorite off, once per cache entry.
          if (autoFavoriteRef.current && !entry.favoriteHandled) {
            entry.favoriteHandled = true;
            saveMainTranslation(trimmed, cached, true).catch((error) => {
              entry.favoriteHandled = false;
              console.warn('History save failed:', error);
            });
          }
          stage1DoneSeqRef.current = seq;
          setTranslationError(null);
          setIsAiRefining(false);
          setCustomAppliedText(null);
          setResponse(cached);
          setSelectedEngineIndex(findTargetIdx(cached.engines, currentPref, cached.mainTranslation));
          if (src === 'auto') {
            const match = SUPPORTED_LANGUAGES.find((l) => l.code === cached.detectedLang);
            setDetectedLangName(match ? match.name.split(' ')[0] : cached.detectedLang);
          } else {
            setDetectedLangName('');
          }
          setLoading(false);
          return;
        }
      }

      setLoading(true);
      setTranslationError(null);
      setIsAiRefining(false);
      setCustomAppliedText(null);

      const baseParams = {
        text: trimmed,
        sourceLang: src,
        targetLang: tgt,
        preset: settings.defaultPreset,
        llmConfig: settings.llmConfig,
        llmConfigs: settings.llmConfigs,
        presetDicts: settings.presetDicts,
        onlineEngines: settings.onlineEngines,
        translationTiers: settings.translationTiers,
        style: settings.translationStyle,
        baiduAppId: settings.baiduAppId,
        baiduSecret: settings.baiduSecret,
        baiduLlmApiKey: settings.baiduLlmApiKey,
        deeplApiKey: settings.deeplApiKey,
        deeplCustomUrl: settings.deeplCustomUrl,
        volcengineAccessKey: settings.volcengineAccessKey,
        volcengineSecretKey: settings.volcengineSecretKey,
        yandexApiKey: settings.yandexApiKey,
        yandexFolderId: settings.yandexFolderId,
      };

      const isAutoMode = currentPref === 'auto';
      const hasActiveLlm = !!(
        isConfiguredLlm(settings.llmConfig) ||
        settings.llmConfigs?.some(isConfiguredLlm)
      );
      const isPinnedLlm =
        !isAutoMode && isLlmChannelName(currentPref, settings.llmConfigs, settings.llmConfig);
      const llmPool =
        settings.llmConfigs && settings.llmConfigs.length > 0
          ? settings.llmConfigs
          : settings.llmConfig
          ? [settings.llmConfig]
          : [];
      const prefLower = currentPref.toLowerCase();
      const matchedPinnedLlm = isPinnedLlm
        ? llmPool.find(
            (c) =>
              (c.model && c.model.toLowerCase() === prefLower) ||
              (c.name && c.name.toLowerCase() === prefLower) ||
              (c.provider && c.provider.toLowerCase() === prefLower) ||
              (c.model && prefLower.includes(c.model.toLowerCase()))
          )
        : undefined;
      const stage2ForcedLlm = matchedPinnedLlm?.id ? `llm:${matchedPinnedLlm.id}` : 'llm';
      const isProgressive = hasActiveLlm && settings.enableLlmProgressiveRefine !== false;
      const skipLlmInComparison = isProgressive || !hasActiveLlm;

      const activeLlm = (settings.llmConfigs && settings.llmConfigs.length > 0)
        ? (settings.llmConfigs.find(c => c.enabled !== false && isConfiguredLlm(c)) || settings.llmConfigs.find(c => c.enabled !== false) || settings.llmConfig)
        : settings.llmConfig;
      const activeEngineLabel = activeLlm
        ? (activeLlm.provider && activeLlm.provider !== 'Custom' && activeLlm.provider !== '自定义兼容接口'
            ? activeLlm.provider
            : (activeLlm.model && activeLlm.model !== 'custom-model' ? activeLlm.model : 'AI'))
        : 'AI';
      const placeholderEngine: MultiEngineTranslation = {
        engineName: `✨ 🤖 AI 深度翻译 (${activeEngineLabel})`,
        translated: '⏳ AI 深度精翻中...',
        sourceTier: 'LLM (Generating)',
      };

      // ── Stage-0: 闪电先锋快通道 (仅自动源语种且 <=1000 字符短文本触发；显式源语种或长文直走 Stage-1) ──
      if (isAutoMode && src === 'auto' && trimmed.length <= 1000) {
        tauriService.cmdTranslatePhrasesStyled(
          [trimmed],
          settings.defaultPreset,
          null,
          settings.translationStyle,
          tgt
        )
          .then(([flashRes]) => {
            if (seq !== translationSeqRef.current) return;
            if (stage1DoneSeqRef.current === seq) return;
            if (hasUsableTranslation(flashRes)) {
              setTranslationError(null);
              setResponse((prev) => {
                if (stage1DoneSeqRef.current === seq) return prev;
                if (prev?.original === trimmed && !prev.engines.some(e => e.engineName.includes('⚡'))) return prev;
                return {
                  original: trimmed,
                  detectedLang: src === "auto" ? (detectLanguage(trimmed).detected || "en") : src,
                  mainTranslation: flashRes.translated,
                  engines: [
                    {
                      engineName: flashRes.sourceTier ? `⚡ 极速快译 (${flashRes.sourceTier})` : "⚡ 极速快译",
                      translated: flashRes.translated,
                      sourceTier: flashRes.sourceTier || "Online Fallback",
                    },
                  ],
                };
              });
              setSelectedEngineIndex(0);
              setLoading(false);
            }
          })
          .catch(() => {});
      } else if (!isPinnedLlm && (!isAutoMode || !skipLlmInComparison)) {
        // 固定渠道需要独立首屏结果。自动模式仅在全量请求含 LLM 时需要机翻预览。
        tauriService
          .cmdUniversalTranslate({
            ...baseParams,
            forcedEngine: normalizeForcedEngineKey(currentPref),
            skipLlm: true,
          })
          .then((pinnedRes) => {
            if (seq !== translationSeqRef.current) return;
            if (stage1DoneSeqRef.current === seq) return;
            const validPinned = pinnedRes.engines?.find(
              (e) =>
                hasUsableTranslation(e)
            );
            if (validPinned) {
              setTranslationError(null);
              setResponse((prev) => {
                if (stage1DoneSeqRef.current === seq) return prev;
                if (prev?.original === trimmed && prev.engines.length > 1) return prev;
                return {
                  ...pinnedRes,
                  mainTranslation: validPinned.translated,
                  engines: [validPinned],
                };
              });
              setSelectedEngineIndex(0);
              setLoading(false);
            }
          })
          .catch(() => {});
      }

      try {
        // ── Stage-1: 全引擎多源对照 (带 1.2s 动态熔断截断，绝不拖垮首屏；大模型由 Stage-2 异步补充) ──
        const res = await tauriService.cmdUniversalTranslate({
          ...baseParams,
          skipLlm: skipLlmInComparison,
        });

        // 请求期间用户又触发了新翻译，丢弃本次过期结果
        if (seq !== translationSeqRef.current) {
          return;
        }

        stage1DoneSeqRef.current = seq;
        const latestPref = preferredEngineRef.current || currentPref;

        const resEngines = (isProgressive && hasActiveLlm)
          ? [placeholderEngine, ...res.engines.filter(e => !e.engineName.includes('深度翻译') && !e.engineName.includes('AI 深度') && e.sourceTier !== 'LLM API')]
          : res.engines;

        const mergePinnedFromPrev = (
          prev: UniversalTranslationResponse | null,
          incomingEngines: MultiEngineTranslation[],
          pref: string
        ): MultiEngineTranslation[] => {
          if (!prev || prev.original !== trimmed || pref === 'auto') {
            return incomingEngines;
          }
          const prefLower = pref.toLowerCase();
          const prevPinned = prev.engines.find(
            (e) =>
              !e.engineName.includes('⚡') &&
              getShortEngineName(e.engineName).toLowerCase() === prefLower &&
              hasUsableTranslation(e)
          );
          if (!prevPinned) return incomingEngines;
          const existingIdx = incomingEngines.findIndex(
            (e) => getShortEngineName(e.engineName).toLowerCase() === prefLower
          );
          if (existingIdx === -1) {
            return [...incomingEngines, prevPinned];
          }
          const existing = incomingEngines[existingIdx];
          if (!hasUsableTranslation(existing)) {
            const copy = [...incomingEngines];
            copy[existingIdx] = prevPinned;
            return copy;
          }
          return incomingEngines;
        };

        const hasMain = hasTranslatedMain(res);
        setResponse((prev) => {
          const mergedEngines = mergePinnedFromPrev(prev, resEngines, latestPref);
          const finalMain = res.mainTranslation;
          if (
            !hasMain &&
            prev?.original === trimmed &&
            prev.mainTranslation &&
            hasTranslatedMain(prev)
          ) {
            return {
              ...res,
              mainTranslation: prev.mainTranslation,
              engines: prev.engines.some((e) => e.engineName.includes('⚡'))
                ? [...prev.engines, ...mergedEngines]
                : mergedEngines,
            };
          }
          return {
            ...res,
            mainTranslation: finalMain,
            engines: mergedEngines,
          };
        });

        const prevSnapshot = responseRef.current;
        const mergedSnapshot = mergePinnedFromPrev(prevSnapshot, resEngines, latestPref);
        const keepPrevious = !hasMain && prevSnapshot?.original === trimmed && hasTranslatedMain(prevSnapshot);
        const mainForIdx = keepPrevious ? prevSnapshot.mainTranslation : res.mainTranslation;
        const finalSnapshotEngines = keepPrevious && prevSnapshot.engines.some((e) => e.engineName.includes('⚡'))
            ? [...prevSnapshot.engines, ...mergedSnapshot]
            : mergedSnapshot;

        setSelectedEngineIndex(findTargetIdx(finalSnapshotEngines, latestPref, mainForIdx));

        if (!isProgressive && seq === translationSeqRef.current) {
          writeTranslationLruCache(cacheKey, {
            ...res,
            mainTranslation: mainForIdx,
            engines: finalSnapshotEngines,
          });
        }

        if (hasMain) {
          saveMainTranslation(trimmed, res, autoFavoriteRef.current).catch((e) =>
            console.warn('History save failed:', e)
          );
        }

        if (src === "auto") {
          const match = SUPPORTED_LANGUAGES.find((l) => l.code === res.detectedLang);
          setDetectedLangName(match ? match.name.split(" ")[0] : res.detectedLang);
        } else {
          setDetectedLangName("");
        }

        // 快通道就绪：瞬间移除遮罩，用户 150ms 即可查阅复制
        setLoading(false);

        // ── Stage-2: 慢通道 (仅在有真正配置好可用的大模型时后台异步精翻与平滑无缝升级) ──
        if (isProgressive) {
          setIsAiRefining(true);
          (async () => {
            try {
              const aiRes = await tauriService.cmdUniversalTranslate({
                ...baseParams,
                forcedEngine: stage2ForcedLlm,
              });
              if (seq !== translationSeqRef.current) return;

              const aiEngine = aiRes.engines.find(
                (e) =>
                  (e.sourceTier === 'LLM API' ||
                    e.sourceTier === 'LLM (Auth Error)' ||
                    e.sourceTier === 'LLM (Quota Error)' ||
                    e.engineName.includes('深度翻译') ||
                    e.engineName.includes('AI')) &&
                  e.sourceTier !== 'LLM (Config Required)'
              );

              if (aiEngine) {
                const isAiFaulty = !hasUsableTranslation(aiEngine);

                const formattedAiEngine = {
                  ...aiEngine,
                  engineName: aiEngine.engineName.includes('✨') ? aiEngine.engineName : `✨ ${aiEngine.engineName}`,
                };

                const curPref = preferredEngineRef.current || 'auto';
                const curPrefIsLlm =
                  curPref !== 'auto' && isLlmChannelName(curPref, settings.llmConfigs, settings.llmConfig);

                setResponse((prev) => {
                  if (!prev || seq !== translationSeqRef.current) return prev;
                  const filtered = prev.engines.filter(
                    (e) =>
                      !e.engineName.includes('深度翻译') &&
                      !e.engineName.includes('AI 深度') &&
                      e.sourceTier !== 'LLM API' &&
                      e.sourceTier !== 'LLM (Generating)'
                  );
                  const newMain =
                    !isAiFaulty && (curPref === 'auto' || curPrefIsLlm || curPref.includes('深度翻译'))
                      ? formattedAiEngine.translated
                      : prev.mainTranslation;

                  return {
                    ...prev,
                    mainTranslation: newMain,
                    engines: [formattedAiEngine, ...filtered],
                  };
                });

                const prevAiSnapshot = responseRef.current;
                if (prevAiSnapshot) {
                  const filteredSnap = prevAiSnapshot.engines.filter(
                    (e) =>
                      !e.engineName.includes('深度翻译') &&
                      !e.engineName.includes('AI 深度') &&
                      e.sourceTier !== 'LLM API' &&
                      e.sourceTier !== 'LLM (Generating)'
                  );
                  const nextEnginesSnap = [formattedAiEngine, ...filteredSnap];
                  if ((curPref === 'auto' && !isAiFaulty) || curPrefIsLlm) {
                    setSelectedEngineIndex(0);
                  } else if (curPref !== 'auto') {
                    const matchedIdx = nextEnginesSnap.findIndex(
                      (e) => getShortEngineName(e.engineName).toLowerCase() === curPref.toLowerCase()
                    );
                    if (matchedIdx >= 0) {
                      setSelectedEngineIndex(matchedIdx);
                    }
                  }
                } else if ((curPref === 'auto' && !isAiFaulty) || curPrefIsLlm) {
                  setSelectedEngineIndex(0);
                }

                if (!isAiFaulty) {
                  saveTranslationHistory(
                    trimmed,
                    formattedAiEngine.translated,
                    `${formattedAiEngine.engineName} (AI 精翻 ✨)`,
                    autoFavoriteRef.current ? 'auto' : false
                  ).catch(console.warn);
                }
                if (seq === translationSeqRef.current) {
                  const baseForCache = prevAiSnapshot || res;
                  const filteredForCache = baseForCache.engines.filter(
                    (e) =>
                      !e.engineName.includes('深度翻译') &&
                      !e.engineName.includes('AI 深度') &&
                      e.sourceTier !== 'LLM API' &&
                      e.sourceTier !== 'LLM (Generating)'
                  );
                  const cachedMain =
                    !isAiFaulty && (curPref === 'auto' || curPrefIsLlm || curPref.includes('深度翻译'))
                      ? formattedAiEngine.translated
                      : baseForCache.mainTranslation;
                  writeTranslationLruCache(cacheKey, {
                    ...baseForCache,
                    mainTranslation: cachedMain,
                    engines: [formattedAiEngine, ...filteredForCache],
                  });
                }
              } else {
                console.info('[DualPaneTranslator] AI refine returned no engine in response, cleaning up placeholder');
                const curPref = preferredEngineRef.current || 'auto';
                const prevSnap = responseRef.current;
                const filteredSnap = prevSnap
                  ? prevSnap.engines.filter((e) => e.sourceTier !== 'LLM (Generating)')
                  : [];
                setResponse((prev) => {
                  if (!prev || seq !== translationSeqRef.current) return prev;
                  const filtered = prev.engines.filter(
                    (e) => e.sourceTier !== 'LLM (Generating)'
                  );
                  return {
                    ...prev,
                    engines: filtered,
                  };
                });
                if (prevSnap && seq === translationSeqRef.current) {
                  writeTranslationLruCache(cacheKey, {
                    ...prevSnap,
                    engines: filteredSnap,
                  });
                }
                if (curPref !== 'auto' && filteredSnap.length > 0) {
                  const matchedIdx = filteredSnap.findIndex(
                    (e) => getShortEngineName(e.engineName).toLowerCase() === curPref.toLowerCase()
                  );
                  if (matchedIdx >= 0) {
                    setSelectedEngineIndex(matchedIdx);
                  } else {
                    setSelectedEngineIndex((prevIdx) => (prevIdx > 0 ? Math.min(prevIdx - 1, filteredSnap.length - 1) : 0));
                  }
                } else {
                  setSelectedEngineIndex((prevIdx) => (prevIdx > 0 ? prevIdx - 1 : 0));
                }
              }
            } catch (aiErr) {
              if (seq !== translationSeqRef.current) return;
              console.warn('[DualPaneTranslator] Progressive AI refine failed:', aiErr);
              const curPref = preferredEngineRef.current || 'auto';
              const prevSnap = responseRef.current;
              const filteredSnap = prevSnap
                ? prevSnap.engines.filter((e) => e.sourceTier !== 'LLM (Generating)')
                : [];
              setResponse((prev) => {
                if (!prev || seq !== translationSeqRef.current) return prev;
                const filtered = prev.engines.filter(
                  (e) => e.sourceTier !== 'LLM (Generating)'
                );
                return {
                  ...prev,
                  engines: filtered,
                };
              });
              if (curPref !== 'auto' && filteredSnap.length > 0) {
                const matchedIdx = filteredSnap.findIndex(
                  (e) => getShortEngineName(e.engineName).toLowerCase() === curPref.toLowerCase()
                );
                if (matchedIdx >= 0) {
                  setSelectedEngineIndex(matchedIdx);
                } else {
                  setSelectedEngineIndex((prevIdx) => (prevIdx > 0 ? Math.min(prevIdx - 1, filteredSnap.length - 1) : 0));
                }
              } else {
                setSelectedEngineIndex((prevIdx) => (prevIdx > 0 ? prevIdx - 1 : 0));
              }
            } finally {
              if (typeof window !== 'undefined' && seq === translationSeqRef.current) {
                try {
                  setIsAiRefining(false);
                } catch {}
              }
            }
          })();
        }
      } catch (err) {
        if (seq !== translationSeqRef.current) return;
        console.error("Translation error:", err);
        setTranslationError(`翻译失败：${err instanceof Error ? err.message : String(err)}。请检查网络或翻译通道后重试。`);
      } finally {
        if (seq === translationSeqRef.current) setLoading(false);
      }
    },
    [settings.defaultPreset, settings.llmConfig, settings.llmConfigs, settings.presetDicts, settings.onlineEngines, settings.translationTiers, settings.translationStyle, settings.enableLlmProgressiveRefine, settings.baiduAppId, settings.baiduSecret, settings.baiduLlmApiKey, settings.deeplApiKey, settings.deeplCustomUrl, settings.volcengineAccessKey, settings.volcengineSecretKey, settings.yandexApiKey, settings.yandexFolderId, writeTranslationLruCache]
  );

  // 用户修改输入文本时的智能语种配对（仅当源语言为 auto 时在输入不同语种时自动配对目标语言，绝不干扰用户手动切换下拉框）
  const handleSourceTextChange = useCallback(
    (text: string) => {
      setSourceText(text);
      setCustomAppliedText(null);
      setDeepError(null);
      setDeepAnalysis(null);

      const trimmed = text.trim();
      if (!trimmed) {
        prevDetectedLangRef.current = null;
        setImportedDoc(null);
        setSubtitleDoc(null);
        setIsQuickAddTermOpen(false);
        return;
      }

      if (sourceLang === "auto") {
        const { detected, suggestedTarget } = detectLanguage(trimmed);
        if (prevDetectedLangRef.current !== detected) {
          prevDetectedLangRef.current = detected;
          if (
            detected === targetLang ||
            (detected === "zh-CN" && (targetLang === "zh-CN" || targetLang === "zh")) ||
            (detected === "en" && targetLang === "en")
          ) {
            setTargetLang(suggestedTarget);
          }
        }
      }
    },
    [sourceLang, targetLang, setSourceText, setSubtitleDoc]
  );
  const latestSourceTextChangeRef = useRef(handleSourceTextChange);
  useLayoutEffect(() => {
    latestSourceTextChangeRef.current = handleSourceTextChange;
  }, [handleSourceTextChange]);

  // Live input debounce listener
  useEffect(() => {
    // Invalidate in-flight work immediately, including during the debounce gap
    // and when the input is cleared. Late replies must never restore old text.
    ++translationSeqRef.current;
    setRetryingEngines({});
    setResponse(null);
    setTranslationError(null);
    setIsAiRefining(false);
    setSelectedEngineIndex(0);
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    const trimmed = sourceText.trim();
    if (!trimmed) {
      immediateTranslateTextRef.current = null;
      setResponse(null);
      setLoading(false);
      return;
    }

    const currentPref = preferredEngineRef.current || 'auto';
    const cacheKey = buildTranslationCacheKey(
      trimmed,
      sourceLang,
      targetLang,
      settings.translationStyle,
      settings.defaultPreset,
      currentPref
    );
    if (translationLruCacheRef.current.has(cacheKey)) {
      immediateTranslateTextRef.current = null;
      void performTranslation(sourceText, sourceLang, targetLang);
      return () => {
        ++translationSeqRef.current;
        if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      };
    }

    if (immediateTranslateTextRef.current === sourceText) {
      immediateTranslateTextRef.current = null;
      setLoading(true);
      void performTranslation(sourceText, sourceLang, targetLang);
      return () => {
        ++translationSeqRef.current;
        if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      };
    }

    setLoading(true);
    const adaptiveDebounceMs = trimmed.length <= 30 ? 180 : 280;
    debounceTimerRef.current = setTimeout(() => {
      performTranslation(sourceText, sourceLang, targetLang);
    }, adaptiveDebounceMs);

    return () => {
      ++translationSeqRef.current;
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, [sourceText, sourceLang, targetLang, performTranslation, settings.translationStyle, settings.defaultPreset]);

  const handleSwapLanguages = () => {
    setIsSwappingLang(true);
    if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
    swapTimerRef.current = setTimeout(() => setIsSwappingLang(false), 380);

    if (sourceLang === "auto") {
      const { detected } = detectLanguage(sourceText);
      const nextTarget = detected;
      const nextSource = targetLang;
      setSourceLang(nextSource);
      setTargetLang(nextTarget);
      prevDetectedLangRef.current = nextSource;
    } else {
      const prevSrc = sourceLang;
      setSourceLang(targetLang);
      setTargetLang(prevSrc);
      prevDetectedLangRef.current = targetLang;
    }

    if (response?.mainTranslation) {
      setSourceText(response.mainTranslation);
    }
  };

  const handlePaste = async () => {
    try {
      // 剪贴板里是截图时直接走图片翻译（WebView2/Chromium 支持 clipboard.read）
      const clip = navigator.clipboard as Clipboard & {
        read?: () => Promise<ClipboardItem[]>;
      };
      if (clip && typeof clip.read === "function") {
        try {
          const items = await clip.read();
          for (const item of items) {
            const imgType = item.types.find((t) => t.startsWith("image/"));
            if (imgType) {
              const blob = await item.getType(imgType);
              await enqueueImages([new File([blob], "clipboard.png", { type: imgType })]);
              return;
            }
          }
        } catch {
          // read() 被拒或无图片内容 → 回退读取文本
        }
      }
      const text = await navigator.clipboard.readText();
      if (text) handleSourceTextChange(text);
    } catch (err) {
      console.warn("Paste error:", err);
    }
  };

  /** 翻译队列中的单张图片（结果与错误写回队列条目） */
  const translateImageItem = useCallback(
    async (item: ImageQueueItem, enginePreset?: string) => {
      const seq = (imageRequestSeqRef.current.get(item.id) || 0) + 1;
      imageRequestSeqRef.current.set(item.id, seq);
      setImageItems((prev) =>
        prev.map((it) => (it.id === item.id ? { ...it, isTranslating: true, error: null } : it))
      );
      try {
        const base64 = item.dataUrl.split(",")[1] || "";
        const targetPreset =
          enginePreset ||
          (imageTranslateEngine && imageTranslateEngine !== 'auto'
            ? imageTranslateEngine
            : settings.defaultPreset || 'auto');

        // 如果选择的是具体某一个 AI 模型（形如 llm:model_id）
        const pool = settings.llmConfigs && settings.llmConfigs.length > 0
          ? settings.llmConfigs
          : (settings.llmConfig ? [settings.llmConfig] : []);
        let targetLlmConfig = settings.llmConfig;
        let finalPreset = targetPreset;

        if (targetPreset.startsWith('llm:')) {
          const modelId = targetPreset.slice(4);
          const found = pool.find((c) => (c.id || c.model || c.provider) === modelId);
          if (found) {
            targetLlmConfig = found;
          }
          finalPreset = 'llm';
        } else if (targetPreset === 'auto') {
          // auto 模式下：若 settings.llmConfig 未就绪，自动从模型池选用就绪的模型，确保命中 AI 翻译
          if (!targetLlmConfig || !isLlmChannelReady(targetLlmConfig)) {
            const readyModel = pool.find(isLlmChannelReady);
            if (readyModel) {
              targetLlmConfig = readyModel;
            }
          }
        }

        const res = await cmdImageOcrTranslate(base64, finalPreset, targetLlmConfig, targetLang);
        if (imageRequestSeqRef.current.get(item.id) !== seq) return;
        setImageItems((prev) =>
          prev.map((it) =>
            it.id === item.id
               ? {
                  ...it,
                  result: res,
                  error: res.blocks.length ? null : "未在图片中识别到文本，请尝试更清晰的截图",
                  isTranslating: false,
                }
              : it
          )
        );
      } catch (err) {
        if (imageRequestSeqRef.current.get(item.id) !== seq) return;
        setImageItems((prev) =>
          prev.map((it) =>
            it.id === item.id ? { ...it, error: err instanceof Error ? err.message : String(err), isTranslating: false } : it
          )
        );
      }
    },
    [imageTranslateEngine, targetLang, settings.defaultPreset, settings.llmConfig, settings.llmConfigs]
  );

  /** 批量入口：多张图片全部入队后逐张顺序翻译（避免并发打爆 OCR / 配额） */
  const enqueueImages = useCallback(
    async (files: File[]) => {
      const imgs = files.filter((f) => f.type.startsWith("image/"));
      if (!imgs.length) return false;
      const newItems: ImageQueueItem[] = [];
      for (const file of imgs) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        newItems.push({
          id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: file.name || "剪贴板图片",
          dataUrl,
          result: null,
          error: null,
        });
      }
      setImageItems((prev) => [...prev, ...newItems]);
      for (const item of newItems) {
        await translateImageItem(item);
      }
      return true;
    },
    [translateImageItem]
  );

  const removeImageItem = (id: string) => {
    setImageItems((prev) => prev.filter((it) => it.id !== id));
  };

  const retryImageItem = (id: string) => {
    const item = imageItems.find((it) => it.id === id);
    if (!item) return;
    setImageItems((prev) => prev.map((it) => (it.id === id ? { ...it, error: null, result: null } : it)));
    void translateImageItem(item);
  };

  const handleCopyAllImage = () => {
    const all = imageItems
      .map((it) => (it.result?.blocks || []).map((b) => b.translated || b.original).filter(Boolean).join("\n"))
      .filter(Boolean)
      .join("\n\n");
    if (!all) return;
    navigator.clipboard.writeText(all);
    setImageCopied(true);
    setTimeout(() => setImageCopied(false), 2000);
  };

  const closeImagePanel = () => {
    setImageItems([]);
    setEditingBlock(null);
  };

  const setItemComposedFeedback = useCallback(
    (
      itemId: string,
      feedback: { action: 'download' | 'copy'; status: 'busy' | 'success' | 'error'; message: string } | null
    ) => {
      if (composedFeedbackTimersRef.current[itemId]) {
        clearTimeout(composedFeedbackTimersRef.current[itemId]);
        delete composedFeedbackTimersRef.current[itemId];
      }
      if (!feedback) {
        setComposedFeedback((prev) => {
          const next = { ...prev };
          delete next[itemId];
          return next;
        });
        return;
      }
      setComposedFeedback((prev) => ({ ...prev, [itemId]: feedback }));
      if (feedback.status !== 'busy') {
        composedFeedbackTimersRef.current[itemId] = setTimeout(() => {
          setComposedFeedback((prev) => {
            const next = { ...prev };
            delete next[itemId];
            return next;
          });
          delete composedFeedbackTimersRef.current[itemId];
        }, 3200);
      }
    },
    []
  );

  const saveBlockTranslation = useCallback(
    (itemId: string, blockIndex: number, nextTranslated: string) => {
      setImageItems((prev) =>
        prev.map((it) => {
          if (it.id !== itemId || !it.result) return it;
          const nextBlocks = it.result.blocks.map((blk, idx) =>
            idx === blockIndex ? { ...blk, translated: nextTranslated } : blk
          );
          return { ...it, result: { ...it.result, blocks: nextBlocks } };
        })
      );
      setZoomModalItem((prev) => {
        if (!prev || prev.id !== itemId || !prev.result) return prev;
        const nextBlocks = prev.result.blocks.map((blk, idx) =>
          idx === blockIndex ? { ...blk, translated: nextTranslated } : blk
        );
        return { ...prev, result: { ...prev.result, blocks: nextBlocks } };
      });
      setEditingBlock(null);
    },
    []
  );

  const handleDownloadComposedImage = useCallback(
    async (item: ImageQueueItem, mode: 'overlay' | 'original' | 'bilingual' | 'text') => {
      if (!item.result) return;
      const composeMode: 'overlay' | 'bilingual' = mode === 'bilingual' ? 'bilingual' : 'overlay';
      setItemComposedFeedback(item.id, {
        action: 'download',
        status: 'busy',
        message: '正在合成高清译文图…',
      });
      try {
        const dataUrl = await composeTranslatedImageDataUrl(
          { dataUrl: item.dataUrl, result: item.result },
          composeMode
        );
        if (tauriService.isTauri()) {
          const savedPath = await tauriService.cmdSaveComposedImage(dataUrl);
          setItemComposedFeedback(item.id, {
            action: 'download',
            status: 'success',
            message: savedPath ? `已保存：${savedPath}` : '已保存高清译文图',
          });
        } else {
          const baseName = (item.name || 'translated').replace(/\.[^.]+$/, '');
          const link = document.createElement('a');
          link.href = dataUrl;
          link.download = `${baseName}_translated_${composeMode}.png`;
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          setItemComposedFeedback(item.id, {
            action: 'download',
            status: 'success',
            message: '已下载高清译文图 PNG',
          });
        }
      } catch (err) {
        console.error('Download composed translated image failed:', err);
        setItemComposedFeedback(item.id, {
          action: 'download',
          status: 'error',
          message: `导出失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [setItemComposedFeedback]
  );

  const handleCopyComposedImage = useCallback(
    async (item: ImageQueueItem, mode: 'overlay' | 'original' | 'bilingual' | 'text') => {
      if (!item.result) return;
      const composeMode: 'overlay' | 'bilingual' = mode === 'bilingual' ? 'bilingual' : 'overlay';
      setItemComposedFeedback(item.id, {
        action: 'copy',
        status: 'busy',
        message: '正在复制高清译文图…',
      });
      try {
        const dataUrl = await composeTranslatedImageDataUrl(
          { dataUrl: item.dataUrl, result: item.result },
          composeMode
        );
        if (tauriService.isTauri()) {
          const ok = await tauriService.cmdCopyComposedImage(dataUrl);
          if (!ok) {
            throw new Error('系统剪贴板写入返回失败');
          }
          setItemComposedFeedback(item.id, {
            action: 'copy',
            status: 'success',
            message: '已复制译文图到剪贴板',
          });
        } else {
          const clip = navigator.clipboard as Clipboard & {
            write?: (data: ClipboardItem[]) => Promise<void>;
          };
          if (typeof ClipboardItem === 'undefined' || !clip || typeof clip.write !== 'function') {
            throw new Error('当前浏览器环境不支持直接复制图片，请点击下载保存');
          }
          const blob = dataUrlToBlob(dataUrl);
          await clip.write([new ClipboardItem({ 'image/png': blob })]);
          setItemComposedFeedback(item.id, {
            action: 'copy',
            status: 'success',
            message: '已复制译文图到剪贴板',
          });
        }
      } catch (err) {
        console.error('Copy composed translated image failed:', err);
        setItemComposedFeedback(item.id, {
          action: 'copy',
          status: 'error',
          message: `复制失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [setItemComposedFeedback]
  );

  /** 把当前译文贴图到桌面（统一置顶小窗，与快捷贴图完全同源） */
  const handlePinTranslation = () => {
    if (!currentTranslationText) return;
    void cmdOpenPin({
      id: "quick",
      title: "翻译结果",
      blocks: [
        {
          original: sourceText,
          translated: currentTranslationText,
          sourceTier: currentEngine?.sourceTier || "多引擎",
        },
      ],
      x: Math.max(8, (typeof window !== "undefined" ? window.screenX : 0) + 120),
      y: Math.max(8, (typeof window !== "undefined" ? window.screenY : 0) + 160),
      width: 460,
      height: 520,
    }).catch((e) => console.warn("贴图失败:", e));
  };

  /** 把当前原文+译文渲染成分享卡片 PNG 并保存到图片库 */
  const handleExportImage = async () => {
    if (!currentTranslationText) return;
    setExportingImage(true);
    try {
      await exportTranslationImage({
        title: "翻译结果",
        lines: [{ original: sourceText, translated: currentTranslationText }],
      });
    } catch (e) {
      console.warn("导出图片失败:", e);
    } finally {
      setExportingImage(false);
    }
  };

  // 拦截原生粘贴：剪贴板里是图片时走 OCR 翻译，是文本时保持默认行为落入输入框
  const handleNativePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void enqueueImages([file]);
            return;
          }
        }
      }
    },
    [enqueueImages]
  );

  const handleImportDocFile = useCallback(
    async (file: File) => {
      const seq = ++documentImportSeqRef.current;
      showFileNotice(null);
      try {
        const raw = await readFileAsText(file);
        if (seq !== documentImportSeqRef.current) return;
        const parsed = parseImportedDocumentContent(file.name, raw);
        if (parsed.subtitleDoc?.unrecognizedBlocks) {
          showFileNotice(`${file.name} 有 ${parsed.subtitleDoc.unrecognizedBlocks} 个字幕块无法识别，请检查时间轴后重试`);
          return;
        }
        if (!parsed.text.trim()) {
          showFileNotice(`${file.name} 没有可翻译的文本`);
          return;
        }
        latestSourceTextChangeRef.current(parsed.text);
        setImportedDoc({
          name: file.name,
          truncated: parsed.truncated,
          originalLength: parsed.originalLength,
          isSubtitle: parsed.isSubtitle,
        });
        setSubtitleDoc(parsed.subtitleDoc);
      } catch (err) {
        if (seq !== documentImportSeqRef.current) return;
        console.warn("导入文档失败:", err);
        showFileNotice(`无法读取 ${file.name}，请检查文件后重试`);
      }
    },
    [showFileNotice, setSubtitleDoc]
  );

  const handleNativeDrop = useCallback(
    (e: React.DragEvent) => {
      setImageDragOver(false);
      const allFiles = Array.from(e.dataTransfer?.files || []);
      if (!allFiles.length) return;
      e.preventDefault();
      e.stopPropagation();
      const isImageFile = (f: File) =>
        f.type.startsWith("image/") ||
        /\.(png|jpe?g|webp|gif|bmp|svg|avif|ico|jfif|tiff?)$/i.test(f.name);
      const imageFiles = allFiles.filter(isImageFile);
      const docFiles = allFiles.filter((f) => !isImageFile(f) && isSupportedDocFile(f));
      if (!imageFiles.length && !docFiles.length) {
        const unsupportedName = allFiles[0]?.name || '该文件';
        showFileNotice(
          `暂不支持直接导入 ${unsupportedName}（二进制格式），请拖入文本/字幕/代码文件或使用截图翻译`
        );
        return;
      }
      if (imageFiles.length) {
        showFileNotice(null);
        void enqueueImages(imageFiles);
      }
      if (docFiles.length) {
        void handleImportDocFile(docFiles[0]);
      }
    },
    [enqueueImages, handleImportDocFile, showFileNotice]
  );

  const handleCopy = useCallback((textToCopy: string) => {
    if (!textToCopy) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(textToCopy).catch(() => {});
    }
    setCopied(true);
    setCopyAnimKey((k) => k + 1);
    setTimeout(() => setCopied(false), 2000);
  }, []);

  const handleSelectEngineCard = (idx: number, text: string) => {
    setSelectedEngineIndex(idx);
    setCustomAppliedText(null);
    const engine = response?.engines?.[idx];
    if (engine) {
      updatePreferredEngine(getShortEngineName(engine.engineName));
    }
    if (response?.engines[idx]?.sourceTier !== 'LLM (Generating)' && hasUsableTranslation(response?.engines[idx])) {
      handleCopy(text);
    }

    const targetBtn = engineTabRefs.current[`eng_${idx}`];
    if (targetBtn) {
      targetBtn.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "center" });
    }
  };

  /** 一键将备选引擎译文升为主译文（同步主译文视图、mainTranslation 与固定渠道） */
  const handleAdoptEngine = useCallback(
    (idx: number, engine: MultiEngineTranslation) => {
      if (!engine || engine.sourceTier === 'LLM (Generating)' || !hasUsableTranslation(engine)) return;
      setSelectedEngineIndex(idx);
      setCustomAppliedText(null);
      setResponse((prev) => (prev ? { ...prev, mainTranslation: engine.translated } : prev));
      updatePreferredEngine(getShortEngineName(engine.engineName));
      setAdoptedEngineIndex(idx);
      if (adoptedEngineTimerRef.current) clearTimeout(adoptedEngineTimerRef.current);
      adoptedEngineTimerRef.current = setTimeout(() => setAdoptedEngineIndex(null), 1800);
      const targetBtn = engineTabRefs.current[`eng_${idx}`];
      if (targetBtn) {
        targetBtn.scrollIntoView?.({ behavior: "smooth", block: "nearest", inline: "center" });
      }
    },
    [updatePreferredEngine]
  );

  /** 一键压缩原文中的多余空行与行内多余空格 */
  const handleCompactWhitespace = useCallback(() => {
    if (!sourceText) return;
    const compacted = compactWhitespace(sourceText);
    if (compacted !== sourceText) {
      immediateTranslateTextRef.current = compacted;
      handleSourceTextChange(compacted);
    }
    setCompactedNotice(true);
    if (compactedTimerRef.current) clearTimeout(compactedTimerRef.current);
    compactedTimerRef.current = setTimeout(() => setCompactedNotice(false), 1500);
  }, [sourceText, handleSourceTextChange]);

  /** 将当前原文保存为常用短语模板并持久化至 localStorage */
  const handleSaveCurrentAsSnippet = useCallback(() => {
    const content = sourceText.trim();
    if (!content) return;
    const autoTitle = buildCompactTermDraft(content).slice(0, 18) || '常用短语';
    const nextItem: TranslatorSnippet = {
      id: `snippet_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: snippetTitleDraft.trim() || autoTitle,
      content,
      createdAt: Date.now(),
    };
    setSnippets((prev) => {
      const deduped = prev.filter((item) => item.content.trim() !== content);
      const next = [nextItem, ...deduped];
      saveTranslatorSnippets(next);
      return next;
    });
    setSnippetTitleDraft('');
    setSnippetSavedNotice(true);
    if (snippetNoticeTimerRef.current) clearTimeout(snippetNoticeTimerRef.current);
    snippetNoticeTimerRef.current = setTimeout(() => setSnippetSavedNotice(false), 1800);
  }, [sourceText, snippetTitleDraft]);

  /** 点击常用短语一键填入原文框并立即触发翻译 */
  const handleApplySnippet = useCallback(
    (snippet: TranslatorSnippet) => {
      setImportedDoc(null);
      setSubtitleDoc(null);
      setIsSnippetsOpen(false);
      if (snippet.content === sourceText) {
        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        if (snippet.content.trim()) {
          void performTranslation(snippet.content, sourceLang, targetLang);
        }
      } else {
        immediateTranslateTextRef.current = snippet.content;
        handleSourceTextChange(snippet.content);
      }
    },
    [sourceText, sourceLang, targetLang, performTranslation, handleSourceTextChange, setSubtitleDoc]
  );

  /** 删除指定常用短语并持久化 */
  const handleDeleteSnippet = useCallback((id: string) => {
    setSnippets((prev) => {
      const next = prev.filter((item) => item.id !== id);
      saveTranslatorSnippets(next);
      return next;
    });
  }, []);

  /** 恢复内置 3 条常用短语模板 */
  const handleResetDefaultSnippets = useCallback(() => {
    setSnippets(DEFAULT_TRANSLATOR_SNIPPETS);
    saveTranslatorSnippets(DEFAULT_TRANSLATOR_SNIPPETS);
  }, []);

  const handleSelectAutoEngine = useCallback(() => {
    updatePreferredEngine('auto');
    setCustomAppliedText(null);
    if (response?.engines && response.engines.length > 0) {
      const isValid = (e: MultiEngineTranslation) => e.sourceTier !== 'LLM (Generating)' && hasUsableTranslation(e);

      let validIdx = response.engines.findIndex(
        (e) => e.translated === response.mainTranslation && isValid(e)
      );
      if (validIdx === -1) {
        validIdx = response.engines.findIndex((e) => isValid(e));
      }
      setSelectedEngineIndex(validIdx >= 0 ? validIdx : 0);
    } else if (sourceText.trim() && !loading) {
      performTranslation(sourceText, sourceLang, targetLang);
    }
  }, [updatePreferredEngine, response, sourceText, loading, performTranslation, sourceLang, targetLang]);

  const handleSelectFixedEngine = useCallback(
    (idx: number, shortName: string) => {
      setSelectedEngineIndex(idx);
      updatePreferredEngine(shortName);
      setCustomAppliedText(null);
    },
    [updatePreferredEngine]
  );

  const handleSpeech = (text: string, lang: string) => {
    if (!text) return;
    const BCP47_MAP: Record<string, string> = {
      'zh-CN': 'zh-CN',
      'zh-TW': 'zh-TW',
      en: 'en-US',
      ja: 'ja-JP',
      ko: 'ko-KR',
      fr: 'fr-FR',
      de: 'de-DE',
      es: 'es-ES',
      ru: 'ru-RU',
      it: 'it-IT',
      pt: 'pt-PT',
      ar: 'ar-SA',
      th: 'th-TH',
      vi: 'vi-VN',
    };
    const speechLang = lang === 'auto' ? detectSpeechLang(text) : BCP47_MAP[lang] || detectSpeechLang(text);
    setIsSpeaking(true);
    speakText(text, {
      lang: speechLang,
      onEnd: () => {
        setIsSpeaking(false);
        setSpeakingBilingualPairIdx(null);
      },
    });
  };

  const currentEngine = response?.engines[selectedEngineIndex];
  const currentTranslationText = customAppliedText || currentEngine?.translated || response?.mainTranslation || "";
  const canBackTranslate = Boolean(customAppliedText?.trim()) || isCompletedTranslation(
    currentEngine ?? response?.engines.find((engine) => engine.translated === currentTranslationText)
  );
  const isCurrentCgTerm = isCgTermSource(currentEngine?.sourceTier, currentEngine?.engineName);

  const namingVariants = React.useMemo(
    () => buildNamingCaseVariants(sourceText, currentTranslationText),
    [sourceText, currentTranslationText]
  );

  /** 保真时间轴导出译文字幕 / 双语字幕（优先复用段落对齐译文，否则调用 cmdTranslatePhrasesStyled 按条精准翻译） */
  const handleExportSubtitle = useCallback(
    async (mode: 'target' | 'bilingual') => {
      if (!subtitleDoc || subtitleDoc.cues.length === 0) return;
      const seq = ++subtitleExportSeqRef.current;
      const isCurrentExport = () => seq === subtitleExportSeqRef.current;
      if (subtitleExportTimerRef.current) {
        clearTimeout(subtitleExportTimerRef.current);
        subtitleExportTimerRef.current = null;
      }
      setSubtitleExportState({
        mode,
        status: 'busy',
        message: mode === 'bilingual' ? '正在对齐双语字幕…' : '正在生成译文字幕…',
      });

      try {
        const fullSource = subtitleTranslationSource(subtitleDoc);
        // Matching paragraph counts alone cannot prove the preview used the locked cues.
        const canReusePreview = canBackTranslate && sourceText.trim() === fullSource
          && response?.original.trim() === fullSource
          && subtitleDoc.cues.every((cue) => cue.text.trim());
        let translatedTexts = canReusePreview
          ? extractAlignedSubtitleParagraphs(currentTranslationText, subtitleDoc.cues.length)
          : null;

        if (!translatedTexts) {
          const cueTexts = subtitleDoc.cues.map((c) => c.text);
          const pool =
            settings.llmConfigs && settings.llmConfigs.length > 0
              ? settings.llmConfigs
              : settings.llmConfig
              ? [settings.llmConfig]
              : [];
          const activeLlm =
            (settings.llmConfig && isLlmChannelReady(settings.llmConfig) ? settings.llmConfig : null) ||
            pool.find(isLlmChannelReady) ||
            settings.llmConfig ||
            null;
          const preset = settings.defaultPreset || 'auto';
          const BATCH_SIZE = 40;
          const collected: string[] = [];

          for (let start = 0; start < cueTexts.length; start += BATCH_SIZE) {
            const slice = cueTexts.slice(start, start + BATCH_SIZE);
            const res = await tauriService.cmdTranslatePhrasesStyled(
              slice,
              preset,
              activeLlm,
              settings.translationStyle,
              targetLang
            );
            if (!isCurrentExport()) return;
            for (let i = 0; i < slice.length; i++) {
              const result = res?.[i];
              collected.push(result?.original === slice[i] && hasUsableTranslation(result) ? result.translated : '');
            }
          }
          translatedTexts = collected;
        }

        const untranslated = subtitleDoc.cues.filter((cue, index) => cue.text.trim() && !translatedTexts[index]?.trim()).length;
        const aligned = alignTranslatedCues(subtitleDoc, translatedTexts);
        const output =
          mode === 'bilingual'
            ? formatBilingualSubtitle(subtitleDoc, aligned)
            : formatTranslatedSubtitle(subtitleDoc, aligned);
        const filename = buildSubtitleExportFilename(subtitleDoc.fileName, mode, subtitleDoc.format);
        const mimeType =
          subtitleDoc.format === 'vtt'
            ? 'text/vtt;charset=utf-8'
            : 'application/x-subrip;charset=utf-8';

        const downloaded = tryDownloadText(output, filename, mimeType);
        if (!downloaded) {
          if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
            throw new Error('当前环境无法保存文件或写入剪贴板');
          }
          await navigator.clipboard.writeText(output);
        }
        if (!isCurrentExport()) return;

        const kind = mode === 'bilingual' ? '双语字幕' : '译文字幕';
        const message = downloaded ? `已导出${kind} (${filename})` : `已复制${kind}到剪贴板`;
        setSubtitleExportState({
          mode,
          status: 'success',
          message: untranslated ? `${message}，${untranslated} 条未译，已保留原文` : message,
        });
        subtitleExportTimerRef.current = setTimeout(() => {
          setSubtitleExportState(null);
        }, 3000);
      } catch (err) {
        if (!isCurrentExport()) return;
        console.error('导出字幕失败:', err);
        setSubtitleExportState({
          mode,
          status: 'error',
          message: `导出失败：${err instanceof Error ? err.message : String(err)}`,
        });
        subtitleExportTimerRef.current = setTimeout(() => {
          setSubtitleExportState(null);
        }, 4000);
      }
    },
    [
      subtitleDoc,
      sourceText,
      response?.original,
      canBackTranslate,
      currentTranslationText,
      settings.llmConfig,
      settings.llmConfigs,
      settings.defaultPreset,
      settings.translationStyle,
      targetLang,
    ]
  );

  /** 复制命中术语的目标译文 */
  const handleCopyGlossaryTarget = useCallback((termId: string, target: string) => {
    if (!target) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(target).catch(() => {});
    }
    setCopiedGlossaryId(termId);
    if (copiedGlossaryTimerRef.current) clearTimeout(copiedGlossaryTimerRef.current);
    copiedGlossaryTimerRef.current = setTimeout(() => setCopiedGlossaryId(null), 1600);
  }, []);

  /** 打开快捷记入术语内联浮层并自动预填精简原词与译文 */
  const handleOpenQuickAddTerm = useCallback(() => {
    if (!sourceText.trim() || !currentTranslationText.trim()) return;
    setQuickTermSource(buildCompactTermDraft(sourceText));
    setQuickTermTarget(buildCompactTermDraft(currentTranslationText));
    setQuickTermError(null);
    setIsQuickAddTermOpen(true);
  }, [sourceText, currentTranslationText]);

  /** 保存快捷术语至用户专属术语库并立即刷新实时命中透视条 */
  const handleSaveQuickAddTerm = useCallback(async () => {
    const src = quickTermSource.trim();
    const tgt = quickTermTarget.trim();
    if (!src || !tgt) {
      setQuickTermError('原词与译文均不能为空');
      return;
    }
    setQuickTermSaving(true);
    setQuickTermError(null);
    try {
      const existing = customGlossary.find((e) => e.source.toLowerCase() === src.toLowerCase());
      const entry: UserGlossaryEntry = {
        id: existing?.id || `term_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        source: src,
        target: tgt,
        category: existing?.category || '通用',
        note: existing?.note,
        createdAt: existing?.createdAt || Date.now(),
      };
      await tauriService.cmdUpsertCustomGlossaryEntry(entry);
      setCustomGlossary((prev) => {
        const idx = prev.findIndex((e) => e.id === entry.id || e.source.toLowerCase() === src.toLowerCase());
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = entry;
          return next;
        }
        return [entry, ...prev];
      });
      setIsQuickAddTermOpen(false);
      setQuickTermSavedNotice(true);
      if (quickTermNoticeTimerRef.current) clearTimeout(quickTermNoticeTimerRef.current);
      quickTermNoticeTimerRef.current = setTimeout(() => setQuickTermSavedNotice(false), 2200);
    } catch (err) {
      console.error('记入术语失败:', err);
      setQuickTermError(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setQuickTermSaving(false);
    }
  }, [quickTermSource, quickTermTarget, customGlossary]);

  /** 复制开发者/CG 命名格式结果 */
  const handleCopyCaseVariant = useCallback((caseKey: string, value: string) => {
    if (!value) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(value).catch(() => {});
    }
    setCopiedCaseKey(caseKey);
    if (copiedCaseTimerRef.current) clearTimeout(copiedCaseTimerRef.current);
    copiedCaseTimerRef.current = setTimeout(() => setCopiedCaseKey(null), 1600);
  }, []);

  /** 将当前原文与译文上下文送入 AI 对话助手深究 */
  const handleAskAi = useCallback(() => {
    if (!sourceText.trim() && !currentTranslationText) return;
    window.dispatchEvent(
      new CustomEvent('catwalk:ask-ai', {
        detail: {
          source: sourceText,
          translation: currentTranslationText,
        },
      })
    );
  }, [sourceText, currentTranslationText]);

  const secondaryTranslationParams = React.useMemo(() => ({
    preset: settings.defaultPreset,
    llmConfig: settings.llmConfig,
    llmConfigs: settings.llmConfigs,
    presetDicts: settings.presetDicts,
    onlineEngines: settings.onlineEngines,
    translationTiers: settings.translationTiers,
    style: settings.translationStyle,
    baiduAppId: settings.baiduAppId,
    baiduSecret: settings.baiduSecret,
    baiduLlmApiKey: settings.baiduLlmApiKey,
    deeplApiKey: settings.deeplApiKey,
    deeplCustomUrl: settings.deeplCustomUrl,
    volcengineAccessKey: settings.volcengineAccessKey,
    volcengineSecretKey: settings.volcengineSecretKey,
    yandexApiKey: settings.yandexApiKey,
    yandexFolderId: settings.yandexFolderId,
  }), [
    settings.defaultPreset, settings.llmConfig, settings.llmConfigs, settings.presetDicts,
    settings.onlineEngines, settings.translationTiers, settings.translationStyle,
    settings.baiduAppId, settings.baiduSecret, settings.baiduLlmApiKey, settings.deeplApiKey,
    settings.deeplCustomUrl, settings.volcengineAccessKey, settings.volcengineSecretKey,
    settings.yandexApiKey, settings.yandexFolderId,
  ]);

  const dismissBackTranslation = useCallback(() => {
    ++backTranslateSeqRef.current;
    setBackTranslateState(null);
    setBackTranslateCopied(false);
  }, []);

  useLayoutEffect(() => {
    dismissBackTranslation();
    return () => { ++backTranslateSeqRef.current; };
  }, [
    dismissBackTranslation, sourceText, sourceLang, targetLang, response?.detectedLang,
    currentTranslationText, canBackTranslate, secondaryTranslationParams,
  ]);

  const multiLangSourceText = sourceText.trim();
  const hasMultiLangResults = multiLangTargets.some((code) => Boolean(getCompletedMultiLangText(multiLangResults[code])));
  useLayoutEffect(() => {
    multiLangCacheRef.current.clear();
  }, [secondaryTranslationParams]);

  useLayoutEffect(() => {
    setMultiLangResults({});
    setMultiLangRunning(false);
    setMultiLangCopiedCode(null);
    setMultiLangExportedJson(false);
    setMultiLangCopiedMd(false);
    return () => {
      ++multiLangSeqRef.current;
      if (multiLangJsonTimerRef.current) clearTimeout(multiLangJsonTimerRef.current);
      if (multiLangMdTimerRef.current) clearTimeout(multiLangMdTimerRef.current);
    };
  }, [multiLangSourceText, sourceLang, multiLangAiRefine, secondaryTranslationParams]);

  /** 切换多语种广播矩阵的目标语种胶囊 */
  const handleToggleMultiLangTarget = useCallback((code: LanguageCode) => {
    setMultiLangTargets((prev) =>
      prev.includes(code) ? prev.filter((item) => item !== code) : [...prev, code]
    );
  }, []);

  /** 并发调用 cmdUniversalTranslate 将当前原文广播翻译至全部选中语种 */
  const handleRunMultiLangBroadcast = useCallback(async () => {
    if (!multiLangSourceText || multiLangTargets.length === 0) return;

    const seq = ++multiLangSeqRef.current;
    const targetsSnapshot = [...multiLangTargets];
    const modeTag = multiLangAiRefine ? 'ai' : 'fast';
    const cacheKeyFor = (code: LanguageCode) => JSON.stringify([multiLangSourceText, sourceLang, code, modeTag]);
    const uncachedTargets: LanguageCode[] = [];
    const immediateCached: Record<string, MultiLangCardResult> = {};

    for (const code of targetsSnapshot) {
      const cached = multiLangCacheRef.current.get(cacheKeyFor(code));
      if (cached) {
        immediateCached[code] = {
          status: 'done',
          translated: cached.translated,
          engineName: cached.engineName,
          latencyMs: cached.latencyMs,
        };
      } else {
        uncachedTargets.push(code);
      }
    }

    setMultiLangResults((prev) => {
      const next = { ...prev };
      for (const code of targetsSnapshot) {
        if (immediateCached[code]) {
          next[code] = immediateCached[code];
        } else {
          next[code] = {
            status: 'loading',
            translated: '',
          };
        }
      }
      return next;
    });

    if (uncachedTargets.length === 0) {
      setMultiLangRunning(false);
      return;
    }

    setMultiLangRunning(true);

    await Promise.allSettled(
      uncachedTargets.map(async (code) => {
        const t0 = performance.now();
        try {
          const res = await tauriService.cmdUniversalTranslate({
            ...secondaryTranslationParams,
            text: multiLangSourceText,
            sourceLang,
            targetLang: code,
            skipLlm: !multiLangAiRefine,
          });
          if (seq !== multiLangSeqRef.current) return;
          const latencyMs = Math.max(1, Math.round(performance.now() - t0));
          const engine = getCompletedTranslation(res);
          const translated = engine?.translated.trim() ?? '';
          const engineName = engine?.engineName;
          if (translated) {
            if (multiLangCacheRef.current.size >= 200) {
              const oldestKey = multiLangCacheRef.current.keys().next().value;
              if (oldestKey !== undefined) multiLangCacheRef.current.delete(oldestKey);
            }
            multiLangCacheRef.current.set(cacheKeyFor(code), { translated, engineName, latencyMs });
          }
          setMultiLangResults((prev) => ({
            ...prev,
            [code]: {
              status: translated ? 'done' : 'error',
              translated,
              engineName,
              latencyMs,
              error: translated ? undefined : '未返回有效译文',
            },
          }));
        } catch (err) {
          if (seq !== multiLangSeqRef.current) return;
          const msg = err instanceof Error ? err.message : String(err || '翻译失败');
          setMultiLangResults((prev) => ({
            ...prev,
            [code]: {
              status: 'error',
              translated: '',
              error: msg,
            },
          }));
        }
      })
    );

    if (seq === multiLangSeqRef.current) {
      setMultiLangRunning(false);
    }
  }, [multiLangSourceText, multiLangTargets, sourceLang, secondaryTranslationParams, multiLangAiRefine]);

  /** 导出多语种广播结果为 i18n JSON（支持浏览器下载，受限环境回退剪贴板） */
  const handleExportMultiLangJson = useCallback(() => {
    const jsonContent = buildMultiLangI18nJson(sourceText, multiLangTargets, multiLangResults);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const filename = `catwalk_i18n_${ts}.json`;

    let downloaded = false;
    if (
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      try {
        const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
        downloaded = true;
      } catch {
        downloaded = false;
      }
    }

    if (!downloaded && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(jsonContent).catch(() => {});
    }

    setMultiLangExportedJson(true);
    if (multiLangJsonTimerRef.current) clearTimeout(multiLangJsonTimerRef.current);
    multiLangJsonTimerRef.current = setTimeout(() => setMultiLangExportedJson(false), 2000);
  }, [sourceText, multiLangTargets, multiLangResults]);

  /** 复制多语种广播结果为 Markdown 多语对照表 */
  const handleCopyMultiLangMarkdown = useCallback(() => {
    const md = buildMultiLangMarkdownTable(sourceText, multiLangTargets, multiLangResults);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(md).catch(() => {});
    }
    setMultiLangCopiedMd(true);
    if (multiLangMdTimerRef.current) clearTimeout(multiLangMdTimerRef.current);
    multiLangMdTimerRef.current = setTimeout(() => setMultiLangCopiedMd(false), 2000);
  }, [sourceText, multiLangTargets, multiLangResults]);

  /** 回译当前译文并与原文进行文本比对 */
  const handleBackTranslate = useCallback(async () => {
    const trimmedTranslation = currentTranslationText.trim();
    if (!canBackTranslate || !trimmedTranslation) return;

    const backTargetLang = resolveBackTranslateTargetLang(
      sourceLang,
      response?.detectedLang,
      sourceText,
      targetLang
    );
    const seq = ++backTranslateSeqRef.current;

    setBackTranslateState({
      status: 'loading',
      targetLang: backTargetLang,
      text: '',
      similarity: 0,
      diff: [],
    });

    try {
      const res = await tauriService.cmdUniversalTranslate({
        ...secondaryTranslationParams,
        text: trimmedTranslation,
        sourceLang: targetLang,
        targetLang: backTargetLang,
        skipLlm: true,
      });
      if (seq !== backTranslateSeqRef.current) return;

      const backText = getCompletedTranslation(res)?.translated.trim();
      if (!backText) {
        setBackTranslateState({
          status: 'error',
          targetLang: backTargetLang,
          text: '',
          similarity: 0,
          diff: [],
          error: '回译未返回有效文本',
        });
        return;
      }

      const diffRes = diffTokens(sourceText.trim(), backText);
      setBackTranslateState({
        status: 'done',
        targetLang: backTargetLang,
        text: backText,
        similarity: diffRes.similarity,
        diff: diffRes.tokens,
      });
    } catch (err) {
      if (seq !== backTranslateSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err || '回译请求失败');
      setBackTranslateState({
        status: 'error',
        targetLang: backTargetLang,
        text: '',
        similarity: 0,
        diff: [],
        error: msg,
      });
    }
  }, [canBackTranslate, currentTranslationText, sourceLang, response?.detectedLang, sourceText, targetLang, secondaryTranslationParams]);

  /** 监听外部模块（如快捷查词/划词/Spotlight）发来的转入翻译事件 */
  useEffect(() => {
    const handleOpenInTranslator = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string }>).detail;
      const incoming = typeof detail?.text === 'string' ? detail.text : '';
      if (!incoming.trim()) return;
      setImportedDoc(null);
      setSubtitleDoc(null);
      if (incoming === sourceText) {
        ++documentImportSeqRef.current;
        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        void performTranslation(incoming, sourceLang, targetLang);
      } else {
        handleSourceTextChange(incoming);
      }
    };
    window.addEventListener('catwalk:open-in-translator', handleOpenInTranslator);
    return () => {
      window.removeEventListener('catwalk:open-in-translator', handleOpenInTranslator);
    };
  }, [sourceText, sourceLang, targetLang, performTranslation, handleSourceTextChange, setSubtitleDoc]);

  /** 桌面效率快捷键：Ctrl+Enter 强制立即重译 / Ctrl+Shift+C 复制译文 / Ctrl+Shift+S 互换语言 */
  useEffect(() => {
    const handleShortcutKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey) return;

      // Ctrl+Enter / Meta+Enter：跳过防抖与缓存立即强制重译
      if (!e.shiftKey && e.key === 'Enter') {
        if (sourceText.trim()) {
          e.preventDefault();
          if (debounceTimerRef.current) {
            clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = null;
          }
          void performTranslation(sourceText, sourceLang, targetLang, { bypassCache: true });
        }
        return;
      }

      // Ctrl+Shift+C：存在译文且未框选局部文本时，一键复制当前译文
      if (e.shiftKey && e.key.toLowerCase() === 'c') {
        const activeEl = document.activeElement;
        const hasInputSelection =
          (activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement) &&
          activeEl.selectionStart !== null &&
          activeEl.selectionEnd !== null &&
          activeEl.selectionStart !== activeEl.selectionEnd;
        const hasWindowSelection = Boolean(window.getSelection?.()?.toString());
        if (currentTranslationText && !hasInputSelection && !hasWindowSelection) {
          e.preventDefault();
          handleCopy(currentTranslationText);
        }
        return;
      }

      // Ctrl+Shift+S：源语言非 auto 时互换源语言与目标语言，存在译文时同步切入原文
      if (e.shiftKey && e.key.toLowerCase() === 's') {
        if (sourceLang !== 'auto') {
          e.preventDefault();
          setIsSwappingLang(true);
          if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
          swapTimerRef.current = setTimeout(() => setIsSwappingLang(false), 380);

          const prevSrc = sourceLang;
          setSourceLang(targetLang);
          setTargetLang(prevSrc);
          prevDetectedLangRef.current = targetLang;
          if (currentTranslationText) {
            setCustomAppliedText(null);
            setSourceText(currentTranslationText);
          }
        }
      }
    };

    window.addEventListener('keydown', handleShortcutKeyDown);
    return () => {
      window.removeEventListener('keydown', handleShortcutKeyDown);
    };
  }, [sourceText, sourceLang, targetLang, currentTranslationText, performTranslation, handleCopy, setSourceText]);

  const enabledPlaceholderTabs = React.useMemo(() => {
    const tabs: { name: string; icon: React.ElementType }[] = [];
    
    // 遍历多模型配置池中所有已配置且已启用的模型
    const pool = settings.llmConfigs && settings.llmConfigs.length > 0
      ? settings.llmConfigs
      : settings.llmConfig ? [settings.llmConfig] : [];

    const readyPool = pool.filter(isConfiguredLlm);

    if (readyPool.length > 0) {
      for (const cfg of readyPool) {
        const label = cfg.model && cfg.model !== 'custom-model' ? cfg.model : (cfg.provider || 'AI');
        tabs.push({ name: `${label} 深度翻译`, icon: Bot });
      }
    } else if (settings.llmConfig && isConfiguredLlm(settings.llmConfig)) {
      const label = settings.llmConfig.model && settings.llmConfig.model !== 'custom-model' ? settings.llmConfig.model : (settings.llmConfig.provider || 'AI');
      tabs.push({ name: `${label} 深度翻译`, icon: Bot });
    }

    const dicts = settings.presetDicts;
    if (dicts && Object.values(dicts).some(Boolean)) {
      tabs.push({ name: 'CG 词库', icon: Snowflake });
    }
    const online = settings.onlineEngines;
    if (online?.bing) tabs.push({ name: 'Bing', icon: Hexagon });
    if (online?.youdao) tabs.push({ name: '有道', icon: BookOpen });
    if (online?.tencent) tabs.push({ name: '腾讯', icon: Bird });
    if (online?.caiyun) tabs.push({ name: '彩云', icon: Sparkles });
    if (online?.lingva) tabs.push({ name: 'Lingva', icon: Globe });
    if (online?.volcengine) tabs.push({ name: '火山翻译', icon: Flame });
    if (online?.urban) tabs.push({ name: 'Urban 俚语', icon: MessageSquare });
    if (online?.yandex) tabs.push({ name: 'Yandex', icon: Globe });
    if (online?.google) tabs.push({ name: 'Google', icon: Globe });
    if (online?.deepl && (settings.deeplApiKey?.trim() || settings.deeplCustomUrl?.trim())) {
      tabs.push({ name: 'DeepL', icon: Zap });
    }
    if (online?.baidu && settings.baiduAppId?.trim() && settings.baiduSecret?.trim()) {
      tabs.push({ name: '百度', icon: PawPrint });
    }
    if (online?.myMemory) tabs.push({ name: 'MyMemory', icon: Brain });
    if (tabs.length === 0) {
      tabs.push({ name: 'Bing', icon: Hexagon });
    }
    return tabs;
  }, [
    settings.llmConfig,
    settings.llmConfigs,
    settings.presetDicts,
    settings.onlineEngines,
    settings.deeplApiKey,
    settings.deeplCustomUrl,
    settings.baiduAppId,
    settings.baiduSecret,
  ]);

  useEffect(() => {
    updateScrollState();
  }, [enabledPlaceholderTabs.length, updateScrollState]);

  const activeEngineTabKey = React.useMemo(() => {
    if (preferredEngine === 'auto') return 'auto';
    if (response?.engines && response.engines.length > 0) {
      return `eng_${selectedEngineIndex}`;
    }
    const phIdx = enabledPlaceholderTabs.findIndex(
      (tab) => tab.name.toLowerCase() === preferredEngine.toLowerCase()
    );
    return phIdx >= 0 ? `ph_${phIdx}` : null;
  }, [preferredEngine, response?.engines, selectedEngineIndex, enabledPlaceholderTabs]);

  const engineTabSlider = useSlidingIndicator<HTMLDivElement>(activeEngineTabKey, [
    response?.engines?.length,
    enabledPlaceholderTabs.length,
    isCopilotOpen,
  ]);



  const { isLight } = useAppTheme();

  const renderCgPopoverTooltip = (
    original: string,
    translated: string,
    sourceTier: string,
    cgDomainNote?: string
  ) => (
    <div
      role="tooltip"
      aria-label="CG 专有名词释义浮层"
      className="absolute z-50 bottom-full mb-2.5 left-1/2 -translate-x-1/2 w-72 p-3.5 rounded-xl shadow-2xl border backdrop-blur-xl animate-in fade-in zoom-in-95 transition-all text-left pointer-events-none bg-slate-900/95 border-sky-400/40 text-zinc-100 ring-1 ring-sky-400/30"
    >
      <div className="flex items-center justify-between border-b border-zinc-700/80 pb-2 mb-2">
        <span className="flex items-center space-x-1.5 font-bold text-xs text-sky-400">
          <Snowflake className="h-3.5 w-3.5" />
          <span>CG 专有名词释义</span>
        </span>
        <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-400/30 font-mono font-semibold">
          {sourceTier || '3D 词库'}
        </span>
      </div>
      <div className="space-y-2 text-xs">
        <div>
          <span className="text-[11px] font-semibold text-zinc-400 block mb-0.5">英文原词：</span>
          <p className="font-mono text-white font-bold bg-zinc-800/60 px-2 py-1 rounded border border-white/5 break-words">
            {original}
          </p>
        </div>
        <div>
          <span className="text-[11px] font-semibold text-zinc-400 block mb-0.5">中文标准定名：</span>
          <p className="text-sky-300 font-bold bg-sky-950/40 px-2 py-1 rounded border border-sky-500/20 break-words">
            {translated}
          </p>
        </div>
        <div>
          <span className="text-[11px] font-semibold text-zinc-400 block mb-0.5">3D 软件应用提示：</span>
          <p className="text-zinc-200 text-[11px] leading-relaxed bg-zinc-800/80 p-2 rounded border border-white/10">
            {cgDomainNote || getCgSoftwareHint(original, translated)}
          </p>
        </div>
      </div>
      <div className="absolute top-full left-1/2 -translate-x-1/2 -mt-[1px] border-4 border-transparent border-t-slate-900" />
    </div>
  );

  return (
    <div
      className={`space-y-4 w-full max-w-[1600px] mx-auto font-sans rounded-3xl transition-shadow ${
        imageDragOver ? "ring-2 ring-sky-400 ring-offset-4 ring-offset-transparent shadow-lg" : ""
      }`}
      onPaste={handleNativePaste}
      onDrop={handleNativeDrop}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer?.types || []).includes("Files")) {
          e.preventDefault();
          if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'copy';
          }
          setImageDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setImageDragOver(false);
        }
      }}
    >
      {/* Page Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className={`flex h-9 w-9 items-center justify-center rounded-xl border transition-all ${
            isLight
              ? 'bg-blue-500/10 border-blue-500/20 text-blue-600 shadow-xs'
              : 'bg-white/[0.06] border-white/10 text-sky-400 shadow-inner backdrop-blur-md'
          }`}>
            <Languages className="h-4.5 w-4.5" />
          </span>
          <div>
            <h1 className={`text-base font-bold tracking-tight ${isLight ? 'text-slate-900' : 'text-white'}`}>文本翻译</h1>
            <p className={`text-xs ${isLight ? 'text-slate-500 font-medium' : 'text-zinc-400'}`}>
              多引擎对照 · 3D/CG 专业词库 · 支持粘贴 / 拖入多张图片批量翻译
            </p>
          </div>
        </div>
        <span className={`hidden sm:inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-full border ${
          isLight ? 'bg-slate-100/90 border-slate-200 text-slate-600' : 'bg-white/[0.04] border-white/[0.08] text-zinc-300'
        }`}>
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
          实时防抖 · 输入即译
        </span>
      </div>

      {fileNotice && (
        <div
          role="status"
          data-testid="unsupported-drop-notice"
          className={`flex items-center justify-between gap-2 px-3.5 py-2 rounded-xl border text-xs transition-all ${
            isLight
              ? 'bg-amber-50/95 border-amber-300/80 text-amber-900'
              : 'bg-amber-500/15 border-amber-400/35 text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-500" />
            <span className="truncate">{fileNotice}</span>
          </div>
          <button
            type="button"
            aria-label="关闭文件提示"
            onClick={() => showFileNotice(null)}
            className={`p-1 rounded-md shrink-0 cursor-pointer transition ${
              isLight ? 'hover:bg-amber-200/60 text-amber-800' : 'hover:bg-amber-400/20 text-amber-200'
            }`}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 图片翻译结果面板（粘贴 / 拖入多张图片，批量排队翻译） */}
      {imageItems.length > 0 && (
        <div
          className="lg-panel relative p-4 rounded-2xl transition-colors"
          style={{ background: 'var(--g-surface)' }}
          data-testid="image-translate-panel"
        >
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2 min-w-0">
              <ImageIcon className="h-4 w-4 text-sky-500 shrink-0" />
              <span className={`text-sm font-bold ${isLight ? 'text-slate-800' : 'text-white'}`}>图片翻译</span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400 border border-sky-400/30 shrink-0">
                {imageItems.length} 张 · 共 {imageItems.reduce((n, it) => n + (it.result?.blocks.length || 0), 0)} 行
              </span>
              {imageItems.some((it) => !it.result && !it.error) && (
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-500 border border-amber-400/30 shrink-0 animate-pulse">
                  翻译中…
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {/* 视图模式切换：覆写 / 原图 / 双语 / 纯文（带弹性滑动高亮） */}
              <div
                ref={imageViewModeSlider.containerRef}
                className={`relative flex items-center p-0.5 rounded-lg border text-xs shrink-0 ${
                  isLight ? 'bg-slate-100/90 border-slate-200' : 'bg-white/5 border-white/10'
                }`}
              >
                <SlidingHighlight
                  rect={imageViewModeSlider.rect}
                  isReady={imageViewModeSlider.isReady}
                  variant="solid"
                  radiusClass="rounded-md"
                  testId="image-view-mode-slider"
                />
                <button
                  ref={imageViewModeSlider.registerItem('overlay')}
                  type="button"
                  onClick={() => setImageViewMode('overlay')}
                  className={`relative z-10 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                    imageViewMode === 'overlay'
                      ? imageViewModeSlider.isReady
                        ? 'text-white font-semibold'
                        : 'bg-sky-500 text-white shadow-xs'
                      : isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                  title="原位覆写 (高质感磨砂自适应排版)"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>覆写</span>
                </button>
                <button
                  ref={imageViewModeSlider.registerItem('original')}
                  type="button"
                  onClick={() => setImageViewMode('original')}
                  className={`relative z-10 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                    imageViewMode === 'original'
                      ? imageViewModeSlider.isReady
                        ? 'text-white font-semibold'
                        : 'bg-sky-500 text-white shadow-xs'
                      : isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                  title="纯净原图 (临时隐藏翻译以对比原图)"
                >
                  <Eye className="h-3 w-3" />
                  <span>原图</span>
                </button>
                <button
                  ref={imageViewModeSlider.registerItem('bilingual')}
                  type="button"
                  onClick={() => setImageViewMode('bilingual')}
                  className={`relative z-10 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                    imageViewMode === 'bilingual'
                      ? imageViewModeSlider.isReady
                        ? 'text-white font-semibold'
                        : 'bg-sky-500 text-white shadow-xs'
                      : isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                  title="双语对照 (原位展示原文与译文)"
                >
                  <Type className="h-3 w-3" />
                  <span>双语</span>
                </button>
                <button
                  ref={imageViewModeSlider.registerItem('text')}
                  type="button"
                  onClick={() => setImageViewMode('text')}
                  className={`relative z-10 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                    imageViewMode === 'text'
                      ? imageViewModeSlider.isReady
                        ? 'text-white font-semibold'
                        : 'bg-sky-500 text-white shadow-xs'
                      : isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                  title="纯译文排版 (像文章一样通读完整译文段落)"
                >
                  <FileText className="h-3 w-3" />
                  <span>纯文</span>
                </button>
              </div>

              {/* 引擎切换下拉菜单（动态联动所有已配置 AI 模型池、在线渠道与专业词库） */}
              <div className="flex items-center gap-1.5 text-xs shrink-0">
                <span className="text-[11px] font-medium shrink-0 whitespace-nowrap" style={{ color: 'var(--g-text-3)' }}>通道:</span>
                <GlassSelect
                  value={imageTranslateEngine}
                  icon={<Globe className="h-3.5 w-3.5 text-sky-500" />}
                  options={[{ value: imageEngineChoices.auto.value, label: imageEngineChoices.auto.label }]}
                  groups={imageEngineChoices.groups.map((g) => ({
                    key: g.key,
                    label: g.label,
                    options: g.options.map((o) => ({ value: o.value, label: o.label })),
                  }))}
                  onChange={async (newEngine) => {
                    setImageTranslateEngine(newEngine);
                    setImageItems((prev) =>
                      prev.map((it) => ({
                        ...it,
                        isTranslating: true,
                        error: null,
                      }))
                    );
                    for (const it of imageItems) {
                      await translateImageItem(it, newEngine);
                    }
                  }}
                  title="切换图片翻译通道并立即重译"
                  size="sm"
                  variant="rounded"
                  menuMinWidth={250}
                  triggerClassName="min-w-[130px] max-w-[230px]"
                />
              </div>

              {imageItems.some((it) => (it.result?.blocks || []).length > 0) && (
                <button
                  type="button"
                  onClick={handleCopyAllImage}
                  className={`flex items-center gap-1 text-[10px] font-bold px-2 py-1 rounded-lg border transition cursor-pointer shrink-0 ${
                    isLight
                      ? 'bg-slate-100 hover:bg-slate-200 text-slate-600 border-slate-300'
                      : 'bg-white/5 hover:bg-white/10 text-zinc-300 border-white/10'
                  }`}
                  title="复制全部图片的译文"
                >
                  {imageCopied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                  <span>{imageCopied ? '已复制' : '复制全部'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={closeImagePanel}
                className={`p-1.5 rounded-lg transition cursor-pointer shrink-0 ${
                  isLight ? 'text-slate-400 hover:text-rose-500 hover:bg-slate-100' : 'text-zinc-500 hover:text-rose-400 hover:bg-white/5'
                }`}
                title="关闭图片翻译"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="space-y-3">
            {imageItems.map((item) => {
              const itemBusy = !item.result && !item.error;
              return (
                <div
                  key={item.id}
                  className={`rounded-xl border p-2.5 ${isLight ? 'bg-slate-50/70 border-slate-200' : 'bg-white/[0.02] border-white/[0.06]'}`}
                  data-testid="image-queue-item"
                >
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`text-[11px] font-semibold truncate ${isLight ? 'text-slate-700' : 'text-zinc-300'}`}>
                        {item.name}
                      </span>
                      {item.result && (
                        <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-500 border border-sky-400/20 shrink-0">
                          {item.result.blocks.length} 行 · {item.result.imageWidth}×{item.result.imageHeight}
                        </span>
                      )}
                      {(item.isTranslating || itemBusy) && (
                        <span className="inline-flex items-center gap-1 text-[9px] font-mono text-amber-500 shrink-0">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>{item.result ? '重译中…' : '识别中…'}</span>
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                      {item.result && item.result.blocks.length > 0 && (
                        <>
                          <button
                            type="button"
                            data-testid="download-translated-image-btn"
                            disabled={composedFeedback[item.id]?.status === 'busy'}
                            onClick={() => void handleDownloadComposedImage(item, imageViewMode)}
                            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium border transition cursor-pointer disabled:opacity-60 ${
                              composedFeedback[item.id]?.action === 'download' && composedFeedback[item.id]?.status === 'success'
                                ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-600 dark:text-emerald-400'
                                : isLight
                                ? 'bg-white hover:bg-slate-100 border-slate-200 text-slate-700'
                                : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-200'
                            }`}
                            title="合成并下载原分辨率译文图 PNG"
                          >
                            <Download className="h-3 w-3 text-sky-500" />
                            <span>
                              {composedFeedback[item.id]?.action === 'download' && composedFeedback[item.id]?.status === 'busy'
                                ? '合成中…'
                                : composedFeedback[item.id]?.action === 'download' && composedFeedback[item.id]?.status === 'success'
                                ? '已保存'
                                : '💾 下载译文图'}
                            </span>
                          </button>
                          <button
                            type="button"
                            data-testid="copy-translated-image-btn"
                            disabled={composedFeedback[item.id]?.status === 'busy'}
                            onClick={() => void handleCopyComposedImage(item, imageViewMode)}
                            className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium border transition cursor-pointer disabled:opacity-60 ${
                              composedFeedback[item.id]?.action === 'copy' && composedFeedback[item.id]?.status === 'success'
                                ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-600 dark:text-emerald-400'
                                : isLight
                                ? 'bg-white hover:bg-slate-100 border-slate-200 text-slate-700'
                                : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-200'
                            }`}
                            title="合成并一键复制译文图到剪贴板"
                          >
                            <Copy className="h-3 w-3 text-violet-500" />
                            <span>
                              {composedFeedback[item.id]?.action === 'copy' && composedFeedback[item.id]?.status === 'busy'
                                ? '复制中…'
                                : composedFeedback[item.id]?.action === 'copy' && composedFeedback[item.id]?.status === 'success'
                                ? '已复制图'
                                : '📋 复制译文图'}
                            </span>
                          </button>
                        </>
                      )}
                      {item.error && (
                        <button
                          type="button"
                          onClick={() => retryImageItem(item.id)}
                          className="flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium border border-amber-400/40 text-amber-500 hover:bg-amber-500/20 transition cursor-pointer"
                          title="重试此图片"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>重试</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeImageItem(item.id)}
                        className={`p-1 rounded-md transition cursor-pointer ${
                          isLight ? 'text-slate-400 hover:text-rose-500 hover:bg-slate-100' : 'text-zinc-500 hover:text-rose-400 hover:bg-white/5'
                        }`}
                        title="从队列移除此图片"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {composedFeedback[item.id] && composedFeedback[item.id].status !== 'busy' && (
                    <div
                      data-testid="composed-image-feedback"
                      role="status"
                      className={`mb-2 flex items-center gap-2 text-[11px] px-3 py-1.5 rounded-lg border ${
                        composedFeedback[item.id].status === 'success'
                          ? 'bg-emerald-500/10 border-emerald-400/30 text-emerald-600 dark:text-emerald-400'
                          : 'bg-rose-500/10 border-rose-400/30 text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      <span className="min-w-0 truncate">{composedFeedback[item.id].message}</span>
                    </div>
                  )}

                  {item.error && (
                    <div className="mb-2 flex items-center gap-2 text-[11px] px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-400/30 text-amber-500">
                      <span className="min-w-0 truncate">{item.error}</span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
                    {/* 左：原图/覆写/纯文本排版 */}
                    {imageViewMode === 'text' ? (
                      <div className={`relative p-3.5 rounded-xl border max-h-[380px] overflow-y-auto space-y-3 ${
                        isLight ? 'bg-slate-50/90 border-slate-200' : 'bg-white/[0.02] border-white/10'
                      }`}>
                        <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-white/10">
                          <span className={`text-xs font-bold ${isLight ? 'text-slate-800' : 'text-zinc-200'}`}>
                            📑 纯译文排版通读 (共 {item.result?.blocks.length || 0} 段)
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const full = (item.result?.blocks || []).map((b) => b.translated).join('\n\n');
                              if (full) {
                                navigator.clipboard.writeText(full);
                                setImageCopied(true);
                                setTimeout(() => setImageCopied(false), 1500);
                              }
                            }}
                            className={`flex items-center gap-1 text-[10px] font-medium px-2 py-1 rounded-md border transition cursor-pointer ${
                              isLight ? 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300' : 'bg-white/5 hover:bg-white/10 text-zinc-200 border-white/10'
                            }`}
                          >
                            {imageCopied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                            <span>{imageCopied ? '已复制整篇' : '复制整篇译文'}</span>
                          </button>
                        </div>
                        <div className="space-y-2 text-xs leading-relaxed select-text font-normal">
                          {(item.result?.blocks || []).map((b, bi) => (
                            <p key={bi} className={`break-words ${isLight ? 'text-slate-800' : 'text-zinc-200'}`}>
                              {b.translated}
                            </p>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className={`relative overflow-hidden rounded-xl border group/imgcard self-start ${isLight ? 'border-slate-200 bg-slate-100/50' : 'border-white/10 bg-black/20'}`}>
                        <ImageTranslateCardViewer
                          item={item}
                          viewMode={imageViewMode}
                          isLight={isLight}
                          copiedBlockIndex={copiedBlockIndex}
                          onCopyBlock={(key, text) => {
                            navigator.clipboard.writeText(text);
                            setCopiedBlockIndex(key);
                            setTimeout(() => setCopiedBlockIndex((k) => (k === key ? null : k)), 1500);
                          }}
                          hoveredBlockKey={hoveredBlockKey}
                          onHoverBlock={setHoveredBlockKey}
                          onOpenZoom={(targetItem) => {
                            openZoomModal(targetItem, imageViewMode);
                          }}
                          isModal={false}
                        />
                        {(item.isTranslating || itemBusy) && (
                          <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px] flex items-center justify-center gap-1.5 z-40">
                            <Loader2 className="h-4 w-4 text-white animate-spin" />
                            <span className="text-xs text-white font-mono">{item.result ? '通道重译中…' : '识别中…'}</span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* 右：行级对照列表（彻底取消截断，支持自然折行与单行一键复制） */}
                    <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
                      {itemBusy && (
                        <div className="space-y-1.5">
                          {[0, 1, 2].map((k) => (
                            <div key={k} className={`h-12 rounded-lg animate-pulse ${isLight ? 'bg-slate-100' : 'bg-white/5'}`} />
                          ))}
                        </div>
                      )}
                      {(item.result?.blocks || []).map((b, bi) => {
                        const blockKey = `${item.id}-${bi}`;
                        const isRowCopied = copiedBlockIndex === blockKey;
                        const isHovered = hoveredBlockKey === blockKey;
                        const tierInfo = formatSourceTier(b.sourceTier);

                        return (
                          <div
                            key={bi}
                            onMouseEnter={() => setHoveredBlockKey(blockKey)}
                            onMouseLeave={() => setHoveredBlockKey((k) => (k === blockKey ? null : k))}
                            className={`p-2.5 rounded-xl border text-xs transition-all duration-150 ${
                              isHovered
                                ? isLight
                                  ? 'bg-sky-50/90 border-sky-300 shadow-sm'
                                  : 'bg-sky-500/10 border-sky-400/50 shadow-md'
                                : isLight
                                ? 'bg-slate-50/90 border-slate-200/80 hover:border-slate-300'
                                : 'bg-white/[0.03] border-white/[0.06] hover:border-white/15'
                            }`}
                          >
                            {/* 顶部辅助行：行号、置信度、来源标签与单项复制按钮 */}
                            <div className="flex items-center justify-between gap-2 mb-1.5">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-[10px] font-mono font-bold px-1.5 py-0.2 rounded bg-slate-200/70 dark:bg-white/10 text-slate-600 dark:text-zinc-300">
                                  #{bi + 1}
                                </span>
                                <span className="text-[10px] font-mono opacity-70">
                                  {(b.confidence * 100).toFixed(0)}%
                                </span>
                                <span className={`text-[10px] font-medium px-1.5 py-0.2 rounded border shrink-0 ${
                                  tierInfo.isLlm
                                    ? 'bg-purple-500/15 text-purple-600 dark:text-purple-400 border-purple-400/30'
                                    : tierInfo.isDict
                                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-400/30'
                                    : 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-400/30'
                                }`}>
                                  {tierInfo.label}
                                </span>
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  data-testid={`edit-image-block-${bi}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (editingBlock?.itemId === item.id && editingBlock.blockIndex === bi) {
                                      setEditingBlock(null);
                                    } else {
                                      setEditingBlock({ itemId: item.id, blockIndex: bi });
                                      setEditingBlockDraft(b.translated || b.original);
                                    }
                                  }}
                                  className={`flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-md border transition cursor-pointer shrink-0 ${
                                    editingBlock?.itemId === item.id && editingBlock.blockIndex === bi
                                      ? 'bg-sky-500/15 border-sky-400/40 text-sky-600 dark:text-sky-400 font-bold'
                                      : isLight
                                      ? 'bg-white hover:bg-slate-100 border-slate-200 text-slate-600 shadow-xs'
                                      : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-300'
                                  }`}
                                  title="行级内联精修此行译文"
                                >
                                  <Pencil className="h-3 w-3" />
                                  <span>✏️ 编辑</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (b.translated) {
                                      navigator.clipboard.writeText(b.translated);
                                      setCopiedBlockIndex(blockKey);
                                      setTimeout(() => setCopiedBlockIndex((k) => (k === blockKey ? null : k)), 1500);
                                    }
                                  }}
                                  className={`flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-md border transition cursor-pointer shrink-0 ${
                                    isRowCopied
                                      ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-600 dark:text-emerald-400 font-bold'
                                      : isLight
                                      ? 'bg-white hover:bg-slate-100 border-slate-200 text-slate-600 shadow-xs'
                                      : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-300'
                                  }`}
                                  title="复制单行译文"
                                >
                                  {isRowCopied ? (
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
                            </div>

                            {/* 原文：自然换行 */}
                            <div className="mb-1">
                              <p className={`text-[11px] font-mono break-words leading-relaxed select-text ${
                                isLight ? 'text-slate-500' : 'text-zinc-400'
                              }`}>
                                {b.original}
                              </p>
                            </div>

                            {/* 译文：支持行级内联精修，保存后即时刷新左侧覆写与导出图 */}
                            <div>
                              {editingBlock?.itemId === item.id && editingBlock.blockIndex === bi ? (
                                <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                                  <input
                                    type="text"
                                    autoFocus
                                    data-testid={`edit-image-block-input-${bi}`}
                                    value={editingBlockDraft}
                                    onChange={(e) => setEditingBlockDraft(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        saveBlockTranslation(item.id, bi, editingBlockDraft);
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setEditingBlock(null);
                                      }
                                    }}
                                    className={`flex-1 min-w-0 px-2 py-1 rounded-lg border text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-sky-500/40 ${
                                      isLight
                                        ? 'bg-white border-sky-300 text-slate-900'
                                        : 'bg-zinc-900/90 border-sky-400/50 text-zinc-100'
                                    }`}
                                    aria-label={`编辑第 ${bi + 1} 行译文`}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => saveBlockTranslation(item.id, bi, editingBlockDraft)}
                                    className="px-2 py-1 rounded-lg text-[10px] font-semibold bg-sky-500 hover:bg-sky-600 text-white transition cursor-pointer shrink-0"
                                    title="保存修改 (Enter)"
                                  >
                                    保存
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingBlock(null)}
                                    className={`px-1.5 py-1 rounded-lg text-[10px] font-medium border transition cursor-pointer shrink-0 ${
                                      isLight
                                        ? 'bg-white hover:bg-slate-100 border-slate-200 text-slate-600'
                                        : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-300'
                                    }`}
                                    title="取消编辑 (Esc)"
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <p className={`text-xs font-bold break-words leading-relaxed select-text ${
                                  isLight ? 'text-slate-900' : 'text-zinc-100'
                                }`}>
                                  {b.translated || b.original}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                      {item.result && !item.result.blocks.length && !item.error && (
                        <p className={`text-xs ${isLight ? 'text-slate-400' : 'text-zinc-500'}`}>未识别到文本行</p>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Top Language Bridge + Exposed Segmented Style + AI Copilot Toggle */}
      <div
        className={`lg-panel relative z-30 flex flex-wrap items-center justify-between gap-2.5 p-2.5 rounded-2xl transition-colors ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
        style={{ background: 'var(--g-surface)' }}
      >
        {/* 方案 A 紧凑语言胶囊桥 */}
        <div
          className="flex flex-wrap items-center gap-1.5 p-1 rounded-full border"
          style={{
            background: 'var(--g-surface-2)',
            borderColor: 'var(--g-hairline)',
          }}
        >
          <LanguageDropdown
            label="源语言"
            value={sourceLang}
            options={SUPPORTED_LANGUAGES}
            onChange={setSourceLang}
            detectedName={detectedLangName}
            quickCodes={["auto", "en", "zh-CN", "ja"]}
            compact
          />

          <button
            type="button"
            onClick={handleSwapLanguages}
            className={`flex items-center justify-center h-7 w-7 rounded-full border transition cursor-pointer active:scale-95 ${
              isSwappingLang ? 'animate-swap-spin' : ''
            } ${
              isLight
                ? 'hover:bg-[var(--accent)] hover:text-white text-slate-700'
                : 'hover:bg-[var(--accent)] hover:text-white text-zinc-300'
            }`}
            style={{
              background: 'var(--g-surface)',
              borderColor: 'var(--g-hairline)',
            }}
            title="互换源语言与目标语言"
          >
            <ArrowRightLeft className="h-3.5 w-3.5" />
          </button>

          <LanguageDropdown
            label="目标语言"
            value={targetLang}
            options={SUPPORTED_LANGUAGES.filter((l) => l.code !== "auto")}
            onChange={setTargetLang}
            quickCodes={["zh-CN", "en", "ja", "ko"]}
            align="right"
            compact
          />
        </div>

        {/* 右侧：方案 C 外露三段式风格胶囊 + 多语种广播 + AI 副驾抽屉开关 */}
        <div className="flex flex-wrap items-center gap-2">
          <TranslationStyleDropdown
            variant="segmented"
            value={settings.translationStyle || 'free'}
            onChange={setTranslationStyle}
          />

          <button
            type="button"
            data-testid="multilang-matrix-toggle"
            aria-expanded={isMultiLangOpen}
            onClick={() => setIsMultiLangOpen((v) => !v)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-semibold transition cursor-pointer active:scale-95"
            style={{
              background: isMultiLangOpen ? 'var(--accent-soft)' : 'var(--g-surface-2)',
              borderColor: isMultiLangOpen ? 'var(--accent-border)' : 'var(--g-hairline)',
              color: isMultiLangOpen ? 'var(--accent-text)' : 'var(--g-text-2)',
            }}
            title={isMultiLangOpen ? "收起多语种矩阵同时广播翻译面板" : "展开多语种矩阵同时广播翻译面板"}
          >
            <span>🌐 多语种广播</span>
          </button>

          <button
            type="button"
            data-testid="toggle-copilot-btn"
            aria-expanded={isCopilotOpen}
            onClick={() => setIsCopilotOpen((v) => !v)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-semibold transition cursor-pointer active:scale-95"
            style={{
              background: isCopilotOpen ? 'var(--accent-soft)' : 'var(--g-surface-2)',
              borderColor: isCopilotOpen ? 'var(--accent-border)' : 'var(--g-hairline)',
              color: isCopilotOpen ? 'var(--accent-text)' : 'var(--g-text-2)',
            }}
            title={isCopilotOpen ? "收起右侧 AI 深度解析副驾" : "展开右侧 AI 深度解析副驾"}
          >
            <Sparkles className={`h-3.5 w-3.5 ${deepLoading ? 'animate-spin' : ''}`} />
            <span>AI 副驾</span>
            <span className="text-[10px] opacity-75">{isCopilotOpen ? '已展开' : '已收起'}</span>
          </button>
        </div>
      </div>

      {/* Main Workspace: Dual Glass Islands + Collapsible AI Copilot Drawer (900px+ 默认左右并排) */}
      <div className="flex flex-col min-[900px]:flex-row gap-4 items-stretch">
        <div className="flex-1 min-w-0 flex flex-col gap-3">
        <div className="grid grid-cols-1 min-[840px]:grid-cols-2 gap-4">
        {/* Left Pane: Source Input */}
        <div className="translator-pane flex flex-col h-[clamp(270px,42vh,540px)] p-4 rounded-2xl min-w-0">
          <div className={`flex items-center justify-between gap-1.5 pb-2 border-b text-xs flex-nowrap min-w-0 ${
            isLight ? 'border-black/5 text-slate-700' : 'border-white/5 text-zinc-300'
          }`}>
            <span className={`font-semibold whitespace-nowrap shrink-0 ${isLight ? 'text-slate-800' : 'text-zinc-100'}`}>原文</span>
            <div className="flex items-center gap-0.5 flex-nowrap min-w-0 overflow-visible">
              <input
                ref={imageFileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) {
                    void enqueueImages(Array.from(files));
                  }
                  e.target.value = '';
                }}
              />
              <input
                ref={docFileInputRef}
                type="file"
                accept={SUPPORTED_DOC_EXTENSIONS.join(',')}
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    void handleImportDocFile(file);
                  }
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => imageFileInputRef.current?.click()}
                className={`flex items-center gap-1 px-1.5 py-1 rounded-md text-[11.5px] whitespace-nowrap shrink-0 transition cursor-pointer ${
                  isLight ? 'hover:bg-black/5 text-slate-700 hover:text-slate-900' : 'hover:bg-white/10 text-zinc-300 hover:text-zinc-100'
                }`}
                title="选择本地图片翻译（亦支持直接 Ctrl+V 粘贴或拖入图片）"
              >
                <ImageIcon className="h-3.5 w-3.5 text-sky-500" />
                <span>图片</span>
              </button>
              <button
                type="button"
                data-testid="import-doc-button"
                onClick={() => docFileInputRef.current?.click()}
                className={`flex items-center gap-1 px-1.5 py-1 rounded-md text-[11.5px] whitespace-nowrap shrink-0 transition cursor-pointer ${
                  isLight ? 'hover:bg-black/5 text-slate-700 hover:text-slate-900' : 'hover:bg-white/10 text-zinc-300 hover:text-zinc-100'
                }`}
                title="导入本地文档、字幕或代码文件翻译（支持直接拖入）"
              >
                <FileText className="h-3.5 w-3.5 text-emerald-500" />
                <span>文档</span>
              </button>
              <button
                type="button"
                onClick={handlePaste}
                className={`flex items-center gap-1 px-1.5 py-1 rounded-md text-[11.5px] whitespace-nowrap shrink-0 transition cursor-pointer ${
                  isLight ? 'hover:bg-black/5 text-slate-700 hover:text-slate-900' : 'hover:bg-white/10 text-zinc-300 hover:text-zinc-100'
                }`}
                title="粘贴剪贴板文本或图片"
              >
                <Clipboard className="h-3.5 w-3.5" />
                <span>粘贴</span>
              </button>

              {/* 常用短语 / 模板收藏夹浮层（默认不挂载 input，点击后按需挂载） */}
              <div ref={snippetsMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  data-testid="translator-snippets-btn"
                  aria-label="常用短语"
                  aria-expanded={isSnippetsOpen}
                  aria-haspopup="dialog"
                  onClick={() => setIsSnippetsOpen((prev) => !prev)}
                  className={`flex items-center gap-1 px-1.5 py-1 rounded-md text-[11.5px] border whitespace-nowrap shrink-0 transition cursor-pointer ${
                    isSnippetsOpen
                      ? 'font-semibold shadow-xs'
                      : isLight
                      ? 'border-transparent hover:bg-black/5 text-slate-700 hover:text-slate-900'
                      : 'border-transparent hover:bg-white/10 text-zinc-300 hover:text-zinc-100'
                  }`}
                  style={
                    isSnippetsOpen
                      ? {
                          background: 'var(--accent-soft)',
                          borderColor: 'var(--accent-border)',
                          color: 'var(--accent-text)',
                        }
                      : undefined
                  }
                  title="打开常用短语与高频场景模板收藏夹"
                >
                  <Bookmark className="h-3.5 w-3.5" style={isSnippetsOpen ? { color: 'var(--accent-text)' } : undefined} />
                  <span>短语</span>
                </button>

                {isSnippetsOpen && (
                  <div
                    role="dialog"
                    aria-label="常用短语与模板收藏夹"
                    data-testid="translator-snippets-popover"
                    className={`vision-popover-frost absolute right-0 top-[calc(100%+8px)] z-50 w-80 max-w-[calc(100vw-2rem)] p-3 rounded-2xl border shadow-2xl backdrop-blur-xl space-y-2.5 ${
                      isLight
                        ? 'bg-white/95 border-slate-200/90 text-slate-800 shadow-slate-900/15'
                        : 'bg-zinc-900/95 border-white/15 text-zinc-100 shadow-black/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 pb-1.5 border-b" style={{ borderColor: 'var(--g-hairline)' }}>
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Bookmark className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
                        <span className="text-xs font-semibold truncate">常用短语与模板</span>
                        <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                          isLight ? 'bg-slate-100 text-slate-600' : 'bg-white/10 text-zinc-300'
                        }`}>
                          {snippets.length}
                        </span>
                      </div>
                      <button
                        type="button"
                        aria-label="关闭常用短语浮层"
                        onClick={() => setIsSnippetsOpen(false)}
                        className={`p-1 rounded-md cursor-pointer transition ${
                          isLight ? 'hover:bg-slate-100 text-slate-500' : 'hover:bg-white/10 text-zinc-400'
                        }`}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {/* 保存当前原文为新短语 */}
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        aria-label="短语标题"
                        data-testid="snippet-title-input"
                        value={snippetTitleDraft}
                        onChange={(e) => setSnippetTitleDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && sourceText.trim()) {
                            e.preventDefault();
                            handleSaveCurrentAsSnippet();
                          }
                        }}
                        placeholder="短语标题（留空自动命名）"
                        className={`flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:ring-2 focus:ring-sky-500/40 ${
                          isLight
                            ? 'bg-slate-50 border-slate-200 text-slate-900 placeholder:text-slate-400'
                            : 'bg-zinc-800/90 border-white/10 text-zinc-100 placeholder:text-zinc-500'
                        }`}
                      />
                      <button
                        type="button"
                        data-testid="save-current-snippet-btn"
                        disabled={!sourceText.trim()}
                        onClick={handleSaveCurrentAsSnippet}
                        className="lg-btn lg-btn-primary px-2.5 py-1.5 rounded-lg text-[11px] font-semibold whitespace-nowrap shrink-0 disabled:opacity-45 cursor-pointer"
                        title={sourceText.trim() ? '将当前原文保存至常用短语' : '请先在原文框输入内容'}
                      >
                        {snippetSavedNotice ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-300" />
                            <span>已收藏</span>
                          </>
                        ) : (
                          <>
                            <Plus className="h-3 w-3" />
                            <span>存当前原文</span>
                          </>
                        )}
                      </button>
                    </div>

                    {/* 收藏短语列表 */}
                    <div className="max-h-60 overflow-y-auto space-y-1.5 pr-0.5 scrollbar-thin">
                      {snippets.length === 0 ? (
                        <div className={`py-5 text-center space-y-2 rounded-xl border border-dashed ${
                          isLight ? 'border-slate-200 text-slate-500' : 'border-white/10 text-zinc-400'
                        }`}>
                          <p className="text-[11px]">暂无收藏短语，可将常用原文保存至此</p>
                          <button
                            type="button"
                            onClick={handleResetDefaultSnippets}
                            className="text-[11px] font-semibold underline cursor-pointer"
                            style={{ color: 'var(--accent-text)' }}
                          >
                            恢复 3 条内置模板
                          </button>
                        </div>
                      ) : (
                        snippets.map((snippet, idx) => (
                          <div
                            key={snippet.id}
                            data-testid={`snippet-item-${idx}`}
                            className={`group flex items-start justify-between gap-2 p-2 rounded-xl border transition ${
                              isLight
                                ? 'bg-slate-50/80 border-slate-200/80 hover:border-sky-300 hover:bg-sky-50/50'
                                : 'bg-white/[0.04] border-white/10 hover:border-sky-400/40 hover:bg-white/[0.08]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => handleApplySnippet(snippet)}
                              className="flex-1 min-w-0 text-left space-y-0.5 cursor-pointer"
                              title="点击一键填入原文框并立即翻译"
                            >
                              <div className={`text-xs font-semibold truncate ${
                                isLight ? 'text-slate-800 group-hover:text-sky-700' : 'text-zinc-100 group-hover:text-sky-300'
                              }`}>
                                {snippet.title}
                              </div>
                              <p className={`text-[11px] line-clamp-2 leading-relaxed break-words ${
                                isLight ? 'text-slate-500' : 'text-zinc-400'
                              }`}>
                                {snippet.content}
                              </p>
                            </button>
                            <button
                              type="button"
                              data-testid={`delete-snippet-btn-${idx}`}
                              aria-label={`删除短语 ${snippet.title}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteSnippet(snippet.id);
                              }}
                              className={`p-1 rounded-md shrink-0 transition cursor-pointer ${
                                isLight
                                  ? 'text-slate-400 hover:text-rose-600 hover:bg-rose-50'
                                  : 'text-zinc-500 hover:text-rose-400 hover:bg-rose-500/15'
                              }`}
                              title="删除该短语"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>

              {sourceText.includes('\n') && (
                <button
                  type="button"
                  data-testid="clean-linebreak-button"
                  onClick={() => {
                    const cleaned = cleanPdfLineBreaks(sourceText);
                    if (cleaned === sourceText) {
                      if (debounceTimerRef.current) {
                        clearTimeout(debounceTimerRef.current);
                        debounceTimerRef.current = null;
                      }
                      if (cleaned.trim()) {
                        void performTranslation(cleaned, sourceLang, targetLang);
                      }
                    } else {
                      immediateTranslateTextRef.current = cleaned;
                      handleSourceTextChange(cleaned);
                    }
                  }}
                  className={`flex items-center gap-1 px-1.5 py-1 rounded-md text-[11.5px] whitespace-nowrap shrink-0 transition cursor-pointer ${
                    isLight
                      ? 'hover:bg-amber-500/10 text-amber-700 hover:text-amber-900'
                      : 'hover:bg-amber-500/15 text-amber-300 hover:text-amber-200'
                  }`}
                  title="智能净化 PDF/论文复制产生的硬换行，保留空行段落与列表并自动缝合英文断词连字符"
                >
                  <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                  <span>去换行</span>
                </button>
              )}

              {sourceText && (
                <button
                  type="button"
                  data-testid="compact-whitespace-btn"
                  aria-label="压缩空行"
                  onClick={handleCompactWhitespace}
                  className={`flex items-center gap-1 px-1.5 py-1 rounded-md text-[11.5px] whitespace-nowrap shrink-0 transition cursor-pointer ${
                    compactedNotice
                      ? isLight
                        ? 'bg-emerald-500/15 text-emerald-700 font-semibold'
                        : 'bg-emerald-500/20 text-emerald-300 font-semibold'
                      : isLight
                      ? 'hover:bg-sky-500/10 text-sky-700 hover:text-sky-900'
                      : 'hover:bg-sky-500/15 text-sky-300 hover:text-sky-200'
                  }`}
                  title="一键收敛网页/PDF 复制的多余连续空行与行内多余空格"
                >
                  {compactedNotice ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                      <span>已压缩</span>
                    </>
                  ) : (
                    <>
                      <Minimize2 className="h-3.5 w-3.5 text-sky-500" />
                      <span>压缩</span>
                    </>
                  )}
                </button>
              )}

              {sourceText && (
                <button
                  type="button"
                  aria-label="清空原文"
                  onClick={() => handleSourceTextChange("")}
                  className={`p-1 rounded-md shrink-0 transition cursor-pointer ${
                    isLight ? 'hover:bg-black/5 text-slate-700 hover:text-slate-900' : 'hover:bg-white/10 text-zinc-300 hover:text-zinc-100'
                  }`}
                  title="清空内容"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {importedDoc && (
            <div
              data-testid="imported-doc-badge"
              className={`mt-2 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border text-xs ${
                isLight
                  ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-900'
                  : 'bg-emerald-500/12 border-emerald-400/25 text-emerald-200'
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                <span className="font-medium truncate">📄 {importedDoc.name}</span>
                {importedDoc.isSubtitle && (
                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 ${
                    isLight ? 'bg-emerald-600/15 text-emerald-800' : 'bg-emerald-400/15 text-emerald-300'
                  }`}>
                    已清洗字幕时间轴
                  </span>
                )}
                {importedDoc.truncated && (
                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 ${
                    isLight ? 'bg-amber-500/20 text-amber-900' : 'bg-amber-400/20 text-amber-200'
                  }`}>
                    超长已安全截断至 {MAX_IMPORTED_DOC_CHARS.toLocaleString()} 字（原 {importedDoc.originalLength.toLocaleString()} 字）
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-label="清除已导入文档"
                onClick={() => handleSourceTextChange("")}
                className={`p-0.5 rounded-md transition cursor-pointer shrink-0 ${
                  isLight ? 'hover:bg-black/10 text-emerald-800' : 'hover:bg-white/15 text-emerald-200'
                }`}
                title="清除已导入文档与原文"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {subtitleDoc && subtitleDoc.cues.length > 0 && (
            <div
              data-testid="subtitle-timeline-badge"
              className={`mt-1.5 flex items-center justify-between gap-2 flex-wrap px-2.5 py-1.5 rounded-xl border text-xs ${
                isLight
                  ? 'bg-sky-500/10 border-sky-500/25 text-sky-900'
                  : 'bg-sky-500/12 border-sky-400/25 text-sky-200'
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-semibold whitespace-nowrap">
                  🎬 字幕时间轴已锁定 ({subtitleDoc.cues.length} 条)
                </span>
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono uppercase ${
                  isLight ? 'bg-sky-600/15 text-sky-800' : 'bg-sky-400/15 text-sky-300'
                }`}>
                  .{subtitleDoc.format}
                </span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  data-testid="export-subtitle-target-btn"
                  disabled={subtitleExportState?.status === 'busy'}
                  onClick={() => void handleExportSubtitle('target')}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] font-medium transition cursor-pointer disabled:opacity-60 ${
                    isLight
                      ? 'bg-white/85 border-sky-300/70 text-sky-800 hover:bg-white'
                      : 'bg-sky-500/20 border-sky-400/35 text-sky-100 hover:bg-sky-500/30'
                  }`}
                  title="按导入文件的原始字幕和时间轴导出纯译文"
                >
                  <Download className="h-3 w-3" />
                  <span>导出译文字幕</span>
                </button>
                <button
                  type="button"
                  data-testid="export-subtitle-bilingual-btn"
                  disabled={subtitleExportState?.status === 'busy'}
                  onClick={() => void handleExportSubtitle('bilingual')}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[11px] font-medium transition cursor-pointer disabled:opacity-60 ${
                    isLight
                      ? 'bg-sky-600 text-white border-sky-600 hover:bg-sky-700'
                      : 'bg-sky-500/35 border-sky-400/50 text-white hover:bg-sky-500/45'
                  }`}
                  title="按导入文件的原始字幕和时间轴导出双语字幕"
                >
                  <Download className="h-3 w-3" />
                  <span>导出双语字幕</span>
                </button>
              </div>
              {subtitleExportState && (
                <div
                  data-testid="subtitle-export-feedback"
                  className={`w-full text-[11px] font-medium ${
                    subtitleExportState.status === 'error'
                      ? isLight ? 'text-rose-700' : 'text-rose-300'
                      : subtitleExportState.status === 'success'
                      ? isLight ? 'text-emerald-700' : 'text-emerald-300'
                      : isLight ? 'text-sky-700' : 'text-sky-300'
                  }`}
                >
                  {subtitleExportState.message}
                </div>
              )}
            </div>
          )}

          <textarea
            aria-label="原文输入"
            value={sourceText}
            onChange={(e) => handleSourceTextChange(e.target.value)}
            placeholder="输入或粘贴文本，或直接拖入图片、按 Ctrl+V 粘贴图片翻译，亦支持导入/拖入 .txt/.md/.srt 文档..."
            className={`flex-1 w-full bg-transparent resize-none py-3 text-base leading-relaxed focus:outline-none scrollbar-thin ${
              isLight
                ? 'text-slate-900 placeholder:text-slate-400'
                : 'text-zinc-100 placeholder:text-zinc-500'
            }`}
          />

          <div className={`flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t text-xs ${
            isLight ? 'border-black/5 text-slate-700' : 'border-white/5 text-zinc-400'
          }`}>
            <div className="flex items-center flex-wrap gap-2 min-w-0">
              {sourceText && (
                <button
                  type="button"
                  onClick={() => handleSpeech(sourceText, sourceLang)}
                  className="hover:text-sky-500 transition cursor-pointer shrink-0"
                  title="朗读原文"
                >
                  <Volume2 className="h-4 w-4" />
                </button>
              )}
              {sourceText.trim().length > 0 && (
                <span
                  data-testid="translator-text-stats"
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-medium tabular-nums whitespace-nowrap ${
                    isLight
                      ? 'bg-slate-900/[0.04] border-slate-900/10 text-slate-600'
                      : 'bg-white/[0.05] border-white/10 text-zinc-300'
                  }`}
                >
                  <span>{textStats.chars} 字符</span>
                  <span className="opacity-40">·</span>
                  <span>{textStats.words} 词</span>
                  <span className="opacity-40">·</span>
                  <span>{textStats.lines} 行</span>
                </span>
              )}
            </div>

            {loading && (
              <div className="flex items-center space-x-1.5 text-sky-500 font-mono shrink-0">
                <span className="inline-block h-2 w-2 rounded-full bg-sky-500 animate-ping" />
                <span>翻译中...</span>
              </div>
            )}
          </div>
        </div>

        {/* Right Pane: Translation Output */}
        <div className="translator-pane flex flex-col h-[clamp(270px,42vh,540px)] p-4 relative rounded-2xl min-w-0">
          <div className={`flex items-center justify-between gap-1.5 pb-2.5 border-b text-xs ${
            isLight ? 'border-black/5' : 'border-white/5'
          }`}>
            <div className="flex items-center flex-1 min-w-0 gap-1 pr-2">
              {canScrollLeft && (
                <button
                  type="button"
                  onClick={() => handleElasticScroll(-120)}
                  className={`p-1 rounded-full shadow-xs shrink-0 z-10 cursor-pointer transition ${
                    isLight ? 'bg-white text-slate-800 border border-slate-200 hover:bg-slate-100' : 'bg-zinc-800 text-zinc-100 border border-white/10 hover:bg-zinc-700'
                  }`}
                  title="向左滚动"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
              )}

              <div
                ref={(el) => {
                  (tabsRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
                  engineTabSlider.containerRef.current = el;
                }}
                onScroll={updateScrollState}
                onMouseDown={handleMouseDown}
                onMouseLeave={handleMouseLeaveOrUp}
                onMouseUp={handleMouseLeaveOrUp}
                onMouseMove={handleMouseMove}
                onClickCapture={(e) => {
                  if (hasDraggedRef.current) {
                    e.preventDefault();
                    e.stopPropagation();
                    hasDraggedRef.current = false;
                  }
                }}
                className="relative flex items-center space-x-1 overflow-x-auto p-0.5 rounded-full border flex-nowrap scrollbar-none select-none cursor-grab active:cursor-grabbing flex-1 min-w-0"
                style={{
                  background: 'var(--g-surface-2)',
                  borderColor: 'var(--g-hairline)',
                }}
              >
                <SlidingHighlight
                  rect={engineTabSlider.rect}
                  isReady={engineTabSlider.isReady}
                  variant="solid"
                  radiusClass="rounded-full"
                  testId="translator-engine-tab-slider"
                />
                {/* 智能优选 切换标签 */}
                <button
                  ref={(el) => {
                    engineTabRefs.current['auto'] = el;
                    engineTabSlider.registerItem('auto')(el);
                  }}
                  type="button"
                  onClick={handleSelectAutoEngine}
                  title="智能多级自动择优推荐 (点击清除固定渠道)"
                  className={`relative z-10 px-2.5 py-1 rounded-full font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1.5 focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset ${
                    preferredEngine === 'auto'
                      ? "text-white font-bold focus-visible:ring-white/80"
                      : (isLight ? "text-slate-600 hover:text-slate-950 hover:bg-white/50 focus-visible:ring-blue-500/70" : "text-zinc-300 hover:text-white hover:bg-white/5 focus-visible:ring-blue-500/70")
                  }`}
                  style={preferredEngine === 'auto' && !engineTabSlider.isReady ? { background: 'var(--accent)', boxShadow: '0 2px 8px rgba(37, 99, 235, 0.28)' } : undefined}
                >
                  <Sparkles className={`h-3.5 w-3.5 ${preferredEngine === 'auto' ? 'text-white' : 'opacity-70'}`} />
                  <span>智能推荐</span>
                  {isAiRefining && (
                    <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.2 rounded-full bg-white/25 text-white font-normal animate-pulse">
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-300 animate-ping" />
                      AI精翻中
                    </span>
                  )}
                </button>

                {response?.engines && response.engines.length > 0 ? (
                  response.engines.map((eng, idx) => {
                    const isCg = isCgTermSource(eng.sourceTier, eng.engineName);
                    const isGenerating = eng.sourceTier === 'LLM (Generating)';
                    const isRetry =
                      eng.sourceTier === 'Online (Retry)';
                    const shortName = getShortEngineName(eng.engineName);
                    const EngineIcon = getEngineIcon(shortName);
                    const isPreferred = preferredEngine.toLowerCase() === shortName.toLowerCase();
                    const isSelected = selectedEngineIndex === idx && preferredEngine !== 'auto';
                    return (
                      <button
                        ref={(el) => {
                          engineTabRefs.current[`eng_${idx}`] = el;
                          engineTabSlider.registerItem(`eng_${idx}`)(el);
                        }}
                        key={idx}
                        type="button"
                        onClick={() => handleSelectFixedEngine(idx, shortName)}
                        title={`${eng.engineName} - 点击固定为此渠道优先显示`}
                        className={`relative z-10 px-2.5 py-1 rounded-full font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1.5 focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset ${
                          isSelected
                            ? "text-white font-bold focus-visible:ring-white/80"
                            : (isLight ? "text-slate-600 hover:text-slate-950 hover:bg-white/50 focus-visible:ring-blue-500/70" : "text-zinc-300 hover:text-white hover:bg-white/5 focus-visible:ring-blue-500/70")
                        }`}
                        style={
                          isSelected && !engineTabSlider.isReady
                            ? {
                                background: isRetry ? '#d97706' : isGenerating ? '#9333ea' : 'var(--accent)',
                                boxShadow: '0 2px 8px rgba(15, 23, 42, 0.16)',
                              }
                            : undefined
                        }
                      >
                        <EngineIcon className={`h-3.5 w-3.5 shrink-0 ${isGenerating ? 'text-purple-400 animate-pulse' : isRetry ? 'text-amber-300' : isCg ? 'text-cyan-300' : (isSelected ? 'text-white/90' : 'opacity-70')}`} strokeWidth={2} />
                        <span className="max-w-[118px] truncate">{shortName}</span>
                        {isGenerating && (
                          <span className="h-1.5 w-1.5 rounded-full bg-purple-400 animate-ping" title="大模型深度精翻中..." />
                        )}
                        {isPreferred && !isGenerating && (
                          <span className="text-[10px] font-bold opacity-90" title="已固定为此渠道优先显示">📌</span>
                        )}
                        {isRetry && (
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-400" title="连接超时，点击可查看或重试" />
                        )}
                      </button>
                    );
                  })
                ) : (
                  enabledPlaceholderTabs.map((tab, idx) => {
                    const TabIcon = tab.icon;
                    const isPreferred = preferredEngine.toLowerCase() === tab.name.toLowerCase();
                    return (
                      <button
                        ref={(el) => {
                          engineTabRefs.current[`ph_${idx}`] = el;
                          engineTabSlider.registerItem(`ph_${idx}`)(el);
                        }}
                        key={tab.name}
                        type="button"
                        onClick={() => {
                          updatePreferredEngine(tab.name);
                          setCustomAppliedText(null);
                        }}
                        title={`${tab.name} - 点击固定为此渠道优先显示`}
                        className={`relative z-10 px-2.5 py-1 rounded-full whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer transition-colors duration-150 focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset ${
                          isPreferred
                            ? "font-bold text-white focus-visible:ring-white/80"
                            : (isLight ? "font-medium text-slate-600 hover:text-slate-950 hover:bg-white/50 focus-visible:ring-blue-500/70" : "font-medium text-zinc-300 hover:text-white hover:bg-white/5 focus-visible:ring-blue-500/70")
                        }`}
                        style={isPreferred && !engineTabSlider.isReady ? { background: 'var(--accent)', boxShadow: '0 2px 8px rgba(15, 23, 42, 0.16)' } : undefined}
                      >
                        <TabIcon className={`h-3.5 w-3.5 shrink-0 ${isPreferred ? '' : 'opacity-70'}`} />
                        <span className="max-w-[118px] truncate">{tab.name}</span>
                        {isPreferred && <span className="text-[10px]">📌</span>}
                      </button>
                    );
                  })
                )}
              </div>

              {canScrollRight && (
                <button
                  type="button"
                  onClick={() => handleElasticScroll(120)}
                  className={`p-1 rounded-full shadow-xs shrink-0 z-10 cursor-pointer transition ${
                    isLight ? 'bg-white text-slate-800 border border-slate-200 hover:bg-slate-100' : 'bg-zinc-800 text-zinc-100 border border-white/10 hover:bg-zinc-700'
                  }`}
                  title="向右滚动"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* 全部翻译通道一键快速切换面板 */}
            {response?.engines && response.engines.length > 0 && (
              <span
                className="hidden 2xl:inline-block text-[10.5px] font-medium whitespace-nowrap truncate max-w-[180px] shrink-0"
                style={{ color: 'var(--g-text-3)' }}
                title={
                  preferredEngine === 'auto' && currentEngine
                    ? `智能优选 · ${getShortEngineName(currentEngine.engineName)} · 已汇聚 ${response.engines.length} 个引擎对照结果`
                    : `已汇聚 ${response.engines.length} 个引擎对照结果`
                }
              >
                {preferredEngine === 'auto' && currentEngine
                  ? `智能优选 · ${getShortEngineName(currentEngine.engineName)} · 已汇聚 ${response.engines.length} 源`
                  : `已汇聚 ${response.engines.length} 个引擎对照结果`}
              </span>
            )}
            <div ref={engineMenuRef} className="relative shrink-0">
              <button
                type="button"
                data-testid="engine-picker-btn"
                aria-expanded={isEngineMenuOpen}
                aria-haspopup="menu"
                onClick={() => setIsEngineMenuOpen((prev) => !prev)}
                title="展开全部翻译通道快速切换"
                className={`px-2 py-1 rounded-full text-[11px] font-medium border flex items-center gap-1 cursor-pointer transition ${
                  isEngineMenuOpen
                    ? 'text-white border-transparent shadow-sm'
                    : (isLight ? 'text-slate-700 hover:text-slate-950 hover:bg-white/80' : 'text-zinc-200 hover:text-white hover:bg-white/10')
                }`}
                style={
                  isEngineMenuOpen
                    ? { background: 'var(--accent)' }
                    : { background: 'var(--g-surface-2)', borderColor: 'var(--g-hairline)' }
                }
              >
                <Layers className="h-3 w-3 opacity-85" />
                <span>{response?.engines?.length ? `${response.engines.length}通道` : `${enabledPlaceholderTabs.length}通道`}</span>
                <ChevronDown className={`h-3 w-3 transition-transform duration-150 ${isEngineMenuOpen ? 'rotate-180' : ''}`} />
              </button>

              {isEngineMenuOpen && (
                <div
                  role="menu"
                  data-testid="engine-picker-menu"
                  className="vision-select-popover absolute right-0 top-full mt-1.5 z-40 w-60"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      handleSelectAutoEngine();
                      setIsEngineMenuOpen(false);
                      engineTabRefs.current['auto']?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'center' });
                    }}
                    className={`vision-select-option ${preferredEngine === 'auto' ? 'is-selected' : ''}`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <Sparkles className="h-3.5 w-3.5 shrink-0 opacity-80" />
                      <span className="truncate">智能推荐（自动择优）</span>
                    </span>
                    {preferredEngine === 'auto' && <Check className="h-3.5 w-3.5 shrink-0" />}
                  </button>

                  <div className="vision-select-divider" />

                  <div className="max-h-60 overflow-y-auto space-y-0.5 pr-0.5">
                    {response?.engines && response.engines.length > 0 ? (
                      response.engines.map((eng, idx) => {
                        const isGenerating = eng.sourceTier === 'LLM (Generating)';
                        const isRetry =
                          eng.sourceTier === 'Online (Retry)';
                        const shortName = getShortEngineName(eng.engineName);
                        const EngineIcon = getEngineIcon(shortName);
                        const isSelected = selectedEngineIndex === idx && preferredEngine !== 'auto';
                        return (
                          <button
                            key={idx}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              handleSelectFixedEngine(idx, shortName);
                              setIsEngineMenuOpen(false);
                              engineTabRefs.current[`eng_${idx}`]?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'center' });
                            }}
                            className={`vision-select-option ${isSelected ? 'is-selected' : ''}`}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <EngineIcon className="h-3.5 w-3.5 shrink-0 opacity-80" />
                              <span className="truncate">{shortName}</span>
                            </span>
                            <span className="flex items-center gap-1 shrink-0">
                              {isGenerating && <span className="text-[10px] text-purple-500">生成中</span>}
                              {isRetry && <span className="text-[10px] text-amber-500">超时</span>}
                              {isSelected && <Check className="h-3.5 w-3.5" />}
                            </span>
                          </button>
                        );
                      })
                    ) : (
                      enabledPlaceholderTabs.map((tab, idx) => {
                        const TabIcon = tab.icon;
                        const isPreferred = preferredEngine.toLowerCase() === tab.name.toLowerCase();
                        return (
                          <button
                            key={tab.name}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              updatePreferredEngine(tab.name);
                              setCustomAppliedText(null);
                              setIsEngineMenuOpen(false);
                              engineTabRefs.current[`ph_${idx}`]?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'center' });
                            }}
                            className={`vision-select-option ${isPreferred ? 'is-selected' : ''}`}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <TabIcon className="h-3.5 w-3.5 shrink-0 opacity-80" />
                              <span className="truncate">{tab.name}</span>
                            </span>
                            {isPreferred && <Check className="h-3.5 w-3.5 shrink-0" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => performTranslation(sourceText, sourceLang, targetLang, { bypassCache: true })}
              className={`p-1.5 rounded-lg transition shrink-0 cursor-pointer ${
                isLight ? 'hover:bg-slate-100 text-slate-700 hover:text-slate-900' : 'hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100'
              }`}
              title="重新翻译"
            >
              <RotateCcw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>

          <div className="flex-1 w-full overflow-y-auto py-3 text-base leading-relaxed scrollbar-thin relative">
            {translationError && (
              <div role="alert" className="mb-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300">
                {translationError}
              </div>
            )}
            {loading ? (
              <div className="space-y-3 py-1">
                <div className="flex items-center gap-1.5 text-[11px] font-medium mb-1" style={{ color: 'var(--accent-text)' }}>
                  <Sparkles className="h-3.5 w-3.5 animate-pulse" />
                  <span>正在汇聚多引擎与术语译文...</span>
                </div>
                <div className="liquid-shimmer-bar h-4 rounded-md w-3/4" />
                <div className="liquid-shimmer-bar h-4 rounded-md w-1/2" />
                <div className="liquid-shimmer-bar h-4 rounded-md w-5/6" />
                <div className="liquid-shimmer-bar h-4 rounded-md w-2/3" />
              </div>
            ) : currentTranslationText ? (
              <div
                key={`${selectedEngineIndex}_${preferredEngine}_${settings.translationStyle || 'free'}`}
                className="animate-trans-in relative inline-block w-full"
              >
                {isCurrentCgTerm && (
                  <div className="flex items-center space-x-2 mb-2">
                    <div
                      className="relative inline-flex items-center space-x-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-sky-500/20 text-sky-300 border border-sky-400/40 shadow-xs cursor-help"
                      onMouseEnter={() => setHoveredMainCg(true)}
                      onMouseLeave={() => setHoveredMainCg(false)}
                    >
                      <span className="inline-flex items-center gap-1"><Snowflake className="h-3 w-3" />CG 术语</span>
                      <span className="text-[10px] opacity-80 font-mono">[{currentEngine?.sourceTier || '3D 词库'}]</span>

                      {hoveredMainCg && renderCgPopoverTooltip(
                        response?.original || sourceText,
                        currentTranslationText,
                        currentEngine?.sourceTier || 'Preset',
                        response?.wordDetail?.cgDomainNote
                      )}
                    </div>
                  </div>
                )}

                {(() => {
                  const tier = customAppliedText ? '' : currentEngine?.sourceTier || '';
                  const isGenerating = tier === 'LLM (Generating)';
                  const isConfigReq = /config required|unconfigured/i.test(tier);
                  const isAuthErr = /auth error/i.test(tier);
                  const isQuotaErr = /quota error/i.test(tier);
                  const isTimeout = tier === 'Online (Retry)';

                  if (isGenerating) {
                    return (
                      <div className="space-y-3 py-3">
                        <div className="flex items-center gap-2 font-semibold text-sm">
                          <span className={`px-2 py-0.5 rounded text-xs font-mono font-bold border flex items-center gap-1 ${
                            isLight ? 'bg-purple-100 text-purple-900 border-purple-300' : 'bg-purple-500/20 text-purple-300 border-purple-400/30'
                          }`}>
                            <Loader2 className="h-3 w-3 animate-spin" />
                            <span>[AI 精翻中]</span>
                          </span>
                          <span className={isLight ? 'text-purple-950 font-bold' : 'text-purple-300'}>
                            {currentEngine?.engineName} 正在深度翻译中...
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-xs text-purple-600 dark:text-purple-400 italic">
                          <Sparkles className="h-3.5 w-3.5 animate-pulse" />
                          <span>已优先呈现多源机翻与词库，AI 大模型生成完毕后将无缝升级呈现</span>
                        </div>
                      </div>
                    );
                  }

                  if (isConfigReq || isAuthErr) {
                    return (
                      <div className="space-y-3 py-2">
                        <div className="flex items-center gap-2 font-semibold text-sm">
                          <span className={`px-2 py-0.5 rounded text-xs font-mono font-bold border ${
                            isConfigReq
                              ? (isLight ? 'bg-blue-100 text-blue-900 border-blue-300' : 'bg-blue-500/20 text-blue-300 border-blue-400/30')
                              : (isLight ? 'bg-rose-100 text-rose-900 border-rose-300' : 'bg-rose-500/20 text-rose-300 border-rose-400/30')
                          }`}>
                            {isConfigReq ? '[需配置]' : '[鉴权失败]'}
                          </span>
                          <span className={isConfigReq ? (isLight ? 'text-blue-950 font-bold' : 'text-blue-300') : (isLight ? 'text-rose-950 font-bold' : 'text-rose-300')}>
                            {currentTranslationText}
                          </span>
                        </div>
                        {onOpenSettings && (
                          <button
                            type="button"
                            onClick={onOpenSettings}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer active:scale-95 ${
                              isLight
                                ? 'bg-blue-600 hover:bg-blue-700 text-white border-blue-600 shadow-sm'
                                : 'bg-blue-600 hover:bg-blue-500 text-white border-blue-500 shadow-sm'
                            }`}
                          >
                            <Settings className="h-3.5 w-3.5" />
                            <span>⚙️ 前往配置 API Key</span>
                          </button>
                        )}
                      </div>
                    );
                  }

                  if (isQuotaErr || isTimeout) {
                    return (
                      <div className="space-y-3 py-2">
                        <div className="flex items-center gap-2 font-semibold text-sm">
                          <span className={`px-2 py-0.5 rounded text-xs font-mono font-bold border ${
                            isQuotaErr
                              ? (isLight ? 'bg-orange-100 text-orange-900 border-orange-300' : 'bg-orange-500/20 text-orange-300 border-orange-400/30')
                              : (isLight ? 'bg-amber-100 text-amber-900 border-amber-300' : 'bg-amber-500/20 text-amber-300 border-amber-400/30')
                          }`}>
                            {isQuotaErr ? '[配额超限]' : '[连接超时]'}
                          </span>
                          <span className={isQuotaErr ? (isLight ? 'text-orange-950 font-bold' : 'text-orange-300') : (isLight ? 'text-amber-950 font-bold' : 'text-amber-300')}>
                            {currentTranslationText}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRetrySingleEngine(currentEngine?.engineName || '')}
                          disabled={retryingEngines[currentEngine?.engineName || '']}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer active:scale-95 ${
                            isLight
                              ? 'bg-amber-100 hover:bg-amber-200 text-amber-900 border-amber-300'
                              : 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border-amber-500/30'
                          }`}
                          title="仅单独重新请求该引擎"
                        >
                          <RotateCcw className={`h-3.5 w-3.5 ${retryingEngines[currentEngine?.engineName || ''] ? 'animate-spin' : ''}`} />
                          <span>{retryingEngines[currentEngine?.engineName || ''] ? '正在重新请求...' : '🔄 重新请求该引擎'}</span>
                        </button>
                      </div>
                    );
                  }

                  if (outputViewMode === 'bilingual') {
                    const bilingualPairs = buildBilingualPairs(
                      response?.original || sourceText,
                      currentTranslationText
                    );
                    return (
                      <div data-testid="bilingual-pairs-list" className="space-y-2.5">
                        {bilingualPairs.map((pair, idx) => {
                          const isPairCopied = copiedBilingualPairIdx === idx;
                          const isBothCopied = copiedBilingualBothIdx === idx;
                          const isHoveredPair = hoveredBilingualPairIdx === idx;
                          const isPairSpeaking = isSpeaking && speakingBilingualPairIdx === idx;
                          return (
                            <div
                              key={idx}
                              data-testid="bilingual-aligned-pair"
                              data-hovered={isHoveredPair ? 'true' : 'false'}
                              onMouseEnter={() => setHoveredBilingualPairIdx(idx)}
                              onMouseLeave={() => setHoveredBilingualPairIdx((cur) => (cur === idx ? null : cur))}
                              className={`group rounded-xl border p-2.5 transition-all duration-150 ${
                                isHoveredPair
                                  ? 'shadow-sm'
                                  : isLight
                                  ? 'bg-slate-50/75 border-slate-200/80'
                                  : 'bg-white/[0.03] border-white/[0.08]'
                              }`}
                              style={
                                isHoveredPair
                                  ? {
                                      background: 'var(--accent-soft)',
                                      borderColor: 'var(--accent-border)',
                                    }
                                  : undefined
                              }
                            >
                              <div className="flex items-center justify-between gap-2 pb-1.5 mb-1.5 border-b" style={{ borderColor: 'var(--g-hairline)' }}>
                                <span
                                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-mono font-bold transition-colors ${
                                    isHoveredPair
                                      ? 'text-white'
                                      : isLight
                                      ? 'bg-slate-200/80 text-slate-700'
                                      : 'bg-white/10 text-zinc-300'
                                  }`}
                                  style={isHoveredPair ? { background: 'var(--accent)' } : undefined}
                                >
                                  #{idx + 1}
                                </span>

                                <div className="flex items-center flex-wrap gap-1">
                                  <button
                                    type="button"
                                    data-testid={`speak-bilingual-pair-${idx}`}
                                    onClick={() => {
                                      const speakContent = pair.translated || pair.source;
                                      if (!speakContent) return;
                                      setSpeakingBilingualPairIdx(idx);
                                      handleSpeech(speakContent, pair.translated ? targetLang : sourceLang);
                                    }}
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-medium transition cursor-pointer shrink-0 ${
                                      isPairSpeaking
                                        ? 'bg-sky-500/15 border-sky-400/50 text-sky-600 dark:text-sky-300'
                                        : isLight
                                        ? 'bg-white/90 hover:bg-slate-100 border-slate-200 text-slate-600'
                                        : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-300'
                                    }`}
                                    title="朗读本段"
                                  >
                                    <Volume2 className={`h-3 w-3 ${isPairSpeaking ? 'animate-pulse text-sky-500' : ''}`} />
                                    <span>🔊 朗读本段</span>
                                  </button>

                                  <button
                                    type="button"
                                    data-testid={`copy-bilingual-both-${idx}`}
                                    onClick={() => {
                                      const combined = [pair.source, pair.translated].filter(Boolean).join('\n');
                                      if (!combined) return;
                                      navigator.clipboard?.writeText?.(combined);
                                      setCopiedBilingualBothIdx(idx);
                                      setTimeout(
                                        () => setCopiedBilingualBothIdx((cur) => (cur === idx ? null : cur)),
                                        1500
                                      );
                                    }}
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-medium transition cursor-pointer shrink-0 ${
                                      isBothCopied
                                        ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-600 dark:text-emerald-400'
                                        : isLight
                                        ? 'bg-white/90 hover:bg-slate-100 border-slate-200 text-slate-600'
                                        : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-300'
                                    }`}
                                    title="复制该段原文与译文双语对照"
                                  >
                                    {isBothCopied ? (
                                      <>
                                        <Check className="h-3 w-3 text-emerald-500" />
                                        <span>已复制双语</span>
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="h-3 w-3" />
                                        <span>📋 复制双语段</span>
                                      </>
                                    )}
                                  </button>

                                  <button
                                    type="button"
                                    data-testid={`copy-bilingual-pair-${idx}`}
                                    onClick={() => {
                                      const copyText = pair.translated || pair.source;
                                      if (!copyText) return;
                                      navigator.clipboard?.writeText?.(copyText);
                                      setCopiedBilingualPairIdx(idx);
                                      setTimeout(
                                        () => setCopiedBilingualPairIdx((cur) => (cur === idx ? null : cur)),
                                        1500
                                      );
                                    }}
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-medium transition cursor-pointer shrink-0 ${
                                      isPairCopied
                                        ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-600 dark:text-emerald-400'
                                        : isLight
                                        ? 'bg-white/90 hover:bg-slate-100 border-slate-200 text-slate-600'
                                        : 'bg-white/5 hover:bg-white/10 border-white/10 text-zinc-300'
                                    }`}
                                    title="仅复制该段译文"
                                  >
                                    {isPairCopied ? (
                                      <>
                                        <Check className="h-3 w-3 text-emerald-500" />
                                        <span>已复制</span>
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="h-3 w-3" />
                                        <span>复制译文</span>
                                      </>
                                    )}
                                  </button>
                                </div>
                              </div>

                              <div
                                data-testid={`bilingual-pair-${idx}`}
                                className="min-w-0 space-y-1.5"
                              >
                                {pair.source && (
                                  <p
                                    className={`text-xs leading-relaxed break-words select-text pl-2 border-l-2 transition-colors ${
                                      isHoveredPair
                                        ? isLight
                                          ? 'text-slate-700'
                                          : 'text-zinc-200'
                                        : isLight
                                        ? 'text-slate-500 border-slate-300/70'
                                        : 'text-zinc-400 border-white/15'
                                    }`}
                                    style={isHoveredPair ? { borderLeftColor: 'var(--accent)' } : undefined}
                                  >
                                    {pair.source}
                                  </p>
                                )}
                                {pair.translated && (
                                  <p
                                    className={`text-sm font-medium leading-relaxed break-words select-text pl-2 border-l-2 transition-colors ${
                                      isHoveredPair
                                        ? isLight
                                          ? 'text-slate-950'
                                          : 'text-white'
                                        : isLight
                                        ? 'text-slate-900 border-transparent'
                                        : 'text-zinc-100 border-transparent'
                                    }`}
                                    style={isHoveredPair ? { borderLeftColor: 'var(--accent-border)' } : undefined}
                                  >
                                    {pair.translated}
                                  </p>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  }

                  return (
                    <p
                      className={`font-medium whitespace-pre-wrap selection:bg-blue-600 selection:text-white transition-all ${
                        isLight ? 'text-slate-900' : 'text-zinc-100'
                      } ${
                        isCurrentCgTerm
                          ? 'border-b-2 border-dashed border-sky-400 drop-shadow-[0_0_6px_rgba(56,189,248,0.6)] cursor-help pb-1'
                          : ''
                      }`}
                      onMouseEnter={() => isCurrentCgTerm && setHoveredMainCg(true)}
                      onMouseLeave={() => isCurrentCgTerm && setHoveredMainCg(false)}
                    >
                      {currentTranslationText}
                    </p>
                  );
                })()}
              </div>
            ) : (
              <div className={`h-full flex flex-col items-center justify-center text-center space-y-2 ${
                isLight ? 'text-slate-500' : 'text-zinc-400'
              }`}>
                <Languages className={`h-8 w-8 ${isLight ? 'text-slate-400' : 'text-zinc-500'}`} />
                <p className="text-sm font-medium">输入或粘贴内容，此处实时展现翻译结果</p>
                <p className={`text-xs ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>支持 Google、MyMemory、CG 离线词库与 AI 大模型多引擎</p>
              </div>
            )}
          </div>

          {currentTranslationText && (
          <div className={`flex items-center justify-between gap-1 pt-2 border-t text-xs flex-nowrap overflow-visible ${
            isLight ? 'border-black/5' : 'border-white/5'
          }`}>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => handleSpeech(currentTranslationText, targetLang)}
                className={`h-7 w-7 p-0 flex items-center justify-center rounded-lg border transition cursor-pointer shrink-0 ${
                  isSpeaking
                    ? "bg-blue-600/30 border-blue-400 text-blue-500"
                    : "hover:bg-[var(--g-surface-3)]"
                }`}
                style={!isSpeaking ? { background: 'var(--g-surface-2)', borderColor: 'var(--g-hairline)', color: 'var(--g-text-1)' } : undefined}
                title="朗读译文发音"
              >
                <Volume2 className={`h-3.5 w-3.5 ${isSpeaking ? "animate-pulse" : ""}`} />
              </button>

              <button
                key={copyAnimKey}
                type="button"
                onClick={() => handleCopy(currentTranslationText)}
                className={`lg-btn lg-btn-primary lg-btn-compact h-7 rounded-lg whitespace-nowrap shrink-0 ${copyAnimKey > 0 ? 'animate-copy-pop' : ''}`}
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-300" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>复制<span className="sr-only 2xl:not-sr-only">译文</span></span>
                  </>
                )}
              </button>

              <button
                type="button"
                data-testid="bilingual-view-toggle"
                onClick={() =>
                  setOutputViewMode((prev) => (prev === 'bilingual' ? 'translation' : 'bilingual'))
                }
                className={`lg-btn lg-btn-compact h-7 rounded-lg whitespace-nowrap shrink-0 ${
                  outputViewMode === 'bilingual' ? 'font-semibold' : ''
                }`}
                style={
                  outputViewMode === 'bilingual'
                    ? {
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent-text)',
                      }
                    : undefined
                }
                title={outputViewMode === 'bilingual' ? '切换为纯译文视图' : '切换为逐段/逐句双语对照视图'}
              >
                <BookOpen className="h-3 w-3" />
                <span>{outputViewMode === 'bilingual' ? '双语' : '纯译文'}</span>
              </button>

              <button
                type="button"
                data-testid="back-translate-btn"
                disabled={!canBackTranslate || backTranslateState?.status === 'loading'}
                onClick={() => void handleBackTranslate()}
                className="lg-btn lg-btn-compact h-7 rounded-lg whitespace-nowrap shrink-0 disabled:opacity-60"
                style={
                  backTranslateState
                    ? {
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent-text)',
                      }
                    : undefined
                }
                title="将当前译文回译至源语言并与原文比对"
              >
                {backTranslateState?.status === 'loading' ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>回译中…</span>
                  </>
                ) : (
                  <>
                    <RotateCcw className="h-3 w-3" />
                    <span>回译</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleAskAi}
                className="lg-btn lg-btn-compact h-7 rounded-lg whitespace-nowrap shrink-0"
                style={{
                  background: 'var(--accent-soft)',
                  borderColor: 'var(--accent-border)',
                  color: 'var(--accent-text)',
                }}
                title="将当前原文与译文一键送入 AI 对话助手深入追问"
                data-testid="ask-ai-button"
              >
                <Sparkles className="h-3 w-3" />
                <span><span className="sr-only 2xl:not-sr-only">AI </span>追问</span>
              </button>
            </div>

            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={handlePinTranslation}
                className="lg-btn lg-btn-icon h-7 w-7 2xl:w-auto flex items-center justify-center rounded-lg text-[11.5px] whitespace-nowrap shrink-0"
                title="贴图到桌面"
                data-testid="pin-translation-button"
              >
                <Pin className="h-3.5 w-3.5" />
                <span className="sr-only 2xl:not-sr-only">贴图</span>
              </button>
              <button
                type="button"
                onClick={() => void handleExportImage()}
                disabled={exportingImage}
                className="lg-btn lg-btn-icon h-7 w-7 2xl:w-auto flex items-center justify-center rounded-lg text-[11.5px] disabled:opacity-60 whitespace-nowrap shrink-0"
                title="导出分享图片"
                data-testid="export-image-button"
              >
                <ImageIcon className={`h-3.5 w-3.5 ${exportingImage ? "animate-pulse" : ""}`} />
                <span className="sr-only 2xl:not-sr-only">{exportingImage ? '导出中…' : '导出图片'}</span>
              </button>
              <BilingualExportButton
                sourceText={sourceText}
                translationText={currentTranslationText}
                sourceLangLabel={sourceLang === 'auto' && detectedLangName
                  ? `自动检测 (${detectedLangName})`
                  : SUPPORTED_LANGUAGES.find((lang) => lang.code === sourceLang)?.name || sourceLang}
                targetLangLabel={SUPPORTED_LANGUAGES.find((lang) => lang.code === targetLang)?.name || targetLang}
                disabled={!canBackTranslate}
              />
              <div className="relative shrink-0">
                <button
                  type="button"
                  data-testid="translator-quick-add-term-btn"
                  disabled={!sourceText.trim() || !currentTranslationText.trim()}
                  onClick={() => {
                    if (isQuickAddTermOpen) {
                      setIsQuickAddTermOpen(false);
                    } else {
                      handleOpenQuickAddTerm();
                    }
                  }}
                  className="lg-btn lg-btn-icon h-7 w-7 2xl:w-auto flex items-center justify-center rounded-lg text-[11.5px] whitespace-nowrap shrink-0 disabled:opacity-50"
                  title="记入专属术语库"
                >
                  {quickTermSavedNotice ? (
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                  ) : (
                    <Tag className="h-3.5 w-3.5 text-amber-500" />
                  )}
                  <span className="sr-only 2xl:not-sr-only">{quickTermSavedNotice ? '已记入术语' : '+ 记入术语'}</span>
                </button>

                {isQuickAddTermOpen && (
                  <div
                    data-testid="translator-quick-add-term-popover"
                    className={`vision-popover-frost absolute right-0 bottom-[calc(100%+8px)] z-50 w-72 p-3 rounded-2xl border shadow-2xl backdrop-blur-xl space-y-2.5 ${
                      isLight
                        ? 'bg-white/95 border-slate-200/90 text-slate-800 shadow-slate-900/15'
                        : 'bg-zinc-900/95 border-white/15 text-zinc-100 shadow-black/50'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold flex items-center gap-1.5">
                        <Tag className="h-3.5 w-3.5 text-amber-500" />
                        <span>记入专属术语库</span>
                      </span>
                      <button
                        type="button"
                        aria-label="关闭记入术语浮层"
                        onClick={() => setIsQuickAddTermOpen(false)}
                        className={`p-0.5 rounded-md cursor-pointer transition ${
                          isLight ? 'hover:bg-slate-100 text-slate-500' : 'hover:bg-white/10 text-zinc-400'
                        }`}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="space-y-2">
                      <label className="block space-y-1">
                        <span className={`text-[11px] font-medium ${isLight ? 'text-slate-600' : 'text-zinc-400'}`}>
                          原词
                        </span>
                        <input
                          type="text"
                          aria-label="术语原词"
                          value={quickTermSource}
                          onChange={(e) => setQuickTermSource(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setIsQuickAddTermOpen(false);
                            if (e.key === 'Enter') void handleSaveQuickAddTerm();
                          }}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:ring-2 focus:ring-sky-500/40 ${
                            isLight
                              ? 'bg-slate-50 border-slate-200 text-slate-900'
                              : 'bg-zinc-800/90 border-white/10 text-zinc-100'
                          }`}
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className={`text-[11px] font-medium ${isLight ? 'text-slate-600' : 'text-zinc-400'}`}>
                          译文
                        </span>
                        <input
                          type="text"
                          aria-label="术语译文"
                          value={quickTermTarget}
                          onChange={(e) => setQuickTermTarget(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setIsQuickAddTermOpen(false);
                            if (e.key === 'Enter') void handleSaveQuickAddTerm();
                          }}
                          className={`w-full px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:ring-2 focus:ring-sky-500/40 ${
                            isLight
                              ? 'bg-slate-50 border-slate-200 text-slate-900'
                              : 'bg-zinc-800/90 border-white/10 text-zinc-100'
                          }`}
                        />
                      </label>
                    </div>

                    {quickTermError && (
                      <p className={`text-[11px] ${isLight ? 'text-rose-600' : 'text-rose-400'}`}>
                        {quickTermError}
                      </p>
                    )}

                    <div className="flex items-center justify-end gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => setIsQuickAddTermOpen(false)}
                        className={`px-2.5 py-1 rounded-lg text-xs cursor-pointer transition ${
                          isLight ? 'hover:bg-slate-100 text-slate-600' : 'hover:bg-white/10 text-zinc-300'
                        }`}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid="translator-quick-add-term-save"
                        disabled={quickTermSaving}
                        onClick={() => void handleSaveQuickAddTerm()}
                        className="lg-btn lg-btn-primary px-3 py-1 rounded-lg text-xs cursor-pointer disabled:opacity-60"
                      >
                        {quickTermSaving ? '保存中…' : '保存'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
          )}
        </div>
        </div>

        {/* 回译校验卡片 */}
        {backTranslateState && (
          <div
            data-testid="back-translate-card"
            className="translator-pane flex flex-col gap-2.5 px-4 py-3 rounded-2xl border backdrop-blur-xl text-xs transition-all"
            style={{
              background: 'var(--g-surface)',
              borderColor: 'var(--accent-border)',
              color: 'var(--g-text-1)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b" style={{ borderColor: 'var(--g-hairline)' }}>
              <div className="flex items-center flex-wrap gap-2 min-w-0">
                <span className="font-semibold flex items-center gap-1.5" style={{ color: 'var(--accent-text)' }}>
                  <span>🔄 回译校验</span>
                </span>
                <span
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-mono border"
                  style={{
                    background: 'var(--g-surface-2)',
                    borderColor: 'var(--g-hairline)',
                    color: 'var(--g-text-2)',
                  }}
                >
                  {targetLang} → {backTranslateState.targetLang}
                </span>
                {backTranslateState.status === 'done' && (
                  <span
                    data-testid="back-translate-fidelity-badge"
                    title="根据原文与回译文本的词元重合程度计算"
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${
                      backTranslateState.similarity >= 80
                        ? isLight
                          ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-700'
                          : 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300'
                        : backTranslateState.similarity >= 50
                        ? isLight
                          ? 'bg-amber-500/15 border-amber-500/35 text-amber-700'
                          : 'bg-amber-500/20 border-amber-400/40 text-amber-300'
                        : isLight
                        ? 'bg-rose-500/15 border-rose-500/35 text-rose-700'
                        : 'bg-rose-500/20 border-rose-400/40 text-rose-300'
                    }`}
                  >
                    文本相似度 {backTranslateState.similarity}%
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {backTranslateState.status === 'done' && backTranslateState.text && (
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText?.(backTranslateState.text);
                      setBackTranslateCopied(true);
                      setTimeout(() => setBackTranslateCopied(false), 1600);
                    }}
                    className="lg-btn px-2 py-1 rounded-lg text-[11px] cursor-pointer"
                    title="复制回译文本"
                  >
                    {backTranslateCopied ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500" />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>复制回译</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭回译校验卡片"
                  onClick={dismissBackTranslation}
                  className="p-1 rounded-lg hover:bg-[var(--g-surface-3)] transition cursor-pointer"
                  style={{ color: 'var(--g-text-3)' }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {backTranslateState.status === 'loading' ? (
              <div className="flex items-center gap-2 py-1.5" style={{ color: 'var(--g-text-2)' }}>
                <Loader2 className="h-4 w-4 animate-spin" style={{ color: 'var(--accent-text)' }} />
                <span>正在回译至 {backTranslateState.targetLang}…</span>
              </div>
            ) : backTranslateState.status === 'error' ? (
              <div className="flex items-center gap-2 py-1 text-rose-500">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{backTranslateState.error || '回译校验失败'}</span>
              </div>
            ) : (
              <div className="space-y-2">
                <p
                  data-testid="back-translate-text"
                  className="text-sm font-medium leading-relaxed break-words select-text"
                  style={{ color: 'var(--g-text-1)' }}
                >
                  {backTranslateState.text}
                </p>
                {backTranslateState.diff.length > 0 && (
                  <div
                    className="px-2.5 py-2 rounded-xl border text-[11.5px] leading-relaxed break-words"
                    style={{
                      background: 'var(--g-surface-2)',
                      borderColor: 'var(--g-hairline)',
                      color: 'var(--g-text-2)',
                    }}
                  >
                    <span className="font-semibold mr-1.5 opacity-80">原文比对：</span>
                    {backTranslateState.diff.map((tok, i) => {
                      if (tok.type === 'added') {
                        return (
                          <span
                            key={`bt-diff-${i}`}
                            data-diff-type="added"
                            className={`px-0.5 rounded ${
                              isLight ? 'bg-emerald-500/20 text-emerald-800' : 'bg-emerald-400/20 text-emerald-200'
                            }`}
                          >
                            {tok.text}
                          </span>
                        );
                      }
                      if (tok.type === 'removed') {
                        return (
                          <span
                            key={`bt-diff-${i}`}
                            data-diff-type="removed"
                            className={`px-0.5 rounded line-through opacity-70 ${
                              isLight ? 'bg-rose-500/15 text-rose-700' : 'bg-rose-400/20 text-rose-300'
                            }`}
                          >
                            {tok.text}
                          </span>
                        );
                      }
                      return <span key={`bt-diff-${i}`}>{tok.text}</span>;
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Wave 5: 🌐 多语种矩阵同时广播翻译 Liquid Glass 面板 */}
        {isMultiLangOpen && (
          <div
            data-testid="multilang-matrix-panel"
            className="translator-pane flex flex-col gap-3 p-4 rounded-2xl border backdrop-blur-xl text-xs transition-all"
            style={{
              background: 'var(--g-surface)',
              borderColor: 'var(--accent-border)',
              color: 'var(--g-text-1)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b" style={{ borderColor: 'var(--g-hairline)' }}>
              <div className="flex items-center gap-2 min-w-0">
                <Globe className="h-4 w-4 shrink-0" style={{ color: 'var(--accent-text)' }} />
                <span className="text-sm font-bold truncate">多语种矩阵并发广播</span>
                <span
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-mono border"
                  style={{
                    background: 'var(--accent-soft)',
                    borderColor: 'var(--accent-border)',
                    color: 'var(--accent-text)',
                  }}
                >
                  已选 {multiLangTargets.length} 语种
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="multilang-ai-mode-toggle"
                  aria-pressed={multiLangAiRefine}
                  onClick={() => setMultiLangAiRefine((prev) => !prev)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold transition cursor-pointer whitespace-nowrap shrink-0"
                  style={
                    multiLangAiRefine
                      ? {
                          background: 'var(--accent-soft)',
                          borderColor: 'var(--accent-border)',
                          color: 'var(--accent-text)',
                        }
                      : {
                          background: 'var(--g-surface-2)',
                          borderColor: 'var(--g-hairline)',
                          color: 'var(--g-text-2)',
                        }
                  }
                  title={
                    multiLangAiRefine
                      ? '当前为 AI 精译模式（调用大模型），点击切回极速直连模式'
                      : '当前为极速模式（跳过慢速 LLM，毫秒直出），点击切换 AI 精译'
                  }
                >
                  <span>{multiLangAiRefine ? '✨ AI 精译' : '⚡ 极速'}</span>
                </button>

                <button
                  type="button"
                  data-testid="multilang-run-btn"
                  disabled={!sourceText.trim() || multiLangTargets.length === 0 || multiLangRunning}
                  onClick={() => void handleRunMultiLangBroadcast()}
                  className="lg-btn lg-btn-primary px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
                >
                  {multiLangRunning ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>并发翻译中…</span>
                    </>
                  ) : (
                    <span>⚡ 一键并发译出 {multiLangTargets.length} 语种</span>
                  )}
                </button>

                <button
                  type="button"
                  data-testid="multilang-export-json-btn"
                  disabled={!hasMultiLangResults}
                  onClick={handleExportMultiLangJson}
                  className="lg-btn px-2.5 py-1.5 rounded-xl text-xs whitespace-nowrap cursor-pointer disabled:opacity-50"
                  title="导出全部多语种译文为标准 i18n JSON 文件"
                >
                  {multiLangExportedJson ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                      <span>已导出 JSON</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-3.5 w-3.5" />
                      <span>导出 i18n JSON</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  data-testid="multilang-copy-md-btn"
                  disabled={!hasMultiLangResults}
                  onClick={handleCopyMultiLangMarkdown}
                  className="lg-btn px-2.5 py-1.5 rounded-xl text-xs whitespace-nowrap cursor-pointer disabled:opacity-50"
                  title="复制所有多语种译文为 Markdown 表格"
                >
                  {multiLangCopiedMd ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                      <span>已复制多语表</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>复制 Markdown 多语表</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  aria-label="关闭多语种广播面板"
                  onClick={() => setIsMultiLangOpen(false)}
                  className="p-1.5 rounded-lg hover:bg-[var(--g-surface-3)] transition cursor-pointer"
                  style={{ color: 'var(--g-text-3)' }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* 目标语种多选胶囊 */}
            <div className="flex flex-wrap items-center gap-1.5">
              {MULTILANG_MATRIX_OPTIONS.map((opt) => {
                const isSelected = multiLangTargets.includes(opt.code);
                return (
                  <button
                    key={opt.code}
                    type="button"
                    data-testid={`multilang-chip-${opt.code}`}
                    aria-pressed={isSelected}
                    onClick={() => handleToggleMultiLangTarget(opt.code)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11.5px] font-medium transition cursor-pointer active:scale-95"
                    style={
                      isSelected
                        ? {
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                            color: 'var(--accent-text)',
                          }
                        : {
                            background: 'var(--g-surface-2)',
                            borderColor: 'var(--g-hairline)',
                            color: 'var(--g-text-2)',
                          }
                    }
                  >
                    {isSelected && <Check className="h-3 w-3 shrink-0" />}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>

            {/* 自适应多语种结果卡片网格 */}
            {multiLangTargets.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {multiLangTargets.map((code) => {
                  const opt = MULTILANG_MATRIX_OPTIONS.find((o) => o.code === code);
                  const entry = multiLangResults[code];
                  const translated = getCompletedMultiLangText(entry);
                  const isCardCopied = multiLangCopiedCode === code;
                  return (
                    <div
                      key={code}
                      data-testid={`multilang-card-${code}`}
                      className="flex flex-col justify-between gap-2 p-3 rounded-xl border transition"
                      style={{
                        background: 'var(--g-surface-2)',
                        borderColor:
                          entry?.status === 'done' ? 'var(--accent-border)' : 'var(--g-hairline)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-1.5 pb-1.5 border-b" style={{ borderColor: 'var(--g-hairline)' }}>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-semibold truncate" style={{ color: 'var(--g-text-1)' }}>
                            {opt?.label || code}
                          </span>
                          <span
                            className="text-[10px] font-mono px-1.5 py-0.5 rounded-md opacity-75"
                            style={{ background: 'var(--g-surface)', color: 'var(--g-text-3)' }}
                          >
                            {code}
                          </span>
                          {entry?.status === 'done' && typeof entry.latencyMs === 'number' && (
                            <span
                              data-testid={`multilang-latency-${code}`}
                              className="text-[10px] font-mono px-1.5 py-0.5 rounded-full border shrink-0 opacity-80"
                              style={{
                                background: 'var(--g-surface)',
                                borderColor: 'var(--g-hairline)',
                                color: 'var(--g-text-3)',
                              }}
                              title={`耗时 ${entry.latencyMs}ms`}
                            >
                              {entry.latencyMs}ms
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            data-testid={`multilang-speak-${code}`}
                            disabled={!translated}
                            onClick={() => handleSpeech(translated, code)}
                            className="p-1 rounded-md hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] transition cursor-pointer disabled:opacity-35"
                            style={{ color: 'var(--g-text-2)' }}
                            title={`朗读 ${opt?.label || code} 译文`}
                          >
                            <Volume2 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            data-testid={`multilang-copy-${code}`}
                            disabled={!translated}
                            onClick={() => {
                              if (!translated) return;
                              navigator.clipboard?.writeText?.(translated);
                              setMultiLangCopiedCode(code);
                              setTimeout(
                                () => setMultiLangCopiedCode((cur) => (cur === code ? null : cur)),
                                1500
                              );
                            }}
                            className="p-1 rounded-md hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] transition cursor-pointer disabled:opacity-35"
                            style={{ color: 'var(--g-text-2)' }}
                            title={`复制 ${opt?.label || code} 译文`}
                          >
                            {isCardCopied ? (
                              <Check className="h-3.5 w-3.5 text-emerald-500" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="min-h-[44px] text-[13px] leading-relaxed break-words select-text">
                        {entry?.status === 'loading' ? (
                          <span className="inline-flex items-center gap-1.5 text-xs" style={{ color: 'var(--g-text-3)' }}>
                            <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent-text)' }} />
                            <span>正在翻译…</span>
                          </span>
                        ) : entry?.status === 'error' ? (
                          <span className="text-xs text-rose-500">{entry.error || '翻译失败'}</span>
                        ) : translated ? (
                          <p style={{ color: 'var(--g-text-1)' }}>{translated}</p>
                        ) : (
                          <span className="text-xs opacity-60" style={{ color: 'var(--g-text-3)' }}>
                            点击上方“一键并发译出”生成译文
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="py-3 text-center text-xs" style={{ color: 'var(--g-text-3)' }}>
                请至少选择一个目标语种
              </div>
            )}
          </div>
        )}

        {/* 实时术语命中透视栏：匹配用户专属术语库与自定义词典，点击胶囊一键复制译文 */}
        {matchedGlossaryTerms.length > 0 && (
          <div
            data-testid="translator-glossary-bar"
            className={`translator-pane flex items-center flex-wrap gap-2 px-3.5 py-2.5 rounded-2xl border backdrop-blur-xl text-xs ${
              isLight
                ? 'bg-amber-500/[0.06] border-amber-500/20 text-slate-800'
                : 'bg-amber-400/[0.06] border-amber-400/20 text-zinc-200'
            }`}
          >
            <span className={`inline-flex items-center gap-1.5 font-semibold shrink-0 ${
              isLight ? 'text-amber-800' : 'text-amber-300'
            }`}>
              <Tag className="h-3.5 w-3.5" />
              <span>术语命中 ({matchedGlossaryTerms.length})</span>
            </span>
            <div className="flex items-center flex-wrap gap-1.5 min-w-0">
              {matchedGlossaryTerms.map((term) => {
                const isCopied = copiedGlossaryId === term.id;
                return (
                  <button
                    key={term.id}
                    type="button"
                    data-testid="translator-glossary-hit-chip"
                    onClick={() => handleCopyGlossaryTarget(term.id, term.target)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-medium transition cursor-pointer ${
                      isCopied
                        ? isLight
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-800'
                          : 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                        : isLight
                        ? 'bg-white/80 border-amber-500/25 text-slate-800 hover:bg-amber-50 hover:border-amber-400/50'
                        : 'bg-white/[0.06] border-white/12 text-zinc-100 hover:bg-amber-400/15 hover:border-amber-400/40'
                    }`}
                    title={`点击复制目标译文：${term.target}（来源：${term.category}）`}
                  >
                    <span className="opacity-80">{term.source}</span>
                    <span className="opacity-45">→</span>
                    <span className="font-semibold">{term.target}</span>
                    {isCopied && (
                      <span className="inline-flex items-center gap-0.5 text-[10px] text-emerald-600 dark:text-emerald-300">
                        <Check className="h-3 w-3" />
                        <span>已复制</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 开发者 / CG 命名格式一键转换微工具 */}
        {namingVariants && (
          <div
            data-testid="translator-case-bar"
            className={`translator-pane flex items-center flex-wrap gap-2 px-3.5 py-2 rounded-2xl border backdrop-blur-xl text-xs ${
              isLight
                ? 'bg-sky-500/[0.05] border-sky-500/20 text-slate-800'
                : 'bg-sky-400/[0.06] border-sky-400/20 text-zinc-200'
            }`}
          >
            <span className={`inline-flex items-center gap-1.5 font-semibold shrink-0 ${
              isLight ? 'text-sky-800' : 'text-sky-300'
            }`}>
              <Code2 className="h-3.5 w-3.5" />
              <span>命名转换</span>
            </span>
            <div className="flex items-center flex-wrap gap-1.5 min-w-0">
              {NAMING_CASE_KEYS.map((caseKey) => {
                const value = namingVariants[caseKey];
                const isCopied = copiedCaseKey === caseKey;
                return (
                  <button
                    key={caseKey}
                    type="button"
                    data-testid={`translator-case-btn-${caseKey}`}
                    onClick={() => handleCopyCaseVariant(caseKey, value)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-mono transition cursor-pointer ${
                      isCopied
                        ? isLight
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-800'
                          : 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                        : isLight
                        ? 'bg-white/80 border-slate-200/90 text-slate-800 hover:bg-sky-50 hover:border-sky-300'
                        : 'bg-white/[0.06] border-white/12 text-zinc-100 hover:bg-sky-400/15 hover:border-sky-400/40'
                    }`}
                    title={`点击复制 ${caseKey}：${value}`}
                  >
                    <span className="opacity-55 font-sans text-[10px]">{caseKey}</span>
                    <span className="font-semibold">{value}</span>
                    {isCopied && (
                      <span className="inline-flex items-center gap-0.5 font-sans text-[10px] text-emerald-600 dark:text-emerald-300">
                        <Check className="h-3 w-3" />
                        <span>已复制</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        </div>

        {/* 方案 C 右侧可折叠「AI 深度副驾抽屉」（词汇拆解与地道例句独立展示，不挤占译文栏高度） */}
        {sourceText.trim() && currentTranslationText && isCopilotOpen && (
          <aside
            data-testid="ai-copilot-drawer"
            className="translator-pane animate-card-in min-[900px]:w-[268px] lg:w-[300px] xl:w-[340px] 2xl:w-[360px] shrink-0 rounded-2xl p-4 flex flex-col gap-3 max-h-[540px] overflow-y-auto scrollbar-thin"
          >
            <div className="flex items-center justify-between pb-2 border-b" style={{ borderColor: 'var(--g-hairline)' }}>
              <div className={`text-xs font-semibold uppercase tracking-wider flex items-center space-x-1.5 ${isLight ? "text-slate-600" : "text-zinc-300"}`}>
                <Sparkles className="h-3.5 w-3.5" style={{ color: 'var(--accent-text)' }} />
                <span>AI 深度解析 · 重点词汇拆解与地道例句</span>
              </div>
              {hasActiveLlm && (
                <button
                  type="button"
                  onClick={() => {
                    if (response?.mainTranslation) {
                      loadDeepAnalysis(sourceText, response.mainTranslation, sourceLang, targetLang, true);
                    }
                  }}
                  disabled={deepLoading}
                  className="flex items-center space-x-1 text-[11px] font-medium px-2 py-0.5 rounded-lg border transition cursor-pointer disabled:opacity-50 hover:bg-[var(--g-surface-3)] shrink-0"
                  style={{
                    background: 'var(--g-surface-2)',
                    borderColor: 'var(--g-hairline)',
                    color: 'var(--g-text-2)',
                  }}
                  title="重新请求大模型生成重点词汇拆解与地道场景例句"
                >
                  <RotateCcw className={`h-3 w-3 ${deepLoading ? "animate-spin text-blue-500" : ""}`} />
                  <span>{deepLoading ? "AI 分析中..." : "✨ 刷新解析"}</span>
                </button>
              )}
            </div>

            {/* AI 深度解析流光骨架屏 */}
            {deepLoading && (
              <div
                className="p-3.5 rounded-xl border space-y-2.5"
                style={{
                  background: 'var(--g-surface-2)',
                  borderColor: 'var(--accent-border)',
                }}
              >
                <div className="flex items-center space-x-2 text-xs font-medium" style={{ color: 'var(--accent-text)' }}>
                  <Sparkles className="h-3.5 w-3.5 animate-spin" />
                  <span>AI 大模型正在拆解重点词汇与语境例句...</span>
                </div>
                <div className="space-y-2 pt-1">
                  <div className="liquid-shimmer-bar h-3 rounded-md w-4/5" />
                  <div className="liquid-shimmer-bar h-3 rounded-md w-3/5" />
                </div>
              </div>
            )}

            {/* 模块 1: 重点词汇与专业术语拆解 */}
            {!deepLoading && deepAnalysis && deepAnalysis.vocabulary && deepAnalysis.vocabulary.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500 dark:text-zinc-400">
                  <span className="flex items-center gap-1">
                    <span>📚</span> 重点词汇与专业术语拆解
                  </span>
                  <button
                    type="button"
                    onClick={() => setDeepSectionCollapsed(p => ({ ...p, vocab: !p.vocab }))}
                    className="hover:text-blue-500 transition cursor-pointer"
                    title={deepSectionCollapsed.vocab ? "展开词汇拆解" : "收起词汇拆解"}
                  >
                    {deepSectionCollapsed.vocab ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
                  </button>
                </div>
                {!deepSectionCollapsed.vocab && (
                  <div className="space-y-2">
                    {deepAnalysis.vocabulary.map((v, idx) => (
                      <div
                        key={idx}
                        className={`p-2.5 rounded-xl border text-xs flex items-center justify-between gap-1.5 ${
                          isLight ? "text-slate-800" : "text-zinc-200"
                        }`}
                        style={{
                          background: 'var(--g-surface-2)',
                          borderColor: 'var(--g-hairline)',
                        }}
                      >
                        <div className="space-y-0.5 min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-bold text-blue-600 dark:text-sky-400">{v.word}</span>
                            {v.phonetic && (
                              <span className="text-[10px] font-mono text-slate-500 dark:text-zinc-400">{v.phonetic}</span>
                            )}
                            {v.pos && (
                              <span className="text-[10px] px-1 py-0.2 rounded font-mono bg-slate-200/80 dark:bg-white/10 text-slate-600 dark:text-zinc-300">
                                {v.pos}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] opacity-85 truncate" title={v.meaning}>
                            {v.meaning}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleSpeech(v.word, /[\u4e00-\u9fa5]/.test(v.word) ? 'zh-CN' : 'en-US')}
                          className={`p-1 rounded-md border shrink-0 transition cursor-pointer ${
                            isLight ? "bg-white/80 border-slate-200 hover:bg-white text-slate-600" : "bg-white/5 border-white/10 hover:bg-white/15 text-zinc-300"
                          }`}
                          title="发音"
                        >
                          <Volume2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 模块 3: 真实场景双语例句 */}
            {!deepLoading && deepAnalysis && deepAnalysis.examples && deepAnalysis.examples.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-500 dark:text-zinc-400">
                  <span className="flex items-center gap-1">
                    <span>💬</span> 真实场景双语例句
                  </span>
                  <button
                    type="button"
                    onClick={() => setDeepSectionCollapsed(p => ({ ...p, examples: !p.examples }))}
                    className="hover:text-blue-500 transition cursor-pointer"
                    title={deepSectionCollapsed.examples ? "展开场景例句" : "收起场景例句"}
                  >
                    {deepSectionCollapsed.examples ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
                  </button>
                </div>
                {!deepSectionCollapsed.examples && (
                  <div className="space-y-1.5">
                    {deepAnalysis.examples.map((ex, idx) => {
                      const copyKey = `ex_${idx}`;
                      const isCopied = copiedDeepKey === copyKey;
                      return (
                        <div
                          key={idx}
                          className={`p-2.5 rounded-xl border text-xs leading-relaxed space-y-1 ${
                            isLight ? "text-slate-700" : "text-zinc-300"
                          }`}
                          style={{
                            background: 'var(--g-surface-2)',
                            borderColor: 'var(--g-hairline)',
                          }}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <p className={`font-medium ${isLight ? "text-slate-900" : "text-zinc-100"}`}>{ex.en}</p>
                            <div className="flex items-center space-x-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleSpeech(ex.en, 'en-US')}
                                className={`p-1 rounded-md border transition cursor-pointer ${
                                  isLight ? "bg-white/80 border-slate-200 hover:bg-white text-slate-600" : "bg-white/5 border-white/10 hover:bg-white/15 text-zinc-300"
                                }`}
                                title="朗读例句"
                              >
                                <Volume2 className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleCopyDeepText(copyKey, `${ex.en}\n${ex.zh}`)}
                                className={`p-1 rounded-md border transition cursor-pointer ${
                                  isLight ? "bg-white/80 border-slate-200 hover:bg-white text-slate-600" : "bg-white/5 border-white/10 hover:bg-white/15 text-zinc-300"
                                }`}
                                title="复制双语例句"
                              >
                                {isCopied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                              </button>
                            </div>
                          </div>
                          <p className={`text-[11px] ${isLight ? "text-slate-500" : "text-zinc-400"}`}>{ex.zh}</p>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 失败与重试提示卡片 */}
            {!deepLoading && !deepAnalysis && deepError && (
              <div
                className={`p-3 rounded-xl border flex items-center justify-between gap-2 text-xs transition ${
                  isLight
                    ? "bg-amber-50/70 border-amber-200 text-amber-800"
                    : "bg-amber-500/[0.08] border-amber-400/20 text-amber-300"
                }`}
              >
                <div className="flex items-center space-x-2">
                  <AlertCircle className="h-4 w-4 text-amber-500 shrink-0" />
                  <span>{deepError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (response?.mainTranslation) {
                      loadDeepAnalysis(sourceText, response.mainTranslation, sourceLang, targetLang, true);
                    }
                  }}
                  className={`px-2.5 py-1 rounded-lg font-medium border text-[11px] transition cursor-pointer flex items-center space-x-1 shrink-0 ${
                    isLight
                      ? "bg-white hover:bg-amber-50 border-amber-300 text-amber-800 shadow-xs"
                      : "bg-white/10 hover:bg-white/15 border-amber-400/30 text-amber-200"
                  }`}
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>重新解析</span>
                </button>
              </div>
            )}

            {/* 未配置大模型指引横幅 */}
            {!deepLoading && !deepAnalysis && !deepError && !hasActiveLlm && (
              <button
                type="button"
                onClick={onOpenSettings}
                className={`w-full p-3 rounded-xl border flex items-center justify-between text-xs transition cursor-pointer group text-left gap-2 ${
                  isLight
                    ? "bg-gradient-to-r from-blue-50/70 to-indigo-50/70 border-blue-200 hover:border-blue-400 text-blue-800 shadow-xs"
                    : "bg-gradient-to-r from-blue-500/[0.08] to-indigo-500/[0.08] border-blue-400/20 hover:border-blue-400/40 text-sky-300 shadow-sm"
                }`}
              >
                <div className="flex items-center space-x-2">
                  <Sparkles className="h-3.5 w-3.5 text-blue-500 dark:text-sky-400 shrink-0" />
                  <span className="font-medium leading-relaxed">连接 AI 大模型，即可自动解锁重点词汇拆解与地道场景例句</span>
                </div>
                <div className="flex items-center space-x-1 font-semibold group-hover:translate-x-0.5 transition-transform text-blue-600 dark:text-sky-300 shrink-0">
                  <span>去配置</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </div>
              </button>
            )}
          </aside>
        )}
      </div>

      {/* Multi-Engine Side-by-Side Comparison Cards (When available) */}
      {response && response.engines.length > 1 && (
        <div
          className={`lg-panel rounded-2xl p-4 space-y-3 transition-colors ${
            isLight ? 'text-slate-800' : 'text-zinc-100'
          }`}
          style={{ background: 'var(--g-surface)' }}
        >
          <div className={`flex flex-wrap items-center justify-between gap-2 text-xs font-bold border-b pb-2.5 ${
            isLight ? 'text-slate-800 border-slate-200' : 'text-zinc-300 border-zinc-800'
          }`}>
            <div className="flex items-center flex-wrap gap-2">
              <div className="flex items-center space-x-1.5">
                <Layers className="h-4 w-4 text-indigo-500" />
                <span>多源引擎并行对照 (Multi-Engine Comparison)</span>
              </div>
              <button
                type="button"
                data-testid="engine-diff-toggle"
                aria-pressed={isEngineDiffEnabled}
                onClick={() => setIsEngineDiffEnabled((prev) => !prev)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-semibold transition cursor-pointer ${
                  isEngineDiffEnabled
                    ? 'shadow-xs'
                    : isLight
                    ? 'bg-white/80 border-slate-200 text-slate-700 hover:bg-slate-100'
                    : 'bg-white/[0.06] border-white/12 text-zinc-200 hover:bg-white/10'
                }`}
                style={
                  isEngineDiffEnabled
                    ? {
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent-text)',
                      }
                    : undefined
                }
                title="开启词级差异高亮，与当前主译文对比措辞变化及相似度"
              >
                <Search className="h-3 w-3" />
                <span>🔍 差异高亮</span>
              </button>
              {isEngineDiffEnabled && (
                <div className="inline-flex items-center gap-1.5 text-[10px] font-medium">
                  <span className={`px-1.5 py-0.5 rounded ${
                    isLight ? 'bg-emerald-500/15 text-emerald-800' : 'bg-emerald-500/20 text-emerald-200'
                  }`}>
                    + 备选增改
                  </span>
                  <span className={`px-1.5 py-0.5 rounded line-through ${
                    isLight ? 'bg-amber-500/15 text-amber-800' : 'bg-amber-500/20 text-amber-200'
                  }`}>
                    - 主译删改
                  </span>
                </div>
              )}
              <button
                type="button"
                onClick={() => setIsComparisonCollapsed(p => !p)}
                className="p-1 rounded-md hover:bg-slate-200 dark:hover:bg-white/10 transition cursor-pointer text-slate-500 dark:text-zinc-400"
                title={isComparisonCollapsed ? "展开对照卡片" : "收起对照卡片"}
              >
                {isComparisonCollapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
              </button>
            </div>
            <span className={`font-medium text-[11px] ${isLight ? 'text-slate-600' : 'text-zinc-400'}`}>
              点击卡片复制，或点击「设为当前译文」一键采纳
            </span>
          </div>

          {!isComparisonCollapsed && (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {(() => {
              let alternativeBtnOrder = 0;
              return response.engines.map((engine, idx) => {
                const isSelected = selectedEngineIndex === idx;
                const isCg = isCgTermSource(engine.sourceTier, engine.engineName);
                const isHovered = hoveredCgCardIndex === idx;
                const isConfigRequired = /config required|unconfigured/i.test(engine.sourceTier);
                const isAuthError = /auth error/i.test(engine.sourceTier);
                const isQuotaError = /quota error/i.test(engine.sourceTier);
                const isRetry = engine.sourceTier === 'Online (Retry)';
                const isGenerating = engine.sourceTier === 'LLM (Generating)';
                const isRetrying = !!retryingEngines[engine.engineName];
                const isUsable =
                  !isGenerating &&
                  !isConfigRequired &&
                  !isAuthError &&
                  !isQuotaError &&
                  !isRetry &&
                  hasUsableTranslation(engine);
                const altBtnIndex = !isSelected && isUsable ? alternativeBtnOrder++ : -1;
                const diffResult =
                  isEngineDiffEnabled && !isSelected && isUsable && currentTranslationText.trim()
                    ? diffTokens(currentTranslationText, engine.translated)
                    : null;

                return (
                  <div
                    key={idx}
                    onClick={() => !isGenerating && handleSelectEngineCard(idx, engine.translated)}
                    onMouseEnter={() => setHoveredCgCardIndex(idx)}
                    onMouseLeave={() => setHoveredCgCardIndex(null)}
                    className={`animate-card-in p-3.5 rounded-xl border transition-all duration-200 hover:-translate-y-0.5 cursor-pointer group flex flex-col justify-between relative ${
                      isSelected
                        ? (isLight
                            ? (isGenerating
                                ? 'bg-purple-50/90 border-purple-400 shadow-md ring-2 ring-purple-400/40'
                                : isConfigRequired
                                ? 'bg-blue-50/90 border-blue-500 shadow-md ring-2 ring-blue-500/40'
                                : isAuthError
                                ? 'bg-rose-50/90 border-rose-500 shadow-md ring-2 ring-rose-500/40'
                                : isRetry || isQuotaError
                                ? 'bg-amber-50/90 border-amber-500 shadow-md ring-2 ring-amber-500/40'
                                : 'bg-blue-50/90 border-blue-500 shadow-md ring-2 ring-blue-500/40')
                            : (isGenerating
                                ? 'bg-purple-950/40 border-purple-400 shadow-md ring-2 ring-purple-400/40'
                                : isConfigRequired
                                ? 'bg-blue-950/40 border-blue-400 shadow-md ring-2 ring-blue-400/40'
                                : isAuthError
                                ? 'bg-rose-950/40 border-rose-400 shadow-md ring-2 ring-rose-400/40'
                                : isRetry || isQuotaError
                                ? 'bg-amber-950/50 border-amber-500 shadow-md ring-2 ring-amber-500/40'
                                : 'bg-blue-950/40 border-blue-400 shadow-md ring-2 ring-blue-400/40'))
                        : (isLight
                            ? (isGenerating
                                ? 'bg-purple-50/40 border-purple-200/80 hover:bg-purple-50 hover:border-purple-300 shadow-xs'
                                : isConfigRequired
                                ? 'bg-blue-50/40 border-blue-200/80 hover:bg-blue-50 hover:border-blue-300 shadow-xs'
                                : isAuthError
                                ? 'bg-rose-50/40 border-rose-200/80 hover:bg-rose-50 hover:border-rose-300 shadow-xs'
                                : isRetry || isQuotaError
                                ? 'bg-amber-50/40 border-amber-200/80 hover:bg-amber-50 hover:border-amber-300 shadow-xs'
                                : 'bg-slate-50 border-slate-200 hover:bg-slate-100 hover:border-blue-300 shadow-xs')
                            : (isGenerating
                                ? 'bg-purple-950/20 border-purple-900/40 hover:border-purple-700/60 hover:bg-purple-950/30'
                                : isConfigRequired
                                ? 'bg-blue-950/20 border-blue-900/40 hover:border-blue-700/60 hover:bg-blue-950/30'
                                : isAuthError
                                ? 'bg-rose-950/20 border-rose-900/40 hover:border-rose-700/60 hover:bg-rose-950/30'
                                : isRetry || isQuotaError
                                ? 'bg-amber-950/20 border-amber-900/40 hover:border-amber-700/60 hover:bg-amber-950/30'
                                : 'bg-zinc-900/80 border-zinc-800 hover:border-zinc-700 hover:bg-zinc-800/80'))
                    }`}
                  >
                    {isCg && isHovered && renderCgPopoverTooltip(
                      response.original,
                      engine.translated,
                      engine.sourceTier,
                      response.wordDetail?.cgDomainNote
                    )}

                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-1 flex-wrap">
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded border flex items-center space-x-1 ${
                          isSelected
                            ? (isGenerating
                                ? 'bg-purple-600 text-white border-purple-500'
                                : isConfigRequired
                                ? 'bg-blue-600 text-white border-blue-500'
                                : isAuthError
                                ? 'bg-rose-600 text-white border-rose-500'
                                : isRetry || isQuotaError
                                ? 'bg-amber-600 text-white border-amber-500'
                                : 'bg-blue-600 text-white border-blue-500')
                            : (isGenerating
                                ? (isLight ? 'bg-purple-100 text-purple-900 border-purple-200' : 'bg-purple-500/20 text-purple-300 border-purple-500/30')
                                : isConfigRequired
                                ? (isLight ? 'bg-blue-100 text-blue-900 border-blue-200' : 'bg-blue-500/20 text-blue-300 border-blue-500/30')
                                : isAuthError
                                ? (isLight ? 'bg-rose-100 text-rose-900 border-rose-200' : 'bg-rose-500/20 text-rose-300 border-rose-500/30')
                                : isRetry || isQuotaError
                                ? (isLight ? 'bg-amber-100 text-amber-900 border-amber-200' : 'bg-amber-500/20 text-amber-300 border-amber-500/30')
                                : (isLight ? 'bg-blue-100 text-blue-900 border-blue-200' : 'bg-blue-500/20 text-blue-300 border-blue-500/30'))
                        }`}>
                          {isCg && <Snowflake className="h-3 w-3 text-cyan-300" />}
                          <span>{engine.engineName}</span>
                        </span>

                        <div className="flex items-center gap-1 flex-wrap">
                          {isEngineDiffEnabled && isSelected && isUsable && (
                            <span
                              className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full border"
                              style={{
                                background: 'var(--accent-soft)',
                                borderColor: 'var(--accent-border)',
                                color: 'var(--accent-text)',
                              }}
                            >
                              当前基准
                            </span>
                          )}
                          {diffResult && (
                            <span
                              data-testid={`engine-similarity-badge-${idx}`}
                              className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded-full border ${
                                diffResult.similarity >= 80
                                  ? isLight
                                    ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-800'
                                    : 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                                  : diffResult.similarity >= 50
                                  ? isLight
                                    ? 'bg-sky-500/15 border-sky-500/35 text-sky-800'
                                    : 'bg-sky-500/20 border-sky-400/40 text-sky-200'
                                  : isLight
                                  ? 'bg-amber-500/15 border-amber-500/35 text-amber-800'
                                  : 'bg-amber-500/20 border-amber-400/40 text-amber-200'
                              }`}
                            >
                              相似度 {diffResult.similarity}%
                            </span>
                          )}

                          {isGenerating ? (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-400 border border-purple-400/30 flex items-center space-x-1 animate-pulse">
                              <Loader2 className="h-3 w-3 animate-spin" />
                              <span>[精翻中]</span>
                            </span>
                          ) : isConfigRequired ? (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 border border-blue-400/30 flex items-center space-x-1">
                              <span>[需配置]</span>
                            </span>
                          ) : isAuthError ? (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-400 border border-rose-400/30 flex items-center space-x-1">
                              <span>[鉴权失败]</span>
                            </span>
                          ) : isQuotaError ? (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-400 border border-orange-400/30 flex items-center space-x-1">
                              <span>[配额超限]</span>
                            </span>
                          ) : isRetry ? (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-500 border border-amber-400/30 flex items-center space-x-1">
                              <span>[连接超时]</span>
                            </span>
                          ) : isCg ? (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-400/30 shadow-2xs flex items-center space-x-1">
                              <span className="inline-flex items-center gap-1"><Snowflake className="h-3 w-3" />CG 术语</span>
                            </span>
                          ) : (
                            <span className={`text-[10px] font-mono ${isLight ? 'text-slate-600' : 'text-zinc-400'}`}>{engine.sourceTier}</span>
                          )}
                        </div>
                      </div>

                      {isGenerating ? (
                        <p className="text-xs text-purple-600 dark:text-purple-300 italic flex items-center gap-1.5 py-1">
                          <span className="inline-block w-2 h-2 rounded-full bg-purple-400 animate-ping" />
                          <span>大模型深度精翻中，正在组织专业术语与语境...</span>
                        </p>
                      ) : diffResult ? (
                        <p
                          data-testid={`engine-diff-body-${idx}`}
                          className={`text-xs font-medium leading-relaxed break-words ${
                            isLight ? 'text-slate-800' : 'text-zinc-200'
                          }`}
                        >
                          {diffResult.tokens.map((tok, ti) => {
                            if (tok.type === 'added') {
                              return (
                                <mark
                                  key={ti}
                                  data-diff-type="added"
                                  className={`rounded px-0.5 font-semibold ${
                                    isLight
                                      ? 'bg-emerald-500/20 text-emerald-900'
                                      : 'bg-emerald-500/25 text-emerald-200'
                                  }`}
                                >
                                  {tok.text}
                                </mark>
                              );
                            }
                            if (tok.type === 'removed') {
                              return (
                                <del
                                  key={ti}
                                  data-diff-type="removed"
                                  className={`rounded px-0.5 line-through decoration-amber-500/75 ${
                                    isLight
                                      ? 'bg-amber-500/20 text-amber-900'
                                      : 'bg-amber-500/20 text-amber-200'
                                  }`}
                                >
                                  {tok.text}
                                </del>
                              );
                            }
                            return <span key={ti}>{tok.text}</span>;
                          })}
                        </p>
                      ) : (
                        <p className={`text-xs font-semibold line-clamp-4 leading-relaxed transition ${
                          isConfigRequired
                            ? (isLight ? 'text-blue-800' : 'text-blue-400/90')
                            : isAuthError
                            ? (isLight ? 'text-rose-800' : 'text-rose-400/90')
                            : isRetry || isQuotaError
                            ? (isLight ? 'text-amber-800' : 'text-amber-400/90')
                            : isSelected
                              ? (isLight ? 'text-blue-950 font-bold' : 'text-white font-bold')
                              : (isLight ? 'text-slate-800 group-hover:text-blue-600' : 'text-zinc-200 group-hover:text-white')
                        } ${
                          isCg ? 'border-b-2 border-dashed border-sky-400 drop-shadow-[0_0_6px_rgba(56,189,248,0.6)] pb-0.5' : ''
                        }`}>
                          {engine.translated}
                        </p>
                      )}
                    </div>

                    <div className={`flex items-center justify-between gap-2 pt-2 mt-2 border-t text-[10px] transition ${
                      isLight ? 'border-slate-200/80' : 'border-zinc-800/80'
                    }`}>
                      {isGenerating ? (
                        <span className="text-purple-600 dark:text-purple-400 text-[10px] font-medium flex items-center gap-1">
                          <Sparkles className="h-3 w-3 animate-pulse" />
                          <span>精翻完毕后将自动升级</span>
                        </span>
                      ) : isConfigRequired || isAuthError ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenSettings?.();
                          }}
                          className={`flex items-center space-x-1 px-2 py-0.5 rounded-md border text-[10px] font-semibold transition cursor-pointer active:scale-95 ${
                            isLight
                              ? 'bg-blue-100 hover:bg-blue-200 text-blue-900 border-blue-300'
                              : 'bg-blue-500/15 hover:bg-blue-500/25 text-blue-300 border-blue-500/30'
                          }`}
                          title="点击前往系统设置配置 API Key"
                        >
                          <Settings className="h-3 w-3" />
                          <span>⚙️ 前往配置</span>
                        </button>
                      ) : isRetry || isQuotaError ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRetrySingleEngine(engine.engineName);
                          }}
                          disabled={isRetrying}
                          className={`flex items-center space-x-1 px-2 py-0.5 rounded-md border text-[10px] font-semibold transition cursor-pointer active:scale-95 ${
                            isLight
                              ? 'bg-amber-100/80 hover:bg-amber-200 text-amber-900 border-amber-300'
                              : 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border-amber-500/30'
                          }`}
                          title="单独重新请求该引擎"
                        >
                          <RotateCcw className={`h-3 w-3 ${isRetrying ? 'animate-spin' : ''}`} />
                          <span>{isRetrying ? '重试中...' : '🔄 重试'}</span>
                        </button>
                      ) : isSelected ? (
                        <span className="text-blue-600 dark:text-blue-400 font-bold flex items-center space-x-1">
                          <Check className="h-3 w-3" />
                          <span>{adoptedEngineIndex === idx ? '已采纳为主译文' : '已置顶为主显示'}</span>
                        </span>
                      ) : altBtnIndex >= 0 ? (
                        <button
                          type="button"
                          data-testid={`adopt-engine-btn-${altBtnIndex}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleAdoptEngine(idx, engine);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-semibold transition cursor-pointer active:scale-95"
                          style={{
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                            color: 'var(--accent-text)',
                          }}
                          title="一键将该备选译文升为当前主译文"
                        >
                          <ArrowUpRight className="h-3 w-3" />
                          <span>设为当前译文</span>
                        </button>
                      ) : (
                        <span className={isLight ? 'text-slate-600 group-hover:text-blue-600' : 'text-zinc-400 group-hover:text-zinc-200'}>
                          切换至该渠道 ➔
                        </span>
                      )}

                      <span className={`font-medium shrink-0 ${isLight ? 'text-slate-600' : 'text-zinc-400'}`}>
                        {isGenerating ? '请稍候' : isConfigRequired || isAuthError ? '前往设置' : isRetry || isQuotaError ? '点击重试' : '点击复制'}
                      </span>
                    </div>
                  </div>
                );
              });
            })()}
          </div>
          )}
        </div>
      )}

      {/* 高清大图与原位覆写/双语预览模态框 */}
      {zoomModalItem && (
        <div
          data-testid="image-zoom-modal"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6 animate-in fade-in duration-150"
          onClick={closeZoomModal}
        >
          <div
            className={`relative flex flex-col w-full max-w-5xl max-h-[90vh] rounded-2xl border shadow-2xl overflow-hidden ${
              isLight ? 'bg-white/95 border-slate-200 shadow-slate-900/20' : 'bg-zinc-900/95 border-white/10 shadow-black/40'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* 模态框顶部工具栏 */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-200 dark:border-white/10 shrink-0 select-none">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`text-xs font-semibold truncate ${isLight ? 'text-slate-800' : 'text-zinc-200'}`}>
                  {zoomModalItem.name} (高清大图)
                </span>
                {zoomModalItem.result && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-white/10 text-slate-500 dark:text-zinc-400 font-mono shrink-0">
                    {zoomModalItem.result.imageWidth}×{zoomModalItem.result.imageHeight} · {zoomModalItem.result.blocks?.length || 0} 处译文
                  </span>
                )}
              </div>

              {/* 控制按钮组 */}
              <div className="flex items-center gap-2 flex-wrap justify-end">
                {/* 视图模式切换：覆写 / 双语 / 原图 */}
                <div className={`flex items-center rounded-lg p-0.5 border ${isLight ? 'bg-slate-100 border-slate-200' : 'bg-white/5 border-white/10'}`}>
                  <button
                    type="button"
                    onClick={() => setZoomModalMode('overlay')}
                    className={`flex items-center gap-1 text-[11px] px-2 py-1 rounded-md font-medium transition cursor-pointer ${
                      zoomModalMode === 'overlay'
                        ? (isLight ? 'bg-white text-sky-600 shadow-sm' : 'bg-white/15 text-sky-400 shadow-sm')
                        : (isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-white')
                    }`}
                    title="查看原位覆写译文"
                  >
                    <Sparkles className="h-3 w-3" />
                    <span>覆写</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomModalMode('bilingual')}
                    className={`flex items-center gap-1 text-[11px] px-2 py-1 rounded-md font-medium transition cursor-pointer ${
                      zoomModalMode === 'bilingual'
                        ? (isLight ? 'bg-white text-sky-600 shadow-sm' : 'bg-white/15 text-sky-400 shadow-sm')
                        : (isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-white')
                    }`}
                    title="查看双语对照"
                  >
                    <Type className="h-3 w-3" />
                    <span>双语</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomModalMode('text')}
                    className={`flex items-center gap-1 text-[11px] px-2 py-1 rounded-md font-medium transition cursor-pointer ${
                      zoomModalMode === 'text'
                        ? (isLight ? 'bg-white text-sky-600 shadow-sm' : 'bg-white/15 text-sky-400 shadow-sm')
                        : (isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-white')
                    }`}
                    title="查看纯译文排版通读"
                  >
                    <FileText className="h-3 w-3" />
                    <span>纯文</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomModalMode('original')}
                    className={`flex items-center gap-1 text-[11px] px-2 py-1 rounded-md font-medium transition cursor-pointer ${
                      zoomModalMode === 'original'
                        ? (isLight ? 'bg-white text-sky-600 shadow-sm' : 'bg-white/15 text-sky-400 shadow-sm')
                        : (isLight ? 'text-slate-600 hover:text-slate-900' : 'text-zinc-400 hover:text-white')
                    }`}
                    title="查看纯原图"
                  >
                    <Eye className="h-3 w-3" />
                    <span>原图</span>
                  </button>
                </div>

                {/* 缩放控制组 (- / 100% / +) 与按住对比原图 */}
                {zoomModalMode !== 'text' && (
                  <>
                    <div className={`flex items-center rounded-lg p-0.5 border ${isLight ? 'bg-slate-100 border-slate-200' : 'bg-white/5 border-white/10'}`}>
                      <button
                        type="button"
                        data-testid="zoom-out-btn"
                        onClick={() => setZoomScale((s) => clampZoomScale(s - 0.25))}
                        disabled={zoomScale <= 0.5}
                        className={`p-1 rounded-md transition cursor-pointer disabled:opacity-40 ${
                          isLight ? 'text-slate-600 hover:bg-white hover:text-slate-900' : 'text-zinc-300 hover:bg-white/10 hover:text-white'
                        }`}
                        title="缩小 (最小 50%)"
                      >
                        <ZoomOut className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        data-testid="zoom-reset-btn"
                        onClick={() => setZoomScale(1.0)}
                        className={`px-1.5 py-0.5 rounded-md text-[11px] font-mono font-semibold transition cursor-pointer ${
                          isLight ? 'text-slate-700 hover:bg-white' : 'text-zinc-200 hover:bg-white/10'
                        }`}
                        title="重置缩放至 100%（亦支持 Ctrl+滚轮缩放）"
                      >
                        {Math.round(zoomScale * 100)}%
                      </button>
                      <button
                        type="button"
                        data-testid="zoom-in-btn"
                        onClick={() => setZoomScale((s) => clampZoomScale(s + 0.25))}
                        disabled={zoomScale >= 3.0}
                        className={`p-1 rounded-md transition cursor-pointer disabled:opacity-40 ${
                          isLight ? 'text-slate-600 hover:bg-white hover:text-slate-900' : 'text-zinc-300 hover:bg-white/10 hover:text-white'
                        }`}
                        title="放大 (最大 300%)"
                      >
                        <ZoomIn className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <button
                      type="button"
                      data-testid="zoom-hold-original-btn"
                      onPointerDown={() => setZoomHoldOriginal(true)}
                      onMouseDown={() => setZoomHoldOriginal(true)}
                      onPointerUp={() => setZoomHoldOriginal(false)}
                      onMouseUp={() => setZoomHoldOriginal(false)}
                      onPointerLeave={() => setZoomHoldOriginal(false)}
                      onMouseLeave={() => setZoomHoldOriginal(false)}
                      onPointerCancel={() => setZoomHoldOriginal(false)}
                      onBlur={() => setZoomHoldOriginal(false)}
                      className={`flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-lg border transition cursor-pointer select-none ${
                        zoomHoldOriginal
                          ? 'bg-sky-500 text-white border-sky-500 shadow-sm'
                          : isLight
                          ? 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200'
                          : 'bg-white/5 hover:bg-white/10 text-zinc-200 border-white/10'
                      }`}
                      title="按住临时切换展示原图，松开恢复译文"
                    >
                      <Eye className="h-3 w-3" />
                      <span>👁️ 按住对比原图</span>
                    </button>
                  </>
                )}

                {/* 高清合成译文图下载 & 一键复制 */}
                {zoomModalItem.result && (zoomModalItem.result.blocks?.length || 0) > 0 && (
                  <>
                    <button
                      type="button"
                      data-testid="download-translated-image-btn"
                      disabled={composedFeedback[zoomModalItem.id]?.status === 'busy'}
                      onClick={() => void handleDownloadComposedImage(zoomModalItem, zoomModalMode)}
                      className={`flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-lg border transition cursor-pointer disabled:opacity-60 ${
                        composedFeedback[zoomModalItem.id]?.action === 'download' && composedFeedback[zoomModalItem.id]?.status === 'success'
                          ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-600 dark:text-emerald-400'
                          : isLight
                          ? 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200'
                          : 'bg-white/5 hover:bg-white/10 text-zinc-200 border-white/10'
                      }`}
                      title="合成并下载原分辨率译文图 PNG"
                    >
                      <Download className="h-3 w-3 text-sky-500" />
                      <span>
                        {composedFeedback[zoomModalItem.id]?.action === 'download' && composedFeedback[zoomModalItem.id]?.status === 'busy'
                          ? '合成中…'
                          : composedFeedback[zoomModalItem.id]?.action === 'download' && composedFeedback[zoomModalItem.id]?.status === 'success'
                          ? '已保存'
                          : '💾 下载译文图'}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="copy-translated-image-btn"
                      disabled={composedFeedback[zoomModalItem.id]?.status === 'busy'}
                      onClick={() => void handleCopyComposedImage(zoomModalItem, zoomModalMode)}
                      className={`flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-lg border transition cursor-pointer disabled:opacity-60 ${
                        composedFeedback[zoomModalItem.id]?.action === 'copy' && composedFeedback[zoomModalItem.id]?.status === 'success'
                          ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-600 dark:text-emerald-400'
                          : isLight
                          ? 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200'
                          : 'bg-white/5 hover:bg-white/10 text-zinc-200 border-white/10'
                      }`}
                      title="合成并一键复制译文图到剪贴板"
                    >
                      <Copy className="h-3 w-3 text-violet-500" />
                      <span>
                        {composedFeedback[zoomModalItem.id]?.action === 'copy' && composedFeedback[zoomModalItem.id]?.status === 'busy'
                          ? '复制中…'
                          : composedFeedback[zoomModalItem.id]?.action === 'copy' && composedFeedback[zoomModalItem.id]?.status === 'success'
                          ? '已复制图'
                          : '📋 复制译文图'}
                      </span>
                    </button>

                    {/* 复制整篇译文 */}
                    <button
                      type="button"
                      onClick={() => {
                        const full = (zoomModalItem.result?.blocks || []).map((b) => b.translated).join('\n\n');
                        if (full) {
                          navigator.clipboard.writeText(full);
                          setZoomModalCopied(true);
                          setTimeout(() => setZoomModalCopied(false), 1500);
                        }
                      }}
                      className={`flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-lg border transition cursor-pointer ${
                        isLight ? 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200' : 'bg-white/5 hover:bg-white/10 text-zinc-200 border-white/10'
                      }`}
                      title="复制整张图片所有译文"
                    >
                      {zoomModalCopied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      <span>{zoomModalCopied ? '已复制' : '复制译文'}</span>
                    </button>
                  </>
                )}

                {/* 关闭大图 */}
                <button
                  type="button"
                  onClick={closeZoomModal}
                  className={`p-1.5 rounded-lg transition cursor-pointer ${
                    isLight ? 'text-slate-400 hover:text-slate-700 hover:bg-slate-100' : 'text-zinc-400 hover:text-white hover:bg-white/10'
                  }`}
                  title="关闭大图预览"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {composedFeedback[zoomModalItem.id] && composedFeedback[zoomModalItem.id].status !== 'busy' && (
              <div
                role="status"
                className={`px-4 py-1.5 text-[11px] border-b ${
                  composedFeedback[zoomModalItem.id].status === 'success'
                    ? 'bg-emerald-500/10 border-emerald-400/25 text-emerald-600 dark:text-emerald-400'
                    : 'bg-rose-500/10 border-rose-400/25 text-rose-600 dark:text-rose-400'
                }`}
              >
                {composedFeedback[zoomModalItem.id].message}
              </div>
            )}

            {/* 大图内容展示区 (支持 Ctrl+滚轮/按钮等比缩放、按住对比原图，纯文模式下通读文章) */}
            <div
              data-testid="zoom-modal-viewport"
              onWheel={(e) => {
                if ((e.ctrlKey || e.metaKey) && zoomModalMode !== 'text') {
                  e.preventDefault();
                  const delta = e.deltaY < 0 ? 0.15 : -0.15;
                  setZoomScale((prev) => clampZoomScale(prev + delta));
                }
              }}
              className="flex-1 overflow-auto p-4 flex items-center justify-center bg-slate-900/5 dark:bg-black/30"
            >
              {zoomModalMode === 'text' ? (
                <div className={`w-full max-w-3xl p-5 rounded-2xl border shadow-lg space-y-3 ${
                  isLight ? 'bg-white border-slate-200 text-slate-800' : 'bg-zinc-800 border-white/10 text-zinc-100'
                }`}>
                  <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-white/10">
                    <span className="text-xs font-bold flex items-center gap-1.5">
                      <FileText className="h-3.5 w-3.5 text-sky-500" />
                      📑 纯译文排版通读 (共 {zoomModalItem.result?.blocks.length || 0} 行 · 点击单句直接复制)
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const full = (zoomModalItem.result?.blocks || []).map((b) => b.translated).join('\n\n');
                        if (full) {
                          navigator.clipboard.writeText(full);
                          setZoomModalCopied(true);
                          setTimeout(() => setZoomModalCopied(false), 1500);
                        }
                      }}
                      className="text-[11px] text-sky-500 hover:text-sky-600 font-medium cursor-pointer"
                    >
                      {zoomModalCopied ? '已复制全部' : '一键复制全文'}
                    </button>
                  </div>
                  <div className="space-y-2.5 max-h-[60vh] overflow-y-auto pr-1">
                    {(zoomModalItem.result?.blocks || []).map((b, bi) => (
                      <div
                        key={bi}
                        onClick={() => {
                          if (b.translated) {
                            navigator.clipboard.writeText(b.translated);
                            setCopiedBlockIndex(`${zoomModalItem.id}-${bi}`);
                            setTimeout(() => setCopiedBlockIndex(null), 1500);
                          }
                        }}
                        className={`p-2.5 rounded-xl border transition cursor-pointer ${
                          isLight
                            ? 'bg-slate-50/80 hover:bg-sky-50/60 border-slate-200 hover:border-sky-300'
                            : 'bg-white/[0.03] hover:bg-sky-500/10 border-white/5 hover:border-sky-500/30'
                        }`}
                        title="点击复制单段译文"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-xs font-medium leading-relaxed select-text">
                            {b.translated || b.original}
                          </p>
                          {copiedBlockIndex === `${zoomModalItem.id}-${bi}` ? (
                            <span className="text-[10px] text-emerald-500 font-bold shrink-0">已复制</span>
                          ) : (
                            <Copy className="h-3 w-3 text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 shrink-0 mt-0.5" />
                          )}
                        </div>
                        <p className="text-[10.5px] text-slate-400 dark:text-zinc-500 mt-1 pt-1 border-t border-slate-200/50 dark:border-white/5 select-text font-mono">
                          原文: {b.original}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div
                  data-testid="zoom-modal-stage"
                  className="relative w-full max-w-4xl mx-auto rounded-xl overflow-hidden shadow-md transition-transform duration-150"
                  style={{ transform: `scale(${zoomScale})`, transformOrigin: 'center top' }}
                >
                  <ImageTranslateCardViewer
                    item={zoomModalItem}
                    viewMode={zoomHoldOriginal ? 'original' : zoomModalMode}
                    isLight={isLight}
                    copiedBlockIndex={copiedBlockIndex}
                    onCopyBlock={(key, text) => {
                      navigator.clipboard.writeText(text);
                      setCopiedBlockIndex(key);
                      setTimeout(() => setCopiedBlockIndex((k) => (k === key ? null : k)), 1500);
                    }}
                    hoveredBlockKey={hoveredBlockKey}
                    onHoverBlock={setHoveredBlockKey}
                    isModal={true}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
