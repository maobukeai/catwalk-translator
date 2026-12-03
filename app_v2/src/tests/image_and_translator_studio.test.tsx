import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  DualPaneTranslator,
  cleanPdfLineBreaks,
  buildBilingualPairs,
} from '../components/MainWindow/DualPaneTranslator';
import * as composeService from '../services/composeTranslatedImage';
import { composeTranslatedImageDataUrl, dataUrlToBlob } from '../services/composeTranslatedImage';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import type { ImageTranslateResponse } from '../services/tauri';
import type { UniversalTranslationResponse } from '../services/types';

const MOCK_IMAGE_RESULT: ImageTranslateResponse = {
  imageWidth: 800,
  imageHeight: 400,
  blocks: [
    {
      original: 'Roughness',
      translated: '粗糙度',
      sourceTier: 'Preset (Blender 离线词库)',
      confidence: 0.97,
      x: 40,
      y: 60,
      width: 220,
      height: 34,
      bgCss: 'rgb(42,42,42)',
      fgCss: '#ffffff',
      patchPng: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      patchX: 36,
      patchY: 56,
      patchW: 228,
      patchH: 42,
    },
    {
      original: 'Subsurface Scattering',
      translated: '次表面散射',
      sourceTier: 'LLM API (DeepSeek)',
      confidence: 0.94,
      x: 40,
      y: 120,
      width: 320,
      height: 34,
      bgCss: 'rgb(240,240,240)',
      fgCss: '#111111',
    },
  ],
};

function makePngFile(name = 'shot.png') {
  return new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, {
    type: 'image/png',
  });
}

function pasteImage(target: HTMLElement, name = 'shot.png') {
  const file = makePngFile(name);
  fireEvent.paste(target, {
    clipboardData: {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
    },
  });
}

function makeTranslationResponse(original: string, translated: string): UniversalTranslationResponse {
  return {
    original,
    detectedLang: 'en',
    mainTranslation: translated,
    engines: [
      {
        engineName: 'Bing',
        translated,
        sourceTier: 'Online Fallback',
      },
    ],
  };
}

describe('composeTranslatedImageDataUrl 纯服务合成测试', () => {
  const originalImage = globalThis.Image;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.Image = originalImage;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
    vi.restoreAllMocks();
  });

  function setupMockCanvasAndImage() {
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const fillText = vi.fn();
    const save = vi.fn();
    const restore = vi.fn();
    const beginPath = vi.fn();
    const moveTo = vi.fn();
    const lineTo = vi.fn();
    const quadraticCurveTo = vi.fn();
    const closePath = vi.fn();
    const fill = vi.fn();
    const measureText = vi.fn((text: string) => ({ width: text.length * 10 }));

    const ctxMock = {
      drawImage,
      fillRect,
      fillText,
      save,
      restore,
      beginPath,
      moveTo,
      lineTo,
      quadraticCurveTo,
      closePath,
      fill,
      measureText,
      fillStyle: '',
      font: '',
      textAlign: 'left',
      textBaseline: 'top',
      globalAlpha: 1,
      shadowColor: '',
      shadowBlur: 0,
    } as unknown as CanvasRenderingContext2D;

    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue(ctxMock) as unknown as typeof originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = vi.fn().mockReturnValue('data:image/png;base64,QUJD');

    class MockImage {
      naturalWidth = 800;
      naturalHeight = 400;
      width = 800;
      height = 400;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = '';
      get src() {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        queueMicrotask(() => {
          this.onload?.();
        });
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;

    return { ctxMock, drawImage, fillRect, fillText };
  }

  it('overlay 模式在原分辨率离屏画布上绘制原图、patchPng 补丁、无 patch 实底及高对比度译文', async () => {
    const { drawImage, fillRect, fillText } = setupMockCanvasAndImage();

    const dataUrl = await composeTranslatedImageDataUrl(
      {
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        result: MOCK_IMAGE_RESULT,
      },
      'overlay'
    );

    expect(dataUrl).toBe('data:image/png;base64,QUJD');
    // 1 次原图 + 1 次 patchPng 补丁
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenNthCalledWith(1, expect.anything(), 0, 0, 800, 400);
    expect(drawImage).toHaveBeenNthCalledWith(2, expect.anything(), 36, 56, 228, 42);
    // 第二个 block 无 patchPng，应绘制实底矩形
    expect(fillRect).toHaveBeenCalledWith(40, 120, 320, 34);
    // 绘制了两条译文
    const drawnTexts = fillText.mock.calls.map((c) => c[0]);
    expect(drawnTexts.some((t) => t.includes('粗糙度'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('次表面散射'))).toBe(true);
  });

  it('bilingual 模式同时绘制原文小字与译文主体', async () => {
    const { fillText } = setupMockCanvasAndImage();

    const dataUrl = await composeTranslatedImageDataUrl(
      {
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        result: MOCK_IMAGE_RESULT,
      },
      'bilingual'
    );

    expect(dataUrl).toBe('data:image/png;base64,QUJD');
    const drawnTexts = fillText.mock.calls.map((c) => c[0]);
    expect(drawnTexts.some((t) => t.includes('Roughness'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('粗糙度'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('Subsurface'))).toBe(true);
    expect(drawnTexts.some((t) => t.includes('次表面散射'))).toBe(true);
  });

  it('dataUrlToBlob 能将 base64 PNG dataUrl 准确转为 image/png Blob', () => {
    const blob = dataUrlToBlob('data:image/png;base64,QUJD');
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBe(3);
  });
});

describe('cleanPdfLineBreaks & buildBilingualPairs 纯函数测试', () => {
  it('保留空行段落与列表项行首，自动缝合英文断词连字符并按中英文规则合并硬换行', () => {
    const raw = [
      'Deep learning models can effi-',
      'ciently process multi-modal',
      'data across domains.',
      '',
      '这是一段从论文中复制的',
      '中文段落，内部有硬换行。',
      '',
      '- 第一项列表内容',
      '紧跟的折行说明',
      '• Bullet item',
      'continuation text',
      '1. Numbered point',
      'second line',
    ].join('\n');

    const cleaned = cleanPdfLineBreaks(raw);

    expect(cleaned).toBe(
      [
        'Deep learning models can efficiently process multi-modal data across domains.',
        '',
        '这是一段从论文中复制的中文段落，内部有硬换行。',
        '',
        '- 第一项列表内容紧跟的折行说明',
        '• Bullet item continuation text',
        '1. Numbered point second line',
      ].join('\n')
    );
  });

  it('buildBilingualPairs 支持按段落与按句子对齐原文与译文', () => {
    const paraPairs = buildBilingualPairs('First para\n\nSecond para', '第一段\n\n第二段');
    expect(paraPairs).toEqual([
      { source: 'First para', translated: '第一段' },
      { source: 'Second para', translated: '第二段' },
    ]);

    const sentPairs = buildBilingualPairs(
      'Hello world. How are you?',
      '你好世界。你好吗？'
    );
    expect(sentPairs).toEqual([
      { source: 'Hello world.', translated: '你好世界。' },
      { source: 'How are you?', translated: '你好吗？' },
    ]);
  });
});

describe('DualPaneTranslator 图片精修工作台与主翻译台效率增强', () => {
  const writeTextMock = vi.fn();
  const writeMock = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    writeTextMock.mockReset().mockResolvedValue(undefined);
    writeMock.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: writeTextMock,
        write: writeMock,
        readText: vi.fn().mockResolvedValue(''),
      },
    });
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);
    vi.spyOn(tauriService, 'saveTranslationHistory').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it('图片翻译卡片在 Tauri 下支持高清合成下载与一键复制译文图，非 Tauri 下回退至 <a> 下载与 ClipboardItem', async () => {
    vi.spyOn(tauriService, 'cmdImageOcrTranslate').mockResolvedValue(MOCK_IMAGE_RESULT);
    const composeSpy = vi
      .spyOn(composeService, 'composeTranslatedImageDataUrl')
      .mockResolvedValue('data:image/png;base64,QUJD');

    // Case 1: Tauri 模式
    vi.spyOn(tauriService, 'isTauri').mockReturnValue(true);
    const saveSpy = vi
      .spyOn(tauriService, 'cmdSaveComposedImage')
      .mockResolvedValue('C:/Pictures/猫步翻译/shot.png');
    const copySpy = vi
      .spyOn(tauriService, 'cmdCopyComposedImage')
      .mockResolvedValue(true);

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    pasteImage(screen.getByLabelText('原文输入'));
    await waitFor(() => expect(screen.getAllByText('粗糙度').length).toBeGreaterThanOrEqual(1));

    fireEvent.click(screen.getByTestId('download-translated-image-btn'));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith('data:image/png;base64,QUJD'));
    expect(screen.getByTestId('composed-image-feedback')).toHaveTextContent('已保存');

    fireEvent.click(screen.getByTestId('copy-translated-image-btn'));
    await waitFor(() => expect(copySpy).toHaveBeenCalledWith('data:image/png;base64,QUJD'));
    expect(screen.getByTestId('composed-image-feedback')).toHaveTextContent('已复制译文图到剪贴板');
    expect(composeSpy).toHaveBeenCalledTimes(2);

    // Case 2: 非 Tauri 浏览器模式
    vi.spyOn(tauriService, 'isTauri').mockReturnValue(false);
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const originalClipboardItem = (globalThis as unknown as { ClipboardItem?: unknown }).ClipboardItem;
    class MockClipboardItem {
      data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    }
    (globalThis as unknown as { ClipboardItem?: unknown }).ClipboardItem = MockClipboardItem;

    try {
      fireEvent.click(screen.getByTestId('download-translated-image-btn'));
      await waitFor(() => expect(anchorClickSpy).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByTestId('copy-translated-image-btn'));
      await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(1));
    } finally {
      (globalThis as unknown as { ClipboardItem?: unknown }).ClipboardItem = originalClipboardItem;
    }
  });

  it('支持图片翻译行级内联编辑（Enter 保存 / Esc 取消），即时同步左侧预览、大图与导出图内容', async () => {
    vi.spyOn(tauriService, 'cmdImageOcrTranslate').mockResolvedValue(MOCK_IMAGE_RESULT);
    const composeSpy = vi
      .spyOn(composeService, 'composeTranslatedImageDataUrl')
      .mockResolvedValue('data:image/png;base64,QUJD');
    vi.spyOn(tauriService, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriService, 'cmdSaveComposedImage').mockResolvedValue('C:/out.png');

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    pasteImage(screen.getByLabelText('原文输入'));
    await waitFor(() => expect(screen.getAllByText('粗糙度').length).toBeGreaterThanOrEqual(2));

    // 打开编辑并按 Esc 取消
    fireEvent.click(screen.getByTestId('edit-image-block-0'));
    const cancelInput = screen.getByTestId('edit-image-block-input-0') as HTMLInputElement;
    expect(cancelInput.value).toBe('粗糙度');
    fireEvent.change(cancelInput, { target: { value: '临时未保存' } });
    fireEvent.keyDown(cancelInput, { key: 'Escape' });
    expect(screen.queryByTestId('edit-image-block-input-0')).not.toBeInTheDocument();
    expect(screen.queryByText('临时未保存')).not.toBeInTheDocument();

    // 再次编辑并按 Enter 保存
    fireEvent.click(screen.getByTestId('edit-image-block-0'));
    const saveInput = screen.getByTestId('edit-image-block-input-0') as HTMLInputElement;
    fireEvent.change(saveInput, { target: { value: '表面粗糙度（精修）' } });
    fireEvent.keyDown(saveInput, { key: 'Enter' });

    expect(screen.queryByTestId('edit-image-block-input-0')).not.toBeInTheDocument();
    // 左侧原位覆写与右侧列表均同步更新
    expect(screen.getAllByText('表面粗糙度（精修）').length).toBeGreaterThanOrEqual(2);

    // 导出译文图应收到精修后的 block.translated
    fireEvent.click(screen.getByTestId('download-translated-image-btn'));
    await waitFor(() => expect(composeSpy).toHaveBeenCalledTimes(1));
    const passedItem = composeSpy.mock.calls[0][0];
    expect(passedItem.result.blocks[0].translated).toBe('表面粗糙度（精修）');
  });

  it('大图查看模态框支持缩放倍率（按钮 + Ctrl+滚轮）、按住对比原图与顶部导出/复制按钮', async () => {
    vi.spyOn(tauriService, 'cmdImageOcrTranslate').mockResolvedValue(MOCK_IMAGE_RESULT);
    vi.spyOn(composeService, 'composeTranslatedImageDataUrl').mockResolvedValue('data:image/png;base64,QUJD');
    vi.spyOn(tauriService, 'isTauri').mockReturnValue(true);
    const saveSpy = vi.spyOn(tauriService, 'cmdSaveComposedImage').mockResolvedValue('C:/modal.png');

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    pasteImage(screen.getByLabelText('原文输入'));
    await waitFor(() => expect(screen.getAllByText('粗糙度').length).toBeGreaterThanOrEqual(1));

    fireEvent.click(screen.getByTitle('查看大图'));
    const modal = await screen.findByTestId('image-zoom-modal');
    const modalQueries = within(modal);

    // 默认 100%
    expect(modalQueries.getByTestId('zoom-reset-btn')).toHaveTextContent('100%');
    expect(modalQueries.getByTestId('zoom-modal-stage')).toHaveStyle({ transform: 'scale(1)' });

    // 点击 + 放大到 125%
    fireEvent.click(modalQueries.getByTestId('zoom-in-btn'));
    expect(modalQueries.getByTestId('zoom-reset-btn')).toHaveTextContent('125%');
    expect(modalQueries.getByTestId('zoom-modal-stage')).toHaveStyle({ transform: 'scale(1.25)' });

    // Ctrl+滚轮向上继续放大
    fireEvent.wheel(modalQueries.getByTestId('zoom-modal-viewport'), {
      ctrlKey: true,
      deltaY: -100,
    });
    expect(modalQueries.getByTestId('zoom-reset-btn')).toHaveTextContent('140%');

    // 点击 100% 重置
    fireEvent.click(modalQueries.getByTestId('zoom-reset-btn'));
    expect(modalQueries.getByTestId('zoom-reset-btn')).toHaveTextContent('100%');

    // 点击 - 缩小至 75%
    fireEvent.click(modalQueries.getByTestId('zoom-out-btn'));
    expect(modalQueries.getByTestId('zoom-reset-btn')).toHaveTextContent('75%');

    // 按住对比原图：按下时隐藏模态框内的译文覆写，松开后瞬间恢复
    const holdBtn = modalQueries.getByTestId('zoom-hold-original-btn');
    expect(modalQueries.getByText('粗糙度')).toBeInTheDocument();
    fireEvent.mouseDown(holdBtn);
    expect(modalQueries.queryByText('粗糙度')).not.toBeInTheDocument();
    fireEvent.mouseUp(holdBtn);
    expect(modalQueries.getByText('粗糙度')).toBeInTheDocument();

    // 模态框顶栏支持下载与复制译文图
    fireEvent.click(modalQueries.getByTestId('download-translated-image-btn'));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
  });

  it('主翻译台 LRU 缓存实现 0ms 瞬时回显，Ctrl+Enter 强制重译跳过缓存，重试态响应不入缓存', async () => {
    const translateSpy = vi
      .spyOn(tauriService, 'cmdUniversalTranslate')
      .mockImplementation(async (params) => {
        if (params.text === 'RetryOnly') {
          return {
            original: 'RetryOnly',
            detectedLang: 'en',
            mainTranslation: '网络连接超时，点击重试',
            engines: [
              {
                engineName: 'Bing',
                translated: '网络连接超时，点击重试',
                sourceTier: 'Online (Retry)',
              },
            ],
          };
        }
        return makeTranslationResponse(params.text, `译:${params.text}`);
      });

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;

    // 首次翻译 Alpha
    fireEvent.change(textarea, { target: { value: 'Alpha' } });
    await waitFor(() => expect(screen.getAllByText('译:Alpha').length).toBeGreaterThan(0));
    expect(translateSpy).toHaveBeenCalledTimes(1);

    // 切换到 Beta
    fireEvent.change(textarea, { target: { value: 'Beta' } });
    await waitFor(() => expect(screen.getAllByText('译:Beta').length).toBeGreaterThan(0));
    expect(translateSpy).toHaveBeenCalledTimes(2);

    // 回到 Alpha：命中 LRU 缓存，0ms 瞬时展示且不触发新的网络调用
    fireEvent.change(textarea, { target: { value: 'Alpha' } });
    await waitFor(() => expect(screen.getAllByText('译:Alpha').length).toBeGreaterThan(0));
    expect(translateSpy).toHaveBeenCalledTimes(2);

    // Ctrl+Enter 强制重译跳过缓存
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(translateSpy).toHaveBeenCalledTimes(3));

    // 重试态响应不应被缓存：切走再切回 RetryOnly 仍会重新请求
    fireEvent.change(textarea, { target: { value: 'RetryOnly' } });
    await waitFor(() => expect(translateSpy).toHaveBeenCalledTimes(4));
    fireEvent.change(textarea, { target: { value: 'Alpha' } });
    await waitFor(() => expect(screen.getAllByText('译:Alpha').length).toBeGreaterThan(0));
    fireEvent.change(textarea, { target: { value: 'RetryOnly' } });
    await waitFor(() => expect(translateSpy).toHaveBeenCalledTimes(5));
  });

  it('原文含换行时显示「去换行」按钮，点击后净化 PDF 断行并立即触发翻译，且译文栏支持切换双语对照并单段复制', async () => {
    const translateSpy = vi
      .spyOn(tauriService, 'cmdUniversalTranslate')
      .mockImplementation(async (params) =>
        makeTranslationResponse(
          params.text,
          '第一段测试译文。\n\n第二段测试译文。'
        )
      );

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;

    // 保留 placeholder 红线断言
    expect(textarea.placeholder).toContain('直接拖入图片、按 Ctrl+V 粘贴图片翻译');

    // 无换行时不显示去换行按钮
    fireEvent.change(textarea, { target: { value: 'Single line text' } });
    expect(screen.queryByTestId('clean-linebreak-button')).not.toBeInTheDocument();

    // 含硬换行与英文断词连字符时显示去换行按钮
    const messyPdf = 'First para-\ngraph line\n\nSecond\nparagraph';
    fireEvent.change(textarea, { target: { value: messyPdf } });
    const cleanBtn = screen.getByTestId('clean-linebreak-button');
    expect(cleanBtn).toBeInTheDocument();

    fireEvent.click(cleanBtn);
    expect(textarea.value).toBe('First paragraph line\n\nSecond paragraph');

    await waitFor(() => {
      expect(translateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'First paragraph line\n\nSecond paragraph' })
      );
    });

    // 切换至逐段双语对照视图
    const bilingualToggle = await screen.findByTestId('bilingual-view-toggle');
    fireEvent.click(bilingualToggle);

    expect(screen.getByTestId('bilingual-pairs-list')).toBeInTheDocument();
    expect(screen.getByTestId('bilingual-pair-0')).toHaveTextContent('First paragraph line');
    expect(screen.getByTestId('bilingual-pair-0')).toHaveTextContent('第一段测试译文。');
    expect(screen.getByTestId('bilingual-pair-1')).toHaveTextContent('Second paragraph');
    expect(screen.getByTestId('bilingual-pair-1')).toHaveTextContent('第二段测试译文。');

    // 一键复制单段译文
    fireEvent.click(screen.getByTestId('copy-bilingual-pair-1'));
    expect(writeTextMock).toHaveBeenCalledWith('第二段测试译文。');

    // 再次点击切回纯译文视图
    fireEvent.click(bilingualToggle);
    expect(screen.queryByTestId('bilingual-pairs-list')).not.toBeInTheDocument();
  });
});
