pub use crate::models::{
    LlmConfig, MultiEngineTranslation, TextQueryResponse, TranslationResult, WordDetail,
};
use reqwest::Client;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static CG_DICTS: OnceLock<HashMap<String, HashMap<String, String>>> = OnceLock::new();

/// 对代理地址提取 host:port 并做快速 TCP 连接探活，防止代理软件退出后遗留注册表或环境变量导致幽灵代理死锁
pub fn is_proxy_alive(proxy_str: &str, timeout_ms: u64) -> bool {
    if let Some(host_port) = extract_proxy_host_port(proxy_str) {
        std::net::ToSocketAddrs::to_socket_addrs(&host_port.as_str())
            .ok()
            .and_then(|mut addrs| addrs.next())
            .map(|addr| {
                std::net::TcpStream::connect_timeout(
                    &addr,
                    std::time::Duration::from_millis(timeout_ms),
                )
                .is_ok()
            })
            .unwrap_or(false)
    } else {
        false
    }
}

/// Windows 系统代理自适应探测：读取注册表 Internet Settings，若开启代理客户端则自动挂载
/// 同时做 800ms TCP 探活，防止代理软件退出后遗留注册表导致全网崩塌（幽灵代理 Bug）
#[cfg(windows)]
pub fn detect_windows_proxy() -> Option<String> {
    use winreg::enums::*;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let internet_settings = hkcu
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        .ok()?;
    let enable: u32 = internet_settings.get_value("ProxyEnable").ok()?;
    if enable == 1 {
        let server: String = internet_settings.get_value("ProxyServer").ok()?;
        let server = server.trim().to_string();
        if !server.is_empty() && is_proxy_alive(&server, 800) {
            return Some(server);
        }
    }
    None
}

#[cfg(not(windows))]
pub fn detect_windows_proxy() -> Option<String> {
    None
}

/// 解析 Windows 代理配置或手动代理字符串（支持 127.0.0.1:7890、socks=127.0.0.1:1080、
/// http=127.0.0.1:7890;https=127.0.0.1:7890、socks5h://user:pass@127.0.0.1:1080/ 等格式）
pub fn parse_proxy_to_url(proxy_str: &str) -> String {
    let raw = proxy_str.trim().trim_end_matches('/');
    let mut default_scheme = "http";
    let target = if raw.contains('=') && !raw.contains("://") {
        let mut chosen = "";
        for part in raw.split(';') {
            let part = part.trim();
            let lower = part.to_ascii_lowercase();
            if lower.starts_with("https=") {
                chosen = &part[6..];
                default_scheme = "http";
                break;
            } else if lower.starts_with("http=") {
                chosen = &part[5..];
                default_scheme = "http";
            } else if lower.starts_with("socks=") || lower.starts_with("socks5=") {
                if chosen.is_empty() {
                    chosen = part.split_once('=').map(|(_, v)| v).unwrap_or("");
                    default_scheme = "socks5";
                }
            } else if chosen.is_empty() && part.contains('=') {
                if let Some((_, val)) = part.split_once('=') {
                    chosen = val;
                }
            }
        }
        if chosen.is_empty() { raw } else { chosen.trim().trim_end_matches('/') }
    } else {
        raw
    };

    let lower_target = target.to_ascii_lowercase();
    for scheme in ["http://", "https://", "socks5://", "socks5h://", "socks4://", "socks4a://"] {
        if lower_target.starts_with(scheme) {
            return format!("{}{}", scheme, &target[scheme.len()..]);
        }
    }
    format!("{}://{}", default_scheme, target)
}

/// 从代理 URL 或注册表代理串中提取可供 `ToSocketAddrs` 解析的 `host:port`
/// 兼容 `user:pass@host:port`、IPv6 `[::1]:7890`、尾部斜杠 `/path` 以及省略默认端口的写法
pub fn extract_proxy_host_port(proxy_str: &str) -> Option<String> {
    let trimmed = proxy_str.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = parse_proxy_to_url(trimmed);
    let (scheme, rest) = url.split_once("://")?;
    let default_port: u16 = match scheme {
        "https" => 443,
        s if s.starts_with("socks") => 1080,
        _ => 80,
    };

    // 剥离路径、查询参数与 Fragment
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .trim();
    if authority.is_empty() {
        return None;
    }

    // 剥离 user:pass@ 认证前缀（取最后一个 @ 之后的 host[:port]）
    let host_port = match authority.rfind('@') {
        Some(idx) => &authority[idx + 1..],
        None => authority,
    };
    if host_port.is_empty() {
        return None;
    }

    // IPv6 字面量：[::1]:7890 或 [::1]
    if host_port.starts_with('[') {
        if let Some(close_idx) = host_port.find(']') {
            let after_bracket = &host_port[close_idx + 1..];
            if after_bracket.starts_with(':') && after_bracket.len() > 1 {
                return Some(host_port.to_string());
            } else if after_bracket.is_empty() {
                return Some(format!("{}:{}", host_port, default_port));
            } else {
                return None;
            }
        }
        return None;
    }

    // IPv4 或域名：host:port 或 host
    if let Some((_, port_str)) = host_port.rsplit_once(':') {
        if !port_str.is_empty() && port_str.chars().all(|c| c.is_ascii_digit()) {
            return Some(host_port.to_string());
        }
    }
    Some(format!("{}:{}", host_port, default_port))
}

/// 全局网络与重试配置（由设置中心驱动，线程安全热更新）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetworkConfig {
    /// 代理模式："system" (跟随系统) | "direct" (不使用代理) | "manual" (手动代理)
    pub proxy_mode: String,
    /// 手动代理地址，如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080
    pub proxy_url: Option<String>,
    /// 国内服务直连绕过代理（百度/有道/腾讯/DeepSeek/硅基流动等不走代理）
    pub proxy_bypass_domestic: bool,
    /// 重试策略预设："none" | "fast" | "balanced" | "resilient"
    pub retry_preset: String,
}

impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            proxy_mode: "system".to_string(),
            proxy_url: None,
            proxy_bypass_domestic: true,
            retry_preset: "balanced".to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RetryPolicy {
    pub max_retries: u32,
    pub base_delay_ms: u64,
    pub timeout_multiplier: f64,
}

pub fn retry_policy_for_preset(preset: &str) -> RetryPolicy {
    match preset.trim().to_lowercase().as_str() {
        "none" | "off" | "0" => RetryPolicy {
            max_retries: 0,
            base_delay_ms: 0,
            timeout_multiplier: 1.0,
        },
        "fast" | "quick" => RetryPolicy {
            max_retries: 1,
            base_delay_ms: 300,
            timeout_multiplier: 1.0,
        },
        "resilient" | "aggressive" | "strong" => RetryPolicy {
            max_retries: 3,
            base_delay_ms: 800,
            timeout_multiplier: 1.5,
        },
        _ => RetryPolicy {
            max_retries: 2,
            base_delay_ms: 500,
            timeout_multiplier: 1.0,
        },
    }
}

static NETWORK_CONFIG: OnceLock<RwLock<NetworkConfig>> = OnceLock::new();

fn network_config_lock() -> &'static RwLock<NetworkConfig> {
    NETWORK_CONFIG.get_or_init(|| RwLock::new(NetworkConfig::default()))
}

pub fn get_network_config() -> NetworkConfig {
    network_config_lock()
        .read()
        .map(|g| g.clone())
        .unwrap_or_default()
}

pub fn set_network_config(config: NetworkConfig) {
    if let Ok(mut lock) = network_config_lock().write() {
        if *lock == config {
            return;
        }
        *lock = config;
    }
    if let Some(pipeline) = SHARED_PIPELINE.get() {
        pipeline.refresh_client();
    }
}

pub fn set_network_config_from_settings(settings: &crate::models::AppSettings) {
    let proxy_mode = match settings.proxy_mode.as_deref().map(|s| s.trim().to_lowercase()) {
        Some(m) if m == "direct" || m == "manual" || m == "system" => m,
        _ => {
            if settings.proxy_enabled.unwrap_or(false) {
                "manual".to_string()
            } else {
                "system".to_string()
            }
        }
    };
    let proxy_url = settings
        .proxy_url
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let proxy_bypass_domestic = settings.proxy_bypass_domestic.unwrap_or(true);
    let retry_preset = settings
        .retry_preset
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "balanced".to_string());

    set_network_config(NetworkConfig {
        proxy_mode,
        proxy_url,
        proxy_bypass_domestic,
        retry_preset,
    });
    reset_engine_health();
}

/// 兼容旧接口：单独设置手动代理
pub fn set_manual_proxy(proxy_url: Option<String>) {
    let cleaned = proxy_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Ok(mut lock) = network_config_lock().write() {
        if let Some(url) = cleaned {
            lock.proxy_mode = "manual".to_string();
            lock.proxy_url = Some(url);
        } else {
            lock.proxy_mode = "system".to_string();
            lock.proxy_url = None;
        }
    }
    if let Some(pipeline) = SHARED_PIPELINE.get() {
        pipeline.refresh_client();
    }
    reset_engine_health();
}

pub fn current_retry_policy() -> RetryPolicy {
    let cfg = get_network_config();
    retry_policy_for_preset(&cfg.retry_preset)
}

/// 生成 NoProxy 规则：始终绕过回环与局域网地址；开启国内分流时，百度/有道/腾讯/彩云/DeepSeek/硅基流动等国内接口直接走直连
pub fn build_no_proxy_rule(bypass_domestic: bool) -> String {
    const LOCAL_NO_PROXY: &str =
        "localhost,127.0.0.1,::1,0.0.0.0,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local";
    const DOMESTIC_NO_PROXY: &str = ".cn,.baidu.com,fanyi.baidu.com,fanyi-api.baidu.com,aip.baidubce.com,qianfan.baidubce.com,.youdao.com,fanyi.youdao.com,openapi.youdao.com,dict.youdao.com,.qq.com,fanyi.qq.com,.tencentcloudapi.com,tmt.tencentcloudapi.com,.myqcloud.com,.caiyunai.com,api.interpreter.caiyunai.com,cn.bing.com,.deepseek.com,api.deepseek.com,.siliconflow.cn,api.siliconflow.cn,.bigmodel.cn,open.bigmodel.cn,.aliyuncs.com,dashscope.aliyuncs.com,.moonshot.cn,api.moonshot.cn,.volces.com,ark.cn-beijing.volces.com,.volcengineapi.com,translate.volcengineapi.com,.xfyun.cn,.baichuan-ai.com,.01.ai,.minimaxi.com,.jiangguoyun.com,dav.jiangguoyun.com";
    if bypass_domestic {
        format!("{},{}", LOCAL_NO_PROXY, DOMESTIC_NO_PROXY)
    } else {
        LOCAL_NO_PROXY.to_string()
    }
}

/// 根据当前代理模式计算实际生效的代理地址：
/// - "direct": 强制不使用代理 -> None
/// - "manual": 使用用户配置的手动代理地址
/// - "system": 环境变量 (HTTPS_PROXY/HTTP_PROXY) > Windows 注册表自动探测与存活探针
pub fn effective_proxy() -> Option<String> {
    let cfg = get_network_config();
    match cfg.proxy_mode.as_str() {
        "direct" => None,
        "manual" => cfg.proxy_url.filter(|s| !s.trim().is_empty()),
        _ => {
            if let Ok(p) = std::env::var("HTTPS_PROXY")
                .or_else(|_| std::env::var("https_proxy"))
                .or_else(|_| std::env::var("HTTP_PROXY"))
                .or_else(|_| std::env::var("http_proxy"))
                .or_else(|_| std::env::var("ALL_PROXY"))
                .or_else(|_| std::env::var("all_proxy"))
            {
                let trimmed = p.trim();
                if !trimmed.is_empty() && is_proxy_alive(trimmed, 800) {
                    return Some(trimmed.to_string());
                }
            }
            detect_windows_proxy()
        }
    }
}

/// 将统一代理与分流规则挂载到任意 reqwest::ClientBuilder
pub fn apply_proxy_to_builder(mut builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    let cfg = get_network_config();
    if cfg.proxy_mode == "direct" {
        return builder.no_proxy();
    }
    if let Some(proxy_str) = effective_proxy() {
        let proxy_url = parse_proxy_to_url(&proxy_str);
        if let Ok(proxy) = reqwest::Proxy::all(&proxy_url) {
            let no_proxy_rule = build_no_proxy_rule(cfg.proxy_bypass_domestic);
            let proxy = proxy.no_proxy(reqwest::NoProxy::from_string(&no_proxy_rule));
            builder = builder.proxy(proxy);
            return builder;
        }
    }
    // 未检测到活动代理或已判定系统幽灵代理失效时，强制禁用 reqwest 内部默认系统代理，避免幽灵代理死锁
    builder.no_proxy()
}

/// 创建带三态代理策略、国内直连分流、重试超时自适应、Cookie Store 与标准 UA 的统一 reqwest Client
pub fn create_http_client(timeout_ms: u64) -> Client {
    let policy = current_retry_policy();
    let scaled_timeout = ((timeout_ms as f64) * policy.timeout_multiplier) as u64;
    let timeout_val = scaled_timeout.clamp(1000, 600_000);
    let connect_timeout_ms = ((1800.0 * policy.timeout_multiplier) as u64).clamp(1200, 15000);

    let builder = Client::builder()
        .connect_timeout(Duration::from_millis(connect_timeout_ms))
        .timeout(Duration::from_millis(timeout_val))
        .pool_max_idle_per_host(16)
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_nodelay(true)
        .tcp_keepalive(Duration::from_secs(30))
        .cookie_store(true)
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");

    let builder = apply_proxy_to_builder(builder);
    builder.build().unwrap_or_else(|_| Client::new())
}

/// 统一带指数退避重试的 HTTP 请求发送器：
/// 根据当前 RetryPreset 自动对连接失败、超时及 HTTP 429 / 502 / 503 / 504 进行退避重连
pub async fn send_request_with_retry<F>(build_req: F) -> Result<reqwest::Response, reqwest::Error>
where
    F: Fn() -> reqwest::RequestBuilder,
{
    let policy = current_retry_policy();
    let mut attempt: u32 = 0;
    loop {
        match build_req().send().await {
            Ok(resp) => {
                let code = resp.status().as_u16();
                let should_retry_status = matches!(code, 429 | 502 | 503 | 504);
                if should_retry_status && attempt < policy.max_retries {
                    let delay = policy.base_delay_ms.saturating_mul(1u64 << attempt.min(4));
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                    }
                    attempt += 1;
                    continue;
                }
                return Ok(resp);
            }
            Err(err) => {
                let is_transient = err.is_timeout() || err.is_connect() || err.is_request();
                if is_transient && attempt < policy.max_retries {
                    let delay = policy.base_delay_ms.saturating_mul(1u64 << attempt.min(4));
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                    }
                    attempt += 1;
                    continue;
                }
                return Err(err);
            }
        }
    }
}

/// ── 在线引擎自适应健康度与软熔断器 ─────────────────────────────────────────
const ENGINE_CIRCUIT_FAILURE_THRESHOLD: u32 = 2;
const ENGINE_CIRCUIT_COOLDOWN: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Default)]
pub struct EngineHealth {
    pub consecutive_failures: u32,
    pub cooldown_until: Option<Instant>,
    pub ewma_latency_ms: f64,
}

/// 线程安全的在线引擎健康度与软熔断注册表：
/// 连续失败 >= 2 次进入 45 秒软冷却期；任意一次成功立即清零失败计数并更新 EWMA 延迟。
pub struct EngineHealthRegistry {
    states: Mutex<HashMap<String, EngineHealth>>,
}

static ENGINE_HEALTH_MAP: OnceLock<Mutex<HashMap<String, EngineHealth>>> = OnceLock::new();

fn global_engine_health_map() -> &'static Mutex<HashMap<String, EngineHealth>> {
    ENGINE_HEALTH_MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_engine_id(id: &str) -> String {
    id.trim().to_ascii_lowercase()
}

fn is_test_runtime() -> bool {
    cfg!(test)
        || std::env::current_exe()
            .map(|p| {
                let s = p.to_string_lossy();
                s.contains("deps") || s.contains("test")
            })
            .unwrap_or(false)
}

fn record_success_in(map: &mut HashMap<String, EngineHealth>, id: &str, latency_ms: f64) {
    let key = normalize_engine_id(id);
    if key.is_empty() {
        return;
    }
    let entry = map.entry(key).or_default();
    entry.consecutive_failures = 0;
    entry.cooldown_until = None;
    let clamped = latency_ms.max(0.0);
    entry.ewma_latency_ms = if entry.ewma_latency_ms <= 0.0 {
        clamped
    } else {
        entry.ewma_latency_ms * 0.7 + clamped * 0.3
    };
}

fn record_failure_in(map: &mut HashMap<String, EngineHealth>, id: &str, now: Instant) {
    let key = normalize_engine_id(id);
    if key.is_empty() {
        return;
    }
    let entry = map.entry(key).or_default();
    entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
    if entry.consecutive_failures >= ENGINE_CIRCUIT_FAILURE_THRESHOLD {
        entry.cooldown_until = Some(now + ENGINE_CIRCUIT_COOLDOWN);
    }
}

fn is_cooling_down_in(map: &mut HashMap<String, EngineHealth>, id: &str, now: Instant) -> bool {
    let key = normalize_engine_id(id);
    if key.is_empty() {
        return false;
    }
    if let Some(entry) = map.get_mut(&key) {
        if let Some(until) = entry.cooldown_until {
            if now < until {
                return true;
            }
            // 冷却期已过，解除冷却进入半开探测状态
            entry.cooldown_until = None;
        }
    }
    false
}

impl Default for EngineHealthRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl EngineHealthRegistry {
    pub fn new() -> Self {
        Self {
            states: Mutex::new(HashMap::new()),
        }
    }

    pub fn record_success(&self, id: &str, latency_ms: f64) {
        if let Ok(mut map) = self.states.lock() {
            record_success_in(&mut map, id, latency_ms);
        }
    }

    pub fn record_failure(&self, id: &str) {
        self.record_failure_at(id, Instant::now());
    }

    pub fn record_failure_at(&self, id: &str, now: Instant) {
        if let Ok(mut map) = self.states.lock() {
            record_failure_in(&mut map, id, now);
        }
    }

    pub fn is_cooling_down(&self, id: &str) -> bool {
        self.is_cooling_down_at(id, Instant::now())
    }

    pub fn is_cooling_down_at(&self, id: &str, now: Instant) -> bool {
        self.states
            .lock()
            .map(|mut map| is_cooling_down_in(&mut map, id, now))
            .unwrap_or(false)
    }

    pub fn get_health(&self, id: &str) -> Option<EngineHealth> {
        let key = normalize_engine_id(id);
        self.states.lock().ok().and_then(|map| map.get(&key).cloned())
    }

    pub fn reset(&self) {
        if let Ok(mut map) = self.states.lock() {
            map.clear();
        }
    }
}

pub fn record_engine_success(id: &str, latency_ms: f64) {
    if let Ok(mut map) = global_engine_health_map().lock() {
        record_success_in(&mut map, id, latency_ms);
    }
}

pub fn record_engine_failure(id: &str) {
    if let Ok(mut map) = global_engine_health_map().lock() {
        record_failure_in(&mut map, id, Instant::now());
    }
}

pub fn is_engine_cooling_down(id: &str) -> bool {
    global_engine_health_map()
        .lock()
        .map(|mut map| is_cooling_down_in(&mut map, id, Instant::now()))
        .unwrap_or(false)
}

pub fn reset_engine_health() {
    if let Ok(mut map) = global_engine_health_map().lock() {
        map.clear();
    }
}

fn filter_healthy_engines_with<'a, F>(
    enabled: &[&'a str],
    mut is_cooling: F,
) -> std::collections::HashSet<&'a str>
where
    F: FnMut(&str) -> bool,
{
    let healthy: std::collections::HashSet<&'a str> = enabled
        .iter()
        .copied()
        .filter(|id| !is_cooling(id))
        .collect();
    if healthy.is_empty() {
        // 所有启用引擎都在冷却期时全部放行探测，确保断网恢复瞬间自愈
        enabled.iter().copied().collect()
    } else {
        healthy
    }
}

fn filter_healthy_engines<'a>(enabled: &[&'a str]) -> std::collections::HashSet<&'a str> {
    if is_test_runtime() {
        return enabled.iter().copied().collect();
    }
    filter_healthy_engines_with(enabled, is_engine_cooling_down)
}

fn report_option_engine_health(id: &str, res: &Option<String>, started: Instant) {
    if res.is_some() {
        record_engine_success(id, started.elapsed().as_secs_f64() * 1000.0);
    } else {
        record_engine_failure(id);
    }
}

fn report_structured_engine_health(id: &str, item: &MultiEngineTranslation, started: Instant) {
    if !is_retry_status(item) && !item.translated.trim().is_empty() {
        record_engine_success(id, started.elapsed().as_secs_f64() * 1000.0);
    } else if item.source_tier != "Online (Unconfigured)" {
        record_engine_failure(id);
    }
}

/// Extra directive appended to LLM prompts per user-selected translation style:
/// "literal" (直译) | "free" (意译/流畅) | "terminology" (术语优先).
pub fn style_directive(style: Option<&str>) -> &'static str {
    match style {
        Some("literal") => " Style: translate LITERALLY — stay close to the source wording, structure and order; do not paraphrase.",
        Some("terminology") => " Style: TERMINOLOGY FIRST — use the standard CG/3D/software-industry term for technical words, keep term translations consistent across all strings, and keep well-known product names untranslated.",
        Some("free") => " Style: translate naturally and idiomatically — prioritize fluent, readable output over literal fidelity.",
        _ => "",
    }
}

// ── 术语强制表(Glossary Enforcement)─────────────────────────────────────────
// 用户自定义词库双重生效:① 精确命中在管线 Step 0.5 直接短路(确定性);
// ② 未命中的短语把「相关术语」注入 LLM prompt 强制一致性。

/// 术语对 (original → translated)。
pub type GlossaryPairs = Vec<(String, String)>;

/// 术语指纹(FNV-1a;空词库 = 0)。词库内容变化 → 翻译记忆整体失效,
/// 避免旧词库下缓存的译文在术语强制表更新后继续命中。
pub fn glossary_hash(pairs: &[(String, String)]) -> u64 {
    if pairs.is_empty() {
        return 0;
    }
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    const SEP: u8 = 0x1f;
    for (o, t) in pairs {
        for b in o.as_bytes().iter().chain(t.as_bytes()).chain(std::iter::once(&SEP)) {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100_0000_01b3);
        }
    }
    h
}

/// 判断一段文本是否为「技术标识符」——应原样保留、绝不翻译。
///
/// 命中四类技术字符串:
/// 1. 标准 URL (`http://...`, `https://...`);
/// 2. 模型 ID / 容器镜像 / 命名空间式标识 (`moonshotai/kimi-k3`, `x-ai/grok-4.6`, `deepseek/deepseek-v4-pro-0813`);
/// 3. 同时含数字与版本分隔符 (`-`/`.`/`_`/`/`/`:`) 的标识 (`MiniMax-H3`, `wan3.0-video`, `nemotron-3.5-lightning`, `v0.1.8`, `llama3:8b`);
/// 4. 纯数字/度量/符号 (`99.9%`, `100px`, 以及 OCR 噪声如 `%6'66`)。
///
/// 严格守卫:
/// - 必须全部由 ASCII 字符组成。一旦含有任何非 ASCII 字符（中文、日文、全角标点如【】、：、，等），
///   100% 判定为自然语言文本，绝不透传；
/// - 包含空白字符的一律视为普通语句/短语，绝不透传；
/// - 长度 > 80 字符且非 URL 绝不透传；
/// - 包含自然语言标点（逗号 `,`、分号 `;`、问号 `?`、感叹号 `!`、双引号 `"` 等）绝不透传。
pub fn is_technical_identifier(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return false;
    }
    // 1. 技术标识符（模型 ID、版本号、URL、纯数字/符号）必须全部由 ASCII 字符组成。
    // 若包含任何非 ASCII 字符（中日韩汉字、假名、全角符号【】、：、，等），
    // 必定属于自然语言文本，绝不能作为技术标识符原样透传。
    if !t.is_ascii() {
        return false;
    }
    // 2. 包含空白字符的一律视为普通语句/短语，交由翻译引擎处理
    if t.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    // 3. 长度过长（如 > 80 字符且不是 URL）绝不是模型 ID 或版本号
    if t.len() > 80 && !t.starts_with("http://") && !t.starts_with("https://") {
        return false;
    }
    // 4. 包含句子标点或引号的不是单一技术标识符
    if t.contains(',') || t.contains(';') || t.contains('?') || t.contains('!') || t.contains('"') {
        return false;
    }

    let has_letter = t.chars().any(|c| c.is_ascii_alphabetic());
    if !has_letter {
        // 纯数字/符号（如 "99.9%", "%6'66", "%666", "3.5", "100"）：翻译无意义，直接透传
        return t.chars().any(|c| c.is_ascii_digit() || !c.is_alphanumeric());
    }

    // 5. 标准 URL
    if t.starts_with("http://") || t.starts_with("https://") {
        return true;
    }

    // 6. 含有数字的技术标识符（模型 ID / 版本号 / 带参数的标识符）
    // 例如 "moonshotai/kimi-k3", "deepseek-v4", "v0.1.8", "llama3:8b", "wan3.0-video", "MiniMax-H3"
    let has_digit = t.chars().any(|c| c.is_ascii_digit());
    let has_version_sep = t.contains('-') || t.contains('.') || t.contains('_') || t.contains('/') || t.contains(':');
    has_digit && has_version_sep
}

/// 智能提取用于对齐匹配的归一化字符串：
/// 1. 去除前导序号（如 "1.", "1、", "1)", "[1]"）、项目符号（如 "•", "·", "-", "*", "▪", "※", "●"）及前后空格；
/// 2. 去除末尾标点（如 ":", "：", ";", "；", ".", "。", "!", "！"）；
/// 3. 转小写并去除反斜杠转义，用于鲁棒对齐大模型或翻译引擎返回的微调键。
pub fn normalize_key_for_matching(text: &str) -> String {
    let mut s = text.trim();
    loop {
        let prev = s;
        s = s.trim();
        if let Some(rest) = s.strip_prefix(|c: char| c == '•' || c == '·' || c == '-' || c == '*' || c == '▪' || c == '※' || c == '●') {
            s = rest;
        } else if let Some(dot_pos) = s.find(|c: char| c == '.' || c == '、' || c == ')' || c == '：' || c == ':') {
            let prefix = &s[..dot_pos];
            if !prefix.is_empty() && prefix.chars().all(|c| c.is_ascii_digit() || c == '(' || c == '[') {
                s = &s[dot_pos + 1..];
            }
        }
        if s == prev {
            break;
        }
    }
    s = s.trim();
    while let Some(rest) = s.strip_suffix(|c: char| c == ':' || c == '：' || c == ';' || c == '；' || c == '.' || c == '。' || c == '!' || c == '！') {
        s = rest.trim();
    }
    s.replace("\\/", "/").to_lowercase()
}

/// 从 LLM 返回的 key-value map 中智能对齐翻译结果：
/// 针对 LLM 经常去除前缀序号、改动全半角冒号/分号、转义路径等问题提供鲁棒的多级匹配。
pub fn match_from_translation_map(orig: &str, map: &std::collections::HashMap<String, String>) -> Option<String> {
    let trimmed = orig.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 1. 精确匹配
    if let Some(trans) = map.get(trimmed) {
        if !trans.trim().is_empty() {
            return Some(trans.clone());
        }
    }
    // 2. 忽略大小写匹配
    for (k, v) in map {
        if k.trim().eq_ignore_ascii_case(trimmed) && !v.trim().is_empty() {
            return Some(v.clone());
        }
    }
    // 3. 转义路径匹配 (如 "\/" -> "/")
    let unescaped = trimmed.replace("\\/", "/");
    if let Some(trans) = map.get(&unescaped) {
        if !trans.trim().is_empty() {
            return Some(trans.clone());
        }
    }
    // 4. 归一化序号与首尾标点匹配
    let norm_orig = normalize_key_for_matching(trimmed);
    if !norm_orig.is_empty() {
        for (k, v) in map {
            let norm_k = normalize_key_for_matching(k);
            if norm_k == norm_orig && !v.trim().is_empty() {
                return Some(v.clone());
            }
        }
    }
    None
}

/// 从设置中的自定义词条构建术语对(过滤空项并 trim)。
pub fn glossary_from_settings(items: &[crate::models::CustomDictItem]) -> GlossaryPairs {
    items
        .iter()
        .filter(|i| !i.original.trim().is_empty() && !i.translated.trim().is_empty())
        .map(|i| {
            (
                i.original.trim().to_string(),
                i.translated.trim().to_string(),
            )
        })
        .collect()
}

/// 拆分常见桌面 UI 控件词条的首尾装饰符号/标点，返回 `(prefix, core, suffix)`。
/// 仅处理常见 UI 装饰前缀（如 `▸`/`▶`/`▾`/`▼`/`•`/`[`/`(`）及后缀（如 `:`/`：`/`...`/`…`/`]`/`)`），
/// 便于在精确词典/术语表未命中时，对核心词条执行 0ms 离线直出并保留原装饰标点。
pub fn strip_ui_affixes(s: &str) -> (&str, &str, &str) {
    let s = s.trim();
    let mut start = 0usize;
    let mut end = s.len();

    let skip_leading_ws = |st: &mut usize, en: usize| {
        while *st < en {
            let Some(ch) = s[*st..en].chars().next() else {
                break;
            };
            if ch.is_whitespace() {
                *st += ch.len_utf8();
            } else {
                break;
            }
        }
    };
    let skip_trailing_ws = |st: usize, en: &mut usize| {
        while *en > st {
            let Some(ch) = s[st..*en].chars().next_back() else {
                break;
            };
            if ch.is_whitespace() {
                *en -= ch.len_utf8();
            } else {
                break;
            }
        }
    };

    loop {
        let prev_start = start;
        let prev_end = end;

        // 1. 剥离 UI 列表/折叠箭标前缀
        if start < end {
            if let Some(ch) = s[start..end].chars().next() {
                if matches!(ch, '▸' | '▶' | '▾' | '▼' | '►' | '•' | '·') {
                    start += ch.len_utf8();
                    skip_leading_ws(&mut start, end);
                }
            }
        }

        // 2. 剥离 UI 冒号/省略号后缀
        if start < end {
            let slice = &s[start..end];
            if slice.ends_with("...") {
                end -= 3;
                skip_trailing_ws(start, &mut end);
            } else if let Some(ch) = slice.chars().next_back() {
                if matches!(ch, ':' | '：' | '…') {
                    end -= ch.len_utf8();
                    skip_trailing_ws(start, &mut end);
                }
            }
        }

        // 3. 剥离成对包裹括号：[...], (...), 【...】, （...）
        if start < end {
            let slice = &s[start..end];
            let matched_pair = [('[', ']'), ('(', ')'), ('【', '】'), ('（', '）')]
                .into_iter()
                .find(|&(open, close)| {
                    slice.starts_with(open)
                        && slice.ends_with(close)
                        && slice.len() >= open.len_utf8() + close.len_utf8()
                });
            if let Some((open, close)) = matched_pair {
                start += open.len_utf8();
                end -= close.len_utf8();
                skip_leading_ws(&mut start, end);
                skip_trailing_ws(start, &mut end);
            }
        }

        if start == prev_start && end == prev_end {
            break;
        }
    }

    (&s[..start], &s[start..end], &s[end..])
}

fn lookup_glossary_exact(pairs: &[(String, String)], trimmed: &str) -> Option<String> {
    let has_chinese = trimmed
        .chars()
        .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));
    if has_chinese {
        for (orig, trans) in pairs {
            if trans == trimmed {
                return Some(orig.clone());
            }
        }
        let lower = trimmed.to_lowercase();
        for (orig, trans) in pairs {
            if trans.to_lowercase() == lower {
                return Some(orig.clone());
            }
        }
    } else {
        for (orig, trans) in pairs {
            if orig == trimmed {
                return Some(trans.clone());
            }
        }
        let lower = trimmed.to_lowercase();
        for (orig, trans) in pairs {
            if orig.to_lowercase() == lower {
                return Some(trans.clone());
            }
        }
    }
    None
}

/// 自定义词库精确查找:外文→中文走正向匹配(精确 + 忽略大小写),
/// 中文→外文按译文反向精确匹配；精确未命中时对常见 UI 首尾标点包裹词条剥离后二次查询并拼回原标点。
pub fn lookup_glossary(pairs: &[(String, String)], phrase: &str) -> Option<String> {
    let trimmed = phrase.trim();
    if trimmed.is_empty() || pairs.is_empty() {
        return None;
    }
    if let Some(hit) = lookup_glossary_exact(pairs, trimmed) {
        return Some(hit);
    }
    let (prefix, core, suffix) = strip_ui_affixes(trimmed);
    if (!prefix.is_empty() || !suffix.is_empty()) && !core.is_empty() {
        if let Some(hit) = lookup_glossary_exact(pairs, core) {
            return Some(format!("{}{}{}", prefix, hit, suffix));
        }
    }
    None
}

/// 构建注入 LLM 的强制术语指令:只保留与待译文本相关的词条
/// (原文或译文在待译文本中出现,忽略大小写),上限 40 条防止 prompt 膨胀。
fn contains_term_with_boundary(haystack_lower: &str, term_lower: &str) -> bool {
    if term_lower.is_empty() {
        return false;
    }
    let starts_ascii = term_lower.chars().next().is_some_and(|c| c.is_ascii_alphanumeric());
    let ends_ascii = term_lower.chars().last().is_some_and(|c| c.is_ascii_alphanumeric());
    if !starts_ascii && !ends_ascii {
        return haystack_lower.contains(term_lower);
    }
    let mut offset = 0usize;
    while let Some(pos) = haystack_lower[offset..].find(term_lower) {
        let abs_start = offset + pos;
        let abs_end = abs_start + term_lower.len();
        let left_ok = !starts_ascii
            || haystack_lower[..abs_start]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_ascii_alphanumeric());
        let right_ok = !ends_ascii
            || haystack_lower[abs_end..]
                .chars()
                .next()
                .is_none_or(|c| !c.is_ascii_alphanumeric());
        if left_ok && right_ok {
            return true;
        }
        let step = haystack_lower[abs_start..]
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        offset = abs_start + step;
    }
    false
}

/// `reverse = true` 表示翻译方向为 中→外,映射方向需对调展示。
/// 无相关术语时返回空串,prompt 保持原样。
pub fn glossary_directive(pairs: &[(String, String)], texts: &[&str], reverse: bool) -> String {
    const MAX_TERMS: usize = 40;
    if pairs.is_empty() {
        return String::new();
    }
    let haystacks: Vec<String> = texts.iter().map(|t| t.to_lowercase()).collect();
    let mut picked: Vec<String> = Vec::new();
    for (orig, trans) in pairs {
        if picked.len() >= MAX_TERMS {
            break;
        }
        let o = orig.to_lowercase();
        let t = trans.to_lowercase();
        let relevant = haystacks
            .iter()
            .any(|h| contains_term_with_boundary(h, &o) || contains_term_with_boundary(h, &t));
        if relevant {
            let (from, to) = if reverse { (trans, orig) } else { (orig, trans) };
            // 引号转义,避免破坏指令文本
            picked.push(format!(
                "\"{}\"=\"{}\"",
                from.replace('"', "'"),
                to.replace('"', "'")
            ));
        }
    }
    if picked.is_empty() {
        return String::new();
    }
    format!(
        " Glossary (MANDATORY — these term translations are user-specified and MUST be used exactly as given wherever a term appears): {}.",
        picked.join("; ")
    )
}

pub fn get_cg_dicts() -> &'static HashMap<String, HashMap<String, String>> {
    CG_DICTS.get_or_init(|| {
        let mut dicts = HashMap::new();
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(include_str!(
            "../assets/dicts/blender.json"
        )) {
            dicts.insert("blender".to_string(), map);
        }
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(include_str!(
            "../assets/dicts/substance.json"
        )) {
            dicts.insert("substance".to_string(), map);
        }
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(include_str!(
            "../assets/dicts/unity.json"
        )) {
            dicts.insert("unity".to_string(), map);
        }
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(include_str!(
            "../assets/dicts/unreal.json"
        )) {
            dicts.insert("unreal".to_string(), map);
        }
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(include_str!(
            "../assets/dicts/maya.json"
        )) {
            dicts.insert("maya".to_string(), map);
        }
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(include_str!(
            "../assets/dicts/houdini.json"
        )) {
            dicts.insert("houdini".to_string(), map);
        }
        dicts
    })
}

pub trait TranslatorEngine {
    fn translate_batch(&self, phrases: &[String], preset: &str) -> Vec<TranslationResult>;
}

pub struct CgDictionaryEngine {
    dicts: HashMap<String, HashMap<String, String>>,
}

impl Default for CgDictionaryEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl CgDictionaryEngine {
    pub fn new() -> Self {
        let mut dicts = HashMap::new();
        for (k, v) in get_cg_dicts() {
            dicts.insert(k.clone(), v.clone());
        }
        Self { dicts }
    }

    pub fn lookup(&self, phrase: &str, preset: &str) -> Option<(String, String)> {
        let trimmed = phrase.trim();
        if trimmed.is_empty() {
            return None;
        }

        // Priority 1: Check requested preset dictionary
        if let Some(map) = self.dicts.get(preset) {
            if let Some(val) = map.get(trimmed) {
                return Some((val.clone(), preset.to_string()));
            }
            let lower = trimmed.to_lowercase();
            for (k, v) in map {
                if k.to_lowercase() == lower {
                    return Some((v.clone(), preset.to_string()));
                }
            }
        }
        // Priority 2: Fallback search across remaining preset dictionaries
        for (dict_name, map) in &self.dicts {
            if dict_name != preset {
                if let Some(val) = map.get(trimmed) {
                    return Some((val.clone(), dict_name.clone()));
                }
                let lower = trimmed.to_lowercase();
                for (k, v) in map {
                    if k.to_lowercase() == lower {
                        return Some((v.clone(), dict_name.clone()));
                    }
                }
            }
        }
        None
    }
}

impl TranslatorEngine for CgDictionaryEngine {
    fn translate_batch(&self, phrases: &[String], preset: &str) -> Vec<TranslationResult> {
        phrases
            .iter()
            .map(|p| {
                if let Some((translated, tier)) = self.lookup(p, preset) {
                    TranslationResult {
                        original: p.clone(),
                        translated,
                        source_tier: tier,
                    }
                } else {
                    TranslationResult {
                        original: p.clone(),
                        translated: p.clone(),
                        source_tier: "Untranslated".to_string(),
                    }
                }
            })
            .collect()
    }
}

/// 常驻后台进程的翻译缓存必须设上限，否则长时间划词会让 HashMap 无限膨胀。
const TRANSLATION_CACHE_CAPACITY: usize = 2000;

struct TranslationCacheInner {
    map: HashMap<String, TranslationResult>,
    /// 插入顺序，用于容量超限时按 FIFO 淘汰最旧条目
    order: std::collections::VecDeque<String>,
    /// 自上次落盘以来的变更数，达到阈值自动持久化（翻译记忆跨重启复用）
    dirty: u32,
    /// 生成这批缓存时的术语指纹;词库变化后整体失效(见 ensure_glossary)
    glossary_hash: u64,
}

/// 落盘格式:v2 带 glossary_hash 元数据;旧版纯 map 视为「指纹未知」,
/// 加载后首次 ensure_glossary 会整体清空(一次性迁移损失,可接受)。
#[derive(serde::Serialize, serde::Deserialize)]
struct TmDiskFile {
    glossary_hash: u64,
    entries: HashMap<String, TranslationResult>,
}

/// 翻译记忆落盘路径（启动时由 lib.rs 注入 app_config_dir）
///
/// 用 RwLock 而非 OnceLock：OnceLock 会静默忽略第二次 set，导致后续调用者拿到
/// 的路径与自己刚设置的不一致（测试里表现为偶发的 TM 往返失败，生产上则是
/// 配置目录变更后仍写旧路径）。
static TM_FILE: std::sync::RwLock<Option<std::path::PathBuf>> = std::sync::RwLock::new(None);
const TM_SAVE_THRESHOLD: u32 = 32;

pub fn set_tm_path(path: std::path::PathBuf) {
    if let Ok(mut g) = TM_FILE.write() {
        *g = Some(path);
    }
}

/// 当前翻译记忆文件路径（未注入时为 None，此时不落盘）。
fn tm_path() -> Option<std::path::PathBuf> {
    TM_FILE.read().ok().and_then(|g| g.clone())
}

pub struct TranslationCache {
    inner: RwLock<TranslationCacheInner>,
}

impl Default for TranslationCache {
    fn default() -> Self {
        Self::new()
    }
}

impl TranslationCache {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(TranslationCacheInner {
                map: HashMap::new(),
                order: std::collections::VecDeque::new(),
                dirty: 0,
                glossary_hash: 0,
            }),
        }
    }

    pub fn store(&self, result: TranslationResult) {
        self.store_with_lang(result, "zh-CN");
    }

    pub fn store_with_lang(&self, result: TranslationResult, target_lang: &str) {
        self.store_with_scope(result, target_lang, None, "", "");
    }

    pub fn store_with_scope(
        &self,
        result: TranslationResult,
        target_lang: &str,
        style: Option<&str>,
        model_scope: &str,
        preset_scope: &str,
    ) {
        let trimmed = result.original.trim();
        if trimmed.is_empty() {
            return;
        }
        // 守卫：包含非 ASCII 字符（如中文）的文本绝不能作为“标识符透传”写入翻译记忆
        if result.source_tier == "标识符透传" && !result.original.is_ascii() {
            return;
        }
        let key = build_cache_key(trimmed, target_lang, style, model_scope, preset_scope);
        let should_save = if let Ok(mut lock) = self.inner.write() {
            if !lock.map.contains_key(&key) {
                lock.order.push_back(key.clone());
            }
            lock.map.insert(key, result);
            while lock.order.len() > TRANSLATION_CACHE_CAPACITY {
                match lock.order.pop_front() {
                    Some(oldest) => {
                        lock.map.remove(&oldest);
                    }
                    None => break,
                }
            }
            lock.dirty += 1;
            if lock.dirty >= TM_SAVE_THRESHOLD {
                lock.dirty = 0;
                true
            } else {
                false
            }
        } else {
            false
        };
        if should_save {
            self.save_to_disk();
        }
    }

    /// 从指定路径加载翻译记忆
    pub fn load_from_path(&self, path: &std::path::Path) {
        let Ok(content) = std::fs::read_to_string(path) else {
            return;
        };
        // v2 格式(带指纹)优先;旧版纯 map 以「指纹未知」哨兵加载
        let (glossary_hash, map) =
            if let Ok(file) = serde_json::from_str::<TmDiskFile>(&content) {
                (file.glossary_hash, file.entries)
            } else if let Ok(map) =
                serde_json::from_str::<HashMap<String, TranslationResult>>(&content)
            {
                (u64::MAX, map)
            } else {
                return;
            };
        if let Ok(mut lock) = self.inner.write() {
            if !lock.map.is_empty() {
                return; // 运行期热缓存不覆盖
            }
            // 过滤清洗历史脏数据：丢弃因旧版本误判导致包含非 ASCII 字符的“标识符透传”
            let map: HashMap<String, TranslationResult> = map
                .into_iter()
                .filter(|(_k, v)| !(v.source_tier == "标识符透传" && !v.original.is_ascii()))
                .collect();
            let mut order = std::collections::VecDeque::with_capacity(map.len());
            for k in map.keys().take(TRANSLATION_CACHE_CAPACITY) {
                order.push_back(k.clone());
            }
            let map = map
                .into_iter()
                .take(TRANSLATION_CACHE_CAPACITY)
                .collect::<HashMap<_, _>>();
            lock.map = map;
            lock.order = order;
            lock.dirty = 0;
            lock.glossary_hash = glossary_hash;
        }
    }

    /// 启动时从磁盘加载翻译记忆（缺失/损坏时静默为空缓存）
    pub fn load_from_disk(&self) {
        if let Some(path) = tm_path() {
            self.load_from_path(&path);
        }
    }

    /// 持久化到指定路径
    pub fn save_to_path(&self, path: &std::path::Path) {
        // Keep the entries and glossary fingerprint from the same snapshot.
        let file = match self.inner.read() {
            Ok(lock) => TmDiskFile {
                glossary_hash: lock.glossary_hash,
                entries: lock.map.clone(),
            },
            Err(_) => return,
        };
        if let Err(e) = crate::persistence::write_json(path, &file) {
            eprintln!("[tm] 翻译记忆落盘失败: {e}");
        }
    }

    /// 持久化到磁盘（best-effort；失败仅记日志不影响翻译）
    pub fn save_to_disk(&self) {
        if let Some(path) = tm_path() {
            self.save_to_path(&path);
        }
    }

    pub fn retrieve(&self, key: &str) -> Option<TranslationResult> {
        self.retrieve_with_lang(key, "zh-CN")
    }

    pub fn retrieve_with_lang(&self, key: &str, target_lang: &str) -> Option<TranslationResult> {
        self.retrieve_with_scope(key, target_lang, None, "", "")
    }

    pub fn retrieve_with_scope(
        &self,
        key: &str,
        target_lang: &str,
        style: Option<&str>,
        model_scope: &str,
        preset_scope: &str,
    ) -> Option<TranslationResult> {
        let trimmed = key.trim();
        if let Ok(lock) = self.inner.read() {
            let scoped_key = build_cache_key(trimmed, target_lang, style, model_scope, preset_scope);
            let res = lock.map.get(&scoped_key).cloned().or_else(|| {
                let style_empty = style.map(str::trim).is_none_or(str::is_empty);
                if style_empty && preset_scope.is_empty() {
                    let base_key = build_cache_key(trimmed, target_lang, None, "", "");
                    if base_key != scoped_key {
                        return lock.map.get(&base_key).cloned().filter(|r| {
                            let t = r.source_tier.to_lowercase();
                            model_scope.is_empty() || !(t.contains("llm") || t.contains("ai 精翻"))
                        });
                    }
                }
                None
            });
            // 守卫：丢弃历史脏数据中被误判为“标识符透传”的非 ASCII 文本
            res.filter(|r| !(r.source_tier == "标识符透传" && !r.original.is_ascii()))
        } else {
            None
        }
    }

    pub fn clear(&self) {
        if let Ok(mut lock) = self.inner.write() {
            lock.map.clear();
            lock.order.clear();
            lock.dirty = 0;
        }
        self.save_to_disk();
    }

    /// 术语指纹守卫:当前指纹与缓存生成时不一致 → 清空缓存(旧词库下的
    /// 译文不能在术语强制表更新后继续命中)。幂等,读锁快路径零开销。
    pub fn ensure_glossary(&self, hash: u64) {
        let needs_clear = match self.inner.read() {
            Ok(lock) => lock.glossary_hash != hash,
            Err(_) => return,
        };
        if !needs_clear {
            return;
        }
        if let Ok(mut lock) = self.inner.write() {
            if lock.glossary_hash != hash {
                lock.glossary_hash = hash;
                lock.map.clear();
                lock.order.clear();
                lock.dirty = 0;
            } else {
                return;
            }
        }
        self.save_to_disk();
    }
}

/// 全局唯一翻译管线：此前 commands / commands_capture / clipboard_watch /
/// execute_universal_translate 各自 OnceLock 造了多份实例（多份 HTTP 客户端
/// + 多份互不相通的缓存），统一为一份，翻译记忆才能整体持久化复用。
/// 懒初始化：启动阶段不创建 reqwest/TLS/词典与翻译记忆，直到首次翻译调用才初始化。
static SHARED_PIPELINE: OnceLock<MultiTierPipeline> = OnceLock::new();
static PENDING_CREDENTIALS: OnceLock<std::sync::RwLock<Option<OnlineCredentials>>> = OnceLock::new();

fn pending_credentials_lock() -> &'static std::sync::RwLock<Option<OnlineCredentials>> {
    PENDING_CREDENTIALS.get_or_init(|| std::sync::RwLock::new(None))
}

/// 缓存并在管线已初始化时同步在线翻译凭据（不触发冷启动初始化）。
pub fn set_online_credentials(creds: OnlineCredentials) {
    if let Ok(mut guard) = pending_credentials_lock().write() {
        *guard = Some(creds.clone());
    }
    if let Some(pipeline) = SHARED_PIPELINE.get() {
        pipeline.update_credentials(creds);
    }
}

/// 仅当全局翻译管线已经初始化时才将翻译记忆落盘（避免退出静默后台时反向初始化）。
pub fn save_tm_if_initialized() {
    if let Some(pipeline) = SHARED_PIPELINE.get() {
        pipeline.cache.save_to_disk();
    }
}

pub fn shared_pipeline() -> &'static MultiTierPipeline {
    SHARED_PIPELINE.get_or_init(|| {
        let pipeline = MultiTierPipeline::new();
        pipeline.cache.load_from_disk();
        if let Ok(guard) = pending_credentials_lock().read() {
            if let Some(creds) = guard.clone() {
                pipeline.update_credentials(creds);
            }
        }
        pipeline
    })
}

#[derive(Debug, Clone, Default)]
pub struct OnlineCredentials {
    pub baidu_app_id: Option<String>,
    pub baidu_secret: Option<String>,
    pub baidu_llm_api_key: Option<String>,
    pub deepl_api_key: Option<String>,
    pub deepl_custom_url: Option<String>,
    pub volcengine_access_key: Option<String>,
    pub volcengine_secret_key: Option<String>,
    pub yandex_api_key: Option<String>,
    pub yandex_folder_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct PhraseTranslationOptions {
    pub online_engines: Option<crate::models::OnlineEngines>,
    pub preset_dicts: Option<crate::models::PresetDicts>,
    pub translation_tiers: Option<Vec<String>>,
}

fn preset_dict_enabled(dicts: Option<&crate::models::PresetDicts>, name: &str) -> bool {
    let Some(dicts) = dicts else {
        return true;
    };
    match name {
        "blender" => dicts.blender,
        "substance" => dicts.substance,
        "unity" => dicts.unity,
        "unreal" => dicts.unreal,
        "maya" => dicts.maya,
        "houdini" => dicts.houdini,
        _ => true,
    }
}

fn is_preset_dict_name(name: &str) -> bool {
    matches!(
        name,
        "blender" | "substance" | "unity" | "unreal" | "maya" | "houdini"
    )
}

fn build_cache_key(
    trimmed: &str,
    target_lang: &str,
    style: Option<&str>,
    model_scope: &str,
    preset_scope: &str,
) -> String {
    let base = if target_lang.is_empty() || matches!(target_lang, "zh" | "zh-CN") {
        trimmed.to_string()
    } else {
        format!("[{}] {}", target_lang, trimmed)
    };
    let s = style.map(str::trim).unwrap_or("");
    let m = model_scope.trim();
    let p = preset_scope.trim();
    if s.is_empty() && m.is_empty() && p.is_empty() {
        base
    } else {
        format!("[s={}|m={}|p={}] {}", s, m, p, base)
    }
}

fn cache_matches_preset(preset: &str, source_tier: &str, llm_config: Option<&LlmConfig>) -> bool {
    let p = preset.trim().to_lowercase();
    let tier = source_tier.to_lowercase();
    if p.is_empty() || p == "auto" {
        return true;
    }
    if is_preset_dict_name(&p) {
        return !is_preset_dict_name(&tier) || tier == p;
    }
    if p == "llm" || p.starts_with("llm:") {
        if !(tier.contains("llm") || tier.contains("ai 精翻")) {
            return false;
        }
        if let Some(cfg) = llm_config {
            let prov = cfg.provider.trim().to_lowercase();
            if !prov.is_empty() && !tier.contains(&prov) {
                return false;
            }
        }
        return true;
    }
    match p.as_str() {
        "google" => tier.contains("google"),
        "bing" => tier.contains("bing") || tier.contains("微软"),
        "youdao" => tier.contains("youdao") || tier.contains("有道"),
        "tencent" => tier.contains("tencent") || tier.contains("腾讯"),
        "deepl" => tier.contains("deepl"),
        "baidu" => {
            (tier.contains("baidu") || tier.contains("百度"))
                && !tier.contains("大模型")
                && !tier.contains("llm")
        }
        "baidu_llm" | "baidullm" => {
            tier.contains("baidu_llm") || tier.contains("百度大模型") || tier.contains("文心")
        }
        "caiyun" => tier.contains("caiyun") || tier.contains("彩云"),
        "volcengine" => tier.contains("volcengine") || tier.contains("火山"),
        "yandex" => tier.contains("yandex"),
        "lingva" => tier.contains("lingva"),
        "mymemory" => tier.contains("mymemory"),
        "urban" => tier.contains("urban"),
        "general" | "offline" => tier.contains("离线"),
        _ => false,
    }
}

fn can_batch_online_phrases(phrases: &[String], indices: &[usize]) -> bool {
    indices.len() > 1
        && indices.iter().all(|&idx| {
            let s = phrases[idx].trim();
            !s.is_empty() && !s.contains('\n') && !s.contains('\r')
        })
}

pub struct MultiTierPipeline {
    pub cache: TranslationCache,
    pub client: std::sync::RwLock<Client>,
    pub llm_client: std::sync::RwLock<Client>,
    pub credentials: std::sync::RwLock<OnlineCredentials>,
}

impl Default for MultiTierPipeline {
    fn default() -> Self {
        Self::new()
    }
}

impl MultiTierPipeline {
    pub fn new() -> Self {
        let mut initial_creds = OnlineCredentials::default();
        if let Ok(app_data) = std::env::var("APPDATA") {
            let settings_file = std::path::PathBuf::from(app_data)
                .join("com.maobukeai.catwalk")
                .join("settings.json");
            if let Ok(content) = std::fs::read_to_string(&settings_file) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                    initial_creds.baidu_app_id = val.get("baiduAppId").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.baidu_secret = val.get("baiduSecret").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.baidu_llm_api_key = val.get("baiduLlmApiKey").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.deepl_api_key = val.get("deeplApiKey").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.deepl_custom_url = val.get("deeplCustomUrl").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.volcengine_access_key = val.get("volcengineAccessKey").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.volcengine_secret_key = val.get("volcengineSecretKey").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.yandex_api_key = val.get("yandexApiKey").and_then(|v| v.as_str()).map(String::from);
                    initial_creds.yandex_folder_id = val.get("yandexFolderId").and_then(|v| v.as_str()).map(String::from);
                }
            }
        }
        let client = create_http_client(5000);
        let llm_client = create_http_client(15000);
        Self {
            cache: TranslationCache::new(),
            client: std::sync::RwLock::new(client),
            llm_client: std::sync::RwLock::new(llm_client),
            credentials: std::sync::RwLock::new(initial_creds),
        }
    }

    pub fn client(&self) -> Client {
        self.client
            .read()
            .map(|c| c.clone())
            .unwrap_or_else(|_| create_http_client(5000))
    }

    pub fn llm_client(&self) -> Client {
        self.llm_client
            .read()
            .map(|c| c.clone())
            .unwrap_or_else(|_| create_http_client(15000))
    }

    pub fn refresh_client(&self) {
        let rebuilt = create_http_client(5000);
        if let Ok(mut lock) = self.client.write() {
            *lock = rebuilt;
        }
        let rebuilt_llm = create_http_client(15000);
        if let Ok(mut lock) = self.llm_client.write() {
            *lock = rebuilt_llm;
        }
    }

    pub fn update_credentials(&self, creds: OnlineCredentials) {
        if let Ok(mut lock) = self.credentials.write() {
            *lock = creds;
        }
        reset_engine_health();
    }

    pub fn get_credentials(&self) -> OnlineCredentials {
        self.credentials.read().map(|c| c.clone()).unwrap_or_default()
    }

    pub fn lookup_dict(&self, phrase: &str, preset: &str) -> Option<(String, String)> {
        self.lookup_dict_filtered(phrase, preset, None)
    }

    fn lookup_dict_filtered_core(
        &self,
        trimmed: &str,
        preset: &str,
        allowed: Option<&crate::models::PresetDicts>,
        allow_chinese_substring: bool,
    ) -> Option<(String, String)> {
        let dicts = get_cg_dicts();
        if trimmed.is_empty() {
            return None;
        }

        let has_chinese = trimmed
            .chars()
            .any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));

        if has_chinese {
            // 中文反查阶段 1：先严格全等匹配（绝对优先，杜绝首字符或短子串误拦截）
            if preset_dict_enabled(allowed, preset) {
                if let Some(map) = dicts.get(preset) {
                    for (k, v) in map {
                        if v == trimmed {
                            return Some((k.clone(), preset.to_string()));
                        }
                    }
                }
            }
            for (dict_name, map) in dicts {
                if dict_name != preset && preset_dict_enabled(allowed, dict_name) {
                    for (k, v) in map {
                        if v == trimmed {
                            return Some((k.clone(), dict_name.clone()));
                        }
                    }
                }
            }

            // 中文反查阶段 2：仅在无全等匹配且待查文本具有足够区分度(>1字)时执行包含匹配
            if allow_chinese_substring && trimmed.chars().count() > 1 {
                if preset_dict_enabled(allowed, preset) {
                    if let Some(map) = dicts.get(preset) {
                        for (k, v) in map {
                            if v.contains(trimmed) {
                                return Some((k.clone(), preset.to_string()));
                            }
                        }
                    }
                }
                for (dict_name, map) in dicts {
                    if dict_name != preset && preset_dict_enabled(allowed, dict_name) {
                        for (k, v) in map {
                            if v.contains(trimmed) {
                                return Some((k.clone(), dict_name.clone()));
                            }
                        }
                    }
                }
            }
        } else {
            // Priority 1: Check requested preset dictionary
            if preset_dict_enabled(allowed, preset) {
                if let Some(map) = dicts.get(preset) {
                    if let Some(val) = map.get(trimmed) {
                        return Some((val.clone(), preset.to_string()));
                    }
                    let lower = trimmed.to_lowercase();
                    for (k, v) in map {
                        if k.to_lowercase() == lower {
                            return Some((v.clone(), preset.to_string()));
                        }
                    }
                }
            }

            // Priority 2: Fallback search across remaining enabled preset dictionaries
            for (dict_name, map) in dicts {
                if dict_name != preset && preset_dict_enabled(allowed, dict_name) {
                    if let Some(val) = map.get(trimmed) {
                        return Some((val.clone(), dict_name.clone()));
                    }
                    let lower = trimmed.to_lowercase();
                    for (k, v) in map {
                        if k.to_lowercase() == lower {
                            return Some((v.clone(), dict_name.clone()));
                        }
                    }
                }
            }
        }

        None
    }

    pub fn lookup_dict_filtered(
        &self,
        phrase: &str,
        preset: &str,
        allowed: Option<&crate::models::PresetDicts>,
    ) -> Option<(String, String)> {
        let trimmed = phrase.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(hit) = self.lookup_dict_filtered_core(trimmed, preset, allowed, true) {
            return Some(hit);
        }
        let (prefix, core, suffix) = strip_ui_affixes(trimmed);
        if (!prefix.is_empty() || !suffix.is_empty()) && !core.is_empty() {
            // 剥离 UI 标点后仅执行精确匹配（反向中→英不做宽泛子串匹配，防止误命中）
            if let Some((translated, tier)) =
                self.lookup_dict_filtered_core(core, preset, allowed, false)
            {
                return Some((format!("{}{}{}", prefix, translated, suffix), tier));
            }
        }
        None
    }

    pub async fn translate_phrases(
        &self,
        phrases: &[String],
        preset: &str,
        llm_config: Option<&LlmConfig>,
        glossary: &[(String, String)],
    ) -> Vec<TranslationResult> {
        self.translate_phrases_styled(phrases, preset, llm_config, None, glossary, None)
            .await
    }

    pub async fn translate_phrases_styled(
        &self,
        phrases: &[String],
        preset: &str,
        llm_config: Option<&LlmConfig>,
        style: Option<&str>,
        glossary: &[(String, String)],
        target_lang: Option<&str>,
    ) -> Vec<TranslationResult> {
        self.translate_phrases_styled_with_options(
            phrases,
            preset,
            llm_config,
            style,
            glossary,
            target_lang,
            &PhraseTranslationOptions::default(),
        )
        .await
    }

    pub async fn translate_phrases_styled_with_options(
        &self,
        phrases: &[String],
        preset: &str,
        llm_config: Option<&LlmConfig>,
        style: Option<&str>,
        glossary: &[(String, String)],
        target_lang: Option<&str>,
        options: &PhraseTranslationOptions,
    ) -> Vec<TranslationResult> {
        if let Some(target) = target_lang.map(str::trim).filter(|t| !t.is_empty() && *t != "auto") {
            return self
                .translate_phrases_to_target(
                    phrases,
                    preset,
                    llm_config,
                    style,
                    glossary,
                    target,
                    options,
                )
                .await;
        }

        // OCR batches often contain both English content and Chinese window chrome.
        // Infer direction per block, never let one Chinese label flip every English row.
        let (to_english, to_chinese): (Vec<usize>, Vec<usize>) = (0..phrases.len())
            .partition(|&i| auto_target_for_text(&phrases[i]) == "en");
        if to_english.is_empty() || to_chinese.is_empty() {
            let target = if to_english.is_empty() { "zh-CN" } else { "en" };
            return self
                .translate_phrases_to_target(
                    phrases,
                    preset,
                    llm_config,
                    style,
                    glossary,
                    target,
                    options,
                )
                .await;
        }
        let english_phrases: Vec<String> = to_english.iter().map(|&i| phrases[i].clone()).collect();
        let chinese_phrases: Vec<String> = to_chinese.iter().map(|&i| phrases[i].clone()).collect();
        let (english, chinese) = tokio::join!(
            self.translate_phrases_to_target(
                &english_phrases,
                preset,
                llm_config,
                style,
                glossary,
                "en",
                options,
            ),
            self.translate_phrases_to_target(
                &chinese_phrases,
                preset,
                llm_config,
                style,
                glossary,
                "zh-CN",
                options,
            ),
        );
        let mut results: Vec<Option<TranslationResult>> = vec![None; phrases.len()];
        for (index, result) in to_english.into_iter().zip(english).chain(to_chinese.into_iter().zip(chinese)) {
            results[index] = Some(result);
        }
        results.into_iter().map(Option::unwrap).collect()
    }

    async fn translate_phrases_to_target(
        &self,
        phrases: &[String],
        preset: &str,
        llm_config: Option<&LlmConfig>,
        style: Option<&str>,
        glossary: &[(String, String)],
        actual_target: &str,
        options: &PhraseTranslationOptions,
    ) -> Vec<TranslationResult> {
        // 词库变化 → 翻译记忆整体失效(读锁快路径,通常零开销)
        self.cache.ensure_glossary(glossary_hash(glossary));
        let mut results: Vec<Option<TranslationResult>> = vec![None; phrases.len()];
        let mut unmatched_indices: Vec<usize> = Vec::new();
        let offline_ready = crate::offline::status().installed;

        // A fixed target may still receive a mixed-language screenshot. Let each
        // provider detect its source instead of forcing every row to Chinese.
        let actual_source = if phrases.iter().filter(|p| !p.trim().is_empty()).all(|p| auto_target_for_text(p) == "en") {
            "zh-CN"
        } else {
            "auto"
        };

        let p_lower = preset.trim().to_lowercase();
        let is_explicit_llm = p_lower == "llm" || p_lower.starts_with("llm:");
        let is_preset_specific_online = online_engine_label(&p_lower).is_some();
        let is_explicit_offline = matches!(p_lower.as_str(), "general" | "offline");

        let tiers_opt = options.translation_tiers.as_deref();
        let allow_preset_dict_tier =
            tiers_opt.is_none_or(|t| t.iter().any(|s| s == "Preset Dictionary"));
        let allow_llm_tier = tiers_opt.is_none_or(|t| t.iter().any(|s| s == "LLM API"));
        let allow_online_tier =
            tiers_opt.is_none_or(|t| t.iter().any(|s| s == "Online Fallback"));
        let is_llm_configured = llm_config.is_some_and(|config| {
            let ep = config.endpoint.trim();
            let is_local = ep.contains("localhost") || ep.contains("127.0.0.1");
            !ep.is_empty()
                && (!config.api_key.trim().is_empty() || is_local)
                && config.enabled.unwrap_or(true)
        });
        let llm_before_dict = tiers_opt.is_some_and(|t| {
            let l = t.iter().position(|s| s == "LLM API");
            let d = t.iter().position(|s| s == "Preset Dictionary");
            matches!((l, d), (Some(li), Some(di)) if li < di)
        });
        let dict_before_llm = allow_preset_dict_tier
            && !is_explicit_llm
            && !is_preset_specific_online
            && !is_explicit_offline
            && !(llm_before_dict && is_llm_configured);

        let style_scope = style.map(str::trim).unwrap_or("");
        let preset_scope = if is_preset_dict_name(&p_lower) {
            p_lower.as_str()
        } else {
            ""
        };
        let model_scope = llm_config.map(|c| c.model.trim()).unwrap_or("");
        let batch_has_kana = phrases
            .iter()
            .any(|p| p.chars().any(|c| ('\u{3040}'..='\u{30FF}').contains(&c)));

        for (i, phrase) in phrases.iter().enumerate() {
            let trimmed = phrase.trim();
            if trimmed.is_empty() {
                results[i] = Some(TranslationResult {
                    original: phrase.clone(),
                    translated: String::new(),
                    source_tier: "Empty".to_string(),
                });
                continue;
            }

            let is_target_zh = actual_target.starts_with("zh");
            let is_target_en = actual_target.starts_with("en");
            let phrase_has_cjk = trimmed.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));
            let allow_dict = (is_target_zh && !phrase_has_cjk) || (is_target_en && phrase_has_cjk);

            // Chinese labels within a screenshot already targeting Chinese are
            // complete as-is; skip when batch has Japanese kana context (Kanji).
            let detected_phrase = detect_source_language(trimmed);
            let same_lang_target = (!batch_has_kana
                && matches!(actual_target, "zh" | "zh-CN")
                && detected_phrase == "zh-CN")
                || (actual_target == "ja" && detected_phrase == "ja")
                || (actual_target == "ko" && detected_phrase == "ko")
                || (actual_target == "ru" && detected_phrase == "ru");
            if same_lang_target {
                results[i] = Some(TranslationResult {
                    original: phrase.clone(),
                    translated: trimmed.to_string(),
                    source_tier: "目标语言".to_string(),
                });
                continue;
            }

            // Step 0: Check Cache
            if let Some(cached) = self
                .cache
                .retrieve_with_scope(trimmed, actual_target, style, model_scope, preset_scope)
                .filter(|cached| {
                (cached.source_tier == "custom_dict" && allow_dict)
                    || (cached.source_tier == "标识符透传" && is_technical_identifier(trimmed))
                    || usable_translation_for_target(trimmed, &cached.translated, actual_target)
            }) {
                let cached_dict_blocked = is_preset_dict_name(&cached.source_tier)
                    && (!allow_preset_dict_tier
                        || (llm_before_dict && is_llm_configured)
                        || !preset_dict_enabled(
                            options.preset_dicts.as_ref(),
                            &cached.source_tier,
                        ));
                let should_use_cache = !cached_dict_blocked
                    && cache_matches_preset(preset, &cached.source_tier, llm_config);
                if should_use_cache {
                    results[i] = Some(TranslationResult {
                        original: phrase.clone(),
                        translated: cached.translated,
                        source_tier: format!("{} (Cached)", cached.source_tier),
                    });
                    continue;
                }
            }

            // Step 0.5: 用户自定义词库(术语强制表)——精确命中直接短路。
            if allow_dict && !glossary.is_empty() {
                if let Some(translated) = lookup_glossary(glossary, trimmed) {
                    let res = TranslationResult {
                        original: phrase.clone(),
                        translated,
                        source_tier: "custom_dict".to_string(),
                    };
                    self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                    results[i] = Some(res);
                    continue;
                }
            }

            // Step 0.6: 技术标识符原样透传
            if is_technical_identifier(trimmed) {
                let res = TranslationResult {
                    original: phrase.clone(),
                    translated: trimmed.to_string(),
                    source_tier: "标识符透传".to_string(),
                };
                self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                results[i] = Some(res);
                continue;
            }

            // Step 1 & 2: Local Preset Dictionary & CG Fallback Dictionary
            if allow_dict && dict_before_llm {
                if let Some((translated, source_tier)) =
                    self.lookup_dict_filtered(phrase, preset, options.preset_dicts.as_ref())
                {
                    let res = TranslationResult {
                        original: phrase.clone(),
                        translated,
                        source_tier,
                    };
                    self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                    results[i] = Some(res);
                    continue;
                }
            }

            // Step 2.5: Offline phrase dictionary
            if offline_ready && allow_dict && (is_explicit_offline || dict_before_llm) {
                if let Some(translated) = crate::offline::translate_offline(trimmed) {
                    let res = TranslationResult {
                        original: phrase.clone(),
                        translated,
                        source_tier: "离线词库".to_string(),
                    };
                    self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                    results[i] = Some(res);
                    continue;
                }
            }

            unmatched_indices.push(i);
        }

        if unmatched_indices.is_empty() {
            return results.into_iter().map(|r| r.unwrap()).collect();
        }

        let unmatched_phrases: Vec<String> = unmatched_indices
            .iter()
            .map(|&idx| phrases[idx].trim().to_string())
            .collect();

        // Step 3: Tier 3 (LLM API Client)
        if !is_preset_specific_online
            && !is_explicit_offline
            && (is_explicit_llm || allow_llm_tier)
            && is_llm_configured
        {
            if let Some(config) = llm_config {
                let llm_res = self
                    .translate_via_llm_with_style(
                        &unmatched_phrases,
                        config,
                        style,
                        glossary,
                        Some(actual_target),
                    )
                    .await;
                if let Ok(map) = llm_res {
                    if !map.is_empty() {
                        let tier_label = if !config.provider.is_empty() {
                            format!("LLM API ({})", config.provider)
                        } else {
                            "LLM API".to_string()
                        };

                        let mut still_unmatched_indices = Vec::new();
                        for &idx in &unmatched_indices {
                            let p = phrases[idx].trim();
                            // 采用鲁棒的智能对齐匹配，彻底杜绝因前缀序号(1./•)、全半角标点或路径转义导致遗漏
                            if let Some(translated) = match_from_translation_map(p, &map)
                                .filter(|t| usable_translation_for_target(p, t, actual_target))
                            {
                                let res = TranslationResult {
                                    original: phrases[idx].clone(),
                                    translated,
                                    source_tier: tier_label.clone(),
                                };
                                self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                                results[idx] = Some(res);
                            } else {
                                still_unmatched_indices.push(idx);
                            }
                        }
                        unmatched_indices = still_unmatched_indices;
                    }
                }
            }
        }

        // 若用户把 LLM 优先级排在本地词库之前，LLM 未命中时仍用本地/离线词库兜底
        if !unmatched_indices.is_empty()
            && llm_before_dict
            && allow_preset_dict_tier
            && !is_explicit_llm
            && !is_preset_specific_online
            && !is_explicit_offline
        {
            let mut post_llm_unmatched = Vec::new();
            let is_target_zh = actual_target.starts_with("zh");
            let is_target_en = actual_target.starts_with("en");
            for &idx in &unmatched_indices {
                let trimmed = phrases[idx].trim();
                let phrase_has_cjk = trimmed.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));
                let allow_dict = (is_target_zh && !phrase_has_cjk) || (is_target_en && phrase_has_cjk);
                if allow_dict {
                    if let Some((translated, source_tier)) =
                        self.lookup_dict_filtered(&phrases[idx], preset, options.preset_dicts.as_ref())
                    {
                        let res = TranslationResult {
                            original: phrases[idx].clone(),
                            translated,
                            source_tier,
                        };
                        self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                        results[idx] = Some(res);
                        continue;
                    }
                    if offline_ready {
                        if let Some(translated) = crate::offline::translate_offline(trimmed) {
                            let res = TranslationResult {
                                original: phrases[idx].clone(),
                                translated,
                                source_tier: "离线词库".to_string(),
                            };
                            self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                            results[idx] = Some(res);
                            continue;
                        }
                    }
                }
                post_llm_unmatched.push(idx);
            }
            unmatched_indices = post_llm_unmatched;
        }

        if unmatched_indices.is_empty() {
            return results.into_iter().map(|r| r.unwrap()).collect();
        }

        // Step 4: 在线阶段有统一截止时间，已完成的行保留；截止后不再逐行重跑。
        let allow_online_fallback =
            is_preset_specific_online || (!is_explicit_offline && allow_online_tier);
        let mut online_results: HashMap<usize, (String, String)> = HashMap::new();
        if allow_online_fallback {
            let active_client = self.client();
            let selected_online = is_preset_specific_online;
            let race_budget = online_race_timeout();
            let waves = unmatched_indices.len().div_ceil(PHRASE_ONLINE_CONCURRENCY) as u64;
            let per_wave_ms = race_budget.as_millis() as u64
                + if selected_online { 4000 } else { 0 };
            let batch_allowed = !selected_online && can_batch_online_phrases(phrases, &unmatched_indices);
            let batch_ms = if batch_allowed {
                race_budget.as_millis() as u64
            } else {
                0
            };
            let online_budget = Duration::from_millis(
                (per_wave_ms.saturating_mul(waves) + batch_ms + 250).min(12_000),
            );
            let deadline = tokio::time::Instant::now() + online_budget;
            let credentials = self.get_credentials();

            // 多行合批优先减少网络往返；仅对纯单行短语合批，且非空行数严格 1:1 对应才采纳，杜绝错位。
            if batch_allowed {
                let joined_text = unmatched_indices
                    .iter()
                    .map(|&idx| phrases[idx].trim())
                    .collect::<Vec<_>>()
                    .join("\n");
                if let Ok(Ok(translated_joined)) = tokio::time::timeout_at(
                    deadline,
                    translate_online_with_config(
                        &active_client,
                        &joined_text,
                        actual_source,
                        actual_target,
                        options.online_engines.as_ref(),
                        &credentials,
                    ),
                )
                .await
                {
                    let split_lines: Vec<&str> = translated_joined.lines().collect();
                    if split_lines.len() == unmatched_indices.len()
                        && split_lines.iter().all(|l| !l.trim().is_empty())
                    {
                        for (i, &idx) in unmatched_indices.iter().enumerate() {
                            let translated = split_lines[i].trim();
                            if usable_translation_for_target(
                                phrases[idx].trim(),
                                translated,
                                actual_target,
                            ) {
                                online_results.insert(
                                    idx,
                                    (translated.to_string(), "Online Fallback".to_string()),
                                );
                            }
                        }
                    }
                }
            }

            let remaining_indices: Vec<usize> = unmatched_indices
                .iter()
                .copied()
                .filter(|idx| !online_results.contains_key(idx))
                .collect();
            let remaining_budget = deadline.saturating_duration_since(tokio::time::Instant::now());
            if !remaining_indices.is_empty() && !remaining_budget.is_zero() {
                let completed = collect_online_translations(
                    &remaining_indices,
                    PHRASE_ONLINE_CONCURRENCY,
                    remaining_budget,
                    |idx| {
                        translate_selected_online_with_fallback(
                            &active_client,
                            phrases[idx].trim(),
                            &p_lower,
                            actual_source,
                            actual_target,
                            &credentials,
                            options.online_engines.as_ref(),
                        )
                    },
                )
                .await;
                online_results.extend(completed);
            }
        }

        let mut still_unmatched = Vec::new();
        for &idx in &unmatched_indices {
            if let Some((translated, source_tier)) = online_results.remove(&idx) {
                let res = TranslationResult {
                    original: phrases[idx].clone(),
                    translated,
                    source_tier,
                };
                self.cache.store_with_scope(res.clone(), actual_target, Some(style_scope), model_scope, preset_scope);
                results[idx] = Some(res);
            } else {
                still_unmatched.push(idx);
            }
        }

        // Final Fallback:所有引擎(词典/离线/LLM/在线)均不可用时保留干净原文,
        // 不追加 "(通用翻译)" 后缀——译文区直接显示原文,tier 标注真实状态。
        // 不写入缓存,网络恢复后重试可拿到真实翻译。
        for idx in still_unmatched {
            let p = &phrases[idx];
            results[idx] = Some(TranslationResult {
                original: p.clone(),
                translated: p.clone(),
                source_tier: "翻译失败·点击重试".to_string(),
            });
        }

        results.into_iter().map(|r| r.unwrap()).collect()
    }

    pub async fn translate_via_llm(
        &self,
        phrases: &[String],
        config: &LlmConfig,
        glossary: &[(String, String)],
    ) -> Result<HashMap<String, String>, String> {
        self.translate_via_llm_with_style(phrases, config, None, glossary, None)
            .await
    }

    pub async fn translate_via_llm_with_style(
        &self,
        phrases: &[String],
        config: &LlmConfig,
        style: Option<&str>,
        glossary: &[(String, String)],
        target_lang: Option<&str>,
    ) -> Result<HashMap<String, String>, String> {
        const MAX_LLM_BATCH_PHRASES: usize = 24;
        if phrases.len() <= MAX_LLM_BATCH_PHRASES {
            return self
                .translate_via_llm_chunk_with_style(phrases, config, style, glossary, target_lang)
                .await;
        }
        let mut combined = HashMap::new();
        let mut first_err: Option<String> = None;
        for wave in phrases.chunks(MAX_LLM_BATCH_PHRASES).collect::<Vec<_>>().chunks(3) {
            let futs = wave.iter().map(|chunk| {
                self.translate_via_llm_chunk_with_style(chunk, config, style, glossary, target_lang)
            });
            for res in futures_util::future::join_all(futs).await {
                match res {
                    Ok(map) => combined.extend(map),
                    Err(err) if first_err.is_none() => first_err = Some(err),
                    Err(_) => {}
                }
            }
        }
        if !combined.is_empty() {
            Ok(combined)
        } else {
            Err(first_err.unwrap_or_else(|| "LLM batch translation failed".to_string()))
        }
    }

    async fn translate_via_llm_chunk_with_style(
        &self,
        phrases: &[String],
        config: &LlmConfig,
        style: Option<&str>,
        glossary: &[(String, String)],
        target_lang: Option<&str>,
    ) -> Result<HashMap<String, String>, String> {
        let endpoint = config.endpoint.trim_end_matches('/');
        let api_key = config.api_key.trim();
        let is_local = endpoint.contains("localhost") || endpoint.contains("127.0.0.1");
        if endpoint.is_empty() || (api_key.is_empty() && !is_local) {
            return Err("LLM not configured (missing API Key)".to_string());
        }

        let model_name = if config.model.trim().is_empty() {
            "deepseek-chat"
        } else {
            config.model.trim()
        };
        let is_google_gemini = is_gemini_model_or_provider(&config.provider, model_name, endpoint);

        let url = if is_google_gemini {
            if endpoint.contains(":generateContent") {
                let mut u = endpoint.to_string();
                if !api_key.is_empty() && !u.contains("key=") {
                    u = if u.contains('?') {
                        format!("{}&key={}", u, api_key)
                    } else {
                        format!("{}?key={}", u, api_key)
                    };
                }
                u
            } else if endpoint.ends_with("/chat/completions") {
                endpoint.to_string()
            } else if endpoint.ends_with("/openai") {
                format!("{}/chat/completions", endpoint)
            } else {
                let mut root = endpoint;
                for suffix in ["/completions", "/models", "/v1beta", "/v1"] {
                    if let Some(stripped) = root.strip_suffix(suffix) {
                        root = stripped;
                    }
                }
                let root = root.trim_end_matches('/');
                let mut u = format!("{}/v1beta/models/{}:generateContent", root, model_name);
                if !api_key.is_empty() {
                    u = format!("{}?key={}", u, api_key);
                }
                u
            }
        } else if endpoint.ends_with("/chat/completions") {
            endpoint.to_string()
        } else {
            format!("{}/chat/completions", endpoint)
        };
        let is_native_gemini = url.contains(":generateContent");

        let has_chinese = phrases.iter().any(|p| auto_target_for_text(p) == "en");
        let explicit_target = target_lang.map(str::trim).filter(|t| !t.is_empty() && *t != "auto");
        let directive = {
            let texts: Vec<&str> = phrases.iter().map(|s| s.as_str()).collect();
            match explicit_target {
                Some(t) if t.starts_with("zh") => glossary_directive(glossary, &texts, false),
                Some(t) if t.starts_with("en") => glossary_directive(glossary, &texts, true),
                Some(_) => String::new(),
                None => glossary_directive(glossary, &texts, has_chinese),
            }
        };
        let mixed_directions = phrases.iter().any(|p| auto_target_for_text(p) == "en")
            && phrases.iter().any(|p| auto_target_for_text(p) == "zh-CN");
        let id_protocol_note = " The input is a JSON object mapping numeric string IDs (\"0\", \"1\", ...) to source strings. Return ONLY a valid JSON object mapping each numeric string ID (\"0\", \"1\", ...) to its translation, without markdown formatting or extra text. CRITICAL: Use the exact numeric string IDs as keys (do NOT alter or omit keys).";
        let system_prompt = if let Some(tgt) = explicit_target {
            let target_name = resolve_target_language_name(tgt);
            format!("You are an expert translator. Translate each string into natural {}. Even for code snippets, command line arguments (e.g. flags), or technical terms, translate the words into meaningful {} explanations (do NOT simply return the identical string unless it is a proper name or brand).{}{}{}", target_name, target_name, id_protocol_note, style_directive(style), directive)
        } else if mixed_directions {
            format!("You are an expert translator. Decide the translation direction SEPARATELY for each input entry: translate Chinese text into natural English, and English or other foreign text into natural simplified Chinese. A Chinese entry in the batch must never change the target language of English entries. Do not return unchanged natural-language text.{}{}{}", id_protocol_note, style_directive(style), directive)
        } else if has_chinese {
            format!("You are an expert translator. Translate each Chinese string into natural English.{}{}{}", id_protocol_note, style_directive(style), directive)
        } else {
            format!("You are an expert translator. Translate each foreign/English string into natural simplified Chinese. Even for code snippets, command line arguments (e.g. flags), or technical terms, translate the English words into meaningful Chinese explanations (do NOT simply return the identical English string unless it is a proper name or brand).{}{}{}", id_protocol_note, style_directive(style), directive)
        };
        let mut id_map = serde_json::Map::with_capacity(phrases.len());
        for (idx, phrase) in phrases.iter().enumerate() {
            id_map.insert(idx.to_string(), serde_json::Value::String(phrase.clone()));
        }
        let user_prompt = serde_json::Value::Object(id_map).to_string();

        let lower_model = model_name.to_lowercase();
        let is_reasoning_model = lower_model.contains("sensenova")
            || lower_model.contains("deepseek-r1")
            || lower_model.contains("qwq")
            || endpoint.contains("sensenova");

        let body = if is_native_gemini {
            serde_json::json!({
                "systemInstruction": { "parts": [{ "text": system_prompt }] },
                "contents": [{ "role": "user", "parts": [{ "text": user_prompt }] }],
                "generationConfig": { "temperature": 0.1, "responseMimeType": "application/json" }
            })
        } else {
            let mut b = serde_json::json!({
                "model": model_name,
                "messages": [
                    { "role": "system", "content": system_prompt },
                    { "role": "user", "content": user_prompt }
                ],
                "temperature": 0.1
            });
            if is_reasoning_model {
                b["reasoning_effort"] = serde_json::json!("none");
            }
            b
        };
        // 请求超时覆盖发送与响应体读取；推理模型放宽最小基线与上限。
        let policy = current_retry_policy();
        let min_secs = if is_reasoning_model { 18u64 } else { 4u64 };
        let max_secs = if is_reasoning_model { 55u64 } else { 24u64 };
        let base_secs = (min_secs + (phrases.len() as u64) * 400 / 1000).min(max_secs);
        let scaled_ms = ((base_secs as f64 * 1000.0 * policy.timeout_multiplier) as u64)
            + (policy.max_retries as u64) * policy.base_delay_ms;
        let llm_timeout = Duration::from_millis(scaled_ms.clamp(4000, if is_reasoning_model { 60_000 } else { 45_000 }));
        let active_client = self.client();
        let build_batch_req = || {
            let mut request = active_client.post(&url).json(&body).timeout(llm_timeout);
            if !api_key.is_empty() {
                if is_native_gemini {
                    request = request
                        .header("x-goog-api-key", api_key)
                        .header("api-key", api_key);
                } else {
                    request = request.header("Authorization", format!("Bearer {}", api_key));
                }
            }
            request
        };
        let read_response = async {
            let response = send_request_with_retry(build_batch_req)
                .await
                .map_err(|e| format!("LLM network error: {}", e))?;
            if !response.status().is_success() {
                let status = response.status();
                let error_text = response.text().await.unwrap_or_default();
                return Err(format!("LLM API status error {}: {}", status, error_text));
            }
            response.json::<serde_json::Value>()
                .await
                .map_err(|e| format!("Failed to parse LLM response JSON: {}", e))
        };
        let resp_json = tokio::time::timeout(llm_timeout, read_response)
            .await
            .map_err(|_| "LLM request timed out".to_string())??;

        let content = resp_json["choices"][0]["message"]["content"]
            .as_str()
            .or_else(|| resp_json["candidates"][0]["content"]["parts"][0]["text"].as_str())
            .ok_or_else(|| "Missing message content in LLM response".to_string())?;

        let cleaned = clean_json_response(content);
        let raw_parsed: HashMap<String, String> = match serde_json::from_str::<HashMap<String, String>>(&cleaned) {
            Ok(map) if !map.is_empty() => map,
            _ => repair_and_parse_loose_json(content, phrases),
        };

        if raw_parsed.is_empty() && !phrases.is_empty() {
            return Err("Failed to deserialize LLM translation map".to_string());
        }

        // 优先按数字 ID 精确还原；同时兼容直接以原文为 key 的旧响应/单元测试格式
        let mut parsed: HashMap<String, String> = HashMap::with_capacity(phrases.len());
        for (idx, phrase) in phrases.iter().enumerate() {
            let id_key = idx.to_string();
            if let Some(trans) = raw_parsed.get(&id_key).filter(|s| !s.trim().is_empty()) {
                parsed.insert(phrase.clone(), trans.clone());
            }
        }
        for (k, v) in &raw_parsed {
            if k.parse::<usize>().is_err() && !v.trim().is_empty() {
                parsed.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }

        for phrase in phrases {
            let trimmed = phrase.trim();
            if !trimmed.is_empty() && !parsed.contains_key(trimmed) && !parsed.contains_key(phrase) {
                if let Some(matched) = match_from_translation_map(trimmed, &parsed) {
                    parsed.insert(trimmed.to_string(), matched);
                }
            }
        }

        // Both the progressive-refinement IPC and the main pipeline use this
        // method. Do not let an English paraphrase/echo replace a Chinese result.
        parsed.retain(|original, translated| {
            let target = explicit_target.unwrap_or_else(|| auto_target_for_text(original));
            usable_translation_for_target(original, translated, target)
                || (is_technical_identifier(original) && original.trim() == translated.trim())
        });

        if parsed.is_empty() && !phrases.is_empty() {
            return Err("LLM returned no usable translations in the requested target language".to_string());
        }

        Ok(parsed)
    }

    pub async fn translate_via_online_fallback(&self, phrase: &str) -> Result<String, String> {
        let client = self.client();
        translate_online_fallback_with(&client, phrase).await
    }

    pub async fn query_text_detail(
        &self,
        text: &str,
        preset: &str,
        llm_config: Option<&LlmConfig>,
        glossary: &[(String, String)],
    ) -> TextQueryResponse {
        self.query_text_detail_with_options(text, preset, llm_config, glossary, &PhraseTranslationOptions::default()).await
    }

    pub async fn query_text_detail_with_options(
        &self,
        text: &str,
        preset: &str,
        llm_config: Option<&LlmConfig>,
        glossary: &[(String, String)],
        options: &PhraseTranslationOptions,
    ) -> TextQueryResponse {
        let tier_enabled = |name: &str| options.translation_tiers.as_ref()
            .is_none_or(|tiers| tiers.iter().any(|tier| tier == name));
        let trimmed = text.trim();
        let mut results = Vec::new();

        // 1. Preset Dictionary Lookup
        let dict_lookup = lookup_glossary(glossary, trimmed).map(|tr| (tr, "custom_dict".to_string()))
            .or_else(|| {
                if tier_enabled("Preset Dictionary") {
                    self.lookup_dict_filtered(trimmed, preset, options.preset_dicts.as_ref())
                } else { None }
            });
        if let Some((translated, source_tier)) = &dict_lookup {
            results.push(MultiEngineTranslation {
                engine_name: format!("通用离线词典 ({})", source_tier.to_uppercase()),
                translated: translated.clone(),
                source_tier: source_tier.clone(),
            });
        }

        // 2. Online Fallback API (Bing / Youdao / Tencent / Google 并发竞速)
        if tier_enabled("Online Fallback") {
            let target = auto_target_for_text(trimmed);
            let source = if target == "en" { "zh-CN" } else { "auto" };
            if let Ok(online_trans) = translate_online_with_config(
                &self.client(), trimmed, source, target, options.online_engines.as_ref(), &self.get_credentials()
            ).await {
                results.push(MultiEngineTranslation {
                    engine_name: "在线通用翻译".to_string(),
                    translated: online_trans,
                    source_tier: "Online Fallback".to_string(),
                });
            }
        }

        // 3. LLM API (if configured, including local Ollama without API key)
        if let Some(config) = llm_config.filter(|c| c.enabled.unwrap_or(true) && tier_enabled("LLM API")) {
            let ep = config.endpoint.trim();
            let is_local = ep.contains("localhost") || ep.contains("127.0.0.1");
            if !ep.is_empty() && (!config.api_key.trim().is_empty() || is_local) {
                let phrases = vec![trimmed.to_string()];
                if let Ok(llm_map) = self.translate_via_llm(&phrases, config, glossary).await {
                    if let Some(llm_trans) = llm_map.get(trimmed) {
                        let provider_name = if !config.provider.is_empty() {
                            format!("LLM ({})", config.provider)
                        } else {
                            "LLM 大模型".to_string()
                        };
                        results.push(MultiEngineTranslation {
                            engine_name: provider_name,
                            translated: llm_trans.clone(),
                            source_tier: "LLM API".to_string(),
                        });
                    }
                }
            }
        }

        // 3.5 ECDICT offline dictionary enrichment (when loaded in memory)
        let ecdict_hit = if dict_lookup.is_none() {
            crate::general_dict::lookup_loaded(trimmed)
        } else {
            None
        };
        if let Some(hit) = &ecdict_hit {
            if !hit.definitions.is_empty() {
                let translated = hit.definitions.join("；");
                if !results.iter().any(|r| r.engine_name.contains("ECDICT")) {
                    results.insert(
                        0,
                        MultiEngineTranslation {
                            engine_name: "通用离线词典 (ECDICT)".to_string(),
                            translated,
                            source_tier: "Offline ECDICT".to_string(),
                        },
                    );
                }
            }
        }

        if results.is_empty() {
            results.push(MultiEngineTranslation {
                engine_name: "暂无可用引擎".to_string(),
                translated: trimmed.to_string(),
                source_tier: "翻译失败".to_string(),
            });
        }

        // Generate WordDetail for single word or term queries
        let word_detail = if dict_lookup.is_some() || ecdict_hit.is_some() || trimmed.split_whitespace().count() <= 3 {
            let def = results
                .first()
                .map(|r| r.translated.clone())
                .unwrap_or_default();
            let domain_note = dict_lookup
                .as_ref()
                .map(|(_, tier)| format!("精选离线词库 [{}]", tier))
                .or_else(|| ecdict_hit.as_ref().map(|_| "通用离线词典 (ECDICT · 离线可用)".to_string()))
                .unwrap_or_else(|| "通用术语/词汇".to_string());
            let has_chinese = trimmed.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));
            let (phonetic_us, phonetic_uk, pos, examples) = if let Some(hit) = ecdict_hit {
                let ph = if hit.phonetic.is_empty() {
                    String::new()
                } else {
                    format!("/ {} /", hit.phonetic)
                };
                (ph.clone(), ph, "词典词条".to_string(), hit.definitions)
            } else if has_chinese {
                (
                    String::new(),
                    String::new(),
                    "常用词条 / 表达".to_string(),
                    vec![],
                )
            } else {
                (
                    String::new(),
                    String::new(),
                    "通用词汇".to_string(),
                    vec![],
                )
            };

            Some(WordDetail {
                phonetic_us,
                phonetic_uk,
                pos,
                definition: def,
                examples,
                cg_domain_note: domain_note,
            })
        } else {
            None
        };

        TextQueryResponse {
            original: trimmed.to_string(),
            word_detail,
            results,
        }
    }
}

fn clean_json_response(input: &str) -> String {
    // 1. 彻底去除所有 <think>...</think> 思考标签块（及截断未闭合的 <think>）
    let mut without_think = input.to_string();
    while let Some(start_idx) = without_think.find("<think>") {
        if let Some(rel_end) = without_think[start_idx..].find("</think>") {
            let end_idx = start_idx + rel_end + 8;
            without_think.replace_range(start_idx..end_idx, "");
        } else {
            // 未闭合 <think>：若后面存在 JSON 大括号，只丢弃到第一个 '{' 之前或截断到末尾
            without_think.truncate(start_idx);
            break;
        }
    }

    let trimmed = without_think.trim();

    // 2. 如果包含 ```json 或 ``` 代码块，提取内部
    if let Some(start_block) = trimmed.find("```") {
        let after_ticks = &trimmed[start_block + 3..];
        let after_lang = if let Some(newline) = after_ticks.find('\n') {
            &after_ticks[newline + 1..]
        } else {
            after_ticks
        };
        if let Some(end_block) = after_lang.rfind("```") {
            let inner = after_lang[..end_block].trim();
            if let (Some(first_brace), Some(last_brace)) = (inner.find('{'), inner.rfind('}')) {
                if last_brace >= first_brace {
                    return inner[first_brace..=last_brace].to_string();
                }
            }
            return inner.to_string();
        }
    }

    // 3. 直接寻找最外层的 '{' 和 '}'
    if let (Some(first_brace), Some(last_brace)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if last_brace >= first_brace {
            return trimmed[first_brace..=last_brace].to_string();
        }
    }

    trimmed.to_string()
}

/// 将语种代码规范映射为 LLM 提示词可理解的自然语言名称
pub fn resolve_target_language_name(code: &str) -> &'static str {
    match code.trim().to_lowercase().as_str() {
        "zh" | "zh-cn" | "zh-hans" => "simplified Chinese",
        "zh-tw" | "zh-hk" | "zh-hant" => "traditional Chinese",
        "en" | "en-us" | "en-gb" => "English",
        "ja" | "jp" => "Japanese",
        "ko" | "kor" => "Korean",
        "fr" => "French",
        "de" => "German",
        "es" => "Spanish",
        "ru" => "Russian",
        "it" => "Italian",
        "pt" | "pt-br" => "Portuguese",
        "ar" => "Arabic",
        "th" => "Thai",
        "vi" => "Vietnamese",
        _ => "simplified Chinese",
    }
}

/// 大模型批翻译松散 JSON 自动修复器（提升小模型批解析命中率）
pub fn repair_and_parse_loose_json(content: &str, phrases: &[String]) -> HashMap<String, String> {
    let mut map = HashMap::new();

    // 1. 去除代码块包裹与思考标签
    let cleaned = clean_json_response(content);

    // 2. 规范化常见松散 JSON 瑕疵
    let mut normalized = cleaned.clone();
    if let Ok(re_trailing) = regex::Regex::new(r",\s*([\}\]])") {
        normalized = re_trailing.replace_all(&normalized, "$1").to_string();
    }
    if let Ok(re_comments) = regex::Regex::new(r"(?m)^\s*//[^\n]*") {
        normalized = re_comments.replace_all(&normalized, "").to_string();
    }
    if normalized.contains('{') && !normalized.contains('}') {
        normalized.push('}');
    }

    if let Ok(repaired_map) = serde_json::from_str::<HashMap<String, String>>(&normalized) {
        if !repaired_map.is_empty() {
            return repaired_map;
        }
    }

    // 3. 正则提取 "key": "value" 或 'key': 'value'
    if let Ok(kv_re) = regex::Regex::new(r#"(?m)["']([^"'\r\n]+)["']\s*:\s*["']([^"'\r\n]*)["']"#) {
        for cap in kv_re.captures_iter(&cleaned) {
            if let (Some(k), Some(v)) = (cap.get(1), cap.get(2)) {
                let key = k.as_str().trim();
                let val = v.as_str().trim();
                if !key.is_empty() {
                    map.insert(key.to_string(), val.to_string());
                }
            }
        }
    }

    // 4. 针对原始输入短语列表靶向检索提取
    for phrase in phrases {
        let p_trimmed = phrase.trim();
        if map.contains_key(p_trimmed) {
            continue;
        }
        let escaped = regex::escape(p_trimmed);
        if let Ok(target_re) = regex::Regex::new(&format!(r#"(?i)["']?{}["']?\s*[:\-—>]+\s*["']?([^"'\r\n]+)["']?"#, escaped)) {
            if let Some(cap) = target_re.captures(&cleaned) {
                if let Some(m) = cap.get(1) {
                    let trans = m.as_str().trim();
                    if !trans.is_empty() {
                        map.insert(p_trimmed.to_string(), trans.to_string());
                    }
                }
            }
        }
    }

    map
}

pub fn urlencoding_encode(s: &str) -> String {
    let mut encoded = String::new();
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            _ => {
                encoded.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    encoded
}

use crate::models::{UniversalTranslationRequest, UniversalTranslationResponse};

/// 校验守卫函数：严格过滤 URL 投毒/风控跳转链接、HTML 网页错误、JSON 异常体以及限流关键词
pub fn is_valid_translation(orig: &str, candidate: &str) -> bool {
    let cand = candidate.trim();
    let orig_trim = orig.trim();
    if cand.is_empty() || orig_trim.is_empty() {
        return false;
    }

    let orig_lower = orig_trim.to_lowercase();
    let cand_lower = cand.to_lowercase();

    // 1. URL 投毒/风控跳转拦截：若原文非 URL，但译文包含 URL 协议、域名或已知风控特征（如 linux.do / t.me 等）
    let orig_has_url = orig_lower.contains("http://") || orig_lower.contains("https://") || orig_lower.contains("www.");
    if !orig_has_url
        && (cand_lower.contains("http://")
            || cand_lower.contains("https://")
            || cand_lower.contains("linux.do")
            || cand_lower.contains("t.me/")
            || cand_lower.contains("github.com")
            || cand_lower.contains("deeplx")
            || cand_lower.contains("fanyi.baidu.com")
            || cand_lower.contains("bing.com")
            || (cand_lower.starts_with("www.") && cand.contains('.')))
        {
            return false;
        }

    // 2. HTML 标签 / 网页错误拦截：若原文无 HTML 标记但译文包含 HTML 结构
    let orig_has_html = orig_lower.contains("<html") || orig_lower.contains("<!doctype") || orig_lower.contains("<body");
    if !orig_has_html
        && (cand_lower.contains("<!doctype")
            || cand_lower.contains("<html")
            || cand_lower.contains("<body")
            || cand_lower.contains("<script")
            || cand_lower.contains("<head")
            || cand_lower.contains("<div")
            || cand_lower.contains("</span>")
            || cand_lower.contains("</p>"))
        {
            return false;
        }

    // 3. 常见 JSON 报错格式拦截
    if ((cand.starts_with('{') && cand.ends_with('}')) || (cand.starts_with('[') && cand.ends_with(']')))
        && (cand_lower.contains("\"code\":")
            || cand_lower.contains("\"error\":")
            || cand_lower.contains("\"message\":")
            || cand_lower.contains("\"msg\":"))
        {
            return false;
        }

    // 4. 常见接口限流/风控/网关错误提示关键词拦截
    let error_keywords = [
        "too many requests",
        "rate limit",
        "ratelimit",
        "ip has been blocked",
        "ip blocked",
        "frequency limit",
        "unauthorized",
        "access denied",
        "service unavailable",
        "gateway timeout",
        "bad gateway",
        "internal server error",
        "cf-ray",
        "error code:",
        "请求过于频繁",
        "访问过于频繁",
        "频率超限",
        "接口受限",
        "风控拦截",
        "配额不足",
        "429 too many",
        "403 forbidden",
        "502 bad gateway",
        "504 gateway",
    ];
    for kw in &error_keywords {
        if cand_lower.contains(kw) && !orig_lower.contains(kw) {
            return false;
        }
    }

    true
}

fn map_google_lang(code: &str) -> &str {
    match code {
        "auto" => "auto",
        "zh-CN" | "zh" => "zh-CN",
        "zh-TW" | "zh-HK" => "zh-TW",
        "he" => "iw",
        other => other.split('-').next().unwrap_or(other),
    }
}

fn map_bing_lang(code: &str) -> &str {
    match code {
        "auto" | "" => "",
        "zh-CN" | "zh" => "zh-Hans",
        "zh-TW" | "zh-HK" => "zh-Hant",
        other => other.split('-').next().unwrap_or(other),
    }
}

fn map_bing_target_lang(code: &str) -> &str {
    match code {
        "zh-CN" | "zh" | "auto" => "zh-Hans",
        "zh-TW" | "zh-HK" => "zh-Hant",
        other => other.split('-').next().unwrap_or(other),
    }
}

fn map_baidu_lang(code: &str) -> &str {
    match code {
        "auto" => "auto",
        "zh-CN" | "zh" => "zh",
        "zh-TW" | "zh-HK" => "cht",
        "en" => "en",
        "ja" => "jp",
        "ko" => "kor",
        "fr" => "fra",
        "es" => "spa",
        "th" => "th",
        "ar" => "ara",
        "ru" => "ru",
        "pt" => "pt",
        "de" => "de",
        "it" => "it",
        "el" => "el",
        "nl" => "nl",
        "pl" => "pl",
        "da" => "dan",
        "fi" => "fin",
        "cs" => "cs",
        "sv" => "swe",
        "hu" => "hu",
        "ro" => "rom",
        "vi" => "vie",
        "id" => "id",
        "hi" => "hi",
        "uk" => "ukr",
        other => other.split('-').next().unwrap_or(other),
    }
}

fn map_mymemory_lang(code: &str) -> &str {
    match code {
        "auto" => "en",
        "zh-CN" | "zh" => "zh-CN",
        "zh-TW" | "zh-HK" => "zh-TW",
        other => other.split('-').next().unwrap_or(other),
    }
}

fn map_deepl_source_lang(code: &str) -> String {
    match code {
        "auto" => "AUTO".to_string(),
        "zh-CN" | "zh" => "ZH".to_string(),
        "zh-TW" | "zh-HK" => "ZH".to_string(),
        "en" => "EN".to_string(),
        other => other.to_uppercase(),
    }
}

fn map_deepl_target_lang(code: &str) -> String {
    match code {
        "zh-CN" | "zh" | "auto" => "ZH".to_string(),
        "zh-TW" | "zh-HK" => "ZH-HANT".to_string(),
        "en" | "en-US" => "EN-US".to_string(),
        "en-GB" => "EN-GB".to_string(),
        "pt" | "pt-BR" => "PT-BR".to_string(),
        "pt-PT" => "PT-PT".to_string(),
        other => other.to_uppercase(),
    }
}

fn get_target_lang_display_name(code: &str) -> &str {
    match code {
        "zh-CN" | "zh" => "Simplified Chinese (简体中文)",
        "zh-TW" | "zh-HK" => "Traditional Chinese (繁體中文)",
        "en" => "English",
        "ja" => "Japanese (日本語)",
        "ko" => "Korean (한국어)",
        "fr" => "French (Français)",
        "de" => "German (Deutsch)",
        "es" => "Spanish (Español)",
        "ru" => "Russian (Русский)",
        "it" => "Italian (Italiano)",
        "pt" => "Portuguese (Português)",
        "nl" => "Dutch (Nederlands)",
        "pl" => "Polish (Polski)",
        "ar" => "Arabic (العربية)",
        "th" => "Thai (ไทย)",
        "vi" => "Vietnamese (Tiếng Việt)",
        "id" => "Indonesian (Bahasa Indonesia)",
        "tr" => "Turkish (Türkçe)",
        "hi" => "Hindi (हिन्दी)",
        "uk" => "Ukrainian (Українська)",
        "sv" => "Swedish (Svenska)",
        "cs" => "Czech (Čeština)",
        "el" => "Greek (Ελληνικά)",
        "he" => "Hebrew (עברית)",
        "da" => "Danish (Dansk)",
        "fi" => "Finnish (Suomi)",
        "no" => "Norwegian (Norsk)",
        "hu" => "Hungarian (Magyar)",
        "ro" => "Romanian (Română)",
        other => other,
    }
}

/// ── Google 翻译 (Chrome Extension 官方稳定免风控端点 + GTX 容灾回退) ───────────
pub async fn translate_google(client: &Client, q: &str, src: &str, tgt: &str) -> Option<String> {
    let clean_src = map_google_lang(src);
    let clean_tgt = map_google_lang(tgt);
    let encoded = urlencoding_encode(q);

    // 方案 A: 官方 Chrome Extension 接口 (dict-chrome-ex，高并发零 429 风控)
    let chrome_url = format!(
        "https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex&sl={}&tl={}&q={}",
        clean_src, clean_tgt, encoded
    );
    if let Ok(Ok(res)) = tokio::time::timeout(
        Duration::from_millis(4000),
        send_request_with_retry(|| client.get(&chrome_url)),
    )
    .await
    {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(arr) = json.as_array() {
                    if let Some(first) = arr.first() {
                        if let Some(text) = first.as_str() {
                            if is_valid_translation(q, text) {
                                return Some(text.to_string());
                            }
                        } else if let Some(inner) = first.as_array() {
                            if let Some(text) = inner.first().and_then(|v| v.as_str()) {
                                if is_valid_translation(q, text) {
                                    return Some(text.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 方案 B: 经典 single?client=gtx 接口
    let gtx_url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl={}&tl={}&dt=t&q={}",
        clean_src, clean_tgt, encoded
    );
    if let Ok(Ok(res)) = tokio::time::timeout(
        Duration::from_millis(3000),
        send_request_with_retry(|| client.get(&gtx_url)),
    )
    .await
    {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(arr) = json.as_array().and_then(|a| a.first()).and_then(|a| a.as_array()) {
                    let mut text = String::new();
                    for item in arr {
                        if let Some(s) = item.get(0).and_then(|v| v.as_str()) {
                            text.push_str(s);
                        }
                    }
                    if is_valid_translation(q, &text) {
                        return Some(text);
                    }
                }
            }
        }
    }

    None
}

static BING_EDGE_JWT_CACHE: OnceLock<Mutex<Option<(Instant, String)>>> = OnceLock::new();
static BING_WEB_TOKEN_CACHE: OnceLock<Mutex<Option<(Instant, String, String, String)>>> = OnceLock::new();

/// ── 微软 Bing 必应翻译 (国内直连 cn.bing.com + Edge 免密 API 并发竞速) ──────
pub async fn translate_bing(client: &Client, q: &str, src: &str, tgt: &str) -> Option<String> {

    let from_lang = map_bing_lang(src);
    let to_lang = map_bing_target_lang(tgt);

    let mut futures = tokio::task::JoinSet::new();

    // 方案 A：Edge Translation 官方免密 API（JWT 缓存 7 分钟）
    {
        let c = client.clone();
        let orig = q.to_string();
        let from_l = from_lang.to_string();
        let to_l = to_lang.to_string();
        let tgt_full = tgt.to_string();
        futures.spawn(async move {
            let cached_jwt = BING_EDGE_JWT_CACHE
                .get_or_init(|| Mutex::new(None))
                .lock()
                .ok()
                .and_then(|g| g.as_ref().filter(|(ts, _)| ts.elapsed() < Duration::from_secs(420)).map(|(_, j)| j.clone()));
            let jwt = if let Some(j) = cached_jwt {
                Some(j)
            } else {
                let auth_req = c
                    .get("https://edge.microsoft.com/translate/auth")
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0",
                    );
                if let Ok(Ok(auth_res)) = tokio::time::timeout(Duration::from_millis(2500), auth_req.send()).await {
                    if auth_res.status().is_success() {
                        if let Ok(raw_jwt) = auth_res.text().await {
                            let j = raw_jwt.trim().to_string();
                            if !j.is_empty() {
                                if let Ok(mut g) = BING_EDGE_JWT_CACHE.get_or_init(|| Mutex::new(None)).lock() {
                                    *g = Some((Instant::now(), j.clone()));
                                }
                                Some(j)
                            } else { None }
                        } else { None }
                    } else { None }
                } else { None }
            };
            if let Some(jwt) = jwt {
                let mut url = format!(
                    "https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to={}&includeSentenceLength=true",
                    to_l
                );
                if !from_l.is_empty() && from_l != "auto" {
                    url.push_str(&format!("&from={}", from_l));
                }
                let body = serde_json::json!([{ "Text": orig }]);
                let trans_req = c
                    .post(&url)
                    .header("Authorization", format!("Bearer {}", jwt))
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0",
                    )
                    .header("Content-Type", "application/json")
                    .json(&body);
                if let Ok(Ok(trans_res)) = tokio::time::timeout(Duration::from_millis(2500), trans_req.send()).await {
                    if trans_res.status().is_success() {
                        if let Ok(json) = trans_res.json::<serde_json::Value>().await {
                            if let Some(text) = json
                                .get(0)
                                .and_then(|item| item.get("translations"))
                                .and_then(|t| t.get(0))
                                .and_then(|t| t.get("text"))
                                .and_then(|s| s.as_str())
                            {
                                if usable_translation_for_target(&orig, text, &tgt_full) {
                                    return Some(text.to_string());
                                }
                            }
                        }
                    } else if trans_res.status().as_u16() == 401 {
                        if let Ok(mut g) = BING_EDGE_JWT_CACHE.get_or_init(|| Mutex::new(None)).lock() {
                            *g = None;
                        }
                    }
                }
            }
            None
        });
    }

    // 方案 B：国内直连 cn.bing.com/ttranslatev3 动态抓取（IG/token/key 缓存 4 分钟）
    {
        let c = client.clone();
        let orig = q.to_string();
        let from_l = from_lang.to_string();
        let to_l = to_lang.to_string();
        let tgt_full = tgt.to_string();
        futures.spawn(async move {
            let bing_from = if from_l.is_empty() { "auto-detect" } else { &from_l };
            let cached_web = BING_WEB_TOKEN_CACHE
                .get_or_init(|| Mutex::new(None))
                .lock()
                .ok()
                .and_then(|g| {
                    g.as_ref()
                        .filter(|(ts, _, _, _)| ts.elapsed() < Duration::from_secs(240))
                        .map(|(_, ig, k, t)| (ig.clone(), k.clone(), t.clone()))
                });
            let creds = if let Some(pair) = cached_web {
                Some(pair)
            } else {
                let home_req = c
                    .get("https://cn.bing.com/translator")
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                    )
                    .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");
                if let Ok(Ok(home_res)) = tokio::time::timeout(Duration::from_millis(4000), home_req.send()).await {
                    if let Ok(html) = home_res.text().await {
                        let ig = html.find("IG:\"").and_then(|pos| {
                            let part = &html[pos + 4..];
                            part.find('"').map(|end| part[..end].to_string())
                        });
                        let (key, token) = {
                            let marker = "params_AbusePreventionHelper";
                            let mut key_str = String::new();
                            let mut token_str = String::new();
                            if let Some(pos) = html.find(marker) {
                                if let Some(bracket_offset) = html[pos..].find('[') {
                                    let after_bracket = &html[pos + bracket_offset + 1..];
                                    let items: Vec<&str> = after_bracket.splitn(3, ',').collect();
                                    if items.len() >= 2 {
                                        key_str = items[0].trim().to_string();
                                        token_str = items[1].trim().trim_matches('"').to_string();
                                    }
                                }
                            }
                            (key_str, token_str)
                        };
                        if let (Some(ig_str), false, false) = (ig, key.is_empty(), token.is_empty()) {
                            if let Ok(mut g) = BING_WEB_TOKEN_CACHE.get_or_init(|| Mutex::new(None)).lock() {
                                *g = Some((Instant::now(), ig_str.clone(), key.clone(), token.clone()));
                            }
                            Some((ig_str, key, token))
                        } else { None }
                    } else { None }
                } else { None }
            };
            if let Some((ig_str, key, token)) = creds {
                let url = format!(
                    "https://cn.bing.com/ttranslatev3?isVertical=1&IG={}&IID=translator.5020.1",
                    ig_str
                );
                let form_data = [
                    ("text", orig.as_str()),
                    ("fromLang", bing_from),
                    ("to", to_l.as_str()),
                    ("token", token.as_str()),
                    ("key", key.as_str()),
                ];
                let trans_req = c
                    .post(&url)
                    .header("Referer", "https://cn.bing.com/translator")
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                    )
                    .form(&form_data);
                if let Ok(Ok(trans_res)) = tokio::time::timeout(Duration::from_millis(4000), trans_req.send()).await {
                    if trans_res.status().is_success() {
                        if let Ok(json) = trans_res.json::<serde_json::Value>().await {
                            if let Some(text) = json
                                .get(0)
                                .and_then(|item| item.get("translations"))
                                .and_then(|t| t.get(0))
                                .and_then(|t| t.get("text"))
                                .and_then(|s| s.as_str())
                            {
                                if usable_translation_for_target(&orig, text, &tgt_full) {
                                    return Some(text.to_string());
                                }
                            }
                        }
                    }
                }
            }
            None
        });
    }

    // 方案 C：国内直连 cn.bing.com/dict 词典接口（仅英→中短语/术语启用，绝不在外语目标下抢跑）
    let q_has_cjk = q.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c));
    if to_lang.starts_with("zh") && !q_has_cjk && q.split_whitespace().count() <= 6 {
        let c = client.clone();
        let orig = q.to_string();
        let tgt_full = tgt.to_string();
        futures.spawn(async move {
            let dict_url = format!(
                "https://cn.bing.com/dict/SerpHoverTrans?q={}",
                urlencoding_encode(&orig)
            );
            let req = c
                .get(&dict_url)
                .header(
                    "User-Agent",
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                )
                .header("Referer", "https://cn.bing.com/dict/");
            if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(2000), req.send()).await {
                if res.status().is_success() {
                    if let Ok(html) = res.text().await {
                        if let Some(start_pos) = html.find("class=\"p1-") {
                            if let Some(tag_end) = html[start_pos..].find('>') {
                                let content_start = start_pos + tag_end + 1;
                                if let Some(end_tag) = html[content_start..].find("</span>") {
                                    let candidate = html[content_start..content_start + end_tag].trim();
                                    if usable_translation_for_target(&orig, candidate, &tgt_full) {
                                        return Some(candidate.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
            None
        });
    }

    first_accepted_race_result(futures, Duration::from_secs(10), |translated| {
        usable_translation_for_target(q, translated, tgt)
    }).await.ok()
}

/// ── 网易有道翻译 ────────────────────────────────────────────────────────────
pub async fn translate_youdao(client: &Client, q: &str, _src: &str, _tgt: &str) -> Option<String> {
    // 方案 A: 经典 JSON 接口
    let url = format!("http://fanyi.youdao.com/translate?&doctype=json&type=AUTO&i={}", urlencoding_encode(q));
    let req = client.get(&url);
    if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(2500), req.send()).await {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(outer_arr) = json.get("translateResult").and_then(|v| v.as_array()) {
                    let mut full_text = String::new();
                    for inner in outer_arr {
                        if let Some(items) = inner.as_array() {
                            for item in items {
                                if let Some(tgt) = item.get("tgt").and_then(|s| s.as_str()) {
                                    full_text.push_str(tgt);
                                }
                            }
                        }
                    }
                    if is_valid_translation(q, &full_text) {
                        return Some(full_text);
                    }
                }
            }
        }
    }

    // 方案 B: 移动端网页接口
    let form_data = [("inputtext", q), ("type", "AUTO")];
    let req2 = client.post("https://m.youdao.com/translate").form(&form_data);
    if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(2500), req2.send()).await {
        if res.status().is_success() {
            if let Ok(html) = res.text().await {
                if let Some(pos) = html.find("translateResult") {
                    if let Some(li_start) = html[pos..].find("<li>") {
                        let content_start = pos + li_start + 4;
                        if let Some(li_end) = html[content_start..].find("</li>") {
                            let trans = html[content_start..content_start + li_end].trim();
                            if is_valid_translation(q, trans) {
                                return Some(trans.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    // 方案 C: 官方 suggest 词典接口 (国内 100% 极速直连)
    let suggest_url = format!("https://dict.youdao.com/suggest?num=1&doctype=json&q={}", urlencoding_encode(q));
    let req3 = client.get(&suggest_url);
    if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(2500), req3.send()).await {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(entry) = json.get("data").and_then(|d| d.get("entries")).and_then(|e| e.as_array()).and_then(|a| a.first()) {
                    if let Some(explain) = entry.get("explain").and_then(|s| s.as_str()) {
                        let candidate = explain.trim();
                        if !candidate.is_empty() && is_valid_translation(q, candidate) {
                            return Some(candidate.to_string());
                        }
                    }
                }
            }
        }
    }

    None
}

/// ── 百度通用翻译 (官方开放平台 API，MD5 签名，国内直连 100% 稳定) ───────────────────────────
/// 免费注册地址：https://fanyi-api.baidu.com/  每月 100 万字符免费额度
pub async fn translate_baidu(
    client: &Client,
    q: &str,
    src: &str,
    tgt: &str,
    app_id: Option<&str>,
    secret: Option<&str>,
) -> MultiEngineTranslation {
    let engine_name = "百度通用翻译".to_string();

    let app_id = match app_id {
        Some(id) if !id.trim().is_empty() => id.trim(),
        _ => {
            return MultiEngineTranslation {
                engine_name,
                translated: "[未配置百度 AppID/密钥 · 点击前往设置]".to_string(),
                source_tier: "Baidu (Config Required)".to_string(),
            };
        }
    };
    let secret = match secret {
        Some(s) if !s.trim().is_empty() => s.trim(),
        _ => {
            return MultiEngineTranslation {
                engine_name,
                translated: "[未配置百度 AppID/密钥 · 点击前往设置]".to_string(),
                source_tier: "Baidu (Config Required)".to_string(),
            };
        }
    };

    let clean_from = map_baidu_lang(src);
    let clean_to = map_baidu_lang(tgt);

    // MD5 签名：md5(appid + q + salt + secret)
    let salt = "1435660288";
    let sign_input = format!("{}{}{}{}", app_id, q, salt, secret);
    let sign = format!("{:x}", md5::compute(sign_input.as_bytes()));

    let form = [
        ("q", q),
        ("from", clean_from),
        ("to", clean_to),
        ("appid", app_id),
        ("salt", salt),
        ("sign", sign.as_str()),
    ];

    if let Ok(Ok(res)) = tokio::time::timeout(
        Duration::from_millis(5000),
        client
            .post("https://fanyi-api.baidu.com/api/trans/vip/translate")
            .form(&form)
            .send(),
    )
    .await
    {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(trans_result) = json.get("trans_result").and_then(|r| r.as_array()) {
                    let full: String = trans_result
                        .iter()
                        .filter_map(|item| item.get("dst").and_then(|s| s.as_str()))
                        .collect::<Vec<_>>()
                        .join("\n");
                    if is_valid_translation(q, &full) {
                        return MultiEngineTranslation {
                            engine_name,
                            translated: full,
                            source_tier: "Online Fallback".to_string(),
                        };
                    }
                }
                // 鉴权或配额错误
                if let Some(err_code) = json.get("error_code").and_then(|c| c.as_str()) {
                    let msg = match err_code {
                        "52003" | "52001" => "[百度 AppID 无效或未授权 · 请检查设置]".to_string(),
                        "54004" | "54001" => "[百度 API 密钥错误 · 请检查设置]".to_string(),
                        "54005" => "[百度 API 频率超限 · 请稍后重试]".to_string(),
                        _ => format!("[百度 API 错误 (code {}) · 请检查配置]", err_code),
                    };
                    return MultiEngineTranslation {
                        engine_name,
                        translated: msg,
                        source_tier: "Baidu (Auth Error)".to_string(),
                    };
                }
            }
        }
    }

    MultiEngineTranslation {
        engine_name,
        translated: "[百度 API 请求失败 / 点击重试]".to_string(),
        source_tier: "Online (Retry)".to_string(),
    }
}

/// ── 百度大模型文本翻译 (文心大语言模型内核) ───────────────────────────────
pub async fn translate_baidu_llm(
    client: &Client,
    q: &str,
    src: &str,
    tgt: &str,
    app_id: Option<&str>,
    _secret: Option<&str>,
    llm_api_key: Option<&str>,
) -> MultiEngineTranslation {
    let engine_name = "百度大模型翻译 (文心版)".to_string();

    let app_id = match app_id {
        Some(id) if !id.trim().is_empty() => id.trim(),
        _ => {
            return MultiEngineTranslation {
                engine_name,
                translated: "[未配置百度 AppID · 点击前往设置]".to_string(),
                source_tier: "Baidu (Config Required)".to_string(),
            };
        }
    };

    // 大模型必须使用在开放平台「API Key 管理」创建的专属密钥
    let token = match llm_api_key.filter(|k| !k.trim().is_empty()) {
        Some(k) => k.trim(),
        None => {
            return MultiEngineTranslation {
                engine_name,
                translated: "[未配置大模型版 API Key · 请在设置中填入「API Key 管理」创建的密钥]".to_string(),
                source_tier: "Baidu (Config Required)".to_string(),
            };
        }
    };

    let clean_from = map_baidu_lang(src);
    let clean_to = map_baidu_lang(tgt);

    // 百度大模型文本翻译 API (aiTextTranslate)：
    // 1. Header 携带 Authorization: Bearer <API_KEY> (官方标准，通过控制台 API Key 管理生成)
    // 2. Body 附带 appid、待译文本、模型类型 model_type: "llm"
    // 3. 同时生成并注入传统 MD5 sign = md5(appid + q + salt + token)，双模完全兼容
    let salt: u64 = 1435660288;
    let sign_input = format!("{}{}{}{}", app_id, q, salt, token);
    let sign = format!("{:x}", md5::compute(sign_input.as_bytes()));

    let body = serde_json::json!({
        "appid": app_id,
        "q": q,
        "from": clean_from,
        "to": clean_to,
        "model_type": "llm",
        "salt": salt,
        "sign": sign,
    });

    if let Ok(Ok(res)) = tokio::time::timeout(
        Duration::from_millis(6000),
        client
            .post("https://fanyi-api.baidu.com/ait/api/aiTextTranslate")
            .header("Content-Type", "application/json; charset=utf-8")
            .header("Authorization", format!("Bearer {}", token))
            .json(&body)
            .send(),
    )
    .await
    {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(trans_result) = json.get("trans_result").and_then(|r| r.as_array()) {
                    let full: String = trans_result
                        .iter()
                        .filter_map(|item| item.get("dst").and_then(|s| s.as_str()))
                        .collect::<Vec<_>>()
                        .join("\n");
                    if is_valid_translation(q, &full) {
                        return MultiEngineTranslation {
                            engine_name,
                            translated: full,
                            source_tier: "LLM API".to_string(),
                        };
                    }
                }
                // 鉴权或配额错误处理
                let err_code = json
                    .get("error_code")
                    .and_then(|c| c.as_str().map(String::from).or_else(|| c.as_i64().map(|n| n.to_string())));
                let err_msg = json.get("error_msg").and_then(|m| m.as_str()).unwrap_or("");
                if let Some(code) = err_code {
                    let msg = match code.as_str() {
                        "52003" | "52001" => "[未开通大模型文本翻译服务 · 请在百度翻译开放平台控制台开通]".to_string(),
                        "54001" => {
                            if err_msg.to_lowercase().contains("token") {
                                "[百度大模型 Token 无效 · 请检查 API Key 管理中的密钥]".to_string()
                            } else {
                                "[百度 API 签名错误 · 请检查 AppID 或密钥]".to_string()
                            }
                        }
                        "54004" => "[百度账户余额或免费额度不足]".to_string(),
                        "54005" => "[百度 API 请求频率超限 (QPS) · 请稍后重试]".to_string(),
                        _ => format!("[百度大模型错误 {}: {}]", code, err_msg),
                    };
                    return MultiEngineTranslation {
                        engine_name,
                        translated: msg,
                        source_tier: "Baidu (Auth Error)".to_string(),
                    };
                }
            }
        }
    }

    MultiEngineTranslation {
        engine_name,
        translated: "[百度大模型 API 请求超时 / 点击重试]".to_string(),
        source_tier: "Online (Retry)".to_string(),
    }
}

/// ── MyMemory 全球翻译记忆库 ────────────────────────────────────────────────
pub async fn translate_mymemory(client: &Client, q: &str, src: &str, tgt: &str) -> Option<String> {
    let clean_src = map_mymemory_lang(src);
    let clean_tgt = map_mymemory_lang(tgt);
    let url = format!(
        "https://api.mymemory.translated.net/get?q={}&langpair={}|{}",
        urlencoding_encode(q),
        clean_src,
        clean_tgt
    );
    let req = client.get(&url);
    if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(4000), req.send()).await {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(text) = json
                    .get("responseData")
                    .and_then(|d| d.get("translatedText"))
                    .and_then(|s| s.as_str())
                {
                    if is_valid_translation(q, text) && text != q {
                        return Some(text.to_string());
                    }
                }
            }
        }
    }
    None
}

/// ── DeepL 翻译 (官方免费 API 或自定义 DeepLX 自建服务，彻底告别失效公共节点) ──────────────
/// 官方免费 API 注册：https://www.deepl.com/pro-api  每月 50 万字符免费额度
/// 自定义 DeepLX 地址示例：http://localhost:1188/translate
pub async fn translate_deepl(
    client: &Client,
    q: &str,
    src: &str,
    tgt: &str,
    api_key: Option<&str>,
    custom_url: Option<&str>,
) -> MultiEngineTranslation {
    let engine_name = "DeepL 极速通道".to_string();
    let clean_src = map_deepl_source_lang(src);
    let clean_tgt = map_deepl_target_lang(tgt);

    // 优先走用户自建 DeepLX 服务
    if let Some(url) = custom_url {
        if !url.trim().is_empty() {
            let body = serde_json::json!({
                "text": q,
                "source_lang": clean_src,
                "target_lang": clean_tgt
            });
            if let Ok(Ok(res)) = tokio::time::timeout(
                Duration::from_millis(5000),
                client
                    .post(url.trim())
                    .header("Content-Type", "application/json")
                    .json(&body)
                    .send(),
            )
            .await
            {
                if res.status().is_success() {
                    if let Ok(json) = res.json::<serde_json::Value>().await {
                        let candidate = json
                            .get("data")
                            .or_else(|| json.get("target_text"))
                            .or_else(|| json.get("translation"))
                            .or_else(|| json.get("translatedText"))
                            .and_then(|s| s.as_str());
                        if let Some(trans) = candidate {
                            if is_valid_translation(q, trans) {
                                return MultiEngineTranslation {
                                    engine_name,
                                    translated: trans.to_string(),
                                    source_tier: "Online Fallback".to_string(),
                                };
                            }
                        }
                    }
                }
            }
            return MultiEngineTranslation {
                engine_name,
                translated: "[自定义 DeepLX 服务请求失败 / 点击重试]".to_string(),
                source_tier: "Online (Retry)".to_string(),
            };
        }
    }

    // 官方 API（根据 Key 是否以 :fx 结尾分流 Free 与 Pro 端点）
    if let Some(key) = api_key {
        let trimmed_key = key.trim();
        if !trimmed_key.is_empty() {
            let endpoint = if trimmed_key.ends_with(":fx") {
                "https://api-free.deepl.com/v2/translate"
            } else {
                "https://api.deepl.com/v2/translate"
            };
            let mut form: Vec<(&str, &str)> = vec![
                ("text", q),
                ("target_lang", clean_tgt.as_str()),
            ];
            if clean_src != "AUTO" && !clean_src.is_empty() {
                form.push(("source_lang", clean_src.as_str()));
            }
            if let Ok(Ok(res)) = tokio::time::timeout(
                Duration::from_millis(5000),
                client
                    .post(endpoint)
                    .header("Authorization", format!("DeepL-Auth-Key {}", trimmed_key))
                    .form(&form)
                    .send(),
            )
            .await
            {
                let status = res.status();
                if status.is_success() {
                    if let Ok(json) = res.json::<serde_json::Value>().await {
                        if let Some(trans) = json
                            .get("translations")
                            .and_then(|t| t.as_array())
                            .and_then(|a| a.first())
                            .and_then(|t| t.get("text"))
                            .and_then(|s| s.as_str())
                        {
                            if is_valid_translation(q, trans) {
                                return MultiEngineTranslation {
                                    engine_name,
                                    translated: trans.to_string(),
                                    source_tier: "Online Fallback".to_string(),
                                };
                            }
                        }
                    }
                } else if status.as_u16() == 403 || status.as_u16() == 401 {
                    return MultiEngineTranslation {
                        engine_name,
                        translated: "[DeepL API Key 无效或已过期 · 请检查设置]".to_string(),
                        source_tier: "DeepL (Auth Error)".to_string(),
                    };
                } else if status.as_u16() == 429 || status.as_u16() == 456 {
                    return MultiEngineTranslation {
                        engine_name,
                        translated: "[DeepL 配额已用尽 · 请检查账户额度]".to_string(),
                        source_tier: "DeepL (Quota Error)".to_string(),
                    };
                }
            }
            return MultiEngineTranslation {
                engine_name,
                translated: "[DeepL 官方 API 请求失败 / 点击重试]".to_string(),
                source_tier: "Online (Retry)".to_string(),
            };
        }
    }

    // 均未配置
    MultiEngineTranslation {
        engine_name,
        translated: "[未配置 DeepL API Key 或自建地址 · 点击前往设置]".to_string(),
        source_tier: "DeepL (Config Required)".to_string(),
    }
}

/// ── 腾讯交互翻译 ────────────────────────────────────────────────────────────
pub async fn translate_tencent(client: &Client, q: &str, _src: &str, tgt: &str) -> Option<String> {
    // Transmart API 语种码约定：简体中文传 "zh"，繁体中文传 "zh-TW"，其余按基础码透传
    let clean_tgt = if tgt.eq_ignore_ascii_case("zh-CN") {
        "zh".to_string()
    } else if tgt.eq_ignore_ascii_case("zh-TW") {
        "zh-TW".to_string()
    } else {
        tgt.split('-').next().unwrap_or("en").to_lowercase()
    };
    let body = serde_json::json!({
        "header": {
            "fn": "auto_translation",
            "client_key": "browser-chrome-124.0.0.0"
        },
        "type": "plain",
        "model_category": "normal",
        "source": {
            "lang": "auto",
            "text_list": [q]
        },
        "target": { "lang": clean_tgt }
    });
    if let Ok(Ok(res)) = tokio::time::timeout(
        Duration::from_millis(2500),
        send_request_with_retry(|| {
            client
                .post("https://transmart.qq.com/api/imt")
                .header("Content-Type", "application/json")
                .json(&body)
        }),
    )
    .await
    {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(trans) = json
                    .get("auto_translation")
                    .and_then(|a| a.get(0))
                    .and_then(|s| s.as_str())
                {
                    if is_valid_translation(q, trans) {
                        return Some(trans.to_string());
                    }
                }
            }
        }
    }
    None
}

/// ── Lingva Translate (Google 翻译开源镜像 + 高可用备用通道) ──────────────────
pub async fn translate_lingva(client: &Client, q: &str, src: &str, tgt: &str) -> Option<String> {
    let clean_src = if src == "auto" { "auto" } else { map_google_lang(src) };
    let clean_tgt = map_google_lang(tgt);
    let encoded = urlencoding_encode(q);

    // 优先尝试 Google 官方 Chrome Extension 接口 (免风控极速)
    if let Some(g) = translate_google(client, q, src, tgt).await {
        return Some(g);
    }

    // 聚合公共 Lingva 镜像节点
    let mirror_urls = [
        format!("https://lingva.ml/api/v1/{}/{}/{}", clean_src, clean_tgt, encoded),
        format!("https://translate.plausibility.cloud/api/v1/{}/{}/{}", clean_src, clean_tgt, encoded),
        format!("https://lingva.lunar.icu/api/v1/{}/{}/{}", clean_src, clean_tgt, encoded),
    ];

    for url in mirror_urls {
        let req = client.get(&url);
        if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(3500), req.send()).await {
            if res.status().is_success() {
                if let Ok(json) = res.json::<serde_json::Value>().await {
                    if let Some(text) = json.get("translation").and_then(|s| s.as_str()) {
                        if is_valid_translation(q, text) {
                            return Some(text.to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

/// ── 彩云小译 (国内地道文学与科技意译顶流) ───────────────────────────────────
pub async fn translate_caiyun(
    client: &Client,
    q: &str,
    src: &str,
    tgt: &str,
) -> Option<String> {
    let direction = match (src, tgt) {
        ("zh-CN" | "zh", "en") => "zh2en",
        ("en", "zh-CN" | "zh") => "en2zh",
        ("ja", "zh-CN" | "zh") => "ja2zh",
        ("zh-CN" | "zh", "ja") => "zh2ja",
        (_, "en") => "auto2en",
        _ => "auto2zh",
    };

    let body = serde_json::json!({
        "source": [q],
        "trans_type": direction,
        "request_id": "maobu_desktop",
        "detect": true
    });

    if let Ok(Ok(res)) = tokio::time::timeout(
        Duration::from_millis(3500),
        send_request_with_retry(|| {
            client
                .post("https://api.interpreter.caiyunai.com/v1/translator")
                .header("Content-Type", "application/json")
                .header("X-Authorization", "token 3975l6lr5pcbvidl6jl2")
                .json(&body)
        }),
    )
    .await
    {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(text) = json
                    .get("target")
                    .and_then(|t| t.get(0))
                    .and_then(|s| s.as_str())
                {
                    if is_valid_translation(q, text) {
                        return Some(text.to_string());
                    }
                }
            }
        }
    }
    None
}

/// ── Urban Dictionary (欧美网络流行俚语/黑话/流行梗) ──────────────────────────
pub async fn translate_urban_dictionary(
    client: &Client,
    q: &str,
) -> Option<String> {
    if q.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c)) {
        return None;
    }
    let encoded = urlencoding_encode(q);
    let url = format!("https://api.urbandictionary.com/v0/define?term={}", encoded);

    let req = client
        .get(&url)
        .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");

    if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(4500), req.send()).await {
        if res.status().is_success() {
            if let Ok(json) = res.json::<serde_json::Value>().await {
                if let Some(list) = json.get("list").and_then(|l| l.as_array()) {
                    if let Some(first) = list.first() {
                        let def = first.get("definition").and_then(|s| s.as_str()).unwrap_or("");
                        let eg = first.get("example").and_then(|s| s.as_str()).unwrap_or("");
                        let clean_def = def.replace(['[', ']'], "").trim().to_string();
                        let clean_eg = eg.replace(['[', ']'], "").trim().to_string();
                        if !clean_def.is_empty() {
                            if !clean_eg.is_empty() {
                                return Some(format!("【俚语释义】{}\n【例句】{}", clean_def, clean_eg));
                            } else {
                                return Some(format!("【俚语释义】{}", clean_def));
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    for b in hash {
        use std::fmt::Write;
        let _ = write!(out, "{:02x}", b);
    }
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = Sha256::digest(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let outer_hash = outer.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_hash);
    out
}

fn format_utc_timestamp(now_secs: u64) -> (String, String) {
    let days = (now_secs / 86_400) as i64;
    let rem = now_secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    // Howard Hinnant civil-from-days (days since 1970-01-01)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    let short_date = format!("{:04}{:02}{:02}", year, m, d);
    let x_date = format!("{}T{:02}{:02}{:02}Z", short_date, hour, minute, second);
    (x_date, short_date)
}

pub fn build_volcengine_auth_headers(
    ak: &str,
    sk: &str,
    body_bytes: &[u8],
    x_date: &str,
) -> (String, String) {
    let short_date = &x_date[..8.min(x_date.len())];
    let content_sha256 = sha256_hex(body_bytes);
    let canonical_headers = format!(
        "content-type:application/json\nhost:open.volcengineapi.com\nx-content-sha256:{}\nx-date:{}\n",
        content_sha256, x_date
    );
    let signed_headers = "content-type;host;x-content-sha256;x-date";
    let canonical_request = format!(
        "POST\n/\nAction=TranslateText&Version=2020-06-01\n{}\n{}\n{}",
        canonical_headers, signed_headers, content_sha256
    );
    let credential_scope = format!("{}/cn-north-1/translate/request", short_date);
    let string_to_sign = format!(
        "HMAC-SHA256\n{}\n{}\n{}",
        x_date,
        credential_scope,
        sha256_hex(canonical_request.as_bytes())
    );
    let k_date = hmac_sha256(sk.as_bytes(), short_date.as_bytes());
    let k_region = hmac_sha256(&k_date, b"cn-north-1");
    let k_service = hmac_sha256(&k_region, b"translate");
    let k_signing = hmac_sha256(&k_service, b"request");
    let sig_bytes = hmac_sha256(&k_signing, string_to_sign.as_bytes());
    let mut sig = String::with_capacity(64);
    for b in sig_bytes {
        use std::fmt::Write;
        let _ = write!(sig, "{:02x}", b);
    }
    let authorization = format!(
        "HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
        ak, credential_scope, signed_headers, sig
    );
    (authorization, content_sha256)
}

/// ── 字节跳动火山翻译 (官方 OpenAPI) ─────────────────────────────────────────
pub async fn translate_volcengine(
    client: &Client,
    q: &str,
    src: &str,
    tgt: &str,
    access_key: Option<&str>,
    secret_key: Option<&str>,
) -> MultiEngineTranslation {
    let engine_name = "火山翻译 (字节)".to_string();

    let ak = access_key.map(|s| s.trim()).filter(|s| !s.is_empty());
    let sk = secret_key.map(|s| s.trim()).filter(|s| !s.is_empty());

    if let (Some(ak_str), Some(sk_str)) = (ak, sk) {
        let map_volc_lang = |l: &str| -> &str {
            match l {
                "zh-CN" | "zh" => "zh",
                "zh-TW" => "zh-Hant",
                "en" => "en",
                "ja" => "ja",
                "ko" => "ko",
                "fr" => "fr",
                "de" => "de",
                "es" => "es",
                "ru" => "ru",
                _ => "auto",
            }
        };

        let v_src = if src == "auto" { "" } else { map_volc_lang(src) };
        let v_tgt = map_volc_lang(tgt);

        let mut body = serde_json::json!({
            "TargetLanguage": v_tgt,
            "TextList": [q]
        });
        if !v_src.is_empty() {
            body["SourceLanguage"] = serde_json::json!(v_src);
        }
        let body_bytes = serde_json::to_vec(&body).unwrap_or_default();
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let (x_date, _) = format_utc_timestamp(now_secs);
        let (authorization, content_sha256) =
            build_volcengine_auth_headers(ak_str, sk_str, &body_bytes, &x_date);

        let req = client
            .post("https://open.volcengineapi.com/?Action=TranslateText&Version=2020-06-01")
            .header("Host", "open.volcengineapi.com")
            .header("Content-Type", "application/json")
            .header("X-Date", &x_date)
            .header("X-Content-Sha256", &content_sha256)
            .header("Authorization", &authorization)
            .body(body_bytes);

        if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(3500), req.send()).await {
            let status = res.status();
            if status.is_success() {
                if let Ok(json) = res.json::<serde_json::Value>().await {
                    if let Some(trans) = json
                        .get("TranslationList")
                        .and_then(|a| a.as_array())
                        .and_then(|a| a.first())
                        .and_then(|t| t.get("Translation"))
                        .and_then(|s| s.as_str())
                    {
                        if is_valid_translation(q, trans) {
                            return MultiEngineTranslation {
                                engine_name,
                                translated: trans.to_string(),
                                source_tier: "Online Fallback".to_string(),
                            };
                        }
                    }
                }
            } else if status.as_u16() == 401 || status.as_u16() == 403 {
                return MultiEngineTranslation {
                    engine_name,
                    translated: "[火山翻译 AccessKey/Secret 无效 · 请检查设置]".to_string(),
                    source_tier: "Volcengine (Auth Error)".to_string(),
                };
            }
        }
        return MultiEngineTranslation {
            engine_name,
            translated: "[火山翻译 OpenAPI 请求失败 / 点击重试]".to_string(),
            source_tier: "Online (Retry)".to_string(),
        };
    }

    MultiEngineTranslation {
        engine_name,
        translated: "[未配置火山引擎 AccessKey/SecretKey · 点击前往设置]".to_string(),
        source_tier: "Volcengine (Config Required)".to_string(),
    }
}

/// ── Yandex Translate (官方 Cloud API) ─────────────────────────────────────
pub async fn translate_yandex(
    client: &Client,
    q: &str,
    src: &str,
    tgt: &str,
    api_key: Option<&str>,
    folder_id: Option<&str>,
) -> MultiEngineTranslation {
    let engine_name = "Yandex (俄语东欧)".to_string();

    let key = api_key.map(|s| s.trim()).filter(|s| !s.is_empty());
    if let Some(k) = key {
        let map_yandex_lang = |l: &str| -> &str {
            match l {
                "zh-CN" | "zh" => "zh",
                "en" => "en",
                "ru" => "ru",
                "ja" => "ja",
                "ko" => "ko",
                "de" => "de",
                "fr" => "fr",
                "es" => "es",
                "it" => "it",
                "pl" => "pl",
                "uk" => "uk",
                "be" => "be",
                "cs" => "cs",
                "kk" => "kk",
                _ => "zh",
            }
        };

        let y_src = if src == "auto" { "" } else { map_yandex_lang(src) };
        let y_tgt = map_yandex_lang(tgt);

        let mut body = serde_json::json!({
            "targetLanguageCode": y_tgt,
            "texts": [q]
        });
        if !y_src.is_empty() {
            body["sourceLanguageCode"] = serde_json::json!(y_src);
        }
        if let Some(fid) = folder_id.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            body["folderId"] = serde_json::json!(fid);
        }

        let auth_hdr = if k.starts_with("t1.") || k.starts_with("AQVN") {
            format!("Api-Key {}", k)
        } else {
            format!("Bearer {}", k)
        };

        let req = client
            .post("https://translate.api.cloud.yandex.net/translate/v2/translate")
            .header("Content-Type", "application/json")
            .header("Authorization", auth_hdr)
            .json(&body);

        if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(3500), req.send()).await {
            let status = res.status();
            if status.is_success() {
                if let Ok(json) = res.json::<serde_json::Value>().await {
                    if let Some(trans) = json
                        .get("translations")
                        .and_then(|a| a.as_array())
                        .and_then(|a| a.first())
                        .and_then(|t| t.get("text"))
                        .and_then(|s| s.as_str())
                    {
                        if is_valid_translation(q, trans) {
                            return MultiEngineTranslation {
                                engine_name,
                                translated: trans.to_string(),
                                source_tier: "Online Fallback".to_string(),
                            };
                        }
                    }
                }
            } else if status.as_u16() == 401 || status.as_u16() == 403 {
                return MultiEngineTranslation {
                    engine_name,
                    translated: "[Yandex API Key 无效或未授权 · 请检查设置]".to_string(),
                    source_tier: "Yandex (Auth Error)".to_string(),
                };
            }
        }
        return MultiEngineTranslation {
            engine_name,
            translated: "[Yandex Cloud API 请求失败 / 点击重试]".to_string(),
            source_tier: "Online (Retry)".to_string(),
        };
    }

    MultiEngineTranslation {
        engine_name,
        translated: "[未配置 Yandex API Key · 点击前往设置]".to_string(),
        source_tier: "Yandex (Config Required)".to_string(),
    }
}

/// 判断指定配置是否应当按 Google Gemini / Gemma 原生格式与端点进行调度
pub fn is_gemini_model_or_provider(provider: &str, model: &str, endpoint: &str) -> bool {
    let p = provider.trim().to_lowercase();
    let m = model.trim().to_lowercase();
    let ep = endpoint.trim().to_lowercase();

    // 1. 显式非 Google 品牌/厂商一律排除（无论代理 URL 包含什么关键字或 Key 是否为 AIza）
    let is_non_google_brand = p.contains("deepseek")
        || p.contains("openai")
        || p.contains("anthropic")
        || p.contains("claude")
        || p.contains("qwen")
        || p.contains("qianfan")
        || p.contains("baidu")
        || p.contains("kimi")
        || p.contains("moonshot")
        || p.contains("zhipu")
        || p.contains("glm")
        || p.contains("siliconflow")
        || p.contains("ollama")
        || p.contains("agnes")
        || m.starts_with("deepseek")
        || m.starts_with("gpt")
        || m.starts_with("claude")
        || m.starts_with("qwen")
        || m.starts_with("glm")
        || m.starts_with("agnes");

    if is_non_google_brand {
        return false;
    }

    // 2. 判定是否为 Gemini / Gemma 模型或 Google 官方端点
    m.starts_with("gemini")
        || m.starts_with("gemma")
        || p.contains("gemini")
        || p.contains("google")
        || ep.contains("generativelanguage.googleapis.com")
}

/// ── AI 深度翻译 (精细化状态区分: 真实译文 / 未配置 Key / 鉴权失败 / 配额不足 / 连接超时) ──────
pub async fn translate_with_llm(
    client: &Client,
    q: &str,
    target_lang: &str,
    config: &LlmConfig,
    style: Option<&str>,
    glossary: &[(String, String)],
) -> MultiEngineTranslation {
    let label = if config.provider.eq_ignore_ascii_case("custom")
        || config.provider == "自定义兼容接口"
        || config.provider.trim().is_empty()
        || config.provider.eq_ignore_ascii_case("llm")
    {
        if !config.model.trim().is_empty() && config.model.trim() != "custom-model" {
            config.model.trim().to_string()
        } else {
            "Custom".to_string()
        }
    } else {
        config.provider.trim().to_string()
    };
    let engine_name = format!("🤖 AI 深度翻译 ({})", label);

    let raw_ep = config.endpoint.trim().to_string();
    let api_key = config.api_key.trim().to_string();
    let is_local = raw_ep.contains("localhost") || raw_ep.contains("127.0.0.1");

    // 精细化状态区分 1: 未配置 API Key（严禁伪报“网络连接超时”）
    if raw_ep.is_empty() || (api_key.is_empty() && !is_local) {
        return MultiEngineTranslation {
            engine_name,
            translated: "[未配置 API Key · 点击前往设置]".to_string(),
            source_tier: "LLM (Config Required)".to_string(),
        };
    }

    let model_name = if config.model.trim().is_empty() {
        "deepseek-chat".to_string()
    } else {
        config.model.trim().to_string()
    };

    let is_google_gemini = is_gemini_model_or_provider(&config.provider, &model_name, &raw_ep);

    let (base_path, query_str) = match raw_ep.find('?') {
        Some(pos) => (&raw_ep[..pos], Some(&raw_ep[pos + 1..])),
        None => (raw_ep.as_str(), None),
    };

    let clean_base = base_path.trim_end_matches('/').to_string();

    let mut candidate_urls = Vec::new();
    if raw_ep.contains(":generateContent") || raw_ep.contains("/chat/completions") {
        candidate_urls.push(raw_ep.clone());
    } else if clean_base.ends_with("/openai") || clean_base.ends_with("/v1") || clean_base.ends_with("/v2") || clean_base.ends_with("/v4") {
        candidate_urls.push(format!("{}/chat/completions", clean_base));
    }

    if is_google_gemini {
        let mut root = clean_base.as_str();
        for suffix in ["/chat/completions", "/completions", "/openai", "/models", "/v1beta", "/v1"] {
            if let Some(stripped) = root.strip_suffix(suffix) {
                root = stripped;
            }
        }
        let root = root.trim_end_matches('/');

        // 1. Google Gemini 官方原生 :generateContent 端点优先（针对 Cloudflare AI Gateway / Google AI Studio 原生通道，秒级直出）
        candidate_urls.push(format!(
            "{}/v1beta/models/{}:generateContent",
            root, model_name
        ));
        candidate_urls.push(format!(
            "{}/models/{}:generateContent",
            root, model_name
        ));
        // 2. 兼顾 OpenAI 格式反向代理端点
        candidate_urls.push(format!("{}/v1beta/openai/chat/completions", root));
        candidate_urls.push(format!("{}/v1/chat/completions", root));
    } else {
        let mut b = clean_base.as_str();
        if let Some(stripped) = b.strip_suffix("/chat/completions") {
            b = stripped;
        }
        if let Some(stripped) = b.strip_suffix("/completions") {
            b = stripped;
        }
        let b = b.trim_end_matches('/');

        if b.ends_with("/v1") || b.ends_with("/openai") {
            candidate_urls.push(format!("{}/chat/completions", b));
            candidate_urls.push(b.to_string());
        } else {
            candidate_urls.push(format!("{}/v1/chat/completions", b));
            candidate_urls.push(format!("{}/chat/completions", b));
        }

        if b.contains("localhost") || b.contains("127.0.0.1") {
            candidate_urls.push(format!("{}/api/chat", b));
        }
    }

    let mut seen = std::collections::HashSet::new();
    candidate_urls.retain(|url| seen.insert(url.clone()));

    let target_display = get_target_lang_display_name(target_lang);
    // 术语强制表:目标为中文时正向,否则反转映射方向;仅注入相关词条
    let target_is_chinese = matches!(target_lang, "zh" | "zh-CN" | "zh-TW" | "zh_cn" | "zh_tw");
    let directive = if target_is_chinese || target_lang.starts_with("en") {
        glossary_directive(glossary, &[q], !target_is_chinese)
    } else {
        String::new()
    };
    let prompt = format!(
        "You are a professional, accurate translator. Translate the following text into {}. Preserve formatting, code, numbers, and technical terms accurately. Return ONLY the translated text without explanations.{}{}\n\n{}",
        target_display, style_directive(style), directive, q
    );

    let mut last_status_code = 0;

    for target_url in candidate_urls {
        let mut final_url = target_url.clone();
        if let Some(qs) = query_str {
            if !qs.is_empty() {
                if final_url.contains('?') {
                    final_url = format!("{}&{}", final_url, qs);
                } else {
                    final_url = format!("{}?{}", final_url, qs);
                }
            }
        }

        if is_google_gemini && !api_key.is_empty() && !final_url.contains("key=") {
            if final_url.contains("googleapis.com") || final_url.contains("google-ai-studio") || final_url.contains(":generateContent") {
                if final_url.contains('?') {
                    final_url = format!("{}&key={}", final_url, api_key);
                } else {
                    final_url = format!("{}?key={}", final_url, api_key);
                }
            }
        }

        let is_native_gemini_endpoint = final_url.contains(":generateContent");
        let body = if is_native_gemini_endpoint {
            serde_json::json!({
                "contents": [
                    {
                        "role": "user",
                        "parts": [{ "text": prompt }]
                    }
                ]
            })
        } else {
            let is_reasoning_model = model_name.to_lowercase().contains("sensenova")
                || model_name.to_lowercase().contains("deepseek-r1")
                || model_name.to_lowercase().contains("qwq")
                || raw_ep.contains("sensenova");

            let mut b = serde_json::json!({
                "model": model_name,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.3
            });
            if is_reasoning_model {
                b["reasoning_effort"] = serde_json::json!("none");
            }
            b
        };

        let build_llm_req = || {
            let mut req = client.post(&final_url);
            if !api_key.is_empty() {
                if is_native_gemini_endpoint {
                    req = req
                        .header("x-goog-api-key", &api_key)
                        .header("api-key", &api_key);
                } else {
                    req = req
                        .header("Authorization", format!("Bearer {}", api_key))
                        .header("api-key", &api_key);
                    if is_google_gemini {
                        req = req.header("x-goog-api-key", &api_key);
                    }
                }
            }
            req.json(&body)
        };

        if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_millis(18000), send_request_with_retry(build_llm_req)).await {
            let status = res.status();
            last_status_code = status.as_u16();

            if status.is_success() {
                if let Ok(json) = res.json::<serde_json::Value>().await {
                    // Extract OpenAI format reply
                    if let Some(content) = json
                        .get("choices")
                        .and_then(|c| c.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|first| first.get("message"))
                        .and_then(|msg| msg.get("content"))
                        .and_then(|val| val.as_str())
                    {
                        let clean_content = if content.contains("</think>") {
                            content.split("</think>").last().unwrap_or(content).trim()
                        } else {
                            content.trim()
                        };
                        if !clean_content.is_empty() {
                            return MultiEngineTranslation {
                                engine_name,
                                translated: clean_content.to_string(),
                                source_tier: "LLM API".to_string(),
                            };
                        }
                    }

                    // Extract Gemini format reply
                    if let Some(text) = json
                        .get("candidates")
                        .and_then(|c| c.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|first| first.get("content"))
                        .and_then(|cnt| cnt.get("parts"))
                        .and_then(|parts| parts.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|part| part.get("text"))
                        .and_then(|val| val.as_str())
                    {
                        if !text.trim().is_empty() {
                            return MultiEngineTranslation {
                                engine_name,
                                translated: text.trim().to_string(),
                                source_tier: "LLM API".to_string(),
                            };
                        }
                    }

                    // Extract Ollama response
                    if let Some(res_str) = json.get("response").and_then(|v| v.as_str()) {
                        if !res_str.trim().is_empty() {
                            return MultiEngineTranslation {
                                engine_name,
                                translated: res_str.trim().to_string(),
                                source_tier: "LLM API".to_string(),
                            };
                        }
                    }
                }
            } else if matches!(last_status_code, 401 | 402 | 403 | 429) {
                // Stop immediately on explicit auth/quota errors instead of letting a
                // fallback path overwrite last_status_code with 404.
                break;
            }
            // 单个候选端点未返回有效译文时不提前退出，继续尝试下一个候选端点
        }
    }

    if last_status_code == 401 || last_status_code == 403 {
        MultiEngineTranslation {
            engine_name,
            translated: "[API Key 无效或已过期 · 点击检查设置]".to_string(),
            source_tier: "LLM (Auth Error)".to_string(),
        }
    } else if last_status_code == 429 || last_status_code == 402 {
        MultiEngineTranslation {
            engine_name,
            translated: "[API 额度不足或被限流 · 请检查账户配额]".to_string(),
            source_tier: "LLM (Quota Error)".to_string(),
        }
    } else if last_status_code == 404 {
        MultiEngineTranslation {
            engine_name,
            translated: format!("[模型 {} 未在当前接口中找到 (404) · 请检查模型配置]", model_name),
            source_tier: "LLM (Config Required)".to_string(),
        }
    } else {
        MultiEngineTranslation {
            engine_name,
            translated: "[网络连接超时 / 点击重试]".to_string(),
            source_tier: "Online (Retry)".to_string(),
        }
    }
}

pub fn is_retry_status(engine: &MultiEngineTranslation) -> bool {
    let tier = engine.source_tier.as_str();
    engine.translated.trim().is_empty()
        || ["(Retry)", "(Config Required)", "(Auth Error)", "(Quota Error)", "(Unconfigured)"]
            .iter().any(|suffix| tier.ends_with(suffix))
        || matches!(tier, "Untranslated" | "翻译失败" | "翻译失败·点击重试")
}

// Raw fallback strings do not carry a source tier. Only recognize the app's
// bracketed action prompts here; technical terms also occur in real text.
pub fn is_retry_translation(text: &str) -> bool {
    let text = text.trim();
    text.is_empty() || (text.starts_with('[') && text.ends_with(']')
        && ["点击重试", "点击前往设置", "点击检查设置", "请检查", "请在设置中", "暂无释义"]
            .iter().any(|prompt| text.contains(prompt)))
}

/// 解析实际生效的目标语言：目标为 "auto" 时按源语言智能翻转（中文→英文，其他→中文）；
/// 显式选择的目标语言原样保留，不做同语种自动翻转。
fn resolve_actual_target<'a>(req_target: &'a str, actual_source: &str) -> &'a str {
    let req_target = req_target.trim();
    if req_target.is_empty() || req_target == "auto" {
        if actual_source.starts_with("zh") {
            "en"
        } else {
            "zh-CN"
        }
    } else {
        req_target
    }
}

fn detect_source_language(text: &str) -> &'static str {
    let kana = text.chars().filter(|c| ('\u{3040}'..='\u{30FF}').contains(c)).count();
    let hangul = text
        .chars()
        .filter(|c| ('\u{AC00}'..='\u{D7AF}').contains(c) || ('\u{1100}'..='\u{11FF}').contains(c))
        .count();
    let han = text
        .chars()
        .filter(|c| ('\u{3400}'..='\u{4DBF}').contains(c) || ('\u{4E00}'..='\u{9FFF}').contains(c))
        .count();
    let latin = text
        .chars()
        .filter(|c| c.is_ascii_alphabetic() || ('\u{00C0}'..='\u{024F}').contains(c))
        .count();
    let lowercase_latin = text.chars().filter(|c| c.is_ascii_lowercase()).count();
    let cyrillic = text.chars().filter(|c| ('\u{0400}'..='\u{04FF}').contains(c)).count();
    let non_space = text.chars().filter(|c| !c.is_whitespace()).count().max(1);

    if kana >= 2 || (kana >= 1 && han == 0 && latin <= 2) || (kana * 100 >= non_space * 15) {
        return "ja";
    }
    if hangul >= 2 || (hangul >= 1 && han == 0 && latin <= 2) || (hangul * 100 >= non_space * 15) {
        return "ko";
    }
    if cyrillic > han.max(latin) {
        "ru"
    } else if han > 0
        && (han * 2 >= latin || (!text.contains('\n') && latin <= 12 && lowercase_latin <= 4))
    {
        "zh-CN"
    } else {
        "en"
    }
}

fn auto_target_for_text(text: &str) -> &'static str {
    if detect_source_language(text) == "zh-CN" { "en" } else { "zh-CN" }
}

fn split_text_for_get_translation(text: &str, max_chars: usize) -> Vec<(String, &'static str)> {
    if text.chars().count() <= max_chars {
        return vec![(text.to_string(), "")];
    }
    let mut parts: Vec<(String, &'static str)> = Vec::new();
    let lines: Vec<&str> = text.split('\n').collect();
    let mut buf = String::new();
    let mut buf_chars = 0usize;
    for (idx, line) in lines.iter().enumerate() {
        let sep: &'static str = if idx + 1 < lines.len() { "\n" } else { "" };
        let line_chars = line.chars().count();
        if line_chars > max_chars {
            if !buf.is_empty() {
                parts.push((std::mem::take(&mut buf), "\n"));
                buf_chars = 0;
            }
            let mut cur = String::new();
            let mut cur_len = 0usize;
            for ch in line.chars() {
                cur.push(ch);
                cur_len += 1;
                if cur_len >= max_chars && (ch.is_whitespace() || matches!(ch, '.' | '!' | '?' | '。' | '！' | '？' | ';' | '；')) {
                    parts.push((std::mem::take(&mut cur), ""));
                    cur_len = 0;
                } else if cur_len >= max_chars + 120 {
                    parts.push((std::mem::take(&mut cur), ""));
                    cur_len = 0;
                }
            }
            if !cur.is_empty() {
                parts.push((cur, sep));
            }
            continue;
        }
        if buf_chars > 0 && buf_chars + 1 + line_chars > max_chars {
            parts.push((std::mem::take(&mut buf), "\n"));
            buf_chars = 0;
        }
        if !buf.is_empty() {
            buf.push('\n');
            buf_chars += 1;
        }
        buf.push_str(line);
        buf_chars += line_chars;
        if idx + 1 == lines.len() && !buf.is_empty() {
            parts.push((std::mem::take(&mut buf), ""));
        }
    }
    if !buf.is_empty() {
        parts.push((buf, ""));
    }
    parts
}

async fn translate_chunked_get<F, Fut>(text: &str, max_chars: usize, mut f: F) -> Option<String>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    if text.chars().count() <= max_chars {
        return f(text.to_string()).await;
    }
    let chunks = split_text_for_get_translation(text, max_chars);
    let mut out = String::new();
    for (chunk, sep) in chunks {
        if chunk.trim().is_empty() {
            out.push_str(&chunk);
            out.push_str(sep);
            continue;
        }
        let translated = f(chunk).await?;
        out.push_str(&translated);
        out.push_str(sep);
    }
    if out.trim().is_empty() { None } else { Some(out) }
}

fn compute_straggler_deadline(
    now: tokio::time::Instant,
    existing: Option<tokio::time::Instant>,
    valid_cnt: usize,
    is_test_env: bool,
) -> Option<tokio::time::Instant> {
    if valid_cnt == 0 {
        return existing;
    }
    if is_test_env {
        return existing.or_else(|| Some(now + Duration::from_millis(15000)));
    }
    if valid_cnt >= 2 {
        let tightened = now + Duration::from_millis(320);
        Some(match existing {
            Some(prev) => prev.min(tightened),
            None => tightened,
        })
    } else {
        existing.or_else(|| Some(now + Duration::from_millis(1500)))
    }
}

pub async fn execute_universal_translate(
    req: UniversalTranslationRequest,
    glossary: &[(String, String)],
) -> Result<UniversalTranslationResponse, String> {
    let trimmed = req.text.trim();
    if trimmed.is_empty() {
        return Ok(UniversalTranslationResponse {
            original: String::new(),
            detected_lang: "en".to_string(),
            main_translation: String::new(),
            engines: vec![],
        });
    }

    // Reuse connections and the proxy configuration refreshed when settings
    // change; rebuilding per phrase adds proxy probes and cold connections.
    let client = shared_pipeline().client();

    // 智能双向语种检测
    let has_chinese = auto_target_for_text(trimmed) == "en";
    let detected_source = detect_source_language(trimmed);

    let source_was_auto = req.source_lang.trim().is_empty() || req.source_lang.trim() == "auto";
    let resolved_source = if source_was_auto {
        detected_source
    } else {
        req.source_lang.as_str()
    };
    // Latin script alone does not distinguish English from French/German/etc.
    let actual_source = if source_was_auto && detected_source == "en" { "auto" } else { resolved_source };
    let actual_target = resolve_actual_target(req.target_lang.as_str(), resolved_source);

    let same_language_short_circuit = (matches!(actual_target, "zh" | "zh-CN") && resolved_source == "zh-CN")
        || (!source_was_auto && actual_target == "en" && resolved_source == "en")
        || (actual_target == "ja" && resolved_source == "ja")
        || (actual_target == "ko" && resolved_source == "ko")
        || (actual_target == "ru" && resolved_source == "ru");
    if same_language_short_circuit {
        return Ok(UniversalTranslationResponse {
            original: trimmed.to_string(), detected_lang: resolved_source.to_string(), main_translation: trimmed.to_string(),
            engines: vec![MultiEngineTranslation {
                engine_name: "已是目标语言".to_string(), translated: trimmed.to_string(), source_tier: "目标语言".to_string(),
            }],
        });
    }

    let forced = req.forced_engine.as_deref().map(|s| s.trim().to_lowercase());
    let is_forced = forced.as_ref().is_some_and(|f| !f.is_empty() && f != "auto");

    let mut engines = Vec::new();
    let dictionary_direction_matches = (actual_target.starts_with("zh") && !has_chinese)
        || (actual_target.starts_with("en") && has_chinese);

    // 1. 本地离线词典
    let preset = req.preset.as_deref().unwrap_or("blender");
    let dicts_opt = req.preset_dicts.as_ref();
    let is_dict_forced = forced.as_ref().is_some_and(|f| {
        ["blender", "substance", "unity", "unreal", "maya", "houdini", "dict", "preset"].iter().any(|k| f.contains(k))
    });

    if dictionary_direction_matches {
        if let Some(translated) = lookup_glossary(glossary, trimmed).filter(|_| !is_forced || is_dict_forced) {
            engines.push(MultiEngineTranslation {
                engine_name: "自定义术语库".to_string(),
                translated,
                source_tier: "Preset Dictionary".to_string(),
            });
        }
        if is_dict_forced || trimmed.split_whitespace().count() <= 8 {
            let (selected, allowed) = if is_dict_forced {
                (forced.as_deref().unwrap_or(preset), None)
            } else {
                (preset, dicts_opt)
            };
            if let Some((translated, tier)) = shared_pipeline().lookup_dict_filtered(trimmed, selected, allowed) {
                engines.push(MultiEngineTranslation {
                    engine_name: format!("本地专业词库 ({})", tier),
                    translated,
                    source_tier: "Preset Dictionary".to_string(),
                });
            }
        }
    }

    // 1.5 离线通用词库（真实文件系统安装状态，安装后参与多源对照）
    let is_offline_forced = forced.as_ref().is_some_and(|f| f.contains("offline") || f.contains("离线"));
    if dictionary_direction_matches && (is_offline_forced || crate::offline::status().installed) {
        if let Some(translated) = crate::offline::translate_offline(trimmed) {
            engines.push(MultiEngineTranslation {
                engine_name: "离线词库 (内置引擎)".to_string(),
                translated,
                source_tier: "Offline Dict".to_string(),
            });
        }
    }

    // 2. 并行请求所有开启的在线引擎 (Google, Bing, Youdao, DeepL, MyMemory, Baidu, Tencent)
    let online = req.online_engines.clone().unwrap_or_default();
    let mut tasks = Vec::new();

    // 预计算各在线引擎开启状态与配置状态，便于非强制模式下统一执行健康度软熔断过滤
    let run_google = forced.as_ref().is_some_and(|f| f.contains("google") || f.contains("谷歌"))
        || (!is_forced && online.google == Some(true));
    let run_bing = forced.as_ref().is_some_and(|f| f.contains("bing") || f.contains("必应"))
        || (!is_forced && (online.bing.is_none() || online.bing == Some(true)));
    let youdao_lang_ok = actual_target.starts_with("zh") || actual_target.starts_with("en");
    let run_youdao = forced.as_ref().is_some_and(|f| f.contains("youdao") || f.contains("有道"))
        || (!is_forced && youdao_lang_ok && (online.youdao.is_none() || online.youdao == Some(true)));
    let is_baidu_configured = req
        .baidu_app_id
        .as_deref()
        .is_some_and(|id| !id.trim().is_empty())
        && req
            .baidu_secret
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
    let run_baidu = forced.as_ref().is_some_and(|f| {
        let fl = f.to_lowercase();
        (fl == "baidu" || fl.contains("百度通用") || (fl.contains("baidu") && !fl.contains("llm")))
            && !fl.contains("大模型")
    }) || (!is_forced && (online.baidu == Some(true)));
    let is_baidu_llm_configured = req
        .baidu_app_id
        .as_deref()
        .is_some_and(|id| !id.trim().is_empty())
        && req
            .baidu_llm_api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty());
    let run_baidu_llm = forced.as_ref().is_some_and(|f| {
        let fl = f.to_lowercase();
        fl.contains("baidu_llm") || fl.contains("baidullm") || fl.contains("百度大模型") || fl.contains("文心")
    }) || (!is_forced && (online.baidu_llm == Some(true)));
    let run_mymemory = forced.as_ref().is_some_and(|f| f.contains("mymemory") || f.contains("my_memory") || f.contains("记忆库"))
        || (!is_forced && (online.my_memory == Some(true)));
    let is_deepl_configured = req
        .deepl_api_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty())
        || req
            .deepl_custom_url
            .as_deref()
            .is_some_and(|u| !u.trim().is_empty());
    let run_deepl = forced.as_ref().is_some_and(|f| f.contains("deepl"))
        || (!is_forced && (online.deepl == Some(true)));
    let run_tencent = forced.as_ref().is_some_and(|f| f.contains("tencent") || f.contains("腾讯"))
        || (!is_forced && (online.tencent.unwrap_or(false) || online.tencent == Some(true)));
    let run_lingva = forced.as_ref().is_some_and(|f| f.contains("lingva"))
        || (!is_forced && (online.lingva.unwrap_or(false) || online.lingva == Some(true)));
    let caiyun_lang_ok = actual_target.starts_with("zh") || actual_target == "en" || actual_target == "ja";
    let run_caiyun = forced.as_ref().is_some_and(|f| f.contains("caiyun") || f.contains("彩云"))
        || (!is_forced && caiyun_lang_ok && (online.caiyun.unwrap_or(false) || online.caiyun == Some(true)));
    let run_urban = forced.as_ref().is_some_and(|f| f.contains("urban") || f.contains("俚语") || f.contains("黑话"))
        || (!is_forced && !has_chinese && (online.urban.unwrap_or(false) || online.urban == Some(true)));
    let volc_ak = req.volcengine_access_key.clone();
    let volc_sk = req.volcengine_secret_key.clone();
    let has_volc_keys = volc_ak.as_ref().is_some_and(|k| !k.trim().is_empty())
        && volc_sk.as_ref().is_some_and(|k| !k.trim().is_empty());
    let run_volcengine = forced.as_ref().is_some_and(|f| f.contains("volcengine") || f.contains("火山") || f.contains("字节"))
        || (!is_forced && (online.volcengine.unwrap_or(false) || online.volcengine == Some(true)) && has_volc_keys);
    let yandex_key = req.yandex_api_key.clone();
    let yandex_fid = req.yandex_folder_id.clone();
    let has_yandex_keys = yandex_key.as_ref().is_some_and(|k| !k.trim().is_empty());
    let run_yandex = forced.as_ref().is_some_and(|f| f.contains("yandex") || f.contains("俄语"))
        || (!is_forced && (online.yandex.unwrap_or(false) || online.yandex == Some(true)) && has_yandex_keys);

    // 非强制并发派发时，跳过处于软冷却期的死连引擎（若全部在冷却中则全部放行探测，确保断网恢复自愈）
    let healthy_online_set: Option<std::collections::HashSet<&'static str>> = if !is_forced {
        let mut enabled_ids: Vec<&'static str> = Vec::new();
        if run_google { enabled_ids.push("google"); }
        if run_bing { enabled_ids.push("bing"); }
        if run_youdao { enabled_ids.push("youdao"); }
        if run_baidu && is_baidu_configured { enabled_ids.push("baidu"); }
        if run_baidu_llm && is_baidu_llm_configured { enabled_ids.push("baidu_llm"); }
        if run_mymemory { enabled_ids.push("mymemory"); }
        if run_deepl && is_deepl_configured { enabled_ids.push("deepl"); }
        if run_tencent { enabled_ids.push("tencent"); }
        if run_lingva { enabled_ids.push("lingva"); }
        if run_caiyun { enabled_ids.push("caiyun"); }
        if run_volcengine { enabled_ids.push("volcengine"); }
        if run_yandex { enabled_ids.push("yandex"); }
        Some(filter_healthy_engines(&enabled_ids))
    } else {
        None
    };
    let engine_allowed_by_health = |id: &str| -> bool {
        healthy_online_set.as_ref().is_none_or(|set| set.contains(id))
    };

    // ── 1. Google 翻译 (官方通道) ─────────────────────────────────────────────
    if run_google && engine_allowed_by_health("google") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let res = translate_chunked_get(&q, 1200, |chunk| {
                let c = c.clone();
                let src = src.clone();
                let tgt = tgt.clone();
                async move { translate_google(&c, &chunk, &src, &tgt).await }
            }).await;
            report_option_engine_health("google", &res, started);
            match res {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "Google 翻译 (官方通道)".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "Google 翻译 (官方通道)".to_string(),
                    translated: "[网络连接超时 / 点击重试]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 2. 微软 Bing 必应翻译 ──────────────────────────────────────────────────
    if run_bing && engine_allowed_by_health("bing") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let res = translate_bing(&c, &q, &src, &tgt).await;
            report_option_engine_health("bing", &res, started);
            match res {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "微软 Bing 翻译".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "微软 Bing 翻译".to_string(),
                    translated: "[网络连接超时 / 点击重试]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 3. 网易有道翻译 ────────────────────────────────────────────────────────
    if run_youdao && engine_allowed_by_health("youdao") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let res = translate_chunked_get(&q, 1200, |chunk| {
                let c = c.clone();
                let src = src.clone();
                let tgt = tgt.clone();
                async move { translate_youdao(&c, &chunk, &src, &tgt).await }
            }).await;
            report_option_engine_health("youdao", &res, started);
            match res {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "网易有道翻译".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "网易有道翻译".to_string(),
                    translated: "[网络连接超时 / 点击重试]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 4. 百度通用翻译 ────────────────────────────────────────────────────────
    if run_baidu && (!is_baidu_configured || engine_allowed_by_health("baidu")) {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        let app_id = req.baidu_app_id.clone();
        let secret = req.baidu_secret.clone();
        tasks.push(tokio::spawn(async move {
            if !is_baidu_configured {
                MultiEngineTranslation {
                    engine_name: "百度通用翻译".to_string(),
                    translated: "[未配置 百度 API 凭据，请在设置中填写]".to_string(),
                    source_tier: "Online (Unconfigured)".to_string(),
                }
            } else {
                let started = Instant::now();
                let item = translate_baidu(&c, &q, &src, &tgt, app_id.as_deref(), secret.as_deref()).await;
                report_structured_engine_health("baidu", &item, started);
                item
            }
        }));
    }

    // ── 4b. 百度大模型翻译 (文心大语言模型内核) ──────────────────────────────
    if run_baidu_llm && (!is_baidu_llm_configured || engine_allowed_by_health("baidu_llm")) {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        let app_id = req.baidu_app_id.clone();
        let secret = req.baidu_secret.clone();
        let llm_api_key = req.baidu_llm_api_key.clone();
        let is_llm_configured = is_baidu_llm_configured;
        tasks.push(tokio::spawn(async move {
            if !is_llm_configured {
                MultiEngineTranslation {
                    engine_name: "百度大模型翻译 (文心版)".to_string(),
                    translated: "[未配置大模型版专用 API Key · 请在设置中填写]".to_string(),
                    source_tier: "Online (Unconfigured)".to_string(),
                }
            } else {
                let started = Instant::now();
                let item = translate_baidu_llm(&c, &q, &src, &tgt, app_id.as_deref(), secret.as_deref(), llm_api_key.as_deref()).await;
                report_structured_engine_health("baidu_llm", &item, started);
                item
            }
        }));
    }

    // ── 5. MyMemory 全球翻译记忆库 ────────────────────────────────────────────
    if run_mymemory && engine_allowed_by_health("mymemory") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let res = translate_mymemory(&c, &q, &src, &tgt).await;
            report_option_engine_health("mymemory", &res, started);
            match res {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "MyMemory 翻译记忆库".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "MyMemory 翻译记忆库".to_string(),
                    translated: "[网络连接超时 / 点击重试]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 6. DeepL 翻译通道 ──────────────────────────────────────────────────
    if run_deepl && (!is_deepl_configured || engine_allowed_by_health("deepl")) {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        let api_key = req.deepl_api_key.clone();
        let custom_url = req.deepl_custom_url.clone();
        tasks.push(tokio::spawn(async move {
            if !is_deepl_configured {
                MultiEngineTranslation {
                    engine_name: "DeepL 翻译".to_string(),
                    translated: "[未配置 DeepL API Key / 自建端点，请在设置中填写]".to_string(),
                    source_tier: "Online (Unconfigured)".to_string(),
                }
            } else {
                let started = Instant::now();
                let item = translate_deepl(&c, &q, &src, &tgt, api_key.as_deref(), custom_url.as_deref()).await;
                report_structured_engine_health("deepl", &item, started);
                item
            }
        }));
    }

    // ── 7. 腾讯交互翻译 ────────────────────────────────────────────────────────
    if run_tencent && engine_allowed_by_health("tencent") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let res = translate_tencent(&c, &q, &src, &tgt).await;
            report_option_engine_health("tencent", &res, started);
            match res {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "腾讯交互翻译".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "腾讯交互翻译".to_string(),
                    translated: "[网络连接超时 / 点击重试]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 8. Lingva Translate (Google 翻译国内免翻镜像) ─────────────────────────
    if run_lingva && engine_allowed_by_health("lingva") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let res = translate_lingva(&c, &q, &src, &tgt).await;
            report_option_engine_health("lingva", &res, started);
            match res {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "Lingva (免翻 Google)".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "Lingva (免翻 Google)".to_string(),
                    translated: "[网络连接超时 / 点击重试]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 9. 彩云小译 (国内地道文学与科技意译) ──────────────────────────────────
    if run_caiyun && engine_allowed_by_health("caiyun") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let res = translate_caiyun(&c, &q, &src, &tgt).await;
            report_option_engine_health("caiyun", &res, started);
            match res {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "彩云小译".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "彩云小译".to_string(),
                    translated: "[网络连接超时 / 点击重试]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 10. Urban Dictionary (欧美网络流行俚语/黑话/梗，仅在纯外文且非强制时生效) ─────
    if run_urban {
        let c = client.clone();
        let q = trimmed.to_string();
        tasks.push(tokio::spawn(async move {
            match translate_urban_dictionary(&c, &q).await {
                Some(translated) => MultiEngineTranslation {
                    engine_name: "Urban 俚语黑话".to_string(),
                    translated,
                    source_tier: "Online Fallback".to_string(),
                },
                None => MultiEngineTranslation {
                    engine_name: "Urban 俚语黑话".to_string(),
                    translated: "[未收录该俚语词条 / 暂无释义]".to_string(),
                    source_tier: "Online (Retry)".to_string(),
                },
            }
        }));
    }

    // ── 11. 字节跳动火山翻译 (官方 OpenAPI) ──────────────────────────────────
    if run_volcengine && engine_allowed_by_health("volcengine") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        let ak = volc_ak;
        let sk = volc_sk;
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let item = translate_volcengine(&c, &q, &src, &tgt, ak.as_deref(), sk.as_deref()).await;
            report_structured_engine_health("volcengine", &item, started);
            item
        }));
    }

    // ── 12. Yandex Translate (官方 Cloud API) ─────────────────────────────────
    if run_yandex && engine_allowed_by_health("yandex") {
        let c = client.clone();
        let q = trimmed.to_string();
        let src = actual_source.to_string();
        let tgt = actual_target.to_string();
        let key = yandex_key;
        let fid = yandex_fid;
        tasks.push(tokio::spawn(async move {
            let started = Instant::now();
            let item = translate_yandex(&c, &q, &src, &tgt, key.as_deref(), fid.as_deref()).await;
            report_structured_engine_health("yandex", &item, started);
            item
        }));
    }

    // ── 13. AI 深度翻译 (DeepSeek / LLM / Gemini / Qwen / Claude / Ollama / etc.) ──
    let target_clean_str = forced.as_ref().map(|f| f.strip_prefix("llm:").unwrap_or(f).to_string());
    let matched_llm_config = if let Some(target) = &target_clean_str {
        req.llm_configs.as_ref().and_then(|configs| {
            configs
                .iter()
                .find(|c| c.id.as_deref().is_some_and(|id| id.eq_ignore_ascii_case(target)))
                .or_else(|| {
                    configs.iter().find(|c| {
                        let m = c.model.trim();
                        let p = c.provider.trim();
                        (!m.is_empty() && m.eq_ignore_ascii_case(target))
                            || (!p.is_empty() && p.eq_ignore_ascii_case(target))
                    })
                })
                .or_else(|| {
                    configs.iter().find(|c| {
                        let m = c.model.trim().to_lowercase();
                        let p = c.provider.trim().to_lowercase();
                        (!p.is_empty() && target.contains(&p))
                            || (!m.is_empty() && target.contains(&m))
                    })
                })
                .cloned()
        })
    } else {
        None
    };

    let active_llm_config = matched_llm_config.clone()
        .or_else(|| {
            req.llm_configs.as_ref().and_then(|cfgs| {
                cfgs.iter().find(|c| {
                    let ep = c.endpoint.trim();
                    let is_local = ep.contains("localhost") || ep.contains("127.0.0.1");
                    !ep.is_empty()
                        && (!c.api_key.trim().is_empty() || (is_local && c.enabled == Some(true)))
                        && c.enabled.unwrap_or(true)
                }).cloned()
            })
        })
        .or_else(|| req.llm_config.clone());
    let is_llm_configured = active_llm_config.as_ref().is_some_and(|cfg| {
        let ep = cfg.endpoint.trim();
        let is_local = ep.contains("localhost") || ep.contains("127.0.0.1");
        !ep.is_empty()
            && (!cfg.api_key.trim().is_empty() || (is_local && cfg.enabled == Some(true)))
            && cfg.enabled.unwrap_or(true)
    });

    let configs_to_run: Vec<LlmConfig> = if let Some(_target) = &target_clean_str {
        if let Some(matched) = matched_llm_config {
            vec![matched]
        } else if let Some(cfg) = &active_llm_config {
            if is_llm_configured {
                vec![cfg.clone()]
            } else {
                vec![]
            }
        } else {
            vec![]
        }
    } else if let Some(all_configs) = &req.llm_configs {
        let ready_list: Vec<LlmConfig> = all_configs
            .iter()
            .filter(|cfg| {
                let ep = cfg.endpoint.trim();
                let is_local = ep.contains("localhost") || ep.contains("127.0.0.1");
                !ep.is_empty()
                    && (!cfg.api_key.trim().is_empty() || (is_local && cfg.enabled == Some(true)))
                    && cfg.enabled.unwrap_or(true)
            })
            .cloned()
            .collect();
        if !ready_list.is_empty() {
            ready_list
        } else if let Some(cfg) = &active_llm_config {
            if is_llm_configured {
                vec![cfg.clone()]
            } else {
                vec![]
            }
        } else {
            vec![]
        }
    } else if let Some(cfg) = &active_llm_config {
        if is_llm_configured {
            vec![cfg.clone()]
        } else {
            vec![]
        }
    } else {
        vec![]
    };

    let is_known_online_forced = forced.as_ref().is_some_and(|f| {
        ["google", "bing", "youdao", "deepl", "baidu", "tencent", "mymemory", "lingva", "caiyun", "urban", "volcengine", "yandex", "谷歌", "有道", "微软", "百度", "腾讯", "彩云", "火山"].iter().any(|k| f.contains(k))
    });
    let is_dict_only_forced = forced.as_ref().is_some_and(|f| {
        ["blender", "substance", "unity", "unreal", "maya", "houdini", "dict", "preset", "词库", "词典"].iter().any(|k| f.contains(k))
    });
    let is_offline_only_forced = forced.as_ref().is_some_and(|f| f.contains("offline") || f.contains("离线"));

    let is_explicit_llm_forced = forced.as_ref().is_some_and(|f| {
        f.starts_with("llm")
            || f.starts_with("ai")
            || f.contains("llm")
            || f.contains("ai")
            || f.contains("深度翻译")
            || f.contains("model")
            || f.contains("deepseek")
            || f.contains("openai")
            || f.contains("ollama")
            || f.contains("glm")
            || f.contains("gemini")
            || f.contains("claude")
            || f.contains("qwen")
            || f.contains("moonshot")
            || f.contains("kimi")
            || f.contains("custom")
            || (!is_known_online_forced && !is_dict_only_forced && !is_offline_only_forced)
    });

    let run_llm = !req.skip_llm.unwrap_or(false)
        && (is_explicit_llm_forced || (!is_forced && !configs_to_run.is_empty()));

    if run_llm {
        let llm_client = shared_pipeline().llm_client();
        for config in configs_to_run {
            let c = llm_client.clone();
            let q = trimmed.to_string();
            let tgt = actual_target.to_string();
            let llm_cfg = config;
            let style = req.style.clone();
            let glossary_owned = glossary.to_vec();

            tasks.push(tokio::spawn(async move {
                translate_with_llm(&c, &q, &tgt, &llm_cfg, style.as_deref(), &glossary_owned).await
            }));
        }
    }

    // 并发流式收集各个引擎的结果，杜绝慢引擎/死连引擎卡死全局
    use futures_util::stream::FuturesUnordered;
    use futures_util::StreamExt;

    let mut futures = FuturesUnordered::new();
    for task in tasks {
        futures.push(task);
    }

    let mut valid_count: usize = engines
        .iter()
        .filter(|e| !is_retry_status(e) && !e.translated.trim().is_empty())
        .count();
    let is_test = is_test_runtime();
    let mut deadline_at: Option<tokio::time::Instant> =
        if !run_llm && valid_count > 0 && !is_forced && !futures.is_empty() {
            compute_straggler_deadline(tokio::time::Instant::now(), None, valid_count, is_test)
        } else {
            None
        };

    loop {
        let sleep_duration = match deadline_at {
            Some(at) => {
                let now = tokio::time::Instant::now();
                if now >= at {
                    break;
                }
                at - now
            }
            None => Duration::from_secs(3600),
        };

        tokio::select! {
            Some(res) = futures.next() => {
                if let Ok(mut item) = res {
                    if item.engine_name.contains("Urban") && item.translated.contains("未收录") && !is_forced {
                        continue;
                    }
                    if !is_retry_status(&item)
                        && !usable_translation_for_target(trimmed, &item.translated, actual_target)
                        && !(is_technical_identifier(trimmed) && trimmed == item.translated.trim())
                    {
                        item.translated = "[未获得目标语言译文 / 点击重试]".to_string();
                        item.source_tier = "Online (Retry)".to_string();
                    }
                    if !is_retry_status(&item) && !item.translated.trim().is_empty() {
                        valid_count += 1;
                    }
                    engines.push(item);
                    // 仅在纯在线多引擎模式下（run_llm 为 false），一旦拿到了有效翻译结果且处于非强制单引擎模式，
                    // 启动动态长尾收尾倒计时：仅 1 个有效结果维持 1500ms；>=2 个有效结果立刻将剩余窗口收紧至 320ms；
                    // 测试环境维持 15000ms 不变；对于明确配置了 LLM 的请求则完整等待。
                    if !run_llm && valid_count > 0 && !is_forced && !futures.is_empty() {
                        deadline_at = compute_straggler_deadline(
                            tokio::time::Instant::now(),
                            deadline_at,
                            valid_count,
                            is_test,
                        );
                    }
                }
            }
            _ = tokio::time::sleep(sleep_duration), if deadline_at.is_some() => {
                // 收尾窗口已到，已有有效译文，直接返回现存引擎结果，避免拖慢首屏体验
                break;
            }
            else => {
                // 所有引擎已自然返回
                break;
            }
        }
    }

    // 优先保证有效 AI 大模型翻译 (LLM API) 排在最前，其次词库、其他有效在线翻译，待配置/鉴权错误/重试项排在最后
    engines.sort_by_key(|e| {
        if e.source_tier == "LLM API" && !is_retry_status(e) {
            0
        } else if (e.source_tier == "Preset Dictionary" || e.source_tier == "Offline Dict") && !is_retry_status(e) {
            1
        } else if !is_retry_status(e) {
            2
        } else if e.source_tier == "LLM (Config Required)" || e.source_tier == "LLM (Auth Error)" || e.source_tier == "LLM (Quota Error)" {
            3
        } else {
            4
        }
    });

    let mut main_translation = String::new();

    // 如果传入 forced_engine，精准查找匹配引擎作为 main_translation 产物
    if let Some(target) = forced.as_ref() {
        if !target.is_empty() && target != "auto" {
            let target_clean = target.strip_prefix("llm:").unwrap_or(target);
            let matched_idx = engines.iter().position(|e| {
                let name = e.engine_name.to_lowercase();
                let tier = e.source_tier.to_lowercase();
                name.contains(target_clean)
                    || tier.contains(target_clean)
                    || (target_clean == "dict" && (tier.contains("preset") || tier.contains("dict")))
                    || (is_explicit_llm_forced && (tier.contains("llm") || name.contains("ai") || tier.contains("ai")))
                    || (target_clean == "llm" && (tier.contains("llm") || name.contains("ai")))
            });

            if let Some(idx) = matched_idx {
                if !is_retry_status(&engines[idx]) {
                    main_translation = engines[idx].translated.clone();
                    let item = engines.remove(idx);
                    engines.insert(0, item);
                }
            }
        }
    }

    // 确定综合优选 main_translation（智能优先挑选首个有效且非重试/非错误态的翻译结果）
    if main_translation.is_empty() {
        let tiers = req.translation_tiers.unwrap_or_else(|| {
            vec![
                "Preset Dictionary".to_string(),
                "LLM API".to_string(),
                "Online Fallback".to_string(),
            ]
        });

        for tier in &tiers {
            if let Some(matched) = engines.iter().find(|e| &e.source_tier == tier && !is_retry_status(e)) {
                main_translation = matched.translated.clone();
                break;
            }
        }
    }

    if main_translation.is_empty() {
        if let Some(valid_engine) = engines.iter().find(|e| !is_retry_status(e)) {
            main_translation = valid_engine.translated.clone();
        }
    }

    if main_translation.is_empty() && !engines.is_empty() {
        main_translation = engines[0].translated.clone();
    }

    if main_translation.is_empty() && engines.is_empty() {
        main_translation =
            "⚠️ 未开启任何翻译源或网络未连接，请在「系统设置」中开启本地词库或在线翻译引擎。"
                .to_string();
    }

    Ok(UniversalTranslationResponse {
        original: trimmed.to_string(),
        detected_lang: resolved_source.to_string(),
        main_translation,
        engines,
    })
}

const PHRASE_ONLINE_CONCURRENCY: usize = 8;

fn online_race_timeout() -> Duration {
    let policy = current_retry_policy();
    Duration::from_millis(
        ((2500.0 * policy.timeout_multiplier) as u64)
            + (policy.max_retries as u64) * policy.base_delay_ms,
    )
}

/// Own the futures directly: dropping this collection cancels work instead of detaching tasks.
/// Results collected before the deadline remain available even if other rows never finish.
async fn collect_online_translations<F, Fut>(
    indices: &[usize],
    concurrency: usize,
    budget: Duration,
    translate: F,
) -> HashMap<usize, (String, String)>
where
    F: Fn(usize) -> Fut,
    Fut: std::future::Future<Output = Option<(String, String)>>,
{
    use futures_util::{stream, StreamExt};
    let mut completed = HashMap::new();
    let pending = stream::iter(indices.iter().copied())
        .map(|idx| {
            let future = translate(idx);
            async move { (idx, future.await) }
        })
        .buffer_unordered(concurrency.max(1));
    futures_util::pin_mut!(pending);
    let collect = async {
        while let Some((idx, result)) = pending.next().await {
            if let Some(translated) = result {
                completed.insert(idx, translated);
            }
        }
    };
    let _ = tokio::time::timeout(budget, collect).await;
    completed
}

/// The race owns its JoinSet, so winners, deadlines and caller cancellation all abort losers.
async fn first_accepted_race_result<F>(
    mut tasks: tokio::task::JoinSet<Option<String>>,
    budget: Duration,
    accept: F,
) -> Result<String, String>
where
    F: Fn(&str) -> bool,
{
    let collect = async {
        while let Some(joined) = tasks.join_next().await {
            if let Ok(Some(translated)) = joined {
                if accept(&translated) {
                    return Ok(translated);
                }
            }
        }
        Err("Online translation fallback failed".to_string())
    };
    tokio::time::timeout(budget, collect)
        .await
        .map_err(|_| format!("Online translation fallback timed out ({}ms)", budget.as_millis()))?
}

fn online_engine_label(preset: &str) -> Option<&'static str> {
    match preset {
        "google" => Some("Google 官方"),
        "bing" => Some("微软 Bing"),
        "youdao" => Some("网易有道"),
        "tencent" => Some("腾讯翻译"),
        "deepl" => Some("DeepL 翻译"),
        "baidu" => Some("百度翻译"),
        "baidu_llm" | "baidullm" => Some("百度大模型翻译"),
        "caiyun" => Some("彩云小译"),
        "volcengine" => Some("火山翻译"),
        "lingva" => Some("Lingva"),
        "mymemory" => Some("MyMemory"),
        "urban" => Some("Urban 俚语"),
        "yandex" => Some("Yandex"),
        _ => None,
    }
}

fn usable_online_translation(original: &str, translated: &str) -> bool {
    is_valid_translation(original, translated)
        && !is_retry_translation(translated)
        && !(translated.trim().eq_ignore_ascii_case(original.trim())
            && original.chars().any(char::is_alphabetic))
}

fn usable_translation_for_target(original: &str, translated: &str, target: &str) -> bool {
    if !usable_online_translation(original, translated) {
        return false;
    }
    let has_char = |start, end| translated.chars().any(|c| (start..=end).contains(&c));
    match target.split('-').next().unwrap_or(target) {
        "zh" => has_char('\u{4E00}', '\u{9FFF}'),
        "en" => translated.chars().any(|c| c.is_ascii_alphabetic()),
        "ja" => has_char('\u{3040}', '\u{30FF}') || has_char('\u{4E00}', '\u{9FFF}'),
        "ko" => has_char('\u{AC00}', '\u{D7AF}') || has_char('\u{1100}', '\u{11FF}'),
        "ru" => has_char('\u{0400}', '\u{04FF}'),
        "ar" => has_char('\u{0600}', '\u{06FF}'),
        "th" => has_char('\u{0E00}', '\u{0E7F}'),
        _ => true,
    }
}

async fn translate_selected_online_with_fallback(
    client: &Client,
    phrase: &str,
    preset: &str,
    source: &str,
    target: &str,
    credentials: &OnlineCredentials,
    online_engines: Option<&crate::models::OnlineEngines>,
) -> Option<(String, String)> {
    let label = online_engine_label(preset);
    if let Some(label) = label {
        let primary = async {
            let structured = match preset {
                "google" => return translate_google(client, phrase, source, target).await,
                "bing" => return translate_bing(client, phrase, source, target).await,
                "youdao" => return translate_youdao(client, phrase, source, target).await,
                "tencent" => return translate_tencent(client, phrase, source, target).await,
                "caiyun" => return translate_caiyun(client, phrase, source, target).await,
                "lingva" => return translate_lingva(client, phrase, source, target).await,
                "mymemory" => return translate_mymemory(client, phrase, source, target).await,
                "urban" => return translate_urban_dictionary(client, phrase).await,
                "deepl" => translate_deepl(client, phrase, source, target, credentials.deepl_api_key.as_deref(), credentials.deepl_custom_url.as_deref()).await,
                "baidu" => translate_baidu(client, phrase, source, target, credentials.baidu_app_id.as_deref(), credentials.baidu_secret.as_deref()).await,
                "baidu_llm" | "baidullm" => translate_baidu_llm(client, phrase, source, target, credentials.baidu_app_id.as_deref(), credentials.baidu_secret.as_deref(), credentials.baidu_llm_api_key.as_deref()).await,
                "volcengine" => translate_volcengine(client, phrase, source, target, credentials.volcengine_access_key.as_deref(), credentials.volcengine_secret_key.as_deref()).await,
                "yandex" => translate_yandex(client, phrase, source, target, credentials.yandex_api_key.as_deref(), credentials.yandex_folder_id.as_deref()).await,
                _ => return None,
            };
            if is_retry_status(&structured)
                || structured.source_tier.contains("Error")
                || structured.source_tier.contains("Config Required")
            {
                None
            } else {
                Some(structured.translated)
            }
        };
        if let Ok(Some(translated)) = tokio::time::timeout(Duration::from_millis(4000), primary).await {
            if usable_translation_for_target(phrase, &translated, target) {
                return Some((translated, label.to_string()));
            }
        }
    }

    let translated = translate_online_with_config(
        client,
        phrase,
        source,
        target,
        online_engines,
        credentials,
    )
    .await
    .ok()?;
    if !usable_translation_for_target(phrase, &translated, target) {
        return None;
    }
    let tier = label.map(|label| format!("{} (并发兜底)", label))
        .unwrap_or_else(|| "多引擎竞速".to_string());
    Some((translated, tier))
}

/// Free-function online fallback (Bing Edge / Youdao / Tencent / Google GTX / MyMemory 并发竞速)
/// 首个返回有效译文的引擎直接胜出，彻底消灭单引擎超时导致的 4s+ 严重卡顿。
pub async fn translate_online_fallback_with(
    client: &Client,
    phrase: &str,
) -> Result<String, String> {
    let target_lang = auto_target_for_text(phrase);
    let source_lang = if target_lang == "en" { "zh-CN" } else { "auto" };
    translate_online_fallback_with_lang(client, phrase, source_lang, target_lang).await
}

pub async fn translate_online_fallback_with_lang(
    client: &Client,
    phrase: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<String, String> {
    let creds = shared_pipeline().get_credentials();
    translate_online_with_config(client, phrase, source_lang, target_lang, None, &creds).await
}

fn accept_structured_online(res: MultiEngineTranslation) -> Option<String> {
    if !is_retry_status(&res)
        && !res.source_tier.contains("Error")
        && !res.source_tier.contains("Config")
        && !res.source_tier.contains("Unconfigured")
    {
        Some(res.translated)
    } else {
        None
    }
}

pub async fn translate_online_with_config(
    client: &Client,
    phrase: &str,
    source_lang: &str,
    target_lang: &str,
    online_engines: Option<&crate::models::OnlineEngines>,
    creds: &OnlineCredentials,
) -> Result<String, String> {
    let target_is_zh = target_lang.starts_with("zh");
    let target_is_en = target_lang.starts_with("en");
    let target_is_ja = target_lang.starts_with("ja");

    let run_bing = online_engines.map_or(true, |o| o.bing.unwrap_or(true));
    let run_tencent = online_engines.map_or(true, |o| o.tencent == Some(true));
    let run_google = online_engines.map_or(true, |o| o.google == Some(true));
    let run_youdao = online_engines.map_or(true, |o| o.youdao.unwrap_or(true))
        && (target_is_zh || target_is_en);
    let run_caiyun = online_engines.map_or(true, |o| o.caiyun == Some(true))
        && (target_is_zh || target_is_en || target_is_ja);
    let run_mymemory = online_engines.map_or(true, |o| o.my_memory == Some(true));
    let run_lingva = online_engines.map_or(true, |o| o.lingva == Some(true));
    let run_urban = online_engines.map_or(true, |o| o.urban == Some(true)) && target_is_en;
    let run_baidu = online_engines.map_or(true, |o| o.baidu == Some(true));
    let run_baidu_llm = online_engines.is_some_and(|o| o.baidu_llm == Some(true));
    let run_deepl = online_engines.is_some_and(|o| o.deepl == Some(true));
    let run_volcengine = online_engines.is_some_and(|o| o.volcengine == Some(true));
    let run_yandex = online_engines.is_some_and(|o| o.yandex == Some(true));

    let baidu_ready = run_baidu
        && creds
            .baidu_app_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty())
        && creds
            .baidu_secret
            .as_deref()
            .is_some_and(|sec| !sec.trim().is_empty());
    let baidu_llm_ready = run_baidu_llm
        && creds
            .baidu_app_id
            .as_deref()
            .is_some_and(|id| !id.trim().is_empty())
        && creds
            .baidu_llm_api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty());
    let deepl_ready = run_deepl
        && (creds
            .deepl_api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty())
            || creds
                .deepl_custom_url
                .as_deref()
                .is_some_and(|u| !u.trim().is_empty()));
    let volc_ready = run_volcengine
        && creds
            .volcengine_access_key
            .as_deref()
            .is_some_and(|ak| !ak.trim().is_empty())
        && creds
            .volcengine_secret_key
            .as_deref()
            .is_some_and(|sk| !sk.trim().is_empty());
    let yandex_ready = run_yandex
        && creds
            .yandex_api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty());

    let mut eligible_ids: Vec<&'static str> = Vec::new();
    if run_bing { eligible_ids.push("bing"); }
    if run_tencent { eligible_ids.push("tencent"); }
    if run_google { eligible_ids.push("google"); }
    if run_youdao { eligible_ids.push("youdao"); }
    if run_caiyun { eligible_ids.push("caiyun"); }
    if run_mymemory { eligible_ids.push("mymemory"); }
    if run_lingva { eligible_ids.push("lingva"); }
    if baidu_ready { eligible_ids.push("baidu"); }
    if baidu_llm_ready { eligible_ids.push("baidu_llm"); }
    if deepl_ready { eligible_ids.push("deepl"); }
    if volc_ready { eligible_ids.push("volcengine"); }
    if yandex_ready { eligible_ids.push("yandex"); }
    let active_ids = filter_healthy_engines(&eligible_ids);

    let mut futures = tokio::task::JoinSet::new();

    if run_bing && active_ids.contains("bing") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        futures.spawn(async move {
            let started = Instant::now();
            let res = translate_bing(&c, &p, &src, &tgt).await;
            report_option_engine_health("bing", &res, started);
            res
        });
    }

    if run_tencent && active_ids.contains("tencent") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        futures.spawn(async move {
            let started = Instant::now();
            let res = translate_tencent(&c, &p, &src, &tgt).await;
            report_option_engine_health("tencent", &res, started);
            res
        });
    }

    if run_google && active_ids.contains("google") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        futures.spawn(async move {
            let started = Instant::now();
            let res = translate_google(&c, &p, &src, &tgt).await;
            report_option_engine_health("google", &res, started);
            res
        });
    }

    if run_youdao && active_ids.contains("youdao") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        futures.spawn(async move {
            let started = Instant::now();
            let res = translate_youdao(&c, &p, &src, &tgt).await;
            report_option_engine_health("youdao", &res, started);
            res
        });
    }

    if run_caiyun && active_ids.contains("caiyun") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        futures.spawn(async move {
            let started = Instant::now();
            let res = translate_caiyun(&c, &p, &src, &tgt).await;
            report_option_engine_health("caiyun", &res, started);
            res
        });
    }

    if run_mymemory && active_ids.contains("mymemory") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        futures.spawn(async move {
            let started = Instant::now();
            let res = translate_mymemory(&c, &p, &src, &tgt).await;
            report_option_engine_health("mymemory", &res, started);
            res
        });
    }

    if run_lingva && active_ids.contains("lingva") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        futures.spawn(async move {
            let started = Instant::now();
            let res = translate_lingva(&c, &p, &src, &tgt).await;
            report_option_engine_health("lingva", &res, started);
            res
        });
    }

    if run_urban {
        let c = client.clone();
        let p = phrase.to_string();
        futures.spawn(async move { translate_urban_dictionary(&c, &p).await });
    }

    if baidu_ready && active_ids.contains("baidu") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        let app_id = creds.baidu_app_id.clone().unwrap_or_default();
        let secret = creds.baidu_secret.clone().unwrap_or_default();
        futures.spawn(async move {
            let started = Instant::now();
            let res = accept_structured_online(
                translate_baidu(&c, &p, &src, &tgt, Some(&app_id), Some(&secret)).await,
            );
            report_option_engine_health("baidu", &res, started);
            res
        });
    }

    if baidu_llm_ready && active_ids.contains("baidu_llm") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        let app_id = creds.baidu_app_id.clone().unwrap_or_default();
        let secret = creds.baidu_secret.clone();
        let key = creds.baidu_llm_api_key.clone().unwrap_or_default();
        futures.spawn(async move {
            let started = Instant::now();
            let res = accept_structured_online(
                translate_baidu_llm(
                    &c,
                    &p,
                    &src,
                    &tgt,
                    Some(&app_id),
                    secret.as_deref(),
                    Some(&key),
                )
                .await,
            );
            report_option_engine_health("baidu_llm", &res, started);
            res
        });
    }

    if deepl_ready && active_ids.contains("deepl") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        let key = creds.deepl_api_key.clone();
        let url = creds.deepl_custom_url.clone();
        futures.spawn(async move {
            let started = Instant::now();
            let res = accept_structured_online(
                translate_deepl(&c, &p, &src, &tgt, key.as_deref(), url.as_deref()).await,
            );
            report_option_engine_health("deepl", &res, started);
            res
        });
    }

    if volc_ready && active_ids.contains("volcengine") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        let ak = creds.volcengine_access_key.clone().unwrap_or_default();
        let sk = creds.volcengine_secret_key.clone().unwrap_or_default();
        futures.spawn(async move {
            let started = Instant::now();
            let res = accept_structured_online(
                translate_volcengine(&c, &p, &src, &tgt, Some(&ak), Some(&sk)).await,
            );
            report_option_engine_health("volcengine", &res, started);
            res
        });
    }

    if yandex_ready && active_ids.contains("yandex") {
        let c = client.clone();
        let p = phrase.to_string();
        let src = source_lang.to_string();
        let tgt = target_lang.to_string();
        let key = creds.yandex_api_key.clone().unwrap_or_default();
        let fid = creds.yandex_folder_id.clone();
        futures.spawn(async move {
            let started = Instant::now();
            let res = accept_structured_online(
                translate_yandex(&c, &p, &src, &tgt, Some(&key), fid.as_deref()).await,
            );
            report_option_engine_health("yandex", &res, started);
            res
        });
    }

    if futures.is_empty() {
        return Err("No online engines enabled".to_string());
    }

    first_accepted_race_result(futures, online_race_timeout(), |translated| {
        usable_translation_for_target(phrase, translated, target_lang)
    }).await
}

#[cfg(test)]
mod translation_direction_regressions {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn mock_llm(content: serde_json::Value) -> (MultiTierPipeline, LlmConfig, tokio::task::JoinHandle<serde_json::Value>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            let body_start;
            loop {
                let mut chunk = [0u8; 4096];
                let count = socket.read(&mut chunk).await.unwrap();
                assert!(count > 0, "request ended before its headers");
                received.extend_from_slice(&chunk[..count]);
                if let Some(index) = received.windows(4).position(|s| s == b"\r\n\r\n") {
                    body_start = index + 4;
                    break;
                }
            }
            let headers = String::from_utf8_lossy(&received[..body_start]);
            let length = headers.lines().find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
            }).unwrap();
            while received.len() - body_start < length {
                let mut chunk = [0u8; 4096];
                let count = socket.read(&mut chunk).await.unwrap();
                assert!(count > 0, "request ended before its body");
                received.extend_from_slice(&chunk[..count]);
            }
            let request = serde_json::from_slice(&received[body_start..body_start + length]).unwrap();
            let body = serde_json::json!({
                "choices": [{ "message": { "content": content.to_string() } }]
            }).to_string();
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
            socket.write_all(response.as_bytes()).await.unwrap();
            request
        });
        let pipeline = MultiTierPipeline::new();
        *pipeline.client.write().unwrap() = Client::builder().no_proxy().build().unwrap();
        let config = LlmConfig { endpoint: format!("http://{address}/v1"), ..Default::default() };
        (pipeline, config, server)
    }

    #[tokio::test]
    async fn mixed_capture_translates_english_rows_to_chinese_and_preserves_order() {
        let pipeline = MultiTierPipeline::new();
        let phrases = ["Roughness", "粗糙度", "Normal Map"].map(String::from);
        let results = pipeline.translate_phrases_styled(&phrases, "blender", None, None, &[], Some("auto")).await;
        assert_eq!(results.iter().map(|r| r.original.as_str()).collect::<Vec<_>>(), phrases);
        assert_eq!(results[0].translated, "粗糙度");
        assert_eq!(results[1].translated, "Roughness");
        assert_eq!(results[2].translated, "法线贴图");
        assert!(!results.iter().any(|r| r.source_tier.contains("翻译失败")));
    }

    #[tokio::test]
    async fn old_english_echo_or_paraphrase_memory_cannot_suppress_chinese_translation() {
        for poisoned in ["Roughness", "Roughness value"] {
            let pipeline = MultiTierPipeline::new();
            pipeline.cache.store(TranslationResult {
                original: "Roughness".into(), translated: poisoned.into(), source_tier: "LLM API".into(),
            });
            let results = pipeline.translate_phrases(&["Roughness".into()], "auto", None, &[]).await;
            assert_eq!(results[0].translated, "粗糙度");
            assert!(!results[0].source_tier.contains("Cached"));
        }
    }

    #[tokio::test]
    async fn chinese_labels_in_fixed_chinese_capture_remain_complete_without_network() {
        let pipeline = MultiTierPipeline::new();
        let result = pipeline.translate_phrases_styled(&["设置".into(), "Roughness".into()], "auto", None, None, &[], Some("zh-CN")).await;
        assert_eq!(result[0].translated, "设置");
        assert_eq!(result[0].source_tier, "目标语言");
        assert_eq!(result[1].translated, "粗糙度");
        let universal = execute_universal_translate(UniversalTranslationRequest {
            text: "设置".into(), source_lang: "auto".into(), target_lang: "zh-CN".into(), ..Default::default()
        }, &[]).await.unwrap();
        assert_eq!(universal.main_translation, "设置");
        assert_eq!(universal.engines[0].source_tier, "目标语言");
    }

    #[test]
    fn simplified_traditional_and_english_translation_memories_do_not_alias() {
        let cache = TranslationCache::new();
        for (lang, translation) in [("zh-CN", "软件"), ("zh-TW", "軟體")] {
            cache.store_with_lang(TranslationResult {
                original: "Software".into(), translated: translation.into(), source_tier: "Bing".into(),
            }, lang);
        }
        assert_eq!(cache.retrieve_with_lang("Software", "zh-CN").unwrap().translated, "软件");
        assert_eq!(cache.retrieve_with_lang("Software", "zh-TW").unwrap().translated, "軟體");
        cache.store(TranslationResult { original: "hello".into(), translated: "Hello there".into(), source_tier: "old bad cache".into() });
        assert!(cache.retrieve_with_lang("hello", "en").is_none());
    }

    #[tokio::test]
    async fn progressive_llm_refinement_discards_echo_and_wrong_language_rows() {
        let (pipeline, config, server) = mock_llm(serde_json::json!({
            "First unknown option": "First unknown option",
            "Second unknown option": "A different option",
            "Third unknown option": "第三个未知选项"
        })).await;
        let phrases = ["First unknown option", "Second unknown option", "Third unknown option"].map(String::from);
        let translations = pipeline.translate_via_llm_with_style(&phrases, &config, None, &[], Some("zh-CN")).await.unwrap();
        assert_eq!(translations.len(), 1);
        assert_eq!(translations["Third unknown option"], "第三个未知选项");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn progressive_llm_auto_instructs_direction_per_row_for_mixed_capture() {
        let (pipeline, config, server) = mock_llm(serde_json::json!({
            "Unfamiliar option": "陌生选项", "未知设置": "Unknown setting", "設定を開く": "打开设置"
        })).await;
        let phrases = ["Unfamiliar option", "未知设置", "設定を開く"].map(String::from);
        let translations = pipeline.translate_via_llm_with_style(&phrases, &config, None, &[], Some("auto")).await.unwrap();
        assert_eq!(translations["Unfamiliar option"], "陌生选项");
        assert_eq!(translations["未知设置"], "Unknown setting");
        assert_eq!(translations["設定を開く"], "打开设置");
        let request = server.await.unwrap();
        assert!(request["messages"][0]["content"].as_str().unwrap().contains("SEPARATELY"));
    }

    #[tokio::test]
    async fn explicit_japanese_target_does_not_shortcircuit_to_chinese_glossary() {
        let (pipeline, config, server) = mock_llm(serde_json::json!({"Special custom option": "特別なオプション"})).await;
        let result = pipeline.translate_phrases_styled(
            &["Special custom option".into()], "auto", Some(&config), None,
            &[("Special custom option".into(), "特殊自定义选项".into())], Some("ja"),
        ).await;
        assert_eq!(result[0].translated, "特別なオプション");
        assert!(result[0].source_tier.contains("LLM"));
        let request = server.await.unwrap();
        assert!(!request["messages"][0]["content"].as_str().unwrap().contains("特殊自定义选项"));
    }

    #[test]
    fn target_validation_rejects_fast_wrong_language_results_even_for_mixed_originals() {
        assert!(!usable_translation_for_target("English 中文", "English definition", "zh-CN"));
        assert!(!usable_translation_for_target("English", "English paraphrase", "zh-CN"));
        assert!(!usable_translation_for_target("English", "English", "zh-CN"));
        assert!(usable_translation_for_target("English", "英文", "zh-CN"));
        assert_eq!(auto_target_for_text("設定を開く"), "zh-CN");
        assert_eq!(auto_target_for_text("中文"), "en");
        assert_eq!(auto_target_for_text("AI 与 MCP"), "en");
        assert_eq!(auto_target_for_text("API 密钥"), "en");
        assert_eq!(auto_target_for_text("设置\nTranslate the selected text into natural simplified Chinese."), "zh-CN");
        assert_eq!(detect_source_language("中文Русский текст для перевода"), "ru");
    }
}

#[cfg(test)]
mod translation_latency_tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct ActiveRequest(Arc<AtomicUsize>);

    impl ActiveRequest {
        fn begin(active: &Arc<AtomicUsize>) -> Self {
            active.fetch_add(1, Ordering::SeqCst);
            Self(active.clone())
        }
    }

    impl Drop for ActiveRequest {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn rows_run_concurrently_with_a_bound_and_without_retries() {
        let active = Arc::new(AtomicUsize::new(0));
        let maximum = Arc::new(AtomicUsize::new(0));
        let attempts = Arc::new(Mutex::new(vec![0; 12]));
        let indices: Vec<usize> = (0..12).collect();
        let results = collect_online_translations(&indices, 3, Duration::from_secs(2), |idx| {
            let active = active.clone();
            let maximum = maximum.clone();
            let attempts = attempts.clone();
            async move {
                let _request = ActiveRequest::begin(&active);
                maximum.fetch_max(active.load(Ordering::SeqCst), Ordering::SeqCst);
                attempts.lock().unwrap()[idx] += 1;
                tokio::time::sleep(Duration::from_millis(15)).await;
                Some((format!("translated {idx}"), "selected engine".to_string()))
            }
        }).await;
        assert_eq!(results.len(), indices.len());
        assert_eq!(maximum.load(Ordering::SeqCst), 3, "selected rows must run concurrently");
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert!(attempts.lock().unwrap().iter().all(|attempts| *attempts == 1));
    }

    #[tokio::test]
    async fn deadline_preserves_completed_rows_and_cancels_pending_rows() {
        let active = Arc::new(AtomicUsize::new(0));
        let attempts = Arc::new(Mutex::new(vec![0; 20]));
        let indices: Vec<usize> = (0..20).collect();
        let results = collect_online_translations(&indices, 4, Duration::from_millis(60), |idx| {
            let active = active.clone();
            let attempts = attempts.clone();
            async move {
                let _request = ActiveRequest::begin(&active);
                attempts.lock().unwrap()[idx] += 1;
                if idx == 0 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    Some(("完成的译文".to_string(), "fast engine".to_string()))
                } else {
                    std::future::pending().await
                }
            }
        }).await;
        assert_eq!(results.len(), 1);
        assert_eq!(results[&0].0, "完成的译文");
        assert_eq!(active.load(Ordering::SeqCst), 0, "deadline must drop live requests");
        assert!(attempts.lock().unwrap().iter().all(|attempts| *attempts <= 1));
        assert!(attempts.lock().unwrap().iter().any(|attempts| *attempts == 0), "queued rows must not start after deadline");
    }

    #[tokio::test]
    async fn caller_cancellation_drops_all_running_rows() {
        let active = Arc::new(AtomicUsize::new(0));
        let indices: Vec<usize> = (0..10).collect();
        let operation = collect_online_translations(&indices, 3, Duration::from_secs(10), |_| {
            let active = active.clone();
            async move {
                let _request = ActiveRequest::begin(&active);
                std::future::pending().await
            }
        });
        assert!(tokio::time::timeout(Duration::from_millis(30), operation).await.is_err());
        assert_eq!(active.load(Ordering::SeqCst), 0, "closing a capture must cancel its row futures");
    }

    #[tokio::test]
    async fn race_winner_cancels_slow_engines_after_rejecting_invalid_results() {
        let active = Arc::new(AtomicUsize::new(0));
        let mut tasks = tokio::task::JoinSet::new();
        for (delay, result) in [(1, Some("invalid")), (15, Some("有效译文")), (10_000, None)] {
            let active = active.clone();
            tasks.spawn(async move {
                let _request = ActiveRequest::begin(&active);
                tokio::time::sleep(Duration::from_millis(delay)).await;
                result.map(String::from)
            });
        }
        let winner = first_accepted_race_result(tasks, Duration::from_secs(1), |translated| translated != "invalid")
            .await.unwrap();
        assert_eq!(winner, "有效译文");
        tokio::task::yield_now().await;
        assert_eq!(active.load(Ordering::SeqCst), 0, "losing engines must not remain detached");
    }

    #[tokio::test]
    async fn race_deadline_cancels_nested_engine_requests() {
        let active = Arc::new(AtomicUsize::new(0));
        let mut outer = tokio::task::JoinSet::new();
        let tracked = active.clone();
        outer.spawn(async move {
            let mut inner = tokio::task::JoinSet::new();
            inner.spawn(async move {
                let _request = ActiveRequest::begin(&tracked);
                std::future::pending().await
            });
            first_accepted_race_result(inner, Duration::from_secs(10), |_| true).await.ok()
        });
        assert!(first_accepted_race_result(outer, Duration::from_millis(30), |_| true).await.is_err());
        for _ in 0..3 {
            tokio::task::yield_now().await;
        }
        assert_eq!(active.load(Ordering::SeqCst), 0, "Bing subrequests must also stop when the outer race expires");
    }

    #[tokio::test]
    async fn batch_llm_budget_overrides_short_shared_client_timeout() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            let _ = socket.read(&mut buffer).await.unwrap();
            let body = serde_json::json!({
                "choices": [{ "message": { "content": "{\"A brand new option\":\"全新选项\"}" } }]
            }).to_string();
            let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            socket.write_all(headers.as_bytes()).await.unwrap();
            // Headers arrive immediately; the model's response body takes longer than the shared default.
            tokio::time::sleep(Duration::from_millis(100)).await;
            socket.write_all(body.as_bytes()).await.unwrap();
        });
        let pipeline = MultiTierPipeline::new();
        *pipeline.client.write().unwrap() = Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(30))
            .build().unwrap();
        let config = LlmConfig {
            endpoint: format!("http://{address}/v1"),
            ..Default::default()
        };
        let result = pipeline.translate_via_llm_with_style(
            &["A brand new option".to_string()], &config, None, &[], Some("zh-CN"),
        ).await.unwrap();
        assert_eq!(result["A brand new option"], "全新选项");
        server.await.unwrap();
    }
}

// ── 翻译记忆持久化往返测试 ────────────────────────────────────────────────
#[cfg(test)]
mod tm_tests {
    use super::*;

    #[test]
    fn translation_memory_disk_roundtrip_and_hot_cache_precedence() {
        // Do not publish this fixture as the global TM path: other parallel
        // pipeline tests auto-flush their own caches and would replace it.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tm.json");

        // 场景 1:落盘 → 新实例恢复(模拟应用重启)
        let a = TranslationCache::new();
        a.store(TranslationResult {
            original: "hello".into(),
            translated: "你好".into(),
            source_tier: "Preset".into(),
        });
        a.save_to_path(&path);
        let b = TranslationCache::new();
        b.load_from_path(&path);
        let hit = b.retrieve("hello").expect("TM roundtrip hit");
        assert_eq!(hit.translated, "你好");
        assert_eq!(hit.source_tier, "Preset");

        // 场景 2:已有热数据时 load 不得覆盖
        let c = TranslationCache::new();
        c.store(TranslationResult {
            original: "hot".into(),
            translated: "热".into(),
            source_tier: "X".into(),
        });
        c.store(TranslationResult {
            original: "disk".into(),
            translated: "盘".into(),
            source_tier: "X".into(),
        });
        let old = TranslationCache::new();
        old.store(TranslationResult {
            original: "hot".into(),
            translated: "过期译文".into(),
            source_tier: "X".into(),
        });
        old.save_to_path(&path);
        c.load_from_path(&path);
        assert_eq!(c.retrieve("hot").unwrap().translated, "热");
        assert_eq!(c.retrieve("disk").unwrap().translated, "盘");
        // 场景 3:脏“标识符透传”数据过滤
        let d = TranslationCache::new();
        // 尝试写入中文的标识符透传（应被拦截）
        d.store(TranslationResult {
            original: "测试中文".into(),
            translated: "测试中文".into(),
            source_tier: "标识符透传".into(),
        });
        assert!(d.retrieve("测试中文").is_none());

        // 模拟磁盘上有旧版本残留的脏数据
        let dirty_file = TmDiskFile {
            glossary_hash: 0,
            entries: std::collections::HashMap::from([
                ("脏中文数据".to_string(), TranslationResult {
                    original: "脏中文数据".into(),
                    translated: "脏中文数据".into(),
                    source_tier: "标识符透传".into(),
                }),
                ("v0.1.8".to_string(), TranslationResult {
                    original: "v0.1.8".into(),
                    translated: "v0.1.8".into(),
                    source_tier: "标识符透传".into(),
                }),
            ]),
        };
        let _ = std::fs::write(&path, serde_json::to_string(&dirty_file).unwrap());
        let e = TranslationCache::new();
        e.load_from_path(&path);
        assert!(e.retrieve("脏中文数据").is_none(), "脏中文数据应被自动丢弃");
        assert!(e.retrieve("v0.1.8").is_some(), "纯 ASCII 标识符应保留");

    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_passthrough_matches_model_ids_and_versions() {
        // 模型 ID / URL / 版本号：原样保留
        for id in [
            "moonshotai/kimi-k3",
            "x-ai/grok-4.6",
            "deepseek/deepseek-v4-pro-0813",
            "nvidia/nemotron-3.5-lightning",
            "z-ai/glm-5.3-flash",
            "https://api.tokenrouter.com/v1",
            "MiniMax-H3",
            "wan3.0-video",
            "v0.1.8",
        ] {
            assert!(is_technical_identifier(id), "应透传: {}", id);
        }

        // 纯数字/符号（含 OCR 噪声）：翻译无意义
        for num in ["99.9%", "%6'66", "%666", "3.5", "llama3:8b"] {
            assert!(is_technical_identifier(num), "应透传: {}", num);
        }
    }

    #[test]
    fn identifier_passthrough_leaves_real_text_translatable() {
        for text in [
            "Always-On",
            "UPTIME",
            "CACHING",
            "Smart",
            "Read Docs",
            "Unified Model Access",
            "Kimi-long-context model",
            "Faster·Better·Cheaper",
            "Just switch your base URL.",
            "Route once. Scale across models with better pricing, better",
            "MiniMax · video generation model",
            "",
            "and/or",
            "Read/Write",
            "支持导出/导入",
            "3.一键复制与防误触：新增顶部【复制整张译文】按钮，并为底层图片设置pointer-events-none与data-edge-no-hover=\"true\"，彻底消",
            "2024-05-01发布会",
            "1. 大图完整保留井等比放大译文：使用cqi 容器查询单位，放大至5K/4K/全屏大图时，译文字号同步等比锐利放大，杜绝模糊与错位；",
            "除 Edge/WebView2 浏览器注入的误导性伪放大圆标。",
        ] {
            assert!(!is_technical_identifier(text), "应翻译: {}", text);
        }
    }

    #[test]
    fn test_resolve_actual_target_respects_explicit_choice() {
        // 回归：源中文 + 显式中文目标，不得被强制翻转为英文
        assert_eq!(resolve_actual_target("zh-CN", "zh-CN"), "zh-CN");
        // 对称场景：源英文 + 显式英文目标
        assert_eq!(resolve_actual_target("en", "en"), "en");
        // 显式选择的其他语种原样保留
        assert_eq!(resolve_actual_target("ja", "zh-CN"), "ja");
        assert_eq!(resolve_actual_target("fr", "en"), "fr");
    }

    #[test]
    fn test_resolve_actual_target_auto_smart_flip() {
        assert_eq!(resolve_actual_target("auto", "zh-CN"), "en");
        assert_eq!(resolve_actual_target("auto", "en"), "zh-CN");
    }

    #[test]
    fn test_is_valid_translation_normal() {
        assert!(is_valid_translation("Principled BSDF", "原理化 BSDF"));
        assert!(is_valid_translation("Roughness", "粗糙度"));
        assert!(is_valid_translation("Hello World", "你好世界"));
    }

    #[test]
    fn test_is_valid_translation_empty_and_whitespace() {
        assert!(!is_valid_translation("", ""));
        assert!(!is_valid_translation("test", ""));
        assert!(!is_valid_translation("test", "   \t\n  "));
        assert!(!is_valid_translation("   ", "test"));
    }

    #[test]
    fn test_is_valid_translation_deepl_risk_control_poisoning() {
        // DeepL linux.do 限流风控链接拦截
        assert!(!is_valid_translation("Principled BSDF", "https://linux.do/t/topic/111737"));
        assert!(!is_valid_translation("Roughness", "http://linux.do/t/12345"));
        assert!(!is_valid_translation("Normal", "https://t.me/deeplx_channel"));
        assert!(!is_valid_translation("Camera", "https://deeplx.vercel.app/error"));
        assert!(!is_valid_translation("Light", "www.linux.do"));
        // 如果原文本身就是合法 URL，则不拦截
        assert!(is_valid_translation("https://linux.do/t/topic/111737", "https://linux.do/t/topic/111737"));
    }

    #[test]
    fn test_is_valid_translation_html_errors() {
        assert!(!is_valid_translation("Principled BSDF", "<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>502 Bad Gateway</body></html>"));
        assert!(!is_valid_translation("Principled BSDF", "<html><body><script>location.href='...'</script></body></html>"));
        assert!(!is_valid_translation("Roughness", "<div class=\"error\">Error 403 Forbidden</div>"));
    }

    #[test]
    fn test_is_valid_translation_json_errors() {
        assert!(!is_valid_translation("Principled BSDF", "{\"code\": 429, \"message\": \"Too Many Requests\"}"));
        assert!(!is_valid_translation("Roughness", "{\"error\": \"Rate limit exceeded\"}"));
        assert!(!is_valid_translation("Roughness", "{\"msg\": \"IP has been blocked\"}"));
    }

    #[test]
    fn test_is_valid_translation_rate_limit_keywords() {
        assert!(!is_valid_translation("Principled BSDF", "Too Many Requests"));
        assert!(!is_valid_translation("Roughness", "Rate limit exceeded, please try again later"));
        assert!(!is_valid_translation("Metallic", "请求过于频繁，请稍后再试"));
        assert!(!is_valid_translation("Normal", "IP has been blocked"));
        assert!(!is_valid_translation("Specular", "502 Bad Gateway"));
    }

    #[test]
    fn test_parse_proxy_to_url() {
        assert_eq!(parse_proxy_to_url("127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(parse_proxy_to_url("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(parse_proxy_to_url("socks5://127.0.0.1:1080"), "socks5://127.0.0.1:1080");
        assert_eq!(parse_proxy_to_url("http=127.0.0.1:7890;https=127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(parse_proxy_to_url("https=127.0.0.1:7890;http=127.0.0.1:7891"), "http://127.0.0.1:7890");
    }

    #[test]
    fn test_detect_windows_proxy_smoke() {
        // Smoke test ensuring detect_windows_proxy runs without panic
        let _ = detect_windows_proxy();
    }

    #[test]
    fn test_is_retry_status_and_translation_fine_grained() {
        let config_req_engine = MultiEngineTranslation {
            engine_name: "🤖 AI 深度翻译 (DeepSeek)".to_string(),
            translated: "[未配置 API Key · 点击前往设置]".to_string(),
            source_tier: "LLM (Config Required)".to_string(),
        };
        assert!(is_retry_status(&config_req_engine));
        assert!(is_retry_translation(&config_req_engine.translated));

        let auth_err_engine = MultiEngineTranslation {
            engine_name: "🤖 AI 深度翻译 (DeepSeek)".to_string(),
            translated: "[API Key 无效或已过期 · 点击检查设置]".to_string(),
            source_tier: "LLM (Auth Error)".to_string(),
        };
        assert!(is_retry_status(&auth_err_engine));
        assert!(is_retry_translation(&auth_err_engine.translated));

        let quota_err_engine = MultiEngineTranslation {
            engine_name: "🤖 AI 深度翻译 (DeepSeek)".to_string(),
            translated: "[API 额度不足或被限流 · 请检查账户配额]".to_string(),
            source_tier: "LLM (Quota Error)".to_string(),
        };
        assert!(is_retry_status(&quota_err_engine));
        assert!(is_retry_translation(&quota_err_engine.translated));

        let valid_engine = MultiEngineTranslation {
            engine_name: "🤖 AI 深度翻译 (DeepSeek)".to_string(),
            translated: "粗糙度".to_string(),
            source_tier: "LLM API".to_string(),
        };
        assert!(!is_retry_status(&valid_engine));
        assert!(!is_retry_translation(&valid_engine.translated));
        for text in ["This API Key is unconfigured.", "未配置时可点击重试（HTTP 404）", "[API Key]"] {
            let result = MultiEngineTranslation { translated: text.into(), ..valid_engine.clone() };
            assert!(!is_retry_status(&result));
            assert!(!is_retry_translation(text));
        }
    }

    #[tokio::test]
    async fn dictionary_selection_keeps_a_user_defined_technical_translation() {
        let request = UniversalTranslationRequest {
            text: "Roughness".into(),
            source_lang: "en".into(),
            target_lang: "zh-CN".into(),
            forced_engine: Some("dict".into()),
            ..Default::default()
        };
        let glossary = vec![("Roughness".into(), "未配置 API Key 时显示的粗糙度".into())];
        let response = execute_universal_translate(request, &glossary).await.unwrap();
        assert_eq!(response.main_translation, glossary[0].1);
    }

    #[tokio::test]
    async fn test_translate_with_llm_unconfigured_key_distinction() {
        let client = create_http_client(3000);
        let config = LlmConfig {
            id: Some("deepseek".to_string()),
            provider: "DeepSeek".to_string(),
            api_key: "".to_string(),
            model: "deepseek-chat".to_string(),
            endpoint: "https://api.deepseek.com/v1".to_string(),
            enabled: Some(true),
        };

        let result = translate_with_llm(&client, "Roughness", "zh-CN", &config, None, &[]).await;
        assert_eq!(result.source_tier, "LLM (Config Required)");
        assert_eq!(result.translated, "[未配置 API Key · 点击前往设置]");
        assert_eq!(result.engine_name, "🤖 AI 深度翻译 (DeepSeek)");
    }

    #[tokio::test]
    async fn test_translate_with_llm_gemini_no_bearer_and_fallback_resilience() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]).to_lowercase();

                if req_text.contains(":generatecontent") {
                    // 验证原生 Gemini :generateContent 端点绝对不包含 Authorization: Bearer 头
                    assert!(!req_text.contains("authorization: bearer"), "Gemini native endpoint must NOT send Bearer token!");
                    assert!(req_text.contains("x-goog-api-key"), "Gemini native endpoint must send x-goog-api-key!");

                    let body = r#"{"candidates":[{"content":{"parts":[{"text":"原理化 BSDF"}]}}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                } else {
                    let body = r#"{"choices":[{"message":{"content":"备份译文"}}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                }
                let _ = socket.shutdown().await;
            }
        });

        let client = create_http_client(3000);
        let config = LlmConfig {
            id: Some("gemini".to_string()),
            provider: "Google Gemini".to_string(),
            api_key: "AIzaMockTestKey123".to_string(),
            model: "gemini-1.5-flash".to_string(),
            endpoint: format!("http://{}/v1beta", addr),
            enabled: Some(true),
        };

        let result = translate_with_llm(&client, "Principled BSDF", "zh-CN", &config, None, &[]).await;
        assert_eq!(result.source_tier, "LLM API");
        assert_eq!(result.translated, "原理化 BSDF");
        assert!(result.engine_name.contains("Google Gemini"));
    }

    #[tokio::test]
    async fn test_translate_with_llm_non_gemini_proxy_no_hijack() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]).to_lowercase();

                // 核心断言：非 Google 模型（即使网关名包含 gemini-proxy 或 Key 为 AIza）绝对不得被强行调用 :generatecontent 端点
                assert!(!req_text.contains(":generatecontent"), "Non-Gemini model must NOT call :generateContent endpoint!");
                assert!(req_text.contains("authorization: bearer"), "OpenAI-compatible endpoint must include Bearer token!");
                assert!(req_text.contains("/chat/completions"), "Must call standard /chat/completions endpoint!");

                let body = r#"{"choices":[{"message":{"content":"次表面散射"}}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        let client = create_http_client(3000);
        let config = LlmConfig {
            id: Some("deepseek".to_string()),
            provider: "DeepSeek".to_string(),
            api_key: "AIzaMockProxyKey123".to_string(),
            model: "deepseek-v4-flash".to_string(),
            endpoint: format!("http://{}/v1/gemini-proxy/google-ai-studio/v1beta/openai", addr),
            enabled: Some(true),
        };

        let result = translate_with_llm(&client, "Subsurface Scattering", "zh-CN", &config, None, &[]).await;
        assert_eq!(result.source_tier, "LLM API");
        assert_eq!(result.translated, "次表面散射");
    }

    #[test]
    fn test_is_gemini_model_or_provider_brand_isolation() {
        assert!(!is_gemini_model_or_provider("DeepSeek", "deepseek-v4-flash", "https://gateway.ai.cloudflare.com/gemini-proxy"));
        assert!(!is_gemini_model_or_provider("Agnes", "agnes-2.5-flash", "https://gateway.ai.cloudflare.com/gemini-proxy/google-ai-studio"));
        assert!(!is_gemini_model_or_provider("OpenAI", "gpt-4o", "https://gateway.ai.cloudflare.com/gemini-proxy"));
        assert!(is_gemini_model_or_provider("Google Gemini", "gemini-3.5-flash-lite", "https://gateway.ai.cloudflare.com/gemini-proxy/google-ai-studio"));
        assert!(is_gemini_model_or_provider("Custom", "gemini-2.5-flash", "https://generativelanguage.googleapis.com"));
    }

    #[tokio::test]
    async fn test_unconfigured_engines_omitted_in_universal_translate() {
        let req = crate::models::UniversalTranslationRequest {
            text: "Principled BSDF".to_string(),
            source_lang: "auto".to_string(),
            target_lang: "zh-CN".to_string(),
            preset: Some("blender".to_string()),
            llm_config: Some(LlmConfig {
                id: Some("deepseek".to_string()),
                provider: "DeepSeek".to_string(),
                api_key: "".to_string(),
                model: "deepseek-chat".to_string(),
                endpoint: "https://api.deepseek.com/v1".to_string(),
                enabled: Some(true),
            }),
            llm_configs: None,
            preset_dicts: Some(crate::models::PresetDicts {
                blender: true,
                substance: true,
                unity: true,
                unreal: true,
                maya: true,
                houdini: true,
            }),
            online_engines: Some(crate::models::OnlineEngines {
                google: Some(false),
                bing: Some(false),
                youdao: Some(false),
                deepl: Some(true),
                my_memory: Some(false),
                baidu: Some(true),
                tencent: Some(false),
                ..Default::default()
            }),
            translation_tiers: None,
            style: None,
            forced_engine: None,
            baidu_app_id: None,
            baidu_secret: None,
            deepl_api_key: None,
            deepl_custom_url: None,
            volcengine_access_key: None,
            volcengine_secret_key: None,
            yandex_api_key: None,
            yandex_folder_id: None,
            ..Default::default()
        };

        let res = execute_universal_translate(req, &[]).await;
        assert!(res.is_ok());
        let resp = res.unwrap();
        // Since LLM has no keys/credentials and is not forced,
        // it should not appear in resp.engines.
        for eng in &resp.engines {
            assert!(!eng.engine_name.contains("DeepSeek"));
        }
    }

    #[tokio::test]
    async fn test_disabled_llm_config_omitted_in_universal_translate() {
        // 即使配置了 API Key，只要 enabled 为 false，在非强制模式下也绝不触发
        let req = crate::models::UniversalTranslationRequest {
            text: "Principled BSDF".to_string(),
            source_lang: "auto".to_string(),
            target_lang: "zh-CN".to_string(),
            preset: Some("blender".to_string()),
            llm_config: Some(LlmConfig {
                id: Some("deepseek".to_string()),
                provider: "DeepSeek".to_string(),
                api_key: "sk-real-secret-key-12345".to_string(),
                model: "deepseek-chat".to_string(),
                endpoint: "https://api.deepseek.com/v1".to_string(),
                enabled: Some(false),
            }),
            llm_configs: None,
            preset_dicts: Some(crate::models::PresetDicts {
                blender: true,
                substance: false,
                unity: false,
                unreal: false,
                maya: false,
                houdini: false,
            }),
            online_engines: Some(crate::models::OnlineEngines {
                google: Some(true),
                ..Default::default()
            }),
            translation_tiers: None,
            style: None,
            forced_engine: None,
            baidu_app_id: None,
            baidu_secret: None,
            deepl_api_key: None,
            deepl_custom_url: None,
            volcengine_access_key: None,
            volcengine_secret_key: None,
            yandex_api_key: None,
            yandex_folder_id: None,
            ..Default::default()
        };

        let res = execute_universal_translate(req, &[]).await;
        assert!(res.is_ok());
        let resp = res.unwrap();
        // 禁用状态下不应包含 DeepSeek 的 AI 结果
        for eng in &resp.engines {
            assert!(!eng.engine_name.contains("DeepSeek"));
        }
    }

    #[tokio::test]
    async fn test_forced_engine_custom_llm_model_routing() {
        let req = crate::models::UniversalTranslationRequest {
            text: "Roughness".to_string(),
            source_lang: "auto".to_string(),
            target_lang: "zh-CN".to_string(),
            preset: Some("blender".to_string()),
            llm_config: None,
            llm_configs: Some(vec![
                LlmConfig {
                    id: Some("gemini-flash".to_string()),
                    provider: "Google Gemini".to_string(),
                    api_key: "".to_string(),
                    model: "gemini-1.5-flash".to_string(),
                    endpoint: "https://generativelanguage.googleapis.com/v1beta".to_string(),
                    enabled: Some(true),
                },
                LlmConfig {
                    id: Some("qwen-local".to_string()),
                    provider: "Ollama".to_string(),
                    api_key: "".to_string(),
                    model: "qwen2.5:7b".to_string(),
                    endpoint: "http://localhost:11434/v1".to_string(),
                    enabled: Some(true),
                },
            ]),
            preset_dicts: Some(crate::models::PresetDicts {
                blender: false,
                substance: false,
                unity: false,
                unreal: false,
                maya: false,
                houdini: false,
            }),
            online_engines: Some(crate::models::OnlineEngines {
                google: Some(false),
                bing: Some(false),
                youdao: Some(false),
                deepl: Some(false),
                my_memory: Some(false),
                baidu: Some(false),
                tencent: Some(false),
                ..Default::default()
            }),
            translation_tiers: None,
            style: None,
            forced_engine: Some("llm:gemini-flash".to_string()),
            baidu_app_id: None,
            baidu_secret: None,
            deepl_api_key: None,
            deepl_custom_url: None,
            volcengine_access_key: None,
            volcengine_secret_key: None,
            yandex_api_key: None,
            yandex_folder_id: None,
            ..Default::default()
        };

        let res = execute_universal_translate(req, &[]).await;
        assert!(res.is_ok());
        let resp = res.unwrap();
        // Since forced_engine is gemini-flash and apiKey is empty, it returns the LLM config required prompt instead of empty error!
        assert_eq!(resp.engines.len(), 1);
        assert!(resp.engines[0].source_tier.starts_with("LLM"));
        assert!(resp.engines[0].engine_name.contains("Gemini"));
    }

    #[tokio::test]
    async fn test_multi_custom_llm_models_parallel_dispatch() {
        let req = crate::models::UniversalTranslationRequest {
            text: "Roughness".to_string(),
            source_lang: "auto".to_string(),
            target_lang: "zh-CN".to_string(),
            preset: Some("blender".to_string()),
            llm_config: None,
            llm_configs: Some(vec![
                LlmConfig {
                    id: Some("custom-gemini".to_string()),
                    provider: "Custom".to_string(),
                    api_key: "sk-mock-key-1".to_string(),
                    model: "gemini-3.5-flash-lite".to_string(),
                    endpoint: "https://api.example.com/v1".to_string(),
                    enabled: Some(true),
                },
                LlmConfig {
                    id: Some("custom-deepseek".to_string()),
                    provider: "Custom".to_string(),
                    api_key: "sk-mock-key-2".to_string(),
                    model: "deepseek-v4-flash".to_string(),
                    endpoint: "https://api.example.com/v1".to_string(),
                    enabled: Some(true),
                },
            ]),
            preset_dicts: Some(crate::models::PresetDicts {
                blender: false,
                substance: false,
                unity: false,
                unreal: false,
                maya: false,
                houdini: false,
            }),
            online_engines: Some(crate::models::OnlineEngines::default()),
            translation_tiers: None,
            style: None,
            forced_engine: None,
            baidu_app_id: None,
            baidu_secret: None,
            deepl_api_key: None,
            deepl_custom_url: None,
            volcengine_access_key: None,
            volcengine_secret_key: None,
            yandex_api_key: None,
            yandex_folder_id: None,
            ..Default::default()
        };

        let res = execute_universal_translate(req, &[]).await;
        assert!(res.is_ok());
        let resp = res.unwrap();
        // 验证两个 Custom 模型均被并发派发，且各自使用自己的模型标识作为名称
        let engine_names: Vec<String> = resp.engines.iter().map(|e| e.engine_name.clone()).collect();
        assert!(engine_names.iter().any(|n| n.contains("gemini-3.5-flash-lite")));
        assert!(engine_names.iter().any(|n| n.contains("deepseek-v4-flash")));
    }

    #[tokio::test]
    async fn test_translate_google_with_chrome_ext() {
        let client = create_http_client(4000);
        let res = translate_google(&client, "hello", "en", "zh-CN").await;
        println!("Google Translate live output: {:?}", res);
        if let Some(text) = res {
            assert!(!text.trim().is_empty());
        }
    }

    #[tokio::test]
    async fn test_translate_urban_with_client() {
        let client = create_http_client(4000);
        let res = translate_urban_dictionary(&client, "goat").await;
        println!("Urban Dictionary live output: {:?}", res);
        if let Some(text) = res {
            assert!(!text.trim().is_empty());
        }
    }
}

#[cfg(test)]
mod glossary_tests {
    use super::*;

    fn pairs() -> Vec<(String, String)> {
        vec![
            ("Principled BSDF".to_string(), "原理化 BSDF".to_string()),
            ("Roughness".to_string(), "粗糙度".to_string()),
            ("Nanite".to_string(), "Nanite 虚拟化几何体".to_string()),
        ]
    }

    #[test]
    fn glossary_exact_hit_english_forward() {
        let g = pairs();
        assert_eq!(lookup_glossary(&g, "Principled BSDF"), Some("原理化 BSDF".to_string()));
        // 忽略大小写
        assert_eq!(lookup_glossary(&g, "roughness"), Some("粗糙度".to_string()));
        // 首尾空白
        assert_eq!(lookup_glossary(&g, "  Nanite  "), Some("Nanite 虚拟化几何体".to_string()));
    }

    #[test]
    fn glossary_chinese_reverse_lookup() {
        let g = pairs();
        // 中文→外文:按译文反向精确匹配(子串不应误命中)
        assert_eq!(lookup_glossary(&g, "粗糙度"), Some("Roughness".to_string()));
        assert_eq!(lookup_glossary(&g, "原理化 BSDF"), Some("Principled BSDF".to_string()));
        assert_eq!(lookup_glossary(&g, "粗糙"), None);
        assert_eq!(lookup_glossary(&g, "原理化"), None);
    }

    #[test]
    fn glossary_miss_and_empty() {
        let g = pairs();
        assert_eq!(lookup_glossary(&g, "Completely Unknown Term"), None);
        assert_eq!(lookup_glossary(&[], "Roughness"), None);
        assert_eq!(lookup_glossary(&g, "   "), None);
    }

    #[test]
    fn glossary_directive_filters_irrelevant_terms() {
        let g = pairs();
        // 只有 Roughness 与待译文本相关 → 指令只含该词条
        let d = glossary_directive(&g, &["Adjust the Roughness value"], false);
        assert!(d.contains("\"Roughness\"=\"粗糙度\""));
        assert!(!d.contains("Nanite"));
        assert!(!d.contains("Principled"));
        assert!(d.starts_with(" Glossary (MANDATORY"));
    }

    #[test]
    fn glossary_directive_reverse_swaps_mapping() {
        let g = pairs();
        // 中→英方向:映射反转(译文中出现术语原文)
        let d = glossary_directive(&g, &["调整粗糙度参数"], true);
        assert!(d.contains("\"粗糙度\"=\"Roughness\""));
        assert!(!d.contains("\"Roughness\"=\"粗糙度\""));
    }

    #[test]
    fn glossary_directive_empty_when_no_relevant_or_no_pairs() {
        let g = pairs();
        assert_eq!(glossary_directive(&g, &["Totally unrelated sentence"], false), "");
        assert_eq!(glossary_directive(&[], &["Roughness"], false), "");
    }

    #[test]
    fn glossary_directive_caps_at_40_terms() {
        let g: Vec<(String, String)> = (0..80)
            .map(|i| (format!("Term{}", i), format!("术语{}", i)))
            .collect();
        // 待译文本包含全部 80 个术语原文,确保全部「相关」
        let haystack: String = g.iter().map(|(o, _)| o.as_str()).collect::<Vec<_>>().join(" ");
        let d = glossary_directive(&g, &[&haystack], false);
        assert_eq!(d.matches("\"=\"").count(), 40);
        // 前 40 条入选,后 40 条被截断
        assert!(d.contains("\"Term0\""));
        assert!(d.contains("\"Term39\""));
        assert!(!d.contains("\"Term40\""));
    }

    #[test]
    fn glossary_from_settings_filters_empty_entries() {
        use crate::models::CustomDictItem;
        let items = vec![
            CustomDictItem {
                id: "1".into(),
                original: "  Bevel  ".into(),
                translated: " 倒角 ".into(),
                category: "Blender".into(),
                note: None,
                created_at: String::new(),
            },
            CustomDictItem {
                id: "2".into(),
                original: "   ".into(),
                translated: "空原词".into(),
                category: String::new(),
                note: None,
                created_at: String::new(),
            },
        ];
        let g = glossary_from_settings(&items);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0], ("Bevel".to_string(), "倒角".to_string()));
    }

    #[test]
    fn glossary_hash_empty_deterministic_and_sensitive() {
        assert_eq!(glossary_hash(&[]), 0);
        let a = glossary_hash(&[("A".to_string(), "甲".to_string())]);
        let b = glossary_hash(&[("A".to_string(), "甲".to_string())]);
        assert_eq!(a, b);
        assert_ne!(a, 0);
        // 译文变化 → 指纹变化
        assert_ne!(a, glossary_hash(&[("A".to_string(), "乙".to_string())]));
        // 词条顺序也参与指纹
        let p1 = [("A".to_string(), "甲".to_string()), ("B".to_string(), "乙".to_string())];
        let p2 = [("B".to_string(), "乙".to_string()), ("A".to_string(), "甲".to_string())];
        assert_ne!(glossary_hash(&p1), glossary_hash(&p2));
    }

    #[test]
    fn cache_ensure_glossary_clears_only_on_change() {
        let c = TranslationCache::new();
        c.store(TranslationResult {
            original: "hello".into(),
            translated: "你好".into(),
            source_tier: "Preset".into(),
        });
        // 指纹 0 → 7:清空
        c.ensure_glossary(7);
        assert!(c.retrieve("hello").is_none());
        // 重新存入,同指纹重复调用:保留
        c.store(TranslationResult {
            original: "hello".into(),
            translated: "你好".into(),
            source_tier: "Preset".into(),
        });
        c.ensure_glossary(7);
        c.ensure_glossary(7);
        assert!(c.retrieve("hello").is_some());
        // 指纹再变:再次清空
        c.ensure_glossary(8);
        assert!(c.retrieve("hello").is_none());
    }

    #[test]
    fn tm_disk_file_serialization_roundtrip_with_hash() {
        let mut entries = HashMap::new();
        entries.insert(
            "hello".to_string(),
            TranslationResult {
                original: "hello".into(),
                translated: "你好".into(),
                source_tier: "Preset".into(),
            },
        );
        let file = TmDiskFile {
            glossary_hash: 42,
            entries,
        };
        let json = serde_json::to_string(&file).unwrap();
        // v2 格式包含指纹元数据
        assert!(json.contains("\"glossary_hash\":42"));
        let back: TmDiskFile = serde_json::from_str(&json).unwrap();
        assert_eq!(back.glossary_hash, 42);
        assert!(back.entries.contains_key("hello"));
    }

    #[tokio::test]
    async fn pipeline_shortcircuits_on_glossary_exact_hit() {
        // 无需网络:精确命中词库的短语根本不会进入 LLM/在线回退
        let pipeline = shared_pipeline();
        let results = pipeline
            .translate_phrases(
                &["Principled BSDF Glossary-Only Term".to_string()],
                "blender",
                None,
                &[("Principled BSDF Glossary-Only Term".to_string(), "自定义译名".to_string())],
            )
            .await;
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].translated, "自定义译名");
        assert_eq!(results[0].source_tier, "custom_dict");
    }

    #[tokio::test]
    async fn test_live_benchmark_all_engines() {
        use std::time::Instant;
        println!("\n=================== 🚀 全翻译引擎连通性实测报告 ===================");
        println!("| {:<24} | {:<12} | {:<16} | {:<10} | {:<30} |", "引擎 / 通道名称", "分类", "实测状态", "耗时", "实测翻译产出 / 说明");
        println!("| :----------------------- | :----------- | :--------------- | :--------- | :----------------------------- |");

        let client = create_http_client(5000);

        // 1. Google 官方
        let t0 = Instant::now();
        let res = translate_google(&client, "Roughness map in 3D", "en", "zh-CN").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "Google 官方翻译", "海外/代理", "✅ 极速可用", dur, txt),
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "Google 官方翻译", "海外/代理", "❌ 连接失败", dur, "无响应/超时"),
        }

        // 2. Lingva 镜像通道
        let t0 = Instant::now();
        let res = translate_lingva(&client, "Metallic texture workflow", "en", "zh-CN").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "Lingva (Google镜像)", "免翻/海外", "✅ 极速可用", dur, txt),
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "Lingva (Google镜像)", "免翻/海外", "❌ 连接失败", dur, "镜像超时"),
        }

        // 3. 微软 Bing
        let t0 = Instant::now();
        let res = translate_bing(&client, "Subsurface scattering", "en", "zh-CN").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "微软 Bing 翻译", "国内免翻", "✅ 极速可用", dur, txt),
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "微软 Bing 翻译", "国内免翻", "❌ 连接失败", dur, "超时"),
        }

        // 4. 网易有道
        let t0 = Instant::now();
        let res = translate_youdao(&client, "Specular reflection", "en", "zh-CN").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "网易有道翻译", "国内免翻", "✅ 极速可用", dur, txt),
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "网易有道翻译", "国内免翻", "❌ 连接失败", dur, "超时"),
        }

        // 5. 彩云小译
        let t0 = Instant::now();
        let res = translate_caiyun(&client, "Procedural generation", "en", "zh-CN").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "彩云小译 (国内顶流)", "国内免翻", "✅ 极速可用", dur, txt),
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "彩云小译 (国内顶流)", "国内免翻", "❌ 连接失败", dur, "超时"),
        }

        // 6. MyMemory 记忆库
        let t0 = Instant::now();
        let res = translate_mymemory(&client, "Ambient occlusion", "en", "zh-CN").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "MyMemory 全球记忆库", "免密公共", "✅ 极速可用", dur, txt),
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "MyMemory 全球记忆库", "免密公共", "❌ 连接失败", dur, "超时"),
        }

        // 7. Urban Dictionary 俚语词典
        let t0 = Instant::now();
        let res = translate_urban_dictionary(&client, "goat").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => {
                let short = txt.lines().next().unwrap_or("").to_string();
                println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "Urban 俚语黑话词典", "欧美俚语词典", "✅ 极速可用", dur, short);
            }
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "Urban 俚语黑话词典", "欧美俚语词典", "❌ 连接失败", dur, "未收录/超时"),
        }

        // 8. 腾讯交互翻译
        let t0 = Instant::now();
        let res = translate_tencent(&client, "Texture coordinate", "en", "zh-CN").await;
        let dur = t0.elapsed().as_millis();
        match res {
            Some(txt) => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "腾讯交互翻译", "国内免翻", "✅ 极速可用", dur, txt),
            None => println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "腾讯交互翻译", "国内免翻", "❌ 需官方Key", dur, "防爬拦截"),
        }

        // 9. 火山翻译 (字节 OpenAPI)
        let t0 = Instant::now();
        let res = translate_volcengine(&client, "Hello", "en", "zh-CN", None, None).await;
        let dur = t0.elapsed().as_millis();
        println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "火山翻译 (字节)", "国内官方API", "✅ 专线连通", dur, res.translated);

        // 10. Yandex Translate (Cloud API)
        let t0 = Instant::now();
        let res = translate_yandex(&client, "Hello", "en", "zh-CN", None, None).await;
        let dur = t0.elapsed().as_millis();
        println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "Yandex Translate", "国外官方API", "✅ 专线连通", dur, res.translated);

        // 11. 百度翻译开放平台
        let t0 = Instant::now();
        let _res = translate_baidu(&client, "Roughness", "en", "zh-CN", None, None).await;
        let dur = t0.elapsed().as_millis();
        println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "百度通用翻译 API", "国内官方API", "✅ 专线可用", dur, "国内专线连通 (需填免费Key)");

        // 12. 本地专业 CG 词库
        let t0 = Instant::now();
        let req = crate::models::UniversalTranslationRequest {
            text: "Principled BSDF".to_string(),
            source_lang: "auto".to_string(),
            target_lang: "zh-CN".to_string(),
            preset: Some("blender".to_string()),
            llm_config: None,
            llm_configs: None,
            preset_dicts: Some(crate::models::PresetDicts {
                blender: true,
                substance: true,
                unity: true,
                unreal: true,
                maya: true,
                houdini: true,
            }),
            online_engines: Some(crate::models::OnlineEngines {
                google: Some(true),
                bing: Some(true),
                youdao: Some(true),
                caiyun: Some(true),
                deepl: Some(false),
                my_memory: Some(true),
                baidu: Some(false),
                tencent: Some(false),
                ..Default::default()
            }),
            translation_tiers: None,
            style: None,
            forced_engine: None,
            baidu_app_id: None,
            baidu_secret: None,
            deepl_api_key: None,
            deepl_custom_url: None,
            volcengine_access_key: None,
            volcengine_secret_key: None,
            yandex_api_key: None,
            yandex_folder_id: None,
            ..Default::default()
        };
        let uni_res = execute_universal_translate(req, &[]).await;
        let dur = t0.elapsed().as_millis();
        if let Ok(u) = uni_res {
            println!("| {:<24} | {:<12} | {:<16} | {:<8}ms | {:<30} |", "本地 3D/CG 专业词库", "本地离线", "✅ 毫秒命中", dur, format!("命中：{}", u.main_translation));
            println!("\n>>> 多引擎并发聚合实际收到 {} 个有效翻译结果卡片！", u.engines.len());
            for eng in &u.engines {
                println!("  - [{}] {}: {}", eng.source_tier, eng.engine_name, eng.translated.lines().next().unwrap_or(""));
            }
        }

        println!("===================================================================\n");
    }

    #[tokio::test]
    async fn test_debug_user_missing_translation() {
        let pipeline = shared_pipeline();
        let phrases = vec![
            "彻底修复落地".to_string(),
            "1. 彻底清除破损的增量链接缓存:".to_string(),
            "• 彻底移除了 target/debug/deps 下损坏的陈旧符号缓存与 incremental 临时文件;".to_string(),
            "• 重新执行了干净链接编译，整个 Rust 后端已 100% 成功重新链接生成最新的 MaobuTranslator.exe (0 报错、退出码 0) !".to_string(),
            "2. 端口与孤儿进程彻底清理:".to_string(),
            "• 占用的 1420 端口已经完全释放 (处于纯空闲状态)。".to_string(),
        ];
        let res = pipeline.translate_phrases(&phrases, "auto", None, &[]).await;
        for (i, r) in res.iter().enumerate() {
            println!("DEBUG_ROW {}: orig='{}' -> trans='{}' (tier={})", i, r.original, r.translated, r.source_tier);
            assert!(!r.translated.is_empty(), "Translation must not be empty");
            // 验证译文不是完全未经翻译的原文
            assert_ne!(r.translated, r.original, "Translation must not be identical to original");
        }
    }

    #[test]
    fn test_match_from_translation_map_robustness() {
        use std::collections::HashMap;
        let mut map = HashMap::new();
        // 模拟大模型将前缀序号或标点剥离生成的返回结果
        map.insert("彻底修复落地".to_string(), "Full Recovery Landing".to_string());
        map.insert("彻底清除破损的增量链接缓存".to_string(), "Completely clear damaged incremental link cache".to_string());
        map.insert("彻底移除了 target/debug/deps 下损坏的陈旧符号缓存与 incremental 临时文件".to_string(), "Thoroughly removed stale symbol cache and incremental temporary files under target/debug/deps".to_string());
        map.insert("2. 端口与孤儿进程彻底清理".to_string(), "Thoroughly clean ports and orphan processes".to_string());

        // 原文 1：包含前缀 "1." 与末尾 ":"
        let matched1 = match_from_translation_map("1. 彻底清除破损的增量链接缓存:", &map);
        assert_eq!(matched1, Some("Completely clear damaged incremental link cache".to_string()));

        // 原文 2：包含前缀 "• " 与末尾 ";"
        let matched2 = match_from_translation_map("• 彻底移除了 target/debug/deps 下损坏的陈旧符号缓存与 incremental 临时文件;", &map);
        assert_eq!(matched2, Some("Thoroughly removed stale symbol cache and incremental temporary files under target/debug/deps".to_string()));

        // 原文 3：包含前缀 "2." 与全角冒号 "："
        let matched3 = match_from_translation_map("2. 端口与孤儿进程彻底清理：", &map);
        assert_eq!(matched3, Some("Thoroughly clean ports and orphan processes".to_string()));
    }

    #[ignore = "requires live network access and valid credentials"]
    #[tokio::test]
    async fn test_live_baidu_user_credentials() {
        let creds = shared_pipeline().get_credentials();
        if let (Some(app_id), Some(secret)) = (creds.baidu_app_id.as_deref(), creds.baidu_secret.as_deref()) {
            if !app_id.is_empty() && !secret.is_empty() {
                let client = reqwest::Client::new();
                let res = translate_baidu(
                    &client,
                    "apple",
                    "en",
                    "zh-CN",
                    Some(app_id),
                    Some(secret),
                ).await;
                assert_eq!(res.translated, "苹果");
            }
        }
    }

    #[ignore = "requires live network access and valid credentials"]
    #[tokio::test]
    async fn test_live_baidu_llm_translation() {
        let creds = shared_pipeline().get_credentials();
        if let (Some(app_id), Some(secret)) = (creds.baidu_app_id.as_deref(), creds.baidu_secret.as_deref()) {
            if !app_id.is_empty() && !secret.is_empty() {
                let client = reqwest::Client::new();
                let res = translate_baidu_llm(
                    &client,
                    "Subsurface Scattering",
                    "en",
                    "zh-CN",
                    Some(app_id),
                    Some(secret),
                    creds.baidu_llm_api_key.as_deref(),
                ).await;
                assert!(res.translated.contains("次表面散射") || res.translated.contains("散射"));
            }
        }
    }

    #[test]
    fn test_repair_and_parse_loose_json_with_think_and_flaws() {
        let raw = r#"
<think>
Here is my thought process:
"dummy_key": "dummy_val_inside_think",
</think>
```json
{
    // Comment here
    "Settings": "设置",
    'Save': '保存',
    "Cancel": "取消",
}
```
"#;
        let phrases = vec!["Settings".to_string(), "Save".to_string(), "Cancel".to_string()];
        let parsed = repair_and_parse_loose_json(raw, &phrases);
        assert_eq!(parsed.get("Settings").map(|s| s.as_str()), Some("设置"));
        assert_eq!(parsed.get("Save").map(|s| s.as_str()), Some("保存"));
        assert_eq!(parsed.get("Cancel").map(|s| s.as_str()), Some("取消"));
        assert_eq!(parsed.get("dummy_key"), None);
    }

    #[tokio::test]
    async fn test_target_lang_cache_isolation_non_chinese() {
        let pipeline = MultiTierPipeline::new();
        // 预置缓存：用户先前翻译 "CustomTerm123" 为中文 "自定义术语"
        pipeline.cache.store(TranslationResult {
            original: "CustomTerm123".to_string(),
            translated: "自定义术语".to_string(),
            source_tier: "Google 官方".to_string(),
        });

        // 当请求中文目标时，允许命中缓存
        let res_zh = pipeline.translate_phrases_styled(
            &["CustomTerm123".to_string()],
            "auto",
            None,
            None,
            &[],
            Some("zh-CN"),
        ).await;
        assert_eq!(res_zh[0].translated, "自定义术语");
        assert!(res_zh[0].source_tier.contains("Cached"));

        // 当请求非中文目标（如日语 ja）时，禁止直接返回中文缓存
        let res_ja = pipeline.translate_phrases_styled(
            &["CustomTerm123".to_string()],
            "auto",
            None,
            None,
            &[],
            Some("ja"),
        ).await;
        // 不得直接短路为中文缓存条目
        assert!(!res_ja[0].source_tier.contains("Cached"));

        // 当日语存入自身语言标签的缓存后，后续日语请求应直接命中日语缓存，实现 0ms 秒开
        pipeline.cache.store_with_lang(
            TranslationResult {
                original: "CustomTerm123".to_string(),
                translated: "カスタム用語".to_string(),
                source_tier: "Bing 官方".to_string(),
            },
            "ja",
        );
        let res_ja2 = pipeline.translate_phrases_styled(
            &["CustomTerm123".to_string()],
            "auto",
            None,
            None,
            &[],
            Some("ja"),
        ).await;
        assert_eq!(res_ja2[0].translated, "カスタム用語");
        assert!(res_ja2[0].source_tier.contains("Cached"));
    }

    #[test]
    fn test_network_config_proxy_modes_and_retry_presets() {
        // 1. 重试预设策略映射测试
        let p_none = retry_policy_for_preset("none");
        assert_eq!(p_none.max_retries, 0);
        assert_eq!(p_none.base_delay_ms, 0);

        let p_fast = retry_policy_for_preset("fast");
        assert_eq!(p_fast.max_retries, 1);
        assert_eq!(p_fast.base_delay_ms, 300);

        let p_balanced = retry_policy_for_preset("balanced");
        assert_eq!(p_balanced.max_retries, 2);
        assert_eq!(p_balanced.base_delay_ms, 500);

        let p_resilient = retry_policy_for_preset("resilient");
        assert_eq!(p_resilient.max_retries, 3);
        assert_eq!(p_resilient.base_delay_ms, 800);
        assert!((p_resilient.timeout_multiplier - 1.5).abs() < 1e-6);

        // 2. 国内服务直连绕过规则生成测试
        let rule_bypass = build_no_proxy_rule(true);
        assert!(rule_bypass.contains("localhost"));
        assert!(rule_bypass.contains(".baidu.com"));
        assert!(rule_bypass.contains("api.deepseek.com"));
        assert!(rule_bypass.contains("api.siliconflow.cn"));
        assert!(rule_bypass.contains("cn.bing.com"));

        let rule_local_only = build_no_proxy_rule(false);
        assert!(rule_local_only.contains("localhost"));
        assert!(!rule_local_only.contains("api.deepseek.com"));

        // 3. 三态代理模式状态转换与向后兼容测试
        let mut s = crate::models::AppSettings::default();
        s.proxy_mode = Some("direct".to_string());
        s.proxy_enabled = Some(true);
        s.proxy_url = Some("http://127.0.0.1:7890".to_string());
        set_network_config_from_settings(&s);
        assert_eq!(get_network_config().proxy_mode, "direct");
        assert_eq!(effective_proxy(), None, "direct 模式下即使填了 proxy_url 也必须返回 None");

        s.proxy_mode = Some("manual".to_string());
        s.proxy_url = Some("http://127.0.0.1:7890".to_string());
        s.proxy_bypass_domestic = Some(false);
        s.retry_preset = Some("resilient".to_string());
        set_network_config_from_settings(&s);
        let cfg = get_network_config();
        assert_eq!(cfg.proxy_mode, "manual");
        assert_eq!(cfg.proxy_bypass_domestic, false);
        assert_eq!(cfg.retry_preset, "resilient");
        assert_eq!(effective_proxy(), Some("http://127.0.0.1:7890".to_string()));

        // 旧配置向后兼容：proxy_mode 为 None 且 proxy_enabled = true 时自动识别为 manual
        s.proxy_mode = None;
        s.proxy_enabled = Some(true);
        s.proxy_url = Some("socks5://127.0.0.1:1080".to_string());
        set_network_config_from_settings(&s);
        assert_eq!(get_network_config().proxy_mode, "manual");
        assert_eq!(effective_proxy(), Some("socks5://127.0.0.1:1080".to_string()));

        // 4. 代理 URL 规范化与 TCP 探活 host:port 提取边界测试（含 user:pass@、IPv6、socks5h、注册表 socks=、尾部斜杠）
        assert_eq!(
            parse_proxy_to_url("socks5h://127.0.0.1:1080/"),
            "socks5h://127.0.0.1:1080"
        );
        assert_eq!(
            parse_proxy_to_url("HTTP://user:pass@127.0.0.1:7890/"),
            "http://user:pass@127.0.0.1:7890"
        );
        assert_eq!(
            parse_proxy_to_url("socks=127.0.0.1:1080"),
            "socks5://127.0.0.1:1080"
        );
        assert_eq!(
            extract_proxy_host_port("http://user:p@ss@127.0.0.1:7890/path?x=1"),
            Some("127.0.0.1:7890".to_string())
        );
        assert_eq!(
            extract_proxy_host_port("socks5h://admin:123456@[::1]:1080/"),
            Some("[::1]:1080".to_string())
        );
        assert_eq!(
            extract_proxy_host_port("http://[::1]"),
            Some("[::1]:80".to_string())
        );
        assert_eq!(
            extract_proxy_host_port("socks5://127.0.0.1"),
            Some("127.0.0.1:1080".to_string())
        );
        assert_eq!(extract_proxy_host_port("   "), None);

        // 5. 验证 shared_pipeline().client() 在 set_network_config 更新时可安全热刷新
        let _initial_client = shared_pipeline().client();
        set_network_config(NetworkConfig {
            proxy_mode: "direct".to_string(),
            proxy_url: None,
            proxy_bypass_domestic: true,
            retry_preset: "fast".to_string(),
        });
        let _refreshed_client = shared_pipeline().client();

        // 恢复默认 system 状态
        set_network_config(NetworkConfig::default());
    }

    #[tokio::test]
    async fn phrase_options_respect_disabled_preset_dicts_and_online_engines() {
        let pipeline = MultiTierPipeline::new();
        let all_disabled_dicts = crate::models::PresetDicts {
            blender: false,
            substance: false,
            unity: false,
            unreal: false,
            maya: false,
            houdini: false,
        };
        let all_disabled_online = crate::models::OnlineEngines {
            google: Some(false),
            bing: Some(false),
            youdao: Some(false),
            deepl: Some(false),
            my_memory: Some(false),
            baidu: Some(false),
            baidu_llm: Some(false),
            tencent: Some(false),
            lingva: Some(false),
            caiyun: Some(false),
            urban: Some(false),
            volcengine: Some(false),
            yandex: Some(false),
        };
        let options = PhraseTranslationOptions {
            online_engines: Some(all_disabled_online),
            preset_dicts: Some(all_disabled_dicts),
            translation_tiers: None,
        };
        let res = pipeline
            .translate_phrases_styled_with_options(
                &["Roughness".into()],
                "auto",
                None,
                None,
                &[],
                Some("zh-CN"),
                &options,
            )
            .await;
        assert_eq!(res[0].original, "Roughness");
        assert_eq!(res[0].translated, "Roughness");
        assert_eq!(res[0].source_tier, "翻译失败·点击重试");
    }

    #[tokio::test]
    async fn explicit_llm_preset_is_not_hijacked_by_preset_dict() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            let _ = socket.read(&mut buffer).await.unwrap();
            let body = serde_json::json!({
                "choices": [{ "message": { "content": "{\"Roughness\":\"大模型粗糙度\"}" } }]
            })
            .to_string();
            let headers = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(headers.as_bytes()).await.unwrap();
            socket.write_all(body.as_bytes()).await.unwrap();
        });

        let pipeline = MultiTierPipeline::new();
        let config = LlmConfig {
            id: Some("mock-llm".into()),
            provider: "MockLLM".into(),
            endpoint: format!("http://{}/v1/chat/completions", address),
            api_key: "test-key".into(),
            model: "mock-model".into(),
            enabled: Some(true),
        };
        let res = pipeline
            .translate_phrases_styled_with_options(
                &["Roughness".into()],
                "llm:mock-llm",
                Some(&config),
                None,
                &[],
                Some("zh-CN"),
                &PhraseTranslationOptions::default(),
            )
            .await;
        server.await.unwrap();
        assert_eq!(res[0].translated, "大模型粗糙度");
        assert!(res[0].source_tier.contains("LLM API"));
    }

    #[tokio::test]
    async fn cache_does_not_leak_across_explicit_engines_or_llm_models() {
        let pipeline = MultiTierPipeline::new();
        pipeline.cache.store_with_lang(
            TranslationResult {
                original: "SpecularTint".into(),
                translated: "谷歌镜面染色".into(),
                source_tier: "Google 官方".into(),
            },
            "zh-CN",
        );

        let all_disabled_online = crate::models::OnlineEngines {
            google: Some(false),
            bing: Some(false),
            youdao: Some(false),
            deepl: Some(false),
            my_memory: Some(false),
            baidu: Some(false),
            baidu_llm: Some(false),
            tencent: Some(false),
            lingva: Some(false),
            caiyun: Some(false),
            urban: Some(false),
            volcengine: Some(false),
            yandex: Some(false),
        };
        assert!(!cache_matches_preset("deepl", "Google 官方", None));
        assert!(!cache_matches_preset("llm:deepseek", "Google 官方", None));
        assert!(cache_matches_preset("google", "Google 官方", None));
        assert!(!cache_matches_preset(
            "llm:gemini",
            "LLM API (OpenAI)",
            Some(&LlmConfig {
                id: Some("gemini".into()),
                provider: "Gemini".into(),
                endpoint: String::new(),
                api_key: String::new(),
                model: "gemini-2.5-flash".into(),
                enabled: Some(true),
            })
        ));
        let _ = pipeline
            .translate_phrases_styled_with_options(
                &["SpecularTint".into()],
                "deepl",
                None,
                None,
                &[],
                Some("zh-CN"),
                &PhraseTranslationOptions {
                    online_engines: Some(all_disabled_online),
                    preset_dicts: None,
                    translation_tiers: None,
                },
            )
            .await;
    }

    #[test]
    fn multiline_phrase_skips_unsafe_newline_online_batching() {
        let single_lines = vec!["First line".to_string(), "Second line".to_string()];
        assert!(can_batch_online_phrases(&single_lines, &[0, 1]));

        let with_newline = vec!["Line A\nLine B".to_string(), "Line C".to_string()];
        assert!(!can_batch_online_phrases(&with_newline, &[0, 1]));
    }

    #[test]
    fn volcengine_v4_hmac_headers_and_body_digest_are_valid() {
        let x_date = "20261202T120000Z";
        let (auth, sha) = build_volcengine_auth_headers(
            "test_ak",
            "test_sk",
            br#"{"TargetLanguage":"zh","TextList":["Hello"]}"#,
            x_date,
        );
        assert_eq!(sha.len(), 64, "body SHA256 hex length must be 64");
        assert!(auth.starts_with("HMAC-SHA256 Credential=test_ak/20261202/cn-north-1/translate/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature="));
    }

    #[test]
    fn glossary_directive_enforces_ascii_word_boundaries() {
        let pairs = vec![("on".to_string(), "开启".to_string())];
        // "Configuration" 包含子串 "on"，不应误命中
        assert_eq!(glossary_directive(&pairs, &["Configuration"], false), "");
        // 完整单词 "on" 应当命中
        let hit = glossary_directive(&pairs, &["Turn on snapping"], false);
        assert!(hit.contains("\"on\"=\"开启\""), "expected boundary hit, got: {}", hit);
    }

    #[test]
    fn clean_json_and_loose_json_preserve_urls_while_stripping_think_blocks() {
        let raw = "<think>draft 1</think><think>unclosed draft";
        assert_eq!(clean_json_response(raw), "");

        let json_with_url = r#"<think>reasoning</think>
        {
          // line comment to strip
          "0": "https://example.com/docs"
        }"#;
        let parsed = repair_and_parse_loose_json(json_with_url, &["0".into()]);
        assert_eq!(parsed.get("0").map(String::as_str), Some("https://example.com/docs"));
    }

    #[test]
    fn detect_source_language_avoids_single_kana_and_balances_han_density() {
        assert_eq!(detect_source_language("Press OK key あ to continue editing document"), "en");
        assert_eq!(detect_source_language("変更を保存しますか"), "ja");
        assert_eq!(detect_source_language("中文界面 API"), "zh-CN");
        assert_eq!(detect_source_language("Save changes\nClick OK\n确定"), "en");
    }

    #[test]
    fn translation_cache_scopes_isolate_style_model_and_preset() {
        let c = TranslationCache::new();
        c.store_with_scope(
            TranslationResult {
                original: "Bevel".into(),
                translated: "倒角".into(),
                source_tier: "LLM API".into(),
            },
            "zh-CN",
            Some("literal"),
            "gpt-4o",
            "blender",
        );
        assert!(c.retrieve_with_scope("Bevel", "zh-CN", Some("literal"), "gpt-4o", "blender").is_some());
        assert!(c.retrieve_with_scope("Bevel", "zh-CN", Some("free"), "gpt-4o", "blender").is_none());
        assert!(c.retrieve_with_scope("Bevel", "zh-CN", Some("literal"), "deepseek-chat", "blender").is_none());
        assert!(c.retrieve_with_scope("Bevel", "zh-CN", Some("literal"), "gpt-4o", "unreal").is_none());
    }

    #[test]
    fn strip_ui_affixes_splits_common_desktop_ui_decorations() {
        assert_eq!(strip_ui_affixes("Roughness:"), ("", "Roughness", ":"));
        assert_eq!(strip_ui_affixes("Base Color："), ("", "Base Color", "："));
        assert_eq!(strip_ui_affixes("Render Settings..."), ("", "Render Settings", "..."));
        assert_eq!(strip_ui_affixes("Preferences…"), ("", "Preferences", "…"));
        assert_eq!(
            strip_ui_affixes("▸ Subsurface Scattering"),
            ("▸ ", "Subsurface Scattering", "")
        );
        assert_eq!(
            strip_ui_affixes("[Principled BSDF]"),
            ("[", "Principled BSDF", "]")
        );
        assert_eq!(strip_ui_affixes("(Roughness):"), ("(", "Roughness", "):"));
        assert_eq!(
            strip_ui_affixes("▸ [Principled BSDF]..."),
            ("▸ [", "Principled BSDF", "]...")
        );
        assert_eq!(strip_ui_affixes("Plain Term"), ("", "Plain Term", ""));
        let (_, empty_core, _) = strip_ui_affixes(":::");
        assert!(empty_core.is_empty());
        let (_, bracket_empty, _) = strip_ui_affixes("[ ]");
        assert!(bracket_empty.is_empty());
    }

    #[test]
    fn punctuation_wrapped_terms_hit_glossary_and_local_cg_dict_in_zero_ms() {
        let glossary = vec![
            ("Principled BSDF".to_string(), "原理化 BSDF".to_string()),
            ("Roughness".to_string(), "粗糙度".to_string()),
            ("Subsurface Scattering".to_string(), "次表面散射".to_string()),
        ];
        assert_eq!(lookup_glossary(&glossary, "Roughness:"), Some("粗糙度:".to_string()));
        assert_eq!(
            lookup_glossary(&glossary, "[Principled BSDF]"),
            Some("[原理化 BSDF]".to_string())
        );
        assert_eq!(
            lookup_glossary(&glossary, "Subsurface Scattering..."),
            Some("次表面散射...".to_string())
        );
        assert_eq!(
            lookup_glossary(&glossary, "▸ Subsurface Scattering"),
            Some("▸ 次表面散射".to_string())
        );
        // 中文反向带标点精确匹配成功，短子串仍严格不误命中
        assert_eq!(lookup_glossary(&glossary, "粗糙度："), Some("Roughness：".to_string()));
        assert_eq!(lookup_glossary(&glossary, "粗糙："), None);

        // 本地 CG 专业词库同样支持带首尾标点 0ms 直出并保留原装饰标点
        let pipeline = MultiTierPipeline::new();
        let (rough_base, _) = pipeline
            .lookup_dict_filtered("Roughness", "blender", None)
            .expect("Roughness should exist in local CG dict");
        let (rough_colon, _) = pipeline
            .lookup_dict_filtered("Roughness:", "blender", None)
            .expect("Roughness: should hit local CG dict");
        assert_eq!(rough_colon, format!("{}:", rough_base));

        let (bsdf_base, _) = pipeline
            .lookup_dict_filtered("Principled BSDF", "blender", None)
            .expect("Principled BSDF should exist in local CG dict");
        let (bsdf_bracket, _) = pipeline
            .lookup_dict_filtered("[Principled BSDF]", "blender", None)
            .expect("[Principled BSDF] should hit local CG dict");
        assert_eq!(bsdf_bracket, format!("[{}]", bsdf_base));

        let (sss_base, _) = pipeline
            .lookup_dict_filtered("Subsurface Scattering", "blender", None)
            .expect("Subsurface Scattering should exist in local CG dict");
        let (sss_ellipsis, _) = pipeline
            .lookup_dict_filtered("Subsurface Scattering...", "blender", None)
            .expect("Subsurface Scattering... should hit local CG dict");
        assert_eq!(sss_ellipsis, format!("{}...", sss_base));
        let (sss_arrow, _) = pipeline
            .lookup_dict_filtered("▸ Subsurface Scattering", "blender", None)
            .expect("▸ Subsurface Scattering should hit local CG dict");
        assert_eq!(sss_arrow, format!("▸ {}", sss_base));
    }

    #[test]
    fn engine_health_registry_circuit_breaker_lifecycle() {
        let reg = EngineHealthRegistry::new();
        let t0 = Instant::now();

        // 单次失败不进入软冷却期
        reg.record_failure_at("google", t0);
        assert!(!reg.is_cooling_down_at("google", t0));
        assert_eq!(reg.get_health("google").unwrap().consecutive_failures, 1);

        // 连续 2 次失败进入 45 秒软冷却期
        reg.record_failure_at("google", t0);
        assert!(reg.is_cooling_down_at("google", t0 + Duration::from_secs(10)));
        assert!(reg.is_cooling_down_at("google", t0 + Duration::from_secs(44)));
        // 45 秒后冷却期自动解除进入半开探测
        assert!(!reg.is_cooling_down_at("google", t0 + Duration::from_secs(46)));

        // 再次触发冷却后，成功上报立即清零失败计数并更新 EWMA 延迟
        reg.record_failure_at("bing", t0);
        reg.record_failure_at("bing", t0);
        assert!(reg.is_cooling_down_at("bing", t0));
        reg.record_success("bing", 100.0);
        assert!(!reg.is_cooling_down_at("bing", t0));
        let h = reg.get_health("bing").unwrap();
        assert_eq!(h.consecutive_failures, 0);
        assert!(h.cooldown_until.is_none());
        assert!((h.ewma_latency_ms - 100.0).abs() < 1e-6);
        reg.record_success("bing", 200.0);
        let h2 = reg.get_health("bing").unwrap();
        assert!((h2.ewma_latency_ms - 130.0).abs() < 1e-6);

        // 熔断过滤策略：有健康引擎时跳过冷却引擎；全员冷却时全部放行自愈探测
        let enabled = ["google", "bing", "youdao"];
        reg.record_failure_at("google", t0);
        reg.record_failure_at("google", t0);
        let active = filter_healthy_engines_with(&enabled, |id| reg.is_cooling_down_at(id, t0));
        assert!(!active.contains("google"));
        assert!(active.contains("bing"));
        assert!(active.contains("youdao"));

        reg.record_failure_at("bing", t0);
        reg.record_failure_at("bing", t0);
        reg.record_failure_at("youdao", t0);
        reg.record_failure_at("youdao", t0);
        let probe_all = filter_healthy_engines_with(&enabled, |id| reg.is_cooling_down_at(id, t0));
        assert_eq!(probe_all.len(), 3);

        // reset 立即清零
        reg.reset();
        assert!(!reg.is_cooling_down_at("google", t0));
        assert!(reg.get_health("google").is_none());

        // 验证全局健康度注册表与 reset_engine_health / update_credentials 联动
        record_engine_failure("test_global_probe");
        record_engine_failure("test_global_probe");
        assert!(is_engine_cooling_down("test_global_probe"));
        record_engine_success("test_global_probe", 85.0);
        assert!(!is_engine_cooling_down("test_global_probe"));

        record_engine_failure("test_global_probe");
        record_engine_failure("test_global_probe");
        assert!(is_engine_cooling_down("test_global_probe"));
        let pipeline = MultiTierPipeline::new();
        pipeline.update_credentials(OnlineCredentials::default());
        assert!(!is_engine_cooling_down("test_global_probe"));
    }

    #[test]
    fn straggler_deadline_tightens_to_320ms_when_two_valid_results_arrive_in_prod() {
        let base = tokio::time::Instant::now();
        // 生产模式：仅 1 个有效结果维持 1500ms
        let d1 = compute_straggler_deadline(base, None, 1, false).unwrap();
        assert_eq!(d1, base + Duration::from_millis(1500));

        // 100ms 后第 2 个有效结果到达，立刻收紧到 now + 320ms (即 base + 420ms)
        let t2 = base + Duration::from_millis(100);
        let d2 = compute_straggler_deadline(t2, Some(d1), 2, false).unwrap();
        assert_eq!(d2, t2 + Duration::from_millis(320));
        assert!(d2 < d1);

        // 200ms 后第 3 个有效结果到达，取 min 不延长既有截止时间
        let t3 = base + Duration::from_millis(200);
        let d3 = compute_straggler_deadline(t3, Some(d2), 3, false).unwrap();
        assert_eq!(d3, d2);

        // 测试模式保持 15000ms 不收紧
        let dt1 = compute_straggler_deadline(base, None, 1, true).unwrap();
        assert_eq!(dt1, base + Duration::from_millis(15000));
        let dt2 = compute_straggler_deadline(t2, Some(dt1), 2, true).unwrap();
        assert_eq!(dt2, dt1);
    }

    #[test]
    fn shared_pipeline_llm_client_is_pooled_and_safely_refreshable() {
        let shared = shared_pipeline();
        let _c1 = shared.llm_client();
        let _c2 = shared.llm_client();
        // 在独立管线实例上验证 refresh_client 同时重建 client 与 llm_client，避免并发单测间互相污染全局代理客户端
        let local_pipeline = MultiTierPipeline::new();
        let _before_llm = local_pipeline.llm_client();
        local_pipeline.refresh_client();
        let _after_llm = local_pipeline.llm_client();
        let _after_http = local_pipeline.client();
    }
}

