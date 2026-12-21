import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Download, Loader2 } from 'lucide-react';
import { buildBilingualMarkdown, tryDownloadText, type BilingualText } from '../../services/textExport';

const statusLabels = {
  idle: '导出译文',
  busy: '导出中…',
  downloaded: '已导出',
  copied: '已复制 Markdown',
  error: '导出译文',
};

export function BilingualExportButton({ disabled, ...text }: BilingualText & { disabled: boolean }) {
  const [status, setStatus] = useState<keyof typeof statusLabels>('idle');
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    setStatus('idle');
    return () => {
      ++request.current;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [text.sourceText, text.translationText, text.sourceLangLabel, text.targetLangLabel, disabled]);

  const handleExport = async () => {
    const id = ++request.current;
    if (timer.current) clearTimeout(timer.current);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const markdown = buildBilingualMarkdown({ ...text, timestamp: now });
    const downloaded = tryDownloadText(markdown, `catwalk_translation_${ts}.md`, 'text/markdown;charset=utf-8');
    if (!downloaded) {
      setStatus('busy');
      try {
        await navigator.clipboard.writeText(markdown);
      } catch {
        if (id === request.current) setStatus('error');
        return;
      }
      if (id !== request.current) return;
    }
    setStatus(downloaded ? 'downloaded' : 'copied');
    timer.current = setTimeout(() => setStatus('idle'), 2000);
  };

  const success = status === 'downloaded' || status === 'copied';
  const Icon = success ? Check : status === 'busy' ? Loader2 : Download;
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={handleExport}
        disabled={disabled || status === 'busy'}
        aria-busy={status === 'busy'}
        className="lg-btn lg-btn-icon h-7 w-7 2xl:w-auto flex items-center justify-center rounded-lg text-[11.5px] whitespace-nowrap disabled:opacity-60"
        title={success ? statusLabels[status] : '导出双语 Markdown'}
        data-testid="export-text-button"
      >
        <Icon className={`h-3.5 w-3.5 ${success ? 'text-emerald-500' : status === 'busy' ? 'animate-spin' : ''}`} />
        <span aria-live="polite" className="sr-only 2xl:not-sr-only">{statusLabels[status]}</span>
      </button>
      {status === 'error' && (
        <span role="alert" className="absolute bottom-full right-0 z-10 mb-1 rounded-lg px-2 py-1 text-xs whitespace-nowrap"
          style={{ background: 'var(--g-surface-solid)', color: 'var(--danger)' }}>
          Markdown 导出失败，请重试
        </span>
      )}
    </div>
  );
}
