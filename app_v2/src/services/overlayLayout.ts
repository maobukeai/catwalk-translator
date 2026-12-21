import { OverlayBlock } from './types';

/**
 * Resolves overlapping translated cards using measured display geometry.
 *
 * Collision boxes use the REAL rendered size when the card reported one
 * (aabbH / aabbW via ResizeObserver), falling back to the OCR logical box —
 * rendered text is typically 1.1–1.3× taller than the OCR box (font fit ×
 * 1.2 line-height) and can overflow horizontally, so logical-only boxes let
 * neighbours overlap.
 *
 * Pass 1 pushes colliding cards downward (top-down, cascading). Any
 * intersection ≥ COLLISION_EPS both axes counts — the old "40% of the smaller
 * height" tolerance is exactly what let half-overlapping lines stay stacked.
 * <3px jitter stays untouched so inflated DBNet boxes don't cascade-drift a
 * dense paragraph.
 *
 * Pass 2 handles bottom overflow by pulling the chain upward while preserving
 * ≥ margin gaps between vertically adjacent cards (the old proportional
 * subtraction closed gaps to negative values, re-stacking dense bottoms).
 * Pass 3 preserves spacing at the top bound. A chain taller than the available
 * selection gets a second chance with tighter gaps between rendered cards.
 * If the text itself still cannot fit, the tail remains visible.
 */
const COLLISION_EPS = 3;

/** Clamp fallback erasure to the space halfway to neighbouring OCR boxes. */
export function estimateSafeErasePadding(
  blocks: Array<Pick<OverlayBlock, 'logicalX' | 'logicalY' | 'logicalW' | 'logicalH'>>,
): Array<{ left: number; right: number; top: number; bottom: number }> {
  return blocks.map((block, index) => {
    const padding = { left: 5, right: 5, top: 8, bottom: 8 };
    const x1 = block.logicalX, x2 = x1 + block.logicalW;
    const y1 = block.logicalY, y2 = y1 + block.logicalH;
    for (let j = 0; j < blocks.length; j++) {
      if (j === index) continue;
      const other = blocks[j];
      const ox1 = other.logicalX, ox2 = ox1 + other.logicalW;
      const oy1 = other.logicalY, oy2 = oy1 + other.logicalH;
      const overlapX = Math.min(x2, ox2) - Math.max(x1, ox1);
      const overlapY = Math.min(y2, oy2) - Math.max(y1, oy1);
      if (overlapX > Math.min(block.logicalW, other.logicalW) * 0.25) {
        if (oy2 <= y1) padding.top = Math.min(padding.top, Math.max(0, Math.floor((y1 - oy2) / 2)));
        else if (oy1 >= y2) padding.bottom = Math.min(padding.bottom, Math.max(0, Math.floor((oy1 - y2) / 2)));
        else if (oy1 < y1) padding.top = 0;
        else if (oy1 > y1) padding.bottom = 0;
      }
      if (overlapY > Math.min(block.logicalH, other.logicalH) * 0.35) {
        if (ox2 <= x1) padding.left = Math.min(padding.left, Math.max(0, Math.floor((x1 - ox2) / 2)));
        else if (ox1 >= x2) padding.right = Math.min(padding.right, Math.max(0, Math.floor((ox1 - x2) / 2)));
        else if (ox1 < x1) padding.left = 0;
        else if (ox1 > x1) padding.right = 0;
      }
    }
    return padding;
  });
}

function denseProseGroups(
  blocks: Array<Pick<OverlayBlock, 'original' | 'logicalY' | 'logicalH'> & Partial<Pick<OverlayBlock, 'logicalX' | 'logicalW'>>>,
): number[][] {
  // Membership follows source geometry, not the font heights this grouping
  // later normalizes. Otherwise lowering a noisy tall box can make a valid
  // line gap fail on the second pass and give the same paragraph two sizes.
  const heights = blocks.map((block) => Math.max(1, block.logicalH
    / Math.max(1, block.original.split(/\r?\n/).filter(Boolean).length)));
  const order = blocks.map((_, i) => i).sort((a, b) => blocks[a].logicalY - blocks[b].logicalY
    || (blocks[a].logicalX ?? 0) - (blocks[b].logicalX ?? 0));
  // Commands and file paths are independent console rows, not a wrapped
  // paragraph. Sharing one width-fitted font with the next log entry makes
  // ordinary short rows shrink merely because a neighbouring path is long.
  const codeLike = (text: string) => /[A-Za-z]:\\|\\(?:src-tauri|target)\\|(?:^|\s)>\s*(?:npm|cargo|app_v\d)|--[a-z][\w-]{2,}/i.test(text);
  const isLongRow = (i: number) => (blocks[i].logicalW ?? 0) >= 280
    // This grouping is for body prose. A two-line display heading can have
    // the same X alignment and spacing, but must keep its title-sized font.
    && heights[i] <= 32
    && !blocks[i].original.includes('\n')
    && !codeLike(blocks[i].original)
    && blocks[i].original.replace(/\s/g, '').length >= 26;
  const groups: number[][] = [];
  const groupForLine = new Map<number, number[]>();
  const seen: number[] = [];
  for (const index of order) {
    const current = blocks[index];
    // OCR order interleaves columns. Find the preceding line in this column,
    // including non-prose blocks so a same-column control still breaks a
    // paragraph. A label in another panel must not reset this column's group.
    let previousIndex: number | undefined;
    for (const candidate of seen) {
      const previous = blocks[candidate];
      if (previous.logicalY >= current.logicalY
        || Math.abs((previous.logicalX ?? 0) - (current.logicalX ?? 0)) > 24) continue;
      if (previousIndex === undefined
        || previous.logicalY > blocks[previousIndex].logicalY
        || (previous.logicalY === blocks[previousIndex].logicalY
          && Math.abs((previous.logicalX ?? 0) - (current.logicalX ?? 0))
            < Math.abs((blocks[previousIndex].logicalX ?? 0) - (current.logicalX ?? 0)))) {
        previousIndex = candidate;
      }
    }
    seen.push(index);
    const active = previousIndex === undefined ? undefined : groupForLine.get(previousIndex);
    if (previousIndex !== undefined && active) {
      const previous = blocks[previousIndex];
      const referenceH = Math.max(heights[previousIndex], heights[index]);
      const deltaY = current.logicalY - previous.logicalY;
      const continuation = !isLongRow(index)
        && heights[index] <= 32
        && !current.original.includes('\n') && !codeLike(current.original)
        && (current.logicalW ?? 0) >= 80
        && current.original.replace(/\s/g, '').length >= 8
        && !/[。！？.!?;:：]\s*$/.test(previous.original);
      if (Math.abs((current.logicalX ?? 0) - (blocks[active[0]].logicalX ?? 0)) <= 24
        && referenceH / Math.max(1, Math.min(heights[previousIndex], heights[index])) <= 1.3
        // A long row after a paragraph gap is a new paragraph even when its
        // left edge and font height match. Allowing 1.7x joined separate
        // paragraphs in the real dense Chinese screenshot and made one long
        // translation shrink unrelated lines through the shared font fit.
        && deltaY >= referenceH * 0.8 && deltaY <= referenceH * 1.4
        && (isLongRow(index) || continuation)) {
        active.push(index);
        groupForLine.set(index, active);
        continue;
      }
    }
    if (isLongRow(index)) {
      const group = [index];
      groups.push(group);
      groupForLine.set(index, group);
    }
  }
  return groups.filter((group) => group.length >= 2);
}

/** Keep parallel prose columns independent when a translation needs wrapping. */
export function estimateDenseProseColumnWidths(blocks: OverlayBlock[], heights: number[]): (number | undefined)[] {
  const widths: (number | undefined)[] = blocks.map(() => undefined);
  const columns = denseProseGroups(blocks).map((indices) => ({
    indices,
    left: Math.min(...indices.map((i) => blocks[i].logicalX)),
    right: Math.max(...indices.map((i) => blocks[i].logicalX + blocks[i].logicalW)),
    top: Math.min(...indices.map((i) => blocks[i].logicalY)),
    bottom: Math.max(...indices.map((i) => blocks[i].logicalY + blocks[i].logicalH)),
    lineHeight: Math.min(...indices.map((i) => heights[i])),
  }));
  for (const column of columns) {
    const hasParallelColumn = columns.some((other) => {
      if (other === column) return false;
      const gap = Math.max(column.left, other.left) - Math.min(column.right, other.right);
      const overlapY = Math.min(column.bottom, other.bottom) - Math.max(column.top, other.top);
      return gap >= 8 && overlapY >= Math.min(column.lineHeight, other.lineHeight) * 0.6;
    });
    if (!hasParallelColumn) continue;
    // Use only the known source envelope, not the empty gutter: it can contain
    // a separator or controls that OCR did not detect. Short final lines may
    // use the rest of their own paragraph's width, but never another column.
    for (const i of column.indices) widths[i] = Math.max(40, column.right - blocks[i].logicalX);
  }
  return widths;
}

/**
 * 同行键值列 / 表格列横向防踩踏：
 * 对同一水平行（垂直重叠 >= 45% 较小行高）右侧存在近邻块（other.logicalX >= block.logicalX + block.logicalW + 4）
 * 的卡片，收敛其横向最大宽度为 Math.max(block.logicalW, nearestRightX - block.logicalX - 6)，
 * 防止 3D 属性面板或表格左列的长译文横向覆盖右列数值。
 */
export function estimateSameRowRightLimits(
  blocks: Array<Pick<OverlayBlock, 'logicalX' | 'logicalY' | 'logicalW' | 'logicalH'>>,
): (number | undefined)[] {
  return blocks.map((block, index) => {
    const x1 = block.logicalX;
    const x2 = x1 + block.logicalW;
    const y1 = block.logicalY;
    const y2 = y1 + block.logicalH;
    let nearestRightX = Infinity;
    for (let j = 0; j < blocks.length; j++) {
      if (j === index) continue;
      const other = blocks[j];
      const ox1 = other.logicalX;
      if (ox1 < x2 + 4) continue;
      const oy1 = other.logicalY;
      const oy2 = oy1 + other.logicalH;
      const overlapY = Math.min(y2, oy2) - Math.max(y1, oy1);
      const minH = Math.min(block.logicalH, other.logicalH);
      if (minH > 0 && overlapY >= minH * 0.45 && ox1 < nearestRightX) {
        nearestRightX = ox1;
      }
    }
    if (!Number.isFinite(nearestRightX)) return undefined;
    return Math.max(block.logicalW, nearestRightX - x1 - 6);
  });
}

/** Shared budget for font fitting and the card's actual CSS max-width. */
export function getOverlayCardMaxWidth(
  block: Pick<OverlayBlock, 'logicalX' | 'logicalW' | 'layoutMaxWidth' | 'layoutRight'>,
  viewportWidth: number, x = block.logicalX, manuallyMoved = false,
): number {
  const preferred = Math.max(40, Math.min(
    Math.max(40, viewportWidth - x - 20),
    block.layoutMaxWidth ?? Math.max(Math.round(block.logicalW * 1.6 + 16), 120),
  ));
  // The desktop is wider than a captured bubble or panel. Ink that expands
  // beyond that selection is both misplaced on screen and cut off on export.
  // A deliberate drag may leave the selection; automatic layout may not.
  return !manuallyMoved && Number.isFinite(block.layoutRight)
    ? Math.min(preferred, Math.max(1, block.layoutRight! - x)) : preferred;
}

function isDenseTerminalOverlay(
  blocks: Array<Pick<OverlayBlock, 'original' | 'logicalY' | 'logicalH'> & Partial<Pick<OverlayBlock, 'bgCss'>>>,
): boolean {
  if (blocks.length < 12) return false;
  const dark = blocks.filter((block) => {
    const color = block.bgCss?.trim().toLowerCase() ?? '';
    const rgb = color.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (rgb) return Math.max(+rgb[1], +rgb[2], +rgb[3]) <= 55;
    const hex = color.match(/^#([0-9a-f]{6})$/);
    return !!hex && Math.max(...[0, 2, 4].map((offset) => parseInt(hex[1].slice(offset, offset + 2), 16))) <= 55;
  }).length;
  const cues = blocks.filter((block) => /^(?:>|\[OCR\]|\[\*\])|Running|cargo|https?:\/\/|VITE/.test(block.original)).length;
  const compact = blocks.filter((block) => block.logicalY >= 36
    && block.logicalH >= 12 && block.logicalH <= 28
    && !block.original.includes('\n')).length;
  return dark >= blocks.length * 0.8 && cues >= 2 && compact >= blocks.length * 0.7;
}

/**
 * Estimate a stable per-line source height for font sizing. OCR boxes in a
 * dense toolbar often include inconsistent padding or absorb a nearby glyph;
 * sizing each card directly from that raw height makes one translated label
 * much larger than its neighbours. Use nearby blocks on the same visual row
 * as a local reference, while leaving isolated headings and sparse layouts
 * untouched.
 */
export function estimateDenseRowFontHeights(
  blocks: Array<Pick<OverlayBlock, 'original' | 'logicalY' | 'logicalH'> & Partial<Pick<OverlayBlock, 'logicalX' | 'logicalW' | 'bgCss'>>>
): number[] {
  const heights = blocks.map((block) => {
    const lineCount = Math.max(1, block.original.split(/\r?\n/).filter(Boolean).length);
    return Math.max(1, block.logicalH / lineCount);
  });
  const rows: number[][] = [];
  // Same-y text in separate panels need not have the same font. Normalize
  // compact, horizontally neighboring controls only; paragraph lines get
  // their own per-column normalization below. X order keeps a toolbar's
  // transitive neighbors together even when OCR top edges have small jitter.
  const order = blocks.map((_, i) => i).filter((i) =>
    !blocks[i].original.includes('\n') && blocks[i].original.replace(/\s/g, '').length <= 24
      && (blocks[i].logicalW ?? 0) <= 220 && heights[i] <= 36,
  ).sort((a, b) => (blocks[a].logicalX ?? 0) - (blocks[b].logicalX ?? 0)
    || blocks[a].logicalY - blocks[b].logicalY);

  for (const index of order) {
    const row = rows.find((indices) => {
      const rowYs = indices.map((i) => blocks[i].logicalY);
      const minY = Math.min(...rowYs, blocks[index].logicalY);
      const maxY = Math.max(...rowYs, blocks[index].logicalY);
      if (maxY - minY > 6) return false;
      const block = blocks[index];
      return indices.some((i) => {
        const peer = blocks[i];
        if (block.logicalX === undefined || block.logicalW === undefined
          || peer.logicalX === undefined || peer.logicalW === undefined) return true;
        const gap = Math.max(block.logicalX, peer.logicalX)
          - Math.min(block.logicalX + block.logicalW, peer.logicalX + peer.logicalW);
        return gap <= Math.max(24, Math.min(heights[index], heights[i]) * 2);
      });
    });
    if (row) row.push(index);
    else rows.push([index]);
  }

  const normalized = [...heights];
  for (const row of rows) {
    if (row.length < 2) continue;
    const sortedHeights = row.map((i) => heights[i]).sort((a, b) => a - b);
    // The lower median resists tall outlier boxes better when a row has an
    // even number of OCR blocks (e.g. one icon-sized false detection).
    const reference = sortedHeights[Math.floor((sortedHeights.length - 1) / 2)];
    for (const index of row) {
      const ratio = heights[index] / reference;
      if (row.length >= 3) {
        normalized[index] = Math.min(
          Math.max(heights[index], reference * 0.8),
          reference * 1.2
        );
      } else if (ratio >= 1.55) {
        // With only two peers, adjust only a clear outlier; ordinary mixed-size
        // labels are too ambiguous to flatten confidently.
        normalized[index] = Math.min(heights[index], reference * 1.2);
      }
    }
  }
  // Stacked sidebar / menu columns share the same left edge and typography,
  // yet DBNet padding or absorbed UI icons can inflate some rows while leaving
  // neighbours smaller. Normalize coherent vertical menu columns (>= 3 items)
  // without touching isolated headings or mixed-scale pairs.
  const rowNormalized = new Set(rows.filter((r) => r.length >= 2).flat());
  const colOrder = blocks
    .map((_, i) => i)
    .filter((i) =>
      !rowNormalized.has(i)
      && blocks[i].logicalX !== undefined
      && !blocks[i].original.includes('\n')
      && blocks[i].original.replace(/\s/g, '').length <= 24
      && (blocks[i].logicalW ?? 0) <= 220
      && heights[i] <= 36,
    )
    .sort((a, b) => blocks[a].logicalY - blocks[b].logicalY
      || (blocks[a].logicalX ?? 0) - (blocks[b].logicalX ?? 0));
  const columns: number[][] = [];
  for (const index of colOrder) {
    const col = columns.find((indices) => {
      const prev = blocks[indices[indices.length - 1]];
      const curr = blocks[index];
      if (Math.abs((prev.logicalX ?? 0) - (curr.logicalX ?? 0)) > 24) return false;
      const gapY = curr.logicalY - prev.logicalY;
      const refH = Math.max(heights[indices[indices.length - 1]], heights[index]);
      if (gapY <= 0 || gapY > refH * 3.5) return false;
      const colHeights = [...indices.map((i) => heights[i]), heights[index]];
      const minH = Math.min(...colHeights);
      const maxH = Math.max(...colHeights);
      return maxH / Math.max(1, minH) <= 1.55;
    });
    if (col) col.push(index);
    else columns.push([index]);
  }
  for (const col of columns) {
    if (col.length < 3) continue;
    const sortedHeights = col.map((i) => heights[i]).sort((a, b) => a - b);
    const reference = sortedHeights[Math.floor((sortedHeights.length - 1) / 2)];
    for (const index of col) {
      normalized[index] = Math.min(
        Math.max(normalized[index], reference * 0.85),
        reference * 1.15,
      );
    }
  }
  // A paragraph is commonly detected as one box per physical line. DBNet
  // padding may differ by several pixels between those lines even though the
  // source font is uniform. Normalize only neighbouring long rows with the
  // same left margin; do not flatten headings, buttons or unrelated columns.
  for (const group of denseProseGroups(blocks)) {
    const sorted = group.map((i) => normalized[i]).sort((a, b) => a - b);
    const reference = (sorted[Math.floor((sorted.length - 1) / 2)]
      + sorted[Math.floor(sorted.length / 2)]) / 2;
    for (const index of group) {
      normalized[index] = reference;
    }
  }
  // Terminal glyphs occupy more of a detector box than proportional UI text.
  // Use one scene-wide body reference: per-fragment scaling is what produces
  // the user's "one word big, next word small" effect in dense log captures.
  if (isDenseTerminalOverlay(blocks)) {
    const body = normalized.filter((_, i) => blocks[i].logicalY >= 36).sort((a, b) => a - b);
    const reference = body[Math.floor(body.length / 2)];
    if (reference > 0 && body.filter((height) => height >= reference * 0.7
      && height <= reference * 1.3).length >= body.length * 0.8) {
      return normalized.map((height, i) => blocks[i].logicalY >= 36 ? reference * 1.18 : height);
    }
  }
  return normalized;
}

/** Keep physical lines of one paragraph at one size after width fitting. */
export function estimateDenseProseFontSizes(
  blocks: OverlayBlock[], heights: number[], viewportWidth: number,
  measure: (text: string, fontSize: number) => number,
  showOriginal = false,
): (number | undefined)[] {
  const sizes: (number | undefined)[] = blocks.map(() => undefined);
  for (const group of denseProseGroups(blocks)) {
    const baseSizes: number[] = [];
    const fitted = group.map((i) => {
      const block = blocks[i];
      const original = block.original;
      const nonSpace = Math.max(1, original.replace(/\s/g, '').length);
      const cjkCount = (original.match(/[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length;
      const base = Math.max(10, heights[i]) * (cjkCount / nonSpace > 0.3 ? 0.72 : 0.66);
      baseSizes.push(base);
      const text = (showOriginal ? original : block.translated || original).replace(/\s*\n+\s*/g, ' ').trim();
      const measured = measure(text, base) || text.length * base * (cjkCount / nonSpace > 0.3 ? 1.05 : 0.52);
      // A capture edge is a wrapping fence, not a reason to shrink all the
      // lines of a paragraph again. Keep its existing source/column fit;
      // the rendered card enforces layoutRight and reports its actual height.
      const cardMaxWidth = getOverlayCardMaxWidth({ ...block, layoutRight: undefined }, viewportWidth);
      const allowed = Math.min(Math.max(block.logicalW * 1.05, 60), Math.max(cardMaxWidth - 4, 40));
      return measured > allowed ? base * allowed / measured * 0.97 : base;
    });
    const sortedBases = [...baseSizes].sort((a, b) => a - b);
    const medianBase = sortedBases[Math.floor(sortedBases.length / 2)];
    // A single very long translation must not force the whole paragraph to
    // 9px. Keep a source-relative readable floor; overflowing rows wrap and
    // the AABB resolver moves the subsequent cards.
    const commonSize = Math.min(medianBase, Math.max(11, medianBase * 0.78, Math.min(...fitted)));
    for (const i of group) sizes[i] = commonSize;
  }
  return sizes;
}

/** Horizontal intersection of two blocks (> COLLISION_EPS → same column band). */
function overlapXOf<T extends OverlayBlock>(getW: (b: T) => number, a: T, b: T): number {
  return (
    Math.min(a.logicalX + getW(a), b.logicalX + getW(b)) - Math.max(a.logicalX, b.logicalX)
  );
}

function fitOverflowingBands<T extends OverlayBlock>(
  rows: T[], getH: (row: T) => number, getW: (row: T) => number,
  top: number, bottom: number, preferredGap: number,
): void {
  const visited = new Set<number>();
  for (let start = 0; start < rows.length; start++) {
    if (visited.has(start) || rows[start].logicalY + getH(rows[start]) <= bottom) continue;

    // Only the connected band can constrain these positions. A separate
    // column should stay at its source coordinates.
    const band = [start];
    visited.add(start);
    for (const index of band) {
      for (let next = 0; next < rows.length; next++) {
        if (visited.has(next) || overlapXOf(getW, rows[index], rows[next]) <= COLLISION_EPS) continue;
        visited.add(next);
        band.push(next);
      }
    }

    // Use source order and fractional CSS pixels. Integer rounding on every
    // row otherwise consumes space that the browser can render precisely.
    const ordered = band.sort((a, b) => a - b).map((index) => rows[index]);
    const heights = ordered.map(getH);
    const successors = ordered.map((row, index) => ordered.flatMap((other, next) =>
      next > index && overlapXOf(getW, row, other) > COLLISION_EPS ? [next] : []));
    const minimumGap = Math.min(1, preferredGap);
    let gap = preferredGap;
    while (true) {
      const latest = heights.map((height) => bottom - height);
      for (let index = ordered.length - 1; index >= 0; index--) {
        for (const next of successors[index]) {
          latest[index] = Math.min(latest[index], latest[next] - gap - heights[index]);
        }
      }
      if (latest.every((y) => y >= top)) {
        const earliest = ordered.map(() => top);
        ordered.forEach((row, index) => {
          row.logicalY = Math.max(earliest[index], Math.min(row.logicalY, latest[index]));
          for (const next of successors[index]) {
            earliest[next] = Math.max(earliest[next], row.logicalY + heights[index] + gap);
          }
        });
        break;
      }
      if (gap <= minimumGap) break;
      gap = Math.max(minimumGap, gap - 1);
    }
  }
}

export function resolveAABBCollisions<T extends OverlayBlock>(
  blocks: T[],
  containerWidth: number,
  containerHeight: number,
  margin = 4,
  bounds?: { top?: number; bottom?: number; left?: number; right?: number },
): T[] {
  if (blocks.length === 0) return [];

  const getH = (b: T) => Math.max(b.aabbH ?? 0, b.logicalH);
  const getW = (b: T) => Math.max(b.aabbW ?? 0, b.logicalW);
  const hasBounds = !!bounds
    && Number.isFinite(bounds.top) && Number.isFinite(bounds.bottom)
    && Math.floor(Math.min(containerHeight, bounds.bottom!)) > Math.ceil(Math.max(0, bounds.top!));
  const top = hasBounds ? Math.ceil(Math.max(0, bounds!.top!)) : 0;
  const bottom = hasBounds ? Math.floor(Math.min(containerHeight, bounds!.bottom!)) : containerHeight;
  const leftBound = bounds && Number.isFinite(bounds.left)
    ? Math.max(0, Math.ceil(bounds.left!)) : 0;
  const rightBound = bounds && Number.isFinite(bounds.right) && bounds.right! > leftBound + 40
    ? Math.min(containerWidth, Math.floor(bounds.right!)) : containerWidth;

  // Sort blocks by logicalY ascending
  const resolved = blocks.map((b) => ({ ...b, logicalY: Math.round(b.logicalY) }))
    .sort((a, b) => a.logicalY - b.logicalY);
  const n = resolved.length;

  // ── 0. 横向菜单栏同行弹性避让与微缩 (Horizontal Same-Row Elastic Avoidance & Scaling) ──
  // 针对基线高度完全一致或极其贴近 (<= 4px)、原本沿水平方向并排的菜单项或工具栏按钮，
  // 杜绝因译文稍宽直接被视作纵向冲突下推成阶梯状折行
  // Connected components make adjacency transitive: File→Edit→Render→Window
  // stays one toolbar even when Window is too far from File to be its direct
  // neighbour. Constrain the *whole* component's baseline/height spread so
  // a staircase of OCR boxes cannot accidentally merge separate rows.
  const parent = resolved.map((_, i) => i);
  const rowMinY = resolved.map((b) => b.logicalY);
  const rowMaxY = [...rowMinY];
  const rowMinH = resolved.map(getH);
  const rowMaxH = [...rowMinH];
  const compactControl = (b: T) => b.logicalW <= 220 && b.logicalH <= 36
    && b.original.replace(/\s/g, '').length <= 24;
  const rootOf = (index: number): number => {
    while (parent[index] !== index) index = parent[index];
    return index;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // Long paragraph fragments or wide headings are not toolbar controls.
      // Elastic X shifts on those boxes make prose visibly detach from its
      // source even when the OCR itself is correct.
      if (!compactControl(resolved[i]) || !compactControl(resolved[j])) continue;
      const left = resolved[i].logicalX <= resolved[j].logicalX ? resolved[i] : resolved[j];
      const right = left === resolved[i] ? resolved[j] : resolved[i];
      const sideBySide = Math.abs(left.logicalX - right.logicalX) >= Math.min(getW(left), getW(right)) * 0.4;
      const gap = right.logicalX - (left.logicalX + getW(left));
      const nearby = gap <= Math.max(getW(left), getW(right)) * 1.5 + 32;
      if (!sideBySide || !nearby) continue;
      const a = rootOf(i), b = rootOf(j);
      if (a === b) continue;
      const minY = Math.min(rowMinY[a], rowMinY[b]);
      const maxY = Math.max(rowMaxY[a], rowMaxY[b]);
      const minH = Math.min(rowMinH[a], rowMinH[b]);
      const maxH = Math.max(rowMaxH[a], rowMaxH[b]);
      if (maxY - minY > 4 || maxH - minH > 8) continue;
      parent[b] = a;
      rowMinY[a] = minY; rowMaxY[a] = maxY;
      rowMinH[a] = minH; rowMaxH[a] = maxH;
    }
  }
  const rowMap = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = rootOf(i);
    rowMap.set(root, [...(rowMap.get(root) ?? []), i]);
  }
  const sameRowGroups = [...rowMap.values()].filter((group) => group.length > 1);

  const horizAdjusted = new Array<boolean>(n).fill(false);

  for (const group of sameRowGroups) {
    group.sort((a, b) => resolved[a].logicalX - resolved[b].logicalX);

    // 弹性向右避让
    for (let k = 0; k < group.length - 1; k++) {
      const cur = group[k];
      const next = group[k + 1];
      const rightEdge = resolved[cur].logicalX + getW(resolved[cur]) + margin;
      if (rightEdge > resolved[next].logicalX) {
        resolved[next].logicalX = rightEdge;
        horizAdjusted[next] = true;
      }
    }

    // 若行尾超出可用边界（选区右界或容器右界），执行同行等比微缩
    const last = group[group.length - 1];
    const rowRight = resolved[last].logicalX + getW(resolved[last]);
    if (rowRight > rightBound - margin) {
      const first = group[0];
      const startX = resolved[first].logicalX;
      const availableW = Math.max(40, rightBound - margin - startX);
      const totalNeeded = rowRight - startX;
      const scale = Math.max(0.65, availableW / totalNeeded);

      let curX = startX;
      for (const idx of group) {
        const origW = getW(resolved[idx]);
        const newW = Math.round(origW * scale);
        resolved[idx].logicalX = Math.round(curX);
        resolved[idx].logicalW = Math.min(resolved[idx].logicalW, newW);
        resolved[idx].layoutMaxWidth = Math.min(resolved[idx].layoutMaxWidth ?? Infinity, newW);
        resolved[idx].aabbW = newW;
        horizAdjusted[idx] = true;
        curX += newW + margin;
      }
    }
  }

  // 同行键值列 / 表格列右邻宽度收敛：避免左列译文横向覆盖右侧数值或表格列
  const sameRowRightLimits = estimateSameRowRightLimits(resolved);
  for (let i = 0; i < n; i++) {
    const limit = sameRowRightLimits[i];
    if (limit !== undefined) {
      resolved[i].layoutMaxWidth = resolved[i].layoutMaxWidth !== undefined
        ? Math.min(resolved[i].layoutMaxWidth!, limit)
        : limit;
    }
  }

  // 1. Top-down push operator (cascading: pushed cards re-check earlier cards)
  for (let j = 0; j < n; j++) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < j; i++) {
        const bi = resolved[i];
        const bj = resolved[j];

        const hi = getH(bi);
        const hj = getH(bj);

        const overlapX = overlapXOf(getW, bi, bj);
        const overlapY = Math.min(bi.logicalY + hi, bj.logicalY + hj) - Math.max(bi.logicalY, bj.logicalY);

        if (overlapX > COLLISION_EPS && overlapY > COLLISION_EPS) {
          const newY = Math.ceil(bi.logicalY + hi + margin);
          if (newY > bj.logicalY) {
            resolved[j].logicalY = newY;
            changed = true;
          }
        }
      }
    }
  }

  // 2. Bottom overflow: pull the chain upward, gap-preserving (≥ margin) —
  // unlike proportional subtraction this can never re-introduce overlaps.
  // Constraint direction freezes the post-push vertical order: live positions
  // may invert while pulling (a card can end up above an earlier one), and the
  // frozen order keeps every horizontally-overlapping pair constrained
  // exactly once (the lower of the two clears the upper's top). Bottom-most
  // first, so each final position bounds everything above it. Multi-column
  // safe: only pairs sharing a column band (overlapX > eps) chain together.
  const snapY = resolved.map((b) => b.logicalY);
  const order = resolved.map((_, idx) => idx).sort((a, b) => snapY[b] - snapY[a]);
  for (const idx of order) {
    const bi = resolved[idx];
    const hi = getH(bi);
    let limitBottom = bottom;
    for (let j = 0; j < n; j++) {
      if (j === idx || snapY[j] <= snapY[idx]) continue;
      const bj = resolved[j];
      if (overlapXOf(getW, bi, bj) > COLLISION_EPS) {
        limitBottom = Math.min(limitBottom, bj.logicalY - margin);
      }
    }
    if (bi.logicalY + hi > limitBottom) {
      bi.logicalY = Math.floor(limitBottom - hi);
    }
  }

  // 3. Repair the top bound in the SAME frozen vertical order. Clamping every
  // negative Y independently used to pile several oversized rows at y=0.
  // Keep font size and spacing while repairing the top bound. Independent
  // horizontal bands do not drag one another down.
  for (const idx of [...order].reverse()) {
    const bi = resolved[idx];
    let minY = top;
    for (let j = 0; j < n; j++) {
      if (snapY[j] >= snapY[idx] || overlapXOf(getW, bi, resolved[j]) <= COLLISION_EPS) continue;
      minY = Math.max(minY, resolved[j].logicalY + getH(resolved[j]) + margin);
    }
    bi.logicalY = Math.max(Math.round(bi.logicalY), Math.ceil(minY));
  }
  // Horizontal clamping: pass-0 pushed blocks stay inside [leftBound, rightBound];
  // unpushed solitary blocks still clamp safely inside [0, viewportWidth - width].
  for (let i = 0; i < n; i++) {
    const width = getW(resolved[i]);
    const minX = horizAdjusted[i] ? leftBound : 0;
    const maxX = horizAdjusted[i] ? rightBound : containerWidth;
    const clampedX = Math.round(
      Math.max(minX, Math.min(resolved[i].logicalX, Math.max(minX, maxX - width)))
    );
    resolved[i].logicalX = clampedX;
    for (let j = 0; j < i; j++) {
      const bi = resolved[j];
      const bj = resolved[i];
      const overlapY = Math.min(bi.logicalY + getH(bi), bj.logicalY + getH(bj))
        - Math.max(bi.logicalY, bj.logicalY);
      if (overlapY > COLLISION_EPS && overlapXOf(getW, bi, bj) > COLLISION_EPS) {
        bj.logicalY = Math.max(bj.logicalY, Math.ceil(bi.logicalY + getH(bi) + margin));
      }
    }
  }

  if (hasBounds) {
    fitOverflowingBands(resolved, getH, getW, Math.max(0, bounds!.top!),
      Math.min(containerHeight, bounds!.bottom!), margin);
  }

  return resolved;
}
