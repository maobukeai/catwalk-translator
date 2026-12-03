/// <reference types="vite/client" />
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import pkg from "../../package.json";
import { AppearancePanel } from "../components/Settings/panels/AppearancePanel";
import { OnlinePanel, ONLINE_ENGINE_DEFS } from "../components/Settings/panels/OnlinePanel";
import { PreferencePanel, OCR_STATUS_STYLE } from "../components/Settings/panels/PreferencePanel";
import { AboutPanel } from "../components/MainWindow/AboutPanel";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useSettingsStore } from "../stores/useSettingsStore";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import * as ipc from "../services/tauri";

async function readTextRelativeToTest(relPath: string): Promise<string> {
  const fsSpecifier = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (path: URL, encoding: string) => string;
  };
  return fsMod.readFileSync(new URL(relPath, import.meta.url), "utf-8");
}

function ThrowingChild({ message }: { message: string }): React.ReactNode {
  throw new Error(message);
}

describe("Theme, Liquid Glass tokens, Settings & Resilience Upgrade", () => {
  beforeEach(() => {
    document.documentElement.dataset.theme = "light";
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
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
    document.documentElement.dataset.theme = "dark";
  });

  it("package.json configures scripts.test via vitest.mjs to avoid Windows CJK path bug", () => {
    expect(pkg.scripts?.test).toBe("node ./node_modules/vitest/vitest.mjs run");
  });

  it("index.css defines --danger and soft semantic tokens for both light and dark themes plus prefers-reduced-motion", async () => {
    const indexCss = await readTextRelativeToTest("../index.css");
    const darkBlock = indexCss.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
    expect(darkBlock).not.toBeNull();
    expect(darkBlock![1]).toContain("--danger: #ff453a;");
    expect(darkBlock![1]).toContain("--ok-soft:");
    expect(darkBlock![1]).toContain("--warn-soft:");
    expect(darkBlock![1]).toContain("--danger-soft:");

    const lightBlock = indexCss.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\}/);
    expect(lightBlock).not.toBeNull();
    expect(lightBlock![1]).toContain("--danger: #e11d48;");
    expect(lightBlock![1]).toContain("--ok-soft: rgba(22, 163, 74, 0.12);");
    expect(lightBlock![1]).toContain("--warn-soft: rgba(245, 166, 35, 0.14);");
    expect(lightBlock![1]).toContain("--danger-soft: rgba(225, 29, 72, 0.12);");

    const reducedMotionIdx = indexCss.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(reducedMotionIdx).toBeGreaterThan(-1);
    const reducedMotionSection = indexCss.slice(reducedMotionIdx);
    expect(reducedMotionSection).toContain(".aurora-blob");
    expect(reducedMotionSection).toContain("animation: none !important;");
    expect(reducedMotionSection).toContain("animation-duration: 0.01ms !important;");
  });

  it("AppearancePanel renders transparency toggle, window opacity slider, status badge, live preview and keeps existing testIds", () => {
    render(<AppearancePanel />);

    // Existing sliding indicator testIds preserved
    expect(screen.getByTestId("appearance-theme-slider")).toBeInTheDocument();
    expect(screen.getByTestId("appearance-font-slider")).toBeInTheDocument();
    expect(screen.getByTestId("appearance-fontsize-slider")).toBeInTheDocument();

    // New controls and preview elements
    const opacityBadge = screen.getByTestId("appearance-opacity-badge");
    const previewCard = screen.getByTestId("appearance-preview-card");
    const toggle = screen.getByTestId("window-transparency-toggle") as HTMLInputElement;
    const slider = screen.getByTestId("window-opacity-slider") as HTMLInputElement;

    expect(opacityBadge).toHaveTextContent("透明度: 85%");
    expect(toggle.checked).toBe(true);
    expect(slider.min).toBe("40");
    expect(slider.max).toBe("100");
    expect(slider.step).toBe("5");
    expect(slider.value).toBe("85");
    expect(slider.disabled).toBe(false);
    expect(previewCard.style.backgroundColor).toContain("0.85");

    // Drag slider to 60%
    fireEvent.change(slider, { target: { value: "60" } });
    expect(useSettingsStore.getState().settings.appearance?.windowOpacity).toBe(60);
    expect(opacityBadge).toHaveTextContent("透明度: 60%");
    expect(previewCard.style.backgroundColor).toContain("0.6");

    // Disable window transparency -> solid mode
    fireEvent.click(toggle);
    expect(useSettingsStore.getState().settings.appearance?.enableTransparency).toBe(false);
    expect(opacityBadge).toHaveTextContent("透明度: 实底");
    expect(slider.disabled).toBe(true);
    expect(previewCard.style.backgroundColor).toBe("rgb(255, 255, 255)");
  });

  it("OnlinePanel ONLINE_ENGINE_DEFS provides high-contrast dual light/dark classes for all 13 engines", () => {
    expect(ONLINE_ENGINE_DEFS).toHaveLength(13);
    for (const def of ONLINE_ENGINE_DEFS) {
      expect(def.tagColor, `engine ${def.id} light text`).toMatch(/(?:^|\s)text-[a-z]+-700(?:\s|$)/);
      expect(def.tagColor, `engine ${def.id} dark text`).toMatch(/(?:^|\s)dark:text-[a-z]+-300(?:\s|$)/);
      expect(def.tagColor, `engine ${def.id} no bare 300 text`).not.toMatch(/(?:^|\s)text-[a-z]+-300(?:\s|$)/);
    }

    render(<OnlinePanel />);
    expect(screen.getByText("快速稳定").className).toContain("text-blue-700");
    expect(screen.getByText("快速稳定").className).toContain("dark:text-blue-300");
  });

  it("PreferencePanel OCR_STATUS_STYLE uses dual light/dark high-contrast tokens and renders status badge", async () => {
    for (const key of ["idle", "warming", "ready", "failed", "unknown"]) {
      const style = OCR_STATUS_STYLE[key];
      expect(style, `status ${key} light contrast`).toMatch(/(?:^|\s)text-[a-z]+-(?:600|700)(?:\s|$)/);
      expect(style, `status ${key} dark contrast`).toMatch(/(?:^|\s)dark:text-[a-z]+-(?:300|400)(?:\s|$)/);
      expect(style, `status ${key} no bare 300 text`).not.toMatch(/(?:^|\s)text-[a-z]+-300(?:\s|$)/);
    }

    vi.spyOn(ipc, "cmdGetOcrEngineStatus").mockResolvedValue({
      status: "ready",
      detail: "PP-OCRv6T 本地就绪",
    });
    vi.spyOn(ipc, "cmdGetAutoStart").mockResolvedValue(false);

    render(<PreferencePanel />);
    const badge = await screen.findByTestId("ocr-status-badge");
    await waitFor(() => expect(badge).toHaveTextContent("ready"));
    expect(badge.className).toContain("text-emerald-700");
    expect(badge.className).toContain("dark:text-emerald-300");
  });

  it("AboutPanel replaces blocking alert() with inline role=alert error box offering copy & manual download", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    const openUrlSpy = vi.spyOn(ipc, "cmdOpenExternalUrl").mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    vi.spyOn(ipc, "cmdCheckAppUpdate").mockResolvedValue({
      has_update: true,
      current_version: "0.4.1",
      latest: {
        version: "0.5.0",
        release_date: "2026-12-04",
        download_url: "https://github.com/maobukeai/catwalk-translator/releases/tag/v0.5.0",
        sha256: null,
        release_notes: "测试更新说明",
        assets: [
          {
            name: "catwalk-0.5.0-setup.exe",
            url: "https://github.com/maobukeai/catwalk-translator/releases/download/v0.5.0/catwalk-0.5.0-setup.exe",
            size: 1024 * 1024,
            sha256: null,
          },
        ],
      },
      error: null,
    });
    vi.spyOn(ipc, "cmdDownloadAndInstallUpdate").mockRejectedValue(
      new Error("SHA256 checksum mismatch")
    );

    render(<AboutPanel />);
    fireEvent.click(screen.getByRole("button", { name: /检查更新/ }));
    const installBtn = await screen.findByRole("button", { name: /软件内一键下载并升级/ });
    fireEvent.click(installBtn);

    const alertBox = await screen.findByRole("alert");
    expect(alertBox).toHaveTextContent("软件内自动下载失败");
    expect(alertBox).toHaveTextContent("SHA256 checksum mismatch");
    expect(alertSpy).not.toHaveBeenCalled();

    // Copy error details
    fireEvent.click(screen.getByRole("button", { name: /复制错误详情/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("SHA256 checksum mismatch"));
    expect(await screen.findByText("已复制错误详情")).toBeInTheDocument();

    // Manual browser download
    fireEvent.click(screen.getByRole("button", { name: /打开浏览器手动下载/ }));
    expect(openUrlSpy).toHaveBeenCalledWith(
      "https://github.com/maobukeai/catwalk-translator/releases/tag/v0.5.0"
    );
  });

  it("ErrorBoundary adapts to light/dark document theme and supports copy error details and reload", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    // Light theme render
    document.documentElement.dataset.theme = "light";
    render(
      <ErrorBoundary>
        <ThrowingChild message="Simulated light crash" />
      </ErrorBoundary>
    );

    const lightFallback = screen.getByTestId("error-boundary-fallback");
    expect(lightFallback).toHaveAttribute("data-theme-mode", "light");
    expect(lightFallback.className).toContain("bg-slate-100/85");
    expect(lightFallback).toHaveTextContent("Simulated light crash");

    fireEvent.click(screen.getByTestId("error-boundary-copy-btn"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain("Simulated light crash");
    expect(await screen.findByText("已复制错误详情")).toBeInTheDocument();
    expect(screen.getByTestId("error-boundary-reload-btn")).toBeInTheDocument();

    cleanup();

    // Dark theme render
    document.documentElement.dataset.theme = "dark";
    render(
      <ErrorBoundary>
        <ThrowingChild message="Simulated dark crash" />
      </ErrorBoundary>
    );

    const darkFallback = screen.getByTestId("error-boundary-fallback");
    expect(darkFallback).toHaveAttribute("data-theme-mode", "dark");
    expect(darkFallback.className).toContain("bg-slate-950/82");
    expect(darkFallback).toHaveTextContent("Simulated dark crash");

    consoleErrorSpy.mockRestore();
  });
});
