import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import {
  GlossaryPanel,
  parsePastedGlossaryText,
  matchGlossaryInText,
  analyzeGlossaryHealth,
  GLOSSARY_SANDBOX_SAMPLE,
} from '../components/Settings/panels/GlossaryPanel';
import { OnlinePanel, DEFAULT_ONLINE_BENCH_TEXT } from '../components/Settings/panels/OnlinePanel';
import { SettingsDashboard } from '../components/Settings/SettingsDashboard';
import { useSettingsStore } from '../stores/useSettingsStore';
import { DEFAULT_SETTINGS } from '../services/defaultSettings';
import * as ipc from '../services/tauri';
import type { UserGlossaryEntry, UniversalTranslationRequest } from '../services/types';

const BASE_GLOSSARY: UserGlossaryEntry[] = [
  {
    id: 'g-1',
    source: 'Principled BSDF',
    target: '原理化 BSDF',
    category: 'Blender',
    note: '核心着色器节点',
    createdAt: 1725500000000,
  },
  {
    id: 'g-2',
    source: 'Normal Map',
    target: '法线贴图',
    category: 'CG/3D',
    note: '切线空间法线信息',
    createdAt: 1725500001000,
  },
  {
    id: 'g-3',
    source: 'Roughness',
    target: '粗糙度',
    category: 'CG/3D',
    note: '微表面粗糙程度',
    createdAt: 1725500002000,
  },
];

describe('Wave 3: Glossary Engine Lab, Online Speed Bench & SettingsDashboard Deep-Link', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        onlineEngines: {
          google: true,
          bing: true,
          youdao: true,
          deepl: false,
          myMemory: false,
          baidu: false,
          baiduLlm: false,
          tencent: true,
          lingva: true,
          caiyun: false,
          urban: false,
          volcengine: false,
          yandex: false,
        },
      },
      initialSettings: { ...DEFAULT_SETTINGS },
      isDirty: false,
      isLoading: false,
      hasLoadedSettings: true,
      isSaving: false,
      toastMessage: null,
      fetchSettings: async () => {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  describe('GlossaryPanel: Pure Parsers, Sandbox, Paste Import, Health Audit & Batch Governance', () => {
    it('parsePastedGlossaryText parses Markdown tables, arrow/equals lines, TSV and CSV while skipping headers and dividers', () => {
      const mixedText = [
        '| 原词 | 译文 | 分类 | 备注 |',
        '| --- | :---: | --- | --- |',
        '| Subsurface Scattering | 次表面散射 | Blender | 皮肤与玉石透光 |',
        'IOR -> 折射率',
        'Emission → 自发光',
        'Specular = 高光反射',
        'Ambient Occlusion\t环境光遮蔽\tCG/3D\t缝隙暗角',
        '"Base Color","基础颜色","PBR","漫反射,基色"',
      ].join('\n');

      const parsed = parsePastedGlossaryText(mixedText);
      expect(parsed).toHaveLength(6);
      expect(parsed[0]).toMatchObject({
        source: 'Subsurface Scattering',
        target: '次表面散射',
        category: 'Blender',
        note: '皮肤与玉石透光',
      });
      expect(parsed[1]).toMatchObject({ source: 'IOR', target: '折射率', category: '通用' });
      expect(parsed[2]).toMatchObject({ source: 'Emission', target: '自发光' });
      expect(parsed[3]).toMatchObject({ source: 'Specular', target: '高光反射' });
      expect(parsed[4]).toMatchObject({
        source: 'Ambient Occlusion',
        target: '环境光遮蔽',
        category: 'CG/3D',
        note: '缝隙暗角',
      });
      expect(parsed[5]).toMatchObject({
        source: 'Base Color',
        target: '基础颜色',
        category: 'PBR',
        note: '漫反射,基色',
      });
    });

    it('matches terms in real-time sandbox with case-insensitivity, punctuation stripping, replacement and LLM prompt snippet', async () => {
      vi.spyOn(ipc, 'cmdGetCustomGlossary').mockResolvedValue([...BASE_GLOSSARY]);

      render(<GlossaryPanel />);
      expect(await screen.findByText('Principled BSDF')).toBeInTheDocument();

      const sandboxCard = screen.getByTestId('glossary-sandbox-card');
      expect(sandboxCard).toBeInTheDocument();

      // Click one-click sample sentence button
      fireEvent.click(screen.getByTestId('glossary-sandbox-sample-btn'));
      expect((screen.getByTestId('glossary-sandbox-input') as HTMLTextAreaElement).value).toBe(
        GLOSSARY_SANDBOX_SAMPLE
      );

      expect(screen.getByTestId('glossary-sandbox-hit-count')).toHaveTextContent('命中 3 条术语');
      expect(screen.getByTestId('glossary-sandbox-replaced')).toHaveTextContent(
        'Connect 法线贴图 to 原理化 BSDF 粗糙度:'
      );
      const promptEl = screen.getByTestId('glossary-sandbox-prompt');
      expect(promptEl).toHaveTextContent('[专属术语强制约束]');
      expect(promptEl).toHaveTextContent('"Normal Map" => "法线贴图"');
      expect(promptEl).toHaveTextContent('"Principled BSDF" => "原理化 BSDF"');
      expect(promptEl).toHaveTextContent('"Roughness" => "粗糙度"');

      // Case-insensitive + surrounding punctuation verification
      const lowerRes = matchGlossaryInText('adjust (normal map), and roughness!', BASE_GLOSSARY);
      expect(lowerRes.matchedEntries.map((e) => e.source)).toEqual(['Normal Map', 'Roughness']);
      expect(lowerRes.replacedText).toBe('adjust (法线贴图), and 粗糙度!');
    });

    it('opens paste import glass modal, previews Markdown/arrow entries and imports via cmdImportCustomGlossary', async () => {
      let storeEntries = [...BASE_GLOSSARY];
      vi.spyOn(ipc, 'cmdGetCustomGlossary').mockImplementation(async () => [...storeEntries]);
      const importSpy = vi.spyOn(ipc, 'cmdImportCustomGlossary').mockImplementation(async (entries, mode) => {
        if (mode === 'replace') {
          storeEntries = [...entries];
        } else {
          storeEntries = [...storeEntries, ...entries];
        }
        return {
          totalParsed: entries.length,
          added: entries.length,
          updated: 0,
          skipped: 0,
          totalAfter: storeEntries.length,
        };
      });

      render(<GlossaryPanel />);
      expect(await screen.findByText('Principled BSDF')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('glossary-paste-import-btn'));
      const modal = screen.getByTestId('glossary-paste-modal');
      expect(modal).toBeInTheDocument();

      const textarea = within(modal).getByTestId('glossary-paste-textarea');
      fireEvent.change(textarea, {
        target: {
          value: [
            '| 原词 | 译文 | 分类 | 备注 |',
            '| --- | --- | --- | --- |',
            '| Bevel | 倒角 | Blender | 边角修饰 |',
            'Metallic -> 金属度',
            'IOR → 折射率',
          ].join('\n'),
        },
      });

      expect(within(modal).getByTestId('glossary-paste-preview-count')).toHaveTextContent('已解析 3 条有效词条');

      fireEvent.click(within(modal).getByTestId('glossary-paste-confirm-btn'));

      await waitFor(() => {
        expect(importSpy).toHaveBeenCalledTimes(1);
      });
      const [passedEntries, passedMode] = importSpy.mock.calls[0];
      expect(passedMode).toBe('merge');
      expect(passedEntries.map((e) => e.source)).toEqual(['Bevel', 'Metallic', 'IOR']);
      expect(screen.queryByTestId('glossary-paste-modal')).not.toBeInTheDocument();
      expect(await screen.findByText('Bevel')).toBeInTheDocument();

      // Verify replace mode option also routes 'replace' to cmdImportCustomGlossary
      fireEvent.click(screen.getByTestId('glossary-paste-import-btn'));
      const modal2 = screen.getByTestId('glossary-paste-modal');
      fireEvent.click(within(modal2).getByTestId('glossary-paste-mode-replace'));
      fireEvent.change(within(modal2).getByTestId('glossary-paste-textarea'), {
        target: { value: 'Displacement = 置换贴图' },
      });
      fireEvent.click(within(modal2).getByTestId('glossary-paste-confirm-btn'));

      await waitFor(() => {
        expect(importSpy).toHaveBeenCalledTimes(2);
      });
      expect(importSpy.mock.calls[1][1]).toBe('replace');
      expect(importSpy.mock.calls[1][0]).toHaveLength(1);
      expect(importSpy.mock.calls[1][0][0]).toMatchObject({ source: 'Displacement', target: '置换贴图' });
    });

    it('runs health audit filter and supports batch category update & batch delete without window.confirm', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => true);
      const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});

      let storeEntries: UserGlossaryEntry[] = [
        ...BASE_GLOSSARY,
        { id: 'bad-single', source: 'X', target: '未知轴', category: 'CG/3D', note: '单字符规则', createdAt: 1 },
        { id: 'bad-same', source: 'UV', target: 'uv', category: 'CG/3D', note: '同词映射', createdAt: 2 },
        { id: 'bad-meta', source: 'Shader', target: '着色器', category: '', createdAt: 3 },
      ];

      const report = analyzeGlossaryHealth(storeEntries);
      expect(report.issueEntryCount).toBe(3);
      expect(report.counts).toEqual({ singleChar: 1, sameMapping: 1, missingMeta: 1 });

      vi.spyOn(ipc, 'cmdGetCustomGlossary').mockImplementation(async () => [...storeEntries]);
      const upsertSpy = vi.spyOn(ipc, 'cmdUpsertCustomGlossaryEntry').mockImplementation(async (entry) => {
        storeEntries = storeEntries.map((item) => (item.id === entry.id ? entry : item));
      });
      const deleteSpy = vi.spyOn(ipc, 'cmdDeleteCustomGlossaryEntry').mockImplementation(async (id) => {
        storeEntries = storeEntries.filter((item) => item.id !== id);
        return true;
      });

      render(<GlossaryPanel />);
      expect(await screen.findByText('Shader')).toBeInTheDocument();

      // Toggle health audit filter -> only 3 problematic entries remain visible
      const healthToggle = screen.getByTestId('glossary-health-toggle');
      expect(healthToggle).toHaveTextContent('健康体检 (3)');
      fireEvent.click(healthToggle);

      expect(screen.getByTestId('glossary-health-summary')).toBeInTheDocument();
      expect(screen.queryByText('Principled BSDF')).not.toBeInTheDocument();
      expect(screen.getByText('X')).toBeInTheDocument();
      expect(screen.getByText('UV')).toBeInTheDocument();
      expect(screen.getByText('Shader')).toBeInTheDocument();

      // Select all filtered items -> inline batch bar appears
      fireEvent.click(screen.getByTestId('glossary-select-all'));
      const batchBar = screen.getByTestId('glossary-batch-bar');
      expect(batchBar).toHaveTextContent('已选中 3 条词条');

      // Batch update category
      fireEvent.change(screen.getByTestId('glossary-batch-category-input'), {
        target: { value: '待复核' },
      });
      fireEvent.click(screen.getByTestId('glossary-batch-category-btn'));

      await waitFor(() => {
        expect(upsertSpy).toHaveBeenCalledTimes(3);
      });
      expect(storeEntries.find((e) => e.id === 'bad-meta')?.category).toBe('待复核');

      // Select two rows and batch delete
      fireEvent.click(screen.getByTestId('glossary-select-row-bad-single'));
      fireEvent.click(screen.getByTestId('glossary-select-row-bad-same'));
      expect(screen.getByTestId('glossary-batch-bar')).toHaveTextContent('已选中 2 条词条');

      fireEvent.click(screen.getByTestId('glossary-batch-delete-btn'));

      await waitFor(() => {
        expect(deleteSpy).toHaveBeenCalledTimes(2);
      });
      expect(screen.queryByText('UV')).not.toBeInTheDocument();
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(alertSpy).not.toHaveBeenCalled();
    });
  });

  describe('OnlinePanel: Concurrent Speed Bench & Keep Fastest Top 3', () => {
    it('benchmarks all enabled engines concurrently, ranks by latency, and keeps only fastest top 3', async () => {
      // Simulate deterministic per-engine latencies using performance.now mock
      const latencyMap: Record<string, number> = {
        google: 480,
        bing: 120,
        youdao: 210,
        tencent: 95,
        lingva: 310,
      };
      const translationMap: Record<string, string> = {
        google: '次表面散射模拟半透明材料内部的光传输。',
        bing: '次表面散射模拟光在半透明材质内部的传播。',
        youdao: '次表面散射模拟了半透明材料内的光传输。',
        tencent: '次表面散射模拟半透明物体内部的光线传输。',
        lingva: '[网络连接超时 / 点击重试]', // failed engine
      };

      let fakeClock = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => fakeClock);

      const calls: UniversalTranslationRequest[] = [];
      vi.spyOn(ipc, 'cmdUniversalTranslate').mockImplementation(async (req) => {
        calls.push(req);
        const engId = req.forcedEngine || 'unknown';
        // Advance clock cleanly per engine using staggered microtasks
        const ms = latencyMap[engId] ?? 500;
        await new Promise((resolve) => setTimeout(resolve, Math.floor(ms / 25)));
        fakeClock = 1000 + ms;
        return {
          original: req.text,
          detectedLang: 'en',
          mainTranslation: translationMap[engId] || '',
          engines: [
            {
              engineName: engId,
              translated: translationMap[engId] || '',
              sourceTier: 'Online Fallback',
            },
          ],
        };
      });

      render(<OnlinePanel />);

      const benchCard = screen.getByTestId('online-speed-bench-card');
      expect(benchCard).toBeInTheDocument();
      expect((screen.getByTestId('online-bench-input') as HTMLInputElement).value).toBe(
        DEFAULT_ONLINE_BENCH_TEXT
      );

      fireEvent.click(screen.getByTestId('online-bench-run-btn'));

      const leaderboard = await screen.findByTestId('online-bench-leaderboard');
      expect(leaderboard).toBeInTheDocument();

      // Verify all 5 enabled engines were invoked with forcedEngine & skipLlm: true
      expect(calls).toHaveLength(5);
      expect(calls.map((c) => c.forcedEngine).sort()).toEqual(
        ['bing', 'google', 'lingva', 'tencent', 'youdao']
      );
      for (const req of calls) {
        expect(req).toMatchObject({
          text: DEFAULT_ONLINE_BENCH_TEXT,
          sourceLang: 'en',
          targetLang: 'zh-CN',
          preset: 'auto',
          skipLlm: true,
        });
      }

      // Check leaderboard order: fastest ok engines first (tencent -> bing -> youdao -> google), failed (lingva) last
      const rowEls = Array.from(leaderboard.querySelectorAll('[data-testid^="online-bench-row-"]'));
      expect(rowEls.map((el) => el.getAttribute('data-testid'))).toEqual([
        'online-bench-row-tencent',
        'online-bench-row-bing',
        'online-bench-row-youdao',
        'online-bench-row-google',
        'online-bench-row-lingva',
      ]);

      // Champion badge appears on #1 fastest working engine
      expect(within(rowEls[0] as HTMLElement).getByTestId('online-bench-champion-badge')).toBeInTheDocument();
      expect(within(rowEls[4] as HTMLElement).getByText('异常/不可用')).toBeInTheDocument();

      // Click "仅开启最快前 3 引擎" -> keeps tencent, bing, youdao and disables google & lingva
      const keepBtn = screen.getByTestId('online-keep-fastest-btn');
      fireEvent.click(keepBtn);

      const updatedOnline = useSettingsStore.getState().settings.onlineEngines!;
      expect(updatedOnline.tencent).toBe(true);
      expect(updatedOnline.bing).toBe(true);
      expect(updatedOnline.youdao).toBe(true);
      expect(updatedOnline.google).toBe(false);
      expect(updatedOnline.lingva).toBe(false);
      expect(screen.getByTestId('online-bench-optimize-notice')).toHaveTextContent('仅开启最快前 3 引擎');
    });
  });

  describe('SettingsDashboard: Mounted initialCategory Deep-Link & Expanded Search Index', () => {
    it('syncs activeCategory immediately when initialCategory changes on an already-mounted SettingsDashboard', async () => {
      vi.spyOn(ipc, 'cmdGetCustomGlossary').mockResolvedValue([]);
      const onInitialApplied = vi.fn();

      const { rerender } = render(<SettingsDashboard />);
      expect(screen.getByTestId('settings-sticky-header')).toHaveTextContent('外观与个性化');

      // Deep-link to glossary while already mounted
      rerender(<SettingsDashboard initialCategory="glossary" onInitialApplied={onInitialApplied} />);
      expect(screen.getByTestId('settings-sticky-header')).toHaveTextContent('专属术语库');
      expect(onInitialApplied).toHaveBeenCalledTimes(1);

      // Deep-link to online while already mounted
      rerender(<SettingsDashboard initialCategory="online" onInitialApplied={onInitialApplied} />);
      expect(screen.getByTestId('settings-sticky-header')).toHaveTextContent('在线引擎');
      expect(onInitialApplied).toHaveBeenCalledTimes(2);
    });

    it('finds newly indexed Wave 3 capabilities via settings search box', async () => {
      vi.spyOn(ipc, 'cmdGetCustomGlossary').mockResolvedValue([]);
      vi.spyOn(ipc, 'cmdGetOcrEngineStatus').mockResolvedValue({ status: 'ready', detail: 'OK' });
      vi.spyOn(ipc, 'cmdGetAutoStart').mockResolvedValue(false);

      render(<SettingsDashboard />);
      const searchInput = screen.getByTestId('settings-search-input');

      const queries: Array<[string, string, string]> = [
        ['在线引擎并发测速', '在线引擎并发测速', '在线引擎'],
        ['术语匹配沙盒与粘贴导入', '术语匹配沙盒与粘贴导入', '专属术语库'],
        ['全局命令面板', '全局命令面板', '快捷键与 AI 模型'],
        ['保轴双语字幕导出', '保轴双语字幕导出', '偏好与优先级'],
      ];

      for (const [query, expectedTitle, expectedHeader] of queries) {
        fireEvent.focus(searchInput);
        fireEvent.change(searchInput, { target: { value: query } });
        const popover = screen.getByTestId('settings-search-results');
        expect(popover).toHaveTextContent(expectedTitle);
        fireEvent.click(within(popover).getByText(expectedTitle));
        expect(screen.getByTestId('settings-sticky-header')).toHaveTextContent(expectedHeader);
      }

      await waitFor(() => {
        expect(screen.getByTestId('ocr-status-badge')).toHaveTextContent('ready');
      });
    });
  });
});
