use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

/// 用户自定义专业术语词条
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserGlossaryEntry {
    pub id: String,
    pub source: String,
    pub target: String,
    #[serde(default = "default_category")]
    pub category: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default = "default_timestamp")]
    pub created_at: u64,
}

fn default_category() -> String {
    "通用".to_string()
}

fn default_timestamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 术语导入统计摘要
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlossaryImportSummary {
    pub total_parsed: usize,
    pub added: usize,
    pub updated: usize,
    pub skipped: usize,
    pub total_after: usize,
}

/// 全局常驻自定义术语库缓存
pub struct GlossaryStore {
    file_path: PathBuf,
    entries: RwLock<Vec<UserGlossaryEntry>>,
}

// Older CSV/TXT imports reused IDs starting at term-1 for every file.
fn ensure_unique_ids(entries: &mut [UserGlossaryEntry]) {
    let mut reserved: HashSet<String> = entries.iter().map(|e| e.id.clone()).collect();
    let mut seen = HashSet::new();
    let mut next = 1;
    for entry in entries {
        if !entry.id.trim().is_empty() && seen.insert(entry.id.clone()) {
            continue;
        }
        loop {
            let id = format!("term-{next}");
            next += 1;
            if reserved.insert(id.clone()) {
                entry.id = id;
                break;
            }
        }
    }
}

impl GlossaryStore {
    pub fn new(config_dir: &Path) -> Self {
        let file_path = config_dir.join("custom_glossary.json");
        let mut initial_entries = if file_path.exists() {
            fs::read_to_string(&file_path)
                .ok()
                .and_then(|json| serde_json::from_str::<Vec<UserGlossaryEntry>>(&json).ok())
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        ensure_unique_ids(&mut initial_entries);
        Self {
            file_path,
            entries: RwLock::new(initial_entries),
        }
    }

    /// 获取所有自定义术语列表
    pub fn get_all(&self) -> Vec<UserGlossaryEntry> {
        self.entries.read().unwrap().clone()
    }

    /// 转换为翻译管线使用的 (source, target) 对
    pub fn get_pairs(&self) -> Vec<(String, String)> {
        self.entries
            .read()
            .unwrap()
            .iter()
            .filter(|e| !e.source.trim().is_empty() && !e.target.trim().is_empty())
            .map(|e| (e.source.trim().to_string(), e.target.trim().to_string()))
            .collect()
    }

    /// 持久化写盘
    fn save_to_disk(&self, list: &[UserGlossaryEntry]) -> Result<(), String> {
        crate::persistence::write_json(&self.file_path, list)
    }

    /// 导入术语（支持 merge 合并增量 或 replace 全量覆盖）
    pub fn import_entries(&self, new_entries: Vec<UserGlossaryEntry>, mode: &str) -> Result<GlossaryImportSummary, String> {
        let mut current = self.entries.write().map_err(|e| e.to_string())?;
        let replacing = mode == "replace";
        let mut guard = if replacing { Vec::new() } else { current.clone() };
        let mut positions: HashMap<String, usize> = guard.iter().enumerate()
            .map(|(idx, e)| (e.source.trim().to_lowercase(), idx)).collect();
        let total_parsed = new_entries.len();
        let mut added = 0;
        let mut updated = 0;
        let mut skipped = 0;

        for item in new_entries {
            let source = item.source.trim().to_lowercase();
            if source.is_empty() || item.target.trim().is_empty() {
                skipped += 1;
                continue;
            }
            if let Some(&idx) = positions.get(&source) {
                let existing = &mut guard[idx];
                if replacing || (existing.target == item.target
                    && (item.category.trim().is_empty() || existing.category == item.category)
                    && (item.note.is_none() || existing.note == item.note)) {
                    skipped += 1;
                    continue;
                }
                existing.target = item.target;
                if !item.category.trim().is_empty() {
                    existing.category = item.category;
                }
                if item.note.is_some() {
                    existing.note = item.note;
                }
                updated += 1;
            } else {
                positions.insert(source, guard.len());
                guard.push(item);
                added += 1;
            }
        }
        ensure_unique_ids(&mut guard);
        self.save_to_disk(&guard)?;
        let total_after = guard.len();
        *current = guard;

        Ok(GlossaryImportSummary {
            total_parsed,
            added,
            updated,
            skipped,
            total_after,
        })
    }

    /// 单条添加或更新
    pub fn upsert_entry(&self, mut entry: UserGlossaryEntry) -> Result<(), String> {
        let mut current = self.entries.write().map_err(|e| e.to_string())?;
        let mut guard = current.clone();
        let source = entry.source.trim().to_lowercase();
        if source.is_empty() || entry.target.trim().is_empty() {
            return Err("原词和译文不能为空".into());
        }
        let by_id = guard.iter().position(|e| e.id == entry.id);
        let by_source = guard.iter().position(|e| e.source.trim().to_lowercase() == source);
        if by_id.is_some() && by_source.is_some() && by_id != by_source {
            return Err("该原词已存在，请修改原词或编辑已有词条".into());
        }
        if let Some(idx) = by_id.or(by_source) {
            entry.id = guard[idx].id.clone();
            guard[idx] = entry;
        } else {
            guard.push(entry);
            ensure_unique_ids(&mut guard);
        }
        self.save_to_disk(&guard)?;
        *current = guard;
        Ok(())
    }

    /// 删除单条
    pub fn delete_entry(&self, id: &str) -> Result<bool, String> {
        let mut current = self.entries.write().map_err(|e| e.to_string())?;
        let mut guard = current.clone();
        let init_len = guard.len();
        guard.retain(|e| e.id != id);
        let removed = guard.len() < init_len;
        if removed {
            self.save_to_disk(&guard)?;
            *current = guard;
        }
        Ok(removed)
    }

    /// 清空全部
    pub fn clear_all(&self) -> Result<(), String> {
        let mut guard = self.entries.write().map_err(|e| e.to_string())?;
        self.save_to_disk(&[])?;
        guard.clear();
        Ok(())
    }
}

/// 识别表头列名映射：(source_col, target_col, category_col, note_col)
fn detect_glossary_columns(
    raw_headers: &[String],
) -> Option<(usize, usize, Option<usize>, Option<usize>)> {
    let headers: Vec<String> = raw_headers
        .iter()
        .map(|s| {
            s.trim()
                .trim_matches('*')
                .trim_matches('`')
                .trim()
                .to_lowercase()
        })
        .collect();
    let column = |aliases: &[&str]| headers.iter().position(|h| aliases.contains(&h.as_str()));
    let source_header = column(&[
        "原词", "原文", "英文", "源语言", "术语", "source", "english", "en", "term", "key",
    ]);
    let target_header = column(&[
        "译文", "翻译", "中文", "目标语言", "target", "translation", "chinese", "zh", "value",
    ]);
    if let (Some(src), Some(tgt)) = (source_header, target_header) {
        if src != tgt {
            return Some((
                src,
                tgt,
                column(&["分类", "类别", "标签", "领域", "category", "tag", "domain"]),
                column(&["备注", "说明", "注释", "note", "notes", "comment", "context", "remark"]),
            ));
        }
    }
    None
}

/// 将单行 GFM Markdown 表格拆分为各单元格（自动剥离首尾 `|` 并裁剪空白）
fn split_markdown_table_cells(line: &str) -> Option<Vec<String>> {
    let trimmed = line.trim();
    if !trimmed.contains('|') {
        return None;
    }
    let inner = trimmed
        .strip_prefix('|')
        .unwrap_or(trimmed);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    let cells: Vec<String> = inner.split('|').map(|c| c.trim().to_string()).collect();
    if cells.len() >= 2 {
        Some(cells)
    } else {
        None
    }
}

/// 判断是否为 GFM Markdown 表格对齐分隔行（如 `|---|---|`、`|:---|---:|`、`---|---`）
fn is_markdown_separator_row(cells: &[String]) -> bool {
    if cells.len() < 2 {
        return false;
    }
    let mut has_dash_cell = false;
    for cell in cells {
        let trimmed = cell.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed.contains('-') || !trimmed.chars().all(|c| c == '-' || c == ':') {
            return false;
        }
        has_dash_cell = true;
    }
    has_dash_cell
}

fn is_markdown_table_content(content: &str) -> bool {
    let mut pipe_lines = 0usize;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        if line.starts_with('|') && line.matches('|').count() >= 2 {
            return true;
        }
        if let Some(cells) = split_markdown_table_cells(line) {
            if is_markdown_separator_row(&cells) {
                return true;
            }
            if !line.contains('\t') && !line.contains(',') && cells.len() >= 2 {
                pipe_lines += 1;
            }
        }
    }
    pipe_lines >= 1
}

fn is_arrow_glossary_content(content: &str) -> bool {
    const ARROWS: [&str; 4] = ["->", "→", "=>", "➔"];
    let mut matched = false;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        if line.contains('\t') {
            return false;
        }
        if ARROWS.iter().any(|sep| line.contains(sep)) {
            let first_comma = line.find(',');
            let first_arrow = ARROWS.iter().filter_map(|sep| line.find(sep)).min();
            if first_comma.is_none() || first_arrow < first_comma {
                matched = true;
                continue;
            }
            return false;
        }
        if line.contains(',') {
            return false;
        }
    }
    matched
}

/// 解析 CSV / TSV 文本为术语词条列表（亦原生兼容 GFM Markdown 表格与箭头分隔词条）
pub fn parse_csv_or_tsv(content: &str) -> Vec<UserGlossaryEntry> {
    let mut entries = Vec::new();
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return entries;
    }

    if is_markdown_table_content(trimmed) || is_arrow_glossary_content(trimmed) {
        return parse_txt_glossary(content);
    }

    // 自动判断分隔符是逗号还是制表符
    let first_line = trimmed.lines().next().unwrap_or("");
    let delimiter = if first_line.contains('\t') { b'\t' } else { b',' };

    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(false)
        .delimiter(delimiter)
        .flexible(true)
        .trim(csv::Trim::All)
        .from_reader(content.as_bytes());

    let mut records = rdr.records().peekable();
    let first = match records.peek() {
        Some(Ok(row)) => row,
        _ => return entries,
    };
    let raw_headers: Vec<String> = first.iter().map(|s| s.to_string()).collect();
    let (col_source, col_target, col_category, col_note) =
        if let Some(cols) = detect_glossary_columns(&raw_headers) {
            records.next();
            cols
        } else {
            (0, 1, Some(2), Some(3))
        };

    for record in records.flatten() {
        let src = record.get(col_source).unwrap_or("").trim();
        let tgt = record.get(col_target).unwrap_or("").trim();
        if src.is_empty() || tgt.is_empty() {
            continue;
        }

        let cat = col_category.and_then(|idx| record.get(idx)).map(|s| s.trim()).unwrap_or("");
        let final_cat = if cat.is_empty() { "通用" } else { cat };

        let note = col_note.and_then(|idx| record.get(idx)).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());

        entries.push(UserGlossaryEntry {
            id: format!("term-{}", entries.len() + 1),
            source: src.to_string(),
            target: tgt.to_string(),
            category: final_cat.to_string(),
            note,
            created_at: default_timestamp(),
        });
    }

    entries
}

/// 解析 TXT / Markdown 自由文本格式
/// 支持：GFM Markdown 表格（`| 原词 | 译文 | 分类 | 备注 |`）、箭头分隔（`->` / `→` / `=>` / `➔`）、
/// 等号/冒号/制表符分隔（`==` / `=` / `:` / `：` / `\t`）
pub fn parse_txt_glossary(content: &str) -> Vec<UserGlossaryEntry> {
    let mut entries = Vec::new();
    let separators = ["==", "=>", "->", "→", "➔", "=", ":", "：", "\t"];
    let mut in_md_table = false;
    let mut md_cols: (usize, usize, Option<usize>, Option<usize>) = (0, 1, Some(2), Some(3));

    for line in content.lines() {
        let l = line.trim();
        if l.is_empty() {
            in_md_table = false;
            md_cols = (0, 1, Some(2), Some(3));
            continue;
        }
        if l.starts_with('#') || l.starts_with("//") {
            continue;
        }

        // 1. 优先识别 GFM Markdown 表格行
        let has_higher_sep = separators.iter().any(|&sep| l.contains(sep));
        let looks_like_md_row = (l.starts_with('|') && l.matches('|').count() >= 2)
            || (l.contains('|') && (in_md_table || !has_higher_sep));

        if looks_like_md_row {
            if let Some(cells) = split_markdown_table_cells(l) {
                if is_markdown_separator_row(&cells) {
                    in_md_table = true;
                    continue;
                }
                if let Some(detected_cols) = detect_glossary_columns(&cells) {
                    in_md_table = true;
                    md_cols = detected_cols;
                    continue;
                }
                in_md_table = true;
                let (col_src, col_tgt, col_cat, col_note) = md_cols;
                let src = cells.get(col_src).map(|s| s.trim()).unwrap_or("");
                let tgt = cells.get(col_tgt).map(|s| s.trim()).unwrap_or("");
                if !src.is_empty() && !tgt.is_empty() {
                    let cat = col_cat
                        .and_then(|idx| cells.get(idx))
                        .map(|s| s.trim())
                        .unwrap_or("");
                    let final_cat = if cat.is_empty() { "通用" } else { cat };
                    let note = col_note
                        .and_then(|idx| cells.get(idx))
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    entries.push(UserGlossaryEntry {
                        id: format!("term-{}", entries.len() + 1),
                        source: src.to_string(),
                        target: tgt.to_string(),
                        category: final_cat.to_string(),
                        note,
                        created_at: default_timestamp(),
                    });
                }
                continue;
            }
        }

        in_md_table = false;
        md_cols = (0, 1, Some(2), Some(3));

        // 2. 箭头 / 等号 / 冒号 / 制表符分隔行
        let mut matched_sep = None;
        for &sep in &separators {
            if l.contains(sep) {
                matched_sep = Some(sep);
                break;
            }
        }

        if let Some(sep) = matched_sep {
            let parts: Vec<&str> = l.splitn(2, sep).collect();
            if parts.len() == 2 {
                let src = parts[0].trim();
                let tgt = parts[1].trim();
                if !src.is_empty() && !tgt.is_empty() {
                    entries.push(UserGlossaryEntry {
                        id: format!("term-{}", entries.len() + 1),
                        source: src.to_string(),
                        target: tgt.to_string(),
                        category: "通用".to_string(),
                        note: None,
                        created_at: default_timestamp(),
                    });
                }
            }
        }
    }

    entries
}

/// 生成标准导出 CSV 文本
pub fn export_to_csv(entries: &[UserGlossaryEntry]) -> String {
    let mut wtr = csv::WriterBuilder::new().from_writer(vec![]);
    let _ = wtr.write_record(["原词", "译文", "分类", "备注"]);
    for e in entries {
        let _ = wtr.write_record([
            &e.source,
            &e.target,
            &e.category,
            e.note.as_deref().unwrap_or(""),
        ]);
    }
    String::from_utf8(wtr.into_inner().unwrap_or_default()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imported_terms_keep_their_identity_across_files_and_edits() {
        let dir = tempfile::tempdir().unwrap();
        let store = GlossaryStore::new(dir.path());
        let csv = parse_csv_or_tsv("Render,渲染\nBlend,混合");
        assert_eq!(csv.len(), 2);
        store.import_entries(csv, "merge").unwrap();
        store.import_entries(parse_txt_glossary("Scene => 场景"), "merge").unwrap();
        let items = store.get_all();
        assert_eq!(items[2].target, "场景");
        assert_ne!(items[2].id, items[0].id);

        let mut renamed = items[0].clone();
        renamed.source = "Rendering".into();
        store.upsert_entry(renamed.clone()).unwrap();
        renamed.source = "Blend".into();
        assert!(store.upsert_entry(renamed).is_err());
        store.delete_entry(&items[2].id).unwrap();
        let remaining = GlossaryStore::new(dir.path()).get_all();
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining[0].source, "Rendering");
    }

    #[test]
    fn previously_saved_duplicate_ids_are_repaired_before_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let mut entries = parse_csv_or_tsv("source,target\nA,甲\nB,乙\nC,丙");
        entries[1].id = entries[0].id.clone();
        crate::persistence::write_json(&dir.path().join("custom_glossary.json"), &entries).unwrap();
        let store = GlossaryStore::new(dir.path());
        let repaired = store.get_all();
        assert_ne!(repaired[0].id, repaired[1].id);
        assert_eq!(repaired[2].id, entries[2].id);
        store.delete_entry(&repaired[1].id).unwrap();
        assert_eq!(store.get_all(), vec![entries[0].clone(), entries[2].clone()]);
    }

    #[test]
    fn test_parse_csv_with_headers() {
        let csv_data = "原词,译文,分类,备注\nSubsurface Scattering,次表面散射,3D/CG,材质参数\nRoughness,粗糙度,PBR,\n";
        let items = parse_csv_or_tsv(csv_data);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].source, "Subsurface Scattering");
        assert_eq!(items[0].target, "次表面散射");
        assert_eq!(items[0].category, "3D/CG");
        assert_eq!(items[0].note.as_deref(), Some("材质参数"));
        assert_eq!(items[1].source, "Roughness");
        assert_eq!(items[1].target, "粗糙度");
        assert_eq!(items[1].note, None);
    }

    #[test]
    fn test_parse_tsv_without_headers() {
        let tsv_data = "Normal Map\t法线贴图\t贴图\nAmbient Occlusion\t环境光遮蔽\n";
        let items = parse_csv_or_tsv(tsv_data);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].source, "Normal Map");
        assert_eq!(items[0].target, "法线贴图");
        assert_eq!(items[0].category, "贴图");
        assert_eq!(items[1].source, "Ambient Occlusion");
        assert_eq!(items[1].target, "环境光遮蔽");
        assert_eq!(items[1].category, "通用");
    }

    #[test]
    fn test_parse_txt_glossary() {
        let txt_data = "# 游戏术语表\nHP = 生命值\nMP = 魔法值\nCritical Strike -> 暴击\n// 忽略注释\nCooldown : 冷却时间\n";
        let items = parse_txt_glossary(txt_data);
        assert_eq!(items.len(), 4);
        assert_eq!(items[0].source, "HP");
        assert_eq!(items[0].target, "生命值");
        assert_eq!(items[2].source, "Critical Strike");
        assert_eq!(items[2].target, "暴击");
        assert_eq!(items[3].source, "Cooldown");
        assert_eq!(items[3].target, "冷却时间");
    }

    #[test]
    fn test_store_merge_and_replace() {
        let tmp_dir = tempfile::tempdir().unwrap();
        let store = GlossaryStore::new(tmp_dir.path());

        let entries = vec![
            UserGlossaryEntry {
                id: "1".into(),
                source: "Albedo".into(),
                target: "反照率".into(),
                category: "CG".into(),
                note: None,
                created_at: 0,
            },
            UserGlossaryEntry {
                id: "2".into(),
                source: "Metallic".into(),
                target: "金属度".into(),
                category: "CG".into(),
                note: None,
                created_at: 0,
            },
        ];

        let res = store.import_entries(entries, "merge").unwrap();
        assert_eq!(res.added, 2);
        assert_eq!(store.get_all().len(), 2);

        // 重复导入
        let duplicate = vec![UserGlossaryEntry {
            id: "3".into(),
            source: "Albedo".into(),
            target: "反照率 (基础色)".into(),
            category: "CG".into(),
            note: None,
            created_at: 0,
        }];
        let res2 = store.import_entries(duplicate, "merge").unwrap();
        assert_eq!(res2.updated, 1);
        assert_eq!(store.get_all().len(), 2);
        assert_eq!(store.get_all()[0].target, "反照率 (基础色)");

        let _ = store.clear_all();
    }

    #[test]
    fn test_parse_markdown_table_glossary() {
        let md_table = r#"
# Blender 常用术语
| 原词 | 译文 | 分类 | 备注 |
| :--- | :--- | :---: | ---: |
| Principled BSDF | 原理化 BSDF | Blender | 主着色器 |
| Roughness | 粗糙度 | PBR | |
| Ambient Occlusion | 环境光遮蔽 | | |
"#;
        // Both parse_txt_glossary and parse_csv_or_tsv must parse GFM Markdown tables cleanly
        for items in [parse_txt_glossary(md_table), parse_csv_or_tsv(md_table)] {
            assert_eq!(items.len(), 3);
            assert_eq!(items[0].source, "Principled BSDF");
            assert_eq!(items[0].target, "原理化 BSDF");
            assert_eq!(items[0].category, "Blender");
            assert_eq!(items[0].note.as_deref(), Some("主着色器"));

            assert_eq!(items[1].source, "Roughness");
            assert_eq!(items[1].target, "粗糙度");
            assert_eq!(items[1].category, "PBR");
            assert_eq!(items[1].note, None);

            assert_eq!(items[2].source, "Ambient Occlusion");
            assert_eq!(items[2].target, "环境光遮蔽");
            assert_eq!(items[2].category, "通用");
            assert_eq!(items[2].note, None);
        }

        // English headers + reordered columns + compact separator row
        let md_reordered = "| Source | Category | Target |\n|---|---|---|\n| Albedo | PBR | 反照率 |\n";
        let reordered = parse_csv_or_tsv(md_reordered);
        assert_eq!(reordered.len(), 1);
        assert_eq!(reordered[0].source, "Albedo");
        assert_eq!(reordered[0].target, "反照率");
        assert_eq!(reordered[0].category, "PBR");
    }

    #[test]
    fn test_parse_arrow_separated_glossary() {
        let arrow_data = "\
Subsurface Scattering -> 次表面散射
Roughness → 粗糙度
Metallic => 金属度
";
        for items in [parse_txt_glossary(arrow_data), parse_csv_or_tsv(arrow_data)] {
            assert_eq!(items.len(), 3);
            assert_eq!(items[0].source, "Subsurface Scattering");
            assert_eq!(items[0].target, "次表面散射");
            assert_eq!(items[1].source, "Roughness");
            assert_eq!(items[1].target, "粗糙度");
            assert_eq!(items[2].source, "Metallic");
            assert_eq!(items[2].target, "金属度");
        }
    }
}
