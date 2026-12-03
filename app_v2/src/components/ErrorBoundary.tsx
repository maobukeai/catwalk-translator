import React, { Component, ErrorInfo, ReactNode } from "react";
import { AlertTriangle, Check, Copy, RefreshCw } from "lucide-react";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  componentStack: string | null;
  copied: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  private copyResetTimer: number | null = null;

  public state: State = {
    hasError: false,
    error: null,
    componentStack: null,
    copied: false,
  };

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("ErrorBoundary caught an unhandled React error:", error, errorInfo);
    this.setState({ componentStack: errorInfo.componentStack ?? null });
  }

  public componentWillUnmount() {
    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
  }

  private getErrorDetails = (): string => {
    const message = this.state.error?.message || (this.state.error ? String(this.state.error) : "Unknown UI Error");
    const stack = this.state.error?.stack?.trim();
    const compStack = this.state.componentStack?.trim();
    const parts = [message];
    if (stack && !stack.includes(message)) {
      parts.push(stack);
    } else if (stack) {
      parts[0] = stack;
    }
    if (compStack) {
      parts.push(`Component Stack:${compStack}`);
    }
    return parts.join("\n\n");
  };

  private handleCopyError = async () => {
    const details = this.getErrorDetails();
    try {
      await navigator.clipboard?.writeText(details);
      this.setState({ copied: true });
      if (this.copyResetTimer !== null) {
        window.clearTimeout(this.copyResetTimer);
      }
      this.copyResetTimer = window.setTimeout(() => {
        this.setState({ copied: false });
        this.copyResetTimer = null;
      }, 2000);
    } catch (err) {
      console.error("Failed to copy error details:", err);
    }
  };

  private handleReload = () => {
    window.location.reload();
  };

  public render() {
    if (this.state.hasError) {
      const isLight =
        typeof document !== "undefined" && document.documentElement.dataset.theme === "light";

      return (
        <div
          role="alert"
          data-testid="error-boundary-fallback"
          data-theme-mode={isLight ? "light" : "dark"}
          className={`fixed inset-0 z-[9999] flex items-center justify-center backdrop-blur-md p-6 selection:bg-rose-500 selection:text-white ${
            isLight
              ? "bg-slate-100/85 text-slate-900"
              : "bg-slate-950/82 text-slate-100"
          }`}
        >
          <div
            className={`lg-surface max-w-md w-full rounded-2xl border p-6 shadow-2xl space-y-4 ${
              isLight
                ? "bg-white/95 border-rose-500/30 shadow-slate-900/12"
                : "bg-slate-900/92 border-rose-500/35 shadow-black/50"
            }`}
          >
            <div
              className={`flex items-center space-x-3 ${
                isLight ? "text-rose-600" : "text-rose-400"
              }`}
            >
              <AlertTriangle className="w-7 h-7 shrink-0 animate-pulse" />
              <h2 className="text-lg font-bold">界面渲染遇到异常</h2>
            </div>
            <p
              className={`text-xs leading-relaxed ${
                isLight ? "text-slate-600" : "text-slate-300"
              }`}
            >
              猫步翻译已自动拦截此异常，防止窗口白屏。您可以复制错误详情反馈问题，或点击下方按钮刷新重载界面：
            </p>
            {this.state.error && (
              <pre
                className={`text-[11px] font-mono p-3 rounded-lg border max-h-36 overflow-auto whitespace-pre-wrap break-all select-text ${
                  isLight
                    ? "bg-rose-50/80 border-rose-200 text-rose-800"
                    : "bg-black/40 border-white/10 text-rose-300"
                }`}
              >
                {this.state.error.message || String(this.state.error)}
              </pre>
            )}
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                data-testid="error-boundary-copy-btn"
                onClick={this.handleCopyError}
                className={`inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl border font-medium text-xs transition-all cursor-pointer ${
                  isLight
                    ? "bg-slate-100 hover:bg-slate-200/80 border-slate-300 text-slate-700"
                    : "bg-white/10 hover:bg-white/15 border-white/15 text-slate-100"
                }`}
              >
                {this.state.copied ? (
                  <>
                    <Check className="w-4 h-4 text-emerald-500" />
                    <span>已复制错误详情</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-4 h-4" />
                    <span>复制错误详情</span>
                  </>
                )}
              </button>
              <button
                type="button"
                data-testid="error-boundary-reload-btn"
                onClick={this.handleReload}
                className="inline-flex items-center space-x-2 px-4 py-2 rounded-xl bg-gradient-to-r from-teal-500 to-emerald-600 hover:from-teal-400 hover:to-emerald-500 text-white font-medium text-xs shadow-lg shadow-emerald-900/30 transition-all cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>刷新重载界面</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
