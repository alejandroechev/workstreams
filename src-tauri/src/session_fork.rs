//! An independent copy of a saved Copilot session (ADR 063, a "full fork").
//!
//! The CLI has no command for this, so it works on the session's folder, whose
//! format isn't a documented interface. The rules below come from a spike on
//! real sessions; the caller must check that the copy opens.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// What stays with the parent: locks, its goal, running commands and prompts,
/// and files this module writes itself.
const LEFT_BEHIND: [&str; 11] = [
    "events.jsonl",
    "session.db",
    "session.db-wal",
    "session.db-shm",
    "workspace.yaml",
    "autopilot-objective.json",
    "detached-shells",
    "input-request-journal",
    ".workspace-fork.lock",
    "vscode.metadata.json",
    "task-analytics.json",
];

/// Where a copy ends, and what was still in effect there.
#[derive(Debug, Default, PartialEq)]
struct Cut {
    bytes: u64,
    last_event: Option<String>,
    schedules: Vec<Value>,
    mode: Option<String>,
}

/// An event's own type. Events are written with `type` first, so most lines
/// needn't be parsed; a session can hold hundreds of megabytes.
fn event_type(line: &[u8]) -> Option<String> {
    const START: &[u8] = b"{\"type\":\"";
    if let Some(rest) = line.strip_prefix(START) {
        let end = rest.iter().position(|b| *b == b'"')?;
        return String::from_utf8(rest[..end].to_vec()).ok();
    }
    let event: Value = serde_json::from_slice(line).ok()?;
    Some(event.get("type")?.as_str()?.to_string())
}

/// Whether an event is a background agent's: the CLI writes those into its
/// parent's history too, each with the `agentId`. The parent's own have none.
fn is_agents(line: &[u8]) -> bool {
    // Few lines name it, so few are parsed; a payload may name one too.
    String::from_utf8_lossy(line).contains("\"agentId\":")
        && serde_json::from_slice::<Value>(line)
            .is_ok_and(|e| e["agentId"].as_str().is_some_and(|id| !id.is_empty()))
}

/// Finds the end of the last finished turn of the session's own agent. An agent's turn is many
/// `turn_start`/`turn_end` pairs, one per model call; it is finished at the
/// first end whose message asked for no more tools.
fn find_cut(events: &Path) -> Result<Cut, String> {
    let mut reader =
        BufReader::with_capacity(1 << 20, File::open(events).map_err(|e| e.to_string())?);
    let mut line = Vec::new();
    let (mut offset, mut open, mut wants_tools) = (0u64, false, false);
    let mut finished = false;
    let mut schedules: Vec<Value> = Vec::new();
    let mut mode: Option<String> = None;
    let mut last_line: Vec<u8> = Vec::new();
    let mut cut_line: Vec<u8> = Vec::new();
    let mut cut = Cut::default();
    loop {
        line.clear();
        reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?;
        // An empty read is the end; a line without its newline is being written.
        if line.last() != Some(&b'\n') {
            break;
        }
        offset += line.len() as u64;
        let Some(kind) = event_type(&line) else {
            continue;
        };
        if is_agents(&line) {
            continue;
        }
        let data = || {
            serde_json::from_slice::<Value>(&line)
                .map(|v| v["data"].clone())
                .unwrap_or_default()
        };
        match kind.as_str() {
            "user.message" | "assistant.turn_start" => open = true,
            "assistant.message" => {
                wants_tools = data()["toolRequests"]
                    .as_array()
                    .is_some_and(|t| !t.is_empty());
            }
            "assistant.turn_end" if !wants_tools => {
                open = false;
                finished = true;
            }
            "abort" | "session.shutdown" | "session.task_complete" => open = false,
            "session.schedule_created" => schedules.push(data()["id"].clone()),
            "session.schedule_cancelled" => {
                let id = data()["id"].clone();
                schedules.retain(|s| *s != id);
            }
            "session.mode_changed" => mode = data()["newMode"].as_str().map(str::to_string),
            _ => {}
        }
        std::mem::swap(&mut last_line, &mut line);
        if !open {
            cut.bytes = offset;
            cut.schedules.clone_from(&schedules);
            cut.mode.clone_from(&mode);
            cut_line.clone_from(&last_line);
        }
    }
    cut.last_event = serde_json::from_slice::<Value>(&cut_line)
        .ok()
        .and_then(|e| e["id"].as_str().map(str::to_string));
    if !finished || cut.last_event.is_none() {
        return Err("This conversation has no finished turn to copy yet.".into());
    }
    Ok(cut)
}

fn write_events(
    source: &Path,
    target: &Path,
    cut: &Cut,
    id: &str,
    cwd: &str,
) -> Result<(), String> {
    let io = |e: std::io::Error| e.to_string();
    let mut reader = BufReader::with_capacity(1 << 20, File::open(source).map_err(io)?);
    let mut first = Vec::new();
    reader.read_until(b'\n', &mut first).map_err(io)?;
    let mut start: Value = serde_json::from_slice(&first)
        .map_err(|e| format!("The saved conversation can't be read: {e}"))?;
    if start["type"] != "session.start" || !start["data"].is_object() {
        return Err("The saved conversation has an unknown format.".into());
    }
    start["data"]["sessionId"] = json!(id);
    start["data"]["context"] = json!({ "cwd": cwd });
    let mut out = BufWriter::with_capacity(1 << 20, File::create(target).map_err(io)?);
    writeln!(out, "{start}").map_err(io)?;
    let rest = cut.bytes.saturating_sub(first.len() as u64);
    std::io::copy(&mut reader.take(rest), &mut out).map_err(io)?;

    let mut parent = cut.last_event.clone().unwrap_or_default();
    let mut append = |kind: &str, data: Value| -> Result<(), String> {
        let event = uuid::Uuid::new_v4().to_string();
        let line = json!({ "type": kind, "data": data, "id": event, "timestamp": timestamp(), "parentId": parent });
        parent = event;
        writeln!(out, "{line}").map_err(io)
    };
    for schedule in &cut.schedules {
        append("session.schedule_cancelled", json!({ "id": schedule }))?;
    }
    if let Some(mode) = cut.mode.as_deref().filter(|m| *m != "interactive") {
        append(
            "session.mode_changed",
            json!({ "previousMode": mode, "newMode": "interactive" }),
        )?;
    }
    out.flush().map_err(io)
}

fn timestamp() -> String {
    chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// The session being copied, and where its copy will end up.
struct Roots<'a> {
    source: &'a Path,
    copy: &'a Path,
}

fn copy_entry(from: &Path, to: &Path, roots: &Roots) -> std::io::Result<()> {
    let kind = std::fs::symlink_metadata(from)?.file_type();
    if kind.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_entry(&entry.path(), &to.join(entry.file_name()), roots)?;
        }
    } else if kind.is_file() {
        // `fs::copy` clones on APFS, so large artifacts cost nothing.
        std::fs::copy(from, to)?;
    } else if let Ok(target) = std::fs::canonicalize(from) {
        // Writing through a link must never reach the parent's files: one
        // inside the session points into the copy, and a file elsewhere is
        // copied. A folder elsewhere stays a link: it may be a whole repo.
        let target = match target.strip_prefix(roots.source) {
            Ok(inside) => roots.copy.join(inside),
            Err(_) if target.is_file() => return std::fs::copy(target, to).map(|_| ()),
            Err(_) => target,
        };
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, to)?;
        #[cfg(not(unix))]
        let _ = target;
    }
    Ok(())
}

/// Copies the session at `source` into `sessions_root`, working in `cwd`, and
/// returns the new session's id and the size of its history. Never writes to the source. A failure leaves
/// nothing behind.
pub fn fork(
    source: &Path,
    sessions_root: &Path,
    cwd: &str,
    name: &str,
) -> Result<(String, u64), String> {
    let cut = find_cut(&source.join("events.jsonl"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let building = sessions_root.join(format!(".fork-{id}"));
    std::fs::create_dir_all(&building).map_err(|e| e.to_string())?;
    let canonical = source.canonicalize().map_err(|e| e.to_string())?;
    let roots = Roots {
        source: &canonical,
        copy: &sessions_root.join(&id),
    };
    match build(source, &building, &roots, &cut, &id, cwd, name).and_then(|()| {
        std::fs::rename(&building, sessions_root.join(&id)).map_err(|e| e.to_string())
    }) {
        Ok(()) => {
            let copied = std::fs::metadata(sessions_root.join(&id).join("events.jsonl"))
                .map(|m| m.len())
                .unwrap_or(0);
            Ok((id, copied))
        }
        Err(error) => {
            let _ = std::fs::remove_dir_all(&building);
            Err(error)
        }
    }
}

fn build(
    source: &Path,
    target: &Path,
    roots: &Roots,
    cut: &Cut,
    id: &str,
    cwd: &str,
    name: &str,
) -> Result<(), String> {
    for entry in std::fs::read_dir(source)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let file = entry.file_name();
        let known = file.to_string_lossy();
        if LEFT_BEHIND.contains(&known.as_ref()) || known.starts_with("inuse.") {
            continue;
        }
        copy_entry(&entry.path(), &target.join(&file), roots)
            .map_err(|e| format!("Couldn't copy {known}: {e}"))?;
    }
    write_events(
        &source.join("events.jsonl"),
        &target.join("events.jsonl"),
        cut,
        id,
        cwd,
    )?;
    if source.join("session.db").exists() {
        copy_database(&source.join("session.db"), &target.join("session.db"))?;
    }
    let (now, quoted) = (timestamp(), |s: &str| Value::from(s).to_string());
    std::fs::write(
        target.join("workspace.yaml"),
        format!(
            "id: {id}\ncwd: {}\nclient_name: github/cli\nname: {}\nuser_named: true\nsummary_count: 0\ncreated_at: {now}\nupdated_at: {now}\n",
            quoted(cwd),
            quoted(name),
        ),
    )
    .map_err(|e| e.to_string())
}

/// Through SQLite's own backup, so a database in use is copied whole.
fn copy_database(from: &Path, to: &Path) -> Result<(), String> {
    let error = |e: rusqlite::Error| format!("Couldn't copy the session's todos: {e}");
    let source =
        rusqlite::Connection::open_with_flags(from, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(error)?;
    source
        .busy_timeout(std::time::Duration::from_secs(5))
        .map_err(error)?;
    let mut target = rusqlite::Connection::open(to).map_err(error)?;
    rusqlite::backup::Backup::new(&source, &mut target)
        .and_then(|b| b.run_to_completion(1000, std::time::Duration::from_millis(5), None))
        .map_err(error)
}

/// Whether the CLI has opened the copy: it writes `session.resume` after the
/// `copied` bytes this module wrote.
pub fn has_opened(session_dir: &Path, copied: u64) -> bool {
    any_event(session_dir, copied, |line| {
        event_type(line).as_deref() == Some("session.resume")
    })
}

/// Whether the session got a message after the first `offset` bytes.
pub fn has_message(session_dir: &Path, offset: u64) -> bool {
    any_event(session_dir, offset, |line| {
        // The CLI also writes empty ones, for its own context.
        event_type(line).as_deref() == Some("user.message")
            && serde_json::from_slice::<Value>(line).is_ok_and(|e| {
                e["data"]["content"]
                    .as_str()
                    .is_some_and(|c| !c.trim().is_empty())
            })
    })
}

/// Reads a line at a time and stops at the first match: a history can be
/// hundreds of megabytes.
fn any_event(session_dir: &Path, offset: u64, wanted: impl Fn(&[u8]) -> bool) -> bool {
    let Ok(mut file) = File::open(session_dir.join("events.jsonl")) else {
        return false;
    };
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return false;
    }
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    while matches!(reader.read_until(b'\n', &mut line), Ok(read) if read > 0) {
        if wanted(&line) {
            return true;
        }
        line.clear();
    }
    false
}

/// How long the session's history is now.
pub fn history_size(session_dir: &Path) -> u64 {
    std::fs::metadata(session_dir.join("events.jsonl"))
        .map(|m| m.len())
        .unwrap_or(0)
}

/// Removes copies a crash left half-made. A recent one may still be being
/// made, by another Workstreams.
pub fn remove_unfinished(sessions_root: &Path) {
    const OLD: std::time::Duration = std::time::Duration::from_secs(24 * 3600);
    for entry in std::fs::read_dir(sessions_root)
        .into_iter()
        .flatten()
        .flatten()
    {
        let ours = entry
            .file_name()
            .to_str()
            .and_then(|n| n.strip_prefix(".fork-"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok());
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|at| at.elapsed().is_ok_and(|age| age > OLD));
        if ours && old {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn read_from(path: &Path, offset: u64) -> std::io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Where a session's own agent is in its turn, as its events tell it.
#[derive(Clone, Copy, Default)]
struct Turn {
    /// `None` until an event says.
    busy: Option<bool>,
    wants_tools: bool,
}

impl Turn {
    /// Takes the next event. `cut_off`: events before the first weren't read.
    fn take(&mut self, line: &[u8], cut_off: bool) {
        let kind = event_type(line);
        let busy = match kind.as_deref() {
            Some("assistant.message" | "user.message" | "assistant.turn_start") => true,
            // Without its message in view, whether it asked for tools is unknown.
            Some("assistant.turn_end") if self.busy.is_none() && cut_off => return,
            Some("assistant.turn_end") => self.wants_tools,
            Some("abort" | "session.task_complete" | "session.resume" | "session.error") => false,
            // Its process ended; a new one hasn't opened it yet.
            Some("session.shutdown") => true,
            Some(kind) if kind.starts_with("tool.") => true,
            _ => return,
        };
        if is_agents(line) {
            return;
        }
        self.busy = Some(busy);
        if kind.as_deref() == Some("assistant.message") {
            self.wants_tools = serde_json::from_slice::<Value>(line).is_ok_and(|e| {
                e["data"]["toolRequests"]
                    .as_array()
                    .is_some_and(|t| !t.is_empty())
            });
        }
    }
}

/// How far a history was read, and what it said up to there.
#[derive(Clone, Copy)]
struct Looked {
    offset: u64,
    turn: Turn,
}

static LOOKED: Mutex<Option<HashMap<PathBuf, Looked>>> = Mutex::new(None);

/// Whether the session's own agent has finished its turn; background agents
/// may still be at work. Read from the end of its history, which can be
/// hundreds of megabytes, and this is asked often: a later look reads only
/// what was added. Between two model calls of one turn it is still busy.
/// Anything unclear counts as busy: the answer decides whether the app types
/// into its terminal.
pub fn is_idle(session_dir: &Path) -> bool {
    let events = session_dir.join("events.jsonl");
    let Ok(length) = std::fs::metadata(&events).map(|m| m.len()) else {
        return false;
    };
    let Ok(mut looked) = LOOKED.lock() else {
        return false;
    };
    let looked = looked.get_or_insert_with(HashMap::new);
    let before = looked.remove(&events).filter(|l| l.offset <= length);
    let found = match before {
        Some(before) => read_from(&events, before.offset)
            .ok()
            .map(|bytes| look(&bytes, before.offset, before.turn, false)),
        None => first_look(&events, length),
    };
    let Some((now, whole)) = found else {
        return false;
    };
    looked.insert(events, now);
    whole && now.turn.busy == Some(false)
}

/// Reads back from the end until an event of the session's own agent says
/// where it is: one huge event, or a background agent's many, can fill a lot.
fn first_look(events: &Path, length: u64) -> Option<(Looked, bool)> {
    let mut tail = 512 * 1024;
    loop {
        let start = length.saturating_sub(tail);
        let bytes = read_from(events, start).ok()?;
        // The first line may have begun before what was read.
        let skip = if start == 0 {
            0
        } else {
            bytes
                .iter()
                .position(|b| *b == b'\n')
                .map_or(bytes.len(), |n| n + 1)
        };
        let found = look(
            &bytes[skip..],
            start + skip as u64,
            Turn::default(),
            start > 0,
        );
        if found.0.turn.busy.is_some() || start == 0 {
            return Some(found);
        }
        tail *= 4;
    }
}

/// Takes the whole events in `bytes`, which begin at `offset`. False when the
/// last one is still being written.
fn look(bytes: &[u8], offset: u64, mut turn: Turn, cut_off: bool) -> (Looked, bool) {
    let end = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |n| n + 1);
    for line in bytes[..end].split(|b| *b == b'\n') {
        turn.take(line, cut_off);
    }
    let offset = offset + end as u64;
    (Looked { offset, turn }, end == bytes.len())
}

pub fn remove(sessions_root: &Path, id: &str) {
    if uuid::Uuid::parse_str(id).is_ok() {
        let _ = std::fs::remove_dir_all(sessions_root.join(id));
    }
}

/// One message of a conversation, for a child reading its parent's history.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Message {
    pub number: usize,
    pub from: &'static str,
    pub at: String,
    pub text: String,
}

/// What was said in a session, oldest first; with `query`, only the messages
/// containing every word of it.
pub fn read_messages(session_dir: &Path, query: Option<&str>) -> Result<Vec<Message>, String> {
    let file = File::open(session_dir.join("events.jsonl"))
        .map_err(|_| "The parent's saved conversation is gone.".to_string())?;
    let words: Vec<String> = query
        .unwrap_or_default()
        .split_whitespace()
        .map(str::to_lowercase)
        .collect();
    let mut messages = Vec::new();
    let mut number = 0;
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut line = Vec::new();
    loop {
        line.clear();
        reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?;
        if line.last() != Some(&b'\n') {
            break;
        }
        let from = match event_type(&line).as_deref() {
            Some("user.message") => "user",
            Some("assistant.message") => "agent",
            _ => continue,
        };
        if is_agents(&line) {
            continue;
        }
        let Ok(event) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let text = event["data"]["content"].as_str().unwrap_or_default().trim();
        if text.is_empty() {
            continue;
        }
        number += 1;
        let folded = text.to_lowercase();
        if words.iter().all(|w| folded.contains(w)) {
            messages.push(Message {
                number,
                from,
                at: event["timestamp"].as_str().unwrap_or_default().to_string(),
                text: text.to_string(),
            });
        }
    }
    Ok(messages)
}

pub fn sessions_root() -> Result<PathBuf, String> {
    Ok(dirs::home_dir()
        .ok_or("no home directory")?
        .join(".copilot")
        .join("session-state"))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Home(PathBuf);
    impl Home {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("ws-fork-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(dir.join("parent/files/deep")).unwrap();
            Self(dir)
        }
        fn parent(&self) -> PathBuf {
            self.0.join("parent")
        }
        fn write(&self, lines: &[String]) {
            std::fs::write(self.parent().join("events.jsonl"), lines.concat()).unwrap();
        }
        fn events(&self, id: &str) -> Vec<Value> {
            std::fs::read_to_string(self.0.join(id).join("events.jsonl"))
                .unwrap()
                .lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect()
        }
    }
    impl Drop for Home {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn event(n: usize, kind: &str, data: Value) -> String {
        format!(
            "{{\"type\":\"{kind}\",\"data\":{data},\"id\":\"e{n}\",\"timestamp\":\"2026-01-01T00:00:{n:02}.000Z\",\"parentId\":null}}\n"
        )
    }

    fn finished_turn() -> Vec<String> {
        vec![
            event(
                0,
                "session.start",
                json!({ "sessionId": "parent", "context": { "cwd": "/old", "branch": "x" } }),
            ),
            event(1, "user.message", json!({ "content": "Remember FACTA" })),
            event(2, "assistant.turn_start", json!({})),
            event(
                3,
                "assistant.message",
                json!({ "content": "Looking", "toolRequests": [{}] }),
            ),
            event(4, "assistant.turn_end", json!({})),
            event(5, "assistant.turn_start", json!({})),
            event(6, "assistant.message", json!({ "content": "Noted" })),
            event(7, "assistant.turn_end", json!({})),
        ]
    }

    fn kinds(events: &[Value]) -> Vec<&str> {
        events.iter().map(|e| e["type"].as_str().unwrap()).collect()
    }

    #[test]
    fn a_copy_ends_at_the_last_finished_turn_and_works_in_its_own_folder() {
        let home = Home::new();
        let mut lines = finished_turn();
        lines.push(event(
            8,
            "user.message",
            json!({ "content": "Remember FACTC" }),
        ));
        lines.push(event(9, "assistant.turn_start", json!({})));
        lines.push(event(
            10,
            "assistant.message",
            json!({ "content": "", "toolRequests": [{}] }),
        ));
        // Between two model calls of the same turn: closed, but not finished.
        lines.push(event(11, "assistant.turn_end", json!({})));
        lines.push("{\"type\":\"tool.exec".into());
        home.write(&lines);
        let before = std::fs::read(home.parent().join("events.jsonl")).unwrap();

        let (id, _) = fork(&home.parent(), &home.0, "/new", "Copy: one").unwrap();
        let events = home.events(&id);
        assert_eq!(events.len(), 8);
        assert_eq!(events[0]["data"]["sessionId"], id);
        assert_eq!(events[0]["data"]["context"], json!({ "cwd": "/new" }));
        assert!(!format!("{events:?}").contains("FACTC"));
        assert_eq!(
            std::fs::read(home.parent().join("events.jsonl")).unwrap(),
            before
        );
        let yaml = std::fs::read_to_string(home.0.join(&id).join("workspace.yaml")).unwrap();
        assert!(
            yaml.contains(&format!("id: {id}\n")) && yaml.contains("name: \"Copy: one\"\n"),
            "{yaml}"
        );
    }

    #[test]
    fn schedules_and_autopilot_stay_with_the_parent() {
        let home = Home::new();
        let mut lines = finished_turn();
        for (n, kind, data) in [
            (8, "session.schedule_created", json!({ "id": 1 })),
            (9, "session.schedule_created", json!({ "id": 2 })),
            (10, "session.schedule_cancelled", json!({ "id": 1 })),
            (
                11,
                "session.mode_changed",
                json!({ "newMode": "autopilot" }),
            ),
        ] {
            lines.push(event(n, kind, data));
        }
        home.write(&lines);
        std::fs::write(home.parent().join("autopilot-objective.json"), "{}").unwrap();
        std::fs::write(home.parent().join("inuse.12.lock"), "12").unwrap();

        let (id, _) = fork(&home.parent(), &home.0, "/new", "n").unwrap();
        let events = home.events(&id);
        let added = &events[12..];
        assert_eq!(
            kinds(added),
            ["session.schedule_cancelled", "session.mode_changed"]
        );
        assert_eq!(added[0]["data"]["id"], 2);
        assert_eq!(added[0]["parentId"], "e11");
        assert_eq!(added[1]["parentId"], added[0]["id"]);
        assert_eq!(added[1]["data"]["newMode"], "interactive");
        for left in ["autopilot-objective.json", "inuse.12.lock"] {
            assert!(!home.0.join(&id).join(left).exists(), "{left}");
        }
    }

    #[test]
    fn files_and_todos_come_along() {
        let home = Home::new();
        home.write(&finished_turn());
        std::fs::write(home.parent().join("files/deep/plan.md"), "the plan").unwrap();
        let todos = rusqlite::Connection::open(home.parent().join("session.db")).unwrap();
        todos
            .execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE todos (id TEXT); INSERT INTO todos VALUES ('t1');")
            .unwrap();

        let (id, _) = fork(&home.parent(), &home.0, "/new", "n").unwrap();
        let copy = home.0.join(&id);
        assert_eq!(
            std::fs::read_to_string(copy.join("files/deep/plan.md")).unwrap(),
            "the plan"
        );
        let copied: String = rusqlite::Connection::open(copy.join("session.db"))
            .unwrap()
            .query_row("SELECT id FROM todos", [], |r| r.get(0))
            .unwrap();
        assert_eq!(copied, "t1");
    }

    #[test]
    fn a_conversation_that_cannot_be_copied_leaves_nothing_behind() {
        let home = Home::new();
        let left = |home: &Home| std::fs::read_dir(&home.0).unwrap().count();
        assert!(
            fork(&home.parent(), &home.0, "/new", "n").is_err(),
            "no history"
        );
        home.write(&["not json\n".to_string()]);
        assert!(
            fork(&home.parent(), &home.0, "/new", "n").is_err(),
            "unreadable history"
        );
        home.write(&finished_turn()[1..]);
        assert!(
            fork(&home.parent(), &home.0, "/new", "n").is_err(),
            "no session.start"
        );
        home.write(&finished_turn()[..3]);
        assert!(
            fork(&home.parent(), &home.0, "/new", "n")
                .unwrap_err()
                .contains("finished turn")
                || left(&home) == 1
        );
        home.write(&finished_turn());
        std::fs::write(
            home.parent().join("session.db"),
            "not a database, but long enough to look like one",
        )
        .unwrap();
        assert!(
            fork(&home.parent(), &home.0, "/new", "n").is_err(),
            "unreadable todos"
        );
        assert_eq!(left(&home), 1, "only the parent remains");
    }

    #[test]
    #[cfg(unix)]
    fn writing_through_a_copied_link_never_reaches_the_parent() {
        use std::os::unix::fs::symlink;
        let home = Home::new();
        home.write(&finished_turn());
        let files = home.parent().join("files");
        std::fs::create_dir_all(&files).unwrap();
        std::fs::write(files.join("notes.md"), "original").unwrap();
        let outside = home.0.join("outside.md");
        std::fs::write(&outside, "original").unwrap();
        symlink(files.join("notes.md"), files.join("absolute.md")).unwrap();
        symlink("notes.md", files.join("relative.md")).unwrap();
        symlink(&outside, files.join("outside.md")).unwrap();
        let (id, _) = fork(&home.parent(), &home.0, "/new", "n").unwrap();
        let copied = home.0.join(&id).join("files");
        assert_eq!(
            std::fs::read_to_string(copied.join("relative.md")).unwrap(),
            "original"
        );
        for link in ["absolute.md", "relative.md", "outside.md"] {
            std::fs::write(copied.join(link), "changed").unwrap();
        }
        let read = |p: &Path| std::fs::read_to_string(p).unwrap();
        assert_eq!(read(&files.join("notes.md")), "original");
        assert_eq!(read(&outside), "original");
        assert_eq!(read(&copied.join("notes.md")), "changed");
    }

    #[test]
    fn one_huge_event_or_an_unreadable_history_counts_as_busy() {
        let home = Home::new();
        let mut lines = finished_turn();
        lines.push(event(8, "user.message", json!({})));
        home.write(&lines);
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(home.parent().join("events.jsonl"))
            .unwrap();
        // Still being written, and longer than what is read at first.
        write!(
            file,
            "{{\"type\":\"system.message\",\"data\":\"{}",
            "x".repeat(700_000)
        )
        .unwrap();
        assert!(!is_idle(&home.parent()));
        std::fs::remove_file(home.parent().join("events.jsonl")).unwrap();
        std::fs::create_dir(home.parent().join("events.jsonl")).unwrap();
        assert!(!is_idle(&home.parent()), "can't be read");
    }

    #[test]
    fn a_copy_counts_as_open_only_once_the_cli_resumed_it() {
        let home = Home::new();
        let mut lines = finished_turn();
        lines.push(event(8, "session.resume", json!({})));
        home.write(&lines);
        let (id, copied) = fork(&home.parent(), &home.0, "/new", "n").unwrap();
        let copy = home.0.join(&id);
        assert!(
            !has_opened(&copy, copied),
            "the parent's own resume doesn't count"
        );
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(copy.join("events.jsonl"))
            .unwrap();
        // The CLI writes a large system message right after resuming.
        let added = [
            event(9, "session.resume", json!({})),
            event(
                10,
                "system.message",
                json!({ "content": "x".repeat(200_000) }),
            ),
        ];
        file.write_all(added.concat().as_bytes()).unwrap();
        assert!(has_opened(&copy, copied));
        remove(&home.0, "../parent");
        remove(&home.0, &id);
        assert!(!copy.exists() && home.parent().exists());
    }

    #[test]
    fn an_agent_is_idle_only_when_its_whole_turn_is_over() {
        let home = Home::new();
        assert!(!is_idle(&home.parent()), "no history yet");
        let mut lines = finished_turn();
        home.write(&lines);
        assert!(is_idle(&home.parent()));
        home.write(&lines[..5]);
        assert!(!is_idle(&home.parent()), "between two model calls");
        lines.push(event(8, "user.message", json!({})));
        // A turn longer than what is read: only tool activity is in sight.
        lines.push(event(
            9,
            "tool.execution_complete",
            json!({ "result": "x".repeat(600_000) }),
        ));
        lines.push(event(10, "tool.execution_start", json!({})));
        home.write(&lines);
        assert!(!is_idle(&home.parent()));
        lines.push(event(11, "abort", json!({})));
        home.write(&lines);
        assert!(is_idle(&home.parent()));
    }

    /// A background agent's event, as the CLI writes it into its parent's history.
    fn agent_event(n: usize, kind: &str, data: Value) -> String {
        event(n, kind, data).replace(",\"id\":", ",\"agentId\":\"a1\",\"id\":")
    }

    fn agent_at_work(from: usize) -> Vec<String> {
        vec![
            agent_event(from, "user.message", json!({ "content": "Fix FACTB" })),
            agent_event(from + 1, "assistant.turn_start", json!({})),
            agent_event(
                from + 2,
                "assistant.message",
                json!({ "content": "On it", "toolRequests": [{}] }),
            ),
            agent_event(from + 3, "assistant.turn_end", json!({})),
            agent_event(from + 4, "tool.execution_start", json!({})),
        ]
    }

    #[test]
    fn a_background_agent_at_work_does_not_make_the_session_busy() {
        let home = Home::new();
        let mut lines = finished_turn();
        lines.extend(agent_at_work(8));
        home.write(&lines);
        assert!(is_idle(&home.parent()));
        // Nor does it end the turn its parent is in.
        lines.push(event(13, "user.message", json!({ "agentId": "a1" })));
        lines.push(event(14, "assistant.turn_start", json!({})));
        lines.push(agent_event(
            15,
            "assistant.message",
            json!({ "content": "Done" }),
        ));
        lines.push(agent_event(16, "assistant.turn_end", json!({})));
        lines.push(agent_event(17, "session.error", json!({})));
        home.write(&lines);
        assert!(!is_idle(&home.parent()));
    }

    #[test]
    fn the_turn_is_found_behind_a_long_stretch_of_a_background_agent() {
        let home = Home::new();
        let mut lines = finished_turn();
        for n in 0..4 {
            lines.push(agent_event(
                8 + n,
                "tool.execution_complete",
                json!({ "result": "x".repeat(600_000) }),
            ));
        }
        home.write(&lines);
        assert!(is_idle(&home.parent()));
        // Later looks read only what was added.
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(home.parent().join("events.jsonl"))
            .unwrap();
        let mut add = |line: &str| file.write_all(line.as_bytes()).unwrap();
        add(&agent_event(20, "assistant.turn_start", json!({})));
        assert!(is_idle(&home.parent()));
        let prompt = event(21, "user.message", json!({}));
        let (half, rest) = prompt.split_at(30);
        add(half);
        assert!(!is_idle(&home.parent()), "an event is being written");
        add(rest);
        assert!(!is_idle(&home.parent()));
        add(&event(22, "assistant.message", json!({ "content": "Hi" })));
        add(&event(23, "assistant.turn_end", json!({})));
        assert!(is_idle(&home.parent()));
        // Written over by a shorter one: read again from scratch.
        home.write(&finished_turn()[..5]);
        assert!(!is_idle(&home.parent()));
    }

    #[test]
    fn a_copy_ends_at_the_sessions_own_last_turn_whatever_a_background_agent_does() {
        let home = Home::new();
        let mut lines = finished_turn();
        lines.extend(agent_at_work(8));
        home.write(&lines);
        let own = |id: &str| {
            let events = home.events(id);
            events[events.len() - 1]["id"].as_str().unwrap().to_string()
        };
        let (id, _) = fork(&home.parent(), &home.0, "/new", "n").unwrap();
        assert_eq!(own(&id), "e7", "all that was said, not what is under way");
        // A new turn of its own under way, in which the agent finishes one.
        lines.push(event(13, "user.message", json!({ "content": "And?" })));
        lines.push(event(14, "assistant.turn_start", json!({})));
        lines.push(agent_event(
            15,
            "assistant.message",
            json!({ "content": "Done" }),
        ));
        lines.push(agent_event(16, "assistant.turn_end", json!({})));
        home.write(&lines);
        let (id, _) = fork(&home.parent(), &home.0, "/new", "n").unwrap();
        assert_eq!(own(&id), "e7", "never in the middle of a turn");
    }

    #[test]
    fn a_background_agents_words_are_not_the_conversations() {
        let home = Home::new();
        let mut lines = finished_turn();
        lines.extend(agent_at_work(8));
        home.write(&lines);
        let said = |query| {
            let found = read_messages(&home.parent(), query).unwrap();
            found.into_iter().map(|m| m.text).collect::<Vec<_>>()
        };
        assert_eq!(said(None), ["Remember FACTA", "Looking", "Noted"]);
        assert!(said(Some("factb")).is_empty());
    }

    #[test]
    fn a_parents_history_can_be_searched_by_words() {
        let home = Home::new();
        home.write(&finished_turn());
        let all = read_messages(&home.parent(), None).unwrap();
        assert_eq!(
            all.iter()
                .map(|m| (m.number, m.from, m.text.as_str()))
                .collect::<Vec<_>>(),
            [
                (1, "user", "Remember FACTA"),
                (2, "agent", "Looking"),
                (3, "agent", "Noted")
            ]
        );
        assert_eq!(
            read_messages(&home.parent(), Some("facta remember"))
                .unwrap()
                .len(),
            1
        );
        assert!(read_messages(&home.parent(), Some("facta nope"))
            .unwrap()
            .is_empty());
        assert!(read_messages(&home.0.join("gone"), None).is_err());
    }
}
