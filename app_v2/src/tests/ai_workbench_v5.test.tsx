import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within, cleanup, act } from '@testing-library/react';
import { AiChatPanel } from '../components/MainWindow/AiChatPanel';
import { PinChatView, PIN_CHAT_SESSION_KEY } from '../components/Pin/PinChatView';
import { useSettingsStore } from '../stores/useSettingsStore';
import * as tauriService from '../services/tauri';
import type { LlmConfig } from '../services/types';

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

const MODEL_A: LlmConfig = {
  id: 'llm_deepseek_v5',
  provider: 'DeepSeek',
  apiKey: 'sk-test-deepseek',
  model: 'deepseek-chat',
  endpoint: 'https://api.deepseek.com/v1',
  enabled: true,
};

const MODEL_B: LlmConfig = {
  id: 'llm_openai_v5',
  provider: 'OpenAI',
  apiKey: 'sk-test-openai',
  model: 'gpt-4o',
  endpoint: 'https://api.openai.com/v1',
  enabled: true,
};

const MODEL_C: LlmConfig = {
  id: 'llm_claude_v5',
  provider: 'Anthropic',
  apiKey: 'sk-test-claude',
  model: 'claude-3-7-sonnet',
  endpoint: 'https://api.anthropic.com/v1',
  enabled: true,
};

describe('AI Workbench v5 Upgrade Suite', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        llmConfig: MODEL_A,
        llmConfigs: [MODEL_A, MODEL_B, MODEL_C],
      },
    });
    vi.clearAllMocks();
    vi.mocked(tauriService.cmdChatLlmStream).mockReset();
    vi.mocked(tauriService.cmdChatLlm).mockReset();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('enforces single textbox redline and zero <aside> in default state and when arena mode is toggled on', () => {
    const { container } = render(<AiChatPanel />);
    expect(container.querySelector('aside')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getByRole('textbox').tagName).toBe('TEXTAREA');

    // Toggle dual-model arena mode on -> still strictly 1 textbox (no extra text input)
    const arenaToggle = screen.getByTestId('aichat-arena-toggle');
    expect(arenaToggle).not.toBeDisabled();
    fireEvent.click(arenaToggle);

    expect(screen.getByTestId('aichat-arena-model-b')).toBeInTheDocument();
    expect(container.querySelector('aside')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });

  it('disables arena toggle when fewer than 2 models are available', () => {
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        llmConfig: MODEL_A,
        llmConfigs: [MODEL_A],
      },
    });

    render(<AiChatPanel />);
    expect(screen.getByTestId('aichat-arena-toggle')).toBeDisabled();
  });

  it('runs dual-model concurrent streaming arena and adopts winning candidate into official chat history', async () => {
    const resolvers: Array<() => void> = [];
    const calledModels: string[] = [];

    vi.mocked(tauriService.cmdChatLlmStream).mockImplementation(
      (_messages, cfg, onDelta) => {
        calledModels.push(cfg.model);
        if (cfg.model === 'deepseek-chat') {
          onDelta('**Model A** 回答：使用法线贴图模拟表面细节。');
          return new Promise<string>((resolve) => {
            resolvers.push(() => resolve('**Model A** 回答：使用法线贴图模拟表面细节。'));
          });
        }
        onDelta('**Model B** 胜出回答：\n- 采用切线空间法线\n- 支持 PBR 渲染');
        return new Promise<string>((resolve) => {
          resolvers.push(() =>
            resolve('**Model B** 胜出回答：\n- 采用切线空间法线\n- 支持 PBR 渲染')
          );
        });
      }
    );

    render(<AiChatPanel />);

    // Enable arena mode & select Claude (MODEL_C) as Challenger B
    fireEvent.click(screen.getByTestId('aichat-arena-toggle'));
    const modelBSelect = screen.getByTestId('aichat-arena-model-b') as HTMLSelectElement;
    fireEvent.change(modelBSelect, { target: { value: MODEL_C.id } });
    expect(modelBSelect.value).toBe(MODEL_C.id);

    // Send prompt
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: '对比解释 Normal Map' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    // Both models invoked concurrently
    await waitFor(() => {
      expect(tauriService.cmdChatLlmStream).toHaveBeenCalledTimes(2);
    });
    expect(calledModels).toEqual(['deepseek-chat', 'claude-3-7-sonnet']);

    // Dual-column Liquid Glass arena card rendered with streaming Markdown
    const arenaCard = await screen.findByTestId('aichat-arena-card');
    expect(within(arenaCard).getByText('deepseek-chat')).toBeInTheDocument();
    expect(within(arenaCard).getByText('claude-3-7-sonnet')).toBeInTheDocument();
    expect(within(arenaCard).getByText(/使用法线贴图模拟表面细节/)).toBeInTheDocument();
    expect(within(arenaCard).getByText(/采用切线空间法线/)).toBeInTheDocument();

    // Complete both streams
    await act(async () => {
      resolvers.forEach((fn) => fn());
    });

    await waitFor(() => {
      expect(screen.getByTestId('aichat-arena-time-a').textContent).toMatch(/ms|s/);
      expect(screen.getByTestId('aichat-arena-time-b').textContent).toMatch(/ms|s/);
    });

    // Adopt Model B reply
    const adoptB = screen.getByTestId('aichat-arena-adopt-b');
    expect(adoptB).toHaveTextContent('🏆 采纳此回复');
    fireEvent.click(adoptB);

    // Arena card dismissed, winner persisted into official session, follow-up chips visible
    expect(screen.queryByTestId('aichat-arena-card')).toBeNull();
    expect(screen.getByText(/采用切线空间法线/)).toBeInTheDocument();
    expect(screen.getByTestId('aichat-followup-chips')).toBeInTheDocument();

    const saved = JSON.parse(localStorage.getItem('maobu_chat_sessions_v1') || '[]');
    expect(saved).toHaveLength(1);
    expect(saved[0].messages).toHaveLength(2);
    expect(saved[0].messages[1].role).toBe('assistant');
    expect(saved[0].messages[1].model).toBe('claude-3-7-sonnet');
    expect(saved[0].messages[1].content).toContain('采用切线空间法线');
  });

  it('supports uploading, drag-dropping, safely truncating (<=24,000 chars), removing, and feeding document attachments', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    let capturedPayload: Array<{ role: string; content: string }> = [];

    vi.mocked(tauriService.cmdChatLlmStream).mockImplementationOnce(async (msgs) => {
      capturedPayload = msgs;
      return '已完成代码与文档分析。';
    });

    render(<AiChatPanel />);

    expect(screen.getByTestId('aichat-attach-btn')).toBeInTheDocument();
    const fileInput = screen.getByTestId('aichat-attach-input') as HTMLInputElement;

    const hlslFile = new File(['float3 n = normalize(inputNormal);'], 'pbr.hlsl', {
      type: 'text/plain',
    });
    const hugeContent = 'A'.repeat(26500);
    const hugeMdFile = new File([hugeContent], 'spec.md', { type: 'text/markdown' });
    const badFile = new File(['binary'], 'malware.exe', { type: 'application/octet-stream' });

    await act(async () => {
      fireEvent.change(fileInput, {
        target: { files: [hlslFile, hugeMdFile, badFile] },
      });
    });

    // No window.alert; inline notice for unsupported file; 2 valid chips mounted
    expect(alertSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId('aichat-attachment-notice')).toHaveTextContent('malware.exe');

    const chips = await screen.findAllByTestId('aichat-attachment-chip');
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveTextContent('pbr.hlsl');
    expect(chips[1]).toHaveTextContent('spec.md');
    expect(chips[1]).toHaveTextContent('已截断');

    // Remove the first chip (pbr.hlsl)
    const removeButtons = screen.getAllByTestId('aichat-attachment-remove');
    fireEvent.click(removeButtons[0]);
    expect(screen.getAllByTestId('aichat-attachment-chip')).toHaveLength(1);
    expect(screen.getByTestId('aichat-attachment-chip')).toHaveTextContent('spec.md');

    // Drag and drop a .ts file onto the composer shell
    const composer = screen.getByTestId('chat-composer-shell');
    const tsFile = new File(['export const roughness = 0.42;'], 'material.ts', {
      type: 'text/plain',
    });
    await act(async () => {
      fireEvent.dragEnter(composer, { dataTransfer: { files: [tsFile] } });
      fireEvent.drop(composer, { dataTransfer: { files: [tsFile] } });
    });

    await waitFor(() => {
      expect(screen.getAllByTestId('aichat-attachment-chip')).toHaveLength(2);
    });

    // Send prompt with attachments
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: '请总结这两个文档' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(screen.getByText('已完成代码与文档分析。')).toBeInTheDocument();
    });

    // Chips cleared after sending
    expect(screen.queryAllByTestId('aichat-attachment-chip')).toHaveLength(0);

    // Verify full context fed to LLM with safe truncation (<= 24,000 chars for huge file)
    expect(capturedPayload).toHaveLength(1);
    const sentText = capturedPayload[0].content;
    expect(sentText).toContain('请总结这两个文档');
    expect(sentText).toContain('[附件文档: spec.md (已截断至 24000 字符)]');
    expect(sentText).toContain('export const roughness = 0.42;');
    const repeatedAs = sentText.match(/A+/g)?.[0] || '';
    expect(repeatedAs.length).toBe(24000);
  });

  it('renders 3 smart follow-up chips under the latest completed AI reply and triggers one-click follow-up', async () => {
    const streamMock = vi.mocked(tauriService.cmdChatLlmStream);
    streamMock
      .mockResolvedValueOnce('Subsurface Scattering 是光线穿透半透明表面后的次表面散射效果。')
      .mockResolvedValueOnce('| 原词 | 译名 |\n| --- | --- |\n| Subsurface Scattering | 次表面散射 |');

    render(<AiChatPanel />);

    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: '解释 Subsurface Scattering' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    const chipsContainer = await screen.findByTestId('aichat-followup-chips');
    expect(within(chipsContainer).getByText('✨ 更地道精炼')).toBeInTheDocument();
    expect(within(chipsContainer).getByText('📊 整理为双语对照表')).toBeInTheDocument();
    expect(within(chipsContainer).getByText('📖 提取核心专业术语')).toBeInTheDocument();

    // Click follow-up chip to immediately send follow-up prompt
    fireEvent.click(within(chipsContainer).getByText('📊 整理为双语对照表'));

    await waitFor(() => {
      expect(streamMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('chat-md-table')).toBeInTheDocument();
    });

    const secondCallMsgs = streamMock.mock.calls[1][0];
    expect(secondCallMsgs[secondCallMsgs.length - 1].content).toContain('双语对照');
  });

  it('unifies AiChatPanel and PinChatView highlights with var(--accent) tokens instead of legacy blue/sky classes', () => {
    localStorage.setItem(
      'maobu_chat_sessions_v1',
      JSON.stringify([
        {
          id: 'sess_accent',
          title: '主题测试',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [
            { id: 'u1', role: 'user', content: '测试', timestamp: '10:00' },
            {
              id: 'a1',
              role: 'assistant',
              content: '**Albedo** 与 `Roughness`\n> 引用内容',
              timestamp: '10:01',
            },
          ],
        },
      ])
    );

    const { container: mainContainer, unmount } = render(<AiChatPanel />);
    const contextToggle = screen.getByText('连续对话').closest('button');
    expect(contextToggle?.className).toContain('var(--accent');
    expect(contextToggle?.className).not.toContain('blue-500');
    expect(mainContainer.querySelector('blockquote')?.style.background).toContain('var(--accent-soft)');

    unmount();

    localStorage.setItem(
      PIN_CHAT_SESSION_KEY,
      JSON.stringify([
        { id: 'pu1', role: 'user', content: '贴图测试', timestamp: '10:00' },
        { id: 'pa1', role: 'assistant', content: '**Normal** 与 `UV`\n> 悬浮引用', timestamp: '10:01' },
      ])
    );
    const { container: pinContainer } = render(<PinChatView contextTerm="Normal" />);
    const pinSendBtn = screen.getByTestId('pin-chat-send');
    expect(pinSendBtn.className).not.toContain('indigo-600');
    expect(pinSendBtn.className).not.toContain('sky-500');
    const pinMessages = screen.getByTestId('pin-chat-messages');
    expect(pinMessages.querySelector('strong')?.className).toContain('var(--accent-text)');
    expect(pinContainer.querySelector('blockquote')?.className).toContain('var(--accent-soft)');
  });
});
