export type SubtitleFormat = 'srt' | 'vtt';

export interface SubtitleCue {
  /** 1-based sequential cue index */
  index: number;
  /** Original cue identifier line if present (e.g. "1" in SRT or optional cue id in VTT) */
  id?: string;
  /** Exact start timestamp string (e.g. "00:00:01,000" or "00:01.000") */
  startTime: string;
  /** Exact end timestamp string (e.g. "00:00:03,500" or "00:04.250") */
  endTime: string;
  /** Exact trailing VTT/SRT cue settings (e.g. "align:start position:0%") */
  settings: string;
  /** Original multi-line dialogue text lines */
  lines: string[];
  /** Original cue text joined by '\n' */
  text: string;
}

export interface SubtitleDocument {
  fileName: string;
  format: SubtitleFormat;
  /** Preserved VTT header lines (e.g. ["WEBVTT", "Kind: captions", "Language: en"]) */
  headerLines: string[];
  /** Full serialized VTT header preamble (including STYLE/REGION blocks if present) */
  header: string;
  cues: SubtitleCue[];
  /** Non-metadata blocks that cannot be safely placed on the timeline. */
  unrecognizedBlocks: number;
}

export interface AlignedSubtitleCue extends SubtitleCue {
  translatedText: string;
  translatedLines: string[];
}

const TIMESTAMP_LINE_RE =
  /^\s*((?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{2}:\d{2}[.,]\d{1,3})(?:\s+(.*?))?\s*$/;
const PURE_INDEX_RE = /^\d+$/;
const VTT_HEADER_RE = /^WEBVTT(?:\s.*|$)/i;
const VTT_PREAMBLE_BLOCK_RE = /^(?:STYLE|REGION)(?:\s.*|$)/i;
const VTT_NOTE_RE = /^NOTE(?:[ \t]|$)/;

function detectSubtitleFormat(fileName: string, normalized: string): SubtitleFormat {
  const lower = (fileName || '').toLowerCase();
  if (lower.endsWith('.vtt')) return 'vtt';
  if (lower.endsWith('.srt')) return 'srt';
  const firstNonEmpty = normalized
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (firstNonEmpty && VTT_HEADER_RE.test(firstNonEmpty)) {
    return 'vtt';
  }
  return 'srt';
}

/**
 * 无损解析 .srt / .vtt 字幕时间轴：
 * 保留每条 cue 的序号/标识、精确起止时间戳、cue 样式设置、原文多行文本以及 VTT 文件头。
 */
export function parseSubtitleTimeline(fileName: string, rawContent: string): SubtitleDocument {
  const normalized = (rawContent || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const format = detectSubtitleFormat(fileName, normalized);

  const headerBlocks: string[] = [];
  const headerLines: string[] = [];
  const cues: SubtitleCue[] = [];
  let unrecognizedBlocks = 0;

  const blocks = normalized
    .split(/\n[ \t]*\n+/)
    .map((block) => block.replace(/^\n+|\n+$/g, ''))
    .filter((block) => block.trim().length > 0);

  for (const block of blocks) {
    const blockLines = block.split('\n').map((l) => l.trimEnd());
    if (format === 'vtt' && VTT_NOTE_RE.test(blockLines[0])) continue;
    const tsIndices: number[] = [];
    let malformedTime = false;
    for (let i = 0; i < blockLines.length; i++) {
      if (TIMESTAMP_LINE_RE.test(blockLines[i])) {
        tsIndices.push(i);
      } else if (/^\s*\d+:\d+.*-->/.test(blockLines[i])) {
        malformedTime = true;
      }
    }

    if (malformedTime) {
      unrecognizedBlocks++;
      continue;
    }
    if (tsIndices.length === 0) {
      if (format === 'vtt' && cues.length === 0) {
        const firstTrimmed = blockLines[0]?.trim() || '';
        if (VTT_HEADER_RE.test(firstTrimmed) || VTT_PREAMBLE_BLOCK_RE.test(firstTrimmed)) {
          headerBlocks.push(blockLines.join('\n'));
          if (headerLines.length === 0 && VTT_HEADER_RE.test(firstTrimmed)) {
            headerLines.push(...blockLines);
          }
          continue;
        }
      }
      unrecognizedBlocks++;
      continue;
    }

    // 处理罕见情况：VTT 文件头和第一条 cue 之间缺少空行
    if (
      format === 'vtt' &&
      cues.length === 0 &&
      headerBlocks.length === 0 &&
      tsIndices[0] > 0 &&
      VTT_HEADER_RE.test(blockLines[0].trim())
    ) {
      const firstTs = tsIndices[0];
      const maybeId = firstTs >= 2 ? blockLines[firstTs - 1].trim() : '';
      const hasInlineId = Boolean(maybeId) && !/^(?:Kind|Language)\s*:/i.test(maybeId) && !VTT_HEADER_RE.test(maybeId);
      const headerEnd = hasInlineId ? firstTs - 1 : firstTs;
      const extractedHeader = blockLines.slice(0, headerEnd);
      if (extractedHeader.length > 0) {
        headerBlocks.push(extractedHeader.join('\n'));
        headerLines.push(...extractedHeader);
      }
    }

    for (let k = 0; k < tsIndices.length; k++) {
      const tsIdx = tsIndices[k];
      const match = blockLines[tsIdx].match(TIMESTAMP_LINE_RE);
      if (!match) continue;

      let id: string | undefined;
      if (k === 0) {
        if (tsIdx > 0) {
          const candidate = blockLines[tsIdx - 1].trim();
          const isVttHeaderLine =
            format === 'vtt' &&
            (VTT_HEADER_RE.test(candidate) || /^(?:Kind|Language)\s*:/i.test(candidate));
          if (candidate && !isVttHeaderLine) {
            id = candidate;
          }
        }
      } else {
        const prevTsIdx = tsIndices[k - 1];
        if (tsIdx - 1 > prevTsIdx) {
          const candidate = blockLines[tsIdx - 1].trim();
          if (candidate && PURE_INDEX_RE.test(candidate)) {
            id = candidate;
          }
        }
      }

      let textEnd = blockLines.length;
      if (k + 1 < tsIndices.length) {
        const nextTsIdx = tsIndices[k + 1];
        const nextPrevLine = nextTsIdx - 1 > tsIdx ? blockLines[nextTsIdx - 1].trim() : '';
        textEnd = nextPrevLine && PURE_INDEX_RE.test(nextPrevLine) ? nextTsIdx - 1 : nextTsIdx;
      }

      const lines = blockLines.slice(tsIdx + 1, textEnd);
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
        lines.pop();
      }

      cues.push({
        index: cues.length + 1,
        id,
        startTime: match[1],
        endTime: match[2],
        settings: (match[3] || '').trim(),
        lines,
        text: lines.join('\n'),
      });
    }
  }

  return {
    fileName,
    format,
    headerLines,
    header: headerBlocks.join('\n\n'),
    cues,
    unrecognizedBlocks,
  };
}

export function subtitleTranslationSource(doc: SubtitleDocument): string {
  return doc.cues.map((cue) => cue.text).join('\n\n').trim();
}

/**
 * 当译文区的段落数与字幕 cue 条数精准一致时，直接切分对齐以复用当前译文（0 额外请求）。
 */
export function extractAlignedSubtitleParagraphs(
  translationText: string,
  expectedCount: number
): string[] | null {
  if (expectedCount <= 0) return null;
  const trimmed = (translationText || '').replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return null;
  if (expectedCount === 1) return [trimmed];

  const paragraphs = trimmed
    .split(/\n[ \t]*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === expectedCount) {
    return paragraphs;
  }
  return null;
}

/**
 * 将按条翻译好的文本数组与原始 SubtitleDocument 精准 1:1 对齐；
 * 缺省或空译文自动安全回退为原字幕文本，确保永不产出空时间轴。
 */
export function alignTranslatedCues(
  doc: SubtitleDocument,
  translatedTexts: readonly string[]
): AlignedSubtitleCue[] {
  return doc.cues.map((cue, idx) => {
    const rawTranslated = typeof translatedTexts[idx] === 'string' ? translatedTexts[idx] : '';
    const normalized = rawTranslated.replace(/\r\n?/g, '\n').trim();
    // Blank lines end a subtitle cue and would leave subsequent lines outside its time range.
    const translatedLines = (normalized || cue.text)
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean);
    return {
      ...cue,
      translatedText: translatedLines.join('\n'),
      translatedLines,
    };
  });
}

function formatCueHeaderLine(cue: SubtitleCue, format: SubtitleFormat): string[] {
  const out: string[] = [];
  if (format === 'srt') {
    out.push(cue.id && cue.id.trim() ? cue.id.trim() : String(cue.index));
  } else if (cue.id && cue.id.trim()) {
    out.push(cue.id.trim());
  }
  const timeLine = cue.settings
    ? `${cue.startTime} --> ${cue.endTime} ${cue.settings}`
    : `${cue.startTime} --> ${cue.endTime}`;
  out.push(timeLine);
  return out;
}

function serializeSubtitle(
  doc: SubtitleDocument,
  translatedCues: readonly AlignedSubtitleCue[],
  bilingual: boolean
): string {
  const serializedBlocks = translatedCues.map((cue) => {
    const head = formatCueHeaderLine(cue, doc.format);
    const includeOriginal = bilingual && cue.text && cue.translatedText && cue.text.trim() !== cue.translatedText.trim();
    const body = includeOriginal ? `${cue.text}\n${cue.translatedText}` : cue.translatedText || cue.text;
    return body ? [...head, body].join('\n') : head.join('\n');
  });

  if (doc.format === 'vtt') {
    const header = doc.header.trim() || 'WEBVTT';
    if (serializedBlocks.length === 0) {
      return `${header}\n`;
    }
    return `${header}\n\n${serializedBlocks.join('\n\n')}\n`;
  }

  if (serializedBlocks.length === 0) {
    return '';
  }
  return `${serializedBlocks.join('\n\n')}\n`;
}

/** 导出保真时间轴的纯译文字幕（原样保留 .srt / .vtt 格式、时间戳、VTT 头与 cue 设置） */
export function formatTranslatedSubtitle(
  doc: SubtitleDocument,
  translatedCues: readonly AlignedSubtitleCue[]
): string {
  return serializeSubtitle(doc, translatedCues, false);
}

/** 导出保真时间轴的双语字幕（原文 + 译文，原样保留 .srt / .vtt 格式、时间戳、VTT 头与 cue 设置） */
export function formatBilingualSubtitle(
  doc: SubtitleDocument,
  translatedCues: readonly AlignedSubtitleCue[]
): string {
  return serializeSubtitle(doc, translatedCues, true);
}

/** 根据原始字幕文件名生成规范的译文/双语导出文件名 */
export function buildSubtitleExportFilename(
  originalFileName: string,
  mode: 'target' | 'bilingual',
  format: SubtitleFormat
): string {
  const base = (originalFileName || 'subtitle').replace(/\.(srt|vtt)$/i, '').trim() || 'subtitle';
  const suffix = mode === 'bilingual' ? 'bilingual' : 'translated';
  return `${base}.${suffix}.${format}`;
}
