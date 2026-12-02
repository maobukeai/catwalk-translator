/** Current engine responses carry a status tier. Older cached results sometimes only carry a placeholder. */
export function isTranslationFailure(text: string, sourceTier = ''): boolean {
  if (/翻译失败|untranslated|auth error|quota error|config required|\((?:retry|unconfigured)\)/i.test(sourceTier)) return true;
  const value = text.trim();
  if (!value || value === '网络连接超时，点击重试' || value === "It's not working...") return true;
  return value.startsWith('[') && value.endsWith(']') &&
    /点击重试|未配置|需配置|API Key 无效|额度不足|鉴权失败|请检查模型配置/.test(value);
}
