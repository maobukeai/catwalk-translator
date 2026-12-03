export type DiffTokenType = 'same' | 'added' | 'removed';

export interface DiffToken {
  type: DiffTokenType;
  text: string;
}

export interface TextDiffResult {
  tokens: DiffToken[];
  similarity: number;
}

/**
 * 中英文混合分词：
 * - 英文 / 数字 / 带内部连接符的词（如 sub-surface、don't、2.5）按完整词切分
 * - 连续空白字符作为一个 token 保留（确保重组文本完全保真）
 * - 中文/日韩字符与标点按单字/单符号切分
 */
const DIFF_TOKEN_REGEX = /[A-Za-z0-9]+(?:[.'’-][A-Za-z0-9]+)*|\s+|[\s\S]/gu;
const WHITESPACE_ONLY_REGEX = /^\s+$/;
const MAX_LCS_CELLS = 120_000;

export function tokenizeForDiff(text: string): string[] {
  if (!text) return [];
  return text.match(DIFF_TOKEN_REGEX) ?? [];
}

function isMeaningfulToken(token: string): boolean {
  return token.length > 0 && !WHITESPACE_ONLY_REGEX.test(token);
}

function mergeAdjacentTokens(rawTokens: DiffToken[]): DiffToken[] {
  const merged: DiffToken[] = [];
  for (const token of rawTokens) {
    if (!token.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === token.type) {
      prev.text += token.text;
    } else {
      merged.push({ type: token.type, text: token.text });
    }
  }
  return merged;
}

function computeMeaningfulSimilarity(
  baseTokens: string[],
  candidateTokens: string[],
  sameMeaningfulCount: number
): number {
  const baseMeaningful = baseTokens.filter(isMeaningfulToken).length;
  const candidateMeaningful = candidateTokens.filter(isMeaningfulToken).length;
  const total = baseMeaningful + candidateMeaningful;
  if (total === 0) {
    return baseTokens.join('') === candidateTokens.join('') ? 100 : 0;
  }
  const ratio = (2 * sameMeaningfulCount) / total;
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

/**
 * 计算两段译文之间的词/字级 LCS 差异与相似度（0–100）：
 * - `same`: 主译文与备选译文一致的片段
 * - `removed`: 主译文中有、备选译文中删去或替换的片段
 * - `added`: 备选译文相对主译文新增或改写的片段
 */
export function diffTokens(baseText: string, candidateText: string): TextDiffResult {
  const safeBase = baseText ?? '';
  const safeCandidate = candidateText ?? '';

  if (safeBase === safeCandidate) {
    return {
      tokens: safeBase ? [{ type: 'same', text: safeBase }] : [],
      similarity: 100,
    };
  }

  const a = tokenizeForDiff(safeBase);
  const b = tokenizeForDiff(safeCandidate);

  if (a.length === 0) {
    return {
      tokens: b.length > 0 ? [{ type: 'added', text: safeCandidate }] : [],
      similarity: 0,
    };
  }
  if (b.length === 0) {
    return {
      tokens: [{ type: 'removed', text: safeBase }],
      similarity: 0,
    };
  }

  // 先剥离公共前后缀，大幅缩小 DP 规模并加速常见相似译文比对
  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);

  const rawResult: DiffToken[] = [];
  let sameMeaningfulCount = 0;

  for (let i = 0; i < prefixLen; i++) {
    rawResult.push({ type: 'same', text: a[i] });
    if (isMeaningfulToken(a[i])) sameMeaningfulCount++;
  }

  const m = midA.length;
  const n = midB.length;

  if (m === 0 && n > 0) {
    for (let j = 0; j < n; j++) {
      rawResult.push({ type: 'added', text: midB[j] });
    }
  } else if (n === 0 && m > 0) {
    for (let i = 0; i < m; i++) {
      rawResult.push({ type: 'removed', text: midA[i] });
    }
  } else if (m > 0 && n > 0) {
    if (m * n <= MAX_LCS_CELLS) {
      // 标准扁平化 Int32Array LCS 动态规划表
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);

      for (let i = m - 1; i >= 0; i--) {
        const rowOffset = i * cols;
        const nextRowOffset = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j--) {
          if (midA[i] === midB[j]) {
            dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
          } else {
            const down = dp[nextRowOffset + j];
            const right = dp[rowOffset + j + 1];
            dp[rowOffset + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midA[i] === midB[j]) {
          rawResult.push({ type: 'same', text: midA[i] });
          if (isMeaningfulToken(midA[i])) sameMeaningfulCount++;
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          rawResult.push({ type: 'removed', text: midA[i] });
          i++;
        } else {
          rawResult.push({ type: 'added', text: midB[j] });
          j++;
        }
      }
      while (i < m) {
        rawResult.push({ type: 'removed', text: midA[i++] });
      }
      while (j < n) {
        rawResult.push({ type: 'added', text: midB[j++] });
      }
    } else {
      // 超长文档安全回退：基于词频集合做线性级高亮与相似度估算，防止主线程卡顿
      const baseFreq = new Map<string, number>();
      for (const tok of midA) {
        baseFreq.set(tok, (baseFreq.get(tok) || 0) + 1);
      }
      const candFreq = new Map<string, number>();
      for (const tok of midB) {
        candFreq.set(tok, (candFreq.get(tok) || 0) + 1);
      }
      for (const tok of midA) {
        if (!candFreq.has(tok)) {
          rawResult.push({ type: 'removed', text: tok });
        }
      }
      for (const tok of midB) {
        const remaining = baseFreq.get(tok) || 0;
        if (remaining > 0) {
          baseFreq.set(tok, remaining - 1);
          rawResult.push({ type: 'same', text: tok });
          if (isMeaningfulToken(tok)) sameMeaningfulCount++;
        } else {
          rawResult.push({ type: 'added', text: tok });
        }
      }
    }
  }

  for (let i = a.length - suffixLen; i < a.length; i++) {
    rawResult.push({ type: 'same', text: a[i] });
    if (isMeaningfulToken(a[i])) sameMeaningfulCount++;
  }

  return {
    tokens: mergeAdjacentTokens(rawResult),
    similarity: computeMeaningfulSimilarity(a, b, sameMeaningfulCount),
  };
}
