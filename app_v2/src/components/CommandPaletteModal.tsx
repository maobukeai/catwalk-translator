import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Camera,
  Crosshair,
  Zap,
  Clipboard,
  Pin,
  Languages,
  Search,
  Bot,
  BookMarked,
  Settings,
  Info,
  Palette,
  Keyboard,
  Globe,
  BookOpen,
  Layers,
  Sliders,
  CloudUpload,
  Sun,
  Moon,
  Monitor,
  Sparkles,
  CircleHelp,
  Compass,
  ArrowRight,
  Command,
  X,
  CornerDownLeft,
  Clock,
  Wand2,
} from "lucide-react";
import { useAppTheme } from "../hooks/useAppTheme";
import {
  useAppAccent,
  ACCENT_PALETTES,
  AURORA_INTENSITY_OPTIONS,
} from "../hooks/useAppAccent";
import { useSettingsStore } from "../stores/useSettingsStore";
import type { AppSettings } from "../services/types";
import type { AppTab } from "./Dock";

export const RECENT_COMMANDS_STORAGE_KEY = "catwalk_cmd_recent_v1";
const MAX_RECENT_COMMANDS = 5;

function readRecentCommandIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const id of parsed) {
      if (typeof id === "string" && id.trim() && !seen.has(id)) {
        seen.add(id);
        result.push(id);
        if (result.length >= MAX_RECENT_COMMANDS) break;
      }
    }
    return result;
  } catch {
    return [];
  }
}

function writeRecentCommandIds(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      RECENT_COMMANDS_STORAGE_KEY,
      JSON.stringify(ids.slice(0, MAX_RECENT_COMMANDS))
    );
  } catch {
    /* ignore restricted storage */
  }
}

export type SettingsCategoryKey =
  | "appearance"
  | "hotkey"
  | "online"
  | "glossary"
  | "dicts"
  | "preference"
  | "backup";

export interface CommandPaletteModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: AppSettings;
  onNavigateTab: (tab: AppTab) => void;
  onTriggerCapture: () => void;
  onTriggerHover: () => void;
  onTriggerSpotlight: () => void;
  onTriggerClipboard: () => void;
  onOpenQuickWindow: () => void;
  onOpenCheatSheet: () => void;
}

type CommandGroup =
  | "最近执行"
  | "翻译与取词"
  | "页面与设置直达"
  | "外观与窗口快捷控制"
  | "快捷文本直达";

interface CommandItem {
  id: string;
  testId?: string;
  group: CommandGroup;
  title: string;
  subtitle?: string;
  keywords: string;
  shortcut?: string[];
  badge?: string;
  swatchGradient?: string;
  icon: React.ElementType;
  run: () => void;
}

function scoreSubsequence(text: string, query: string): number {
  let qi = 0;
  let consecutive = 0;
  let maxConsecutive = 0;
  for (let ti = 0; ti < text.length && qi < query.length; ti++) {
    if (text[ti] === query[qi]) {
      qi++;
      consecutive++;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      consecutive = 0;
    }
  }
  if (qi !== query.length) return 0;
  return 10 + maxConsecutive * 5;
}

function matchCommandScore(item: CommandItem, rawQuery: string): number {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) return 1;

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const titleLower = item.title.toLowerCase();
  const subLower = (item.subtitle || "").toLowerCase();
  const groupLower = item.group.toLowerCase();
  const kwLower = item.keywords.toLowerCase();
  const shortcutLower = (item.shortcut || []).join("+").toLowerCase();
  const haystack = `${titleLower} ${subLower} ${groupLower} ${kwLower} ${shortcutLower}`;
  const compactHaystack = haystack.replace(/\s+/g, "");

  let totalScore = 0;
  for (const token of tokens) {
    if (titleLower === token) {
      totalScore += 120;
    } else if (titleLower.startsWith(token)) {
      totalScore += 95;
    } else if (titleLower.includes(token)) {
      totalScore += 75;
    } else if (kwLower.includes(token) || shortcutLower.includes(token)) {
      totalScore += 60;
    } else if (subLower.includes(token) || groupLower.includes(token)) {
      totalScore += 45;
    } else {
      const subScore = scoreSubsequence(compactHaystack, token);
      if (subScore === 0) return 0;
      totalScore += subScore;
    }
  }
  return totalScore;
}

const GROUP_ORDER: CommandGroup[] = [
  "翻译与取词",
  "页面与设置直达",
  "外观与窗口快捷控制",
  "快捷文本直达",
];

function dispatchOpenSettingsCategory(category: SettingsCategoryKey, focusOcr = false): void {
  window.dispatchEvent(
    new CustomEvent("catwalk:open-settings-category", {
      detail: { category, focusOcr },
    })
  );
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  isOpen,
  onClose,
  settings,
  onNavigateTab,
  onTriggerCapture,
  onTriggerHover,
  onTriggerSpotlight,
  onTriggerClipboard,
  onOpenQuickWindow,
  onOpenCheatSheet,
}) => {
  const { isLight } = useAppTheme();
  const { accent, auroraIntensity, setAccent, setAuroraIntensity } = useAppAccent();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentCommandIds());
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const activeTheme = settings.appearance?.theme || "system";
  const alwaysOnTop = settings.alwaysOnTop ?? false;
  const blurEnabled = settings.appearance?.enableBlur ?? true;
  const captureHotkey = settings.hotkey?.trim() || "F4";
  const clipboardHotkey = settings.clipboardHotkey?.trim() || "Ctrl+Shift+C";
  const quickWindowHotkey = settings.quickWindowHotkey?.trim() || "Alt+W";

  const baseCommands = useMemo<CommandItem[]>(() => {
    return [
      // ── 翻译与取词 ──
      {
        id: "action-capture",
        group: "翻译与取词",
        title: "启动截图翻译",
        subtitle: "全屏划词选区 OCR 识别与原位覆写",
        keywords: "screenshot capture ocr 截图 划词 翻译 选区 jietu huaci f4",
        shortcut: [captureHotkey],
        icon: Camera,
        run: onTriggerCapture,
      },
      {
        id: "action-hover",
        group: "翻译与取词",
        title: "启动悬停取词",
        subtitle: "悬停鼠标即时识别屏幕单词与 CG 术语",
        keywords: "hover lookup 悬停 取词 单词 词卡 xuanting quci",
        shortcut: ["Ctrl", "Alt", "H"],
        icon: Crosshair,
        run: onTriggerHover,
      },
      {
        id: "action-spotlight",
        group: "翻译与取词",
        title: "打开 Spotlight 快译",
        subtitle: "浮窗极速查词、多引擎释义与发音",
        keywords: "spotlight quick search 快译 查词 浮窗 搜索 kuaiyi ctrl+k",
        shortcut: ["Ctrl", "K"],
        icon: Zap,
        run: onTriggerSpotlight,
      },
      {
        id: "action-clipboard",
        group: "翻译与取词",
        title: "立即翻译剪贴板",
        subtitle: "读取当前剪贴板文本并弹出速译卡片",
        keywords: "clipboard paste 剪贴板 速译 粘贴 jtb",
        shortcut: [clipboardHotkey],
        icon: Clipboard,
        run: onTriggerClipboard,
      },
      {
        id: "action-quick-window",
        group: "翻译与取词",
        title: "打开独立查词贴图窗",
        subtitle: "呼出或收起桌面置顶独立贴图查词窗口",
        keywords: "pin quick window 贴图 独立 悬浮窗 小窗 tietu alt+w",
        shortcut: [quickWindowHotkey],
        icon: Pin,
        run: onOpenQuickWindow,
      },

      // ── 页面与设置直达（主导航 + 7 个设置子分类） ──
      {
        id: "nav-translate",
        group: "页面与设置直达",
        title: "跳转 翻译器",
        subtitle: "双栏主翻译工作台与多引擎对比",
        keywords: "translate main 双栏 翻译器 主页 fanyi alt+1",
        shortcut: ["Alt", "1"],
        icon: Languages,
        run: () => onNavigateTab("translate"),
      },
      {
        id: "nav-search",
        group: "页面与设置直达",
        title: "跳转 查词",
        subtitle: "专业词典检索、音标与例句解析",
        keywords: "search dict dictionary 查词 词典 单词 chaci alt+2",
        shortcut: ["Alt", "2"],
        icon: Search,
        run: () => onNavigateTab("search"),
      },
      {
        id: "nav-ai",
        group: "页面与设置直达",
        title: "跳转 AI 对话",
        subtitle: "多模型 AI 术语助手与深度语境问答",
        keywords: "ai chat assistant llm 对话 助手 大模型问答 alt+3",
        shortcut: ["Alt", "3"],
        icon: Bot,
        run: () => onNavigateTab("ai"),
      },
      {
        id: "nav-vocabulary",
        group: "页面与设置直达",
        title: "跳转 生词本",
        subtitle: "收藏历史、复习统计与生词管理",
        keywords: "vocabulary history words 生词本 历史 收藏 复习 scb alt+4",
        shortcut: ["Alt", "4"],
        icon: BookMarked,
        run: () => onNavigateTab("vocabulary"),
      },
      {
        id: "nav-settings",
        group: "页面与设置直达",
        title: "跳转 系统设置",
        subtitle: "偏好配置、引擎开关与模型管理中心",
        keywords: "settings preferences config 系统设置 配置 shezhi ctrl+,",
        shortcut: ["Alt", "5"],
        icon: Settings,
        run: () => onNavigateTab("settings"),
      },
      {
        id: "nav-about",
        group: "页面与设置直达",
        title: "跳转 关于猫步",
        subtitle: "软件版本、检查更新与架构说明",
        keywords: "about version update 关于 猫步 版本 更新 guanyu",
        icon: Info,
        run: () => onNavigateTab("about"),
      },
      {
        id: "settings-appearance",
        group: "页面与设置直达",
        title: "设置 · 外观与个性化",
        subtitle: "深浅主题、毛玻璃模糊度、窗口透明度与字体",
        keywords: "settings appearance theme blur font 外观 个性化 主题 玻璃 字体 wg",
        icon: Palette,
        run: () => dispatchOpenSettingsCategory("appearance", false),
      },
      {
        id: "settings-hotkey",
        group: "页面与设置直达",
        title: "设置 · 快捷键与 AI 模型",
        subtitle: "全局热键录制、多厂商 LLM 与 API Key 配置",
        keywords: "settings hotkey ai llm model api key 快捷键 模型 热键 大模型",
        icon: Keyboard,
        run: () => dispatchOpenSettingsCategory("hotkey", false),
      },
      {
        id: "settings-online",
        group: "页面与设置直达",
        title: "设置 · 在线翻译引擎",
        subtitle: "Google / Bing / DeepL / 有道 / 百度等引擎管理",
        keywords: "settings online engine google bing deepl baidu youdao 在线 翻译 引擎",
        icon: Globe,
        run: () => dispatchOpenSettingsCategory("online", false),
      },
      {
        id: "settings-glossary",
        group: "页面与设置直达",
        title: "设置 · 专属术语库",
        subtitle: "个人术语强干预词条、批量导入导出与 Anki 同步",
        keywords: "settings glossary terms anki 专属 术语库 词表 术语 syk gl",
        icon: BookOpen,
        run: () => dispatchOpenSettingsCategory("glossary", false),
      },
      {
        id: "settings-dicts",
        group: "页面与设置直达",
        title: "设置 · 专业词库与 OCR 模型",
        subtitle: "CG 行业预设词库与离线 PP-OCR 模型下载管理",
        keywords: "settings dicts ocr models blender unity unreal maya 专业 词库 离线 模型",
        icon: Layers,
        run: () => dispatchOpenSettingsCategory("dicts", true),
      },
      {
        id: "settings-preference",
        group: "页面与设置直达",
        title: "设置 · 偏好与网络诊断",
        subtitle: "四级翻译优先级、代理配置、连通性诊断与关闭行为",
        keywords: "settings preference proxy network diagnostic 偏好 优先级 代理 网络 诊断",
        icon: Sliders,
        run: () => dispatchOpenSettingsCategory("preference", false),
      },
      {
        id: "settings-backup",
        group: "页面与设置直达",
        title: "设置 · 本地备份与 WebDAV",
        subtitle: "本地配置快照导出恢复与 WebDAV 云端同步",
        keywords: "settings backup sync webdav restore export 备份 同步 云端 恢复 坚果云 wd",
        icon: CloudUpload,
        run: () => dispatchOpenSettingsCategory("backup", false),
      },

      // ── 外观与窗口快捷控制 ──
      {
        id: "theme-light",
        group: "外观与窗口快捷控制",
        title: "切换浅色主题",
        subtitle: "使用明亮清爽的浅色 Liquid Glass 界面",
        keywords: "theme light 浅色 亮色 白天 主题 qianse",
        badge: activeTheme === "light" ? "当前" : undefined,
        icon: Sun,
        run: () => useSettingsStore.getState().setThemeMode("light"),
      },
      {
        id: "theme-dark",
        group: "外观与窗口快捷控制",
        title: "切换深色主题",
        subtitle: "使用深邃护眼的深色 Liquid Glass 界面",
        keywords: "theme dark 深色 暗色 夜间 黑夜 主题 shense",
        badge: activeTheme === "dark" ? "当前" : undefined,
        icon: Moon,
        run: () => useSettingsStore.getState().setThemeMode("dark"),
      },
      {
        id: "theme-system",
        group: "外观与窗口快捷控制",
        title: "切换跟随系统主题",
        subtitle: "随操作系统深浅模式自动切换外观",
        keywords: "theme system auto 跟随系统 自动 主题 xitong",
        badge: activeTheme === "system" ? "当前" : undefined,
        icon: Monitor,
        run: () => useSettingsStore.getState().setThemeMode("system"),
      },
      {
        id: "toggle-always-on-top",
        group: "外观与窗口快捷控制",
        title: "切换主窗口置顶（Always on Top）",
        subtitle: alwaysOnTop ? "当前已置顶，点击取消置顶" : "保持主窗口悬浮于其他窗口上方",
        keywords: "always on top pin window 置顶 窗口 悬浮 zhiding aot",
        badge: alwaysOnTop ? "已开启" : "已关闭",
        icon: Pin,
        run: () => {
          const cur = useSettingsStore.getState().settings.alwaysOnTop ?? false;
          useSettingsStore.getState().setAlwaysOnTop(!cur);
        },
      },
      {
        id: "toggle-blur",
        group: "外观与窗口快捷控制",
        title: "切换毛玻璃效果",
        subtitle: blurEnabled ? "当前已开启磨砂材质，点击切为纯色模式" : "开启窗口高斯模糊与极光磨砂材质",
        keywords: "blur glass frosted acrylic mica 毛玻璃 磨砂 高斯模糊 透明 maoboli",
        badge: blurEnabled ? "已开启" : "已关闭",
        icon: Sparkles,
        run: () => {
          const cur = useSettingsStore.getState().settings.appearance?.enableBlur ?? true;
          useSettingsStore.getState().setEnableBlur(!cur);
        },
      },
      {
        id: "open-cheatsheet",
        group: "外观与窗口快捷控制",
        title: "打开快捷键速查面板",
        subtitle: "查看全量划词、贴图、主窗口与热键说明",
        keywords: "cheatsheet shortcut help 快捷键 速查 帮助 指南 kjj ?",
        shortcut: ["?", "F1"],
        icon: CircleHelp,
        run: onOpenCheatSheet,
      },
      {
        id: "open-onboarding",
        group: "外观与窗口快捷控制",
        title: "重新查看新手引导",
        subtitle: "再次浏览猫步翻译核心功能与上手指南",
        keywords: "onboarding guide tutorial 新手 引导 教程 上手指南",
        icon: Compass,
        run: () => {
          window.dispatchEvent(new CustomEvent("open-onboarding"));
        },
      },
      // ── 6 套强调色切换命令 ──
      ...ACCENT_PALETTES.map<CommandItem>((palette) => ({
        id: `accent-${palette.id}`,
        group: "外观与窗口快捷控制",
        title: `切换强调色：${palette.label}`,
        subtitle: `立即将全局强调色与极光色板切换为 ${palette.label} (${palette.subLabel})`,
        keywords: `accent palette color ${palette.id} ${palette.subLabel.toLowerCase()} ${palette.label} 强调色 主题色 配色`,
        badge: accent === palette.id ? "当前" : undefined,
        swatchGradient: palette.swatchGradient,
        icon: Palette,
        run: () => setAccent(palette.id),
      })),
      // ── 极光流光强度命令 ──
      ...AURORA_INTENSITY_OPTIONS.map<CommandItem>((opt) => ({
        id: `aurora-${opt.id}`,
        group: "外观与窗口快捷控制",
        title: `极光流光：${opt.label}`,
        subtitle: `${opt.desc}（调整窗口液态极光氛围强度）`,
        keywords: `aurora intensity glow ${opt.id} ${opt.label} 极光 流光 氛围 强度`,
        badge: auroraIntensity === opt.id ? "当前" : undefined,
        icon: Wand2,
        run: () => setAuroraIntensity(opt.id),
      })),
    ];
  }, [
    activeTheme,
    accent,
    auroraIntensity,
    alwaysOnTop,
    blurEnabled,
    captureHotkey,
    clipboardHotkey,
    quickWindowHotkey,
    onNavigateTab,
    onTriggerCapture,
    onTriggerHover,
    onTriggerSpotlight,
    onTriggerClipboard,
    onOpenQuickWindow,
    onOpenCheatSheet,
    setAccent,
    setAuroraIntensity,
  ]);

  const { groupedSections, filteredCommands } = useMemo(() => {
    const trimmed = query.trim();
    const scored = trimmed
      ? baseCommands
          .map((item, idx) => ({ item, idx, score: matchCommandScore(item, trimmed) }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
      : baseCommands.map((item, idx) => ({ item, idx, score: 1 }));

    const bucketMap = new Map<CommandGroup, { item: CommandItem; score: number }[]>();
    for (const entry of scored) {
      const bucket = bucketMap.get(entry.item.group) || [];
      bucket.push({ item: entry.item, score: entry.score });
      bucketMap.set(entry.item.group, bucket);
    }

    const baseGroups = GROUP_ORDER.filter((g) => g !== "快捷文本直达" && bucketMap.has(g));
    if (trimmed) {
      baseGroups.sort((ga, gb) => {
        const scoreA = bucketMap.get(ga)![0].score;
        const scoreB = bucketMap.get(gb)![0].score;
        return scoreB - scoreA || GROUP_ORDER.indexOf(ga) - GROUP_ORDER.indexOf(gb);
      });
    }

    const sections: {
      group: CommandGroup;
      sectionTestId?: string;
      isRecent?: boolean;
      entries: { item: CommandItem; flatIndex: number; entryKey: string; entryTestId: string }[];
    }[] = [];
    const flat: CommandItem[] = [];

    // 搜索框为空时，顶部置顶呈现最近执行的最多 5 条命令
    if (!trimmed && recentIds.length > 0) {
      const commandById = new Map(baseCommands.map((cmd) => [cmd.id, cmd]));
      const recentCommands = recentIds
        .map((id) => commandById.get(id))
        .filter((cmd): cmd is CommandItem => Boolean(cmd))
        .slice(0, MAX_RECENT_COMMANDS);

      if (recentCommands.length > 0) {
        const recentEntries = recentCommands.map((item) => {
          const flatIndex = flat.length;
          flat.push(item);
          return {
            item,
            flatIndex,
            entryKey: `recent-${item.id}`,
            entryTestId: `cmd-recent-item-${item.id}`,
          };
        });
        sections.push({
          group: "最近执行",
          sectionTestId: "cmd-recent-group",
          isRecent: true,
          entries: recentEntries,
        });
      }
    }

    for (const group of baseGroups) {
      const entries = bucketMap.get(group)!.map(({ item }) => {
        const flatIndex = flat.length;
        flat.push(item);
        return {
          item,
          flatIndex,
          entryKey: item.id,
          entryTestId: item.testId ?? `cmd-item-${item.id}`,
        };
      });
      sections.push({ group, entries });
    }

    if (trimmed) {
      const fallbackItems: CommandItem[] = [
        {
          id: "fallback-translate",
          testId: "cmd-fallback-translate",
          group: "快捷文本直达",
          title: `用主翻译器翻译「${trimmed}」`,
          subtitle: "立即送入双栏主翻译器并开始翻译",
          keywords: "",
          icon: Languages,
          run: () => {
            window.dispatchEvent(
              new CustomEvent("catwalk:open-in-translator", {
                detail: { text: trimmed },
              })
            );
          },
        },
        {
          id: "fallback-ask-ai",
          testId: "cmd-fallback-ask-ai",
          group: "快捷文本直达",
          title: `向 AI 助手提问「${trimmed}」`,
          subtitle: "带入上下文并跳转至 AI 对话面板",
          keywords: "",
          icon: Bot,
          run: () => {
            window.dispatchEvent(
              new CustomEvent("catwalk:ask-ai", {
                detail: { source: trimmed },
              })
            );
          },
        },
      ];
      const fallbackEntries = fallbackItems.map((item) => {
        const flatIndex = flat.length;
        flat.push(item);
        return {
          item,
          flatIndex,
          entryKey: item.id,
          entryTestId: item.testId ?? `cmd-item-${item.id}`,
        };
      });
      sections.push({ group: "快捷文本直达", entries: fallbackEntries });
    }

    return { groupedSections: sections, filteredCommands: flat };
  }, [baseCommands, query, recentIds]);

  // 打开时重置查询、同步最近执行记忆与焦点
  useEffect(() => {
    if (!isOpen) return;
    setQuery("");
    setSelectedIndex(0);
    setRecentIds(readRecentCommandIds());
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  // 搜索词变更时将选中索引归零（确保不越界）
  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // 保证 selectedIndex 合法并滚动可见
  useEffect(() => {
    if (!isOpen) return;
    if (selectedIndex >= filteredCommands.length && filteredCommands.length > 0) {
      setSelectedIndex(0);
      return;
    }
    const activeEl = itemRefs.current[selectedIndex];
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [isOpen, selectedIndex, filteredCommands.length]);

  const executeCommand = (item: CommandItem | undefined) => {
    if (!item) return;
    if (!item.id.startsWith("fallback-")) {
      const nextRecent = [
        item.id,
        ...readRecentCommandIds().filter((id) => id !== item.id),
      ].slice(0, MAX_RECENT_COMMANDS);
      writeRecentCommandIds(nextRecent);
      setRecentIds(nextRecent);
    }
    onClose();
    item.run();
  };

  // 全局键盘导航（↑ / ↓ / Enter / Esc）
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (filteredCommands.length === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) => (prev + 1) % filteredCommands.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length);
        return;
      }
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        const target = filteredCommands[selectedIndex] ?? filteredCommands[0];
        executeCommand(target);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, filteredCommands, selectedIndex, onClose]);

  if (!isOpen || typeof document === "undefined") return null;

  const modalContent = (
    <div className="fixed inset-0 z-[360] flex items-start justify-center px-4 pt-[11vh] pb-8">
      <div
        data-testid="command-palette-backdrop"
        className="vision-modal-backdrop absolute inset-0 transition-colors animate-in fade-in duration-150"
        onClick={onClose}
      />
      <div
        data-testid="command-palette-modal"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onClick={(e) => e.stopPropagation()}
        className="vision-modal-shell vision-modal-enter relative w-full max-w-2xl overflow-hidden rounded-[24px] flex flex-col max-h-[76vh]"
        style={{ color: "var(--g-text-1)" }}
      >
        {/* 顶部棱镜光晕（随强调色联动） */}
        <div
          className="pointer-events-none absolute -top-20 -left-16 h-48 w-48 rounded-full blur-3xl opacity-55"
          style={{ background: "var(--accent-soft)" }}
        />
        <div
          className="pointer-events-none absolute -bottom-20 -right-16 h-48 w-48 rounded-full blur-3xl opacity-45"
          style={{ background: "var(--accent-soft)" }}
        />

        {/* 搜索输入框 */}
        <div
          className="relative flex items-center gap-3 px-4 py-3.5 border-b"
          style={{ borderColor: "var(--g-hairline)" }}
        >
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border"
            style={{
              background: "var(--accent-soft)",
              borderColor: "var(--accent-border)",
              color: "var(--accent-text)",
            }}
          >
            <Command className="h-4 w-4" />
          </div>
          <div className="relative flex-1 min-w-0">
            <input
              ref={inputRef}
              data-testid="command-palette-input"
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="输入命令、页面、设置项或任意待翻译文本..."
              aria-label="搜索全局命令"
              className={`w-full bg-transparent text-sm font-medium outline-none pr-7 ${
                isLight
                  ? "text-slate-900 placeholder:text-slate-400"
                  : "text-white placeholder:text-zinc-500"
              }`}
            />
            {query && (
              <button
                type="button"
                aria-label="清空命令搜索"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                className={`absolute right-0 top-1/2 -translate-y-1/2 p-1 rounded-full cursor-pointer transition ${
                  isLight
                    ? "text-slate-400 hover:text-slate-700 hover:bg-black/5"
                    : "text-zinc-400 hover:text-white hover:bg-white/10"
                }`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <kbd className="hidden sm:inline-flex items-center px-2 py-0.5 text-[10px] font-mono rounded-md opacity-75">
            Esc
          </kbd>
        </div>

        {/* 命令列表 */}
        <div
          className="relative flex-1 overflow-y-auto scrollbar-thin px-2.5 py-2 space-y-3"
          role="listbox"
          aria-label="可执行命令列表"
        >
          {groupedSections.map((section) => (
            <div
              key={section.group}
              data-testid={section.sectionTestId}
              className="space-y-1"
            >
              <div
                className="flex items-center gap-1.5 px-2.5 pt-1 pb-0.5 text-[10.5px] font-semibold uppercase tracking-wider select-none"
                style={{ color: section.isRecent ? "var(--accent-text)" : "var(--g-text-3)" }}
              >
                {section.isRecent && <Clock className="h-3 w-3 shrink-0" />}
                <span>{section.group}</span>
              </div>
              {section.entries.map(({ item, flatIndex, entryKey, entryTestId }) => {
                const Icon = item.icon;
                const isSelected = flatIndex === selectedIndex;
                return (
                  <button
                    key={entryKey}
                    ref={(el) => {
                      itemRefs.current[flatIndex] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-testid={entryTestId}
                    data-command-id={item.id}
                    data-selected={isSelected ? "true" : "false"}
                    onMouseEnter={() => setSelectedIndex(flatIndex)}
                    onClick={() => executeCommand(item)}
                    className={`group flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition-all duration-100 cursor-pointer ${
                      isSelected
                        ? isLight
                          ? "bg-[var(--accent-soft)] text-slate-900 ring-1 ring-[var(--accent-border)]"
                          : "bg-[var(--accent-soft)] text-white ring-1 ring-[var(--accent-border)]"
                        : isLight
                        ? "text-slate-700 hover:bg-black/[0.04]"
                        : "text-zinc-200 hover:bg-white/[0.06]"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div
                        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                          isSelected
                            ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)]"
                            : isLight
                            ? "bg-white/80 border-slate-200/80 text-slate-500"
                            : "bg-white/[0.05] border-white/10 text-zinc-400"
                        }`}
                      >
                        {item.swatchGradient ? (
                          <span
                            className="h-3.5 w-3.5 rounded-full shrink-0"
                            style={{
                              background: item.swatchGradient,
                              boxShadow: "0 0 0 1px rgba(255,255,255,0.35)",
                            }}
                          />
                        ) : (
                          <Icon className="h-3.5 w-3.5" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[13px] font-semibold truncate">
                            {item.title}
                          </span>
                          {item.badge && (
                            <span
                              className={`shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium border ${
                                isLight
                                  ? "bg-white/80 border-slate-200 text-slate-600"
                                  : "bg-white/[0.08] border-white/12 text-zinc-300"
                              }`}
                            >
                              {item.badge}
                            </span>
                          )}
                        </div>
                        {item.subtitle && (
                          <p
                            className="text-[11px] truncate mt-0.5"
                            style={{ color: "var(--g-text-3)" }}
                          >
                            {item.subtitle}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {item.shortcut && item.shortcut.length > 0 && (
                        <div className="flex items-center gap-1">
                          {item.shortcut.map((k, kIdx) => (
                            <React.Fragment key={kIdx}>
                              {kIdx > 0 && (
                                <span
                                  className="text-[10px]"
                                  style={{ color: "var(--g-text-3)" }}
                                >
                                  +
                                </span>
                              )}
                              <kbd className="px-1.5 py-0.5 text-[10.5px] font-mono font-semibold rounded-md">
                                {k}
                              </kbd>
                            </React.Fragment>
                          ))}
                        </div>
                      )}
                      {isSelected && (
                        <ArrowRight
                          className="h-3.5 w-3.5 shrink-0"
                          style={{ color: "var(--accent-text)" }}
                        />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        {/* 底部操作提示条 */}
        <div
          className="relative flex items-center justify-between px-4 py-2 text-[11px] border-t select-none"
          style={{ borderColor: "var(--g-hairline)", color: "var(--g-text-3)" }}
        >
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="px-1 py-0.5 text-[10px] font-mono">↑</kbd>
              <kbd className="px-1 py-0.5 text-[10px] font-mono">↓</kbd>
              <span>选择</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <CornerDownLeft className="h-3 w-3" />
              <span>执行</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="px-1 py-0.5 text-[10px] font-mono">Esc</kbd>
              <span>关闭</span>
            </span>
          </div>
          <span className="font-mono text-[10.5px] opacity-80">
            共 {filteredCommands.length} 项命令
          </span>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};
