import React, { useMemo, useState } from 'react';
import {
  Globe,
  ShieldCheck,
  RefreshCw,
  Server,
  CheckCircle2,
  AlertCircle,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { useSettingsStore } from '../../../stores/useSettingsStore';
import { useAppTheme } from '../../../hooks/useAppTheme';
import { GlassSelect, type GlassSelectOption } from '../../Common/GlassSelect';
import type { ProxyMode, RetryPreset } from '../../../services/types';

export const PROXY_MODE_OPTIONS: GlassSelectOption[] = [
  {
    value: 'system',
    label: '跟随系统',
    sub: '自动读取系统代理并探测端口存活，幽灵代理自动降级',
  },
  {
    value: 'direct',
    label: '不使用代理',
    sub: '强制全局直连，忽略系统注册表与环境变量代理',
  },
  {
    value: 'manual',
    label: '手动代理',
    sub: '指定自定义 HTTP / HTTPS / SOCKS5 代理服务器',
  },
];

export const RETRY_PRESET_OPTIONS: GlassSelectOption[] = [
  {
    value: 'balanced',
    label: '标准均衡 (推荐)',
    sub: '最多重试 2 次 · 500ms 指数退避重连',
  },
  {
    value: 'fast',
    label: '快速重试',
    sub: '最多重试 1 次 · 300ms 低延迟极速重连',
  },
  {
    value: 'resilient',
    label: '强力抗抖动',
    sub: '最多重试 3 次 · 800ms 指数退避 + 超时放宽 1.5x',
  },
  {
    value: 'none',
    label: '不重试',
    sub: '0 次重试 · 遇错立即切换下一层级或返回',
  },
];

export const QUICK_PROXY_PRESETS = [
  { label: 'Clash (7890)', url: 'http://127.0.0.1:7890' },
  { label: 'Clash Verge (7897)', url: 'http://127.0.0.1:7897' },
  { label: 'v2rayN (10809)', url: 'http://127.0.0.1:10809' },
  { label: 'NekoBox (2080)', url: 'socks5://127.0.0.1:2080' },
  { label: 'SOCKS5 (1080)', url: 'socks5://127.0.0.1:1080' },
];

export const DOMESTIC_BYPASS_DOMAINS: { group: string; domains: string[] }[] = [
  {
    group: '国内翻译引擎',
    domains: [
      '.baidu.com',
      'fanyi-api.baidu.com',
      '.youdao.com',
      'openapi.youdao.com',
      '.qq.com',
      'tmt.tencentcloudapi.com',
      '.caiyunai.com',
      'cn.bing.com',
    ],
  },
  {
    group: '国内大模型 API',
    domains: [
      'api.deepseek.com',
      'api.siliconflow.cn',
      'open.bigmodel.cn',
      'dashscope.aliyuncs.com',
      'api.moonshot.cn',
      'ark.cn-beijing.volces.com',
      '.xfyun.cn',
      '.minimaxi.com',
    ],
  },
  {
    group: '本地回环与同步',
    domains: ['localhost', '127.0.0.1', '192.168.0.0/16', 'dav.jiangguoyun.com', '.cn'],
  },
];

export interface ProxyUrlValidation {
  valid: boolean;
  level: 'empty' | 'valid' | 'invalid';
  protocol?: string;
  host?: string;
  port?: number;
  message: string;
}

const PROXY_URL_REGEX =
  /^(https?|socks5):\/\/(?:[^/\s@]+@)?(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+):(\d{1,5})(?:\/.*)?$/i;

/** 实时校验手动代理 URL（支持 http:// / https:// / socks5:// + host:port） */
export function validateProxyUrl(raw: string): ProxyUrlValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      level: 'empty',
      message: '未填写代理地址，请选择快捷预设或输入地址',
    };
  }
  const match = trimmed.match(PROXY_URL_REGEX);
  if (!match) {
    return {
      valid: false,
      level: 'invalid',
      message: '格式无效 · 需为 http://、https:// 或 socks5:// + host:port',
    };
  }
  const protocol = match[1].toLowerCase();
  const host = match[2];
  const port = Number(match[3]);
  if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return {
      valid: false,
      level: 'invalid',
      message: '主机名格式无效，请检查 IP 或域名',
    };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      valid: false,
      level: 'invalid',
      message: '端口号必须在 1 - 65535 之间',
    };
  }
  return {
    valid: true,
    level: 'valid',
    protocol,
    host,
    port,
    message: `格式合法 · ${protocol.toUpperCase()} ${host}:${port}`,
  };
}

export const NetworkSettingsCard: React.FC = () => {
  const { isLight } = useAppTheme();
  const {
    settings,
    setProxyMode,
    setProxyUrl,
    setProxyBypassDomestic,
    setRetryPreset,
  } = useSettingsStore();

  const [showBypassDomains, setShowBypassDomains] = useState(false);

  const effectiveProxyMode: ProxyMode =
    settings.proxyMode === 'direct' || settings.proxyMode === 'manual' || settings.proxyMode === 'system'
      ? settings.proxyMode
      : settings.proxyEnabled
      ? 'manual'
      : 'system';

  const effectiveRetryPreset: RetryPreset = settings.retryPreset || 'balanced';
  const bypassDomestic = settings.proxyBypassDomestic ?? true;
  const proxyValidation = useMemo(
    () => validateProxyUrl(settings.proxyUrl ?? ''),
    [settings.proxyUrl]
  );

  return (
    <div
      className="settings-glass-card p-4 sm:p-5 space-y-4 text-[var(--g-text-1)]"
      data-testid="network-settings-card"
    >
      {/* 顶部标题：网络 */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-text)]">
            <Globe className="h-3.5 w-3.5" />
          </div>
          <span className="text-sm font-bold text-[var(--g-text-1)]">
            网络
          </span>
          <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]">
            代理分流与抗抖动
          </span>
        </div>
        <span className="text-[11px] text-[var(--g-text-2)]">
          统一管控在线翻译、大模型 API、词典源与更新通道
        </span>
      </div>

      {/* 一、代理设置 */}
      <div className="space-y-2">
        <div className="text-xs font-bold text-[var(--g-text-2)]">
          代理设置
        </div>

        <div
          className="rounded-xl border p-3.5 space-y-3"
          style={{
            background: 'var(--g-surface-2)',
            borderColor: 'var(--g-border)',
          }}
        >
          {/* 代理模式下拉 */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[var(--g-text-1)]">
                代理模式
              </div>
              <div className="text-[11px] mt-0.5 text-[var(--g-text-2)]">
                {effectiveProxyMode === 'system' &&
                  '自动跟随 Windows 系统代理；若代理软件已退出则自动切换直连'}
                {effectiveProxyMode === 'direct' &&
                  '强制全局直连，不经过任何系统代理或环境变量代理（挂梯子导致翻译异常时推荐）'}
                {effectiveProxyMode === 'manual' &&
                  '使用下方指定的 HTTP / SOCKS5 代理服务器转发境外请求'}
              </div>
            </div>

            <div className="shrink-0" data-testid="proxy-mode-select">
              <GlassSelect
                title="代理模式"
                value={effectiveProxyMode}
                options={PROXY_MODE_OPTIONS}
                onChange={(val) => setProxyMode(val as ProxyMode)}
                align="right"
                size="md"
              />
            </div>
          </div>

          {/* 手动代理地址输入框与快捷端口 */}
          {effectiveProxyMode === 'manual' && (
            <div
              className="pt-2.5 border-t space-y-2"
              style={{ borderColor: 'var(--g-border)' }}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[11px] font-medium flex items-center gap-1 text-[var(--g-text-2)]">
                  <Server className="h-3 w-3 text-[var(--accent-text)]" />
                  代理服务器地址
                </span>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {QUICK_PROXY_PRESETS.map((preset) => {
                    const active = (settings.proxyUrl || '') === preset.url;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setProxyUrl(preset.url)}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-mono border transition cursor-pointer ${
                          active
                            ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent-text)] font-bold'
                            : 'bg-[var(--g-surface-1)] border-[var(--g-border)] text-[var(--g-text-2)] hover:bg-[var(--g-surface-3)] hover:text-[var(--g-text-1)]'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <input
                type="text"
                value={settings.proxyUrl ?? ''}
                onChange={(e) => setProxyUrl(e.target.value)}
                placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
                spellCheck={false}
                data-testid="proxy-url-input"
                className="w-full rounded-lg border px-3 py-1.5 text-xs font-mono outline-none transition bg-[var(--g-surface-1)] border-[var(--g-border)] text-[var(--g-text-1)] focus:border-[var(--accent)]"
              />

              {/* 实时代理地址语法校验徽章 */}
              <div className="flex items-center justify-between gap-2">
                <span
                  data-testid="proxy-url-status-badge"
                  data-valid={proxyValidation.level === 'valid' ? 'true' : proxyValidation.level === 'empty' ? 'empty' : 'false'}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition ${
                    proxyValidation.level === 'valid'
                      ? isLight
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                        : 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                      : proxyValidation.level === 'invalid'
                      ? isLight
                        ? 'bg-rose-50 border-rose-200 text-rose-700'
                        : 'bg-rose-500/15 border-rose-400/30 text-rose-300'
                      : 'bg-[var(--g-surface-1)] border-[var(--g-border)] text-[var(--g-text-3)]'
                  }`}
                >
                  {proxyValidation.level === 'valid' ? (
                    <CheckCircle2 className="h-3 w-3 shrink-0" />
                  ) : (
                    <AlertCircle className="h-3 w-3 shrink-0" />
                  )}
                  <span>{proxyValidation.message}</span>
                </span>
              </div>
            </div>
          )}

          {/* 国内服务直连绕过代理开关 + 白名单域名预览 */}
          {effectiveProxyMode !== 'direct' && (
            <div
              className="pt-2.5 border-t space-y-2.5"
              style={{ borderColor: 'var(--g-border)' }}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                    <span className="text-xs font-semibold text-[var(--g-text-1)]">
                      国内服务直连绕过代理 (智能分流)
                    </span>
                    <button
                      type="button"
                      data-testid="bypass-domains-preview-btn"
                      aria-expanded={showBypassDomains}
                      onClick={() => setShowBypassDomains((prev) => !prev)}
                      className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10px] font-medium border transition cursor-pointer bg-[var(--g-surface-1)] border-[var(--g-border)] text-[var(--accent-text)] hover:bg-[var(--accent-soft)] hover:border-[var(--accent-border)]"
                    >
                      <span>查看国内直连白名单域名</span>
                      {showBypassDomains ? (
                        <ChevronUp className="h-2.5 w-2.5" />
                      ) : (
                        <ChevronDown className="h-2.5 w-2.5" />
                      )}
                    </button>
                  </div>
                  <div className="text-[11px] mt-0.5 text-[var(--g-text-2)]">
                    百度、有道、腾讯、彩云、DeepSeek、硅基流动、千问、智谱等国内节点强制直连，避免绕行境外代理导致超时
                  </div>
                </div>

                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={bypassDomestic}
                    onChange={(e) => setProxyBypassDomestic(e.target.checked)}
                    className="sr-only peer"
                    data-testid="proxy-bypass-domestic-toggle"
                  />
                  <div className="w-9 h-5 bg-zinc-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-emerald-600"></div>
                </label>
              </div>

              {showBypassDomains && (
                <div
                  data-testid="bypass-domains-preview-list"
                  className="rounded-lg border p-2.5 space-y-2 bg-[var(--g-surface-1)] border-[var(--g-border)]"
                >
                  {DOMESTIC_BYPASS_DOMAINS.map((section) => (
                    <div key={section.group} className="space-y-1">
                      <div className="text-[10px] font-semibold text-[var(--g-text-3)]">
                        {section.group}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {section.domains.map((domain) => (
                          <span
                            key={domain}
                            className="px-1.5 py-0.5 rounded-md text-[10px] font-mono border bg-[var(--g-surface-2)] border-[var(--g-border)] text-[var(--g-text-2)]"
                          >
                            {domain}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 二、重试策略 */}
      <div className="space-y-2">
        <div className="text-xs font-bold text-[var(--g-text-2)]">
          重试策略
        </div>

        <div
          className="rounded-xl border p-3.5 flex items-center justify-between gap-3"
          style={{
            background: 'var(--g-surface-2)',
            borderColor: 'var(--g-border)',
          }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <RefreshCw className="h-3.5 w-3.5 text-[var(--accent-text)] shrink-0" />
              <span className="text-xs font-semibold text-[var(--g-text-1)]">
                重试预设
              </span>
            </div>
            <div className="text-[11px] mt-0.5 text-[var(--g-text-2)]">
              {effectiveRetryPreset === 'balanced' &&
                '遇到网络瞬断、连接重置或 429/502/503 时自动重试最多 2 次（500ms → 1000ms 指数退避）'}
              {effectiveRetryPreset === 'fast' &&
                '低延迟优先：遇到瞬时丢包仅快速重试 1 次（300ms），适合高频截图与取词'}
              {effectiveRetryPreset === 'resilient' &&
                '弱网/跨境代理增强：最多重试 3 次（800ms 指数退避）并将连接与读取超时放宽 1.5 倍'}
              {effectiveRetryPreset === 'none' &&
                '不进行单通道重试：一旦报错或超时立即失败并切换至下一备选翻译层级'}
            </div>
          </div>

          <div className="shrink-0" data-testid="retry-preset-select">
            <GlassSelect
              title="重试预设"
              value={effectiveRetryPreset}
              options={RETRY_PRESET_OPTIONS}
              onChange={(val) => setRetryPreset(val as RetryPreset)}
              align="right"
              size="md"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
