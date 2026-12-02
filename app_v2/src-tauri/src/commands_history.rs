//! 生词本历史与截图翻译会话命令(含 Anki 导出)。
use crate::commands::{save_capture_sessions_file, save_history_file, AppState};
use crate::models::{CaptureSession, HistoryItem};
use tauri::State;

/// 划词回放会话最大上限（从 50 场扩容至 200 场）
pub const MAX_CAPTURE_SESSIONS: usize = 200;

/// 生词本与查词历史最大上限（从 200 条大幅解封扩容至 2000 条）
pub const MAX_HISTORY_CAPACITY: usize = 2000;

fn insert_history(history: &mut Vec<HistoryItem>, mut item: HistoryItem) {
    // A quick lookup and the main translator can save the same word concurrently.
    if let Some(existing) = history.iter().find(|entry| entry.original == item.original) {
        item.id = existing.id.clone();
    }
    history.retain(|entry| {
        if entry.original == item.original {
            item.is_favorite |= entry.is_favorite;
            false
        } else {
            entry.id != item.id
        }
    });
    history.insert(0, item);

    // Evict the oldest temporary queries first. Explicitly saved words stay in the vocabulary.
    if history.len() > MAX_HISTORY_CAPACITY {
        let favorites = history.iter().filter(|entry| entry.is_favorite).count();
        let mut temporary_slots = MAX_HISTORY_CAPACITY.saturating_sub(favorites);
        history.retain(|entry| {
            if entry.is_favorite { return true; }
            if temporary_slots == 0 { return false; }
            temporary_slots -= 1;
            true
        });
    }
}

/// Persist a capture-translation session (id-deduped, newest first, capped at 200)
/// so it can be replayed later from the vocabulary/history view.
#[tauri::command]
pub async fn cmd_save_capture_session(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    session: CaptureSession,
) -> Result<(), String> {
    if session.blocks.is_empty() {
        return Ok(());
    }
    let mut guard = state
        .capture_sessions
        .lock()
        .map_err(|e| format!("Failed to lock capture sessions: {}", e))?;
    let mut lock = guard.clone();
    lock.retain(|s| s.id != session.id);
    lock.insert(0, session);
    lock.truncate(MAX_CAPTURE_SESSIONS);
    save_capture_sessions_file(&app_handle, &lock)?;
    *guard = lock;
    Ok(())
}

#[tauri::command]
pub async fn cmd_get_capture_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<CaptureSession>, String> {
    let lock = state
        .capture_sessions
        .lock()
        .map_err(|e| format!("Failed to lock capture sessions: {}", e))?;
    Ok(lock.clone())
}

#[tauri::command]
pub async fn cmd_clear_capture_sessions(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut guard = state
        .capture_sessions
        .lock()
        .map_err(|e| format!("Failed to lock capture sessions: {}", e))?;
    let mut lock = guard.clone();
    lock.clear();
    save_capture_sessions_file(&app_handle, &[])?;
    *guard = lock;
    Ok(())
}

#[tauri::command]
pub async fn cmd_get_history(state: State<'_, AppState>) -> Result<Vec<HistoryItem>, String> {
    let lock = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    Ok(lock.clone())
}

#[tauri::command]
pub async fn cmd_add_history(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    item: HistoryItem,
) -> Result<(), String> {
    let mut guard = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    let mut lock = guard.clone();
    insert_history(&mut lock, item);
    save_history_file(&app_handle, &lock)?;
    *guard = lock;
    Ok(())
}

#[tauri::command]
pub async fn cmd_toggle_favorite(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<bool, String> {
    let mut guard = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    let mut lock = guard.clone();
    for item in lock.iter_mut() {
        if item.id == id {
            item.is_favorite = !item.is_favorite;
            let fav = item.is_favorite;
            save_history_file(&app_handle, &lock)?;
            *guard = lock;
            return Ok(fav);
        }
    }
    Err("Item not found".to_string())
}

#[tauri::command]
pub async fn cmd_delete_history(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let mut guard = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    let mut lock = guard.clone();
    lock.retain(|item| item.id != id);
    save_history_file(&app_handle, &lock)?;
    *guard = lock;
    Ok(())
}

#[tauri::command]
pub async fn cmd_clear_history(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut guard = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    let mut lock = guard.clone();
    lock.clear();
    save_history_file(&app_handle, &lock)?;
    *guard = lock;
    Ok(())
}

/// 仅清空未收藏的临时查询历史，完整保留用户收藏的所有生词本资产 (⭐)
#[tauri::command]
pub async fn cmd_clear_unfavorited_history(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    let mut guard = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    let mut lock = guard.clone();
    let before_len = lock.len();
    lock.retain(|item| item.is_favorite);
    let removed = before_len - lock.len();
    save_history_file(&app_handle, &lock)?;
    *guard = lock;
    Ok(removed)
}

/// 批量删除指定 ID 列表的历史/生词条目（原子写盘）
#[tauri::command]
pub async fn cmd_delete_history_entries(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<usize, String> {
    if ids.is_empty() {
        return Ok(0);
    }
    let id_set: std::collections::HashSet<String> = ids.into_iter().collect();
    let mut guard = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    let mut lock = guard.clone();
    let before_len = lock.len();
    lock.retain(|item| !id_set.contains(&item.id));
    let removed = before_len - lock.len();
    save_history_file(&app_handle, &lock)?;
    *guard = lock;
    Ok(removed)
}

/// 批量修改指定 ID 列表的收藏状态 (is_favorite)
#[tauri::command]
pub async fn cmd_batch_set_favorite(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    is_favorite: bool,
) -> Result<usize, String> {
    if ids.is_empty() {
        return Ok(0);
    }
    let id_set: std::collections::HashSet<String> = ids.into_iter().collect();
    let mut guard = state
        .history
        .lock()
        .map_err(|e| format!("Failed to lock history: {}", e))?;
    let mut lock = guard.clone();
    let mut count = 0;
    for item in lock.iter_mut() {
        if id_set.contains(&item.id) {
            item.is_favorite = is_favorite;
            count += 1;
        }
    }
    save_history_file(&app_handle, &lock)?;
    *guard = lock;
    Ok(count)
}

#[tauri::command]
pub async fn cmd_export_anki(items: Vec<HistoryItem>) -> Result<String, String> {
    let mut csv_content = String::from("Front,Back,Tag\n");
    for item in items {
        csv_content.push_str(&format!(
            "\"{}\",\"{}\",\"CG-Translator\"\n",
            item.original.replace('"', "\"\""),
            item.translated.replace('"', "\"\"")
        ));
    }
    Ok(csv_content)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_queries_preserve_saved_words_and_their_ids() {
        let word = |id: usize| HistoryItem {
            id: id.to_string(),
            original: format!("word {id}"),
            translated: "译文".into(),
            source_tier: "dict".into(),
            timestamp: "12:00".into(),
            is_favorite: true,
        };
        let mut history: Vec<_> = (0..MAX_HISTORY_CAPACITY).map(word).collect();
        insert_history(&mut history, word(MAX_HISTORY_CAPACITY));
        assert_eq!(history.len(), MAX_HISTORY_CAPACITY + 1);
        let mut repeated = word(0);
        repeated.id = "second-window".into();
        repeated.is_favorite = false;
        insert_history(&mut history, repeated);
        assert_eq!(history.len(), MAX_HISTORY_CAPACITY + 1);
        assert_eq!(history[0].id, "0");
        assert!(history[0].is_favorite);
    }

    #[test]
    fn test_batch_delete_and_favorite_logic() {
        let mut items = vec![
            HistoryItem {
                id: "1".into(),
                original: "hello".into(),
                translated: "你好".into(),
                source_tier: "dict".into(),
                timestamp: "12:00".into(),
                is_favorite: true,
            },
            HistoryItem {
                id: "2".into(),
                original: "world".into(),
                translated: "世界".into(),
                source_tier: "dict".into(),
                timestamp: "12:01".into(),
                is_favorite: true,
            },
            HistoryItem {
                id: "3".into(),
                original: "rust".into(),
                translated: "锈".into(),
                source_tier: "dict".into(),
                timestamp: "12:02".into(),
                is_favorite: false,
            },
        ];

        // Batch unfavorite [1, 2]
        let id_set: std::collections::HashSet<String> = vec!["1".into(), "2".into()].into_iter().collect();
        for item in items.iter_mut() {
            if id_set.contains(&item.id) {
                item.is_favorite = false;
            }
        }
        assert!(!items[0].is_favorite);
        assert!(!items[1].is_favorite);

        // Batch favorite [3]
        let id_set_3: std::collections::HashSet<String> = vec!["3".into()].into_iter().collect();
        for item in items.iter_mut() {
            if id_set_3.contains(&item.id) {
                item.is_favorite = true;
            }
        }
        assert!(items[2].is_favorite);

        // Batch delete [1, 3]
        let del_set: std::collections::HashSet<String> = vec!["1".into(), "3".into()].into_iter().collect();
        items.retain(|i| !del_set.contains(&i.id));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "2");
        assert!(!items[0].is_favorite);
    }
}
