//! Topics (ADR 063): the things you keep caring about. A topic holds
//! workstreams, tags, repos, links and an append-only log.
//!
//! Every workstream is in exactly one topic. The database guarantees it with
//! triggers rather than each creation path remembering to: about ten places
//! insert workstreams, and one that forgot would make a workstream vanish from
//! the list.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

const MIGRATED_KEY: &str = "topics.migrated";

/// Follows every change to which workstreams a topic has, or their status.
/// A topic is archived with its last active workstream, log or not, and so
/// leaves every list; it is removed with its last workstream unless it has a
/// log. The two settling triggers are recreated on every start, so a database
/// made before the log stopped keeping a topic active follows the new rule.
const TRIGGERS: &str = "
    DROP TRIGGER IF EXISTS workstreams_settle_their_topic;
    DROP TRIGGER IF EXISTS workstreams_leave_their_topic;
    CREATE TRIGGER IF NOT EXISTS workstreams_need_a_topic AFTER INSERT ON workstreams
    WHEN NEW.topic_id IS NULL
    BEGIN
        INSERT INTO topics (id, name, status, default_project_id, created_at, updated_at)
        VALUES ('topic-' || NEW.id, NEW.name,
            CASE WHEN NEW.status = 'archived' THEN 'archived' ELSE 'active' END,
            (SELECT id FROM projects WHERE id = NEW.project_id), NEW.created_at, NEW.created_at);
        INSERT INTO topic_repos (topic_id, project_id)
            SELECT 'topic-' || NEW.id, id FROM projects WHERE id = NEW.project_id;
        UPDATE workstreams SET topic_id = 'topic-' || NEW.id WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS workstreams_keep_a_topic BEFORE UPDATE OF topic_id ON workstreams
    WHEN NEW.topic_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'a workstream needs a topic'); END;
    CREATE TRIGGER IF NOT EXISTS workstreams_join_a_topic AFTER INSERT ON workstreams
    WHEN NEW.topic_id IS NOT NULL AND NEW.status NOT IN ('archived', 'archiving')
    BEGIN
        UPDATE topics SET status = 'active' WHERE id = NEW.topic_id AND status <> 'active';
    END;
    CREATE TRIGGER IF NOT EXISTS workstreams_rename_their_topic AFTER UPDATE OF name ON workstreams
    WHEN NEW.name IS NOT OLD.name
    BEGIN
        UPDATE topics SET name = NEW.name, updated_at = NEW.updated_at
        WHERE id = NEW.topic_id AND name = OLD.name
          AND (SELECT COUNT(*) FROM workstreams w WHERE w.topic_id = NEW.topic_id) = 1;
    END;
    CREATE TRIGGER IF NOT EXISTS workstreams_settle_their_topic AFTER UPDATE OF status, topic_id ON workstreams
    BEGIN
        UPDATE topics SET status = 'active'
        WHERE id = NEW.topic_id AND status <> 'active' AND NEW.status NOT IN ('archived', 'archiving');
        UPDATE topics SET status = 'archived'
        WHERE id IN (NEW.topic_id, OLD.topic_id) AND status = 'active'
          AND EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id)
          AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id AND w.status NOT IN ('archived', 'archiving'));
        DELETE FROM topics
        WHERE id = OLD.topic_id AND id IS NOT NEW.topic_id
          AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id)
          AND NOT EXISTS (SELECT 1 FROM topic_log l WHERE l.topic_id = topics.id);
    END;
    CREATE TRIGGER IF NOT EXISTS workstreams_leave_their_topic AFTER DELETE ON workstreams
    BEGIN
        UPDATE topics SET status = 'archived'
        WHERE id = OLD.topic_id AND status = 'active'
          AND EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id)
          AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id AND w.status NOT IN ('archived', 'archiving'));
        DELETE FROM topics
        WHERE id = OLD.topic_id
          AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id)
          AND NOT EXISTS (SELECT 1 FROM topic_log l WHERE l.topic_id = topics.id);
    END;
";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tag {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TopicLink {
    pub id: String,
    pub title: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Topic {
    pub id: String,
    pub name: String,
    /// `active` or `archived`.
    pub status: String,
    pub default_project_id: Option<String>,
    pub tag_ids: Vec<String>,
    pub project_ids: Vec<String>,
    pub links: Vec<TopicLink>,
    pub log_count: i64,
    /// A finished workstream's brief is kept without asking.
    pub auto_remember: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LogEntry {
    pub number: i64,
    /// `None` once erased.
    pub text: Option<String>,
    pub replaces: Option<i64>,
    /// The newest entry that says it replaces this one.
    pub replaced_by: Option<i64>,
    pub author_workstream_id: Option<String>,
    pub author_name: Option<String>,
    pub created_at: String,
    pub erased: bool,
}

impl LogEntry {
    /// Whether agents should still go by this entry.
    pub fn is_current(&self) -> bool {
        !self.erased && self.replaced_by.is_none()
    }
}

fn err(error: impl std::fmt::Display) -> String {
    format!("DB error: {error}")
}

fn exists(conn: &Connection, sql: &str) -> rusqlite::Result<bool> {
    conn.prepare(sql)?.exists([])
}

fn migrated(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM settings WHERE key = ?1)",
        [MIGRATED_KEY],
        |r| r.get(0),
    )
}

/// Before the first migration, copies the whole database next to itself, so
/// the change to every workstream can be undone by hand.
fn back_up(conn: &Connection) -> rusqlite::Result<()> {
    let file: String = conn
        .query_row(
            "SELECT file FROM pragma_database_list WHERE name = 'main'",
            [],
            |r| r.get::<_, Option<String>>(0),
        )?
        .unwrap_or_default();
    let workstreams: i64 = conn.query_row("SELECT COUNT(*) FROM workstreams", [], |r| r.get(0))?;
    if file.is_empty() || workstreams == 0 {
        return Ok(());
    }
    let backup = format!("{file}.before-topics");
    if std::path::Path::new(&backup).exists() {
        return Ok(());
    }
    // Written under another name first: a half-written backup must not count.
    let partial = format!("{backup}.partial");
    let _ = std::fs::remove_file(&partial);
    conn.execute("VACUUM INTO ?1", [&partial])?;
    std::fs::rename(&partial, &backup)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
}

/// Gives every workstream its own topic, once, with its old lane as a tag.
pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    if !migrated(conn)? {
        back_up(conn)?;
        // Lanes exist only in databases from before topics; a newer database
        // has neither the table nor the column (ADR 066).
        let has_lanes = exists(
            conn,
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_lanes'",
        )?;
        let has_lane_column = exists(
            conn,
            "SELECT 1 FROM pragma_table_info('workstreams') WHERE name = 'lane_id'",
        )?;
        let tx = conn.unchecked_transaction()?;
        if has_lanes {
            tx.execute_batch(
                "INSERT OR IGNORE INTO tags (id, name, created_at, updated_at)
                    SELECT id, name, created_at, updated_at FROM work_lanes;",
            )?;
        }
        tx.execute_batch(
            "INSERT INTO topics (id, name, status, default_project_id, created_at, updated_at)
                SELECT 'topic-' || w.id, w.name,
                    CASE WHEN w.status IN ('archived', 'archiving') THEN 'archived' ELSE 'active' END,
                    (SELECT p.id FROM projects p WHERE p.id = w.project_id), w.created_at, w.updated_at
                FROM workstreams w WHERE w.topic_id IS NULL;
             INSERT INTO topic_repos (topic_id, project_id)
                SELECT 'topic-' || w.id, p.id FROM workstreams w JOIN projects p ON p.id = w.project_id
                WHERE w.topic_id IS NULL;",
        )?;
        if has_lane_column {
            tx.execute_batch(
                "INSERT INTO topic_tags (topic_id, tag_id)
                    SELECT 'topic-' || w.id, t.id FROM workstreams w JOIN tags t ON t.id = w.lane_id
                    WHERE w.topic_id IS NULL;",
            )?;
        }
        tx.execute_batch(
            "UPDATE workstreams SET topic_id = 'topic-' || id WHERE topic_id IS NULL;",
        )?;
        tx.execute(
            "INSERT INTO settings (key, value) VALUES (?1, '1')",
            [MIGRATED_KEY],
        )?;
        tx.commit()?;
    }
    conn.execute_batch(TRIGGERS)?;
    archive_settled_topics(conn)
}

/// Archives every active topic whose workstreams are all archived: the ones
/// left active by the earlier rule (a log kept them) or made before the
/// triggers. Cheap and idempotent, so it runs on every start.
pub fn archive_settled_topics(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE topics SET status = 'archived'
         WHERE status = 'active'
           AND EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id)
           AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.topic_id = topics.id AND w.status NOT IN ('archived', 'archiving'))",
        [],
    )?;
    Ok(())
}

fn validate_name(what: &str, name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(format!("A {what} needs a name"));
    }
    Ok(trimmed.to_string())
}

// ── Tags ───────────────────────────────────────────────────────────────

pub fn list_tags(db: &Connection) -> Result<Vec<Tag>, String> {
    let mut statement = db.prepare("SELECT id, name FROM tags").map_err(err)?;
    let rows = statement
        .query_map([], |r| {
            Ok(Tag {
                id: r.get(0)?,
                name: r.get(1)?,
            })
        })
        .map_err(err)?;
    rows.collect::<Result<_, _>>().map_err(err)
}

/// Folds in Rust: SQLite's `lower()` is ASCII-only, so `Équipe` and `équipe`
/// would be two tags here and one in the in-memory backend.
fn find_tag(db: &Connection, name: &str) -> Result<Option<Tag>, String> {
    let folded = name.trim().to_lowercase();
    Ok(list_tags(db)?
        .into_iter()
        .find(|t| t.name.to_lowercase() == folded))
}

/// Creates a tag, or returns the one with that name.
pub fn upsert_tag(db: &Connection, name: &str) -> Result<Tag, String> {
    let name = validate_name("tag", name)?;
    if let Some(tag) = find_tag(db, &name)? {
        return Ok(tag);
    }
    let tag = Tag {
        id: uuid::Uuid::new_v4().to_string(),
        name,
    };
    db.execute(
        "INSERT INTO tags (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![tag.id, tag.name, crate::now()],
    )
    .map_err(err)?;
    Ok(tag)
}

pub fn rename_tag(db: &Connection, id: &str, name: &str) -> Result<(), String> {
    let name = validate_name("tag", name)?;
    if let Some(other) = find_tag(db, &name)?.filter(|t| t.id != id) {
        return Err(format!("A tag named {} already exists", other.name));
    }
    db.execute(
        "UPDATE tags SET name = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, name, crate::now()],
    )
    .map_err(err)?;
    Ok(())
}

// ── Topics ─────────────────────────────────────────────────────────────

fn ids(db: &Connection, sql: &str, topic_id: &str) -> Result<Vec<String>, String> {
    let mut statement = db.prepare_cached(sql).map_err(err)?;
    let rows = statement.query_map([topic_id], |r| r.get(0)).map_err(err)?;
    rows.collect::<Result<_, _>>().map_err(err)
}

pub fn list_topics(db: &Connection) -> Result<Vec<Topic>, String> {
    let mut statement = db
        .prepare(
            "SELECT id, name, status, default_project_id,
                (SELECT COUNT(*) FROM topic_log l WHERE l.topic_id = t.id), auto_remember
             FROM topics t ORDER BY created_at, id",
        )
        .map_err(err)?;
    let mut topics = statement
        .query_map([], |r| {
            Ok(Topic {
                id: r.get(0)?,
                name: r.get(1)?,
                status: r.get(2)?,
                default_project_id: r.get(3)?,
                log_count: r.get(4)?,
                auto_remember: r.get(5)?,
                tag_ids: vec![],
                project_ids: vec![],
                links: vec![],
            })
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let mut links = db
        .prepare(
            "SELECT id, title, url FROM topic_links WHERE topic_id = ?1 ORDER BY created_at, rowid",
        )
        .map_err(err)?;
    for topic in &mut topics {
        topic.tag_ids = ids(
            db,
            "SELECT tag_id FROM topic_tags WHERE topic_id = ?1 ORDER BY rowid",
            &topic.id,
        )?;
        topic.project_ids = ids(
            db,
            "SELECT project_id FROM topic_repos WHERE topic_id = ?1 ORDER BY rowid",
            &topic.id,
        )?;
        topic.links = links
            .query_map([&topic.id], |r| {
                Ok(TopicLink {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    url: r.get(2)?,
                })
            })
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err)?;
    }
    Ok(topics)
}

pub fn get_topic(db: &Connection, id: &str) -> Result<Topic, String> {
    list_topics(db)?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| format!("No topic with id {id}"))
}

pub fn topic_of(db: &Connection, workstream_id: &str) -> Result<String, String> {
    db.query_row(
        "SELECT topic_id FROM workstreams WHERE id = ?1",
        [workstream_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(err)?
    .ok_or_else(|| format!("No workstream with id {workstream_id}"))
}

/// Topics a person could mean by `wanted`: the one with that id, else those
/// with that name, active ones first choice.
pub fn find_topics(db: &Connection, wanted: &str) -> Result<Vec<Topic>, String> {
    let all = list_topics(db)?;
    if let Some(topic) = all.iter().find(|t| t.id == wanted) {
        return Ok(vec![topic.clone()]);
    }
    let folded = wanted.trim().to_lowercase();
    let named: Vec<Topic> = all
        .into_iter()
        .filter(|t| t.name.trim().to_lowercase() == folded)
        .collect();
    let active: Vec<Topic> = named
        .iter()
        .filter(|t| t.status == "active")
        .cloned()
        .collect();
    Ok(if active.is_empty() { named } else { active })
}

pub fn create_topic(
    db: &Connection,
    name: &str,
    default_project_id: Option<&str>,
) -> Result<Topic, String> {
    let name = validate_name("topic", name)?;
    let id = uuid::Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO topics (id, name, status, created_at, updated_at) VALUES (?1, ?2, 'active', ?3, ?3)",
        params![id, name, crate::now()],
    )
    .map_err(err)?;
    if let Some(project) = default_project_id {
        set_default_repo(db, &id, Some(project))?;
    }
    get_topic(db, &id)
}

pub fn rename_topic(db: &Connection, id: &str, name: &str) -> Result<(), String> {
    let name = validate_name("topic", name)?;
    db.execute(
        "UPDATE topics SET name = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, name, crate::now()],
    )
    .map_err(err)?;
    Ok(())
}

/// Puts a topic away by hand (one with a log stays when its workstreams go).
pub fn set_topic_archived(db: &Connection, id: &str, archived: bool) -> Result<(), String> {
    let busy: bool = db
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM workstreams WHERE topic_id = ?1 AND status NOT IN ('archived', 'archiving'))",
            [id],
            |r| r.get(0),
        )
        .map_err(err)?;
    if archived && busy {
        return Err("Archive its workstreams first.".into());
    }
    db.execute(
        "UPDATE topics SET status = ?2, updated_at = ?3 WHERE id = ?1",
        params![
            id,
            if archived { "archived" } else { "active" },
            crate::now()
        ],
    )
    .map_err(err)?;
    Ok(())
}

pub fn move_workstream(db: &Connection, workstream_id: &str, topic_id: &str) -> Result<(), String> {
    get_topic(db, topic_id)?;
    let changed = db
        .execute(
            "UPDATE workstreams SET topic_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![workstream_id, topic_id, crate::now()],
        )
        .map_err(err)?;
    if changed == 0 {
        return Err(format!("No workstream with id {workstream_id}"));
    }
    Ok(())
}

fn replace_set(
    db: &Connection,
    table: &str,
    column: &str,
    topic_id: &str,
    wanted: &[String],
) -> Result<(), String> {
    let tx = db.unchecked_transaction().map_err(err)?;
    tx.execute(
        &format!("DELETE FROM {table} WHERE topic_id = ?1"),
        [topic_id],
    )
    .map_err(err)?;
    for id in wanted {
        tx.execute(
            &format!("INSERT OR IGNORE INTO {table} (topic_id, {column}) VALUES (?1, ?2)"),
            params![topic_id, id],
        )
        .map_err(err)?;
    }
    tx.commit().map_err(err)
}

pub fn set_tags(db: &Connection, topic_id: &str, tag_ids: &[String]) -> Result<(), String> {
    replace_set(db, "topic_tags", "tag_id", topic_id, tag_ids)
}

/// Sets a topic's repos; a default that is no longer among them is cleared.
pub fn set_repos(db: &Connection, topic_id: &str, project_ids: &[String]) -> Result<(), String> {
    replace_set(db, "topic_repos", "project_id", topic_id, project_ids)?;
    db.execute(
        "UPDATE topics SET default_project_id = NULL WHERE id = ?1
           AND default_project_id NOT IN (SELECT project_id FROM topic_repos WHERE topic_id = ?1)",
        [topic_id],
    )
    .map_err(err)?;
    Ok(())
}

pub fn add_repo(db: &Connection, topic_id: &str, project_id: &str) -> Result<(), String> {
    db.execute(
        "INSERT OR IGNORE INTO topic_repos (topic_id, project_id) VALUES (?1, ?2)",
        params![topic_id, project_id],
    )
    .map_err(err)?;
    db.execute(
        "UPDATE topics SET default_project_id = ?2 WHERE id = ?1 AND default_project_id IS NULL",
        params![topic_id, project_id],
    )
    .map_err(err)?;
    Ok(())
}

pub fn set_auto_remember(db: &Connection, id: &str, on: bool) -> Result<(), String> {
    db.execute(
        "UPDATE topics SET auto_remember = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, on, crate::now()],
    )
    .map_err(err)?;
    Ok(())
}

pub fn set_default_repo(
    db: &Connection,
    topic_id: &str,
    project_id: Option<&str>,
) -> Result<(), String> {
    if let Some(project) = project_id {
        add_repo(db, topic_id, project)?;
    }
    db.execute(
        "UPDATE topics SET default_project_id = ?2 WHERE id = ?1",
        params![topic_id, project_id],
    )
    .map_err(err)?;
    Ok(())
}

pub fn web_address(url: &str) -> Result<&str, String> {
    let url = url.trim();
    if url.starts_with("https://") || url.starts_with("http://") {
        Ok(url)
    } else {
        Err("A link needs an http:// or https:// address".into())
    }
}

/// Adds a link, or returns the one already on the topic with that address.
pub fn add_link(
    db: &Connection,
    topic_id: &str,
    title: &str,
    url: &str,
) -> Result<TopicLink, String> {
    let url = web_address(url)?;
    let topic = get_topic(db, topic_id)?;
    if let Some(link) = topic.links.into_iter().find(|l| l.url == url) {
        return Ok(link);
    }
    let title = match title.trim() {
        "" => url,
        title => title,
    };
    let link = TopicLink {
        id: uuid::Uuid::new_v4().to_string(),
        title: title.into(),
        url: url.into(),
    };
    db.execute(
        "INSERT INTO topic_links (id, topic_id, title, url, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![link.id, topic_id, link.title, link.url, crate::now()],
    )
    .map_err(err)?;
    Ok(link)
}

// ── The log ────────────────────────────────────────────────────────────

/// The whole log, oldest first.
pub fn list_log(db: &Connection, topic_id: &str) -> Result<Vec<LogEntry>, String> {
    let mut statement = db
        .prepare(
            "SELECT number, text, replaces, author_workstream_id, author_name, created_at, erased_at IS NOT NULL,
                (SELECT MAX(n.number) FROM topic_log n
                 WHERE n.topic_id = l.topic_id AND n.replaces = l.number AND n.erased_at IS NULL)
             FROM topic_log l WHERE topic_id = ?1 ORDER BY number",
        )
        .map_err(err)?;
    let rows = statement
        .query_map([topic_id], |r| {
            Ok(LogEntry {
                number: r.get(0)?,
                text: r.get(1)?,
                replaces: r.get(2)?,
                author_workstream_id: r.get(3)?,
                author_name: r.get(4)?,
                created_at: r.get(5)?,
                erased: r.get(6)?,
                replaced_by: r.get(7)?,
            })
        })
        .map_err(err)?;
    rows.collect::<Result<_, _>>().map_err(err)
}

/// Appends an entry. The author is a workstream, or you when there is none.
pub fn add_log(
    db: &Connection,
    topic_id: &str,
    text: &str,
    replaces: Option<i64>,
    author_workstream_id: Option<&str>,
) -> Result<LogEntry, String> {
    insert_log(db, topic_id, text, replaces, author_workstream_id)?;
    list_log(db, topic_id)?
        .pop()
        .ok_or_else(|| "The entry wasn't saved".into())
}

/// One statement picks the number and inserts, so entries never share one.
pub fn insert_log(
    db: &Connection,
    topic_id: &str,
    text: &str,
    replaces: Option<i64>,
    author_workstream_id: Option<&str>,
) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("A log entry needs some text".into());
    }
    if let Some(number) = replaces {
        let known: bool = db
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM topic_log WHERE topic_id = ?1 AND number = ?2)",
                params![topic_id, number],
                |r| r.get(0),
            )
            .map_err(err)?;
        if !known {
            return Err(format!("There is no entry #{number} to replace"));
        }
    }
    db.execute(
        "INSERT INTO topic_log (topic_id, number, text, replaces, author_workstream_id, author_name, created_at)
         VALUES (?1, (SELECT COALESCE(MAX(number), 0) + 1 FROM topic_log WHERE topic_id = ?1), ?2, ?3, ?4,
                 (SELECT name FROM workstreams WHERE id = ?4), ?5)",
        params![topic_id, text, replaces, author_workstream_id, crate::now()],
    )
    .map_err(err)?;
    Ok(())
}

/// Set while erased text may still be in the database's files.
const SCRUB_KEY: &str = "topics.scrub";

/// Erases an entry's text for good, leaving its number and an "erased" mark.
/// SQLite leaves old bytes in its files, so [`scrub`] must follow.
pub fn erase_log(db: &Connection, topic_id: &str, number: i64) -> Result<(), String> {
    let tx = db.unchecked_transaction().map_err(err)?;
    let changed = tx
        .execute(
            "UPDATE topic_log SET text = NULL, erased_at = ?3 WHERE topic_id = ?1 AND number = ?2 AND erased_at IS NULL",
            params![topic_id, number, crate::now()],
        )
        .map_err(err)?;
    if changed == 0 {
        return Err(format!("There is no entry #{number} to erase"));
    }
    tx.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, '1')",
        [SCRUB_KEY],
    )
    .map_err(err)?;
    tx.commit().map_err(err)
}

/// Whether an erased entry still has to be removed from the files.
pub fn needs_scrub(db: &Connection) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM settings WHERE key = ?1)",
        [SCRUB_KEY],
        |r| r.get(0),
    )
    .map_err(err)
}

/// Rewrites the database from what is in it now and empties its write-ahead
/// log, so nothing deleted stays in either: not an erased entry, nor the copy
/// a Finish proposal held. Overwriting the row alone (`secure_delete`) missed
/// the bytes SQLite leaves when it moves rows between pages. On a connection of
/// its own; false while something else is using the database.
pub fn scrub(path: &str) -> Result<bool, String> {
    let db = Connection::open(path).map_err(err)?;
    db.busy_timeout(std::time::Duration::from_secs(2))
        .map_err(err)?;
    if db.execute_batch("VACUUM").is_err() {
        return Ok(false);
    }
    let busy: i64 = db
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))
        .map_err(err)?;
    if busy != 0 {
        return Ok(false);
    }
    db.execute("DELETE FROM settings WHERE key = ?1", [SCRUB_KEY])
        .map_err(err)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::db::init_db(&conn).unwrap();
        conn
    }

    #[test]
    fn the_database_itself_refuses_a_missing_topic_and_a_replaced_entry() {
        let conn = db();
        add_ws(&conn, "w1", "Mine", "active");
        add_log(&conn, "topic-w1", "Kept", None, None).unwrap();
        for change in [
            "UPDATE workstreams SET topic_id = NULL",
            "INSERT OR REPLACE INTO topic_log (topic_id, number, text, created_at) VALUES ('topic-w1', 1, 'Changed', '1')",
        ] {
            assert!(conn.execute(change, []).is_err(), "{change}");
        }
        assert_eq!(topic_of(&conn, "w1").unwrap(), "topic-w1");
        assert_eq!(
            list_log(&conn, "topic-w1").unwrap()[0].text.as_deref(),
            Some("Kept")
        );
    }

    struct TempDir(std::path::PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("ws-topics-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn add_ws(db: &Connection, id: &str, name: &str, status: &str) {
        db.execute(
            "INSERT INTO workstreams (id, name, status, created_at, updated_at) VALUES (?1, ?2, ?3, '1', '1')",
            params![id, name, status],
        )
        .unwrap();
    }

    fn set_status(db: &Connection, id: &str, status: &str) {
        db.execute(
            "UPDATE workstreams SET status = ?2 WHERE id = ?1",
            params![id, status],
        )
        .unwrap();
    }

    fn status(db: &Connection, topic: &str) -> Option<String> {
        list_topics(db)
            .unwrap()
            .into_iter()
            .find(|t| t.id == topic)
            .map(|t| t.status)
    }

    /// A database as it was before topics: no topic rows or triggers.
    fn before_topics(path: &std::path::Path) {
        let conn = crate::db::open_db(path).unwrap();
        conn.execute_batch(
            "DROP TRIGGER workstreams_need_a_topic; DROP TRIGGER workstreams_settle_their_topic;
             DROP TRIGGER workstreams_join_a_topic; DROP TRIGGER workstreams_leave_their_topic;
             DROP TRIGGER workstreams_rename_their_topic;
             DELETE FROM settings WHERE key = 'topics.migrated';
             INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p1', 'Repo', '/r', '1', '1');
             CREATE TABLE work_lanes (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             ALTER TABLE workstreams ADD COLUMN lane_id TEXT REFERENCES work_lanes(id) ON DELETE SET NULL;
             INSERT INTO work_lanes (id, name, created_at, updated_at) VALUES ('l1', 'Personal', '1', '1'), ('l2', 'Unused', '1', '1');
             INSERT INTO workstreams (id, name, status, lane_id, project_id, created_at, updated_at) VALUES
                ('a', 'Hotels', 'active', 'l1', NULL, '1', '1'),
                ('b', 'Storage', 'active', NULL, 'p1', '2', '2'),
                ('c', 'Storage', 'archived', 'l1', NULL, '3', '3'),
                ('d', 'Broken', 'create_failed', NULL, NULL, '4', '4');
             INSERT INTO tiles (id, workstream_id, tile_type, config_json, created_at, updated_at)
                VALUES ('t1', 'a', 'copilot_session', '{\"copilot_session_id\":\"s\"}', '1', '1');",
        )
        .unwrap();
    }

    #[test]
    fn migrating_gives_each_workstream_its_topic_once_with_its_lane_as_a_tag() {
        let dir = TempDir::new();
        let path = dir.path().join("ws.db");
        before_topics(&path);
        let conn = crate::db::open_db(&path).unwrap();
        let topics = list_topics(&conn).unwrap();
        let seen: Vec<_> = topics
            .iter()
            .map(|t| {
                (
                    t.name.as_str(),
                    t.status.as_str(),
                    t.tag_ids.join(","),
                    t.default_project_id.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                ("Hotels", "active", "l1".to_string(), None),
                ("Storage", "active", String::new(), Some("p1")),
                ("Storage", "archived", "l1".to_string(), None),
                ("Broken", "active", String::new(), None),
            ]
        );
        assert_eq!(
            list_tags(&conn).unwrap().len(),
            2,
            "an unused lane is still a tag"
        );
        assert_eq!(topic_of(&conn, "a").unwrap(), topics[0].id);
        let config: String = conn
            .query_row("SELECT config_json FROM tiles WHERE id = 't1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(config.contains("copilot_session_id"));
        let lanes_left = conn
            .prepare("SELECT 1 FROM sqlite_master WHERE name = 'work_lanes'")
            .unwrap()
            .exists([])
            .unwrap();
        assert!(
            !lanes_left,
            "the lanes are copied first, then their table is retired"
        );

        // A tag deleted later stays deleted: the migration runs once.
        conn.execute("DELETE FROM tags WHERE id = 'l1'", [])
            .unwrap();
        drop(conn);
        let conn = crate::db::open_db(&path).unwrap();
        assert_eq!(list_tags(&conn).unwrap().len(), 1);
        assert_eq!(list_topics(&conn).unwrap().len(), 4);
    }

    #[test]
    fn migrating_first_backs_up_the_database_as_it_was() {
        let dir = TempDir::new();
        let path = dir.path().join("ws.db");
        before_topics(&path);
        drop(crate::db::open_db(&path).unwrap());
        let backup = Connection::open(dir.path().join("ws.db.before-topics")).unwrap();
        let (workstreams, in_topics): (i64, i64) = backup
            .query_row(
                "SELECT COUNT(*), COUNT(topic_id) FROM workstreams",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((workstreams, in_topics), (4, 0));
    }

    #[test]
    fn a_new_database_is_not_backed_up() {
        let dir = TempDir::new();
        drop(crate::db::open_db(&dir.path().join("ws.db")).unwrap());
        assert!(!dir.path().join("ws.db.before-topics").exists());
    }

    #[test]
    fn a_workstream_inserted_anywhere_gets_its_own_topic() {
        let db = db();
        add_ws(&db, "a", "Triage", "active");
        let topic = get_topic(&db, &topic_of(&db, "a").unwrap()).unwrap();
        assert_eq!(
            (topic.name.as_str(), topic.status.as_str()),
            ("Triage", "active")
        );
    }

    #[test]
    fn moving_the_last_workstream_removes_a_topic_without_a_log_and_keeps_one_with_a_log() {
        let db = db();
        for (id, name) in [("a", "Madrid"), ("b", "Flights"), ("c", "Airbnb")] {
            add_ws(&db, id, name, "active");
        }
        let (madrid, flights, airbnb) = (
            topic_of(&db, "a").unwrap(),
            topic_of(&db, "b").unwrap(),
            topic_of(&db, "c").unwrap(),
        );
        add_log(&db, &airbnb, "Near a metro", None, None).unwrap();
        move_workstream(&db, "b", &madrid).unwrap();
        move_workstream(&db, "c", &madrid).unwrap();
        assert_eq!(status(&db, &flights), None);
        assert_eq!(status(&db, &airbnb).as_deref(), Some("active"));
        assert!(move_workstream(&db, "a", "nope").is_err());
        assert_eq!(topic_of(&db, "a").unwrap(), madrid);
    }

    #[test]
    fn a_topic_is_archived_with_its_last_workstream_even_with_a_log() {
        let db = db();
        add_ws(&db, "a", "One-off", "active");
        add_ws(&db, "b", "Known", "active");
        let (one_off, known) = (topic_of(&db, "a").unwrap(), topic_of(&db, "b").unwrap());
        add_log(&db, &known, "A fact", None, None).unwrap();
        set_status(&db, "a", "archived");
        set_status(&db, "b", "archived");
        assert_eq!(status(&db, &one_off).as_deref(), Some("archived"));
        assert_eq!(status(&db, &known).as_deref(), Some("archived"));
        set_status(&db, "a", "active");
        assert_eq!(status(&db, &one_off).as_deref(), Some("active"));
        assert!(set_topic_archived(&db, &one_off, true).is_err());
        // Deleting the last active one leaves only archived ones: archived too.
        add_ws(&db, "c", "Third", "active");
        move_workstream(&db, "c", &one_off).unwrap();
        set_status(&db, "a", "archived");
        db.execute("DELETE FROM workstreams WHERE id = 'c'", [])
            .unwrap();
        assert_eq!(status(&db, &one_off).as_deref(), Some("archived"));
    }

    #[test]
    fn starting_archives_topics_left_active_with_only_archived_workstreams() {
        let db = db();
        add_ws(&db, "a", "Old", "active");
        add_ws(&db, "b", "Live", "active");
        let (old, live) = (topic_of(&db, "a").unwrap(), topic_of(&db, "b").unwrap());
        add_log(&db, &old, "A fact", None, None).unwrap();
        // As a database from before: the old trigger left it active.
        db.execute_batch("DROP TRIGGER workstreams_settle_their_topic;")
            .unwrap();
        set_status(&db, "a", "archived");
        assert_eq!(status(&db, &old).as_deref(), Some("active"));
        migrate(&db).unwrap();
        assert_eq!(status(&db, &old).as_deref(), Some("archived"));
        assert_eq!(status(&db, &live).as_deref(), Some("active"));
        // And the recreated trigger follows the new rule from then on.
        set_status(&db, "a", "active");
        set_status(&db, "a", "archived");
        assert_eq!(status(&db, &old).as_deref(), Some("archived"));
    }

    #[test]
    fn deleting_the_last_workstream_removes_its_topic() {
        let db = db();
        add_ws(&db, "a", "One-off", "active");
        db.execute("DELETE FROM workstreams WHERE id = 'a'", [])
            .unwrap();
        assert!(list_topics(&db).unwrap().is_empty());
    }

    #[test]
    fn renaming_a_lone_workstream_renames_the_topic_it_named() {
        let db = db();
        add_ws(&db, "a", "Old", "active");
        let topic = topic_of(&db, "a").unwrap();
        let rename = |id: &str, name: &str| {
            db.execute(
                "UPDATE workstreams SET name = ?2 WHERE id = ?1",
                params![id, name],
            )
            .unwrap();
        };
        rename("a", "New");
        assert_eq!(get_topic(&db, &topic).unwrap().name, "New");
        rename_topic(&db, &topic, "Mine").unwrap();
        rename("a", "Newer");
        assert_eq!(
            get_topic(&db, &topic).unwrap().name,
            "Mine",
            "a topic you named keeps its name"
        );
    }

    #[test]
    fn log_entries_are_numbered_and_the_database_refuses_changes() {
        let db = db();
        add_ws(&db, "a", "Madrid", "active");
        let topic = topic_of(&db, "a").unwrap();
        add_log(&db, &topic, " Travel in February ", None, Some("a")).unwrap();
        let second = add_log(&db, &topic, "Travel in March", Some(1), None).unwrap();
        assert_eq!((second.number, second.replaces), (2, Some(1)));
        let log = list_log(&db, &topic).unwrap();
        assert_eq!(log[0].text.as_deref(), Some("Travel in February"));
        assert_eq!(
            (log[0].author_name.as_deref(), log[0].replaced_by),
            (Some("Madrid"), Some(2))
        );
        assert_eq!((log[0].is_current(), log[1].is_current()), (false, true));
        for sql in [
            "UPDATE topic_log SET text = 'x' WHERE number = 1",
            "UPDATE topic_log SET text = 'x', erased_at = '1' WHERE number = 1",
            "DELETE FROM topic_log",
            "DELETE FROM topics",
        ] {
            assert!(db.execute(sql, []).is_err(), "{sql}");
        }
        assert!(add_log(&db, &topic, "x", Some(9), None).is_err());
        assert!(add_log(&db, &topic, "  ", None, None).is_err());
        assert_eq!(list_log(&db, &topic).unwrap().len(), 2);
    }

    #[test]
    fn erasing_removes_the_text_from_the_files_and_keeps_the_number() {
        let dir = TempDir::new();
        let path = dir.path().join("ws.db");
        let db = crate::db::open_db(&path).unwrap();
        add_ws(&db, "a", "Madrid", "active");
        let topic = topic_of(&db, "a").unwrap();
        add_log(&db, &topic, "kept", None, None).unwrap();
        add_log(&db, &topic, "SECRET-MARKER-4711", Some(1), None).unwrap();
        erase_log(&db, &topic, 2).unwrap();
        // Many entries after it make SQLite move rows between pages.
        for n in 0..150 {
            add_log(
                &db,
                &topic,
                &format!("later {n} {}", "word ".repeat(40)),
                None,
                None,
            )
            .unwrap();
        }
        db.execute("INSERT INTO agent_asks (id, kind, workstream_id, status, data_json, created_at) VALUES ('q', 'finish', 'a', 'ready', '{\"text\":\"SECRET-MARKER-4711\"}', '1')", []).unwrap();
        db.execute("DELETE FROM agent_asks", []).unwrap();
        assert!(needs_scrub(&db).unwrap());
        assert!(scrub(path.to_str().unwrap()).unwrap());
        assert!(!needs_scrub(&db).unwrap());
        for file in std::fs::read_dir(dir.path()).unwrap().flatten() {
            let bytes = std::fs::read(file.path()).unwrap();
            assert!(
                !bytes.windows(18).any(|w| w == b"SECRET-MARKER-4711"),
                "{:?}",
                file.path()
            );
        }
        let log = list_log(&db, &topic).unwrap();
        assert_eq!(
            (log[1].number, log[1].erased, log[1].text.clone()),
            (2, true, None)
        );
        assert!(
            log[0].is_current(),
            "an erased entry no longer replaces another"
        );
        assert!(erase_log(&db, &topic, 2).is_err());
    }

    #[test]
    fn repos_links_and_tags_belong_to_a_topic() {
        let db = db();
        db.execute_batch(
            "INSERT INTO projects (id, name, directory, created_at, updated_at) VALUES ('p1', 'A', '/a', '1', '1'), ('p2', 'B', '/b', '1', '1');",
        )
        .unwrap();
        let topic = create_topic(&db, " Kaksin ", Some("p1")).unwrap();
        assert_eq!(
            (topic.name.as_str(), topic.default_project_id.as_deref()),
            ("Kaksin", Some("p1"))
        );
        set_default_repo(&db, &topic.id, Some("p2")).unwrap();
        assert_eq!(get_topic(&db, &topic.id).unwrap().project_ids, ["p1", "p2"]);
        set_repos(&db, &topic.id, &["p1".into()]).unwrap();
        assert_eq!(get_topic(&db, &topic.id).unwrap().default_project_id, None);
        let tag = upsert_tag(&db, "Équipe").unwrap();
        assert_eq!(upsert_tag(&db, " équipe ").unwrap().id, tag.id);
        let tools = upsert_tag(&db, "Tools").unwrap();
        assert!(rename_tag(&db, &tools.id, "ÉQUIPE").is_err());
        set_tags(&db, &topic.id, &[tag.id.clone(), tools.id.clone()]).unwrap();
        assert_eq!(
            get_topic(&db, &topic.id).unwrap().tag_ids,
            [tag.id, tools.id]
        );
        let link = add_link(&db, &topic.id, "", "https://x.test").unwrap();
        assert_eq!(
            add_link(&db, &topic.id, "Again", "https://x.test")
                .unwrap()
                .id,
            link.id
        );
        assert!(add_link(&db, &topic.id, "Bad", "javascript:alert(1)").is_err());
        assert!(create_topic(&db, " ", None).is_err());
    }

    #[test]
    fn a_topic_is_found_by_id_or_name_preferring_active_ones() {
        let db = db();
        add_ws(&db, "a", "Storage", "active");
        add_ws(&db, "b", "storage", "archived");
        assert_eq!(find_topics(&db, " STORAGE").unwrap()[0].id, "topic-a");
        assert_eq!(find_topics(&db, "topic-b").unwrap().len(), 1);
        add_ws(&db, "c", "Storage", "active");
        assert_eq!(find_topics(&db, "storage").unwrap().len(), 2);
        assert!(find_topics(&db, "nope").unwrap().is_empty());
    }

    #[test]
    fn a_topic_remembers_by_itself_only_when_told_to() {
        let db = db();
        let id = create_topic(&db, "Money", None).unwrap().id;
        assert!(!get_topic(&db, &id).unwrap().auto_remember);
        set_auto_remember(&db, &id, true).unwrap();
        assert!(get_topic(&db, &id).unwrap().auto_remember);
    }
}
