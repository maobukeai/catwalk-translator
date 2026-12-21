/** Return false when the caller should fall back to copying the text. */
export function tryDownloadText(text: string, filename: string, mimeType: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  try {
    const anchor = document.createElement('a');
    const url = URL.createObjectURL(new Blob([text], { type: mimeType }));
    try {
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      return true;
    } finally {
      anchor.remove();
      URL.revokeObjectURL?.(url);
    }
  } catch {
    return false;
  }
}

export interface BilingualText {
  sourceText: string;
  translationText: string;
  sourceLangLabel: string;
  targetLangLabel: string;
}

/** 生成双语对照 Markdown 导出文本 */
export function buildBilingualMarkdown(params: BilingualText & { timestamp?: Date }): string {
  const dt = params.timestamp || new Date();
  const iso = dt.toISOString().replace('T', ' ').slice(0, 19);
  return [
    '# 猫步翻译 · 双语对照',
    '',
    `- **源语言**：${params.sourceLangLabel}`,
    `- **目标语言**：${params.targetLangLabel}`,
    `- **导出时间**：${iso}`,
    '',
    '## 原文',
    '',
    params.sourceText.trim(),
    '',
    '## 译文',
    '',
    params.translationText.trim(),
    '',
  ].join('\n');
}
