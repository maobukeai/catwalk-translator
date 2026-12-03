import React from 'react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import {
  CaptureOverlay,
  __clearTranslationMemoForTests,
  __resetLastSelectionForTests,
} from '../components/Overlay/CaptureOverlay';
import { YoudaoResultPanel } from '../components/Overlay/YoudaoResultPanel';
import { SnippingToolbar } from '../components/Overlay/SnippingToolbar';
import { PipelineDiagnostics } from '../components/Overlay/PipelineDiagnostics';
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
  original: 'Subsurface Scattering',
  translated: '次表面散射',
  sourceTier: 'Preset',
  logicalX: 120,
  logicalY: 140,
  logicalW: 160,
  logicalH: 22,
  bgCss: 'rgb(24, 24, 28)',
  fgCss: '#ffffff',
  ...overrides,
});

function installClipboardMock() {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText,
      readText: vi.fn(() => Promise.resolve('')),
    },
  });
  return writeText;
}

describe('Wave 4: Capture Watch HUD, Youdao Copy/Star-All, SnippingToolbar Zoom Reset & Pipeline Telemetry Pill', () => {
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
    __resetLastSelectionForTests();
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        captureReleaseAction: 'auto',
        overlayViewMode: 'cover',
        enableLlmProgressiveRefine: false,
        watchIntervalMs: 1000,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.useRealTimers();
    delete (window as any).__TAURI_INTERNALS__;
    window.localStorage.clear();
  });

  // ── 1. CaptureOverlay 🔴 区域监控实时字幕流 HUD ─────────────────────────────
  describe('CaptureOverlay real-time watch HUD', () => {
    it('renders collapsible Liquid Glass watch HUD with deduped feed, single-item copy, pause/resume polling, Markdown export and clear', async () => {
      const writeText = installClipboardMock();
      createMockIpcHarness();

      let tickIndex = 0;
      const watchFrames: OverlayBlock[][] = [
        // Tick 1: new subtitle
        [makeBlock({ original: 'Boss Phase 2', translated: '', logicalX: 120, logicalY: 140 })],
        // Tick 2: same subtitle shifted in Y (fingerprint changes, feed must deduplicate)
        [makeBlock({ original: 'Boss Phase 2', translated: '', logicalX: 120, logicalY: 168 })],
        // Tick 3: third distinct subtitle (after resume)
        [makeBlock({ original: 'Victory Achieved', translated: '', logicalX: 120, logicalY: 140 })],
      ];

      const dict: Record<string, string> = {
        'Initial Quest': '初始任务',
        'Boss Phase 2': '首领二阶段',
        'Victory Achieved': '取得胜利',
      };

      let watchTickCalls = 0;
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
        if (cmd === 'cmd_begin_capture') return { width: 1920, height: 1080, scaleFactor: 1.0 };
        if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
        if (cmd === 'cmd_region_image') return '';
        if (cmd === 'cmd_region_ocr_layout') {
          const result: OverlayResult = {
            blocks: [makeBlock({ original: 'Initial Quest', translated: '' })],
            selectionX: args?.selection?.x ?? 100,
            selectionY: args?.selection?.y ?? 100,
            selectionW: args?.selection?.width ?? 360,
            selectionH: args?.selection?.height ?? 200,
          };
          return result;
        }
        if (cmd === 'cmd_watch_tick') {
          watchTickCalls += 1;
          const frameBlocks = watchFrames[Math.min(tickIndex, watchFrames.length - 1)];
          tickIndex += 1;
          return {
            blocks: frameBlocks,
            selectionX: 100,
            selectionY: 100,
            selectionW: 360,
            selectionH: 200,
          } satisfies OverlayResult;
        }
        if (cmd === 'cmd_translate_phrases_styled' || cmd === 'cmd_translate_phrases') {
          const phrases: string[] = args?.phrases ?? [];
          return phrases.map((p) => ({
            original: p,
            translated: dict[p] || `译:${p}`,
            sourceTier: 'Preset',
          }));
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
      await screen.findByText(/猫步划词/);

      const stage = document.querySelector('.fixed.inset-0') as HTMLElement;
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 460, clientY: 300 });
      fireEvent.mouseUp(stage);

      await screen.findByText('初始任务');
      expect(screen.queryByTestId('overlay-watch-hud')).not.toBeInTheDocument();

      // Enable watch mode with W
      fireEvent(window, new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', bubbles: true }));

      const hud = await screen.findByTestId('overlay-watch-hud');
      expect(hud).toBeInTheDocument();
      // HUD avoids covering watched selection (selection right edge = 460 -> HUD placed to the right >= 474)
      expect(parseFloat(hud.style.left)).toBeGreaterThanOrEqual(470);
      expect(hud).toHaveTextContent('区域监控中');

      // Immediate Tick 1 ("Boss Phase 2") populates the real-time change stream
      await waitFor(() => {
        const items = screen.getAllByTestId('watch-feed-item');
        expect(items).toHaveLength(1);
      }, { timeout: 5000 });
      expect(screen.getAllByTestId('watch-feed-item')[0]).toHaveTextContent('Boss Phase 2');
      expect(screen.getAllByTestId('watch-feed-item')[0]).toHaveTextContent('首领二阶段');

      // Wait for Tick 2 (same text shifted Y) — must deduplicate and keep length === 1
      await waitFor(() => {
        expect(watchTickCalls).toBeGreaterThanOrEqual(2);
      }, { timeout: 5000 });
      expect(screen.getAllByTestId('watch-feed-item')).toHaveLength(1);

      // Pause watch polling without exiting watch mode
      const pauseBtn = screen.getByTestId('watch-pause-toggle');
      expect(pauseBtn).toHaveTextContent('⏸ 暂停');
      fireEvent.click(pauseBtn);
      expect(pauseBtn).toHaveTextContent('▶ 继续');
      expect(screen.getByTestId('overlay-watch-hud')).toHaveAttribute('data-watch-paused', 'true');

      const callsAtPause = watchTickCalls;
      await new Promise((r) => setTimeout(r, 1250));
      // No new cmd_watch_tick while paused
      expect(watchTickCalls).toBe(callsAtPause);
      expect(screen.getByTestId('overlay-watch-hud')).toBeInTheDocument();

      // Click a single feed item -> copies its translation
      fireEvent.click(screen.getAllByTestId('watch-feed-item')[0]);
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith('首领二阶段');
      });

      // Resume polling -> triggers Tick 3 ("Victory Achieved")
      fireEvent.click(pauseBtn);
      expect(pauseBtn).toHaveTextContent('⏸ 暂停');
      await waitFor(() => {
        expect(screen.getAllByTestId('watch-feed-item')).toHaveLength(2);
      }, { timeout: 5000 });
      expect(screen.getAllByTestId('watch-feed-item')[1]).toHaveTextContent('取得胜利');

      // Export Markdown timeline log and verify checkmark feedback
      const exportBtn = screen.getByTestId('watch-export-log-btn');
      fireEvent.click(exportBtn);
      await waitFor(() => {
        expect(exportBtn).toHaveTextContent('✓ 已导出日志');
      });
      const lastCall = writeText.mock.calls[writeText.mock.calls.length - 1] as unknown as [string];
      const exportedMarkdown = lastCall[0];
      expect(exportedMarkdown).toContain('# 猫步区域监控日志');
      expect(exportedMarkdown).toContain('首领二阶段');
      expect(exportedMarkdown).toContain('> Boss Phase 2');
      expect(exportedMarkdown).toContain('取得胜利');

      // Collapse and expand HUD
      fireEvent.click(screen.getByTestId('watch-hud-collapse-btn'));
      expect(screen.queryByTestId('watch-feed-list')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('watch-hud-collapse-btn'));
      expect(screen.getByTestId('watch-feed-list')).toBeInTheDocument();

      // Clear feed list
      fireEvent.click(screen.getByTestId('watch-clear-feed-btn'));
      expect(screen.queryAllByTestId('watch-feed-item')).toHaveLength(0);
    });

    it('caps deduplicated watch feed at 30 items', async () => {
      createMockIpcHarness();
      const bigBatch: OverlayBlock[] = Array.from({ length: 35 }, (_, idx) =>
        makeBlock({
          original: `Stream Line ${idx + 1}`,
          translated: '',
          logicalX: 110,
          logicalY: 110 + (idx % 10) * 18,
        }),
      );
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
        if (cmd === 'cmd_begin_capture') return { width: 1920, height: 1080, scaleFactor: 1.0 };
        if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
        if (cmd === 'cmd_region_image') return '';
        if (cmd === 'cmd_region_ocr_layout') {
          return {
            blocks: [makeBlock({ original: 'Initial Frame', translated: '' })],
            selectionX: 100,
            selectionY: 100,
            selectionW: 360,
            selectionH: 220,
          } satisfies OverlayResult;
        }
        if (cmd === 'cmd_watch_tick') {
          return {
            blocks: bigBatch,
            selectionX: 100,
            selectionY: 100,
            selectionW: 360,
            selectionH: 220,
          } satisfies OverlayResult;
        }
        if (cmd === 'cmd_translate_phrases_styled' || cmd === 'cmd_translate_phrases') {
          const phrases: string[] = args?.phrases ?? [];
          return phrases.map((p) => ({ original: p, translated: `译:${p}`, sourceTier: 'Preset' }));
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
      await screen.findByText(/猫步划词/);

      const stage = document.querySelector('.fixed.inset-0') as HTMLElement;
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 460, clientY: 320 });
      fireEvent.mouseUp(stage);

      await screen.findByText('译:Initial Frame');
      fireEvent(window, new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', bubbles: true }));

      await screen.findByTestId('overlay-watch-hud');
      await waitFor(() => {
        expect(screen.getAllByTestId('watch-feed-item')).toHaveLength(30);
      }, { timeout: 5000 });
      const items = screen.getAllByTestId('watch-feed-item');
      expect(items[0]).toHaveTextContent('Stream Line 6');
      expect(items[29]).toHaveTextContent('Stream Line 35');
    });
  });

  // ── 2. YoudaoResultPanel 复制格式切换与全部收藏 ────────────────────────────
  describe('YoudaoResultPanel copy format cycle & batch star-all', () => {
    it('cycles copy formats (纯译文 / 双语对照 / 编号 Markdown) for Copy All and batch-saves to history on Star All', async () => {
      createMockIpcHarness();
      const addedHistory: any[] = [];
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === 'cmd_add_history') {
          addedHistory.push(args?.item);
          return undefined;
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      const onCopyText = vi.fn();
      const onStarAllFeedback = vi.fn();
      const blocks: OverlayBlock[] = [
        makeBlock({ original: 'Roughness', translated: '粗糙度', sourceTier: 'Preset' }),
        makeBlock({ original: 'Metallic', translated: '金属度', sourceTier: 'Preset' }),
      ];

      render(
        <YoudaoResultPanel
          blocks={blocks}
          selectionX={120}
          selectionY={120}
          selectionW={420}
          selectionH={120}
          isLight={false}
          translating={false}
          hoverIndex={0}
          targetLang="zh-CN"
          onHover={vi.fn()}
          onCopyText={onCopyText}
          onSpeech={vi.fn()}
          onRetranslate={vi.fn()}
          onSwitchMode={vi.fn()}
          onPin={vi.fn()}
          onExportImage={vi.fn()}
          onStarAllFeedback={onStarAllFeedback}
          onClose={vi.fn()}
        />,
      );

      const formatBtn = screen.getByTestId('youdao-copy-format-btn');
      const copyAllBtn = screen.getByTestId('youdao-copy-all-btn');

      // 1) Default: 纯译文 (keeps 📋 复制译文 label)
      expect(formatBtn).toHaveTextContent('纯译文');
      expect(copyAllBtn).toHaveTextContent('📋 复制译文');
      fireEvent.click(copyAllBtn);
      expect(onCopyText).toHaveBeenLastCalledWith('粗糙度\n金属度');

      // 2) Cycle -> 双语对照
      fireEvent.click(formatBtn);
      expect(formatBtn).toHaveTextContent('双语对照');
      fireEvent.click(copyAllBtn);
      expect(onCopyText).toHaveBeenLastCalledWith('Roughness\n粗糙度\n\nMetallic\n金属度');

      // 3) Cycle -> 编号 Markdown
      fireEvent.click(formatBtn);
      expect(formatBtn).toHaveTextContent('编号 Markdown');
      fireEvent.click(copyAllBtn);
      expect(onCopyText).toHaveBeenLastCalledWith('1. **粗糙度**\n   > Roughness\n2. **金属度**\n   > Metallic');

      // 4) Cycle back -> 纯译文
      fireEvent.click(formatBtn);
      expect(formatBtn).toHaveTextContent('纯译文');

      // 5) Star All -> calls cmd_add_history for each unique block with isFavorite=true
      const starAllBtn = screen.getByTestId('youdao-star-all-btn');
      expect(starAllBtn).toHaveTextContent('⭐ 全部收藏');
      fireEvent.click(starAllBtn);

      await waitFor(() => {
        expect(addedHistory).toHaveLength(2);
      });
      expect(addedHistory[0]).toMatchObject({ original: 'Roughness', translated: '粗糙度', isFavorite: true });
      expect(addedHistory[1]).toMatchObject({ original: 'Metallic', translated: '金属度', isFavorite: true });
      expect(starAllBtn).toHaveTextContent('已收藏 2 条');
      expect(onStarAllFeedback).toHaveBeenCalledWith(expect.stringContaining('2'));
    });
  });

  // ── 3. SnippingToolbar 字号百分比一键复位 & 选中标注柔光外环 ────────────────
  describe('SnippingToolbar fontScale reset button & annotation ring', () => {
    it('shows live fontScale percentage between zoom buttons, triggers onZoomReset, and renders accent glow on active tool', () => {
      const onZoomReset = vi.fn();
      const { rerender } = render(
        <SnippingToolbar
          activeTool="rect"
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
          fontScale={1.3}
          onZoomIn={vi.fn()}
          onZoomOut={vi.fn()}
          onZoomReset={onZoomReset}
        />,
      );

      const resetBtn = screen.getByTestId('toolbar-fontscale-reset');
      expect(resetBtn).toHaveTextContent('130%');
      fireEvent.click(resetBtn);
      expect(onZoomReset).toHaveBeenCalledTimes(1);

      const rectTool = screen.getByTestId('btn-tool-rect');
      expect(rectTool).toHaveAttribute('aria-pressed', 'true');
      expect(rectTool.textContent).toBe('');
      expect(rectTool.style.boxShadow).toContain('var(--accent-soft)');

      rerender(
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
          fontScale={1.0}
          onZoomIn={vi.fn()}
          onZoomOut={vi.fn()}
          onZoomReset={onZoomReset}
        />,
      );
      expect(screen.getByTestId('toolbar-fontscale-reset')).toHaveTextContent('100%');
    });

    it('resets globalFontScale to 100% inside CaptureOverlay when clicking toolbar-fontscale-reset', async () => {
      createMockIpcHarness();
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
        if (cmd === 'cmd_begin_capture') return { width: 1920, height: 1080, scaleFactor: 1.0 };
        if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
        if (cmd === 'cmd_region_image') return '';
        if (cmd === 'cmd_region_ocr_layout') {
          return {
            blocks: [makeBlock({ original: 'Roughness', translated: '' })],
            selectionX: args?.selection?.x ?? 100,
            selectionY: args?.selection?.y ?? 100,
            selectionW: args?.selection?.width ?? 300,
            selectionH: args?.selection?.height ?? 120,
          } satisfies OverlayResult;
        }
        if (cmd === 'cmd_translate_phrases_styled' || cmd === 'cmd_translate_phrases') {
          return [{ original: 'Roughness', translated: '粗糙度', sourceTier: 'Preset' }];
        }
        return undefined;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      render(<CaptureOverlay isOpen={true} onClose={vi.fn()} />);
      await screen.findByText(/猫步划词/);

      const stage = document.querySelector('.fixed.inset-0') as HTMLElement;
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100, button: 0 });
      fireEvent.mouseMove(stage, { clientX: 400, clientY: 220 });
      fireEvent.mouseUp(stage);

      await screen.findByText('粗糙度');
      const resetBtn = screen.getByTestId('toolbar-fontscale-reset');
      expect(resetBtn).toHaveTextContent('100%');

      fireEvent.click(screen.getByTestId('btn-zoom-in'));
      fireEvent.click(screen.getByTestId('btn-zoom-in'));
      expect(resetBtn).toHaveTextContent('120%');

      fireEvent.click(resetBtn);
      expect(resetBtn).toHaveTextContent('100%');
    });
  });

  // ── 4. PipelineDiagnostics 遥测胶囊升级 ───────────────────────────────────
  describe('PipelineDiagnostics Liquid Glass telemetry pill', () => {
    it('renders green/amber/rose latency dot by total latency and failure status while preserving ms text', () => {
      const okBlock = makeBlock({ sourceTier: 'Google', translationFailed: false });
      const failedBlock = makeBlock({ sourceTier: 'OCR', translationFailed: true });

      const { rerender } = render(
        <PipelineDiagnostics
          data={{ captureMs: 20, ocrLayoutMs: 180, firstPaintMs: 12, translationMs: 140 }}
          blocks={[okBlock]}
          isLight={false}
        />,
      );

      const pill = screen.getByTestId('pipeline-diagnostics-pill');
      expect(pill).toHaveAttribute('data-perf-level', 'fast');
      expect(pill).toHaveTextContent('180 ms / 140 ms');
      expect(screen.getByTestId('pipeline-diagnostics-dot').className).toContain('bg-emerald-400');

      // Medium latency (600ms <= total < 1500ms) -> amber
      rerender(
        <PipelineDiagnostics
          data={{ ocrLayoutMs: 420, translationMs: 450 }}
          blocks={[okBlock]}
          isLight={false}
        />,
      );
      expect(screen.getByTestId('pipeline-diagnostics-pill')).toHaveAttribute('data-perf-level', 'medium');
      expect(screen.getByTestId('pipeline-diagnostics-dot').className).toContain('bg-amber-400');

      // Slow latency (>= 1500ms) -> rose
      rerender(
        <PipelineDiagnostics
          data={{ ocrLayoutMs: 900, translationMs: 800 }}
          blocks={[okBlock]}
          isLight={true}
        />,
      );
      expect(screen.getByTestId('pipeline-diagnostics-pill')).toHaveAttribute('data-perf-level', 'slow');
      expect(screen.getByTestId('pipeline-diagnostics-dot').className).toContain('bg-rose-500');

      // Failure -> rose regardless of low latency, and details still expand cleanly
      rerender(
        <PipelineDiagnostics
          data={{ captureMs: 15, ocrLayoutMs: 120, firstPaintMs: 8, translationMs: 60, failure: 'timeout' }}
          blocks={[failedBlock]}
          isLight={false}
        />,
      );
      expect(screen.getByTestId('pipeline-diagnostics-pill')).toHaveAttribute('data-perf-level', 'slow');
      fireEvent.click(screen.getByTestId('pipeline-diagnostics-pill'));
      const details = screen.getByTestId('pipeline-diagnostics-details');
      expect(details).toHaveTextContent('截图准备：15 ms');
      expect(details).toHaveTextContent('识别＋排版：120 ms');
      expect(details).toHaveTextContent('首轮翻译：60 ms');
    });
  });
});
