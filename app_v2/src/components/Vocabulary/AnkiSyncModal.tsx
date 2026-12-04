import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  GraduationCap,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Download,
  Copy,
  Check,
  X,
  Layers,
  Sparkles,
  FileText,
  Settings,
  RotateCw,
  Tag,
} from 'lucide-react';
import {
  cmdAnkiCheckConnection,
  cmdAnkiSyncNotes,
  cmdAnkiExportFile,
  cmdExportAnki,
} from '../../services/tauri';
import { useSettingsStore } from '../../stores/useSettingsStore';
import type { HistoryItem, AnkiCheckResult, AnkiNotePayload, AnkiSyncResult } from '../../services/types';

interface AnkiSyncModalProps {
  isOpen: boolean;
  onClose: () => void;
  items: HistoryItem[];
  selectedIds?: Set<string>;
}

const DEFAULT_ANKI_ENDPOINT = 'http://127.0.0.1:8765';
const DEFAULT_DECK = 'Catwalk Vocabulary';
const ANKICONNECT_CODE = '2055492159';

type AnkiCardTemplate = 'classic' | 'cg_pro' | 'cloze';

const ANKI_TEMPLATES: { id: AnkiCardTemplate; label: string; desc: string }[] = [
  { id: 'classic', label: '经典双语卡', desc: '原词 / 音标 / 核心译文' },
  { id: 'cg_pro', label: 'CG 专业详卡', desc: '含领域徽章与术语上下文' },
  { id: 'cloze', label: '拼写填空卡', desc: '首字母填空强化英文拼写' },
];

const QUICK_TAG_PRESETS = ['CG', 'Blender', '高频', '学术'] as const;

function buildClozeMask(text: string): string {
  return text.replace(/[A-Za-z]+/g, (word) => {
    if (word.length <= 1) return word;
    return `${word[0]}${'_'.repeat(Math.min(word.length - 1, 8))}`;
  });
}

export const AnkiSyncModal: React.FC<AnkiSyncModalProps> = ({
  isOpen,
  onClose,
  items,
  selectedIds,
}) => {
  const { settings, setAnkiSettings } = useSettingsStore();

  const [endpoint, setEndpoint] = useState<string>(
    settings.ankiSettings?.endpoint || DEFAULT_ANKI_ENDPOINT
  );
  const [deckName, setDeckName] = useState<string>(
    settings.ankiSettings?.deckName || DEFAULT_DECK
  );
  const [tagsInput, setTagsInput] = useState<string>(
    (settings.ankiSettings?.tags || ['Catwalk', 'Vocabulary']).join(', ')
  );

  const [checking, setChecking] = useState(false);
  const [ankiStatus, setAnkiStatus] = useState<AnkiCheckResult | null>(null);
  const checkSeqRef = useRef(0);

  const [isSyncing, setIsSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<AnkiSyncResult | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  const [cardTemplate, setCardTemplate] = useState<AnkiCardTemplate>('classic');
  const [isPreviewFlipped, setIsPreviewFlipped] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // 决定同步目标生词集合：若在列表勾选了项则优先同步勾选项，否则同步传入的所有生词
  const targetItems = useMemo(() => {
    if (selectedIds && selectedIds.size > 0) {
      return items.filter((i) => selectedIds.has(i.id));
    }
    return items;
  }, [items, selectedIds]);

  const parsedTags = useMemo(
    () =>
      tagsInput
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    [tagsInput]
  );

  const previewSample = useMemo(() => {
    const first = targetItems[0] as (HistoryItem & { phonetic?: string; context?: string; category?: string }) | undefined;
    if (first) {
      return {
        original: first.original,
        translated: first.translated,
        phonetic: first.phonetic || '',
        context: first.context || '',
        category: first.category || first.sourceTier || '生词本',
      };
    }
    return {
      original: 'Subsurface Scattering',
      translated: '次表面散射',
      phonetic: '/ˈsʌbsɜːrfɪs ˈskætərɪŋ/',
      context: '用于皮肤、蜡质、玉石等半透明材质的次表面光线穿透模拟',
      category: 'Blender',
    };
  }, [targetItems]);

  const handleToggleQuickTag = (tag: string) => {
    const normalized = tag.trim().toLowerCase();
    const exists = parsedTags.some((t) => t.toLowerCase() === normalized);
    const nextTags = exists
      ? parsedTags.filter((t) => t.toLowerCase() !== normalized)
      : [...parsedTags, tag];
    setTagsInput(nextTags.join(', '));
  };

  // 打开时自动探测 AnkiConnect 状态
  const checkConnection = async (customEndpoint?: string) => {
    const seq = ++checkSeqRef.current;
    setChecking(true);
    setAnkiStatus(null);
    setSyncResult(null);
    try {
      const ep = (customEndpoint ?? endpoint).trim() || DEFAULT_ANKI_ENDPOINT;
      const res = await cmdAnkiCheckConnection(ep);
      if (seq !== checkSeqRef.current) return;
      setAnkiStatus(res);
      if (res.connected && res.decks && res.decks.length > 0) {
        if (!res.decks.includes(deckName) && !deckName) {
          setDeckName(res.decks[0]);
        }
      }
    } catch (err: any) {
      if (seq !== checkSeqRef.current) return;
      setAnkiStatus({
        connected: false,
        version: 0,
        decks: [],
        models: [],
        message: err?.message || '无法连接至 AnkiConnect',
      });
    } finally {
      if (seq === checkSeqRef.current) setChecking(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      checkConnection();
    } else {
      setSyncResult(null);
    }
    return () => { ++checkSeqRef.current; };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleCopyCode = () => {
    navigator.clipboard?.writeText?.(ANKICONNECT_CODE)?.catch?.(() => {});
    setCopiedCode(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedCode(false), 2000);
  };

  const handleSaveSettings = () => {
    const tags = tagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    setAnkiSettings({
      endpoint: endpoint.trim() || DEFAULT_ANKI_ENDPOINT,
      deckName: deckName.trim() || DEFAULT_DECK,
      tags,
    });
  };

  // 将 HistoryItem 转换为 AnkiNotePayload
  const prepareNotes = (): AnkiNotePayload[] => {
    const tags = tagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    return targetItems.map((item) => {
      const baseContext = (item as any).context as string | undefined;
      const category = (item as any).category || item.sourceTier || '生词本';
      const templateContext =
        baseContext ||
        (cardTemplate === 'cg_pro'
          ? `[CG 专业详卡 · ${category}] 适用于管线材质 / 节点与三维工作流对照`
          : cardTemplate === 'cloze'
          ? `[拼写填空] ${buildClozeMask(item.original)}`
          : undefined);

      return {
        original: item.original,
        translated: item.translated,
        phonetic: (item as any).phonetic,
        context: templateContext,
        category,
        tags,
      };
    });
  };

  // 1. 实时一键同步到 AnkiConnect
  const handleSyncToAnki = async () => {
    if (targetItems.length === 0 || !ankiStatus?.connected) return;
    setIsSyncing(true);
    setSyncResult(null);
    handleSaveSettings();
    try {
      const notes = prepareNotes();
      const res = await cmdAnkiSyncNotes(
        notes,
        deckName.trim() || DEFAULT_DECK,
        endpoint.trim() || DEFAULT_ANKI_ENDPOINT
      );
      setSyncResult(res);
    } catch (err: any) {
      setSyncResult({
        total: targetItems.length,
        added: 0,
        skipped: 0,
        errors: [err?.message || '同步失败，请检查 Anki 连接'],
      });
    } finally {
      setIsSyncing(false);
    }
  };

  // 2. 免插件导出标准 Anki TSV 文件
  const handleExportAnkiTsv = async () => {
    if (targetItems.length === 0) return;
    try {
      const notes = prepareNotes();
      const tsvContent = await cmdAnkiExportFile(notes);
      const blob = new Blob([tsvContent], { type: 'text/tab-separated-values;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.setAttribute('href', url);
      link.setAttribute('download', `anki_deck_${deckName.replace(/\s+/g, '_')}_${Date.now()}.tsv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Anki export failed:', err);
    }
  };

  // 3. 导出普通 CSV 文件
  const handleExportLegacyCsv = async () => {
    if (targetItems.length === 0) return;
    try {
      const csv = await cmdExportAnki(targetItems);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.setAttribute('href', url);
      link.setAttribute('download', `catwalk_vocabulary_${Date.now()}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('CSV export failed:', err);
    }
  };

  const modalNode = (
    <div className="fixed inset-0 z-[520] flex items-center justify-center p-4">
      <div
        className="vision-modal-backdrop absolute inset-0 animate-fade-in"
        onClick={onClose}
      />
      <div
        data-testid="anki-sync-modal"
        className="vision-modal-shell animate-modal-pop relative w-full max-w-lg rounded-[22px] overflow-hidden flex flex-col"
        style={{ maxHeight: '90vh', color: 'var(--g-text-1)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 py-3.5 border-b shrink-0"
          style={{ borderColor: 'var(--g-hairline)' }}
        >
          <div className="flex items-center space-x-2.5">
            <div
              className="p-2 rounded-xl"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
            >
              <GraduationCap className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold flex items-center gap-1.5">
                <span>同步生词到 Anki</span>
                <span
                  className="text-[10px] px-2 py-0.5 rounded-full font-mono font-semibold"
                  style={{
                    background: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                    border: '1px solid var(--accent-border)',
                  }}
                >
                  双轨闭环
                </span>
              </h3>
              <p className="text-[11px]" style={{ color: 'var(--g-text-3)' }}>
                支持本地 AnkiConnect 无缝直连同步，或一键导出专业制表符卡片
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="lg-btn lg-btn-ghost !p-1.5 cursor-pointer"
            title="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-5 space-y-3.5 overflow-y-auto scrollbar-thin">
          {/* 连接状态条 */}
          <div
            className={`p-3 rounded-2xl border flex items-center justify-between text-xs transition-colors ${
              checking
                ? 'bg-blue-500/10 border-blue-500/30 text-blue-500'
                : ankiStatus?.connected
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-500'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-500'
            }`}
          >
            <div className="flex items-center space-x-2">
              {checking ? (
                <RefreshCw className="h-4 w-4 animate-spin shrink-0" />
              ) : ankiStatus?.connected ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertCircle className="h-4 w-4 shrink-0" />
              )}
              <div className="flex flex-col">
                <span className="font-semibold">
                  {checking
                    ? '正在探测本地 AnkiConnect 服务...'
                    : ankiStatus?.connected
                    ? `AnkiConnect 已连接 (API v${ankiStatus.version})`
                    : '未连接到 AnkiConnect'}
                </span>
                {!checking && !ankiStatus?.connected && (
                  <span className="text-[11px] opacity-80">
                    未检测到运行中的 Anki (端口 8765)，可按下方指南开启或直接导出文件
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center space-x-1.5 shrink-0">
              <button
                type="button"
                onClick={() => checkConnection()}
                disabled={checking}
                className="lg-btn !p-1.5 cursor-pointer"
                title="重新检测连接"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => setShowConfig(!showConfig)}
                className="lg-btn !p-1.5 cursor-pointer"
                title="配置端点与选项"
              >
                <Settings className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* 高级设置抽屉（端点地址修改） */}
          {showConfig && (
            <div className="lg-inset p-3.5 !rounded-2xl text-xs space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold">AnkiConnect 端点地址</span>
                <button
                  type="button"
                  onClick={() => {
                    setEndpoint(DEFAULT_ANKI_ENDPOINT);
                    checkConnection(DEFAULT_ANKI_ENDPOINT);
                  }}
                  className="text-[11px] hover:underline cursor-pointer font-semibold"
                  style={{ color: 'var(--accent-text)' }}
                >
                  恢复默认 (8765)
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={endpoint}
                  onChange={(e) => {
                    ++checkSeqRef.current;
                    setEndpoint(e.target.value);
                    setChecking(false);
                    setAnkiStatus(null);
                    setSyncResult(null);
                  }}
                  placeholder="http://127.0.0.1:8765"
                  className="lg-input flex-1 !px-3 !py-1.5 text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={() => checkConnection(endpoint)}
                  className="lg-btn lg-btn-primary !px-3 !py-1.5 text-xs cursor-pointer"
                >
                  测试连接
                </button>
              </div>
            </div>
          )}

          {/* 🎴 Anki 正反面实时翻转预览舞台 + 3 套制卡模板 */}
          <div className="lg-inset p-3.5 !rounded-2xl space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-bold flex items-center gap-1.5" style={{ color: 'var(--g-text-2)' }}>
                <span>🎴 卡片实时预览</span>
                <span
                  className="text-[10px] font-mono px-1.5 py-0.5 rounded-full border"
                  style={{
                    background: 'var(--accent-soft)',
                    borderColor: 'var(--accent-border)',
                    color: 'var(--accent-text)',
                  }}
                >
                  {isPreviewFlipped ? '背面 · Back' : '正面 · Front'}
                </span>
              </span>

              {/* 3 套制卡风格模板切换 */}
              <div
                data-testid="anki-template-selector"
                className="flex items-center gap-1 flex-wrap"
              >
                {ANKI_TEMPLATES.map((tpl) => {
                  const active = cardTemplate === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      data-testid={`anki-template-${tpl.id}`}
                      aria-pressed={active}
                      onClick={() => setCardTemplate(tpl.id)}
                      className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border transition cursor-pointer ${
                        active
                          ? 'bg-[var(--accent)] text-white border-[var(--accent)] shadow-xs'
                          : 'hover:bg-[var(--g-surface-3)]'
                      }`}
                      style={
                        !active
                          ? {
                              background: 'var(--g-surface)',
                              borderColor: 'var(--g-hairline)',
                              color: 'var(--g-text-2)',
                            }
                          : undefined
                      }
                      title={tpl.desc}
                    >
                      {tpl.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 可点击翻转的正反面预览卡 */}
            <div
              role="button"
              tabIndex={0}
              data-testid="anki-card-preview"
              data-flipped={isPreviewFlipped ? 'true' : 'false'}
              data-template={cardTemplate}
              onClick={() => setIsPreviewFlipped((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setIsPreviewFlipped((v) => !v);
                }
              }}
              className="rounded-xl border p-4 cursor-pointer select-none transition-all hover:border-[var(--accent-border)] active:scale-[0.99] space-y-2.5"
              style={{
                background: 'var(--g-surface)',
                borderColor: isPreviewFlipped ? 'var(--accent-border)' : 'var(--g-hairline)',
              }}
              title="点击翻转预览卡片正反面效果"
            >
              {!isPreviewFlipped ? (
                <div className="space-y-2 text-center animate-fade-in">
                  <div className="flex items-center justify-center gap-1.5 flex-wrap">
                    <span
                      className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded-full border"
                      style={{
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent-text)',
                      }}
                    >
                      {cardTemplate === 'cg_pro'
                        ? `CG 领域 · ${previewSample.category}`
                        : cardTemplate === 'cloze'
                        ? '拼写填空挑战'
                        : previewSample.category}
                    </span>
                    {cardTemplate === 'cg_pro' && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-md border font-mono" style={{ borderColor: 'var(--g-hairline)', color: 'var(--g-text-3)' }}>
                        专业详卡
                      </span>
                    )}
                  </div>

                  {cardTemplate === 'cloze' ? (
                    <>
                      <p className="text-base font-extrabold font-mono tracking-wider break-words" style={{ color: 'var(--accent-text)' }}>
                        {buildClozeMask(previewSample.original)}
                      </p>
                      <p className="text-xs font-semibold" style={{ color: 'var(--g-text-2)' }}>
                        提示释义：{previewSample.translated}
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-lg font-extrabold tracking-tight break-words">
                        {previewSample.original}
                      </p>
                      {previewSample.phonetic && (
                        <p className="text-[11px] font-mono" style={{ color: 'var(--g-text-3)' }}>
                          {previewSample.phonetic}
                        </p>
                      )}
                    </>
                  )}

                  {parsedTags.length > 0 && (
                    <div className="flex items-center justify-center gap-1 flex-wrap pt-0.5">
                      {parsedTags.slice(0, 6).map((t) => (
                        <span
                          key={t}
                          className="text-[10px] font-mono px-1.5 py-0.5 rounded-md border"
                          style={{
                            background: 'var(--g-surface-2)',
                            borderColor: 'var(--g-hairline)',
                            color: 'var(--g-text-3)',
                          }}
                        >
                          #{t}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-2 text-center animate-fade-in">
                  <div className="flex items-center justify-center gap-1.5 flex-wrap">
                    <span className="text-[11px] font-mono" style={{ color: 'var(--g-text-3)' }}>
                      {previewSample.original}
                    </span>
                    <span
                      className="text-[10px] font-mono px-2 py-0.5 rounded-full border"
                      style={{
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent-text)',
                      }}
                    >
                      {previewSample.category}
                    </span>
                  </div>

                  <p className="text-lg font-extrabold break-words text-emerald-600 dark:text-emerald-400">
                    {previewSample.translated}
                  </p>

                  {cardTemplate === 'cg_pro' && (
                    <p
                      className="text-[11px] leading-relaxed px-2.5 py-1.5 rounded-lg border text-left"
                      style={{
                        background: 'var(--g-surface-2)',
                        borderColor: 'var(--g-hairline)',
                        color: 'var(--g-text-2)',
                      }}
                    >
                      {previewSample.context || `术语分类：${previewSample.category} · 适用于材质节点、渲染器与三维专业工作流双语对照记忆。`}
                    </p>
                  )}

                  {cardTemplate === 'cloze' && (
                    <p className="text-[11px] font-mono font-semibold" style={{ color: 'var(--accent-text)' }}>
                      完整拼写核对：{previewSample.original}
                    </p>
                  )}
                </div>
              )}

              <div className="flex items-center justify-center gap-1 text-[10px] pt-1 border-t" style={{ borderColor: 'var(--g-hairline)', color: 'var(--g-text-3)' }}>
                <RotateCw className="h-3 w-3" />
                <span>{isPreviewFlipped ? '点击翻回正面' : '点击翻转查看背面释义'}</span>
              </div>
            </div>
          </div>

          {/* 同步选项卡片 */}
          <div className="lg-inset p-4 !rounded-2xl space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold flex items-center gap-1.5" style={{ color: 'var(--g-text-2)' }}>
                <Sparkles className="h-3.5 w-3.5" style={{ color: 'var(--accent-text)' }} />
                <span>目标牌组 (Deck)</span>
              </span>
              <span className="text-[11px]" style={{ color: 'var(--g-text-3)' }}>
                若牌组不存在将自动创建
              </span>
            </div>

            {/* Deck 输入或选择框 */}
            <div className="relative">
              <input
                type="text"
                list="anki-deck-datalist"
                value={deckName}
                onChange={(e) => setDeckName(e.target.value)}
                placeholder="例如: Catwalk Vocabulary 或 默认"
                className="lg-input w-full !px-3 !py-2 text-xs font-medium"
              />
              <datalist id="anki-deck-datalist">
                {ankiStatus?.decks?.map((d) => (
                  <option key={d} value={d} />
                ))}
              </datalist>
            </div>

            {/* 标签配置 */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold" style={{ color: 'var(--g-text-2)' }}>
                卡片标签 (逗号分隔)
              </label>
              <input
                type="text"
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder="Catwalk, Vocabulary, CG"
                className="lg-input w-full !px-3 !py-1.5 text-xs"
              />
              {/* 快捷标签胶囊 */}
              <div data-testid="anki-quick-tags" className="flex items-center gap-1.5 flex-wrap pt-0.5">
                <span className="inline-flex items-center gap-1 text-[10.5px]" style={{ color: 'var(--g-text-3)' }}>
                  <Tag className="h-3 w-3" />
                  <span>快捷标签:</span>
                </span>
                {QUICK_TAG_PRESETS.map((tag) => {
                  const active = parsedTags.some((t) => t.toLowerCase() === tag.toLowerCase());
                  return (
                    <button
                      key={tag}
                      type="button"
                      data-testid={`anki-quick-tag-${tag}`}
                      aria-pressed={active}
                      onClick={() => handleToggleQuickTag(tag)}
                      className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold border transition cursor-pointer active:scale-95 ${
                        active ? 'shadow-xs' : 'hover:bg-[var(--g-surface-3)]'
                      }`}
                      style={
                        active
                          ? {
                              background: 'var(--accent-soft)',
                              borderColor: 'var(--accent-border)',
                              color: 'var(--accent-text)',
                            }
                          : {
                              background: 'var(--g-surface)',
                              borderColor: 'var(--g-hairline)',
                              color: 'var(--g-text-2)',
                            }
                      }
                    >
                      #{tag}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 待同步统计 */}
            <div className="pt-2 border-t flex items-center justify-between text-xs" style={{ borderColor: 'var(--g-hairline)' }}>
              <span style={{ color: 'var(--g-text-3)' }}>本次同步范围:</span>
              <span className="font-bold" style={{ color: 'var(--accent-text)' }}>
                {selectedIds && selectedIds.size > 0
                  ? `已勾选的 ${targetItems.length} 个生词`
                  : `生词本中全部 ${targetItems.length} 个生词`}
              </span>
            </div>
          </div>

          {/* 同步结果展示 */}
          {syncResult && (
            <div
              className={`p-3.5 rounded-2xl border text-xs space-y-1 animate-fade-in ${
                syncResult.errors.length > 0 && syncResult.added === 0
                  ? 'bg-rose-500/10 border-rose-500/30 text-rose-500'
                  : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-500'
              }`}
            >
              <div className="flex items-center space-x-2 font-bold">
                {syncResult.errors.length === 0 || syncResult.added > 0 ? (
                  <CheckCircle2 className="h-4 w-4" />
                ) : (
                  <AlertCircle className="h-4 w-4" />
                )}
                <span>
                  {syncResult.errors.length === 0
                    ? '🎉 同步成功！'
                    : syncResult.added > 0
                    ? '⚠️ 同步部分完成'
                    : '❌ 同步失败'}
                </span>
              </div>
              <p className="text-[11px] opacity-90 pl-6">
                共处理 {syncResult.total} 条，成功新增 {syncResult.added} 张卡片，跳过已存在{' '}
                {syncResult.skipped} 张卡片。
              </p>
              {syncResult.errors.length > 0 && (
                <div className="pl-6 pt-1 text-[10px] text-rose-400">
                  {syncResult.errors.slice(0, 3).map((err, idx) => (
                    <div key={idx}>• {err}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 若未连接：新手极速引导卡片 */}
          {!ankiStatus?.connected && (
            <div className="p-4 rounded-2xl border border-amber-500/25 bg-amber-500/8 text-xs space-y-2.5">
              <div className="flex items-center space-x-2 text-amber-500 font-bold">
                <Layers className="h-4 w-4" />
                <span>30 秒安装 AnkiConnect 插件（实现一键直连）</span>
              </div>
              <ol className="list-decimal list-inside space-y-1.5 text-[11px]" style={{ color: 'var(--g-text-2)' }}>
                <li>打开本地 Anki 桌面应用；</li>
                <li>
                  点击顶部菜单：<span className="font-semibold">工具 (Tools)</span> ➔{' '}
                  <span className="font-semibold">插件 (Add-ons)</span> ➔{' '}
                  <span className="font-semibold">获取插件 (Get Add-ons...)</span>；
                </li>
                <li className="flex items-center gap-1.5 flex-wrap">
                  <span>在弹出的代码框中输入插件代码:</span>
                  <button
                    type="button"
                    onClick={handleCopyCode}
                    className="inline-flex items-center gap-1 font-mono font-bold bg-amber-500/20 text-amber-600 dark:text-amber-400 px-2 py-0.5 rounded-lg cursor-pointer hover:bg-amber-500/30 transition"
                  >
                    {copiedCode ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{ANKICONNECT_CODE}</span>
                  </button>
                  <span className="text-[10px]" style={{ color: 'var(--g-text-3)' }}>(点击复制)</span>
                </li>
                <li>安装完成后点击确定并重启 Anki，回到此处点击「重新检测」即可！</li>
              </ol>
            </div>
          )}
        </div>

        {/* Footer 操作栏 */}
        <div
          className="px-5 py-3.5 border-t flex flex-col sm:flex-row items-center justify-between gap-2.5 shrink-0"
          style={{ borderColor: 'var(--g-hairline)', background: 'var(--g-surface-2)' }}
        >
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={handleExportAnkiTsv}
              disabled={targetItems.length === 0}
              className="lg-btn flex-1 sm:flex-none !px-3 !py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-40"
              title="导出带 HTML 卡片排版的 Anki 专用制表符文件，可在 Anki 直接点击「文件 ➔ 导入」"
            >
              <FileText className="h-3.5 w-3.5" style={{ color: 'var(--accent-text)' }} />
              <span>导出 Anki 文件 (.tsv)</span>
            </button>

            <button
              type="button"
              onClick={handleExportLegacyCsv}
              disabled={targetItems.length === 0}
              className="lg-btn flex-1 sm:flex-none !px-3 !py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-40"
              title="导出普通逗号分隔 CSV 文件"
            >
              <Download className="h-3.5 w-3.5" style={{ color: 'var(--g-text-3)' }} />
              <span>普通 CSV</span>
            </button>
          </div>

          {/* 直连同步主按钮 */}
          <button
            type="button"
            onClick={handleSyncToAnki}
            disabled={targetItems.length === 0 || !ankiStatus?.connected || isSyncing}
            className="lg-btn lg-btn-primary w-full sm:w-auto !px-5 !py-2 text-xs font-bold shadow-md cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {isSyncing ? (
              <>
                <RefreshCw className="h-4 w-4 animate-spin" />
                <span>同步中...</span>
              </>
            ) : (
              <>
                <GraduationCap className="h-4 w-4" />
                <span>一键同步至 Anki ({targetItems.length})</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
};
