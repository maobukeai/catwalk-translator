import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { AiChatPanel } from '../components/MainWindow/AiChatPanel';
import { PinChatView, PIN_CHAT_SESSION_KEY } from '../components/Pin/PinChatView';
import { useSettingsStore } from '../stores/useSettingsStore';
import * as tauriService from '../services/tauri';
import { speakText } from '../services/tts';

vi.mock('../services/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tauri')>();
  return {
    ...actual,
    cmdChatLlmStream: vi.fn(),
    cmdChatLlm: vi.fn(),
    cmdCancelChatStream: vi.fn(async () => undefined),
    cmdShowMainWindow: vi.fn(async () => undefined),
  };
});

vi.mock('../services/tts', () => ({
  speakText: vi.fn(),
  stopSpeech: vi.fn(),
  detectSpeechLang: vi.fn(() => 'zh-CN'),
}));

const MOCK_LLM = {
  id: 'llm_deepseek_pro',
  provider: 'DeepSeek',
  apiKey: 'sk-test-ai-studio-pro',
  model: 'deepseek-chat',
  endpoint: 'https://api.deepseek.com/v1',
  enabled: true,
};

describe('AI Studio Pro v3 Upgrade Suite', () => {
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        llmConfig: MOCK_LLM,
        llmConfigs: [MOCK_LLM],
      },
    });

    writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('enforces single textbox redline & no <aside> on initial render', () => {
    const { container } = render(<AiChatPanel />);
    expect(container.querySelector('aside')).toBeNull();
    const textboxes = screen.getAllByRole('textbox');
    expect(textboxes).toHaveLength(1);
    expect(screen.getByRole('textbox').tagName).toBe('TEXTAREA');
    expect(screen.queryByTestId('aichat-search-input')).toBeNull();
    expect(screen.queryByTestId('aichat-session-search')).toBeNull();
    expect(screen.queryByTestId('aichat-custom-preset-form')).toBeNull();
  });

  it('renders rich Markdown: headings, ordered lists, blockquotes, horizontal rules, and GFM tables with copy', async () => {
    const markdownReply = [
      '# 渲染管线对比',
      '## 核心指标',
      '### PBR 材质要点',
      '> 金属度工作流使用 Albedo 与 Metallic 控制反射特性。',
      '---',
      '1. 计算法线分布函数 NDF',
      '2. 叠加几何遮蔽项 G',
      '',
      '| 通道 | 含义 | 推荐范围 |',
      '| :--- | :---: | ---: |',
      '| Roughness | 粗糙度 | `0.0 - 1.0` |',
      '| Metallic | 金属度 | **0 或 1** |',
    ].join('\n');

    vi.mocked(tauriService.cmdChatLlmStream).mockResolvedValueOnce(markdownReply);

    const { container } = render(<AiChatPanel />);
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: '请总结 PBR 通道' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(screen.getByTestId('chat-md-table')).toBeInTheDocument();
    });

    // Headings
    expect(screen.getByRole('heading', { level: 1, name: '渲染管线对比' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '核心指标' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'PBR 材质要点' })).toBeInTheDocument();

    // Blockquote & HR & Ordered list
    expect(container.querySelector('blockquote')?.textContent).toContain('金属度工作流');
    expect(container.querySelector('hr')).not.toBeNull();
    const olItems = container.querySelectorAll('ol li');
    expect(olItems).toHaveLength(2);
    expect(olItems[0].textContent).toContain('计算法线分布函数 NDF');

    // GFM Table wrapped in overflow-x-auto glass container + copy button
    const tableWrapper = screen.getByTestId('chat-md-table');
    expect(tableWrapper.className).toContain('overflow-x-auto');
    expect(within(tableWrapper).getByText('Roughness')).toBeInTheDocument();
    expect(within(tableWrapper).getByText('粗糙度')).toBeInTheDocument();
    expect(within(tableWrapper).getByText('0 或 1')).toBeInTheDocument();

    const copyTableBtn = screen.getByTestId('chat-md-table-copy');
    fireEvent.click(copyTableBtn);
    expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining('| Roughness | 粗糙度 |'));
    expect(within(tableWrapper).getByText('已复制')).toBeInTheDocument();
  });

  it('toggles in-chat message search, filters & highlights matches, and unmounts on Escape', () => {
    localStorage.setItem(
      'maobu_chat_sessions_v1',
      JSON.stringify([
        {
          id: 'sess_search_1',
          title: '着色器排查',
          createdAt: Date.now() - 5000,
          updatedAt: Date.now() - 1000,
          messages: [
            { id: 'm1', role: 'user', content: '什么是 Subsurface 散射？', timestamp: '10:00' },
            { id: 'm2', role: 'assistant', content: 'Subsurface 描述光线穿透半透明表面的现象。', timestamp: '10:01' },
            { id: 'm3', role: 'user', content: '那 Anisotropy 各向异性呢？', timestamp: '10:02' },
            { id: 'm4', role: 'assistant', content: '用于表现拉丝金属与头发的高光拉伸。', timestamp: '10:03' },
          ],
        },
      ])
    );

    render(<AiChatPanel />);
    // Default single textbox invariant
    expect(screen.getAllByRole('textbox')).toHaveLength(1);

    // Open search bar
    const searchToggle = screen.getByTestId('aichat-search-toggle');
    expect(searchToggle).toHaveAttribute('title', '搜索当前对话内容');
    fireEvent.click(searchToggle);

    const searchInput = screen.getByTestId('aichat-search-input');
    expect(searchInput).toBeInTheDocument();

    // Filter messages
    fireEvent.change(searchInput, { target: { value: 'Subsurface' } });
    expect(screen.getByTestId('aichat-search-count')).toHaveTextContent('2 / 4');
    expect(screen.queryByText(/拉丝金属/)).toBeNull();
    expect(screen.getAllByTestId('aichat-search-highlight').length).toBeGreaterThanOrEqual(2);

    // Press Escape to close and unmount search input
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(screen.queryByTestId('aichat-search-input')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getByText(/拉丝金属/)).toBeInTheDocument();
  });

  it('supports history drawer search, session pinning persistence, and inline rename', () => {
    const now = Date.now();
    localStorage.setItem(
      'maobu_chat_sessions_v1',
      JSON.stringify([
        {
          id: 'sess_new',
          title: '最新会话 Alpha',
          createdAt: now - 1000,
          updatedAt: now - 1000,
          messages: [{ id: 'u1', role: 'user', content: 'Alpha 内容', timestamp: '10:05' }],
        },
        {
          id: 'sess_old',
          title: '较早会话 Beta',
          createdAt: now - 10000,
          updatedAt: now - 10000,
          messages: [{ id: 'u2', role: 'user', content: 'Beta 内容', timestamp: '09:30' }],
        },
      ])
    );

    const { unmount } = render(<AiChatPanel />);
    fireEvent.click(screen.getByTitle('查看与管理历史对话记录'));

    const drawer = screen.getByTestId('chat-history-drawer');
    const sessionSearch = within(drawer).getByTestId('aichat-session-search');

    // Search filter
    fireEvent.change(sessionSearch, { target: { value: 'Beta' } });
    expect(within(drawer).getByText('较早会话 Beta')).toBeInTheDocument();
    expect(within(drawer).queryByText('最新会话 Alpha')).toBeNull();

    // Clear search
    fireEvent.change(sessionSearch, { target: { value: '' } });
    expect(within(drawer).getByText('最新会话 Alpha')).toBeInTheDocument();

    // Pin older session -> moves to first place and persists
    const oldItem = within(drawer).getByTestId('aichat-session-item-sess_old');
    fireEvent.click(within(oldItem).getByTestId('aichat-session-pin-btn'));

    const itemsAfterPin = drawer.querySelectorAll('[data-testid^="aichat-session-item-"]');
    expect(itemsAfterPin[0].getAttribute('data-testid')).toBe('aichat-session-item-sess_old');
    expect(itemsAfterPin[0].getAttribute('data-pinned')).toBe('true');

    const storedAfterPin = JSON.parse(localStorage.getItem('maobu_chat_sessions_v1') || '[]');
    expect(storedAfterPin[0].id).toBe('sess_old');
    expect(storedAfterPin[0].pinned).toBe(true);

    // Inline rename
    const pinnedItem = within(drawer).getByTestId('aichat-session-item-sess_old');
    fireEvent.click(within(pinnedItem).getByTestId('aichat-session-rename-btn'));
    const renameInput = within(drawer).getByTestId('aichat-session-rename-input');
    fireEvent.change(renameInput, { target: { value: '置顶核心项目讨论' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });

    expect(within(drawer).getByText('置顶核心项目讨论')).toBeInTheDocument();

    // Remount verifies persistence of pinned order & renamed title
    unmount();
    render(<AiChatPanel />);
    fireEvent.click(screen.getByTitle('查看与管理历史对话记录'));
    const drawer2 = screen.getByTestId('chat-history-drawer');
    const itemsReloaded = drawer2.querySelectorAll('[data-testid^="aichat-session-item-"]');
    expect(itemsReloaded[0].getAttribute('data-testid')).toBe('aichat-session-item-sess_old');
    expect(within(drawer2).getByText('置顶核心项目讨论')).toBeInTheDocument();
  });

  it('creates/deletes custom prompt presets and navigates / slash command menu with keyboard', async () => {
    const streamMock = vi.mocked(tauriService.cmdChatLlmStream).mockResolvedValueOnce('はい、承知いたしました。');

    render(<AiChatPanel />);

    // Open custom preset glass form & test inline validation without window.alert
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    fireEvent.click(screen.getByTestId('aichat-custom-preset-btn'));
    const form = screen.getByTestId('aichat-custom-preset-form');
    fireEvent.click(within(form).getByTestId('aichat-custom-preset-save'));
    expect(alertSpy).not.toHaveBeenCalled();
    expect(within(form).getByText(/请填写指令名称/)).toBeInTheDocument();

    fireEvent.change(within(form).getByTestId('aichat-custom-preset-name'), {
      target: { value: '日语敬语润色' },
    });
    fireEvent.change(within(form).getByTestId('aichat-custom-preset-prompt'), {
      target: { value: '请改写为礼貌的日语商务敬语：' },
    });
    fireEvent.click(within(form).getByTestId('aichat-custom-preset-save'));

    // Form closes and persists to localStorage
    expect(screen.queryByTestId('aichat-custom-preset-form')).toBeNull();
    const savedPresets = JSON.parse(localStorage.getItem('catwalk_custom_ai_prompts_v1') || '[]');
    expect(savedPresets).toHaveLength(1);
    expect(savedPresets[0].label).toBe('日语敬语润色');

    // Trigger / slash menu on main textarea
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '/' } });
    const slashMenu = screen.getByTestId('aichat-slash-menu');
    expect(slashMenu).toBeInTheDocument();
    expect(within(slashMenu).getByText('AI 智能翻译')).toBeInTheDocument();
    expect(within(slashMenu).getByText('日语敬语润色')).toBeInTheDocument();

    // Esc hides slash menu
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.queryByTestId('aichat-slash-menu')).toBeNull();

    // Filter with /日语 and navigate + Enter to apply
    fireEvent.change(textarea, { target: { value: '/日语' } });
    const filteredMenu = screen.getByTestId('aichat-slash-menu');
    expect(within(filteredMenu).getByText('日语敬语润色')).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    // Input cleared and custom preset activated
    expect(textarea.value).toBe('');
    expect(screen.queryByTestId('aichat-slash-menu')).toBeNull();
    expect(screen.getByText(/已激活/)).toBeInTheDocument();

    // Send a message -> verifies custom promptPrefix is attached
    fireEvent.change(textarea, { target: { value: '明天见' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(streamMock).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'user',
            content: '请改写为礼貌的日语商务敬语：\n明天见',
          }),
        ]),
        expect.anything(),
        expect.any(Function),
        expect.any(String)
      );
    });

    // Delete custom preset
    const deleteBtn = screen.getByTestId(`aichat-custom-preset-delete-${savedPresets[0].id}`);
    fireEvent.click(deleteBtn);
    expect(JSON.parse(localStorage.getItem('catwalk_custom_ai_prompts_v1') || '[]')).toHaveLength(0);
  });

  it('supports AI answer speakText and dispatch catwalk:open-in-translator', () => {
    localStorage.setItem(
      'maobu_chat_sessions_v1',
      JSON.stringify([
        {
          id: 'sess_actions',
          title: '动作闭环测试',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [
            { id: 'u1', role: 'user', content: '翻译这句话', timestamp: '11:00' },
            { id: 'a1', role: 'assistant', content: 'Ambient Occlusion enhances crevice shadows.', timestamp: '11:01' },
          ],
        },
      ])
    );

    const openTranslatorSpy = vi.fn();
    window.addEventListener('catwalk:open-in-translator', openTranslatorSpy);

    try {
      render(<AiChatPanel />);

      fireEvent.click(screen.getByTestId('aichat-speak-btn'));
      expect(speakText).toHaveBeenCalledWith('Ambient Occlusion enhances crevice shadows.');

      fireEvent.click(screen.getByTestId('aichat-send-to-translator'));
      expect(openTranslatorSpy).toHaveBeenCalledTimes(1);
      const evt = openTranslatorSpy.mock.calls[0][0] as CustomEvent<{ text: string }>;
      expect(evt.detail.text).toBe('Ambient Occlusion enhances crevice shadows.');
    } finally {
      window.removeEventListener('catwalk:open-in-translator', openTranslatorSpy);
    }
  });

  it('upgrades PinChatView with fenced code blocks, rich Markdown, export Markdown, and TTS speak', () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    localStorage.setItem(
      PIN_CHAT_SESSION_KEY,
      JSON.stringify([
        { id: 'pu1', role: 'user', content: '给我一段法线混合代码', timestamp: '12:00' },
        {
          id: 'pa1',
          role: 'assistant',
          content: [
            '## 法线混合要点',
            '> 推荐使用 Reoriented Normal Mapping (RNM)。',
            '- 保留细节高频法线',
            '1. 归一化输入向量',
            '```glsl',
            'vec3 n = normalize(n1 + n2);',
            '```',
          ].join('\n'),
          timestamp: '12:01',
          model: 'deepseek-chat',
        },
      ])
    );

    const { container } = render(<PinChatView contextTerm="Normal Map" />);

    // Locked testids
    expect(screen.getByTestId('pin-chat-view')).toBeInTheDocument();
    expect(screen.getByTestId('pin-chat-input')).toBeInTheDocument();
    expect(screen.getByTestId('context-term-banner')).toBeInTheDocument();

    // Rich Markdown elements in PinChatView
    expect(container.querySelector('h2')?.textContent).toBe('法线混合要点');
    expect(container.querySelector('blockquote')?.textContent).toContain('RNM');
    expect(container.querySelector('ul li')?.textContent).toContain('保留细节高频法线');
    expect(container.querySelector('ol li')?.textContent).toContain('归一化输入向量');

    // Fenced code block + copy button
    const codeCard = screen.getByTestId('pin-chat-code-block');
    expect(within(codeCard).getByText('glsl')).toBeInTheDocument();
    expect(within(codeCard).getByText('vec3 n = normalize(n1 + n2);')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('pin-chat-code-copy'));
    expect(writeTextMock).toHaveBeenCalledWith('vec3 n = normalize(n1 + n2);');
    expect(within(codeCard).getByText(/已复制/)).toBeInTheDocument();

    // TTS speak button on AI message
    fireEvent.click(screen.getByTestId('pin-chat-speak-btn'));
    expect(speakText).toHaveBeenCalledWith(expect.stringContaining('法线混合要点'));

    // Export Markdown button
    const exportBtn = screen.getByTestId('pin-chat-export-btn');
    fireEvent.click(exportBtn);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining('# 悬浮 AI 对话记录'));
    expect(exportBtn).toHaveTextContent('已导出');
  });
});
