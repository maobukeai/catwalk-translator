import React, { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  BookOpen, Sparkles, Plus, Trash2, Edit3, Search, Download, Upload, X,
  FileSpreadsheet, Copy, Check, Type, Languages, Tag, FileText, WifiOff,
  HardDriveDownload, CopyPlus, Layers,
} from 'lucide-react';
import { useSettingsStore } from '../../../stores/useSettingsStore';
import { useAppTheme } from '../../../hooks/useAppTheme';
import { GlassSelect } from '../../Common/GlassSelect';
import { GeneralDictCard } from './GeneralDictCard';
import {
  cmdOfflineStatus, cmdOfflineInstall, cmdOfflineUninstall,
} from '../../../services/tauri';
import type { OfflineEngineStatus } from '../../../services/tauri';
import type { CustomDictItem, PresetDicts } from '../../../services/types';
import { OcrModelsCard } from '../OcrModelsCard';

type PresetDictKey = keyof PresetDicts;
type GlobalSearchScope = 'all' | PresetDictKey | 'custom';

interface PresetDictMeta {
  id: PresetDictKey;
  keyt: PresetDictKey;
  shortLabel: string;
  categoryLabel: string;
  title: string;
  desc: string;
  icon: string;
  badgeLight: string;
  badgeDark: string;
}

const PRESET_DICT_META: readonly PresetDictMeta[] = [
  {
    id: 'blender',
    keyt: 'blender',
    shortLabel: 'Blender',
    categoryLabel: 'Blender',
    title: 'Blender 材质与节点词库',
    desc: 'Principled BSDF、Subsurface Scattering、Emission 等 31+ 核心节点',
    icon: '🧊',
    badgeLight: 'bg-orange-50 text-orange-700 border-orange-200',
    badgeDark: 'bg-orange-500/15 text-orange-300 border-orange-400/30',
  },
  {
    id: 'substance',
    keyt: 'substance',
    shortLabel: 'Substance',
    categoryLabel: 'Substance',
    title: 'Substance Painter 词库',
    desc: 'Height Range、AO 混合模式、Curvature 等 18+ 贴图绘制术语',
    icon: '🎨',
    badgeLight: 'bg-rose-50 text-rose-700 border-rose-200',
    badgeDark: 'bg-rose-500/15 text-rose-300 border-rose-400/30',
  },
  {
    id: 'unity',
    keyt: 'unity',
    shortLabel: 'Unity',
    categoryLabel: 'Unity',
    title: 'Unity 引擎词库',
    desc: 'NavMesh Surface、Rigidbody、Skinned Mesh Renderer 等 15+ 组件属性',
    icon: '🎮',
    badgeLight: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    badgeDark: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30',
  },
  {
    id: 'unreal',
    keyt: 'unreal',
    shortLabel: 'Unreal',
    categoryLabel: 'Unreal Engine',
    title: 'Unreal Engine 5 词库',
    desc: 'Nanite、Lumen、Virtual Shadow Map 等 24+ 次时代渲染管线术语',
    icon: '⚡',
    badgeLight: 'bg-sky-50 text-sky-700 border-sky-200',
    badgeDark: 'bg-sky-500/15 text-sky-300 border-sky-400/30',
  },
  {
    id: 'maya',
    keyt: 'maya',
    shortLabel: 'Maya',
    categoryLabel: 'Maya',
    title: 'Autodesk Maya 词库',
    desc: 'Bifrost、XGen、Arnold 渲染与程序化建模 17+ 术语',
    icon: '🧩',
    badgeLight: 'bg-teal-50 text-teal-700 border-teal-200',
    badgeDark: 'bg-teal-500/15 text-teal-300 border-teal-400/30',
  },
  {
    id: 'houdini',
    keyt: 'houdini',
    shortLabel: 'Houdini',
    categoryLabel: 'Houdini',
    title: 'Houdini 程序化词库',
    desc: 'SOP/DOP 层级、VEX 表达式、FLIP 解算等 16+ 节点术语',
    icon: '🌀',
    badgeLight: 'bg-violet-50 text-violet-700 border-violet-200',
    badgeDark: 'bg-violet-500/15 text-violet-300 border-violet-400/30',
  },
];

const QUICK_SEARCH_HINTS = ['Principled BSDF', 'Subsurface', 'Nanite', 'Bifrost', 'Vellum', 'NavMesh'];

const PRESET_DICTS_DATA: Record<PresetDictKey, { title: string; desc: string; terms: Record<string, string> }> = {
  blender: {
    title: 'Blender 材质与节点词库',
    desc: '3D/CG 节点、Shader 着色器与材质术语',
    terms: {
      "Principled BSDF": "原理化 BSDF",
      "Subsurface": "次表面",
      "Subsurface Scattering": "次表面散射",
      "Subsurface Radius": "次表面半径",
      "Roughness": "粗糙度",
      "Metallic": "金属度",
      "Anisotropic Tangent": "各向异性切线",
      "Sheen Tint": "光泽染色",
      "Clearcoat Roughness": "清漆粗糙度",
      "IOR": "折射率",
      "Transmission": "透射",
      "Emission": "自发光",
      "Normal Map": "法线贴图",
      "Bump Map": "凹凸贴图",
      "Displacement": "置换",
      "Environment Texture": "环境纹理",
      "Base Color": "基础色",
      "Subdivision Surface": "细分曲面",
      "Bevel": "倒角",
      "Boolean": "布尔",
      "Solidify": "实体化",
      "Array": "阵列",
      "Mirror": "镜像",
      "Remesh": "重构网格",
      "Shrinkwrap": "缩裹",
      "EEVEE Next": "EEVEE Next 渲染引擎",
      "Cycles": "Cycles 渲染器",
      "Denoising": "降噪",
      "Ray Tracing": "光线追踪",
      "Bloom": "泛光",
      "AgX": "AgX 色彩空间"
    }
  },
  substance: {
    title: 'Substance Painter 词库',
    desc: 'Height Range、AO 混合模式、Curvature 等贴图绘制面板术语',
    terms: {
      "Height Range": "高度范围",
      "AO Mixing Mode": "AO混合模式",
      "Curvature Blur Radius": "曲率模糊半径",
      "Subsurface": "次表面",
      "Roughness": "粗糙度",
      "Base Color": "基础色",
      "Metallic": "金属度",
      "Normal Space": "法线空间",
      "Opacity": "不透明度",
      "Curvature": "曲率",
      "World Space Normal": "世界空间法线",
      "Position": "位置图",
      "Thickness": "厚度图",
      "Smart Material": "智能材质",
      "Smart Mask": "智能遮罩",
      "Anchor Point": "锚点",
      "Tri-planar Projection": "三平面投影",
      "Metal Edge Wear": "金属边缘磨损"
    }
  },
  unity: {
    title: 'Unity 引擎词库',
    desc: 'NavMesh Surface、Rigidbody、Skinned Mesh Renderer 等组件属性',
    terms: {
      "NavMesh Surface": "NavMesh 表面",
      "NavMesh Agent": "NavMesh 寻路代理",
      "RigidBody Interpolate": "刚体插值",
      "Skinned Mesh Renderer Bounds": "蒙皮网格渲染器包围盒",
      "Base Color": "基础颜色",
      "Universal Render Pipeline": "通用渲染管线",
      "High Definition Render Pipeline": "高清晰度渲染管线",
      "Shader Graph": "着色器图表",
      "Mesh Renderer": "网格渲染器",
      "Global Illumination": "全局光照",
      "Lightmap": "光照贴图",
      "Screen Space Reflection": "屏幕空间反射",
      "Collision Detection": "碰撞检测",
      "Character Controller": "角色控制器",
      "Box Collider": "盒状碰撞体"
    }
  },
  unreal: {
    title: 'Unreal Engine 5 词库',
    desc: 'Nanite、Lumen、Virtual Shadow Map 等次时代渲染管线术语',
    terms: {
      "Nanite": "Nanite 虚拟化微多边形几何体",
      "Lumen": "Lumen 全局光照与反射",
      "World Partition": "世界分区系统",
      "Chaos Physics": "Chaos 物理与毁灭系统",
      "MetaHuman": "MetaHuman 高精度写实角色系统",
      "Blueprint": "蓝图可视化脚本",
      "Control Rig": "绑定控制动画绑定",
      "Sequencer": "Sequencer 过场动画编辑器",
      "Niagara": "Niagara 粒子特效系统",
      "Substrate": "Substrate 模块化材质系统",
      "Virtual Shadow Maps": "虚拟阴影贴图 (VSM)",
      "PCG": "程序化内容生成框架 (PCG)",
      "Metasound": "MetaSound 高性能音频图表",
      "Landscape": "地形系统",
      "Foliage": "植被刷工具",
      "Material Editor": "材质编辑器",
      "Post Process Volume": "后期处理体积",
      "Level Instance": "关卡实例",
      "Static Mesh": "静态网格体",
      "Skeletal Mesh": "骨骼网格体",
      "Actor": "Actor 场景物件",
      "Component": "组件",
      "Event Graph": "事件图表",
      "Construction Script": "构造脚本"
    }
  },
  maya: {
    title: 'Autodesk Maya 词库',
    desc: 'Bifrost、XGen、Arnold 渲染与程序化建模术语',
    terms: {
      "Bifrost": "Bifrost 流体与粒子程序化图表",
      "XGen": "XGen 毛发与植被生成系统",
      "Arnold Render": "Arnold 阿诺德渲染器",
      "MASH": "MASH 程序化运动图形工具集",
      "Skin Cluster": "皮肤蒙皮簇 (Skin Cluster)",
      "BlendShape": "融合变形 (BlendShape / 形变键)",
      "IK Handle": "IK 反向动力学句柄",
      "Constraint": "约束",
      "Outliner": "大纲视图 (Outliner)",
      "Node Editor": "节点编辑器",
      "Hypershade": "Hypershade 材质与着色器图表",
      "Graph Editor": "曲线编辑器",
      "Channel Box": "通道盒",
      "Attribute Editor": "属性编辑器",
      "UV Editor": "UV 编辑器",
      "Retopology": "重拓扑工具",
      "Quad Draw": "四边形绘制拓扑工具"
    }
  },
  houdini: {
    title: 'Houdini 程序化词库',
    desc: 'SOP/DOP 层级、VEX 表达式、FLIP 解算等节点术语',
    terms: {
      "SOP": "SOP 几何体节点层级 (Surface Operator)",
      "DOP": "DOP 动态动力学解算层级 (Dynamic Operator)",
      "VOP": "VOP 向量着色器/程序化节点 (VEX Operator)",
      "ROP": "ROP 渲染输出层级 (Render Operator)",
      "COP": "COP 合成节点层级 (Composite Operator)",
      "TOP": "TOP 任务与工作流节点 (Task Operator / PDG)",
      "Vellum": "Vellum 软体/布料/流体解算器",
      "Pyro FX": "Pyro 烟火与火焰烟雾解算器",
      "RBD Material Fracture": "RBD 刚体破碎材质破碎节点",
      "FLIP Fluid": "FLIP 粒子流体解算",
      "Solaris": "Solaris USD 组装与渲染环境",
      "Karma Render": "Karma USD 原生渲染引擎",
      "VEX": "VEX 高性能节点表达式语言",
      "Wrangler": "Attribute Wrangle 属性表达节点",
      "Packed Primitive": "打包基元 (Packed Primitive)",
      "Point Velocity": "点速度属性"
    }
  }
};

interface UnifiedSearchEntry {
  uid: string;
  source: PresetDictKey | 'custom';
  softwareLabel: string;
  icon: string;
  categoryLabel: string;
  badgeLight: string;
  badgeDark: string;
  original: string;
  translated: string;
  note?: string;
  enabled: boolean;
  customItem?: CustomDictItem;
}

const safeCopyText = (text: string) => {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      void navigator.clipboard.writeText(text);
    }
  } catch {
    // 忽略无剪贴板权限环境异常
  }
};

/** 专业词库：六个预置 DCC 词库跨库联合检索、自定义词条 CRUD(CSV 导入导出)、离线词条引擎、OCR 模型。
 * 自定义词条同时作为「术语强制表」参与全部翻译:精确命中直接出结果,未命中时注入 LLM 强制约束。 */
export const DictsPanel: React.FC = () => {
  const { isLight } = useAppTheme();
  const {
    settings,
    setPresetDictToggle,
    addCustomDictItem,
    updateCustomDictItem,
    deleteCustomDictItem,
    importCustomDictItems,
    installOfflineModel,
    uninstallOfflineModel,
    setAutoDetectPreset,
  } = useSettingsStore();

  // 跨库联合检索台状态
  const [globalSearchQuery, setGlobalSearchQuery] = useState('');
  const [globalSearchScope, setGlobalSearchScope] = useState<GlobalSearchScope>('all');
  const [recentlyClonedKey, setRecentlyClonedKey] = useState<string | null>(null);

  // 词库浏览与自定义词条 CRUD 状态
  const [presetViewerDictKey, setPresetViewerDictKey] = useState<PresetDictKey | null>(null);
  const [presetSearchQuery, setPresetSearchQuery] = useState('');

  const [customSearchQuery, setCustomSearchQuery] = useState('');
  const [showAddEditModal, setShowAddEditModal] = useState(false);
  const [editingCustomItem, setEditingCustomItem] = useState<CustomDictItem | null>(null);

  // Modal 表单状态
  const [formOriginal, setFormOriginal] = useState('');
  const [formTranslated, setFormTranslated] = useState('');
  const [formCategory, setFormCategory] = useState('通用CG');
  const [formNote, setFormNote] = useState('');
  const [copiedTerm, setCopiedTerm] = useState<string | null>(null);

  // 离线词库引擎：真实文件系统安装状态（Rust 端 offline.rs，无模拟下载）
  const [offlineEngineStatus, setOfflineEngineStatus] = useState<OfflineEngineStatus | null>(null);
  const [offlineBusy, setOfflineBusy] = useState(false);
  const [offlineError, setOfflineError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    cmdOfflineStatus()
      .then((st) => { if (!cancelled) setOfflineEngineStatus(st); })
      .catch((err) => { if (!cancelled) setOfflineError(`读取离线引擎状态失败：${String(err)}`); });
    return () => { cancelled = true; };
  }, []);

  const customItems = settings.customDictItems || [];

  // 已自定义原词快速查找表（用于判断内置词条是否已被克隆覆写）
  const customByLowerOriginal = useMemo(() => {
    const map = new Map<string, CustomDictItem>();
    for (const item of customItems) {
      map.set(item.original.trim().toLowerCase(), item);
    }
    return map;
  }, [customItems]);

  // 构建 6 大内置 DCC 词库 + 自定义词典统一索引
  const unifiedEntries = useMemo<UnifiedSearchEntry[]>(() => {
    const list: UnifiedSearchEntry[] = [];
    for (const item of customItems) {
      list.push({
        uid: `custom:${item.id}`,
        source: 'custom',
        softwareLabel: '自定义',
        icon: '✨',
        categoryLabel: item.category || '通用CG',
        badgeLight: 'bg-blue-50 text-blue-700 border-blue-200',
        badgeDark: 'bg-blue-500/15 text-blue-300 border-blue-400/30',
        original: item.original,
        translated: item.translated,
        note: item.note,
        enabled: true,
        customItem: item,
      });
    }
    for (const meta of PRESET_DICT_META) {
      const terms = PRESET_DICTS_DATA[meta.keyt]?.terms || {};
      const enabled = !!settings.presetDicts[meta.keyt];
      for (const [orig, trans] of Object.entries(terms)) {
        list.push({
          uid: `${meta.keyt}:${orig}`,
          source: meta.keyt,
          softwareLabel: meta.shortLabel,
          icon: meta.icon,
          categoryLabel: meta.categoryLabel,
          badgeLight: meta.badgeLight,
          badgeDark: meta.badgeDark,
          original: orig,
          translated: trans,
          enabled,
        });
      }
    }
    return list;
  }, [customItems, settings.presetDicts]);

  const trimmedGlobalQuery = globalSearchQuery.trim().toLowerCase();

  const globalSearchMatches = useMemo(() => {
    if (!trimmedGlobalQuery && globalSearchScope === 'all') return [];
    return unifiedEntries.filter((entry) => {
      if (globalSearchScope !== 'all' && entry.source !== globalSearchScope) return false;
      if (!trimmedGlobalQuery) return true;
      return (
        entry.original.toLowerCase().includes(trimmedGlobalQuery) ||
        entry.translated.toLowerCase().includes(trimmedGlobalQuery) ||
        entry.softwareLabel.toLowerCase().includes(trimmedGlobalQuery) ||
        (entry.note && entry.note.toLowerCase().includes(trimmedGlobalQuery))
      );
    });
  }, [unifiedEntries, trimmedGlobalQuery, globalSearchScope]);

  const enabledPresetCount = PRESET_DICT_META.filter((d) => !!settings.presetDicts[d.keyt]).length;

  const handleToggleAllPresets = (enabled: boolean) => {
    for (const meta of PRESET_DICT_META) {
      setPresetDictToggle(meta.keyt, enabled);
    }
  };

  const handleClonePresetTerm = (original: string, translated: string, categoryLabel: string, sourceLabel: string) => {
    const existing = customByLowerOriginal.get(original.trim().toLowerCase());
    if (existing) {
      openEditModal(existing);
      return;
    }
    addCustomDictItem({
      original,
      translated,
      category: categoryLabel,
      note: `克隆自内置 ${sourceLabel} 词库（可自由微调覆盖）`,
    });
    const key = `${sourceLabel}:${original}`;
    setRecentlyClonedKey(key);
    setTimeout(() => {
      setRecentlyClonedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const handleOfflineInstall = async () => {
    setOfflineError(null);
    setOfflineBusy(true);
    try {
      const st = await cmdOfflineInstall();
      setOfflineEngineStatus(st);
      if (st.installed) {
        installOfflineModel(st.modelId, st.modelName, Math.max(1, Math.round(st.storageBytes / (1024 * 1024))));
      }
    } catch (err) {
      setOfflineError(`离线引擎安装失败：${String(err)}`);
    } finally {
      setOfflineBusy(false);
    }
  };

  const handleOfflineUninstall = async () => {
    setOfflineError(null);
    setOfflineBusy(true);
    try {
      const st = await cmdOfflineUninstall();
      setOfflineEngineStatus(st);
      if (!st.installed) {
        uninstallOfflineModel(offlineEngineStatus?.modelId || 'offline-phrase-dict-v1');
      }
    } catch (err) {
      setOfflineError(`离线引擎卸载失败：${String(err)}`);
    } finally {
      setOfflineBusy(false);
    }
  };

  const openAddModal = (prefillOriginal = '') => {
    setEditingCustomItem(null);
    setFormOriginal(prefillOriginal);
    setFormTranslated('');
    setFormCategory('通用CG');
    setFormNote('');
    setShowAddEditModal(true);
  };

  const openEditModal = (item: CustomDictItem) => {
    setEditingCustomItem(item);
    setFormOriginal(item.original);
    setFormTranslated(item.translated);
    setFormCategory(item.category || '通用CG');
    setFormNote(item.note || '');
    setShowAddEditModal(true);
  };

  const handleSaveCustomTerm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!formOriginal.trim() || !formTranslated.trim()) return;

    if (editingCustomItem) {
      updateCustomDictItem({
        ...editingCustomItem,
        original: formOriginal.trim(),
        translated: formTranslated.trim(),
        category: formCategory,
        note: formNote.trim(),
      });
    } else {
      addCustomDictItem({
        original: formOriginal.trim(),
        translated: formTranslated.trim(),
        category: formCategory,
        note: formNote.trim(),
      });
    }
    setShowAddEditModal(false);
  };

  const handleExportCsv = () => {
    if (customItems.length === 0) return;
    const csvLines = [
      '原词,译文,分类,备注',
      ...customItems.map(i => `"${i.original}","${i.translated}","${i.category || '通用CG'}","${i.note || ''}"`)
    ];
    const blob = new Blob(['\uFEFF' + csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `custom_cg_dictionary_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleImportCsv = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      const text = evt.target?.result as string;
      if (!text) return;
      const lines = text.split(/\r?\n/).filter(l => l.trim());
      const parsed: { original: string; translated: string; category?: string; note?: string }[] = [];
      lines.forEach((line, idx) => {
        if (idx === 0 && (line.includes('原词') || line.includes('original'))) return;
        const parts = line.split(',').map(p => p.replace(/^"|"$/g, '').trim());
        if (parts.length >= 2 && parts[0] && parts[1]) {
          parsed.push({
            original: parts[0],
            translated: parts[1],
            category: parts[2] || '通用CG',
            note: parts[3] || '',
          });
        }
      });
      if (parsed.length > 0) {
        importCustomDictItems(parsed);
      }
    };
    reader.readAsText(file, 'utf-8');
    e.target.value = '';
  };

  const glassSubSurface = isLight
    ? 'bg-white/75 border-slate-200/90 hover:border-slate-300/90 shadow-2xs'
    : 'bg-white/[0.035] border-white/[0.09] hover:border-white/[0.16] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]';

  const glassInputCls = isLight
    ? 'bg-white/85 border-slate-200/90 text-slate-800 placeholder:text-slate-400 focus:bg-white focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent-soft)]'
    : 'bg-white/[0.05] border-white/[0.12] text-zinc-100 placeholder:text-zinc-500 focus:bg-white/[0.08] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent-soft)]';

  const filterScopes: { key: GlobalSearchScope; label: string; icon?: string }[] = [
    { key: 'all', label: '全部' },
    { key: 'blender', label: 'Blender', icon: '🧊' },
    { key: 'substance', label: 'Substance', icon: '🎨' },
    { key: 'unity', label: 'Unity', icon: '🎮' },
    { key: 'unreal', label: 'Unreal', icon: '⚡' },
    { key: 'maya', label: 'Maya', icon: '🧩' },
    { key: 'houdini', label: 'Houdini', icon: '🌀' },
    { key: 'custom', label: '自定义', icon: '✨' },
  ];

  const showSearchResults = trimmedGlobalQuery.length > 0 || globalSearchScope !== 'all';
  const visibleMatches = globalSearchMatches.slice(0, 60);

  return (
    <>
        <div className="space-y-6 animate-in fade-in duration-150">
          {/* 本地 PP-OCRv6 Tiny / Small / Medium 模型：按真实下载字节显示进度。 */}
          <OcrModelsCard />

          {/* 0. 离线词库引擎 (真实文件系统状态，无模拟下载) */}
          <div className={`settings-glass-card p-5 space-y-3.5 ${
            isLight ? 'text-slate-800' : 'text-zinc-100'
          }`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b pb-2.5 border-slate-200/80 dark:border-white/10">
              <div>
                <div className={`flex items-center space-x-2 text-sm font-bold ${isLight ? 'text-slate-800' : 'text-white'}`}>
                  <WifiOff className="h-4 w-4 text-amber-500" />
                  <span>离线词库引擎 (内置，断网可用)</span>
                  <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full font-bold border ${
                    offlineEngineStatus?.installed
                      ? (isLight ? 'bg-emerald-100 text-emerald-800 border-emerald-300' : 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30')
                      : (isLight ? 'bg-slate-100 text-slate-600 border-slate-300' : 'bg-white/10 text-zinc-400 border-white/15')
                  }`}>
                    {offlineEngineStatus?.installed
                      ? `🟢 已安装 (v${offlineEngineStatus.version})`
                      : '⚪ 未安装'}
                  </span>
                </div>
                <p className={`mt-0.5 text-xs ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                  通用 UI 短语离线对译引擎，随安装包内置、无需下载。安装后写入应用数据目录，并按「专业词库 → 离线词库 → AI → 在线兜底」的层级参与翻译。
                </p>
              </div>
            </div>

            <div
              className={`flex items-center justify-between rounded-xl p-3.5 border transition-all ${
                offlineEngineStatus?.installed
                  ? (isLight ? 'bg-emerald-50/75 border-emerald-300/90' : 'bg-emerald-500/[0.08] border-emerald-400/30')
                  : glassSubSurface
              }`}
            >
              <div className="flex items-center space-x-3 min-w-0 flex-1 pr-2">
                <span className="text-base shrink-0">⚡</span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center space-x-1.5 flex-wrap">
                    <span className={`text-xs font-bold ${isLight ? 'text-slate-900' : 'text-white'}`}>
                      {offlineEngineStatus?.modelName || '离线词条引擎 v1'}
                    </span>
                    <span
                      className="text-[9px] font-mono px-1.5 py-0.5 rounded border font-semibold"
                      style={{
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent-text)',
                      }}
                    >
                      确定性词库对译
                    </span>
                  </div>
                  <p className={`text-[11px] truncate ${isLight ? 'text-slate-500' : 'text-zinc-400'}`} title={offlineEngineStatus?.path}>
                    {offlineEngineStatus?.installed
                      ? `${offlineEngineStatus.dictEntries} 条通用 UI 词条 · ${(offlineEngineStatus.storageBytes / 1024).toFixed(1)} KB · ${offlineEngineStatus.path}`
                      : '覆盖 Save / 取消 / 正在加载 等高频界面短语，安装后断网环境也能翻译。'}
                  </p>
                </div>
              </div>

              <div className="shrink-0 flex items-center space-x-1.5">
                {offlineEngineStatus?.installed ? (
                  <>
                    <span className="text-[10px] font-bold text-emerald-500 px-2 py-1 rounded bg-emerald-500/10 border border-emerald-500/20 flex items-center space-x-0.5">
                      <Check className="h-3 w-3" />
                      <span>参与翻译层级</span>
                    </span>
                    <button
                      type="button"
                      onClick={handleOfflineUninstall}
                      disabled={offlineBusy}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-rose-500 transition cursor-pointer disabled:opacity-50"
                      title="卸载离线词库（删除应用数据目录中的词库文件）"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={handleOfflineInstall}
                    disabled={offlineBusy}
                    className="flex items-center space-x-1 disabled:opacity-50 text-white font-bold text-[11px] px-3 py-1.5 rounded-xl shadow-xs transition cursor-pointer active:scale-95"
                    style={{ background: 'var(--accent)' }}
                  >
                    <HardDriveDownload className="h-3.5 w-3.5" />
                    <span>{offlineBusy ? '安装中...' : '安装 (内置, 即装即用)'}</span>
                  </button>
                )}
              </div>
            </div>
            {offlineError && <p role="alert" className="text-xs text-rose-500">{offlineError}</p>}
          </div>

          {/* 0.5 🔍 六大 CG 词库跨库联合检索台 */}
          <div
            data-testid="dicts-global-search-card"
            className={`settings-glass-card p-5 space-y-3.5 ${
              isLight ? 'text-slate-800' : 'text-zinc-100'
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <div className={`flex items-center space-x-2 text-sm font-bold ${isLight ? 'text-slate-800' : 'text-white'}`}>
                  <Layers className="h-4 w-4" style={{ color: 'var(--accent)' }} />
                  <span>六大 CG 词库跨库联合检索台</span>
                  <span
                    className="text-[10px] font-mono px-2 py-0.5 rounded-full border font-semibold"
                    style={{
                      background: 'var(--accent-soft)',
                      borderColor: 'var(--accent-border)',
                      color: 'var(--accent-text)',
                    }}
                  >
                    {unifiedEntries.length} 条联合索引
                  </span>
                </div>
                <p className={`mt-0.5 text-xs ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                  输入英文或中文跨 6 套内置 DCC 词库与个人自定义词典秒级检索；支持一键复制或克隆至自定义词典覆盖微调。
                </p>
              </div>
            </div>

            {/* 统一搜索框 */}
            <div className="relative">
              <Search className={`absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 ${
                isLight ? 'text-slate-400' : 'text-zinc-400'
              }`} />
              <input
                type="text"
                data-testid="dicts-global-search-input"
                value={globalSearchQuery}
                onChange={(e) => setGlobalSearchQuery(e.target.value)}
                placeholder="跨库秒搜中英文术语（例如：Subsurface、Nanite、次表面、VEX、蓝图）..."
                className={`w-full pl-10 pr-9 py-2 rounded-xl text-xs border outline-none transition ${glassInputCls}`}
              />
              {globalSearchQuery && (
                <button
                  type="button"
                  onClick={() => setGlobalSearchQuery('')}
                  className={`absolute right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-lg transition cursor-pointer ${
                    isLight ? 'text-slate-400 hover:bg-slate-100 hover:text-slate-700' : 'text-zinc-400 hover:bg-white/10 hover:text-white'
                  }`}
                  title="清空搜索词"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* 软件过滤胶囊 */}
            <div className="flex flex-wrap items-center gap-1.5">
              {filterScopes.map((scope) => {
                const isActive = globalSearchScope === scope.key;
                return (
                  <button
                    key={scope.key}
                    type="button"
                    data-testid={`dicts-filter-${scope.key}`}
                    onClick={() => setGlobalSearchScope(scope.key)}
                    style={
                      isActive
                        ? {
                            background: 'var(--accent)',
                            borderColor: 'var(--accent)',
                            color: '#ffffff',
                          }
                        : undefined
                    }
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer flex items-center gap-1 ${
                      isActive
                        ? 'shadow-xs'
                        : isLight
                          ? 'bg-white/75 border-slate-200/90 text-slate-600 hover:bg-white hover:border-slate-300'
                          : 'bg-white/[0.04] border-white/[0.1] text-zinc-300 hover:bg-white/[0.09] hover:text-white'
                    }`}
                  >
                    {scope.icon && <span className="text-[10px] leading-none">{scope.icon}</span>}
                    <span>{scope.label}</span>
                  </button>
                );
              })}
            </div>

            {/* 检索结果或热门快捷词提示 */}
            {!showSearchResults ? (
              <div className={`rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center gap-2 text-[11px] ${
                isLight ? 'bg-white/60 border-slate-200/80 text-slate-500' : 'bg-white/[0.025] border-white/[0.08] text-zinc-400'
              }`}>
                <span className="font-medium shrink-0">试试秒搜：</span>
                {QUICK_SEARCH_HINTS.map((hint) => (
                  <button
                    key={hint}
                    type="button"
                    onClick={() => setGlobalSearchQuery(hint)}
                    className={`px-2 py-0.5 rounded-lg border font-mono text-[10.5px] transition cursor-pointer ${
                      isLight
                        ? 'bg-white border-slate-200 text-slate-700 hover:border-[var(--accent-border)] hover:text-[var(--accent-text)]'
                        : 'bg-white/[0.05] border-white/10 text-zinc-200 hover:bg-white/[0.1] hover:border-[var(--accent-border)]'
                    }`}
                  >
                    {hint}
                  </button>
                ))}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className={isLight ? 'text-slate-500' : 'text-zinc-400'}>
                    命中 <strong className={isLight ? 'text-slate-800' : 'text-white'}>{globalSearchMatches.length}</strong> 条术语
                    {globalSearchMatches.length > visibleMatches.length && `（仅展示前 ${visibleMatches.length} 条）`}
                  </span>
                  {globalSearchScope !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setGlobalSearchScope('all')}
                      className="text-[11px] font-medium cursor-pointer hover:underline"
                      style={{ color: 'var(--accent-text)' }}
                    >
                      查看全部软件
                    </button>
                  )}
                </div>

                {visibleMatches.length === 0 ? (
                  <div className={`rounded-xl border border-dashed p-5 text-center space-y-2 ${
                    isLight ? 'bg-white/50 border-slate-300 text-slate-500' : 'bg-white/[0.02] border-white/10 text-zinc-400'
                  }`}>
                    <p className="text-xs">未在当前筛选范围内找到匹配的术语</p>
                    {globalSearchQuery.trim() && (
                      <button
                        type="button"
                        onClick={() => openAddModal(globalSearchQuery.trim())}
                        className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-[11px] font-semibold text-white cursor-pointer transition active:scale-95"
                        style={{ background: 'var(--accent)' }}
                      >
                        <Plus className="h-3 w-3" />
                        <span>将「{globalSearchQuery.trim()}」添加至自定义词典</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1.5 max-h-[280px] overflow-y-auto scrollbar-thin pr-1">
                    {visibleMatches.map((entry) => {
                      const existingCustom =
                        entry.source !== 'custom'
                          ? customByLowerOriginal.get(entry.original.trim().toLowerCase())
                          : undefined;
                      const cloneKey = `${entry.softwareLabel}:${entry.original}`;
                      const isJustCloned = recentlyClonedKey === cloneKey;

                      return (
                        <div
                          key={entry.uid}
                          className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-xs transition ${glassSubSurface}`}
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span
                              className={`text-[10px] font-semibold px-2 py-0.5 rounded-md border shrink-0 flex items-center gap-1 ${
                                isLight ? entry.badgeLight : entry.badgeDark
                              }`}
                            >
                              <span>{entry.icon}</span>
                              <span>{entry.softwareLabel}</span>
                            </span>

                            <div className="flex items-center gap-2 min-w-0 flex-wrap">
                              <span className={`font-mono font-bold truncate ${isLight ? 'text-slate-900' : 'text-white'}`}>
                                {entry.original}
                              </span>
                              <span className={isLight ? 'text-slate-400' : 'text-zinc-500'}>➔</span>
                              <span
                                className="font-semibold truncate"
                                style={{ color: 'var(--accent-text)' }}
                              >
                                {entry.translated}
                              </span>
                              {!entry.enabled && (
                                <span className={`text-[9.5px] px-1.5 py-0.2 rounded border ${
                                  isLight ? 'bg-slate-100 text-slate-500 border-slate-200' : 'bg-white/5 text-zinc-400 border-white/10'
                                }`}>
                                  词库已关
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                safeCopyText(`${entry.original} ${entry.translated}`);
                                setCopiedTerm(entry.uid);
                                setTimeout(() => setCopiedTerm(null), 1500);
                              }}
                              className={`px-2 py-1 rounded-lg text-[10.5px] font-medium flex items-center gap-1 border transition cursor-pointer ${
                                isLight
                                  ? 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                                  : 'bg-white/[0.05] border-white/10 text-zinc-300 hover:bg-white/[0.1]'
                              }`}
                              title="复制原文与译文"
                            >
                              {copiedTerm === entry.uid ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                              <span>{copiedTerm === entry.uid ? '已复制' : '复制'}</span>
                            </button>

                            {entry.source !== 'custom' ? (
                              <button
                                type="button"
                                data-testid="clone-preset-term-btn"
                                onClick={() =>
                                  handleClonePresetTerm(
                                    entry.original,
                                    entry.translated,
                                    entry.categoryLabel,
                                    entry.softwareLabel
                                  )
                                }
                                className={`px-2 py-1 rounded-lg text-[10.5px] font-semibold flex items-center gap-1 border transition cursor-pointer ${
                                  isJustCloned || existingCustom
                                    ? isLight
                                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                                      : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300 hover:bg-emerald-500/25'
                                    : isLight
                                      ? 'bg-blue-50/80 border-blue-200 text-blue-700 hover:bg-blue-100'
                                      : 'bg-white/[0.06] border-[var(--accent-border)] text-[var(--accent-text)] hover:bg-[var(--accent-soft)]'
                                }`}
                                title={existingCustom ? '已在自定义词典中，点击立即微调译法' : '克隆到自定义词典，便于覆盖微调译法'}
                              >
                                {isJustCloned ? (
                                  <>
                                    <Check className="h-3 w-3" />
                                    <span>已克隆</span>
                                  </>
                                ) : existingCustom ? (
                                  <>
                                    <Edit3 className="h-3 w-3" />
                                    <span>微调自定义</span>
                                  </>
                                ) : (
                                  <>
                                    <CopyPlus className="h-3 w-3" />
                                    <span>克隆至自定义</span>
                                  </>
                                )}
                              </button>
                            ) : (
                              entry.customItem && (
                                <button
                                  type="button"
                                  onClick={() => openEditModal(entry.customItem!)}
                                  className={`px-2 py-1 rounded-lg text-[10.5px] font-semibold flex items-center gap-1 border transition cursor-pointer ${
                                    isLight
                                      ? 'bg-white border-slate-200 text-blue-700 hover:bg-blue-50'
                                      : 'bg-white/[0.06] border-white/12 text-sky-300 hover:bg-white/[0.12]'
                                  }`}
                                >
                                  <Edit3 className="h-3 w-3" />
                                  <span>编辑</span>
                                </button>
                              )
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 1. 内置 6 套 CG/3D 软件专属词库 */}
          <div className={`settings-glass-card p-5 space-y-4 ${
            isLight ? 'text-slate-800' : 'text-zinc-100'
          }`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div>
                <div className={`flex items-center space-x-2 text-sm font-bold ${isLight ? 'text-slate-800' : 'text-white'}`}>
                  <BookOpen className="h-4 w-4 text-emerald-500" />
                  <span>系统内置专业词库 ({enabledPresetCount}/6 套核心 CG 引擎已激活)</span>
                </div>
                <p className={`mt-1 text-xs ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                  划词翻译与对译引擎将优先检索命中的专业术语。点击“浏览”可检索单套内置映射表。
                </p>
              </div>

              {/* 批量开启 / 全部关闭按钮 */}
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="preset-dicts-enable-all"
                  onClick={() => handleToggleAllPresets(true)}
                  disabled={enabledPresetCount === PRESET_DICT_META.length}
                  className={`px-2.5 py-1 rounded-xl text-[11px] font-semibold border transition cursor-pointer disabled:opacity-45 disabled:cursor-default ${
                    isLight
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                      : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300 hover:bg-emerald-500/25'
                  }`}
                >
                  全部开启
                </button>
                <button
                  type="button"
                  data-testid="preset-dicts-disable-all"
                  onClick={() => handleToggleAllPresets(false)}
                  disabled={enabledPresetCount === 0}
                  className={`px-2.5 py-1 rounded-xl text-[11px] font-semibold border transition cursor-pointer disabled:opacity-45 disabled:cursor-default ${
                    isLight
                      ? 'bg-white/80 border-slate-200 text-slate-600 hover:bg-slate-100'
                      : 'bg-white/[0.05] border-white/12 text-zinc-300 hover:bg-white/[0.1]'
                  }`}
                >
                  全部关闭
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {PRESET_DICT_META.map((dict) => {
                const enabled = settings.presetDicts[dict.keyt];
                const count = Object.keys(PRESET_DICTS_DATA[dict.keyt]?.terms || {}).length;
                return (
                  <div
                    key={dict.id}
                    style={
                      enabled
                        ? {
                            borderColor: 'var(--accent-border)',
                            background: isLight ? 'rgba(0, 113, 227, 0.06)' : 'rgba(10, 132, 255, 0.09)',
                          }
                        : undefined
                    }
                    className={`flex items-center justify-between rounded-xl p-3 border transition-all duration-200 ${
                      enabled
                        ? 'shadow-xs'
                        : isLight
                          ? 'bg-white/55 border-slate-200/80 opacity-75'
                          : 'bg-white/[0.025] border-white/[0.07] opacity-75'
                    }`}
                  >
                    <div className="flex items-center space-x-3 min-w-0">
                      <div className={`flex h-8 w-8 items-center justify-center rounded-lg text-sm shrink-0 border ${
                        isLight ? 'bg-white/90 border-slate-200/80' : 'bg-white/[0.06] border-white/10'
                      }`}>
                        {dict.icon}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center space-x-2">
                          <span className={`text-xs font-bold truncate ${isLight ? 'text-slate-900' : 'text-zinc-100'}`}>{dict.title}</span>
                          <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border shrink-0 ${
                            isLight ? 'bg-white/90 text-slate-600 border-slate-200' : 'bg-white/10 text-zinc-300 border-white/15'
                          }`}>
                            {count} 词条
                          </span>
                        </div>
                        <div className={`text-[11px] truncate mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>{dict.desc}</div>
                      </div>
                    </div>

                    <div className="flex items-center space-x-2 shrink-0 ml-2">
                      <button
                        type="button"
                        onClick={() => setPresetDictToggle(dict.keyt, !settings.presetDicts[dict.keyt])}
                        style={settings.presetDicts[dict.keyt] ? { background: 'var(--accent)' } : undefined}
                        className={`relative inline-flex h-5 w-10 items-center rounded-full transition-colors cursor-pointer shrink-0 ${
                          settings.presetDicts[dict.keyt] ? '' : (isLight ? 'bg-slate-300' : 'bg-white/15')
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                            settings.presetDicts[dict.keyt] ? 'translate-x-5' : 'translate-x-1'
                          }`}
                        />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setPresetViewerDictKey(dict.keyt);
                          setPresetSearchQuery('');
                        }}
                        className={`text-xs font-semibold px-2.5 py-1 rounded-lg border transition cursor-pointer flex items-center space-x-1 ${
                          isLight
                            ? 'bg-white/90 hover:bg-white text-slate-700 border-slate-200/90'
                            : 'bg-white/[0.06] hover:bg-white/[0.12] text-zinc-200 border-white/12'
                        }`}
                        title="查看词库内部词条"
                      >
                        <Search className="h-3 w-3" style={{ color: 'var(--accent)' }} />
                        <span>浏览</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 2. 用户自定义术语库 (增删改查 & 导入导出中心) */}
          <div className={`settings-glass-card p-5 space-y-4 ${
            isLight ? 'text-slate-800' : 'text-zinc-100'
          }`}>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b pb-3 border-slate-200/80 dark:border-white/10">
              <div>
                <div className={`flex items-center space-x-2 text-sm font-bold ${isLight ? 'text-slate-800' : 'text-white'}`}>
                  <Sparkles className="h-4 w-4" style={{ color: 'var(--accent)' }} />
                  <span>自定义专业词典 (增删改查 & 个人术语库)</span>
                  <span
                    className="text-[10px] font-mono px-2 py-0.5 rounded-full border font-bold"
                    style={{
                      background: 'var(--accent-soft)',
                      borderColor: 'var(--accent-border)',
                      color: 'var(--accent-text)',
                    }}
                  >
                    {customItems.length} 条自定义词条
                  </span>
                </div>
                <p className={`mt-1 text-xs ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                  添加您工作流程中的专属英文缩写、品牌名称或 CG 术语，翻译时将享有第一最高优先级匹配！
                  词条同时作为<span className="font-semibold">术语强制表</span>：精确命中直接出结果，未命中的句子也会把相关术语注入 AI 翻译，保证术语始终按您的译法输出。
                </p>
                <div
                  className="mt-2 p-2.5 rounded-xl border flex items-center justify-between text-[11px] font-medium"
                  style={{
                    background: 'var(--accent-soft)',
                    borderColor: 'var(--accent-border)',
                    color: isLight ? '#0051a8' : '#b5dbff',
                  }}
                >
                  <span>💡 提示：如需拖拽导入 Excel (.xlsx)、TSV、TXT 文本或配置 Anki 联动，请直接点击顶部导航栏中的<strong>「专属术语库」</strong>选项卡。</span>
                </div>
              </div>

              {/* 工具按钮组 */}
              <div className="flex items-center gap-2 flex-wrap shrink-0">
                <button
                  type="button"
                  onClick={() => openAddModal()}
                  className="flex items-center space-x-1.5 text-white font-bold text-xs px-3.5 py-1.5 rounded-xl shadow-md transition cursor-pointer active:scale-95 hover:brightness-110"
                  style={{ background: 'var(--accent)' }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>添加词条</span>
                </button>

                <label className={`flex items-center space-x-1 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                  isLight ? 'bg-white/85 hover:bg-white text-slate-700 border-slate-200/90' : 'bg-white/[0.06] hover:bg-white/[0.12] text-zinc-200 border-white/15'
                }`}>
                  <Upload className="h-3.5 w-3.5 text-emerald-500" />
                  <span>导入 CSV</span>
                  <input type="file" accept=".csv" onChange={handleImportCsv} className="hidden" />
                </label>

                {customItems.length > 0 && (
                  <button
                    type="button"
                    onClick={handleExportCsv}
                    className={`flex items-center space-x-1 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                      isLight ? 'bg-white/85 hover:bg-white text-slate-700 border-slate-200/90' : 'bg-white/[0.06] hover:bg-white/[0.12] text-zinc-200 border-white/15'
                    }`}
                    title="导出自定义词典为 CSV"
                  >
                    <Download className="h-3.5 w-3.5 text-sky-500" />
                    <span>导出 CSV</span>
                  </button>
                )}
              </div>
            </div>

            {/* 实时搜索过滤框 */}
            {customItems.length > 0 && (
              <div className="relative">
                <Search className={`absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 ${
                  isLight ? 'text-slate-400' : 'text-zinc-400'
                }`} />
                <input
                  type="text"
                  value={customSearchQuery}
                  onChange={(e) => setCustomSearchQuery(e.target.value)}
                  placeholder="搜索自定义词条原词、译文或分类标签..."
                  className={`w-full pl-9 pr-3 py-1.5 rounded-xl text-xs border outline-none transition ${glassInputCls}`}
                />
              </div>
            )}

            {/* 词条列表容器 */}
            {(() => {
              const filtered = customItems.filter(
                (i) =>
                  i.original.toLowerCase().includes(customSearchQuery.toLowerCase()) ||
                  i.translated.toLowerCase().includes(customSearchQuery.toLowerCase()) ||
                  (i.category && i.category.toLowerCase().includes(customSearchQuery.toLowerCase()))
              );

              if (customItems.length === 0) {
                return (
                  <div className={`p-8 text-center rounded-xl border border-dashed flex flex-col items-center justify-center space-y-3 ${
                    isLight ? 'bg-white/55 border-slate-300 text-slate-500' : 'bg-white/[0.025] border-white/12 text-zinc-400'
                  }`}>
                    <FileSpreadsheet className="h-10 w-10 opacity-75" style={{ color: 'var(--accent)' }} />
                    <div>
                      <p className={`text-xs font-bold ${isLight ? 'text-slate-700' : 'text-zinc-200'}`}>暂无自定义词条</p>
                      <p className={`text-[11px] mt-1 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>点击右上角“添加词条”、批量导入 CSV，或在上方跨库检索台一键克隆内置术语。</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => openAddModal()}
                      className="flex items-center space-x-1.5 text-white font-bold text-xs px-4 py-2 rounded-xl shadow-md transition cursor-pointer hover:brightness-110"
                      style={{ background: 'var(--accent)' }}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>添加第一条术语</span>
                    </button>
                  </div>
                );
              }

              return (
                <div className="space-y-2 max-h-[380px] overflow-y-auto scrollbar-thin pr-1">
                  {filtered.map((item) => (
                    <div
                      key={item.id}
                      className={`flex items-center justify-between rounded-xl p-3 border transition-all ${glassSubSurface}`}
                    >
                      <div className="flex items-center space-x-3 min-w-0 flex-1">
                        <span
                          className="text-[10px] font-semibold px-2 py-0.5 rounded border shrink-0"
                          style={{
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                            color: 'var(--accent-text)',
                          }}
                        >
                          {item.category || '通用CG'}
                        </span>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center space-x-2">
                            <span className={`text-xs font-bold font-mono ${isLight ? 'text-slate-900' : 'text-white'}`}>
                              {item.original}
                            </span>
                            <span className={isLight ? 'text-slate-400' : 'text-zinc-500'}>➔</span>
                            <span className="text-xs font-semibold" style={{ color: 'var(--accent-text)' }}>
                              {item.translated}
                            </span>
                          </div>
                          {item.note && (
                            <p className={`text-[11px] truncate mt-0.5 ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
                              备注: {item.note}
                            </p>
                          )}
                        </div>
                      </div>

                      {/* 操作按钮 */}
                      <div className="flex items-center space-x-1 shrink-0 ml-3">
                        <button
                          type="button"
                          onClick={() => openEditModal(item)}
                          className={`p-1.5 rounded-lg transition border cursor-pointer ${
                            isLight
                              ? 'bg-white/80 hover:bg-slate-100 text-slate-600 border-slate-200'
                              : 'bg-white/[0.04] hover:bg-white/[0.1] text-zinc-300 border-white/10'
                          }`}
                          title="修改词条"
                        >
                          <Edit3 className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteCustomDictItem(item.id)}
                          className={`p-1.5 rounded-lg transition border cursor-pointer ${
                            isLight
                              ? 'bg-white/80 hover:bg-rose-50 text-rose-600 border-rose-200'
                              : 'bg-white/[0.04] hover:bg-rose-500/20 text-rose-400 border-rose-500/25'
                          }`}
                          title="删除词条"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>

          {/* 3. 系统内置词库检索 Pop-up Modal */}
          {presetViewerDictKey && PRESET_DICTS_DATA[presetViewerDictKey] && typeof document !== 'undefined' && createPortal(
            <div
              onClick={(e) => { if (e.target === e.currentTarget) setPresetViewerDictKey(null); }}
              className={`fixed inset-0 z-[500] flex items-center justify-center p-4 transition-colors animate-in fade-in duration-150 ${
                isLight ? 'bg-black/20 backdrop-blur-sm' : 'bg-black/60 backdrop-blur-md'
              }`}
            >
              <div className={`w-full max-w-2xl h-[560px] max-h-[85vh] rounded-2xl border p-5 flex flex-col shadow-2xl animate-in zoom-in-95 duration-150 ${
                isLight ? 'bg-white/95 backdrop-blur-xl text-slate-800 border-slate-200' : 'bg-[#151823]/95 backdrop-blur-xl text-zinc-100 border-white/15'
              }`}>
                {/* Modal Header */}
                <div className="flex items-center justify-between border-b pb-3 border-slate-200/80 dark:border-white/10 shrink-0">
                  <div>
                    <h3 className="text-sm font-bold flex items-center space-x-2">
                      <BookOpen className="h-4 w-4 text-emerald-500" />
                      <span>{PRESET_DICTS_DATA[presetViewerDictKey].title} - 内置词条清单</span>
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                      {PRESET_DICTS_DATA[presetViewerDictKey].desc}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPresetViewerDictKey(null)}
                    className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-white/10 transition cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Search in Preset Modal */}
                <div className="py-3 shrink-0">
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-zinc-400" />
                    <input
                      type="text"
                      value={presetSearchQuery}
                      onChange={(e) => setPresetSearchQuery(e.target.value)}
                      placeholder="快速检索该词典中的英文或中文术语..."
                      className={`w-full pl-9 pr-3 py-1.5 rounded-xl text-xs border outline-none ${glassInputCls}`}
                    />
                  </div>
                </div>

                {/* Terms Table */}
                <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin space-y-1.5 pr-1">
                  {Object.entries(PRESET_DICTS_DATA[presetViewerDictKey].terms)
                    .filter(([orig, trans]) =>
                      orig.toLowerCase().includes(presetSearchQuery.toLowerCase()) ||
                      trans.toLowerCase().includes(presetSearchQuery.toLowerCase())
                    )
                    .map(([orig, trans], idx) => {
                      const meta = PRESET_DICT_META.find((m) => m.keyt === presetViewerDictKey)!;
                      const existingCustom = customByLowerOriginal.get(orig.trim().toLowerCase());
                      return (
                        <div
                          key={idx}
                          className={`flex items-center justify-between p-2.5 rounded-xl border text-xs ${glassSubSurface}`}
                        >
                          <div className="flex items-center space-x-3 font-mono font-medium min-w-0">
                            <span className={`font-bold truncate ${isLight ? 'text-slate-900' : 'text-white'}`}>{orig}</span>
                            <span className="text-slate-400 shrink-0">➔</span>
                            <span className="font-sans font-semibold truncate" style={{ color: 'var(--accent-text)' }}>{trans}</span>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0 ml-2">
                            <button
                              type="button"
                              onClick={() => {
                                safeCopyText(`${orig} ${trans}`);
                                setCopiedTerm(orig);
                                setTimeout(() => setCopiedTerm(null), 1500);
                              }}
                              className={`px-2 py-1 rounded-md text-[10px] flex items-center space-x-1 border cursor-pointer ${
                                isLight ? 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50' : 'bg-white/[0.06] border-white/10 text-zinc-300 hover:bg-white/[0.12]'
                              }`}
                            >
                              {copiedTerm === orig ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                              <span>{copiedTerm === orig ? '已复制' : '复制'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleClonePresetTerm(orig, trans, meta.categoryLabel, meta.shortLabel)}
                              className={`px-2 py-1 rounded-md text-[10px] font-semibold flex items-center space-x-1 border cursor-pointer ${
                                existingCustom
                                  ? isLight ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                                  : isLight ? 'bg-blue-50 border-blue-200 text-blue-700' : 'bg-white/[0.06] border-[var(--accent-border)] text-[var(--accent-text)]'
                              }`}
                            >
                              <CopyPlus className="h-3 w-3" />
                              <span>{existingCustom ? '微调自定义' : '克隆'}</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                </div>

                {/* Modal Footer */}
                <div className="pt-3 border-t border-slate-200/80 dark:border-white/10 flex justify-end shrink-0">
                  <button
                    type="button"
                    onClick={() => setPresetViewerDictKey(null)}
                    className="px-4 py-1.5 rounded-xl text-xs font-bold text-white transition cursor-pointer shadow-sm hover:brightness-110"
                    style={{ background: 'var(--accent)' }}
                  >
                    关闭
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )}

          {/* 4. 新增 / 编辑自定义词条 Modal */}
          {showAddEditModal && typeof document !== 'undefined' && createPortal(
            <div
              onClick={(e) => { if (e.target === e.currentTarget) setShowAddEditModal(false); }}
              className={`fixed inset-0 z-[500] flex items-center justify-center p-4 transition-colors animate-in fade-in duration-150 ${
                isLight ? 'bg-black/20 backdrop-blur-sm' : 'bg-black/60 backdrop-blur-md'
              }`}
            >
              <form
                onSubmit={handleSaveCustomTerm}
                className={`w-full max-w-lg max-h-[90vh] flex flex-col rounded-3xl border p-6 space-y-4 shadow-2xl transition-all animate-in zoom-in-95 duration-200 overflow-y-auto scrollbar-thin ${
                  isLight
                    ? 'bg-white/95 backdrop-blur-xl text-slate-900 border-slate-300 shadow-slate-900/25 ring-1 ring-slate-200'
                    : 'bg-[#161925]/95 backdrop-blur-xl text-zinc-100 border-white/15 shadow-[0_25px_60px_rgba(0,0,0,0.85)] ring-1 ring-white/10'
                }`}
              >
                <div className={`flex items-center justify-between border-b pb-3.5 shrink-0 ${
                  isLight ? 'border-slate-200' : 'border-white/10'
                }`}>
                  <h3 className="text-sm font-extrabold flex items-center space-x-2">
                    <div
                      className="flex h-7 w-7 items-center justify-center rounded-xl border"
                      style={{
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                    >
                      <Plus className="h-4 w-4" />
                    </div>
                    <span className={isLight ? 'text-slate-900' : 'text-white'}>
                      {editingCustomItem ? '编辑自定义术语' : '新增自定义术语'}
                    </span>
                  </h3>
                  <button
                    type="button"
                    onClick={() => setShowAddEditModal(false)}
                    className={`p-1.5 rounded-xl transition cursor-pointer ${
                      isLight ? 'hover:bg-slate-100 text-slate-500' : 'hover:bg-white/10 text-zinc-400 hover:text-white'
                    }`}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="space-y-4 text-xs">
                  <div>
                    <div className={`flex items-center space-x-1.5 font-bold mb-1.5 ${isLight ? 'text-slate-800' : 'text-zinc-200'}`}>
                      <Type className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                      <span>英文原词 / 术语 (Original)</span>
                    </div>
                    <input
                      type="text"
                      required
                      value={formOriginal}
                      onChange={(e) => setFormOriginal(e.target.value)}
                      placeholder="例: Anisotropy 或 Specular"
                      className={`w-full px-3.5 py-2.5 rounded-2xl border text-xs font-mono outline-none transition shadow-xs ${glassInputCls}`}
                    />
                  </div>

                  <div>
                    <div className={`flex items-center space-x-1.5 font-bold mb-1.5 ${isLight ? 'text-slate-800' : 'text-zinc-200'}`}>
                      <Languages className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                      <span>中文精准译法 (Translation)</span>
                    </div>
                    <input
                      type="text"
                      required
                      value={formTranslated}
                      onChange={(e) => setFormTranslated(e.target.value)}
                      placeholder="例: 各向异性 (材质切线拉伸)"
                      className={`w-full px-3.5 py-2.5 rounded-2xl border text-xs outline-none transition shadow-xs ${glassInputCls}`}
                    />
                  </div>

                  <div>
                    <div className={`flex items-center space-x-1.5 font-bold mb-1.5 ${isLight ? 'text-slate-800' : 'text-zinc-200'}`}>
                      <Tag className="h-3.5 w-3.5 text-purple-500 shrink-0" />
                      <span>分类 / 适用领域</span>
                    </div>
                    <GlassSelect
                      value={formCategory}
                      onChange={setFormCategory}
                      fullWidth
                      size="md"
                      options={[
                        { value: 'Blender', label: '🧊 Blender' },
                        { value: 'Substance', label: '🎨 Substance Painter' },
                        { value: 'Unity', label: '🎮 Unity 引擎' },
                        { value: 'Unreal Engine', label: '⚡ Unreal Engine 5' },
                        { value: 'Maya', label: '🧩 Autodesk Maya' },
                        { value: 'Houdini', label: '🌀 Houdini 程序化' },
                        { value: '通用CG', label: '💻 通用 CG / 3D 领域' },
                        { value: '代码技术', label: '⚙️ 代码与技术名词' },
                        { value: '其他', label: '📌 其他个人专属' },
                      ]}
                    />
                  </div>

                  <div>
                    <div className={`flex items-center space-x-1.5 font-bold mb-1.5 ${isLight ? 'text-slate-800' : 'text-zinc-200'}`}>
                      <FileText className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                      <span>备注 / 语境说明 (选填)</span>
                    </div>
                    <input
                      type="text"
                      value={formNote}
                      onChange={(e) => setFormNote(e.target.value)}
                      placeholder="例: 原理化材质节点中的切线高光属性"
                      className={`w-full px-3.5 py-2.5 rounded-2xl border text-xs outline-none transition shadow-xs ${glassInputCls}`}
                    />
                  </div>
                </div>

                <div className={`pt-4 border-t flex items-center justify-end space-x-2.5 shrink-0 ${
                  isLight ? 'border-slate-200' : 'border-white/10'
                }`}>
                  <button
                    type="button"
                    onClick={() => setShowAddEditModal(false)}
                    className={`px-4.5 py-2 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                      isLight
                        ? 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'
                        : 'bg-white/10 hover:bg-white/20 text-zinc-200 border-white/15'
                    }`}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="px-6 py-2 rounded-xl text-xs font-bold bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white transition cursor-pointer shadow-lg shadow-blue-500/25 border border-blue-400/30 active:scale-95"
                  >
                    保存词条
                  </button>
                </div>
              </form>
            </div>,
            document.body
          )}
        </div>

        {/* 自动识别前台 3D/CG 软件 → 切换对应专业词库 */}
        <div className="settings-glass-card p-4 sm:p-5 flex items-center justify-between gap-3" data-testid="auto-detect-preset-card">
          <div className="min-w-0">
            <div className={`text-sm font-bold ${isLight ? 'text-slate-800' : 'text-white'}`}>智能词库 · 自动识别 3D 软件</div>
            <p className={`mt-1 text-[11px] leading-relaxed ${isLight ? 'text-slate-500' : 'text-zinc-400'}`}>
              按下截图快捷键的瞬间识别前台软件（Blender / Maya / Houdini / Substance / Unity / Unreal），
              本次划词自动切换为对应专业词库，无需手动选择。
            </p>
          </div>
          <label className="relative inline-flex shrink-0 cursor-pointer items-center">
            <input
              type="checkbox"
              checked={settings.autoDetectPreset !== false}
              onChange={(e) => setAutoDetectPreset(e.target.checked)}
              className="sr-only peer"
              data-testid="auto-detect-preset-toggle"
            />
            <div className={`w-9 h-5 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-blue-600 ${
              isLight ? 'bg-slate-300' : 'bg-white/20'
            }`}></div>
          </label>
        </div>

        {/* 通用离线英汉词典（ECDICT） */}
        <GeneralDictCard />
    </>
  );
};
