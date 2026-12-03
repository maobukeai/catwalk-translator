import React, { useCallback, useEffect, useRef, useState } from "react";
import { cmdChatLlm, cmdChatLlmStream, cmdShowMainWindow } from "../../services/tauri";
import { speakText } from "../../services/tts";
import type { ChatMessage, LlmConfig } from "../../services/types";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { useAppTheme } from "../../hooks/useAppTheme";
import { GlassSelect } from "../Common/GlassSelect";
import { useSlidingIndicator } from "../../hooks/useSlidingIndicator";
import { SlidingHighlight } from "../Common/SlidingHighlight";

export const PIN_CHAT_SESSION_KEY = "maobu_pin_chat_session_v1";

export const PIN_PROMPT_PRESETS = [
  {
    id: "ai_translate",
    label: "AI 智能翻译",
    promptPrefix:
      "请作为资深专业翻译专家，将以下内容准确、地道地进行双向翻译（中文译为英文，英文或其它语言译为中文），保留专业术语、代码与格式，直接输出翻译结果：\n",
  },
  {
    id: "polish",
    label: "学术润色",
    promptPrefix: "请将以下文本润色为符合专业学术规范的表达，保留原本专业术语：\n",
  },
  {
    id: "cg_dict",
    label: "CG 术语详解",
    promptPrefix: "请以 3D/CG 资深专家的视角，详细解释以下 3D/CG 节点或材质属性：\n",
  },
  {
    id: "code_comment",
    label: "代码注释",
    promptPrefix: "请将以下代码中的英文注释与变量命名翻译为准确地道的中文：\n",
  },
  {
    id: "rewrite",
    label: "多语境重写",
    promptPrefix:
      "请对以下句子提供 3 种不同风格（正式、日常口语、精简专业）的翻译重写：\n",
  },
] as const;

export const PIN_CONTEXT_ACTIONS = [
  {
    id: "explain",
    label: "📖 解释术语",
    getPrompt: (term: string) =>
      `请以资深专家视角，详细解释专业术语「${term}」的含义、核心应用场景及关键细节。`,
  },
  {
    id: "examples",
    label: "✍️ 3个例句",
    getPrompt: (term: string) =>
      `请为专业术语「${term}」提供 3 个经典场景下的应用例句，并附带地道中文对照。`,
  },
  {
    id: "synonyms",
    label: "🔍 同义辨析",
    getPrompt: (term: string) =>
      `请分析专业术语「${term}」与相近词汇或易混淆概念的区别与应用边界。`,
  },
  {
    id: "grammar",
    label: "🧩 语法拆解",
    getPrompt: (term: string) =>
      `请对专业术语「${term}」进行语法结构拆解、词源背景及常用派生词说明。`,
  },
] as const;

function nowTime(): string {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export interface PinChatViewProps {
  contextTerm?: string | null;
  onClearContextTerm?: () => void;
  fontScale?: number;
  isLight?: boolean;
}

type PinContentSegment =
  | { type: "text"; content: string }
  | { type: "code"; lang: string; content: string };

function splitPinCodeFences(text: string): PinContentSegment[] {
  const segments: PinContentSegment[] = [];
  const fenceRegex = /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)(?:```|$)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: "text", content: text.slice(lastIndex, match.index) });
    }
    const rawCode = match[2].replace(/\r?\n$/, "");
    segments.push({
      type: "code",
      lang: match[1] || "code",
      content: rawCode,
    });
    lastIndex = match.index + match[0].length;
    if (!match[0].endsWith("```")) break;
  }

  if (lastIndex < text.length) {
    segments.push({ type: "text", content: text.slice(lastIndex) });
  }
  return segments.length > 0 ? segments : [{ type: "text", content: text }];
}

function renderPinInlineTokens(content: string, isLight?: boolean) {
  if (!content) return null;
  const parts = content.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
          return (
            <strong
              key={index}
              className="font-semibold text-[var(--accent-text)]"
            >
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
          return (
            <code
              key={index}
              className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]"
            >
              {part.slice(1, -1)}
            </code>
          );
        }
        return <React.Fragment key={index}>{part}</React.Fragment>;
      })}
    </>
  );
}

function PinCodeBlockCard({
  lang,
  code,
  isLight,
}: {
  lang: string;
  code: string;
  isLight?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopyCode = () => {
    navigator.clipboard?.writeText?.(code)?.catch?.(() => {});
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      data-testid="pin-chat-code-block"
      className={`my-1.5 rounded-xl overflow-hidden font-mono text-[10.5px] border shadow-xs ${
        isLight
          ? "bg-[#1e293b] text-slate-100 border-slate-700/60"
          : "bg-[#0b1220] text-slate-100 border-white/12"
      }`}
    >
      <div className="flex items-center justify-between px-2.5 py-1 bg-white/[0.06] border-b border-white/[0.08] text-[9.5px] text-slate-300 select-none">
        <span className="uppercase tracking-wider font-semibold">{lang || "code"}</span>
        <button
          type="button"
          onClick={handleCopyCode}
          data-testid="pin-chat-code-copy"
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/10 transition cursor-pointer text-slate-200"
          title="复制代码"
        >
          {copied ? (
            <span className="text-emerald-300 font-semibold">✓ 已复制</span>
          ) : (
            <span>复制代码</span>
          )}
        </button>
      </div>
      <pre className="m-0 p-2.5 overflow-x-auto scrollbar-thin leading-relaxed select-text">
        <code>{code}</code>
      </pre>
    </div>
  );
}

type PinMarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; content: string }
  | { type: "blockquote"; lines: string[] }
  | { type: "hr" }
  | { type: "ol"; start: number; items: Array<{ num: number; content: string }> }
  | { type: "ul"; items: string[] }
  | { type: "blank" }
  | { type: "line"; content: string };

function parsePinMarkdownBlocks(text: string): PinMarkdownBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: PinMarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === "") {
      blocks.push({ type: "blank" });
      i++;
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length as 1 | 2 | 3,
        content: headingMatch[2].trim(),
      });
      i++;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    const olMatch = /^(\d+)\.\s+(.*)$/.exec(trimmed);
    if (olMatch) {
      const items: Array<{ num: number; content: string }> = [];
      const start = parseInt(olMatch[1], 10) || 1;
      while (i < lines.length) {
        const m = /^(\d+)\.\s+(.*)$/.exec(lines[i].trim());
        if (!m) break;
        items.push({ num: parseInt(m[1], 10) || items.length + 1, content: m[2] });
        i++;
      }
      blocks.push({ type: "ol", start, items });
      continue;
    }

    const ulMatch = /^[-*+]\s+(.*)$/.exec(trimmed);
    if (ulMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^[-*+]\s+(.*)$/.exec(lines[i].trim());
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    blocks.push({ type: "line", content: line });
    i++;
  }

  return blocks;
}

/**
 * 富 Markdown 渲染器（悬浮对话版）：
 * 支持围栏代码块（带复制按钮）、标题、无序/有序列表、引用块、分割线、粗体与行内代码。
 */
function PinMarkdownContent({
  content,
  isLight,
  isStreaming,
}: {
  content: string;
  isLight?: boolean;
  isStreaming?: boolean;
}) {
  if (!content) {
    return isStreaming ? (
      <span className="inline-block w-1.5 h-3.5 ml-0.5 bg-[var(--accent)] animate-pulse align-middle" />
    ) : null;
  }

  const segments = splitPinCodeFences(content);
  return (
    <div className="space-y-1">
      {segments.map((seg, sIdx) => {
        if (seg.type === "code") {
          return (
            <PinCodeBlockCard
              key={`code-${sIdx}`}
              lang={seg.lang}
              code={seg.content}
              isLight={isLight}
            />
          );
        }

        const blocks = parsePinMarkdownBlocks(seg.content);
        return (
          <React.Fragment key={`txt-${sIdx}`}>
            {blocks.map((block, bIdx) => {
              if (block.type === "hr") {
                return (
                  <hr
                    key={bIdx}
                    className="my-1.5 border-0 h-px"
                    style={{ background: "var(--g-hairline)" }}
                  />
                );
              }
              if (block.type === "heading") {
                const nodes = renderPinInlineTokens(block.content, isLight);
                if (block.level === 1) {
                  return (
                    <h1 key={bIdx} className="text-[1.22em] font-bold pt-1 pb-0.5 border-b border-[var(--g-hairline)]">
                      {nodes}
                    </h1>
                  );
                }
                if (block.level === 2) {
                  return (
                    <h2 key={bIdx} className="text-[1.12em] font-bold pt-0.5">
                      {nodes}
                    </h2>
                  );
                }
                return (
                  <h3 key={bIdx} className="text-[1.04em] font-semibold pt-0.5 text-[var(--accent-text)]">
                    {nodes}
                  </h3>
                );
              }
              if (block.type === "blockquote") {
                return (
                  <blockquote
                    key={bIdx}
                    className={`my-1 rounded-r-lg border-l-[3px] px-2.5 py-1 space-y-0.5 bg-[var(--accent-soft)] ${
                      isLight ? "text-slate-700" : "text-zinc-200"
                    }`}
                    style={{ borderLeftColor: "var(--accent)" }}
                  >
                    {block.lines.map((qLine, qIdx) => (
                      <div key={qIdx}>{renderPinInlineTokens(qLine, isLight)}</div>
                    ))}
                  </blockquote>
                );
              }
              if (block.type === "ol") {
                return (
                  <ol key={bIdx} start={block.start} className="list-none pl-0.5 space-y-0.5 my-0.5">
                    {block.items.map((item, idx) => (
                      <li key={idx} className="flex items-start gap-1.5">
                        <span className="shrink-0 font-mono font-semibold text-[var(--accent-text)]">
                          {item.num}.
                        </span>
                        <span className="flex-1">{renderPinInlineTokens(item.content, isLight)}</span>
                      </li>
                    ))}
                  </ol>
                );
              }
              if (block.type === "ul") {
                return (
                  <ul key={bIdx} className="list-none pl-0.5 space-y-0.5 my-0.5">
                    {block.items.map((item, idx) => (
                      <li key={idx} className="flex items-start gap-1.5">
                        <span className="shrink-0 text-[var(--accent-text)]">•</span>
                        <span className="flex-1">{renderPinInlineTokens(item, isLight)}</span>
                      </li>
                    ))}
                  </ul>
                );
              }
              if (block.type === "blank") {
                return <div key={bIdx} className="h-1" />;
              }
              return (
                <div key={bIdx} className="whitespace-pre-wrap">
                  {renderPinInlineTokens(block.content, isLight)}
                </div>
              );
            })}
          </React.Fragment>
        );
      })}
      {isStreaming && (
        <span className="inline-block w-1.5 h-3.5 ml-0.5 bg-[var(--accent)] animate-pulse align-middle" />
      )}
    </div>
  );
}

export function PinChatView({
  contextTerm,
  onClearContextTerm,
  fontScale = 1,
  isLight: propIsLight,
}: PinChatViewProps) {
  const { isLight: hookIsLight } = useAppTheme();
  const isLight = propIsLight ?? hookIsLight;
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(PIN_CHAT_SESSION_KEY) || "[]");
      return Array.isArray(saved) ? saved.filter(m =>
        m && typeof m.id === "string" && typeof m.content === "string" &&
        (m.role === "assistant" || m.role === "user")
      ) : [];
    } catch {
      return [];
    }
  });
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [streamingId, setStreamingId] = useState<string | null>(null);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const pinPresetSlider = useSlidingIndicator<HTMLDivElement>(activePresetId);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [exportedToast, setExportedToast] = useState(false);
  const [collapsedReasoning, setCollapsedReasoning] = useState<Record<string, boolean>>({});

  const requestIdRef = useRef(0);
  const exportedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const curSettings = useSettingsStore((s) => s.settings);
  const setLlmConfig = useSettingsStore((s) => s.setLlmConfig);

  const isModelEnabled = (cfg: LlmConfig | null | undefined) =>
    !!cfg && cfg.enabled !== false;

  const isModelConfigured = (cfg: LlmConfig) =>
    cfg.enabled !== false &&
    (!!cfg.apiKey?.trim() ||
      cfg.endpoint?.includes("localhost") ||
      cfg.endpoint?.includes("127.0.0.1"));

  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);

  const pool =
    curSettings.llmConfigs && curSettings.llmConfigs.length > 0
      ? curSettings.llmConfigs
      : curSettings.llmConfig
      ? [curSettings.llmConfig]
      : [];

  const enabledPool = pool.filter(isModelEnabled);
  const configuredPool = enabledPool.filter(isModelConfigured);

  // 用户手动选择 > 当前已配好的模型 > 模型池中首个已配好的可用模型 > null
  const rawActive = curSettings.llmConfig;
  const userSelected = selectedModelId
    ? enabledPool.find((c) => (c.id || `${c.provider}-${c.model}`) === selectedModelId)
    : null;

  const activeLlm: LlmConfig | null =
    userSelected ||
    (rawActive && isModelConfigured(rawActive)
      ? rawActive
      : configuredPool[0] || (rawActive && isModelEnabled(rawActive) ? rawActive : null) || enabledPool[0] || null);

  const isCurrentConfigured = activeLlm ? isModelConfigured(activeLlm) : false;

  useEffect(
    () => () => {
      ++requestIdRef.current;
      if (exportedTimerRef.current) clearTimeout(exportedTimerRef.current);
    },
    []
  );

  // 消息变更时持久化至 localStorage
  useEffect(() => {
    try {
      if (messages.length === 0) {
        localStorage.removeItem(PIN_CHAT_SESSION_KEY);
      } else {
        localStorage.setItem(PIN_CHAT_SESSION_KEY, JSON.stringify(messages.slice(-30)));
      }
    } catch {
      // 容错降级
    }
  }, [messages]);

  // 自动滚动到消息流底部
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [messages, isLoading, streamingId]);

  // 输入框自适应高度 (32px ~ 96px)
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      const scrollHeight = textareaRef.current.scrollHeight;
      textareaRef.current.style.height = `${Math.min(Math.max(scrollHeight, 32), 96)}px`;
    }
  }, [input]);

  // 发送消息核心逻辑
  const handleSend = useCallback(
    async (textToSend?: string) => {
      const rawText = (textToSend || input).trim();
      if (!rawText || isLoading) return;

      const activePreset = PIN_PROMPT_PRESETS.find((p) => p.id === activePresetId);
      const promptPrefix = activePreset ? activePreset.promptPrefix : "";

      const userMsg: ChatMessage = {
        id: `user_${Date.now()}`,
        role: "user",
        content: rawText,
        timestamp: nowTime(),
        mode: activePreset?.label,
      };

      // API Key 缺失校验拦截 / 未配置模型拦截
      if (!activeLlm || !isCurrentConfigured) {
        const warnMsg: ChatMessage = {
          id: `ai_${Date.now() + 1}`,
          role: "assistant",
          content:
            pool.length === 0 || !activeLlm
              ? `⚠️ 当前未配置 AI 模型。\n\n请在主窗口「设置 -> AI 模型池」中添加大模型配置，或启动本地 Ollama。`
              : `⚠️ 未检测到 **${activeLlm.provider} (${activeLlm.model || "默认模型"})** 的有效 API 密钥。\n\n请在主窗口「设置 -> AI 模型池」中配置 API Key，或在顶部下拉菜单中切换为已配好的其他模型。`,
          timestamp: nowTime(),
          model: activeLlm?.model,
        };
        setMessages((prev) => [...prev, userMsg, warnMsg]);
        if (!textToSend) setInput("");
        return;
      }

      const aiMsgId = `ai_${Date.now() + 1}`;
      const aiMsg: ChatMessage = {
        id: aiMsgId,
        role: "assistant",
        content: "",
        timestamp: nowTime(),
        model: activeLlm.model,
      };

      setMessages((prev) => [...prev, userMsg, aiMsg]);
      if (!textToSend) setInput("");
      setIsLoading(true);
      setStreamingId(aiMsgId);
      const requestId = ++requestIdRef.current;

      // 准备发往 LLM 的对话上下文
      const effectiveMsgs = [...messages, userMsg];
      const apiMessages = effectiveMsgs.map((m, idx) => {
        if (
          idx === effectiveMsgs.length - 1 &&
          m.role === "user" &&
          promptPrefix &&
          !m.content.startsWith(promptPrefix)
        ) {
          return {
            role: m.role,
            content: `${promptPrefix}${m.content}`,
          };
        }
        return {
          role: m.role,
          content: m.content,
        };
      });

      try {
        let replyText = "";
        let pendingDelta = "";
        let pendingReasoning = "";
        let lastFlushTs = 0;

        const flushDelta = (force = false) => {
          const now = Date.now();
          if (!pendingDelta && !pendingReasoning) return;
          if (!force && now - lastFlushTs < 80) return;
          const chunk = pendingDelta;
          const reasoningChunk = pendingReasoning;
          pendingDelta = "";
          pendingReasoning = "";
          lastFlushTs = now;

          setMessages((prev) =>
            prev.map((m) =>
              m.id === aiMsgId
                ? {
                    ...m,
                    content: m.content + chunk,
                    reasoning: (m.reasoning || "") + reasoningChunk,
                  }
                : m
            )
          );
        };

        try {
          replyText = await cmdChatLlmStream(apiMessages, activeLlm, (delta, reasoning) => {
            if (requestId !== requestIdRef.current) return;
            if (delta) pendingDelta += delta;
            if (reasoning) pendingReasoning += reasoning;
            flushDelta();
          });
          if (requestId !== requestIdRef.current) return;
          flushDelta(true);
        } catch (streamErr) {
          if (requestId !== requestIdRef.current) return;
          console.warn("Streaming failed in pin chat, falling back to non-stream:", streamErr);
          replyText = await cmdChatLlm(apiMessages, activeLlm);
        }

        if (requestId !== requestIdRef.current) return;

        // 如果包含 <think> 思考标签，拆分出思路文本
        let finalContent = replyText;
        let finalReasoning: string | undefined = undefined;
        if (replyText.includes("<think>") && replyText.includes("</think>")) {
          const parts = replyText.split("</think>");
          finalReasoning = parts[0].replace("<think>", "").trim();
          finalContent = parts.slice(1).join("</think>").trim();
        }

        setMessages((prev) =>
          prev.map((m) =>
            m.id === aiMsgId
              ? {
                  ...m,
                  content: finalContent || m.content,
                  reasoning: finalReasoning || m.reasoning,
                }
              : m
          )
        );
      } catch (err) {
        if (requestId === requestIdRef.current) {
          console.error("Pin chat error:", err);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === aiMsgId
                ? {
                    ...m,
                    content: `⚠️ 对话请求失败: ${err instanceof Error ? err.message : String(err)}`,
                  }
                : m
            )
          );
        }
      } finally {
        if (requestId === requestIdRef.current) {
          setIsLoading(false);
          setStreamingId(null);
        }
      }
    },
    [input, isLoading, activePresetId, activeLlm, messages]
  );

  // 中断生成
  const handleStop = useCallback(() => {
    ++requestIdRef.current;
    setIsLoading(false);
    setStreamingId(null);
  }, []);

  // 清空对话
  const handleClear = useCallback(() => {
    handleStop();
    setMessages([]);
    if (onClearContextTerm) onClearContextTerm();
  }, [handleStop, onClearContextTerm]);

  // 复制单条消息
  const handleCopyMessage = useCallback(async (text: string, msgId: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgId(msgId);
      setTimeout(() => setCopiedMsgId((curr) => (curr === msgId ? null : curr)), 1500);
    } catch { setCopiedMsgId(null); }
  }, []);

  // 删除单条消息
  const handleDeleteMessage = useCallback((msgId: string) => {
    setMessages((prev) => prev.filter((m) => m.id !== msgId));
  }, []);

  // 导出对话为 Markdown 并复制到剪贴板
  const handleExportMarkdown = useCallback(() => {
    if (messages.length === 0) return;
    let md = `# 悬浮 AI 对话记录\n\n`;
    if (contextTerm) {
      md += `> 关联术语: ${contextTerm}\n\n`;
    }
    md += `> 导出时间: ${new Date().toLocaleString()}${
      activeLlm ? ` | 模型: ${activeLlm.provider} (${activeLlm.model || "默认"})` : ""
    }\n\n---\n\n`;
    for (const m of messages) {
      if (m.role === "user") {
        md += `### 👤 我 (${m.timestamp})\n\n${m.content}\n\n`;
      } else {
        md += `### 🤖 ${m.model || activeLlm?.model || "AI"} (${m.timestamp})\n\n`;
        if (m.reasoning) {
          md += `<details><summary>💭 深度思考</summary>\n\n\`\`\`\n${m.reasoning}\n\`\`\`\n\n</details>\n\n`;
        }
        md += `${m.content}\n\n`;
      }
      md += `---\n\n`;
    }
    navigator.clipboard?.writeText?.(md)?.catch?.(() => {});
    setExportedToast(true);
    if (exportedTimerRef.current) clearTimeout(exportedTimerRef.current);
    exportedTimerRef.current = setTimeout(() => setExportedToast(false), 2000);
  }, [messages, contextTerm, activeLlm]);

  // 切换思考过程折叠
  const toggleReasoning = useCallback((msgId: string) => {
    setCollapsedReasoning((prev) => ({
      ...prev,
      [msgId]: !prev[msgId],
    }));
  }, []);

  return (
    <div className="flex flex-1 flex-col overflow-hidden text-xs" data-testid="pin-chat-view">
      {/* 顶部状态与工具条：当前模型选择 + 快捷设置 + 清空操作 */}
      <div
        className={`pin-vision-header flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 text-[10.5px] transition-colors ${
          isLight ? "text-slate-700" : "text-zinc-200"
        }`}
      >
        {/* 当前模型选择下拉 / 徽标 */}
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`h-2 w-2 rounded-full shrink-0 transition-all ${
              isCurrentConfigured
                ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.55)]"
                : "bg-amber-400 animate-pulse shadow-[0_0_8px_rgba(251,191,36,0.6)]"
            }`}
            title={isCurrentConfigured ? "当前模型已配置有效 API Key" : "当前模型缺少 API Key"}
          />
          {enabledPool.length > 1 ? (
            <GlassSelect
              value={activeLlm ? (activeLlm.id || `${activeLlm.provider}-${activeLlm.model}`) : ""}
              options={enabledPool.map((cfg) => {
                const val = cfg.id || `${cfg.provider}-${cfg.model}`;
                const hasKey = isModelConfigured(cfg);
                return {
                  value: val,
                  label: `${cfg.provider}: ${cfg.model || "默认"}${hasKey ? "" : " (未配Key)"}`,
                };
              })}
              onChange={(val) => {
                const target = enabledPool.find(
                  (c) => (c.id || `${c.provider}-${c.model}`) === val
                );
                if (target) {
                  setSelectedModelId(target.id || `${target.provider}-${target.model}`);
                  setLlmConfig(target);
                }
              }}
              title="切换当前使用的大模型"
              selectTestId="pin-chat-model-select"
              size="xs"
              variant="rounded"
              menuMinWidth={220}
              triggerClassName="max-w-[200px]"
            />
          ) : activeLlm ? (
            <span
              className={`font-semibold font-mono truncate max-w-[170px] ${
                isLight ? "text-slate-800" : "text-zinc-200"
              }`}
              title={`提供商: ${activeLlm.provider} | 端点: ${activeLlm.endpoint}`}
            >
              {activeLlm.provider}: {activeLlm.model || "默认模型"}
            </span>
          ) : (
            <span className="font-semibold text-[11px] truncate max-w-[170px] text-amber-500">
              未配置大模型
            </span>
          )}

          {!isCurrentConfigured && (
            <button
              type="button"
              onClick={() => void cmdShowMainWindow()}
              className={`rounded-full px-2 py-0.5 text-[10px] flex items-center gap-1 shrink-0 transition cursor-pointer font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isLight
                  ? "bg-amber-50/90 border border-amber-200 text-amber-700 hover:bg-amber-100 shadow-2xs"
                  : "bg-amber-500/15 border border-amber-500/30 text-amber-300 hover:bg-amber-500/25"
              }`}
              title="未检测到 API 密钥，点击打开主窗口配置"
            >
              <span>⚠️ 去配Key</span>
            </button>
          )}
        </div>

        {/* 右侧工具栏：导出 + 设置 + 清空 */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleExportMarkdown}
            disabled={messages.length === 0}
            className={`rounded-lg px-2 py-0.5 transition disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer text-[10.5px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              exportedToast
                ? "text-emerald-500 font-semibold"
                : isLight
                  ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                  : "text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
            }`}
            title="将当前悬浮对话复制为 Markdown 格式"
            data-testid="pin-chat-export-btn"
          >
            {exportedToast ? "✓ 已导出" : "📥 导出"}
          </button>
          <button
            type="button"
            onClick={() => void cmdShowMainWindow()}
            className={`rounded-lg px-2 py-0.5 cursor-pointer text-[10.5px] transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? "text-slate-500 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                : "text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
            }`}
            title="打开主窗口配置模型"
            data-testid="pin-chat-open-settings"
          >
            ⚙️ 设置
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={messages.length === 0 && !contextTerm}
            className={`rounded-lg px-2 py-0.5 transition disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer text-[10.5px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
              isLight
                ? "text-slate-500 hover:bg-rose-500/10 hover:text-rose-600"
                : "text-zinc-400 hover:bg-rose-500/15 hover:text-rose-300"
            }`}
            title="清空对话记录"
            data-testid="pin-chat-clear"
          >
            🗑️ 清空
          </button>
        </div>
      </div>

      {/* 快捷提示词预设 Chips（带弹性滑动高亮） */}
      <div
        ref={pinPresetSlider.containerRef}
        className={`relative scrollbar-none flex items-center gap-1.5 overflow-x-auto border-b border-[var(--g-hairline)] px-3 py-1.5 text-[10.5px] transition-colors ${
          isLight ? "bg-white/30 text-slate-500" : "bg-white/[0.015] text-zinc-500"
        }`}
      >
        <SlidingHighlight
          rect={pinPresetSlider.rect}
          isReady={pinPresetSlider.isReady}
          variant="solid"
          radiusClass="rounded-full"
          testId="pin-preset-slider"
        />
        <span className={`relative z-10 shrink-0 font-medium ${isLight ? "text-slate-400" : "text-zinc-500"}`}>
          预设:
        </span>
        {PIN_PROMPT_PRESETS.map((p) => {
          const isSelected = activePresetId === p.id;
          return (
            <button
              key={p.id}
              ref={pinPresetSlider.registerItem(p.id)}
              type="button"
              onClick={() => setActivePresetId(isSelected ? null : p.id)}
              className={`relative z-10 shrink-0 rounded-full px-2.5 py-0.5 transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                isSelected
                  ? pinPresetSlider.isReady
                    ? "font-medium text-white"
                    : "bg-indigo-600/90 !bg-[var(--accent)] font-medium text-white shadow-xs"
                  : isLight
                    ? "bg-white/70 text-slate-600 hover:bg-white hover:text-slate-900 border border-slate-200/70"
                    : "bg-white/[0.05] text-zinc-400 hover:bg-white/10 hover:text-zinc-200 border border-white/[0.08]"
              }`}
              style={isSelected && !pinPresetSlider.isReady ? { background: "var(--accent)" } : undefined}
              title={p.promptPrefix}
              data-testid={`pin-preset-${p.id}`}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      {/* 翻译术语引流胶囊（当从翻译卡片点击「💬 追问」跳转来时展示） */}
      {contextTerm && (
        <div
          className="flex flex-col gap-1 border-b border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 transition-colors"
          data-testid="context-term-banner"
        >
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[var(--accent-text)]">
              💬 针对当前术语追问：<strong className={isLight ? "text-[var(--accent-text)] font-bold" : "text-white font-bold"}>「{contextTerm}」</strong>
            </span>
            {onClearContextTerm && (
              <button
                type="button"
                onClick={onClearContextTerm}
                className={`cursor-pointer text-[10px] p-0.5 rounded transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? "text-slate-500 hover:text-slate-800 hover:bg-white/60"
                    : "text-zinc-400 hover:text-zinc-100 hover:bg-white/10"
                }`}
                title="关闭术语提示"
              >
                ✕
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {PIN_CONTEXT_ACTIONS.map((act) => (
              <button
                key={act.id}
                type="button"
                onClick={() => void handleSend(act.getPrompt(contextTerm))}
                disabled={isLoading}
                className={`rounded-full border px-2.5 py-0.5 text-[10.5px] transition disabled:opacity-40 cursor-pointer font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] ${
                  isLight
                    ? "border-[var(--accent-border)] bg-white/85 text-[var(--accent-text)] hover:bg-white shadow-2xs"
                    : "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] hover:brightness-110 hover:text-white"
                }`}
                data-testid={`context-action-${act.id}`}
              >
                {act.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 对话消息流滚动列表 */}
      <div
        className="scrollbar-thin flex-1 space-y-3 overflow-y-auto px-3 py-2.5"
        style={{ fontSize: `${11.5 * fontScale}px` }}
        data-testid="pin-chat-messages"
      >
        {messages.length === 0 && !contextTerm && (
          <div className="relative flex h-full flex-col items-center justify-center py-10 text-center select-none overflow-hidden">
            <div
              className="pointer-events-none absolute -top-4 h-40 w-40 rounded-full blur-2xl"
              style={{ background: "radial-gradient(circle, var(--accent-soft), transparent 70%)" }}
            />
            <div
              className={`relative flex h-12 w-12 items-center justify-center rounded-2xl mb-2.5 shadow-sm transition-transform duration-300 hover:scale-105 border text-[var(--accent-text)] border-[var(--accent-border)] ${
                isLight ? "" : "shadow-black/40"
              }`}
              style={{
                background: isLight
                  ? "linear-gradient(135deg, var(--accent-soft), rgba(255,255,255,0.92))"
                  : "linear-gradient(135deg, var(--accent-soft), rgba(255,255,255,0.06))",
              }}
            >
              <span className="text-xl">💬</span>
            </div>
            <p
              className={`text-xs font-bold tracking-tight ${
                isLight ? "text-slate-800" : "text-zinc-100"
              }`}
            >
              {activeLlm ? "猫步悬浮 AI 对话" : "暂未添加 AI 大模型"}
            </p>
            <p
              className={`mt-1 text-[11px] max-w-[260px] leading-relaxed ${
                isLight ? "text-slate-500" : "text-zinc-400"
              }`}
            >
              {activeLlm
                ? "输入您的问题，或在上方选择「AI 智能翻译」、「学术润色」等预设模式极速探索"
                : "请在主窗口设置中添加大模型（如 DeepSeek、OpenAI 或本地 Ollama），以开启悬浮对话功能"}
            </p>
          </div>
        )}

        {messages.map((m) => {
          const isUser = m.role === "user";
          const isStreamingMsg = streamingId === m.id;
          const isReasoningOpen = !collapsedReasoning[m.id];

          return (
            <div
              key={m.id}
              className={`flex flex-col group ${isUser ? "items-end" : "items-start"}`}
            >
              {/* 气泡顶栏信息 */}
              <div
                className={`flex items-center gap-1.5 px-1 py-0.5 text-[9.5px] ${
                  isLight ? "text-slate-400" : "text-zinc-500"
                }`}
              >
                <span className={`font-medium ${isLight ? "text-slate-600" : "text-zinc-400"}`}>
                  {isUser ? "👤 我" : `🤖 ${m.model || activeLlm?.model || "AI"}`}
                </span>
                {m.mode && (
                  <span className="rounded-full px-1.5 py-0.2 text-[9px] font-medium bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
                    {m.mode}
                  </span>
                )}
                <span>{m.timestamp}</span>
              </div>

              {/* 思考过程（DeepSeek R1 等） */}
              {m.reasoning && (
                <div
                  className={`mb-1 max-w-[92%] rounded-xl p-2 text-[10px] border transition-colors ${
                    isLight
                      ? "border-purple-200/80 bg-purple-50/75 text-purple-900"
                      : "border-purple-400/20 bg-purple-950/25 text-purple-200"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => toggleReasoning(m.id)}
                    className={`flex items-center gap-1 font-mono font-medium cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)] rounded ${
                      isLight
                        ? "text-purple-700 hover:text-purple-900"
                        : "text-purple-300 hover:text-purple-100"
                    }`}
                  >
                    <span>💭 深度思考</span>
                    <span className="text-[9px]">{isReasoningOpen ? "▼ 收起" : "▶ 展开"}</span>
                  </button>
                  {isReasoningOpen && (
                    <div
                      className={`mt-1 max-h-36 overflow-y-auto whitespace-pre-wrap font-sans leading-relaxed border-t pt-1 ${
                        isLight
                          ? "border-purple-200/80 text-purple-900/80"
                          : "border-purple-500/15 text-purple-200/80"
                      }`}
                    >
                      {m.reasoning}
                    </div>
                  )}
                </div>
              )}

              {/* 消息正文气泡 */}
              <div
                className={`relative max-w-[92%] rounded-2xl px-3 py-2 leading-relaxed break-words select-text transition-colors ${
                  isUser
                    ? "pin-vision-bubble-user rounded-tr-xs"
                    : `pin-vision-bubble-ai rounded-tl-xs ${isLight ? "text-slate-800" : "text-zinc-100"}`
                }`}
              >
                {/* 富 Markdown 渲染 */}
                <div>
                  <PinMarkdownContent
                    content={m.content}
                    isLight={isLight}
                    isStreaming={isStreamingMsg}
                  />
                </div>

                {/* 提示缺少 Key 时的直达按钮 */}
                {!isUser && m.content.includes("未检测到") && (
                  <div className="mt-2 pt-2 border-t border-[var(--g-hairline)] flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void cmdShowMainWindow()}
                      className="rounded-lg bg-[var(--accent)] hover:brightness-110 px-2.5 py-1 text-[10.5px] text-white font-medium cursor-pointer transition shadow-xs flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
                    >
                      <span>⚙️ 前往主窗口配置 Key</span>
                    </button>
                  </div>
                )}

                {/* 悬浮操作按钮 */}
                <div
                  className={`absolute -bottom-2.5 ${
                    isUser ? "left-1" : "right-1"
                  } flex items-center gap-1 rounded-full px-2 py-0.5 text-[9px] opacity-0 shadow-md transition group-hover:opacity-100 border ${
                    isLight
                      ? "bg-white/95 border-slate-200 text-slate-600"
                      : "bg-slate-900/90 border-white/15 text-zinc-300 backdrop-blur"
                  }`}
                >
                  {!isUser && m.content && (
                    <button
                      type="button"
                      onClick={() => speakText(m.content)}
                      className={`cursor-pointer px-0.5 transition ${
                        isLight ? "hover:text-slate-900" : "hover:text-white"
                      }`}
                      title="朗读回答"
                      data-testid="pin-chat-speak-btn"
                    >
                      🔊
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleCopyMessage(m.content, m.id)}
                    className={`cursor-pointer px-0.5 transition ${
                      isLight ? "hover:text-slate-900" : "hover:text-white"
                    }`}
                    title="复制消息"
                  >
                    {copiedMsgId === m.id ? "✓" : "📋"}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteMessage(m.id)}
                    className="hover:text-rose-500 cursor-pointer px-0.5 transition"
                    title="删除消息"
                  >
                    ✕
                  </button>
                </div>
              </div>
            </div>
          );
        })}
        <div ref={messagesEndRef} />
      </div>

      {/* 底部输入与操作条：Vision 液态玻璃输入舱 */}
      <div className="shrink-0 border-t border-[var(--g-hairline)] px-3 py-2.5 transition-colors">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (input.trim() && !isLoading) {
              void handleSend();
            }
          }}
          className="flex items-end gap-2"
        >
          <div className="pin-vision-composer relative flex flex-1 items-center rounded-2xl">
            <textarea
              ref={textareaRef}
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (input.trim() && !isLoading) {
                    void handleSend();
                  }
                }
              }}
              placeholder={
                activePresetId
                  ? `[${PIN_PROMPT_PRESETS.find((p) => p.id === activePresetId)?.label}] 输入内容，Enter 发送...`
                  : "输入问题或指令，按 Enter 发送 (Shift+Enter 换行)..."
              }
              className={`scrollbar-none w-full resize-none bg-transparent px-3 py-2 text-xs outline-none ${
                isLight
                  ? "text-slate-800 placeholder-slate-400"
                  : "text-zinc-100 placeholder-zinc-500"
              }`}
              data-testid="pin-chat-input"
            />
          </div>

          {isLoading ? (
            <button
              type="button"
              onClick={handleStop}
              className="rounded-xl bg-rose-600 hover:bg-rose-500 px-3.5 py-2 text-xs font-semibold text-white transition-all cursor-pointer shrink-0 shadow-xs active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/50"
              title="中断当前生成"
              data-testid="pin-chat-stop"
            >
              ■ 停止
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              className="rounded-xl bg-[var(--accent)] hover:brightness-110 px-3.5 py-2 text-xs font-semibold text-white transition-all shadow-sm disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0 flex items-center gap-1 active:scale-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
              style={{
                background: "linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 82%, #000))",
                boxShadow: "0 4px 14px color-mix(in srgb, var(--accent) 28%, transparent)",
              }}
              title="发送消息 (Enter)"
              data-testid="pin-chat-send"
            >
              <span>发送</span>
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
