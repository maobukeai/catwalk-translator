import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { ChevronDown, Check, Globe, Search, X, Clock } from "lucide-react";
import type { LanguageCode, LanguageOption } from "../../services/types";

export const RECENT_LANGS_STORAGE_KEY = "catwalk_recent_langs_v1";
export const MAX_RECENT_LANGS = 4;

export function loadRecentLangs(): LanguageCode[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(RECENT_LANGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((code): code is LanguageCode => typeof code === "string" && code.trim().length > 0 && code !== "auto")
      .slice(0, MAX_RECENT_LANGS);
  } catch {
    return [];
  }
}

export function recordRecentLang(code: LanguageCode): LanguageCode[] {
  if (!code || code === "auto") return loadRecentLangs();
  const prev = loadRecentLangs();
  const next = [code, ...prev.filter((item) => item !== code)].slice(0, MAX_RECENT_LANGS);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(RECENT_LANGS_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // 忽略受限环境写入失败
  }
  return next;
}

interface LanguageDropdownProps {
  label: string;
  value: LanguageCode;
  options: LanguageOption[];
  onChange: (code: LanguageCode) => void;
  detectedName?: string;
  quickCodes?: LanguageCode[];
  showQuickPills?: boolean;
  align?: 'left' | 'right';
  /** 紧凑胶囊桥模式（隐藏外部“源语言：/目标语言：”文字前缀） */
  compact?: boolean;
}

export const LanguageDropdown: React.FC<LanguageDropdownProps> = ({
  label,
  value,
  options,
  onChange,
  detectedName,
  quickCodes = ["auto", "en", "zh-CN", "ja"],
  showQuickPills = false,
  align = 'left',
  compact = false,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [recentLangs, setRecentLangs] = useState<LanguageCode[]>(() => loadRecentLangs());
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectedOption = options.find((opt) => opt.code === value) || options[0];

  const filteredOptions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.name.toLowerCase().includes(q) ||
        opt.code.toLowerCase().includes(q)
    );
  }, [options, searchQuery]);

  const recentOptions = useMemo(() => {
    return recentLangs
      .map((code) => options.find((opt) => opt.code === code))
      .filter((opt): opt is LanguageOption => Boolean(opt));
  }, [recentLangs, options]);

  const handleSelectLanguage = useCallback(
    (code: LanguageCode) => {
      const updated = recordRecentLang(code);
      setRecentLangs(updated);
      onChange(code);
      setIsOpen(false);
    },
    [onChange]
  );

  // Auto focus search input & sync recent languages when opening
  useEffect(() => {
    if (isOpen) {
      setSearchQuery("");
      setRecentLangs(loadRecentLangs());
      const currentIdx = options.findIndex((opt) => opt.code === value);
      setActiveIndex(currentIdx >= 0 ? currentIdx : 0);
      setTimeout(() => searchInputRef.current?.focus(), 50);
    }
  }, [isOpen, options, value]);

  // Reset active highlight index when search query filters options
  useEffect(() => {
    if (!isOpen) return;
    setActiveIndex(0);
  }, [searchQuery, isOpen]);

  // Keep keyboard-focused option scrolled into view
  useEffect(() => {
    if (!isOpen) return;
    const el = optionRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, isOpen]);

  // Close dropdown on outside click and support Escape / ArrowUp / ArrowDown / Enter keyboard navigation
  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setIsOpen(false);
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (filteredOptions.length > 0) {
          setActiveIndex((prev) => (prev + 1) % filteredOptions.length);
        }
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (filteredOptions.length > 0) {
          setActiveIndex((prev) => (prev - 1 + filteredOptions.length) % filteredOptions.length);
        }
        return;
      }
      if (e.key === "Enter") {
        const targetOpt = filteredOptions[activeIndex];
        if (targetOpt) {
          e.preventDefault();
          handleSelectLanguage(targetOpt.code);
        }
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, filteredOptions, activeIndex, handleSelectLanguage]);

  // Quick pills (optional)
  const availableQuickPills = options.filter((opt) => quickCodes.includes(opt.code));

  return (
    <div ref={containerRef} className={`relative inline-flex items-center ${compact ? 'space-x-1' : 'space-x-2'} font-sans`}>
      <span
        className={compact ? 'sr-only' : 'text-xs font-semibold pl-1'}
        style={compact ? undefined : { color: "var(--g-text-2)" }}
      >
        {label}：
      </span>

      {/* Quick Language Pills (only if enabled) */}
      {showQuickPills && (
        <div
          className="hidden sm:flex items-center space-x-1 p-1 rounded-xl border"
          style={{
            background: "var(--g-surface-2)",
            borderColor: "var(--g-hairline)",
            boxShadow: "var(--g-inset-top)",
          }}
        >
          {availableQuickPills.map((opt) => {
            const isSelected = value === opt.code;
            const displayName = opt.code === "auto" ? "自动检测" : opt.name.split(" ")[0];
            return (
              <button
                key={opt.code}
                type="button"
                onClick={() => handleSelectLanguage(opt.code)}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium transition cursor-pointer ${
                  isSelected
                    ? "text-white shadow-sm"
                    : "hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                }`}
                style={
                  isSelected
                    ? { background: "var(--accent)", color: "#ffffff" }
                    : { color: "var(--g-text-2)" }
                }
              >
                {displayName}
              </button>
            );
          })}
        </div>
      )}

      {/* Custom Dropdown Trigger Button */}
      <button
        type="button"
        title={label}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        onClick={() => setIsOpen((prev) => !prev)}
        className={`vision-select-trigger flex items-center space-x-1.5 ${compact ? 'rounded-full px-2.5 py-1' : 'rounded-xl px-3 py-1.5'} text-xs font-medium cursor-pointer ${
          isOpen ? "is-open" : ""
        }`}
      >
        <Globe className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent-text)" }} />
        <span className="truncate max-w-[150px]">{selectedOption.name}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${isOpen ? "rotate-180" : ""}`}
          style={{ color: isOpen ? "var(--accent-text)" : "var(--g-text-3)" }}
        />
      </button>

      {/* Auto Detected Tag */}
      {detectedName && (
        <span
          className="text-[11px] px-2 py-0.5 rounded-md font-mono animate-pulse border"
          style={{
            background: "var(--accent-soft)",
            borderColor: "var(--accent-border)",
            color: "var(--accent-text)",
          }}
        >
          检测到: {detectedName}
        </span>
      )}

      {/* Custom Dropdown Menu Popover (Unified Vision Glass Popover) */}
      {isOpen && (
        <div
          className={`vision-select-popover absolute top-full mt-2 z-[300] min-w-[235px] ${
            align === 'right' ? 'right-0 left-auto' : 'left-0'
          }`}
        >
          <div
            className="vision-select-group-label flex items-center justify-between border-b mb-1.5 pb-1.5"
            style={{ borderColor: "var(--g-hairline)" }}
          >
            <span>选择语言 / Language</span>
            <span className="font-mono opacity-80">({options.length} 种)</span>
          </div>

          {/* 最近使用语种快捷胶囊（最多 4 门，仅未输入检索词时展示） */}
          {!searchQuery.trim() && recentOptions.length > 0 && (
            <div
              data-testid="lang-recent-chips"
              className="mb-1.5 pb-1.5 border-b"
              style={{ borderColor: "var(--g-hairline)" }}
            >
              <div
                className="flex items-center gap-1 text-[10px] font-semibold mb-1 px-0.5"
                style={{ color: "var(--g-text-3)" }}
              >
                <Clock className="h-2.5 w-2.5" style={{ color: "var(--accent-text)" }} />
                <span>最近使用</span>
              </div>
              <div className="flex flex-wrap gap-1">
                {recentOptions.map((opt) => {
                  const isSelected = value === opt.code;
                  const shortLabel = opt.name.split(" ")[0];
                  return (
                    <button
                      key={`recent-${opt.code}`}
                      type="button"
                      data-testid={`lang-recent-chip-${opt.code}`}
                      onClick={() => handleSelectLanguage(opt.code)}
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium border transition cursor-pointer hover:border-[var(--accent-border)] hover:text-[var(--accent-text)]"
                      style={
                        isSelected
                          ? {
                              background: "var(--accent-soft)",
                              borderColor: "var(--accent-border)",
                              color: "var(--accent-text)",
                            }
                          : {
                              background: "var(--g-surface-2)",
                              borderColor: "var(--g-hairline)",
                              color: "var(--g-text-2)",
                            }
                      }
                      title={opt.name}
                    >
                      {shortLabel}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Quick Search Input */}
          <div className="px-0.5 mb-1.5">
            <div className="vision-select-search relative flex items-center">
              <Search className="h-3 w-3 absolute left-2.5 pointer-events-none" style={{ color: "var(--g-text-3)" }} />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索语言名称或代码 (如: ja, 日语)..."
                className="w-full bg-transparent text-xs pl-7 pr-7 py-1 outline-none font-medium placeholder:text-[11px]"
                style={{ color: "var(--g-text-1)" }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 opacity-60 hover:opacity-100 cursor-pointer"
                  style={{ color: "var(--g-text-2)" }}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          <div className="max-h-64 overflow-y-auto space-y-0.5 pr-0.5">
            {filteredOptions.length > 0 ? (
              filteredOptions.map((opt, idx) => {
                const isSelected = value === opt.code;
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={opt.code}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    aria-pressed={isSelected}
                    data-active={isActive ? "true" : "false"}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => handleSelectLanguage(opt.code)}
                    className={`vision-select-option ${isSelected ? "is-selected" : ""}`}
                    style={
                      isSelected || isActive
                        ? {
                            background: "var(--accent-soft)",
                            borderColor: "var(--accent-border)",
                            color: "var(--accent-text)",
                          }
                        : undefined
                    }
                  >
                    <span className="truncate pr-2">{opt.name}</span>
                    {isSelected && <Check className="h-3.5 w-3.5 shrink-0 ml-1" style={{ color: "var(--accent-text)" }} />}
                  </button>
                );
              })
            ) : (
              <div className="py-4 text-center text-xs" style={{ color: "var(--g-text-3)" }}>
                未找到匹配的语言 "{searchQuery}"
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
