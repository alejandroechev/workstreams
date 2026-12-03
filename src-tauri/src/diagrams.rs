//! Diagram tile boards (ADR 043).
//!
//! A Diagram tile holds several named boards. Each board's scene (Excalidraw
//! elements plus image files) is stored here, never in the workstream folder,
//! until the user saves one to a file.
//!
//! Agents add to a board through `diagram.add`, which only queues Mermaid text:
//! converting Mermaid into shapes needs Mermaid's browser renderer, so the
//! frontend converts each queued addition when the board's tile is open and
//! then resolves it. Additions append shapes; they never touch existing ones.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

pub const EMPTY_SCENE: &str = r#"{"elements":[],"files":{}}"#;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Board {
    pub id: String,
    pub tile_id: String,
    pub name: String,
    pub position: i64,
    pub scene_json: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Addition {
    pub id: String,
    pub board_id: String,
    /// The Mermaid text (`mermaid` additions; empty for the others).
    pub mermaid: String,
    /// `mermaid`, `prompt_image` (a generation the tile runs, ADR 048) or
    /// `image` (a picture an agent placed).
    pub kind: String,
    /// `pending` until the frontend applies it, then removed; `failed` keeps
    /// the reason so the agent (or the tile) can see why nothing was drawn. A
    /// `prompt_image` is also `running` while it generates and `ready` once
    /// its image waits for the tile.
    pub status: String,
    pub error: Option<String>,
    pub created_at: String,
    /// A non-Mermaid addition's details (prompt, shape, image…), as JSON.
    pub payload: Option<serde_json::Value>,
}

pub const KIND_MERMAID: &str = "mermaid";
pub const KIND_PROMPT_IMAGE: &str = "prompt_image";
pub const KIND_IMAGE: &str = "image";

fn board_from_row(row: &rusqlite::Row) -> rusqlite::Result<Board> {
    Ok(Board {
        id: row.get(0)?,
        tile_id: row.get(1)?,
        name: row.get(2)?,
        position: row.get(3)?,
        scene_json: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

const BOARD_COLUMNS: &str = "id, tile_id, name, position, scene_json, updated_at";

pub fn list_boards(conn: &Connection, tile_id: &str) -> Result<Vec<Board>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {BOARD_COLUMNS} FROM diagram_boards WHERE tile_id = ?1 ORDER BY position, created_at"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([tile_id], board_from_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn get_board(conn: &Connection, id: &str) -> Result<Option<Board>, String> {
    conn.query_row(
        &format!("SELECT {BOARD_COLUMNS} FROM diagram_boards WHERE id = ?1"),
        [id],
        board_from_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn create_board(
    conn: &Connection,
    id: &str,
    tile_id: &str,
    name: &str,
    now: &str,
) -> Result<Board, String> {
    let name = clean_name(name)?;
    let position: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM diagram_boards WHERE tile_id = ?1",
            [tile_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO diagram_boards (id, tile_id, name, position, scene_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![id, tile_id, name, position, EMPTY_SCENE, now],
    )
    .map_err(|e| e.to_string())?;
    get_board(conn, id)?.ok_or_else(|| "board vanished after insert".to_string())
}

fn clean_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("A board needs a name".to_string());
    }
    Ok(name.chars().take(80).collect())
}

pub fn rename_board(conn: &Connection, id: &str, name: &str, now: &str) -> Result<(), String> {
    let name = clean_name(name)?;
    let n = conn
        .execute(
            "UPDATE diagram_boards SET name = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, name, now],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("No board {id}"));
    }
    Ok(())
}

pub fn delete_board(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM diagram_boards WHERE id = ?1", [id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn save_scene(conn: &Connection, id: &str, scene_json: &str, now: &str) -> Result<(), String> {
    serde_json::from_str::<serde_json::Value>(scene_json)
        .map_err(|e| format!("Scene is not JSON: {e}"))?;
    let n = conn
        .execute(
            "UPDATE diagram_boards SET scene_json = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, scene_json, now],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("No board {id}"));
    }
    Ok(())
}

pub fn queue_addition(
    conn: &Connection,
    id: &str,
    board_id: &str,
    mermaid: &str,
    now: &str,
) -> Result<Addition, String> {
    if mermaid.trim().is_empty() {
        return Err("The Mermaid text is empty".to_string());
    }
    insert_addition(
        conn,
        id,
        board_id,
        KIND_MERMAID,
        mermaid,
        "pending",
        None,
        now,
    )
}

#[allow(clippy::too_many_arguments)]
fn insert_addition(
    conn: &Connection,
    id: &str,
    board_id: &str,
    kind: &str,
    mermaid: &str,
    status: &str,
    payload: Option<&serde_json::Value>,
    now: &str,
) -> Result<Addition, String> {
    conn.execute(
        "INSERT INTO diagram_additions (id, board_id, mermaid, kind, status, payload, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            id,
            board_id,
            mermaid,
            kind,
            status,
            payload.map(|p| p.to_string()),
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    get_addition(conn, id)?.ok_or_else(|| "addition vanished after insert".to_string())
}

const ADDITION_COLUMNS: &str =
    "a.id, a.board_id, a.mermaid, a.kind, a.status, a.error, a.created_at, a.payload";

fn addition_from_row(row: &rusqlite::Row) -> rusqlite::Result<Addition> {
    let payload: Option<String> = row.get(7)?;
    Ok(Addition {
        id: row.get(0)?,
        board_id: row.get(1)?,
        mermaid: row.get(2)?,
        kind: row.get(3)?,
        status: row.get(4)?,
        error: row.get(5)?,
        created_at: row.get(6)?,
        payload: payload.and_then(|p| serde_json::from_str(&p).ok()),
    })
}

pub fn additions(conn: &Connection, board_id: &str) -> Result<Vec<Addition>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {ADDITION_COLUMNS} FROM diagram_additions a
             WHERE a.board_id = ?1 ORDER BY a.created_at, a.rowid"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([board_id], addition_from_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn get_addition(conn: &Connection, id: &str) -> Result<Option<Addition>, String> {
    conn.query_row(
        &format!("SELECT {ADDITION_COLUMNS} FROM diagram_additions a WHERE a.id = ?1"),
        [id],
        addition_from_row,
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// The tile a board belongs to.
pub fn board_tile(conn: &Connection, board_id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT tile_id FROM diagram_boards WHERE id = ?1",
        [board_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// The workspace's Copilot command for a tile: its workstream's repository
/// override, else the app setting; None means the built-in default.
pub fn copilot_command_for_tile(
    conn: &Connection,
    tile_id: &str,
) -> Result<Option<String>, String> {
    let project: Option<String> = conn
        .query_row(
            "SELECT p.copilot_command FROM tiles t
             JOIN workstreams w ON w.id = t.workstream_id
             JOIN projects p ON p.id = w.project_id
             WHERE t.id = ?1",
            [tile_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    let global: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'app.copilot_command'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(project
        .filter(|c| !c.trim().is_empty())
        .or(global.filter(|c| !c.trim().is_empty())))
}

/// The relay model for Prompt image runs (`diagram.imageModel`), or the default.
pub fn image_model(conn: &Connection) -> Result<String, String> {
    let set: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [crate::diagram_image::MODEL_SETTING],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(set
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| crate::diagram_image::DEFAULT_IMAGE_MODEL.to_string()))
}

/// Queues a Prompt image generation (ADR 048). From the UI it starts at once
/// (`running`); an agent's waits (`pending`) for the open tile to start it.
#[allow(clippy::too_many_arguments)]
pub fn queue_prompt_image(
    conn: &Connection,
    id: &str,
    board_id: &str,
    prompt: &str,
    shape: crate::diagram_image::Shape,
    quality: crate::diagram_image::Quality,
    reference: Option<serde_json::Value>,
    now: &str,
) -> Result<Addition, String> {
    if prompt.trim().is_empty() {
        return Err("The prompt is empty".to_string());
    }
    let mut payload = serde_json::json!({ "prompt": prompt, "shape": shape.as_str(), "quality": quality.as_str() });
    if let Some(reference) = reference {
        payload["reference"] = reference;
    }
    insert_addition(
        conn,
        id,
        board_id,
        KIND_PROMPT_IMAGE,
        "",
        "pending",
        Some(&payload),
        now,
    )
}

/// The data URL of a stored PNG.
pub fn png_data_url(png: &[u8]) -> String {
    use base64::Engine;
    format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    )
}

/// Queues a picture an agent already has; the open tile places it beside
/// the drawing.
pub fn queue_image(
    conn: &Connection,
    id: &str,
    board_id: &str,
    image: &crate::diagram_image::StoredImage,
    name: &str,
    now: &str,
) -> Result<Addition, String> {
    let payload = serde_json::json!({
        "name": name,
        "image": { "dataURL": png_data_url(&image.png), "width": image.width, "height": image.height },
    });
    insert_addition(
        conn,
        id,
        board_id,
        KIND_IMAGE,
        "",
        "pending",
        Some(&payload),
        now,
    )
}

fn update_payload(
    conn: &Connection,
    id: &str,
    status: &str,
    error: Option<&str>,
    payload: &serde_json::Value,
) -> Result<(), String> {
    conn.execute(
        "UPDATE diagram_additions SET status = ?2, error = ?3, payload = ?4 WHERE id = ?1",
        params![id, status, error, payload.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Marks a generation as running on a new Copilot session.
pub fn mark_image_running(
    conn: &Connection,
    id: &str,
    session_id: &str,
    started_at_ms: i64,
) -> Result<Addition, String> {
    let addition = get_addition(conn, id)?.ok_or_else(|| format!("No addition {id}"))?;
    let mut payload = addition.payload.unwrap_or_else(|| serde_json::json!({}));
    if let Some(map) = payload.as_object_mut() {
        for key in ["errorKind", "image", "sentPrompt", "at"] {
            map.remove(key);
        }
    }
    payload["sessionId"] = session_id.into();
    payload["startedAt"] = started_at_ms.into();
    update_payload(conn, id, "running", None, &payload)?;
    get_addition(conn, id)?.ok_or_else(|| format!("No addition {id}"))
}

/// Stores how a generation ended: `ready` with its image, or `failed` with
/// the reason. A generation that is no longer running (cancelled, so
/// deleted) is left alone, so a cancelled run never comes back.
pub fn finish_image(
    conn: &Connection,
    id: &str,
    outcome: &crate::diagram_image::ImageOutcome,
    image: Option<&crate::diagram_image::StoredImage>,
    at: &str,
) -> Result<bool, String> {
    let Some(addition) = get_addition(conn, id)? else {
        return Ok(false);
    };
    if addition.status != "running" {
        return Ok(false);
    }
    let mut payload = addition.payload.unwrap_or_else(|| serde_json::json!({}));
    payload["at"] = at.into();
    if let Some(sent) = &outcome.sent_prompt {
        payload["sentPrompt"] = sent.clone().into();
    }
    match image {
        Some(image) if outcome.status == "ok" => {
            payload["image"] = serde_json::json!({
                "dataURL": png_data_url(&image.png),
                "width": image.width,
                "height": image.height,
            });
            update_payload(conn, id, "ready", None, &payload)?;
        }
        _ => {
            let kind = if outcome.status == "ok" {
                "error"
            } else {
                outcome.status.as_str()
            };
            payload["errorKind"] = kind.into();
            let error = outcome
                .error
                .clone()
                .unwrap_or_else(|| "The image could not be made.".to_string());
            update_payload(conn, id, "failed", Some(&error), &payload)?;
        }
    }
    Ok(true)
}

/// Generations running now in a tile's boards.
pub fn running_images(conn: &Connection, tile_id: &str) -> Result<usize, String> {
    conn.query_row(
        "SELECT COUNT(*) FROM diagram_additions a JOIN diagram_boards b ON b.id = a.board_id
         WHERE b.tile_id = ?1 AND a.kind = ?2 AND a.status = 'running'",
        params![tile_id, KIND_PROMPT_IMAGE],
        |row| row.get::<_, i64>(0),
    )
    .map(|n| n as usize)
    .map_err(|e| e.to_string())
}

/// Generations die with the app: one still marked running at start failed.
pub fn interrupt_running_images(conn: &Connection) -> Result<usize, String> {
    let mut stmt = conn
        .prepare("SELECT id FROM diagram_additions WHERE kind = ?1 AND status = 'running'")
        .map_err(|e| e.to_string())?;
    let ids = stmt
        .query_map([KIND_PROMPT_IMAGE], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    for id in &ids {
        let outcome = crate::diagram_image::ImageOutcome {
            status: "error".into(),
            error: Some("The app closed while this image was generating.".into()),
            sent_prompt: None,
            image_path: None,
        };
        finish_image(conn, id, &outcome, None, &crate::now())?;
    }
    Ok(ids.len())
}

/// Removes an addition outright (a cancelled or dismissed generation).
pub fn delete_addition(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM diagram_additions WHERE id = ?1", [id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Applied additions disappear (they are now shapes); failed ones keep their error.
pub fn resolve_addition(conn: &Connection, id: &str, error: Option<&str>) -> Result<(), String> {
    match error {
        None => conn.execute("DELETE FROM diagram_additions WHERE id = ?1", [id]),
        Some(message) => conn.execute(
            "UPDATE diagram_additions SET status = 'failed', error = ?2 WHERE id = ?1",
            params![id, message],
        ),
    }
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct BoardRef {
    pub id: String,
    pub name: String,
    pub tile_id: String,
    pub tile_title: Option<String>,
}

/// Every board of every Diagram tile in a workstream, in tile then board order.
pub fn workstream_boards(conn: &Connection, workstream_id: &str) -> Result<Vec<BoardRef>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT b.id, b.name, b.tile_id, t.title FROM diagram_boards b
             JOIN tiles t ON t.id = b.tile_id
             WHERE t.workstream_id = ?1
             ORDER BY t.created_at, b.position, b.created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([workstream_id], |row| {
            Ok(BoardRef {
                id: row.get(0)?,
                name: row.get(1)?,
                tile_id: row.get(2)?,
                tile_title: row.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Resolves `board=` (an id, or a name unique within the workstream).
pub fn find_board(conn: &Connection, workstream_id: &str, board: &str) -> Result<BoardRef, String> {
    let boards = workstream_boards(conn, workstream_id)?;
    if let Some(found) = boards.iter().find(|b| b.id == board) {
        return Ok(found.clone());
    }
    let named: Vec<&BoardRef> = boards
        .iter()
        .filter(|b| b.name.eq_ignore_ascii_case(board.trim()))
        .collect();
    match named.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(format!("No diagram board {board:?} in this workstream")),
        _ => Err(format!(
            "{} boards are named {board:?}; use the board id",
            named.len()
        )),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Shape {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Link {
    pub from: Option<String>,
    pub to: Option<String>,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Summary {
    pub shapes: Vec<Shape>,
    pub connections: Vec<Link>,
    pub images: usize,
}

/// Reads a scene as labelled shapes and labelled connections (arrows between
/// shapes), which is what an agent needs to use a sketch as context.
pub fn summarize(scene_json: &str) -> Summary {
    let scene: serde_json::Value = serde_json::from_str(scene_json).unwrap_or_default();
    let empty = Vec::new();
    let elements: Vec<&serde_json::Value> = scene
        .get("elements")
        .and_then(|e| e.as_array())
        .unwrap_or(&empty)
        .iter()
        .filter(|e| {
            !e.get("isDeleted")
                .and_then(|d| d.as_bool())
                .unwrap_or(false)
        })
        .collect();
    let str_of = |e: &serde_json::Value, key: &str| {
        e.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let text_of = |e: &serde_json::Value| {
        let t = str_of(e, "originalText");
        if t.is_empty() {
            str_of(e, "text")
        } else {
            t
        }
    };
    let mut labels = std::collections::HashMap::new();
    for e in &elements {
        if str_of(e, "type") == "text" {
            let container = str_of(e, "containerId");
            if !container.is_empty() {
                labels.insert(container, text_of(e).replace('\n', " "));
            }
        }
    }
    let label_for = |id: &str| labels.get(id).cloned().unwrap_or_default();
    let mut shapes = Vec::new();
    let mut connections = Vec::new();
    let mut images = 0;
    for e in &elements {
        let kind = str_of(e, "type");
        let id = str_of(e, "id");
        match kind.as_str() {
            "arrow" => {
                let end = |key: &str| {
                    e.get(key)
                        .and_then(|b| b.get("elementId"))
                        .and_then(|v| v.as_str())
                        .map(|target| {
                            let label = label_for(target);
                            if label.is_empty() {
                                target.to_string()
                            } else {
                                label
                            }
                        })
                };
                connections.push(Link {
                    from: end("startBinding"),
                    to: end("endBinding"),
                    label: label_for(&id),
                });
            }
            "text" if !str_of(e, "containerId").is_empty() => {}
            "text" => shapes.push(Shape {
                id,
                kind,
                label: text_of(e).replace('\n', " "),
            }),
            "image" => images += 1,
            _ => {
                let label = label_for(&id);
                shapes.push(Shape { id, kind, label });
            }
        }
    }
    Summary {
        shapes,
        connections,
        images,
    }
}

/// Whether an addition still waits for the tile (queued, generating, or ready to place).
pub fn is_pending(addition: &Addition) -> bool {
    addition.status != "failed"
}

/// An addition as an agent reads it: what it is and where it stands, never
/// its image bytes.
pub fn addition_view(addition: &Addition) -> serde_json::Value {
    let payload = addition.payload.clone().unwrap_or_default();
    let mut view = serde_json::json!({
        "id": addition.id,
        "kind": addition.kind,
        "status": addition.status,
        "error": addition.error,
        "created_at": addition.created_at,
    });
    for key in ["prompt", "shape", "name", "sentPrompt", "sessionId"] {
        if let Some(value) = payload.get(key) {
            view[key] = value.clone();
        }
    }
    if addition.kind == KIND_MERMAID {
        view["mermaid"] = addition.mermaid.clone().into();
    }
    view
}

/// One line about an image addition for `diagram.get`'s text.
fn image_line(addition: &Addition) -> String {
    let payload = addition.payload.clone().unwrap_or_default();
    let what = if addition.kind == KIND_PROMPT_IMAGE {
        format!(
            "Prompt image \"{}\" ({})",
            payload["prompt"]
                .as_str()
                .unwrap_or_default()
                .replace('\n', " ")
                .trim(),
            payload["shape"].as_str().unwrap_or("square")
        )
    } else {
        format!("Image {}", payload["name"].as_str().unwrap_or("addition"))
    };
    let state = match addition.status.as_str() {
        "running" => "generating".to_string(),
        "ready" => "ready, placed when the Diagram tile is next open".to_string(),
        "failed" => format!("failed: {}", addition.error.clone().unwrap_or_default()),
        _ => "pending: started or placed when the Diagram tile is next open".to_string(),
    };
    format!("{what}: {state} [{}]\n", addition.id)
}

/// The summary as short readable text, one line per shape or connection.
pub fn summary_text(name: &str, summary: &Summary, additions: &[Addition]) -> String {
    let pending = additions
        .iter()
        .filter(|a| a.kind == KIND_MERMAID && is_pending(a))
        .count();
    let mut out = format!(
        "Board \"{name}\": {} shapes, {} connections",
        summary.shapes.len(),
        summary.connections.len()
    );
    if summary.images > 0 {
        out.push_str(&format!(", {} images", summary.images));
    }
    out.push('\n');
    for s in &summary.shapes {
        if s.label.is_empty() {
            out.push_str(&format!("- {}\n", s.kind));
        } else {
            out.push_str(&format!("- {} \"{}\"\n", s.kind, s.label));
        }
    }
    for c in &summary.connections {
        let side = |v: &Option<String>| {
            v.clone()
                .map(|l| format!("\"{l}\""))
                .unwrap_or_else(|| "(loose end)".to_string())
        };
        out.push_str(&format!("- {} -> {}", side(&c.from), side(&c.to)));
        if !c.label.is_empty() {
            out.push_str(&format!(" \"{}\"", c.label));
        }
        out.push('\n');
    }
    if pending > 0 {
        out.push_str(&format!(
            "{pending} addition(s) pending: drawn when the Diagram tile is next open\n"
        ));
    }
    for f in additions
        .iter()
        .filter(|a| a.kind == KIND_MERMAID && !is_pending(a))
    {
        out.push_str(&format!(
            "Addition {} failed: {}\n",
            f.id,
            f.error.clone().unwrap_or_default()
        ));
    }
    for image in additions.iter().filter(|a| a.kind != KIND_MERMAID) {
        out.push_str(&image_line(image));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::db::init_db(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w1','W','/w','t','t');
             INSERT INTO tiles (id, workstream_id, tile_type, title, created_at, updated_at) VALUES ('t1','w1','diagram','Diagram 1','t','t');
             INSERT INTO tiles (id, workstream_id, tile_type, created_at, updated_at) VALUES ('t2','w1','diagram','t','t');",
        )
        .unwrap();
        conn
    }

    #[test]
    fn boards_are_created_in_order_renamed_saved_and_deleted() {
        let conn = db();
        create_board(&conn, "b1", "t1", "Board 1", "1").unwrap();
        create_board(&conn, "b2", "t1", "  Ideas ", "2").unwrap();
        let boards = list_boards(&conn, "t1").unwrap();
        assert_eq!(
            boards
                .iter()
                .map(|b| (b.name.as_str(), b.position))
                .collect::<Vec<_>>(),
            vec![("Board 1", 0), ("Ideas", 1)]
        );
        assert_eq!(boards[0].scene_json, EMPTY_SCENE);

        rename_board(&conn, "b1", "Flow", "3").unwrap();
        save_scene(&conn, "b1", r#"{"elements":[{"id":"x"}],"files":{}}"#, "4").unwrap();
        let b1 = get_board(&conn, "b1").unwrap().unwrap();
        assert_eq!((b1.name.as_str(), b1.updated_at.as_str()), ("Flow", "4"));
        assert!(b1.scene_json.contains("\"x\""));

        assert!(rename_board(&conn, "b1", "   ", "5").is_err());
        assert!(save_scene(&conn, "b1", "not json", "5").is_err());
        assert!(save_scene(&conn, "nope", EMPTY_SCENE, "5").is_err());

        delete_board(&conn, "b2").unwrap();
        assert_eq!(list_boards(&conn, "t1").unwrap().len(), 1);
    }

    #[test]
    fn deleting_the_tile_deletes_its_boards_and_their_additions() {
        let conn = db();
        create_board(&conn, "b1", "t1", "Board 1", "1").unwrap();
        queue_addition(&conn, "a1", "b1", "flowchart LR\nA-->B", "2").unwrap();
        conn.execute("DELETE FROM tiles WHERE id = 't1'", [])
            .unwrap();
        assert!(list_boards(&conn, "t1").unwrap().is_empty());
        assert!(additions(&conn, "b1").unwrap().is_empty());
    }

    #[test]
    fn additions_queue_then_resolve_by_disappearing_or_keeping_the_error() {
        let conn = db();
        create_board(&conn, "b1", "t1", "Board 1", "1").unwrap();
        assert!(queue_addition(&conn, "a0", "b1", "  ", "1").is_err());
        queue_addition(&conn, "a1", "b1", "flowchart LR\nA-->B", "2").unwrap();
        queue_addition(&conn, "a2", "b1", "nonsense", "3").unwrap();
        assert_eq!(additions(&conn, "b1").unwrap().len(), 2);
        resolve_addition(&conn, "a1", None).unwrap();
        resolve_addition(&conn, "a2", Some("Parse error on line 1")).unwrap();
        let left = additions(&conn, "b1").unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].status, "failed");
        assert_eq!(left[0].error.as_deref(), Some("Parse error on line 1"));
    }

    fn outcome(status: &str, error: Option<&str>) -> crate::diagram_image::ImageOutcome {
        crate::diagram_image::ImageOutcome {
            status: status.into(),
            error: error.map(String::from),
            sent_prompt: Some("sent".into()),
            image_path: None,
        }
    }

    #[test]
    fn a_prompt_image_runs_then_is_ready_with_its_image_or_failed_with_its_reason() {
        use crate::diagram_image::{Shape, StoredImage};
        let conn = db();
        create_board(&conn, "b1", "t1", "Ideas", "1").unwrap();
        assert!(queue_prompt_image(
            &conn,
            "x",
            "b1",
            "  ",
            Shape::Square,
            crate::diagram_image::Quality::Auto,
            None,
            "1"
        )
        .unwrap_err()
        .contains("empty"));
        let reference =
            serde_json::json!({"elementId": "e1", "dataURL": "data:image/png;base64,AA=="});
        let queued = queue_prompt_image(
            &conn,
            "p1",
            "b1",
            "a red fox",
            Shape::Landscape,
            crate::diagram_image::Quality::Auto,
            Some(reference.clone()),
            "2",
        )
        .unwrap();
        assert_eq!(
            (queued.kind.as_str(), queued.status.as_str()),
            ("prompt_image", "pending")
        );
        let payload = queued.payload.unwrap();
        assert_eq!(payload["prompt"], "a red fox");
        assert_eq!(payload["shape"], "landscape");
        assert_eq!(payload["reference"], reference);
        assert_eq!(running_images(&conn, "t1").unwrap(), 0);

        let running = mark_image_running(&conn, "p1", "S1", 1000).unwrap();
        assert_eq!(running.status, "running");
        assert_eq!(running.payload.as_ref().unwrap()["sessionId"], "S1");
        assert_eq!(running.payload.as_ref().unwrap()["startedAt"], 1000);
        assert_eq!(running_images(&conn, "t1").unwrap(), 1);
        assert_eq!(running_images(&conn, "t2").unwrap(), 0);

        let image = StoredImage {
            png: vec![1, 2, 3],
            width: 1024,
            height: 683,
        };
        assert!(finish_image(&conn, "p1", &outcome("ok", None), Some(&image), "T").unwrap());
        let ready = get_addition(&conn, "p1").unwrap().unwrap();
        assert_eq!(ready.status, "ready");
        let payload = ready.payload.unwrap();
        assert_eq!(payload["image"]["dataURL"], "data:image/png;base64,AQID");
        assert_eq!(
            (
                payload["image"]["width"].as_u64(),
                payload["image"]["height"].as_u64()
            ),
            (Some(1024), Some(683))
        );
        assert_eq!(
            (payload["sentPrompt"].as_str(), payload["at"].as_str()),
            (Some("sent"), Some("T"))
        );
        assert_eq!(payload["prompt"], "a red fox");
        assert_eq!(running_images(&conn, "t1").unwrap(), 0);

        // A retry clears the last result and runs on a new session.
        queue_prompt_image(
            &conn,
            "p2",
            "b1",
            "a lighthouse",
            Shape::Portrait,
            crate::diagram_image::Quality::Auto,
            None,
            "3",
        )
        .unwrap();
        mark_image_running(&conn, "p2", "S2", 2000).unwrap();
        finish_image(
            &conn,
            "p2",
            &outcome("blocked", Some("The image tool refused: no")),
            None,
            "T",
        )
        .unwrap();
        let failed = get_addition(&conn, "p2").unwrap().unwrap();
        assert_eq!(
            (failed.status.as_str(), failed.error.as_deref()),
            ("failed", Some("The image tool refused: no"))
        );
        assert_eq!(failed.payload.as_ref().unwrap()["errorKind"], "blocked");
        let again = mark_image_running(&conn, "p2", "S3", 3000).unwrap();
        assert_eq!((again.status.as_str(), again.error), ("running", None));
        assert!(again.payload.as_ref().unwrap().get("errorKind").is_none());
        assert_eq!(again.payload.as_ref().unwrap()["shape"], "portrait");

        // Cancelled (deleted) or no longer running: a late result is dropped.
        delete_addition(&conn, "p2").unwrap();
        assert!(!finish_image(&conn, "p2", &outcome("ok", None), Some(&image), "T").unwrap());
        assert!(get_addition(&conn, "p2").unwrap().is_none());
        assert!(!finish_image(&conn, "p1", &outcome("ok", None), Some(&image), "T").unwrap());
    }

    #[test]
    fn generations_still_running_at_start_were_interrupted() {
        use crate::diagram_image::Shape;
        let conn = db();
        create_board(&conn, "b1", "t1", "Ideas", "1").unwrap();
        queue_prompt_image(
            &conn,
            "p1",
            "b1",
            "fox",
            Shape::Square,
            crate::diagram_image::Quality::Auto,
            None,
            "1",
        )
        .unwrap();
        queue_prompt_image(
            &conn,
            "p2",
            "b1",
            "owl",
            Shape::Square,
            crate::diagram_image::Quality::Auto,
            None,
            "2",
        )
        .unwrap();
        mark_image_running(&conn, "p1", "S", 1).unwrap();
        assert_eq!(interrupt_running_images(&conn).unwrap(), 1);
        let p1 = get_addition(&conn, "p1").unwrap().unwrap();
        assert_eq!(p1.status, "failed");
        assert!(p1.error.unwrap().contains("app closed"));
        assert_eq!(
            get_addition(&conn, "p2").unwrap().unwrap().status,
            "pending"
        );
    }

    #[test]
    fn an_agents_image_is_queued_as_a_png_data_url() {
        let conn = db();
        create_board(&conn, "b1", "t1", "Ideas", "1").unwrap();
        let image = crate::diagram_image::StoredImage {
            png: vec![0xff],
            width: 10,
            height: 5,
        };
        let added = queue_image(&conn, "i1", "b1", &image, "logo.png", "1").unwrap();
        assert_eq!(
            (added.kind.as_str(), added.status.as_str()),
            ("image", "pending")
        );
        let payload = added.payload.unwrap();
        assert_eq!(payload["image"]["dataURL"], "data:image/png;base64,/w==");
        assert_eq!(payload["name"], "logo.png");
        // Mermaid additions keep their shape: kind mermaid, no payload.
        let m = queue_addition(&conn, "m1", "b1", "flowchart LR\nA-->B", "2").unwrap();
        assert_eq!((m.kind.as_str(), m.payload), ("mermaid", None));
    }

    #[test]
    fn a_tiles_copilot_command_and_image_model_come_from_settings() {
        let conn = db();
        assert_eq!(copilot_command_for_tile(&conn, "t1").unwrap(), None);
        assert_eq!(image_model(&conn).unwrap(), "gpt-6-luna");
        conn.execute_batch(
            "INSERT INTO settings (key, value) VALUES ('app.copilot_command', 'copilot --yolo');
             INSERT INTO settings (key, value) VALUES ('diagram.imageModel', ' gpt-x ');",
        )
        .unwrap();
        assert_eq!(
            copilot_command_for_tile(&conn, "t1").unwrap().as_deref(),
            Some("copilot --yolo")
        );
        assert_eq!(image_model(&conn).unwrap(), "gpt-x");
        conn.execute_batch(
            "INSERT INTO projects (id, name, directory, copilot_command, created_at, updated_at) VALUES ('p1','P','/p','my-copilot --model x','t','t');
             UPDATE workstreams SET project_id = 'p1' WHERE id = 'w1';",
        )
        .unwrap();
        assert_eq!(
            copilot_command_for_tile(&conn, "t1").unwrap().as_deref(),
            Some("my-copilot --model x")
        );
        assert_eq!(board_tile(&conn, "nope").unwrap(), None);
    }

    #[test]
    fn boards_are_found_by_id_or_unique_name_within_the_workstream() {
        let conn = db();
        create_board(&conn, "b1", "t1", "Flow", "1").unwrap();
        create_board(&conn, "b2", "t2", "Ideas", "2").unwrap();
        create_board(&conn, "b3", "t2", "ideas", "3").unwrap();
        assert_eq!(workstream_boards(&conn, "w1").unwrap().len(), 3);
        assert_eq!(find_board(&conn, "w1", "b2").unwrap().id, "b2");
        assert_eq!(find_board(&conn, "w1", "flow").unwrap().id, "b1");
        assert!(find_board(&conn, "w1", "Ideas")
            .unwrap_err()
            .contains("use the board id"));
        assert!(find_board(&conn, "w1", "Nope").is_err());
        assert!(find_board(&conn, "other", "b1").is_err());
    }

    #[test]
    fn a_scene_reads_as_labelled_shapes_and_connections() {
        let scene = r#"{"elements":[
          {"id":"a","type":"rectangle"},
          {"id":"ta","type":"text","containerId":"a","text":"API","originalText":"API"},
          {"id":"b","type":"ellipse"},
          {"id":"tb","type":"text","containerId":"b","text":"DB"},
          {"id":"r","type":"arrow","startBinding":{"elementId":"a"},"endBinding":{"elementId":"b"}},
          {"id":"tr","type":"text","containerId":"r","text":"reads"},
          {"id":"loose","type":"arrow","startBinding":{"elementId":"b"}},
          {"id":"n","type":"text","text":"a note"},
          {"id":"gone","type":"rectangle","isDeleted":true},
          {"id":"img","type":"image"}
        ],"files":{}}"#;
        let s = summarize(scene);
        assert_eq!(
            s.shapes
                .iter()
                .map(|x| (x.kind.as_str(), x.label.as_str()))
                .collect::<Vec<_>>(),
            vec![("rectangle", "API"), ("ellipse", "DB"), ("text", "a note")]
        );
        assert_eq!(
            s.connections[0],
            Link {
                from: Some("API".into()),
                to: Some("DB".into()),
                label: "reads".into()
            }
        );
        assert_eq!(s.connections[1].to, None);
        assert_eq!(s.images, 1);
        let queued = Addition {
            id: "a1".into(),
            board_id: "b".into(),
            mermaid: "flowchart LR".into(),
            kind: KIND_MERMAID.into(),
            status: "pending".into(),
            error: None,
            created_at: "t".into(),
            payload: None,
        };
        let text = summary_text("Flow", &s, &[queued]);
        assert!(text.starts_with("Board \"Flow\": 3 shapes, 2 connections, 1 images"));
        assert!(text.contains("- \"API\" -> \"DB\" \"reads\""));
        assert!(text.contains("- \"DB\" -> (loose end)"));
        assert!(text.contains("1 addition(s) pending"));
        assert_eq!(summarize("garbage").shapes.len(), 0);
    }
}
