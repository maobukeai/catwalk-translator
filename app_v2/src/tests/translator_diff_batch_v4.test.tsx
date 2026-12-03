import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { diffTokens, tokenizeForDiff } from '../services/textDiffHighlight';
import {
  DualPaneTranslator,
  compactWhitespace,
  TRANSLATOR_SNIPPETS_STORAGE_KEY,
  DEFAULT_TRANSLATOR_SNIPPETS,
} from '../components/MainWindow/DualPaneTranslator';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import * as ttsService from '../services/tts';
import type { UniversalTranslationResponse } from '../services/types';

function makeMultiEngineResponse(original: string): UniversalTranslationResponse {
  return {
    original,
    detectedLang: 'en',
    mainTranslation: '调整次表面散射材质参数。',
    engines: [
      {
        engineName: 'Google 翻译',
        translated: '调整次表面散射材质参数。',
        sourceTier: 'Google',
      },
      {
        engineName: 'DeepSeek AI',
        translated: '微调次表面散射着色器参数！',
        sourceTier: 'LLM API',
      },
      {
        engineName: 'Bing 翻译',
        translated: '调整次表面散射材质设置。',
        sourceTier: 'Bing',
      },
    ],
  };
}

describe('textDiffHighlight 纯函数测试（中英文混排词/字级 LCS Diff 与相似度）', () => {
  it('相同文本返回 100% 相似度与单一 same 片段', () => {
    const res = diffTokens('次表面散射 Subsurface 2.0', '次表面散射 Subsurface 2.0');
    expect(res.similarity).toBe(100);
    expect(res.tokens).toEqual([{ type: 'same', text: '次表面散射 Subsurface 2.0' }]);
  });

  it('中文按逐字切分并精确标出增删改，且可无损重组原文与候选译文', () => {
    const base = '调整次表面散射材质参数。';
    const candidate = '微调次表面散射着色器参数！';
    const res = diffTokens(base, candidate);

    expect(res.similarity).toBeGreaterThan(45);
    expect(res.similarity).toBeLessThan(90);

    const reconstructedBase = res.tokens
      .filter((t) => t.type !== 'added')
      .map((t) => t.text)
      .join('');
    const reconstructedCand = res.tokens
      .filter((t) => t.type !== 'removed')
      .map((t) => t.text)
      .join('');
    expect(reconstructedBase).toBe(base);
    expect(reconstructedCand).toBe(candidate);

    expect(res.tokens.some((t) => t.type === 'same' && t.text.includes('次表面散射'))).toBe(true);
    expect(res.tokens.some((t) => t.type === 'removed' && t.text.includes('材质'))).toBe(true);
    expect(res.tokens.some((t) => t.type === 'added' && t.text.includes('着色器'))).toBe(true);
  });

  it('英文与版本号按完整词分词、标点独立切分', () => {
    expect(tokenizeForDiff('Enable PBR v2.5!')).toEqual([
      'Enable',
      ' ',
      'PBR',
      ' ',
      'v2.5',
      '!',
    ]);

    const res = diffTokens('Enable PBR shader v2.0.', 'Enable advanced PBR shader v2.5!');
    expect(res.similarity).toBeGreaterThan(50);
    expect(res.similarity).toBeLessThan(90);
    expect(res.tokens.some((t) => t.type === 'added' && t.text.includes('advanced'))).toBe(true);
    expect(res.tokens.some((t) => t.type === 'removed' && t.text.includes('v2.0'))).toBe(true);
    expect(res.tokens.some((t) => t.type === 'added' && t.text.includes('v2.5'))).toBe(true);
  });

  it('空串与完全不相关文本边界安全返回 0 或 100 相似度', () => {
    expect(diffTokens('', '')).toEqual({ tokens: [], similarity: 100 });
    expect(diffTokens('Hello', '')).toEqual({
      tokens: [{ type: 'removed', text: 'Hello' }],
      similarity: 0,
    });
    expect(diffTokens('', '你好')).toEqual({
      tokens: [{ type: 'added', text: '你好' }],
      similarity: 0,
    });
    const disjoint = diffTokens('alpha beta', '完全不同');
    expect(disjoint.similarity).toBe(0);
  });

  it('compactWhitespace 正确压缩多余连续空行与行内全角/半角空格', () => {
    const raw = '  First    line \t  here  \r\n\r\n\r\n\r\n   第二段\u3000\u3000测试   \n   \n   \nThird  line ';
    expect(compactWhitespace(raw)).toBe('First line here\n\n第二段 测试\n\nThird line');
  });
});

describe('DualPaneTranslator Wave 4：多源差异高亮与一键采纳、编号双语精读、压缩空行与常用短语浮层', () => {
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
    vi.useRealTimers();
  });

  it('多引擎对比支持「🔍 差异高亮」词级高亮/相似度徽章与「设为当前译文」一键采纳主译文', async () => {
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeMultiEngineResponse('Adjust subsurface scattering shader parameters.')
    );

    render(
      <DualPaneTranslator
        settings={DEFAULT_SETTINGS}
        initialText="Adjust subsurface scattering shader parameters."
      />
    );

    // 等待多引擎对照区渲染完毕
    const diffToggle = await screen.findByTestId('engine-diff-toggle');
    expect(diffToggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('engine-similarity-badge-1')).not.toBeInTheDocument();

    // 开启差异高亮
    fireEvent.click(diffToggle);
    expect(diffToggle).toHaveAttribute('aria-pressed', 'true');

    // 备选引擎 1、2 应展示相似度徽章与词级差异高亮
    const simBadge1 = screen.getByTestId('engine-similarity-badge-1');
    const simBadge2 = screen.getByTestId('engine-similarity-badge-2');
    expect(simBadge1).toHaveTextContent(/相似度 \d+%/);
    expect(simBadge2).toHaveTextContent(/相似度 \d+%/);

    const diffBody1 = screen.getByTestId('engine-diff-body-1');
    expect(diffBody1.querySelector('[data-diff-type="added"]')).toBeTruthy();
    expect(diffBody1.querySelector('[data-diff-type="removed"]')).toBeTruthy();

    // 点击第一张备选引擎卡片的「设为当前译文」按钮
    const adoptBtn0 = screen.getByTestId('adopt-engine-btn-0');
    expect(adoptBtn0).toHaveTextContent('设为当前译文');
    fireEvent.click(adoptBtn0);

    // DeepSeek 译文升为主译文，卡片显示已采纳反馈，原主引擎（Google）变为备选并可重新采纳
    await waitFor(() => {
      expect(screen.getAllByText('微调次表面散射着色器参数！').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getByText('已采纳为主译文')).toBeInTheDocument();
    expect(screen.getByTestId('engine-similarity-badge-0')).toHaveTextContent(/相似度 \d+%/);

    // 关闭差异高亮后恢复普通译文展示
    fireEvent.click(diffToggle);
    expect(diffToggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('engine-similarity-badge-0')).not.toBeInTheDocument();
  });

  it('原文支持「压缩空行」一键收敛，译文双语模式展示编号 #1/#2 对齐精读卡、悬停联动、单段朗读与复制双语段', async () => {
    const speakSpy = vi.spyOn(ttsService, 'speakText').mockImplementation(() => {});
    const translateSpy = vi
      .spyOn(tauriService, 'cmdUniversalTranslate')
      .mockResolvedValue({
        original: 'First paragraph text\n\nSecond paragraph text',
        detectedLang: 'en',
        mainTranslation: '第一段译文内容。\n\n第二段译文内容。',
        engines: [
          {
            engineName: 'Google 翻译',
            translated: '第一段译文内容。\n\n第二段译文内容。',
            sourceTier: 'Google',
          },
        ],
      });

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);
    const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;

    // 保留占位符红线
    expect(textarea.placeholder).toContain('直接拖入图片、按 Ctrl+V 粘贴图片翻译');

    // 输入包含多余空格与连续空行的文本并点击压缩空行
    fireEvent.change(textarea, {
      target: { value: '  First   paragraph   text \n\n\n\n  Second   paragraph  text  ' },
    });
    const compactBtn = screen.getByTestId('compact-whitespace-btn');
    fireEvent.click(compactBtn);

    expect(textarea.value).toBe('First paragraph text\n\nSecond paragraph text');
    await waitFor(() => {
      expect(translateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'First paragraph text\n\nSecond paragraph text' })
      );
    });

    // 切换至编号双语对齐精读视图
    const bilingualToggle = await screen.findByTestId('bilingual-view-toggle');
    fireEvent.click(bilingualToggle);

    const alignedCards = screen.getAllByTestId('bilingual-aligned-pair');
    expect(alignedCards).toHaveLength(2);
    expect(alignedCards[0]).toHaveTextContent('#1');
    expect(alignedCards[0]).toHaveTextContent('First paragraph text');
    expect(alignedCards[0]).toHaveTextContent('第一段译文内容。');
    expect(alignedCards[1]).toHaveTextContent('#2');
    expect(alignedCards[1]).toHaveTextContent('Second paragraph text');
    expect(alignedCards[1]).toHaveTextContent('第二段译文内容。');

    // 悬停联动高亮状态切换
    expect(alignedCards[0]).toHaveAttribute('data-hovered', 'false');
    fireEvent.mouseEnter(alignedCards[0]);
    expect(alignedCards[0]).toHaveAttribute('data-hovered', 'true');
    fireEvent.mouseLeave(alignedCards[0]);
    expect(alignedCards[0]).toHaveAttribute('data-hovered', 'false');

    // 单段朗读本段
    fireEvent.click(screen.getByTestId('speak-bilingual-pair-0'));
    expect(speakSpy).toHaveBeenCalledWith(
      '第一段译文内容。',
      expect.objectContaining({ lang: 'zh-CN' })
    );

    // 单段复制双语段（原文 + 译文）
    fireEvent.click(screen.getByTestId('copy-bilingual-both-1'));
    expect(writeTextMock).toHaveBeenCalledWith('Second paragraph text\n第二段译文内容。');

    // 保留仅复制单段译文按钮
    fireEvent.click(screen.getByTestId('copy-bilingual-pair-1'));
    expect(writeTextMock).toHaveBeenLastCalledWith('第二段译文内容。');
  });

  it('默认态仅存在 1 个 textbox，点击「📌 常用短语」后挂载浮层，支持预置模板填入、收藏当前原文与删除持久化', async () => {
    vi.spyOn(tauriService, 'cmdUniversalTranslate').mockResolvedValue(
      makeMultiEngineResponse('template')
    );

    render(<DualPaneTranslator settings={DEFAULT_SETTINGS} initialText="" />);

    // 核心不变量：默认态不挂载多余 textbox 与短语浮层
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.queryByTestId('translator-snippets-popover')).not.toBeInTheDocument();

    // 打开常用短语浮层，校验预置 3 条模板
    const snippetsBtn = screen.getByTestId('translator-snippets-btn');
    fireEvent.click(snippetsBtn);

    const popover = screen.getByTestId('translator-snippets-popover');
    expect(popover).toBeInTheDocument();
    expect(within(popover).getByTestId('snippet-item-0')).toHaveTextContent(
      DEFAULT_TRANSLATOR_SNIPPETS[0].title
    );
    expect(within(popover).getByTestId('snippet-item-1')).toHaveTextContent(
      DEFAULT_TRANSLATOR_SNIPPETS[1].title
    );
    expect(within(popover).getByTestId('snippet-item-2')).toHaveTextContent(
      DEFAULT_TRANSLATOR_SNIPPETS[2].title
    );

    // 点击第 1 条预置模板，自动填入原文框并收起浮层
    fireEvent.click(within(popover).getByText(DEFAULT_TRANSLATOR_SNIPPETS[0].title));
    const textarea = screen.getByLabelText('原文输入') as HTMLTextAreaElement;
    expect(textarea.value).toBe(DEFAULT_TRANSLATOR_SNIPPETS[0].content);
    expect(screen.queryByTestId('translator-snippets-popover')).not.toBeInTheDocument();

    // 输入新原文并收藏为自定义短语
    fireEvent.change(textarea, { target: { value: 'Please review the shader graph pull request.' } });
    fireEvent.click(snippetsBtn);

    const reopened = screen.getByTestId('translator-snippets-popover');
    const titleInput = within(reopened).getByTestId('snippet-title-input') as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: '着色器 PR 评审' } });
    fireEvent.click(within(reopened).getByTestId('save-current-snippet-btn'));

    expect(within(reopened).getByTestId('snippet-item-0')).toHaveTextContent('着色器 PR 评审');

    // 验证 localStorage 持久化
    const storedAfterAdd = JSON.parse(
      localStorage.getItem(TRANSLATOR_SNIPPETS_STORAGE_KEY) || '[]'
    );
    expect(storedAfterAdd).toHaveLength(4);
    expect(storedAfterAdd[0].title).toBe('着色器 PR 评审');
    expect(storedAfterAdd[0].content).toBe('Please review the shader graph pull request.');

    // 删除刚新增的短语并验证持久化更新
    fireEvent.click(within(reopened).getByTestId('delete-snippet-btn-0'));
    expect(within(reopened).queryByText('着色器 PR 评审')).not.toBeInTheDocument();

    const storedAfterDelete = JSON.parse(
      localStorage.getItem(TRANSLATOR_SNIPPETS_STORAGE_KEY) || '[]'
    );
    expect(storedAfterDelete).toHaveLength(3);
  });
});
