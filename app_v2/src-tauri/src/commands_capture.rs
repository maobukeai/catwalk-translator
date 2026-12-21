//! 截图/选区/OCR 区域相关命令:选区几何映射、区域 OCR 布局与翻译、截图复制/
//! 保存、悬停取词、智能框选、颜色采样,以及 overlay 窗口切换与区域监控(watch)。

use crate::commands::AppState;
use crate::capture::{CaptureData, LogicalRect};
use crate::models::{
    BoundingBox, ColorSample, LlmConfig, OcrResult, OverlayBlock, OverlayResult, PhysicalRect,
    TextBlock,
};
use crate::reconstruction::{LineClusterer, WordMerger};
use crate::commands::{glass_enabled_for_settings, is_dark_for_settings};
use crate::sampler::ColorSampler;
use tauri::{Manager, State};

#[derive(Debug, Clone, PartialEq, Eq)]
struct WatchOcrCacheKey {
    capture_generation: u64,
    selection: PhysicalRect,
    rect: PhysicalRect,
    scale_x: u64,
    scale_y: u64,
    image_hash: [u8; 16],
    ocr_engine: Option<String>,
    ocr_model_version: String,
    ocr_filter: Option<Vec<String>>,
    app_preset: Option<String>,
    target_hwnd: isize,
}

#[derive(Clone)]
struct WatchOcrCacheEntry {
    key: WatchOcrCacheKey,
    blocks: Vec<OverlayBlock>,
}

/// One-entry cache for the live region watcher. Hashing the selected pixels
/// avoids repeated OCR on an unchanged frame without retaining whole desktop
/// screenshots or affecting normal one-shot captures.
static WATCH_OCR_CACHE: std::sync::Mutex<Option<WatchOcrCacheEntry>> =
    std::sync::Mutex::new(None);

fn get_watch_cached_blocks(key: &WatchOcrCacheKey) -> Option<Vec<OverlayBlock>> {
    WATCH_OCR_CACHE
        .lock()
        .ok()?
        .as_ref()
        .filter(|entry| entry.key == *key)
        .map(|entry| entry.blocks.clone())
}

fn store_watch_cached_blocks(key: WatchOcrCacheKey, blocks: &[OverlayBlock]) {
    if let Ok(mut cache) = WATCH_OCR_CACHE.lock() {
        *cache = Some(WatchOcrCacheEntry {
            key,
            blocks: blocks.to_vec(),
        });
    }
}

/// Overlay CSS pixels and bitmap-local physical pixels share the captured
/// desktop's top-left corner, even when its screen origin is negative.
#[derive(Clone, Copy)]
struct CaptureCoordinates {
    width: u32,
    height: u32,
    scale_x: f64,
    scale_y: f64,
}

impl CaptureCoordinates {
    fn new(
        desktop: PhysicalRect,
        stored_scale: f64,
        scale_factor: Option<f64>,
        overlay_width: Option<f64>,
        overlay_height: Option<f64>,
    ) -> Self {
        let valid = |scale: &f64| scale.is_finite() && *scale > 0.0
            && (f64::from(u32::MAX) / scale).is_finite();
        let fallback = scale_factor.filter(valid)
            .or_else(|| Some(stored_scale).filter(valid))
            .unwrap_or(1.0);
        let from_viewport = |size: u32, viewport: Option<f64>| {
            viewport.filter(|v| v.is_finite() && *v > 1.0)
                .map(|v| f64::from(size) / v).filter(valid).unwrap_or(fallback)
        };
        Self {
            width: desktop.width,
            height: desktop.height,
            scale_x: from_viewport(desktop.width, overlay_width),
            scale_y: from_viewport(desktop.height, overlay_height),
        }
    }

    fn selection_to_physical(self, selection: PhysicalRect) -> PhysicalRect {
        // Round the two shared edges, not the origin plus an independently
        // rounded size. Adjacent selections then meet on the same pixel.
        let axis = |start: i32, length: u32, scale: f64, limit: u32| {
            let edge = |value: f64| (value * scale).round().clamp(0.0, f64::from(limit)) as u32;
            let left = edge(f64::from(start));
            let right = edge(f64::from(start) + f64::from(length));
            (left as i32, right - left)
        };
        let (x, width) = axis(selection.x, selection.width, self.scale_x, self.width);
        let (y, height) = axis(selection.y, selection.height, self.scale_y, self.height);
        PhysicalRect { x, y, width, height }
    }

    fn point_to_physical(self, x: f64, y: f64) -> Option<(i32, i32)> {
        let x = x * self.scale_x;
        let y = y * self.scale_y;
        ((0.0..f64::from(self.width)).contains(&x) && (0.0..f64::from(self.height)).contains(&y))
            .then(|| (x.floor() as i32, y.floor() as i32))
    }

    fn rect_to_logical(self, rect: PhysicalRect) -> LogicalRect {
        LogicalRect {
            x: f64::from(rect.x) / self.scale_x,
            y: f64::from(rect.y) / self.scale_y,
            width: f64::from(rect.width) / self.scale_x,
            height: f64::from(rect.height) / self.scale_y,
        }
    }

    fn padded_rect_to_logical(self, rect: PhysicalRect, pad: i32) -> LogicalRect {
        let x = rect.x.saturating_sub(pad).clamp(0, self.width as i32);
        let y = rect.y.saturating_sub(pad).clamp(0, self.height as i32);
        let right = (i64::from(rect.x) + i64::from(rect.width) + i64::from(pad)).min(i64::from(self.width));
        let bottom = (i64::from(rect.y) + i64::from(rect.height) + i64::from(pad)).min(i64::from(self.height));
        self.rect_to_logical(PhysicalRect {
            x,
            y,
            width: (right - i64::from(x)).max(0) as u32,
            height: (bottom - i64::from(y)).max(0) as u32,
        })
    }
}

/// Shared stage-1 pipeline: crop the clean desktop BMP → OCR → cluster lines →
/// merge words → sample per-block background colors. Returns positioned overlay
/// blocks with `translated` empty, ready to be filled by any translation tier.
/// 从设置读取 OCR 过滤规则:None = 过滤关闭;Some = 待编译的规则串
/// (空列表表示「用户清空」→ 使用默认规则集)。
pub fn ocr_filter_from_settings(
    settings: &crate::models::AppSettings,
) -> Option<Vec<String>> {
    if !settings.ocr_filter_enabled.unwrap_or(false) {
        return None;
    }
    Some(
        settings
            .ocr_filter_rules
            .clone()
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| {
                crate::models::DEFAULT_OCR_FILTER_RULES
                    .iter()
                    .map(|s| s.to_string())
                    .collect()
            }),
    )
}

/// 预编译 OCR 过滤规则（无效正则自动跳过）。整批只编译一次。
pub fn compile_ocr_filter_rules(rules: &[String]) -> Vec<regex::Regex> {
    rules.iter().filter_map(|r| regex::Regex::new(r).ok()).collect()
}

/// 基于已编译正则检查文本是否命中过滤规则。
#[inline]
pub fn ocr_text_filtered_compiled(regexes: &[regex::Regex], text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || regexes.is_empty() {
        return false;
    }
    regexes.iter().any(|re| re.is_match(trimmed))
}

/// OCR 文本过滤:命中任一正则的识别块(时间戳/纯数字/水印)不参与翻译。
/// 无效正则自动跳过,绝不让规则错误阻断翻译。
pub fn ocr_text_filtered(rules: &[String], text: &str) -> bool {
    let compiled = compile_ocr_filter_rules(rules);
    ocr_text_filtered_compiled(&compiled, text)
}

/// Confidence is less trustworthy for tiny icon crops: OCR commonly turns a
/// toolbar glyph into one or two plausible-looking characters. Require stronger
/// evidence for very short blocks while retaining ordinary words/values.
fn usable_ocr_block(block: &TextBlock) -> bool {
    if block.box_rect.height < 6 || block.text.trim().is_empty() {
        return false;
    }
    let chars = block.text.chars().filter(|c| !c.is_whitespace()).count();
    // A close/menu glyph is commonly read as two characters (e.g. “×一”)
    // next to a real terminal tab title. Low-confidence near-square symbol
    // boxes are not text even when they barely pass the generic 2-char floor.
    if chars <= 2 && block.confidence < 0.75
        && block.box_rect.width as f32 <= block.box_rect.height as f32 * 1.5
        && block.text.chars().any(|c| matches!(c, '×' | '✕' | '✖' | '□' | '◻' | '○' | '◯'))
    {
        return false;
    }
    let required = match chars {
        0 => return false,
        1 => 0.75,
        2 => 0.65,
        _ => 0.35,
    };
    block.confidence >= required
}

/// Restore a real one-glyph OCR fragment only when it is tightly aligned with
/// a recognized word on the same row. This rescues low-confidence CJK glue
/// such as `在` in a split terminal line without admitting isolated icon noise.
pub fn retain_usable_ocr_with_context(blocks: Vec<TextBlock>) -> Vec<TextBlock> {
    let mut accepted = Vec::new();
    let mut candidates = Vec::new();
    let mut high_conf_standalone_single = Vec::new();
    for block in blocks {
        let trimmed = block.text.trim();
        let char_count = trimmed.chars().filter(|c| !c.is_whitespace()).count();
        if char_count == 1 {
            let ch = trimmed.chars().find(|c| !c.is_whitespace()).unwrap_or('\0');
            let is_meaningful_single = ch.is_ascii_alphabetic() || ('\u{3400}'..='\u{9fff}').contains(&ch);
            if is_meaningful_single && block.box_rect.height >= 6 && block.box_rect.height <= 48 && block.confidence >= 0.85 {
                high_conf_standalone_single.push(block);
            } else if block.box_rect.height >= 6
                && block.confidence >= 0.55
                && block.text.chars().any(|c| {
                    c.is_alphanumeric() || ('\u{3400}'..='\u{9fff}').contains(&c)
                })
            {
                candidates.push(block);
            }
        } else if usable_ocr_block(&block) {
            accepted.push(block);
        }
    }

    // Keep high-confidence standalone CJK/letter single-char UI labels (e.g. "是"/"否"/"X"/"Y")
    // ONLY when they do not substantially overlap a multi-character label (rejecting icon/decoration overlaps).
    for single in high_conf_standalone_single {
        let overlaps_multi = accepted.iter().any(|neighbor| {
            neighbor.text.chars().filter(|c| !c.is_whitespace()).count() >= 2
                && spatial_overlap_ratio(single.box_rect, neighbor.box_rect) >= 0.20
        });
        if !overlaps_multi {
            accepted.push(single);
        }
    }

    for candidate in candidates {
        let near_text = accepted.iter().any(|neighbor| {
            if neighbor.text.chars().filter(|c| !c.is_whitespace()).count() < 2 {
                return false;
            }
            let a = candidate.box_rect;
            let b = neighbor.box_rect;
            let min_h = a.height.min(b.height).max(1) as f32;
            let center_a = a.y as f32 + a.height as f32 * 0.5;
            let center_b = b.y as f32 + b.height as f32 * 0.5;
            let same_row = (center_a - center_b).abs() <= min_h * 0.60;
            // A separate tiny OCR box substantially overlapping a real label
            // is more likely an icon/decoration duplicate than a missing
            // neighboring glyph. True split characters sit beside the word.
            if spatial_overlap_ratio(a, b) >= 0.20 {
                return false;
            }
            let gap = if a.x + a.width as i32 <= b.x {
                b.x - (a.x + a.width as i32)
            } else if b.x + b.width as i32 <= a.x {
                a.x - (b.x + b.width as i32)
            } else {
                0
            };
            same_row && gap as f32 <= min_h * 0.55
        });
        if near_text {
            accepted.push(candidate);
        }
    }
    accepted
}

fn normalize_for_spatial_dedup(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

fn rects_overlap(a: BoundingBox, b: BoundingBox) -> bool {
    let overlap_w = (a.x + a.width as i32).min(b.x + b.width as i32) - a.x.max(b.x);
    let overlap_h = (a.y + a.height as i32).min(b.y + b.height as i32) - a.y.max(b.y);
    overlap_w > 0 && overlap_h > 0
}

fn spatial_overlap_ratio(a: BoundingBox, b: BoundingBox) -> f64 {
    let overlap_w = ((a.x + a.width as i32).min(b.x + b.width as i32) - a.x.max(b.x)).max(0) as u64;
    let overlap_h = ((a.y + a.height as i32).min(b.y + b.height as i32) - a.y.max(b.y)).max(0) as u64;
    let overlap = overlap_w.saturating_mul(overlap_h) as f64;
    let smaller = (a.width as u64)
        .saturating_mul(a.height as u64)
        .min((b.width as u64).saturating_mul(b.height as u64)) as f64;
    if smaller == 0.0 { 0.0 } else { overlap / smaller }
}

/// UIA can expose a container's accessible name over several visual lines.
/// Such a name must not erase all pixel OCR blocks merely because its large
/// rectangle contains them. Accept only a single physical row, with either
/// matching text fragments or a near-identical one-to-one text rectangle.
fn native_claim_matches_ocr_row(native: &TextBlock, covered: &[&TextBlock]) -> bool {
    if covered.is_empty() {
        return true;
    }
    let n = native.box_rect;
    let max_height = covered.iter().map(|block| block.box_rect.height).max().unwrap_or(1);
    if n.height > max_height.saturating_mul(2) + 4 {
        return false;
    }
    let same_row = covered.iter().all(|block| {
        let b = block.box_rect;
        let center_delta = (n.y + n.height as i32 / 2 - b.y - b.height as i32 / 2).abs();
        center_delta <= (n.height.max(b.height) as i32 / 2).max(5)
    });
    if !same_row {
        return false;
    }
    let native_text = normalize_for_spatial_dedup(&native.text);
    if native_text.chars().count() >= 2 && covered.iter().all(|block| {
        let ocr_text = normalize_for_spatial_dedup(&block.text);
        ocr_text.chars().count() >= 2
            && (native_text.contains(&ocr_text) || ocr_text.contains(&native_text))
    }) {
        return true;
    }
    if covered.len() != 1 {
        return false;
    }
    let b = covered[0].box_rect;
    let left_delta = (n.x - b.x).abs();
    left_delta <= (b.width as i32 / 5).max(8)
        && (n.width as f64 / b.width.max(1) as f64) >= 0.7
        && (n.width as f64 / b.width.max(1) as f64) <= 1.6
        && spatial_overlap_ratio(n, b) >= 0.75
}

fn merge_native_text_blocks(mut ocr: Vec<TextBlock>, native_blocks: Vec<TextBlock>) -> Vec<TextBlock> {
    for native in native_blocks {
        let covered: Vec<&TextBlock> = ocr.iter().filter(|block| {
            spatial_overlap_ratio(block.box_rect, native.box_rect) >= 0.55
        }).collect();
        if !native_claim_matches_ocr_row(&native, &covered) {
            continue;
        }
        if covered.is_empty() && ocr.iter().any(|block| {
            rects_overlap(block.box_rect, native.box_rect)
                && normalize_for_spatial_dedup(&block.text)
                    == normalize_for_spatial_dedup(&native.text)
        }) {
            continue;
        }
        ocr.retain(|block| spatial_overlap_ratio(block.box_rect, native.box_rect) < 0.55);
        ocr.push(native);
    }
    ocr
}

fn should_merge_terminal_rows(bmp: &[u8], width: u32, height: u32, blocks: &[TextBlock]) -> bool {
    if width < 500 || height < 250 || blocks.len() < 16 { return false; }
    let cues = blocks.iter().filter(|block| {
        let text = block.text.as_str();
        text.starts_with('>') || text.starts_with("[OCR]") || text.starts_with("[*]")
            || text.contains("Running") || text.contains("cargo")
            || text.contains("http://") || text.contains("VITE")
    }).count();
    if cues < 2 { return false; }
    let dark = blocks.iter().filter(|block| {
        let bg = ColorSampler::sample_from_full_bmp(bmp, width, height, block.box_rect, 4);
        bg[0].max(bg[1]).max(bg[2]) <= 55
    }).count();
    dark * 100 >= blocks.len() * 80
}

const TINY_OCR_RESCUE_PAD: u32 = 8;

/// 对紧凑/低对比度小选区 BMP 做温和局部对比度拉伸（避免放大纯白/纯黑平坦噪点），
/// 并在四周补 `pad` 像素的边缘中位色留白后输出 2× 双线性超分 32bpp top-down BMP。
/// 输出尺寸为 `(w * 2 + pad * 2, h * 2 + pad * 2)`，1× 像素 `(x, y)` 对应 2× 坐标 `(pad + 2*x, pad + 2*y)`。
pub fn upscale_bmp_2x_with_contrast(
    bmp: &[u8],
    w: u32,
    h: u32,
    pad: u32,
) -> Option<(Vec<u8>, u32, u32)> {
    const HEADER: usize = 54;
    if w == 0 || h == 0 || w > 4096 || h > 4096 || pad > 256 {
        return None;
    }
    let src_pixels = (w as usize).checked_mul(h as usize)?;
    let expected_len = HEADER.checked_add(src_pixels.checked_mul(4)?)?;
    if bmp.len() < expected_len {
        return None;
    }

    let scaled_w = w.checked_mul(2)?;
    let scaled_h = h.checked_mul(2)?;
    let out_w = scaled_w.checked_add(pad.checked_mul(2)?)?;
    let out_h = scaled_h.checked_add(pad.checked_mul(2)?)?;
    if out_w > 8192 || out_h > 8192 {
        return None;
    }

    let dib_h = i32::from_le_bytes([bmp[22], bmp[23], bmp[24], bmp[25]]);
    let bottom_up = dib_h > 0;

    // 1. 读取源像素为 top-down BGRA，同时统计亮度直方图（O(N)）
    let mut src = vec![0u8; src_pixels * 4];
    let mut hist = [0u32; 256];
    for y in 0..h {
        let src_row = if bottom_up { h - 1 - y } else { y };
        let row_in = HEADER + (src_row as usize) * (w as usize) * 4;
        let row_out = (y as usize) * (w as usize) * 4;
        for x in 0..w as usize {
            let si = row_in + x * 4;
            let di = row_out + x * 4;
            let b = bmp[si];
            let g = bmp[si + 1];
            let r = bmp[si + 2];
            src[di] = b;
            src[di + 1] = g;
            src[di + 2] = r;
            src[di + 3] = 255;
            let lum = ((77u32 * r as u32 + 150u32 * g as u32 + 29u32 * b as u32) >> 8) as usize;
            hist[lum.min(255)] += 1;
        }
    }

    // 2. 温和局部对比度拉伸：取 1%~99% 亮度动态范围，仅在存在真实低对比度纹理（span ∈ [12, 210)）时拉伸，
    //    平坦纯白/纯黑微噪（span < 12）或已高对比度区域（span >= 210）保持原样不放大噪点。
    let total = src_pixels as u32;
    let lo_target = (total / 100).max(1);
    let hi_target = total.saturating_sub(total / 100).max(1);
    let mut acc = 0u32;
    let mut p_lo = 0u8;
    let mut p_hi = 255u8;
    let mut found_lo = false;
    for (v, &count) in hist.iter().enumerate() {
        acc += count;
        if !found_lo && acc >= lo_target {
            p_lo = v as u8;
            found_lo = true;
        }
        if acc >= hi_target {
            p_hi = v as u8;
            break;
        }
    }
    let span = p_hi.saturating_sub(p_lo) as f32;
    if (12.0..210.0).contains(&span) {
        let mid = (p_lo as f32 + p_hi as f32) * 0.5;
        let gain = (210.0 / span).min(2.2);
        let mut lut = [0u8; 256];
        for (i, slot) in lut.iter_mut().enumerate() {
            *slot = ((i as f32 - mid) * gain + mid).round().clamp(0.0, 255.0) as u8;
        }
        for px in src.chunks_exact_mut(4) {
            px[0] = lut[px[0] as usize];
            px[1] = lut[px[1] as usize];
            px[2] = lut[px[2] as usize];
        }
    }

    // 3. 采样外围 1px 边框中位色作为留白底色
    let mut border_b = Vec::with_capacity(((w + h) * 2) as usize);
    let mut border_g = Vec::with_capacity(((w + h) * 2) as usize);
    let mut border_r = Vec::with_capacity(((w + h) * 2) as usize);
    for y in 0..h {
        for x in 0..w {
            if x == 0 || x + 1 == w || y == 0 || y + 1 == h {
                let idx = ((y * w + x) * 4) as usize;
                border_b.push(src[idx]);
                border_g.push(src[idx + 1]);
                border_r.push(src[idx + 2]);
            }
        }
    }
    border_b.sort_unstable();
    border_g.sort_unstable();
    border_r.sort_unstable();
    let mid_idx = border_b.len() / 2;
    let pad_bg = [
        border_b.get(mid_idx).copied().unwrap_or(245),
        border_g.get(mid_idx).copied().unwrap_or(245),
        border_r.get(mid_idx).copied().unwrap_or(245),
        255u8,
    ];

    // 4. 构造输出 32bpp top-down BMP，填充边缘中位色留白并做 2× 双线性超分
    let out_pixel_bytes = (out_w as usize).checked_mul(out_h as usize)?.checked_mul(4)?;
    let out_file_size = HEADER.checked_add(out_pixel_bytes)?;
    let mut out = vec![0u8; out_file_size];
    out[0] = b'B';
    out[1] = b'M';
    out[2..6].copy_from_slice(&(out_file_size as u32).to_le_bytes());
    out[10..14].copy_from_slice(&(HEADER as u32).to_le_bytes());
    out[14..18].copy_from_slice(&40u32.to_le_bytes());
    out[18..22].copy_from_slice(&(out_w as i32).to_le_bytes());
    out[22..26].copy_from_slice(&(-(out_h as i32)).to_le_bytes());
    out[26..28].copy_from_slice(&1u16.to_le_bytes());
    out[28..30].copy_from_slice(&32u16.to_le_bytes());
    out[34..38].copy_from_slice(&(out_pixel_bytes as u32).to_le_bytes());

    for dst in out[HEADER..].chunks_exact_mut(4) {
        dst.copy_from_slice(&pad_bg);
    }

    let w_usize = w as usize;
    let out_w_usize = out_w as usize;
    let max_sx = (w - 1) as f32;
    let max_sy = (h - 1) as f32;
    for uy in 0..scaled_h {
        let sy = ((uy as f32 + 0.5) * 0.5 - 0.5).clamp(0.0, max_sy);
        let y0 = sy.floor() as u32;
        let y1 = (y0 + 1).min(h - 1);
        let fy = sy - y0 as f32;
        let iy0 = 1.0 - fy;
        let dy = (pad + uy) as usize;
        let row0 = (y0 as usize) * w_usize;
        let row1 = (y1 as usize) * w_usize;
        let dst_row = HEADER + dy * out_w_usize * 4;

        for ux in 0..scaled_w {
            let sx = ((ux as f32 + 0.5) * 0.5 - 0.5).clamp(0.0, max_sx);
            let x0 = sx.floor() as u32;
            let x1 = (x0 + 1).min(w - 1);
            let fx = sx - x0 as f32;
            let ix0 = 1.0 - fx;

            let p00 = (row0 + x0 as usize) * 4;
            let p10 = (row0 + x1 as usize) * 4;
            let p01 = (row1 + x0 as usize) * 4;
            let p11 = (row1 + x1 as usize) * 4;

            let w00 = ix0 * iy0;
            let w10 = fx * iy0;
            let w01 = ix0 * fy;
            let w11 = fx * fy;

            let di = dst_row + (pad + ux) as usize * 4;
            for c in 0..3 {
                let v = src[p00 + c] as f32 * w00
                    + src[p10 + c] as f32 * w10
                    + src[p01 + c] as f32 * w01
                    + src[p11 + c] as f32 * w11;
                out[di + c] = v.round().clamp(0.0, 255.0) as u8;
            }
            out[di + 3] = 255;
        }
    }

    Some((out, out_w, out_h))
}

fn should_attempt_2x_ocr_rescue(w: u32, h: u32, first_pass: &[TextBlock]) -> bool {
    if w < 2 || h < 2 {
        return false;
    }
    let is_compact = h < 72 || w < 300 || (w as u64).saturating_mul(h as u64) < 90_000;
    if !is_compact {
        return false;
    }
    if first_pass.is_empty() {
        return true;
    }
    let avg_conf = first_pass.iter().map(|b| b.confidence).sum::<f32>() / first_pass.len() as f32;
    avg_conf < 0.58
}

fn prefer_rescue_ocr_blocks(first_pass: &[TextBlock], rescue_pass: &[TextBlock]) -> bool {
    if rescue_pass.is_empty() {
        return false;
    }
    if first_pass.is_empty() {
        return true;
    }
    if rescue_pass.len() > first_pass.len() {
        return true;
    }
    let first_avg = first_pass.iter().map(|b| b.confidence).sum::<f32>() / first_pass.len() as f32;
    let rescue_avg = rescue_pass.iter().map(|b| b.confidence).sum::<f32>() / rescue_pass.len() as f32;
    if rescue_pass.len() == first_pass.len() {
        return rescue_avg >= first_avg + 0.05;
    }
    let first_chars: usize = first_pass
        .iter()
        .map(|b| b.text.chars().filter(|c| !c.is_whitespace()).count())
        .sum();
    let rescue_chars: usize = rescue_pass
        .iter()
        .map(|b| b.text.chars().filter(|c| !c.is_whitespace()).count())
        .sum();
    rescue_avg >= first_avg + 0.15 && rescue_chars * 4 >= first_chars * 3
}

fn map_upscaled_blocks_to_1x(
    blocks: Vec<TextBlock>,
    orig_w: u32,
    orig_h: u32,
    pad: u32,
) -> Vec<TextBlock> {
    if orig_w == 0 || orig_h == 0 {
        return Vec::new();
    }
    let pad_i = pad as i32;
    let max_w = orig_w as i32;
    let max_h = orig_h as i32;
    blocks
        .into_iter()
        .map(|mut block| {
            let bx = block.box_rect.x;
            let by = block.box_rect.y;
            let bx2 = bx.saturating_add(block.box_rect.width as i32);
            let by2 = by.saturating_add(block.box_rect.height as i32);

            let x0 = (((bx - pad_i) as f32) * 0.5)
                .floor()
                .clamp(0.0, (max_w - 1) as f32) as i32;
            let y0 = (((by - pad_i) as f32) * 0.5)
                .floor()
                .clamp(0.0, (max_h - 1) as f32) as i32;
            let x1 = (((bx2 - pad_i) as f32) * 0.5)
                .ceil()
                .clamp((x0 + 1).min(max_w) as f32, max_w as f32) as i32;
            let y1 = (((by2 - pad_i) as f32) * 0.5)
                .ceil()
                .clamp((y0 + 1).min(max_h) as f32, max_h as f32) as i32;

            block.box_rect = BoundingBox {
                x: x0,
                y: y0,
                width: (x1 - x0).max(1).min(max_w - x0) as u32,
                height: (y1 - y0).max(1).min(max_h - y0) as u32,
            };
            block
        })
        .collect()
}

fn run_ocr_with_tiny_region_rescue(
    bmp: &[u8],
    w: u32,
    h: u32,
    ocr_engine: Option<&str>,
) -> Result<Vec<TextBlock>, String> {
    let ocr_result = crate::ocr::execute_native_ocr_with_engine(bmp, ocr_engine)?;
    let first_pass = retain_usable_ocr_with_context(ocr_result.blocks);

    if should_attempt_2x_ocr_rescue(w, h, &first_pass) {
        if let Some((upscaled_bmp, _uw, _uh)) =
            upscale_bmp_2x_with_contrast(bmp, w, h, TINY_OCR_RESCUE_PAD)
        {
            if let Ok(rescue_raw) =
                crate::ocr::execute_native_ocr_with_engine(&upscaled_bmp, ocr_engine)
            {
                let rescue_usable = retain_usable_ocr_with_context(rescue_raw.blocks);
                if prefer_rescue_ocr_blocks(&first_pass, &rescue_usable) {
                    return Ok(map_upscaled_blocks_to_1x(
                        rescue_usable,
                        w,
                        h,
                        TINY_OCR_RESCUE_PAD,
                    ));
                }
            }
        }
    }

    Ok(first_pass)
}

fn region_ocr_layout(
    capture: CaptureData,
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
    ocr_engine: Option<String>,
    ocr_filter: Option<Vec<String>>,
    app_preset: Option<String>,
) -> Result<Vec<OverlayBlock>, String> {
    let desktop = capture.desktop;
    let (bmp_w, bmp_h) = (desktop.width, desktop.height);
    let bmp_data = &capture.bmp;
    let coordinates = CaptureCoordinates::new(desktop, capture.scale_factor, scale_factor, overlay_width, overlay_height);
    let phys = coordinates.selection_to_physical(selection);
    if phys.width == 0 || phys.height == 0 {
        return Ok(vec![]);
    }

    // 4. Instant sub-millisecond memory crop of the selected region from the clean desktop image
    let crop_bmp = crate::ocr::crop_bmp(bmp_data, bmp_w, bmp_h, phys)
        .ok_or("Selection out of desktop bounds")?;

    // 5 & 5.5 Feed clean region BMP to the OCR engine (routed by user setting),
    // drop obvious noise, and rescue tiny/low-contrast compact crops with a 2× upscale pass.
    let mut confident_blocks = run_ocr_with_tiny_region_rescue(
        &crop_bmp,
        phys.width,
        phys.height,
        ocr_engine.as_deref(),
    )?;

    // UIA is an optional second text source for native controls. Limit it to
    // the foreground application captured at session start and the selected
    // pixels; custom-rendered canvases naturally continue through image OCR.
    if capture.target_hwnd != 0 {
        let native_text = crate::uia_ocr::read_region_text(capture.target_hwnd, (desktop.x, desktop.y), phys);
        confident_blocks = merge_native_text_blocks(confident_blocks, native_text);
    }

    if confident_blocks.is_empty() {
        return Ok(vec![]);
    }

    // 6. Cluster into lines and merge words per line (e.g. "Principled" + "BSDF" -> "Principled BSDF")
    let lines = LineClusterer::cluster_into_lines(confident_blocks, 8.0);
    let merged_blocks: Vec<TextBlock> = lines
        .into_iter()
        .filter(|line| !line.is_empty())
        .flat_map(|line| WordMerger::merge_line_segments(line, 20.0))
        .filter(|b| !b.text.trim().is_empty())
        .collect();
    let mut merged_blocks = WordMerger::merge_prose_rows(merged_blocks);
    let terminal_scene = should_merge_terminal_rows(&crop_bmp, phys.width, phys.height, &merged_blocks);
    if terminal_scene {
        merged_blocks = WordMerger::merge_terminal_row_fragments(merged_blocks);
    }

    // Use known application labels as a conservative OCR correction hint.
    if let Some(app_preset) = app_preset.as_deref() {
        for block in &mut merged_blocks {
            if let Some(corrected) = crate::app_detect::correct_ocr_ui_term(&block.text, app_preset) {
                block.text = corrected;
            }
        }
    }

    // Filter only after reconstruction. A numeric value and its nearby label
    // can now form "Opacity 50" instead of the value disappearing before the
    // layout logic gets a chance to associate them. This also makes screenshot
    // and pasted-image pipelines consistent.
    if let Some(rules) = &ocr_filter {
        let compiled = compile_ocr_filter_rules(rules);
        merged_blocks.retain(|b| !ocr_text_filtered_compiled(&compiled, &b.text));
    }

    if merged_blocks.is_empty() {
        return Ok(vec![]);
    }

    // 7. Build OverlayBlocks with exact sampled background color from the clean desktop BMP
    let mut overlay_blocks = Vec::with_capacity(merged_blocks.len());

    // Absolute (full-BMP) rects for every block: colour sampling uses its own
    // rect, patch rects use the others as "avoid" zones so erasure padding can
    // never bleed into a neighbouring line (which shows as a strikethrough).
    let abs_rects: Vec<BoundingBox> = merged_blocks
        .iter()
        .map(|b| BoundingBox {
            x: phys.x + b.box_rect.x,
            y: phys.y + b.box_rect.y,
            width: (b.box_rect.width as i32).max(4) as u32,
            height: (b.box_rect.height as i32).max(4) as u32,
        })
        .collect();

    for (block_idx, block) in merged_blocks.iter().enumerate() {
        let abs_phys = abs_rects[block_idx];
        let logical = coordinates.rect_to_logical(PhysicalRect {
            x: abs_phys.x, y: abs_phys.y,
            width: block.box_rect.width, height: block.box_rect.height,
        });
        let neighbors: Vec<BoundingBox> = abs_rects
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != block_idx)
            .map(|(_, r)| *r)
            .collect();
        let erase_phys = if terminal_scene {
            crate::inpaint::extend_terminal_tail_bbox(bmp_data, bmp_w, bmp_h, abs_phys, &neighbors)
        } else { abs_phys };
        let bg_rgb = ColorSampler::sample_from_full_bmp(bmp_data, bmp_w, bmp_h, abs_phys, 4);

        // Real glyph colour: median of the "ink" pixels inside the box, falling
        // back to a high-contrast black/white when no clear ink exists.
        let ink_rgb = crate::inpaint::sample_text_color(bmp_data, bmp_w, bmp_h, abs_phys);
        let fg_css = format!("rgb({},{},{})", ink_rgb[0], ink_rgb[1], ink_rgb[2]);

        // Erased patch: padded OCR box with glyphs removed via background
        // interpolation, encoded as PNG. The card uses it as background so the
        // original text disappears and the card edges continue the real screen.
        let (patch_png, patch_rect) =
            match crate::inpaint::build_erased_patch_png_with_rect(bmp_data, bmp_w, bmp_h, erase_phys, &neighbors) {
                Some((b64, x0, y0, pw, ph)) => {
                    // Keep pixel patches aligned at fractional DPI. Unlike a
                    // text card, rounding their CSS coordinates moves real pixels.
                    let rect = coordinates.rect_to_logical(PhysicalRect { x: x0, y: y0, width: pw, height: ph });
                    (Some(b64), (rect.x, rect.y, rect.width, rect.height))
                }
                None => (None, (0.0, 0.0, 0.0, 0.0)),
            };
        let bg_css = format!("rgb({},{},{})", bg_rgb[0], bg_rgb[1], bg_rgb[2]);

        overlay_blocks.push(OverlayBlock {
            original: block.text.clone(),
            translated: String::new(),
            source_tier: "OCR".to_string(),
            logical_x: logical.x.round(),
            logical_y: logical.y.round(),
            logical_w: logical.width.round().max(12.0),
            logical_h: logical.height.round().max(10.0),
            bg_css,
            fg_css,
            preserve_leading_bullet: crate::inpaint::has_unerased_leading_bullet(
                bmp_data, bmp_w, bmp_h, abs_phys, &block.text),
            patch_png,
            patch_x: patch_rect.0,
            patch_y: patch_rect.1,
            patch_w: patch_rect.2,
            patch_h: patch_rect.3,
        });
    }

    Ok(overlay_blocks)
}

/// Stage-1 only (fast path for progressive UX): OCR + layout + background sampling
/// WITHOUT any translation. The frontend renders these blocks immediately with the
/// original text, then swaps in translations as soon as `cmd_translate_phrases`
/// resolves — making dense-content capture feel instant.
#[tauri::command]
pub async fn cmd_region_ocr_layout(
    state: State<'_, AppState>,
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
    app_preset: Option<String>,
) -> Result<OverlayResult, String> {
    let (ocr_engine, ocr_filter) = state
        .settings
        .lock()
        .ok().map(|s| (s.ocr_engine.clone(), ocr_filter_from_settings(&s)))
        .unwrap_or((None, None));
    // OCR 是 CPU 密集的同步推理：放进 blocking 线程池，避免卡死 tokio worker
    //（否则 watch tick、翻译 HTTP 等并发任务都会被一起拖住）。
    let blocks = tauri::async_runtime::spawn_blocking(move || {
        if selection.width == 0 || selection.height == 0 {
            return Ok(vec![]);
        }
        let capture = crate::capture::get_latest_capture().ok_or("No desktop capture available in memory")?;
        region_ocr_layout(
            capture,
            selection,
            scale_factor,
            overlay_width,
            overlay_height,
            ocr_engine,
            ocr_filter,
            app_preset,
        )
    })
    .await
    .map_err(|e| format!("OCR task join failed: {}", e))??;
    Ok(OverlayResult {
        blocks,
        selection_x: selection.x as f64,
        selection_y: selection.y as f64,
        selection_w: selection.width as f64,
        selection_h: selection.height as f64,
    })
}

/// Crop a small region of the last desktop capture and return it as a base64
/// BMP payload (browsers render BMP data URLs natively). Used by the selection
/// magnifier lens and the frozen-frame hover lookup. Returns an empty string
/// when the region collapses to nothing so the frontend can degrade gracefully.
#[tauri::command]
pub async fn cmd_region_image(
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<String, String> {
    use base64::Engine as _;

    let frame = crate::capture::get_latest_capture().ok_or("No desktop capture available in memory")?;
    let desktop = frame.desktop;
    let coordinates = CaptureCoordinates::new(desktop, frame.scale_factor, scale_factor, overlay_width, overlay_height);
    let phys = coordinates.selection_to_physical(selection);
    if phys.width == 0 || phys.height == 0 {
        return Ok(String::new());
    }

    let crop = crate::ocr::crop_bmp(&frame.bmp, desktop.width, desktop.height, phys)
        .ok_or("Region out of desktop bounds")?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&crop))
}

/// Crop the selection from the stored clean desktop BMP (shared by the
/// copy-image and save-image commands).
fn crop_selection_bmp(
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<(Vec<u8>, u32, u32), String> {
    let frame = crate::capture::get_latest_capture().ok_or("No desktop capture available in memory")?;
    let desktop = frame.desktop;
    let coordinates = CaptureCoordinates::new(desktop, frame.scale_factor, scale_factor, overlay_width, overlay_height);
    let phys = coordinates.selection_to_physical(selection);
    if phys.width == 0 || phys.height == 0 {
        return Err("Empty selection".to_string());
    }
    let crop = crate::ocr::crop_bmp(&frame.bmp, desktop.width, desktop.height, phys)
        .ok_or("Region out of desktop bounds")?;
    Ok((crop, phys.width, phys.height))
}

/// Copy the selected region image to the Windows clipboard as CF_DIB so it can
/// be pasted straight into WeChat / Photoshop / documents.
#[tauri::command]
pub async fn cmd_copy_region_image(
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let (crop, _w, _h) = crop_selection_bmp(selection, scale_factor, overlay_width, overlay_height)?;
        copy_bmp_to_clipboard(&crop)?;
        Ok(true)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (selection, scale_factor, overlay_width, overlay_height);
        Ok(false)
    }
}

/// Save the selected region image as PNG under Pictures/猫步翻译/ and return
/// the absolute file path (shown to the user in a toast).
#[tauri::command]
pub async fn cmd_save_region_image(
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let (crop, w, h) = crop_selection_bmp(selection, scale_factor, overlay_width, overlay_height)?;
        if crop.len() < 54 {
            return Err("Malformed BMP crop".to_string());
        }
        // Stored BMP pixels are top-down 32bpp BGRA → convert to RGBA for PNG
        let px = &crop[54..];
        let mut rgba = Vec::with_capacity(px.len());
        for chunk in px.chunks_exact(4) {
            rgba.push(chunk[2]);
            rgba.push(chunk[1]);
            rgba.push(chunk[0]);
            rgba.push(255);
        }
        let img = image::RgbaImage::from_raw(w, h, rgba)
            .ok_or("Pixel buffer size mismatch".to_string())?;

        let dir = std::env::var("USERPROFILE")
            .map(|p| std::path::PathBuf::from(p).join("Pictures").join("猫步翻译"))
            .unwrap_or_else(|_| std::path::PathBuf::from(".").join("猫步翻译"));
        std::fs::create_dir_all(&dir).map_err(|e| format!("create dir failed: {}", e))?;
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let file = dir.join(format!("截图翻译_{}.png", ts));
        img.save(&file).map_err(|e| format!("PNG encode failed: {}", e))?;
        Ok(file.to_string_lossy().into_owned())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (selection, scale_factor, overlay_width, overlay_height);
        Err("Image saving only supported on Windows".to_string())
    }
}

/// 将前端离屏合成的 1:1 原位视觉图/标注图（Base64 PNG）落盘并保存到「Pictures/猫步翻译」
#[tauri::command]
pub async fn cmd_save_composed_image(
    base64_data: String,
) -> Result<String, String> {
    use base64::Engine as _;
    let clean_b64 = if let Some(idx) = base64_data.find(";base64,") {
        &base64_data[idx + 8..]
    } else {
        &base64_data
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(clean_b64)
        .map_err(|e| format!("Base64 decode error: {}", e))?;

    let dir = std::env::var("USERPROFILE")
        .map(|p| std::path::PathBuf::from(p).join("Pictures").join("猫步翻译"))
        .unwrap_or_else(|_| std::path::PathBuf::from(".").join("猫步翻译"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("create dir failed: {}", e))?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let file = dir.join(format!("截图翻译_{}.png", ts));
    std::fs::write(&file, &bytes).map_err(|e| format!("File write failed: {}", e))?;
    Ok(file.to_string_lossy().into_owned())
}

/// 将前端离屏合成的 1:1 原位视觉图/标注图（Base64 PNG）直接写入 Windows 剪贴板 (CF_DIB)
#[tauri::command]
pub async fn cmd_copy_composed_image(
    base64_data: String,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use base64::Engine as _;
        let clean_b64 = if let Some(idx) = base64_data.find(";base64,") {
            &base64_data[idx + 8..]
        } else {
            &base64_data
        };
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(clean_b64)
            .map_err(|e| format!("Base64 decode error: {}", e))?;

        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("Image decode failed: {}", e))?
            .to_rgba8();
        let (w, h) = img.dimensions();

        // 构造 Windows 剪贴板所需的 32bpp top-down BGRA BMP 格式
        let mut bmp = Vec::with_capacity(54 + (w as usize * h as usize * 4));
        // 14 字节 BITMAPFILEHEADER
        bmp.extend_from_slice(b"BM");
        let file_size = 54u32 + (w * h * 4);
        bmp.extend_from_slice(&file_size.to_le_bytes());
        bmp.extend_from_slice(&[0u8; 4]);
        bmp.extend_from_slice(&54u32.to_le_bytes());

        // 40 字节 BITMAPINFOHEADER
        bmp.extend_from_slice(&40u32.to_le_bytes());
        bmp.extend_from_slice(&(w as i32).to_le_bytes());
        bmp.extend_from_slice(&(-(h as i32)).to_le_bytes()); // 负数代表 top-down 从上至下行序
        bmp.extend_from_slice(&1u16.to_le_bytes());
        bmp.extend_from_slice(&32u16.to_le_bytes());
        bmp.extend_from_slice(&0u32.to_le_bytes());
        bmp.extend_from_slice(&(w * h * 4).to_le_bytes());
        bmp.extend_from_slice(&0u32.to_le_bytes());
        bmp.extend_from_slice(&0u32.to_le_bytes());
        bmp.extend_from_slice(&0u32.to_le_bytes());
        bmp.extend_from_slice(&0u32.to_le_bytes());

        for pixel in img.pixels() {
            bmp.push(pixel[2]); // B
            bmp.push(pixel[1]); // G
            bmp.push(pixel[0]); // R
            bmp.push(pixel[3]); // A
        }

        copy_bmp_to_clipboard(&bmp)?;
        Ok(true)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = base64_data;
        Ok(false)
    }
}

/// Put a full BMP (54-byte header + top-down 32bpp pixels) on the clipboard.
/// CF_DIB payload = BITMAPINFOHEADER + pixels, i.e. the BMP minus its 14-byte
/// file header.
#[cfg(target_os = "windows")]
fn copy_bmp_to_clipboard(bmp: &[u8]) -> Result<(), String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    // Standard clipboard format constant (CF_DIB) — avoids a feature-gated import
    const CF_DIB: u32 = 8;

    if bmp.len() < 54 {
        return Err("Malformed BMP".to_string());
    }
    let dib = &bmp[14..];

    unsafe {
        if OpenClipboard(HWND(std::ptr::null_mut())).is_err() {
            return Err("OpenClipboard failed".to_string());
        }
        let _ = EmptyClipboard();

        let hglobal = GlobalAlloc(GMEM_MOVEABLE, dib.len())
            .map_err(|e| format!("GlobalAlloc failed: {}", e))?;
        let dst = GlobalLock(hglobal);
        if dst.is_null() {
            let _ = CloseClipboard();
            return Err("GlobalLock failed".to_string());
        }
        std::ptr::copy_nonoverlapping(dib.as_ptr(), dst as *mut u8, dib.len());
        let _ = GlobalUnlock(hglobal);

        // Ownership transfers to the system on success — never free it here.
        // On failure the system did NOT take ownership, so we must free.
        if let Err(e) = SetClipboardData(CF_DIB, windows::Win32::Foundation::HANDLE(hglobal.0)) {
            use windows::Win32::Foundation::GlobalFree;
            let _ = GlobalFree(hglobal);
            let _ = CloseClipboard();
            return Err(format!("SetClipboardData failed: {}", e));
        }
        let _ = CloseClipboard();
        Ok(())
    }
}

/// All-in-one: OCR the selected region → sample bg colors → translate → return overlay blocks.
/// This mirrors the Python version's worker thread:
///   raw_ocr → merge_nearby_boxes → translate → sample_background_color → emit to overlay
#[tauri::command]
pub async fn cmd_region_ocr_translate(
    state: State<'_, AppState>,
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    preset: String,
    llm_config: Option<LlmConfig>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<OverlayResult, String> {
    let (ocr_engine, ocr_filter) = state
        .settings
        .lock()
        .ok().map(|s| (s.ocr_engine.clone(), ocr_filter_from_settings(&s)))
        .unwrap_or((None, None));
    let ocr_preset = preset.clone();
    // Stage 1: OCR + layout + colors（同步 CPU 推理 → blocking 线程池，不卡 runtime）
    let mut overlay_blocks = tauri::async_runtime::spawn_blocking(move || {
        if selection.width == 0 || selection.height == 0 {
            return Ok(vec![]);
        }
        let capture = crate::capture::get_latest_capture().ok_or("No desktop capture available in memory")?;
        region_ocr_layout(
            capture,
            selection,
            scale_factor,
            overlay_width,
            overlay_height,
            ocr_engine,
            ocr_filter,
            Some(ocr_preset),
        )
    })
    .await
    .map_err(|e| format!("OCR task join failed: {}", e))??;
    if overlay_blocks.is_empty() {
        return Ok(OverlayResult {
            blocks: vec![],
            selection_x: selection.x as f64,
            selection_y: selection.y as f64,
            selection_w: selection.width as f64,
            selection_h: selection.height as f64,
        });
    }

    // Stage 2: translate phrases using preset dictionaries first (instant), then
    // batched LLM, then parallel online fallback. 自定义词库作为术语强制表参与。
    let pipeline = crate::translator::shared_pipeline();
    let glossary = crate::commands::get_active_glossary_pairs(&state);
    let options = crate::commands::phrase_options_from_state(&state);

    let phrases: Vec<String> = overlay_blocks.iter().map(|b| b.original.clone()).collect();
    let translations = pipeline
        .translate_phrases_styled_with_options(
            &phrases,
            &preset,
            llm_config.as_ref(),
            None,
            &glossary,
            None,
            &options,
        )
        .await;

    for (block, tr) in overlay_blocks.iter_mut().zip(translations.iter()) {
        block.translated = tr.translated.clone();
        block.source_tier = tr.source_tier.clone();
    }

    Ok(OverlayResult {
        blocks: overlay_blocks,
        selection_x: selection.x as f64,
        selection_y: selection.y as f64,
        selection_w: selection.width as f64,
        selection_h: selection.height as f64,
    })
}

/// Translate a user-supplied image (paste / drag-drop): decode PNG/JPEG/BMP →
/// local OCR → line cluster/merge → multi-tier translate. Reuses exactly the
/// same engine chain as screen capture, so CG dictionaries, the offline phrase
/// dict, LLM and online fallbacks all apply.
#[tauri::command]
pub async fn cmd_image_ocr_translate(
    state: State<'_, AppState>,
    image_base64: String,
    preset: String,
    llm_config: Option<LlmConfig>,
    target_lang: Option<String>,
) -> Result<crate::models::ImageTranslateResponse, String> {
    use base64::Engine as _;

    // 读取用户全局设置：OCR 引擎偏好 (onnx/winrt/auto)、自定义词库术语表、内容过滤与层级优先级
    let glossary = crate::commands::get_active_glossary_pairs(&state);
    let (ocr_filter, ocr_engine, style) = state
        .settings
        .lock()
        .ok()
        .map(|s| {
            (
                ocr_filter_from_settings(&s),
                s.ocr_engine.clone(),
                s.translation_style.clone(),
            )
        })
        .unwrap_or_default();

    // 1-3. 图片解码、缩放、BMP 构造、OCR 与版面重构均是 CPU 密集同步操作，放入 blocking 线程池
    let ocr_filter_for_blocking = ocr_filter.clone();
    let (bmp, w, h, merged_blocks, terminal_scene) = tauri::async_runtime::spawn_blocking(
        move || -> Result<(Vec<u8>, u32, u32, Vec<TextBlock>, bool), String> {
            let trimmed = image_base64.trim();
            let payload = match trimmed.find("base64,") {
                Some(idx) if trimmed.starts_with("data:") => &trimmed[idx + "base64,".len()..],
                _ => trimmed,
            };
            let raw = base64::engine::general_purpose::STANDARD
                .decode(payload)
                .map_err(|e| format!("Base64 解码失败: {}", e))?;
            let img = image::load_from_memory(&raw).map_err(|e| format!("图片解码失败: {}", e))?;
            let rgba = img.to_rgba8();
            let (w, h) = rgba.dimensions();
            if w == 0 || h == 0 {
                return Err("空图片".to_string());
            }
            let rgba = if w.max(h) > 4096 {
                let scale = 4096.0 / w.max(h) as f64;
                let nw = ((w as f64 * scale).round() as u32).max(1);
                let nh = ((h as f64 * scale).round() as u32).max(1);
                image::imageops::thumbnail(&rgba, nw, nh)
            } else {
                rgba
            };
            let (w, h) = rgba.dimensions();

            let pixel_bytes = (w * h * 4) as usize;
            let file_size = (54 + pixel_bytes) as u32;
            let mut bmp = vec![0u8; file_size as usize];
            bmp[0] = b'B';
            bmp[1] = b'M';
            bmp[2..6].copy_from_slice(&file_size.to_le_bytes());
            bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
            bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
            bmp[18..22].copy_from_slice(&(w as i32).to_le_bytes());
            bmp[22..26].copy_from_slice(&(-(h as i32)).to_le_bytes());
            bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
            bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
            bmp[34..38].copy_from_slice(&(pixel_bytes as u32).to_le_bytes());
            for (dst, px) in bmp[54..].chunks_mut(4).zip(rgba.pixels()) {
                dst[0] = px[2]; // B
                dst[1] = px[1]; // G
                dst[2] = px[0]; // R
                dst[3] = 0xFF;
            }

            let confident_blocks =
                run_ocr_with_tiny_region_rescue(&bmp, w, h, ocr_engine.as_deref())?;
            let lines = LineClusterer::cluster_into_lines(confident_blocks, 8.0);
            let merged_blocks: Vec<TextBlock> = lines
                .into_iter()
                .filter(|line| !line.is_empty())
                .flat_map(|line| WordMerger::merge_line_segments(line, 20.0))
                .filter(|b| !b.text.trim().is_empty())
                .collect();
            let mut merged_blocks = WordMerger::merge_prose_rows(merged_blocks);
            let terminal_scene = should_merge_terminal_rows(&bmp, w, h, &merged_blocks);
            if terminal_scene {
                merged_blocks = WordMerger::merge_terminal_row_fragments(merged_blocks);
            }
            if let Some(rules) = &ocr_filter_for_blocking {
                let compiled = compile_ocr_filter_rules(rules);
                merged_blocks.retain(|b| !ocr_text_filtered_compiled(&compiled, &b.text));
            }
            Ok((bmp, w, h, merged_blocks, terminal_scene))
        },
    )
    .await
    .map_err(|e| format!("Image OCR task join failed: {}", e))??;

    if merged_blocks.is_empty() {
        return Ok(crate::models::ImageTranslateResponse {
            image_width: w,
            image_height: h,
            blocks: vec![],
        });
    }

    // 4. Translate through the shared multi-tier pipeline. 自定义词库作为术语强制表参与。
    let pipeline = crate::translator::shared_pipeline();
    let options = crate::commands::phrase_options_from_state(&state);
    let phrases: Vec<String> = merged_blocks.iter().map(|b| b.text.clone()).collect();
    let translations = pipeline
        .translate_phrases_styled_with_options(
            &phrases,
            &preset,
            llm_config.as_ref(),
            style.as_deref(),
            &glossary,
            target_lang.as_deref(),
            &options,
        )
        .await;

    // 5. Sample per-block background colours & build Inpainting erased patch PNGs (in blocking pool).
    let blocks = tauri::async_runtime::spawn_blocking(move || {
        let mut blocks = Vec::with_capacity(merged_blocks.len());
        for (i, (block, tr)) in merged_blocks.iter().zip(translations.iter()).enumerate() {
            let abs_phys = BoundingBox {
                x: block.box_rect.x,
                y: block.box_rect.y,
                width: block.box_rect.width.max(4),
                height: block.box_rect.height.max(4),
            };
            let neighbors: Vec<BoundingBox> = merged_blocks
                .iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, b)| b.box_rect)
                .collect();
            let erase_phys = if terminal_scene {
                crate::inpaint::extend_terminal_tail_bbox(&bmp, w, h, abs_phys, &neighbors)
            } else {
                abs_phys
            };

            let (patch_png, patch_rect) =
                match crate::inpaint::build_erased_patch_png_with_rect(&bmp, w, h, erase_phys, &neighbors) {
                    Some((b64, x0, y0, pw, ph)) => (
                        Some(b64),
                        (x0 as f64, y0 as f64, pw as f64, ph as f64),
                    ),
                    None => (None, (0.0, 0.0, 0.0, 0.0)),
                };

            let bg_rgb = ColorSampler::sample_from_full_bmp(&bmp, w, h, abs_phys, 4);
            let ink_rgb = crate::inpaint::sample_text_color(&bmp, w, h, abs_phys);
            let fg_css = format!("rgb({},{},{})", ink_rgb[0], ink_rgb[1], ink_rgb[2]);

            blocks.push(crate::models::ImageTranslateBlock {
                original: block.text.clone(),
                translated: tr.translated.clone(),
                source_tier: tr.source_tier.clone(),
                confidence: block.confidence,
                x: block.box_rect.x,
                y: block.box_rect.y,
                width: block.box_rect.width.max(4),
                height: block.box_rect.height.max(4),
                bg_css: format!("rgb({},{},{})", bg_rgb[0], bg_rgb[1], bg_rgb[2]),
                fg_css,
                patch_png,
                patch_x: patch_rect.0,
                patch_y: patch_rect.1,
                patch_w: patch_rect.2,
                patch_h: patch_rect.3,
            });
        }
        blocks
    })
    .await
    .map_err(|e| format!("Image inpaint task join failed: {}", e))?;

    Ok(crate::models::ImageTranslateResponse {
        image_width: w,
        image_height: h,
        blocks,
    })
}

use std::sync::atomic::{AtomicBool, Ordering};
static WAS_MAIN_WINDOW_VISIBLE: AtomicBool = AtomicBool::new(false);
static IS_OVERLAY_ACTIVE: AtomicBool = AtomicBool::new(false);

pub fn is_overlay_active() -> bool {
    IS_OVERLAY_ACTIVE.load(Ordering::SeqCst)
}

pub fn set_was_main_window_visible(vis: bool) {
    WAS_MAIN_WINDOW_VISIBLE.store(vis, Ordering::SeqCst);
}

/// Full pre-capture window state. Never infer validity from primary-screen
/// dimensions: maximized, snapped and secondary-monitor windows are valid too.
static SAVED_MAIN_GEOMETRY: std::sync::Mutex<Option<crate::window_state::MainWindowState>> =
    std::sync::Mutex::new(None);
// begin/show/close are separate async IPC calls. Serialize their native window
// transitions so a hotkey or double click cannot capture intermediate geometry.
static OVERLAY_TRANSITION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn clear_saved_main_geometry() {
    if let Ok(mut slot) = SAVED_MAIN_GEOMETRY.lock() {
        *slot = None;
    }
}

/// Backend-driven capture: Rust hides main window, captures clean desktop to memory, then enables transparent overlay
#[tauri::command]
pub async fn cmd_begin_capture(
    window: tauri::WebviewWindow,
    keep_watch_desktop: Option<bool>,
) -> Result<crate::capture::ScreenCapturePayload, String> {
    let _transition = OVERLAY_TRANSITION.lock().await;
    let is_overlay = IS_OVERLAY_ACTIVE.load(Ordering::SeqCst);
    let expected_desktop = if keep_watch_desktop == Some(true) {
        if !is_overlay {
            return Err(crate::capture::DESKTOP_LAYOUT_CHANGED.into());
        }
        let (desktop, _, _) = crate::capture::latest_capture_info()
            .ok_or(crate::capture::DESKTOP_LAYOUT_CHANGED)?;
        Some(desktop)
    } else {
        None
    };
    if !is_overlay {
        let snapshot = crate::window_state::MainWindowState::capture(&window)?;
        let was_vis = window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
        WAS_MAIN_WINDOW_VISIBLE.store(was_vis, Ordering::SeqCst);
        *SAVED_MAIN_GEOMETRY.lock().map_err(|e| e.to_string())? = Some(snapshot);
        // Mark the session before the first await, rather than only when show
        // arrives. A repeated capture must retain the original visible state.
        IS_OVERLAY_ACTIVE.store(true, Ordering::SeqCst);
    }

    // 0. 隐藏前预采样一次（全局热键触发时本窗口原本未聚焦，可提前命中前台软件）；
    // 若用户点击主窗口按钮触发截图，隐藏前前台是本应用自身，需在隐藏后再次读取底层窗口。
    let pre_hide_detected = crate::app_detect::detect_foreground_app();

    // 1. Check live visibility BEFORE hiding so re-captures from an active
    // overlay still wait long enough for DWM to finish hiding the overlay.
    let currently_visible = window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
    let _ = window.hide();

    // 2. 若窗口在截屏前本就处于隐藏或最小化状态，无需盲等 120ms 窗口淡出，时延直接压至 <15ms
    if currently_visible {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    } else {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    // Sample after our window is hidden so a click on the app's Capture button
    // resolves to the window underneath it. When capture was hotkey-triggered,
    // the foreign foreground window remains unchanged. Never inspect our own
    // UI tree; image OCR stays the fallback for either case.
    #[cfg(target_os = "windows")]
    let target_hwnd_val: isize = {
        use windows::Win32::System::Threading::GetCurrentProcessId;
        use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
        let hwnd = unsafe { GetForegroundWindow() };
        let mut target_pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut target_pid)); }
        let own_pid = unsafe { GetCurrentProcessId() };
        if !hwnd.0.is_null() && target_pid != 0 && target_pid != own_pid {
            hwnd.0 as isize
        } else {
            0
        }
    };
    #[cfg(not(target_os = "windows"))]
    let target_hwnd_val: isize = 0;
    let detected_app = (target_hwnd_val != 0)
        .then(|| crate::app_detect::detect_window_app(target_hwnd_val))
        .flatten()
        .or(pre_hide_detected);

    #[cfg(target_os = "windows")]
    {
        #[link(name = "dwmapi")]
        extern "system" {
            fn DwmFlush() -> i32;
        }
        unsafe {
            let _ = DwmFlush();
        }
    }

    // 3. Win32 GDI captures 100% clean desktop pixels directly into Rust static memory (~15ms)
    let mut payload = match crate::capture::capture_desktop_payload(target_hwnd_val, expected_desktop) {
        Ok(payload) => payload,
        Err(error) => {
            // A failed screenshot must not leave the user's main window hidden.
            let _ = close_overlay_inner(&window, None).await;
            return Err(error);
        }
    };

    // Zero base64 transfer to React — return payload with scale_factor only!
    payload.data_url = String::new();
    payload.detected_app = detected_app;
    Ok(payload)
}

/// Expand the main window to a full-screen transparent selection overlay.
/// On Windows, uses the virtual screen dimensions to cover all monitors including taskbar.
#[tauri::command]
pub async fn cmd_show_overlay(window: tauri::WebviewWindow) -> Result<(), String> {
    let _transition = OVERLAY_TRANSITION.lock().await;
    if !IS_OVERLAY_ACTIVE.load(Ordering::SeqCst) {
        return Err("截图已结束，请重新开始截图".into());
    }
    crate::webview_power::resume_window(&window);
    let _ = window.unminimize();
    let _ = window.set_fullscreen(false);
    let _ = window.unmaximize();

    #[cfg(target_os = "windows")]
    {
        let (desktop, _, _) = crate::capture::latest_capture_info()
            .ok_or("No desktop capture available in memory")?;
        if crate::capture::current_desktop_bounds() != Some(desktop) {
            let _ = close_overlay_inner(&window, None).await;
            return Err(crate::capture::DESKTOP_LAYOUT_CHANGED.into());
        }
        let PhysicalRect { x: vx, y: vy, width: vw, height: vh } = desktop;

        crate::set_windows_dwm_blur(&window, false, true);
        let _ = window.set_always_on_top(true);
        let _ = window.set_resizable(false);
        let _ = window.set_position(tauri::PhysicalPosition::new(vx, vy));
        let _ = window.set_size(tauri::PhysicalSize::new(vw, vh));
        let _ = window.show();
        // 跨屏移动跨越不同 DPI 显示器时，Windows 会触发 WM_DPICHANGED 并改写窗口尺寸；
        // show() 之后再用物理 SetWindowPos 校准一次，确保全虚拟桌面像素范围精确铺满。
        if let Ok(hwnd) = window.hwnd() {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{
                SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW,
            };
            unsafe {
                let _ = SetWindowPos(
                    HWND(hwnd.0 as _),
                    HWND_TOPMOST,
                    vx,
                    vy,
                    vw as i32,
                    vh as i32,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
        }
        // Showing/resizing a window can recreate its DWM backdrop. Clear it
        // again after the full-screen overlay is visible so the desktop around
        // an in-place translation stays sharp instead of turning acrylic-blurry.
        crate::set_windows_dwm_blur(&window, false, true);
        let _ = window.set_focus();
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = window.set_always_on_top(true);
        let _ = window.maximize();
        let _ = window.show();
        let _ = window.set_focus();
    }

    Ok(())
}

/// Restore window to normal main-window state (called on overlay close)
#[tauri::command]
pub async fn cmd_close_overlay(
    window: tauri::WebviewWindow,
    restore_main: Option<bool>,
) -> Result<(), String> {
    let _transition = OVERLAY_TRANSITION.lock().await;
    close_overlay_inner(&window, restore_main).await
}

// Keep the original placement for a transient failure. Repeated errors must
// still release the overlay so the tray can bring the main window back.
async fn restore_with_fallback<F: std::future::Future<Output = Result<(), String>>>(
    mut restore: impl FnMut() -> F,
    fallback: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if let Err(error) = restore().await {
        eprintln!("[Capture] Retrying main window restore: {error}");
        if let Err(error) = restore().await {
            eprintln!("[Capture] Falling back to saved main window geometry: {error}");
            return fallback();
        }
    }
    Ok(())
}

async fn close_overlay_inner(
    window: &tauri::WebviewWindow,
    restore_main: Option<bool>,
) -> Result<(), String> {
    use tauri::Manager;
    // A repeated close (Esc plus unmount cleanup, for example) must never resize
    // the main window or fall back to a different default geometry.
    if !IS_OVERLAY_ACTIVE.load(Ordering::SeqCst) {
        return Ok(());
    }
    let snapshot = SAVED_MAIN_GEOMETRY.lock().map_err(|e| e.to_string())?.clone();
    let should_restore =
        restore_main.unwrap_or_else(|| WAS_MAIN_WINDOW_VISIBLE.load(Ordering::SeqCst));
    let (glass_on, is_dark) = match window.app_handle().try_state::<AppState>() {
        Some(st) => match st.settings.lock() {
            Ok(lock) => (glass_enabled_for_settings(&lock), is_dark_for_settings(&lock)),
            Err(_) => (true, true),
        },
        None => (true, true),
    };
    let result = if let Some(snapshot) = snapshot {
        restore_with_fallback(
            || snapshot.restore(window, should_restore),
            || snapshot.recover(window, should_restore),
        ).await
    } else {
        Ok(())
    };
    #[cfg(target_os = "windows")]
    crate::set_windows_dwm_blur(window, glass_on, is_dark);
    IS_OVERLAY_ACTIVE.store(false, Ordering::SeqCst);
    WAS_MAIN_WINDOW_VISIBLE.store(should_restore, Ordering::SeqCst);
    clear_saved_main_geometry();
    // 立即释放 32bpp 整屏截屏缓存，避免 30~66MB 位图长期滞留内存
    crate::capture::clear_latest_capture();
    if should_restore {
        crate::webview_power::resume_window(window);
    } else {
        crate::webview_power::schedule_window_suspend(window, 800);
    }
    result
}

/// 重置主窗口到默认 960×720 居中尺寸，并清理内存中缓存的窗口几何信息
#[tauri::command]
pub async fn cmd_reset_window_size(window: tauri::WebviewWindow) -> Result<(), String> {
    use tauri::LogicalSize;
    let _transition = OVERLAY_TRANSITION.lock().await;
    if is_overlay_active() {
        return Err("请先退出截图，再重置主窗口大小".into());
    }
    window.set_fullscreen(false).map_err(|e| e.to_string())?;
    window.unmaximize().map_err(|e| e.to_string())?;
    window.unminimize().map_err(|e| e.to_string())?;
    let _ = window.set_size(LogicalSize::new(960.0_f64, 720.0_f64));
    let _ = window.center();
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    clear_saved_main_geometry();
    crate::window_state::clear_main_window_geometry(window.app_handle());
    Ok(())
}

/// Region-watch tick: quietly refresh the live screen region into the stored
/// desktop BMP (overlay stays visible — no hide/show flicker) and re-run the
/// stage-1 OCR layout. The frontend diffs the recognised text and skips the
/// re-translation when nothing changed. Errors on unsupported platforms so the
/// frontend can fall back to the legacy begin/show refresh path.
#[tauri::command]
pub async fn cmd_watch_tick(
    state: State<'_, AppState>,
    window: tauri::WebviewWindow,
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
    app_preset: Option<String>,
) -> Result<OverlayResult, String> {
    #[cfg(target_os = "windows")]
    {
        let (desktop, stored_scale, generation) = crate::capture::latest_capture_info()
            .ok_or("No desktop capture available in memory")?;
        let coordinates = CaptureCoordinates::new(desktop, stored_scale, scale_factor, overlay_width, overlay_height);
        let phys = coordinates.selection_to_physical(selection);
        if phys.width == 0 || phys.height == 0 {
            return Ok(OverlayResult {
                blocks: vec![],
                selection_x: selection.x as f64,
                selection_y: selection.y as f64,
                selection_w: selection.width as f64,
                selection_h: selection.height as f64,
            });
        }
        let hwnd_raw = window.hwnd().map_err(|e| format!("hwnd: {}", e))?;
        // HWND 内含裸指针非 Send：先转成 isize 再移入 blocking 闭包
        let hwnd_isize = hwnd_raw.0 as isize;

        let (ocr_engine, ocr_filter) = state
        .settings
        .lock()
        .ok().map(|s| (s.ocr_engine.clone(), ocr_filter_from_settings(&s)))
        .unwrap_or((None, None));
        let app_preset = app_preset.filter(|preset| {
            matches!(
                preset.as_str(),
                "blender" | "maya" | "unity" | "substance" | "unreal" | "houdini"
            )
        });
        // 安静刷新(GDI BitBlt) + 区域像素比较 + 必要时的 OCR 都是同步工作 → blocking 线程池。
        // 画面像素、选区与 OCR 配置全相同则返回缓存布局，跳过模型推理。
        let blocks = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<OverlayBlock>, String> {
            let (capture, crop) = {
                let _transition = OVERLAY_TRANSITION.blocking_lock();
                if !IS_OVERLAY_ACTIVE.load(Ordering::SeqCst) {
                    return Err("截图已结束，请重新开始截图".into());
                }
                crate::capture::refresh_capture_region_quietly(hwnd_isize, phys, generation)?
            };
            let key = WatchOcrCacheKey {
                capture_generation: generation,
                selection,
                rect: phys,
                scale_x: coordinates.scale_x.to_bits(),
                scale_y: coordinates.scale_y.to_bits(),
                image_hash: md5::compute(&crop).0,
                ocr_engine: ocr_engine.clone(),
                ocr_model_version: crate::onnx_ocr::get_active_version(),
                ocr_filter: ocr_filter.clone(),
                app_preset: app_preset.clone(),
                target_hwnd: capture.target_hwnd,
            };
            if let Some(blocks) = get_watch_cached_blocks(&key) {
                return Ok(blocks);
            }
            let blocks = region_ocr_layout(
                capture,
                selection,
                scale_factor,
                overlay_width,
                overlay_height,
                ocr_engine,
                ocr_filter,
                app_preset,
            )?;
            store_watch_cached_blocks(key, &blocks);
            Ok(blocks)
        })
        .await
        .map_err(|e| format!("watch tick join failed: {}", e))??;
        Ok(OverlayResult {
            blocks,
            selection_x: selection.x as f64,
            selection_y: selection.y as f64,
            selection_w: selection.width as f64,
            selection_h: selection.height as f64,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, selection, scale_factor, overlay_width, overlay_height, app_preset);
        Err("Quiet watch capture is Windows-only".to_string())
    }
}

/// OCR a selection — takes LOGICAL CSS pixel coords + scaleFactor, converts to physical BMP coords
#[tauri::command]
pub async fn cmd_capture_and_ocr(
    selection: PhysicalRect,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<OcrResult, String> {
    if selection.width == 0 || selection.height == 0 {
        return Ok(OcrResult { blocks: vec![] });
    }

    let frame = crate::capture::get_latest_capture().ok_or("No desktop capture available in memory")?;
    let desktop = frame.desktop;
    let coordinates = CaptureCoordinates::new(desktop, frame.scale_factor, scale_factor, overlay_width, overlay_height);
    let phys = coordinates.selection_to_physical(selection);

    // Crop + OCR + line reconstruction are synchronous CPU work.
    tauri::async_runtime::spawn_blocking(move || -> Result<OcrResult, String> {
        let cropped = crate::ocr::crop_bmp(&frame.bmp, desktop.width, desktop.height, phys)
            .ok_or("Selection out of desktop bounds")?;
        let ocr_res = crate::ocr::execute_native_ocr(&cropped)?;
        let confident_blocks = ocr_res.blocks.into_iter().filter(usable_ocr_block);
        let lines = LineClusterer::cluster_into_lines(confident_blocks.collect(), 8.0);
        let merged_blocks: Vec<TextBlock> = lines
            .into_iter()
            .filter(|line| !line.is_empty())
            .flat_map(|line| WordMerger::merge_line_segments(line, 20.0))
            .filter(|b| !b.text.trim().is_empty())
            .collect();
        Ok(OcrResult {
            blocks: WordMerger::merge_prose_rows(merged_blocks),
        })
    })
    .await
    .map_err(|e| format!("OCR task join failed: {}", e))?
}

/// Logical snapped rect returned by `cmd_snap_region` (overlay CSS pixels).
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// One recognised text line under the cursor, returned by `cmd_hover_lookup`
/// (frozen-screen hover word lookup). Positions are overlay-logical px.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 在给定桌面 BMP(带 54 字节头)中定位光标 (px, py 为该 BMP 坐标系的物理像素)
/// 正下方的文字行:邻域裁剪 → OCR → 行聚类合并 → 严格命中判定。
/// `cmd_hover_lookup`(overlay 冻结帧)与 lookup_monitor(实时区域截屏)共用。
/// 返回 (文本, x, y, w, h) —— 该 BMP 坐标系下的物理矩形。
pub fn ocr_line_at(
    bmp_data: &[u8],
    bmp_w: u32,
    bmp_h: u32,
    px: i32,
    py: i32,
) -> Option<(String, i32, i32, i32, i32)> {
    ocr_line_at_with_options(bmp_data, bmp_w, bmp_h, px, py, None, None)
}

pub fn ocr_line_at_with_options(
    bmp_data: &[u8],
    bmp_w: u32,
    bmp_h: u32,
    px: i32,
    py: i32,
    ocr_engine: Option<&str>,
    ocr_filter: Option<&[String]>,
) -> Option<(String, i32, i32, i32, i32)> {
    // Neighborhood around the cursor (physical px, clamped)
    let half_w = 300i32;
    let half_h = 150i32;
    let crop_x = (px - half_w).max(0);
    let crop_y = (py - half_h).max(0);
    let crop_w = ((px + half_w).min(bmp_w as i32) - crop_x).max(1);
    let crop_h = ((py + half_h).min(bmp_h as i32) - crop_y).max(1);
    let crop_rect = PhysicalRect {
        x: crop_x,
        y: crop_y,
        width: crop_w as u32,
        height: crop_h as u32,
    };
    let crop_bmp = crate::ocr::crop_bmp(bmp_data, bmp_w, bmp_h, crop_rect)?;

    let ocr_result = crate::ocr::execute_native_ocr_with_engine(&crop_bmp, ocr_engine)
        .unwrap_or(OcrResult { blocks: vec![] });
    let usable = retain_usable_ocr_with_context(ocr_result.blocks);
    if usable.is_empty() {
        return None;
    }

    let lines = LineClusterer::cluster_into_lines(usable, 8.0);
    let blocks: Vec<TextBlock> = lines
        .into_iter()
        .filter(|l| !l.is_empty())
        .flat_map(|l| WordMerger::merge_line_segments(l, 20.0))
        .filter(|b| !b.text.trim().is_empty())
        .collect();
    let mut blocks = WordMerger::merge_prose_rows(blocks);
    if let Some(rules) = ocr_filter {
        let compiled = compile_ocr_filter_rules(rules);
        blocks.retain(|b| !ocr_text_filtered_compiled(&compiled, &b.text));
    }
    if blocks.is_empty() {
        return None;
    }

    // Absolute physical coords (within the provided BMP)
    for b in blocks.iter_mut() {
        b.box_rect.x += crop_x;
        b.box_rect.y += crop_y;
    }

    // The line strictly under the cursor (with a small tolerance) — hovering
    // off text yields None instead of snapping to a random neighbour.
    let tol = 10i32;
    let mut hit: Option<&TextBlock> = None;
    for b in blocks.iter() {
        let inside = px >= b.box_rect.x - tol
            && px <= b.box_rect.x + b.box_rect.width as i32 + tol
            && py >= b.box_rect.y - tol
            && py <= b.box_rect.y + b.box_rect.height as i32 + tol;
        if inside {
            hit = Some(b);
            break;
        }
    }
    let target = hit?;
    Some((
        target.text.trim().to_string(),
        target.box_rect.x,
        target.box_rect.y,
        target.box_rect.width as i32,
        target.box_rect.height as i32,
    ))
}

/// Overlay 冻结帧上的悬停取词:找光标下的文字行并返回逻辑坐标矩形。
#[tauri::command]
pub async fn cmd_hover_lookup(
    state: State<'_, AppState>,
    x: f64,
    y: f64,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<Option<HoverLine>, String> {
    let frame = match crate::capture::get_latest_capture() {
        Some(c) => c,
        None => return Ok(None),
    };
    let desktop = frame.desktop;
    let coordinates = CaptureCoordinates::new(desktop, frame.scale_factor, scale_factor, overlay_width, overlay_height);
    let Some((px, py)) = coordinates.point_to_physical(x, y) else { return Ok(None) };

    let (ocr_engine, ocr_filter) = state
        .settings
        .lock()
        .ok()
        .map(|s| (s.ocr_engine.clone(), ocr_filter_from_settings(&s)))
        .unwrap_or((None, None));

    let hit = tauri::async_runtime::spawn_blocking(move || {
        ocr_line_at_with_options(
            &frame.bmp,
            desktop.width,
            desktop.height,
            px,
            py,
            ocr_engine.as_deref(),
            ocr_filter.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Hover OCR task join failed: {}", e))?;

    let Some((text, rx, ry, rw, rh)) = hit else {
        return Ok(None);
    };

    let rect = coordinates.padded_rect_to_logical(PhysicalRect {
        x: rx, y: ry, width: rw as u32, height: rh as u32,
    }, 4);
    Ok(Some(HoverLine {
        text,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
    }))
}

/// Smart snap for double-click capture: OCR a neighborhood around the click,
/// find the text line under the cursor, expand to its whole paragraph, and
/// return the tight logical rect — so users never drag precise boxes.
#[tauri::command]
pub async fn cmd_snap_region(
    state: State<'_, AppState>,
    x: f64,
    y: f64,
    scale_factor: Option<f64>,
    overlay_width: Option<f64>,
    overlay_height: Option<f64>,
) -> Result<Option<SnapRect>, String> {
    let frame = match crate::capture::get_latest_capture() {
        Some(c) => c,
        None => return Ok(None),
    };
    let desktop = frame.desktop;
    let (bmp_w, bmp_h) = (desktop.width, desktop.height);
    let coordinates = CaptureCoordinates::new(desktop, frame.scale_factor, scale_factor, overlay_width, overlay_height);
    let Some((click_px, click_py)) = coordinates.point_to_physical(x, y) else { return Ok(None) };

    let (ocr_engine, ocr_filter) = state
        .settings
        .lock()
        .ok()
        .map(|s| (s.ocr_engine.clone(), ocr_filter_from_settings(&s)))
        .unwrap_or((None, None));

    // Generous neighborhood around the click (physical px, clamped to the BMP)
    let half_w = 560i32;
    let half_h = 340i32;
    let crop_x = (click_px - half_w).max(0);
    let crop_y = (click_py - half_h).max(0);
    let crop_right = (click_px + half_w).min(bmp_w as i32);
    let crop_bottom = (click_py + half_h).min(bmp_h as i32);
    let crop_w = (crop_right - crop_x).max(1);
    let crop_h = (crop_bottom - crop_y).max(1);

    let crop_rect = PhysicalRect {
        x: crop_x,
        y: crop_y,
        width: crop_w as u32,
        height: crop_h as u32,
    };
    let crop_bmp = match crate::ocr::crop_bmp(&frame.bmp, bmp_w, bmp_h, crop_rect) {
        Some(b) => b,
        None => return Ok(None),
    };

    let blocks = tauri::async_runtime::spawn_blocking(move || -> Vec<TextBlock> {
        let ocr_result = crate::ocr::execute_native_ocr_with_engine(&crop_bmp, ocr_engine.as_deref())
            .unwrap_or(OcrResult { blocks: vec![] });
        let usable = retain_usable_ocr_with_context(ocr_result.blocks);
        if usable.is_empty() {
            return vec![];
        }

        let lines = LineClusterer::cluster_into_lines(usable, 8.0);
        let blocks: Vec<TextBlock> = lines
            .into_iter()
            .filter(|l| !l.is_empty())
            .flat_map(|l| WordMerger::merge_line_segments(l, 20.0))
            .filter(|b| !b.text.trim().is_empty())
            .collect();
        let mut blocks = WordMerger::merge_prose_rows(blocks);
        if let Some(rules) = ocr_filter {
            let compiled = compile_ocr_filter_rules(&rules);
            blocks.retain(|b| !ocr_text_filtered_compiled(&compiled, &b.text));
        }
        blocks
    })
    .await
    .map_err(|e| format!("Snap OCR task join failed: {}", e))?;

    if blocks.is_empty() {
        return Ok(None);
    }

    let mut blocks = blocks;

    // Blocks are positioned relative to the crop; make them absolute physical.
    for b in blocks.iter_mut() {
        b.box_rect.x += crop_x;
        b.box_rect.y += crop_y;
    }

    // Find the line under the cursor (with tolerance), else the nearest one.
    let tol = 12i32;
    let mut target_idx: Option<usize> = None;
    let mut best_dist = i64::MAX;
    for (i, b) in blocks.iter().enumerate() {
        let bx = b.box_rect.x;
        let by = b.box_rect.y;
        let bw = b.box_rect.width as i32;
        let bh = b.box_rect.height as i32;
        let inside = click_px >= bx - tol
            && click_px <= bx + bw + tol
            && click_py >= by - tol
            && click_py <= by + bh + tol;
        let cx = bx + bw / 2;
        let cy = by + bh / 2;
        let dist = ((cx - click_px) as i64).pow(2) + ((cy - click_py) as i64).pow(2);
        if inside {
            target_idx = Some(i);
            break;
        }
        if dist < best_dist {
            best_dist = dist;
            target_idx = Some(i);
        }
    }
    let target = match target_idx.map(|i| &blocks[i]) {
        Some(t) => t.clone(),
        None => return Ok(None),
    };

    // Paragraph expansion: absorb vertically adjacent lines whose x-range
    // overlaps the target ≥ 25% and whose gaps stay under 1.8 × line height.
    let line_h = target.box_rect.height.max(4) as f64;
    let union = |a: (i32, i32, i32, i32), b: (i32, i32, i32, i32)| -> (i32, i32, i32, i32) {
        let x1 = a.0.min(b.0);
        let y1 = a.1.min(b.1);
        let x2 = (a.0 + a.2).max(b.0 + b.2);
        let y2 = (a.1 + a.3).max(b.1 + b.3);
        (x1, y1, x2 - x1, y2 - y1)
    };
    let overlap_frac = |a: &TextBlock, bx: i32, bw: i32| -> f64 {
        let a_x2 = a.box_rect.x + a.box_rect.width as i32;
        let b_x2 = bx + bw;
        let inter = (a_x2.min(b_x2)) - (a.box_rect.x.max(bx));
        if inter <= 0 {
            0.0
        } else {
            inter as f64 / a.box_rect.width.max(1) as f64
        }
    };

    let mut rect = (
        target.box_rect.x,
        target.box_rect.y,
        target.box_rect.width as i32,
        target.box_rect.height as i32,
    );
    let mut changed = true;
    while changed {
        changed = false;
        for b in blocks.iter() {
            let b_rect = (
                b.box_rect.x,
                b.box_rect.y,
                b.box_rect.width as i32,
                b.box_rect.height as i32,
            );
            if b_rect == rect {
                continue;
            }
            // vertically adjacent to the current union?
            let gap_top = rect.1 - (b_rect.1 + b_rect.3);
            let gap_bottom = b_rect.1 - (rect.1 + rect.3);
            let adjacent = (gap_top >= -4 && gap_top <= (1.8 * line_h) as i32)
                || (gap_bottom >= -4 && gap_bottom <= (1.8 * line_h) as i32);
            // horizontally compatible with the target line
            let x_ok = overlap_frac(&target, b_rect.0, b_rect.2) >= 0.25
                || overlap_frac(b, target.box_rect.x, target.box_rect.width as i32) >= 0.25;
            if adjacent && x_ok {
                let next = union(rect, b_rect);
                if next != rect {
                    rect = next;
                    changed = true;
                }
            }
        }
    }

    // Small padding so the box reads comfortably, then map back to logical px.
    let snapped = coordinates.padded_rect_to_logical(PhysicalRect {
        x: rect.0, y: rect.1, width: rect.2 as u32, height: rect.3 as u32,
    }, 6);
    if snapped.width < 8.0 || snapped.height < 8.0 {
        return Ok(None);
    }
    Ok(Some(SnapRect { x: snapped.x, y: snapped.y, width: snapped.width, height: snapped.height }))
}

/// Pure non-async core path for `cmd_sample_colors`. Exposed so integration tests can
/// verify the sampler wiring without needing a real Tauri runtime.
pub fn cmd_sample_colors_core_logic(
    image_crop: &[u8],
    boxes: Vec<BoundingBox>,
) -> Result<Vec<ColorSample>, String> {
    let bmp_dims = if image_crop.len() >= 54 && &image_crop[0..2] == b"BM" {
        let w = i32::from_le_bytes([image_crop[18], image_crop[19], image_crop[20], image_crop[21]]).unsigned_abs();
        let h = i32::from_le_bytes([image_crop[22], image_crop[23], image_crop[24], image_crop[25]]).unsigned_abs();
        if w > 0 && h > 0 && image_crop.len() >= 54 + (w as usize * h as usize * 4) {
            Some((w, h))
        } else {
            None
        }
    } else {
        None
    };

    Ok(boxes
        .into_iter()
        .map(|b| {
            let bg_rgb = if let Some((full_w, full_h)) = bmp_dims {
                ColorSampler::sample_from_full_bmp(image_crop, full_w, full_h, b, 4)
            } else if !image_crop.is_empty() {
                ColorSampler::sample_outer_ring_median(
                    image_crop,
                    b.width.max(1),
                    b.height.max(1),
                    4,
                )
            } else {
                [42, 42, 42]
            };
            let brightness =
                ColorSampler::calc_perceived_brightness(bg_rgb[0], bg_rgb[1], bg_rgb[2]);
            let text_color = ColorSampler::decide_text_color(brightness);
            ColorSample {
                box_rect: b,
                background_rgb: bg_rgb,
                text_color,
            }
        })
        .collect())
}

#[tauri::command]
pub async fn cmd_sample_colors(
    image_crop: Vec<u8>,
    boxes: Vec<BoundingBox>,
) -> Result<Vec<ColorSample>, String> {
    cmd_sample_colors_core_logic(&image_crop, boxes)
}

#[cfg(test)]
mod native_ocr_merge_tests {
    use super::*;

    fn block(text: &str, x: i32, y: i32, width: u32, height: u32) -> TextBlock {
        TextBlock {
            text: text.into(), confidence: 0.96,
            box_rect: BoundingBox { x, y, width, height },
        }
    }

    #[test]
    fn large_accessible_container_cannot_erase_two_visible_ocr_rows() {
        let ocr = vec![
            block("File Edit View", 10, 12, 120, 18),
            block("Save your work", 10, 42, 145, 18),
        ];
        let native = block("Main panel", 8, 8, 170, 60);
        let merged = merge_native_text_blocks(ocr, vec![native]);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].text, "File Edit View");
        assert_eq!(merged[1].text, "Save your work");
    }

    #[test]
    fn same_line_accessible_text_corrects_ocr_without_duplicating_it() {
        let ocr = vec![block("Yot’ll stay signed in", 20, 30, 205, 25)];
        let native = block("You’ll stay signed in", 19, 30, 208, 25);
        let merged = merge_native_text_blocks(ocr, vec![native]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].text, "You’ll stay signed in");
    }

    #[test]
    fn same_line_exact_fragments_can_be_replaced_by_one_native_line() {
        let ocr = vec![
            block("cargo run", 10, 30, 80, 20),
            block("--release", 95, 30, 90, 20),
        ];
        let native = block("cargo run --release", 9, 29, 180, 22);
        let merged = merge_native_text_blocks(ocr, vec![native]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].text, "cargo run --release");
    }
}

#[cfg(test)]
mod mapping_tests {
    use super::CaptureCoordinates;
    use crate::models::PhysicalRect;

    fn rect(x: i32, y: i32, w: u32, h: u32) -> PhysicalRect {
        PhysicalRect { x, y, width: w, height: h }
    }

    #[test]
    fn identity_mapping_at_scale_one() {
        // BMP 1920×1080, overlay viewport 1920×1080 → 1:1
        let coords = CaptureCoordinates::new(rect(0, 0, 1920, 1080), 1.0, Some(1.0), Some(1920.0), Some(1080.0));
        let out = coords.selection_to_physical(rect(100, 50, 300, 100));
        assert_eq!(out, rect(100, 50, 300, 100));
    }

    #[test]
    fn viewport_geometry_wins_over_dpi_hint() {
        // Mixed-DPI: BMP is 2× the overlay viewport → geometry ratio 2.0 must
        // be used even though the (wrong) scale hint says 1.0
        let coords = CaptureCoordinates::new(rect(-1920, -1080, 3840, 2160), 1.5, Some(1.0), Some(1920.0), Some(1080.0));
        let out = coords.selection_to_physical(rect(100, 50, 300, 100));
        assert_eq!(out.x, 200);
        assert_eq!(out.y, 100);
        assert_eq!(out.width, 600);
        assert_eq!(out.height, 200);
    }

    #[test]
    fn falls_back_to_scale_hint_without_viewport() {
        let coords = CaptureCoordinates::new(rect(0, 0, 3840, 2160), 1.5, Some(2.0), None, None);
        let out = coords.selection_to_physical(rect(100, 100, 100, 100));
        assert_eq!(out, rect(200, 200, 200, 200));
    }

    #[test]
    fn clips_selection_on_all_edges_before_cropping() {
        let coords = CaptureCoordinates::new(rect(0, 0, 1920, 1080), 1.0, None, None, None);
        let out = coords.selection_to_physical(rect(1900, 1000, 300, 200));
        assert_eq!(out, rect(1900, 1000, 20, 80));
        assert_eq!(coords.selection_to_physical(rect(-20, -15, 50, 25)), rect(0, 0, 30, 10));
        assert_eq!(coords.selection_to_physical(rect(-50, 1080, 10, 20)), rect(0, 1080, 0, 0));
        let bmp = vec![0u8; (1920 * 1080 * 4 + 54) as usize];
        let cropped = crate::ocr::crop_bmp(&bmp, 1920, 1080, out).unwrap();
        let w = i32::from_le_bytes([cropped[18], cropped[19], cropped[20], cropped[21]]);
        let h = i32::from_le_bytes([cropped[22], cropped[23], cropped[24], cropped[25]]);
        assert_eq!(w, 20); // 1920 - 1900
        assert_eq!(h, -80); // top-down DIB: negative height, |h| = 1080 - 1000
    }

    #[test]
    fn adjacent_fractional_dpi_selections_share_each_pixel_edge() {
        let coords = CaptureCoordinates::new(rect(-2560, -120, 2000, 1500), 1.0, None, Some(1600.0), Some(1000.0));
        let upper_left = coords.selection_to_physical(rect(1, 1, 1, 3));
        let upper_right = coords.selection_to_physical(rect(2, 1, 3, 3));
        let lower_left = coords.selection_to_physical(rect(1, 4, 1, 2));
        assert_eq!(upper_left, rect(1, 2, 2, 4));
        assert_eq!(upper_left.x + upper_left.width as i32, upper_right.x);
        assert_eq!(upper_left.y + upper_left.height as i32, lower_left.y);
        assert_eq!(coords.selection_to_physical(rect(0, 0, 1600, 1000)), rect(0, 0, 2000, 1500));
    }

    #[test]
    fn hover_and_snap_points_use_the_last_pixel_inside_each_axis() {
        let coords = CaptureCoordinates::new(rect(-1920, 0, 2000, 1500), 1.0, None, Some(1600.0), Some(1000.0));
        assert_eq!(coords.point_to_physical(1599.9, 999.9), Some((1999, 1499)));
        assert_eq!(coords.point_to_physical(1600.0, 999.9), None);
        assert_eq!(coords.point_to_physical(-0.1, 0.0), None);
        assert_eq!(coords.point_to_physical(f64::NAN, 0.0), None);
    }

    #[test]
    fn patch_rects_and_padded_lookup_bounds_preserve_fractional_css_edges() {
        let coords = CaptureCoordinates::new(rect(-1920, 0, 2000, 1500), 1.0, None, Some(1600.0), Some(1000.0));
        let patch = coords.rect_to_logical(rect(2, 3, 6, 12));
        assert!((patch.x - 1.6).abs() < 1e-9);
        assert!((patch.x + patch.width - 6.4).abs() < 1e-9);
        assert_eq!((patch.y, patch.height), (2.0, 8.0));

        let lookup = coords.padded_rect_to_logical(rect(1995, 0, 5, 9), 4);
        assert!(lookup.x < 1600.0);
        assert!((lookup.x + lookup.width - 1600.0).abs() < 1e-9);
        assert_eq!(lookup.y, 0.0);
        assert!((lookup.height - 13.0 / 1.5).abs() < 1e-9);
    }

    #[test]
    fn invalid_geometry_uses_the_captured_dpi_before_identity() {
        let desktop = rect(0, 0, 1920, 1080);
        let coords = CaptureCoordinates::new(desktop, 1.25, Some(0.0), Some(f64::INFINITY), Some(f64::NAN));
        assert_eq!(coords.selection_to_physical(rect(8, 8, 8, 8)), rect(10, 10, 10, 10));
        let coords = CaptureCoordinates::new(desktop, f64::INFINITY, Some(-1.0), None, None);
        assert_eq!(coords.selection_to_physical(rect(8, 8, 8, 8)), rect(8, 8, 8, 8));
    }

    #[test]
    fn test_overlay_active_and_main_window_visibility_state() {
        assert_eq!(super::is_overlay_active(), false);
        super::set_was_main_window_visible(true);
        assert_eq!(super::WAS_MAIN_WINDOW_VISIBLE.load(std::sync::atomic::Ordering::SeqCst), true);
        super::set_was_main_window_visible(false);
        assert_eq!(super::WAS_MAIN_WINDOW_VISIBLE.load(std::sync::atomic::Ordering::SeqCst), false);
    }

    #[tokio::test]
    async fn main_window_restore_retries_only_failures_and_preserves_recovery_errors() {
        for failures in 0..=2 {
            let mut attempts = 0;
            let result = super::restore_with_fallback(
                || {
                    attempts += 1;
                    std::future::ready(if attempts <= failures { Err("placement".into()) } else { Ok(()) })
                },
                || Err("fallback".into()),
            ).await;
            assert_eq!(attempts, (failures + 1).min(2));
            assert_eq!(result, if failures == 2 { Err("fallback".into()) } else { Ok(()) });
        }
    }
}



#[cfg(test)]
mod ocr_filter_tests {
    use super::*;

    fn default_rules() -> Vec<String> {
        crate::models::DEFAULT_OCR_FILTER_RULES
            .iter()
            .map(|s| s.to_string())
            .collect()
    }

    #[test]
    fn default_rules_filter_junk_and_keep_terms() {
        let r = default_rules();
        for junk in [
            "12:34", "12:34:56", "2026-08-22", "2026.8.22", "https://example.com/a",
            "LIVE", "rec",
        ] {
            assert!(ocr_text_filtered(&r, junk), "应过滤: {junk}");
        }
        for keep in [
            "Roughness", "Principled BSDF", "12345", "3.14", "98%", "HP: 1500/2000",
            "MP 800", "EXP: 42", "Stamina: 100", "HP Designjet Printer",
            "Set to 100 percent", "Live2D Cubism", "2026 new features",
        ] {
            assert!(!ocr_text_filtered(&r, keep), "不应过滤: {keep}");
        }
    }

    #[test]
    fn invalid_regex_is_skipped_not_fatal() {
        let rules = vec!["[invalid(".to_string(), r"^ok$".to_string()];
        assert!(!ocr_text_filtered(&rules, "anything"));      // 无效正则跳过
        assert!(ocr_text_filtered(&rules, "ok"));             // 有效正则仍工作
    }

    #[test]
    fn empty_rules_means_no_filtering() {
        assert!(!ocr_text_filtered(&[], "12:34"));
        assert!(!ocr_text_filtered(&[], ""));
    }

    #[test]
    fn custom_rules_replace_defaults() {
        let settings = crate::models::AppSettings {
            ocr_filter_enabled: Some(true),
            ocr_filter_rules: Some(vec![r"^TODO".to_string()]),
            ..Default::default()
        };
        let filter = ocr_filter_from_settings(&settings).unwrap();
        assert!(ocr_text_filtered(&filter, "TODO: fix this"));
        assert!(!ocr_text_filtered(&filter, "12:34")); // 默认规则已被替换,不再生效
    }

    #[test]
    fn disabled_setting_yields_none() {
        let settings = crate::models::AppSettings {
            ocr_filter_enabled: Some(false),
            ..Default::default()
        };
        assert!(ocr_filter_from_settings(&settings).is_none());
    }

    #[test]
    fn low_confidence_single_cjk_fragment_survives_only_next_to_same_row_text() {
        let make = |text: &str, x: i32, confidence: f32| TextBlock {
            text: text.to_string(),
            confidence,
            box_rect: BoundingBox {
                x,
                y: 20,
                width: if text == "在" { 10 } else { 86 },
                height: 21,
            },
        };
        let rescued = retain_usable_ocr_with_context(vec![
            make("在", 70, 0.65),
            make("检测并释放", 88, 1.0),
        ]);
        assert_eq!(rescued.len(), 2);
        assert!(rescued.iter().any(|b| b.text == "在"));

        let isolated = retain_usable_ocr_with_context(vec![make("在", 400, 0.65)]);
        assert!(isolated.is_empty());
    }

    #[test]
    fn isolated_high_confidence_icon_glyph_is_rejected_but_label_is_kept() {
        let icon = TextBlock {
            text: "0".to_string(),
            confidence: 0.99,
            box_rect: BoundingBox {
                x: 10,
                y: 10,
                width: 38,
                height: 33,
            },
        };
        let label = TextBlock {
            text: "用户透视".to_string(),
            confidence: 0.99,
            box_rect: BoundingBox {
                x: 67,
                y: 10,
                width: 44,
                height: 12,
            },
        };
        let accepted = retain_usable_ocr_with_context(vec![icon, label]);
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].text, "用户透视");
    }

    #[test]
    fn overlapping_decoration_glyph_is_not_glued_to_a_real_label() {
        let decoration = TextBlock {
            text: "石".to_string(),
            confidence: 0.91,
            box_rect: BoundingBox {
                x: 1,
                y: 29,
                width: 30,
                height: 15,
            },
        };
        let label = TextBlock {
            text: "文件".to_string(),
            confidence: 0.99,
            box_rect: BoundingBox {
                x: 23,
                y: 29,
                width: 36,
                height: 15,
            },
        };
        let accepted = retain_usable_ocr_with_context(vec![decoration, label]);
        assert_eq!(accepted.len(), 1);
        assert_eq!(accepted[0].text, "文件");
    }

    #[test]
    fn low_confidence_compact_close_icon_is_not_translated_as_text() {
        let block = |text: &str, confidence| TextBlock {
            text: text.into(), confidence,
            box_rect: BoundingBox { x: 224, y: 14, width: 17, height: 14 },
        };
        assert!(retain_usable_ocr_with_context(vec![block("×一", 0.65)]).is_empty());
        assert_eq!(retain_usable_ocr_with_context(vec![block("12", 0.65)]).len(), 1);
        assert_eq!(retain_usable_ocr_with_context(vec![block("×一", 0.95)]).len(), 1);
    }
}

#[cfg(test)]
mod watch_cache_tests {
    use super::{get_watch_cached_blocks, store_watch_cached_blocks, WatchOcrCacheKey, WATCH_OCR_CACHE};
    use crate::models::{OverlayBlock, PhysicalRect};

    fn key(image_hash: [u8; 16]) -> WatchOcrCacheKey {
        WatchOcrCacheKey {
            capture_generation: 7,
            selection: PhysicalRect { x: 20, y: 30, width: 120, height: 40 },
            rect: PhysicalRect { x: 20, y: 30, width: 120, height: 40 },
            scale_x: 1.0f64.to_bits(),
            scale_y: 1.0f64.to_bits(),
            image_hash,
            ocr_engine: Some("onnx".into()),
            ocr_model_version: "v6t".into(),
            ocr_filter: None,
            app_preset: Some("blender".into()),
            target_hwnd: 0,
        }
    }

    #[test]
    fn reuses_only_an_identical_region_and_configuration() {
        if let Ok(mut cache) = WATCH_OCR_CACHE.lock() {
            *cache = None;
        }
        let first_key = key([7; 16]);
        let block = OverlayBlock {
            original: "UV Editing".into(),
            translated: "UV 编辑".into(),
            source_tier: "test".into(),
            logical_x: 1.0,
            logical_y: 2.0,
            logical_w: 30.0,
            logical_h: 14.0,
            bg_css: "rgb(0,0,0)".into(),
            fg_css: "rgb(255,255,255)".into(),
            preserve_leading_bullet: false,
            patch_png: None,
            patch_x: 0.0,
            patch_y: 0.0,
            patch_w: 0.0,
            patch_h: 0.0,
        };
        store_watch_cached_blocks(first_key.clone(), &[block.clone()]);

        assert_eq!(get_watch_cached_blocks(&first_key), Some(vec![block]));
        assert!(get_watch_cached_blocks(&key([8; 16])).is_none());
        assert!(get_watch_cached_blocks(&WatchOcrCacheKey {
            capture_generation: 8,
            ..first_key.clone()
        }).is_none());
        assert!(get_watch_cached_blocks(&WatchOcrCacheKey {
            scale_x: 1.001f64.to_bits(),
            ..first_key
        }).is_none());

        if let Ok(mut cache) = WATCH_OCR_CACHE.lock() {
            *cache = None;
        }
    }

    #[test]
    fn retain_usable_ocr_keeps_high_conf_single_ui_labels_and_rejects_overlap_or_zero() {
        use crate::models::{BoundingBox, TextBlock};
        let blocks = vec![
            TextBlock {
                text: "终端".into(),
                confidence: 0.95,
                box_rect: BoundingBox { x: 20, y: 20, width: 48, height: 18 },
            },
            // 高置信度非重叠单字（如 "关" / "X"）应当保留
            TextBlock {
                text: "关".into(),
                confidence: 0.91,
                box_rect: BoundingBox { x: 200, y: 20, width: 18, height: 18 },
            },
            TextBlock {
                text: "X".into(),
                confidence: 0.89,
                box_rect: BoundingBox { x: 240, y: 20, width: 14, height: 18 },
            },
            // 与多字文本重叠的单字噪声应过滤
            TextBlock {
                text: "终".into(),
                confidence: 0.95,
                box_rect: BoundingBox { x: 22, y: 20, width: 18, height: 18 },
            },
            // 孤立单数字（常见图标误检）应过滤
            TextBlock {
                text: "0".into(),
                confidence: 0.96,
                box_rect: BoundingBox { x: 300, y: 20, width: 14, height: 18 },
            },
        ];
        let kept = super::retain_usable_ocr_with_context(blocks);
        let texts: Vec<&str> = kept.iter().map(|b| b.text.as_str()).collect();
        assert!(texts.contains(&"终端"));
        assert!(texts.contains(&"关"));
        assert!(texts.contains(&"X"));
        assert!(!texts.contains(&"终"));
        assert!(!texts.contains(&"0"));
    }

    #[test]
    fn logical_selection_to_physical_clamps_bounds_within_bitmap() {
        use crate::models::PhysicalRect;
        let coordinates = super::CaptureCoordinates::new(
            PhysicalRect { x: 0, y: 0, width: 1920, height: 1080 },
            2.0,
            Some(2.0),
            Some(1000.0),
            Some(1000.0),
        );
        let clamped = coordinates.selection_to_physical(PhysicalRect { x: 990, y: 980, width: 40, height: 40 });
        assert!(clamped.x >= 0 && clamped.y >= 0);
        assert!(clamped.x as u32 + clamped.width <= 1920);
        assert!(clamped.y as u32 + clamped.height <= 1080);
    }

    fn build_test_bmp(w: u32, h: u32, mut pixel: impl FnMut(u32, u32) -> [u8; 3]) -> Vec<u8> {
        let px_bytes = (w * h * 4) as usize;
        let file_size = (54 + px_bytes) as u32;
        let mut bmp = vec![0u8; file_size as usize];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[2..6].copy_from_slice(&file_size.to_le_bytes());
        bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&(w as i32).to_le_bytes());
        bmp[22..26].copy_from_slice(&(-(h as i32)).to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
        bmp[34..38].copy_from_slice(&(px_bytes as u32).to_le_bytes());
        for y in 0..h {
            for x in 0..w {
                let [r, g, b] = pixel(x, y);
                let idx = 54 + ((y * w + x) * 4) as usize;
                bmp[idx] = b;
                bmp[idx + 1] = g;
                bmp[idx + 2] = r;
                bmp[idx + 3] = 255;
            }
        }
        bmp
    }

    #[test]
    fn upscale_bmp_2x_with_contrast_pads_stretches_low_contrast_and_keeps_flat_noise_calm() {
        // 1. 低对比度小选区：背景 [100,100,100]，文字 [132,132,132]（原始差值 32）
        let low_contrast = build_test_bmp(60, 24, |x, y| {
            if (10..50).contains(&x) && (6..18).contains(&y) {
                [132, 132, 132]
            } else {
                [100, 100, 100]
            }
        });
        let (up, uw, uh) = super::upscale_bmp_2x_with_contrast(&low_contrast, 60, 24, 8)
            .expect("2x 超分应成功");
        assert_eq!((uw, uh), (60 * 2 + 16, 24 * 2 + 16));
        assert_eq!(up.len(), 54 + (uw * uh * 4) as usize);
        assert_eq!(&up[0..2], b"BM");

        // 留白区应为拉伸后的边缘背景色，文字中心应比留白显著更亮（对比度从 32 拉开至 > 55）
        let pad_px = 54 + ((2 * uw + 2) * 4) as usize;
        let center_px = 54 + (((uh / 2) * uw + (uw / 2)) * 4) as usize;
        let bg_r = up[pad_px + 2] as i32;
        let fg_r = up[center_px + 2] as i32;
        assert!(
            fg_r - bg_r > 55,
            "低对比度小图拉伸后前背景差应显著增大，得到 fg={} bg={}",
            fg_r,
            bg_r
        );

        // 2. 纯白微噪平坦图（span=3 < 12）：不得放大噪点
        let flat_white = build_test_bmp(40, 20, |x, y| {
            let v = 252 + ((x + y) % 4) as u8;
            [v, v, v]
        });
        let (up_flat, fw, fh) = super::upscale_bmp_2x_with_contrast(&flat_white, 40, 20, 8)
            .expect("平坦图超分应成功");
        let mut min_v = 255u8;
        for px in up_flat[54..].chunks_exact(4) {
            min_v = min_v.min(px[2]);
        }
        assert_eq!((fw, fh), (96, 56));
        assert!(min_v >= 250, "平坦白底微噪不应被拉伸放大，最小像素={}", min_v);
    }

    #[test]
    fn tiny_region_2x_rescue_triggers_prefers_better_and_maps_1x_coordinates_safely() {
        use crate::models::{BoundingBox, TextBlock};

        let make = |text: &str, conf: f32, x: i32, y: i32, w: u32, h: u32| TextBlock {
            text: text.into(),
            confidence: conf,
            box_rect: BoundingBox { x, y, width: w, height: h },
        };

        // 紧凑区域 + 0 块 或 平均置信度 < 0.58 → 触发救援
        assert!(super::should_attempt_2x_ocr_rescue(240, 40, &[]));
        assert!(super::should_attempt_2x_ocr_rescue(
            240,
            40,
            &[make("ab", 0.52, 4, 4, 20, 12)]
        ));
        // 紧凑区域但首轮置信度高 → 不触发
        assert!(!super::should_attempt_2x_ocr_rescue(
            240,
            40,
            &[make("Settings", 0.94, 4, 4, 80, 14)]
        ));
        // 大选区（800×400 = 320_000）→ 不触发
        assert!(!super::should_attempt_2x_ocr_rescue(800, 400, &[]));

        // 优选判定：块数更多或置信度显著更高时采纳救援
        let first = vec![make("foo", 0.45, 2, 2, 20, 10)];
        let better_conf = vec![make("foo", 0.88, 12, 12, 40, 20)];
        let worse_conf = vec![make("foo", 0.46, 12, 12, 40, 20)];
        assert!(super::prefer_rescue_ocr_blocks(&first, &better_conf));
        assert!(!super::prefer_rescue_ocr_blocks(&first, &worse_conf));
        assert!(super::prefer_rescue_ocr_blocks(&[], &better_conf));

        // 2× 坐标减 pad(8) 后除以 2 精确还原，并严格钳制在 [0, w/h] 内
        let mapped = super::map_upscaled_blocks_to_1x(
            vec![
                make("Normal", 0.95, 28, 18, 80, 30),
                make("EdgeClamp", 0.92, 2, 0, 230, 90),
            ],
            100,
            30,
            8,
        );
        assert_eq!(
            mapped[0].box_rect,
            BoundingBox { x: 10, y: 5, width: 40, height: 15 }
        );
        assert!(mapped[1].box_rect.x >= 0 && mapped[1].box_rect.y >= 0);
        assert!(mapped[1].box_rect.x as u32 + mapped[1].box_rect.width <= 100);
        assert!(mapped[1].box_rect.y as u32 + mapped[1].box_rect.height <= 30);
    }
}

#[cfg(test)]
mod visual_fixture_tests {
    use super::{retain_usable_ocr_with_context, should_merge_terminal_rows};
    use crate::models::{BoundingBox, OverlayBlock};
    use crate::reconstruction::{LineClusterer, WordMerger};
    use crate::sampler::ColorSampler;

    /// Export a 1:1 visual fixture with the *production* OCR row grouping and
    /// actual interpolation patches. The handwritten browser demo rectangles
    /// cannot establish whether a leftover glyph came from OCR or erasure.
    #[test]
    #[ignore = "requires installed PP-OCRv6 Tiny model; writes a generated visual fixture"]
    fn export_real_terminal_overlay_fixture() {
        export_real_overlay_fixture("windows_terminal_dense.png", "terminal_real_ocr.json", 20);
    }

    #[test]
    #[ignore = "requires installed PP-OCRv6 Tiny model; writes generated visual fixtures"]
    fn export_real_mixed_overlay_fixtures() {
        for (source, output) in [
            ("password_heading_crop.png", "heading_real_ocr.json"),
            ("password_dialog_dense.png", "dialog_real_ocr.json"),
            ("green_chat_bubble.png", "bubble_real_ocr.json"),
            ("dense_chinese_prose_source.png", "dense_real_ocr.json"),
            ("blender_toolbar.png", "blender_real_ocr.json"),
        ] {
            export_real_overlay_fixture(source, output, 1);
        }
    }

    fn export_real_overlay_fixture(source_name: &str, output_name: &str, min_blocks: usize) {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let source = root.join("tests/fixtures").join(source_name);
        let rgba = image::open(&source).unwrap().to_rgba8();
        let (width, height) = rgba.dimensions();
        let pixel_len = (width * height * 4) as usize;
        let mut bmp = vec![0u8; 54 + pixel_len];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[2..6].copy_from_slice(&((54 + pixel_len) as u32).to_le_bytes());
        bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&(width as i32).to_le_bytes());
        bmp[22..26].copy_from_slice(&(-(height as i32)).to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
        bmp[34..38].copy_from_slice(&(pixel_len as u32).to_le_bytes());
        for (dst, px) in bmp[54..].chunks_mut(4).zip(rgba.pixels()) {
            dst.copy_from_slice(&[px[2], px[1], px[0], 255]);
        }

        crate::onnx_ocr::set_active_version("v6t");
        let ocr = crate::ocr::execute_native_ocr_with_engine(&bmp, Some("onnx")).unwrap();
        let usable = retain_usable_ocr_with_context(ocr.blocks);
        let lines = LineClusterer::cluster_into_lines(usable, 8.0);
        let merged: Vec<_> = lines.into_iter()
            .flat_map(|line| WordMerger::merge_line_segments(line, 20.0)).collect();
        let mut merged = WordMerger::merge_prose_rows(merged);
        let terminal_scene = should_merge_terminal_rows(&bmp, width, height, &merged);
        if terminal_scene { merged = WordMerger::merge_terminal_row_fragments(merged); }
        let rects: Vec<BoundingBox> = merged.iter().map(|block| block.box_rect).collect();
        let mut overlay = Vec::with_capacity(merged.len());
        for (index, block) in merged.iter().enumerate() {
            let rect = block.box_rect;
            let neighbours: Vec<_> = rects.iter().enumerate()
                .filter_map(|(i, other)| (i != index).then_some(*other)).collect();
            let erase_rect = if terminal_scene {
                crate::inpaint::extend_terminal_tail_bbox(&bmp, width, height, rect, &neighbours)
            } else { rect };
            let bg = ColorSampler::sample_from_full_bmp(&bmp, width, height, rect, 4);
            let fg = crate::inpaint::sample_text_color(&bmp, width, height, rect);
            let (patch_png, patch_x, patch_y, patch_w, patch_h) =
                match crate::inpaint::build_erased_patch_png(&bmp, width, height, erase_rect, &neighbours) {
                    Some((png, pw, ph)) => {
                        let (x, y, _, _) = crate::inpaint::erased_patch_rect(
                            erase_rect, width, height, &neighbours, &bmp);
                        (Some(png), x as f64, y as f64, pw as f64, ph as f64)
                    }
                    None => (None, 0.0, 0.0, 0.0, 0.0),
                };
            overlay.push(OverlayBlock {
                original: block.text.clone(), translated: String::new(),
                source_tier: "PP-OCRv6 Tiny · 实际输出".into(),
                logical_x: rect.x as f64, logical_y: rect.y as f64,
                logical_w: rect.width as f64, logical_h: rect.height as f64,
                bg_css: format!("rgb({},{},{})", bg[0], bg[1], bg[2]),
                fg_css: format!("rgb({},{},{})", fg[0], fg[1], fg[2]),
                preserve_leading_bullet: crate::inpaint::has_unerased_leading_bullet(
                    &bmp, width, height, rect, &block.text),
                patch_png, patch_x, patch_y, patch_w, patch_h,
            });
        }
        assert!(overlay.len() >= min_blocks, "{source_name} unexpectedly lost text rows");
        assert!(overlay.iter().all(|block| block.patch_png.is_some()),
            "the visual fixture must use real erasure patches");
        if source_name == "password_dialog_dense.png" {
            let first_bullet = overlay.iter().find(|block| block.original == "• The device you are on now")
                .expect("the first list entry must keep its normalized bullet");
            let second_bullet = overlay.iter().find(|block| block.original == "• Android")
                .expect("the Android entry must keep its normalized bullet");
            assert!(first_bullet.preserve_leading_bullet);
            assert!(!second_bullet.preserve_leading_bullet);
        }
        if source_name == "windows_terminal_dense.png" {
            let joined = overlay.iter().map(|block| block.original.as_str())
                .collect::<Vec<_>>().join("\n");
            assert!(joined.contains("1420 端口与历史进程")
                && joined.contains("正在启动热重载开发调试服务"),
                "adjacent Chinese OCR fragments must not acquire false word spaces: {joined}");
        }
        let out = root.join("../src/visual/generated").join(output_name);
        std::fs::create_dir_all(out.parent().unwrap()).unwrap();
        std::fs::write(&out, serde_json::to_vec(&overlay).unwrap()).unwrap();
        println!("exported {} real OCR layout blocks to {}", overlay.len(), out.display());
    }
}
