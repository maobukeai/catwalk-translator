import { hasUsableTranslation } from './pipelineDiagnostics';
import { evaluateTranslationQuality } from './smartQualityFilter';
import { cmdAddHistory, cmdBatchSetFavorite, cmdGetHistory } from './tauri';
import type { TextQueryResponse } from './types';

export interface LookupCacheEntry {
  response: TextQueryResponse;
  // Apply a newly enabled preference once per cached lookup. Later manual changes win.
  favoriteHandled?: boolean;
}

export async function syncLookupHistory(
  entry: LookupCacheEntry,
  autoFavoriteEnabled: boolean,
  isCurrent: () => boolean,
) {
  const { original, results } = entry.response;
  const best = results.find(hasUsableTranslation);
  const history = await cmdGetHistory();
  if (!isCurrent()) return;

  const existing = history.find((item) => item.original === original);
  if (existing?.isFavorite) entry.favoriteHandled = true;
  if (entry.favoriteHandled || !best) {
    return { favorite: Boolean(existing?.isFavorite), changed: false };
  }

  const favorite = autoFavoriteEnabled &&
    evaluateTranslationQuality(original, best.translated, best.sourceTier).isQuality;
  if (!existing) {
    await cmdAddHistory({
      id: `hist_${crypto.randomUUID()}`,
      original,
      translated: best.translated,
      sourceTier: best.sourceTier,
      timestamp: new Date().toLocaleTimeString(),
      isFavorite: favorite,
    });
  } else if (favorite) {
    if (await cmdBatchSetFavorite([existing.id], true) === 0) return;
  }
  if (favorite) entry.favoriteHandled = true;
  return { favorite, changed: !existing || favorite };
}
