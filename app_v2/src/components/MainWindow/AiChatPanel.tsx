import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Bot,
  Send,
  Trash2,
  Copy,
  Check,
  Languages,
  Sparkles,
  BookOpen,
  Code,
  FileText,
  AlertCircle,
  X,
  SquarePen,
  ChevronDown,
  BrainCircuit,
  RotateCcw,
  History,
  Download,
  Pencil,
  Square,
  ArrowDown,
  Minimize2,
  Maximize2,
  ChevronsUp,
  ChevronsDown,
  Plus,
  Search,
  Pin,
  Volume2,
  ArrowUpRight,
  Wand2,
  Paperclip,
  Scale,
  Trophy,
  Clock,
} from 'lucide-react';
import { useSettingsStore } from '../../stores/useSettingsStore';
import { useAppTheme } from '../../hooks/useAppTheme';
import { useSlidingIndicator } from '../../hooks/useSlidingIndicator';
import { GlassSelect } from '../Common/GlassSelect';
import { SlidingHighlight } from '../Common/SlidingHighlight';
import { CascadingModelSelect } from './CascadingModelSelect';
import { resolveVendor, resolveModelLabel } from '../../services/defaultSettings';
import type { ChatMessage, LlmConfig } from '../../services/types';
import { cmdChatLlmStream, cmdCancelChatStream } from '../../services/tauri';
import { speakText } from '../../services/tts';

interface AiChatPanelProps {
  initialPrompt?: string;
  onOpenSettings?: () => void;
}

const AI_TRANSLATE_LANGUAGES = [
  { code: 'auto', name: '🌐 中英双向互译 (自动识别)', shortName: '中英互译' },
  { code: 'zh-CN', name: '🇨🇳 简体中文 (Chinese)', shortName: '简体中文' },
  { code: 'zh-TW', name: '🇭🇰 繁体中文 (Traditional)', shortName: '繁体中文' },
  { code: 'en', name: '🇺🇸 英语 (English)', shortName: '英语' },
  { code: 'ja', name: '🇯🇵 日语 (日本語)', shortName: '日语' },
  { code: 'ko', name: '🇰🇷 韩语 (한국어)', shortName: '韩语' },
  { code: 'fr', name: '🇫🇷 法语 (Français)', shortName: '法语' },
  { code: 'de', name: '🇩🇪 德语 (Deutsch)', shortName: '德语' },
  { code: 'es', name: '🇪🇸 西班牙语 (Español)', shortName: '西班牙语' },
  { code: 'ru', name: '🇷🇺 俄语 (Русский)', shortName: '俄语' },
  { code: 'it', name: '🇮🇹 意大利语 (Italiano)', shortName: '意大利语' },
  { code: 'pt', name: '🇵🇹 葡萄牙语 (Português)', shortName: '葡萄牙语' },
  { code: 'nl', name: '🇳🇱 荷兰语 (Nederlands)', shortName: '荷兰语' },
  { code: 'pl', name: '🇵🇱 波兰语 (Polski)', shortName: '波兰语' },
  { code: 'ar', name: '🇸🇦 阿拉伯语 (العربية)', shortName: '阿拉伯语' },
  { code: 'th', name: '🇹🇭 泰语 (ไทย)', shortName: '泰语' },
  { code: 'vi', name: '🇻🇳 越南语 (Tiếng Việt)', shortName: '越南语' },
  { code: 'id', name: '🇮🇩 印尼语 (Bahasa Indonesia)', shortName: '印尼语' },
  { code: 'tr', name: '🇹🇷 土耳其语 (Türkçe)', shortName: '土耳其语' },
  { code: 'hi', name: '🇮🇳 印地语 (हिन्दी)', shortName: '印地语' },
  { code: 'uk', name: '🇺🇦 乌克兰语 (Українська)', shortName: '乌克兰语' },
  { code: 'sv', name: '🇸🇪 瑞典语 (Svenska)', shortName: '瑞典语' },
  { code: 'cs', name: '🇨🇿 捷克语 (Čeština)', shortName: '捷克语' },
  { code: 'el', name: '🇬🇷 希腊语 (Ελληνικά)', shortName: '希腊语' },
  { code: 'he', name: '🇮🇱 希伯来语 (עברית)', shortName: '希伯来语' },
  { code: 'da', name: '🇩🇰 丹麦语 (Dansk)', shortName: '丹麦语' },
  { code: 'fi', name: '🇫🇮 芬兰语 (Suomi)', shortName: '芬兰语' },
  { code: 'no', name: '🇳🇴 挪威语 (Norsk)', shortName: '挪威语' },
  { code: 'hu', name: '🇭🇺 匈牙利语 (Magyar)', shortName: '匈牙利语' },
  { code: 'ro', name: '🇷🇴 罗马尼亚语 (Română)', shortName: '罗马尼亚语' },
] as const;

const PROMPT_PRESETS = [
  {
    id: 'ai_translate',
    label: 'AI 智能翻译',
    promptPrefix: '请作为资深专业翻译专家，将以下内容准确、地道地进行双向翻译（中文译为英文，英文或其它语言译为中文），保留专业术语、代码与格式，直接输出翻译结果：\n',
    icon: Languages,
  },
  {
    id: 'polish',
    label: '学术润色',
    promptPrefix: '请将以下文本润色为符合专业学术规范的表达，保留原本专业术语：\n',
    icon: Sparkles,
  },
  {
    id: 'cg_dict',
    label: 'CG 术语详解',
    promptPrefix: '请以 3D/CG 资深专家的视角，详细解释以下 3D/CG 节点或材质属性：\n',
    icon: BookOpen,
  },
  {
    id: 'code_comment',
    label: '代码注释翻译',
    promptPrefix: '请将以下代码中的英文注释与变量命名翻译为准确地道的中文：\n',
    icon: Code,
  },
  {
    id: 'rewrite',
    label: '多语境重写',
    promptPrefix: '请对以下句子提供 3 种不同风格（正式、日常口语、精简专业）的翻译重写：\n',
    icon: FileText,
  },
] as const;

/* ── 会话持久化与排版设置（localStorage） ──────────────────────────────── */

interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
  messages: ChatMessage[];
}

interface CustomPromptPreset {
  id: string;
  label: string;
  promptPrefix: string;
}

interface ChatAttachment {
  id: string;
  name: string;
  ext: string;
  content: string;
  originalLength: number;
  truncated: boolean;
}

interface ArenaCandidate {
  configKey: string;
  modelLabel: string;
  vendorLabel: string;
  content: string;
  reasoning: string;
  elapsedMs: number | null;
  streaming: boolean;
  error?: string;
}

interface ArenaBattle {
  id: string;
  sessionId: string;
  userMsgId: string;
  startedAt: number;
  a: ArenaCandidate;
  b: ArenaCandidate;
}

const ATTACHMENT_ALLOWED_EXTS = [
  '.txt',
  '.md',
  '.srt',
  '.vtt',
  '.json',
  '.csv',
  '.py',
  '.ts',
  '.rs',
  '.hlsl',
] as const;

const ATTACHMENT_ACCEPT_ATTR = ATTACHMENT_ALLOWED_EXTS.join(',');
const MAX_ATTACHMENT_CHARS = 24000;

const FOLLOWUP_CHIPS = [
  {
    id: 'refine',
    label: '✨ 更地道精炼',
    prompt: '请将上面的回复润色得更地道、更精炼自然，保留核心专业含义与关键细节。',
  },
  {
    id: 'bilingual_table',
    label: '📊 整理为双语对照表',
    prompt: '请将上面的核心内容整理为清晰的中英双语对照 Markdown 表格。',
  },
  {
    id: 'terms',
    label: '📖 提取核心专业术语',
    prompt: '请提取上面内容中的核心专业术语，列出英文原词、精准中文译名及简明释义。',
  },
] as const;

function getFileExtension(filename: string): string {
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx < 0) return '';
  return filename.slice(dotIdx).toLowerCase();
}

function isAllowedAttachment(filename: string): boolean {
  const ext = getFileExtension(filename);
  return (ATTACHMENT_ALLOWED_EXTS as readonly string[]).includes(ext);
}

async function readFileAsTextSafe(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return await file.text();
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

function formatElapsedMs(ms: number | null): string {
  if (ms === null) return '生成中...';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function splitThinkTags(replyText: string): { content: string; reasoning?: string } {
  if (replyText.includes('<think>') && replyText.includes('</think>')) {
    const parts = replyText.split('</think>');
    return {
      reasoning: parts[0].replace('<think>', '').trim(),
      content: parts.slice(1).join('</think>').trim(),
    };
  }
  return { content: replyText };
}

function formatAttachmentChars(len: number): string {
  if (len >= 1000) return `${(len / 1000).toFixed(1)}k 字`;
  return `${len} 字`;
}

const SESSIONS_KEY = 'maobu_chat_sessions_v1';
const MAX_RECENT_SESSIONS = 30;
const CHAT_FONT_SIZE_KEY = 'maobu_chat_fontsize_v1';
const CHAT_DENSITY_KEY = 'maobu_chat_density_v1';
const CHAT_SHOW_PRESETS_KEY = 'maobu_chat_show_presets_v1';
const PENDING_AI_CONTEXT_KEY = 'catwalk_pending_ai_context';
const CUSTOM_PROMPTS_KEY = 'catwalk_custom_ai_prompts_v1';

interface PendingTranslatorContext {
  source: string;
  translation?: string;
}

function parsePendingTranslatorContext(raw: unknown): PendingTranslatorContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const source = typeof obj.source === 'string' ? obj.source.trim() : '';
  const translation = typeof obj.translation === 'string' ? obj.translation.trim() : '';
  if (!source && !translation) return null;
  return {
    source,
    translation: translation || undefined,
  };
}

function buildTranslatorFollowUpPrompt(ctx: PendingTranslatorContext): string {
  if (ctx.source && ctx.translation) {
    return `请深入解析以下翻译的用词细节、语境差异，并给出更地道的替代译法：\n原文：${ctx.source}\n译文：${ctx.translation}`;
  }
  return `请深入解析以下文本的语义、重点词汇与地道表达：\n${ctx.source || ctx.translation || ''}`;
}

function sortSessions(list: ChatSession[]): ChatSession[] {
  return [...list].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

function retainRecentSessions(list: ChatSession[]): ChatSession[] {
  const sorted = sortSessions(list);
  const firstRecent = sorted.findIndex((session) => !session.pinned);
  return firstRecent === -1 ? sorted : sorted.slice(0, firstRecent + MAX_RECENT_SESSIONS);
}

function loadSessions(): ChatSession[] {
  try {
    const raw = localStorage.getItem(SESSIONS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return sortSessions(arr);
  } catch {
    return [];
  }
}

function persistSessions(sessions: ChatSession[]) {
  try {
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(sortSessions(sessions)));
  } catch {
    /* 存储满/隐私模式时静默降级为内存会话 */
  }
}

function loadCustomPresets(): CustomPromptPreset[] {
  try {
    const raw = localStorage.getItem(CUSTOM_PROMPTS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (item): item is CustomPromptPreset =>
        !!item &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        typeof item.label === 'string' &&
        item.label.trim().length > 0 &&
        typeof item.promptPrefix === 'string' &&
        item.promptPrefix.trim().length > 0
    );
  } catch {
    return [];
  }
}

function persistCustomPresets(presets: CustomPromptPreset[]) {
  try {
    localStorage.setItem(CUSTOM_PROMPTS_KEY, JSON.stringify(presets));
  } catch {
    /* 静默降级 */
  }
}

function nowTime(): string {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function sessionDisplayTime(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

type ContentSegment =
  | { type: 'text'; content: string }
  | { type: 'code'; lang: string; content: string };

function splitCodeFences(text: string): ContentSegment[] {
  const segments: ContentSegment[] = [];
  const fenceRegex = /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)(?:```|$)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', content: text.slice(lastIndex, match.index) });
    }
    const rawCode = match[2].replace(/\r?\n$/, '');
    segments.push({
      type: 'code',
      lang: match[1] || 'code',
      content: rawCode,
    });
    lastIndex = match.index + match[0].length;
    if (!match[0].endsWith('```')) break;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', content: text.slice(lastIndex) });
  }
  return segments.length > 0 ? segments : [{ type: 'text', content: text }];
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderHighlightedText(text: string, highlightQuery?: string): React.ReactNode {
  const q = highlightQuery?.trim();
  if (!q || !text) return text;
  const regex = new RegExp(`(${escapeRegExp(q)})`, 'gi');
  const parts = text.split(regex);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark
        key={idx}
        data-testid="aichat-search-highlight"
        className="rounded px-0.5 bg-amber-300/80 text-slate-950 font-medium"
      >
        {part}
      </mark>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

function renderInlineTokens(
  text: string,
  isLight: boolean,
  highlightQuery?: string
): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, pIdx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return (
        <span
          key={pIdx}
          className="font-bold px-1.5 py-0.5 rounded font-mono mx-0.5 text-[0.92em] border"
          style={{
            color: 'var(--accent-text)',
            background: 'var(--accent-soft)',
            borderColor: 'var(--accent-border)',
          }}
        >
          {renderHighlightedText(part.slice(2, -2), highlightQuery)}
        </span>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 3) {
      return (
        <code
          key={pIdx}
          className={`font-mono px-1.5 py-0.5 rounded mx-0.5 text-[0.88em] border ${
            isLight
              ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-border)]'
              : 'bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-border)]'
          }`}
        >
          {renderHighlightedText(part.slice(1, -1), highlightQuery)}
        </code>
      );
    }
    return <React.Fragment key={pIdx}>{renderHighlightedText(part, highlightQuery)}</React.Fragment>;
  });
}

type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; content: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'hr' }
  | { type: 'ol'; start: number; items: Array<{ num: number; content: string }> }
  | { type: 'ul'; items: string[] }
  | {
      type: 'table';
      headers: string[];
      alignments: Array<'left' | 'center' | 'right'>;
      rows: string[][];
      rawMarkdown: string;
    }
  | { type: 'blank' }
  | { type: 'line'; content: string };

function parseTableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !/^:?-{2,}:?$/.test(trimmed)) return false;
  const cells = parseTableCells(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'> {
  return parseTableCells(line).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      blocks.push({ type: 'blank' });
      i++;
      continue;
    }

    // GFM Markdown Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = parseTableCells(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      const rawLines = [line, lines[i + 1]];
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length) {
        const rowLine = lines[j];
        if (rowLine.trim() === '' || !rowLine.includes('|') || isTableSeparatorLine(rowLine)) {
          break;
        }
        rawLines.push(rowLine);
        rows.push(parseTableCells(rowLine));
        j++;
      }
      blocks.push({
        type: 'table',
        headers,
        alignments,
        rows,
        rawMarkdown: rawLines.join('\n'),
      });
      i = j;
      continue;
    }

    // Horizontal Rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // Heading (# / ## / ### / ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length as 1 | 2 | 3 | 4,
        content: headingMatch[2].trim(),
      });
      i++;
      continue;
    }

    // Blockquote (> ...)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Ordered List (1. ...)
    const olMatch = /^(\d+)\.\s+(.*)$/.exec(trimmed);
    if (olMatch) {
      const items: Array<{ num: number; content: string }> = [];
      const start = parseInt(olMatch[1], 10) || 1;
      while (i < lines.length) {
        const m = /^(\d+)\.\s+(.*)$/.exec(lines[i].trim());
        if (!m) break;
        items.push({ num: parseInt(m[1], 10) || items.length + 1, content: m[2] });
        i++;
      }
      blocks.push({ type: 'ol', start, items });
      continue;
    }

    // Unordered List (- / * / +)
    const ulMatch = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (ulMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^[-*+]\s+(.*)$/.exec(lines[i].trim());
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    blocks.push({ type: 'line', content: line });
    i++;
  }

  return blocks;
}

function TableBlockCard({
  headers,
  alignments,
  rows,
  rawMarkdown,
  isLight,
  highlightQuery,
}: {
  headers: string[];
  alignments: Array<'left' | 'center' | 'right'>;
  rows: string[][];
  rawMarkdown: string;
  isLight: boolean;
  highlightQuery?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopyTable = () => {
    navigator.clipboard?.writeText?.(rawMarkdown)?.catch?.(() => {});
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  const alignClass = (idx: number) => {
    const a = alignments[idx] || 'left';
    if (a === 'center') return 'text-center';
    if (a === 'right') return 'text-right';
    return 'text-left';
  };

  return (
    <div
      data-testid="chat-md-table"
      className={`my-2 overflow-x-auto scrollbar-thin rounded-xl border backdrop-blur-md shadow-xs ${
        isLight
          ? 'bg-white/75 border-slate-200/80 text-slate-800'
          : 'bg-white/[0.04] border-white/12 text-slate-100'
      }`}
    >
      <div
        className={`flex items-center justify-between px-3 py-1.5 text-[10.5px] border-b select-none ${
          isLight
            ? 'bg-slate-900/[0.03] border-slate-200/70 text-slate-500'
            : 'bg-white/[0.05] border-white/10 text-slate-300'
        }`}
      >
        <span className="font-semibold tracking-wide">表格 ({rows.length} 行)</span>
        <button
          type="button"
          onClick={handleCopyTable}
          data-testid="chat-md-table-copy"
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md transition cursor-pointer ${
            isLight ? 'hover:bg-slate-200/70 text-slate-700' : 'hover:bg-white/10 text-slate-200'
          }`}
          title="复制表格"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-500" />
              <span className="text-emerald-500 font-semibold">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制表格</span>
            </>
          )}
        </button>
      </div>
      <table className="w-full border-collapse text-[0.9em]">
        <thead>
          <tr
            className={
              isLight
                ? 'bg-slate-900/[0.035] border-b border-slate-200/80'
                : 'bg-white/[0.06] border-b border-white/10'
            }
          >
            {headers.map((cell, cIdx) => (
              <th
                key={cIdx}
                className={`px-3 py-1.5 font-semibold whitespace-nowrap ${alignClass(cIdx)}`}
              >
                {renderInlineTokens(cell, isLight, highlightQuery)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rIdx) => (
            <tr
              key={rIdx}
              className={`border-b last:border-b-0 transition-colors ${
                isLight
                  ? `border-slate-200/60 ${rIdx % 2 === 1 ? 'bg-slate-900/[0.02]' : ''}`
                  : `border-white/[0.07] ${rIdx % 2 === 1 ? 'bg-white/[0.025]' : ''}`
              }`}
            >
              {headers.map((_, cIdx) => (
                <td key={cIdx} className={`px-3 py-1.5 align-top ${alignClass(cIdx)}`}>
                  {renderInlineTokens(row[cIdx] ?? '', isLight, highlightQuery)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CodeBlockCard({
  lang,
  code,
  isLight,
}: {
  lang: string;
  code: string;
  isLight: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopyCode = () => {
    navigator.clipboard?.writeText?.(code)?.catch?.(() => {});
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      className={`my-2 rounded-xl overflow-hidden font-mono text-[12px] border shadow-xs ${
        isLight ? 'bg-[#1e293b] text-slate-100 border-slate-700/60' : 'bg-[#0b1220] text-slate-100 border-white/10'
      }`}
    >
      <div className="flex items-center justify-between px-3 py-1.5 bg-white/[0.06] border-b border-white/[0.08] text-[10.5px] text-slate-300 select-none">
        <span className="uppercase tracking-wider font-semibold">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopyCode}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md hover:bg-white/10 transition cursor-pointer text-slate-200"
          title="复制代码片段"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              <span className="text-emerald-300 font-semibold">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制代码</span>
            </>
          )}
        </button>
      </div>
      <pre className="m-0 p-3 overflow-x-auto scrollbar-thin leading-relaxed select-text">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * 富 Markdown 排版引擎（支持围栏代码块、GFM 表格、标题、有序/无序列表、毛玻璃引用块、分割线、行内代码与搜索高亮）。
 * React.memo：流式输出期间 delta 只重渲染正在生成的消息，
 * 其余已完成消息 props 不变直接跳过。
 */
const FormattedContent = React.memo(function FormattedContent({
  text,
  isLight,
  streaming,
  fontSize = 'medium',
  isCompact = false,
  highlightQuery,
}: {
  text: string;
  isLight: boolean;
  streaming: boolean;
  fontSize?: 'small' | 'medium' | 'large';
  isCompact?: boolean;
  highlightQuery?: string;
}) {
  const segments = splitCodeFences(text);
  const sizeClass =
    fontSize === 'small'
      ? 'text-[12px] leading-snug'
      : fontSize === 'large'
      ? 'text-[17.5px] leading-relaxed'
      : 'text-[14.5px] leading-normal';

  const spacingClass = isCompact ? 'space-y-1' : 'space-y-1.5';

  const nodes = (
    <div className={`${spacingClass} select-text ${sizeClass}`}>
      {segments.map((seg, sIdx) => {
        if (seg.type === 'code') {
          return <CodeBlockCard key={`code-${sIdx}`} lang={seg.lang} code={seg.content} isLight={isLight} />;
        }

        const blocks = parseMarkdownBlocks(seg.content);
        return (
          <React.Fragment key={`txt-${sIdx}`}>
            {blocks.map((block, bIdx) => {
              if (block.type === 'table') {
                return (
                  <TableBlockCard
                    key={bIdx}
                    headers={block.headers}
                    alignments={block.alignments}
                    rows={block.rows}
                    rawMarkdown={block.rawMarkdown}
                    isLight={isLight}
                    highlightQuery={highlightQuery}
                  />
                );
              }

              if (block.type === 'hr') {
                return (
                  <hr
                    key={bIdx}
                    className="my-2.5 border-0 h-px"
                    style={{ background: 'var(--g-hairline)' }}
                  />
                );
              }

              if (block.type === 'heading') {
                const contentNodes = renderInlineTokens(block.content, isLight, highlightQuery);
                if (block.level === 1) {
                  return (
                    <h1
                      key={bIdx}
                      className="text-[1.28em] font-bold tracking-tight pt-1.5 pb-1 border-b border-[var(--g-hairline)]"
                    >
                      {contentNodes}
                    </h1>
                  );
                }
                if (block.level === 2) {
                  return (
                    <h2
                      key={bIdx}
                      className="text-[1.16em] font-bold tracking-tight pt-1 pb-0.5"
                    >
                      {contentNodes}
                    </h2>
                  );
                }
                if (block.level === 3) {
                  return (
                    <h3
                      key={bIdx}
                      className="text-[1.06em] font-semibold tracking-tight pt-0.5"
                      style={{ color: 'var(--accent-text)' }}
                    >
                      {contentNodes}
                    </h3>
                  );
                }
                return (
                  <h4 key={bIdx} className="text-[1em] font-semibold pt-0.5">
                    {contentNodes}
                  </h4>
                );
              }

              if (block.type === 'blockquote') {
                return (
                  <blockquote
                    key={bIdx}
                    className={`my-1.5 rounded-r-xl border-l-[3px] px-3 py-1.5 backdrop-blur-xs space-y-0.5 ${
                      isLight ? 'text-slate-700' : 'text-slate-200'
                    }`}
                    style={{
                      borderLeftColor: 'var(--accent)',
                      background: 'var(--accent-soft)',
                    }}
                  >
                    {block.lines.map((qLine, qIdx) => (
                      <div key={qIdx}>{renderInlineTokens(qLine, isLight, highlightQuery)}</div>
                    ))}
                  </blockquote>
                );
              }

              if (block.type === 'ol') {
                return (
                  <ol
                    key={bIdx}
                    start={block.start}
                    className={`list-none pl-1 ${isCompact ? 'space-y-0.5 my-0.5' : 'space-y-1 my-1'}`}
                  >
                    {block.items.map((item, itemIdx) => (
                      <li key={itemIdx} className="flex items-start space-x-2">
                        <span
                          className="shrink-0 font-mono font-semibold text-[0.88em] mt-0.5 min-w-[1.25rem]"
                          style={{ color: 'var(--accent-text)' }}
                        >
                          {item.num}.
                        </span>
                        <span className="flex-1">
                          {renderInlineTokens(item.content, isLight, highlightQuery)}
                        </span>
                      </li>
                    ))}
                  </ol>
                );
              }

              if (block.type === 'ul') {
                return (
                  <ul
                    key={bIdx}
                    className={`list-none pl-1 ${isCompact ? 'space-y-0.5 my-0.5' : 'space-y-1 my-1'}`}
                  >
                    {block.items.map((item, itemIdx) => (
                      <li key={itemIdx} className={`flex items-start ${isCompact ? 'space-x-1.5' : 'space-x-2'}`}>
                        <span className="shrink-0 mt-0.5 text-[0.85em]" style={{ color: 'var(--accent-text)' }}>
                          •
                        </span>
                        <span className="flex-1">
                          {renderInlineTokens(item, isLight, highlightQuery)}
                        </span>
                      </li>
                    ))}
                  </ul>
                );
              }

              if (block.type === 'blank') {
                return <div key={bIdx} className={isCompact ? 'h-1.5' : 'h-2'} />;
              }

              return (
                <div
                  key={bIdx}
                  className={
                    fontSize === 'small'
                      ? 'min-h-[1.15rem]'
                      : fontSize === 'large'
                      ? 'min-h-[1.65rem]'
                      : 'min-h-[1.35rem]'
                  }
                >
                  {renderInlineTokens(block.content, isLight, highlightQuery)}
                </div>
              );
            })}
          </React.Fragment>
        );
      })}
    </div>
  );
  return streaming ? <span className="stream-caret">{nodes}</span> : nodes;
});

export const AiChatPanel: React.FC<AiChatPanelProps> = ({ initialPrompt = '', onOpenSettings }) => {
  const { settings, setLlmConfig } = useSettingsStore();
  const { isLight } = useAppTheme();

  const isModelEnabled = (cfg: LlmConfig | null | undefined): boolean =>
    !!cfg && cfg.enabled !== false;

  const isModelConfigured = (cfg: LlmConfig | null | undefined): boolean =>
    !!cfg &&
    cfg.enabled !== false &&
    (!!cfg.apiKey?.trim() || cfg.endpoint?.includes('localhost') || cfg.endpoint?.includes('127.0.0.1'));

  const enabledLlmConfigs = React.useMemo(() => {
    return (settings.llmConfigs || []).filter(isModelEnabled);
  }, [settings.llmConfigs]);

  const configuredLlmConfigs = React.useMemo(() => {
    return enabledLlmConfigs.filter(isModelConfigured);
  }, [enabledLlmConfigs]);

  // 所有可用大模型配置（严格仅展示已启用的模型，未启动/停用的厂商与模型绝不出现于聊天界面）
  const allAvailableConfigs = React.useMemo(() => {
    if (configuredLlmConfigs.length > 0) return configuredLlmConfigs;
    if (enabledLlmConfigs.length > 0) return enabledLlmConfigs;
    if (settings.llmConfig && isModelEnabled(settings.llmConfig)) return [settings.llmConfig];
    return [];
  }, [configuredLlmConfigs, enabledLlmConfigs, settings.llmConfig]);

  // 当前有效激活的大模型：必须在可用配置列表中；若当前 settings.llmConfig 已停用或无效，平滑回退到可用列表首项
  const llm = React.useMemo(() => {
    if (allAvailableConfigs.length === 0) return null;
    const cur = settings.llmConfig;
    if (cur && isModelEnabled(cur)) {
      const match = allAvailableConfigs.find(
        (c) => (c.id && c.id === cur.id) || (c.model === cur.model && c.endpoint === cur.endpoint)
      );
      if (match) return match;
    }
    return allAvailableConfigs[0] || null;
  }, [allAvailableConfigs, settings.llmConfig]);

  // 当全局激活的 llmConfig 已被停用且存在其他可用模型时，自动平滑同步更新 store，避免残留已停用模型
  useEffect(() => {
    if (
      llm &&
      settings.llmConfig &&
      (settings.llmConfig.enabled === false ||
        (settings.llmConfig.id && settings.llmConfig.id !== llm.id && !allAvailableConfigs.some((c) => c.id === settings.llmConfig?.id)))
    ) {
      setLlmConfig(llm);
    }
  }, [llm, settings.llmConfig, allAvailableConfigs, setLlmConfig]);

  // 按真实 AI 厂商（Vendor）对大模型进行聚类分组（消除 Custom，按厂商分类）
  const vendorGroups = React.useMemo(() => {
    const map = new Map<string, LlmConfig[]>();
    for (const cfg of allAvailableConfigs) {
      const v = resolveVendor(cfg);
      const existing = map.get(v) || [];
      if (!existing.some((item) => (item.id && item.id === cfg.id) || (item.model === cfg.model && item.endpoint === cfg.endpoint))) {
        existing.push(cfg);
      }
      map.set(v, existing);
    }
    return Array.from(map.entries()).map(([vendor, models]) => ({
      vendor,
      models,
    }));
  }, [allAvailableConfigs]);

  // 当前选中的厂商
  const activeVendor = React.useMemo(() => {
    if (!llm) return vendorGroups[0]?.vendor || '未配置厂商';
    const currentVendor = resolveVendor(llm);
    const matched = vendorGroups.some((g) => g.vendor === currentVendor);
    return matched ? currentVendor : (vendorGroups[0]?.vendor || currentVendor);
  }, [llm, vendorGroups]);

  // 当前厂商旗下的具体模型列表
  const modelsInActiveVendor = React.useMemo(() => {
    const group = vendorGroups.find((g) => g.vendor === activeVendor);
    if (group && group.models.length > 0) return group.models;
    return llm ? [llm] : [];
  }, [vendorGroups, activeVendor, llm]);

  // 配置唯一标识 Key 计算
  const getConfigKey = useCallback((cfg: Partial<LlmConfig>) => {
    return cfg.id || `${cfg.provider}-${cfg.model}`;
  }, []);

  // 当前厂商下选中的模型 Key
  const activeModelKey = React.useMemo(() => {
    if (!llm) return '';
    const currentKey = getConfigKey(llm);
    const matched = modelsInActiveVendor.find(
      (c) => getConfigKey(c) === currentKey || c.model === llm.model
    );
    return matched ? getConfigKey(matched) : (modelsInActiveVendor[0] ? getConfigKey(modelsInActiveVendor[0]) : '');
  }, [llm, modelsInActiveVendor, getConfigKey]);

  // 切换厂商联动处理：自动切换到所选厂商旗下的首选模型
  const handleVendorChange = useCallback((newVendor: string) => {
    const group = vendorGroups.find((g) => g.vendor === newVendor);
    if (!group || group.models.length === 0) return;
    const sameModel = group.models.find(
      (c) => (llm && getConfigKey(c) === getConfigKey(llm)) || (llm && c.model === llm.model)
    );
    const target = sameModel || group.models[0];
    setLlmConfig(target);
    setErrorMsg(null);
  }, [vendorGroups, llm, getConfigKey, setLlmConfig]);

  // 切换模型处理（兼容当前厂商分类下切换与快速全量切换）
  const handleModelChange = useCallback((targetKey: string) => {
    const target = allAvailableConfigs.find(
      (c) => getConfigKey(c) === targetKey || c.id === targetKey || c.model === targetKey
    );
    if (target) {
      setLlmConfig(target);
      setErrorMsg(null);
    }
  }, [allAvailableConfigs, getConfigKey, setLlmConfig]);

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [input, setInput] = useState(initialPrompt);
  const [activePresetLabel, setActivePresetLabel] = useState<string | null>(null);
  const [translateTargetLang, setTranslateTargetLang] = useState<string>('auto');
  const [loading, setLoading] = useState(false);
  const [streamingId, setStreamingId] = useState<string | null>(null);
  const [regeneration, setRegeneration] = useState<{ sessionId: string; reply: ChatMessage } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [chatError, setErrorMsg] = useState<{ sessionId: string; text: string } | null>(null);
  const errorMsg = chatError?.sessionId === activeSessionId ? chatError.text : null;
  const [waitingSeconds, setWaitingSeconds] = useState(0);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionTitle, setEditingSessionTitle] = useState('');
  const [enableContext, setEnableContext] = useState(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [exportedToast, setExportedToast] = useState(false);
  const [translatorContext, setTranslatorContext] = useState<PendingTranslatorContext | null>(null);

  // 对话内搜索与历史会话搜索状态（默认闭合，保证初始渲染仅存在唯一 textbox）
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [messageSearchQuery, setMessageSearchQuery] = useState('');
  const [sessionSearchQuery, setSessionSearchQuery] = useState('');

  // ⚖️ 双模型同屏竞技对比模式状态
  const [arenaEnabled, setArenaEnabled] = useState(false);
  const [arenaModelBKey, setArenaModelBKey] = useState<string>('');
  const [arenaBattle, setArenaBattle] = useState<ArenaBattle | null>(null);

  const canUseArena = allAvailableConfigs.length >= 2;
  const activeConfigKeyA = llm ? getConfigKey(llm) : '';

  const arenaModelB = React.useMemo(() => {
    if (!canUseArena) return null;
    if (arenaModelBKey) {
      const explicit = allAvailableConfigs.find((c) => getConfigKey(c) === arenaModelBKey);
      if (explicit && getConfigKey(explicit) !== activeConfigKeyA) {
        return explicit;
      }
    }
    const different = allAvailableConfigs.find((c) => getConfigKey(c) !== activeConfigKeyA);
    return different || allAvailableConfigs[1] || null;
  }, [canUseArena, allAvailableConfigs, arenaModelBKey, activeConfigKeyA]);

  useEffect(() => {
    if (!canUseArena && arenaEnabled) {
      setArenaEnabled(false);
    }
  }, [canUseArena, arenaEnabled]);

  useEffect(() => {
    if (arenaModelB) {
      const keyB = getConfigKey(arenaModelB);
      if (keyB !== arenaModelBKey) {
        setArenaModelBKey(keyB);
      }
    }
  }, [arenaModelB, arenaModelBKey, getConfigKey]);

  // 📎 文档/代码附件投喂状态
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);
  const msgSeqRef = useRef(0);

  // 自定义 AI 角色指令预设与 / 斜杠命令菜单状态
  const [customPresets, setCustomPresets] = useState<CustomPromptPreset[]>(() => loadCustomPresets());
  const [isCustomPresetFormOpen, setIsCustomPresetFormOpen] = useState(false);
  const [customPresetName, setCustomPresetName] = useState('');
  const [customPresetPrompt, setCustomPresetPrompt] = useState('');
  const [customPresetError, setCustomPresetError] = useState('');
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);

  const allPresets = React.useMemo(() => {
    return [
      ...PROMPT_PRESETS.map((p) => ({ ...p, isCustom: false as const })),
      ...customPresets.map((p) => ({
        id: p.id,
        label: p.label,
        promptPrefix: p.promptPrefix,
        icon: Wand2,
        isCustom: true as const,
      })),
    ];
  }, [customPresets]);

  const isSlashMenuOpen = input.startsWith('/') && !input.includes('\n') && !slashMenuDismissed;
  const slashQuery = isSlashMenuOpen ? input.slice(1).trim().toLowerCase() : '';
  const slashFilteredPresets = React.useMemo(() => {
    if (!isSlashMenuOpen) return [];
    if (!slashQuery) return allPresets;
    return allPresets.filter(
      (p) =>
        p.label.toLowerCase().includes(slashQuery) ||
        p.id.toLowerCase().includes(slashQuery) ||
        p.promptPrefix.toLowerCase().includes(slashQuery)
    );
  }, [isSlashMenuOpen, slashQuery, allPresets]);

  useEffect(() => {
    setSlashSelectedIndex(0);
  }, [slashQuery, isSlashMenuOpen]);

  // 聊天文字字号（小 12px / 中 14.5px / 大 17.5px）与紧凑排版状态
  const [chatFontSize, setChatFontSize] = useState<'small' | 'medium' | 'large'>(() => {
    try {
      const saved = localStorage.getItem(CHAT_FONT_SIZE_KEY);
      if (saved === 'small' || saved === 'medium' || saved === 'large') return saved;
    } catch {}
    return 'medium';
  });

  const [chatDensity, setChatDensity] = useState<'compact' | 'normal'>(() => {
    try {
      const saved = localStorage.getItem(CHAT_DENSITY_KEY);
      if (saved === 'compact' || saved === 'normal') return saved;
    } catch {}
    return 'normal';
  });

  const [showPresets, setShowPresets] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(CHAT_SHOW_PRESETS_KEY);
      if (saved !== null) return saved === 'true';
    } catch {}
    return true;
  });

  const updateChatFontSize = (size: 'small' | 'medium' | 'large') => {
    setChatFontSize(size);
    try {
      localStorage.setItem(CHAT_FONT_SIZE_KEY, size);
    } catch {}
  };

  const updateChatDensity = (density: 'compact' | 'normal') => {
    setChatDensity(density);
    try {
      localStorage.setItem(CHAT_DENSITY_KEY, density);
    } catch {}
  };

  const updateShowPresets = (show: boolean) => {
    setShowPresets(show);
    try {
      localStorage.setItem(CHAT_SHOW_PRESETS_KEY, String(show));
    } catch {}
  };

  const chatFontSizeSlider = useSlidingIndicator<HTMLDivElement>(chatFontSize);
  const presetSlider = useSlidingIndicator<HTMLDivElement>(activePresetLabel, [showPresets, customPresets.length]);

  const stopStreamRef = useRef<{ sessionId: string; stop: (unmounting: boolean) => void } | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initializedRef = useRef(false);
  const inputRef = useRef(input);
  inputRef.current = input;

  // 承接来自翻译工作台的「AI 追问」上下文（挂载时消费 sessionStorage，并监听后续事件）
  useEffect(() => {
    const applyContext = (ctx: PendingTranslatorContext) => {
      setTranslatorContext(ctx);
      if (!inputRef.current.trim()) {
        setInput(buildTranslatorFollowUpPrompt(ctx));
      }
      textareaRef.current?.focus();
    };

    const consumePendingContext = (fallbackDetail?: unknown) => {
      let parsed: PendingTranslatorContext | null = null;
      try {
        const raw = sessionStorage.getItem(PENDING_AI_CONTEXT_KEY);
        if (raw) {
          sessionStorage.removeItem(PENDING_AI_CONTEXT_KEY);
          parsed = parsePendingTranslatorContext(JSON.parse(raw));
        }
      } catch {
        try {
          sessionStorage.removeItem(PENDING_AI_CONTEXT_KEY);
        } catch {}
      }
      if (!parsed && fallbackDetail) {
        parsed = parsePendingTranslatorContext(fallbackDetail);
      }
      if (parsed) {
        applyContext(parsed);
      }
    };

    consumePendingContext();

    const handleContextReady = (event: Event) => {
      consumePendingContext((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener('catwalk:ai-context-ready', handleContextReady);
    return () => {
      window.removeEventListener('catwalk:ai-context-ready', handleContextReady);
    };
  }, []);

  // 快捷键 Ctrl+L / Meta+L 快速聚焦对话输入框
  useEffect(() => {
    const handleChatShortcut = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        textareaRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleChatShortcut);
    return () => {
      window.removeEventListener('keydown', handleChatShortcut);
    };
  }, []);

  // 输入框高度随输入内容轻量自适应（36px ~ 120px）
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      const scrollHeight = textareaRef.current.scrollHeight;
      textareaRef.current.style.height = `${Math.min(Math.max(scrollHeight, 36), 120)}px`;
    }
  }, [input]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    if (loading) {
      setWaitingSeconds(0);
      timer = setInterval(() => {
        setWaitingSeconds((prev) => prev + 1);
      }, 1000);
    } else {
      setWaitingSeconds(0);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [loading]);

  // 挂载时载入持久化会话
  useEffect(() => {
    const loaded = loadSessions();
    if (loaded.length > 0) {
      setSessions(loaded);
      setActiveSessionId(loaded[0].id);
    }
    initializedRef.current = true;
    return () => stopStreamRef.current?.stop(true);
  }, []);

  const activeSession = activeSessionId
    ? sessions.find((s) => s.id === activeSessionId) || null
    : null;
  const messages = activeSession?.messages ?? [];

  const activeMessageSearch = isSearchOpen ? messageSearchQuery.trim() : '';
  const visibleMessages = React.useMemo(() => {
    const preview = regeneration?.sessionId === activeSessionId ? regeneration.reply : null;
    const displayed = preview ? messages.map((message) => message.id === preview.id ? preview : message) : messages;
    if (!activeMessageSearch) return displayed;
    const q = activeMessageSearch.toLowerCase();
    return displayed.filter(
      (m) =>
        m.content.toLowerCase().includes(q) ||
        (m.reasoning ? m.reasoning.toLowerCase().includes(q) : false)
    );
  }, [messages, activeMessageSearch, activeSessionId, regeneration]);

  const sortedAndFilteredSessions = React.useMemo(() => {
    const sorted = sortSessions(sessions);
    const q = sessionSearchQuery.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter(
      (sess) =>
        sess.title.toLowerCase().includes(q) ||
        sess.messages.some((m) => m.content.toLowerCase().includes(q))
    );
  }, [sessions, sessionSearchQuery]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [visibleMessages, loading]);

  const handleScroll = () => {
    if (!messagesContainerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = messagesContainerRef.current;
    setShowScrollBottom(scrollHeight - scrollTop - clientHeight > 120);
  };

  const toggleReasoningCollapse = (msgId: string) => {
    const toggle = (message: ChatMessage) => ({
      ...message,
      isReasoningCollapsed: !(message.isReasoningCollapsed ?? (streamingId !== message.id || !!message.content)),
    });
    if (regeneration?.sessionId === activeSessionId && regeneration.reply.id === msgId) {
      setRegeneration((current) => current?.reply.id === msgId ? { ...current, reply: toggle(current.reply) } : current);
      return;
    }
    setSessions((prev) =>
      prev.map((s) =>
        s.id !== activeSessionId
          ? s
          : {
              ...s,
              messages: s.messages.map((m) => m.id === msgId ? toggle(m) : m),
            }
      )
    );
  };

  const handleStopGeneration = () => {
    stopStreamRef.current?.stop(false);
    setLoading(false);
    setStreamingId(null);
  };

  const handleDeleteMessage = (msgId: string) => {
    if (!activeSessionId) return;
    setSessions((prev) => {
      const next = prev.map((s) =>
        s.id !== activeSessionId
          ? s
          : {
              ...s,
              messages: s.messages.filter((m) => m.id !== msgId),
            }
      );
      if (initializedRef.current) persistSessions(next);
      return next;
    });
  };

  const handleEditUserMessage = (text: string) => {
    setInput(text);
  };

  const handleExportMarkdown = () => {
    if (!activeSession || messages.length === 0) return;
    let md = `# ${activeSession.title || 'AI 对话记录'}\n\n`;
    md += `> 导出时间: ${new Date().toLocaleString()} | 厂商: ${resolveVendor(llm)} | 模型: ${resolveModelLabel(llm)}\n\n---\n\n`;
    for (const m of messages) {
      if (m.role === 'user') {
        md += `### 👤 我 (${m.timestamp})\n\n${m.content}\n\n`;
      } else {
        md += `### 🤖 ${m.model || resolveModelLabel(llm)} (${m.timestamp})\n\n`;
        if (m.reasoning) {
          md += `<details><summary>💭 深度思考过程 (点击展开)</summary>\n\n\`\`\`\n${m.reasoning}\n\`\`\`\n\n</details>\n\n`;
        }
        md += `${m.content}\n\n`;
      }
      md += `---\n\n`;
    }

    navigator.clipboard?.writeText?.(md)?.catch?.(() => {});
    setExportedToast(true);
    if (exportedTimerRef.current) clearTimeout(exportedTimerRef.current);
    exportedTimerRef.current = setTimeout(() => setExportedToast(false), 2000);
  };

  const handleDeleteSession = (sessId: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (stopStreamRef.current?.sessionId === sessId) handleStopGeneration();
    setArenaBattle((battle) => battle?.sessionId === sessId ? null : battle);
    setErrorMsg((current) => current?.sessionId === sessId ? null : current);
    setSessions((prev) => {
      const next = prev.filter((session) => session.id !== sessId);
      if (initializedRef.current) persistSessions(next);
      return next;
    });
    if (activeSessionId === sessId) {
      const nextSession = sessions.find((session) => session.id !== sessId);
      if (nextSession) setActiveSessionId(nextSession.id);
      else handleNewSession();
    }
  };

  const handleTogglePinSession = (sessId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const next = sortSessions(
      sessions.map((s) => (s.id === sessId ? { ...s, pinned: !s.pinned } : s))
    );
    setSessions(next);
    persistSessions(next);
  };

  const handleStartRenameSession = (sess: ChatSession, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingSessionId(sess.id);
    setEditingSessionTitle(sess.title);
  };

  const handleSaveRenameSession = (sessId: string) => {
    if (!editingSessionTitle.trim()) {
      setEditingSessionId(null);
      return;
    }
    const next = sortSessions(
      sessions.map((s) =>
        s.id === sessId ? { ...s, title: editingSessionTitle.trim() } : s
      )
    );
    setSessions(next);
    persistSessions(next);
    setEditingSessionId(null);
  };

  /** 更新当前会话（无则创建），并持久化 */
  const upsertSession = useCallback((
    sessionId: string | null,
    updater: (msgs: ChatMessage[], session: ChatSession) => ChatMessage[]
  ): { sessions: ChatSession[]; activeId: string } => {
    let nextSessions: ChatSession[];
    let activeId: string;
    if (sessionId && sessions.some((s) => s.id === sessionId)) {
      nextSessions = sessions.map((s) => {
        if (s.id !== sessionId) return s;
        const nextMsgs = updater(s.messages, s);
        return { ...s, messages: nextMsgs, updatedAt: Date.now() };
      });
      activeId = sessionId;
    } else {
      const newSession: ChatSession = {
        id: `sess_${Date.now()}`,
        title: '新对话',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      };
      const nextMsgs = updater(newSession.messages, newSession);
      newSession.messages = nextMsgs;
      if (nextMsgs.length > 0 && newSession.title === '新对话') {
        const firstUser = nextMsgs.find((m) => m.role === 'user');
        if (firstUser) newSession.title = firstUser.content.slice(0, 18) || '新对话';
      }
      nextSessions = [newSession, ...sessions.filter((s) => s.id !== newSession.id)];
      activeId = newSession.id;
    }
    nextSessions = retainRecentSessions(nextSessions);
    setSessions(nextSessions);
    setActiveSessionId(activeId);
    if (initializedRef.current) persistSessions(nextSessions);
    return { sessions: nextSessions, activeId };
  }, [sessions]);

  const handleProcessFiles = useCallback(async (fileList: FileList | File[]) => {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const added: ChatAttachment[] = [];
    const rejectedNames: string[] = [];
    let anyTruncated = false;

    for (const file of files) {
      if (!isAllowedAttachment(file.name)) {
        rejectedNames.push(file.name);
        continue;
      }
      try {
        const rawText = await readFileAsTextSafe(file);
        const truncated = rawText.length > MAX_ATTACHMENT_CHARS;
        if (truncated) anyTruncated = true;
        const safeContent = truncated ? rawText.slice(0, MAX_ATTACHMENT_CHARS) : rawText;
        added.push({
          id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name: file.name,
          ext: getFileExtension(file.name),
          content: safeContent,
          originalLength: rawText.length,
          truncated,
        });
      } catch {
        rejectedNames.push(file.name);
      }
    }

    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added]);
    }

    if (rejectedNames.length > 0) {
      setAttachmentNotice(
        `已忽略不支持或读取失败的文件：${rejectedNames.join('、')}（支持 ${ATTACHMENT_ALLOWED_EXTS.join(' / ')}）`
      );
    } else if (anyTruncated) {
      setAttachmentNotice(
        `部分文档超过 ${MAX_ATTACHMENT_CHARS.toLocaleString()} 字符上限，已自动安全截断`
      );
    } else {
      setAttachmentNotice(null);
    }
  }, []);

  const handleRemoveAttachment = useCallback((attId: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== attId));
  }, []);

  const handleAdoptArenaCandidate = useCallback(
    (slot: 'a' | 'b') => {
      if (!arenaBattle) return;
      if (stopStreamRef.current) {
        stopStreamRef.current.stop(false);
        setLoading(false);
      }
      const winner = arenaBattle[slot];
      const adoptedMsg: ChatMessage = {
        id: `ai_${Date.now()}`,
        role: 'assistant',
        content: winner.content,
        reasoning: winner.reasoning || undefined,
        timestamp: nowTime(),
        model: winner.modelLabel,
      };
      const targetSessionId = arenaBattle.sessionId;
      setSessions((prev) => {
        const next = prev.map((s) =>
          s.id !== targetSessionId
            ? s
            : {
                ...s,
                messages: [...s.messages, adoptedMsg],
                updatedAt: Date.now(),
              }
        );
        if (initializedRef.current) persistSessions(next);
        return next;
      });
      setArenaBattle(null);
    },
    [arenaBattle]
  );

  const handleDismissArenaBattle = useCallback(() => {
    if (stopStreamRef.current) {
      stopStreamRef.current.stop(false);
      setLoading(false);
    }
    setArenaBattle(null);
  }, []);

  const handleSend = async (textToSend?: string, replaceAnswerId?: string) => {
    const regenerationSession = replaceAnswerId ? activeSession : null;
    if (replaceAnswerId && !regenerationSession?.messages.some((message) => message.id === replaceAnswerId)) return;
    const currentAttachments = replaceAnswerId ? [] : attachments;
    const rawText = (textToSend !== undefined ? textToSend : input).trim();
    if ((!rawText && currentAttachments.length === 0) || loading || stopStreamRef.current) return;

    setErrorMsg(null);
    if (!replaceAnswerId) setAttachmentNotice(null);

    // 若输入的内容包含了预设提示词，自动清洗提取纯净的用户内容展示在气泡中
    let displayContent = rawText;
    for (const p of allPresets) {
      if (displayContent.startsWith(p.promptPrefix)) {
        displayContent = displayContent.slice(p.promptPrefix.length).trimStart();
      }
    }
    if (!displayContent) {
      displayContent =
        currentAttachments.length > 0
          ? `请分析以下附加文档（${currentAttachments.map((a) => a.name).join('、')}）`
          : rawText;
    }

    const attachmentSummaryLine =
      currentAttachments.length > 0
        ? `\n📎 附件：${currentAttachments.map((a) => a.name).join(' · ')}`
        : '';

    const attachmentContextBlock =
      currentAttachments.length > 0
        ? currentAttachments
            .map(
              (att) =>
                `\n\n[附件文档: ${att.name}${att.truncated ? ` (已截断至 ${MAX_ATTACHMENT_CHARS} 字符)` : ''}]\n\`\`\`${att.ext.replace(/^\./, '') || 'text'}\n${att.content}\n\`\`\``
            )
            .join('')
        : '';

    const currentPreset = allPresets.find((p) => p.label === activePresetLabel);
    let dynamicPromptPrefix = currentPreset?.promptPrefix || '';
    let modeBadge = activePresetLabel || undefined;

    if (activePresetLabel === 'AI 智能翻译') {
      const selectedLang = AI_TRANSLATE_LANGUAGES.find((l) => l.code === translateTargetLang);
      if (translateTargetLang === 'auto') {
        dynamicPromptPrefix = '请作为资深专业翻译专家，将以下内容准确、地道地进行双向翻译（中文译为英文，英文或其它语言译为中文），保留专业术语、代码与排版格式，直接输出翻译结果：\n';
        modeBadge = '🌐 AI 智能翻译 (双向)';
      } else {
        dynamicPromptPrefix = `请作为资深专业翻译专家，将以下内容准确、地道地翻译为【${selectedLang?.name || translateTargetLang}】，保留专业术语、代码与排版格式，直接输出翻译结果：\n`;
        modeBadge = `🌐 AI 翻译 → ${selectedLang?.shortName || translateTargetLang}`;
      }
    }

    const nextSeq = ++msgSeqRef.current;
    const userMsg: ChatMessage = {
      id: `user_${Date.now()}_${nextSeq}`,
      role: 'user',
      content: `${displayContent}${attachmentSummaryLine}`,
      timestamp: nowTime(),
      mode: modeBadge,
    };

    const putAnswer = (answer: ChatMessage) => upsertSession(activeSessionId, (msgs) => [...msgs, userMsg, answer]);
    const reportSetupFailure = (warning: ChatMessage, text: string) => {
      if (regenerationSession) {
        setErrorMsg({ sessionId: regenerationSession.id, text: `重新生成失败，已保留原回答。${text}` });
        return;
      }
      const { activeId } = putAnswer(warning);
      if (textToSend === undefined) setInput('');
      setAttachments([]);
      setErrorMsg({ sessionId: activeId, text });
    };

    // Pre-flight check for zero model
    if (!llm || allAvailableConfigs.length === 0) {
      const warnMsg: ChatMessage = {
        id: `ai_${Date.now() + 1}`,
        role: 'assistant',
        content: `⚠️ 当前尚未配置任何 AI 大语言模型。\n\n猫步翻译开箱即用默认支持专业 CG 词典和极速机翻。如需使用智能对话助手，请点击下方或顶栏的【前往设置】添加服务商与模型。`,
        timestamp: nowTime(),
        model: '未配置模型',
      };
      reportSetupFailure(warnMsg, '未配置任何 AI 大模型。请点击【前往设置】添加。');
      return;
    }

    // Pre-flight check for missing API Key
    const isLocalEndpoint = llm.endpoint.includes('localhost') || llm.endpoint.includes('127.0.0.1');
    if (!llm.apiKey && !isLocalEndpoint) {
      const vendorName = resolveVendor(llm);
      const warnMsg: ChatMessage = {
        id: `ai_${Date.now() + 1}`,
        role: 'assistant',
        content: `⚠️ 未检测到 **${vendorName}** 的有效 API 密钥。\n\n请点击下方或顶栏的【前往设置】填写 API Key，或者在顶部下拉菜单中切换为其他已配置的模型（如本地 Ollama）。`,
        timestamp: nowTime(),
        model: resolveModelLabel(llm),
      };
      reportSetupFailure(warnMsg, `未配置 ${vendorName} 的 API 密钥。请点击【前往设置 Key】填写，或切换模型。`);
      return;
    }

    const buildApiMessages = (effectiveMsgs: ChatMessage[]) =>
      effectiveMsgs.map((m, idx) => {
        if (idx === effectiveMsgs.length - 1 && m.role === 'user') {
          const baseContent =
            currentAttachments.length > 0 ? `${displayContent}${attachmentContextBlock}` : m.content;
          if (dynamicPromptPrefix && !baseContent.startsWith(dynamicPromptPrefix)) {
            return {
              role: m.role,
              content: `${dynamicPromptPrefix}${baseContent}`,
            };
          }
          return {
            role: m.role,
            content: baseContent,
          };
        }
        return {
          role: m.role,
          content: m.content,
        };
      });

    // ⚖️ 双模型同屏竞技对比分支
    if (arenaEnabled && canUseArena && arenaModelB && !replaceAnswerId) {
      const { activeId, sessions: nextSessions } = upsertSession(activeSessionId, (msgs) => [
        ...msgs,
        userMsg,
      ]);
      if (textToSend === undefined) setInput('');
      setAttachments([]);
      setTranslatorContext(null);
      setLoading(true);

      const targetSession = nextSessions.find((s) => s.id === activeId);
      const existingMsgs = targetSession?.messages ?? [userMsg];
      const effectiveMsgs = enableContext ? existingMsgs : [userMsg];
      const apiMessages = buildApiMessages(effectiveMsgs);

      const battleId = `arena_${crypto.randomUUID()}`;
      const streamIdA = `${battleId}_a`;
      const streamIdB = `${battleId}_b`;
      let stopped = false;
      const flushCandidates: Array<() => void> = [];

      const initialBattle: ArenaBattle = {
        id: battleId,
        sessionId: activeId,
        userMsgId: userMsg.id,
        startedAt: Date.now(),
        a: {
          configKey: getConfigKey(llm),
          modelLabel: resolveModelLabel(llm),
          vendorLabel: resolveVendor(llm),
          content: '',
          reasoning: '',
          elapsedMs: null,
          streaming: true,
        },
        b: {
          configKey: getConfigKey(arenaModelB),
          modelLabel: resolveModelLabel(arenaModelB),
          vendorLabel: resolveVendor(arenaModelB),
          content: '',
          reasoning: '',
          elapsedMs: null,
          streaming: true,
        },
      };
      setArenaBattle(initialBattle);

      const stop = (unmounting: boolean) => {
        stopped = true;
        stopStreamRef.current = null;
        void cmdCancelChatStream(streamIdA).catch(() => {});
        void cmdCancelChatStream(streamIdB).catch(() => {});
        if (!unmounting) {
          flushCandidates.forEach((flush) => flush());
          setArenaBattle((prev) =>
            prev && prev.id === battleId
              ? {
                  ...prev,
                  a: prev.a.streaming
                    ? { ...prev.a, streaming: false, content: prev.a.content || '已停止生成' }
                    : prev.a,
                  b: prev.b.streaming
                    ? { ...prev.b, streaming: false, content: prev.b.content || '已停止生成' }
                    : prev.b,
                }
              : prev
          );
        }
      };
      stopStreamRef.current = { sessionId: activeId, stop };

      const runCandidate = async (slot: 'a' | 'b', cfg: LlmConfig, sId: string) => {
        const started = performance.now();
        const isLocal = cfg.endpoint.includes('localhost') || cfg.endpoint.includes('127.0.0.1');
        if (!cfg.apiKey && !isLocal) {
          const msg = `⚠️ 未检测到 **${resolveVendor(cfg)}** 的有效 API 密钥。`;
          setArenaBattle((prev) =>
            prev && prev.id === battleId
              ? {
                  ...prev,
                  [slot]: {
                    ...prev[slot],
                    content: msg,
                    error: msg,
                    streaming: false,
                    elapsedMs: Math.max(1, Math.round(performance.now() - started)),
                  },
                }
              : prev
          );
          return;
        }

        let pendingDelta = '';
        let pendingReasoning = '';
        let lastFlushTs = 0;

        const flushDelta = (force = false) => {
          const now = Date.now();
          if (!pendingDelta && !pendingReasoning) return;
          if (!force && lastFlushTs !== 0 && now - lastFlushTs < 60) return;
          const chunk = pendingDelta;
          const rChunk = pendingReasoning;
          pendingDelta = '';
          pendingReasoning = '';
          lastFlushTs = now;
          setArenaBattle((prev) =>
            prev && prev.id === battleId
              ? {
                  ...prev,
                  [slot]: {
                    ...prev[slot],
                    content: prev[slot].content + chunk,
                    reasoning: prev[slot].reasoning + rChunk,
                  },
                }
              : prev
          );
        };
        flushCandidates.push(() => flushDelta(true));

        try {
          const replyText = await cmdChatLlmStream(
            apiMessages,
            cfg,
            (delta, reasoning) => {
              if (stopped) return;
              if (delta) pendingDelta += delta;
              if (reasoning) pendingReasoning += reasoning;
              flushDelta();
            },
            sId
          );
          if (stopped) return;
          flushDelta(true);

          const elapsedMs = Math.max(1, Math.round(performance.now() - started));
          const parsed = splitThinkTags(replyText);
          setArenaBattle((prev) => {
            if (!prev || prev.id !== battleId) return prev;
            const curr = prev[slot];
            return {
              ...prev,
              [slot]: {
                ...curr,
                content: parsed.content.trim() ? parsed.content : curr.content,
                reasoning: parsed.reasoning || curr.reasoning,
                elapsedMs,
                streaming: false,
              },
            };
          });
        } catch (err) {
          if (stopped) return;
          flushDelta(true);
          const elapsedMs = Math.max(1, Math.round(performance.now() - started));
          const rawErr = typeof err === 'string' ? err : (err as Error)?.message || String(err || '');
          setArenaBattle((prev) =>
            prev && prev.id === battleId
              ? {
                  ...prev,
                  [slot]: {
                    ...prev[slot],
                    error: rawErr || '模型响应异常',
                    elapsedMs,
                    streaming: false,
                  },
                }
              : prev
          );
        }
      };

      try {
        await Promise.allSettled([
          runCandidate('a', llm, streamIdA),
          runCandidate('b', arenaModelB, streamIdB),
        ]);
      } finally {
        if (!stopped) {
          stopStreamRef.current = null;
          setLoading(false);
        }
      }
      return;
    }

    const aiMsgId = replaceAnswerId || `ai_${Date.now()}_${++msgSeqRef.current}`;
    const aiMsg: ChatMessage = {
      id: aiMsgId,
      role: 'assistant',
      content: '',
      timestamp: nowTime(),
      model: llm.model,
    };

    if (arenaBattle && arenaBattle.sessionId === activeSessionId) {
      setArenaBattle(null);
    }

    const { activeId, sessions: nextSessions } = regenerationSession
      ? { activeId: regenerationSession.id, sessions }
      : putAnswer(aiMsg);
    if (regenerationSession) {
      setRegeneration({ sessionId: activeId, reply: aiMsg });
    } else {
      if (textToSend === undefined) setInput('');
      setAttachments([]);
      setTranslatorContext(null);
    }
    setLoading(true);

    const targetSession = nextSessions.find((s) => s.id === activeId);
    const answerIndex = targetSession?.messages.findIndex((m) => m.id === aiMsgId) ?? -1;
    const existingMsgs = targetSession?.messages.slice(0, answerIndex) ?? [userMsg];
    const effectiveMsgs = enableContext ? existingMsgs : [userMsg];
    
    // 若处于特定预设模式或携带文档附件，在后台静默附加指令与上下文
    const apiMessages = buildApiMessages(effectiveMsgs);

    const streamId = `chat_${crypto.randomUUID()}`;
    let stopped = false;
    let receivedContent = '';
    let receivedReasoning = '';
    const stop = (unmounting: boolean) => {
      stopped = true;
      stopStreamRef.current = null;
      void cmdCancelChatStream(streamId).catch(() => {});
      if (regenerationSession) {
        if (!unmounting) setRegeneration(null);
        return;
      }
      const savePartial = (items: ChatSession[]) => {
        const next = items.map((s) => s.id !== activeId ? s : {
          ...s,
          messages: s.messages.map((m) => m.id !== aiMsgId ? m : {
            ...m,
            content: receivedContent || '已停止生成',
            reasoning: receivedReasoning || undefined,
          }),
        });
        persistSessions(next);
        return next;
      };
      if (unmounting) savePartial(loadSessions());
      else setSessions(savePartial);
    };
    stopStreamRef.current = { sessionId: activeId, stop };

    try {
      setStreamingId(aiMsgId);
      let lastFlushTs = 0;
      const replyText = await cmdChatLlmStream(apiMessages, llm, (delta, reasoning) => {
        // IPC deltas can arrive after the complete reply. A regenerated answer
        // reuses the same message ID, so only its current request may update it.
        if (stopStreamRef.current?.stop !== stop) return;
        receivedContent += delta;
        receivedReasoning += reasoning || '';
        const now = Date.now();
        if (now - lastFlushTs < 80) return;
        lastFlushTs = now;
        const content = receivedContent;
        const capturedReasoning = receivedReasoning;
        if (regenerationSession) {
          setRegeneration((current) => current?.reply.id === aiMsgId ? {
            ...current,
            reply: { ...current.reply, content, reasoning: capturedReasoning || undefined },
          } : current);
          return;
        }
        setSessions((prev) => prev.map((s) => s.id !== activeId ? s : {
          ...s,
          messages: s.messages.map((m) => m.id !== aiMsgId ? m : {
            ...m,
            content,
            reasoning: capturedReasoning || undefined,
          }),
        }));
      }, streamId);
      if (stopped) return;

      const { content: finalContent, reasoning: finalReasoning } = splitThinkTags(replyText);
      if (regenerationSession && !finalContent.trim()) {
        setErrorMsg({ sessionId: activeId, text: '模型未返回正文，已保留原回答。' });
        return;
      }

      // 以服务端完整文本兜底校准（防止个别丢包导致的内容缺失）
      setSessions((prev) => {
        const next = prev.map((s) => {
          if (s.id !== activeId) return s;
          const target = s.messages.find((m) => m.id === aiMsgId);
          if (target) {
            const nextContent = finalContent.trim() || finalReasoning ? finalContent : receivedContent;
            const nextReasoning = finalReasoning || receivedReasoning || undefined;
            return {
              ...s,
              messages: s.messages.map((m) =>
                m.id === aiMsgId
                  ? { ...m, ...aiMsg, content: nextContent, reasoning: nextReasoning }
                  : m
              ),
            };
          }
          return s;
        });
        if (initializedRef.current) persistSessions(next);
        return next;
      });
    } catch (err) {
      if (stopped) return;
      console.error('AI Chat Error:', err);
      const rawErr = typeof err === 'string' ? err : (err as Error)?.message || String(err || '');
      let friendly = rawErr;
      if (rawErr.includes('Failed to fetch') || rawErr.includes('fetch failed')) {
        friendly = `无法连接到 ${resolveVendor(llm)} 接口 (Failed to fetch)。请检查网络连接、API 密钥 (API Key) 或接口地址 (Base URL) 是否匹配。`;
      } else if (rawErr.includes('401') || rawErr.includes('Unauthorized')) {
        friendly = `API 密钥身份验证失败 (401 Unauthorized)。请重新核对填写的 ${resolveVendor(llm)} API Key。`;
      } else if (rawErr.includes('429') || rawErr.includes('Rate limit')) {
        friendly = '请求过于频繁或 API 余额不足 (429 Rate Limit)。请稍后重试。';
      } else if (rawErr.includes('404') || rawErr.includes('not found') || rawErr.includes('NOT_FOUND')) {
        friendly = rawErr.includes('不存在') || rawErr.includes('未在')
          ? rawErr
          : `模型未找到或接口地址错误 (404 Not Found)。请检查模型名称是否在当前供应商可用，或核对 Base URL 接口地址。\n详情：${rawErr}`;
      } else if (!rawErr) {
        friendly = 'AI 接口请求失败，请检查网络设置与接口配置。';
      }
      if (regenerationSession) {
        setErrorMsg({ sessionId: activeId, text: `重新生成失败，已保留原回答。${friendly}` });
        return;
      }
      const hasPartialReply = !!(receivedContent || receivedReasoning);
      setErrorMsg({
        sessionId: activeId,
        text: hasPartialReply ? `生成中断，已保留收到的内容。${friendly}` : friendly,
      });
      setSessions((prev) => {
        const next = prev.map((s) =>
          s.id !== activeId
            ? s
            : {
                ...s,
                messages: s.messages.map((m) =>
                  m.id === aiMsgId ? {
                    ...m,
                    content: hasPartialReply ? receivedContent : `⚠️ **请求失败**：${friendly}`,
                    reasoning: receivedReasoning || undefined,
                  } : m
                ),
              }
        );
        if (initializedRef.current) persistSessions(next);
        return next;
      });
    } finally {
      if (!stopped) {
        stopStreamRef.current = null;
        if (regenerationSession) setRegeneration(null);
        setStreamingId(null);
        setLoading(false);
      }
    }
  };

  const handleRegenerate = async (aiMsgId: string) => {
    if (loading || !activeSession) return;
    const msgIndex = messages.findIndex((m) => m.id === aiMsgId);
    if (msgIndex < 0) return;
    const priorMessages = messages.slice(0, msgIndex);
    const lastUserMsg = [...priorMessages].reverse().find((m) => m.role === 'user');
    if (!lastUserMsg) return;

    await handleSend(lastUserMsg.content, aiMsgId);
  };

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exportedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (exportedTimerRef.current) clearTimeout(exportedTimerRef.current);
    };
  }, []);

  const handleCopy = (id: string, text: string) => {
    navigator.clipboard?.writeText?.(text)?.catch?.(() => {});
    setCopiedId(id);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedId(null), 2000);
  };

  const handleNewSession = () => {
    if (stopStreamRef.current) handleStopGeneration();
    setActiveSessionId(null);
    setErrorMsg(null);
    setActivePresetLabel(null);
    setTranslatorContext(null);
    setArenaBattle(null);
    setAttachments([]);
    setAttachmentNotice(null);
    setInput('');
  };


  const handleClearChat = () => {
    setArenaBattle(null);
    setAttachments([]);
    setAttachmentNotice(null);
    if (activeSessionId) handleDeleteSession(activeSessionId);
    else setErrorMsg(null);
  };

  const applyPresetPrompt = (label: string) => {
    if (activePresetLabel === label) {
      setActivePresetLabel(null);
    } else {
      setActivePresetLabel(label);
      // 保持输入框干净清爽，若有历史残留长前缀则自动清除
      setInput((prev) => {
        let cleaned = prev;
        for (const p of allPresets) {
          if (cleaned.startsWith(p.promptPrefix)) {
            cleaned = cleaned.slice(p.promptPrefix.length);
          }
        }
        return cleaned.trimStart();
      });
    }
  };

  const handleSelectSlashPreset = (label: string) => {
    setActivePresetLabel(label);
    setInput('');
    setSlashSelectedIndex(0);
    setSlashMenuDismissed(false);
    textareaRef.current?.focus();
  };

  const handleAddCustomPreset = () => {
    const trimmedName = customPresetName.trim();
    const trimmedPrompt = customPresetPrompt.trim();
    if (!trimmedName || !trimmedPrompt) {
      setCustomPresetError('请填写指令名称与角色提示词内容');
      return;
    }
    if (allPresets.some((p) => p.label === trimmedName)) {
      setCustomPresetError(`已存在名为「${trimmedName}」的指令预设`);
      return;
    }
    const nextPreset: CustomPromptPreset = {
      id: `custom_${Date.now()}`,
      label: trimmedName,
      promptPrefix: trimmedPrompt.endsWith('\n') ? trimmedPrompt : `${trimmedPrompt}\n`,
    };
    const nextList = [...customPresets, nextPreset];
    setCustomPresets(nextList);
    persistCustomPresets(nextList);
    setCustomPresetName('');
    setCustomPresetPrompt('');
    setCustomPresetError('');
    setIsCustomPresetFormOpen(false);
  };

  const handleDeleteCustomPreset = (presetId: string, label: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextList = customPresets.filter((p) => p.id !== presetId);
    setCustomPresets(nextList);
    persistCustomPresets(nextList);
    if (activePresetLabel === label) {
      setActivePresetLabel(null);
    }
  };

  const handleSendToTranslator = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    window.dispatchEvent(
      new CustomEvent('catwalk:open-in-translator', {
        detail: { text: trimmed },
      })
    );
  };

  const handleToggleSearch = () => {
    setIsSearchOpen((prev) => {
      if (prev) setMessageSearchQuery('');
      return !prev;
    });
  };

  const handleCloseHistory = () => {
    setIsHistoryOpen(false);
    setSessionSearchQuery('');
    setEditingSessionId(null);
  };

  return (
    <div className="flex flex-col flex-1 h-full min-h-0 w-full gap-2.5 select-text relative">
      {/* 历史会话滑出式毛玻璃抽屉 */}
      {isHistoryOpen && (
        <>
          <div
            className="absolute inset-0 z-20 rounded-2xl bg-black/15 backdrop-blur-[2px] animate-fade-in"
            onClick={handleCloseHistory}
            aria-hidden="true"
          />
          <div
            data-testid="chat-history-drawer"
            className="chat-drawer-shell animate-chat-drawer-in absolute inset-y-0 left-0 z-30 w-72 sm:w-80 rounded-2xl flex flex-col"
          >
            <div className="flex items-center justify-between p-3.5 border-b border-[var(--g-border)]">
              <div className="flex items-center space-x-2">
                <History className="h-4 w-4" style={{ color: 'var(--accent-text)' }} />
                <h3 className="text-xs font-bold">历史对话 ({sessions.length})</h3>
              </div>
              <div className="flex items-center space-x-1">
                <button
                  type="button"
                  onClick={handleNewSession}
                  className="lg-btn !px-2 !py-1 !text-[11px] font-semibold"
                  title="开启新对话"
                >
                  <SquarePen className="h-3 w-3" />
                  <span>新建</span>
                </button>
                <button
                  type="button"
                  onClick={handleCloseHistory}
                  className="lg-btn lg-btn-ghost !p-1"
                  title="关闭抽屉"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* 历史会话搜索框 */}
            <div className="px-2.5 pt-2.5 pb-1">
              <div className="relative flex items-center">
                <Search
                  className="h-3.5 w-3.5 absolute left-2.5 pointer-events-none"
                  style={{ color: 'var(--g-text-3)' }}
                />
                <input
                  type="text"
                  data-testid="aichat-session-search"
                  value={sessionSearchQuery}
                  onChange={(e) => setSessionSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      if (sessionSearchQuery) setSessionSearchQuery('');
                      else handleCloseHistory();
                    }
                  }}
                  placeholder="搜索历史会话标题或内容..."
                  className="lg-input w-full !pl-8 !pr-7 !py-1.5 text-xs"
                />
                {sessionSearchQuery && (
                  <button
                    type="button"
                    onClick={() => setSessionSearchQuery('')}
                    className="absolute right-2 p-0.5 rounded hover:bg-[var(--g-surface-3)] cursor-pointer"
                    style={{ color: 'var(--g-text-3)' }}
                    title="清空会话搜索"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            {/* 会话列表 */}
            <div className="flex-1 overflow-y-auto p-2 space-y-1.5 scrollbar-thin">
              {sessions.length === 0 ? (
                <div className="p-8 text-center text-xs" style={{ color: 'var(--g-text-3)' }}>
                  暂无历史对话记录
                </div>
              ) : sortedAndFilteredSessions.length === 0 ? (
                <div className="p-8 text-center text-xs" style={{ color: 'var(--g-text-3)' }}>
                  未找到匹配的历史会话
                </div>
              ) : (
                sortedAndFilteredSessions.map((sess) => {
                  const isActive = sess.id === activeSessionId;
                  const isEditing = editingSessionId === sess.id;
                  return (
                    <div
                      key={sess.id}
                      data-testid={`aichat-session-item-${sess.id}`}
                      data-pinned={sess.pinned ? 'true' : 'false'}
                      onClick={() => {
                        setActiveSessionId(sess.id);
                        handleCloseHistory();
                      }}
                      className={`group flex items-center justify-between p-2.5 rounded-xl cursor-pointer text-xs transition border ${
                        isActive
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-semibold shadow-xs'
                          : 'border-transparent hover:bg-[var(--g-surface-2)] text-[var(--g-text-2)]'
                      }`}
                    >
                      <div className="min-w-0 flex-1 pr-2">
                        {isEditing ? (
                          <input
                            type="text"
                            data-testid="aichat-session-rename-input"
                            value={editingSessionTitle}
                            onChange={(e) => setEditingSessionTitle(e.target.value)}
                            onBlur={() => handleSaveRenameSession(sess.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleSaveRenameSession(sess.id);
                              if (e.key === 'Escape') setEditingSessionId(null);
                            }}
                            autoFocus
                            onClick={(e) => e.stopPropagation()}
                            className="lg-input !py-0.5 !px-1.5 text-xs w-full"
                          />
                        ) : (
                          <div className="flex items-center gap-1 min-w-0">
                            {sess.pinned && (
                              <Pin
                                className="h-3 w-3 shrink-0 fill-current"
                                style={{ color: 'var(--accent-text)' }}
                                aria-label="已置顶"
                              />
                            )}
                            <span className="truncate font-medium">{sess.title}</span>
                          </div>
                        )}
                        <div className="text-[10px] mt-0.5 text-[var(--g-text-3)] flex items-center space-x-1.5">
                          <span>{sess.messages.length} 条对话</span>
                          <span>·</span>
                          <span>{sessionDisplayTime(sess.updatedAt)}</span>
                        </div>
                      </div>

                      <div
                        className={`flex items-center space-x-1 transition-opacity ${
                          sess.pinned ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                        }`}
                      >
                        <button
                          type="button"
                          data-testid="aichat-session-pin-btn"
                          onClick={(e) => handleTogglePinSession(sess.id, e)}
                          className={`p-1 rounded hover:bg-[var(--g-surface-3)] transition cursor-pointer ${
                            sess.pinned
                              ? 'text-[var(--accent-text)]'
                              : 'text-[var(--g-text-3)] hover:text-[var(--g-text-1)]'
                          }`}
                          title={sess.pinned ? '取消置顶' : '置顶会话'}
                        >
                          <Pin className={`h-3 w-3 ${sess.pinned ? 'fill-current' : ''}`} />
                        </button>
                        <button
                          type="button"
                          data-testid="aichat-session-rename-btn"
                          onClick={(e) => handleStartRenameSession(sess, e)}
                          className="p-1 rounded hover:bg-[var(--g-surface-3)] text-[var(--g-text-3)] hover:text-[var(--g-text-1)] cursor-pointer"
                          title="重命名会话"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteSession(sess.id, e)}
                          className="p-1 rounded hover:bg-red-500/10 text-[var(--g-text-3)] hover:text-red-500 cursor-pointer"
                          title="删除此会话"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}

      {/* 顶部 Vision 状态栏：960px 默认宽度下单行紧凑对齐 */}
      <div className="translator-pane relative z-20 rounded-2xl px-3 py-1.5 flex flex-wrap min-[820px]:flex-nowrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <div
            className="flex h-7 w-7 items-center justify-center rounded-xl text-white shadow-sm shrink-0"
            style={{
              background: 'linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 78%, #000))',
            }}
          >
            <Bot className="h-3.5 w-3.5" />
          </div>
          <h2 className="text-[13px] font-bold shrink-0 whitespace-nowrap">AI 智能对话</h2>

          {/* 级联分类选择器 或 0 模型未配置引导 */}
          {allAvailableConfigs.length === 0 || !llm ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-500 text-[11px] font-semibold shrink-0">
              <span>未配置 AI 模型</span>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="underline hover:text-amber-400 cursor-pointer font-bold ml-0.5"
                >
                  + 前往添加
                </button>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <CascadingModelSelect
                className="min-w-0 max-w-[205px] lg:max-w-[240px] xl:max-w-[280px]"
                activeVendor={activeVendor}
                activeModelLabel={resolveModelLabel(llm)}
                activeModelKey={activeModelKey}
                vendorGroups={vendorGroups}
                onSelectModel={(cfg) => {
                  setLlmConfig(cfg);
                  setErrorMsg(null);
                }}
                onSelectVendor={(v) => {
                  handleVendorChange(v);
                }}
                getConfigKey={getConfigKey}
              />
              {!isModelConfigured(llm) && onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="text-amber-500 hover:underline cursor-pointer text-[10.5px] font-semibold shrink-0 whitespace-nowrap"
                  title="当前模型未配置 API Key，点击前往设置"
                >
                  ⚠️ 未配置 Key
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 flex-wrap min-[820px]:flex-nowrap shrink-0">
          {/* 字号大小调节（带弹性滑动胶囊） */}
          <div
            ref={chatFontSizeSlider.containerRef}
            className="relative flex items-center rounded-full border border-[var(--g-border)] bg-[var(--g-surface-2)] p-0.5 text-[10.5px] select-none shrink-0"
            title="调节聊天文字大小 (小: 12px 紧凑展示更多内容, 中: 14.5px 标准, 大: 17.5px 明显放大护眼)"
          >
            <SlidingHighlight
              rect={chatFontSizeSlider.rect}
              isReady={chatFontSizeSlider.isReady}
              variant="solid"
              radiusClass="rounded-full"
              testId="aichat-fontsize-slider"
            />
            <span className="relative z-10 px-1 text-[10px] opacity-60 font-mono whitespace-nowrap">字号</span>
            <button
              ref={chatFontSizeSlider.registerItem('small')}
              type="button"
              onClick={() => updateChatFontSize('small')}
              className={`relative z-10 px-1.5 py-0.5 rounded-full cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                chatFontSize === 'small'
                  ? chatFontSizeSlider.isReady
                    ? 'text-white font-bold'
                    : 'bg-[var(--accent)] text-white font-bold shadow-xs'
                  : 'hover:bg-[var(--g-surface-3)] text-[var(--g-text-2)]'
              }`}
              title="紧凑小字 (12px，展示最多内容)"
            >
              小
            </button>
            <button
              ref={chatFontSizeSlider.registerItem('medium')}
              type="button"
              onClick={() => updateChatFontSize('medium')}
              className={`relative z-10 px-1.5 py-0.5 rounded-full cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                chatFontSize === 'medium'
                  ? chatFontSizeSlider.isReady
                    ? 'text-white font-bold'
                    : 'bg-[var(--accent)] text-white font-bold shadow-xs'
                  : 'hover:bg-[var(--g-surface-3)] text-[var(--g-text-2)]'
              }`}
              title="标准字号 (14.5px)"
            >
              中
            </button>
            <button
              ref={chatFontSizeSlider.registerItem('large')}
              type="button"
              onClick={() => updateChatFontSize('large')}
              className={`relative z-10 px-1.5 py-0.5 rounded-full cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                chatFontSize === 'large'
                  ? chatFontSizeSlider.isReady
                    ? 'text-white font-bold'
                    : 'bg-[var(--accent)] text-white font-bold shadow-xs'
                  : 'hover:bg-[var(--g-surface-3)] text-[var(--g-text-2)]'
              }`}
              title="舒适大字 (17.5px，明显放大护眼)"
            >
              大
            </button>
          </div>

          {/* 紧凑排版开关 */}
          <button
            type="button"
            onClick={() => updateChatDensity(chatDensity === 'compact' ? 'normal' : 'compact')}
            className={`lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full font-medium whitespace-nowrap shrink-0 transition ${
              chatDensity === 'compact' ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold shadow-xs' : ''
            }`}
            title={chatDensity === 'compact' ? '当前为紧凑高密度模式（点击切换为舒适宽敞模式）' : '当前为标准舒适模式（点击切换为紧凑高密度模式，单屏展示更多对话内容）'}
          >
            {chatDensity === 'compact' ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
            <span>{chatDensity === 'compact' ? '紧凑' : '舒适'}</span>
          </button>

          {/* 快捷预设栏折叠 */}
          <button
            type="button"
            onClick={() => updateShowPresets(!showPresets)}
            className={`lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full font-medium whitespace-nowrap shrink-0 transition ${
              !showPresets ? 'opacity-75' : ''
            }`}
            title={showPresets ? '折叠快捷翻译与润色预设栏，释放更多垂直阅读高度' : '展开快捷预设栏'}
          >
            {showPresets ? <ChevronsUp className="h-3 w-3" /> : <ChevronsDown className="h-3 w-3" />}
            <span>{showPresets ? '收起预设' : '快捷预设'}</span>
          </button>

          {/* ⚖️ 双模型同屏竞技对比模式开关 */}
          <button
            type="button"
            data-testid="aichat-arena-toggle"
            disabled={!canUseArena}
            onClick={() => {
              if (!canUseArena) return;
              setArenaEnabled((prev) => !prev);
            }}
            className={`lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full font-medium whitespace-nowrap shrink-0 transition disabled:opacity-45 disabled:cursor-not-allowed ${
              arenaEnabled && canUseArena
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold shadow-xs'
                : ''
            }`}
            title={
              canUseArena
                ? arenaEnabled
                  ? '关闭双模型同屏竞技对比模式'
                  : '开启双模型同屏竞技对比模式（并发 PK 并采纳最优回答）'
                : '配置至少 2 个可用大模型后可开启双模对比'
            }
          >
            <Scale className="h-3 w-3" />
            <span>⚖️ 双模对比</span>
          </button>

          {/* 连续上下文记忆开关（当预设栏折叠时在 Header 保持显示） */}
          {!showPresets && (
            <button
              type="button"
              onClick={() => setEnableContext(!enableContext)}
              className={`lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full font-semibold whitespace-nowrap shrink-0 transition ${
                enableContext
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'opacity-70'
              }`}
              title={enableContext ? '已开启连续上下文记忆' : '已关闭上下文记忆'}
            >
              <BrainCircuit className="h-3 w-3" />
              <span>{enableContext ? '连续' : '单轮'}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="aichat-search-toggle"
            onClick={handleToggleSearch}
            className={`lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full font-medium whitespace-nowrap shrink-0 transition ${
              isSearchOpen ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold shadow-xs' : ''
            }`}
            title="搜索当前对话内容"
          >
            <Search className="h-3 w-3" />
          </button>

          <button
            type="button"
            onClick={() => setIsHistoryOpen(!isHistoryOpen)}
            className={`lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full font-medium whitespace-nowrap shrink-0 transition ${
              isHistoryOpen ? 'lg-btn-primary font-semibold' : ''
            }`}
            title="查看与管理历史对话记录"
          >
            <History className="h-3 w-3" />
            <span>历史 ({sessions.length})</span>
          </button>

          <button
            type="button"
            onClick={handleNewSession}
            className="lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full font-semibold whitespace-nowrap shrink-0"
            title="开启新的对话会话"
          >
            <SquarePen className="h-3 w-3" />
            <span>新对话</span>
          </button>

          <button
            type="button"
            onClick={handleExportMarkdown}
            disabled={messages.length === 0}
            className="lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full whitespace-nowrap shrink-0 transition disabled:opacity-40 disabled:cursor-not-allowed"
            style={exportedToast ? { color: 'var(--ok)', borderColor: 'var(--ok)' } : undefined}
            title="将当前完整对话复制为 Markdown 格式"
          >
            {exportedToast ? <Check className="h-3 w-3" /> : <Download className="h-3 w-3" />}
            <span>{exportedToast ? '已导出' : '导出'}</span>
          </button>

          <button
            type="button"
            onClick={handleClearChat}
            disabled={messages.length === 0}
            className="lg-btn !px-2 !py-1 !gap-1 !text-[11px] !rounded-full whitespace-nowrap shrink-0 hover:text-rose-500 transition disabled:opacity-40 disabled:cursor-not-allowed"
            title="清空当前聊天会话"
          >
            <Trash2 className="h-3 w-3" />
            <span>清空</span>
          </button>
        </div>
      </div>

      {/* ⚖️ 双模型竞技配置条（仅开启双模对比后挂载，不渲染任何多余 text input） */}
      {arenaEnabled && canUseArena && llm && arenaModelB && (
        <div
          data-testid="aichat-arena-bar"
          className="translator-pane rounded-2xl px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0 border border-[var(--accent-border)] bg-[var(--accent-soft)] animate-fade-in"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold shrink-0"
              style={{ background: 'var(--accent)', color: '#fff' }}
            >
              <Scale className="h-3 w-3" />
              <span>双模竞技</span>
            </span>
            <div className="flex items-center gap-1 text-[11px] min-w-0">
              <span className="opacity-70 shrink-0">主模型 A:</span>
              <span className="font-mono font-semibold truncate max-w-[180px]" style={{ color: 'var(--accent-text)' }}>
                {activeVendor} · {resolveModelLabel(llm)}
              </span>
            </div>
            <span className="text-[11px] font-bold opacity-60 px-0.5">VS</span>
            <div className="flex items-center gap-1.5 text-[11px]">
              <span className="opacity-70 shrink-0">挑战者 B:</span>
              <GlassSelect
                value={getConfigKey(arenaModelB)}
                options={allAvailableConfigs.map((cfg) => {
                  const key = getConfigKey(cfg);
                  const isSameAsA = key === activeConfigKeyA;
                  return {
                    value: key,
                    label: `${resolveVendor(cfg)} · ${resolveModelLabel(cfg)}${isSameAsA ? ' (主模型)' : ''}`,
                    disabled: isSameAsA,
                  };
                })}
                onChange={(val) => setArenaModelBKey(val)}
                searchable={false}
                size="xs"
                variant="pill"
                title="选择双模型竞技对比的挑战者模型 B"
                ariaLabel="选择对比模型 B"
                selectTestId="aichat-arena-model-b"
                triggerTestId="aichat-arena-model-b-trigger"
                menuMinWidth={220}
                triggerClassName="max-w-[220px]"
              />
            </div>
          </div>
          <button
            type="button"
            onClick={() => setArenaEnabled(false)}
            className="lg-btn lg-btn-ghost !px-2 !py-0.5 !text-[11px] shrink-0"
            title="退出双模竞技模式"
          >
            <X className="h-3 w-3" />
            <span>退出对比</span>
          </button>
        </div>
      )}

      {/* 可折叠对话内消息搜索栏（仅用户点击搜索按钮后挂载，Esc 自动关闭并卸载） */}
      {isSearchOpen && (
        <div
          data-testid="aichat-search-bar"
          className="translator-pane rounded-2xl px-3 py-1.5 flex items-center gap-2 shrink-0 animate-fade-in"
        >
          <Search className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
          <input
            type="text"
            data-testid="aichat-search-input"
            value={messageSearchQuery}
            onChange={(e) => setMessageSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setIsSearchOpen(false);
                setMessageSearchQuery('');
              }
            }}
            autoFocus
            placeholder="搜索当前对话中的关键词... (按 Esc 关闭)"
            className="flex-1 bg-transparent border-0 text-xs focus:outline-none focus:ring-0"
            style={{ color: 'var(--g-text)' }}
          />
          {activeMessageSearch && (
            <span
              data-testid="aichat-search-count"
              className="text-[11px] font-mono px-2 py-0.5 rounded-full shrink-0"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
            >
              {visibleMessages.length} / {messages.length} 条命中
            </span>
          )}
          {messageSearchQuery && (
            <button
              type="button"
              onClick={() => setMessageSearchQuery('')}
              className="lg-btn lg-btn-ghost !px-1.5 !py-0.5 !text-[11px] shrink-0"
              title="清空搜索词"
            >
              清空
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setIsSearchOpen(false);
              setMessageSearchQuery('');
            }}
            className="lg-btn lg-btn-ghost !p-1 shrink-0"
            title="关闭搜索栏 (Esc)"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 居中可读聊天消息流主视图 */}
      <div
        ref={messagesContainerRef}
        onScroll={handleScroll}
        className={`translator-pane rounded-[20px] flex-1 min-h-0 ${
          messages.length === 0
            ? 'p-3 sm:p-4'
            : chatDensity === 'compact'
            ? 'p-2.5 sm:p-3'
            : 'p-3.5 sm:p-5'
        } overflow-y-auto scrollbar-thin relative`}
      >
        <div
          className={`mx-auto w-full max-w-[820px] ${
            messages.length === 0
              ? 'min-h-full flex flex-col'
              : chatDensity === 'compact'
              ? 'space-y-2.5'
              : 'space-y-4'
          }`}
        >
          {/* Error Alert */}
          {errorMsg && (
            <div
              className="rounded-xl border p-3.5 text-xs flex flex-wrap items-center justify-between gap-2 shrink-0 animate-fade-in mb-2"
              style={{
                background: 'color-mix(in srgb, var(--danger) 10%, transparent)',
                borderColor: 'color-mix(in srgb, var(--danger) 40%, transparent)',
                color: isLight ? '#b91c1c' : '#fecaca',
              }}
            >
              <div className="flex items-center space-x-2 min-w-0 flex-1">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span className="leading-relaxed font-medium">{errorMsg}</span>
              </div>
              <div className="flex items-center space-x-2 shrink-0">
                {onOpenSettings && (
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="lg-btn lg-btn-primary !px-3 !py-1 !text-[11px] font-semibold"
                  >
                    前往设置 Key
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setErrorMsg(null)}
                  className="lg-btn !px-2.5 !py-1 !text-[11px]"
                >
                  关闭
                </button>
              </div>
            </div>
          )}

          {messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center flex-1 text-center py-2 px-4 select-none">
              <div className="my-auto flex flex-col items-center space-y-3 w-full">
                <div
                  className="flex h-12 w-12 items-center justify-center rounded-2xl border shadow-sm"
                  style={{
                    background: 'linear-gradient(135deg, var(--accent-soft), color-mix(in srgb, var(--accent) 16%, transparent))',
                    borderColor: 'var(--accent-border)',
                  }}
                >
                  <Bot className="h-6 w-6" style={{ color: 'var(--accent-text)' }} />
                </div>

                <div className="space-y-1 max-w-lg">
                  <h3 className="text-sm sm:text-base font-bold">
                    {allAvailableConfigs.length === 0 || !llm ? '暂未配置 AI 大语言模型' : '猫步 AI 智能对话助手就绪'}
                  </h3>
                  <p className="text-xs leading-snug" style={{ color: 'var(--g-text-2)' }}>
                    {allAvailableConfigs.length === 0 || !llm ? (
                      <>
                        猫步翻译已默认集成专业 CG 词库与多引擎在线机翻。如需开启深度对话、AI 智能翻译与学术润色，请点击下方前往设置添加服务商（支持 DeepSeek、OpenAI、本地 Ollama 等）：
                      </>
                    ) : (
                      <>
                        当前准备调用 <span className="font-mono font-semibold" style={{ color: 'var(--accent-text)' }}>{activeVendor} - {resolveModelLabel(llm)}</span> 大模型
                      </>
                    )}
                  </p>
                </div>

                {(allAvailableConfigs.length === 0 || !llm) && onOpenSettings && (
                  <div>
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="lg-btn lg-btn-primary !px-4 !py-1.5 text-xs font-semibold flex items-center gap-1.5 shadow-sm cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>前往设置添加 AI 模型</span>
                    </button>
                  </div>
                )}

                {/* Quick Starter Prompt Cards */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-xl pt-1">
                  {PROMPT_PRESETS.map((preset, idx) => {
                    const Icon = preset.icon;
                    const isActive = activePresetLabel === preset.label;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPresetPrompt(preset.label)}
                        className={`lg-inset flex items-start space-x-2.5 p-2.5 text-left transition-all cursor-pointer group hover:-translate-y-0.5 hover:bg-[var(--g-surface-2)] ${
                          idx === 0 ? 'sm:col-span-2' : ''
                        } ${
                          isActive ? 'ring-2 ring-[var(--accent)]' : ''
                        }`}
                        style={isActive ? { background: 'var(--accent-soft)' } : undefined}
                      >
                        <div className="lg-pill !p-1.5 shrink-0 group-hover:scale-110 transition-transform">
                          <Icon className="h-4 w-4" style={{ color: 'var(--accent-text)' }} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-bold flex items-center justify-between">
                            <span>{preset.label}</span>
                            {isActive && <span className="text-[10px] font-semibold" style={{ color: 'var(--accent-text)' }}>(已开启)</span>}
                          </div>
                          <div className="text-[11px] line-clamp-1 mt-0.5" style={{ color: 'var(--g-text-3)' }}>
                            {preset.id === 'ai_translate'
                              ? '中英双向深度互译，保留专业术语'
                              : preset.id === 'polish'
                              ? '符合专业学术规范，保留术语'
                              : preset.id === 'cg_dict'
                              ? '3D/CG 节点与材质深度剖析'
                              : preset.id === 'code_comment'
                              ? '代码注释与变量名地道中译'
                              : '3 种风格多语境重写'}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : visibleMessages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center space-y-2">
              <Search className="h-6 w-6 opacity-40" style={{ color: 'var(--g-text-3)' }} />
              <div className="text-xs font-medium" style={{ color: 'var(--g-text-2)' }}>
                未找到包含「{activeMessageSearch}」的消息
              </div>
              <button
                type="button"
                onClick={() => setMessageSearchQuery('')}
                className="lg-btn !px-3 !py-1 !text-[11px]"
              >
                清除搜索条件
              </button>
            </div>
          ) : (
            visibleMessages.map((msg, msgIdx) => {
              const isUser = msg.role === 'user';
              const isStreaming = streamingId === msg.id;
              const isCompact = chatDensity === 'compact';
              return (
                <div
                  key={msg.id}
                  className={`animate-chat-msg-in flex items-start ${isCompact ? 'space-x-2' : 'space-x-3'} ${isUser ? 'flex-row-reverse space-x-reverse' : ''}`}
                >
                  {/* Avatar */}
                  <div
                    className={`flex shrink-0 items-center justify-center rounded-full font-bold shadow-sm transition-all ${
                      isCompact ? 'h-7 w-7 text-[10px]' : 'h-8.5 w-8.5 text-[11px]'
                    }`}
                    style={
                      isUser
                        ? {
                            background: 'linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 82%, #000))',
                            color: '#fff',
                          }
                        : { background: 'var(--g-surface-2)', border: '1px solid var(--g-border)', color: 'var(--accent-text)' }
                    }
                  >
                    {isUser ? 'ME' : 'AI'}
                  </div>

                  {/* Message Bubble */}
                  <div className={`space-y-1 flex flex-col ${isCompact ? 'max-w-[92%]' : 'max-w-[84%]'} ${isUser ? 'items-end' : 'items-start'}`}>
                    <div className={`flex items-center space-x-1.5 text-[10.5px] px-1 ${isUser ? 'flex-row-reverse space-x-reverse' : ''}`} style={{ color: 'var(--g-text-3)' }}>
                      <span className="font-medium">{isUser ? '我' : msg.model || resolveModelLabel(llm)}</span>
                      {isUser && msg.mode && (
                        <span className="px-1.5 py-0.5 text-[9.5px] rounded-full font-semibold" style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}>
                          {msg.mode}
                        </span>
                      )}
                      <span>·</span>
                      <span>{msg.timestamp}</span>
                    </div>

                    <div
                      className={`rounded-[18px] transition-all shadow-xs ${
                        isCompact ? 'px-3.5 py-2' : 'px-4.5 py-3'
                      } ${
                        chatFontSize === 'small'
                          ? 'text-[12px] leading-snug'
                          : chatFontSize === 'large'
                          ? 'text-[17.5px] leading-relaxed'
                          : 'text-[14.5px] leading-normal'
                      } ${
                        isUser ? 'rounded-tr-[5px]' : 'lg-inset !rounded-[18px] rounded-tl-[5px]'
                      }`}
                      style={
                        isUser
                          ? {
                              background: 'linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 84%, #000))',
                              color: '#fff',
                            }
                          : undefined
                      }
                    >
                      {isUser ? (
                        <p className="whitespace-pre-wrap select-text">
                          {renderHighlightedText(msg.content, activeMessageSearch)}
                        </p>
                      ) : (
                        <div className={isCompact ? 'space-y-2' : 'space-y-2.5'}>
                          {/* 深度思考过程 / 思路文字折叠卡片：回复完默认闭合，限高紧凑不遮挡上下文 */}
                          {(msg.reasoning || (isStreaming && !msg.content)) && (() => {
                            const isCollapsed = msg.isReasoningCollapsed !== undefined
                              ? msg.isReasoningCollapsed
                              : (!isStreaming || !!msg.content);
                            return (
                              <div
                                className="rounded-xl border border-dashed overflow-hidden text-xs transition-all animate-fade-in"
                                style={{
                                  background: 'var(--accent-soft)',
                                  borderColor: 'var(--accent-border)',
                                }}
                              >
                                <button
                                  type="button"
                                  onClick={() => toggleReasoningCollapse(msg.id)}
                                  className={`w-full flex items-center justify-between ${isCompact ? 'px-2.5 py-1' : 'px-3 py-1.5'} text-left font-medium transition cursor-pointer select-none group hover:bg-[var(--g-surface-2)]`}
                                  style={{ color: 'var(--g-text-2)' }}
                                >
                                  <div className="flex items-center space-x-2 min-w-0">
                                    <BrainCircuit
                                      className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                                        isStreaming && !msg.content ? 'animate-pulse' : 'opacity-75'
                                      }`}
                                      style={{ color: 'var(--accent-text)' }}
                                    />
                                    <span className={`font-semibold ${isCompact ? 'text-[11px]' : 'text-xs'} flex items-center gap-1.5`}>
                                      <span>💭 思考过程</span>
                                      {isStreaming && !msg.content ? (
                                        <span className="text-[10px] font-normal font-mono" style={{ color: 'var(--accent-text)' }}>
                                          {waitingSeconds < 3
                                            ? '(正在构建思维链...)'
                                            : `(正在推导 ${waitingSeconds}s...)`}
                                        </span>
                                      ) : msg.reasoning ? (
                                        <span className="text-[10px] font-normal text-emerald-500 font-sans">
                                          · 思考完毕 {msg.reasoning.length > 0 ? `(${msg.reasoning.length} 字)` : ''}
                                        </span>
                                      ) : null}
                                    </span>
                                  </div>
                                  <div className="flex items-center space-x-1.5 text-[10.5px]" style={{ color: 'var(--g-text-3)' }}>
                                    <span>{isCollapsed ? '展开思路' : '收起思路'}</span>
                                    <ChevronDown
                                      className={`h-3.5 w-3.5 transition-transform duration-200 ${
                                        isCollapsed ? '-rotate-90' : ''
                                      }`}
                                    />
                                  </div>
                                </button>

                                {!isCollapsed && (
                                  <div
                                    className={`${
                                      isCompact ? 'px-2.5 pb-2 pt-1 max-h-28' : 'px-3 pb-2.5 pt-1 max-h-36'
                                    } ${
                                      chatFontSize === 'small' ? 'text-[11px]' : chatFontSize === 'large' ? 'text-[13.5px]' : 'text-[12px]'
                                    } border-t border-[var(--g-border)]/30 font-mono leading-relaxed whitespace-pre-wrap select-text overflow-y-auto scrollbar-thin`}
                                    style={{ color: isLight ? '#475569' : '#94a3b8' }}
                                  >
                                    {msg.reasoning ? (
                                      <>
                                        {msg.reasoning}
                                        {isStreaming && !msg.content && (
                                          <span
                                            className="inline-block w-1.5 h-3 ml-1 animate-pulse align-middle rounded-xs"
                                            style={{ background: 'var(--accent)' }}
                                          />
                                        )}
                                      </>
                                    ) : (
                                      <div className="space-y-1 py-1 text-[11px] font-sans" style={{ color: 'var(--g-text-3)' }}>
                                        <div className="flex items-center space-x-2">
                                          <span className="h-1.5 w-1.5 rounded-full animate-ping" style={{ background: 'var(--accent)' }} />
                                          <span className="font-medium">正在建立端到端流式通道，连接推理模型 ({llm?.model || 'AI'})...</span>
                                        </div>
                                        <div className="text-[10.5px] opacity-75 pl-3.5">
                                          已耗时 {waitingSeconds}s · 正在接收模型实时思维链，推理细节将逐字跳动上屏
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                          {/* 正式回答内容 */}
                          {msg.content ? (
                            <FormattedContent
                              text={msg.content}
                              isLight={isLight}
                              streaming={isStreaming}
                              fontSize={chatFontSize}
                              isCompact={isCompact}
                              highlightQuery={activeMessageSearch}
                            />
                          ) : null}
                        </div>
                      )}
                    </div>

                    {/* Actions bar for AI messages */}
                    {!isUser && (
                      <div className={`flex flex-wrap items-center gap-y-1 ${isCompact ? 'space-x-2.5 pt-0.5 text-[11px]' : 'space-x-3 pt-0.5 text-xs'} px-1 select-none`}>
                        {msg.content && (
                          <button
                            type="button"
                            onClick={() => handleCopy(msg.id, msg.content)}
                            className="flex items-center space-x-1 transition cursor-pointer hover:opacity-80"
                            style={{ color: 'var(--g-text-3)' }}
                          >
                            {copiedId === msg.id ? (
                              <>
                                <Check className="h-3.5 w-3.5" style={{ color: 'var(--ok)' }} />
                                <span style={{ color: 'var(--ok)' }} className="font-semibold">已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5" />
                                <span>复制回答</span>
                              </>
                            )}
                          </button>
                        )}

                        {msg.content && (
                          <button
                            type="button"
                            data-testid="aichat-speak-btn"
                            onClick={() => speakText(msg.content)}
                            className="flex items-center space-x-1 transition cursor-pointer hover:opacity-80"
                            style={{ color: 'var(--g-text-3)' }}
                            title="朗读此条回答"
                          >
                            <Volume2 className="h-3.5 w-3.5" />
                            <span>朗读</span>
                          </button>
                        )}

                        {msg.content && (
                          <button
                            type="button"
                            data-testid="aichat-send-to-translator"
                            onClick={() => handleSendToTranslator(msg.content)}
                            className="flex items-center space-x-1 transition cursor-pointer hover:opacity-80"
                            style={{ color: 'var(--g-text-3)' }}
                            title="将此回答送回翻译工作台"
                          >
                            <ArrowUpRight className="h-3.5 w-3.5" />
                            <span>送回翻译台</span>
                          </button>
                        )}

                        {msg.reasoning && (
                          <button
                            type="button"
                            onClick={() => handleCopy(`${msg.id}_reasoning`, msg.reasoning!)}
                            className="flex items-center space-x-1 transition cursor-pointer hover:opacity-80"
                            style={{ color: 'var(--g-text-3)' }}
                          >
                            {copiedId === `${msg.id}_reasoning` ? (
                              <>
                                <Check className="h-3.5 w-3.5" style={{ color: 'var(--ok)' }} />
                                <span style={{ color: 'var(--ok)' }} className="font-semibold">思路已复制</span>
                              </>
                            ) : (
                              <>
                                <BrainCircuit className="h-3.5 w-3.5" />
                                <span>复制思路</span>
                              </>
                            )}
                          </button>
                        )}

                        {!isStreaming && (
                          <button
                            type="button"
                            onClick={() => handleRegenerate(msg.id)}
                            className="flex items-center space-x-1 transition cursor-pointer hover:opacity-80"
                            style={{ color: 'var(--g-text-3)' }}
                            title="重新生成此回答"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            <span>重新生成</span>
                          </button>
                        )}

                        {!isStreaming && (
                          <button
                            type="button"
                            onClick={() => handleDeleteMessage(msg.id)}
                            className="flex items-center space-x-1 transition cursor-pointer hover:text-red-500 opacity-60 hover:opacity-100"
                            style={{ color: 'var(--g-text-3)' }}
                            title="删除此条消息"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    )}

                    {/* ✨ 智能一键追问快捷胶囊（仅在最新一条已完成 AI 回复下方展示） */}
                    {!isUser &&
                      !isStreaming &&
                      !loading &&
                      !activeMessageSearch &&
                      !(arenaBattle && arenaBattle.sessionId === activeSessionId) &&
                      msgIdx === visibleMessages.length - 1 &&
                      msg.content.trim().length > 0 &&
                      !msg.content.startsWith('⚠️') && (
                        <div
                          data-testid="aichat-followup-chips"
                          className="flex flex-wrap items-center gap-1.5 pt-1.5 select-none animate-fade-in"
                        >
                          {FOLLOWUP_CHIPS.map((chip) => (
                            <button
                              key={chip.id}
                              type="button"
                              data-testid={`aichat-followup-${chip.id}`}
                              onClick={() => void handleSend(chip.prompt)}
                              className="lg-btn !px-2.5 !py-1 !text-[11px] !rounded-full font-medium transition hover:scale-[1.02] active:scale-95 cursor-pointer border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                              title={chip.prompt}
                            >
                              {chip.label}
                            </button>
                          ))}
                        </div>
                      )}

                    {/* Actions bar for User messages */}
                    {isUser && (
                      <div className={`flex items-center ${isCompact ? 'space-x-2 text-[11px]' : 'space-x-2.5 text-xs'} pt-0.5 px-1 select-none justify-end`}>
                        <button
                          type="button"
                          onClick={() => handleCopy(msg.id, msg.content)}
                          className="flex items-center space-x-1 transition cursor-pointer hover:opacity-80"
                          style={{ color: 'var(--g-text-3)' }}
                          title="复制提问"
                        >
                          {copiedId === msg.id ? (
                            <>
                              <Check className="h-3 w-3" style={{ color: 'var(--ok)' }} />
                              <span style={{ color: 'var(--ok)' }}>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              <span>复制</span>
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={() => handleEditUserMessage(msg.content)}
                          className="flex items-center space-x-1 transition cursor-pointer hover:opacity-80"
                          style={{ color: 'var(--g-text-3)' }}
                          title="填入输入框重新编辑"
                        >
                          <Pencil className="h-3 w-3" />
                          <span>编辑</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDeleteMessage(msg.id)}
                          className="flex items-center space-x-1 transition cursor-pointer hover:text-red-500 opacity-60 hover:opacity-100"
                          style={{ color: 'var(--g-text-3)' }}
                          title="删除此条提问"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {/* ⚖️ 双模型同屏 Liquid Glass 竞技对照卡 */}
          {arenaBattle && arenaBattle.sessionId === activeSessionId && !activeMessageSearch && (
            <div
              data-testid="aichat-arena-card"
              className="animate-chat-msg-in rounded-[20px] border border-[var(--accent-border)] bg-[var(--accent-soft)] p-3 sm:p-3.5 space-y-2.5 backdrop-blur-xl shadow-sm"
            >
              <div className="flex items-center justify-between gap-2 px-0.5 select-none">
                <div className="flex items-center gap-1.5 text-xs font-bold" style={{ color: 'var(--accent-text)' }}>
                  <Scale className="h-3.5 w-3.5 shrink-0" />
                  <span>⚖️ 双模型同屏竞技对照 · 选择最优回答固化入对话</span>
                </div>
                <button
                  type="button"
                  onClick={handleDismissArenaBattle}
                  className="lg-btn lg-btn-ghost !px-2 !py-0.5 !text-[11px]"
                  title="关闭本次对比卡片"
                >
                  <X className="h-3 w-3" />
                  <span>放弃本次对比</span>
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {(['a', 'b'] as const).map((slot) => {
                  const cand = arenaBattle[slot];
                  const isSlotA = slot === 'a';
                  return (
                    <div
                      key={slot}
                      data-testid={`aichat-arena-col-${slot}`}
                      className="lg-inset !rounded-2xl flex flex-col justify-between p-3 sm:p-3.5 space-y-2.5 border border-[var(--g-border)]"
                    >
                      <div className="space-y-2 min-w-0">
                        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--g-hairline)]">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="inline-flex h-5 px-1.5 items-center justify-center rounded-full text-[10px] font-bold shrink-0"
                              style={{
                                background: isSlotA ? 'var(--accent)' : 'var(--accent-soft)',
                                color: isSlotA ? '#fff' : 'var(--accent-text)',
                                border: isSlotA ? 'none' : '1px solid var(--accent-border)',
                              }}
                            >
                              {isSlotA ? '模型 A' : '模型 B'}
                            </span>
                            <span className="text-xs font-bold truncate" title={`${cand.vendorLabel} · ${cand.modelLabel}`}>
                              {cand.modelLabel}
                            </span>
                            <span className="text-[10px] opacity-65 truncate hidden sm:inline">
                              ({cand.vendorLabel})
                            </span>
                          </div>
                          <span
                            data-testid={`aichat-arena-time-${slot}`}
                            className="inline-flex items-center gap-1 text-[10.5px] font-mono shrink-0 px-1.5 py-0.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          >
                            <Clock className="h-3 w-3" />
                            <span>{formatElapsedMs(cand.elapsedMs)}</span>
                          </span>
                        </div>

                        {cand.reasoning && (
                          <div
                            className="rounded-xl border border-dashed px-2.5 py-1.5 text-[11px] font-mono max-h-24 overflow-y-auto scrollbar-thin whitespace-pre-wrap"
                            style={{
                              background: 'var(--accent-soft)',
                              borderColor: 'var(--accent-border)',
                              color: 'var(--g-text-2)',
                            }}
                          >
                            💭 {cand.reasoning}
                          </div>
                        )}

                        <div className="min-h-[64px]">
                          {cand.content ? (
                            <FormattedContent
                              text={cand.content}
                              isLight={isLight}
                              streaming={cand.streaming}
                              fontSize={chatFontSize}
                              isCompact={chatDensity === 'compact'}
                            />
                          ) : cand.streaming ? (
                            <div className="flex items-center gap-2 py-4 text-xs" style={{ color: 'var(--g-text-3)' }}>
                              <span
                                className="h-2 w-2 rounded-full animate-ping"
                                style={{ background: 'var(--accent)' }}
                              />
                              <span>正在流式生成回复...</span>
                            </div>
                          ) : null}
                          {cand.error && (
                            <p role="alert" className="text-xs break-words" style={{ color: 'var(--danger)' }}>
                              {cand.content || cand.reasoning ? '生成中断' : '请求失败'}。{cand.error}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="pt-2 border-t border-[var(--g-hairline)] flex items-center justify-between gap-2 select-none">
                        <span className="text-[10.5px] font-mono opacity-65" style={{ color: 'var(--g-text-3)' }}>
                          {cand.content.length} 字
                        </span>
                        <button
                          type="button"
                          data-testid={`aichat-arena-adopt-${slot}`}
                          disabled={!cand.content.trim()}
                          onClick={() => handleAdoptArenaCandidate(slot)}
                          className="lg-btn !px-3 !py-1 !text-[11px] !rounded-full font-semibold transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed border-[var(--accent-border)] bg-[var(--accent)] text-white hover:brightness-110 active:scale-95"
                          title={`采纳 ${cand.modelLabel} 的回复为正式对话记录`}
                        >
                          <Trophy className="h-3 w-3" />
                          <span>🏆 采纳此回复</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 悬浮滚到底部按钮 */}
        {showScrollBottom && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="sticky bottom-3 float-right z-20 lg-pill !p-2.5 shadow-xl hover:scale-110 active:scale-95 transition-all cursor-pointer bg-[var(--g-surface)] border border-[var(--g-border)]"
            title="滚动到最新消息"
          >
            <ArrowDown className="h-4 w-4" style={{ color: 'var(--accent-text)' }} />
          </button>
        )}

        {messages.length > 0 && <div ref={messagesEndRef} />}
      </div>

      {/* 底部 Vision 悬浮玻璃输入舱（预设胶囊、文档投喂与上下文开关一体整合） */}
      <div
        data-testid="chat-composer-shell"
        onDragEnter={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dragCounterRef.current += 1;
          setIsDragOver(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
          if (dragCounterRef.current === 0) setIsDragOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          dragCounterRef.current = 0;
          setIsDragOver(false);
          if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
            void handleProcessFiles(e.dataTransfer.files);
          }
        }}
        className={`chat-composer-shell relative z-10 rounded-[20px] p-2.5 sm:p-3 space-y-2 shrink-0 transition-all ${
          isDragOver ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]' : ''
        }`}
      >
        {isDragOver && (
          <div
            data-testid="aichat-drop-overlay"
            className="pointer-events-none absolute inset-1 z-30 rounded-[16px] border-2 border-dashed border-[var(--accent)] bg-[var(--accent-soft)] backdrop-blur-md flex items-center justify-center gap-2 text-xs font-semibold"
            style={{ color: 'var(--accent-text)' }}
          >
            <Paperclip className="h-4 w-4" />
            <span>释放以附加文档上下文（支持 .txt / .md / .srt / .json / .py / .ts / .rs / .hlsl 等）</span>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept={ATTACHMENT_ACCEPT_ATTR}
          multiple
          data-testid="aichat-attach-input"
          className="hidden"
          onChange={(e) => {
            const picked = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = '';
            if (picked.length > 0) {
              void handleProcessFiles(picked);
            }
          }}
        />

        {translatorContext && (
          <div
            data-testid="ai-chat-context-banner"
            className={`rounded-2xl border px-3 py-2 text-xs backdrop-blur-xl transition-all border-[var(--accent-border)] bg-[var(--accent-soft)] ${
              isLight ? 'text-slate-800 shadow-xs' : 'text-zinc-100 shadow-inner'
            }`}
          >
            <div className="flex items-center justify-between gap-2 mb-1">
              <div className="flex items-center gap-1.5 font-semibold text-[11px]" style={{ color: 'var(--accent-text)' }}>
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span>来自翻译器的追问上下文</span>
              </div>
              <button
                type="button"
                aria-label="关闭追问上下文"
                onClick={() => setTranslatorContext(null)}
                className={`p-0.5 rounded-md transition cursor-pointer ${
                  isLight ? 'hover:bg-black/10 text-slate-600' : 'hover:bg-white/15 text-zinc-300'
                }`}
                title="关闭上下文卡片"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-1 text-[11px] leading-relaxed">
              {translatorContext.source && (
                <div className="flex items-start gap-1.5 min-w-0">
                  <span className={`px-1.5 py-0.2 rounded text-[10px] font-medium shrink-0 ${
                    isLight ? 'bg-black/8 text-slate-700' : 'bg-white/10 text-zinc-300'
                  }`}>
                    原文
                  </span>
                  <p className="line-clamp-2 break-words opacity-90">{translatorContext.source}</p>
                </div>
              )}
              {translatorContext.translation && (
                <div className="flex items-start gap-1.5 min-w-0">
                  <span className="px-1.5 py-0.2 rounded text-[10px] font-medium shrink-0 bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
                    译文
                  </span>
                  <p className="line-clamp-2 break-words opacity-90">{translatorContext.translation}</p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 📎 已附加文档/代码上下文胶囊 */}
        {(attachments.length > 0 || attachmentNotice) && (
          <div className="space-y-1.5">
            {attachments.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {attachments.map((att) => (
                  <span
                    key={att.id}
                    data-testid="aichat-attachment-chip"
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-text)] max-w-full"
                    title={
                      att.truncated
                        ? `${att.name}（原长 ${att.originalLength.toLocaleString()} 字，已安全截断至 ${MAX_ATTACHMENT_CHARS.toLocaleString()} 字）`
                        : `${att.name}（${att.content.length.toLocaleString()} 字）`
                    }
                  >
                    <Paperclip className="h-3 w-3 shrink-0" />
                    <span className="truncate max-w-[180px] font-semibold">{att.name}</span>
                    <span className="text-[10px] font-mono opacity-80 shrink-0">
                      {formatAttachmentChars(att.content.length)}
                      {att.truncated ? ' · 已截断' : ''}
                    </span>
                    <button
                      type="button"
                      data-testid="aichat-attachment-remove"
                      aria-label={`移除附件 ${att.name}`}
                      onClick={() => handleRemoveAttachment(att.id)}
                      className="ml-0.5 rounded-full p-0.5 hover:bg-black/15 transition cursor-pointer shrink-0"
                      title={`移除附件 ${att.name}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
            {attachmentNotice && (
              <div
                data-testid="aichat-attachment-notice"
                className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-600 dark:text-amber-300"
              >
                <span className="truncate">{attachmentNotice}</span>
                <button
                  type="button"
                  onClick={() => setAttachmentNotice(null)}
                  className="p-0.5 rounded hover:bg-amber-500/20 cursor-pointer shrink-0"
                  title="关闭提示"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
        )}

        {activePresetLabel && (
          <div
            className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium rounded-xl border border-[var(--g-hairline)]"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
          >
            <div className="flex items-center space-x-1.5 min-w-0 flex-wrap gap-y-0.5">
              <span className="flex items-center space-x-1 shrink-0">
                <Sparkles className="h-3 w-3 shrink-0" />
                <span>已激活 <strong>【{activePresetLabel}】</strong></span>
              </span>

              {activePresetLabel === 'AI 智能翻译' && (
                <div className="flex items-center space-x-1 shrink-0">
                  <span className="text-[10px] opacity-80 ml-1">目标语言:</span>
                  <GlassSelect
                    value={translateTargetLang}
                    onChange={setTranslateTargetLang}
                    direction="up"
                    align="left"
                    size="sm"
                    searchable={true}
                    title="选择 AI 对话翻译的目标语言"
                    options={AI_TRANSLATE_LANGUAGES.map((l) => ({
                      value: l.code,
                      label: l.name,
                    }))}
                  />
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                const currentPreset = allPresets.find((p) => p.label === activePresetLabel);
                if (currentPreset && input.startsWith(currentPreset.promptPrefix)) {
                  setInput(input.slice(currentPreset.promptPrefix.length));
                }
                setActivePresetLabel(null);
              }}
              className="text-[11px] cursor-pointer flex items-center space-x-0.5 hover:opacity-75 font-semibold shrink-0 ml-2"
              style={{ color: 'var(--accent-text)' }}
            >
              <X className="h-3 w-3" />
              <span>退出</span>
            </button>
          </div>
        )}

        {/* 自定义指令玻璃表单（仅点击 + 自定义指令后挂载，严守默认单 textbox 红线） */}
        {isCustomPresetFormOpen && (
          <div
            data-testid="aichat-custom-preset-form"
            className={`rounded-2xl border p-3 space-y-2 backdrop-blur-xl animate-fade-in ${
              isLight
                ? 'bg-white/85 border-slate-200/90 shadow-sm'
                : 'bg-slate-900/75 border-white/15 shadow-lg'
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-bold" style={{ color: 'var(--accent-text)' }}>
                <Wand2 className="h-3.5 w-3.5" />
                <span>新建自定义 AI 角色指令</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsCustomPresetFormOpen(false);
                  setCustomPresetError('');
                }}
                className="lg-btn lg-btn-ghost !p-1"
                title="关闭自定义指令表单"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-1.5">
              <input
                type="text"
                data-testid="aichat-custom-preset-name"
                value={customPresetName}
                onChange={(e) => {
                  setCustomPresetName(e.target.value);
                  if (customPresetError) setCustomPresetError('');
                }}
                placeholder="指令名称（例如：日语商务邮件）"
                className="lg-input w-full !py-1.5 !px-2.5 text-xs"
              />
              <textarea
                rows={2}
                data-testid="aichat-custom-preset-prompt"
                value={customPresetPrompt}
                onChange={(e) => {
                  setCustomPresetPrompt(e.target.value);
                  if (customPresetError) setCustomPresetError('');
                }}
                placeholder="角色指令前缀（例如：请将以下内容改写为礼貌的日语商务邮件，并附中文说明：）"
                className="lg-input w-full !py-1.5 !px-2.5 text-xs resize-none"
              />
              {customPresetError && (
                <div className="text-[11px] font-medium text-rose-500">{customPresetError}</div>
              )}
            </div>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                data-testid="aichat-custom-preset-cancel"
                onClick={() => {
                  setIsCustomPresetFormOpen(false);
                  setCustomPresetName('');
                  setCustomPresetPrompt('');
                  setCustomPresetError('');
                }}
                className="lg-btn !px-2.5 !py-1 !text-[11px]"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="aichat-custom-preset-save"
                onClick={handleAddCustomPreset}
                className="lg-btn lg-btn-primary !px-3 !py-1 !text-[11px] font-semibold"
              >
                保存指令
              </button>
            </div>
          </div>
        )}

        <div className="relative flex items-end gap-2">
          {/* / 斜杠快捷命令菜单 */}
          {isSlashMenuOpen && (
            <div
              data-testid="aichat-slash-menu"
              role="listbox"
              aria-label="斜杠快捷指令菜单"
              className={`absolute bottom-full left-0 right-0 mb-2 z-40 rounded-2xl border backdrop-blur-2xl shadow-xl overflow-hidden animate-fade-in ${
                isLight
                  ? 'bg-white/95 border-slate-200/90 text-slate-800'
                  : 'bg-slate-900/95 border-white/15 text-slate-100'
              }`}
            >
              <div
                className={`flex items-center justify-between px-3 py-1.5 text-[10.5px] border-b select-none ${
                  isLight
                    ? 'bg-slate-900/[0.03] border-slate-200/70 text-slate-500'
                    : 'bg-white/[0.04] border-white/10 text-slate-400'
                }`}
              >
                <span className="font-semibold">快捷指令预设</span>
                <span className="font-mono text-[10px]">↑↓ 选择 · Enter 应用 · Esc 关闭</span>
              </div>
              <div className="max-h-56 overflow-y-auto p-1.5 space-y-0.5 scrollbar-thin">
                {slashFilteredPresets.length === 0 ? (
                  <div className="px-3 py-3 text-center text-xs" style={{ color: 'var(--g-text-3)' }}>
                    无匹配的快捷指令，按 Esc 继续自由输入
                  </div>
                ) : (
                  slashFilteredPresets.map((preset, idx) => {
                    const Icon = preset.icon;
                    const isSelected = idx === Math.min(slashSelectedIndex, slashFilteredPresets.length - 1);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-testid={`aichat-slash-item-${preset.id}`}
                        onMouseEnter={() => setSlashSelectedIndex(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSelectSlashPreset(preset.label);
                        }}
                        className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-left text-xs transition cursor-pointer ${
                          isSelected
                            ? 'font-semibold'
                            : isLight
                            ? 'hover:bg-slate-100/80'
                            : 'hover:bg-white/[0.06]'
                        }`}
                        style={
                          isSelected
                            ? { background: 'var(--accent-soft)', color: 'var(--accent-text)' }
                            : undefined
                        }
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate">{preset.label}</span>
                            {preset.isCustom && (
                              <span
                                className="px-1.5 py-0.2 rounded-full text-[9.5px] font-medium"
                                style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                              >
                                自定义
                              </span>
                            )}
                          </div>
                          <div
                            className="text-[10.5px] truncate opacity-70 font-normal"
                            style={{ color: 'var(--g-text-3)' }}
                          >
                            {preset.promptPrefix.trim()}
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setSlashMenuDismissed(false);
            }}
            onKeyDown={(e) => {
              if (isSlashMenuOpen) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  if (slashFilteredPresets.length > 0) {
                    setSlashSelectedIndex((prev) => (prev + 1) % slashFilteredPresets.length);
                  }
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  if (slashFilteredPresets.length > 0) {
                    setSlashSelectedIndex(
                      (prev) => (prev - 1 + slashFilteredPresets.length) % slashFilteredPresets.length
                    );
                  }
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setSlashMenuDismissed(true);
                  return;
                }
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229 &&
                  slashFilteredPresets.length > 0
                ) {
                  e.preventDefault();
                  const safeIdx = Math.min(slashSelectedIndex, slashFilteredPresets.length - 1);
                  handleSelectSlashPreset(slashFilteredPresets[safeIdx].label);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={
              activePresetLabel === 'AI 智能翻译'
                ? translateTargetLang === 'auto'
                  ? '【已开启 AI 智能翻译模式 · 中英双向】输入任意文本即可进行 AI 深度翻译 (Enter 发送)...'
                  : `【已开启 AI 智能翻译模式 · 译为 ${AI_TRANSLATE_LANGUAGES.find((l) => l.code === translateTargetLang)?.shortName || translateTargetLang}】输入任意文本即可进行 AI 深度翻译 (Enter 发送)...`
                : activePresetLabel
                ? `【已激活 ${activePresetLabel}】输入内容直接发送 (Enter 发送，Shift+Enter 换行)...`
                : '输入翻译需求、多语种润色或任意问题，键入 / 唤出快捷指令 (Enter 发送，Shift+Enter 换行)...'
            }
            rows={1}
            className={`w-full bg-transparent border-0 focus:outline-none focus:ring-0 px-2 py-1 leading-relaxed resize-none scrollbar-thin max-h-[140px] min-h-[36px] transition-all ${
              chatFontSize === 'small'
                ? 'text-xs'
                : chatFontSize === 'large'
                ? 'text-[15.5px]'
                : 'text-xs sm:text-[13.5px]'
            }`}
            style={{ color: 'var(--g-text)' }}
          />

          <div className="flex items-center gap-1.5 shrink-0 pb-0.5 pr-0.5 select-none">
            <button
              type="button"
              data-testid="aichat-attach-btn"
              onClick={() => fileInputRef.current?.click()}
              className={`lg-btn !h-8 !px-2.5 !rounded-xl !text-[11px] font-medium transition cursor-pointer shrink-0 flex items-center gap-1 ${
                attachments.length > 0
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                  : ''
              }`}
              title="附加文档或代码文件作为上下文（支持 .txt/.md/.srt/.vtt/.json/.csv/.py/.ts/.rs/.hlsl，也支持拖拽导入）"
            >
              <Paperclip className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">📎 附加文档</span>
            </button>

            {input.length > 0 && (
              <span className="text-[10px] font-mono opacity-50 hidden sm:inline-block" style={{ color: 'var(--g-text-3)' }}>
                {input.length} 字
              </span>
            )}

            {loading ? (
              <button
                type="button"
                onClick={handleStopGeneration}
                className="flex h-8 px-3 items-center justify-center space-x-1 rounded-xl bg-rose-500 hover:bg-rose-600 text-white shadow-xs transition active:scale-95 cursor-pointer"
                title="中断并停止当前回答生成"
              >
                <Square className="h-3 w-3 fill-current" />
                <span className="text-xs font-semibold">停止</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => handleSend()}
                disabled={!input.trim() && attachments.length === 0}
                className={`flex h-8 px-3.5 items-center justify-center space-x-1.5 rounded-xl transition-all cursor-pointer ${
                  input.trim() || attachments.length > 0
                    ? 'bg-[var(--accent)] text-white shadow-sm hover:opacity-92 hover:scale-[1.02] active:scale-95'
                    : 'opacity-65 cursor-not-allowed bg-[var(--g-surface-2)] text-[var(--g-text-2)] border border-[var(--g-border)]'
                }`}
                title="发送 (Enter 发送，Shift+Enter 换行)"
              >
                <Send className="h-3 w-3" />
                <span className="text-xs font-semibold">发送</span>
              </button>
            )}
          </div>
        </div>

        {/* 底部内嵌快捷预设胶囊行（支持收起） */}
        {showPresets && (
          <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[var(--g-hairline)]">
            <div ref={presetSlider.containerRef} className="relative flex items-center space-x-1.5 overflow-x-auto scrollbar-none min-w-0">
              <SlidingHighlight
                rect={presetSlider.rect}
                isReady={presetSlider.isReady}
                variant="solid"
                radiusClass="rounded-full"
                testId="aichat-preset-slider"
              />
              {allPresets.map((preset) => {
                const Icon = preset.icon;
                const isActive = activePresetLabel === preset.label;
                const selectedLang = AI_TRANSLATE_LANGUAGES.find((l) => l.code === translateTargetLang);
                const pillLabel = preset.id === 'ai_translate' && isActive && translateTargetLang !== 'auto'
                  ? `AI 翻译 (${selectedLang?.shortName || translateTargetLang})`
                  : preset.label;
                if (preset.isCustom) {
                  return (
                    <div
                      key={preset.id}
                      ref={presetSlider.registerItem(preset.label) as React.Ref<HTMLDivElement>}
                      data-testid={`aichat-custom-preset-pill-${preset.id}`}
                      className={`relative z-10 lg-btn !px-2 !py-1 !text-[11px] !rounded-full shrink-0 whitespace-nowrap transition-colors inline-flex items-center gap-1 ${
                        isActive
                          ? presetSlider.isReady
                            ? '!bg-transparent !border-transparent !text-white font-semibold'
                            : 'lg-btn-primary font-semibold shadow-xs'
                          : ''
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => applyPresetPrompt(preset.label)}
                        className="inline-flex items-center gap-1 cursor-pointer focus:outline-none"
                        title={preset.promptPrefix.trim()}
                      >
                        <Icon className="h-3 w-3" />
                        <span>{pillLabel}</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`aichat-custom-preset-delete-${preset.id}`}
                        onClick={(e) => handleDeleteCustomPreset(preset.id, preset.label, e)}
                        className="ml-0.5 rounded-full p-0.5 opacity-70 hover:opacity-100 hover:bg-black/15 transition cursor-pointer"
                        title={`删除自定义指令「${preset.label}」`}
                        aria-label={`删除自定义指令 ${preset.label}`}
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  );
                }
                return (
                  <button
                    key={preset.id}
                    ref={presetSlider.registerItem(preset.label)}
                    type="button"
                    onClick={() => applyPresetPrompt(preset.label)}
                    className={`relative z-10 lg-btn !px-2.5 !py-1 !text-[11px] !rounded-full shrink-0 whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      isActive
                        ? presetSlider.isReady
                          ? '!bg-transparent !border-transparent !text-white font-semibold'
                          : 'lg-btn-primary font-semibold shadow-xs'
                        : ''
                    }`}
                    title={preset.id === 'ai_translate' ? '点击开启 AI 对话翻译模式，支持 30+ 语种自由互译' : undefined}
                  >
                    <Icon className="h-3 w-3" />
                    <span>{pillLabel}</span>
                  </button>
                );
              })}
              <button
                type="button"
                data-testid="aichat-custom-preset-btn"
                onClick={() => {
                  setIsCustomPresetFormOpen((prev) => !prev);
                  setCustomPresetError('');
                }}
                className={`relative z-10 lg-btn !px-2.5 !py-1 !text-[11px] !rounded-full shrink-0 whitespace-nowrap border-dashed transition-colors cursor-pointer ${
                  isCustomPresetFormOpen
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                    : ''
                }`}
                title="新建自定义 AI 角色指令预设"
              >
                <Plus className="h-3 w-3" />
                <span>自定义指令</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => setEnableContext(!enableContext)}
              className={`lg-btn !px-2.5 !py-1 !text-[11px] !rounded-full shrink-0 flex items-center space-x-1 transition ${
                enableContext
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                  : 'opacity-70'
              }`}
              title={enableContext ? '已开启连续上下文记忆（提问时自动携带上文对话）' : '已关闭上下文记忆（单轮独立提问，更省 Token，速度更快）'}
            >
              <BrainCircuit className="h-3 w-3" />
              <span>{enableContext ? '连续对话' : '单轮问答'}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
