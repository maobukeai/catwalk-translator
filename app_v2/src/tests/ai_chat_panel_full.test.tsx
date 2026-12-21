import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AiChatPanel } from '../components/MainWindow/AiChatPanel';
import { useSettingsStore } from '../stores/useSettingsStore';
import * as tauriService from '../services/tauri';

vi.mock('../services/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tauri')>();
  return {
    ...actual,
    cmdCancelChatStream: vi.fn(async () => undefined),
    cmdChatLlmStream: vi.fn(),
    cmdChatLlm: vi.fn(),
  };
});

describe('AiChatPanel Full Suite', () => {
  beforeEach(() => {
    localStorage.clear();
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        llmConfig: {
          provider: 'SenseNova',
          apiKey: 'test-api-key',
          model: 'sensenova-6.8-flash-lite',
          endpoint: 'https://token.sensenova.cn/v1',
        },
        llmConfigs: [
          {
            provider: 'SenseNova',
            apiKey: 'test-api-key',
            model: 'sensenova-6.8-flash-lite',
            endpoint: 'https://token.sensenova.cn/v1',
          },
        ],
      },
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('renders modern topbar actions: 历史, 新对话, 导出, 清空, 连续对话切换', () => {
    render(<AiChatPanel />);
    expect(screen.getByText(/历史/)).toBeInTheDocument();
    expect(screen.getByText('新对话')).toBeInTheDocument();
    expect(screen.getByText('导出')).toBeInTheDocument();
    expect(screen.getByText('清空')).toBeInTheDocument();
    expect(screen.getByText('连续对话')).toBeInTheDocument();
  });

  it('toggles context memory mode between 连续对话 and 单轮问答', () => {
    render(<AiChatPanel />);
    const contextBtn = screen.getByText('连续对话');
    fireEvent.click(contextBtn);
    expect(screen.getByText('单轮问答')).toBeInTheDocument();
    fireEvent.click(screen.getByText('单轮问答'));
    expect(screen.getByText('连续对话')).toBeInTheDocument();
  });

  it('opens and closes history drawer with empty state', () => {
    render(<AiChatPanel />);
    const historyBtn = screen.getByText(/历史/);
    fireEvent.click(historyBtn);
    expect(screen.getByText(/历史对话 \(/)).toBeInTheDocument();
    expect(screen.getByText('暂无历史对话记录')).toBeInTheDocument();

    const closeBtn = screen.getByTitle('关闭抽屉');
    fireEvent.click(closeBtn);
    expect(screen.queryByText('暂无历史对话记录')).not.toBeInTheDocument();
  });

  it('keeps a new conversation and its response when all 30 older conversations are pinned', async () => {
    const storageKey = 'maobu_chat_sessions_v1';
    const pinned = Array.from({ length: 30 }, (_, index) => ({
      id: `pinned_${index}`,
      title: `置顶对话 ${index + 1}`,
      createdAt: index + 1,
      updatedAt: index + 1,
      pinned: true,
      messages: [],
    }));
    localStorage.setItem(storageKey, JSON.stringify(pinned));
    vi.mocked(tauriService.cmdChatLlmStream).mockResolvedValueOnce('新对话的回答');

    const { unmount } = render(<AiChatPanel />);
    fireEvent.click(screen.getByRole('button', { name: '新对话' }));
    const question = '在全部会话置顶后发起新问题';
    fireEvent.change(screen.getByRole('textbox'), { target: { value: question } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('新对话的回答')).toBeInTheDocument();

    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    expect(saved.filter((session: { pinned?: boolean }) => session.pinned)).toHaveLength(30);
    expect(saved).toHaveLength(31);

    unmount();
    render(<AiChatPanel />);
    fireEvent.click(screen.getByTitle('查看与管理历史对话记录'));
    fireEvent.click(await screen.findByText(question));
    expect(screen.getByText('新对话的回答')).toBeInTheDocument();
  });

  it('handles sending message and displays streaming reasoning and content', async () => {
    const mockStream = vi.mocked(tauriService.cmdChatLlmStream);
    mockStream.mockImplementation(async (_msgs, _llm, onDelta) => {
      onDelta('', '开始分析用户提问...');
      onDelta('你好！很高兴为您服务。', undefined);
      return '你好！很高兴为您服务。';
    });

    render(<AiChatPanel />);
    const textarea = screen.getByPlaceholderText(/输入翻译需求、多语种润色或任意问题/);
    fireEvent.change(textarea, { target: { value: '你好' } });

    const sendBtn = screen.getByRole('button', { name: /发送/ });
    fireEvent.click(sendBtn);

    expect(screen.getAllByText('你好').length).toBeGreaterThanOrEqual(1);

    await waitFor(() => {
      expect(screen.getByText('你好！很高兴为您服务。')).toBeInTheDocument();
    });

    // 回复完成后默认闭合思考过程，显示“展开思路”
    const expandBtn = screen.getByText('展开思路');
    expect(expandBtn).toBeInTheDocument();

    // 点击展开思路后，显示内部推导内容并切换为“收起思路”
    fireEvent.click(expandBtn);
    expect(screen.getByText('收起思路')).toBeInTheDocument();
    expect(screen.getByText(/开始分析用户提问/)).toBeInTheDocument();
  });

  it('renders user message action bar: 复制, 编辑, 删除', async () => {
    render(<AiChatPanel />);
    const textarea = screen.getByPlaceholderText(/输入翻译需求、多语种润色或任意问题/);
    fireEvent.change(textarea, { target: { value: '测试用户问题' } });
    fireEvent.click(screen.getByRole('button', { name: /发送/ }));

    expect(screen.getAllByText('测试用户问题').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTitle('复制提问')).toBeInTheDocument();
    expect(screen.getByTitle('填入输入框重新编辑')).toBeInTheDocument();
    expect(screen.getByTitle('删除此条提问')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('填入输入框重新编辑'));
    expect((textarea as HTMLTextAreaElement).value).toBe('测试用户问题');

    fireEvent.click(screen.getByTitle('删除此条提问'));
    expect(screen.queryByTitle('复制提问')).not.toBeInTheDocument();
  });

  it('keeps the next stream active when a stopped request finishes late', async () => {
    const pending: Array<(text: string) => void> = [];
    vi.mocked(tauriService.cmdChatLlmStream).mockImplementation((_messages, _config, emit) => {
      emit(pending.length ? '第二段' : '第一段');
      return new Promise((resolve) => pending.push(resolve));
    });
    render(<AiChatPanel />);
    const textarea = screen.getByRole('textbox');
    const send = (value: string) => {
      fireEvent.change(textarea, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    };
    send('第一问');
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    send('第二问');
    await act(async () => pending[0]('来自已停止请求的最终答复'));
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument();
    expect(screen.queryByText('来自已停止请求的最终答复')).toBeNull();
    await act(async () => pending[1]('第二段完整回答'));
    expect(screen.getByText('第二段完整回答')).toBeInTheDocument();
    expect(screen.getByText('第一段')).toBeInTheDocument();
  });

  it('retains the complete partial reply and reasoning after a stream interruption', async () => {
    vi.mocked(tauriService.cmdChatLlmStream).mockImplementationOnce(async (_messages, _config, emit) => {
      emit('已经生成');
      emit('的文字', '已经收到的思考');
      throw new Error('连接断开');
    });
    render(<AiChatPanel />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '测试中途断开' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText(/生成中断，已保留收到的内容。连接断开/)).toBeInTheDocument();
    expect(screen.getByText('已经生成的文字')).toBeInTheDocument();
    fireEvent.click(screen.getByText('展开思路'));
    expect(screen.getByText('已经收到的思考')).toBeInTheDocument();
    expect(tauriService.cmdChatLlm).not.toHaveBeenCalled();
  });

  it('regenerates only the selected answer using its original context', async () => {
    const stream = vi.mocked(tauriService.cmdChatLlmStream);
    stream.mockResolvedValueOnce('原回答').mockResolvedValueOnce('第二个回答').mockResolvedValueOnce('新回答');
    render(<AiChatPanel />);
    for (const [question, answer] of [['第一问', '原回答'], ['第二问', '第二个回答']]) {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: question } });
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
      await screen.findByText(answer);
    }
    fireEvent.click(screen.getAllByTitle('重新生成此回答')[0]);
    await screen.findByText('新回答');
    act(() => stream.mock.calls[0][2]('旧回答的迟到片段'));
    expect(stream.mock.calls[2][0]).toEqual([{ role: 'user', content: '第一问' }]);
    expect(screen.queryByText('原回答')).toBeNull();
    expect(screen.queryByText('旧回答的迟到片段')).toBeNull();
    expect(screen.getByText('新回答')).toBeInTheDocument();
    expect(screen.getByText('第二个回答')).toBeInTheDocument();
    expect(screen.getAllByTitle('复制提问')).toHaveLength(2);
  });

  it.each(['断线', '空回复', '停止'])('重新生成遇到%s后保留原回答和历史记录', async (outcome) => {
    const storageKey = 'maobu_chat_sessions_v1';
    const stream = vi.mocked(tauriService.cmdChatLlmStream);
    stream.mockResolvedValueOnce('原始完整回答');
    stream.mockImplementationOnce(async (_messages, _config, emit) => {
      if (outcome === '断线') {
        emit('未完成的新回复');
        throw new Error('连接断开');
      }
      if (outcome === '空回复') return '   ';
      emit('已收到但随后停止的回复');
      return new Promise(() => {});
    });

    const { unmount } = render(<AiChatPanel />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '请回答这个问题' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('原始完整回答');
    fireEvent.click(screen.getByTitle('重新生成此回答'));
    if (outcome === '停止') {
      await screen.findByText('已收到但随后停止的回复');
      expect(localStorage.getItem(storageKey)).toContain('原始完整回答');
      fireEvent.click(screen.getByRole('button', { name: '停止' }));
    }

    await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument());
    expect(screen.getByText('原始完整回答')).toBeInTheDocument();
    expect(screen.queryByText('未完成的新回复')).toBeNull();
    expect(localStorage.getItem(storageKey)).toContain('原始完整回答');
    if (outcome !== '停止') expect(screen.getByText(/已保留原回答/)).toBeInTheDocument();
    unmount();
    render(<AiChatPanel />);
    expect(screen.getByText('原始完整回答')).toBeInTheDocument();
  });

  it('删除正在生成的会话后取消请求，另一条会话可立即发送', async () => {
    const storageKey = 'maobu_chat_sessions_v1';
    const makeSession = (id: string, updatedAt: number) => ({
      id, title: id, createdAt: updatedAt, updatedAt,
      messages: [{ id: `${id}-question`, role: 'user', content: `${id} 的问题`, timestamp: '12:00' }],
    });
    localStorage.setItem(storageKey, JSON.stringify([makeSession('正在生成的会话', 2), makeSession('另一条会话', 1)]));
    let finishPrevious!: (answer: string) => void;
    const stream = vi.mocked(tauriService.cmdChatLlmStream);
    stream.mockImplementationOnce(() => new Promise(resolve => { finishPrevious = resolve; }));
    stream.mockResolvedValueOnce('另一条会话的新回复');

    render(<AiChatPanel />);
    await screen.findByText('正在生成的会话 的问题');
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '即将删除的问题' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    expect(screen.getByText('另一条会话 的问题')).toBeInTheDocument();
    expect(tauriService.cmdCancelChatStream).toHaveBeenCalledWith(stream.mock.calls[0][3]);
    fireEvent.change(input, { target: { value: '继续下一条会话' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('另一条会话的新回复')).toBeInTheDocument();
    await act(async () => finishPrevious('已删除会话的迟到回复'));
    expect(screen.queryByText('已删除会话的迟到回复')).toBeNull();
    expect(localStorage.getItem(storageKey)).not.toContain('正在生成的会话');
  });

  it('只在发起请求的会话里显示后台生成错误', async () => {
    localStorage.setItem('maobu_chat_sessions_v1', JSON.stringify([
      { id: 'first', title: '第一条会话', messages: [], createdAt: 2, updatedAt: 2 },
      { id: 'second', title: '第二条会话', messages: [], createdAt: 1, updatedAt: 1 },
    ]));
    let failPrevious!: (error: Error) => void;
    vi.mocked(tauriService.cmdChatLlmStream).mockImplementationOnce(() => new Promise((_resolve, reject) => { failPrevious = reject; }));
    render(<AiChatPanel />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '后台请求的提问' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    fireEvent.click(screen.getByTitle('查看与管理历史对话记录'));
    fireEvent.click(screen.getByTestId('aichat-session-item-second'));
    await act(async () => failPrevious(new Error('第一条会话网络中断')));

    expect(screen.queryByText(/第一条会话网络中断/)).toBeNull();
    fireEvent.click(screen.getByTitle('查看与管理历史对话记录'));
    fireEvent.click(screen.getByTestId('aichat-session-item-first'));
    expect(screen.getAllByText(/第一条会话网络中断/)).not.toHaveLength(0);
  });
});
