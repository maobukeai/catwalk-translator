import React from 'react';
import tauriConf from '../../src-tauri/tauri.conf.json';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

async function readTextRelativeToTest(relPath: string): Promise<string> {
  const fsSpecifier = 'node:fs';
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (path: URL, encoding: string) => string;
  };
  return fsMod.readFileSync(new URL(relPath, import.meta.url), 'utf-8');
}
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import {
  DualPaneTranslator,
  isSupportedDocFile,
} from '../components/MainWindow/DualPaneTranslator';
import { SnippingToolbar } from '../components/Overlay/SnippingToolbar';
import { CommandPaletteModal } from '../components/CommandPaletteModal';
import { SettingsDashboard } from '../components/Settings/SettingsDashboard';
import { HotkeyPanel } from '../components/Settings/panels/HotkeyPanel';
import { LlmProviderConfigCard } from '../components/Settings/panels/LlmProviderConfigCard';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import { useSettingsStore } from '../stores/useSettingsStore';
import * as tauriService from '../services/tauri';
import type { UniversalTranslationResponse } from '../services/types';

function makeFastResponse(text: string, targetLang: string): UniversalTranslationResponse {
  return {
    original: text,
    detectedLang: 'en',
    mainTranslation: `[${targetLang}] ${text}`,
    engines: [
      {
        engineName: 'Google 翻译',
        translated: `[${targetLang}] ${text}`,
        sourceTier: 'Google',
      },
    ],
  };
}

describe('Wave 6 UX Audit Fixes Regression Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    useSettingsStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      hasLoadedSettings: true,
      isLoading: false,
      isDirty: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1. DualPaneTranslator renders single-row compact source/target toolbars without duplicate emoji and preserves 1 textbox invariant', async () => {
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockImplementation(async (req) =>
      makeFastResponse(req.text, req.targetLang)
    );

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Hello world" />);

    // Default render keeps single textbox invariant
    expect(screen.getAllByRole('textbox')).toHaveLength(1);

    // Source bar: no duplicate 📌 emoji on snippets button, accessible name intact
    const snippetsBtn = screen.getByTestId('translator-snippets-btn');
    expect(snippetsBtn).toHaveAttribute('aria-label', '常用短语');
    expect(snippetsBtn.textContent).not.toContain('📌');

    // Target bar: all action testIds mounted on single-row non-wrapping bar
    const bilingualBtn = await screen.findByTestId('bilingual-view-toggle');
    expect(bilingualBtn).toBeInTheDocument();
    expect(screen.getByTestId('back-translate-btn')).toBeInTheDocument();
    expect(screen.getByTestId('ask-ai-button')).toBeInTheDocument();
    expect(screen.getByTestId('pin-translation-button')).toBeInTheDocument();
    expect(screen.getByTestId('export-image-button')).toBeInTheDocument();
    expect(screen.getByTestId('export-text-button')).toBeInTheDocument();
    expect(screen.getByTestId('translator-quick-add-term-btn')).toBeInTheDocument();

    const targetFooter = bilingualBtn.closest('div.border-t') as HTMLElement | null;
    expect(targetFooter?.className).toContain('flex-nowrap');
    expect(targetFooter?.className).toContain('overflow-visible');
  });

  it('2. DualPaneTranslator multilang-matrix defaults to fast skipLlm: true and toggles to skipLlm: false in AI mode', async () => {
    const translateSpy = vi
      .spyOn(tauriService, 'cmdUniversalTranslate')
      .mockImplementation(async (req) => makeFastResponse(req.text, req.targetLang));

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Shader graph" />);

    fireEvent.click(screen.getByTestId('multilang-matrix-toggle'));
    const panel = screen.getByTestId('multilang-matrix-panel');
    const modeToggle = within(panel).getByTestId('multilang-ai-mode-toggle');
    expect(modeToggle).toHaveTextContent('极速');

    const runBtn = within(panel).getByTestId('multilang-run-btn');
    // Wait for initial auto-translation to settle so mockClear isolates matrix calls
    await screen.findByTestId('bilingual-view-toggle');

    translateSpy.mockClear();
    fireEvent.click(runBtn);

    await waitFor(() => {
      expect(translateSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(runBtn).not.toBeDisabled();
    });
    for (const call of translateSpy.mock.calls) {
      expect(call[0].skipLlm).toBe(true);
    }

    // Switch to AI refine mode -> skipLlm: false
    fireEvent.click(modeToggle);
    expect(modeToggle).toHaveTextContent('AI 精译');

    translateSpy.mockClear();
    fireEvent.click(runBtn);

    await waitFor(() => {
      expect(translateSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(runBtn).not.toBeDisabled();
    });
    for (const call of translateSpy.mock.calls) {
      expect(call[0].skipLlm).toBe(false);
    }
  });

  it('3. File drag-drop accepts expanded text/code extensions, rejects .png/.exe, and displays unsupported-drop-notice for binary .pdf drops', async () => {
    // Expanded extensions
    for (const name of ['config.yaml', 'table.tsv', 'subs.ass', 'script.py', 'main.rs', 'notes.markdown']) {
      expect(isSupportedDocFile({ name })).toBe(true);
    }
    // Binary/image rejection invariant preserved
    expect(isSupportedDocFile({ name: 'screenshot.png' })).toBe(false);
    expect(isSupportedDocFile({ name: 'setup.exe' })).toBe(false);

    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockImplementation(async (req) =>
      makeFastResponse(req.text, req.targetLang)
    );

    const { container } = render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    const dropRoot = container.firstElementChild as HTMLElement;

    const pdfFile = new File(['%PDF-1.7'], 'manual.pdf', { type: 'application/pdf' });
    fireEvent.drop(dropRoot, {
      dataTransfer: {
        files: [pdfFile],
        types: ['Files'],
      },
    });

    const notice = await screen.findByTestId('unsupported-drop-notice');
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveTextContent('manual.pdf');
  });

  it('4. SnippingToolbar compacts backdrop switcher to 1-char labels (with full aria-label) and structured copy pill to compact 表 + MD/TSV', () => {
    const onSelectBackdropMode = vi.fn();
    const onCopyStructuredTable = vi.fn();
    const onToggleStructuredTableFormat = vi.fn();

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
        canCopyStructuredTable={true}
        structuredTableFormat="markdown"
        onCopyStructuredTable={onCopyStructuredTable}
        onToggleStructuredTableFormat={onToggleStructuredTableFormat}
      />
    );

    const switcher = screen.getByTestId('overlay-backdrop-switcher');
    const expected = [
      { label: '无痕', short: '痕', value: 'seamless' },
      { label: '毛玻璃', short: '磨', value: 'glass' },
      { label: '高对比', short: '显', value: 'contrast' },
      { label: '描边', short: '边', value: 'stroke' },
    ] as const;

    for (const item of expected) {
      const btn = within(switcher).getByRole('button', { name: item.label });
      expect(btn.textContent?.trim()).toBe(item.short);
      fireEvent.click(btn);
      expect(onSelectBackdropMode).toHaveBeenLastCalledWith(item.value);
    }

    const copyBtn = screen.getByTestId('overlay-structured-copy-btn');
    expect(copyBtn.textContent).not.toContain('📊');
    expect(copyBtn.textContent).toContain('表');
    const fmtBtn = screen.getByTestId('overlay-structured-format-toggle');
    expect(fmtBtn).toHaveTextContent('MD');
  });

  it('5. CommandPaletteModal uses sibling frosted backdrop, Settings/HotkeyPanel/LLM are 760px-safe & streamlined, and tauri.conf.json disables native dragDrop interception', async () => {
    // CommandPaletteModal sibling backdrop & frosted shell
    render(
      <CommandPaletteModal
        isOpen={true}
        onClose={vi.fn()}
        settings={DEFAULT_SETTINGS}
        onNavigateTab={vi.fn()}
        onTriggerCapture={vi.fn()}
        onTriggerHover={vi.fn()}
        onTriggerSpotlight={vi.fn()}
        onTriggerClipboard={vi.fn()}
        onOpenQuickWindow={vi.fn()}
        onOpenCheatSheet={vi.fn()}
      />
    );
    const backdrop = screen.getByTestId('command-palette-backdrop');
    const modal = screen.getByTestId('command-palette-modal');
    expect(backdrop.className).toContain('vision-modal-backdrop');
    expect(modal.className).toContain('vision-modal-shell');
    // Sibling structure: modal must NOT be nested inside backdrop
    expect(backdrop.contains(modal)).toBe(false);
    cleanup();

    // SettingsDashboard full-width root
    const { container: settingsContainer } = render(<SettingsDashboard />);
    expect((settingsContainer.firstElementChild as HTMLElement).className).toContain('w-full');
    cleanup();

    // HotkeyPanel uses 2xl:grid-cols-2 instead of cramped md:grid-cols-2
    const { container: hotkeyContainer } = render(<HotkeyPanel />);
    const gridEl = hotkeyContainer.querySelector('.grid.grid-cols-1');
    expect(gridEl?.className).toContain('2xl:grid-cols-2');
    expect(gridEl?.className).not.toContain('md:grid-cols-2');
    cleanup();

    // LlmProviderConfigCard streamlined header
    render(<LlmProviderConfigCard />);
    expect(screen.queryByText('1 供应商多模型体系')).not.toBeInTheDocument();
    expect(screen.getByText('AI 模型服务')).toBeInTheDocument();
    expect(screen.getByTestId('llm-fleet-summary')).toBeInTheDocument();
    cleanup();

    // 主窗口原生 dragDrop 拦截禁用不变式：若采用懒创建零 WebView2 托盘模式（tauri.conf.json windows=[]），
    // 则校验 lib.rs 中 ensure_main_window 明确调用了 .disable_drag_drop_handler()
    const mainWin = (tauriConf as any).app?.windows?.find((w: any) => w.label === 'main');
    if (mainWin) {
      expect(mainWin.dragDropEnabled).toBe(false);
    } else {
      const libRsRaw = await readTextRelativeToTest('../../src-tauri/src/lib.rs');
      expect(libRsRaw).toContain('ensure_main_window');
      expect(libRsRaw).toContain('.disable_drag_drop_handler()');
    }

    // index.css must not place manual -webkit-backdrop-filter lines (which cause LightningCSS to strip unprefixed backdrop-filter in Chromium/WebView2)
    const indexCssRaw = await readTextRelativeToTest('../index.css');
    expect(indexCssRaw).not.toMatch(/^\s*-webkit-backdrop-filter:/m);
    expect(indexCssRaw).toContain('backdrop-filter: blur(32px)');
  });

  it('6. SettingsDashboard portals toastMessage to document.body so it never occupies left flex column before sidebar', () => {
    useSettingsStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      hasLoadedSettings: true,
      isLoading: false,
      isDirty: false,
      toastMessage: '设置已保存',
      toastKind: 'success',
    });

    const { container } = render(<SettingsDashboard />);
    const sidebar = screen.getByTestId('settings-workspace-sidebar');
    const toast = screen.getByTestId('settings-toast');

    // Toast must NOT be a sibling inside SettingsDashboard's flex container
    expect(sidebar.previousElementSibling).toBeNull();
    expect(container.contains(toast)).toBe(false);
    expect(document.body.contains(toast)).toBe(true);
    expect(toast.className).toContain('fixed');
  });
});
