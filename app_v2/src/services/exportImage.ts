import { cmdSaveExportPng } from './tauri';

/** 把译文渲染成分享卡片 PNG 并保存到 图片库/猫步翻译/exports/ */
export interface ExportLine {
  original: string;
  translated: string;
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const lines: string[] = [];
  const paragraphs = (text || ' ').split(/\r\n?|\n/);
  const appendLine = (line: string) => {
    lines.push(line.trimEnd());
    return lines.length < maxLines;
  };

  for (const para of paragraphs) {
    const firstLine = lines.length;
    const tokens = para.match(/[A-Za-z0-9_.,:;!?'")\]-]+|\s+|[^\sA-Za-z0-9_.,:;!?'")\]-]/gu) || [];
    let current = '';

    for (const token of tokens) {
      const candidate = current + token;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current.trimEnd() && !appendLine(current)) return lines;
      current = '';
      if (/^\s+$/.test(token)) continue;
      if (ctx.measureText(token).width <= maxWidth) {
        current = token;
        continue;
      }
      for (const character of token) {
        if (current && ctx.measureText(current + character).width > maxWidth) {
          if (!appendLine(current)) return lines;
          current = character;
        } else {
          current += character;
        }
      }
    }

    if ((current.trimEnd() || lines.length === firstLine) && !appendLine(current)) break;
  }
  return lines;
}

/**
 * 渲染双语卡片：深色玻璃质感 + 强调色侧栏 + 标题 + 每行「原文（暗）/ 译文（亮）」。
 * 2x 缩放保证高分屏清晰。成功返回保存路径。
 */
export async function exportTranslationImage(opts: {
  title: string;
  lines: ExportLine[];
}): Promise<string> {
  const { title, lines } = opts;
  if (!lines.length) throw new Error('没有可导出的译文');

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('当前环境不支持 Canvas 渲染');

  const W = 760;
  const PAD = 32;
  const MAX_CANVAS_H = 6000;
  const LINE_INDENT = 12;
  const CONTENT_W = W - PAD * 2 - LINE_INDENT;
  const ORIG_FONT = '13px "Segoe UI", "Microsoft YaHei", sans-serif';
  const TRANS_FONT = '600 15px "Segoe UI", "Microsoft YaHei", sans-serif';
  const TITLE_FONT = '700 16px "Segoe UI", "Microsoft YaHei", sans-serif';
  const ORIG_LINE_H = 19;
  const TRANS_LINE_H = 23;
  const ROW_GAP = 18;
  const HEADER_H = 56;
  const OMISSION_NOTE_H = 24;
  const contentLimit = MAX_CANVAS_H - HEADER_H - PAD;

  // 预排版：保留全部换行与英文按词折行，若超出画布安全上限则显式提示剩余段数
  type Row = { orig: string[]; trans: string[] };
  const rows: Row[] = [];
  let contentH = 0;
  let omissionNote = '';

  for (const [index, line] of lines.entries()) {
    // One line past the available height is enough to detect overflow.
    ctx.font = ORIG_FONT;
    let orig = wrapText(ctx, line.original, CONTENT_W, Math.floor(contentLimit / ORIG_LINE_H) + 1);
    ctx.font = TRANS_FONT;
    let trans = wrapText(ctx, line.translated, CONTENT_W, Math.floor(contentLimit / TRANS_LINE_H) + 1);
    const origHeight = orig.length * ORIG_LINE_H;
    const transHeight = trans.length * TRANS_LINE_H;
    // A following bilingual row always needs more room than the omission note.
    // The final row can use the full height if it fits without a note.
    const limit = index === lines.length - 1 ? contentLimit : contentLimit - OMISSION_NOTE_H;
    if (contentH + origHeight + transHeight + ROW_GAP > limit) {
      if (rows.length > 0) {
        omissionNote = `… 其余 ${lines.length - index} 段超出单张长图高度上限`;
        break;
      }
      // Keep a short side intact and share the available space when both are long.
      const textBudget = contentLimit - OMISSION_NOTE_H - ROW_GAP;
      const originalBudget = Math.min(origHeight, Math.max(textBudget / 2, textBudget - transHeight));
      const originalLimit = Math.floor(originalBudget / ORIG_LINE_H);
      const translationLimit = Math.floor((textBudget - originalLimit * ORIG_LINE_H) / TRANS_LINE_H);
      const clippedSides = [
        orig.length > originalLimit ? '原文' : '',
        trans.length > translationLimit ? '译文' : '',
      ].filter(Boolean).join('和');
      const rest = lines.length > 1 ? `，其余 ${lines.length - 1} 段未显示` : '';
      omissionNote = `… 首段${clippedSides}仅显示部分内容${rest}（已达单张长图高度上限）`;
      orig = orig.slice(0, originalLimit);
      trans = trans.slice(0, translationLimit);
    }
    rows.push({ orig, trans });
    contentH += orig.length * ORIG_LINE_H + trans.length * TRANS_LINE_H + ROW_GAP;
    if (omissionNote) break;
  }

  const H = Math.max(220, HEADER_H + contentH + (omissionNote ? OMISSION_NOTE_H : 0) + PAD);

  // 2x 高清渲染
  canvas.width = W * 2;
  canvas.height = H * 2;
  ctx.scale(2, 2);

  // 背景
  ctx.fillStyle = '#12141b';
  ctx.fillRect(0, 0, W, H);
  // 顶部强调渐变条
  const grad = ctx.createLinearGradient(0, 0, W, 0);
  grad.addColorStop(0, '#38bdf8');
  grad.addColorStop(1, '#818cf8');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, 4);
  // 侧栏
  ctx.fillStyle = 'rgba(56, 189, 248, 0.85)';
  roundRect(ctx, PAD, HEADER_H - 8, 3, H - HEADER_H - PAD + 8, 2);
  ctx.fill();

  // 标题
  ctx.fillStyle = '#e4e4e7';
  ctx.font = TITLE_FONT;
  ctx.textBaseline = 'top';
  ctx.fillText(title || '猫步翻译', PAD, 26);
  ctx.fillStyle = '#52525b';
  ctx.font = '11px "Segoe UI", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('猫步翻译 · MaobuTranslator', W - PAD, 32);
  ctx.textAlign = 'left';

  // 内容行
  let y = HEADER_H;
  for (const r of rows) {
    ctx.font = ORIG_FONT;
    ctx.fillStyle = '#71717a';
    for (const line of r.orig) {
      ctx.fillText(line, PAD + LINE_INDENT, y);
      y += ORIG_LINE_H;
    }
    ctx.font = TRANS_FONT;
    ctx.fillStyle = '#fafafa';
    for (const line of r.trans) {
      ctx.fillText(line, PAD + LINE_INDENT, y);
      y += TRANS_LINE_H;
    }
    y += ROW_GAP;
  }

  if (omissionNote) {
    ctx.fillStyle = '#a1a1aa';
    ctx.font = '12px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText(omissionNote, PAD + LINE_INDENT, y, CONTENT_W);
  }

  // 底部水印
  ctx.fillStyle = '#3f3f46';
  ctx.font = '10px "Segoe UI", sans-serif';
  ctx.fillText(new Date().toLocaleString(), PAD, H - 22);

  const dataUrl = canvas.toDataURL('image/png');
  return await cmdSaveExportPng(dataUrl, 'translation');
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
