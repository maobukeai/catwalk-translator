import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { BackupSyncPanel, sanitizeSettingsForExport } from '../components/Settings/BackupSyncPanel';
import { PreferencePanel } from '../components/Settings/panels/PreferencePanel';
import { NetworkDiagCard } from '../components/Settings/panels/NetworkDiagCard';
import { AboutPanel } from '../components/MainWindow/AboutPanel';
import { OnboardingModal } from '../components/OnboardingModal';
import { CloseConfirmModal } from '../components/CloseConfirmModal';
import { UpdateModal } from '../components/UpdateModal';
import { useSettingsStore } from '../stores/useSettingsStore';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';

describe('Wave 4 · Backup, Preference Presets, NetworkDiag, About & Modals UI Suite', () => {
  let clipboardWriteText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clipboardWriteText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: clipboardWriteText },
      configurable: true,
    });

    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        llmConfig: {
          provider: 'DeepSeek',
          apiKey: 'sk-super-secret-llm-key-999',
          model: 'deepseek-chat',
          endpoint: 'https://api.deepseek.com/v1',
        },
        baiduSecret: 'baidu-secret-xyz',
        deeplApiKey: 'deepl-key-abc',
        volcengineAccessKey: 'volc-ak-123',
        volcengineSecretKey: 'volc-sk-456',
        webdavConfig: {
          url: 'https://dav.jiangguoyun.com/dav/',
          username: 'user@example.com',
          password: 'webdav-app-password-777',
          remoteDir: 'MaobuTranslator',
          retentionDays: 15,
        },
      },
      isDirty: false,
      isLoading: false,
      isSaving: false,
      toastMessage: null,
      fetchSettings: async () => {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('BackupSyncPanel pre-fills WebDAV provider presets and shows provider hints while keeping placeholders', () => {
    render(<BackupSyncPanel />);

    expect(screen.getByTestId('webdav-provider-presets')).toBeInTheDocument();
    const urlInput = screen.getByPlaceholderText('https://dav.jiangguoyun.com/dav/') as HTMLInputElement;
    expect(screen.getByPlaceholderText('WebDAV 账号（邮箱）')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('坚果云请在网页端生成「应用密码」')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('webdav-preset-nextcloud'));
    expect(urlInput.value).toBe('https://your-domain/remote.php/dav/files/USER/');
    expect(screen.getByTestId('webdav-provider-hint')).toHaveTextContent('Nextcloud');

    fireEvent.click(screen.getByTestId('webdav-preset-alist'));
    expect(urlInput.value).toBe('http://127.0.0.1:5244/dav/');
    expect(screen.getByTestId('webdav-provider-hint')).toHaveTextContent('5244');

    fireEvent.click(screen.getByTestId('webdav-preset-synology'));
    expect(urlInput.value).toBe('https://nas-ip:5006/');
    expect(screen.getByTestId('webdav-provider-hint')).toHaveTextContent('5006');

    fireEvent.click(screen.getByTestId('webdav-preset-jianguoyun'));
    expect(urlInput.value).toBe('https://dav.jiangguoyun.com/dav/');
  });

  it('BackupSyncPanel displays backup health card and copies sanitized JSON with all secrets stripped', async () => {
    const sample = sanitizeSettingsForExport({
      apiKey: 'secret-1',
      nested: { password: 'p', token: 't', secretKey: 's', safe: 'ok' },
      list: [{ accessKey: 'ak', name: 'item' }],
    });
    expect(sample).toEqual({
      nested: { safe: 'ok' },
      list: [{ name: 'item' }],
    });

    render(<BackupSyncPanel />);

    const healthCard = screen.getByTestId('backup-health-card');
    expect(healthCard).toHaveTextContent('5 / 5 模块');
    expect(healthCard).toHaveTextContent('WebDAV 云端就绪');

    fireEvent.click(screen.getByTestId('copy-sanitized-config-btn'));

    await waitFor(() => {
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
    });

    const copiedText = String(clipboardWriteText.mock.calls[0][0]);
    expect(copiedText).toContain('"_sanitized": true');
    expect(copiedText).not.toContain('sk-super-secret-llm-key-999');
    expect(copiedText).not.toContain('baidu-secret-xyz');
    expect(copiedText).not.toContain('deepl-key-abc');
    expect(copiedText).not.toContain('volc-ak-123');
    expect(copiedText).not.toContain('volc-sk-456');
    expect(copiedText).not.toContain('webdav-app-password-777');
    expect(copiedText).toContain('MaobuTranslator');
  });

  it('PreferencePanel applies all 4 workflow presets and updates tiers, defaultPreset and progressive refine', () => {
    vi.spyOn(tauriService, 'cmdGetOcrEngineStatus').mockResolvedValue({
      status: 'ready',
      detail: 'PP-OCRv6T Ready',
    });
    vi.spyOn(tauriService, 'cmdGetAutoStart').mockResolvedValue(false);

    render(<PreferencePanel />);

    expect(screen.getByTestId('workflow-presets-card')).toBeInTheDocument();

    // 学术论文精读模式
    fireEvent.click(screen.getByTestId('workflow-preset-academic'));
    expect(useSettingsStore.getState().settings.translationTiers).toEqual([
      'LLM API',
      'Online Fallback',
      'Preset Dictionary',
    ]);
    expect(useSettingsStore.getState().settings.defaultPreset).toBe('general');
    expect(useSettingsStore.getState().settings.enableLlmProgressiveRefine).toBe(true);
    expect(screen.getByTestId('workflow-preset-active-academic')).toBeInTheDocument();
    expect(screen.getByTestId('workflow-preset-feedback')).toHaveTextContent('学术论文精读模式');

    // 游戏/直播监控模式
    fireEvent.click(screen.getByTestId('workflow-preset-gaming'));
    expect(useSettingsStore.getState().settings.translationTiers).toEqual([
      'Online Fallback',
      'Preset Dictionary',
      'LLM API',
    ]);
    expect(useSettingsStore.getState().settings.defaultPreset).toBe('general');
    expect(useSettingsStore.getState().settings.enableLlmProgressiveRefine).toBe(false);
    expect(screen.getByTestId('workflow-preset-active-gaming')).toBeInTheDocument();

    // 纯离线隐私模式
    fireEvent.click(screen.getByTestId('workflow-preset-offline'));
    expect(useSettingsStore.getState().settings.translationTiers).toEqual([
      'Preset Dictionary',
      'Online Fallback',
      'LLM API',
    ]);
    expect(useSettingsStore.getState().settings.defaultPreset).toBe('general');
    expect(useSettingsStore.getState().settings.enableLlmProgressiveRefine).toBe(false);
    expect(screen.getByTestId('workflow-preset-active-offline')).toBeInTheDocument();

    // 3D/CG 创作模式
    fireEvent.click(screen.getByTestId('workflow-preset-cg'));
    expect(useSettingsStore.getState().settings.translationTiers).toEqual([
      'Preset Dictionary',
      'LLM API',
      'Online Fallback',
    ]);
    expect(useSettingsStore.getState().settings.defaultPreset).toBe('blender');
    expect(useSettingsStore.getState().settings.enableLlmProgressiveRefine).toBe(true);
    expect(screen.getByTestId('workflow-preset-active-cg')).toBeInTheDocument();
  });

  it('NetworkDiagCard computes connectivity & average latency summary and copies Markdown report', async () => {
    vi.spyOn(tauriService, 'cmdNetworkDiagnose').mockResolvedValue([
      { name: '系统代理', kind: 'proxy', ok: true, skipped: false, latencyMs: 0, detail: '直连模式' },
      { name: 'Bing 翻译', kind: 'engine', ok: true, skipped: false, latencyMs: 120, detail: 'HTTP 200' },
      { name: 'DeepSeek LLM', kind: 'llm', ok: true, skipped: false, latencyMs: 180, detail: 'TCP Reachable' },
      { name: 'Google 翻译', kind: 'engine', ok: false, skipped: false, latencyMs: 3000, detail: 'Connection timed out' },
    ]);

    render(<NetworkDiagCard />);

    fireEvent.click(screen.getByTestId('network-diag-run'));

    const summary = await screen.findByTestId('network-diag-summary');
    expect(summary).toHaveTextContent('连通 2/3 · 平均延迟 150ms');
    expect(summary).toHaveTextContent('67%');

    fireEvent.click(screen.getByTestId('network-diag-copy-btn'));
    await waitFor(() => {
      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
    });
    const report = String(clipboardWriteText.mock.calls[0][0]);
    expect(report).toContain('| 节点名称 | 类型 | 状态 | 延迟 | 详情 |');
    expect(report).toContain('Bing 翻译');
    expect(report).toContain('连通 2/3 (67%) · 平均延迟 150ms');
  });

  it('AboutPanel copies environment diagnostics and dispatches open-onboarding event', async () => {
    const onboardingListener = vi.fn();
    window.addEventListener('open-onboarding', onboardingListener);

    try {
      render(<AboutPanel />);

      fireEvent.click(screen.getByTestId('about-copy-diagnostics-btn'));
      await waitFor(() => {
        expect(clipboardWriteText).toHaveBeenCalledTimes(1);
      });
      const diag = String(clipboardWriteText.mock.calls[0][0]);
      expect(diag).toContain('Maobu Translator Environment Diagnostics');
      expect(diag).toContain('App Version: v');
      expect(diag).not.toContain('sk-super-secret-llm-key-999');

      fireEvent.click(screen.getByTestId('about-open-onboarding-btn'));
      expect(onboardingListener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('open-onboarding', onboardingListener);
    }
  });

  it('OnboardingModal supports clickable step pills and highlights latest capabilities', () => {
    const { container } = render(<OnboardingModal isOpen onClose={vi.fn()} />);

    expect(container.querySelector('.vision-modal-shell')).toBeInTheDocument();

    // Step 0: B 键 4 档截图底板
    expect(screen.getByTestId('onboarding-step-pill-0')).toHaveAttribute('aria-current', 'step');
    expect(screen.getByText(/4 档截图底板模式/)).toBeInTheDocument();

    // Direct jump to Step 1: Ctrl+Shift+P 全局命令面板
    fireEvent.click(screen.getByTestId('onboarding-step-pill-1'));
    expect(screen.getByTestId('onboarding-step-pill-1')).toHaveAttribute('aria-current', 'step');
    expect(screen.getByText('Ctrl+Shift+P')).toBeInTheDocument();
    expect(screen.getByText(/打开全局命令面板/)).toBeInTheDocument();

    // Direct jump to Step 2: .srt 保轴字幕
    fireEvent.click(screen.getByTestId('onboarding-step-pill-2'));
    expect(screen.getByTestId('onboarding-step-pill-2')).toHaveAttribute('aria-current', 'step');
    expect(screen.getByText('.srt 字幕')).toBeInTheDocument();
    expect(screen.getByText(/保留原始时间轴/)).toBeInTheDocument();

    // Direct jump to Step 3: 安全同步
    fireEvent.click(screen.getByTestId('onboarding-step-pill-3'));
    expect(screen.getByTestId('onboarding-step-pill-3')).toHaveAttribute('aria-current', 'step');
    expect(screen.getByText('开始使用')).toBeInTheDocument();
  });

  it('CloseConfirmModal and UpdateModal preserve .vision-modal-shell and refined contrast structure', () => {
    const { container: c1 } = render(<CloseConfirmModal isOpen onClose={vi.fn()} />);
    expect(c1.querySelector('.vision-modal-shell')).toBeInTheDocument();
    expect(screen.getByText('关闭窗口')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '最小化到托盘' })).toBeInTheDocument();

    const { container: c2 } = render(
      <UpdateModal
        isOpen
        onClose={vi.fn()}
        updateInfo={{
          version: '0.5.0',
          release_date: '2026-12-04',
          download_url: 'https://example.com',
          sha256: null,
          release_notes: 'UI 全面焕新',
          assets: [],
        }}
      />
    );
    expect(c2.querySelector('.vision-modal-shell')).toBeInTheDocument();
    expect(screen.getByText('发现新版本可用')).toBeInTheDocument();
    expect(screen.getByText('v0.5.0')).toBeInTheDocument();
  });
});
