import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import {
  DualPaneTranslator,
  computeTextStats,
  buildNamingCaseVariants,
} from '../components/MainWindow/DualPaneTranslator';
import {
  parseSubtitleTimeline,
  extractAlignedSubtitleParagraphs,
  alignTranslatedCues,
  formatTranslatedSubtitle,
  formatBilingualSubtitle,
  buildSubtitleExportFilename,
} from '../services/subtitleTranslator';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import type { AppSettings, UniversalTranslationResponse, UserGlossaryEntry } from '../services/types';

function makeSubtitleFile(name: string, content: string, type = 'text/plain'): File {
  const file = new File([content], name, { type });
  Object.defineProperty(file, 'text', {
    value: () => Promise.resolve(content),
  });
  return file;
}

function makeTranslationResponse(original: string, translated: string): UniversalTranslationResponse {
  return {
    original,
    mainTranslation: translated,
    detectedLang: 'en',
    engines: [
      {
        engineName: 'Google 翻译',
        translated,
        sourceTier: 'Google',
      },
    ],
  };
}

describe('subtitleTranslator 纯函数测试（SRT / VTT 无损保轴）', () => {
  it('无损解析 SRT 序号、精确时间戳与多行对白，并正确输出译文与双语字幕', () => {
    const rawSrt = [
      '1',
      '00:00:01,000 --> 00:00:03,500',
      'Hello, welcome to Blender.',
      '',
      '2',
      '00:00:04,200 --> 00:00:07,800',
      'Adjust the Roughness slider.',
      'Observe the specular highlight.',
    ].join('\r\n');

    const doc = parseSubtitleTimeline('tutorial.srt', rawSrt);
    expect(doc.format).toBe('srt');
    expect(doc.cues).toHaveLength(2);
    expect(doc.cues[0]).toMatchObject({
      index: 1,
      id: '1',
      startTime: '00:00:01,000',
      endTime: '00:00:03,500',
      text: 'Hello, welcome to Blender.',
    });
    expect(doc.cues[1].lines).toEqual([
      'Adjust the Roughness slider.',
      'Observe the specular highlight.',
    ]);

    const aligned = alignTranslatedCues(doc, [
      '你好，欢迎使用 Blender。',
      '调整粗糙度滑块。\n观察镜面高光变化。',
    ]);

    const targetOut = formatTranslatedSubtitle(doc, aligned);
    expect(targetOut).toBe(
      [
        '1',
        '00:00:01,000 --> 00:00:03,500',
        '你好，欢迎使用 Blender。',
        '',
        '2',
        '00:00:04,200 --> 00:00:07,800',
        '调整粗糙度滑块。',
        '观察镜面高光变化。',
        '',
      ].join('\n')
    );

    const bilingualOut = formatBilingualSubtitle(doc, aligned);
    expect(bilingualOut).toBe(
      [
        '1',
        '00:00:01,000 --> 00:00:03,500',
        'Hello, welcome to Blender.',
        '你好，欢迎使用 Blender。',
        '',
        '2',
        '00:00:04,200 --> 00:00:07,800',
        'Adjust the Roughness slider.',
        'Observe the specular highlight.',
        '调整粗糙度滑块。',
        '观察镜面高光变化。',
        '',
      ].join('\n')
    );
  });

  it('无损解析 VTT 文件头、元数据、cue 标识与 cue 设置，缺失译文槽位自动回退原文', () => {
    const rawVtt = [
      '\uFEFFWEBVTT',
      'Kind: captions',
      'Language: en',
      '',
      'intro-1',
      '00:01.000 --> 00:04.250 align:start position:0%',
      'First VTT line',
      '',
      '00:00:05.000 --> 00:00:08.500 line:85%',
      'Second VTT line',
    ].join('\n');

    const doc = parseSubtitleTimeline('lecture.vtt', rawVtt);
    expect(doc.format).toBe('vtt');
    expect(doc.headerLines).toEqual(['WEBVTT', 'Kind: captions', 'Language: en']);
    expect(doc.cues).toHaveLength(2);
    expect(doc.cues[0]).toMatchObject({
      id: 'intro-1',
      startTime: '00:01.000',
      endTime: '00:04.250',
      settings: 'align:start position:0%',
    });
    expect(doc.cues[1]).toMatchObject({
      id: undefined,
      startTime: '00:00:05.000',
      endTime: '00:00:08.500',
      settings: 'line:85%',
    });

    // 第二条故意留空，验证安全回退原句
    const aligned = alignTranslatedCues(doc, ['第一行 VTT 译文', '']);
    expect(aligned[1].translatedText).toBe('Second VTT line');

    const targetVtt = formatTranslatedSubtitle(doc, aligned);
    expect(targetVtt).toContain('WEBVTT\nKind: captions\nLanguage: en\n\n');
    expect(targetVtt).toContain('intro-1\n00:01.000 --> 00:04.250 align:start position:0%\n第一行 VTT 译文');
    expect(targetVtt).toContain('\n\n00:00:05.000 --> 00:00:08.500 line:85%\nSecond VTT line\n');

    const bilingualVtt = formatBilingualSubtitle(doc, aligned);
    expect(bilingualVtt).toContain('First VTT line\n第一行 VTT 译文');

    expect(extractAlignedSubtitleParagraphs('第一段\n\n第二段', 2)).toEqual(['第一段', '第二段']);
    expect(extractAlignedSubtitleParagraphs('只有一段', 2)).toBeNull();
    expect(buildSubtitleExportFilename('demo.srt', 'target', 'srt')).toBe('demo.translated.srt');
    expect(buildSubtitleExportFilename('lecture.VTT', 'bilingual', 'vtt')).toBe('lecture.bilingual.vtt');
  });
});

describe('computeTextStats & buildNamingCaseVariants 纯函数测试', () => {
  it('准确统计字符数、词数与行数，并正确识别短词组/标识符转换 5 种命名风格', () => {
    expect(computeTextStats('Hello world\n次表面')).toEqual({
      chars: 15,
      words: 5,
      lines: 2,
    });

    expect(buildNamingCaseVariants('Subsurface Scattering', '次表面散射')).toEqual({
      source: 'Subsurface Scattering',
      camelCase: 'subsurfaceScattering',
      PascalCase: 'SubsurfaceScattering',
      snake_case: 'subsurface_scattering',
      CONSTANT_CASE: 'SUBSURFACE_SCATTERING',
      'kebab-case': 'subsurface-scattering',
    });

    // 中文原文 -> 英文译文也能触发命名转换
    expect(buildNamingCaseVariants('基础颜色贴图', 'base_color_map')).toEqual({
      source: 'base_color_map',
      camelCase: 'baseColorMap',
      PascalCase: 'BaseColorMap',
      snake_case: 'base_color_map',
      CONSTANT_CASE: 'BASE_COLOR_MAP',
      'kebab-case': 'base-color-map',
    });

    // 长句不触发命名转换
    expect(
      buildNamingCaseVariants(
        'This is a very long sentence with more than six words inside it',
        '这是一个超过六个词的长句'
      )
    ).toBeNull();
  });
});

describe('DualPaneTranslator Wave 3 字幕保轴导出、实时术语透视与微工具集成测试', () => {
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
    vi.spyOn(tauriService, 'saveTranslationHistory').mockResolvedValue(undefined);
    vi.spyOn(tauriService, 'cmdGetCustomGlossary').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdUpsertCustomGlossaryEntry').mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('导入 SRT 后锁定字幕时间轴，段落对齐时直接导出译文字幕，移除文档时同步清除时间轴胶囊', async () => {
    const srtContent = [
      '1',
      '00:00:01,000 --> 00:00:03,000',
      'First line',
      '',
      '2',
      '00:00:04,000 --> 00:00:06,500',
      'Second line',
    ].join('\n');

    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeTranslationResponse('First line\n\nSecond line', '第一句\n\n第二句')
    );
    const batchSpy = vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);

    const { container } = render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    const docInput = container.querySelector('input[type="file"][accept*=".srt"]') as HTMLInputElement;
    const srtFile = makeSubtitleFile('movie.srt', srtContent);

    await act(async () => {
      fireEvent.change(docInput, { target: { files: [srtFile] } });
    });

    const timelineBadge = await screen.findByTestId('subtitle-timeline-badge');
    expect(timelineBadge).toHaveTextContent('🎬 字幕时间轴已锁定 (2 条)');

    // 等待译文就绪（与 2 条 cue 段落对齐）
    await screen.findByText(/第一句/);
    batchSpy.mockClear();

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const capturedBlobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      capturedBlobs.push(blob);
      return 'blob:mock-srt';
    });
    URL.revokeObjectURL = vi.fn();
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      await act(async () => {
        fireEvent.click(screen.getByTestId('export-subtitle-target-btn'));
      });

      await waitFor(() => {
        expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      });
      // 段落数对齐时优先复用现有译文，不发起多余批量翻译调用
      expect(batchSpy).not.toHaveBeenCalled();
      expect(capturedBlobs).toHaveLength(1);
      const exportedContent = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlobs[0]);
      });
      expect(exportedContent).toContain('1\n00:00:01,000 --> 00:00:03,000\n第一句');
      expect(exportedContent).toContain('2\n00:00:04,000 --> 00:00:06,500\n第二句');
      expect(screen.getByTestId('subtitle-export-feedback')).toHaveTextContent('已导出译文字幕');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }

    // 点击清除已导入文档 -> 时间轴胶囊同步清除
    fireEvent.click(screen.getByLabelText('清除已导入文档'));
    expect(screen.queryByTestId('subtitle-timeline-badge')).not.toBeInTheDocument();
  });

  it('拖入 VTT 且当前译文段落未对齐时调用 cmdTranslatePhrasesStyled 精准按条翻译并支持降级剪贴板导出双语字幕', async () => {
    const vttContent = [
      'WEBVTT',
      'Kind: captions',
      '',
      'c1',
      '00:01.000 --> 00:03.500 align:start',
      'Enable shader nodes',
      '',
      'c2',
      '00:04.000 --> 00:07.000',
      'Connect Base Color',
    ].join('\n');

    // 模拟当前译文将两段合为一段（段落数不匹配 2 条 cue）
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeTranslationResponse('Enable shader nodes\n\nConnect Base Color', '启用着色器节点并连接基础色')
    );
    const batchSpy = vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([
      { original: 'Enable shader nodes', translated: '启用着色器节点', sourceTier: 'Google' },
      { original: 'Connect Base Color', translated: '连接基础色', sourceTier: 'Google' },
    ]);

    const { container } = render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    const root = container.firstElementChild as HTMLElement;
    const vttFile = makeSubtitleFile('lesson.vtt', vttContent);

    await act(async () => {
      fireEvent.drop(root, {
        dataTransfer: {
          files: [vttFile],
          types: ['Files'],
        },
      });
    });

    const timelineBadge = await screen.findByTestId('subtitle-timeline-badge');
    expect(timelineBadge).toHaveTextContent('🎬 字幕时间轴已锁定 (2 条)');

    const origCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = undefined as unknown as typeof URL.createObjectURL;

    try {
      await act(async () => {
        fireEvent.click(screen.getByTestId('export-subtitle-bilingual-btn'));
      });

      await waitFor(() => {
        expect(batchSpy).toHaveBeenCalledWith(
          ['Enable shader nodes', 'Connect Base Color'],
          expect.any(String),
          null,
          'free',
          expect.any(String)
        );
        expect(writeTextMock).toHaveBeenCalledTimes(1);
      });

      const copiedVtt = writeTextMock.mock.calls[0][0] as string;
      expect(copiedVtt).toContain('WEBVTT\nKind: captions\n\n');
      expect(copiedVtt).toContain('c1\n00:01.000 --> 00:03.500 align:start\nEnable shader nodes\n启用着色器节点');
      expect(copiedVtt).toContain('c2\n00:04.000 --> 00:07.000\nConnect Base Color\n连接基础色');
      expect(screen.getByTestId('subtitle-export-feedback')).toHaveTextContent('已复制双语字幕到剪贴板');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
    }
  });

  it('实时术语命中透视栏合并专属术语库与设置词典、点击复制译文，且一键记入术语按需挂载并即时刷新命中条', async () => {
    const mockGlossary: UserGlossaryEntry[] = [
      {
        id: 'g-1',
        source: 'Subsurface Scattering',
        target: '次表面散射',
        category: 'Blender',
        createdAt: 1000,
      },
    ];
    vi.spyOn(tauriService, 'cmdGetCustomGlossary').mockResolvedValue(mockGlossary);
    const upsertSpy = vi.spyOn(tauriService, 'cmdUpsertCustomGlossaryEntry').mockResolvedValue(undefined);
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeTranslationResponse('Subsurface Scattering and Roughness', '次表面散射与粗糙度')
    );

    const customSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      customDictItems: [
        {
          id: 'd-1',
          original: 'Roughness',
          translated: '粗糙度',
          category: 'PBR',
          createdAt: '2026-01-01',
        },
      ],
    };

    render(<DualPaneTranslator settings={customSettings} initialText="" />);

    // 关键不变量：初始默认态仅有一个 textbox（原文输入框），不挂载多余表单 input
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.queryByTestId('translator-quick-add-term-popover')).not.toBeInTheDocument();

    const textarea = screen.getByLabelText('原文输入');
    fireEvent.change(textarea, { target: { value: 'subsurface scattering and ROUGHNESS' } });

    // 大小写不敏感命中两条术语
    const glossaryBar = await screen.findByTestId('translator-glossary-bar');
    expect(glossaryBar).toHaveTextContent('Subsurface Scattering');
    expect(glossaryBar).toHaveTextContent('次表面散射');
    expect(glossaryBar).toHaveTextContent('Roughness');
    expect(glossaryBar).toHaveTextContent('粗糙度');

    // 点击命中胶囊复制目标译文
    const hitChips = within(glossaryBar).getAllByTestId('translator-glossary-hit-chip');
    fireEvent.click(hitChips[0]);
    expect(writeTextMock).toHaveBeenCalledWith('次表面散射');

    // 改为未入库的新词，翻译完成后通过「+ 记入术语」一键入库
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeTranslationResponse('Anisotropic', '各向异性')
    );
    fireEvent.change(textarea, { target: { value: 'Anisotropic' } });
    await screen.findByText('各向异性');
    expect(screen.queryByTestId('translator-glossary-bar')).not.toBeInTheDocument();

    // 打开内联浮层并验证预填
    const quickAddBtn = screen.getByTestId('translator-quick-add-term-btn');
    fireEvent.click(quickAddBtn);
    const popover = screen.getByTestId('translator-quick-add-term-popover');
    const sourceInput = within(popover).getByLabelText('术语原词') as HTMLInputElement;
    const targetInput = within(popover).getByLabelText('术语译文') as HTMLInputElement;
    expect(sourceInput.value).toBe('Anisotropic');
    expect(targetInput.value).toBe('各向异性');

    // 点击保存 -> 调用 cmdUpsertCustomGlossaryEntry，关闭浮层并即时出现在命中条中
    await act(async () => {
      fireEvent.click(within(popover).getByTestId('translator-quick-add-term-save'));
    });

    await waitFor(() => {
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'Anisotropic',
          target: '各向异性',
        })
      );
    });
    expect(screen.queryByTestId('translator-quick-add-term-popover')).not.toBeInTheDocument();
    const updatedBar = await screen.findByTestId('translator-glossary-bar');
    expect(updatedBar).toHaveTextContent('Anisotropic');
    expect(updatedBar).toHaveTextContent('各向异性');
  });

  it('原文非空时显示紧凑统计胶囊，短词组/标识符展示命名转换微工具并支持一键复制反馈', async () => {
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeTranslationResponse('Ambient Occlusion', '环境光遮蔽')
    );

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);

    // 空原文时不显示统计与命名转换
    expect(screen.queryByTestId('translator-text-stats')).not.toBeInTheDocument();
    expect(screen.queryByTestId('translator-case-bar')).not.toBeInTheDocument();

    const textarea = screen.getByLabelText('原文输入');
    fireEvent.change(textarea, { target: { value: 'Ambient Occlusion' } });

    const stats = screen.getByTestId('translator-text-stats');
    expect(stats).toHaveTextContent('17 字符');
    expect(stats).toHaveTextContent('2 词');
    expect(stats).toHaveTextContent('1 行');

    const caseBar = screen.getByTestId('translator-case-bar');
    expect(caseBar).toHaveTextContent('ambientOcclusion');
    expect(caseBar).toHaveTextContent('AmbientOcclusion');
    expect(caseBar).toHaveTextContent('ambient_occlusion');
    expect(caseBar).toHaveTextContent('AMBIENT_OCCLUSION');
    expect(caseBar).toHaveTextContent('ambient-occlusion');

    // 一键复制 snake_case 并展示已复制反馈
    const snakeBtn = screen.getByTestId('translator-case-btn-snake_case');
    fireEvent.click(snakeBtn);
    expect(writeTextMock).toHaveBeenCalledWith('ambient_occlusion');
    expect(snakeBtn).toHaveTextContent('已复制');

    // 多行长文本更新行数统计并自动隐藏命名转换条
    fireEvent.change(textarea, {
      target: { value: 'First line of a long paragraph\nSecond line with more details' },
    });
    expect(screen.getByTestId('translator-text-stats')).toHaveTextContent('2 行');
    expect(screen.queryByTestId('translator-case-bar')).not.toBeInTheDocument();
  });

  it('术语命中透视栏自动按原词去重且最多展示 12 条命中胶囊', async () => {
    const manyGlossary: UserGlossaryEntry[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `term-${idx}`,
      source: `Term${idx + 1}`,
      target: `术语${idx + 1}`,
      category: 'CG',
      createdAt: 1000 + idx,
    }));
    vi.spyOn(tauriService, 'cmdGetCustomGlossary').mockResolvedValue(manyGlossary);
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeTranslationResponse('all terms', '全部术语')
    );

    const dupSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      customDictItems: [
        {
          id: 'dup-1',
          original: 'term1',
          translated: '重复低优先级译文',
          category: '自定义',
          createdAt: '2026-01-01',
        },
      ],
    };

    render(<DualPaneTranslator settings={dupSettings} initialText="" />);
    const textarea = screen.getByLabelText('原文输入');
    const sourceAll = Array.from({ length: 15 }, (_, i) => `Term${i + 1}`).join(' ');
    fireEvent.change(textarea, { target: { value: sourceAll } });

    const glossaryBar = await screen.findByTestId('translator-glossary-bar');
    const chips = within(glossaryBar).getAllByTestId('translator-glossary-hit-chip');
    expect(chips).toHaveLength(12);
    expect(glossaryBar).toHaveTextContent('术语命中 (12)');
    expect(glossaryBar).not.toHaveTextContent('重复低优先级译文');
  });
});
