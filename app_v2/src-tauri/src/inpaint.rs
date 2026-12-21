//! Text erasure ("抹除") for the in-place screenshot translation overlay.
//!
//! The overlay window is transparent, so the original screen text is still
//! visible underneath the translated cards. To make the replacement feel
//! embedded, each text block ships with a small PNG patch: the OCR bounding
//! box region with its glyphs erased by per-row horizontal interpolation
//! between the pixels just outside the box. On solid / gradient backgrounds
//! the patch edges continue the real screen pixels exactly, so the card
//! blends seamlessly instead of looking like an opaque colour chip.

use crate::models::BoundingBox;

const BMP_HEADER: usize = 54;

#[inline]
fn px(bgra: [u8; 4]) -> [u8; 3] {
    [bgra[2], bgra[1], bgra[0]] // BGRA -> RGB
}

/// Read one BGRA pixel from the full desktop BMP (top-down 32bpp).
#[inline]
fn get_px(bmp: &[u8], full_w: u32, x: i32, y: i32) -> Option<[u8; 4]> {
    if x < 0 || y < 0 || x >= full_w as i32 {
        return None;
    }
    let idx = BMP_HEADER + ((y as u32 * full_w + x as u32) * 4) as usize;
    let end = idx + 4;
    if end > bmp.len() {
        return None;
    }
    Some([bmp[idx], bmp[idx + 1], bmp[idx + 2], bmp[idx + 3]])
}

fn median3(vals: Vec<[u8; 3]>) -> [u8; 3] {
    if vals.is_empty() {
        return [30, 32, 38];
    }
    let channel = |ci: usize| -> u8 {
        let mut col: Vec<u8> = vals.iter().map(|v| v[ci]).collect();
        col.sort_unstable();
        col[col.len() / 2]
    };
    [channel(0), channel(1), channel(2)]
}

/// Estimate the glyph (foreground) colour inside `bbox`: the background is the
/// median of the pixels in the padded ring AROUND the box (the box itself is
/// mostly ink when OCR wraps glyphs tightly), then pixels that differ strongly
/// from that background are ink and their median is the text colour. Falls back
/// to a high-contrast black/white when the box has no clear ink.
pub fn sample_text_color(bmp: &[u8], full_w: u32, full_h: u32, bbox: BoundingBox) -> [u8; 3] {
    let (x0, y0, x1, y1) = pad_bbox(bbox, full_w, full_h);
    let bx0 = bbox.x.max(0);
    let by0 = bbox.y.max(0);
    let bx1 = (bbox.x + bbox.width as i32).min(full_w as i32 - 1);
    let by1 = (bbox.y + bbox.height as i32).min(full_h as i32 - 1);

    // Background: median of padded-region pixels that lie OUTSIDE the OCR box.
    let mut ring: Vec<[u8; 3]> = Vec::new();
    for y in y0..=y1 {
        for x in x0..=x1 {
            let inside = x >= bx0 && x <= bx1 && y >= by0 && y <= by1;
            if inside {
                continue;
            }
            if let Some(p) = get_px(bmp, full_w, x, y) {
                ring.push(px(p));
            }
        }
    }
    let bg = if ring.is_empty() {
        crate::sampler::ColorSampler::sample_from_full_bmp(bmp, full_w, full_h, bbox, 3)
    } else {
        median3(std::mem::take(&mut ring))
    };
    let bg_lum = crate::sampler::ColorSampler::calc_perceived_brightness(bg[0], bg[1], bg[2]);

    let mut ink: Vec<([u8; 3], f64)> = Vec::new();
    for y in by0..=by1 {
        for x in bx0..=bx1 {
            if let Some(p) = get_px(bmp, full_w, x, y) {
                let c = px(p);
                let lum = crate::sampler::ColorSampler::calc_perceived_brightness(c[0], c[1], c[2]);
                let lum_diff = (lum - bg_lum).abs();
                // 亮度差足够大（黑白文字），或任一通道差足够大（彩色文字，
                // 如灰底红字、深底金字/青字/绿字：亮度差有限但通道色差明显）
                let dr = (c[0] as f64 - bg[0] as f64).abs();
                let dg = (c[1] as f64 - bg[1] as f64).abs();
                let db = (c[2] as f64 - bg[2] as f64).abs();
                let max_channel_diff = dr.max(dg).max(db);
                if lum_diff > 50.0 || max_channel_diff > 50.0 {
                    let rgb_dist = (dr * dr + dg * dg + db * db).sqrt();
                    let contrast_score = lum_diff.max(max_channel_diff) + 0.5 * rgb_dist;
                    ink.push((c, contrast_score));
                }
            }
        }
    }

    let total = ((bx1 - bx0 + 1) * (by1 - by0 + 1)).max(1);
    if (ink.len() as i32) * 100 < total * 3 {
        // <3% "ink" pixels — likely no real text in the box
        return if bg_lum < 128.0 {
            [235, 237, 240]
        } else {
            [22, 23, 27]
        };
    }

    // 过滤低对比抗锯齿半透明光晕边缘像素，仅取对比度最高前 35% 的核心笔画像素取中位色，
    // 完整保留金色标题、青色高亮、绿色日志、红色报错等原汁原味 UI 字色。
    ink.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let keep = ((ink.len() * 35 + 99) / 100).max(1).min(ink.len());
    let vivid_core: Vec<[u8; 3]> = ink[..keep].iter().map(|(c, _)| *c).collect();
    median3(vivid_core)
}

/// Grow the OCR box a few pixels so antialiased glyph edges and upper/lower strokes are completely covered too.
pub fn pad_bbox(bbox: BoundingBox, full_w: u32, full_h: u32) -> (i32, i32, i32, i32) {
    let h = bbox.height.max(1) as f32;
    let pad_x = (4.0 + h * 0.15) as i32;
    let pad_y = (2.0 + h * 0.12) as i32;
    let x0 = (bbox.x - pad_x).max(0);
    let y0 = (bbox.y - pad_y).max(0);
    let x1 = (bbox.x + bbox.width as i32 + pad_x).min(full_w as i32 - 1);
    let y1 = (bbox.y + bbox.height as i32 + pad_y).min(full_h as i32 - 1);
    (x0, y0, x1, y1)
}

/// The recognizer occasionally prepends a list bullet to a text box that
/// starts at the letters, while the actual bullet sits outside the erasure
/// patch. Keep that source bullet visible and let the overlay omit only its
/// duplicated visual prefix. We require a small isolated dark dot on a light
/// background strictly left of the patch; neither the OCR text nor its source
/// rectangle is changed.
pub fn has_unerased_leading_bullet(
    bmp: &[u8], full_w: u32, full_h: u32, bbox: BoundingBox, text: &str,
) -> bool {
    if !matches!(text.trim_start().chars().next(), Some('•' | '·' | '●' | '◦'))
        || bbox.x < 45 || bbox.height < 12 || bbox.height > 52
        || bbox.y < 0 || bbox.y + bbox.height as i32 >= full_h as i32
    { return false; }
    let patch_left = pad_bbox(bbox, full_w, full_h).0;
    // The last uncovered pixel can be the only clear separator between a real
    // bullet and the erasure. Sampling any farther left may read its ink as
    // background and cause the overlay to print a second bullet.
    let end_x = patch_left - 1;
    let start_x = (bbox.x - 40).max(0);
    if end_x - start_x < 4 { return false; }
    let center_y = bbox.y + bbox.height as i32 / 2;
    let bg = get_px(bmp, full_w, end_x, center_y)
        .map(px).unwrap_or([0, 0, 0]);
    if bg.iter().copied().min().unwrap_or(0) < 180 { return false; }
    let y0 = (center_y - 9).max(bbox.y);
    let y1 = (center_y + 9).min(bbox.y + bbox.height as i32 - 1);
    let mut run_start: Option<i32> = None;
    let mut run_ink = 0;
    for x in start_x..=end_x {
        let mut dark = 0;
        for y in y0..=y1 {
            if let Some(pixel) = get_px(bmp, full_w, x, y) {
                let color = px(pixel);
                if color.iter().all(|c| (*c as i16) < bg[0].min(bg[1]).min(bg[2]) as i16 - 65) {
                    dark += 1;
                }
            }
        }
        if dark >= 2 && dark <= 11 {
            if run_start.is_none() { run_start = Some(x); }
            run_ink += dark;
        } else if let Some(first) = run_start.take() {
            let width = x - first;
            if (3..=11).contains(&width) && (12..=90).contains(&run_ink)
                && bbox.x - x <= 30 && (x < end_x || dark == 0)
            { return true; }
            run_ink = 0;
        }
    }
    false
}

/// A terminal OCR box may stop just before a thin closing quote/bracket.
/// Extend only its erasure source (never its translation layout) when a short,
/// immediately adjacent ink component is visible on the same dark row. Long
/// words, distant icons and another recognized control are left untouched.
pub fn extend_terminal_tail_bbox(
    bmp: &[u8], full_w: u32, full_h: u32, bbox: BoundingBox, avoid: &[BoundingBox],
) -> BoundingBox {
    let right = bbox.x + bbox.width as i32;
    if !(8..=28).contains(&bbox.height) || right < 0 || right + 13 >= full_w as i32
        || bbox.y < 0 || bbox.y + bbox.height as i32 > full_h as i32
    { return bbox; }
    let same_row_neighbour = avoid.iter().any(|other| {
        let overlap = (bbox.y + bbox.height as i32).min(other.y + other.height as i32)
            - bbox.y.max(other.y);
        overlap > bbox.height.min(other.height) as i32 / 3
            && other.x >= right && other.x <= right + 14
    });
    if same_row_neighbour { return bbox; }

    let mut columns = Vec::new();
    for x in right..=right + 12 {
        let mut bright = 0;
        for y in bbox.y + 2..bbox.y + bbox.height as i32 - 2 {
            if let Some(pixel) = get_px(bmp, full_w, x, y) {
                let [r, g, b] = px(pixel);
                if r.max(g).max(b) >= 95 { bright += 1; }
            }
        }
        if bright >= 2 { columns.push(x); }
    }
    let (Some(&first), Some(&last)) = (columns.first(), columns.last()) else { return bbox };
    if first > right + 6 || last - first + 1 > 9 || last >= right + 12 {
        return bbox;
    }
    BoundingBox { width: (last + 1 - bbox.x) as u32, ..bbox }
}

/// Final erased-patch rect: the padded bbox clamped so it never crosses into a
/// neighbouring text block (`avoid` = the other blocks' boxes). Without this
/// clamp the padding erases a band out of an adjacent line, which reads on
/// screen as a strikethrough drawn through that text.
pub fn erased_patch_rect(
    bbox: BoundingBox,
    full_w: u32,
    full_h: u32,
    avoid: &[BoundingBox],
    bmp: &[u8],
) -> (i32, i32, i32, i32) {
    let (mut x0, mut y0, mut x1, mut y1) = pad_bbox(bbox, full_w, full_h);
    let self_left = bbox.x;
    let self_right = bbox.x + bbox.width as i32;
    let self_top = bbox.y;
    let self_bottom = bbox.y + bbox.height as i32;

    for n in avoid {
        let n_left = n.x;
        let n_right = n.x + n.width as i32;
        let n_top = n.y;
        let n_bottom = n.y + n.height as i32;
        let shares_columns = n_right.min(self_right) - n_left.max(self_left) > 0;
        let shares_rows = n_bottom.min(self_bottom) - n_top.max(self_top) > 0;
        // 方向按中心线判定，而不是要求两框完全不相交：det 的 unclip 外扩会让
        // 密排行的框在 x 与 y 上同时相交，旧写法（x_overlap && !y_overlap）
        // 此时两个分支都不成立、完全不钳制，padding 于是盖住整条邻行文字。
        // 钳制下限永远是自身框边，因此补丁绝不会缩进自己的字形。
        let self_cy = self_top + (bbox.height as i32) / 2;
        let self_cx = self_left + (bbox.width as i32) / 2;
        let n_cy = n_top + (n.height as i32) / 2;
        let n_cx = n_left + (n.width as i32) / 2;

        if shares_columns {
            if n_cy < self_cy {
                y0 = y0.max((n_bottom + 1).min(self_top));
            } else if n_cy > self_cy {
                y1 = y1.min((n_top - 1).max(self_bottom));
            }
        }
        if shares_rows {
            if n_cx < self_cx {
                x0 = x0.max((n_right + 1).min(self_left));
            } else if n_cx > self_cx {
                x1 = x1.min((n_left - 1).max(self_right));
            }
        }
    }

    // 墨迹感知收缩:OCR 漏检的邻行文字不在 avoid 名单里,padding 外扩会把
    // 它横向抹掉一截——屏幕上呈现为"划痕"。从补丁最外圈向内逐行/列检测,
    // 碰到文字像素(亮度偏离该行中位数 >60 且占比 ≥3%)就收缩到干净处。
    // 保留 1px 余量覆盖自身抗锯齿光晕。
    let box_top = bbox.y;
    let box_bottom = bbox.y + bbox.height as i32 - 1;
    let box_left = bbox.x;
    let box_right = bbox.x + bbox.width as i32 - 1;
    while y0 < box_top - 1 && strip_edge_has_ink(bmp, full_w, x0, x1, y0, true) {
        y0 += 1;
    }
    while y1 > box_bottom + 1 && strip_edge_has_ink(bmp, full_w, x0, x1, y1, true) {
        y1 -= 1;
    }
    while x0 < box_left - 1 && strip_edge_has_ink(bmp, full_w, y0, y1, x0, false) {
        x0 += 1;
    }
    while x1 > box_right + 1 && strip_edge_has_ink(bmp, full_w, y0, y1, x1, false) {
        x1 -= 1;
    }

    // A colored control can have nearly the same luminance as the background
    // and can sit inside the padding with an empty strip beyond it. Check
    // outward from the text box and leave the fringe before a strong color
    // edge in place, without cutting any OCR pixels.
    let clip_color_padding = |edge: i32, outer: i32, a: i32, b: i32, horizontal: bool| {
        let step = (outer - edge).signum();
        for distance in 2..=(outer - edge).abs() {
            if strip_has_chromatic_edge(bmp, full_w, a, b, edge + step * distance, horizontal) {
                return edge + step * (distance - 2).max(1);
            }
        }
        outer
    };
    x0 = clip_color_padding(box_left, x0, y0, y1, false);
    x1 = clip_color_padding(box_right, x1, y0, y1, false);
    y0 = clip_color_padding(box_top, y0, x0, x1, true);
    y1 = clip_color_padding(box_bottom, y1, x0, x1, true);
    (x0, y0, x1, y1)
}

fn strip_has_chromatic_edge(
    bmp: &[u8], full_w: u32, a: i32, b: i32, fixed: i32, horizontal: bool,
) -> bool {
    // Opponent channel differences ignore neutral dark/light shading. Require
    // several pixels off the prevailing strip color so a stray subpixel does
    // not remove useful antialiasing padding.
    let chroma: Vec<_> = (a..=b).filter_map(|i| {
        let (x, y) = if horizontal { (i, fixed) } else { (fixed, i) };
        let [blue, green, red, _] = get_px(bmp, full_w, x, y)?;
        Some([red as i16 - green as i16, blue as i16 - green as i16])
    }).collect();
    let minimum = chroma.len().div_ceil(8).max(3);
    if chroma.len() < minimum * 2 {
        return false;
    }
    (0..2).any(|axis| {
        let (low, high) = chroma.iter().map(|sample| sample[axis]).fold(
            (i16::MAX, i16::MIN), |(lo, hi), value| (lo.min(value), hi.max(value)),
        );
        if high - low < 65 {
            return false;
        }
        let mut levels: Vec<_> = chroma.iter().map(|sample| sample[axis]).collect();
        let middle = levels.len() / 2;
        let median = *levels.select_nth_unstable(middle).1;
        levels.iter().filter(|&&value| (value - median).abs() >= 65).count() >= minimum
    })
}

/// 检查补丁某条最外边缘是否含"墨迹"(文字像素):
/// vertical=true 检查行 y=fixed 上 x∈[a,b];false 检查列 x=fixed 上 y∈[a,b]。
/// 以该条的中位亮度为背景,≥3% 像素偏离 >60 即视为有文字。
fn strip_edge_has_ink(bmp: &[u8], full_w: u32, a: i32, b: i32, fixed: i32, vertical: bool) -> bool {
    if b < a {
        return false;
    }
    let mut lums: Vec<f64> = Vec::with_capacity((b - a + 1) as usize);
    for i in a..=b {
        let (x, y) = if vertical { (i, fixed) } else { (fixed, i) };
        if let Some(p) = get_px(bmp, full_w, x, y) {
            let c = px(p);
            lums.push(crate::sampler::ColorSampler::calc_perceived_brightness(
                c[0], c[1], c[2],
            ));
        }
    }
    if lums.is_empty() {
        return false;
    }
    lums.sort_by(|p, q| p.partial_cmp(q).unwrap_or(std::cmp::Ordering::Equal));
    let med = lums[lums.len() / 2];
    let ink = lums.iter().filter(|l| (**l - med).abs() > 60.0).count();
    ink * 100 >= lums.len() * 3
}

/// Build the erased patch for one text box and encode it as a base64 PNG.
///
/// Every row of the padded box is replaced by a horizontal gradient lerping
/// between the average colour of a few pixels just left / just right of the
/// box on that same row — so horizontal AND vertical background gradients both
/// survive, and the patch's left/right edges match the screen pixel-for-pixel.
///
/// `avoid` lists the other text blocks' boxes: the rect is clamped to never
/// cross into them (see `erased_patch_rect`).
pub fn build_erased_patch_png(
    bmp: &[u8],
    full_w: u32,
    full_h: u32,
    bbox: BoundingBox,
    avoid: &[BoundingBox],
) -> Option<(String, u32, u32)> {
    build_erased_patch_png_with_rect(bmp, full_w, full_h, bbox, avoid)
        .map(|(b64, _x0, _y0, w, h)| (b64, w, h))
}

pub fn build_erased_patch_png_with_rect(
    bmp: &[u8],
    full_w: u32,
    full_h: u32,
    bbox: BoundingBox,
    avoid: &[BoundingBox],
) -> Option<(String, i32, i32, u32, u32)> {
    if bmp.len() <= BMP_HEADER || full_w == 0 || full_h == 0 {
        return None;
    }
    let (x0, y0, x1, y1) = erased_patch_rect(bbox, full_w, full_h, avoid, bmp);
    let w = (x1 - x0 + 1).max(1) as u32;
    let h = (y1 - y0 + 1).max(1) as u32;
    if w < 2 || h < 1 || w > 4096 || h > 2048 {
        return None;
    }

    // A neighbouring control can cross the OCR edge by a few pixels. Keep its
    // fringe only if the ink continues outside the patch and a clear gap
    // separates it from the text. Never cut into an isolated leading glyph.
    const STRIP: i32 = 4;
    let control_overlap = |edge: i32, inward: i32| -> i32 {
        if w < 24 || h < 14 { return 0; }
        let ink = |offset: i32| {
            let x = edge + inward * offset;
            strip_edge_has_ink(bmp, full_w, y0, y1, x, false)
                || strip_has_chromatic_edge(bmp, full_w, y0, y1, x, false)
        };
        if !ink(-1) || !ink(-2) || !ink(-3) { return 0; }
        let Some(clear) = (0..=STRIP).find(|&offset| !ink(offset)) else { return 0; };
        // The first low-contrast column can still contain antialiasing.
        if (clear + 1..=clear + STRIP).any(ink) { return 0; }
        clear + 1
    };
    let keep_left = control_overlap(x0, 1);
    let keep_right = control_overlap(x1, -1);
    // Sample the gap on the text side of a protected control, otherwise the
    // normal outer strip. Patch coordinates remain aligned with the screen.
    let sample_left = if keep_left > 0 { x0 + keep_left + STRIP } else { x0 };
    let sample_right = if keep_right > 0 { x1 - keep_right - STRIP } else { x1 };

    let mut left_col_pixels = Vec::new();
    let mut right_col_pixels = Vec::new();
    for y in y0..=y1 {
        for s in 1..=3 {
            if let Some(p) = get_px(bmp, full_w, sample_left - s, y) {
                left_col_pixels.push(px(p));
            }
            if let Some(p) = get_px(bmp, full_w, sample_right + s, y) {
                right_col_pixels.push(px(p));
            }
        }
    }
    let mut tb_pixels = Vec::new();
    if left_col_pixels.is_empty() && right_col_pixels.is_empty() {
        for x in x0..=x1 {
            for s in 1..=3 {
                if let Some(p) = get_px(bmp, full_w, x, y0 - s) {
                    tb_pixels.push(px(p));
                }
                if let Some(p) = get_px(bmp, full_w, x, y1 + s) {
                    tb_pixels.push(px(p));
                }
            }
        }
    }
    let right_col_median_opt = (!right_col_pixels.is_empty()).then(|| median3(right_col_pixels));
    let left_col_median = if !left_col_pixels.is_empty() {
        median3(left_col_pixels)
    } else if let Some(r_med) = right_col_median_opt {
        r_med
    } else if !tb_pixels.is_empty() {
        median3(tb_pixels)
    } else {
        [245, 245, 245]
    };
    let right_col_median = right_col_median_opt.unwrap_or(left_col_median);

    // Use a local vertical median for each row. A whole-column median mistakes
    // the top/bottom of a steep vertical gradient for ink and paints a flat
    // stripe across the erased text. The 25-row window still rejects short
    // neighbouring glyphs and bullets in the side sampling strips.
    let local_side = |edge_x: i32, direction: i32, y: i32, fallback: [u8; 3]| -> [u8; 3] {
        let mut samples = Vec::with_capacity(25 * 3);
        for sample_y in (y - 12).max(0)..=(y + 12).min(full_h as i32 - 1) {
            for offset in 1..=3 {
                if let Some(p) = get_px(bmp, full_w, edge_x + direction * offset, sample_y) {
                    samples.push(px(p));
                }
            }
        }
        if samples.is_empty() {
            fallback
        } else {
            median3(samples)
        }
    };

    // Any pixel that deviates strongly from its local ambient background is
    // ink (bullet, punctuation, icon, cursor) and must not be smeared inward.
    let is_clean = |c: [u8; 3], reference: [u8; 3]| -> bool {
        let lum = crate::sampler::ColorSampler::calc_perceived_brightness(c[0], c[1], c[2]);
        let ref_lum = crate::sampler::ColorSampler::calc_perceived_brightness(
            reference[0],
            reference[1],
            reference[2],
        );
        let lum_diff = (lum - ref_lum).abs();
        let col_diff = (c[0] as i32 - reference[0] as i32)
            .abs()
            .max((c[1] as i32 - reference[1] as i32).abs())
            .max((c[2] as i32 - reference[2] as i32).abs());
        lum_diff < 45.0 && col_diff < 50
    };
    let color_gap = |a: [u8; 3], b: [u8; 3]| -> u8 {
        (0..3).map(|i| a[i].abs_diff(b[i])).max().unwrap_or(0)
    };

    let mut row_lr: Vec<([u8; 3], [u8; 3])> = Vec::with_capacity(h as usize);

    for y in y0..=y1 {
        let left_background = local_side(sample_left, -1, y, left_col_median);
        let right_background = local_side(sample_right, 1, y, right_col_median);
        let mut left = [0u32; 3];
        let mut left_n = 0u32;
        let mut right = [0u32; 3];
        let mut right_n = 0u32;

        for s in 1..=STRIP {
            if let Some(p) = get_px(bmp, full_w, sample_left - s, y) {
                let c = px(p);
                if is_clean(c, left_background) {
                    left[0] += c[0] as u32;
                    left[1] += c[1] as u32;
                    left[2] += c[2] as u32;
                    left_n += 1;
                }
            }
            if let Some(p) = get_px(bmp, full_w, sample_right + s, y) {
                let c = px(p);
                if is_clean(c, right_background) {
                    right[0] += c[0] as u32;
                    right[1] += c[1] as u32;
                    right[2] += c[2] as u32;
                    right_n += 1;
                }
            }
        }

        // If a row's immediate edge hits dark ink (e.g. a bullet point '•' or colon),
        // fallback to the clean column background instead of smearing ink horizontally.
        let mut l = if let Some(n) = std::num::NonZeroU32::new(left_n) {
            let n = n.get();
            [
                (left[0] / n) as u8,
                (left[1] / n) as u8,
                (left[2] / n) as u8,
            ]
        } else {
            left_background
        };

        let mut r = if let Some(n) = std::num::NonZeroU32::new(right_n) {
            let n = n.get();
            [
                (right[0] / n) as u8,
                (right[1] / n) as u8,
                (right[2] / n) as u8,
            ]
        } else {
            right_background
        };

        // An adjacent button/icon can occupy the sampling strip just outside
        // one edge even when the actual pixels *inside* the patch are plain
        // background. Interpolating that foreign colour across the OCR row
        // creates the long gray scratch seen beside Android's back button.
        // A real horizontal gradient changes smoothly: its interior-side
        // median remains near the outer side, so the correction stays off.
        let inner_left = local_side(x0 + keep_left, 1, y, r);
        if color_gap(l, inner_left) >= 10 && color_gap(inner_left, r) <= 12 {
            l = inner_left;
        }
        let inner_right = local_side(x1 - keep_right, -1, y, l);
        if color_gap(r, inner_right) >= 10 && color_gap(inner_right, l) <= 12 {
            r = inner_right;
        }

        row_lr.push((l, r));
    }

    // 二维双轴边界融合抹除 (2D Coons/Bilinear Inpaint)：
    // 对满足 h >= 14 && w >= 48 且顶/底外缘 (y0 - 1..=3, y1 + 1..=3) 均存在干净无墨迹环境像素的区块，
    // 补充每列顶/底清洁环境色 (top_col[x], bot_col[x]) 垂直插值，并与水平插值按四边归一化反距离平滑融合。
    let vertical_cols: Option<(Vec<[u8; 3]>, Vec<[u8; 3]>)> =
        if h >= 14 && w >= 48 && y0 >= 1 && y1 + 1 < full_h as i32 {
            let local_tb = |edge_y: i32, direction: i32, x: i32, fallback: [u8; 3]| -> [u8; 3] {
                let mut samples = Vec::with_capacity(25 * 3);
                for sample_x in (x - 12).max(x0)..=(x + 12).min(x1) {
                    for offset in 1..=3 {
                        let sy = edge_y + direction * offset;
                        if sy >= 0 && sy < full_h as i32 {
                            if let Some(p) = get_px(bmp, full_w, sample_x, sy) {
                                samples.push(px(p));
                            }
                        }
                    }
                }
                if samples.is_empty() {
                    fallback
                } else {
                    median3(samples)
                }
            };

            let mut top_col = Vec::with_capacity(w as usize);
            let mut bot_col = Vec::with_capacity(w as usize);
            let mut top_clean_cols = 0usize;
            let mut bot_clean_cols = 0usize;
            let top_fallback = row_lr[0].0;
            let bot_fallback = row_lr[h as usize - 1].0;

            for x in x0..=x1 {
                let top_bg = local_tb(y0, -1, x, top_fallback);
                let bot_bg = local_tb(y1, 1, x, bot_fallback);

                let mut top_acc = [0u32; 3];
                let mut top_w = 0u32;
                let mut bot_acc = [0u32; 3];
                let mut bot_w = 0u32;

                for s in 1..=3 {
                    let weight = (4 - s) as u32;
                    let ty = y0 - s;
                    if ty >= 0 {
                        if let Some(p) = get_px(bmp, full_w, x, ty) {
                            let c = px(p);
                            if is_clean(c, top_bg) {
                                top_acc[0] += c[0] as u32 * weight;
                                top_acc[1] += c[1] as u32 * weight;
                                top_acc[2] += c[2] as u32 * weight;
                                top_w += weight;
                            }
                        }
                    }
                    let by = y1 + s;
                    if by < full_h as i32 {
                        if let Some(p) = get_px(bmp, full_w, x, by) {
                            let c = px(p);
                            if is_clean(c, bot_bg) {
                                bot_acc[0] += c[0] as u32 * weight;
                                bot_acc[1] += c[1] as u32 * weight;
                                bot_acc[2] += c[2] as u32 * weight;
                                bot_w += weight;
                            }
                        }
                    }
                }

                if top_w > 0 {
                    top_clean_cols += 1;
                    top_col.push([
                        (top_acc[0] / top_w) as u8,
                        (top_acc[1] / top_w) as u8,
                        (top_acc[2] / top_w) as u8,
                    ]);
                } else {
                    top_col.push(top_bg);
                }

                if bot_w > 0 {
                    bot_clean_cols += 1;
                    bot_col.push([
                        (bot_acc[0] / bot_w) as u8,
                        (bot_acc[1] / bot_w) as u8,
                        (bot_acc[2] / bot_w) as u8,
                    ]);
                } else {
                    bot_col.push(bot_bg);
                }
            }

            let min_clean_cols = (w as usize * 85 + 99) / 100;
            let (l_top, r_top) = row_lr[0];
            let (l_bot, r_bot) = row_lr[h as usize - 1];
            let corners_consistent = color_gap(top_col[0], l_top) <= 35
                && color_gap(top_col[w as usize - 1], r_top) <= 35
                && color_gap(bot_col[0], l_bot) <= 35
                && color_gap(bot_col[w as usize - 1], r_bot) <= 35;

            if top_clean_cols >= min_clean_cols
                && bot_clean_cols >= min_clean_cols
                && corners_consistent
            {
                Some((top_col, bot_col))
            } else {
                None
            }
        } else {
            None
        };

    let mut rgba = Vec::with_capacity((w * h * 4) as usize);
    let x_span = (x1 - x0).max(1) as f32;
    let y_span = (y1 - y0).max(1) as f32;

    for (ry, &(l, r)) in row_lr.iter().enumerate() {
        let v = ry as f32 / y_span;
        let dv = v.min(1.0 - v);
        for rx in 0..w as usize {
            if rx < keep_left as usize || rx >= w as usize - keep_right as usize {
                let [r, g, b] = px(get_px(bmp, full_w, x0 + rx as i32, y0 + ry as i32)?);
                rgba.extend_from_slice(&[r, g, b, 255]);
                continue;
            }
            let u = rx as f32 / x_span;
            let h_r = l[0] as f32 + (r[0] as f32 - l[0] as f32) * u;
            let h_g = l[1] as f32 + (r[1] as f32 - l[1] as f32) * u;
            let h_b = l[2] as f32 + (r[2] as f32 - l[2] as f32) * u;

            let (out_r, out_g, out_b) = if let Some((ref top_col, ref bot_col)) = vertical_cols {
                let tc = top_col[rx];
                let bc = bot_col[rx];
                let v_r = tc[0] as f32 + (bc[0] as f32 - tc[0] as f32) * v;
                let v_g = tc[1] as f32 + (bc[1] as f32 - tc[1] as f32) * v;
                let v_b = tc[2] as f32 + (bc[2] as f32 - tc[2] as f32) * v;

                let du = u.min(1.0 - u);
                const EPS: f32 = 1e-4;
                let denom = du + dv + 2.0 * EPS;
                let w_h = (dv + EPS) / denom;
                let w_v = (du + EPS) / denom;
                (
                    (h_r * w_h + v_r * w_v).round().clamp(0.0, 255.0) as u8,
                    (h_g * w_h + v_g * w_v).round().clamp(0.0, 255.0) as u8,
                    (h_b * w_h + v_b * w_v).round().clamp(0.0, 255.0) as u8,
                )
            } else {
                (
                    h_r.round().clamp(0.0, 255.0) as u8,
                    h_g.round().clamp(0.0, 255.0) as u8,
                    h_b.round().clamp(0.0, 255.0) as u8,
                )
            };

            rgba.push(out_r);
            rgba.push(out_g);
            rgba.push(out_b);
            rgba.push(255);
        }
    }

    // Encode RGBA buffer -> PNG -> base64 data payload
    let img = image::RgbaImage::from_raw(w, h, rgba)?;
    let mut png_bytes: Vec<u8> = Vec::new();
    {
        let mut cursor = std::io::Cursor::new(&mut png_bytes);
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, image::ImageFormat::Png)
            .ok()?;
    }
    use base64::Engine as _;
    Some((
        base64::engine::general_purpose::STANDARD.encode(&png_bytes),
        x0,
        y0,
        w,
        h,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    /// Build a minimal full-desktop BMP (54-byte header + top-down 32bpp BGRA).
    fn make_bmp(w: u32, h: u32, paint: impl Fn(i32, i32) -> [u8; 3]) -> (Vec<u8>, u32, u32) {
        let px_len = (w * h * 4) as usize;
        let mut bmp = vec![0u8; 54 + px_len];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&(w as i32).to_le_bytes());
        bmp[22..26].copy_from_slice(&(-(h as i32)).to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
        bmp[34..38].copy_from_slice(&(px_len as u32).to_le_bytes());
        for y in 0..h as i32 {
            for x in 0..w as i32 {
                let [r, g, b] = paint(x, y);
                let idx = 54 + ((y as u32 * w + x as u32) * 4) as usize;
                bmp[idx] = b;
                bmp[idx + 1] = g;
                bmp[idx + 2] = r;
                bmp[idx + 3] = 255;
            }
        }
        (bmp, w, h)
    }

    #[test]
    fn terminal_tail_erase_extends_only_for_short_adjacent_ink() {
        let bbox = BoundingBox { x: 20, y: 16, width: 80, height: 20 };
        let (short, w, h) = make_bmp(200, 60, |x, y| {
            if (104..109).contains(&x) && (20..30).contains(&y) { [210, 210, 210] }
            else { [12, 12, 12] }
        });
        let grown = extend_terminal_tail_bbox(&short, w, h, bbox, &[]);
        assert_eq!(grown.width, 89);
        assert_eq!(grown.x, bbox.x);

        let neighbour = BoundingBox { x: 110, y: 16, width: 24, height: 20 };
        assert_eq!(extend_terminal_tail_bbox(&short, w, h, bbox, &[neighbour]), bbox);
        let (far, _, _) = make_bmp(200, 60, |x, y| {
            if (108..113).contains(&x) && (20..30).contains(&y) { [210, 210, 210] }
            else { [12, 12, 12] }
        });
        assert_eq!(extend_terminal_tail_bbox(&far, w, h, bbox, &[]), bbox);
        let (wide, _, _) = make_bmp(200, 60, |x, y| {
            if (103..119).contains(&x) && (20..30).contains(&y) { [210, 210, 210] }
            else { [12, 12, 12] }
        });
        assert_eq!(extend_terminal_tail_bbox(&wide, w, h, bbox, &[]), bbox);
    }

    #[test]
    fn detects_only_a_small_bullet_outside_the_erased_text_box() {
        let bbox = BoundingBox { x: 65, y: 20, width: 120, height: 30 };
        let (outside, w, h) = make_bmp(230, 80, |x, y| {
            if (42..49).contains(&x) && (33..40).contains(&y) { [80, 80, 80] }
            else { [232, 237, 245] }
        });
        assert!(has_unerased_leading_bullet(&outside, w, h, bbox, "• The device"));
        assert!(!has_unerased_leading_bullet(&outside, w, h, bbox, "The device"));
        let (inside, _, _) = make_bmp(230, 80, |x, y| {
            if (63..70).contains(&x) && (33..40).contains(&y) { [80, 80, 80] }
            else { [232, 237, 245] }
        });
        assert!(!has_unerased_leading_bullet(&inside, w, h, bbox, "• The device"));
        let (wide_icon, _, _) = make_bmp(230, 80, |x, y| {
            if (32..51).contains(&x) && (32..41).contains(&y) { [80, 80, 80] }
            else { [232, 237, 245] }
        });
        assert!(!has_unerased_leading_bullet(&wide_icon, w, h, bbox, "• The device"));
    }

    #[test]
    fn keeps_the_real_dialog_bullet_with_only_one_clear_column_before_the_patch() {
        let source = image::load_from_memory(include_bytes!("../tests/fixtures/password_dialog_dense.png"))
            .unwrap()
            .to_rgb8();
        let (bmp, w, h) = make_bmp(source.width(), source.height(), |x, y| {
            source.get_pixel(x as u32, y as u32).0
        });
        for (first, second) in [
            (BoundingBox { x: 62, y: 216, width: 363, height: 34 },
             BoundingBox { x: 29, y: 272, width: 155, height: 37 }),
            (BoundingBox { x: 64, y: 216, width: 363, height: 34 },
             BoundingBox { x: 31, y: 271, width: 153, height: 38 }),
        ] {
            assert!(has_unerased_leading_bullet(&bmp, w, h, first, "• The device you are on now"));
            assert!(!has_unerased_leading_bullet(&bmp, w, h, second, "• Android"));
        }
    }

    #[test]
    fn requires_the_bullet_to_close_before_the_patch() {
        let bbox = BoundingBox { x: 62, y: 20, width: 120, height: 34 };
        let (bmp, w, h) = make_bmp(230, 80, |x, y| {
            let core = (44..52).contains(&x) && (34..41).contains(&y);
            let tail_into_patch = (52..55).contains(&x) && y == 38;
            if core || tail_into_patch { [75, 77, 76] } else { [233, 238, 246] }
        });
        assert!(!has_unerased_leading_bullet(&bmp, w, h, bbox, "• The device"));
    }

    #[test]
    fn test_patch_erases_text_on_solid_bg() {
        // White background, black glyph stripe in the middle rows
        let (bmp, w, h) = make_bmp(100, 40, |x, y| {
            if (20..80).contains(&x) && (15..25).contains(&y) {
                [10, 10, 10]
            } else {
                [250, 250, 250]
            }
        });
        let bbox = BoundingBox { x: 20, y: 15, width: 60, height: 10 };
        let (b64, pw, ph) = build_erased_patch_png(&bmp, w, h, bbox, &[]).unwrap();
        assert!(pw >= 60 && ph >= 10);
        assert!(!b64.is_empty());

        // Decode back and verify the erased interior matches the white bg
        let img = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        )
        .unwrap()
        .to_rgba8();
        let mid = img.get_pixel(pw / 2, ph / 2);
        assert!(mid[0] > 240 && mid[1] > 240 && mid[2] > 240, "center should be white, got {:?}", mid);
    }

    #[test]
    fn test_patch_rejects_adjacent_bullet_points_ink_scratch() {
        // White background, with a dark bullet point '•' located immediately left of the text bbox (x=12..16, y=18..22)
        let (bmp, w, h) = make_bmp(120, 40, |x, y| {
            if (12..16).contains(&x) && (18..22).contains(&y) {
                [20, 20, 20] // Bullet point ink
            } else if (22..90).contains(&x) && (16..24).contains(&y) {
                [30, 30, 30] // Text glyphs inside bbox
            } else {
                [250, 250, 250] // Ambient background
            }
        });
        let bbox = BoundingBox { x: 22, y: 16, width: 68, height: 8 };
        let (b64, pw, ph) = build_erased_patch_png(&bmp, w, h, bbox, &[]).unwrap();
        let img = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        )
        .unwrap()
        .to_rgba8();

        // Across all rows of the inpaint patch, the pixels must stay pure white background (>230)
        // without any dark gray scratch / stripe bleeding through from the bullet point!
        for y in 0..ph {
            for x in (pw / 4)..(pw * 3 / 4) {
                let p = img.get_pixel(x, y);
                assert!(
                    p[0] > 230 && p[1] > 230 && p[2] > 230,
                    "Pixel at ({}, {}) was tainted by bullet ink: {:?}",
                    x,
                    y,
                    p
                );
            }
        }
    }

    #[test]
    fn blender_power_button_is_outside_both_real_text_erasure_patches() {
        let source = image::load_from_memory(include_bytes!("../tests/fixtures/blender_toolbar.png"))
            .unwrap().to_rgba8();
        let (bmp, w, h) = make_bmp(source.width(), source.height(), |x, y| {
            let [r, g, b, _] = source.get_pixel(x as u32, y as u32).0;
            [r, g, b]
        });
        for bbox in [BoundingBox { x: 214, y: 28, width: 60, height: 18 },
                     BoundingBox { x: 213, y: 28, width: 61, height: 18 }] {
            let (b64, x, y, w, _) = build_erased_patch_png_with_rect(&bmp, w, h, bbox, &[]).unwrap();
            assert!(x + w as i32 <= 275, "the power button must remain completely outside the patch");
            let erased = image::load_from_memory(&base64::engine::general_purpose::STANDARD
                .decode(b64).unwrap()).unwrap().to_rgba8();
            let mut composite = source.clone();
            image::imageops::overlay(&mut composite, &erased, x as i64, y as i64);
            for cy in 26..48 {
                for cx in 275..295 {
                    assert_eq!(composite.get_pixel(cx, cy), source.get_pixel(cx, cy));
                }
            }
            assert!((28..46).any(|cy| (219..270).any(|cx|
                composite.get_pixel(cx, cy) != source.get_pixel(cx, cy))),
                "the neighboring text still needs to be erased");
        }
    }

    #[test]
    fn keeps_a_dialog_control_that_partially_overlaps_the_ocr_edge() {
        let source = image::load_from_memory(include_bytes!("../tests/fixtures/password_dialog_dense.png"))
            .unwrap().to_rgba8();
        let (bmp, width, height) = make_bmp(source.width(), source.height(), |x, y| {
            let [r, g, b, _] = source.get_pixel(x as u32, y as u32).0;
            [r, g, b]
        });
        for bbox in [BoundingBox { x: 31, y: 271, width: 153, height: 38 },
                     BoundingBox { x: 29, y: 272, width: 155, height: 37 }] {
            let (b64, x, y, _, _) = build_erased_patch_png_with_rect(&bmp, width, height, bbox, &[]).unwrap();
            let patch = image::load_from_memory(&base64::engine::general_purpose::STANDARD
                .decode(b64).unwrap()).unwrap().to_rgba8();
            let mut composite = source.clone();
            image::imageops::overlay(&mut composite, &patch, x as i64, y as i64);
            for cy in 267..310 {
                for cx in 0..31 {
                    assert_eq!(composite.get_pixel(cx, cy), source.get_pixel(cx, cy),
                        "the original back button changed at ({cx}, {cy}) for {bbox:?}");
                }
            }
            assert_eq!(composite.get_pixel(47, 291), composite.get_pixel(56, 291),
                "the separate source bullet remains inside the erasure patch");
            assert_eq!(composite.get_pixel(84, 289), composite.get_pixel(56, 291),
                "the adjacent Android label remains inside the erasure patch");
        }
    }

    #[test]
    fn keeps_controls_on_both_edges_but_erases_the_separated_text() {
        let background = [230, 235, 240];
        let control = [80, 85, 90];
        let (bmp, width, height) = make_bmp(140, 64, |x, y| {
            if (23..41).contains(&y) && (x <= 31 || x >= 108) {
                control
            } else if (27..37).contains(&y) && (40..100).contains(&x) {
                [0, 0, 0]
            } else {
                background
            }
        });
        let bbox = BoundingBox { x: 30, y: 18, width: 80, height: 28 };
        let (b64, x, y, _, _) =
            build_erased_patch_png_with_rect(&bmp, width, height, bbox, &[]).unwrap();
        let patch = image::load_from_memory(&base64::engine::general_purpose::STANDARD
            .decode(b64).unwrap()).unwrap().to_rgb8();
        for cx in 30..110 {
            let expected = if cx <= 31 || cx >= 108 { control } else { background };
            assert_eq!(patch.get_pixel((cx - x) as u32, (32 - y) as u32).0, expected);
        }
    }

    #[test]
    fn detached_chromatic_edge_blocks_padding_even_with_a_clean_outer_strip() {
        let bbox = BoundingBox { x: 30, y: 20, width: 22, height: 20 };
        let (bmp, w, h) = make_bmp(100, 60, |x, y| {
            if x == 56 && (25..35).contains(&y) { [101, 14, 14] }
            else { [27, 27, 27] }
        });
        let (_, _, x1, _) = erased_patch_rect(bbox, w, h, &[], &bmp);
        assert_eq!(x1, 54, "preserve the color edge and its neighboring antialiasing column");
    }

    #[test]
    fn test_patch_follows_horizontal_gradient() {
        // Horizontal gradient 0..255 across the image, no text
        let (bmp, w, h) = make_bmp(120, 30, |x, _y| [(x * 2) as u8, (x * 2) as u8, (x * 2) as u8]);
        let bbox = BoundingBox { x: 40, y: 10, width: 40, height: 10 };
        let (b64, pw, _ph) = build_erased_patch_png(&bmp, w, h, bbox, &[]).unwrap();
        let img = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        )
        .unwrap()
        .to_rgba8();
        // Patch left edge ≈ pixel just left of the padded box; right edge ≈ just right
        let left = img.get_pixel(0, 5)[0] as i32;
        let right = img.get_pixel(pw - 1, 5)[0] as i32;
        assert!((right - left) > 60, "gradient should survive: l={} r={}", left, right);
        // And it should be roughly linear (mid ≈ average of the edges ±6)
        let mid = img.get_pixel(pw / 2, 5)[0] as i32;
        let expect = (left + right) / 2;
        assert!((mid - expect).abs() <= 6, "mid {} should ≈ {}", mid, expect);
    }

    #[test]
    fn test_password_dialog_back_button_does_not_gray_smear_android_row() {
        let source = image::load_from_memory(include_bytes!("../tests/fixtures/password_dialog_dense.png"))
            .unwrap().to_rgba8();
        let (bmp, w, h) = make_bmp(source.width(), source.height(), |x, y| {
            let p = source.get_pixel(x as u32, y as u32);
            [p[0], p[1], p[2]]
        });
        let bbox = BoundingBox { x: 33, y: 270, width: 150, height: 37 };
        let (x0, y0, _, _) = erased_patch_rect(bbox, w, h, &[], &bmp);
        let (b64, _, _) = build_erased_patch_png(&bmp, w, h, bbox, &[]).unwrap();
        let img = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        ).unwrap().to_rgba8();
        for x in [30, 40, 70, 110] {
            let p = img.get_pixel((x - x0) as u32, (283 - y0) as u32);
            assert!(p[0] > 220 && p[1] > 225 && p[2] > 230,
                "adjacent back button bled into erased row at x={x}: {p:?}");
        }
    }

    #[test]
    fn test_password_dialog_link_icon_does_not_tint_text_patch() {
        let source = image::load_from_memory(include_bytes!("../tests/fixtures/password_dialog_dense.png"))
            .unwrap().to_rgba8();
        let (bmp, w, h) = make_bmp(source.width(), source.height(), |x, y| {
            let p = source.get_pixel(x as u32, y as u32);
            [p[0], p[1], p[2]]
        });
        let bbox = BoundingBox { x: 36, y: 391, width: 305, height: 34 };
        let (x0, y0, _, _) = erased_patch_rect(bbox, w, h, &[], &bmp);
        let (b64, _, _) = build_erased_patch_png(&bmp, w, h, bbox, &[]).unwrap();
        let img = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        ).unwrap().to_rgba8();
        let source_bg = source.get_pixel(340, 407);
        let patch_bg = img.get_pixel((340 - x0) as u32, (407 - y0) as u32);
        for channel in 0..3 {
            assert!(source_bg[channel].abs_diff(patch_bg[channel]) <= 4,
                "link-icon fringe bled into text patch: source={source_bg:?}, patch={patch_bg:?}");
        }
    }

    #[test]
    fn test_patch_follows_steep_vertical_gradient_at_every_row() {
        let (bmp, w, h) = make_bmp(120, 100, |_x, y| {
            let shade = (y * 2 + 25) as u8;
            [shade, shade, shade]
        });
        let bbox = BoundingBox { x: 40, y: 30, width: 40, height: 40 };
        let (b64, _, _) = build_erased_patch_png(&bmp, w, h, bbox, &[]).unwrap();
        let img = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        ).unwrap().to_rgba8();
        let (_, top, _, _) = erased_patch_rect(bbox, w, h, &[], &bmp);
        for row in 0..img.height() {
            let expected = ((top + row as i32) * 2 + 25) as i32;
            let actual = img.get_pixel(img.width() / 2, row)[0] as i32;
            assert!((actual - expected).abs() <= 5,
                "vertical gradient lost at row {row}: expected {expected}, got {actual}");
        }
    }

    #[test]
    fn test_password_heading_real_background_remains_seamless() {
        let source = image::load_from_memory(include_bytes!("../tests/fixtures/password_heading_crop.png"))
            .unwrap().to_rgba8();
        let (bmp, w, h) = make_bmp(source.width(), source.height(), |x, y| {
            let p = source.get_pixel(x as u32, y as u32);
            [p[0], p[1], p[2]]
        });
        for bbox in [
            BoundingBox { x: 40, y: 67, width: 938, height: 50 },
            BoundingBox { x: 41, y: 133, width: 558, height: 50 },
        ] {
            let (b64, _, _) = build_erased_patch_png(&bmp, w, h, bbox, &[]).unwrap();
            let patch = image::load_from_memory_with_format(
                &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
                image::ImageFormat::Png,
            ).unwrap().to_rgba8();
            let (_, top, _, _) = erased_patch_rect(bbox, w, h, &[], &bmp);
            for row in 0..patch.height() {
                let actual = patch.get_pixel(patch.width() / 2, row);
                let background = source.get_pixel(1000, top as u32 + row);
                for channel in 0..3 {
                    assert!((actual[channel] as i32 - background[channel] as i32).abs() <= 12,
                        "real screenshot patch seam at y={} channel={}: {:?} vs {:?}",
                        top + row as i32, channel, actual, background);
                }
            }
        }
    }

    #[test]
    fn test_sample_text_color_finds_dark_ink_on_light_bg() {
        let (bmp, w, h) = make_bmp(100, 40, |x, y| {
            if (20..80).contains(&x) && (15..25).contains(&y) {
                [40, 44, 52]
            } else {
                [245, 245, 245]
            }
        });
        let c = sample_text_color(&bmp, w, h, BoundingBox { x: 20, y: 15, width: 60, height: 10 });
        assert!(c[0] < 100 && c[1] < 100 && c[2] < 100, "ink should be dark, got {:?}", c);
    }

    #[test]
    fn test_sample_text_color_no_ink_falls_back() {
        let (bmp, w, h) = make_bmp(80, 30, |_x, _y| [200, 200, 200]);
        let c = sample_text_color(&bmp, w, h, BoundingBox { x: 10, y: 10, width: 40, height: 8 });
        // Light bg -> dark fallback text colour
        assert!(c[0] < 80, "expected dark fallback, got {:?}", c);
    }

    #[test]
    fn test_patch_2d_coons_fusion_preserves_diagonal_and_radial_gradients() {
        // 1. 对角渐变：r = 30 + x, g = 40 + y, b = 50 + (x + y)/2，中间写入深色文字
        let bg_diag = |x: i32, y: i32| -> [u8; 3] {
            [(30 + x) as u8, (40 + y * 2) as u8, (50 + (x + y) / 2) as u8]
        };
        let (bmp_diag, w, h) = make_bmp(160, 80, |x, y| {
            if (40..120).contains(&x) && (28..48).contains(&y) {
                [10, 10, 10]
            } else {
                bg_diag(x, y)
            }
        });
        let bbox = BoundingBox { x: 40, y: 28, width: 80, height: 20 };
        let (b64, x0, y0, pw, ph) =
            build_erased_patch_png_with_rect(&bmp_diag, w, h, bbox, &[]).unwrap();
        let patch = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        )
        .unwrap()
        .to_rgba8();
        for (px_x, px_y) in [(pw / 4, ph / 2), (pw / 2, ph / 2), (pw * 3 / 4, ph / 2)] {
            let actual = patch.get_pixel(px_x, px_y);
            let expected = bg_diag(x0 + px_x as i32, y0 + px_y as i32);
            for ch in 0..3 {
                assert!(
                    actual[ch].abs_diff(expected[ch]) <= 6,
                    "对角渐变在 ({px_x},{px_y}) 通道 {ch} 偏移过大: actual={actual:?} expected={expected:?}"
                );
            }
        }

        // 2. 径向聚光渐变：中心 (100, 40) 最亮 (220)，水平两端较暗 (~90)，顶部/底部中心保持明亮 (~200)
        // 纯水平插值会把中间拉成暗带 (~90)，2D 四边反距离融合应保留中心高光 (>145)
        let bg_radial = |x: i32, y: i32| -> [u8; 3] {
            let dx = (x - 100) as f32 / 80.0;
            let dy = (y - 40) as f32 / 80.0;
            let v = (220.0 - 150.0 * (dx * dx + dy * dy)).clamp(30.0, 240.0) as u8;
            [v, v, v]
        };
        let (bmp_rad, rw, rh) = make_bmp(200, 80, |x, y| {
            if (36..164).contains(&x) && (30..50).contains(&y) {
                [15, 15, 15]
            } else {
                bg_radial(x, y)
            }
        });
        let rbox = BoundingBox { x: 36, y: 30, width: 128, height: 20 };
        let (rb64, _, _, rpw, rph) =
            build_erased_patch_png_with_rect(&bmp_rad, rw, rh, rbox, &[]).unwrap();
        let rpatch = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(rb64).unwrap(),
            image::ImageFormat::Png,
        )
        .unwrap()
        .to_rgba8();
        let center_v = rpatch.get_pixel(rpw / 2, rph / 2)[0];
        let edge_v = rpatch.get_pixel(0, rph / 2)[0];
        assert!(
            center_v > edge_v + 40 && center_v >= 145,
            "径向渐变中心应通过顶底双轴融合保留亮斑，center={} edge={}",
            center_v,
            edge_v
        );
    }

    #[test]
    fn test_sample_text_color_keeps_vivid_ui_colors_despite_antialiased_halos() {
        // 深底金色标题：框内 65% 为半透明抗锯齿灰金光晕 [110, 92, 40]，35% 为纯金核心笔画 [248, 200, 42]
        let (bmp_gold, w, h) = make_bmp(120, 44, |x, y| {
            if (20..100).contains(&x) && (12..32).contains(&y) {
                if (x - 20) % 3 == 0 {
                    [248, 200, 42] // 核心亮金笔画 (~33%)
                } else {
                    [110, 92, 40] // 抗锯齿半透明光晕 (~67%)
                }
            } else {
                [24, 26, 32]
            }
        });
        let gold = sample_text_color(&bmp_gold, w, h, BoundingBox { x: 20, y: 12, width: 80, height: 20 });
        assert!(
            gold[0] >= 220 && gold[1] >= 175 && gold[2] <= 70,
            "金色标题去光晕后应保留纯正金色，实际={:?}",
            gold
        );

        // 浅底红色报错：65% 粉灰抗锯齿边缘 + 35% 纯红核心笔画 [228, 42, 48]
        let (bmp_red, rw, rh) = make_bmp(120, 44, |x, y| {
            if (20..100).contains(&x) && (12..32).contains(&y) {
                if (x - 20) % 3 == 0 {
                    [228, 42, 48]
                } else {
                    [232, 145, 148]
                }
            } else {
                [242, 242, 244]
            }
        });
        let red = sample_text_color(&bmp_red, rw, rh, BoundingBox { x: 20, y: 12, width: 80, height: 20 });
        assert!(
            red[0] >= 200 && red[1] <= 75 && red[2] <= 75,
            "红色报错去光晕后应保留纯正红色，实际={:?}",
            red
        );
    }
}

#[cfg(test)]
mod ink_shrink_tests {
    use super::*;

    #[test]
    fn patch_never_extends_into_an_overlapping_neighbour_row() {
        // 密排两行：det 的 unclip 外扩让上下行的框在 x 与 y 上同时相交
        // （自身 y 20..46，邻行 y 42..68）。旧的 x_overlap && !y_overlap 判据
        // 在这种情况下完全不钳制，补丁向下 padding 会盖住整条邻行文字。
        let bmp = make_bmp_with_stripe(200, 100, 0, 0); // 干净白底，排除墨迹收缩干扰
        let self_box = BoundingBox { x: 20, y: 20, width: 150, height: 26 };
        let below = BoundingBox { x: 20, y: 42, width: 150, height: 26 };
        let (_, _, _, y1) = erased_patch_rect(self_box, 200, 100, &[below], &bmp);
        let self_bottom = self_box.y + self_box.height as i32;
        assert_eq!(
            y1, self_bottom,
            "补丁底边必须停在自身框底 {}，不得侵入邻行，得到 {}",
            self_bottom, y1
        );
    }

    #[test]
    fn patch_still_pads_away_from_a_distant_neighbour() {
        // 邻行足够远时 padding 保持完整（不被过度钳制）
        let bmp = make_bmp_with_stripe(200, 200, 0, 0);
        let self_box = BoundingBox { x: 20, y: 20, width: 150, height: 26 };
        let far_below = BoundingBox { x: 20, y: 150, width: 150, height: 26 };
        let (_, _, _, y1) = erased_patch_rect(self_box, 200, 200, &[far_below], &bmp);
        assert!(
            y1 > self_box.y + self_box.height as i32,
            "远处邻行不应压掉 padding，得到 y1={}",
            y1
        );
    }

    fn make_bmp_with_stripe(w: u32, h: u32, stripe_y0: i32, stripe_y1: i32) -> Vec<u8> {
        // 白底 + 指定行范围的深色"文字"条带
        let px_len = (w * h * 4) as usize;
        let mut bmp = vec![255u8; 54 + px_len];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&(w as i32).to_le_bytes());
        bmp[22..26].copy_from_slice(&(-(h as i32)).to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
        for y in stripe_y0.max(0)..=stripe_y1.min((h - 1) as i32) {
            for x in (10..(w - 10) as i32).step_by(3) {
                let idx = 54 + ((y as u32 * w + x as u32) * 4) as usize;
                if idx + 2 < bmp.len() {
                    bmp[idx] = 30; // B
                    bmp[idx + 1] = 30; // G
                    bmp[idx + 2] = 30; // R
                }
            }
        }
        bmp
    }

    #[test]
    fn patch_shrinks_before_unrecognized_text_above() {
        // 自身框 y 40..50;上方 y 20..26 有一条 OCR 漏检的文字
        let (bmp, w, h) = (make_bmp_with_stripe(200, 80, 20, 26), 200u32, 80u32);
        let bbox = BoundingBox { x: 30, y: 40, width: 100, height: 10 };
        let (x0, y0, _x1, _y1) = erased_patch_rect(bbox, w, h, &[], &bmp);
        // padding 默认会上探到 ~y=33;墨迹收缩后补丁顶必须不越过文字条带下缘
        assert!(y0 > 26, "补丁顶 {} 不应涂到上方漏检文字(条带 20..26)", y0);
        // 但仍保留自身框上方至少 1px 的抗锯齿余量
        assert!(y0 <= 39, "补丁顶 {} 应保留至少 1px 自身边距", y0);
        let _ = x0;
    }

    #[test]
    fn patch_keeps_full_pad_on_clean_background() {
        // 干净背景:padding 保持完整(不被误收缩)
        let (bmp, w, h) = (make_bmp_with_stripe(200, 80, -1, -2), 200u32, 80u32);
        let bbox = BoundingBox { x: 30, y: 40, width: 100, height: 10 };
        let (_, y0, _, y1) = erased_patch_rect(bbox, w, h, &[], &bmp);
        // pad_y = 2 + 10*0.12 ≈ 3 → 顶 37 底 53;断言没有收缩
        assert!(y0 <= 37, "干净背景上 padding 不应收缩,得到 y0={}", y0);
        assert!(y1 >= 53, "干净背景上 padding 不应收缩,得到 y1={}", y1);
    }

    #[test]
    fn dark_left_edge_box_falls_back_to_right_or_vertical_ambient_and_allows_tall_patch() {
        use base64::Engine;
        // 深色底 [20, 24, 28]，左侧紧贴图像左边缘 x=0，左侧列无采样像素
        let (bw, bh) = (180u32, 660u32);
        let mut bmp = vec![0u8; 54 + (bw * bh * 4) as usize];
        bmp[0] = b'B';
        bmp[1] = b'M';
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&(bw as i32).to_le_bytes());
        bmp[22..26].copy_from_slice(&(-(bh as i32)).to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
        for y in 0..bh {
            for x in 0..bw {
                let is_text = (2..60).contains(&x) && (20..620).contains(&y);
                let [b, g, r] = if is_text { [230u8, 230, 230] } else { [28u8, 24, 20] };
                let idx = 54 + ((y * bw + x) * 4) as usize;
                bmp[idx] = b;
                bmp[idx + 1] = g;
                bmp[idx + 2] = r;
                bmp[idx + 3] = 255;
            }
        }
        let bbox = BoundingBox { x: 0, y: 20, width: 60, height: 600 };
        let res = build_erased_patch_png_with_rect(&bmp, bw, bh, bbox, &[]);
        let (b64, _px, _py, pw, ph) = res.expect("高度 600px 且左贴边的深色区域应成功生成擦除补丁");
        assert!(ph >= 600);
        let img = image::load_from_memory_with_format(
            &base64::engine::general_purpose::STANDARD.decode(b64).unwrap(),
            image::ImageFormat::Png,
        )
        .unwrap()
        .to_rgba8();
        let mid = img.get_pixel(pw / 2, ph / 2);
        assert!(
            mid[0] < 60 && mid[1] < 60 && mid[2] < 60,
            "左边缘空采样不应回退成 [245,245,245] 白块，实际中心像素={:?}",
            mid
        );
    }
}
