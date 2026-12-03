import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { DictsPanel } from '../components/Settings/panels/DictsPanel';
import { HotkeyPanel } from '../components/Settings/panels/HotkeyPanel';
import { LlmProviderConfigCard } from '../components/Settings/panels/LlmProviderConfigCard';
import { OcrModelsCard } from '../components/Settings/OcrModelsCard';
import { useSettingsStore } from '../stores/useSettingsStore';
import { DEFAULT_SETTINGS, flattenAiProvidersToLlmConfigs } from '../services/defaultSettings';
import * as tauriService from '../services/tauri';
import type { AiProviderConfig } from '../services/types';

describe('Wave 4: DictsPanel / HotkeyPanel / LlmProviderConfigCard / OcrModelsCard UI Upgrade', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        presetDicts: {
          blender: true,
          substance: true,
          unity: true,
          unreal: true,
          maya: true,
          houdini: true,
        },
        customDictItems: [],
      },
      isDirty: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. DictsPanel 跨库联合检索台、克隆微调与全开/全关', () => {
    it('支持中英文跨 6 套内置词库 + 自定义词典秒搜，并按软件过滤胶囊精准筛选', async () => {
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          customDictItems: [
            {
              id: 'custom-1',
              original: 'Subsurface Profile Custom',
              translated: '自定义次表面配置',
              category: 'Unreal Engine',
              note: '项目专属',
              createdAt: '2026-12-04',
            },
          ],
        },
      });

      render(<DictsPanel />);

      const searchCard = screen.getByTestId('dicts-global-search-card');
      expect(searchCard).toBeInTheDocument();

      const input = screen.getByTestId('dicts-global-search-input');

      // 英文跨库检索：Subsurface 命中 Blender、Substance 以及自定义词典
      fireEvent.change(input, { target: { value: 'Subsurface' } });
      expect(within(searchCard).getByText('Subsurface Scattering')).toBeInTheDocument();
      expect(within(searchCard).getByText('Subsurface Profile Custom')).toBeInTheDocument();
      expect(within(searchCard).getByText('自定义次表面配置')).toBeInTheDocument();

      // 切换到 Substance 过滤胶囊：仅保留 Substance 词条
      fireEvent.click(screen.getByTestId('dicts-filter-substance'));
      expect(within(searchCard).queryByText('Subsurface Scattering')).not.toBeInTheDocument();
      expect(within(searchCard).getByText('Subsurface')).toBeInTheDocument();

      // 切换到 自定义 过滤胶囊：仅保留自定义词条
      fireEvent.click(screen.getByTestId('dicts-filter-custom'));
      expect(within(searchCard).getByText('Subsurface Profile Custom')).toBeInTheDocument();
      expect(within(searchCard).queryByText('Subsurface Scattering')).not.toBeInTheDocument();

      // 切回 全部 + 中文检索：输入“蓝图”命中 Unreal 的 Blueprint
      fireEvent.click(screen.getByTestId('dicts-filter-all'));
      fireEvent.change(input, { target: { value: '蓝图' } });
      expect(within(searchCard).getByText('Blueprint')).toBeInTheDocument();
      expect(within(searchCard).getByText('蓝图可视化脚本')).toBeInTheDocument();
    });

    it('支持一键将内置词条克隆至自定义词典并立即同步到 Store', () => {
      render(<DictsPanel />);

      const searchCard = screen.getByTestId('dicts-global-search-card');
      const input = screen.getByTestId('dicts-global-search-input');

      fireEvent.change(input, { target: { value: 'Nanite' } });
      expect(within(searchCard).getByText('Nanite')).toBeInTheDocument();

      const cloneBtn = within(searchCard).getByTestId('clone-preset-term-btn');
      fireEvent.click(cloneBtn);

      const customItems = useSettingsStore.getState().settings.customDictItems || [];
      expect(customItems).toHaveLength(1);
      expect(customItems[0].original).toBe('Nanite');
      expect(customItems[0].translated).toBe('Nanite 虚拟化微多边形几何体');
      expect(customItems[0].category).toBe('Unreal Engine');
    });

    it('支持 6 套内置词库一键全部关闭与全部开启', () => {
      render(<DictsPanel />);

      const disableAllBtn = screen.getByTestId('preset-dicts-disable-all');
      const enableAllBtn = screen.getByTestId('preset-dicts-enable-all');

      // 初始全部开启
      expect(enableAllBtn).toBeDisabled();
      expect(disableAllBtn).not.toBeDisabled();

      fireEvent.click(disableAllBtn);
      const afterDisable = useSettingsStore.getState().settings.presetDicts;
      expect(Object.values(afterDisable).every((v) => v === false)).toBe(true);
      expect(screen.getByText(/0\/6 套核心 CG 引擎已激活/)).toBeInTheDocument();

      fireEvent.click(enableAllBtn);
      const afterEnable = useSettingsStore.getState().settings.presetDicts;
      expect(Object.values(afterEnable).every((v) => v === true)).toBe(true);
      expect(screen.getByText(/6\/6 套核心 CG 引擎已激活/)).toBeInTheDocument();
    });
  });

  describe('2. HotkeyPanel 拟物键帽、单键恢复默认与内置效率热键一览条', () => {
    it('偏离默认值时展示单键恢复默认按钮，点击后恢复默认且保持 5 个重新录制与 5 个测试按钮不变量', () => {
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          hotkey: 'F8',
          clipboardHotkey: 'Ctrl+Shift+X',
        },
      });

      render(
        <HotkeyPanel
          onStartCapture={vi.fn()}
          onTriggerSpotlight={vi.fn()}
          onTriggerClipboard={vi.fn()}
          onToggleWindow={vi.fn()}
          onTriggerQuickWindow={vi.fn()}
        />
      );

      // 锁定红线不变量：重新录制 === 5，🚀 测试 === 5
      expect(screen.getAllByRole('button', { name: /重新录制/i })).toHaveLength(5);
      expect(screen.getAllByRole('button', { name: /🚀 测试/i })).toHaveLength(5);

      // 仅偏离默认值的 capture 与 clipboard 显示恢复默认按钮
      const resetCaptureBtn = screen.getByTestId('hotkey-reset-capture');
      const resetClipboardBtn = screen.getByTestId('hotkey-reset-clipboard');
      expect(resetCaptureBtn).toHaveTextContent('恢复默认');
      expect(resetClipboardBtn).toHaveTextContent('恢复默认');
      expect(screen.queryByTestId('hotkey-reset-spotlight')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hotkey-reset-toggleWindow')).not.toBeInTheDocument();
      expect(screen.queryByTestId('hotkey-reset-quickWindow')).not.toBeInTheDocument();

      // 点击恢复默认
      fireEvent.click(resetCaptureBtn);
      expect(useSettingsStore.getState().settings.hotkey).toBe('F4');
      expect(screen.queryByTestId('hotkey-reset-capture')).not.toBeInTheDocument();

      fireEvent.click(resetClipboardBtn);
      expect(useSettingsStore.getState().settings.clipboardHotkey).toBe('Ctrl+Shift+C');
      expect(screen.queryByTestId('hotkey-reset-clipboard')).not.toBeInTheDocument();
    });

    it('渲染底部内置效率热键一览条，包含全部 5 项效率热键说明', () => {
      render(<HotkeyPanel />);

      const summary = screen.getByTestId('builtin-shortcuts-summary');
      expect(summary).toBeInTheDocument();
      expect(within(summary).getByText('Ctrl+Shift+P')).toBeInTheDocument();
      expect(within(summary).getByText('Ctrl+K')).toBeInTheDocument();
      expect(within(summary).getByText('Alt+1~5')).toBeInTheDocument();
      expect(within(summary).getByText('B')).toBeInTheDocument();
      expect(within(summary).getByText('?')).toBeInTheDocument();
      expect(within(summary).getByText('全局命令面板')).toBeInTheDocument();
      expect(within(summary).getByText('截图 4 模底板')).toBeInTheDocument();
    });
  });

  describe('3. LlmProviderConfigCard 模型池总览徽章与远程模型百级秒筛', () => {
    const mockProviders: AiProviderConfig[] = [
      {
        id: 'prov-relay',
        name: '聚合中转站',
        providerType: 'Custom',
        endpoint: 'https://relay.example.com/v1',
        apiKey: 'sk-relay-test',
        enabled: true,
        defaultModelId: 'gpt-4o-mini',
        models: [
          { id: 'm-1', modelId: 'gpt-4o-mini', displayName: 'GPT-4o Mini', enabled: true },
          { id: 'm-2', modelId: 'claude-3-haiku', displayName: 'Claude 3 Haiku', enabled: false },
        ],
      },
      {
        id: 'prov-disabled',
        name: '已停用供应商',
        providerType: 'Custom',
        endpoint: 'https://off.example.com/v1',
        apiKey: 'sk-off',
        enabled: false,
        models: [
          { id: 'm-3', modelId: 'deepseek-chat', displayName: 'DeepSeek Chat', enabled: true },
        ],
      },
    ];

    it('展示模型池就绪总览徽章，拉取远端模型后支持家族快捷过滤与批量添加前 5 匹配', async () => {
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          aiProviders: JSON.parse(JSON.stringify(mockProviders)),
          llmConfigs: flattenAiProvidersToLlmConfigs(mockProviders),
        },
      });

      const remoteModels = [
        'gpt-4o-mini', // 已挂载，应自动排除
        'deepseek-chat',
        'deepseek-reasoner',
        'deepseek-v3-0324',
        'deepseek-r1-distill',
        'deepseek-coder-v2',
        'deepseek-math-7b',
        'gpt-4.1',
        'gpt-4o',
        'gemini-2.5-pro',
        'claude-3-7-sonnet',
        'qwen-max',
      ];
      vi.spyOn(tauriService, 'cmdFetchLlmModels').mockResolvedValue(remoteModels);

      render(<LlmProviderConfigCard />);

      // 校验顶栏模型池就绪总览徽章：仅统计已启用供应商中已启用的模型（1 供应商 · 1 可用模型）
      const fleetSummary = screen.getByTestId('llm-fleet-summary');
      expect(fleetSummary).toHaveTextContent('已启用 1 供应商 · 1 可用模型');

      // 拉取远端模型
      fireEvent.click(screen.getByRole('button', { name: /拉取所有可用模型/i }));

      const filterInput = await screen.findByTestId('llm-remote-model-filter');
      expect(filterInput).toBeInTheDocument();

      // 5 个家族快捷胶囊全部存在
      for (const fam of ['deepseek', 'gpt', 'gemini', 'claude', 'qwen']) {
        expect(screen.getByTestId(`llm-family-chip-${fam}`)).toBeInTheDocument();
      }

      // 点击 deepseek 快捷胶囊，应筛出 6 个 deepseek 模型
      fireEvent.click(screen.getByTestId('llm-family-chip-deepseek'));
      expect((filterInput as HTMLInputElement).value).toBe('deepseek');

      // 点击「批量添加前 5 匹配」：应精准追加前 5 个 deepseek 模型
      const batchAddBtn = screen.getByTestId('llm-batch-add-remote-btn');
      expect(batchAddBtn).toHaveTextContent('批量添加前 5 匹配');
      fireEvent.click(batchAddBtn);

      const updatedProv = useSettingsStore
        .getState()
        .settings.aiProviders?.find((p) => p.id === 'prov-relay');
      const modelIds = (updatedProv?.models || []).map((m) => m.modelId);
      expect(modelIds).toContain('deepseek-chat');
      expect(modelIds).toContain('deepseek-reasoner');
      expect(modelIds).toContain('deepseek-v3-0324');
      expect(modelIds).toContain('deepseek-r1-distill');
      expect(modelIds).toContain('deepseek-coder-v2');
      // 第 6 个 deepseek-math-7b 不在前 5 批次内
      expect(modelIds).not.toContain('deepseek-math-7b');

      // 总览徽章同步刷新为 6 可用模型（1 原有 + 5 新增）
      expect(screen.getByTestId('llm-fleet-summary')).toHaveTextContent('已启用 1 供应商 · 6 可用模型');
    });
  });

  describe('4. OcrModelsCard 锚点与不变量校验', () => {
    it('保留 ocr-models-card-anchor 与 ocr-models-card 测试钩子', async () => {
      render(<OcrModelsCard />);
      const card = screen.getByTestId('ocr-models-card');
      expect(card).toBeInTheDocument();
      expect(card.id).toBe('ocr-models-card-anchor');
    });
  });
});
