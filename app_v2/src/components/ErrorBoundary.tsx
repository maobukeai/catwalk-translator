import React, { Component, ErrorInfo, ReactNode } from "react";
import { AlertTriangle, Check, Copy, RefreshCw, ShieldAlert } from "lucide-react";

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
          className={`fixed inset-0 z-[9999] flex items-center justify-center backdrop-blur-xl p-6 selection:bg-[var(--accent)] selection:text-white ${
            isLight
              ? "bg-slate-100/85 text-slate-900"
              : "bg-slate-950/82 text-slate-100"
          }`}
        >
          <div
            className={`lg-surface vision-modal-shell max-w-md w-full rounded-[26px] border p-6 shadow-2xl space-y-4 ${
              isLight
                ? "bg-white/90 border-[var(--accent-border)] shadow-slate-900/12"
                : "bg-slate-900/88 border-[var(--accent-border)] shadow-black/55"
            }`}
          >
            <div className="flex items-start gap-3.5">
              <div
                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border shadow-inner ${
                  isLight
                    ? "bg-rose-50 border-rose-200 text-rose-600"
                    : "bg-rose-500/15 border-rose-400/30 text-rose-400"
                }`}
              >
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="min-w-0 space-y-1">
                <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]">
                  <ShieldAlert className="w-3 h-3" />
                  异常隔离保护已生效
                </div>
                <h2 className="text-base font-bold leading-snug text-[var(--g-text-1)]">
                  界面渲染遇到异常
                </h2>
              </div>
            </div>

            <p className="text-xs leading-relaxed text-[var(--g-text-2)]">
              猫步翻译已自动拦截此异常，防止窗口白屏。您可以复制错误详情反馈问题，或点击下方按钮刷新重载界面：
            </p>

            {this.state.error && (
              <pre
                className={`text-[11px] font-mono p-3 rounded-xl border max-h-36 overflow-auto whitespace-pre-wrap break-all select-text ${
                  isLight
                    ? "bg-rose-50/75 border-rose-200/90 text-rose-800"
                    : "bg-black/40 border-white/10 text-rose-300"
                }`}
              >
                {this.state.error.message || String(this.state.error)}
              </pre>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                data-testid="error-boundary-copy-btn"
                onClick={this.handleCopyError}
                className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-full border font-semibold text-xs transition-all cursor-pointer active:scale-97 bg-[var(--g-surface-2)] hover:bg-[var(--g-surface-3)] border-[var(--g-border)] text-[var(--g-text-1)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
              >
                {this.state.copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-500" />
                    <span>已复制错误详情</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                    <span>复制错误详情</span>
                  </>
                )}
              </button>
              <button
                type="button"
                data-testid="error-boundary-reload-btn"
                onClick={this.handleReload}
                className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-full bg-[var(--accent)] hover:brightness-110 text-white font-semibold text-xs border border-[var(--accent-border)] transition-all cursor-pointer active:scale-97 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-border)]"
                style={{ boxShadow: "0 8px 20px -8px var(--accent)" }}
              >
                <RefreshCw className="w-3.5 h-3.5" />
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
