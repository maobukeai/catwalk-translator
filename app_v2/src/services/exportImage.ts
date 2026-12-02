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
  maxLines = Infinity
): string[] {
  const lines: string[] = [];
  const paragraphs = (text || ' ').split(/\r?\n/);

  for (const para of paragraphs) {
    if (lines.length >= maxLines) break;
    if (!para) {
      lines.push('');
      continue;
    }
    const tokens = para.match(/[A-Za-z0-9_.,:;!?'")\]-]+|\s+|[^\sA-Za-z0-9_.,:;!?'")\]-]/g) || [para];
    let current = '';

    for (const token of tokens) {
      if (lines.length >= maxLines) break;
      const test = current + token;
      if (ctx.measureText(test).width > maxWidth && current) {
        lines.push(current.trimEnd());
        const nextTok = /^\s+$/.test(token) ? '' : token;
        if (nextTok && ctx.measureText(nextTok).width > maxWidth) {
          let sub = '';
          for (const ch of nextTok) {
            if (ctx.measureText(sub + ch).width > maxWidth && sub) {
              lines.push(sub);
              if (lines.length >= maxLines) break;
              sub = ch;
            } else {
              sub += ch;
            }
          }
          current = sub;
        } else {
          current = nextTok;
        }
      } else {
        current = test;
      }
    }

    if (current && lines.length < maxLines) {
      lines.push(current.trimEnd());
    }
  }
  return lines.length ? lines : [''];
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
  const CONTENT_W = W - PAD * 2 - 10; // 10 = 侧栏缩进
  const ORIG_FONT = '13px "Segoe UI", "Microsoft YaHei", sans-serif';
  const TRANS_FONT = '600 15px "Segoe UI", "Microsoft YaHei", sans-serif';
  const TITLE_FONT = '700 16px "Segoe UI", "Microsoft YaHei", sans-serif';

  // 预排版：保留全部换行与英文按词折行，若超出画布安全上限则显式提示剩余段数
  type Row = { orig: string[]; trans: string[] };
  const rows: Row[] = [];
  const headerH = 56;
  let contentH = 0;
  let omittedCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    ctx.font = ORIG_FONT;
    const orig = wrapText(ctx, l.original || ' ', CONTENT_W);
    ctx.font = TRANS_FONT;
    const trans = wrapText(ctx, l.translated || ' ', CONTENT_W);
    const needed = orig.length * 19 + trans.length * 23 + 18;
    if (headerH + contentH + needed + PAD + 28 > MAX_CANVAS_H && rows.length > 0) {
      omittedCount = lines.length - i;
      break;
    }
    rows.push({ orig, trans });
    contentH += needed;
  }

  const footerNoteH = omittedCount > 0 ? 24 : 0;
  const H = Math.min(MAX_CANVAS_H, Math.max(220, headerH + contentH + footerNoteH + PAD));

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
  roundRect(ctx, PAD, headerH - 8, 3, H - headerH - PAD + 8, 2);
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
  let y = headerH;
  for (const r of rows) {
    ctx.font = ORIG_FONT;
    ctx.fillStyle = '#71717a';
    for (const line of r.orig) {
      ctx.fillText(line, PAD + 12, y);
      y += 19;
    }
    ctx.font = TRANS_FONT;
    ctx.fillStyle = '#fafafa';
    for (const line of r.trans) {
      ctx.fillText(line, PAD + 12, y);
      y += 23;
    }
    y += 18;
  }

  if (omittedCount > 0) {
    ctx.fillStyle = '#a1a1aa';
    ctx.font = '12px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText(`… 其余 ${omittedCount} 段略（超出单张长图 6000px 上限）`, PAD + 12, y);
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
