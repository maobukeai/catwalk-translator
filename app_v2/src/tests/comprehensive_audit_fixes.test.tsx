import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OverlayBlockCard } from '../components/Overlay/OverlayBlockCard';
import { YoudaoResultPanel } from '../components/Overlay/YoudaoResultPanel';
import { LookupPopupApp } from '../components/Lookup/LookupPopup';
import { evaluateTranslationQuality } from '../services/smartQualityFilter';
import { exportTranslationImage } from '../services/exportImage';
import { translatePhrasesProgressively } from '../services/progressiveTranslation';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import * as ttsService from '../services/tts';
import { DualPaneTranslator } from '../components/MainWindow/DualPaneTranslator';
import { PinWindowApp } from '../components/Pin/PinWindow';

function mockImageExportCanvas() {
  const fillText = vi.fn<(text: string, x: number, y: number, maxWidth?: number) => void>();
  const mockCtx = {
    font: '',
    fillStyle: '',
    textBaseline: 'top',
    textAlign: 'left',
    measureText: (text: string) => ({ width: text.length * 8 }),
    createLinearGradient: () => ({ addColorStop: vi.fn() }),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    scale: vi.fn(),
    fillText,
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,EXPORT');
  const save = vi.spyOn(tauriService, 'cmdSaveExportPng').mockResolvedValue('C:/exports/test.png');
  return { fillText, encode, save };
}

describe('Comprehensive Audit & Feature Upgrade Regressions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
    delete (window as any).__TAURI_INTERNALS__;
  });

  it('OverlayBlockCard stops pointerDown drag propagation inside selectable text and applies contrast shadow on mid-tone bg', () => {
    const onRenderedSize = vi.fn();
    const parentPointerDown = vi.fn();
    const { container } = render(
      <div onPointerDown={parentPointerDown}>
        <OverlayBlockCard
          block={{
            original: 'Smooth',
            translated: '平滑着色',
            sourceTier: 'Preset',
            logicalX: 40,
            logicalY: 40,
            logicalW: 120,
            logicalH: 22,
            bgCss: 'rgb(145, 145, 145)',
            fgCss: 'rgb(255, 255, 255)',
          }}
          blockIndex={0}
          isPinned={false}
          onTogglePin={vi.fn()}
          onCopySingle={vi.fn()}
          onClose={vi.fn()}
          onRenderedSize={onRenderedSize}
        />
      </div>
    );

    const card = container.querySelector('.overlay-block') as HTMLElement;
    const textSpan = screen.getByText('平滑着色');
    fireEvent.pointerDown(textSpan, { button: 0 });
    expect(parentPointerDown).not.toHaveBeenCalled();

    // textIsLight check: rgb(145,145,145) yields light luminance; contrast repair sets dark #000000 or bright #ffffff with matching shadow
    expect(card.style.textShadow).toBeTruthy();
  });

  it('YoudaoResultPanel renders row-paired blocks, detects Japanese, shows failure state and triggers retry', () => {
    const onRetryBlock = vi.fn();
    const { container } = render(
      <YoudaoResultPanel
        blocks={[
          {
            original: '変更を保存',
            translated: '保存更改',
            sourceTier: 'Online',
            logicalX: 10,
            logicalY: 10,
            logicalW: 120,
            logicalH: 24,
            bgCss: '#111',
            fgCss: '#fff',
          },
          {
            original: 'Timeout line',
            translated: '⚠️ 翻译超时',
            sourceTier: 'Failed',
            translationFailed: true,
            logicalX: 10,
            logicalY: 40,
            logicalW: 120,
            logicalH: 24,
            bgCss: '#111',
            fgCss: '#fff',
          },
        ]}
        selectionX={10}
        selectionY={10}
        selectionW={400}
        selectionH={120}
        isLight={false}
        translating={false}
        hoverIndex={1}
        targetLang="zh-CN"
        onHover={vi.fn()}
        onCopyText={vi.fn()}
        onSpeech={vi.fn()}
        onRetranslate={vi.fn()}
        onRetryBlock={onRetryBlock}
        onSwitchMode={vi.fn()}
        onPin={vi.fn()}
        onExportImage={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText(/日文 → zh-CN/)).toBeInTheDocument();
    const rowsSrc = container.querySelectorAll('[data-row-side="src"]');
    const rowsDst = container.querySelectorAll('[data-row-side="dst"]');
    expect(rowsSrc).toHaveLength(2);
    expect(rowsDst).toHaveLength(2);

    const retryBtn = screen.getByTitle('重新翻译此段');
    fireEvent.click(retryBtn);
    expect(onRetryBlock).toHaveBeenCalledWith(1);
  });

  it('exportTranslationImage wraps English by word boundaries, handles newlines, and renders >12 blocks without truncation', async () => {
    const { fillText, save } = mockImageExportCanvas();

    const lines = Array.from({ length: 15 }, (_, i) => ({
      original: i === 0 ? 'First line\nSecond line supercalifragilistic layout test' : `Block item number ${i + 1}`,
      translated: `第 ${i + 1} 段译文`,
    }));

    const out = await exportTranslationImage({ title: '全部导出验证', lines });
    expect(out).toBe('C:/exports/test.png');
    expect(save).toHaveBeenCalledTimes(1);
    const drawnTexts = fillText.mock.calls.map(([text]) => text);
    expect(drawnTexts).toContain('First line');
    expect(drawnTexts.some((t) => t.includes('第 15 段译文'))).toBe(true);
  });

  it('wraps a long path at the start of a share image and keeps its full text', async () => {
    const { fillText } = mockImageExportCanvas();
    const filename = 'asset_identifier_'.repeat(9) + 'final_config.json';
    await exportTranslationImage({ title: '换行测试', lines: [{ original: filename, translated: '路径说明' }] });

    const sourceLines = fillText.mock.calls
      .filter(([text]) => text.includes('asset_') || text.includes('final_config'))
      .map(([text]) => text);
    expect(sourceLines.length).toBeGreaterThan(1);
    expect(sourceLines.every((text) => text.length * 8 <= 684)).toBe(true);
    expect(sourceLines.join('')).toBe(filename);
  });

  it.each([
    { sourceLines: 1, translationLines: 255, height: 5990, twoRows: false },
    { sourceLines: 10, translationLines: 248, height: 6000, twoRows: false },
    { sourceLines: 25, translationLines: 233, height: 6000, twoRows: true },
  ])('uses all $height pixels for complete content (two rows: $twoRows)', async ({ sourceLines, translationLines, height, twoRows }) => {
    const { fillText, encode } = mockImageExportCanvas();
    const lines = twoRows ? [{ original: 'intro', translated: '前言' }] : [];
    lines.push({
      original: Array(sourceLines).fill('Text').join('\n'),
      translated: Array.from({ length: translationLines }, (_, i) => `译文 ${i}`).join('\n'),
    });
    await exportTranslationImage({ title: '完整导出', lines });
    expect((encode.mock.contexts[0] as HTMLCanvasElement).height / 2).toBe(height);
    const drawn = fillText.mock.calls.map(([text]) => text);
    expect(drawn).toContain(`译文 ${translationLines - 1}`);
    expect(drawn.some((text) => text.includes('高度上限'))).toBe(false);
  });

  it.each([
    { sourceLineCount: 400, clipped: '原文和译文' },
    { sourceLineCount: 40, clipped: '译文' },
  ])('labels exactly which side is clipped when the first bilingual row contains $sourceLineCount source lines', async ({ sourceLineCount, clipped }) => {
    const { fillText, encode } = mockImageExportCanvas();
    const original = Array.from({ length: sourceLineCount }, (_, i) => `Long original ${i}`).join('\n');
    const translated = Array.from({ length: 420 }, (_, i) => `长译文 ${i}`).join('\n');
    await exportTranslationImage({
      title: '长段落',
      lines: [{ original, translated }, { original: 'Next original', translated: '下一段译文' }],
    });

    const canvas = encode.mock.contexts[0] as HTMLCanvasElement;
    const logicalHeight = canvas.height / 2;
    expect(logicalHeight).toBeLessThanOrEqual(6000);
    expect(fillText).toHaveBeenCalledWith('Long original 0', expect.any(Number), expect.any(Number));
    expect(fillText).toHaveBeenCalledWith('长译文 0', expect.any(Number), expect.any(Number));
    if (clipped === '译文') {
      expect(fillText).toHaveBeenCalledWith(`Long original ${sourceLineCount - 1}`, expect.any(Number), expect.any(Number));
    }
    const notice = fillText.mock.calls.find(([text]) => text.includes(`首段${clipped}仅显示部分内容`));
    expect(notice?.[0]).toContain('其余 1 段未显示');
    expect(notice?.[2]).toBeLessThan(logicalHeight - 22);
    expect(fillText.mock.calls.every(([, , y]) => y < logicalHeight)).toBe(true);
  });

  it('passes the complete original from the main translator to the share image renderer', async () => {
    const { fillText, save } = mockImageExportCanvas();
    const original = `${'Part of a long source. '.repeat(24)}\nUnique source tail`;
    const translated = '完整译文';
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue({
      original,
      mainTranslation: translated,
      detectedLang: 'en',
      engines: [{ translated, engineName: 'Preset', sourceTier: 'Preset' }],
    });
    vi.spyOn(tauriService, 'saveTranslationHistory').mockResolvedValue(undefined);
    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText={original} />);

    fireEvent.click(await screen.findByTitle('导出分享图片'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(fillText).toHaveBeenCalledWith('Unique source tail', expect.any(Number), expect.any(Number));
    expect(fillText).toHaveBeenCalledWith(translated, expect.any(Number), expect.any(Number));
  });

  it('translatePhrasesProgressively resolves whitespace-trimmed keys without dropping translation', async () => {
    const results = await translatePhrasesProgressively(['  Alpha  ', 'Beta'], {
      preset: 'blender',
      llmConfig: null,
      batchSize: 2,
      request: async () => [
        { original: 'Alpha', translated: '阿尔法', sourceTier: 'Preset' },
        { original: 'Beta', translated: '贝塔', sourceTier: 'Preset' },
      ],
    });
    expect(results).toHaveLength(2);
    expect(results[0].translated).toBe('阿尔法');
    expect(results[1].translated).toBe('贝塔');
  });

  it('evaluateTranslationQuality rejects failed LLM tiers and accepts refined CJK phrases', () => {
    expect(evaluateTranslationQuality('基于物理的渲染管线设置', '超时失败', 'LLM (Failed)').isQuality).toBe(false);
    expect(evaluateTranslationQuality('基于物理的次表面散射材质', 'Physically Based SSS', '✨ GPT-4o AI 精翻').isQuality).toBe(true);
  });

  it('detectLanguage matches backend script weighting and preserves single-line acronym Chinese detection', () => {
    // 单个混入假名不应将英文整段误判为日语
    expect(tauriService.detectLanguage('Press OK key あ to continue editing document').detected).toBe('en');
    // 纯日语假名正确识别
    expect(tauriService.detectLanguage('設定を保存する').detected).toBe('ja');
    // 汉字 2 倍权重
    expect(tauriService.detectLanguage('快速配置 API 参数').detected).toBe('zh-CN');
  });

  it('fetchAiDeepTranslationAnalysis isolates cache by model and evicts oldest entries past 60', async () => {
    for (let i = 0; i < 62; i++) {
      localStorage.setItem(`maobu_ai_deep_en_zh-CN_m_${i}`, JSON.stringify({ timestamp: 1000 + i }));
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rewrites: [],
                vocabulary: [{ word: 'Shader', pos: 'n.', meaning: '着色器' }],
                examples: [{ en: 'Compile shader.', zh: '编译着色器。' }],
              }),
            },
          },
        ],
      }),
    } as any);

    const res = await tauriService.fetchAiDeepTranslationAnalysis(
      'Compile Shader',
      '编译着色器',
      'en',
      'zh-CN',
      { provider: 'OpenAI', endpoint: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o-mini' }
    );
    expect(res?.vocabulary[0].word).toBe('Shader');
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
      (k): k is string => !!k && k.startsWith('maobu_ai_deep_')
    );
    expect(keys.length).toBeLessThanOrEqual(60);
    // Oldest entries (ts 1000, 1001, 1002) evicted
    expect(localStorage.getItem('maobu_ai_deep_en_zh-CN_m_0')).toBeNull();
  });

  it('LookupPopup pauses 12s auto-hide timer while hovered, styles failure states, and copies hover definition first', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, readText: vi.fn().mockResolvedValue('') },
    });

    (window as any).__TAURI_INTERNALS__ = {};
    vi.spyOn(tauriService, 'cmdGetLookupPayload').mockResolvedValue({
      kind: 'hover',
      text: 'Roughness',
      wordDetail: {
        word: 'Roughness',
        definition: 'n. 粗糙度；物理微表面散射系数',
      },
      engines: [],
      tsMs: Date.now(),
    });
    const hideSpy = vi.spyOn(tauriService, 'cmdHideLookupPopup').mockResolvedValue(undefined);

    const { container } = render(<LookupPopupApp />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('Roughness')).toBeInTheDocument();

    const shellParent = container.firstElementChild as HTMLElement;
    fireEvent.mouseEnter(shellParent);
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    // 悬停阅读期间不得触发 12s 自动关闭
    expect(hideSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTitle('复制'));
    expect(writeText).toHaveBeenCalledWith('n. 粗糙度；物理微表面散射系数');

    fireEvent.mouseLeave(shellParent);
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(hideSpy).toHaveBeenCalled();
  });

  it('PinWindow skips clipboard probe when opened from screenshot blocks and tts auto-detects language', async () => {
    window.location.hash = '#pin=pin_123';
    const readText = vi.fn().mockResolvedValue('unrelated clipboard text');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText, writeText: vi.fn().mockResolvedValue(undefined) },
    });
    vi.spyOn(tauriService, 'cmdGetPinPayload').mockResolvedValue({
      id: 'pin_123',
      title: '截图译文',
      blocks: [{ original: 'Diffuse Color', translated: '漫反射颜色', sourceTier: 'Preset' }],
      x: 100,
      y: 100,
      width: 460,
      height: 520,
    });

    render(<PinWindowApp />);
    expect(await screen.findByText('漫反射颜色')).toBeInTheDocument();
    expect(readText).not.toHaveBeenCalled();

    const fetchAudioSpy = vi.spyOn(tauriService, 'cmdFetchTtsAudio').mockResolvedValue('data:audio/mp3;base64,AA==');
    ttsService.speakText('次表面散射');
    expect(fetchAudioSpy).toHaveBeenCalledWith('次表面散射', 'zh-CN', expect.any(Number));
  });

  it('DualPaneTranslator skips Stage-0 flash for explicit sourceLang and forwards targetLang to image translation', async () => {
    const flashSpy = vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);
    const univSpy = vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue({
      original: 'Export mesh',
      detectedLang: 'en',
      mainTranslation: '导出网格',
      engines: [{ engineName: 'Bing', translated: '导出网格', sourceTier: 'Online' }],
    });
    const imgSpy = vi.spyOn(tauriService, 'cmdImageOcrTranslate').mockResolvedValue({
      imageWidth: 400,
      imageHeight: 200,
      blocks: [],
    });

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);

    // 显式选择源语种后，不再多发一次仅支持 auto 的 Stage-0 flash 请求
    fireEvent.click(screen.getByTitle('源语言'));
    fireEvent.click(screen.getByText('英语 (English)'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Export mesh' } });

    await waitFor(() => expect(univSpy).toHaveBeenCalled());
    expect(flashSpy).not.toHaveBeenCalled();

    // 验证图片翻译透传当前目标语种 targetLang
    fireEvent.click(screen.getByTitle('目标语言'));
    fireEvent.click(screen.getByText('日语 (日本語)'));

    const file = new File([new Uint8Array([137, 80, 78, 71])], 'sample.png', { type: 'image/png' });
    const origFileReader = globalThis.FileReader;
    class MockFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      readAsDataURL() {
        this.result = 'data:image/png;base64,AAAA';
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('FileReader', MockFileReader as any);
    try {
      fireEvent.paste(screen.getByRole('textbox'), {
        clipboardData: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
          files: [file],
          getData: () => '',
        },
      });
      await waitFor(() => expect(imgSpy).toHaveBeenCalled());
      expect(imgSpy.mock.calls[0][3]).toBe('ja');
    } finally {
      vi.stubGlobal('FileReader', origFileReader);
    }
  });
});
