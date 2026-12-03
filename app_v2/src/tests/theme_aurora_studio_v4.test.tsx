/// <reference types="vite/client" />
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import App from "../App";
import { AppearancePanel } from "../components/Settings/panels/AppearancePanel";
import {
  ACCENT_CHANGED_EVENT,
  ACCENT_PALETTES,
  ACCENT_STORAGE_KEY,
  readAccentPreference,
  writeAccentPreference,
  type AccentPalette,
} from "../hooks/useAppAccent";
import { useSettingsStore } from "../stores/useSettingsStore";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import * as tauriService from "../services/tauri";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  once: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
  emitTo: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    isMaximized: vi.fn().mockResolvedValue(false),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    minimize: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    startDragging: vi.fn().mockResolvedValue(undefined),
    startResizeDragging: vi.fn().mockResolvedValue(undefined),
  }),
}));

async function readTextRelativeToTest(relPath: string): Promise<string> {
  const fsSpecifier = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (path: URL, encoding: string) => string;
  };
  return fsMod.readFileSync(new URL(relPath, import.meta.url), "utf-8");
}

describe("Wave 4 Theme & Aurora Studio Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("catwalk_onboarding_v1", "1");
    delete document.documentElement.dataset.accent;
    delete document.documentElement.dataset.aurora;
    document.documentElement.dataset.theme = "light";

    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        appearance: {
          theme: "light",
          enableBlur: true,
          blurAmount: 24,
          enableTransparency: true,
          windowOpacity: 85,
          fontFamily: "system",
          fontSize: "medium",
        },
      },
      initialSettings: structuredClone(DEFAULT_SETTINGS),
      isDirty: false,
      isLoading: false,
      hasLoadedSettings: true,
      isSaving: false,
      toastMessage: null,
      fetchSettings: async () => {},
    });

    vi.spyOn(tauriService, "cmdGetSettings").mockImplementation(async () =>
      structuredClone(useSettingsStore.getState().settings)
    );
    vi.spyOn(tauriService, "cmdSaveSettings").mockResolvedValue(undefined);
    vi.spyOn(tauriService, "cmdSetWindowBlur").mockResolvedValue(undefined);
    vi.spyOn(tauriService, "cmdGetOcrEngineStatus").mockResolvedValue({
      status: "ready",
      detail: "PP-OCRv6T 就绪",
    });
    vi.spyOn(tauriService, "cmdCheckAppUpdate").mockResolvedValue({
      has_update: false,
      current_version: "2.0.0",
      latest: null,
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    delete document.documentElement.dataset.accent;
    delete document.documentElement.dataset.aurora;
  });

  it("index.css defines 6 dual-theme accent & aurora token blocks after base themes while keeping all existing CSS invariants", async () => {
    const indexCss = await readTextRelativeToTest("../index.css");

    // 1. Existing regex invariants on first dark & light blocks + default aurora vars
    const darkBlock = indexCss.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
    expect(darkBlock).not.toBeNull();
    expect(darkBlock![1]).toContain("--danger: #ff453a;");
    expect(darkBlock![1]).toContain("--ok-soft:");
    expect(darkBlock![1]).toContain("--warn-soft:");
    expect(darkBlock![1]).toContain("--danger-soft:");
    expect(darkBlock![1]).toContain("--aurora-blob-1:");
    expect(darkBlock![1]).toContain("--aurora-blob-2:");

    const lightBlock = indexCss.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\}/);
    expect(lightBlock).not.toBeNull();
    expect(lightBlock![1]).toContain("--danger: #e11d48;");
    expect(lightBlock![1]).toContain("--ok-soft: rgba(22, 163, 74, 0.12);");
    expect(lightBlock![1]).toContain("--warn-soft: rgba(245, 166, 35, 0.14);");
    expect(lightBlock![1]).toContain("--danger-soft: rgba(225, 29, 72, 0.12);");
    expect(lightBlock![1]).toContain("--aurora-blob-1:");
    expect(lightBlock![1]).toContain("--aurora-blob-2:");

    const lightBlockEndIdx = lightBlock!.index! + lightBlock![0].length;

    // 2. All 6 palettes define dark & light rules strictly AFTER base [data-theme="light"]
    const accents: AccentPalette[] = [
      "ocean",
      "violet",
      "emerald",
      "amber",
      "rose",
      "graphite",
    ];
    for (const accent of accents) {
      for (const theme of ["dark", "light"] as const) {
        const pattern = new RegExp(
          `\\[data-theme="${theme}"\\]\\[data-accent="${accent}"\\]\\s*\\{([\\s\\S]*?)\\}`
        );
        const match = indexCss.match(pattern);
        expect(match, `missing [${theme}][${accent}] CSS block`).not.toBeNull();
        expect(match!.index!).toBeGreaterThan(lightBlockEndIdx);
        expect(match![1]).toContain("--accent:");
        expect(match![1]).toContain("--accent-soft:");
        expect(match![1]).toContain("--accent-border:");
        expect(match![1]).toContain("--accent-text:");
        expect(match![1]).toContain("--aurora-blob-1:");
        expect(match![1]).toContain("--aurora-blob-2:");
      }
    }

    // 3. Hover highlights on glass cards respond to var(--accent-border)
    expect(indexCss).toMatch(/\.settings-glass-card:hover\s*\{[\s\S]*?var\(--accent-border\)/);
    expect(indexCss).toMatch(/\.vision-gallery-card:hover\s*\{[\s\S]*?var\(--accent-border\)/);

    // 4. Glass off / clear & reduced-motion invariants preserved
    expect(indexCss).toContain('[data-theme="light"][data-glass="clear"]');
    expect(indexCss).toContain('[data-theme="dark"][data-glass="off"]');
    const reducedIdx = indexCss.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(reducedIdx).toBeGreaterThan(-1);
    const reducedSection = indexCss.slice(reducedIdx);
    expect(reducedSection).toContain(".aurora-blob");
    expect(reducedSection).toContain("animation: none !important;");
    expect(reducedSection).toContain("animation-duration: 0.01ms !important;");
  });

  it("switches all 6 accent swatches, updates <html data-accent>, persists to localStorage, dispatches catwalk:accent-changed, and syncs live preview", () => {
    const events: CustomEvent[] = [];
    const listener = (ev: Event) => events.push(ev as CustomEvent);
    window.addEventListener(ACCENT_CHANGED_EVENT, listener);

    const { unmount } = render(<AppearancePanel />);

    // Default state on mount
    expect(screen.getByTestId("appearance-accent-picker")).toBeInTheDocument();
    expect(document.documentElement.dataset.accent).toBe("ocean");
    expect(screen.getByTestId("accent-swatch-ocean")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("accent-swatch-check-ocean")).toBeInTheDocument();
    expect(screen.getByTestId("appearance-accent-badge")).toHaveTextContent("强调色: 海洋蓝");
    expect(screen.getByTestId("appearance-preview-card")).toHaveAttribute("data-accent", "ocean");
    expect(screen.getByTestId("appearance-preview-accent-pill")).toHaveTextContent("海洋蓝");
    expect(screen.getByTestId("appearance-preview-accent-btn")).toBeInTheDocument();

    // Switch through all 6 accent palettes
    for (const meta of ACCENT_PALETTES) {
      fireEvent.click(screen.getByTestId(`accent-swatch-${meta.id}`));

      expect(document.documentElement.dataset.accent).toBe(meta.id);
      expect(screen.getByTestId(`accent-swatch-${meta.id}`)).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId(`accent-swatch-check-${meta.id}`)).toBeInTheDocument();
      expect(screen.getByTestId("appearance-accent-badge")).toHaveTextContent(
        `强调色: ${meta.label}`
      );
      expect(screen.getByTestId("appearance-preview-card")).toHaveAttribute("data-accent", meta.id);

      const stored = JSON.parse(localStorage.getItem(ACCENT_STORAGE_KEY) || "{}");
      expect(stored.accent).toBe(meta.id);
    }

    expect(events.length).toBe(ACCENT_PALETTES.length);
    expect(events[events.length - 1].detail).toEqual({
      accent: "graphite",
      auroraIntensity: "balanced",
    });

    // Unmount and re-mount restores persisted accent from localStorage
    unmount();
    render(<AppearancePanel />);
    expect(document.documentElement.dataset.accent).toBe("graphite");
    expect(screen.getByTestId("accent-swatch-graphite")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("appearance-accent-badge")).toHaveTextContent("强调色: 钛晶灰");

    // Corrupted storage falls back gracefully
    localStorage.setItem(ACCENT_STORAGE_KEY, "{not-valid-json");
    expect(readAccentPreference()).toEqual({ accent: "ocean", auroraIntensity: "balanced" });
    localStorage.setItem(
      ACCENT_STORAGE_KEY,
      JSON.stringify({ accent: "unknown", auroraIntensity: "extreme" })
    );
    expect(readAccentPreference()).toEqual({ accent: "ocean", auroraIntensity: "balanced" });

    window.removeEventListener(ACCENT_CHANGED_EVENT, listener);
  });

  it("App consumes --aurora-blob-1/--aurora-blob-2 and smoothly scales or hides aurora backdrop by auroraIntensity", async () => {
    render(<App />);

    // Default balanced (1.0x)
    const fieldBalanced = screen.getByTestId("app-aurora-field");
    const blob1 = screen.getByTestId("app-aurora-blob-1");
    const blob2 = screen.getByTestId("app-aurora-blob-2");
    expect(blob1.style.backgroundImage).toBe("var(--aurora-blob-1)");
    expect(blob2.style.backgroundImage).toBe("var(--aurora-blob-2)");
    expect(document.documentElement.dataset.accent).toBe("ocean");

    const balancedOpacity = parseFloat(fieldBalanced.style.opacity);
    expect(balancedOpacity).toBeGreaterThan(0.15);

    // Subtle (0.55x)
    act(() => {
      writeAccentPreference({ accent: "violet", auroraIntensity: "subtle" });
    });
    await waitFor(() => {
      expect(document.documentElement.dataset.accent).toBe("violet");
      expect(screen.getByTestId("app-aurora-backdrop")).toHaveAttribute(
        "data-aurora-intensity",
        "subtle"
      );
    });
    const subtleOpacity = parseFloat(screen.getByTestId("app-aurora-field").style.opacity);
    expect(subtleOpacity).toBeLessThan(balancedOpacity);
    expect(subtleOpacity).toBeCloseTo(balancedOpacity * 0.55, 2);

    // Vivid (1.45x)
    act(() => {
      writeAccentPreference({ auroraIntensity: "vivid" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("app-aurora-backdrop")).toHaveAttribute(
        "data-aurora-intensity",
        "vivid"
      );
    });
    const vividOpacity = parseFloat(screen.getByTestId("app-aurora-field").style.opacity);
    expect(vividOpacity).toBeGreaterThan(balancedOpacity);
    expect(vividOpacity).toBeCloseTo(balancedOpacity * 1.45, 2);

    // Off hides aurora backdrop completely
    act(() => {
      writeAccentPreference({ auroraIntensity: "off" });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("app-aurora-backdrop")).not.toBeInTheDocument();
    });

    // Re-enabling balanced brings aurora back
    act(() => {
      writeAccentPreference({ auroraIntensity: "balanced" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("app-aurora-backdrop")).toBeInTheDocument();
    });
  });

  it("AppearancePanel aurora intensity capsule controls sync live preview and localStorage", () => {
    render(<AppearancePanel />);

    expect(screen.getByTestId("appearance-aurora-intensity")).toBeInTheDocument();
    expect(screen.getByTestId("aurora-intensity-balanced")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("appearance-aurora-badge")).toHaveTextContent("极光: 标准");

    fireEvent.click(screen.getByTestId("aurora-intensity-off"));
    expect(screen.getByTestId("aurora-intensity-off")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("appearance-aurora-badge")).toHaveTextContent("极光: 关闭");
    expect(screen.getByTestId("appearance-preview-aurora").style.opacity).toBe("0");

    fireEvent.click(screen.getByTestId("aurora-intensity-vivid"));
    expect(screen.getByTestId("aurora-intensity-vivid")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("appearance-aurora-badge")).toHaveTextContent("极光: 绚丽");
    expect(parseFloat(screen.getByTestId("appearance-preview-aurora").style.opacity)).toBe(1);

    const stored = JSON.parse(localStorage.getItem(ACCENT_STORAGE_KEY) || "{}");
    expect(stored.auroraIntensity).toBe("vivid");
  });

  it("applies all 4 curated one-click aesthetic style presets accurately", () => {
    render(<AppearancePanel />);
    expect(screen.getByTestId("appearance-style-presets")).toBeInTheDocument();

    // 1. 极夜星云: Dark + Violet + 28px + 82% + Vivid
    fireEvent.click(screen.getByTestId("style-preset-midnight-nebula"));
    let appState = useSettingsStore.getState().settings.appearance!;
    expect(appState.theme).toBe("dark");
    expect(appState.enableBlur).toBe(true);
    expect(appState.blurAmount).toBe(28);
    expect(appState.enableTransparency).toBe(true);
    expect(appState.windowOpacity).toBe(82);
    expect(document.documentElement.dataset.accent).toBe("violet");
    expect(readAccentPreference()).toEqual({ accent: "violet", auroraIntensity: "vivid" });
    expect(screen.getByTestId("style-preset-midnight-nebula")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // 2. 森系护眼: Dark + Emerald + 20px + 90% + Subtle
    fireEvent.click(screen.getByTestId("style-preset-forest-calm"));
    appState = useSettingsStore.getState().settings.appearance!;
    expect(appState.theme).toBe("dark");
    expect(appState.enableBlur).toBe(true);
    expect(appState.blurAmount).toBe(20);
    expect(appState.enableTransparency).toBe(true);
    expect(appState.windowOpacity).toBe(90);
    expect(document.documentElement.dataset.accent).toBe("emerald");
    expect(readAccentPreference()).toEqual({ accent: "emerald", auroraIntensity: "subtle" });

    // 3. 极简纯色: Graphite + 磨砂关 + 100% + Off
    fireEvent.click(screen.getByTestId("style-preset-minimal-solid"));
    appState = useSettingsStore.getState().settings.appearance!;
    expect(appState.enableBlur).toBe(false);
    expect(appState.enableTransparency).toBe(false);
    expect(appState.windowOpacity).toBe(100);
    expect(document.documentElement.dataset.accent).toBe("graphite");
    expect(readAccentPreference()).toEqual({ accent: "graphite", auroraIntensity: "off" });
    expect(screen.getByTestId("appearance-opacity-badge")).toHaveTextContent("透明度: 实底");

    // 4. 冰透昼景: Light + Ocean + 24px + 85% + Balanced
    fireEvent.click(screen.getByTestId("style-preset-frost-day"));
    appState = useSettingsStore.getState().settings.appearance!;
    expect(appState.theme).toBe("light");
    expect(appState.enableBlur).toBe(true);
    expect(appState.blurAmount).toBe(24);
    expect(appState.enableTransparency).toBe(true);
    expect(appState.windowOpacity).toBe(85);
    expect(document.documentElement.dataset.accent).toBe("ocean");
    expect(readAccentPreference()).toEqual({ accent: "ocean", auroraIntensity: "balanced" });
    expect(screen.getByTestId("appearance-opacity-badge")).toHaveTextContent("透明度: 85%");
  });
});
