//! Pair Pilot design boards (ADR 062): Notes (Markdown) and Sketch (an
//! Excalidraw scene) boards, kept in the app database per canonical workspace
//! folder — never in the workspace itself, except through an explicit export.
//!
//! Every board has an immutable id. Names are unique per folder regardless of
//! case. A save names the board's id and type and the content hash it was
//! made from: it commits only if that board (not one that replaced it under
//! its name) of that type still has that hash and the content fits the size
//! limit. Merging (sketches) and the conflict check (notes) live in the
//! tile's board store, which re-reads and retries on a hash mismatch; SQLite
//! in one app process needs no other lock.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

/// A board's content past this is refused (a scene with images could be big).
pub const MAX_BOARD_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_BOARD_NAME: usize = 60;

/// An empty Excalidraw file, as the tile writes a new Sketch board.
pub const EMPTY_SCENE: &str = r##"{"type":"excalidraw","version":2,"source":"workstreams","elements":[],"appState":{"viewBackgroundColor":"#ffffff"},"files":{}}"##;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoardMeta {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub board_type: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoardRecord {
    #[serde(flatten)]
    pub meta: BoardMeta,
    pub content: String,
    pub hash: String,
}

/// What a save did (the tile's `PairBoardSaveOutcome`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum SaveOutcome {
    #[serde(rename_all = "camelCase")]
    Saved {
        hash: String,
        updated_at: i64,
    },
    /// The board moved on since `expected_hash`: what it holds now.
    Conflict {
        content: String,
        hash: String,
    },
    /// No such board in the folder (deleted, or replaced), or of another type.
    Missing,
    Refused {
        message: String,
    },
}

/// The folder boards are keyed by: its canonical path, else the path as given without a trailing slash.
pub fn canonical_folder(root: &str) -> String {
    match std::fs::canonicalize(root) {
        Ok(p) => p.to_string_lossy().to_string(),
        Err(_) => {
            let trimmed = root.trim_end_matches(['/', '\\']);
            if trimmed.is_empty() {
                root.to_string()
            } else {
                trimmed.to_string()
            }
        }
    }
}

/// Why a board name can't be used (None: it can), as the tile checks it.
pub fn name_problem(name: &str) -> Option<String> {
    let n = name.trim();
    if n.is_empty() {
        return Some("A board needs a name.".into());
    }
    if n.chars().count() > MAX_BOARD_NAME {
        return Some(format!(
            "A board name is at most {MAX_BOARD_NAME} characters."
        ));
    }
    if n.contains('/') || n.contains('\\') {
        return Some("A board name can't contain / or \\.".into());
    }
    if n.chars().any(|c| (c as u32) < 0x20 || c as u32 == 0x7f) {
        return Some("A board name can't contain control characters.".into());
    }
    if n == "." || n == ".." {
        return Some("That name isn't allowed.".into());
    }
    None
}

fn name_key(name: &str) -> String {
    name.trim().to_lowercase()
}

fn check_type(board_type: &str) -> Result<(), String> {
    if board_type == "notes" || board_type == "sketch" {
        Ok(())
    } else {
        Err("A board is either notes or sketch.".into())
    }
}

fn empty_content(board_type: &str) -> &'static str {
    if board_type == "notes" {
        ""
    } else {
        EMPTY_SCENE
    }
}

fn hash(content: &str) -> String {
    crate::pair_pilot::content_hash(content.as_bytes())
}

const COLUMNS: &str = "id, name, type, created_at, updated_at, content";

fn record_from_row(row: &rusqlite::Row) -> rusqlite::Result<BoardRecord> {
    let content: String = row.get(5)?;
    Ok(BoardRecord {
        meta: BoardMeta {
            id: row.get(0)?,
            name: row.get(1)?,
            board_type: row.get(2)?,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        },
        hash: hash(&content),
        content,
    })
}

/// Every board of the folder, by name (any case).
pub fn list(conn: &Connection, root: &str) -> Result<Vec<BoardMeta>, String> {
    let ws = canonical_folder(root);
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLUMNS} FROM pair_boards WHERE workspace = ?1 ORDER BY name_key, name"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([&ws], record_from_row)
        .map_err(|e| e.to_string())?;
    rows.map(|r| r.map(|b| b.meta))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// A board by name, any case.
pub fn get(conn: &Connection, root: &str, name: &str) -> Result<Option<BoardRecord>, String> {
    let ws = canonical_folder(root);
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM pair_boards WHERE workspace = ?1 AND name_key = ?2"),
        params![ws, name_key(name)],
        record_from_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn by_id(conn: &Connection, ws: &str, id: &str) -> Result<Option<BoardRecord>, String> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM pair_boards WHERE workspace = ?1 AND id = ?2"),
        params![ws, id],
        record_from_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn taken(conn: &Connection, ws: &str, name: &str, except: Option<&str>) -> Result<bool, String> {
    let other: Option<String> = conn
        .query_row(
            "SELECT id FROM pair_boards WHERE workspace = ?1 AND name_key = ?2",
            params![ws, name_key(name)],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(other.is_some_and(|id| Some(id.as_str()) != except))
}

pub fn create(
    conn: &Connection,
    root: &str,
    id: &str,
    name: &str,
    board_type: &str,
    now: i64,
) -> Result<BoardMeta, String> {
    if let Some(problem) = name_problem(name) {
        return Err(problem);
    }
    check_type(board_type)?;
    let ws = canonical_folder(root);
    let clean = name.trim();
    if taken(conn, &ws, clean, None)? {
        return Err(format!("A board named \"{clean}\" already exists."));
    }
    conn.execute(
        "INSERT INTO pair_boards (id, workspace, name, name_key, type, content, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![id, ws, clean, name_key(clean), board_type, empty_content(board_type), now],
    )
    .map_err(|e| e.to_string())?;
    Ok(BoardMeta {
        id: id.to_string(),
        name: clean.to_string(),
        board_type: board_type.to_string(),
        created_at: now,
        updated_at: now,
    })
}

pub fn rename(
    conn: &Connection,
    root: &str,
    id: &str,
    name: &str,
    now: i64,
) -> Result<BoardMeta, String> {
    if let Some(problem) = name_problem(name) {
        return Err(problem);
    }
    let ws = canonical_folder(root);
    let clean = name.trim();
    let Some(board) = by_id(conn, &ws, id)? else {
        return Err("That board no longer exists.".into());
    };
    if taken(conn, &ws, clean, Some(id))? {
        return Err(format!("A board named \"{clean}\" already exists."));
    }
    conn.execute(
        "UPDATE pair_boards SET name = ?1, name_key = ?2, updated_at = ?3 WHERE workspace = ?4 AND id = ?5",
        params![clean, name_key(clean), now, ws, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(BoardMeta {
        name: clean.to_string(),
        updated_at: now,
        ..board.meta
    })
}

pub fn delete(conn: &Connection, root: &str, id: &str) -> Result<(), String> {
    let ws = canonical_folder(root);
    conn.execute(
        "DELETE FROM pair_boards WHERE workspace = ?1 AND id = ?2",
        params![ws, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Commits `content` only if board `id` of `board_type` still has `expected_hash`
/// and the content fits; checked and written in one transaction.
pub fn save(
    conn: &mut Connection,
    root: &str,
    id: &str,
    board_type: &str,
    content: &str,
    expected_hash: &str,
    now: i64,
) -> Result<SaveOutcome, String> {
    let ws = canonical_folder(root);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let Some(board) = by_id(&tx, &ws, id)? else {
        return Ok(SaveOutcome::Missing);
    };
    if board.meta.board_type != board_type {
        return Ok(SaveOutcome::Missing);
    }
    if content.len() > MAX_BOARD_BYTES {
        return Ok(SaveOutcome::Refused {
            message: format!(
                "board:{} is too big to save (over {} MB).",
                board.meta.name,
                MAX_BOARD_BYTES / 1024 / 1024
            ),
        });
    }
    if board.hash != expected_hash {
        return Ok(SaveOutcome::Conflict {
            content: board.content,
            hash: board.hash,
        });
    }
    tx.execute(
        "UPDATE pair_boards SET content = ?1, updated_at = ?2 WHERE workspace = ?3 AND id = ?4",
        params![content, now, ws, id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(SaveOutcome::Saved {
        hash: hash(content),
        updated_at: now,
    })
}

/// An export's binary bytes (a PNG) into a workspace file: confined to the
/// workspace (no `..`, nothing outside, no symlinked folder on the way),
/// written to a temporary file and swapped in.
pub fn write_export_binary(root: &str, path: &str, base64: &str) -> Result<(), String> {
    use base64::Engine;
    use std::io::Write;
    let parts = crate::pair_pilot::components(root, path)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.trim())
        .map_err(|e| format!("invalid base64: {e}"))?;
    let root_real = std::fs::canonicalize(root).map_err(|e| format!("{root}: {e}"))?;
    let mut dir = root_real.clone();
    for part in &parts[..parts.len() - 1] {
        dir.push(part);
        if !dir.exists() {
            std::fs::create_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let real = std::fs::canonicalize(&dir).map_err(|e| e.to_string())?;
        if !real.starts_with(&root_real)
            || std::fs::symlink_metadata(&dir)
                .map_err(|e| e.to_string())?
                .file_type()
                .is_symlink()
        {
            return Err(format!("{path} is outside the workspace."));
        }
    }
    let target = dir.join(parts.last().unwrap());
    if std::fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink() || m.is_dir()) {
        return Err(format!("{path} is not a regular file."));
    }
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        parts.last().unwrap(),
        uuid::Uuid::new_v4()
    ));
    let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let written = file.write_all(&bytes).and_then(|_| file.sync_all());
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        conn
    }

    #[test]
    fn creates_lists_and_reads_per_folder() {
        let c = conn();
        create(&c, "/no/such/a/", "1", "plan", "notes", 10).unwrap();
        create(&c, "/no/such/a", "2", "Login", "sketch", 11).unwrap();
        let names: Vec<_> = list(&c, "/no/such/a")
            .unwrap()
            .into_iter()
            .map(|b| (b.name, b.board_type))
            .collect();
        assert_eq!(
            names,
            vec![
                ("Login".into(), "sketch".into()),
                ("plan".into(), "notes".into())
            ]
        );
        assert!(list(&c, "/no/such/b").unwrap().is_empty());
        let plan = get(&c, "/no/such/a", " PLAN ").unwrap().unwrap();
        assert_eq!(plan.content, "");
        assert_eq!(plan.hash, hash(""));
        assert!(get(&c, "/no/such/a", "login")
            .unwrap()
            .unwrap()
            .content
            .contains("\"excalidraw\""));
    }

    #[test]
    fn keys_by_the_canonical_folder() {
        let dir = std::env::temp_dir().join(format!("ws-boards-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let c = conn();
        let a = dir.to_string_lossy().to_string();
        create(&c, &a, "1", "plan", "notes", 1).unwrap();
        let via = format!("{a}/sub/..");
        assert_eq!(list(&c, &via).unwrap().len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refuses_bad_names_duplicates_and_types() {
        let c = conn();
        create(&c, "/w", "1", "Plan", "notes", 1).unwrap();
        assert!(create(&c, "/w", "2", "plan", "sketch", 1)
            .unwrap_err()
            .contains("already exists"));
        assert!(create(&c, "/w", "3", "a/b", "notes", 1)
            .unwrap_err()
            .contains("can't contain"));
        assert!(create(&c, "/w", "4", "", "notes", 1)
            .unwrap_err()
            .contains("needs a name"));
        assert!(create(&c, "/w", "5", &"x".repeat(61), "notes", 1)
            .unwrap_err()
            .contains("at most 60"));
        assert!(create(&c, "/w", "6", "x", "doc", 1)
            .unwrap_err()
            .contains("notes or sketch"));
        assert!(create(&c, "/w", "7", "a\u{7}", "notes", 1)
            .unwrap_err()
            .contains("control"));
    }

    #[test]
    fn saves_only_on_the_expected_hash_of_the_same_board_and_type() {
        let mut c = conn();
        create(&c, "/w", "1", "plan", "notes", 1).unwrap();
        let first = get(&c, "/w", "plan").unwrap().unwrap();
        assert!(matches!(
            save(&mut c, "/w", "1", "notes", "a", &first.hash, 2).unwrap(),
            SaveOutcome::Saved { .. }
        ));
        assert_eq!(
            save(&mut c, "/w", "1", "notes", "b", &first.hash, 3).unwrap(),
            SaveOutcome::Conflict {
                content: "a".into(),
                hash: hash("a")
            }
        );
        assert_eq!(
            save(&mut c, "/w", "other", "notes", "b", &hash("a"), 3).unwrap(),
            SaveOutcome::Missing
        );
        assert_eq!(
            save(&mut c, "/w", "1", "sketch", "{}", &hash("a"), 3).unwrap(),
            SaveOutcome::Missing
        );
        let big = "x".repeat(MAX_BOARD_BYTES + 1);
        assert!(matches!(
            save(&mut c, "/w", "1", "notes", &big, &hash("a"), 3).unwrap(),
            SaveOutcome::Refused { .. }
        ));
        let now = get(&c, "/w", "plan").unwrap().unwrap();
        assert_eq!(now.content, "a");
        assert_eq!(now.meta.updated_at, 2);
    }

    #[test]
    fn renames_keeping_id_and_content_and_deletes() {
        let mut c = conn();
        create(&c, "/w", "1", "plan", "notes", 1).unwrap();
        create(&c, "/w", "2", "other", "notes", 1).unwrap();
        save(&mut c, "/w", "1", "notes", "x", &hash(""), 2).unwrap();
        assert!(rename(&c, "/w", "1", "OTHER", 3)
            .unwrap_err()
            .contains("already exists"));
        let renamed = rename(&c, "/w", "1", "roadmap", 3).unwrap();
        assert_eq!(
            (renamed.id.as_str(), renamed.name.as_str()),
            ("1", "roadmap")
        );
        assert_eq!(get(&c, "/w", "roadmap").unwrap().unwrap().content, "x");
        assert!(get(&c, "/w", "plan").unwrap().is_none());
        // Same name, other case: allowed for the board itself.
        rename(&c, "/w", "1", "Roadmap", 4).unwrap();
        delete(&c, "/w", "1").unwrap();
        let left: Vec<_> = list(&c, "/w")
            .unwrap()
            .into_iter()
            .map(|b| b.name)
            .collect();
        assert_eq!(left, vec!["other".to_string()]);
        assert!(rename(&c, "/w", "1", "z", 5)
            .unwrap_err()
            .contains("no longer exists"));
    }

    #[test]
    fn serializes_as_the_tile_reads_it() {
        let c = conn();
        create(&c, "/w", "1", "plan", "notes", 7).unwrap();
        let rec = get(&c, "/w", "plan").unwrap().unwrap();
        let v = serde_json::to_value(&rec).unwrap();
        assert_eq!(v["type"], "notes");
        assert_eq!(v["createdAt"], 7);
        assert_eq!(v["content"], "");
        let saved = serde_json::to_value(SaveOutcome::Saved {
            hash: "h".into(),
            updated_at: 3,
        })
        .unwrap();
        assert_eq!(
            saved,
            serde_json::json!({"status": "saved", "hash": "h", "updatedAt": 3})
        );
        assert_eq!(
            serde_json::to_value(SaveOutcome::Missing).unwrap(),
            serde_json::json!({"status": "missing"})
        );
    }

    #[test]
    fn writes_an_export_inside_the_workspace_only() {
        use base64::Engine;
        let dir = std::env::temp_dir().join(format!("ws-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let png = base64::engine::general_purpose::STANDARD.encode([0x89, b'P', b'N', b'G']);
        write_export_binary(&root, &format!("{root}/design/login.png"), &png).unwrap();
        assert_eq!(
            std::fs::read(format!("{root}/design/login.png")).unwrap(),
            vec![0x89, b'P', b'N', b'G']
        );
        assert!(write_export_binary(&root, "/etc/x.png", &png).is_err());
        assert!(write_export_binary(&root, &format!("{root}/../x.png"), &png).is_err());
        #[cfg(unix)]
        {
            let outside = std::env::temp_dir().join(format!("ws-outside-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&outside).unwrap();
            std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
            assert!(write_export_binary(&root, &format!("{root}/link/x.png"), &png).is_err());
            assert!(!outside.join("x.png").exists());
            std::fs::remove_dir_all(outside).unwrap();
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
