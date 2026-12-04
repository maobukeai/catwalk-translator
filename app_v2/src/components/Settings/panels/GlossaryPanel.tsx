import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  BookOpen,
  Sparkles,
  Upload,
  Download,
  Plus,
  Search,
  Trash2,
  Edit3,
  Check,
  X,
  FileSpreadsheet,
  FileText,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  HelpCircle,
  GraduationCap,
  Layers,
  ArrowUpDown,
  Filter,
  FlaskConical,
  ClipboardPaste,
  Stethoscope,
  Copy,
  Tag,
} from 'lucide-react';
import {
  cmdGetCustomGlossary,
  cmdImportCustomGlossary,
  cmdParseGlossaryText,
  cmdUpsertCustomGlossaryEntry,
  cmdDeleteCustomGlossaryEntry,
  cmdClearCustomGlossary,
  cmdExportCustomGlossary,
  cmdAnkiCheckConnection,
} from '../../../services/tauri';
import { useSettingsStore } from '../../../stores/useSettingsStore';
import { useAppTheme } from '../../../hooks/useAppTheme';
import { GlassSelect } from '../../Common/GlassSelect';
import type { UserGlossaryEntry, GlossaryImportSummary, AnkiCheckResult } from '../../../services/types';

export const GLOSSARY_SANDBOX_SAMPLE = 'Connect Normal Map to Principled BSDF Roughness:';

const HEADER_SOURCE_TOKENS = new Set([
  'source', '原词', '原文', '英文', '源语言', 'term', 'key', 'source term', '原词 (source)',
]);
const HEADER_TARGET_TOKENS = new Set([
  'target', '译文', '译法', '中文', '目标语言', 'translation', 'value', 'target translation', '译文 (target)',
]);

const EDGE_PUNCTUATION_RE = /^[\s.,;:!?()[\]{}"'“”‘’《》【】：，。、]+|[\s.,;:!?()[\]{}"'“”‘’《》【】：，。、]+$/g;
const MARKDOWN_SEPARATOR_RE = /^\|?(\s*:?-{2,}:?\s*\|)+(\s*:?-{2,}:?\s*)?\|?$/;

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isHeaderPair(src: string, tgt: string): boolean {
  const s = src.trim().toLowerCase();
  const t = tgt.trim().toLowerCase();
  return HEADER_SOURCE_TOKENS.has(s) && HEADER_TARGET_TOKENS.has(t);
}

/**
 * 纯前端术语文本解析器：支持 Markdown 表格、CSV、TSV 与 `原词 -> / → / => / = 译文` 文本格式。
 * 在浏览器预览模式与 Tauri 桌面端行为完全一致。
 */
export function parsePastedGlossaryText(raw: string): UserGlossaryEntry[] {
  if (!raw || !raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const now = Date.now();
  const dedup = new Map<string, UserGlossaryEntry>();
  let rowIndex = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#') || line.startsWith('//')) continue;
    if (MARKDOWN_SEPARATOR_RE.test(line)) continue;

    let source = '';
    let target = '';
    let category = '';
    let note = '';

    // 1. Markdown 表格行：| 原词 | 译文 | 分类 | 备注 |
    if (line.startsWith('|') || (line.includes('|') && line.split('|').length >= 3 && !/(?:->|→|=>)/.test(line))) {
      const trimmedPipe = line.replace(/^\|/, '').replace(/\|$/, '');
      const cells = trimmedPipe.split('|').map((c) => c.trim());
      if (cells.length >= 2) {
        source = cells[0] || '';
        target = cells[1] || '';
        category = cells[2] || '';
        note = cells[3] || '';
      }
    } else if (line.includes('\t')) {
      // 2. TSV 制表符分隔
      const cells = line.split('\t').map((c) => c.trim());
      source = cells[0] || '';
      target = cells[1] || '';
      category = cells[2] || '';
      note = cells[3] || '';
    } else if (/(?:->|→|=>)/.test(line)) {
      // 3. 箭头映射：原词 -> 译文 / 原词 → 译文 / 原词 => 译文
      const match = line.match(/^(.+?)\s*(?:->|→|=>)\s*(.+)$/);
      if (match) {
        source = match[1].trim();
        target = match[2].trim();
      }
    } else if (/[=＝]/.test(line) && !line.includes(',')) {
      // 4. 等号映射：原词 = 译文
      const match = line.match(/^(.+?)\s*[=＝]\s*(.+)$/);
      if (match) {
        source = match[1].trim();
        target = match[2].trim();
      }
    } else if (line.includes(',')) {
      // 5. CSV 逗号分隔（支持双引号字段）
      const cells = parseCsvLine(line);
      source = cells[0] || '';
      target = cells[1] || '';
      category = cells[2] || '';
      note = cells[3] || '';
    }

    source = source.trim();
    target = target.trim();
    category = category.trim();
    note = note.trim();

    if (!source || !target) continue;
    if (isHeaderPair(source, target)) continue;
    if (/^[-:\s]+$/.test(source) && /^[-:\s]+$/.test(target)) continue;

    dedup.set(source.toLowerCase(), {
      id: `paste_${now}_${rowIndex++}`,
      source,
      target,
      category: category || '通用',
      note: note || undefined,
      createdAt: now,
    });
  }

  return Array.from(dedup.values());
}

export interface GlossarySandboxSegment {
  text: string;
  entry?: UserGlossaryEntry;
}

export interface GlossarySandboxResult {
  segments: GlossarySandboxSegment[];
  replacedText: string;
  matchedEntries: UserGlossaryEntry[];
  promptSnippet: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 实时术语匹配引擎（兼容大小写与前后标点剥离，按最长词条优先非重叠匹配）。
 */
export function matchGlossaryInText(text: string, entries: UserGlossaryEntry[]): GlossarySandboxResult {
  if (!text || !entries.length) {
    return {
      segments: text ? [{ text }] : [],
      replacedText: text,
      matchedEntries: [],
      promptSnippet: '',
    };
  }

  const normalizedTerms = entries
    .map((entry) => {
      const cleaned = entry.source.trim().replace(EDGE_PUNCTUATION_RE, '');
      return { entry, cleaned };
    })
    .filter((item) => item.cleaned.length > 0)
    .sort((a, b) => b.cleaned.length - a.cleaned.length);

  interface MatchSpan {
    start: number;
    end: number;
    entry: UserGlossaryEntry;
  }

  const candidates: MatchSpan[] = [];
  for (const { entry, cleaned } of normalizedTerms) {
    const startsWord = /^[A-Za-z0-9_]/.test(cleaned);
    const endsWord = /[A-Za-z0-9_]$/.test(cleaned);
    const pattern = `${startsWord ? '(?<![A-Za-z0-9_])' : ''}${escapeRegExp(cleaned)}${endsWord ? '(?![A-Za-z0-9_])' : ''}`;
    const regex = new RegExp(pattern, 'gi');
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      if (m[0].length === 0) break;
      candidates.push({ start: m.index, end: m.index + m[0].length, entry });
    }
  }

  // 起点升序，同起点按更长跨度优先
  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  const chosen: MatchSpan[] = [];
  let cursor = 0;
  for (const span of candidates) {
    if (span.start >= cursor) {
      chosen.push(span);
      cursor = span.end;
    }
  }

  const segments: GlossarySandboxSegment[] = [];
  let replacedText = '';
  let lastIdx = 0;
  const seenIds = new Set<string>();
  const matchedEntries: UserGlossaryEntry[] = [];

  for (const span of chosen) {
    if (span.start > lastIdx) {
      const plain = text.slice(lastIdx, span.start);
      segments.push({ text: plain });
      replacedText += plain;
    }
    segments.push({ text: text.slice(span.start, span.end), entry: span.entry });
    replacedText += span.entry.target;
    if (!seenIds.has(span.entry.id)) {
      seenIds.add(span.entry.id);
      matchedEntries.push(span.entry);
    }
    lastIdx = span.end;
  }

  if (lastIdx < text.length) {
    const tail = text.slice(lastIdx);
    segments.push({ text: tail });
    replacedText += tail;
  }

  const promptSnippet =
    matchedEntries.length > 0
      ? [
          '[专属术语强制约束] 翻译时必须严格采用以下指定译法，不得擅自改写：',
          ...matchedEntries.map(
            (e) => `- "${e.source}" => "${e.target}"${e.category ? ` [${e.category}]` : ''}${e.note ? `（${e.note}）` : ''}`
          ),
        ].join('\n')
      : '';

  return { segments, replacedText, matchedEntries, promptSnippet };
}

export type GlossaryHealthIssueKind = 'single_char' | 'same_mapping' | 'missing_category' | 'missing_note';

export interface GlossaryHealthIssue {
  kind: GlossaryHealthIssueKind;
  label: string;
  severity: 'high' | 'warn';
}

export interface GlossaryHealthReport {
  issuesById: Map<string, GlossaryHealthIssue[]>;
  issueEntryCount: number;
  counts: {
    singleChar: number;
    sameMapping: number;
    missingMeta: number;
  };
}

/**
 * 扫描术语库潜在质量问题：单字符高风险宽泛规则、source === target 无效映射、缺少备注/分类。
 */
export function analyzeGlossaryHealth(entries: UserGlossaryEntry[]): GlossaryHealthReport {
  const issuesById = new Map<string, GlossaryHealthIssue[]>();
  let singleChar = 0;
  let sameMapping = 0;
  let missingMeta = 0;

  for (const entry of entries) {
    const issues: GlossaryHealthIssue[] = [];
    const src = entry.source.trim();
    const tgt = entry.target.trim();
    if (src.length <= 1) {
      issues.push({ kind: 'single_char', label: '单字符宽泛规则', severity: 'high' });
      singleChar++;
    }
    if (src.toLowerCase() === tgt.toLowerCase()) {
      issues.push({ kind: 'same_mapping', label: '无效映射 (原词=译文)', severity: 'high' });
      sameMapping++;
    }
    const missingCat = !entry.category || !entry.category.trim();
    const missingNote = !entry.note || !entry.note.trim();
    if (missingCat) {
      issues.push({ kind: 'missing_category', label: '缺少分类', severity: 'warn' });
    }
    if (missingNote) {
      issues.push({ kind: 'missing_note', label: '缺少备注', severity: 'warn' });
    }
    if (missingCat || missingNote) {
      missingMeta++;
    }
    if (issues.length > 0) {
      issuesById.set(entry.id, issues);
    }
  }

  return {
    issuesById,
    issueEntryCount: issuesById.size,
    counts: { singleChar, sameMapping, missingMeta },
  };
}

export const GlossaryPanel: React.FC = () => {
  const { isLight } = useAppTheme();
  const { settings, setAnkiSettings } = useSettingsStore();

  const [entries, setEntries] = useState<UserGlossaryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [visibleCount, setVisibleCount] = useState(50);

  // 导入状态与设置
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [isDragging, setIsDragging] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importSummary, setImportSummary] = useState<GlossaryImportSummary | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [showFormatGuide, setShowFormatGuide] = useState(false);

  // 单条编辑/新增模态框
  const [editEntry, setEditEntry] = useState<Partial<UserGlossaryEntry> | null>(null);
  const [isSavingEntry, setIsSavingEntry] = useState(false);

  // 清空确认弹窗
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  // 🧪 术语匹配实时沙盒状态
  const [sandboxText, setSandboxText] = useState('');
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  // 📋 粘贴文本快速导入弹窗状态
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteMode, setPasteMode] = useState<'merge' | 'replace'>('merge');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [isPasteImporting, setIsPasteImporting] = useState(false);

  // 🩺 健康体检与 ☑️ 批量多选治理状态
  const [onlyHealthIssues, setOnlyHealthIssues] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchCategory, setBatchCategory] = useState('');
  const [isBatchBusy, setIsBatchBusy] = useState(false);
  const [batchNotice, setBatchNotice] = useState<string | null>(null);

  // Anki 设置联动状态
  const [ankiEndpoint, setAnkiEndpoint] = useState(
    settings.ankiSettings?.endpoint || 'http://127.0.0.1:8765'
  );
  const [ankiDeck, setAnkiDeck] = useState(
    settings.ankiSettings?.deckName || 'Catwalk Vocabulary'
  );
  const [ankiAutoStar, setAnkiAutoStar] = useState(
    settings.ankiSettings?.autoSyncOnStar || false
  );
  const [ankiStatus, setAnkiStatus] = useState<AnkiCheckResult | null>(null);
  const [checkingAnki, setCheckingAnki] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // 加载术语库
  const loadGlossary = async () => {
    setLoading(true);
    setOperationError(null);
    try {
      const list = await cmdGetCustomGlossary();
      const safeList = list || [];
      setEntries(safeList);
      setSelectedIds((prev) => {
        if (prev.size === 0) return prev;
        const validIds = new Set(safeList.map((item) => item.id));
        const next = new Set<string>();
        prev.forEach((id) => {
          if (validIds.has(id)) next.add(id);
        });
        return next;
      });
    } catch (err) {
      setOperationError(`读取术语库失败：${String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadGlossary();
  }, []);

  // 提取所有分类供筛选
  const categories = useMemo(() => {
    const set = new Set<string>();
    entries.forEach((e) => {
      if (e.category && e.category.trim()) {
        set.add(e.category.trim());
      }
    });
    return Array.from(set);
  }, [entries]);

  // 🩺 术语健康体检报告
  const healthReport = useMemo(() => analyzeGlossaryHealth(entries), [entries]);

  // 🧪 术语匹配沙盒实时计算
  const sandboxResult = useMemo(
    () => matchGlossaryInText(sandboxText, entries),
    [sandboxText, entries]
  );

  // 📋 粘贴文本实时解析预览
  const pasteParsedEntries = useMemo(() => parsePastedGlossaryText(pasteText), [pasteText]);

  // 过滤后的列表
  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((e) => {
      if (onlyHealthIssues && !healthReport.issuesById.has(e.id)) {
        return false;
      }
      if (selectedCategory !== 'all' && e.category !== selectedCategory) {
        return false;
      }
      if (!q) return true;
      return (
        e.source.toLowerCase().includes(q) ||
        e.target.toLowerCase().includes(q) ||
        (e.category && e.category.toLowerCase().includes(q)) ||
        (e.note && e.note.toLowerCase().includes(q))
      );
    });
  }, [entries, selectedCategory, searchQuery, onlyHealthIssues, healthReport]);

  const visibleEntries = useMemo(
    () => filteredEntries.slice(0, visibleCount),
    [filteredEntries, visibleCount]
  );

  const allFilteredSelected =
    filteredEntries.length > 0 && filteredEntries.every((entry) => selectedIds.has(entry.id));

  const toggleSelectAll = () => {
    if (allFilteredSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredEntries.forEach((e) => next.delete(e.id));
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        filteredEntries.forEach((e) => next.add(e.id));
        return next;
      });
    }
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatchDelete = async () => {
    if (selectedIds.size === 0 || isBatchBusy) return;
    setIsBatchBusy(true);
    setOperationError(null);
    setBatchNotice(null);
    const idsToDelete = Array.from(selectedIds);
    try {
      let deletedCount = 0;
      for (const id of idsToDelete) {
        await cmdDeleteCustomGlossaryEntry(id);
        deletedCount++;
      }
      setSelectedIds(new Set());
      setEntries((prev) => prev.filter((e) => !idsToDelete.includes(e.id)));
      setBatchNotice(`已批量删除 ${deletedCount} 条术语词条`);
    } catch (err) {
      setOperationError(`批量删除失败：${String(err)}`);
    } finally {
      setIsBatchBusy(false);
    }
  };

  const handleBatchUpdateCategory = async () => {
    const targetCategory = batchCategory.trim();
    if (selectedIds.size === 0 || !targetCategory || isBatchBusy) return;
    setIsBatchBusy(true);
    setOperationError(null);
    setBatchNotice(null);
    const selectedEntries = entries.filter((e) => selectedIds.has(e.id));
    try {
      for (const entry of selectedEntries) {
        await cmdUpsertCustomGlossaryEntry({
          ...entry,
          category: targetCategory,
        });
      }
      setBatchCategory('');
      setSelectedIds(new Set());
      await loadGlossary();
      setBatchNotice(`已将 ${selectedEntries.length} 条词条分类更新为「${targetCategory}」`);
    } catch (err) {
      setOperationError(`批量修改分类失败：${String(err)}`);
    } finally {
      setIsBatchBusy(false);
    }
  };

  const handlePasteImport = async () => {
    if (isPasteImporting) return;
    if (pasteParsedEntries.length === 0) {
      setPasteError('未识别到有效词条，请检查粘贴格式（支持 Markdown 表格 / CSV / TSV / 原词 -> 译文）');
      return;
    }
    setIsPasteImporting(true);
    setPasteError(null);
    setImportError(null);
    try {
      const summary = await cmdImportCustomGlossary(pasteParsedEntries, pasteMode);
      setImportSummary(summary);
      setShowPasteModal(false);
      setPasteText('');
      await loadGlossary();
    } catch (err: any) {
      setPasteError(typeof err === 'string' ? err : err?.message || '粘贴导入失败，请重试');
    } finally {
      setIsPasteImporting(false);
    }
  };

  const handleCopyPromptSnippet = async () => {
    if (!sandboxResult.promptSnippet) return;
    try {
      await navigator.clipboard?.writeText?.(sandboxResult.promptSnippet);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      setOperationError('复制 LLM 术语约束片段失败');
    }
  };

  // 处理文件拖拽解析并导入
  const processFile = async (file: File) => {
    if (isImporting) return;
    setIsImporting(true);
    setImportSummary(null);
    setImportError(null);

    const ext = file.name.split('.').pop()?.toLowerCase() || '';

    try {
      if (ext === 'xlsx' || ext === 'xls') {
        const XLSX = await import('xlsx');
        // Excel 格式：在前端使用 xlsx 解析为结构化条目
        const buffer = await file.arrayBuffer();
        const workbook = XLSX.read(buffer, { type: 'array' });
        const firstSheetName = workbook.SheetNames[0];
        if (!firstSheetName) {
          throw new Error('Excel 文件中没有找到工作表');
        }
        const sheet = workbook.Sheets[firstSheetName];
        const rawData: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1 });
        if (!rawData || rawData.length === 0) {
          throw new Error('Excel 表格为空');
        }

        // 智能探查表头位置与列映射
        let sourceCol = 0;
        let targetCol = 1;
        let categoryCol = -1;
        let noteCol = -1;
        let startRow = 0;

        const headerRow = rawData[0];
        if (headerRow && Array.isArray(headerRow)) {
          headerRow.forEach((cell, idx) => {
            const str = String(cell || '').trim().toLowerCase();
            if (['source', '原词', '英文', '源语言', 'term', 'key'].includes(str)) {
              sourceCol = idx;
              startRow = 1;
            } else if (['target', '译文', '中文', '目标语言', 'translation', 'value'].includes(str)) {
              targetCol = idx;
              startRow = 1;
            } else if (['category', '分类', '类别', 'tag', '标签'].includes(str)) {
              categoryCol = idx;
              startRow = 1;
            } else if (['note', '备注', '说明', 'context', '释义'].includes(str)) {
              noteCol = idx;
              startRow = 1;
            }
          });
        }

        const parsedEntries: UserGlossaryEntry[] = [];
        const now = Date.now();
        for (let i = startRow; i < rawData.length; i++) {
          const row = rawData[i];
          if (!row || !Array.isArray(row)) continue;
          const src = String(row[sourceCol] ?? '').trim();
          const tgt = String(row[targetCol] ?? '').trim();
          if (!src || !tgt) continue;

          const cat = categoryCol >= 0 ? String(row[categoryCol] || '').trim() : '通用';
          const note = noteCol >= 0 ? String(row[noteCol] || '').trim() : undefined;

          parsedEntries.push({
            id: `entry_${now}_${i}`,
            source: src,
            target: tgt,
            category: cat || '通用',
            note: note || undefined,
            createdAt: now,
          });
        }

        if (parsedEntries.length === 0) {
          throw new Error('未能从 Excel 中识别出有效的原词和译文列');
        }

        const summary = await cmdImportCustomGlossary(parsedEntries, importMode);
        setImportSummary(summary);
      } else if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
        const text = await file.text();
        const parsed = await cmdParseGlossaryText(text, ext === 'txt' ? 'txt' : 'csv');
        if (parsed.length === 0) {
          throw new Error('未能从文件中识别出有效的术语条目');
        }
        const summary = await cmdImportCustomGlossary(parsed, importMode);
        setImportSummary(summary);
      } else {
        throw new Error('不支持的文件格式，请导入 .xlsx, .csv, .tsv 或 .txt 文件');
      }

      // 刷新列表
      await loadGlossary();
    } catch (err: any) {
      console.error('Import error:', err);
      setImportError(typeof err === 'string' ? err : err?.message || '导入文件时发生错误');
    } finally {
      setIsImporting(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      processFile(e.target.files[0]);
      e.target.value = '';
    }
  };

  // 保存单个条目（新增或修改）
  const handleSaveEntry = async () => {
    if (!editEntry || !editEntry.source?.trim() || !editEntry.target?.trim()) return;
    setIsSavingEntry(true);
    setOperationError(null);
    try {
      const entry: UserGlossaryEntry = {
        id: editEntry.id || `entry_${Date.now()}`,
        source: editEntry.source.trim(),
        target: editEntry.target.trim(),
        category: editEntry.category?.trim() || '通用',
        note: editEntry.note?.trim() || undefined,
        createdAt: editEntry.createdAt || Date.now(),
      };
      await cmdUpsertCustomGlossaryEntry(entry);
      setEditEntry(null);
      await loadGlossary();
    } catch (err) {
      setOperationError(`保存词条失败：${String(err)}`);
    } finally {
      setIsSavingEntry(false);
    }
  };

  // 删除单个条目
  const handleDeleteEntry = async (id: string) => {
    setOperationError(null);
    try {
      await cmdDeleteCustomGlossaryEntry(id);
      setEntries((prev) => prev.filter((e) => e.id !== id));
      setSelectedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    } catch (err) {
      setOperationError(`删除词条失败：${String(err)}`);
    }
  };

  // 清空全部
  const handleClearAll = async () => {
    setOperationError(null);
    try {
      await cmdClearCustomGlossary();
      setEntries([]);
      setSelectedIds(new Set());
      setShowClearConfirm(false);
    } catch (err) {
      setOperationError(`清空术语库失败：${String(err)}`);
    }
  };

  // 导出
  const handleExport = async (format: 'csv' | 'json') => {
    setOperationError(null);
    try {
      const content = format === 'json' ? JSON.stringify(entries, null, 2) : await cmdExportCustomGlossary();
      const mime = format === 'json' ? 'application/json' : 'text/csv;charset=utf-8;';
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.setAttribute('href', url);
      link.setAttribute('download', `catwalk_glossary_${Date.now()}.${format}`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      setOperationError(`导出失败：${String(err)}`);
    }
  };

  // 下载示例 CSV 模板
  const handleDownloadSampleCsv = () => {
    const sample = `source,target,category,note\nPrincipled BSDF,原理化 BSDF,Blender,通用物理着色器核心节点\nRoughness,粗糙度,CG/3D,微表面粗糙程度参数\nCurvature,曲率图,Substance,贴图烘焙曲率信息\nNavMesh Surface,NavMesh 表面,Unity,寻路网格计算组件\n`;
    const blob = new Blob([sample], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', 'catwalk_glossary_template.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // 测试 Anki 连接
  const testAnkiConnection = async () => {
    setCheckingAnki(true);
    try {
      const res = await cmdAnkiCheckConnection(ankiEndpoint);
      setAnkiStatus(res);
    } catch (err: any) {
      setAnkiStatus({
        connected: false,
        version: 0,
        decks: [],
        models: [],
        message: typeof err === 'string' ? err : err?.message || '连接失败',
      });
    } finally {
      setCheckingAnki(false);
    }
  };

  const handleSaveAnkiConfig = () => {
    setAnkiSettings({
      endpoint: ankiEndpoint,
      deckName: ankiDeck,
      autoSyncOnStar: ankiAutoStar,
    });
  };

  const errorNotice = operationError && (
    <p role="alert" className="rounded-xl border border-rose-400/40 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
      {operationError}
    </p>
  );

  return (
    <div className="space-y-6">
      {!editEntry && !showClearConfirm && errorNotice}
      {/* 1. 头部介绍与术语库能力说明 */}
      <div
        className={`settings-glass-card p-5 ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pb-4 border-slate-200 dark:border-white/10">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 rounded-xl bg-blue-500/15 text-blue-500 shrink-0">
              <BookOpen className="h-6 w-6" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h2 className="text-base font-bold">📚 专业术语库与团队词表</h2>
                <span
                  className={`text-[11px] font-mono px-2 py-0.5 rounded-full font-bold border ${
                    isLight
                      ? 'bg-blue-100 text-blue-800 border-blue-200'
                      : 'bg-blue-500/20 text-blue-400 border-blue-500/30'
                  }`}
                >
                  {entries.length} 条已生效
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 leading-relaxed">
                单词享{' '}
                <span className="font-semibold text-blue-500">Tier 0.5 优先命中</span>
                ，长句自动注入 AI 强制统一译法
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => { setOperationError(null); setEditEntry({ source: '', target: '', category: '通用' }); }}
              className="flex items-center space-x-1.5 px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs shadow-sm transition cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建词条</span>
            </button>

            <button
              type="button"
              data-testid="glossary-paste-import-btn"
              onClick={() => {
                setPasteMode(importMode);
                setPasteError(null);
                setShowPasteModal(true);
              }}
              className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                isLight
                  ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-300'
                  : 'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border-emerald-500/35'
              }`}
              title="直接粘贴 Markdown 表格、CSV、TSV 或箭头映射文本批量导入"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              <span>粘贴文本导入</span>
            </button>

            <button
              type="button"
              onClick={() => setShowFormatGuide(!showFormatGuide)}
              className={`flex items-center space-x-1 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                isLight
                  ? 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'
                  : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-white/15'
              }`}
              title="查看支持的文件格式与导入规范"
            >
              <HelpCircle className="h-3.5 w-3.5 text-blue-500" />
              <span>格式指引</span>
            </button>
          </div>
        </div>

        {/* 格式参考与模板卡片 */}
        {showFormatGuide && (
          <div
            className={`mt-4 p-4 rounded-xl border text-xs space-y-3 animate-in fade-in duration-150 ${
              isLight ? 'bg-blue-50/50 border-blue-200 text-slate-700' : 'bg-blue-950/20 border-blue-800/40 text-zinc-200'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="font-bold flex items-center gap-1.5 text-blue-600 dark:text-blue-400">
                <Sparkles className="h-4 w-4" />
                <span>支持的导入文件格式与模板示例</span>
              </span>
              <button
                type="button"
                onClick={handleDownloadSampleCsv}
                className="flex items-center space-x-1 text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer"
              >
                <Download className="h-3 w-3" />
                <span>下载标准 CSV 模板</span>
              </button>
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-2.5 text-[11px]">
              <div className="p-2.5 rounded-lg border bg-white/60 dark:bg-black/30 border-blue-300/30 space-y-1">
                <div className="font-semibold text-blue-500">1. Excel (.xlsx / .xls)</div>
                <div className="text-slate-500 dark:text-zinc-400">
                  首行支持表头（原词/译文/分类/备注），或前两列直接填写
                </div>
              </div>
              <div className="p-2.5 rounded-lg border bg-white/60 dark:bg-black/30 border-blue-300/30 space-y-1">
                <div className="font-semibold text-emerald-500">2. CSV / TSV 文件</div>
                <div className="text-slate-500 dark:text-zinc-400">
                  标准逗号或制表符分隔，支持 UTF-8 编码
                </div>
              </div>
              <div className="p-2.5 rounded-lg border bg-white/60 dark:bg-black/30 border-blue-300/30 space-y-1">
                <div className="font-semibold text-amber-500">3. 纯文本 (.txt)</div>
                <div className="text-slate-500 dark:text-zinc-400">
                  每行一条，如 <code className="font-mono">Roughness = 粗糙度</code> 或{' '}
                  <code className="font-mono">IOR -&gt; 折射率</code>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 2. 万能拖拽导入区 */}
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-700 dark:text-zinc-300 flex items-center gap-1.5">
              <Upload className="h-3.5 w-3.5 text-blue-500" />
              <span>拖拽导入术语表</span>
            </span>

            <div className="flex items-center space-x-2">
              <span className="text-slate-500 dark:text-zinc-400">导入策略:</span>
              <div className="inline-flex rounded-lg border border-slate-300 dark:border-white/15 p-0.5 text-[11px] bg-slate-100 dark:bg-zinc-800">
                <button
                  type="button"
                  onClick={() => setImportMode('merge')}
                  className={`px-2.5 py-0.5 rounded-md font-medium transition cursor-pointer ${
                    importMode === 'merge'
                      ? 'bg-white dark:bg-zinc-700 text-blue-600 dark:text-blue-400 shadow-xs font-bold'
                      : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                  }`}
                >
                  增量合并 (Merge)
                </button>
                <button
                  type="button"
                  onClick={() => setImportMode('replace')}
                  className={`px-2.5 py-0.5 rounded-md font-medium transition cursor-pointer ${
                    importMode === 'replace'
                      ? 'bg-white dark:bg-zinc-700 text-rose-600 dark:text-rose-400 shadow-xs font-bold'
                      : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                  }`}
                  title="清空当前所有词条，完全替换为新导入内容"
                >
                  完全替换 (Replace)
                </button>
              </div>
            </div>
          </div>

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            className={`border-2 border-dashed rounded-2xl p-6 text-center transition cursor-pointer select-none ${
              isDragging
                ? 'border-blue-500 bg-blue-500/10'
                : isLight
                ? 'border-slate-300 hover:border-blue-500/60 bg-slate-50/70 hover:bg-slate-50'
                : 'border-white/15 hover:border-blue-500/50 bg-zinc-800/30 hover:bg-zinc-800/50'
            }`}
          >
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileChange}
              accept=".xlsx,.xls,.csv,.tsv,.txt"
              className="hidden"
            />
            <div className="flex flex-col items-center justify-center space-y-2">
              <div className="p-3 rounded-full bg-blue-500/15 text-blue-500">
                {isImporting ? (
                  <RefreshCw className="h-6 w-6 animate-spin" />
                ) : (
                  <FileSpreadsheet className="h-6 w-6" />
                )}
              </div>
              <div className="space-y-0.5">
                <p className="text-xs font-bold text-slate-700 dark:text-zinc-200">
                  {isImporting
                    ? '正在解析并导入术语数据...'
                    : '拖拽 Excel (.xlsx) 或 CSV / TSV / TXT 文件至此处，或点击浏览'}
                </p>
                <p className="text-[11px] text-slate-400 dark:text-zinc-500">
                  支持 Excel 与纯文本，快速解析术语表
                </p>
              </div>
            </div>
          </div>

          {/* 导入结果反馈提示 */}
          {importSummary && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 text-xs flex items-center justify-between animate-in fade-in duration-150">
              <div className="flex items-center space-x-2">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  🎉 导入成功！共解析 {importSummary.totalParsed} 条，新增 {importSummary.added}{' '}
                  条，更新 {importSummary.updated} 条，当前词库总计 {importSummary.totalAfter} 条。
                </span>
              </div>
              <button
                type="button"
                onClick={() => setImportSummary(null)}
                className="p-1 hover:bg-emerald-500/20 rounded cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {importError && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-500 text-xs flex items-center justify-between animate-in fade-in duration-150">
              <div className="flex items-center space-x-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{importError}</span>
              </div>
              <button
                type="button"
                onClick={() => setImportError(null)}
                className="p-1 hover:bg-rose-500/20 rounded cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 2.5 🧪 术语匹配实时沙盒 */}
      <div
        data-testid="glossary-sandbox-card"
        className={`settings-glass-card p-5 space-y-3.5 ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-violet-500/15 text-violet-500 shrink-0">
              <FlaskConical className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold">🧪 术语匹配实时沙盒</h3>
                {sandboxText.trim() && (
                  <span
                    data-testid="glossary-sandbox-hit-count"
                    className={`text-[10.5px] font-mono px-2 py-0.5 rounded-full font-bold border ${
                      sandboxResult.matchedEntries.length > 0
                        ? isLight
                          ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                          : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/35'
                        : isLight
                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                        : 'bg-zinc-800 text-zinc-400 border-white/10'
                    }`}
                  >
                    命中 {sandboxResult.matchedEntries.length} 条术语
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                实时验证术语匹配与替换效果，预览 AI 强制约束片段
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 self-start sm:self-auto">
            <button
              type="button"
              data-testid="glossary-sandbox-sample-btn"
              onClick={() => setSandboxText(GLOSSARY_SANDBOX_SAMPLE)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                isLight
                  ? 'bg-violet-50 hover:bg-violet-100 text-violet-700 border-violet-200'
                  : 'bg-violet-500/15 hover:bg-violet-500/25 text-violet-300 border-violet-500/30'
              }`}
            >
              填入示例 CG 句
            </button>
            {sandboxText && (
              <button
                type="button"
                onClick={() => setSandboxText('')}
                className={`px-2 py-1 rounded-lg text-[11px] font-medium border transition cursor-pointer ${
                  isLight
                    ? 'bg-slate-100 hover:bg-slate-200 text-slate-600 border-slate-200'
                    : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border-white/10'
                }`}
              >
                清空
              </button>
            )}
          </div>
        </div>

        <textarea
          rows={2}
          data-testid="glossary-sandbox-input"
          value={sandboxText}
          onChange={(e) => setSandboxText(e.target.value)}
          placeholder="输入待测文本（例如：Connect Normal Map to Principled BSDF Roughness:），实时检验术语命中..."
          className={`w-full px-3.5 py-2.5 rounded-xl border text-xs outline-none resize-y transition font-mono ${
            isLight
              ? 'bg-slate-50/90 border-slate-300 text-slate-800 focus:border-violet-500'
              : 'bg-zinc-900/60 border-white/10 text-zinc-100 focus:border-violet-400'
          }`}
        />

        {sandboxText.trim() && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
            <div
              className={`rounded-xl border p-3 space-y-2 ${
                isLight ? 'bg-slate-50/80 border-slate-200' : 'bg-zinc-900/45 border-white/10'
              }`}
            >
              <div className="text-[11px] font-semibold text-slate-500 dark:text-zinc-400">
                命中高亮与模拟替换预览
              </div>
              <div
                data-testid="glossary-sandbox-highlighted"
                className="leading-relaxed break-words font-mono text-[11.5px]"
              >
                {sandboxResult.segments.map((seg, idx) =>
                  seg.entry ? (
                    <mark
                      key={idx}
                      title={`${seg.entry.source} → ${seg.entry.target}`}
                      className={`px-1 py-0.5 rounded font-bold ${
                        isLight
                          ? 'bg-violet-100 text-violet-900 border border-violet-300/70'
                          : 'bg-violet-500/30 text-violet-200 border border-violet-400/40'
                      }`}
                    >
                      {seg.text}
                    </mark>
                  ) : (
                    <span key={idx}>{seg.text}</span>
                  )
                )}
              </div>

              <div
                className={`pt-2 border-t text-[11.5px] leading-relaxed break-words ${
                  isLight ? 'border-slate-200 text-emerald-800' : 'border-white/10 text-emerald-300'
                }`}
              >
                <span className="text-[10px] font-semibold uppercase tracking-wide opacity-75 mr-1.5">
                  模拟替换:
                </span>
                <span data-testid="glossary-sandbox-replaced">{sandboxResult.replacedText}</span>
              </div>
            </div>

            <div
              className={`rounded-xl border p-3 space-y-2 ${
                isLight ? 'bg-slate-50/80 border-slate-200' : 'bg-zinc-900/45 border-white/10'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-slate-500 dark:text-zinc-400">
                  LLM 术语强制约束片段预览
                </span>
                {sandboxResult.promptSnippet && (
                  <button
                    type="button"
                    onClick={handleCopyPromptSnippet}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] font-medium border transition cursor-pointer ${
                      isLight
                        ? 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                        : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-white/10'
                    }`}
                  >
                    {copiedPrompt ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedPrompt ? '已复制' : '复制片段'}</span>
                  </button>
                )}
              </div>
              {sandboxResult.promptSnippet ? (
                <pre
                  data-testid="glossary-sandbox-prompt"
                  className={`text-[11px] font-mono whitespace-pre-wrap break-words rounded-lg p-2.5 border leading-relaxed ${
                    isLight
                      ? 'bg-white border-slate-200 text-slate-700'
                      : 'bg-black/30 border-white/10 text-zinc-200'
                  }`}
                >
                  {sandboxResult.promptSnippet}
                </pre>
              ) : (
                <div className="text-[11px] text-slate-400 dark:text-zinc-500 py-3">
                  当前句子未命中任何专属术语词条
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 3. 词库浏览与管理操作栏 */}
      <div
        className={`settings-glass-card p-5 space-y-4 ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          {/* 搜索与分类 */}
          <div className="flex flex-wrap items-center gap-2.5 flex-1">
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search
                className={`absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 ${
                  isLight ? 'text-slate-400' : 'text-zinc-500'
                }`}
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索原词、译文、分类或备注..."
                className={`w-full pl-9 pr-3 py-1.5 rounded-xl text-xs border outline-none transition ${
                  isLight
                    ? 'bg-slate-50 border-slate-300 text-slate-800 focus:border-blue-500'
                    : 'bg-zinc-800/60 border-white/10 text-zinc-100 focus:border-blue-500'
                }`}
              />
            </div>

            {/* 分类筛选器 */}
            {categories.length > 0 && (
              <GlassSelect
                value={selectedCategory}
                onChange={setSelectedCategory}
                size="sm"
                menuMinWidth={160}
                options={[
                  { value: 'all', label: `所有分类 (${entries.length})` },
                  ...categories.map((c) => ({ value: c, label: c })),
                ]}
              />
            )}

            {/* 🩺 术语健康体检切换 */}
            <button
              type="button"
              data-testid="glossary-health-toggle"
              aria-pressed={onlyHealthIssues}
              onClick={() => setOnlyHealthIssues((prev) => !prev)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer shrink-0 ${
                onlyHealthIssues
                  ? 'bg-amber-500 text-white border-amber-500 shadow-xs'
                  : healthReport.issueEntryCount > 0
                  ? isLight
                    ? 'bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-300'
                    : 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border-amber-500/35'
                  : isLight
                  ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-200'
                  : 'bg-emerald-500/15 hover:bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
              }`}
              title="扫描单字符高风险规则、原词与译文相同、缺少分类或备注的问题词条"
            >
              <Stethoscope className="h-3.5 w-3.5" />
              <span>
                {healthReport.issueEntryCount > 0
                  ? `健康体检 (${healthReport.issueEntryCount})`
                  : '健康体检 · 全部健康'}
              </span>
            </button>
          </div>

          {/* 批量与导出按钮 */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => handleExport('csv')}
              disabled={entries.length === 0}
              className={`flex items-center space-x-1 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer disabled:opacity-40 ${
                isLight
                  ? 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                  : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-white/15'
              }`}
              title="导出当前术语库为 CSV"
            >
              <Download className="h-3.5 w-3.5 text-blue-500" />
              <span>导出 CSV</span>
            </button>

            <button
              type="button"
              onClick={() => handleExport('json')}
              disabled={entries.length === 0}
              className={`flex items-center space-x-1 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer disabled:opacity-40 ${
                isLight
                  ? 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                  : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-white/15'
              }`}
              title="导出当前术语库为 JSON"
            >
              <Download className="h-3.5 w-3.5 text-emerald-500" />
              <span>导出 JSON</span>
            </button>

            {entries.length > 0 && (
              <button
                type="button"
                onClick={() => { setOperationError(null); setShowClearConfirm(true); }}
                className="flex items-center space-x-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold text-rose-500 hover:bg-rose-500/10 border border-rose-500/30 transition cursor-pointer"
                title="清空全部自定义术语库"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>清空</span>
              </button>
            )}
          </div>
        </div>

        {/* 🩺 健康体检摘要栏 */}
        {onlyHealthIssues && (
          <div
            data-testid="glossary-health-summary"
            className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border text-xs ${
              isLight
                ? 'bg-amber-50/90 border-amber-200 text-amber-900'
                : 'bg-amber-950/30 border-amber-500/30 text-amber-200'
            }`}
          >
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-bold">🩺 体检筛选已开启：</span>
              <span>单字符高风险：{healthReport.counts.singleChar}</span>
              <span>无效映射 (原词=译文)：{healthReport.counts.sameMapping}</span>
              <span>缺少分类/备注：{healthReport.counts.missingMeta}</span>
            </div>
            <button
              type="button"
              onClick={() => setOnlyHealthIssues(false)}
              className="text-[11px] font-semibold underline underline-offset-2 cursor-pointer"
            >
              显示全部词条
            </button>
          </div>
        )}

        {/* 批量操作结果通知 */}
        {batchNotice && (
          <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 text-xs flex items-center justify-between">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{batchNotice}</span>
            </div>
            <button
              type="button"
              onClick={() => setBatchNotice(null)}
              className="p-0.5 hover:bg-emerald-500/20 rounded cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* ☑️ 内联批量管理工具条 */}
        {selectedIds.size > 0 && (
          <div
            data-testid="glossary-batch-bar"
            className={`flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl border text-xs ${
              isLight
                ? 'bg-blue-50/90 border-blue-200 text-blue-900'
                : 'bg-blue-950/35 border-blue-500/35 text-blue-100'
            }`}
          >
            <div className="flex items-center gap-2 font-semibold">
              <span>已选中 {selectedIds.size} 条词条</span>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-[11px] font-normal underline underline-offset-2 opacity-80 hover:opacity-100 cursor-pointer"
              >
                取消选择
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <Tag className="h-3.5 w-3.5 text-blue-500 shrink-0" />
                <input
                  type="text"
                  data-testid="glossary-batch-category-input"
                  value={batchCategory}
                  onChange={(e) => setBatchCategory(e.target.value)}
                  placeholder="目标分类，如 Blender"
                  className={`w-36 px-2.5 py-1 rounded-lg border text-xs outline-none ${
                    isLight
                      ? 'bg-white border-blue-300 text-slate-800 focus:border-blue-500'
                      : 'bg-zinc-900/70 border-blue-400/30 text-zinc-100 focus:border-blue-400'
                  }`}
                />
                <button
                  type="button"
                  data-testid="glossary-batch-category-btn"
                  onClick={handleBatchUpdateCategory}
                  disabled={!batchCategory.trim() || isBatchBusy}
                  className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs transition cursor-pointer disabled:opacity-40"
                >
                  批量改分类
                </button>
              </div>

              <button
                type="button"
                data-testid="glossary-batch-delete-btn"
                onClick={handleBatchDelete}
                disabled={isBatchBusy}
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold text-xs transition cursor-pointer disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>批量删除 ({selectedIds.size})</span>
              </button>
            </div>
          </div>
        )}

        {/* 词条列表表格 */}
        <div className="rounded-xl border border-slate-200 dark:border-white/10 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr
                  className={`border-b font-semibold ${
                    isLight
                      ? 'bg-slate-100/80 border-slate-200 text-slate-700'
                      : 'bg-zinc-800/80 border-white/10 text-zinc-300'
                  }`}
                >
                  <th className="py-2.5 pl-3 pr-1 w-9">
                    <input
                      type="checkbox"
                      data-testid="glossary-select-all"
                      aria-label="全选当前列表词条"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAll}
                      disabled={filteredEntries.length === 0}
                      className="h-3.5 w-3.5 rounded accent-blue-600 cursor-pointer align-middle"
                    />
                  </th>
                  <th className="py-2.5 px-4 w-1/3 whitespace-nowrap">原词 (Source)</th>
                  <th className="py-2.5 px-4 w-1/3 whitespace-nowrap">译文 (Target)</th>
                  <th className="py-2.5 px-4 w-28 whitespace-nowrap">分类</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">备注</th>
                  <th className="py-2.5 px-4 w-20 text-right whitespace-nowrap">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-white/5">
                {visibleEntries.map((entry) => {
                  const isSelected = selectedIds.has(entry.id);
                  const rowIssues = healthReport.issuesById.get(entry.id) || [];
                  return (
                    <tr
                      key={entry.id}
                      className={`transition-colors ${
                        isSelected
                          ? isLight
                            ? 'bg-blue-50/70'
                            : 'bg-blue-500/10'
                          : isLight
                          ? 'hover:bg-slate-50'
                          : 'hover:bg-white/[0.02]'
                      }`}
                    >
                      <td className="py-2.5 pl-3 pr-1">
                        <input
                          type="checkbox"
                          data-testid={`glossary-select-row-${entry.id}`}
                          aria-label={`选择词条 ${entry.source}`}
                          checked={isSelected}
                          onChange={() => toggleSelectRow(entry.id)}
                          className="h-3.5 w-3.5 rounded accent-blue-600 cursor-pointer align-middle"
                        />
                      </td>
                      <td className="py-2.5 px-4 font-bold text-blue-600 dark:text-blue-400 select-text">
                        <div>{entry.source}</div>
                        {onlyHealthIssues && rowIssues.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {rowIssues.map((issue) => (
                              <span
                                key={issue.kind}
                                className={`inline-block px-1.5 py-0.5 rounded text-[9.5px] font-semibold border ${
                                  issue.severity === 'high'
                                    ? isLight
                                      ? 'bg-rose-50 text-rose-700 border-rose-200'
                                      : 'bg-rose-500/20 text-rose-300 border-rose-500/35'
                                    : isLight
                                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                                    : 'bg-amber-500/20 text-amber-300 border-amber-500/35'
                                }`}
                              >
                                {issue.label}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-800 dark:text-zinc-200 select-text">
                        {entry.target}
                      </td>
                      <td className="py-2.5 px-4">
                        <span
                          className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-mono font-medium ${
                            isLight
                              ? 'bg-slate-200/80 text-slate-700'
                              : 'bg-zinc-800 text-zinc-300'
                          }`}
                        >
                          {entry.category || '通用'}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-slate-400 dark:text-zinc-500 text-[11px] truncate max-w-xs">
                        {entry.note || '-'}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <div className="flex items-center justify-end space-x-1.5">
                          <button
                            type="button"
                            onClick={() => { setOperationError(null); setEditEntry({ ...entry }); }}
                            className="p-1 rounded hover:bg-blue-500/10 text-blue-500 cursor-pointer"
                            title="编辑词条"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteEntry(entry.id)}
                            className="p-1 rounded hover:bg-rose-500/10 text-rose-500 cursor-pointer"
                            title="删除词条"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* 空状态提示 */}
          {filteredEntries.length === 0 && (
            <div className="py-12 text-center text-slate-400 dark:text-zinc-500 space-y-2">
              <BookOpen className="h-8 w-8 mx-auto opacity-30" />
              <p className="text-xs">
                {onlyHealthIssues
                  ? '🎉 恭喜！未发现需要优化的问题词条'
                  : searchQuery || selectedCategory !== 'all'
                  ? '未搜索到匹配的术语词条'
                  : '暂无自定义术语条目，可通过上方拖拽导入或点击新建'}
              </p>
            </div>
          )}

          {/* 加载更多按钮 */}
          {filteredEntries.length > visibleCount && (
            <div className="p-3 text-center border-t border-slate-200 dark:border-white/10 bg-slate-50/50 dark:bg-zinc-900/30">
              <button
                type="button"
                onClick={() => setVisibleCount((prev) => prev + 50)}
                className="text-xs text-blue-500 hover:underline font-semibold cursor-pointer"
              >
                加载更多词条 (已展示 {visibleCount} / 共 {filteredEntries.length} 条)
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 4. AnkiConnect 本地同步联动卡片 */}
      <div
        className={`settings-glass-card p-5 space-y-4 ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3 border-slate-200 dark:border-white/10">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-purple-500/15 text-purple-500 shrink-0">
              <GraduationCap className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold flex flex-wrap items-center gap-1.5">
                <span>AnkiConnect 本地联动设置</span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-500/15 text-purple-400 font-mono">
                  插件 2055492159
                </span>
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                配置生词本直连端口与收藏自动同步
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2 shrink-0">
            <button
              type="button"
              onClick={testAnkiConnection}
              disabled={checkingAnki}
              className={`flex items-center space-x-1 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                isLight
                  ? 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                  : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-white/15'
              }`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checkingAnki ? 'animate-spin' : ''}`} />
              <span>测试连接</span>
            </button>

            <button
              type="button"
              onClick={handleSaveAnkiConfig}
              className="px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs shadow-sm transition cursor-pointer"
            >
              保存 Anki 配置
            </button>
          </div>
        </div>

        {ankiStatus && (
          <div
            className={`p-3 rounded-xl border text-xs flex items-center space-x-2 ${
              ankiStatus.connected
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-500'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-500'
            }`}
          >
            {ankiStatus.connected ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0" />
            )}
            <span>
              {ankiStatus.connected
                ? `连接成功！AnkiConnect 版本: v${ankiStatus.version}，已发现 ${ankiStatus.decks.length} 个本地牌组`
                : `连接失败: ${ankiStatus.message || '请确认本地已启动 Anki 并安装 AnkiConnect 插件'}`}
            </span>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="space-y-1.5">
            <label className="font-semibold text-slate-700 dark:text-zinc-300">
              AnkiConnect 服务地址
            </label>
            <input
              type="text"
              value={ankiEndpoint}
              onChange={(e) => setAnkiEndpoint(e.target.value)}
              placeholder="http://127.0.0.1:8765"
              className={`w-full px-3 py-2 rounded-xl border text-xs outline-none font-mono ${
                isLight
                  ? 'bg-slate-50 border-slate-300 text-slate-800'
                  : 'bg-zinc-800/60 border-white/10 text-zinc-100'
              }`}
            />
          </div>

          <div className="space-y-1.5">
            <label className="font-semibold text-slate-700 dark:text-zinc-300">
              默认生词同步牌组 (Deck Name)
            </label>
            <input
              type="text"
              value={ankiDeck}
              onChange={(e) => setAnkiDeck(e.target.value)}
              placeholder="例如: Catwalk Vocabulary"
              className={`w-full px-3 py-2 rounded-xl border text-xs outline-none ${
                isLight
                  ? 'bg-slate-50 border-slate-300 text-slate-800'
                  : 'bg-zinc-800/60 border-white/10 text-zinc-100'
              }`}
            />
          </div>
        </div>

        <div className="pt-2 flex items-center justify-between border-t border-slate-200 dark:border-white/10">
          <div>
            <div className="text-xs font-semibold text-slate-800 dark:text-zinc-200">
              ⭐ 点亮收藏生词时自动同步
            </div>
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
              收藏生词时自动同步至 Anki 指定牌组
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={ankiAutoStar}
            onClick={() => setAnkiAutoStar(!ankiAutoStar)}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors ${
              ankiAutoStar ? 'bg-blue-600' : isLight ? 'bg-slate-300' : 'bg-zinc-700'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform mt-0.5 ${
                ankiAutoStar ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>
      </div>

      {/* 新增/编辑词条弹窗 */}
      {editEntry && (
        <div className="fixed inset-0 z-[500] flex items-center justify-center p-4">
          <div
            className="vision-modal-backdrop absolute inset-0"
            onClick={() => setEditEntry(null)}
          />
          <div
            className={`vision-modal-shell vision-modal-enter relative w-full max-w-md rounded-[26px] overflow-hidden flex flex-col ${
              isLight ? 'text-slate-800' : 'text-zinc-100'
            }`}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-white/10 shrink-0">
              <h3 className="text-sm font-bold flex items-center gap-1.5">
                <Sparkles className="h-4 w-4 text-blue-500" />
                <span>{editEntry.id ? '编辑术语词条' : '新建专业术语'}</span>
              </h3>
              <button
                type="button"
                onClick={() => setEditEntry(null)}
                className="p-1 rounded text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-3.5 text-xs">
              {errorNotice}
              <div className="space-y-1">
                <label className="font-semibold text-slate-700 dark:text-zinc-300">
                  原词 (Source Term) *
                </label>
                <input
                  type="text"
                  value={editEntry.source || ''}
                  onChange={(e) => setEditEntry({ ...editEntry, source: e.target.value })}
                  placeholder="例如: Principled BSDF"
                  className={`w-full px-3 py-2 rounded-xl border text-xs outline-none ${
                    isLight
                      ? 'bg-slate-50 border-slate-300 text-slate-800 focus:border-blue-500'
                      : 'bg-zinc-800/80 border-white/10 text-zinc-100 focus:border-blue-500'
                  }`}
                  autoFocus
                />
              </div>

              <div className="space-y-1">
                <label className="font-semibold text-slate-700 dark:text-zinc-300">
                  译文 (Target Translation) *
                </label>
                <input
                  type="text"
                  value={editEntry.target || ''}
                  onChange={(e) => setEditEntry({ ...editEntry, target: e.target.value })}
                  placeholder="例如: 原理化 BSDF"
                  className={`w-full px-3 py-2 rounded-xl border text-xs outline-none ${
                    isLight
                      ? 'bg-slate-50 border-slate-300 text-slate-800 focus:border-blue-500'
                      : 'bg-zinc-800/80 border-white/10 text-zinc-100 focus:border-blue-500'
                  }`}
                />
              </div>

              <div className="space-y-1">
                <label className="font-semibold text-slate-700 dark:text-zinc-300">
                  分类标签 (Category)
                </label>
                <input
                  type="text"
                  value={editEntry.category || ''}
                  onChange={(e) => setEditEntry({ ...editEntry, category: e.target.value })}
                  placeholder="例如: Blender, CG/3D, 游戏开发"
                  className={`w-full px-3 py-2 rounded-xl border text-xs outline-none ${
                    isLight
                      ? 'bg-slate-50 border-slate-300 text-slate-800'
                      : 'bg-zinc-800/80 border-white/10 text-zinc-100'
                  }`}
                />
              </div>

              <div className="space-y-1">
                <label className="font-semibold text-slate-700 dark:text-zinc-300">
                  备注或上下文 (Note, 可选)
                </label>
                <textarea
                  rows={2}
                  value={editEntry.note || ''}
                  onChange={(e) => setEditEntry({ ...editEntry, note: e.target.value })}
                  placeholder="可选的解释、使用场景或英文缩写全称..."
                  className={`w-full px-3 py-2 rounded-xl border text-xs outline-none resize-none ${
                    isLight
                      ? 'bg-slate-50 border-slate-300 text-slate-800'
                      : 'bg-zinc-800/80 border-white/10 text-zinc-100'
                  }`}
                />
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 dark:border-white/10 flex items-center justify-end space-x-2 bg-slate-50/50 dark:bg-zinc-900/50">
              <button
                type="button"
                onClick={() => setEditEntry(null)}
                className="px-3.5 py-1.5 rounded-xl border border-slate-300 dark:border-white/15 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleSaveEntry}
                disabled={!editEntry.source?.trim() || !editEntry.target?.trim() || isSavingEntry}
                className="px-4 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs shadow-md transition cursor-pointer disabled:opacity-40"
              >
                {isSavingEntry ? '保存中...' : '保存词条'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 📋 粘贴文本快速导入玻璃弹窗 */}
      {showPasteModal && (
        <div
          data-testid="glossary-paste-modal"
          className="fixed inset-0 z-[500] flex items-center justify-center p-4"
        >
          <div
            className="vision-modal-backdrop absolute inset-0"
            onClick={() => setShowPasteModal(false)}
          />
          <div
            className={`vision-modal-shell vision-modal-enter relative w-full max-w-2xl rounded-[26px] overflow-hidden flex flex-col max-h-[88vh] ${
              isLight ? 'text-slate-800' : 'text-zinc-100'
            }`}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-white/10 shrink-0">
              <div>
                <h3 className="text-sm font-bold flex items-center gap-1.5">
                  <ClipboardPaste className="h-4 w-4 text-emerald-500" />
                  <span>粘贴文本快速导入术语</span>
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                  支持 CSV、TSV、Markdown 表格（| 原词 | 译文 | 分类 | 备注 |）以及 原词 -&gt; / → / = 译文
                </p>
              </div>
              <button
                type="button"
                aria-label="关闭粘贴导入弹窗"
                onClick={() => setShowPasteModal(false)}
                className="p-1 rounded text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-3.5 text-xs overflow-y-auto">
              {pasteError && (
                <p role="alert" className="rounded-xl border border-rose-400/40 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
                  {pasteError}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-slate-500 dark:text-zinc-400">导入策略:</span>
                  <div className="inline-flex rounded-lg border border-slate-300 dark:border-white/15 p-0.5 text-[11px] bg-slate-100 dark:bg-zinc-800">
                    <button
                      type="button"
                      data-testid="glossary-paste-mode-merge"
                      onClick={() => setPasteMode('merge')}
                      className={`px-2.5 py-0.5 rounded-md font-medium transition cursor-pointer ${
                        pasteMode === 'merge'
                          ? 'bg-white dark:bg-zinc-700 text-blue-600 dark:text-blue-400 shadow-xs font-bold'
                          : 'text-slate-600 dark:text-zinc-400'
                      }`}
                    >
                      增量合并
                    </button>
                    <button
                      type="button"
                      data-testid="glossary-paste-mode-replace"
                      onClick={() => setPasteMode('replace')}
                      className={`px-2.5 py-0.5 rounded-md font-medium transition cursor-pointer ${
                        pasteMode === 'replace'
                          ? 'bg-white dark:bg-zinc-700 text-rose-600 dark:text-rose-400 shadow-xs font-bold'
                          : 'text-slate-600 dark:text-zinc-400'
                      }`}
                    >
                      全量覆盖
                    </button>
                  </div>
                </div>

                <span
                  data-testid="glossary-paste-preview-count"
                  className={`font-mono text-[11px] font-bold px-2.5 py-0.5 rounded-full border ${
                    pasteParsedEntries.length > 0
                      ? isLight
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/35'
                      : isLight
                      ? 'bg-slate-100 text-slate-500 border-slate-200'
                      : 'bg-zinc-800 text-zinc-400 border-white/10'
                  }`}
                >
                  已解析 {pasteParsedEntries.length} 条有效词条
                </span>
              </div>

              <textarea
                rows={7}
                data-testid="glossary-paste-textarea"
                value={pasteText}
                onChange={(e) => {
                  setPasteText(e.target.value);
                  setPasteError(null);
                }}
                placeholder={'粘贴任意格式术语列表，例如：\n| 原词 | 译文 | 分类 | 备注 |\n| --- | --- | --- | --- |\n| Subsurface | 次表面散射 | CG/3D | 透光材质 |\nRoughness -> 粗糙度\nIOR = 折射率'}
                className={`w-full px-3.5 py-2.5 rounded-xl border text-xs font-mono outline-none resize-y ${
                  isLight
                    ? 'bg-slate-50 border-slate-300 text-slate-800 focus:border-emerald-500'
                    : 'bg-zinc-950/60 border-white/10 text-zinc-100 focus:border-emerald-400'
                }`}
                autoFocus
              />

              {pasteParsedEntries.length > 0 && (
                <div
                  data-testid="glossary-paste-preview-list"
                  className={`rounded-xl border overflow-hidden ${
                    isLight ? 'border-slate-200 bg-slate-50/70' : 'border-white/10 bg-zinc-950/40'
                  }`}
                >
                  <div className="px-3 py-1.5 text-[10.5px] font-semibold border-b border-slate-200 dark:border-white/10 text-slate-500 dark:text-zinc-400">
                    解析预览（展示前 {Math.min(pasteParsedEntries.length, 6)} 条）
                  </div>
                  <div className="divide-y divide-slate-200/70 dark:divide-white/5 text-[11px]">
                    {pasteParsedEntries.slice(0, 6).map((item) => (
                      <div key={item.id} className="px-3 py-1.5 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-bold text-blue-600 dark:text-blue-400 truncate">{item.source}</span>
                          <span className="opacity-50">→</span>
                          <span className="font-medium truncate">{item.target}</span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-zinc-800 text-[10px] font-mono">
                            {item.category}
                          </span>
                          {item.note && (
                            <span className="text-[10px] text-slate-400 dark:text-zinc-500 max-w-[140px] truncate">
                              {item.note}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 dark:border-white/10 flex items-center justify-end space-x-2 bg-slate-50/50 dark:bg-zinc-900/50 shrink-0">
              <button
                type="button"
                onClick={() => setShowPasteModal(false)}
                className="px-3.5 py-1.5 rounded-xl border border-slate-300 dark:border-white/15 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="glossary-paste-confirm-btn"
                onClick={handlePasteImport}
                disabled={pasteParsedEntries.length === 0 || isPasteImporting}
                className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-md transition cursor-pointer disabled:opacity-40"
              >
                {isPasteImporting ? '导入中...' : `确认导入 (${pasteParsedEntries.length} 条)`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 清空全部确认弹窗 */}
      {showClearConfirm && (
        <div className="fixed inset-0 z-[500] flex items-center justify-center p-4">
          <div
            className="vision-modal-backdrop absolute inset-0"
            onClick={() => setShowClearConfirm(false)}
          />
          <div
            className={`vision-modal-shell vision-modal-enter relative w-full max-w-sm rounded-[26px] p-5 space-y-4 overflow-hidden ${
              isLight ? 'text-slate-800' : 'text-zinc-100'
            }`}
          >
            <div className="flex items-center space-x-2.5 text-rose-500 font-bold text-sm">
              <AlertCircle className="h-5 w-5" />
              <span>清空全部术语库</span>
            </div>
            {errorNotice}
            <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
              确定要清空全部 {entries.length} 条专业术语词库吗？此操作不可撤销，建议在清空前先导出备份。
            </p>
            <div className="flex items-center justify-end space-x-2 pt-2">
              <button
                type="button"
                onClick={() => setShowClearConfirm(false)}
                className="px-3 py-1.5 rounded-xl border border-slate-300 dark:border-white/15 text-xs font-semibold cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleClearAll}
                className="px-4 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs shadow-md cursor-pointer"
              >
                确认彻底清空
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
