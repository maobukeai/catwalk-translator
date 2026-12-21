import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { CaptureOverlay } from '../components/Overlay/CaptureOverlay';
import { LookupPopupApp, type LookupPayload } from '../components/Lookup/LookupPopup';
import { ClipboardToast } from '../components/ClipboardToast';
import { useSettingsStore } from '../stores/useSettingsStore';
import { createMockIpcHarness, getActiveHarness } from './harness/tauriIpcMock';
import type { HistoryItem, OverlayResult, PinPayload } from '../services/types';

const eventListeners = vi.hoisted(() => new Map<string, (ev: { payload: any }) => void>());
const emitTo = vi.hoisted(() => vi.fn<(target: string, event: string, payload: unknown) => Promise<void>>());

vi.mock('@tauri-apps/api/event', () => ({
  emitTo,
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: any }) => void) => {
    eventListeners.set(eventName, cb);
    return () => {
      eventListeners.delete(eventName);
    };
  }),
}));

const MOCK_CAPTURE_PAYLOAD = { width: 1920, height: 1080, scaleFactor: 1.0 };

function wireOverlayIpc() {
  createMockIpcHarness();
  const calls: Array<{ cmd: string; args: any }> = [];
  (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
    calls.push({ cmd, args });
    if (cmd === 'cmd_begin_capture') return MOCK_CAPTURE_PAYLOAD;
    if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
    if (cmd === 'cmd_region_image') return '';
    if (cmd === 'cmd_watch_tick') return null;
    if (cmd === 'cmd_region_ocr_layout') {
      const result: OverlayResult = {
        blocks: [
          {
            original: 'Roughness',
            translated: '',
            sourceTier: 'OCR',
            logicalX: 110,
            logicalY: 110,
            logicalW: 120,
            logicalH: 22,
            bgCss: 'rgb(30,30,30)',
            fgCss: '#ffffff',
          },
        ],
        selectionX: args?.selection?.x ?? 100,
        selectionY: args?.selection?.y ?? 100,
        selectionW: args?.selection?.width ?? 300,
        selectionH: args?.selection?.height ?? 100,
      };
      return result;
    }
    if (cmd === 'cmd_translate_phrases_styled' || cmd === 'cmd_translate_phrases') {
      return [{ original: 'Roughness', translated: '粗糙度', sourceTier: 'Preset' }];
    }
    return undefined;
  });
  (window as any).__TAURI_INTERNALS__ = {};
  return calls;
}

const getStage = () => document.querySelector('.fixed.inset-0') as HTMLElement;

describe('Overlay inline text annotation, LookupPopup star/pin & ClipboardToast upgrade', () => {
  beforeAll(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1920,
      bottom: 1080,
      width: 1920,
      height: 1080,
      toJSON: () => ({}),
    } as DOMRect);
  });

  beforeEach(() => {
    eventListeners.clear();
    emitTo.mockReset().mockResolvedValue(undefined);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        captureReleaseAction: 'adjust',
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.useRealTimers();
    delete (window as any).__TAURI_INTERNALS__;
    window.localStorage.clear();
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        captureReleaseAction: 'auto',
      },
    });
  });

  // ── 1. CaptureOverlay 内联画布文字标注 ──────────────────────────────────────
  describe('CaptureOverlay inline canvas text annotation', () => {
    async function enterAdjustWithTextTool() {
      const calls = wireOverlayIpc();
      const onClose = vi.fn();
      render(<CaptureOverlay isOpen={true} onClose={onClose} />);
      await screen.findByText(/猫步划词/);

      const stage = getStage();
      await waitFor(() => expect(stage.querySelector('#spotlight-selection-mask')).toBeInTheDocument());
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 400, clientY: 200 });
      fireEvent.mouseUp(stage);

      await screen.findByTestId('adjust-confirm-bar');
      fireEvent.click(screen.getByTestId('btn-tool-text'));
      return { calls, onClose, stage };
    }

    it('opens inline text input instead of window.prompt, commits on Enter, and supports Ctrl+Z undo', async () => {
      const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('should-not-be-called');
      const { stage } = await enterAdjustWithTextTool();

      fireEvent.mouseDown(stage, { clientX: 180, clientY: 150, button: 0 });
      const input = (await screen.findByTestId('overlay-text-annotation-input')) as HTMLInputElement;
      expect(promptSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      expect(screen.getByText(/Enter 确认 · Esc 取消/)).toBeInTheDocument();

      fireEvent.change(input, { target: { value: '高光反射参数' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });

      await waitFor(() => {
        expect(screen.queryByTestId('overlay-text-annotation-input')).not.toBeInTheDocument();
      });

      const svgText = document.querySelector('svg text');
      expect(svgText).not.toBeNull();
      expect(svgText?.textContent).toBe('高光反射参数');
      expect(svgText?.getAttribute('x')).toBe('180');
      expect(svgText?.getAttribute('y')).toBe('150');

      // Ctrl+Z 撤销刚刚提交的文字标注
      fireEvent(window, new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true }));
      await waitFor(() => {
        expect(document.querySelector('svg text')).toBeNull();
      });
      promptSpy.mockRestore();
    });

    it('blocks overlay single-key hotkeys (W/M/O/R/H/A/1-6/Space/Enter) while typing in inline input', async () => {
      const { calls, stage } = await enterAdjustWithTextTool();
      // 切到 overlay 阶段（拥有 W/M/O/R/H/A/1-6/Space/Enter 等全部快捷键）
      fireEvent.click(screen.getByTestId('adjust-confirm-btn'));
      await screen.findByText('粗糙度');

      // 打开文字标注输入框
      fireEvent.mouseDown(stage, { clientX: 210, clientY: 160, button: 0 });
      const input = (await screen.findByTestId('overlay-text-annotation-input')) as HTMLInputElement;

      const ocrBefore = calls.filter((c) => c.cmd === 'cmd_region_ocr_layout').length;
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText, readText: vi.fn(() => Promise.resolve('')) },
      });

      // 在输入框内依次敲击覆盖层单键快捷键，均不应触发任何覆盖层行为
      for (const [key, code] of [
        ['w', 'KeyW'],
        ['m', 'KeyM'],
        ['o', 'KeyO'],
        ['r', 'KeyR'],
        ['h', 'KeyH'],
        ['a', 'KeyA'],
        ['1', 'Digit1'],
        ['2', 'Digit2'],
        [' ', 'Space'],
      ] as const) {
        fireEvent.keyDown(input, { key, code, bubbles: true });
      }

      // 输入内容并按 Enter 应提交文字标注，而非触发覆盖层 Enter 复制全部译文
      fireEvent.change(input, { target: { value: 'wmorha12 ok' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', bubbles: true });

      await waitFor(() => {
        expect(screen.queryByTestId('overlay-text-annotation-input')).not.toBeInTheDocument();
      });

      expect(writeText).not.toHaveBeenCalled();
      expect(calls.filter((c) => c.cmd === 'cmd_region_ocr_layout').length).toBe(ocrBefore);
      // 没有被 H 切进 hover 模式，也没有被 M 切到结果面板
      expect(document.querySelector('svg text')?.textContent).toBe('wmorha12 ok');
      expect(screen.getByText('粗糙度')).toBeInTheDocument();
    });

    it('auto-commits non-empty draft when clicking another canvas point, cancels on Esc, and clears when switching tool', async () => {
      const { stage, onClose } = await enterAdjustWithTextTool();

      // 第一次点击并输入草稿
      fireEvent.mouseDown(stage, { clientX: 150, clientY: 130, button: 0 });
      const input1 = (await screen.findByTestId('overlay-text-annotation-input')) as HTMLInputElement;
      fireEvent.change(input1, { target: { value: '第一段标注' } });

      // 点击画布另一处：应先落字提交「第一段标注」，再在新坐标打开新草稿框
      fireEvent.mouseDown(stage, { clientX: 280, clientY: 180, button: 0 });
      await waitFor(() => {
        const texts = Array.from(document.querySelectorAll('svg text')).map((n) => n.textContent);
        expect(texts).toContain('第一段标注');
      });
      const input2 = screen.getByTestId('overlay-text-annotation-input') as HTMLInputElement;
      expect(input2.value).toBe('');

      // 输入后按 Esc：放弃草稿但不关闭覆盖层，也不退回 selecting
      fireEvent.change(input2, { target: { value: '放弃的草稿' } });
      fireEvent.keyDown(input2, { key: 'Escape', code: 'Escape', bubbles: true });
      await waitFor(() => {
        expect(screen.queryByTestId('overlay-text-annotation-input')).not.toBeInTheDocument();
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('adjust-confirm-bar')).toBeInTheDocument();
      expect(Array.from(document.querySelectorAll('svg text')).map((n) => n.textContent)).toEqual(['第一段标注']);

      // 再次打开草稿框，然后切出 text 工具 -> 应立即清理草稿框
      fireEvent.mouseDown(stage, { clientX: 260, clientY: 170, button: 0 });
      expect(await screen.findByTestId('overlay-text-annotation-input')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('btn-tool-rect'));
      await waitFor(() => {
        expect(screen.queryByTestId('overlay-text-annotation-input')).not.toBeInTheDocument();
      });
    });
  });

  // ── 2. LookupPopup 收藏生词 & 固定为桌面贴图 ──────────────────────────────────
  describe('LookupPopup favorite & pin actions', () => {
    function wireLookupIpc(initialPayload: LookupPayload, initialHistory: HistoryItem[] = [], waitForPin?: () => Promise<void>) {
      createMockIpcHarness();
      const history: HistoryItem[] = [...initialHistory];
      const openedPins: PinPayload[] = [];
      let hiddenCount = 0;

      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
        if (cmd === 'cmd_get_settings') return useSettingsStore.getState().settings;
        if (cmd === 'cmd_get_lookup_payload') return initialPayload;
        if (cmd === 'cmd_hide_lookup_popup') {
          hiddenCount += 1;
          return undefined;
        }
        if (cmd === 'cmd_get_history') return [...history];
        if (cmd === 'cmd_add_history') {
          history.unshift(args.item);
          return undefined;
        }
        if (cmd === 'cmd_toggle_favorite') {
          const idx = history.findIndex((h) => h.id === args.id);
          if (idx >= 0) {
            history[idx] = { ...history[idx], isFavorite: !history[idx].isFavorite };
            return history[idx].isFavorite;
          }
          return false;
        }
        if (cmd === 'cmd_open_pin') {
          openedPins.push(args.payload);
          await waitForPin?.();
          return undefined;
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};
      return { history, openedPins, getHiddenCount: () => hiddenCount };
    }

    const handoffPayload: LookupPayload = {
      kind: 'selection', text: '  Fresnel reflection  ', translation: '菲涅尔反射', tsMs: 1010,
    };

    it('delivers selected text to the native main WebView and retries a failed handoff', async () => {
      const { getHiddenCount } = wireLookupIpc(handoffPayload);
      const localEvent = vi.fn();
      window.addEventListener('catwalk:open-in-translator', localEvent);
      emitTo.mockRejectedValueOnce(new Error('unavailable'));
      try {
        render(<LookupPopupApp />);
        const open = await screen.findByTestId('lookup-open-main-btn');
        fireEvent.click(open);
        expect(await screen.findByRole('alert')).toHaveTextContent('发送到主窗口失败，请重试');
        expect(getHiddenCount()).toBe(0);
        expect(open).toBeEnabled();
        fireEvent.click(open);
        await waitFor(() => expect(getHiddenCount()).toBe(1));
        expect(emitTo).toHaveBeenNthCalledWith(1, 'main', 'catwalk:open-in-translator', { text: 'Fresnel reflection' });
        expect(emitTo).toHaveBeenNthCalledWith(2, 'main', 'catwalk:open-in-translator', { text: 'Fresnel reflection' });
        expect(localEvent).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('catwalk:open-in-translator', localEvent);
      }
    });

    it.each(['lookup-open-main-btn', 'lookup-pin-btn'])('keeps a newer popup open after an older %s completes', async (action) => {
      let finish!: () => void;
      const deferred = new Promise<void>((resolve) => { finish = resolve; });
      if (action === 'lookup-open-main-btn') emitTo.mockReturnValueOnce(deferred);
      const { getHiddenCount, openedPins } = wireLookupIpc(handoffPayload, [], () => deferred);
      render(<LookupPopupApp />);
      fireEvent.click(await screen.findByTestId(action));
      await waitFor(() => {
        if (action === 'lookup-open-main-btn') expect(emitTo).toHaveBeenCalledTimes(1);
        else expect(openedPins).toHaveLength(1);
      });

      act(() => eventListeners.get('lookup-updated')!({
        payload: { kind: 'selection', text: 'Normal Map', translation: '法线贴图', tsMs: 1011 },
      }));
      expect(await screen.findByText('法线贴图')).toBeInTheDocument();
      await act(async () => finish());
      expect(getHiddenCount()).toBe(0);
      expect(screen.getByTestId(action)).toBeEnabled();
    });

    it('adds new word to vocabulary, toggles existing word, and resets star when payload updates', async () => {
      const payload1: LookupPayload = {
        kind: 'hover',
        text: 'Anisotropic',
        wordDetail: {
          pos: 'adj.',
          definition: '各向异性的',
          phoneticUs: '/ˌænaɪsəˈtrɑːpɪk/',
          phoneticUk: '/ˌænaɪsəˈtrɒpɪk/',
          examples: [],
          cgDomainNote: '',
        },
        engines: [{ engineName: 'DeepL', translated: '各向异性的', sourceTier: 'Online' }],
        tsMs: 1001,
      };
      const { history } = wireLookupIpc(payload1);

      render(<LookupPopupApp />);
      expect(await screen.findByText('Anisotropic')).toBeInTheDocument();

      const starBtn = screen.getByTestId('lookup-favorite-btn');
      expect(starBtn).toHaveAttribute('aria-label', '收藏生词');
      expect(starBtn).toHaveAttribute('data-favorited', 'false');

      // 首次点击：写入历史并点亮金色星标
      fireEvent.click(starBtn);
      await waitFor(() => {
        expect(starBtn).toHaveAttribute('data-favorited', 'true');
        expect(starBtn).toHaveAttribute('aria-pressed', 'true');
      });
      expect(history).toHaveLength(1);
      expect(history[0].original).toBe('Anisotropic');
      expect(history[0].translated).toBe('各向异性的');
      expect(history[0].isFavorite).toBe(true);

      // 再次点击：命中已有记录并调用 cmdToggleFavorite 取消收藏
      fireEvent.click(starBtn);
      await waitFor(() => {
        expect(starBtn).toHaveAttribute('data-favorited', 'false');
      });
      expect(history[0].isFavorite).toBe(false);

      // 再次点亮后切换新 payload，应自动重置收藏状态
      fireEvent.click(starBtn);
      await waitFor(() => {
        expect(starBtn).toHaveAttribute('data-favorited', 'true');
      });

      const listener = eventListeners.get('lookup-updated');
      expect(listener).toBeDefined();
      act(() => {
        listener!({
          payload: {
            kind: 'selection',
            text: 'Fresnel reflection',
            translation: '菲涅尔反射',
            sourceTier: 'DeepSeek-V3',
            tsMs: 2002,
          },
        });
      });

      expect(await screen.findByText('菲涅尔反射')).toBeInTheDocument();
      expect(screen.getByTestId('lookup-favorite-btn')).toHaveAttribute('data-favorited', 'false');
    });

    it('upgrades lookup popup to a desktop pin window (420x340) and hides the popup', async () => {
      const payload: LookupPayload = {
        kind: 'hover',
        text: 'Subsurface',
        sourceTier: 'DeepSeek-V3',
        wordDetail: {
          pos: 'adj.',
          definition: '次表面的；表层以下的',
          phoneticUs: '/ˌsʌbˈsɜːrfɪs/',
          phoneticUk: '/ˌsʌbˈsɜːfɪs/',
          examples: [],
          cgDomainNote: 'Blender Principled BSDF 参数',
        },
        engines: [
          { engineName: 'DeepL', translated: '次表层的', sourceTier: 'Online' },
          { engineName: 'Bing', translated: '地下；表面下的', sourceTier: 'Online' },
        ],
        tsMs: 3003,
      };
      const { openedPins, getHiddenCount } = wireLookupIpc(payload);

      render(<LookupPopupApp />);
      expect(await screen.findByText('Subsurface')).toBeInTheDocument();

      const pinBtn = screen.getByTestId('lookup-pin-btn');
      expect(pinBtn).toHaveAttribute('aria-label', '固定为贴图');

      fireEvent.click(pinBtn);

      await waitFor(() => {
        expect(openedPins).toHaveLength(1);
        expect(getHiddenCount()).toBe(1);
      });

      const pin = openedPins[0];
      expect(pin.width).toBe(420);
      expect(pin.height).toBe(340);
      expect(pin.blocks).toHaveLength(1);
      expect(pin.blocks[0].original).toBe('Subsurface');
      expect(pin.blocks[0].translated).toBe('次表面的；表层以下的');
      expect(pin.blocks[0].sourceTier).toBe('DeepSeek-V3');
      expect(pin.blocks[0].alternatives).toEqual(['次表层的 (DeepL)', '地下；表面下的 (Bing)']);
    });
  });

  // ── 3. ClipboardToast 悬停暂停与快捷动作 ────────────────────────────────────
  describe('ClipboardToast hover pause & quick actions', () => {
    it('auto-closes at 3800ms when not hovered, pauses on mouseEnter, and closes 2200ms after mouseLeave', () => {
      vi.useFakeTimers();
      const onClose1 = vi.fn();
      const { unmount } = render(
        <ClipboardToast
          payload={{
            id: 'toast_auto_1',
            original: 'Ambient Occlusion',
            translated: '环境光遮蔽',
            sourceTier: 'Preset',
          }}
          onClose={onClose1}
        />
      );

      act(() => {
        vi.advanceTimersByTime(3799);
      });
      expect(onClose1).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onClose1).toHaveBeenCalledTimes(1);
      unmount();

      // 悬停暂停测试
      const onClose2 = vi.fn();
      render(
        <ClipboardToast
          payload={{
            id: 'toast_hover_2',
            original: 'Global Illumination',
            translated: '全局光照',
            sourceTier: 'LLM',
          }}
          onClose={onClose2}
        />
      );

      const card = screen.getByTestId('clipboard-toast-card');
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      fireEvent.mouseEnter(card);

      // 悬停期间即便经过 10 秒也不应关闭
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onClose2).not.toHaveBeenCalled();

      // 移出后 2200ms 关闭
      fireEvent.mouseLeave(card);
      act(() => {
        vi.advanceTimersByTime(2199);
      });
      expect(onClose2).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onClose2).toHaveBeenCalledTimes(1);
    });

    it('favorites to vocabulary via cmdAddHistory and dispatches catwalk:open-in-translator on open-main click', async () => {
      createMockIpcHarness();
      const addedItems: HistoryItem[] = [];
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === 'cmd_add_history') {
          addedItems.push(args.item);
          return undefined;
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      const onClose = vi.fn();
      const receivedEvents: string[] = [];
      const eventHandler = (ev: Event) => {
        const custom = ev as CustomEvent<{ text: string }>;
        receivedEvents.push(custom.detail.text);
      };
      window.addEventListener('catwalk:open-in-translator', eventHandler);

      render(
        <ClipboardToast
          payload={{
            id: 'toast_actions_1',
            original: 'Volumetric Scattering',
            translated: '体积散射',
            sourceTier: 'DeepSeek-V3',
          }}
          onClose={onClose}
        />
      );

      const favBtn = screen.getByTestId('clipboard-favorite-btn');
      expect(favBtn).toHaveAttribute('title', '收藏至生词本');
      fireEvent.click(favBtn);

      await waitFor(() => {
        expect(favBtn).toHaveAttribute('data-favorited', 'true');
      });
      expect(addedItems).toHaveLength(1);
      expect(addedItems[0]).toMatchObject({
        original: 'Volumetric Scattering',
        translated: '体积散射',
        sourceTier: 'DeepSeek-V3',
        isFavorite: true,
      });

      const openMainBtn = screen.getByTestId('clipboard-open-main-btn');
      expect(openMainBtn).toHaveAttribute('title', '送入主窗口精翻');
      fireEvent.click(openMainBtn);

      expect(receivedEvents).toEqual(['Volumetric Scattering']);
      expect(onClose).toHaveBeenCalledTimes(1);

      window.removeEventListener('catwalk:open-in-translator', eventHandler);
    });
  });
});
