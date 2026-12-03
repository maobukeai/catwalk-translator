pub use crate::models::{BoundingBox, ColorSample};

pub struct ColorSampler;

impl ColorSampler {
    pub fn sample_outer_ring_median(
        image_bytes: &[u8],
        width: u32,
        height: u32,
        border_px: u32,
    ) -> [u8; 3] {
        if image_bytes.is_empty() || width == 0 || height == 0 {
            return [0, 0, 0];
        }

        let total_pixels = (width as usize) * (height as usize);
        if image_bytes.len() < total_pixels * 4 {
            return [0, 0, 0];
        }

        let mut r_vals = Vec::new();
        let mut g_vals = Vec::new();
        let mut b_vals = Vec::new();

        let border = border_px.min(width).min(height).max(1);

        for y in 0..height {
            for x in 0..width {
                let is_outer_ring =
                    x < border || x >= width - border || y < border || y >= height - border;

                if is_outer_ring {
                    let idx = ((y * width + x) * 4) as usize;
                    // 输入是 32bpp BMP（BGRA 字节序），此前按 RGB 直读导致红蓝颠倒
                    r_vals.push(image_bytes[idx + 2]);
                    g_vals.push(image_bytes[idx + 1]);
                    b_vals.push(image_bytes[idx]);
                }
            }
        }

        if r_vals.is_empty() {
            return [0, 0, 0];
        }

        r_vals.sort_unstable();
        g_vals.sort_unstable();
        b_vals.sort_unstable();

        let mid = r_vals.len() / 2;
        let median_r = if r_vals.len() % 2 == 0 {
            ((r_vals[mid - 1] as u16 + r_vals[mid] as u16) / 2) as u8
        } else {
            r_vals[mid]
        };

        let median_g = if g_vals.len() % 2 == 0 {
            ((g_vals[mid - 1] as u16 + g_vals[mid] as u16) / 2) as u8
        } else {
            g_vals[mid]
        };

        let median_b = if b_vals.len() % 2 == 0 {
            ((b_vals[mid - 1] as u16 + b_vals[mid] as u16) / 2) as u8
        } else {
            b_vals[mid]
        };

        [median_r, median_g, median_b]
    }

    pub fn calc_perceived_brightness(r: u8, g: u8, b: u8) -> f64 {
        0.299 * (r as f64) + 0.587 * (g as f64) + 0.114 * (b as f64)
    }

    pub fn decide_text_color(brightness: f64) -> String {
        if brightness < 128.0 {
            "#FFFFFF".to_string()
        } else {
            "#000000".to_string()
        }
    }
}

impl ColorSampler {
    /// Sample the outer-ring border pixels of `bbox` from the full desktop BMP
    /// (the BMP includes the 54-byte file+DIB header, so pixel data starts at byte 54).
    /// `full_w` / `full_h` are the BMP canvas dimensions in physical pixels.
    pub fn sample_from_full_bmp(
        full_bmp: &[u8],
        full_w: u32,
        full_h: u32,
        bbox: crate::models::BoundingBox,
        border_px: u32,
    ) -> [u8; 3] {
        const HEADER: usize = 54;
        if full_bmp.len() < HEADER || full_w == 0 || full_h == 0 {
            return [30, 32, 38]; // default dark bg
        }

        let pixels = &full_bmp[HEADER..];
        let px = bbox.x.max(0) as u32;
        let py = bbox.y.max(0) as u32;
        let pw = bbox.width.min(full_w.saturating_sub(px)).max(1);
        let ph = bbox.height.min(full_h.saturating_sub(py)).max(1);
        let pad = border_px.max(1);

        let mut r_vals: Vec<u8> = Vec::new();
        let mut g_vals: Vec<u8> = Vec::new();
        let mut b_vals: Vec<u8> = Vec::new();

        // Sample the outer ring (1..=pad pixels *outside* bbox) first so tight
        // ink-shrunk OCR boxes do not contaminate the background with glyph strokes.
        let x0 = px.saturating_sub(pad);
        let y0 = py.saturating_sub(pad);
        let x1 = (px + pw + pad).min(full_w);
        let y1 = (py + ph + pad).min(full_h);
        for abs_y in y0..y1 {
            for abs_x in x0..x1 {
                if abs_x >= px && abs_x < px + pw && abs_y >= py && abs_y < py + ph {
                    continue;
                }
                let idx = ((abs_y * full_w + abs_x) * 4) as usize;
                if idx + 2 >= pixels.len() {
                    continue;
                }
                b_vals.push(pixels[idx]);
                g_vals.push(pixels[idx + 1]);
                r_vals.push(pixels[idx + 2]);
            }
        }

        // Fallback to inner border only if the bbox spans the entire canvas.
        if r_vals.is_empty() {
            let border = border_px.min(pw / 2).min(ph / 2).max(1);
            for dy in 0..ph {
                for dx in 0..pw {
                    let is_edge = dx < border || dx >= pw - border || dy < border || dy >= ph - border;
                    if !is_edge {
                        continue;
                    }
                    let abs_x = px + dx;
                    let abs_y = py + dy;
                    if abs_x >= full_w || abs_y >= full_h {
                        continue;
                    }
                    let idx = ((abs_y * full_w + abs_x) * 4) as usize;
                    if idx + 2 >= pixels.len() {
                        continue;
                    }
                    b_vals.push(pixels[idx]);
                    g_vals.push(pixels[idx + 1]);
                    r_vals.push(pixels[idx + 2]);
                }
            }
        }

        if r_vals.is_empty() {
            return [30, 32, 38];
        }

        [
            Self::trimmed_channel_median(&mut r_vals),
            Self::trimmed_channel_median(&mut g_vals),
            Self::trimmed_channel_median(&mut b_vals),
        ]
    }

    /// 截尾中值：先取初始中位数，再剔除最偏离中值的 20% 极值像素后再取中位，
    /// 防止外环单侧紧邻高对比度图标或边框时污染采样背景色。
    fn trimmed_channel_median(vals: &mut [u8]) -> u8 {
        if vals.is_empty() {
            return 0;
        }
        vals.sort_unstable();
        let n = vals.len();
        if n < 5 {
            return vals[n / 2];
        }
        let med = vals[n / 2];
        let drop_count = n / 5;
        let mut lo = 0usize;
        let mut hi = n - 1;
        for _ in 0..drop_count {
            if lo >= hi {
                break;
            }
            let d_lo = med.abs_diff(vals[lo]);
            let d_hi = vals[hi].abs_diff(med);
            if d_hi >= d_lo {
                hi -= 1;
            } else {
                lo += 1;
            }
        }
        let slice = &vals[lo..=hi];
        slice[slice.len() / 2]
    }
}

#[cfg(test)]
mod tests {
    use super::ColorSampler;
    use crate::models::BoundingBox;

    fn make_solid_bmp_with_inner_text(w: u32, h: u32, bbox: BoundingBox, bg_rgb: [u8; 3], fg_rgb: [u8; 3]) -> Vec<u8> {
        let mut bmp = vec![0u8; 54 + (w * h * 4) as usize];
        bmp[0..2].copy_from_slice(b"BM");
        for y in 0..h {
            for x in 0..w {
                let inside = (x as i32) >= bbox.x
                    && (x as i32) < bbox.x + bbox.width as i32
                    && (y as i32) >= bbox.y
                    && (y as i32) < bbox.y + bbox.height as i32;
                let rgb = if inside { fg_rgb } else { bg_rgb };
                let idx = 54 + ((y * w + x) * 4) as usize;
                bmp[idx] = rgb[2];
                bmp[idx + 1] = rgb[1];
                bmp[idx + 2] = rgb[0];
                bmp[idx + 3] = 255;
            }
        }
        bmp
    }

    #[test]
    fn sampler_prefers_outer_ring_over_tight_inner_glyphs_and_handles_1px_canvas() {
        let bbox = BoundingBox { x: 10, y: 10, width: 20, height: 10 };
        let bmp = make_solid_bmp_with_inner_text(50, 40, bbox, [24, 32, 48], [240, 240, 240]);
        let sampled = ColorSampler::sample_from_full_bmp(&bmp, 50, 40, bbox, 4);
        assert_eq!(sampled, [24, 32, 48], "紧贴字迹的框必须优先取外圈干净底色");

        // 极端 1x1 画布不除零/越界崩溃
        let tiny_box = BoundingBox { x: 0, y: 0, width: 1, height: 1 };
        let tiny_bmp = make_solid_bmp_with_inner_text(1, 1, tiny_box, [12, 34, 56], [12, 34, 56]);
        let tiny_sampled = ColorSampler::sample_from_full_bmp(&tiny_bmp, 1, 1, tiny_box, 4);
        assert_eq!(tiny_sampled, [12, 34, 56]);
    }

    #[test]
    fn sampler_trimmed_median_rejects_one_sided_high_contrast_icon() {
        // 80×50 画布：深色微渐变背景 [26..36, 30..40, 38..48]，但文本框左侧外环紧邻一块高对比纯白图标 [252,252,252]
        let bbox = BoundingBox { x: 24, y: 16, width: 32, height: 18 };
        let w = 80u32;
        let h = 50u32;
        let mut bmp = vec![0u8; 54 + (w * h * 4) as usize];
        bmp[0..2].copy_from_slice(b"BM");
        for y in 0..h {
            for x in 0..w {
                let is_icon = x >= 18 && x < 24 && y >= 12 && y < 38;
                let rgb = if is_icon {
                    [252u8, 252, 252]
                } else {
                    let delta = (x % 10) as u8;
                    [26 + delta, 30 + delta, 38 + delta]
                };
                let idx = 54 + ((y * w + x) * 4) as usize;
                bmp[idx] = rgb[2];
                bmp[idx + 1] = rgb[1];
                bmp[idx + 2] = rgb[0];
                bmp[idx + 3] = 255;
            }
        }
        let sampled = ColorSampler::sample_from_full_bmp(&bmp, w, h, bbox, 4);
        assert!(
            sampled[0] <= 38 && sampled[1] <= 42 && sampled[2] <= 50,
            "外环单侧高对比图标不应把背景中位色拉偏，实际={:?}",
            sampled
        );
    }
}
