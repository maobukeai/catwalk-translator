import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import {
  DualPaneTranslator,
  parseImportedDocumentContent,
  isSupportedDocFile,
  buildBilingualMarkdown,
  MAX_IMPORTED_DOC_CHARS,
} from '../components/MainWindow/DualPaneTranslator';
import { AiChatPanel } from '../components/MainWindow/AiChatPanel';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import type { UniversalTranslationResponse } from '../services/types';

const MOCK_TRANSLATION_RESPONSE: UniversalTranslationResponse = {
  original: 'Hello, world!',
  mainTranslation: '你好，世界！',
  detectedLang: 'en',
  engines: [
    {
      engineName: 'Google 翻译',
      translated: '你好，世界！',
      sourceTier: 'Google',
    },
  ],
};

function makeTextFile(name: string, content: string, type = 'text/plain'): File {
  const file = new File([content], name, { type });
  Object.defineProperty(file, 'text', {
    value: () => Promise.resolve(content),
  });
  return file;
}

describe('Translator Pro Upgrade Suite', () => {
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: writeTextMock,
        readText: vi.fn().mockResolvedValue(''),
      },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('Pure Document & Subtitle Parser + Markdown Builder', () => {
    it('strips SRT numeric index lines and timeline lines while keeping clean dialogue', () => {
      const srt = [
        '1',
        '00:00:01,000 --> 00:00:03,500',
        'Hello, welcome to Catwalk Translate.',
        '',
        '2',
        '00:00:04,200 --> 00:00:07,000',
        'Second subtitle line.',
        'Continued dialogue.',
      ].join('\r\n');

      const parsed = parseImportedDocumentContent('demo.srt', srt);
      expect(parsed.isSubtitle).toBe(true);
      expect(parsed.truncated).toBe(false);
      expect(parsed.text).toBe(
        'Hello, welcome to Catwalk Translate.\n\nSecond subtitle line.\nContinued dialogue.'
      );
    });

    it('strips WEBVTT header, metadata, indices, and cue timestamps with settings', () => {
      const vtt = [
        '\uFEFFWEBVTT',
        'Kind: captions',
        'Language: en',
        '',
        '1',
        '00:01.000 --> 00:04.250 align:start position:0%',
        'First VTT line',
        '',
        '2',
        '00:00:05.000 --> 00:00:08.500',
        'Second VTT line',
      ].join('\n');

      const parsed = parseImportedDocumentContent('lecture.vtt', vtt);
      expect(parsed.isSubtitle).toBe(true);
      expect(parsed.truncated).toBe(false);
      expect(parsed.text).toBe('First VTT line\n\nSecond VTT line');
    });

    it('safely truncates documents exceeding MAX_IMPORTED_DOC_CHARS', () => {
      const longText = 'A'.repeat(MAX_IMPORTED_DOC_CHARS + 500);
      const parsed = parseImportedDocumentContent('long.txt', longText);
      expect(parsed.truncated).toBe(true);
      expect(parsed.originalLength).toBe(MAX_IMPORTED_DOC_CHARS + 500);
      expect(parsed.text.length).toBe(MAX_IMPORTED_DOC_CHARS);
    });

    it('recognizes supported document extensions and rejects unsupported files', () => {
      expect(isSupportedDocFile({ name: 'notes.txt' })).toBe(true);
      expect(isSupportedDocFile({ name: 'README.MD' })).toBe(true);
      expect(isSupportedDocFile({ name: 'movie.srt' })).toBe(true);
      expect(isSupportedDocFile({ name: 'video.vtt' })).toBe(true);
      expect(isSupportedDocFile({ name: 'terms.csv' })).toBe(true);
      expect(isSupportedDocFile({ name: 'locale.json' })).toBe(true);
      expect(isSupportedDocFile({ name: 'screenshot.png' })).toBe(false);
      expect(isSupportedDocFile({ name: 'setup.exe' })).toBe(false);
    });

    it('builds structured bilingual markdown with language metadata', () => {
      const md = buildBilingualMarkdown({
        sourceText: 'Hello world',
        translationText: '你好，世界',
        sourceLangLabel: '英语 (English)',
        targetLangLabel: '简体中文 (Chinese)',
        timestamp: new Date('2026-06-01T10:20:30.000Z'),
      });
      expect(md).toContain('# 猫步翻译 · 双语对照');
      expect(md).toContain('英语 (English)');
      expect(md).toContain('简体中文 (Chinese)');
      expect(md).toContain('Hello world');
      expect(md).toContain('你好，世界');
    });
  });

  describe('DualPaneTranslator Document Import, Drag-Drop, Bilingual Export & AI Follow-up', () => {
    it('imports SRT via doc button, shows removable badge, and keeps image placeholder substring', async () => {
      vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      const { container } = render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);

      const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;
      expect(textarea.placeholder).toContain('直接拖入图片、按 Ctrl+V 粘贴图片翻译');

      const docBtn = screen.getByTestId('import-doc-button');
      expect(docBtn).toBeInTheDocument();

      const docInput = container.querySelector('input[type="file"][accept*=".srt"]') as HTMLInputElement;
      expect(docInput).toBeTruthy();

      const srtContent = '1\n00:00:01,000 --> 00:00:02,000\nHello world!\n';
      const srtFile = makeTextFile('clip.srt', srtContent);

      await act(async () => {
        fireEvent.change(docInput, { target: { files: [srtFile] } });
      });

      await waitFor(() => {
        expect(textarea.value).toBe('Hello world!');
      });

      const badge = screen.getByTestId('imported-doc-badge');
      expect(badge).toHaveTextContent('📄 clip.srt');
      expect(badge).toHaveTextContent('已清洗字幕时间轴');

      // One-click clear removes badge and clears source text
      const clearBtn = screen.getByLabelText('清除已导入文档');
      fireEvent.click(clearBtn);
      expect(screen.queryByTestId('imported-doc-badge')).not.toBeInTheDocument();
      expect(textarea.value).toBe('');
    });

    it('shows truncation notice when importing over-limit document via drag-and-drop without invoking image OCR', async () => {
      const imageSpy = vi.spyOn(tauriService, 'cmdImageOcrTranslate');
      vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      const { container } = render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
      const root = container.firstElementChild as HTMLElement;

      const longContent = 'B'.repeat(MAX_IMPORTED_DOC_CHARS + 123);
      const txtFile = makeTextFile('huge.txt', longContent);

      await act(async () => {
        fireEvent.drop(root, {
          dataTransfer: {
            files: [txtFile],
            types: ['Files'],
          },
        });
      });

      await waitFor(() => {
        const badge = screen.getByTestId('imported-doc-badge');
        expect(badge).toHaveTextContent('📄 huge.txt');
        expect(badge).toHaveTextContent('超长已安全截断');
      });

      const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;
      expect(textarea.value.length).toBe(MAX_IMPORTED_DOC_CHARS);
      expect(imageSpy).not.toHaveBeenCalled();
    });

    it('exports bilingual markdown via Blob download and falls back to clipboard when Blob URL is unavailable', async () => {
      vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Hello, world!" />);

      const exportBtn = await screen.findByTestId('export-text-button');

      // Case 1: Blob URL available -> triggers <a download="catwalk_translation_*.md">
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      const createUrlMock = vi.fn().mockReturnValue('blob:mock-catwalk');
      const revokeUrlMock = vi.fn();
      URL.createObjectURL = createUrlMock;
      URL.revokeObjectURL = revokeUrlMock;
      const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      try {
        fireEvent.click(exportBtn);
        expect(createUrlMock).toHaveBeenCalledTimes(1);
        expect(anchorClickSpy).toHaveBeenCalledTimes(1);
        expect(revokeUrlMock).toHaveBeenCalledWith('blob:mock-catwalk');
        expect(exportBtn).toHaveTextContent('已导出');

        // Case 2: No createObjectURL -> falls back to clipboard
        URL.createObjectURL = undefined as unknown as typeof URL.createObjectURL;
        fireEvent.click(exportBtn);
        expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining('Hello, world!'));
        expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining('你好，世界！'));
      } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
      }
    });

    it('dispatches catwalk:ask-ai with source and translation when clicking AI follow-up button', async () => {
      vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      const askAiListener = vi.fn();
      window.addEventListener('catwalk:ask-ai', askAiListener);

      try {
        render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Hello, world!" />);
        const askAiBtn = await screen.findByTestId('ask-ai-button');
        fireEvent.click(askAiBtn);

        expect(askAiListener).toHaveBeenCalledTimes(1);
        const event = askAiListener.mock.calls[0][0] as CustomEvent<{
          source: string;
          translation: string;
        }>;
        expect(event.detail).toEqual({
          source: 'Hello, world!',
          translation: '你好，世界！',
        });
      } finally {
        window.removeEventListener('catwalk:ask-ai', askAiListener);
      }
    });
  });

  describe('DualPaneTranslator External Event & Desktop Shortcuts', () => {
    it('fills sourceText and translates on catwalk:open-in-translator event', async () => {
      const translateSpy = vi
        .spyOn(tauriService, 'cmdUniversalTranslate')
        .mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);

      act(() => {
        window.dispatchEvent(
          new CustomEvent('catwalk:open-in-translator', {
            detail: { text: 'External snippet' },
          })
        );
      });

      const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;
      expect(textarea.value).toBe('External snippet');

      await waitFor(() => {
        expect(translateSpy).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'External snippet' })
        );
      });
    });

    it('Ctrl+Enter immediately forces retranslation skipping debounce', async () => {
      vi.useFakeTimers();
      const translateSpy = vi
        .spyOn(tauriService, 'cmdUniversalTranslate')
        .mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
      const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: 'Immediate test' } });
      // Before debounce expires (350ms), translate has not been called yet
      expect(translateSpy).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
        await Promise.resolve();
      });

      expect(translateSpy).toHaveBeenCalledTimes(1);
      expect(translateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Immediate test' })
      );
    });

    it('Ctrl+Shift+C copies translation only when no partial text is selected', async () => {
      vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Hello, world!" />);
      await screen.findByTestId('ask-ai-button');

      // When user selects partial text in textarea, Ctrl+Shift+C should NOT hijack copy
      const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;
      textarea.focus();
      textarea.setSelectionRange(0, 5);
      fireEvent.keyDown(window, { key: 'C', ctrlKey: true, shiftKey: true });
      expect(writeTextMock).not.toHaveBeenCalled();

      // Collapse selection -> Ctrl+Shift+C copies current translation and shows feedback
      textarea.setSelectionRange(0, 0);
      fireEvent.keyDown(window, { key: 'C', ctrlKey: true, shiftKey: true });
      expect(writeTextMock).toHaveBeenCalledWith('你好，世界！');
      expect(screen.getByText('已复制')).toBeInTheDocument();
    });

    it('Ctrl+Shift+S swaps languages only when sourceLang is not auto and carries translation over', async () => {
      vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(MOCK_TRANSLATION_RESPONSE);
      vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

      render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Hello, world!" />);
      await screen.findByTestId('ask-ai-button');

      const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;

      // Initially sourceLang is "auto" -> Ctrl+Shift+S should not swap
      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
      expect(textarea.value).toBe('Hello, world!');

      // Switch sourceLang explicitly from auto -> en via source language dropdown
      const sourceLangBtn = screen.getByTitle('源语言');
      fireEvent.click(sourceLangBtn);
      const englishOptions = await screen.findAllByRole('button', { name: /英语/ });
      fireEvent.click(englishOptions[0]);

      // Wait for translation with explicit en -> zh-CN
      await screen.findByTestId('ask-ai-button');
      expect(screen.getByTitle('源语言')).toHaveTextContent('英语');
      expect(screen.getByTitle('目标语言')).toHaveTextContent('简体中文');

      // Now press Ctrl+Shift+S -> swaps en <-> zh-CN and moves translation to sourceText
      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
      await waitFor(() => {
        expect(textarea.value).toBe('你好，世界！');
        expect(screen.getByTitle('源语言')).toHaveTextContent('简体中文');
        expect(screen.getByTitle('目标语言')).toHaveTextContent('英语');
      });
    });
  });

  describe('AiChatPanel Follow-up Context Consumption & Ctrl+L Shortcut', () => {
    it('consumes sessionStorage pending context on mount, renders dismissible banner, prefills prompt, and focuses textarea', async () => {
      sessionStorage.setItem(
        'catwalk_pending_ai_context',
        JSON.stringify({
          source: 'Subsurface Scattering',
          translation: '次表面散射',
        })
      );

      render(<AiChatPanel />);

      // sessionStorage key must be immediately consumed and removed
      expect(sessionStorage.getItem('catwalk_pending_ai_context')).toBeNull();

      const banner = await screen.findByTestId('ai-chat-context-banner');
      expect(banner).toHaveTextContent('来自翻译器的追问上下文');
      expect(banner).toHaveTextContent('Subsurface Scattering');
      expect(banner).toHaveTextContent('次表面散射');

      const textarea = screen.getByPlaceholderText(/输入翻译需求/) as HTMLTextAreaElement;
      expect(textarea.value).toContain('Subsurface Scattering');
      expect(textarea.value).toContain('次表面散射');
      expect(document.activeElement).toBe(textarea);

      // Dismiss banner
      fireEvent.click(screen.getByLabelText('关闭追问上下文'));
      expect(screen.queryByTestId('ai-chat-context-banner')).not.toBeInTheDocument();
    });

    it('reacts to catwalk:ai-context-ready while mounted without overwriting existing user draft', async () => {
      render(<AiChatPanel />);

      const textarea = screen.getByPlaceholderText(/输入翻译需求/) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: '我已写好的自定义追问' } });

      act(() => {
        sessionStorage.setItem(
          'catwalk_pending_ai_context',
          JSON.stringify({
            source: 'Ambient Occlusion',
            translation: '环境光遮蔽',
          })
        );
        window.dispatchEvent(new CustomEvent('catwalk:ai-context-ready'));
      });

      expect(sessionStorage.getItem('catwalk_pending_ai_context')).toBeNull();
      const banner = await screen.findByTestId('ai-chat-context-banner');
      expect(banner).toHaveTextContent('Ambient Occlusion');
      expect(banner).toHaveTextContent('环境光遮蔽');
      // Non-empty draft is preserved
      expect(textarea.value).toBe('我已写好的自定义追问');
      expect(document.activeElement).toBe(textarea);
    });

    it('focuses composer textarea on Ctrl+L', () => {
      render(<AiChatPanel />);
      const textarea = screen.getByPlaceholderText(/输入翻译需求/) as HTMLTextAreaElement;
      textarea.blur();
      expect(document.activeElement).not.toBe(textarea);

      fireEvent.keyDown(window, { key: 'l', ctrlKey: true });
      expect(document.activeElement).toBe(textarea);
    });
  });
});
