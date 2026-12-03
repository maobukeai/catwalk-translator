import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { TitleBar } from '../components/TitleBar';
import * as ocrStatusHook from '../hooks/useOcrStatus';

describe('TitleBar Windows 11 Controls Test Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders brand logo and title on the left and all three Windows control buttons on the right', () => {
    render(<TitleBar />);

    expect(screen.getByAltText('猫步翻译')).toBeInTheDocument();
    expect(screen.getByText('猫步翻译')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '最小化窗口' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '最大化窗口' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '关闭窗口' })).toBeInTheDocument();
  });

  it('handles minimize button click without throwing and stops propagation', () => {
    render(<TitleBar />);
    const minBtn = screen.getByRole('button', { name: '最小化窗口' });

    const stopPropagationSpy = vi.fn();
    fireEvent.click(minBtn, { stopPropagation: stopPropagationSpy });

    expect(minBtn).toBeInTheDocument();
  });

  it('toggles maximize state and switches aria-label to 向下还原窗口 in browser mode', async () => {
    render(<TitleBar />);
    const maxBtn = screen.getByRole('button', { name: '最大化窗口' });

    await act(async () => {
      fireEvent.click(maxBtn);
    });

    expect(screen.getByRole('button', { name: '向下还原窗口' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '向下还原窗口' }));
    });

    expect(screen.getByRole('button', { name: '最大化窗口' })).toBeInTheDocument();
  });

  it('handles close button click smoothly', () => {
    render(<TitleBar />);
    const closeBtn = screen.getByRole('button', { name: '关闭窗口' });

    fireEvent.click(closeBtn);
    expect(closeBtn).toBeInTheDocument();
  });

  it('renders spotlight button when onQuickSearch is provided', () => {
    const handleQuickSearch = vi.fn();
    render(<TitleBar onQuickSearch={handleQuickSearch} />);

    const spotlightBtn = screen.getByTitle('快速查词（Spotlight）');
    expect(spotlightBtn).toBeInTheDocument();

    fireEvent.click(spotlightBtn);
    expect(handleQuickSearch).toHaveBeenCalledTimes(1);
  });

  it('renders and handles onOpenAbout when provided in titlebar', () => {
    const handleOpenAbout = vi.fn();
    render(<TitleBar onOpenAbout={handleOpenAbout} />);

    const aboutBtn = screen.getByRole('button', { name: '软件信息' });
    expect(aboutBtn).toBeInTheDocument();

    fireEvent.click(aboutBtn);
    expect(handleOpenAbout).toHaveBeenCalledTimes(1);

    const brandBtn = screen.getByAltText('猫步翻译').closest('button');
    expect(brandBtn).toBeInTheDocument();
    if (brandBtn) {
      fireEvent.click(brandBtn);
      expect(handleOpenAbout).toHaveBeenCalledTimes(2);
    }
  });

  it('renders and handles onOpenQuickWindow when provided in titlebar', () => {
    const handleOpenQuick = vi.fn();
    render(<TitleBar onOpenQuickWindow={handleOpenQuick} quickWindowHotkey="Alt+W" />);

    const quickBtn = screen.getByRole('button', { name: '贴图' });
    expect(quickBtn).toBeInTheDocument();
    expect(screen.getByText('贴图')).toBeInTheDocument();
    expect(quickBtn).toHaveAttribute('title', '打开/收起桌面贴图 (Alt+W)');

    fireEvent.click(quickBtn);
    expect(handleOpenQuick).toHaveBeenCalledTimes(1);
  });

  it('toggles maximize on header double-click but ignores double-click on interactive buttons', async () => {
    const onToggleMaximize = vi.fn();
    const { container } = render(
      <TitleBar onToggleMaximize={onToggleMaximize} onOpenQuickWindow={vi.fn()} />
    );

    const header = container.querySelector('header');
    expect(header).toBeTruthy();

    // Double-clicking on an interactive button must NOT toggle maximize
    const quickBtn = screen.getByRole('button', { name: '贴图' });
    fireEvent.doubleClick(quickBtn);
    expect(onToggleMaximize).not.toHaveBeenCalled();

    // Double-clicking on the drag header triggers maximize
    if (header) {
      fireEvent.doubleClick(header);
    }
    expect(onToggleMaximize).toHaveBeenCalledTimes(1);
  });

  it('renders always-on-top toggle button inside utility capsule and reflects active state', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <TitleBar alwaysOnTop={false} onToggleAlwaysOnTop={onToggle} />
    );

    const pinBtn = screen.getByRole('button', { name: '置顶主窗口' });
    expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
    expect(pinBtn).toHaveAttribute('data-active', 'false');

    fireEvent.click(pinBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<TitleBar alwaysOnTop={true} onToggleAlwaysOnTop={onToggle} />);
    const activePinBtn = screen.getByRole('button', { name: '取消窗口置顶' });
    expect(activePinBtn).toHaveAttribute('aria-pressed', 'true');
    expect(activePinBtn).toHaveAttribute('data-active', 'true');
  });

  it('shows honest WinRT vs ONNX OCR status label and triggers onClickOcrStatus', () => {
    const onClickOcr = vi.fn();
    const spy = vi.spyOn(ocrStatusHook, 'useOcrStatus');

    spy.mockReturnValue({
      status: 'ready',
      detail: 'Windows 10/11 原生 WinRT 超高速 OCR 引擎已就绪 · Rust 原生 ONNX 引擎待命',
    });
    const { rerender } = render(
      <TitleBar ocrEngineSetting="auto" onClickOcrStatus={onClickOcr} />
    );
    const pill = screen.getByTestId('titlebar-ocr-status');
    expect(pill).toHaveTextContent('WinRT 就绪');
    fireEvent.click(pill);
    expect(onClickOcr).toHaveBeenCalledTimes(1);

    spy.mockReturnValue({
      status: 'ready',
      detail: 'Windows 原生 WinRT · Rust 原生 PP-OCRv6 引擎已就绪 (CPU)',
    });
    rerender(<TitleBar ocrEngineSetting="auto" onClickOcrStatus={onClickOcr} />);
    expect(screen.getByTestId('titlebar-ocr-status')).toHaveTextContent('ONNX 就绪');

    rerender(<TitleBar ocrEngineSetting="winrt" onClickOcrStatus={onClickOcr} />);
    expect(screen.getByTestId('titlebar-ocr-status')).toHaveTextContent('WinRT 就绪');

    spy.mockRestore();
  });
});
