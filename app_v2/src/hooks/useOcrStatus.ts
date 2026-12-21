import { useEffect, useState } from "react";
import { cmdGetOcrEngineStatus } from "../services/tauri";
import type { OcrEngineStatus } from "../services/types";

/**
 * OCR 引擎真实状态：挂载时查询一次，可见期间每 90s 轮询刷新；
 * 窗口隐藏到托盘或不可见时自动暂停轮询，避免唤醒已休眠的 WebView2。
 * 浏览器 mock 模式下走 tauri.ts 的本地回退，同样安全。
 */
export function useOcrStatus(pollMs = 90_000): OcrEngineStatus {
  const [status, setStatus] = useState<OcrEngineStatus>({ status: "idle", detail: "" });

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;

    const isWindowHidden = () =>
      typeof document !== "undefined" &&
      (document.hidden || document.documentElement.dataset.windowHidden === "true");

    const refresh = async () => {
      if (cancelled || isWindowHidden()) return;
      try {
        const res = await cmdGetOcrEngineStatus();
        if (!cancelled && res) setStatus(res);
      } catch {
        /* 引擎状态查询失败不阻塞 UI，保留上次结果 */
      }
    };

    const stopPolling = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const startPolling = (immediate: boolean) => {
      if (cancelled || isWindowHidden()) {
        stopPolling();
        return;
      }
      if (immediate) void refresh();
      if (timer === null) {
        timer = window.setInterval(refresh, pollMs);
      }
    };

    const handleVisibility = () => {
      if (isWindowHidden()) {
        stopPolling();
      } else {
        startPolling(true);
      }
    };

    const handleCustomVisibility = (e: Event) => {
      const visible = (e as CustomEvent<{ visible?: boolean }>).detail?.visible;
      if (visible === false) {
        stopPolling();
      } else if (visible === true) {
        startPolling(true);
      }
    };

    startPolling(true);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
    }
    window.addEventListener("catwalk:window-visibility", handleCustomVisibility);

    return () => {
      cancelled = true;
      stopPolling();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
      window.removeEventListener("catwalk:window-visibility", handleCustomVisibility);
    };
  }, [pollMs]);

  return status;
}
