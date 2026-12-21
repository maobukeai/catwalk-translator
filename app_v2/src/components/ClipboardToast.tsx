import React, { useLayoutEffect, useRef, useState } from 'react';
import { Copy, Check, X, Sparkles, ClipboardCheck, Star, ArrowUpRight, Pin, Volume2 } from 'lucide-react';
import { useAppTheme } from '../hooks/useAppTheme';
import { cmdAddHistory, cmdOpenPin } from '../services/tauri';
import { speakText } from '../services/tts';
import { detectSpeechLang } from '../services/langDetect';
import type { HistoryItem, PinPayload } from '../services/types';

export interface ClipboardPayload {
  id: string;
  original: string;
  translated: string;
  sourceTier: string;
  /** True when this came from the passive clipboard watcher (not the hotkey). */
  fromWatch?: boolean;
}

interface ClipboardToastProps {
  payload: ClipboardPayload | null;
  onClose: (dismissed: ClipboardPayload) => void;
  /** Offer a one-click "stop watching" when the payload came from the watcher. */
  onDisableWatch?: () => void;
}

const DEFAULT_AUTO_CLOSE_MS = 3800;
const HOVER_LEAVE_CLOSE_MS = 2200;

export const ClipboardToast: React.FC<ClipboardToastProps> = ({ payload, onClose, onDisableWatch }) => {
  const [copied, setCopied] = useState(false);
  const [favorited, setFavorited] = useState(false);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const { isLight } = useAppTheme();

  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const payloadVersionRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const clearCloseTimer = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const closeToast = (version: number) => {
    if (!payload || version !== payloadVersionRef.current) return;
    clearCloseTimer();
    onCloseRef.current(payload);
  };

  useLayoutEffect(() => {
    const version = payloadVersionRef.current;
    if (payload) {
      setCopied(false);
      setFavorited(false);
      setFavoriteBusy(false);
      setPinBusy(false);
      setIsHovered(false);
      closeTimerRef.current = setTimeout(() => closeToast(version), DEFAULT_AUTO_CLOSE_MS);
    }
    return () => {
      // Invalidate callbacks and timers before the replacement card becomes interactive.
      payloadVersionRef.current += 1;
      clearCloseTimer();
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, [payload]);

  if (!payload) return null;

  const handleMouseEnter = () => {
    setIsHovered(true);
    clearCloseTimer();
  };

  const handleMouseLeave = () => {
    const version = payloadVersionRef.current;
    setIsHovered(false);
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => closeToast(version), HOVER_LEAVE_CLOSE_MS);
  };

  const handleCopy = () => {
    const version = payloadVersionRef.current;
    void (async () => {
      try {
        await navigator.clipboard.writeText(payload.translated);
        if (version !== payloadVersionRef.current) return;
        setCopied(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => setCopied(false), 1500);
      } catch {
        /* clipboard unavailable (e.g. page not focused) — keep the toast so
           the user can still read and manually copy the text */
      }
    })();
  };

  const handleFavorite = () => {
    if (favoriteBusy) return;
    const version = payloadVersionRef.current;
    setFavoriteBusy(true);
    void (async () => {
      try {
        const idSuffix =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now()}_${payload.id}`;
        const item: HistoryItem = {
          id: `hist_${idSuffix}`,
          original: payload.original,
          translated: payload.translated,
          sourceTier: payload.sourceTier || '剪贴板速译',
          timestamp: new Date().toLocaleTimeString(),
          isFavorite: true,
        };
        await cmdAddHistory(item);
        if (version === payloadVersionRef.current) setFavorited(true);
      } catch (err) {
        console.warn('ClipboardToast favorite failed:', err);
      } finally {
        if (version === payloadVersionRef.current) setFavoriteBusy(false);
      }
    })();
  };

  const handleOpenInMain = () => {
    const version = payloadVersionRef.current;
    window.dispatchEvent(
      new CustomEvent('catwalk:open-in-translator', {
        detail: { text: payload.original },
      })
    );
    closeToast(version);
  };

  const handlePin = () => {
    if (pinBusy) return;
    const version = payloadVersionRef.current;
    setPinBusy(true);
    void (async () => {
      try {
        const pinPayload: PinPayload = {
          id: `pin_clip_${Date.now()}`,
          title: '剪贴板贴图',
          blocks: [
            {
              original: payload.original,
              translated: payload.translated,
              sourceTier: payload.sourceTier || '剪贴板速译',
            },
          ],
          x: 120,
          y: 120,
          width: 440,
          height: 300,
        };
        await cmdOpenPin(pinPayload);
        closeToast(version);
      } catch (err) {
        console.warn('ClipboardToast pin failed:', err);
      } finally {
        if (version === payloadVersionRef.current) setPinBusy(false);
      }
    })();
  };

  const handleSpeak = () => {
    const text = payload.original?.trim() || payload.translated?.trim();
    if (!text) return;
    speakText(text, { lang: detectSpeechLang(text) });
  };

  return (
    <div className="fixed bottom-6 right-6 z-[350] max-w-sm w-full">
      <div
        key={payload.id}
        data-testid="clipboard-toast-card"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        className={`vision-toast-shell vision-modal-enter rounded-[22px] p-4 space-y-2.5 overflow-hidden ${
          isLight ? 'text-slate-800' : 'text-zinc-100'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)] shrink-0">
              <ClipboardCheck className="h-3.5 w-3.5" />
            </div>
            <span className="text-xs font-bold tracking-wide text-[var(--g-text-1)] shrink-0">
              剪贴板速译
            </span>
            {payload.fromWatch && (
              <span
                data-testid="clipboard-watch-badge"
                className={`text-[10px] font-mono px-2 py-0.5 rounded-full border font-semibold shrink-0 ${
                  isLight
                    ? 'bg-emerald-50/90 text-emerald-700 border-emerald-200/80'
                    : 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                }`}
                title="来自被动监听：复制外文即自动翻译"
              >
                自动监听
              </span>
            )}
            <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-border)] truncate max-w-[120px]">
              {payload.sourceTier}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {payload.fromWatch && onDisableWatch && (
              <button
                type="button"
                data-testid="disable-watch-btn"
                onClick={onDisableWatch}
                className={`p-1 rounded-full transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? 'text-slate-400 hover:bg-amber-500/12 hover:text-amber-600'
                    : 'text-zinc-400 hover:bg-amber-500/15 hover:text-amber-300'
                }`}
                title="关闭剪贴板被动监听（可在设置中重新开启）"
              >
                <Sparkles className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => closeToast(payloadVersionRef.current)}
              className={`p-1 rounded-full transition cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isLight
                  ? 'text-slate-400 hover:bg-slate-200/70 hover:text-slate-700'
                  : 'text-zinc-400 hover:bg-white/10 hover:text-white'
              }`}
              title="关闭提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="space-y-1">
          <p className="text-[11px] font-mono line-clamp-1 text-[var(--g-text-3)]">
            “{payload.original}”
          </p>
          <div className="flex items-start justify-between gap-2 pt-0.5">
            <p className="text-[12.5px] font-bold leading-relaxed flex-1 text-[var(--accent-text)]">
              {payload.translated}
            </p>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                data-testid="clipboard-tts-btn"
                aria-label="朗读"
                onClick={handleSpeak}
                className={`p-1.5 rounded-full border text-[10px] flex items-center cursor-pointer shrink-0 transition active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? 'bg-white/85 hover:bg-white border-slate-200/80 text-slate-600 hover:text-[var(--accent-text)] shadow-2xs'
                    : 'bg-white/[0.06] hover:bg-white/[0.12] border-white/12 text-zinc-200 hover:text-[var(--accent-text)]'
                }`}
                title="朗读原文"
              >
                <Volume2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                data-testid="clipboard-pin-btn"
                aria-label="固定贴图"
                disabled={pinBusy}
                onClick={handlePin}
                className={`p-1.5 rounded-full border text-[10px] flex items-center cursor-pointer shrink-0 transition active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] disabled:opacity-50 ${
                  isLight
                    ? 'bg-white/85 hover:bg-white border-slate-200/80 text-slate-600 hover:text-[var(--accent-text)] shadow-2xs'
                    : 'bg-white/[0.06] hover:bg-white/[0.12] border-white/12 text-zinc-200 hover:text-[var(--accent-text)]'
                }`}
                title="固定为桌面贴图"
              >
                <Pin className="h-3 w-3" />
              </button>
              <button
                type="button"
                data-testid="clipboard-favorite-btn"
                aria-label="收藏至生词本"
                aria-pressed={favorited}
                data-favorited={favorited ? 'true' : 'false'}
                disabled={favoriteBusy}
                onClick={handleFavorite}
                className={`p-1.5 rounded-full border text-[10px] flex items-center cursor-pointer shrink-0 transition active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] disabled:opacity-50 ${
                  favorited
                    ? isLight
                      ? 'bg-amber-50 border-amber-300/90 text-amber-500 shadow-2xs'
                      : 'bg-amber-400/15 border-amber-400/35 text-amber-300'
                    : isLight
                    ? 'bg-white/85 hover:bg-white border-slate-200/80 text-slate-500 hover:text-amber-500 shadow-2xs'
                    : 'bg-white/[0.06] hover:bg-white/[0.12] border-white/12 text-zinc-300 hover:text-amber-300'
                }`}
                title="收藏至生词本"
              >
                <Star className={`h-3 w-3 ${favorited ? 'fill-current' : ''}`} />
              </button>
              <button
                type="button"
                data-testid="clipboard-open-main-btn"
                aria-label="送入主窗口精翻"
                onClick={handleOpenInMain}
                className={`p-1.5 rounded-full border text-[10px] flex items-center cursor-pointer shrink-0 transition active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? 'bg-white/85 hover:bg-white border-slate-200/80 text-slate-600 hover:text-[var(--accent-text)] shadow-2xs'
                    : 'bg-white/[0.06] hover:bg-white/[0.12] border-white/12 text-zinc-200 hover:text-[var(--accent-text)]'
                }`}
                title="送入主窗口精翻"
              >
                <ArrowUpRight className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={handleCopy}
                className={`p-1.5 rounded-full border text-[10px] flex items-center cursor-pointer shrink-0 transition active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? 'bg-white/85 hover:bg-white border-slate-200/80 text-slate-600 shadow-2xs'
                    : 'bg-white/[0.06] hover:bg-white/[0.12] border-white/12 text-zinc-200'
                }`}
                title="复制译文"
              >
                {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
              </button>
            </div>
          </div>
        </div>

        <div
          className="vision-toast-life pointer-events-none"
          style={{ animationPlayState: isHovered ? 'paused' : 'running' }}
        />
      </div>
    </div>
  );
};
