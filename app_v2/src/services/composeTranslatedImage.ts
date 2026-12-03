import { getCardTextColor, isLightBg, toSolidBg } from '../components/Overlay/OverlayBlockCard';
import type { ImageTranslateBlock, ImageTranslateResponse } from './tauri';

const FONT_FAMILY =
  '"Segoe UI Variable Text", "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif';

const CJK_RE = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

function loadImageElement(src: string, timeoutMs = 10_000): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => {
      img.onload = null;
      img.onerror = null;
      reject(new Error('图片加载超时'));
    }, timeoutMs);

    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error('图片加载失败'));
    };
    img.src = src;
  });
}

function measureWidthSafe(
  ctx: CanvasRenderingContext2D,
  text: string,
  fontSize: number
): number {
  if (!text) return 0;
  try {
    const measured = ctx.measureText(text).width;
    if (Number.isFinite(measured) && measured > 0) {
      return measured;
    }
  } catch {
    // Fallback to heuristic width estimation
  }
  const cjkCount = (text.match(CJK_RE) || []).length;
  const nonCjkCount = text.length - cjkCount;
  return cjkCount * fontSize * 1.02 + nonCjkCount * fontSize * 0.56;
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  fontSize: number,
  maxLines: number
): string[] {
  const safeMaxWidth = Math.max(fontSize, maxWidth);
  const safeMaxLines = Math.max(1, maxLines);
  const paragraphs = (text || '').split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (lines.length >= safeMaxLines) break;
    if (!para) {
      lines.push('');
      continue;
    }

    const tokens =
      para.match(/[A-Za-z0-9_.,:;!?'")\]-]+|\s+|[^\sA-Za-z0-9_.,:;!?'")\]-]/g) || [para];
    let current = '';

    for (const token of tokens) {
      if (lines.length >= safeMaxLines) break;
      const candidate = current + token;
      if (measureWidthSafe(ctx, candidate, fontSize) > safeMaxWidth && current) {
        lines.push(current.trimEnd());
        if (lines.length >= safeMaxLines) {
          current = '';
          break;
        }
        const nextTok = /^\s+$/.test(token) ? '' : token;
        if (nextTok && measureWidthSafe(ctx, nextTok, fontSize) > safeMaxWidth) {
          let sub = '';
          for (const ch of nextTok) {
            if (measureWidthSafe(ctx, sub + ch, fontSize) > safeMaxWidth && sub) {
              lines.push(sub);
              if (lines.length >= safeMaxLines) {
                sub = '';
                break;
              }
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
        current = candidate;
      }
    }

    if (current && lines.length < safeMaxLines) {
      lines.push(current.trimEnd());
    }
  }

  return lines.length > 0 ? lines : [text];
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function computeBlockLayout(
  b: ImageTranslateBlock,
  bi: number,
  allBlocks: ImageTranslateBlock[],
  imageWidth: number,
  isBilingual: boolean
) {
  const blocksBelow = allBlocks.filter(
    (other, oi) =>
      oi !== bi &&
      other.y > b.y &&
      other.y < b.y + b.height * 2.8 &&
      Math.max(b.x, other.x) < Math.min(b.x + b.width, other.x + other.width) + 60
  );
  const hasBlockBelow = blocksBelow.length > 0;
  const minDistY = hasBlockBelow
    ? Math.min(...blocksBelow.map((o) => o.y - b.y))
    : b.height * 2.2;

  const blocksToRight = allBlocks.filter(
    (other, oi) =>
      oi !== bi &&
      other.x > b.x + b.width * 0.35 &&
      Math.abs(other.y - b.y) < b.height * 0.8
  );
  const hasBlockToRight = blocksToRight.length > 0;
  const nearestRightX = hasBlockToRight
    ? Math.min(...blocksToRight.map((o) => o.x))
    : Math.max(b.x + b.width, imageWidth * 0.96);

  const availableWidthPx = Math.max(
    b.width * 1.1,
    Math.min(imageWidth - b.x - 4, nearestRightX - b.x - 6)
  );

  const renderText = b.translated || b.original;
  const cjkCount = (b.original.match(CJK_RE) || []).length;
  const emFactor = cjkCount / Math.max(1, b.original.length) > 0.3 ? 0.9 : 0.82;
  const baseFontSize = Math.max(10, Math.min(48, b.height * emFactor));

  const dispCjkCount = (renderText.match(CJK_RE) || []).length;
  const dispIsCjk =
    dispCjkCount / Math.max(1, renderText.replace(/\s/g, '').length) > 0.3;
  const charWidthRatio = dispIsCjk ? 1.05 : 0.56;
  const estimatedWidth = renderText.length * charWidthRatio * baseFontSize;

  const allowedLines = hasBlockBelow
    ? Math.max(1, Math.floor((minDistY * 0.94) / (baseFontSize * 1.18)))
    : isBilingual
    ? 4
    : 3;

  let targetFontSize = baseFontSize;
  if (renderText && estimatedWidth > availableWidthPx) {
    if (allowedLines === 1 && !isBilingual) {
      const fitSize = baseFontSize * (availableWidthPx / estimatedWidth) * 0.96;
      targetFontSize = Math.max(9, Math.min(baseFontSize, fitSize));
    } else {
      const multiLineFit =
        baseFontSize * ((availableWidthPx * allowedLines) / estimatedWidth) * 0.92;
      targetFontSize = Math.max(9, Math.min(baseFontSize * 0.94, multiLineFit));
    }
  }

  return {
    renderText,
    availableWidthPx: Math.max(24, availableWidthPx),
    hasBlockBelow,
    minDistY,
    allowedLines,
    targetFontSize,
  };
}

/** 将 dataUrl（Base64）直接转换为 Blob，避免受限环境下 fetch(dataUrl) 失败 */
export function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  const header = commaIdx >= 0 ? dataUrl.slice(0, commaIdx) : '';
  const body = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const mimeMatch = header.match(/data:([^;]+)/i);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/**
 * 将图片翻译结果合成至原分辨率离屏 Canvas，输出高清 PNG Data URL。
 * - 先绘原图，再按 block 依次绘 `patchPng` 无痕抹除底板（无 patch 时绘实底 `toSolidBg`）
 * - 再以自适应字号、折行与高对比度文字渲染译文（bilingual 模式同步绘制原文小字 + 译文主体）
 */
export async function composeTranslatedImageDataUrl(
  item: { dataUrl: string; result: ImageTranslateResponse },
  viewMode: 'overlay' | 'bilingual'
): Promise<string> {
  if (!item?.dataUrl) {
    throw new Error('缺少原始图片数据，无法合成译文图');
  }
  if (!item?.result) {
    throw new Error('缺少图片翻译结果，无法合成译文图');
  }

  const baseImg = await loadImageElement(item.dataUrl);
  const width = Math.max(
    1,
    Math.round(item.result.imageWidth || baseImg.naturalWidth || baseImg.width || 800)
  );
  const height = Math.max(
    1,
    Math.round(item.result.imageHeight || baseImg.naturalHeight || baseImg.height || 600)
  );

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('当前环境不支持 Canvas 2D 渲染');
  }

  // 1. 绘制原图底板
  ctx.drawImage(baseImg, 0, 0, width, height);

  const blocks = item.result.blocks || [];
  const isBilingual = viewMode === 'bilingual';

  // 2. 依次绘制每个 block 的抹除底板（patchPng 优先，无 patchPng 时绘制 toSolidBg 实底）
  for (const b of blocks) {
    const hasPatch = Boolean(b.patchPng && b.patchPng.trim().length > 0);
    const patchX = hasPatch && typeof b.patchX === 'number' ? b.patchX : b.x;
    const patchY = hasPatch && typeof b.patchY === 'number' ? b.patchY : b.y;
    const patchW = Math.max(
      hasPatch && typeof b.patchW === 'number' ? b.patchW : b.width,
      b.width
    );
    const patchH = Math.max(
      hasPatch && typeof b.patchH === 'number' ? b.patchH : b.height,
      b.height
    );

    let drewPatch = false;
    if (hasPatch && b.patchPng) {
      try {
        const patchSrc = b.patchPng.startsWith('data:')
          ? b.patchPng
          : `data:image/png;base64,${b.patchPng}`;
        const patchImg = await loadImageElement(patchSrc, 5_000);
        ctx.drawImage(patchImg, patchX, patchY, patchW, patchH);
        drewPatch = true;
      } catch {
        drewPatch = false;
      }
    }

    if (!drewPatch) {
      ctx.save();
      ctx.fillStyle = toSolidBg(b.bgCss, b.fgCss);
      ctx.fillRect(patchX, patchY, patchW, patchH);
      ctx.restore();
    }
  }

  // 3. 在每个 block 位置自适应字号与折行渲染高对比度译文
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    const layout = computeBlockLayout(b, bi, blocks, width, isBilingual);
    const textColor = getCardTextColor(b.bgCss, b.fgCss);
    const solidBg = toSolidBg(b.bgCss, b.fgCss);
    const lightCard = isLightBg(b.bgCss, b.fgCss);

    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    if (isBilingual) {
      const origFontSize = Math.max(9, Math.round(layout.targetFontSize * 0.72));
      const transFontSize = Math.max(10, Math.round(layout.targetFontSize * 0.92));
      const origLineH = Math.round(origFontSize * 1.2);
      const transLineH = Math.round(transFontSize * 1.22);
      const padX = 4;
      const padY = 3;
      const gapY = 2;

      ctx.font = `500 ${origFontSize}px ${FONT_FAMILY}`;
      const origLines = wrapCanvasText(
        ctx,
        b.original || '',
        Math.max(20, layout.availableWidthPx - padX * 2),
        origFontSize,
        2
      );

      ctx.font = `600 ${transFontSize}px ${FONT_FAMILY}`;
      const transLines = wrapCanvasText(
        ctx,
        layout.renderText,
        Math.max(20, layout.availableWidthPx - padX * 2),
        transFontSize,
        Math.max(2, layout.allowedLines)
      );

      const maxOrigW = origLines.reduce((acc, line) => {
        ctx.font = `500 ${origFontSize}px ${FONT_FAMILY}`;
        return Math.max(acc, measureWidthSafe(ctx, line, origFontSize));
      }, 0);
      const maxTransW = transLines.reduce((acc, line) => {
        ctx.font = `600 ${transFontSize}px ${FONT_FAMILY}`;
        return Math.max(acc, measureWidthSafe(ctx, line, transFontSize));
      }, 0);

      const boxW = Math.min(
        width - b.x - 2,
        Math.max(b.width, Math.max(maxOrigW, maxTransW) + padX * 2)
      );
      const boxH =
        padY * 2 + origLines.length * origLineH + gapY + transLines.length * transLineH;

      // 双语卡片需要完整实底衬托，避免下方双语扩展区与原图重叠发糊
      ctx.fillStyle = solidBg;
      drawRoundedRect(ctx, b.x, b.y, boxW, Math.max(b.height, boxH), 4);
      ctx.fill();

      let cursorY = b.y + padY;

      // 原文小字
      ctx.font = `500 ${origFontSize}px ${FONT_FAMILY}`;
      ctx.fillStyle = textColor;
      ctx.globalAlpha = 0.74;
      for (const line of origLines) {
        ctx.fillText(line, b.x + padX, cursorY, boxW - padX * 2);
        cursorY += origLineH;
      }

      cursorY += gapY;

      // 译文主体
      ctx.globalAlpha = 1;
      ctx.font = `600 ${transFontSize}px ${FONT_FAMILY}`;
      ctx.fillStyle = textColor;
      ctx.shadowColor = lightCard ? 'rgba(0,0,0,0.12)' : 'rgba(0,0,0,0.75)';
      ctx.shadowBlur = lightCard ? 1 : 2;
      for (const line of transLines) {
        ctx.fillText(line, b.x + padX, cursorY, boxW - padX * 2);
        cursorY += transLineH;
      }
    } else {
      let fontSize = Math.max(9, Math.round(layout.targetFontSize));
      const padX = 2;
      const innerMaxW = Math.max(20, layout.availableWidthPx - padX * 2);
      ctx.font = `600 ${fontSize}px ${FONT_FAMILY}`;

      let lines = wrapCanvasText(
        ctx,
        layout.renderText,
        innerMaxW,
        fontSize,
        layout.allowedLines
      );

      // 若多行总高超出垂直安全空间，适度收缩字号
      const maxAllowedH = layout.hasBlockBelow ? layout.minDistY * 0.96 : Math.max(b.height * 2.5, 40);
      while (lines.length * fontSize * 1.18 > maxAllowedH && fontSize > 9) {
        fontSize -= 1;
        ctx.font = `600 ${fontSize}px ${FONT_FAMILY}`;
        lines = wrapCanvasText(ctx, layout.renderText, innerMaxW, fontSize, layout.allowedLines);
      }

      const lineH = Math.round(fontSize * 1.18);
      const totalTextH = lines.length * lineH;

      // 若渲染宽度超出抹除区（如译文略宽于原框），补齐实底防止右侧透字
      const maxLineW = lines.reduce(
        (acc, line) => Math.max(acc, measureWidthSafe(ctx, line, fontSize)),
        0
      );
      if (maxLineW + padX * 2 > b.width + 2 || totalTextH > b.height + 2) {
        const bgW = Math.min(width - b.x - 2, Math.max(b.width, maxLineW + padX * 2 + 2));
        const bgH = Math.max(b.height, totalTextH + 2);
        ctx.fillStyle = solidBg;
        drawRoundedRect(ctx, b.x, b.y, bgW, bgH, 3);
        ctx.fill();
      }

      ctx.font = `600 ${fontSize}px ${FONT_FAMILY}`;
      ctx.fillStyle = textColor;
      ctx.shadowColor = lightCard ? 'rgba(0,0,0,0.12)' : 'rgba(0,0,0,0.75)';
      ctx.shadowBlur = lightCard ? 1 : 2;

      const startY =
        totalTextH < b.height ? b.y + Math.max(0, (b.height - totalTextH) / 2) : b.y + 1;
      for (let li = 0; li < lines.length; li++) {
        ctx.fillText(lines[li], b.x + padX, startY + li * lineH, innerMaxW);
      }
    }

    ctx.restore();
  }

  return canvas.toDataURL('image/png');
}
