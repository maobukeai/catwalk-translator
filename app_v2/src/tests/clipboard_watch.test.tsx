import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ClipboardToast, type ClipboardPayload } from '../components/ClipboardToast';
import * as tauriService from '../services/tauri';

function deferredAction() {
  let complete!: () => void;
  const promise = new Promise<void>((resolve) => { complete = resolve; });
  return { promise, complete };
}

const firstResult: ClipboardPayload = {
  id: 'clip_watch_first', original: 'Roughness', translated: '粗糙度', sourceTier: 'Preset', fromWatch: true,
};
const latestResult: ClipboardPayload = {
  id: 'clip_watch_latest', original: 'Normal Map', translated: '法线贴图', sourceTier: 'Preset', fromWatch: true,
};

describe('ClipboardToast passive-watch payload', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shows the 自动监听 badge and disable button for watched payloads', () => {
    render(
      <ClipboardToast
        payload={{
          id: 'clip_watch_1',
          original: 'Subsurface Scattering',
          translated: '次表面散射',
          sourceTier: 'Preset',
          fromWatch: true,
        }}
        onClose={vi.fn()}
        onDisableWatch={vi.fn()}
      />
    );

    expect(screen.getByTestId('clipboard-watch-badge')).toBeInTheDocument();
    expect(screen.getByTestId('disable-watch-btn')).toBeInTheDocument();
    expect(screen.getByText('次表面散射')).toBeInTheDocument();
    expect(screen.getByText(/Subsurface Scattering/)).toBeInTheDocument();
  });

  it('hides the badge for plain hotkey-triggered payloads', () => {
    render(
      <ClipboardToast
        payload={{ id: 'clip_1', original: 'Roughness', translated: '粗糙度', sourceTier: 'llm' }}
        onClose={vi.fn()}
        onDisableWatch={vi.fn()}
      />
    );

    expect(screen.queryByTestId('clipboard-watch-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('disable-watch-btn')).not.toBeInTheDocument();
  });

  it('disable button invokes the handler (one-click stop watching)', () => {
    const onDisableWatch = vi.fn();
    render(
      <ClipboardToast
        payload={{ id: 'w', original: 'x y', translated: '译文', sourceTier: 't', fromWatch: true }}
        onClose={vi.fn()}
        onDisableWatch={onDisableWatch}
      />
    );

    fireEvent.click(screen.getByTestId('disable-watch-btn'));
    expect(onDisableWatch).toHaveBeenCalledTimes(1);
  });

  it('pins the original copy without closing a newer watch result', async () => {
    vi.useFakeTimers();
    const pendingPin = deferredAction();
    const openPin = vi.spyOn(tauriService, 'cmdOpenPin').mockReturnValue(pendingPin.promise);
    const onClose = vi.fn();
    const { rerender } = render(<ClipboardToast payload={firstResult} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('clipboard-pin-btn'));
    expect(openPin).toHaveBeenCalledWith(expect.objectContaining({
      blocks: [expect.objectContaining({ original: 'Roughness', translated: '粗糙度' })],
    }));

    rerender(<ClipboardToast payload={latestResult} onClose={onClose} />);
    await act(async () => pendingPin.complete());
    expect(screen.getByText('法线贴图')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(3800));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the latest favorite pending until its own request finishes', async () => {
    const older = deferredAction();
    const latest = deferredAction();
    const addHistory = vi.spyOn(tauriService, 'cmdAddHistory')
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(latest.promise);
    const onClose = vi.fn();
    const { rerender } = render(<ClipboardToast payload={firstResult} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('clipboard-favorite-btn'));

    rerender(<ClipboardToast payload={latestResult} onClose={onClose} />);
    fireEvent.click(screen.getByTestId('clipboard-favorite-btn'));
    expect(addHistory).toHaveBeenNthCalledWith(2, expect.objectContaining({ original: 'Normal Map', isFavorite: true }));
    await act(async () => older.complete());
    expect(screen.getByTestId('clipboard-favorite-btn')).toBeDisabled();
    expect(screen.getByTestId('clipboard-favorite-btn')).toHaveAttribute('aria-pressed', 'false');

    await act(async () => latest.complete());
    expect(screen.getByTestId('clipboard-favorite-btn')).toBeEnabled();
    expect(screen.getByTestId('clipboard-favorite-btn')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows a copy checkmark only for the translation actually copied from the current card', async () => {
    const older = deferredAction();
    const latest = deferredAction();
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(latest.promise);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const onClose = vi.fn();
      const { rerender } = render(<ClipboardToast payload={firstResult} onClose={onClose} />);
      fireEvent.click(screen.getByTitle('复制译文'));

      rerender(<ClipboardToast payload={latestResult} onClose={onClose} />);
      await act(async () => older.complete());
      expect(screen.getByTitle('复制译文').querySelector('.lucide-check')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTitle('复制译文'));
      expect(writeText).toHaveBeenNthCalledWith(2, '法线贴图');
      await act(async () => latest.complete());
      expect(screen.getByTitle('复制译文').querySelector('.lucide-check')).toBeInTheDocument();
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});
