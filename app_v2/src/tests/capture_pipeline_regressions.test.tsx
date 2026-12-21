import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { CaptureOverlay, __clearTranslationMemoForTests } from '../components/Overlay/CaptureOverlay';
import { memoGet, memoKey } from '../components/Overlay/translationMemo';
import { shouldRefineCandidate } from '../services/pipelineDiagnostics';
import { useSettingsStore } from '../stores/useSettingsStore';
import { createMockIpcHarness, getActiveHarness } from './harness/tauriIpcMock';
import type { OverlayResult, ScreenCapturePayload, TranslationResult } from '../services/types';

const BASE_LAYOUT: OverlayResult = {
  blocks: [
    {
      original: 'Open recent project settings',
      translated: '',
      sourceTier: 'OCR',
      logicalX: 110,
      logicalY: 110,
      logicalW: 220,
      logicalH: 24,
      bgCss: 'rgb(28,28,28)',
      fgCss: '#ffffff',
    },
    {
      original: '设置',
      translated: '',
      sourceTier: 'OCR',
      logicalX: 110,
      logicalY: 145,
      logicalW: 60,
      logicalH: 24,
      bgCss: 'rgb(28,28,28)',
      fgCss: '#ffffff',
    },
  ],
  selectionX: 100,
  selectionY: 100,
  selectionW: 360,
  selectionH: 140,
};

const CAPTURE_PAYLOAD: ScreenCapturePayload = { dataUrl: '', width: 1920, height: 1080, scaleFactor: 1 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function mockWatchFallback(capture: Promise<ScreenCapturePayload>, close?: Promise<void>) {
  const invoke = getActiveHarness()!.invokeMock;
  let watchCalls = 0;
  invoke.mockImplementation(async (cmd: string, args?: { keepWatchDesktop?: boolean }) => {
    if (cmd === 'cmd_begin_capture') return args?.keepWatchDesktop ? capture : CAPTURE_PAYLOAD;
    if (cmd === 'cmd_watch_tick') {
      if (++watchCalls === 1) throw new Error('quiet refresh failed');
      return BASE_LAYOUT;
    }
    if (cmd === 'cmd_close_overlay') return close;
    if (cmd === 'cmd_region_ocr_layout') return BASE_LAYOUT;
    return undefined;
  });
  (window as any).__TAURI_INTERNALS__ = {};
  return invoke;
}

async function selectWatchRegion() {
  await waitFor(() => expect(document.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
  const root = document.querySelector('.fixed.inset-0') as HTMLElement;
  fireEvent.mouseDown(root, { clientX: 100, clientY: 100, button: 0 });
  fireEvent.mouseMove(root, { clientX: 460, clientY: 240 });
  fireEvent.mouseUp(root);
  await screen.findByText('Open recent project settings');
}

describe('Capture translation pipeline regressions', () => {
  beforeEach(() => {
    createMockIpcHarness();
    __clearTranslationMemoForTests();
    useSettingsStore.setState((prev) => ({
      ...prev,
      settings: {
        ...prev.settings,
        captureReleaseAction: 'auto',
        watchIntervalMs: 10_000,
        enableLlmProgressiveRefine: true,
        customDictItems: [],
        llmConfig: {
          id: 'deepseek-1',
          provider: 'DeepSeek',
          endpoint: 'https://api.deepseek.com/v1/chat/completions',
          apiKey: 'sk-test-1234',
          model: 'deepseek-chat',
          enabled: true,
        },
        llmConfigs: [
          {
            id: 'deepseek-1',
            provider: 'DeepSeek',
            endpoint: 'https://api.deepseek.com/v1/chat/completions',
            apiKey: 'sk-test-1234',
            model: 'deepseek-chat',
            enabled: true,
          },
        ],
      },
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as any).__TAURI_INTERNALS__;
  });

  it('shouldRefineCandidate skips target-language, dict, identifier, and already AI-refined blocks', () => {
    expect(shouldRefineCandidate({ original: '设置', sourceTier: '目标语言' })).toBe(false);
    expect(shouldRefineCandidate({ original: 'Roughness', sourceTier: 'custom_dict' })).toBe(false);
    expect(shouldRefineCandidate({ original: 'v2.0', sourceTier: '标识符透传' })).toBe(false);
    expect(shouldRefineCandidate({ original: 'Mesh', sourceTier: '离线词库' })).toBe(false);
    expect(shouldRefineCandidate({ original: 'Hello', sourceTier: 'deepseek-chat AI 精翻 ✨' })).toBe(false);
    expect(shouldRefineCandidate({ original: 'Hello', sourceTier: 'AI 精翻 ✨ (DeepSeek)' })).toBe(false);
    expect(shouldRefineCandidate({ original: 'Hello', sourceTier: 'LLM API (DeepSeek)' })).toBe(false);
    expect(shouldRefineCandidate({ original: 'Open settings', sourceTier: 'Online Fallback' })).toBe(true);
    expect(shouldRefineCandidate({ original: 'Open settings', sourceTier: '翻译失败·点击重试' })).toBe(true);
  });

  it('does not hijack main window, updates capture session in place, caches stage-3 AI result, and skips target-lang blocks', async () => {
    const savedSessions: any[] = [];
    const refineCalls: string[][] = [];
    (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any) => {
      if (cmd === 'cmd_begin_capture') return { width: 1920, height: 1080, scaleFactor: 1.0 };
      if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
      if (cmd === 'cmd_region_image') return '';
      if (cmd === 'cmd_region_ocr_layout') {
        return { ...BASE_LAYOUT, blocks: BASE_LAYOUT.blocks.map((b) => ({ ...b })) };
      }
      if (cmd === 'cmd_translate_phrases_styled') {
        return [
          { original: 'Open recent project settings', translated: '打开最近项目设置', sourceTier: 'Online Fallback' },
          { original: '设置', translated: '设置', sourceTier: '目标语言' },
        ];
      }
      if (cmd === 'cmd_llm_batch_refine') {
        refineCalls.push(args.phrases);
        return { 'Open recent project settings': '打开最近项目的设置' };
      }
      if (cmd === 'cmd_save_capture_session') {
        savedSessions.push(args.session);
        return undefined;
      }
      return undefined;
    });

    (window as any).__TAURI_INTERNALS__ = {};
    const onSendToMainWindow = vi.fn();
    render(<CaptureOverlay isOpen={true} onClose={vi.fn()} onSendToMainWindow={onSendToMainWindow} />);

    await screen.findByText(/猫步划词/);
    const root = document.querySelector('.fixed.inset-0') as HTMLElement;
    await act(async () => {});
    fireEvent.mouseDown(root, { clientX: 100, clientY: 100, button: 0 });
    fireEvent.mouseMove(root, { clientX: 460, clientY: 240 });
    fireEvent.mouseUp(root);

    await screen.findByText('打开最近项目的设置');
    await waitFor(() => expect(savedSessions.length).toBe(2));

    // 1. Main window editor must NOT be overwritten/double-fired automatically
    expect(onSendToMainWindow).not.toHaveBeenCalled();

    // 2. Stage-3 must NOT send "目标语言" blocks back to LLM
    expect(refineCalls).toEqual([['Open recent project settings']]);

    // 3. Stage-2 and Stage-3 must share the exact same session ID so history has no duplicate
    expect(savedSessions[0].id).toBe(savedSessions[1].id);
    expect(savedSessions[1].blocks[0].translated).toBe('打开最近项目的设置');

    // 4. Stage-3 result must be written into TranslationMemo
    const style = useSettingsStore.getState().settings.translationStyle;
    const preset = useSettingsStore.getState().settings.defaultPreset || 'blender';
    const cached = memoGet(memoKey('Open recent project settings', 'auto', preset, style, ''));
    expect(cached?.translated).toBe('打开最近项目的设置');
    expect(cached?.sourceTier).toContain('AI 精翻');
  });

  it('preserves negative virtual-desktop coordinates when pinning from a left/above monitor', async () => {
    const pinPayloads: any[] = [];
    (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any) => {
      if (cmd === 'cmd_begin_capture') return { width: 3840, height: 1080, scaleFactor: 1.0 };
      if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
      if (cmd === 'cmd_region_image') return '';
      if (cmd === 'cmd_region_ocr_layout') {
        return {
          ...BASE_LAYOUT,
          blocks: [{ ...BASE_LAYOUT.blocks[0] }],
        };
      }
      if (cmd === 'cmd_translate_phrases_styled') {
        return [{ original: 'Open recent project settings', translated: '打开最近项目设置', sourceTier: 'Bing' }];
      }
      if (cmd === 'cmd_open_pin') {
        pinPayloads.push(args.payload);
        return undefined;
      }
      return undefined;
    });

    vi.spyOn(window, 'screenX', 'get').mockReturnValue(-1920);
    vi.spyOn(window, 'screenY', 'get').mockReturnValue(-120);
    (window as any).__TAURI_INTERNALS__ = {};

    render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
    await screen.findByText(/猫步划词/);
    const root = document.querySelector('.fixed.inset-0') as HTMLElement;
    await act(async () => {});
    fireEvent.mouseDown(root, { clientX: 100, clientY: 100, button: 0 });
    fireEvent.mouseMove(root, { clientX: 460, clientY: 240 });
    fireEvent.mouseUp(root);

    const card = await screen.findByText('打开最近项目设置');
    fireEvent.contextMenu(card);
    const pinSingleBtn = await screen.findByText('📌 贴图此卡片');
    fireEvent.click(pinSingleBtn);

    await waitFor(() => expect(pinPayloads.length).toBe(1));
    expect(pinPayloads[0].x).toBe(-1920 + 110);
    expect(pinPayloads[0].y).toBe(-120 + 110 + 24);
  });

  it.each([false, true])('handles a watch fallback with a changed display scale = %s', async (scaleChanges) => {
    vi.stubGlobal('innerWidth', 1536);
    vi.stubGlobal('innerHeight', 864);
    vi.stubGlobal('devicePixelRatio', 1.25);
    const invoke = getActiveHarness()!.invokeMock;
    const onClose = vi.fn();
    let opens = 0;
    invoke.mockImplementation(async (cmd: string, args?: { keepWatchDesktop?: boolean }) => {
      if (cmd === 'cmd_begin_capture') {
        if (args?.keepWatchDesktop) {
          // The hidden window briefly reports its old main-window size.
          vi.stubGlobal('innerWidth', 960);
          vi.stubGlobal('innerHeight', 720);
        }
        return { width: 1920, height: 1080, scaleFactor: 1.25 };
      }
      if (cmd === 'cmd_show_overlay' && ++opens === 2) {
        vi.stubGlobal('innerWidth', scaleChanges ? 1280 : 1536);
        vi.stubGlobal('innerHeight', scaleChanges ? 720 : 864);
        vi.stubGlobal('devicePixelRatio', scaleChanges ? 1.5 : 1.25);
      }
      if (cmd === 'cmd_watch_tick') throw new Error('quiet refresh failed');
      if (cmd === 'cmd_region_ocr_layout') return BASE_LAYOUT;
      return undefined;
    });
    (window as any).__TAURI_INTERNALS__ = {};
    render(<CaptureOverlay isOpen={true} onClose={onClose} />);
    await screen.findByText(/猫步划词/);
    const root = document.querySelector('.fixed.inset-0') as HTMLElement;
    await waitFor(() => expect(root.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
    fireEvent.mouseDown(root, { clientX: 100, clientY: 100, button: 0 });
    fireEvent.mouseMove(root, { clientX: 460, clientY: 240 });
    fireEvent.mouseUp(root);
    await screen.findByText('Open recent project settings');

    fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
    const recognitionCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_region_ocr_layout');
    if (scaleChanges) {
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(recognitionCalls()).toHaveLength(1);
    } else {
      await waitFor(() => expect(recognitionCalls()).toHaveLength(2));
      expect(recognitionCalls()[1][1]).toEqual(expect.objectContaining({
        overlayWidth: 1536, overlayHeight: 864, scaleFactor: 1.25,
      }));
    }
    expect(invoke).toHaveBeenCalledWith('cmd_watch_tick', expect.objectContaining({
      overlayWidth: 1536, overlayHeight: 864, scaleFactor: 1.25,
    }));
  });

  it.each(['quiet refresh', 'fallback capture', 'reopening the overlay'])('ends a watch when desktop bounds change during %s', async (step) => {
    const invoke = getActiveHarness()!.invokeMock;
    const layoutChanged = '显示器布局已变化，请重新截图';
    const onClose = vi.fn();
    let opens = 0;
    invoke.mockImplementation(async (cmd: string, args?: { keepWatchDesktop?: boolean }) => {
      if (cmd === 'cmd_begin_capture') {
        if (step === 'fallback capture' && args?.keepWatchDesktop) throw new Error(layoutChanged);
        return { width: 1920, height: 1080, scaleFactor: 1 };
      }
      if (cmd === 'cmd_watch_tick') {
        throw new Error(step === 'quiet refresh' ? layoutChanged : 'quiet refresh failed');
      }
      if (cmd === 'cmd_show_overlay' && ++opens === 2 && step === 'reopening the overlay') {
        throw new Error(layoutChanged);
      }
      if (cmd === 'cmd_region_ocr_layout') return BASE_LAYOUT;
      return undefined;
    });
    (window as any).__TAURI_INTERNALS__ = {};
    render(<CaptureOverlay isOpen={true} onClose={onClose} />);
    await screen.findByText(/猫步划词/);
    const root = document.querySelector('.fixed.inset-0') as HTMLElement;
    await waitFor(() => expect(root.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
    fireEvent.mouseDown(root, { clientX: 100, clientY: 100, button: 0 });
    fireEvent.mouseMove(root, { clientX: 460, clientY: 240 });
    fireEvent.mouseUp(root);
    await screen.findByText('Open recent project settings');

    fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_begin_capture'))
      .toHaveLength(step === 'quiet refresh' ? 1 : 2);
    if (step !== 'quiet refresh') {
      expect(invoke).toHaveBeenCalledWith('cmd_begin_capture', { keepWatchDesktop: true });
    }
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_region_ocr_layout')).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith('cmd_close_overlay', expect.anything());
  });

  it.each(['stop', 'pause', 'pause then resume'])(
    'restores the hidden overlay after %s during a pending watch capture without using its stale OCR',
    async (action) => {
      const pendingCapture = deferred<ScreenCapturePayload>();
      const invoke = mockWatchFallback(pendingCapture.promise);
      const onClose = vi.fn();
      render(<CaptureOverlay isOpen onClose={onClose} />);
      await selectWatchRegion();

      fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_begin_capture', { keepWatchDesktop: true }));
      if (action === 'stop') {
        fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
        expect(screen.queryByTestId('overlay-watch-hud')).not.toBeInTheDocument();
      } else {
        fireEvent.click(screen.getByTestId('watch-pause-toggle'));
        expect(screen.getByTestId('overlay-watch-hud')).toHaveAttribute('data-watch-paused', 'true');
        if (action === 'pause then resume') fireEvent.click(screen.getByTestId('watch-pause-toggle'));
      }

      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_watch_tick')).toHaveLength(1);
      await act(async () => pendingCapture.resolve(CAPTURE_PAYLOAD));
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_show_overlay')).toHaveLength(2);
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_region_ocr_layout')).toHaveLength(1);
      const watchCalls = invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_watch_tick');
      expect(watchCalls).toHaveLength(action === 'pause then resume' ? 2 : 1);
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText('Open recent project settings')).toBeInTheDocument();
    },
  );

  it('waits for a failed close to retry before starting a replacement capture', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const retry = deferred<void>();
    const invoke = getActiveHarness()!.invokeMock;
    let closes = 0;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_begin_capture') return CAPTURE_PAYLOAD;
      if (cmd === 'cmd_close_overlay') {
        if (++closes === 1) throw new Error('native close unavailable');
        return retry.promise;
      }
    });
    (window as any).__TAURI_INTERNALS__ = {};
    const onClose = vi.fn();
    const view = render(<CaptureOverlay isOpen onClose={onClose} />);
    await waitFor(() => expect(document.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(closes).toBe(2));
    expect(onClose).not.toHaveBeenCalled();
    view.rerender(<CaptureOverlay isOpen={false} onClose={onClose} />);
    view.rerender(<CaptureOverlay isOpen onClose={onClose} />);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_begin_capture')).toHaveLength(1);
    await act(async () => retry.resolve());
    await waitFor(() => expect(document.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_begin_capture')).toHaveLength(2);
    expect(closes).toBe(2);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps a retry available if both native close requests fail', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const invoke = getActiveHarness()!.invokeMock;
    let closes = 0;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_begin_capture') return CAPTURE_PAYLOAD;
      if (cmd === 'cmd_close_overlay' && ++closes <= 2) throw new Error('native close unavailable');
    });
    (window as any).__TAURI_INTERNALS__ = {};
    const onClose = vi.fn();
    const view = render(<CaptureOverlay isOpen onClose={onClose} />);
    await waitFor(() => expect(document.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
    fireEvent.keyDown(window, { key: 'Escape' });
    const retry = await screen.findByRole('button', { name: '重试退出' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    view.rerender(<CaptureOverlay isOpen={false} onClose={onClose} />);
    expect(closes).toBe(3);
  });

  it.each([false, true])('never restores an old watch after overlay close, with new capture = %s', async (reopen) => {
    const pendingCapture = deferred<ScreenCapturePayload>();
    const pendingClose = deferred<void>();
    const invoke = mockWatchFallback(pendingCapture.promise, pendingClose.promise);
    const onClose = vi.fn();
    const view = render(<CaptureOverlay isOpen onClose={onClose} />);
    await selectWatchRegion();

    fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_begin_capture', { keepWatchDesktop: true }));
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_close_overlay', expect.anything()));

    if (reopen) {
      view.rerender(<CaptureOverlay isOpen={false} onClose={onClose} />);
      view.rerender(<CaptureOverlay isOpen onClose={onClose} />);
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_begin_capture')).toHaveLength(2);
      await act(async () => pendingClose.resolve());
      expect(onClose).not.toHaveBeenCalled();
      await waitFor(() => expect(document.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_begin_capture')).toHaveLength(3);
      expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_close_overlay')).toHaveLength(1);
    }
    await act(async () => pendingCapture.resolve(CAPTURE_PAYLOAD));

    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_show_overlay')).toHaveLength(reopen ? 2 : 1);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_region_ocr_layout')).toHaveLength(1);
    if (!reopen) {
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => pendingClose.resolve());
      expect(onClose).toHaveBeenCalledOnce();
    }
  });

  it('closes the current overlay if a pending fallback capture fails after watch stops', async () => {
    const pendingCapture = deferred<ScreenCapturePayload>();
    const invoke = mockWatchFallback(pendingCapture.promise);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onClose = vi.fn();
    render(<CaptureOverlay isOpen onClose={onClose} />);
    await selectWatchRegion();
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_begin_capture', { keepWatchDesktop: true }));
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });

    await act(async () => pendingCapture.reject(new Error('Unable to capture desktop')));
    expect(onClose).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_show_overlay')).toHaveLength(1);
  });

  it.each([false, true])('discards a pending watch translation without blocking a new poll, resume = %s', async (resume) => {
    const pendingTranslation = deferred<TranslationResult[]>();
    const invoke = getActiveHarness()!.invokeMock;
    const watchedText = 'New watch text';
    let watchCalls = 0;
    invoke.mockImplementation(async (cmd: string, args?: { phrases?: string[] }) => {
      if (cmd === 'cmd_begin_capture') return CAPTURE_PAYLOAD;
      if (cmd === 'cmd_region_ocr_layout') return BASE_LAYOUT;
      if (cmd === 'cmd_watch_tick') {
        const original = ++watchCalls === 1 ? watchedText : 'Fresh frame';
        return { ...BASE_LAYOUT, blocks: [{ ...BASE_LAYOUT.blocks[0], original }] };
      }
      if (cmd === 'cmd_translate_phrases_styled') {
        if (args?.phrases?.includes(watchedText)) return pendingTranslation.promise;
        return args?.phrases?.map((text) => ({ original: text, translated: text, sourceTier: 'Preset' }));
      }
      return undefined;
    });
    (window as any).__TAURI_INTERNALS__ = {};
    render(<CaptureOverlay isOpen onClose={vi.fn()} />);
    await selectWatchRegion();
    fireEvent.keyDown(window, { key: 'w', code: 'KeyW' });
    await screen.findByText(watchedText);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_translate_phrases_styled', expect.objectContaining({ phrases: [watchedText] })));

    fireEvent.click(screen.getByTestId('watch-pause-toggle'));
    if (resume) {
      fireEvent.click(screen.getByTestId('watch-pause-toggle'));
      await screen.findByText('Fresh frame', { selector: '[data-overlay-main-text]' });
      expect(watchCalls).toBe(2);
    }
    await act(async () => pendingTranslation.resolve([
      { original: watchedText, translated: '延迟抵达的译文', sourceTier: 'Online' },
    ]));
    expect(screen.getByText(resume ? 'Fresh frame' : watchedText, { selector: '[data-overlay-main-text]' })).toBeInTheDocument();
    expect(screen.queryByText('延迟抵达的译文')).not.toBeInTheDocument();
  });

  it('encloses all fractional smart-snap edges in the integer crop sent to native OCR', async () => {
    vi.stubGlobal('devicePixelRatio', 1.5);
    const invoke = getActiveHarness()!.invokeMock;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_begin_capture') return { width: 1536, height: 1152, scaleFactor: 1.5 };
      if (cmd === 'cmd_snap_region') return { x: 119.6, y: 81.7, width: 112.8, height: 44.2 };
      if (cmd === 'cmd_region_ocr_layout') return BASE_LAYOUT;
      return undefined;
    });
    (window as any).__TAURI_INTERNALS__ = {};
    render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
    await screen.findByText(/猫步划词/);
    const root = document.querySelector('.fixed.inset-0') as HTMLElement;
    await waitFor(() => expect(root.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
    fireEvent.doubleClick(root, { clientX: 150, clientY: 100, button: 0 });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_region_ocr_layout', expect.objectContaining({
      selection: { x: 119, y: 81, width: 114, height: 45 },
      scaleFactor: 1.5,
    })));
  });
});
