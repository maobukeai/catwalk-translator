import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X, Copy, Check, Volume2, Star, Pin, BookPlus, ArrowUpRight } from 'lucide-react';
import {
  cmdAddHistory,
  cmdGetHistory,
  cmdGetLookupPayload,
  cmdHideLookupPopup,
  cmdOpenPin,
  cmdToggleFavorite,
  cmdUpsertCustomGlossaryEntry,
  isTauri,
} from '../../services/tauri';
import { speakText } from '../../services/tts';
import { detectSpeechLang } from '../../services/langDetect';
import { isTranslationFailure } from '../../services/translationStatus';
import { useAppTheme } from '../../hooks/useAppTheme';
import { useSettingsStore } from '../../stores/useSettingsStore';
import type { WordDetail, MultiEngineTranslation, HistoryItem, PinPayload } from '../../services/types';

/** 无感查词浮窗(load = lookup_popup 窗口):划词句子翻译 / 悬停词卡。
 *  不抢焦点:靠关闭按钮、鼠标移出、12 秒无操作或下一次取词收起。 */
export interface LookupPayload {
  kind: 'selection' | 'hover';
  text: string;
  translation?: string | null;
  sourceTier?: string | null;
  wordDetail?: WordDetail | null;
  engines?: MultiEngineTranslation[] | null;
  tsMs: number;
}

export const LookupPopupApp: React.FC = () => {
  const [payload, setPayload] = useState<LookupPayload | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedEngineIdx, setCopiedEngineIdx] = useState<number | null>(null);
  const [isHovering, setIsHovering] = useState(false);
  const [lifeCycleKey, setLifeCycleKey] = useState(0);
  const [isFavorite, setIsFavorite] = useState(false);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [openInMainBusy, setOpenInMainBusy] = useState(false);
  const [openInMainError, setOpenInMainError] = useState(false);
  const [glossarySaved, setGlossarySaved] = useState(false);
  const [glossaryBusy, setGlossaryBusy] = useState(false);
  const { isLight } = useAppTheme();
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const engineCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isHoveringRef = useRef(false);
  const payloadSeqRef = useRef(0);

  const hide = useCallback(() => {
    cmdHideLookupPopup().catch(() => undefined);
  }, []);

  // 组件卸载时清理所有活跃定时器
  useEffect(() => {
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      if (engineCopyTimerRef.current) clearTimeout(engineCopyTimerRef.current);
    };
  }, []);

  // 初次挂载拉取 + 监听更新(浮窗常驻隐藏,新取词复用窗口)
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let receivedUpdate = false;
    const unlisteners: (() => void)[] = [];
    const track = (unlisten: () => void) => {
      if (disposed) unlisten();
      else unlisteners.push(unlisten);
    };
    const refreshSettings = () => { if (!disposed) void useSettingsStore.getState().fetchSettings(); };
    const receivePayload = (next: LookupPayload) => {
      payloadSeqRef.current += 1;
      setPayload(next);
    };
    const subscribe = async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        if (disposed) return;
        void listen('settings-updated', refreshSettings).then(track).catch(() => {});
        track(await listen<LookupPayload>('lookup-updated', ({ payload }) => {
          if (disposed) return;
          receivedUpdate = true;
          receivePayload(payload);
        }, { target: 'lookup_popup' }));
      } finally {
        if (!disposed) {
          refreshSettings();
          const initial = await cmdGetLookupPayload();
          if (!disposed && !receivedUpdate && initial) receivePayload(initial as LookupPayload);
        }
      }
    };
    void subscribe().catch(console.warn);
    return () => {
      disposed = true;
      payloadSeqRef.current += 1;
      unlisteners.forEach(unlisten => unlisten());
    };
  }, []);

  // 12 秒无操作自动收起(每次新 payload 重置)
  useEffect(() => {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (engineCopyTimerRef.current) clearTimeout(engineCopyTimerRef.current);
    setCopied(false);
    setCopiedEngineIdx(null);
    setIsFavorite(false);
    setFavoriteBusy(false);
    setPinBusy(false);
    setOpenInMainBusy(false);
    setOpenInMainError(false);
    setGlossarySaved(false);
    setGlossaryBusy(false);
    setLifeCycleKey((k) => k + 1);
    if (payload && !isHoveringRef.current) {
      hideTimerRef.current = setTimeout(hide, 12_000);
    }
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [payload, hide]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') hide(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hide]);

  const resolvePrimaryTranslation = (p: LookupPayload): string => {
    const detail = p.wordDetail ?? null;
    const firstEngine = (p.engines ?? []).find((e) => e.translated?.trim())?.translated;
    if (p.kind === 'hover') {
      return detail?.definition?.trim() || firstEngine?.trim() || p.translation?.trim() || p.text;
    }
    return p.translation?.trim() || detail?.definition?.trim() || firstEngine?.trim() || p.text;
  };

  const resolveSourceTier = (p: LookupPayload): string => {
    const firstEngineTier = (p.engines ?? []).find((e) => e.translated?.trim())?.sourceTier;
    return p.sourceTier || firstEngineTier || (p.kind === 'hover' ? '悬停取词' : '划词翻译');
  };

  const handleCopy = async () => {
    if (!payload) return;
    const text = resolvePrimaryTranslation(payload);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard unavailable */
    }
  };

  const handleCopyEngine = async (translated: string, idx: number) => {
    const cleaned = translated.trim();
    if (!cleaned) return;
    const seq = payloadSeqRef.current;
    try {
      await navigator.clipboard.writeText(cleaned);
      if (seq !== payloadSeqRef.current) return;
      setCopiedEngineIdx(idx);
      if (engineCopyTimerRef.current) clearTimeout(engineCopyTimerRef.current);
      engineCopyTimerRef.current = setTimeout(() => {
        if (seq === payloadSeqRef.current) setCopiedEngineIdx(null);
      }, 1400);
    } catch {
      /* clipboard unavailable */
    }
  };

  const handleSpeak = () => {
    if (!payload) return;
    speakText(payload.text, { lang: detectSpeechLang(payload.text) });
  };

  const handleToggleFavorite = async () => {
    if (!payload || favoriteBusy) return;
    const original = payload.text.trim();
    if (!original) return;
    const translated = resolvePrimaryTranslation(payload);
    const sourceTier = resolveSourceTier(payload);
    const seq = payloadSeqRef.current;
    setFavoriteBusy(true);
    try {
      const history = await cmdGetHistory();
      const existed = history.find((item) => item.original.trim() === original);
      let nextFav: boolean;
      if (existed) {
        nextFav = await cmdToggleFavorite(existed.id);
      } else {
        const idSuffix =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : String(Date.now());
        const newItem: HistoryItem = {
          id: `hist_${idSuffix}`,
          original,
          translated,
          sourceTier,
          timestamp: new Date().toLocaleTimeString(),
          isFavorite: true,
        };
        await cmdAddHistory(newItem);
        nextFav = true;
      }
      if (seq === payloadSeqRef.current) {
        setIsFavorite(nextFav);
      }
    } catch (err) {
      console.warn('LookupPopup toggle favorite failed:', err);
    } finally {
      if (seq === payloadSeqRef.current) {
        setFavoriteBusy(false);
      }
    }
  };

  const handlePin = async () => {
    if (!payload || pinBusy) return;
    const validEngines = (payload.engines ?? []).filter((e) => e.translated?.trim());
    const translated = resolvePrimaryTranslation(payload);
    const sourceTier = resolveSourceTier(payload);
    const alternatives = validEngines.map((e) =>
      e.engineName ? `${e.translated} (${e.engineName})` : e.translated
    );
    const engineOptions = validEngines.map((e) => ({
      engineName: e.engineName,
      translated: e.translated,
      sourceTier: e.sourceTier,
    }));
    const pinX = Math.max(8, Math.round(typeof window !== 'undefined' ? window.screenX || 120 : 120));
    const pinY = Math.max(8, Math.round(typeof window !== 'undefined' ? window.screenY || 120 : 120));
    const pinPayload: PinPayload = {
      id: `pin_lookup_${Date.now()}`,
      title: payload.kind === 'hover' ? `词卡 · ${payload.text.slice(0, 24)}` : '划词贴图',
      blocks: [
        {
          original: payload.text,
          translated,
          sourceTier,
          wordDetail: payload.wordDetail ?? undefined,
          engineOptions: engineOptions.length > 0 ? engineOptions : undefined,
          selectedEngineName: validEngines[0]?.engineName,
          alternatives: alternatives.length > 0 ? alternatives : undefined,
        },
      ],
      x: pinX,
      y: pinY,
      width: 420,
      height: 340,
    };
    const seq = payloadSeqRef.current;
    setPinBusy(true);
    try {
      await cmdOpenPin(pinPayload);
      if (seq === payloadSeqRef.current) hide();
    } catch (err) {
      console.warn('LookupPopup pin failed:', err);
    } finally {
      if (seq === payloadSeqRef.current) {
        setPinBusy(false);
      }
    }
  };

  const handleAddToGlossary = async () => {
    if (!payload || glossaryBusy) return;
    const source = payload.text.trim();
    if (!source) return;
    const target = resolvePrimaryTranslation(payload).trim();
    if (!target) return;
    const seq = payloadSeqRef.current;
    setGlossaryBusy(true);
    try {
      const idSuffix =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}`;
      await cmdUpsertCustomGlossaryEntry({
        id: `gloss_lookup_${idSuffix}`,
        source,
        target,
        category: '划词摘录',
        createdAt: Date.now(),
      });
      if (seq === payloadSeqRef.current) {
        setGlossarySaved(true);
      }
    } catch (err) {
      console.warn('LookupPopup add glossary failed:', err);
    } finally {
      if (seq === payloadSeqRef.current) {
        setGlossaryBusy(false);
      }
    }
  };

  const handleOpenInMain = async () => {
    if (!payload || openInMainBusy) return;
    const text = payload.text.trim();
    if (!text) return;
    const seq = payloadSeqRef.current;
    setOpenInMainBusy(true);
    setOpenInMainError(false);
    try {
      if (isTauri()) {
        const { emitTo } = await import('@tauri-apps/api/event');
        await emitTo('main', 'catwalk:open-in-translator', { text });
      } else {
        window.dispatchEvent(new CustomEvent('catwalk:open-in-translator', { detail: { text } }));
      }
      if (seq === payloadSeqRef.current) hide();
    } catch (err) {
      console.warn('LookupPopup translator handoff failed:', err);
      if (seq === payloadSeqRef.current) setOpenInMainError(true);
    } finally {
      if (seq === payloadSeqRef.current) setOpenInMainBusy(false);
    }
  };

  if (!payload) {
    return <div className="h-screen w-screen" data-tauri-drag-region />;
  }

  const isHover = payload.kind === 'hover';
  const detail = payload.wordDetail ?? null;
  const engines = (payload.engines ?? []).filter((e) => e.translated?.trim()).slice(0, 3);
  const selectionFailed = !isHover && isTranslationFailure(payload.translation || '', payload.sourceTier || '');

  return (
    <div
      className="h-screen w-screen overflow-hidden p-2"
      onMouseEnter={() => {
        isHoveringRef.current = true;
        setIsHovering(true);
        if (leaveTimerRef.current) {
          clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = null;
        }
        if (hideTimerRef.current) {
          clearTimeout(hideTimerRef.current);
          hideTimerRef.current = null;
        }
      }}
      onMouseLeave={() => {
        isHoveringRef.current = false;
        setIsHovering(false);
        // 移出浮窗 400ms 后收起(避免擦过边缘立即消失)
        if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = setTimeout(() => hide(), 400);
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
        hideTimerRef.current = setTimeout(hide, 12_000);
      }}
    >
      <style>{`@keyframes lookupLifeCountdown { from { transform: scaleX(1); } to { transform: scaleX(0); } }`}</style>
      <div
        className={`lookup-vision-shell lookup-vision-enter h-full w-full rounded-[20px] overflow-hidden flex flex-col ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
      >
        {/* 头部：词头 / 原文 + 可点击音标胶囊 + 操作按钮 */}
        <div
          className="pin-vision-header flex items-start justify-between gap-2 px-3.5 pt-2.5 pb-2"
          data-testid="lookup-header"
        >
          <div className="min-w-0 flex-1">
            {isHover ? (
              <>
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className={`text-base font-bold leading-snug break-words tracking-tight select-text ${
                      isLight ? 'text-slate-900' : 'text-zinc-50'
                    }`}
                  >
                    {payload.text}
                  </span>
                  {detail?.pos && (
                    <span className="px-1.5 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
                      {detail.pos}
                    </span>
                  )}
                </div>
                {detail && (detail.phoneticUs || detail.phoneticUk) && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                    {detail.phoneticUs && (
                      <button
                        type="button"
                        onClick={() => speakText(payload.text, { lang: 'en-US' })}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                          isLight
                            ? 'bg-white/75 border-slate-200/80 text-sky-700 hover:bg-[var(--accent-soft)] hover:border-[var(--accent-border)]'
                            : 'bg-white/[0.06] border-white/10 text-sky-300 hover:bg-[var(--accent-soft)] hover:border-[var(--accent-border)]'
                        }`}
                        title="点击朗读美式发音"
                      >
                        <Volume2 className="h-2.5 w-2.5 opacity-80" />
                        <span>US {detail.phoneticUs}</span>
                      </button>
                    )}
                    {detail.phoneticUk && (
                      <button
                        type="button"
                        onClick={() => speakText(payload.text, { lang: 'en-GB' })}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                          isLight
                            ? 'bg-white/75 border-slate-200/80 text-sky-700 hover:bg-[var(--accent-soft)] hover:border-[var(--accent-border)]'
                            : 'bg-white/[0.06] border-white/10 text-sky-300 hover:bg-[var(--accent-soft)] hover:border-[var(--accent-border)]'
                        }`}
                        title="点击朗读英式发音"
                      >
                        <Volume2 className="h-2.5 w-2.5 opacity-80" />
                        <span>UK {detail.phoneticUk}</span>
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                  <span className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
                    划词翻译
                  </span>
                  {payload.sourceTier && (
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono border select-none ${
                        selectionFailed
                          ? isLight
                            ? 'bg-rose-50/90 text-rose-700 border-rose-200/80'
                            : 'bg-rose-500/15 text-rose-300 border-rose-400/30'
                          : isLight
                          ? 'bg-emerald-50/90 text-emerald-700 border-emerald-200/80'
                          : 'bg-emerald-500/15 text-emerald-300 border-emerald-400/25'
                      }`}
                    >
                      {selectionFailed ? `⚠ ${payload.sourceTier}` : payload.sourceTier}
                    </span>
                  )}
                </div>
                <div
                  className={`text-xs leading-snug break-words line-clamp-2 select-text ${
                    isLight ? 'text-slate-600' : 'text-zinc-300'
                  }`}
                >
                  {payload.text}
                </div>
              </>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0 select-none">
            <button
              type="button"
              onClick={handleSpeak}
              className={`p-1.5 rounded-lg transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isLight
                  ? 'hover:bg-[var(--accent-soft)] text-slate-400 hover:text-[var(--accent-text)]'
                  : 'hover:bg-white/10 text-zinc-400 hover:text-zinc-100'
              }`}
              title="朗读原文"
            >
              <Volume2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="lookup-favorite-btn"
              aria-label="收藏生词"
              aria-pressed={isFavorite}
              data-favorited={isFavorite ? 'true' : 'false'}
              disabled={favoriteBusy}
              onClick={() => void handleToggleFavorite()}
              className={`p-1.5 rounded-lg transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] disabled:opacity-50 ${
                isFavorite
                  ? isLight
                    ? 'bg-amber-500/15 text-amber-500 hover:bg-amber-500/20'
                    : 'bg-amber-400/15 text-amber-400 hover:bg-amber-400/25'
                  : isLight
                  ? 'hover:bg-[var(--accent-soft)] text-slate-400 hover:text-amber-500'
                  : 'hover:bg-white/10 text-zinc-400 hover:text-amber-300'
              }`}
              title={isFavorite ? '已收藏至生词本（点击取消）' : '收藏至生词本'}
            >
              <Star className={`h-3.5 w-3.5 ${isFavorite ? 'fill-current' : ''}`} />
            </button>
            <button
              type="button"
              data-testid="lookup-add-glossary-btn"
              aria-label="记入术语库"
              aria-pressed={glossarySaved}
              data-saved={glossarySaved ? 'true' : 'false'}
              disabled={glossaryBusy}
              onClick={() => void handleAddToGlossary()}
              className={`p-1.5 rounded-lg transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] disabled:opacity-50 ${
                glossarySaved
                  ? isLight
                    ? 'bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500/20'
                    : 'bg-emerald-400/15 text-emerald-400 hover:bg-emerald-400/25'
                  : isLight
                  ? 'hover:bg-[var(--accent-soft)] text-slate-400 hover:text-[var(--accent-text)]'
                  : 'hover:bg-white/10 text-zinc-400 hover:text-zinc-100'
              }`}
              title={glossarySaved ? '已记入术语库' : '记入术语库'}
            >
              {glossarySaved ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <BookPlus className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              data-testid="lookup-open-main-btn"
              aria-label="主窗打开"
              disabled={openInMainBusy}
              onClick={() => void handleOpenInMain()}
              className={`p-1.5 rounded-lg transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] disabled:opacity-50 ${
                isLight
                  ? 'hover:bg-[var(--accent-soft)] text-slate-400 hover:text-[var(--accent-text)]'
                  : 'hover:bg-white/10 text-zinc-400 hover:text-zinc-100'
              }`}
              title="送入主窗口精翻"
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="lookup-pin-btn"
              aria-label="固定为贴图"
              disabled={pinBusy}
              onClick={() => void handlePin()}
              className={`p-1.5 rounded-lg transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] disabled:opacity-50 ${
                isLight
                  ? 'hover:bg-[var(--accent-soft)] text-slate-400 hover:text-[var(--accent-text)]'
                  : 'hover:bg-white/10 text-zinc-400 hover:text-zinc-100'
              }`}
              title="固定为桌面贴图"
            >
              <Pin className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleCopy}
              className={`p-1.5 rounded-lg transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isLight
                  ? 'hover:bg-[var(--accent-soft)] text-slate-400 hover:text-[var(--accent-text)]'
                  : 'hover:bg-white/10 text-zinc-400 hover:text-zinc-100'
              }`}
              title="复制"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={hide}
              className={`p-1.5 rounded-lg transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isLight
                  ? 'hover:bg-rose-500/12 text-slate-400 hover:text-rose-600'
                  : 'hover:bg-rose-500/20 text-zinc-400 hover:text-rose-400'
              }`}
              title="关闭 (Esc)"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* 主体 */}
        <div className="flex-1 overflow-y-auto px-3.5 py-2.5 space-y-2.5 text-sm select-text">
          {openInMainError && (
            <p role="alert" className={`text-xs ${isLight ? 'text-rose-700' : 'text-rose-300'}`}>
              发送到主窗口失败，请重试。
            </p>
          )}
          {isHover ? (
            <>
              {detail && (detail.pos || detail.definition || detail.cgDomainNote) && (
                <div className="space-y-1.5">
                  {detail.definition && (
                    <div
                      className={`text-[14px] font-bold leading-[1.55] tracking-[-0.01em] ${
                        isLight ? 'text-slate-900' : 'text-zinc-50'
                      }`}
                    >
                      {detail.definition}
                    </div>
                  )}
                  {detail.cgDomainNote && (
                    <div
                      className={`rounded-xl px-2.5 py-1.5 text-[11px] leading-[1.55] border ${
                        isLight
                          ? 'bg-amber-50/95 border-amber-300/75 text-amber-950'
                          : 'bg-amber-500/15 border-amber-400/35 text-amber-200'
                      }`}
                    >
                      <span className="font-bold">CG 领域词库：</span>
                      <span>{detail.cgDomainNote}</span>
                    </div>
                  )}
                </div>
              )}
              {!detail && engines.length === 0 && (
                <div
                  className={`text-xs py-2 text-center ${
                    isLight ? 'text-slate-400' : 'text-zinc-500'
                  }`}
                >
                  暂无释义
                </div>
              )}
            </>
          ) : (
            <div className="space-y-1.5">
              <div
                className={`font-bold leading-[1.6] tracking-[-0.01em] break-words text-[14.5px] ${
                  selectionFailed
                    ? 'text-rose-500 text-xs font-semibold'
                    : isLight
                    ? 'text-slate-900'
                    : 'text-white'
                }`}
              >
                {payload.translation || '翻译中…'}
              </div>
              {selectionFailed && (
                <div className={`text-[11px] leading-relaxed ${isLight ? 'text-amber-800' : 'text-amber-300/95'}`}>
                  建议切换主窗口引擎或检查网络连接后重新划词
                </div>
              )}
            </div>
          )}

          {/* 多源引擎对照区：点按即复制该引擎译文 */}
          {engines.length > 0 && (
            <div className="pt-2 border-t border-dashed border-[var(--g-hairline)] space-y-1">
              {engines.map((e, i) => {
                const isEngineCopied = copiedEngineIdx === i;
                return (
                  <button
                    key={i}
                    type="button"
                    data-testid={`lookup-engine-copy-${i}`}
                    data-copied={isEngineCopied ? 'true' : 'false'}
                    onClick={() => void handleCopyEngine(e.translated, i)}
                    title={`点击复制 ${e.engineName} 译文`}
                    className={`w-full text-left flex items-center justify-between gap-2 px-2 py-1 rounded-lg border transition-all cursor-pointer group focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                      isEngineCopied
                        ? isLight
                          ? 'bg-emerald-50/90 border-emerald-300/80'
                          : 'bg-emerald-500/15 border-emerald-400/40'
                        : isLight
                        ? 'bg-transparent border-transparent hover:bg-[var(--accent-soft)] hover:border-[var(--accent-border)]'
                        : 'bg-transparent border-transparent hover:bg-white/[0.06] hover:border-white/10'
                    }`}
                  >
                    <div className="flex items-baseline gap-2 min-w-0 flex-1 text-xs">
                      <span
                        className={`shrink-0 text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded-md border ${
                          isLight
                            ? 'bg-slate-100/95 border-slate-300/75 text-slate-700'
                            : 'bg-white/[0.09] border-white/[0.14] text-zinc-200'
                        }`}
                      >
                        {e.engineName}
                      </span>
                      <span
                        className={`min-w-0 break-words leading-[1.5] font-medium ${
                          isLight ? 'text-slate-800' : 'text-zinc-100'
                        }`}
                      >
                        {e.translated}
                      </span>
                    </div>
                    <span
                      className={`shrink-0 inline-flex items-center gap-0.5 text-[10px] transition ${
                        isEngineCopied
                          ? 'text-emerald-500 font-semibold'
                          : isLight
                          ? 'text-slate-400 opacity-60 group-hover:opacity-100 group-hover:text-[var(--accent-text)]'
                          : 'text-zinc-400 opacity-60 group-hover:opacity-100 group-hover:text-sky-300'
                      }`}
                    >
                      {isEngineCopied ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-500" />
                          <span>已复制</span>
                        </>
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* 底部提示 */}
        <div
          className={`px-3.5 py-1.5 border-t border-[var(--g-hairline)] text-[10px] flex items-center justify-between select-none ${
            isLight ? 'text-slate-500' : 'text-zinc-400'
          }`}
        >
          <span>
            {isHovering
              ? '悬停已暂停倒计时 · 点击引擎行可即拷'
              : isHover
              ? '悬停取词 · 移开鼠标或点 ✕ 收起'
              : '划词翻译 · 移开鼠标或点 ✕ 收起'}
          </span>
          <span className="font-mono font-medium opacity-75">猫步翻译</span>
        </div>

        {/* 12s 流光倒计时细线（鼠标悬停平滑暂停） */}
        <div
          data-testid="lookup-life-bar"
          data-paused={isHovering ? 'true' : 'false'}
          className={`shrink-0 h-[2px] w-full overflow-hidden ${
            isLight ? 'bg-slate-200/60' : 'bg-white/[0.06]'
          }`}
        >
          <div
            key={lifeCycleKey}
            className="h-full w-full origin-left"
            style={{
              background:
                'linear-gradient(90deg, var(--accent) 0%, #6366f1 55%, #38bdf8 100%)',
              boxShadow: '0 0 8px var(--accent)',
              animation: 'lookupLifeCountdown 12s linear forwards',
              animationPlayState: isHovering ? 'paused' : 'running',
            }}
          />
        </div>
      </div>
    </div>
  );
};
