import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import {
  DualPaneTranslator,
  SUPPORTED_LANGUAGES,
  MULTILANG_MATRIX_OPTIONS,
  DEFAULT_MULTILANG_TARGETS,
  buildMultiLangI18nJson,
  buildMultiLangMarkdownTable,
  resolveBackTranslateTargetLang,
} from '../components/MainWindow/DualPaneTranslator';
import {
  LanguageDropdown,
  RECENT_LANGS_STORAGE_KEY,
} from '../components/MainWindow/LanguageDropdown';
import { TranslationStyleDropdown } from '../components/MainWindow/TranslationStyleDropdown';
import { CascadingModelSelect } from '../components/MainWindow/CascadingModelSelect';
import { diffTokens } from '../services/textDiffHighlight';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import * as ttsService from '../services/tts';
import type { LlmConfig, UniversalTranslationResponse } from '../services/types';

function makeResponse(
  original: string,
  translated: string,
  engineName = 'Google 翻译',
  sourceTier = 'Online Fallback',
): UniversalTranslationResponse {
  return {
    original,
    detectedLang: 'en',
    mainTranslation: translated,
    engines: [{ engineName, translated, sourceTier }],
  };
}

describe('Wave 5 Translator Cockpit — 纯函数辅助校验', () => {
  it('buildMultiLangI18nJson 与 buildMultiLangMarkdownTable 正确生成标准导出内容', () => {
    const results = {
      'zh-CN': { status: 'done' as const, translated: '次表面散射' },
      en: { status: 'done' as const, translated: 'Subsurface Scattering' },
      ja: { status: 'done' as const, translated: 'サブサーフェス・スキャタリング' },
    };
    const jsonRaw = buildMultiLangI18nJson('Subsurface Scattering', ['zh-CN', 'en', 'ja'], results);
    const parsed = JSON.parse(jsonRaw);
    expect(parsed.source).toBe('Subsurface Scattering');
    expect(parsed.translations).toEqual({
      'zh-CN': '次表面散射',
      en: 'Subsurface Scattering',
      ja: 'サブサーフェス・スキャタリング',
    });

    const md = buildMultiLangMarkdownTable('Subsurface Scattering', ['zh-CN', 'en', 'ja'], results);
    expect(md).toContain('| 语种 | 代码 | 译文 |');
    expect(md).toContain('| 简体中文 | `zh-CN` | 次表面散射 |');
    expect(md).toContain('| 日本語 | `ja` | サブサーフェス・スキャタリング |');
  });

  it('resolveBackTranslateTargetLang 自动推断源语种', () => {
    expect(resolveBackTranslateTargetLang('de', undefined, 'Hallo Welt', 'zh-CN')).toBe('de');
    expect(resolveBackTranslateTargetLang('auto', 'en', 'Hello world', 'zh-CN')).toBe('en');
    expect(resolveBackTranslateTargetLang('auto', undefined, '你好世界', 'en')).toBe('zh-CN');
    expect(resolveBackTranslateTargetLang('auto', undefined, '12345', 'zh-CN')).toBe('en');
  });
});

describe('Wave 5 DualPaneTranslator — 多语种并发广播与回译语义保真校验', () => {
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: writeTextMock,
        readText: vi.fn().mockResolvedValue(''),
      },
    });
    vi.spyOn(tauriService, 'cmdGetCustomGlossary').mockResolvedValue([]);
    vi.spyOn(tauriService, 'cmdTranslatePhrasesStyled').mockResolvedValue([]);
    vi.spyOn(tauriService, 'saveTranslationHistory').mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('默认态保持仅 1 个 textbox，展开多语种广播面板后支持选语种、并发译出、朗读/复制、导出 i18n JSON 与复制 Markdown 多语表', async () => {
    const speakSpy = vi.spyOn(ttsService, 'speakText').mockImplementation(() => {});
    const translateMap: Record<string, string> = {
      'zh-CN': '猫步翻译控制台',
      en: 'Catwalk Translator Cockpit',
      ja: 'キャットウォーク翻訳コックピット',
      de: 'Catwalk-Übersetzercockpit',
    };

    const translateSpy = vi
      .spyOn(tauriService, 'cmdUniversalTranslate')
      .mockImplementation(async (req): Promise<UniversalTranslationResponse> => {
        const text = translateMap[req.targetLang] || `[${req.targetLang}] ${req.text}`;
        return {
          original: req.text,
          detectedLang: 'en',
          mainTranslation: text,
          engines: [
            {
              engineName: 'Google 翻译',
              translated: text,
              sourceTier: 'Google',
            },
          ],
        };
      });

    render(
      <DualPaneTranslator
        settings={DEFAULT_SETTINGS}
        initialText="Catwalk Translator Cockpit"
      />
    );

    // 锁定不变量：默认态仅 1 个 role="textbox"
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.queryByTestId('multilang-matrix-panel')).not.toBeInTheDocument();

    // 开启多语种广播面板
    const toggleBtn = screen.getByTestId('multilang-matrix-toggle');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleBtn);

    const panel = screen.getByTestId('multilang-matrix-panel');
    expect(panel).toBeInTheDocument();
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    // 验证 9 语种胶囊完整挂载且默认勾选 3 语种
    expect(MULTILANG_MATRIX_OPTIONS).toHaveLength(9);
    for (const opt of MULTILANG_MATRIX_OPTIONS) {
      const chip = within(panel).getByTestId(`multilang-chip-${opt.code}`);
      expect(chip).toHaveAttribute(
        'aria-pressed',
        DEFAULT_MULTILANG_TARGETS.includes(opt.code) ? 'true' : 'false'
      );
    }

    const runBtn = within(panel).getByTestId('multilang-run-btn');
    expect(runBtn).toHaveTextContent('⚡ 一键并发译出 3 语种');

    // 追加勾选德语 -> 变为 4 语种
    fireEvent.click(within(panel).getByTestId('multilang-chip-de'));
    expect(runBtn).toHaveTextContent('⚡ 一键并发译出 4 语种');

    // 点击并发翻译
    translateSpy.mockClear();
    fireEvent.click(runBtn);

    await waitFor(() => {
      expect(within(panel).getByTestId('multilang-card-de')).toHaveTextContent(
        'Catwalk-Übersetzercockpit'
      );
      expect(within(panel).getByTestId('multilang-card-ja')).toHaveTextContent(
        'キャットウォーク翻訳コックピット'
      );
      expect(within(panel).getByTestId('multilang-card-zh-CN')).toHaveTextContent(
        '猫步翻译控制台'
      );
    });

    // 验证对 4 门语种均发起了并发翻译调用
    const calledTargetLangs = translateSpy.mock.calls.map((c) => c[0].targetLang);
    expect(calledTargetLangs).toEqual(expect.arrayContaining(['zh-CN', 'en', 'ja', 'de']));

    // 单卡复制与 🔊 朗读
    fireEvent.click(within(panel).getByTestId('multilang-copy-ja'));
    expect(writeTextMock).toHaveBeenCalledWith('キャットウォーク翻訳コックピット');

    fireEvent.click(within(panel).getByTestId('multilang-speak-ja'));
    expect(speakSpy).toHaveBeenCalledWith(
      'キャットウォーク翻訳コックピット',
      expect.objectContaining({ lang: 'ja-JP' })
    );

    // 复制 Markdown 多语表
    writeTextMock.mockClear();
    fireEvent.click(within(panel).getByTestId('multilang-copy-md-btn'));
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    const copiedMd = writeTextMock.mock.calls[0][0] as string;
    expect(copiedMd).toContain('| 日本語 | `ja` | キャットウォーク翻訳コックピット |');
    expect(copiedMd).toContain('| 德语 | `de` | Catwalk-Übersetzercockpit |');

    // 导出 i18n JSON（通过回退剪贴板路径验证内容完整性）
    const origCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: undefined,
    });
    writeTextMock.mockClear();
    try {
      fireEvent.click(within(panel).getByTestId('multilang-export-json-btn'));
      expect(writeTextMock).toHaveBeenCalledTimes(1);
      const exportedJson = JSON.parse(writeTextMock.mock.calls[0][0] as string);
      expect(exportedJson.source).toBe('Catwalk Translator Cockpit');
      expect(exportedJson.translations.ja).toBe('キャットウォーク翻訳コックピット');
      expect(exportedJson.translations.de).toBe('Catwalk-Übersetzercockpit');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: origCreateObjectURL,
      });
    }
  });

  it('原文被替换后清除旧矩阵结果，并忽略仍在进行的请求', async () => {
    let finishJapanese!: (response: UniversalTranslationResponse) => void;
    const pendingJapanese = new Promise<UniversalTranslationResponse>((resolve) => {
      finishJapanese = resolve;
    });
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockImplementation(async (req) => {
      if (req.targetLang === 'ja') return pendingJapanese;
      return makeResponse(req.text, req.text === 'Old source' ? '旧译文' : '新译文');
    });

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Old source" />);
    fireEvent.click(screen.getByTestId('multilang-matrix-toggle'));
    fireEvent.click(screen.getByTestId('multilang-run-btn'));
    const chineseCard = screen.getByTestId('multilang-card-zh-CN');
    await within(chineseCard).findByText('旧译文');
    expect(screen.getByTestId('multilang-export-json-btn')).toBeEnabled();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New source' } });
    expect(chineseCard).not.toHaveTextContent('旧译文');
    expect(screen.getByTestId('multilang-export-json-btn')).toBeDisabled();
    expect(screen.getByTestId('multilang-run-btn')).toBeEnabled();

    await act(async () => finishJapanese(makeResponse('Old source', '前の結果')));
    expect(screen.getByTestId('multilang-card-ja')).not.toHaveTextContent('前の結果');
    expect(screen.getByTestId('multilang-export-json-btn')).toBeDisabled();
  });

  it('多语种广播拒绝失败占位文本，下次运行可重试成功', async () => {
    let japaneseRequests = 0;
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockImplementation(async (req) => {
      if (req.targetLang === 'ja') {
        japaneseRequests += 1;
        return japaneseRequests === 1
          ? makeResponse(req.text, req.text, 'Google 翻译', '翻译失败·点击重试')
          : makeResponse(req.text, '正常な翻訳');
      }
      return {
        original: req.text,
        detectedLang: 'en',
        mainTranslation: '⚠️ 未开启任何翻译源或网络未连接，请在「系统设置」中开启本地词库或在线翻译引擎。',
        engines: [],
      };
    });

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Source text" />);
    fireEvent.click(screen.getByTestId('multilang-matrix-toggle'));
    const run = screen.getByTestId('multilang-run-btn');
    fireEvent.click(run);
    const japaneseCard = within(screen.getByTestId('multilang-card-ja'));
    await japaneseCard.findByText('未返回有效译文');
    expect(japaneseCard.getByTestId('multilang-copy-ja')).toBeDisabled();
    expect(screen.getByTestId('multilang-export-json-btn')).toBeDisabled();

    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await japaneseCard.findByText('正常な翻訳');
    expect(japaneseRequests).toBe(2);
    expect(screen.getByTestId('multilang-export-json-btn')).toBeEnabled();
  });

  it('译文非空时支持回译校验，并展示由 diffTokens 计算的文本相似度', async () => {
    const sourceSentence = 'Adjust subsurface scattering shader parameters.';
    const zhTranslation = '调整次表面散射着色器参数。';
    const backTranslatedSentence = 'Adjust subsurface scattering material parameters.';
    const expectedSimilarity = diffTokens(sourceSentence, backTranslatedSentence).similarity;

    const translateSpy = vi
      .spyOn(tauriService, 'cmdUniversalTranslate')
      .mockImplementation(async (req): Promise<UniversalTranslationResponse> => {
        if (req.targetLang === 'en') {
          return {
            original: req.text,
            detectedLang: 'zh-CN',
            mainTranslation: backTranslatedSentence,
            engines: [
              {
                engineName: 'Google 翻译',
                translated: backTranslatedSentence,
                sourceTier: 'Google',
              },
            ],
          };
        }
        return {
          original: req.text,
          detectedLang: 'en',
          mainTranslation: zhTranslation,
          engines: [
            {
              engineName: 'Google 翻译',
              translated: zhTranslation,
              sourceTier: 'Google',
            },
          ],
        };
      });

    render(
      <DualPaneTranslator
        settings={DEFAULT_SETTINGS}
        initialText={sourceSentence}
      />
    );

    const backBtn = await screen.findByTestId('back-translate-btn');
    expect(backBtn).toBeInTheDocument();
    expect(screen.queryByTestId('back-translate-card')).not.toBeInTheDocument();

    fireEvent.click(backBtn);

    const card = await screen.findByTestId('back-translate-card');
    await waitFor(() => {
      expect(within(card).getByTestId('back-translate-text')).toHaveTextContent(
        backTranslatedSentence
      );
    });

    const fidelityBadge = within(card).getByTestId('back-translate-fidelity-badge');
    expect(fidelityBadge).toHaveTextContent(`文本相似度 ${expectedSimilarity}%`);

    // 确认回译调用将中文译文反向翻译回英文
    const backCall = translateSpy.mock.calls.find((c) => c[0].targetLang === 'en');
    expect(backCall).toBeDefined();
    expect(backCall?.[0].text).toBe(zhTranslation);
    expect(backCall?.[0].sourceLang).toBe('zh-CN');
  });

  it('回译只在收到有效译文时显示相似度', async () => {
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockImplementation(async (req) =>
      req.targetLang === 'en'
        ? makeResponse(req.text, req.text, 'Google 翻译', 'Online (Retry)')
        : makeResponse(req.text, '初始译文')
    );

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Source text" />);
    fireEvent.click(await screen.findByTestId('back-translate-btn'));
    const card = within(screen.getByTestId('back-translate-card'));
    await card.findByText('回译未返回有效文本');
    expect(card.queryByTestId('back-translate-fidelity-badge')).not.toBeInTheDocument();
  });

  it('切换当前译文时丢弃旧回译请求', async () => {
    let finishBackTranslation!: (response: UniversalTranslationResponse) => void;
    const pendingBackTranslation = new Promise<UniversalTranslationResponse>((resolve) => {
      finishBackTranslation = resolve;
    });
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockImplementation(async (req) => {
      if (req.targetLang === 'en') return pendingBackTranslation;
      const response = makeResponse(req.text, '第一种译文');
      response.engines.push({ engineName: 'Bing', translated: '第二种译文', sourceTier: 'Online Fallback' });
      return response;
    });

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="Source text" />);
    fireEvent.click(await screen.findByTestId('back-translate-btn'));
    expect(screen.getByTestId('back-translate-card')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Bing - 点击固定为此渠道优先显示'));
    expect(screen.queryByTestId('back-translate-card')).not.toBeInTheDocument();
    await act(async () => finishBackTranslation(makeResponse('第一种译文', 'Previous text')));
    expect(screen.queryByTestId('back-translate-card')).not.toBeInTheDocument();
    expect(screen.getByTestId('back-translate-btn')).toBeEnabled();
  });
});

describe('Wave 5 下拉组件精雕 — LanguageDropdown / TranslationStyleDropdown / CascadingModelSelect', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('LanguageDropdown 在 localStorage 记录最近 4 门语种、顶部展示快捷胶囊并支持 ↑/↓/Enter 键盘导航', () => {
    const handleChange = vi.fn();
    const langOptions = SUPPORTED_LANGUAGES.filter((l) => l.code !== 'auto');

    // 预置 3 门历史最近语种
    localStorage.setItem(RECENT_LANGS_STORAGE_KEY, JSON.stringify(['ja', 'de', 'fr']));

    render(
      <LanguageDropdown
        label="目标语言"
        value="zh-CN"
        options={langOptions}
        onChange={handleChange}
      />
    );

    // 展开下拉菜单
    fireEvent.click(screen.getByTitle('目标语言'));

    // 顶部展示最近语种胶囊
    const recentContainer = screen.getByTestId('lang-recent-chips');
    expect(recentContainer).toBeInTheDocument();
    expect(within(recentContainer).getByTestId('lang-recent-chip-ja')).toBeInTheDocument();
    expect(within(recentContainer).getByTestId('lang-recent-chip-de')).toBeInTheDocument();
    expect(within(recentContainer).getByTestId('lang-recent-chip-fr')).toBeInTheDocument();

    // 验证键盘 ↓ ↓ ↑ Enter 导航选中第 2 项（索引 1：zh-TW）
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    fireEvent.keyDown(document, { key: 'Enter' });

    expect(handleChange).toHaveBeenCalledWith('zh-TW');
    const storedAfterEnter = JSON.parse(localStorage.getItem(RECENT_LANGS_STORAGE_KEY) || '[]');
    expect(storedAfterEnter).toEqual(['zh-TW', 'ja', 'de', 'fr']);

    // 再选第 5 门语种（ko），校验最多保留 4 门且去重前置
    fireEvent.click(screen.getByTitle('目标语言'));
    fireEvent.click(screen.getByText('韩语 (한국어)'));
    const storedMax4 = JSON.parse(localStorage.getItem(RECENT_LANGS_STORAGE_KEY) || '[]');
    expect(storedMax4).toHaveLength(4);
    expect(storedMax4).toEqual(['ko', 'zh-TW', 'ja', 'de']);
  });

  it('TranslationStyleDropdown 统一采用 var(--accent) 选中与悬停高亮令牌', () => {
    const onChange = vi.fn();
    render(<TranslationStyleDropdown value="terminology" onChange={onChange} />);

    fireEvent.click(screen.getByText('术语优先'));
    const matches = screen.getAllByText('术语优先');
    const selectedOption = matches[matches.length - 1].closest('button');
    expect(selectedOption).toHaveAttribute('data-selected', 'true');
    expect(selectedOption?.getAttribute('style')).toContain('var(--accent-soft)');
  });

  it('CascadingModelSelect 仅在展开时挂载跨厂商模型检索框，支持秒搜直选与清空恢复二级飞出', () => {
    const vendorGroups = [
      {
        vendor: 'DeepSeek',
        models: [
          {
            id: 'ds-v3',
            provider: 'DeepSeek',
            model: 'deepseek-chat',
            apiKey: 'k1',
            endpoint: 'https://api.deepseek.com',
          } as LlmConfig,
          {
            id: 'ds-r1',
            provider: 'DeepSeek',
            model: 'deepseek-reasoner',
            apiKey: 'k1',
            endpoint: 'https://api.deepseek.com',
          } as LlmConfig,
        ],
      },
      {
        vendor: 'Google Gemini',
        models: [
          {
            id: 'gemini-flash',
            provider: 'Custom',
            model: 'gemini-2.5-flash',
            apiKey: 'k2',
            endpoint: 'https://gateway.ai/google',
          } as LlmConfig,
        ],
      },
      {
        vendor: 'Ollama (本地私有化)',
        models: [
          {
            id: 'ollama-qwen',
            provider: 'Ollama',
            model: 'qwen2.5:7b',
            apiKey: '',
            endpoint: 'http://localhost:11434',
          } as LlmConfig,
        ],
      },
    ];
    const getKey = (cfg: Partial<LlmConfig>) => cfg.id || cfg.model || '';
    const onSelectModel = vi.fn();

    render(
      <CascadingModelSelect
        activeVendor="DeepSeek"
        activeModelLabel="deepseek-chat"
        activeModelKey="ds-v3"
        vendorGroups={vendorGroups}
        onSelectModel={onSelectModel}
        getConfigKey={getKey}
      />
    );

    // 未展开时严禁挂载搜索框
    expect(screen.queryByTestId('cascading-model-search')).not.toBeInTheDocument();

    // 展开后挂载搜索框，且原有一级厂商列表正常可见
    fireEvent.click(screen.getByTestId('cascading-trigger'));
    const searchInput = screen.getByTestId('cascading-model-search');
    expect(searchInput).toBeInTheDocument();
    expect(screen.getByTestId('cascading-vendor-DeepSeek')).toBeInTheDocument();

    // 键入跨厂商关键词 "qwen"，筛选出 Ollama 模型并一键选中
    fireEvent.change(searchInput, { target: { value: 'qwen' } });
    expect(screen.queryByTestId('cascading-vendor-DeepSeek')).not.toBeInTheDocument();
    const matchedItem = screen.getByTestId('cascading-search-item-ollama-qwen');
    expect(matchedItem).toHaveTextContent('qwen2.5:7b');
    expect(matchedItem).toHaveTextContent('Ollama (本地私有化)');

    fireEvent.click(matchedItem);
    expect(onSelectModel).toHaveBeenCalledWith(vendorGroups[2].models[0]);
    expect(screen.queryByTestId('cascading-menu')).not.toBeInTheDocument();

    // 重新展开，搜索后再清空恢复原有一二级飞出交互
    fireEvent.click(screen.getByTestId('cascading-trigger'));
    const searchInput2 = screen.getByTestId('cascading-model-search');
    fireEvent.change(searchInput2, { target: { value: 'gemini' } });
    expect(screen.getByTestId('cascading-search-item-gemini-flash')).toBeInTheDocument();

    fireEvent.change(searchInput2, { target: { value: '' } });
    const dsVendorRow = screen.getByTestId('cascading-vendor-DeepSeek');
    fireEvent.mouseEnter(dsVendorRow);
    expect(screen.getByTestId('cascading-flyout')).toBeInTheDocument();
    expect(screen.getByTestId('cascading-model-ds-r1')).toBeInTheDocument();
  });
});
