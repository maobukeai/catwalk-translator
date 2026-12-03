import React from 'react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import {
  CaptureOverlay,
  formatBlocksAsStructuredTable,
  __clearTranslationMemoForTests,
  __resetLastSelectionForTests,
} from '../components/Overlay/CaptureOverlay';
import { GeneralDictCard } from '../components/Settings/panels/GeneralDictCard';
import {
  NetworkSettingsCard,
  validateProxyUrl,
} from '../components/Settings/panels/NetworkSettingsCard';
import { OcrModelGuideModal } from '../components/OcrModelGuideModal';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { useSettingsStore } from '../stores/useSettingsStore';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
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
  original: 'Roughness',
  translated: '粗糙度',
  sourceTier: 'Preset',
  logicalX: 100,
  logicalY: 100,
  logicalW: 110,
  logicalH: 20,
  bgCss: 'rgb(24, 24, 28)',
  fgCss: '#ffffff',
  ...overrides,
});

function installClipboardMock() {
  const writeText = vi.fn((_text: string) => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText,
      readText: vi.fn(() => Promise.resolve('')),
    },
  });
  return writeText;
}

function CrashChild({ message }: { message: string }): React.ReactNode {
  throw new Error(message);
}

describe('Wave 5: Overlay Structured Table Export & Infra Polish', () => {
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
    window.localStorage.clear();
    document.documentElement.dataset.theme = 'dark';
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        captureReleaseAction: 'auto',
        overlayViewMode: 'cover',
        enableLlmProgressiveRefine: false,
      },
      initialSettings: { ...DEFAULT_SETTINGS },
      isDirty: false,
      isLoading: false,
      isSaving: false,
      toastMessage: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).__TAURI_INTERNALS__;
  });

  // ── 1. formatBlocksAsStructuredTable 空间行列聚类导出 ─────────────────────
  describe('formatBlocksAsStructuredTable spatial clustering', () => {
    const unorderedInspectorBlocks: OverlayBlock[] = [
      // Row 2 right
      makeBlock({ original: '0.45', translated: '0.45', logicalX: 260, logicalY: 136, logicalH: 20 }),
      // Row 1 right (slightly shifted Y by +3px, still same row)
      makeBlock({ original: 'Value', translated: '数值 | 范围', logicalX: 255, logicalY: 103, logicalH: 20 }),
      // Row 3 left (single-column trailing row -> padded to 2 cols)
      makeBlock({ original: 'Metallic', translated: '金属度', logicalX: 100, logicalY: 170, logicalH: 20 }),
      // Row 1 left
      makeBlock({ original: 'Property', translated: '属性', logicalX: 100, logicalY: 100, logicalH: 20 }),
      // Row 2 left
      makeBlock({ original: 'Roughness', translated: '粗糙度', logicalX: 102, logicalY: 134, logicalH: 20 }),
    ];

    it('clusters unordered blocks by Y center and sorts left-to-right into a Markdown table', () => {
      const md = formatBlocksAsStructuredTable(unorderedInspectorBlocks, 'markdown');
      expect(md).toBe(
        [
          '| 属性 | 数值 \\| 范围 |',
          '| --- | --- |',
          '| 粗糙度 | 0.45 |',
          '| 金属度 |  |',
        ].join('\n')
      );
    });

    it('exports Excel-ready TSV with tab delimiters and consistent columns', () => {
      const tsv = formatBlocksAsStructuredTable(unorderedInspectorBlocks, 'tsv');
      expect(tsv).toBe(
        [
          '属性\t数值 | 范围',
          '粗糙度\t0.45',
          '金属度\t',
        ].join('\n')
      );
    });

    it('supports original and bilingual textMode and returns empty string for empty blocks', () => {
      expect(formatBlocksAsStructuredTable([], 'markdown')).toBe('');
      const origTsv = formatBlocksAsStructuredTable(
        [
          makeBlock({ original: 'IOR', translated: '折射率', logicalX: 100, logicalY: 100 }),
          makeBlock({ original: '1.45', translated: '1.45', logicalX: 240, logicalY: 100 }),
        ],
        'tsv',
        { textMode: 'original' }
      );
      expect(origTsv).toBe('IOR\t1.45');

      const biMd = formatBlocksAsStructuredTable(
        [
          makeBlock({ original: 'IOR', translated: '折射率', logicalX: 100, logicalY: 100 }),
          makeBlock({ original: '1.45', translated: '1.45', logicalX: 240, logicalY: 100 }),
        ],
        'markdown',
        { textMode: 'bilingual' }
      );
      expect(biMd).toContain('| IOR (折射率) | 1.45 |');
    });
  });

  // ── 2. CaptureOverlay + SnippingToolbar 表格按钮与快捷键 T ────────────────
  describe('CaptureOverlay structured table toolbar button & hotkey T', () => {
    it('shows overlay-structured-copy-btn when >=2 blocks, copies Markdown on click and TSV via hotkey T', async () => {
      const writeText = installClipboardMock();
      createMockIpcHarness();

      const tableBlocks: OverlayBlock[] = [
        makeBlock({ original: 'Param', translated: '', logicalX: 110, logicalY: 120, logicalH: 20 }),
        makeBlock({ original: 'Default', translated: '', logicalX: 280, logicalY: 121, logicalH: 20 }),
        makeBlock({ original: 'Specular', translated: '', logicalX: 110, logicalY: 156, logicalH: 20 }),
        makeBlock({ original: '0.5', translated: '', logicalX: 280, logicalY: 155, logicalH: 20 }),
      ];

      const dict: Record<string, string> = {
        Param: '参数',
        Default: '默认值',
        Specular: '高光',
        '0.5': '0.5',
      };

      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
        if (cmd === 'cmd_begin_capture') return { width: 1920, height: 1080, scaleFactor: 1.0 };
        if (cmd === 'cmd_show_overlay' || cmd === 'cmd_close_overlay') return undefined;
        if (cmd === 'cmd_region_image') return '';
        if (cmd === 'cmd_region_ocr_layout') {
          return {
            blocks: tableBlocks,
            selectionX: args?.selection?.x ?? 100,
            selectionY: args?.selection?.y ?? 100,
            selectionW: args?.selection?.width ?? 360,
            selectionH: args?.selection?.height ?? 200,
          } satisfies OverlayResult;
        }
        if (cmd === 'cmd_translate_phrases_styled' || cmd === 'cmd_translate_phrases') {
          const phrases: string[] = args?.phrases ?? [];
          return phrases.map((p) => ({
            original: p,
            translated: dict[p] || p,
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

      await screen.findByText('高光');

      // Click 📊 复制表格 button -> Markdown
      const copyTableBtn = await screen.findByTestId('overlay-structured-copy-btn');
      expect(copyTableBtn).toBeInTheDocument();
      fireEvent.click(copyTableBtn);

      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(writeText.mock.calls[0][0]).toBe(
        '| 参数 | 默认值 |\n| --- | --- |\n| 高光 | 0.5 |'
      );
      expect(await screen.findByText(/已复制 Markdown 表格到剪贴板/)).toBeInTheDocument();

      // Switch format pill to TSV and press hotkey T
      const formatToggle = screen.getByTestId('overlay-structured-format-toggle');
      expect(formatToggle).toHaveTextContent('MD');
      fireEvent.click(formatToggle);
      expect(formatToggle).toHaveTextContent('TSV');

      fireEvent(window, new KeyboardEvent('keydown', { key: 't', code: 'KeyT', bubbles: true }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
      expect(writeText.mock.calls[1][0]).toBe('参数\t默认值\n高光\t0.5');
      expect(await screen.findByText(/已复制 Excel TSV 表格到剪贴板/)).toBeInTheDocument();
    });
  });

  // ── 3. GeneralDictCard 离线秒查测试沙盒与视觉升级 ───────────────────────
  describe('GeneralDictCard offline quick-lookup sandbox', () => {
    it('toggles sandbox, queries word via cmdQueryText and displays translation, ms latency and source tier', async () => {
      vi.spyOn(tauriService, 'cmdGeneralDictStatus').mockResolvedValue({
        installed: true,
        entries: 75000,
        installedAt: '2026-12-04 06:00',
      });
      const querySpy = vi.spyOn(tauriService, 'cmdQueryText').mockResolvedValue({
        original: 'albedo',
        wordDetail: null,
        results: [
          {
            engineName: '通用离线词典',
            translated: 'n. 反照率；基础反射色',
            sourceTier: 'Offline Dict',
          },
        ],
      });

      render(<GeneralDictCard />);
      expect(screen.getByTestId('general-dict-card')).toBeInTheDocument();
      expect(await screen.findByText(/75,000 词条/)).toBeInTheDocument();

      // Expand sandbox
      expect(screen.queryByTestId('general-dict-test-input')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('general-dict-test-toggle'));
      const input = screen.getByTestId('general-dict-test-input') as HTMLInputElement;
      expect(input).toBeInTheDocument();

      fireEvent.change(input, { target: { value: 'albedo' } });
      fireEvent.click(screen.getByTestId('general-dict-test-submit'));

      await waitFor(() => expect(querySpy).toHaveBeenCalledWith('albedo', 'general', null, { skipLlm: true }));
      const resultBox = await screen.findByTestId('general-dict-test-result');
      expect(resultBox).toHaveTextContent('反照率');
      expect(screen.getByTestId('general-dict-test-tier')).toHaveTextContent('Offline Dict');
      expect(screen.getByTestId('general-dict-test-latency').textContent).toMatch(/\d+\s*ms/);
    });
  });

  // ── 4. NetworkSettingsCard 代理地址校验 + 扩容预设 + 白名单域名预览 ───────
  describe('NetworkSettingsCard proxy validation, new presets and bypass domains preview', () => {
    it('validateProxyUrl validates http/https/socks5 host:port and rejects malformed inputs', () => {
      expect(validateProxyUrl('').level).toBe('empty');
      expect(validateProxyUrl('http://127.0.0.1:7897').valid).toBe(true);
      expect(validateProxyUrl('https://proxy.example.com:8443').valid).toBe(true);
      expect(validateProxyUrl('socks5://127.0.0.1:2080').valid).toBe(true);
      expect(validateProxyUrl('ftp://127.0.0.1:7890').valid).toBe(false);
      expect(validateProxyUrl('http://127.0.0.1:99999').valid).toBe(false);
      expect(validateProxyUrl('127.0.0.1:7890').valid).toBe(false);
    });

    it('renders Clash Verge & NekoBox presets, live proxy-url-status-badge and collapsible bypass domains preview', () => {
      render(<NetworkSettingsCard />);
      const card = screen.getByTestId('network-settings-card');
      expect(card.innerHTML).not.toContain('bg-zinc-950/60');

      // Switch to manual mode
      fireEvent.change(screen.getByTitle('代理模式'), { target: { value: 'manual' } });

      // Click Clash Verge (7897) preset
      fireEvent.click(screen.getByRole('button', { name: 'Clash Verge (7897)' }));
      expect(useSettingsStore.getState().settings.proxyUrl).toBe('http://127.0.0.1:7897');
      const badge = screen.getByTestId('proxy-url-status-badge');
      expect(badge).toHaveAttribute('data-valid', 'true');
      expect(badge).toHaveTextContent('HTTP 127.0.0.1:7897');

      // Click NekoBox (2080) preset
      fireEvent.click(screen.getByRole('button', { name: 'NekoBox (2080)' }));
      expect(useSettingsStore.getState().settings.proxyUrl).toBe('socks5://127.0.0.1:2080');
      expect(badge).toHaveAttribute('data-valid', 'true');
      expect(badge).toHaveTextContent('SOCKS5 127.0.0.1:2080');

      // Enter invalid proxy URL
      fireEvent.change(screen.getByTestId('proxy-url-input'), { target: { value: 'invalid-proxy' } });
      expect(badge).toHaveAttribute('data-valid', 'false');
      expect(badge).toHaveTextContent(/格式无效/);

      // Toggle domestic bypass domains preview
      expect(screen.queryByTestId('bypass-domains-preview-list')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('bypass-domains-preview-btn'));
      const domainList = screen.getByTestId('bypass-domains-preview-list');
      expect(domainList).toBeInTheDocument();
      expect(domainList).toHaveTextContent('api.deepseek.com');
      expect(domainList).toHaveTextContent('.baidu.com');
      expect(domainList).toHaveTextContent('.youdao.com');
    });
  });

  // ── 5. OcrModelGuideModal 弹窗内一键直装 PP-OCRv6 ─────────────────────────
  describe('OcrModelGuideModal inline PP-OCRv6 download', () => {
    it('downloads ppocrv6-det/rec/cls sequentially and switches OCR version to v6', async () => {
      createMockIpcHarness();
      const downloadedIds: string[] = [];
      let switchedVersion: string | null = null;

      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string, args?: any): Promise<any> => {
        if (cmd === 'cmd_offline_models_status') return [];
        if (cmd === 'cmd_download_offline_model') {
          downloadedIds.push(args?.id);
          return true;
        }
        if (cmd === 'cmd_switch_ocr_version') {
          switchedVersion = args?.version;
          return true;
        }
        return null;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      render(<OcrModelGuideModal onGoDownload={vi.fn()} />);
      const inlineBtn = await screen.findByTestId('ocr-guide-inline-download');
      expect(inlineBtn).toHaveTextContent('在此直接下载 PP-OCRv6');

      fireEvent.click(inlineBtn);

      const doneBanner = await screen.findByTestId('ocr-guide-inline-done');
      expect(doneBanner).toHaveTextContent('PP-OCRv6 Small');
      expect(downloadedIds).toEqual(['ppocrv6-det', 'ppocrv6-rec', 'ppocrv6-cls']);
      expect(switchedVersion).toBe('v6');
    });

    it('shows inline error alert without window.alert when inline download fails', async () => {
      createMockIpcHarness();
      const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
      (getActiveHarness()!.invokeMock as any).mockImplementation(async (cmd: string): Promise<any> => {
        if (cmd === 'cmd_offline_models_status') return [];
        if (cmd === 'cmd_download_offline_model') throw new Error('Connection reset by peer');
        return null;
      });
      (window as any).__TAURI_INTERNALS__ = {};

      render(<OcrModelGuideModal onGoDownload={vi.fn()} />);
      fireEvent.click(await screen.findByTestId('ocr-guide-inline-download'));

      const errBox = await screen.findByTestId('ocr-guide-inline-error');
      expect(errBox).toHaveTextContent('Connection reset by peer');
      expect(alertSpy).not.toHaveBeenCalled();
    });
  });

  // ── 6. ErrorBoundary Liquid Glass 崩溃恢复卡 ────────────────────────────────
  describe('ErrorBoundary Liquid Glass recovery card', () => {
    it('renders accent Liquid Glass recovery card with copy and reload actions', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const writeText = installClipboardMock();

      document.documentElement.dataset.theme = 'dark';
      render(
        <ErrorBoundary>
          <CrashChild message="Wave 5 render panic" />
        </ErrorBoundary>
      );

      const fallback = screen.getByTestId('error-boundary-fallback');
      expect(fallback).toHaveAttribute('data-theme-mode', 'dark');
      expect(fallback).toHaveTextContent('异常隔离保护已生效');
      expect(fallback).toHaveTextContent('Wave 5 render panic');

      const reloadBtn = screen.getByTestId('error-boundary-reload-btn');
      expect(reloadBtn.className).toContain('bg-[var(--accent)]');

      fireEvent.click(screen.getByTestId('error-boundary-copy-btn'));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(writeText.mock.calls[0][0]).toContain('Wave 5 render panic');
      expect(await screen.findByText('已复制错误详情')).toBeInTheDocument();

      consoleErrorSpy.mockRestore();
    });
  });
});
