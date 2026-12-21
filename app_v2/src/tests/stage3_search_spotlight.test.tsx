import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SearchPanel } from '../components/MainWindow/SearchPanel';
import { clearSpotlightLookupCache, SpotlightModal } from '../components/SpotlightModal';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import { createMockIpcHarness, getActiveHarness } from './harness/tauriIpcMock';
import type { AiWordContext, TextQueryResponse } from '../services/types';

describe('第 3 站方案 C：SearchPanel 语境副驾抽屉 & Spotlight 灵动胶囊测试', () => {
  const mockDetailResponse: TextQueryResponse = {
    original: 'Principled BSDF',
    wordDetail: {
      phoneticUs: '',
      phoneticUk: '',
      pos: 'Shader Node',
      definition: '原理化 BSDF 主着色器',
      examples: [
        'Connect roughness map to Principled BSDF.',
        '将粗糙度贴图连接至原理化 BSDF。',
      ],
      cgDomainNote: 'CG 材质 [BLENDER]',
    },
    results: [
      {
        engineName: 'Blender 内置词典',
        translated: '原理化 BSDF (主着色器)',
        sourceTier: 'Preset Dictionary',
      },
      {
        engineName: 'Google 翻译',
        translated: '原理图 BSDF',
        sourceTier: 'Online Fallback',
      },
    ],
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    clearSpotlightLookupCache();
  });

  afterEach(() => {
    cleanup();
  });

  it.each([
    ['查词助手', false], ['查词助手', true],
    ['快速查词', false], ['快速查词', true],
  ] as const)('%s 按智能收藏设置保存专业术语（%s）', async (surface, autoFavoriteQualityTerms) => {
    vi.spyOn(tauriService, 'cmdQueryText').mockResolvedValue(mockDetailResponse);
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    const save = vi.spyOn(tauriService, 'cmdAddHistory').mockResolvedValue();
    const settings = { ...DEFAULT_SETTINGS, autoFavoriteQualityTerms };
    render(surface === '查词助手'
      ? <SearchPanel settings={settings} />
      : <SpotlightModal isOpen={true} onClose={() => {}} settings={settings} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Principled BSDF' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(expect.objectContaining({
        original: 'Principled BSDF',
        isFavorite: autoFavoriteQualityTerms,
      }));
      if (surface === '快速查词') {
        expect(screen.getByTestId('spotlight-fav-btn')).toHaveAttribute('title', autoFavoriteQualityTerms ? '已加入生词本' : '加入生词本');
      } else {
        expect(screen.getByRole('button', { name: autoFavoriteQualityTerms ? '已收藏' : '收藏' })).toBeInTheDocument();
      }
    });
  });

  it.each(['查词助手', '快速查词'])('%s 命中缓存时应用新开启的智能收藏，手动取消后不重复收藏', async (surface) => {
    const lookup = vi.spyOn(tauriService, 'cmdQueryText').mockResolvedValue(mockDetailResponse);
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);
    const add = vi.spyOn(tauriService, 'cmdAddHistory');
    const promote = vi.spyOn(tauriService, 'cmdBatchSetFavorite');
    const history = async () => (await tauriService.cmdGetHistory()).find((item) => item.original === mockDetailResponse.original);
    await tauriService.cmdClearHistory();
    const panel = (autoFavoriteQualityTerms: boolean) => {
      const settings = { ...DEFAULT_SETTINGS, autoFavoriteQualityTerms };
      return surface === '查词助手'
        ? <SearchPanel settings={settings} />
        : <SpotlightModal isOpen onClose={() => {}} settings={settings} />;
    };
    const { rerender } = render(panel(false));
    fireEvent.click(await screen.findByRole('button', { name: mockDetailResponse.original }));
    await waitFor(async () => expect((await history())?.isFavorite).toBe(false));
    const existingId = (await history())!.id;

    rerender(panel(true));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(async () => expect(await history()).toMatchObject({ id: existingId, isFavorite: true }));
    const star = surface === '查词助手'
      ? await screen.findByRole('button', { name: '已收藏' })
      : screen.getByTestId('spotlight-fav-btn');
    fireEvent.click(star);
    await waitFor(async () => expect((await history())?.isFavorite).toBe(false));

    await act(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
    expect((await history())?.isFavorite).toBe(false);
    expect(promote).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('keeps the flash definition when the main lookup is empty (flash first: %s)', async (flashFirst) => {
    let finishMain!: (value: TextQueryResponse) => void;
    let finishFlash!: (value: Awaited<ReturnType<typeof tauriService.cmdTranslatePhrasesStyled>>) => void;
    vi.spyOn(tauriService, 'cmdQueryText').mockImplementation(() => new Promise((resolve) => { finishMain = resolve; }));
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockImplementation(() => new Promise((resolve) => { finishFlash = resolve; }));
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    render(<SearchPanel settings={DEFAULT_SETTINGS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Principled BSDF' }));
    const provisional = [{ original: 'Principled BSDF', translated: '快译释义', sourceTier: 'Bing' }];
    if (flashFirst) await act(async () => finishFlash(provisional));
    await act(async () => finishMain({ original: 'Principled BSDF', wordDetail: null, results: [] }));
    if (!flashFirst) {
      expect(screen.getByRole('alert')).toHaveTextContent('没有找到可用释义');
      await act(async () => finishFlash(provisional));
    }
    expect(screen.getAllByText('快译释义').length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['empty', true], ['empty', false], ['rejected', true], ['rejected', false],
  ] as const)('keeps the Spotlight flash result when the full lookup is %s (flash first: %s)', async (fullOutcome, flashFirst) => {
    const term = 'Principled BSDF';
    let finishFull!: () => void;
    let finishFlash!: (value: Awaited<ReturnType<typeof tauriService.cmdTranslatePhrasesStyled>>) => void;
    vi.spyOn(tauriService, 'cmdQueryText').mockImplementation(() => new Promise((resolve, reject) => {
      finishFull = fullOutcome === 'empty'
        ? () => resolve({ original: term, wordDetail: null, results: [] })
        : () => reject(new Error('full lookup unavailable'));
    }));
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockImplementation(() => new Promise((resolve) => { finishFlash = resolve; }));
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    render(<SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);
    fireEvent.click(screen.getByRole('button', { name: term }));

    const provisional = [{ original: term, translated: '快译可用释义', sourceTier: 'Online Fallback' }];
    if (flashFirst) await act(async () => finishFlash(provisional));
    await act(async () => finishFull());
    if (!flashFirst) {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('正在检索词库与多源释义...')).toBeInTheDocument();
      await act(async () => finishFlash(provisional));
    }

    expect(screen.getAllByText('快译可用释义').length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('spotlight-open-main-btn')).toBeEnabled();
  });

  it('shows a Spotlight lookup error after both paths fail and allows a fresh attempt', async () => {
    const full = vi.spyOn(tauriService, 'cmdQueryText')
      .mockResolvedValueOnce({ original: 'Principled BSDF', wordDetail: null, results: [] })
      .mockResolvedValueOnce(mockDetailResponse);
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockRejectedValue(new Error('flash lookup unavailable'));
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdAddHistory').mockResolvedValue();
    render(<SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Principled BSDF' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('未取得完整释义');

    fireEvent.click(screen.getByRole('button', { name: '查词' }));
    expect(await screen.findByText('原理化 BSDF 主着色器')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(full).toHaveBeenCalledTimes(2);
  });

  it('shows a newer complete Spotlight result while flash requests are pending', async () => {
    type FlashRows = Awaited<ReturnType<typeof tauriService.cmdTranslatePhrasesStyled>>;
    const finishFlash: Array<(value: FlashRows) => void> = [];
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockImplementation(() => new Promise((resolve) => {
      finishFlash.push(resolve);
    }));
    vi.spyOn(tauriService, 'cmdQueryText')
      .mockResolvedValueOnce({ original: 'Principled BSDF', wordDetail: null, results: [] })
      .mockResolvedValueOnce({
        original: 'Roughness', wordDetail: null,
        results: [{ engineName: 'Blender 内置词典', translated: '粗糙度', sourceTier: 'Preset Dictionary' }],
      });
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdAddHistory').mockResolvedValue();
    render(<SpotlightModal isOpen={true} onClose={vi.fn()} settings={DEFAULT_SETTINGS} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Principled BSDF' })));
    expect(screen.getByText('正在检索词库与多源释义...')).toBeInTheDocument();

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Roughness' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('粗糙度')).toBeInTheDocument();

    await act(async () => {
      finishFlash[0]([]);
      finishFlash[1]([{ original: 'Roughness', translated: '迟到的快译释义', sourceTier: 'Online Fallback' }]);
    });
    expect(screen.getByText('粗糙度')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('迟到的快译释义')).toBeNull();
  });

  it('shows AI usage guidance only for the most recent lookup', async () => {
    vi.spyOn(tauriService, 'cmdQueryText').mockImplementation(async (original) => ({ ...mockDetailResponse, original }));
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdAddHistory').mockResolvedValue();
    let finishFirst!: (context: AiWordContext) => void;
    const load = vi.spyOn(tauriService, 'fetchAiWordContext')
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValue({ examples: [], collocations: [], usageTip: '当前词条的提示' });
    render(<SearchPanel settings={{
      ...DEFAULT_SETTINGS, enableLlmProgressiveRefine: false,
      llmConfig: { provider: 'Ollama', model: 'example', apiKey: '', endpoint: 'http://localhost:11434' },
    }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Principled BSDF' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Normal Map' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('当前词条的提示');
    await act(async () => finishFirst({ examples: [], collocations: [], usageTip: '上个词条的提示' }));
    expect(screen.getByText('当前词条的提示')).toBeInTheDocument();
    expect(screen.queryByText('上个词条的提示')).toBeNull();
  });

  it('SearchPanel 方案 C 支持折叠与重新展开右侧 AI 语境副驾抽屉，且保留主词头与多源对照', async () => {
    vi.spyOn(tauriService, 'cmdQueryText').mockResolvedValue(mockDetailResponse);
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdAddHistory').mockResolvedValue();

    render(<SearchPanel settings={DEFAULT_SETTINGS} />);

    // 点击常用术语快捷标签即查
    fireEvent.click(screen.getByRole('button', { name: 'Principled BSDF' }));

    await waitFor(() => {
      expect(screen.getByText('原理化 BSDF 主着色器')).toBeInTheDocument();
    });

    // 右侧 AI 语境副驾抽屉默认展示
    expect(screen.getByTestId('search-ai-copilot-drawer')).toBeInTheDocument();
    expect(screen.getByText('多通道引擎对照结果 (2)')).toBeInTheDocument();

    // 收起抽屉
    fireEvent.click(screen.getByTestId('search-ai-drawer-toggle'));
    expect(screen.queryByTestId('search-ai-copilot-drawer')).toBeNull();
    expect(screen.getByText('原理化 BSDF 主着色器')).toBeInTheDocument();
    expect(screen.getByText('多通道引擎对照结果 (2)')).toBeInTheDocument();

    // 重新展开抽屉
    fireEvent.click(screen.getByTestId('search-ai-drawer-toggle'));
    expect(screen.getByTestId('search-ai-copilot-drawer')).toBeInTheDocument();
  });

  it('SpotlightModal 方案 C 未查词呈单行灵动胶囊，点击热词后弹性展开并支持收藏与复制', async () => {
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdQueryText').mockResolvedValue(mockDetailResponse);
    vi.spyOn(tauriService, 'cmdAddHistory').mockResolvedValue();
    vi.spyOn(tauriService, 'cmdToggleFavorite').mockResolvedValue(true);

    const handleClose = vi.fn();
    render(<SpotlightModal isOpen={true} onClose={handleClose} settings={DEFAULT_SETTINGS} />);

    // 初始为收起的单行 rounded-full 灵动胶囊与快速热词条
    const shell = screen.getByTestId('spotlight-shell');
    expect(shell.className).toContain('rounded-full');
    const chipsWrap = screen.getByTestId('spotlight-quick-chips');
    expect(chipsWrap).toBeInTheDocument();

    // 点击热词标签触发展开查词
    fireEvent.click(screen.getByRole('button', { name: 'Principled BSDF' }));

    await waitFor(() => {
      expect(screen.getByText('原理化 BSDF 主着色器')).toBeInTheDocument();
    });

    expect(screen.getByTestId('spotlight-shell').className).toContain('rounded-[24px]');
    expect(screen.queryByTestId('spotlight-quick-chips')).toBeNull();
    expect(screen.queryByText(/^美\s*$/)).toBeNull();
    expect(screen.queryByText(/^英\s*$/)).toBeNull();

    // 收藏与复制按钮可正常响应
    fireEvent.click(screen.getByTestId('spotlight-fav-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('spotlight-fav-btn')).toHaveAttribute('title', '已加入生词本');
    });

    const copyBtn = screen.getAllByTitle('复制译文')[0];
    fireEvent.click(copyBtn);
    expect(screen.getByText('多源对照 (2)')).toBeInTheDocument();
  });

  it('cmdQueryText 默认携带 skipLlm=true（即使已配置大模型），避免卡在 15s 同步等待', async () => {
    (window as any).__TAURI_INTERNALS__ = {};
    createMockIpcHarness();
    try {
      await tauriService.cmdQueryText('那个', 'blender', {
        id: 'llm-1',
        provider: 'DeepSeek',
        model: 'deepseek-chat',
        apiKey: 'sk-test-key',
        endpoint: 'https://api.deepseek.com/v1',
        enabled: true,
      });
      const harness = getActiveHarness()!;
      const univCall = harness.state.invokedCommands.find(
        (c) => c.cmd === 'cmd_universal_translate'
      );
      expect(univCall).toBeDefined();
      expect(univCall?.args?.req?.skipLlm).toBe(true);
    } finally {
      delete (window as any).__TAURI_INTERNALS__;
    }
  });

  it('SearchPanel 查词时优先通过 Stage-0 闪电快通道毫秒上屏，随后平滑升级完整词典与多源结果', async () => {
    vi.spyOn(tauriService, 'cmdGetHistory').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdAddHistory').mockResolvedValue();
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([
      {
        original: '那个',
        translated: 'that one (⚡)',
        sourceTier: 'Bing Edge ⚡',
      },
    ]);
    vi.spyOn(tauriService, 'cmdQueryText').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return {
        original: '那个',
        wordDetail: {
          phoneticUs: '',
          phoneticUk: '',
          pos: '常用词条 / 表达',
          definition: 'that one (full)',
          examples: [],
          cgDomainNote: '多源对照 [BLENDER]',
        },
        results: [
          {
            engineName: 'Google 翻译',
            translated: 'that one (full)',
            sourceTier: 'Online Fallback',
          },
        ],
      };
    });

    render(<SearchPanel settings={DEFAULT_SETTINGS} />);

    const input = screen.getByPlaceholderText(/输入词条、CG 材质术语或短语/);
    fireEvent.change(input, { target: { value: '那个' } });
    fireEvent.click(screen.getByRole('button', { name: /查询词条/ }));

    // Stage-0 闪电快通道先秒出上屏
    await waitFor(() => {
      expect(screen.getAllByText('that one (⚡)').length).toBeGreaterThanOrEqual(1);
    });

    // Stage-1 完整结果到达后无缝升级
    await waitFor(() => {
      expect(screen.getAllByText('that one (full)').length).toBeGreaterThanOrEqual(1);
    });
  });
});
