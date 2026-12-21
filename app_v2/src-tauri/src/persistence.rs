//! Replace JSON files only after a complete, flushed write in the same directory.
use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

pub fn write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("序列化 {} 失败: {e}", path.display()))?;
    write_atomic(path, &bytes)
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    persist(stage_file(path, bytes)?, path)
}

fn stage_file(path: &Path, mut input: impl Read) -> Result<NamedTempFile, String> {
    let parent = path.parent().ok_or("文件缺少父目录")?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("创建目录 {} 失败: {e}", parent.display()))?;
    let mut temporary = NamedTempFile::new_in(parent)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;
    io::copy(&mut input, &mut temporary).and_then(|_| temporary.as_file().sync_all())
        .map_err(|e| format!("写入 {} 失败: {e}", path.display()))?;
    Ok(temporary)
}

fn persist(temporary: NamedTempFile, path: &Path) -> Result<(), String> {
    temporary.persist(path)
        .map_err(|e| format!("保存 {} 失败: {e}", path.display()))?;
    Ok(())
}

struct StagedWrite {
    path: PathBuf,
    replacement: NamedTempFile,
    previous: Option<NamedTempFile>,
}

/// Stage all files before touching the active copies. A failed write or final
/// store operation rolls back any files already replaced by this process.
#[derive(Default)]
pub(crate) struct WriteBatch(Vec<StagedWrite>);

impl WriteBatch {
    pub(crate) fn stage_json<T: Serialize + ?Sized>(&mut self, path: PathBuf, value: &T) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(value)
            .map_err(|e| format!("序列化 {} 失败: {e}", path.display()))?;
        let previous = match File::open(&path) {
            Ok(file) => Some(stage_file(&path, file)?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("读取 {} 失败: {error}", path.display())),
        };
        let replacement = stage_file(&path, bytes.as_slice())?;
        self.0.push(StagedWrite { path, replacement, previous });
        Ok(())
    }

    pub(crate) fn commit(self, finish: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        let mut committed = Vec::new();
        let result = (|| {
            for write in self.0 {
                persist(write.replacement, &write.path)?;
                committed.push((write.path, write.previous));
            }
            finish()
        })();
        let Err(error) = result else { return Ok(()) };

        let rollback_errors: Vec<_> = committed.into_iter().rev().filter_map(|(path, previous)| {
            match previous {
                Some(original) => persist(original, &path),
                None => fs::remove_file(&path).or_else(|error| {
                    if error.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(error) }
                }).map_err(|error| format!("移除 {} 失败: {error}", path.display())),
            }.err()
        }).collect();
        if rollback_errors.is_empty() {
            Err(error)
        } else {
            Err(format!("{error}（还原原文件失败：{}）", rollback_errors.join("；")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_existing_json_and_reports_write_failure() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        write_json(&path, &serde_json::json!({"version": 1})).unwrap();
        write_json(&path, &serde_json::json!({"version": 2})).unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["version"], 2);
        let blocked = dir.path().join("directory.json");
        std::fs::create_dir(&blocked).unwrap();
        assert!(write_json(&blocked, &saved).is_err());
        assert!(blocked.is_dir());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn failed_final_store_rolls_back_existing_and_new_files() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("history.json");
        let new_file = dir.path().join("capture_sessions.json");
        fs::write(&existing, b"[\"old\"]\n").unwrap();

        let mut batch = WriteBatch::default();
        batch.stage_json(existing.clone(), &["restored"]).unwrap();
        batch.stage_json(new_file.clone(), &["new"]).unwrap();
        let error = batch.commit(|| {
            assert!(fs::read_to_string(&existing).unwrap().contains("restored"));
            assert!(new_file.is_file());
            Err("术语库写入失败".into())
        }).unwrap_err();

        assert_eq!(error, "术语库写入失败");
        assert_eq!(fs::read(&existing).unwrap(), b"[\"old\"]\n");
        assert!(!new_file.exists());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);

        let mut retry = WriteBatch::default();
        retry.stage_json(existing.clone(), &["restored"]).unwrap();
        retry.stage_json(new_file.clone(), &["new"]).unwrap();
        retry.commit(|| Ok(())).unwrap();
        assert!(fs::read_to_string(existing).unwrap().contains("restored"));
        assert!(fs::read_to_string(new_file).unwrap().contains("new"));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn failed_file_replacement_rolls_back_previous_writes() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("history.json");
        let blocked = dir.path().join("capture_sessions.json");
        fs::write(&existing, b"[\"old\"]").unwrap();

        let mut batch = WriteBatch::default();
        batch.stage_json(existing.clone(), &["restored"]).unwrap();
        batch.stage_json(blocked.clone(), &["restored"]).unwrap();
        fs::create_dir(&blocked).unwrap();

        assert!(batch.commit(|| panic!("must not publish a partially restored backup")).is_err());
        assert_eq!(fs::read(&existing).unwrap(), b"[\"old\"]");
        assert!(blocked.is_dir());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
