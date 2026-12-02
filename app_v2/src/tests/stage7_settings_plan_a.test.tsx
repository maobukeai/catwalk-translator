import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { SettingsDashboard } from "../components/Settings/SettingsDashboard";
import { useSettingsStore } from "../stores/useSettingsStore";
import { DEFAULT_SETTINGS } from "../services/defaultSettings";
import * as ipc from "../services/tauri";

describe("Stage 7 Plan A: SettingsDashboard Vision 左导右览控制中心", () => {
  beforeEach(() => {
    useSettingsStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      isDirty: false,
      isLoading: false,
      isSaving: false,
      toastMessage: null,
      fetchSettings: async () => {},
    });
  });

  it("renders sticky sidebar, search input, grouped categories, and sticky header", () => {
    render(<SettingsDashboard />);

    const sidebar = screen.getByTestId("settings-workspace-sidebar");
    const stickyHeader = screen.getByTestId("settings-sticky-header");
    const navSlider = screen.getByTestId("settings-nav-slider");

    expect(sidebar).toBeInTheDocument();
    expect(sidebar.className).toContain("settings-sidebar-glass");
    expect(navSlider).toBeInTheDocument();
    expect(navSlider.className).toContain("vision-sliding-indicator");
    expect(stickyHeader).toBeInTheDocument();
    expect(stickyHeader.className).toContain("settings-sticky-header");
    expect(screen.getByTestId("settings-search-input")).toBeInTheDocument();
    expect(screen.getByText("视觉与交互")).toBeInTheDocument();
    expect(screen.getByText("引擎与词库")).toBeInTheDocument();
    expect(screen.getByText("系统与数据")).toBeInTheDocument();
  });

  it("switches category via grouped nav and updates sticky header title", () => {
    render(<SettingsDashboard />);

    fireEvent.click(screen.getByRole("button", { name: /备份与同步/i }));
    const header = screen.getByTestId("settings-sticky-header");
    expect(header).toHaveTextContent("备份与同步");
    expect(header).toHaveTextContent("WebDAV");
  });

  it("filters settings via search box and jumps directly to matched category & OCR card", async () => {
    render(<SettingsDashboard />);

    const searchInput = screen.getByTestId("settings-search-input");
    fireEvent.focus(searchInput);
    fireEvent.change(searchInput, { target: { value: "WebDAV" } });

    const resultsPopover = screen.getByTestId("settings-search-results");
    expect(resultsPopover).toHaveTextContent("本地快照导出与 WebDAV 云端同步");

    fireEvent.click(screen.getByText("本地快照导出与 WebDAV 云端同步"));
    expect(screen.getByTestId("settings-sticky-header")).toHaveTextContent("备份与同步");
    expect(screen.queryByTestId("settings-search-results")).toBeNull();

    // Search OCR and jump directly to OCR models card
    fireEvent.focus(searchInput);
    fireEvent.change(searchInput, { target: { value: "OCR" } });
    fireEvent.click(screen.getByText("离线 OCR 识别模型下载与管理"));
    expect(await screen.findByTestId("ocr-models-card")).toBeInTheDocument();
  });

  it("supports compact bottom quick links for OCR 模型 and 翻译通道", async () => {
    render(<SettingsDashboard />);

    fireEvent.click(screen.getByRole("button", { name: "OCR 模型" }));
    expect(await screen.findByTestId("ocr-models-card")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "翻译通道" }));
    expect(screen.getByTestId("settings-sticky-header")).toHaveTextContent("在线引擎");
  });

  it("handles an OCR guide request when settings are already open", async () => {
    const applied = vi.fn();
    const { rerender } = render(<SettingsDashboard />);
    rerender(<SettingsDashboard focusOcrModels onInitialApplied={applied} />);
    expect(await screen.findByTestId("ocr-models-card")).toBeInTheDocument();
    await waitFor(() => expect(applied).toHaveBeenCalledTimes(1));
  });

  it("keeps a WebDAV upload local when saving its new destination fails", async () => {
    const desktop = vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    const write = vi.spyOn(ipc, "cmdSaveSettings").mockRejectedValue(new Error("disk full"));
    const upload = vi.spyOn(ipc, "cmdWebdavUpload");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(<SettingsDashboard initialCategory="backup" />);
      fireEvent.change(screen.getByPlaceholderText("https://dav.jiangguoyun.com/dav/"), { target: { value: "https://backup.example.test" } });
      fireEvent.change(screen.getByPlaceholderText("WebDAV 账号（邮箱）"), { target: { value: "test-user" } });
      fireEvent.change(screen.getByPlaceholderText("坚果云请在网页端生成「应用密码」"), { target: { value: "test-password" } });
      fireEvent.click(screen.getByRole("button", { name: "立即生成并上传" }));
      expect(await screen.findByText("设置尚未保存，请重试")).toBeInTheDocument();
      expect(write).toHaveBeenCalledTimes(1);
      expect(upload).not.toHaveBeenCalled();
    } finally {
      desktop.mockRestore();
      write.mockRestore();
      upload.mockRestore();
      consoleError.mockRestore();
    }
  });
});
