import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';
import App from '../App';
import { useOcrStatus } from '../hooks/useOcrStatus';
import * as tauriService from '../services/tauri';

vi.mock('@tauri-apps/api/event', () => ({
  listen: async () => () => {},
  once: async () => {},
  emit: async () => {},
  emitTo: async () => {},
  TauriEvent: {},
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    label: 'main',
    isMaximized: async () => false,
    toggleMaximize: async () => {},
    minimize: async () => {},
    hide: async () => {},
    close: async () => {},
    startDragging: async () => {},
  }),
}));

function OcrStatusProbe({ pollMs = 500 }: { pollMs?: number }) {
  const s = useOcrStatus(pollMs);
  return <div data-testid="ocr-probe">{s.status}:{s.detail}</div>;
}

describe('空闲低功耗与隐藏窗口降载回归测试', () => {
  beforeEach(() => {
    localStorage.setItem('catwalk_onboarding_v1', '1');
    delete document.documentElement.dataset.windowHidden;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.windowHidden;
  });

  it('极光背景不再运行 60fps 无限漂移动画或全屏 filter:blur，并保留极光视觉结构', async () => {
    render(<App />);

    const field = screen.getByTestId('app-aurora-field');
    const blob1 = screen.getByTestId('app-aurora-blob-1');
    const blob2 = screen.getByTestId('app-aurora-blob-2');

    expect(blob1.style.animation).toBe('');
    expect(blob2.style.animation).toBe('');
    expect(field.style.filter).toBe('');
    expect(blob1.style.backgroundImage).toBe('var(--aurora-blob-1)');
    expect(blob2.style.backgroundImage).toBe('var(--aurora-blob-2)');
    expect(document.documentElement.dataset.windowHidden).toBe('false');
  });

  it('useOcrStatus 在窗口隐藏时暂停轮询，在窗口重新可见时立刻恢复并刷新', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(tauriService, 'cmdGetOcrEngineStatus').mockResolvedValue({
      status: 'ready',
      detail: 'Windows 原生 WinRT · Rust 原生 PP-OCRv6 引擎已就绪 (按需加载 · 省内存)',
    });

    render(<OcrStatusProbe pollMs={1000} />);

    // 首次挂载立即查一次
    expect(spy).toHaveBeenCalledTimes(1);

    // 模拟隐藏到托盘
    act(() => {
      document.documentElement.dataset.windowHidden = 'true';
      window.dispatchEvent(new CustomEvent('catwalk:window-visibility', { detail: { visible: false } }));
    });

    // 经过 5 个轮询周期，不应再发起任何 IPC 轮询
    await act(async () => {
      vi.advanceTimersByTime(5500);
    });
    expect(spy).toHaveBeenCalledTimes(1);

    // 模拟从托盘恢复可见：立即刷新一次，并恢复周期轮询
    await act(async () => {
      document.documentElement.dataset.windowHidden = 'false';
      window.dispatchEvent(new CustomEvent('catwalk:window-visibility', { detail: { visible: true } }));
    });
    expect(spy).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('主窗口默认首页不再渲染常驻 animate-pulse 绿点', async () => {
    const { container } = render(<App />);
    await waitFor(() => {
      expect(screen.getByText('实时防抖 · 输入即译')).toBeInTheDocument();
    });
    const badge = screen.getByText('实时防抖 · 输入即译');
    expect(badge.querySelector('.animate-pulse')).toBeNull();
    expect(container.querySelector('.aurora-blob')).toBeInTheDocument();
  });
});
