import React from 'react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { OverlayBlockCard, type OverlayBackdropMode } from '../components/Overlay/OverlayBlockCard';
import { SnippingToolbar } from '../components/Overlay/SnippingToolbar';
import { YoudaoResultPanel } from '../components/Overlay/YoudaoResultPanel';
import { CaptureOverlay, __clearTranslationMemoForTests, memoGet, memoKey } from '../components/Overlay/CaptureOverlay';
import { estimateSameRowRightLimits, resolveAABBCollisions } from '../services/overlayLayout';
import { serializeOverlayRegion } from '../services/overlaySnapshot';
import { useSettingsStore } from '../stores/useSettingsStore';
import { createMockIpcHarness, getActiveHarness } from './harness/tauriIpcMock';
import type { OverlayBlock, OverlayResult } from '../services/types';

const eventListeners = vi.hoisted(() => new Map<string, (ev: { payload: any }) => void>());

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: any }) => void) => {
    eventListeners.set(eventName, cb);
    return () => {
      eventListeners.delete(eventName);
    };
  }),
}));

const makeBlock = (overrides: Partial<OverlayBlock> = {}): OverlayBlock => ({
  original: 'Subsurface Weight',
  translated: '次表面散射权重',
  sourceTier: 'DeepSeek AI 精翻 ✨',
  logicalX: 120,
  logicalY: 160,
  logicalW: 140,
  logicalH: 22,
  bgCss: 'rgb(24, 24, 28)',
  fgCss: '#ffffff',
  ...overrides,
});

function wireComplexOverlayIpc(blocks: OverlayBlock[]) {
  createMockIpcHarness();
  const translateCalls: Array<{ phrases: string[]; args: any }> = [];
  (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
    if (cmd === 'cmd_begin_capture') return { width: 1920, height: 1080, scaleFactor: 1.0 };
    if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
    if (cmd === 'cmd_region_image') return '';
    if (cmd === 'cmd_watch_tick') return null;
    if (cmd === 'cmd_region_ocr_layout') {
      const result: OverlayResult = {
        blocks: blocks.map((b) => ({ ...b, translated: '' })),
        selectionX: args?.selection?.x ?? 100,
        selectionY: args?.selection?.y ?? 100,
        selectionW: args?.selection?.width ?? 600,
        selectionH: args?.selection?.height ?? 400,
      };
      return result;
    }
    if (cmd === 'cmd_translate_phrases_styled' || cmd === 'cmd_translate_phrases') {
      const phrases: string[] = args?.phrases ?? [];
      translateCalls.push({ phrases, args });
      return phrases.map((p) => {
        const matched = blocks.find((b) => b.original === p);
        return {
          original: p,
          translated: matched?.translated || `译:${p}`,
          sourceTier: 'Preset',
        };
      });
    }
    return undefined;
  });
  (window as any).__TAURI_INTERNALS__ = {};
  return { translateCalls };
}

describe('Overlay Complex Scenes: Backdrop Modes, HD Loupe, Inline Editor, Row Clamping & Draggable Panel', () => {
  beforeAll(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const left = parseFloat(this.style.left) || 0;
      const top = parseFloat(this.style.top) || 0;
      const width = parseFloat(this.style.width) || (this.classList.contains('fixed') ? 1920 : 120);
      const height = parseFloat(this.style.height) || (this.classList.contains('fixed') ? 1080 : 24);
      return {
        x: left,
        y: top,
        top,
        left,
        right: left + width,
        bottom: top + height,
        width,
        height,
        toJSON: () => ({}),
      } as DOMRect;
    });
  });

  beforeEach(() => {
    eventListeners.clear();
    __clearTranslationMemoForTests();
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        captureReleaseAction: 'auto',
        overlayViewMode: 'cover',
        enableLlmProgressiveRefine: false,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    delete (window as any).__TAURI_INTERNALS__;
    window.localStorage.clear();
  });

  // ── 1. 4 档复杂场景自适应底板模式 ──────────────────────────────────────────
  describe('4 scene-adaptive backdrop modes', () => {
    it('supports seamless hover zIndex lift, glass, contrast (AAA), and stroke modes without rendering ✨', () => {
      const darkBlock = makeBlock({ bgCss: 'rgb(20, 24, 30)', fgCss: '#ffffff' });
      const lightBlock = makeBlock({ bgCss: 'rgb(245, 247, 250)', fgCss: '#111111' });
      const common = { blockIndex: 0, onClose: vi.fn(), isPinned: false, onTogglePin: vi.fn() };

      const { container, rerender } = render(<OverlayBlockCard {...common} block={darkBlock} backdropMode="seamless" />);
      const card = () => container.querySelector('.overlay-block') as HTMLElement;

      // seamless idle zIndex = 200 -> hovered zIndex = 225
      expect(card().style.zIndex).toBe('200');
      fireEvent.mouseEnter(card());
      expect(card().style.zIndex).toBe('225');
      fireEvent.mouseLeave(card());
      expect(card().style.zIndex).toBe('200');
      expect(screen.queryByText('✨')).not.toBeInTheDocument();

      // glass mode (dark & light)
      rerender(<OverlayBlockCard {...common} block={darkBlock} backdropMode="glass" />);
      expect(card().style.backgroundColor).toBe('rgba(15, 23, 42, 0.76)');
      expect(card().style.borderRadius).toBe('6px');
      expect(card().style.padding).toBe('1px 6px');
      expect(card().style.backdropFilter || card().style.getPropertyValue('backdrop-filter')).toContain('blur(10px)');
      expect(container.querySelector('.overlay-block > div[aria-hidden]')).toBeNull();

      rerender(<OverlayBlockCard {...common} block={lightBlock} backdropMode="glass" />);
      expect(card().style.backgroundColor).toBe('rgba(255, 255, 255, 0.82)');

      // contrast mode (WCAG AAA dark & light)
      rerender(<OverlayBlockCard {...common} block={darkBlock} backdropMode="contrast" />);
      expect(card().style.backgroundColor).toBe('rgb(17, 24, 39)'); // #111827
      expect(card().style.color).toBe('rgb(248, 250, 252)'); // #f8fafc
      expect(card().style.borderRadius).toBe('4px');
      expect(card().style.padding).toBe('1px 6px');

      rerender(<OverlayBlockCard {...common} block={lightBlock} backdropMode="contrast" />);
      expect(card().style.backgroundColor).toBe('rgb(255, 255, 255)'); // #ffffff
      expect(card().style.color).toBe('rgb(15, 23, 42)'); // #0f172a

      // stroke mode (transparent bg + multi-direction outline shadow + no internal erase plate)
      rerender(<OverlayBlockCard {...common} block={darkBlock} backdropMode="stroke" />);
      expect(card().style.backgroundColor).toBe('transparent');
      expect(card().style.textShadow).toContain('-1.5px -1.5px 0 #000');
      expect(container.querySelector('.overlay-block > div[aria-hidden]')).toBeNull();
    });

    it('renders 4-option backdrop switcher in SnippingToolbar and notifies selection', () => {
      const onSelectBackdropMode = vi.fn();
      render(
        <SnippingToolbar
          activeTool={null}
          onSelectTool={vi.fn()}
          onTranslate={vi.fn()}
          onOcr={vi.fn()}
          onUndo={vi.fn()}
          canUndo={false}
          onPin={vi.fn()}
          isPinned={false}
          onSave={vi.fn()}
          onCopy={vi.fn()}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
          backdropMode="seamless"
          onSelectBackdropMode={onSelectBackdropMode}
        />,
      );

      const switcher = screen.getByTestId('overlay-backdrop-switcher');
      expect(switcher).toBeInTheDocument();
      const modes: Array<{ label: string; value: OverlayBackdropMode }> = [
        { label: '无痕', value: 'seamless' },
        { label: '毛玻璃', value: 'glass' },
        { label: '高对比', value: 'contrast' },
        { label: '描边', value: 'stroke' },
      ];
      for (const m of modes) {
        const btn = screen.getByRole('button', { name: m.label });
        fireEvent.click(btn);
        expect(onSelectBackdropMode).toHaveBeenLastCalledWith(m.value);
      }
    });

    it('cycles backdrop modes via hotkey B in CaptureOverlay and hides erase plates in glass/stroke modes', async () => {
      wireComplexOverlayIpc([makeBlock()]);
      render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
      await screen.findByText(/猫步划词/);

      const stage = document.querySelector('.fixed.inset-0') as HTMLElement;
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 500, clientY: 320 });
      fireEvent.mouseUp(stage);

      await screen.findByText('次表面散射权重');
      // Default seamless: erase plate present
      expect(document.querySelectorAll('[data-overlay-erase-plate]').length).toBe(1);

      // Press B -> glass (hides erase plate)
      fireEvent(window, new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true }));
      await waitFor(() => {
        expect(document.querySelectorAll('[data-overlay-erase-plate]').length).toBe(0);
      });
      expect(screen.getByText(/毛玻璃透景/)).toBeInTheDocument();

      // Press B -> contrast (restores erase plate)
      fireEvent(window, new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true }));
      await waitFor(() => {
        expect(document.querySelectorAll('[data-overlay-erase-plate]').length).toBe(1);
      });
      expect(screen.getByText(/高对比护眼/)).toBeInTheDocument();

      // Press B -> stroke (hides erase plate)
      fireEvent(window, new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true }));
      await waitFor(() => {
        expect(document.querySelectorAll('[data-overlay-erase-plate]').length).toBe(0);
      });
      expect(screen.getByText(/纯净双描边/)).toBeInTheDocument();

      // Press B -> back to seamless
      fireEvent(window, new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true }));
      await waitFor(() => {
        expect(document.querySelectorAll('[data-overlay-erase-plate]').length).toBe(1);
      });
    });
  });

  // ── 2. 微缩密集卡片悬停高清双语放大浮标 ─────────────────────────────────────
  describe('HD bilingual hover loupe', () => {
    it('auto-triggers on tiny cards (fontSize <= 10.5) on hover, contains no ✨, and excludes loupe from rendered width measurement', () => {
      const tinyBlock = makeBlock({
        original: 'Anisotropic Rotation',
        translated: '各向异性旋转角度',
        logicalH: 13,
        logicalW: 96,
      });
      const onRenderedSize = vi.fn();
      const { container } = render(
        <OverlayBlockCard
          block={tinyBlock}
          blockIndex={0}
          onClose={vi.fn()}
          isPinned={false}
          onTogglePin={vi.fn()}
          onRenderedSize={onRenderedSize}
        />,
      );

      const card = container.querySelector('.overlay-block') as HTMLElement;
      expect(parseFloat(card.style.fontSize)).toBeLessThanOrEqual(10.5);
      expect(screen.queryByTestId('overlay-card-hd-loupe')).not.toBeInTheDocument();

      fireEvent.mouseEnter(card);
      const loupe = screen.getByTestId('overlay-card-hd-loupe');
      expect(loupe).toBeInTheDocument();
      expect(loupe.className).toContain('pointer-events-none');
      expect(loupe.textContent).toContain('各向异性旋转角度');
      expect(loupe.textContent).toContain('Anisotropic Rotation');
      expect(loupe.textContent).not.toContain('✨');
      expect(screen.getByTestId('overlay-card-hd-loupe-translated').style.fontSize).toBe('13.5px');
      expect(screen.getByTestId('overlay-card-hd-loupe-original').style.fontSize).toBe('11px');

      // Snapshot serialization must ignore the hover tooltip loupe
      const svg = serializeOverlayRegion(container, { x: 0, y: 0, width: 1920, height: 1080 });
      expect(svg).not.toBeNull();
      expect(svg!).not.toContain('overlay-card-hd-loupe');

      fireEvent.mouseLeave(card);
      expect(screen.queryByTestId('overlay-card-hd-loupe')).not.toBeInTheDocument();
    });

    it('triggers on normal-sized cards when Shift is held during hover', () => {
      const normalBlock = makeBlock({ logicalH: 26, logicalW: 200 });
      const { container } = render(
        <OverlayBlockCard
          block={normalBlock}
          blockIndex={0}
          onClose={vi.fn()}
          isPinned={false}
          onTogglePin={vi.fn()}
        />,
      );
      const card = container.querySelector('.overlay-block') as HTMLElement;
      expect(parseFloat(card.style.fontSize)).toBeGreaterThan(10.5);

      // Regular hover does not show loupe
      fireEvent.mouseEnter(card, { shiftKey: false });
      expect(screen.queryByTestId('overlay-card-hd-loupe')).not.toBeInTheDocument();

      // Pressing Shift while hovered pops up the loupe
      fireEvent.keyDown(window, { key: 'Shift', shiftKey: true });
      expect(screen.getByTestId('overlay-card-hd-loupe')).toBeInTheDocument();

      // Releasing Shift dismisses the loupe
      fireEvent.keyUp(window, { key: 'Shift', shiftKey: false });
      expect(screen.queryByTestId('overlay-card-hd-loupe')).not.toBeInTheDocument();
    });
  });

  // ── 3. 原位卡片内联编辑与大屏加速 ───────────────────────────────────────────
  describe('Inline card editor & large-screen progressive speedup', () => {
    it('edits a card via context menu, blocks hotkeys, updates card & memo cache, and retranslates edited original', async () => {
      const block = makeBlock({ original: 'Speculor', translated: '错误译文' });
      const { translateCalls } = wireComplexOverlayIpc([block]);
      const onClose = vi.fn();

      render(<CaptureOverlay isOpen={true} onClose={onClose} />);
      await screen.findByText(/猫步划词/);

      const stage = document.querySelector('.fixed.inset-0') as HTMLElement;
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 500, clientY: 320 });
      fireEvent.mouseUp(stage);

      await screen.findByText('错误译文');

      // Right-click card to open context menu and click edit
      const card = document.querySelector('.overlay-block') as HTMLElement;
      fireEvent.contextMenu(card, { clientX: 150, clientY: 170 });
      const editBtn = await screen.findByTestId('card-menu-edit');
      fireEvent.click(editBtn);

      const editor = await screen.findByTestId('overlay-card-editor');
      expect(editor).toBeInTheDocument();

      // Single-key hotkeys (e.g. B / O / M) must be blocked while editor is open
      fireEvent(window, new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', bubbles: true }));
      expect(document.querySelector('.overlay-block')?.getAttribute('data-backdrop-mode')).toBe('seamless');

      // Fix OCR typo in original and retranslate
      const origInput = screen.getByTestId('overlay-card-editor-original') as HTMLTextAreaElement;
      const transInput = screen.getByTestId('overlay-card-editor-translated') as HTMLTextAreaElement;
      fireEvent.change(origInput, { target: { value: 'Specular' } });
      fireEvent.click(screen.getByTestId('overlay-card-editor-retranslate'));

      await waitFor(() => {
        expect(transInput.value).toBe('译:Specular');
      });
      expect(translateCalls.some((c) => c.phrases.includes('Specular'))).toBe(true);

      // Manually refine translation and save
      fireEvent.change(transInput, { target: { value: '镜面高光反射' } });
      fireEvent.click(screen.getByTestId('overlay-card-editor-save'));

      await waitFor(() => {
        expect(screen.queryByTestId('overlay-card-editor')).not.toBeInTheDocument();
      });

      // Live card DOM updated immediately (used by 1:1 snapshot export)
      expect(screen.getByText('镜面高光反射')).toBeInTheDocument();
      const cached = memoGet(
        memoKey('Specular', 'auto', useSettingsStore.getState().settings.defaultPreset || 'blender', useSettingsStore.getState().settings.translationStyle, ''),
      );
      expect(cached?.translated).toBe('镜面高光反射');
      expect(onClose).not.toHaveBeenCalled();
    });

    it('uses larger progressive batchSize (8) automatically when dense screenshot has >= 16 blocks', async () => {
      const denseBlocks: OverlayBlock[] = Array.from({ length: 18 }, (_, i) =>
        makeBlock({
          original: `Property Row ${i + 1}`,
          translated: `属性行 ${i + 1}`,
          logicalX: 110,
          logicalY: 110 + i * 24,
          logicalW: 150,
          logicalH: 18,
        }),
      );
      const { translateCalls } = wireComplexOverlayIpc(denseBlocks);

      render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
      await screen.findByText(/猫步划词/);

      const stage = document.querySelector('.fixed.inset-0') as HTMLElement;
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 600, clientY: 600 });
      fireEvent.mouseUp(stage);

      await screen.findByText('属性行 18');
      // 18 phrases with batchSize=8 -> 3 batches (8, 8, 2) instead of 5 batches of 4
      expect(translateCalls.length).toBe(3);
      expect(translateCalls.map((c) => c.phrases.length)).toEqual([8, 8, 2]);
    });
  });

  // ── 4. 同行键值列 / 表格列横向防踩踏 ────────────────────────────────────────
  describe('Same-row right-neighbor width clamp (overlayLayout)', () => {
    it('clamps left key-column max width against nearest same-row right neighbor while ignoring other rows', () => {
      const blocks: OverlayBlock[] = [
        // Row 1: key column + value column (vertical overlap = 100% >= 45%, gap = 30px >= 4px)
        makeBlock({ original: 'Roughness', logicalX: 20, logicalY: 40, logicalW: 70, logicalH: 20 }),
        makeBlock({ original: '0.500', logicalX: 120, logicalY: 42, logicalW: 48, logicalH: 18 }),
        makeBlock({ original: 'Reset', logicalX: 200, logicalY: 40, logicalW: 40, logicalH: 20 }),
        // Row 2: independent row below (vertical overlap = 0%)
        makeBlock({ original: 'Long summary text', logicalX: 20, logicalY: 90, logicalW: 160, logicalH: 20 }),
      ];

      const limits = estimateSameRowRightLimits(blocks);
      // block 0 nearest right neighbor is x=120 -> max(70, 120 - 20 - 6) = 94
      expect(limits[0]).toBe(94);
      // block 1 nearest right neighbor is x=200 -> max(48, 200 - 120 - 6) = 74
      expect(limits[1]).toBe(74);
      // block 2 & 3 have no same-row right neighbor
      expect(limits[2]).toBeUndefined();
      expect(limits[3]).toBeUndefined();

      // resolveAABBCollisions propagates clamp to layoutMaxWidth without overwriting a stricter constraint
      const resolved = resolveAABBCollisions(
        [
          blocks[0],
          { ...blocks[1], layoutMaxWidth: 60 }, // stricter than 74 -> must stay 60
          blocks[2],
          blocks[3],
        ],
        800,
        600,
      );
      const byOrig = new Map(resolved.map((b) => [b.original, b]));
      expect(byOrig.get('Roughness')?.layoutMaxWidth).toBe(94);
      expect(byOrig.get('0.500')?.layoutMaxWidth).toBe(60);
      expect(byOrig.get('Reset')?.layoutMaxWidth).toBeUndefined();
      expect(byOrig.get('Long summary text')?.layoutMaxWidth).toBeUndefined();
    });
  });

  // ── 5. 可拖拽、可筛选、双向聚光高亮对照面板 ─────────────────────────────────
  describe('Draggable, filterable, bidirectional spotlight YoudaoResultPanel', () => {
    const makePanelBlocks = (count: number): OverlayBlock[] =>
      Array.from({ length: count }, (_, i) =>
        makeBlock({
          original: `Line ${i + 1} ${i === 3 ? 'Metallic' : 'Alpha'}`,
          translated: `第 ${i + 1} 行 ${i === 3 ? '金属度' : '透明度'}`,
          logicalX: 120,
          logicalY: 120 + i * 28,
          logicalW: 160,
          logicalH: 20,
        }),
      );

    it('supports header dragging with viewport clamping, double-click reset, keyword filter (>=6 blocks), #N badges and Ask AI event', () => {
      const blocks = makePanelBlocks(7);
      const onHover = vi.fn();
      const onClose = vi.fn();
      const askEvents: Array<{ source: string; translation: string }> = [];
      const onAskEvent = (ev: Event) => {
        askEvents.push((ev as CustomEvent<{ source: string; translation: string }>).detail);
      };
      window.addEventListener('catwalk:ask-ai', onAskEvent);

      try {
        render(
          <YoudaoResultPanel
            blocks={blocks}
            selectionX={200}
            selectionY={120}
            selectionW={400}
            selectionH={100}
            isLight={false}
            translating={false}
            hoverIndex={3}
            targetLang="zh-CN"
            onHover={onHover}
            onCopyText={vi.fn()}
            onSpeech={vi.fn()}
            onRetranslate={vi.fn()}
            onSwitchMode={vi.fn()}
            onPin={vi.fn()}
            onExportImage={vi.fn()}
            onClose={onClose}
          />,
        );

        const panel = screen.getByTestId('youdao-result-panel');
        const initialLeft = parseFloat(panel.style.left);
        const initialTop = parseFloat(panel.style.top);
        const handle = screen.getByTestId('youdao-panel-drag-handle');

        // Drag panel right & down
        fireEvent.mouseDown(handle, { clientX: 250, clientY: 250, button: 0 });
        fireEvent.mouseMove(window, { clientX: 370, clientY: 310 });
        fireEvent.mouseUp(window);
        expect(parseFloat(panel.style.left)).toBe(initialLeft + 120);
        expect(parseFloat(panel.style.top)).toBe(initialTop + 60);

        // Extreme drag gets clamped inside viewport >= 8
        fireEvent.mouseDown(handle, { clientX: 370, clientY: 310, button: 0 });
        fireEvent.mouseMove(window, { clientX: -5000, clientY: -5000 });
        fireEvent.mouseUp(window);
        expect(parseFloat(panel.style.left)).toBe(8);
        expect(parseFloat(panel.style.top)).toBe(8);

        // Double-click header resets position
        fireEvent.doubleClick(handle);
        expect(parseFloat(panel.style.left)).toBe(initialLeft);
        expect(parseFloat(panel.style.top)).toBe(initialTop);

        // Filter input appears for >= 6 blocks and keeps original #4 badge index
        const filterInput = screen.getByTestId('youdao-panel-filter');
        fireEvent.change(filterInput, { target: { value: '金属度' } });
        expect(screen.getByTestId('youdao-row-badge-3')).toHaveTextContent('#4');
        expect(screen.queryByTestId('youdao-row-badge-0')).not.toBeInTheDocument();

        // Hovering filtered row fires original index 3
        const srcRow = document.querySelector('[data-row-index="3"][data-row-side="src"]') as HTMLElement;
        fireEvent.mouseEnter(srcRow);
        expect(onHover).toHaveBeenCalledWith(3);

        // Click Ask AI dispatches catwalk:ask-ai and closes panel
        fireEvent.click(screen.getByTestId('youdao-panel-ask-ai'));
        expect(askEvents).toHaveLength(1);
        expect(askEvents[0].source).toContain('Line 4 Metallic');
        expect(askEvents[0].translation).toContain('第 4 行 金属度');
        expect(onClose).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener('catwalk:ask-ai', onAskEvent);
      }
    });

    it('synchronizes bidirectional hover spotlight & #1..#N badges between CaptureOverlay outlines and YoudaoResultPanel', async () => {
      const blocks = makePanelBlocks(2);
      wireComplexOverlayIpc(blocks);
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          overlayViewMode: 'panel',
        },
      });

      render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
      await screen.findByText(/猫步划词/);

      const stage = document.querySelector('.fixed.inset-0') as HTMLElement;
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 500, clientY: 320 });
      fireEvent.mouseUp(stage);

      // Both screenshot outline badges and panel row badges render #1 and #2
      await screen.findByTestId('overlay-outline-badge-0');
      expect(screen.getByTestId('overlay-outline-badge-0')).toHaveTextContent('#1');
      expect(screen.getByTestId('overlay-outline-badge-1')).toHaveTextContent('#2');
      expect(screen.getByTestId('youdao-row-badge-0')).toHaveTextContent('#1');
      expect(screen.getByTestId('youdao-row-badge-1')).toHaveTextContent('#2');
      // Fewer than 6 blocks -> filter input hidden
      expect(screen.queryByTestId('youdao-panel-filter')).not.toBeInTheDocument();

      // Hover outline #2 on screenshot -> highlights row #2 in panel
      const outline1 = document.querySelector('.overlay-outline[data-block-index="1"]') as HTMLElement;
      fireEvent.mouseEnter(outline1);
      expect(outline1.getAttribute('data-hovered')).toBe('true');
      const panelRow1 = document.querySelector('[data-row-index="1"][data-row-side="src"]')?.parentElement as HTMLElement;
      expect(panelRow1.getAttribute('data-hovered')).toBe('true');

      // Hover row #1 in panel -> highlights outline #1 on screenshot
      fireEvent.mouseLeave(outline1);
      const panelRow0Src = document.querySelector('[data-row-index="0"][data-row-side="src"]') as HTMLElement;
      fireEvent.mouseEnter(panelRow0Src);
      const outline0 = document.querySelector('.overlay-outline[data-block-index="0"]') as HTMLElement;
      expect(outline0.getAttribute('data-hovered')).toBe('true');
    });
  });
});
