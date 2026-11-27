//! The daily failure digest of Daily-failures pipelines (ADR 045).
//!
//! A pipeline in Daily failures mode notifies no single run. Its runs are
//! kept here instead, and once a day, at one global digest time, each such
//! pipeline with at least one failed run since its previous digest gets one
//! Inbox entry summarising them. Each failed run also gets the name of its
//! failing step, from one ADO timeline request, capped per pipeline per day.
//!
//! Everything clock-dependent takes a [`Clock`], so tests drive time (DST
//! days included) without waiting for it.

use chrono::{DateTime, Datelike, Duration, NaiveDateTime, NaiveTime, TimeZone, Utc, Weekday};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::pipeline_inbox::Run;

/// Failed runs per pipeline per local day whose failing step is fetched.
pub const FETCHES_PER_DAY: i64 = 20;
/// The longest gap one digest covers (a missed digest after a long absence).
pub const MAX_WINDOW_DAYS: i64 = 7;

/// A time zone, as far as the digest needs one.
pub trait Zone: Send + Sync {
    /// The wall-clock time of an instant.
    fn local(&self, at: DateTime<Utc>) -> NaiveDateTime;
    /// The instant a wall-clock time names: the earlier one when the clock is
    /// set back, the first instant after the gap when it springs forward.
    fn instant(&self, local: NaiveDateTime) -> DateTime<Utc>;
}

/// The machine's time zone.
pub struct SystemZone;

impl Zone for SystemZone {
    fn local(&self, at: DateTime<Utc>) -> NaiveDateTime {
        at.with_timezone(&chrono::Local).naive_local()
    }

    fn instant(&self, local: NaiveDateTime) -> DateTime<Utc> {
        resolve(&chrono::Local, local)
    }
}

/// Resolves a wall-clock time in a chrono time zone (see [`Zone::instant`]).
pub fn resolve<Tz: TimeZone>(tz: &Tz, local: NaiveDateTime) -> DateTime<Utc> {
    for minutes in 0..=180 {
        let probe = local + Duration::minutes(minutes);
        if let Some(at) = tz.from_local_datetime(&probe).earliest() {
            return at.with_timezone(&Utc);
        }
    }
    Utc.from_utc_datetime(&local)
}

/// "Now", and the zone wall-clock times are read in.
pub struct Clock<'a> {
    pub now: DateTime<Utc>,
    pub zone: &'a dyn Zone,
}

impl Clock<'static> {
    pub fn system() -> Self {
        Clock {
            now: Utc::now(),
            zone: &SystemZone,
        }
    }
}

impl Clock<'_> {
    /// Today's local date, as `YYYY-MM-DD`.
    pub fn local_day(&self) -> String {
        self.zone
            .local(self.now)
            .date()
            .format("%Y-%m-%d")
            .to_string()
    }

    /// `now` as the database stores times.
    pub fn stamp(&self) -> String {
        stamp(self.now)
    }
}

pub fn stamp(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Reads a stored or ADO time (any number of fractional digits).
pub fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

// ── Keeping runs ────────────────────────────────────────────────────────

/// Keeps the runs a Daily-failures check saw that count for its digest:
/// in-scope runs that finished after the quiet period. A failed run gets a
/// fetch slot for its failing step while the pipeline has fewer than
/// [`FETCHES_PER_DAY`] today; later ones are marked "not fetched". A run
/// already covered by a digest is never changed.
pub(crate) fn store_runs(
    db: &Connection,
    watch_id: &str,
    runs: &[&Run],
    local_day: &str,
) -> Result<(), String> {
    for run in runs {
        db.execute(
            "INSERT INTO pipeline_digest_runs
            (watch_id,run_id,run_number,result,branch,trigger_label,finished_at,commit_sha,seen_at)
            SELECT ?1,?2,?3,?4,?5,?6,?7,?8,strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM pipeline_watches
            WHERE id=?1 AND julianday(?7) > julianday(notify_after)
            AND NOT EXISTS (SELECT 1 FROM pipeline_digest_consumed c WHERE c.watch_id=?1 AND c.run_id=?2)
            ON CONFLICT(watch_id,run_id) DO UPDATE SET result=excluded.result,
              run_number=excluded.run_number, finished_at=excluded.finished_at,
              commit_sha=excluded.commit_sha
            WHERE digest_id IS NULL AND result <> excluded.result",
            params![
                watch_id,
                run.id,
                run.number,
                run.result,
                run.branch,
                run.trigger,
                run.finished_at,
                run.commit
            ],
        )
        .map_err(|e| e.to_string())?;
        if run.result != "failed" {
            continue;
        }
        let used: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM pipeline_digest_runs WHERE watch_id=?1 AND fetch_day=?2",
                params![watch_id, local_day],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let (state, day) = if used < FETCHES_PER_DAY {
            ("pending", Some(local_day))
        } else {
            ("not_fetched", None)
        };
        db.execute(
            "UPDATE pipeline_digest_runs SET step_state=?3, fetch_day=?4
            WHERE watch_id=?1 AND run_id=?2 AND result='failed' AND step_state='none' AND digest_id IS NULL",
            params![watch_id, run.id, state, day],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Forgets a pipeline's runs that no digest covered: they will never be in one.
pub(crate) fn drop_undigested(db: &Connection, watch_id: &str) -> Result<(), String> {
    db.execute(
        "UPDATE pipeline_digest_runs SET digest_id='dropped' WHERE watch_id=?1 AND digest_id IS NULL",
        [watch_id],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

// ── Report schedules ────────────────────────────────────────────────────

/// What a Failure-report pipeline starts with unless another is chosen, and
/// what Daily failures migrated to (with its old global time).
pub const DEFAULT_SCHEDULE: &str = "days:1@09:00";
/// The old global digest time (ADR 045), read once by the migration.
pub(crate) const LEGACY_TIME_KEY: &str = "pipeline_digest_time";

fn parse_hhmm(text: &str) -> Option<NaiveTime> {
    let (h, m) = text.trim().split_once(':')?;
    if h.is_empty() || h.len() > 2 || m.len() != 2 {
        return None;
    }
    NaiveTime::from_hms_opt(h.parse().ok()?, m.parse().ok()?, 0)
}

const WEEKDAYS: [(Weekday, &str, &str); 7] = [
    (Weekday::Mon, "mon", "Mon"),
    (Weekday::Tue, "tue", "Tue"),
    (Weekday::Wed, "wed", "Wed"),
    (Weekday::Thu, "thu", "Thu"),
    (Weekday::Fri, "fri", "Fri"),
    (Weekday::Sat, "sat", "Sat"),
    (Weekday::Sun, "sun", "Sun"),
];

/// When a Failure-report pipeline reports: every N hours (from entering the
/// mode or its last report), every N days at a local time, or on chosen
/// weekdays at a local time.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Schedule {
    Hours(u32),
    Days {
        every: u32,
        at: NaiveTime,
    },
    /// Weekdays in Monday-to-Sunday order, without repeats.
    Weekly {
        days: Vec<Weekday>,
        at: NaiveTime,
    },
}

impl Schedule {
    /// Reads the stored form (`hours:4`, `days:2@09:00`,
    /// `weekly:mon,thu@09:00`) or the short one (`4h`, `2d@09:00`).
    pub fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim().to_ascii_lowercase();
        let usage = "use 4h, 2d@09:00 or weekly:mon,thu@09:00";
        let time = |t: &str| {
            parse_hhmm(t).ok_or_else(|| format!("The time must be HH:MM (24-hour); got '{t}'"))
        };
        let count = |n: &str, max: u32, what: &str| -> Result<u32, String> {
            match n.trim().parse::<u32>() {
                Ok(n) if (1..=max).contains(&n) => Ok(n),
                _ => Err(format!("Every N {what} must be 1 to {max}; got '{n}'")),
            }
        };
        if let Some(rest) = text.strip_prefix("weekly:") {
            let (days, at) = rest.split_once('@').ok_or_else(|| {
                format!("A weekly schedule needs a time: weekly:mon,thu@HH:MM; got '{text}'")
            })?;
            let mut chosen = Vec::new();
            for day in days.split(',').map(str::trim).filter(|d| !d.is_empty()) {
                let found = WEEKDAYS
                    .iter()
                    .find(|(_, short, _)| *short == day)
                    .ok_or_else(|| {
                        format!("Unknown weekday '{day}'; use mon, tue, wed, thu, fri, sat or sun")
                    })?;
                if !chosen.contains(&found.0) {
                    chosen.push(found.0);
                }
            }
            if chosen.is_empty() {
                return Err("Pick at least one weekday for a weekly schedule".into());
            }
            chosen.sort_by_key(|d| d.num_days_from_monday());
            return Ok(Self::Weekly {
                days: chosen,
                at: time(at)?,
            });
        }
        let (days, at) = match text.split_once('@') {
            Some((head, at)) => (head, Some(at)),
            None => (text.as_str(), None),
        };
        if let Some(n) = days
            .strip_prefix("hours:")
            .or_else(|| days.strip_suffix('h'))
        {
            if at.is_some() {
                return Err(format!("Every N hours takes no time of day; got '{text}'"));
            }
            return Ok(Self::Hours(count(n, 23, "hours")?));
        }
        if let Some(n) = days
            .strip_prefix("days:")
            .or_else(|| days.strip_suffix('d'))
        {
            let every = count(n, 14, "days")?;
            let at = at.ok_or_else(|| {
                format!("Every N days needs a time: {every}d@HH:MM (HH:MM, 24-hour)")
            })?;
            return Ok(Self::Days {
                every,
                at: time(at)?,
            });
        }
        Err(format!("Unknown schedule '{text}'; {usage}"))
    }

    /// The stored form.
    pub fn as_str(&self) -> String {
        match self {
            Self::Hours(n) => format!("hours:{n}"),
            Self::Days { every, at } => format!("days:{every}@{}", at.format("%H:%M")),
            Self::Weekly { days, at } => format!(
                "weekly:{}@{}",
                days.iter()
                    .map(|d| WEEKDAYS[d.num_days_from_monday() as usize].1)
                    .collect::<Vec<_>>()
                    .join(","),
                at.format("%H:%M")
            ),
        }
    }

    /// What the pipeline's row says: "every 4 h", "every 2 days at 09:00",
    /// "Mon, Thu at 09:00".
    pub fn label(&self) -> String {
        match self {
            Self::Hours(n) => format!("every {n} h"),
            Self::Days { every: 1, at } => format!("every day at {}", at.format("%H:%M")),
            Self::Days { every, at } => format!("every {every} days at {}", at.format("%H:%M")),
            Self::Weekly { days, at } => format!(
                "{} at {}",
                days.iter()
                    .map(|d| WEEKDAYS[d.num_days_from_monday() as usize].2)
                    .collect::<Vec<_>>()
                    .join(", "),
                at.format("%H:%M")
            ),
        }
    }

    /// The longest gap one report covers: the larger of 7 days and the period.
    pub fn max_window(&self) -> Duration {
        let period = match self {
            Self::Hours(n) => Duration::hours(i64::from(*n)),
            Self::Days { every, .. } => Duration::days(i64::from(*every)),
            Self::Weekly { .. } => Duration::days(7),
        };
        period.max(Duration::days(MAX_WINDOW_DAYS))
    }

    /// The first slot after `since` (entering the mode, or the last report).
    /// Day- and week-based slots are local wall-clock times, so a DST change
    /// moves them with the clock (see [`Zone::instant`]).
    pub fn next_slot(&self, since: DateTime<Utc>, zone: &dyn Zone) -> DateTime<Utc> {
        let first = zone.local(since).date();
        let after = |days: &mut dyn Iterator<Item = chrono::NaiveDate>, at: NaiveTime| {
            days.map(|day| zone.instant(day.and_time(at)))
                .find(|slot| *slot > since)
        };
        match self {
            Self::Hours(n) => since + Duration::hours(i64::from(*n)),
            Self::Days { every, at } => after(
                &mut (0..4).map(|k| first + Duration::days(i64::from(*every) * k)),
                *at,
            )
            .unwrap_or(since + Duration::days(i64::from(*every))),
            Self::Weekly { days, at } => after(
                &mut (0..=8)
                    .map(|k| first + Duration::days(k))
                    .filter(|day| days.contains(&day.weekday())),
                *at,
            )
            .unwrap_or(since + Duration::days(7)),
        }
    }
}

/// The schedule a watch stores, or the default when it has none or it can't be read.
pub fn stored_schedule(text: Option<&str>) -> Schedule {
    text.and_then(|t| Schedule::parse(t).ok())
        .unwrap_or_else(|| Schedule::parse(DEFAULT_SCHEDULE).expect("valid default"))
}

/// Sets a Failure-report pipeline's schedule; it applies from its next slot.
pub fn set_schedule(db: &Connection, watch_id: &str, schedule: &Schedule) -> Result<(), String> {
    let mode: Option<String> = db
        .query_row(
            "SELECT mode FROM pipeline_watches WHERE id=?1",
            [watch_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match mode.as_deref() {
        None => Err("That pipeline isn't watched".into()),
        Some("failure_report") => db
            .execute(
                "UPDATE pipeline_watches SET report_schedule=?2 WHERE id=?1",
                params![watch_id, schedule.as_str()],
            )
            .map(|_| ())
            .map_err(|e| e.to_string()),
        Some(_) => Err(
            "A schedule can only be set for a pipeline in Failure report mode; switch its mode to failure_report first"
                .into(),
        ),
    }
}

/// Moves Daily-failures pipelines (ADR 045) to Failure report, once: every 1
/// day at the old global digest time (09:00 when none was set), keeping their
/// window and kept runs; auto-investigate becomes triage. The global time is
/// then forgotten. Idempotent: a second run finds nothing to move.
pub(crate) fn migrate_daily_failures(db: &Connection) -> Result<usize, String> {
    let time: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE key=?1",
            [LEGACY_TIME_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    let time = time
        .as_deref()
        .and_then(parse_hhmm)
        .unwrap_or_else(|| NaiveTime::from_hms_opt(9, 0, 0).expect("valid"));
    let schedule = Schedule::Days { every: 1, at: time }.as_str();
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    let moved = tx
        .execute(
            "UPDATE pipeline_watches SET mode='failure_report', report_schedule=?1,
            triage=CASE WHEN auto_investigate='digest' THEN 'on' ELSE 'off' END, auto_investigate='off'
            WHERE mode='daily_failures'",
            [&schedule],
        )
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM settings WHERE key=?1", [LEGACY_TIME_KEY])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(moved)
}

/// "last 4 h", "last 30 h", "last 7 days": the period a report's window covers.
pub fn period_label(start: DateTime<Utc>, end: DateTime<Utc>) -> String {
    let minutes = (end - start).num_minutes().max(0);
    let hours = ((minutes + 30) / 60).max(1);
    if hours < 48 {
        format!("last {hours} h")
    } else {
        format!("last {} days", (hours + 12) / 24)
    }
}

// ── Auto-investigate ────────────────────────────────────────────────────

/// New auto-started investigations allowed in any rolling 24 hours.
pub const AUTO_STARTS_PER_DAY: i64 = 3;

/// Whether a Daily-failures pipeline's digest also starts its investigation.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AutoInvestigate {
    Off,
    Digest,
}

impl AutoInvestigate {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "off" | "none" => Ok(Self::Off),
            "digest" | "with_digest" | "on" => Ok(Self::Digest),
            other => Err(format!(
                "Unknown auto-investigate setting '{other}'; expected off or digest"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Digest => "digest",
        }
    }
}

/// Sets a pipeline's auto-investigate; only a Daily-failures pipeline has one.
pub fn set_auto_investigate(
    db: &Connection,
    watch_id: &str,
    value: AutoInvestigate,
) -> Result<(), String> {
    let mode: Option<String> = db
        .query_row(
            "SELECT mode FROM pipeline_watches WHERE id=?1",
            [watch_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match mode.as_deref() {
        None => Err("That pipeline isn't watched".into()),
        Some("failure_report") => db
            .execute(
                "UPDATE pipeline_watches SET auto_investigate=?2 WHERE id=?1",
                params![watch_id, value.as_str()],
            )
            .map(|_| ())
            .map_err(|e| e.to_string()),
        Some(_) => Err(
            "Auto-investigate can only be set for a pipeline in Daily failures mode; switch its mode to daily_failures first"
                .into(),
        ),
    }
}

/// After a digest is posted, for a pipeline that auto-investigates: its
/// existing investigation gets the new failed runs as a follow-up prompt;
/// otherwise a new one is asked for, which the app claims (with the cap)
/// when it starts it.
fn after_digest(
    db: &Connection,
    watch_id: &str,
    digest_id: &str,
    clock: &Clock,
) -> Result<(), String> {
    let auto: String = db
        .query_row(
            "SELECT auto_investigate FROM pipeline_watches WHERE id=?1",
            [watch_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if AutoInvestigate::parse(&auto) != Ok(AutoInvestigate::Digest) {
        return Ok(());
    }
    if let Some(workstream) = crate::pipeline_investigate::pipeline_investigation(db, watch_id)? {
        return enqueue_followup(db, watch_id, digest_id, &workstream, clock);
    }
    db.execute(
        "UPDATE pipeline_digests SET auto_pending=1, auto_requested_at=?2 WHERE id=?1",
        params![digest_id, clock.stamp()],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// The designated investigation tile of a workstream (marked
/// `"investigation": true`) and the session it runs, if it runs one. Never
/// another tile: a follow-up carries ADO text and must only reach the
/// investigation session.
fn investigation_tile(
    db: &Connection,
    workstream: &str,
) -> Result<Option<(String, String)>, String> {
    let mut stmt = db
        .prepare(
            "SELECT id, config_json FROM tiles WHERE workstream_id=?1 AND tile_type='copilot_session'
            ORDER BY created_at, id",
        )
        .map_err(|e| e.to_string())?;
    let rows: Vec<(String, Option<String>)> = stmt
        .query_map([workstream], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().find_map(|(id, config)| {
        let config: serde_json::Value = serde_json::from_str(config.as_deref()?).ok()?;
        (config["investigation"] == true)
            .then(|| {
                config["copilot_session_id"]
                    .as_str()
                    .map(|s| (id, s.to_owned()))
            })
            .flatten()
    }))
}

/// Records a digest's new failed runs as a follow-up for the session the
/// investigation's tile runs now.
pub(crate) fn enqueue_followup(
    db: &Connection,
    watch_id: &str,
    digest_id: &str,
    workstream: &str,
    clock: &Clock,
) -> Result<(), String> {
    let digest = digests(db)?
        .into_iter()
        .find(|d| d.id == digest_id)
        .ok_or("The digest was not stored")?;
    // Without a designated investigation tile running a session, nothing is
    // sent: the row only links the digest to the workstream.
    let tile = investigation_tile(db, workstream)?;
    db.execute(
        "INSERT OR REPLACE INTO pipeline_investigations
        (event_id, workstream_id, prompt, session_started, created_at, watch_id, followup, expected_tile, expected_session)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)",
        params![
            digest_id,
            workstream,
            crate::pipeline_investigate::followup_prompt(&digest),
            tile.is_none(),
            clock.stamp(),
            watch_id,
            tile.as_ref().map(|t| &t.0),
            tile.as_ref().map(|t| &t.1)
        ],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// What claiming a digest's auto-investigation decided.
#[derive(Debug, Clone, PartialEq)]
pub enum AutoClaim {
    /// Start it: `reservation` holds its place in the rolling cap; release it
    /// if the start doesn't happen.
    Start {
        reservation: String,
    },
    /// An investigation exists now: the runs went to it as a follow-up.
    FollowUp,
    CapReached,
    /// Muted, already claimed or investigated, or gone.
    Skipped,
}

/// Claims a digest's auto-investigation right before the app starts it, in
/// one transaction: the request is consumed whatever the outcome; nothing
/// starts while muted or when the digest already has one; an investigation of
/// the pipeline that appeared meanwhile gets a follow-up instead; otherwise a
/// start is reserved while fewer than [`AUTO_STARTS_PER_DAY`] were in the
/// rolling last 24 hours.
pub fn claim_auto(db: &Connection, digest_id: &str, clock: &Clock) -> Result<AutoClaim, String> {
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    let claimed = claim_inside(&tx, digest_id, clock)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(claimed)
}

fn claim_inside(db: &Connection, digest_id: &str, clock: &Clock) -> Result<AutoClaim, String> {
    let watch: Option<String> = db
        .query_row(
            "SELECT watch_id FROM pipeline_digests WHERE id=?1 AND auto_pending=1",
            [digest_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(watch) = watch else {
        return Ok(AutoClaim::Skipped);
    };
    clear_auto_pending(db, digest_id)?;
    if crate::inbox_mute::is_muted_at(db, clock.now)?
        || crate::pipeline_investigate::existing(db, digest_id)?.is_some()
    {
        return Ok(AutoClaim::Skipped);
    }
    if let Some(workstream) = crate::pipeline_investigate::pipeline_investigation(db, &watch)? {
        enqueue_followup(db, &watch, digest_id, &workstream, clock)?;
        return Ok(AutoClaim::FollowUp);
    }
    let started: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM pipeline_auto_starts WHERE julianday(at) > julianday(?1) - 1
            AND state IN ('claimed', 'recorded', 'spawned')",
            [clock.stamp()],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if started >= AUTO_STARTS_PER_DAY {
        return Ok(AutoClaim::CapReached);
    }
    let reservation = uuid::Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO pipeline_auto_starts (id, watch_id, digest_id, at) VALUES (?1, ?2, ?3, ?4)",
        params![reservation, watch, digest_id, clock.stamp()],
    )
    .map_err(|e| e.to_string())?;
    Ok(AutoClaim::Start { reservation })
}

/// Gives back a reserved start that didn't happen.
pub fn release_auto_start(db: &Connection, reservation: &str) -> Result<(), String> {
    db.execute(
        "DELETE FROM pipeline_auto_starts WHERE id=?1",
        [reservation],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// Digests whose investigation auto-investigate asked for and the app hasn't
/// started yet, oldest first.
pub fn auto_pending(db: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = db
        .prepare("SELECT id FROM pipeline_digests WHERE auto_pending=1 ORDER BY created_at, rowid")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn clear_auto_pending(db: &Connection, digest_id: &str) -> Result<(), String> {
    db.execute(
        "UPDATE pipeline_digests SET auto_pending=0 WHERE id=?1",
        [digest_id],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

// ── Posting digests ─────────────────────────────────────────────────────

/// What a due digest pass did for one pipeline.
#[derive(Debug, Clone, PartialEq)]
pub struct Posted {
    pub digest_id: String,
    pub watch_id: String,
    /// The headless triage started instead of posting it (ADR 047).
    pub triage: Option<String>,
}

/// Posts every report that is due: each Failure-report pipeline whose next
/// slot (from its schedule, after its window began) has come gets one entry
/// if it had a failed run in the window (at most the larger of 7 days and its
/// period), and its next window starts now. While the Inbox is muted, a due
/// report is dropped and its window still moves on. Returns the reports posted.
pub fn run_due(db: &Connection, clock: &Clock) -> Result<Vec<Posted>, String> {
    let now = clock.stamp();
    let watches: Vec<(String, Option<String>, Option<String>)> = {
        let mut stmt = db
            .prepare("SELECT id, digest_since, report_schedule FROM pipeline_watches WHERE mode='failure_report' ORDER BY id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let muted = crate::inbox_mute::is_muted_at(db, clock.now)?;
    let mut posted = Vec::new();
    for (watch_id, since, schedule) in watches {
        let Some(since) = since.as_deref().and_then(parse_time) else {
            db.execute(
                "UPDATE pipeline_watches SET digest_since=?2 WHERE id=?1",
                params![watch_id, now],
            )
            .map_err(|e| e.to_string())?;
            continue;
        };
        let schedule = stored_schedule(schedule.as_deref());
        if schedule.next_slot(since, clock.zone) > clock.now {
            continue;
        }
        let oldest = clock.now - schedule.max_window();
        let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
        let window_start = since.max(oldest);
        let runs: Vec<KeptRun> = undigested(&tx, &watch_id)?
            .into_iter()
            .filter(|r| parse_time(&r.finished_at).is_some_and(|t| t >= oldest))
            .collect();
        let failed = runs.iter().filter(|r| r.result == "failed").count();
        // Triage on (ADR 047): the report goes to a headless triage instead,
        // unless the rolling cap is reached (then it posts as usual). While a
        // triage of the pipeline still runs, the slot posts and starts
        // nothing, and its runs wait for the next one.
        let mut triaged = false;
        if !muted && failed > 0 && crate::pipeline_triage::is_on(&tx, &watch_id)? {
            match crate::pipeline_triage::admit(&tx, &watch_id, true, clock)? {
                crate::pipeline_triage::Admit::Running => {
                    tx.execute(
                        "UPDATE pipeline_watches SET digest_since=?2 WHERE id=?1",
                        params![watch_id, now],
                    )
                    .map_err(|e| e.to_string())?;
                    tx.commit().map_err(|e| e.to_string())?;
                    continue;
                }
                crate::pipeline_triage::Admit::Go => triaged = true,
                crate::pipeline_triage::Admit::Cap => {}
            }
        }
        if muted || failed == 0 {
            drop_undigested(&tx, &watch_id)?;
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            let newest = runs.last().map(|r| r.result.clone()).unwrap_or_default();
            // A run seen only after the previous digest (it finished just
            // before it) is counted here, and the window shown covers it.
            let window_start = runs
                .iter()
                .filter_map(|r| parse_time(&r.finished_at))
                .min()
                .map_or(window_start, |first| window_start.min(first));
            tx.execute(
                "INSERT INTO pipeline_digests (id, watch_id, window_start, window_end, total, failed, newest_result, created_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?4)",
                params![id, watch_id, stamp(window_start), now, runs.len() as i64, failed as i64, newest],
            )
            .map_err(|e| e.to_string())?;
            for run in &runs {
                tx.execute(
                    "UPDATE pipeline_digest_runs SET digest_id=?3 WHERE watch_id=?1 AND run_id=?2",
                    params![watch_id, run.run_id, id],
                )
                .map_err(|e| e.to_string())?;
            }
            drop_undigested(&tx, &watch_id)?;
            let triage = if triaged {
                let report = digest_by_id(&tx, &id)?.ok_or("The report was not stored")?;
                let triage =
                    crate::pipeline_triage::insert(&tx, &watch_id, &report, "report", true, clock)?;
                // Not in the Inbox: the triage carries it. Read, so retention expires it.
                tx.execute(
                    "UPDATE pipeline_digests SET triage_id=?2, is_read=1 WHERE id=?1",
                    params![id, triage],
                )
                .map_err(|e| e.to_string())?;
                Some(triage)
            } else {
                after_digest(&tx, &watch_id, &id, clock)?;
                None
            };
            posted.push(Posted {
                digest_id: id,
                watch_id: watch_id.clone(),
                triage,
            });
        }
        tx.execute(
            "UPDATE pipeline_watches SET digest_since=?2 WHERE id=?1",
            params![watch_id, now],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(posted)
}

/// A failed run in a digest.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct DigestRun {
    pub run_id: u64,
    pub run_number: String,
    pub branch: String,
    pub trigger: String,
    pub finished_at: String,
    pub commit: String,
    /// The run's results page in ADO.
    pub url: String,
    pub step: Option<String>,
    /// fetched, pending or not_fetched.
    pub step_state: String,
    /// The workstream investigating this one run, when there is one.
    pub investigation: Option<String>,
}

/// One digest entry in the Inbox.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PipelineDigest {
    pub id: String,
    pub pipeline_id: String,
    pub pipeline_name: String,
    pub project: String,
    pub organization: String,
    /// The pipeline's repo, as its chip shows it.
    pub repo: Option<String>,
    pub window_start: String,
    pub window_end: String,
    /// The period the window covers, for the title: "last 4 h".
    #[serde(default)]
    pub period: String,
    pub total: u64,
    pub failed: u64,
    /// `still_failing`, or `passed_since` when the newest run in the window succeeded.
    pub state: String,
    /// Its failed runs, newest first.
    pub runs: Vec<DigestRun>,
    pub is_read: bool,
    pub created_at: String,
    /// The workstream investigating this digest's failures, when there is one.
    pub investigation: Option<String>,
    /// Auto-investigate will start its investigation on the app's next pass.
    pub auto_pending: bool,
}

/// "5 of 12 runs failed".
pub fn digest_summary(digest: &PipelineDigest) -> String {
    format!("{} of {} runs failed", digest.failed, digest.total)
}

/// The id of a digest's run as an investigatable item (`drun:<digest>:<run>`).
pub fn run_item_id(digest_id: &str, run_id: u64) -> String {
    format!("drun:{digest_id}:{run_id}")
}

/// Every report in the Inbox, newest first. A report that went to triage
/// instead (ADR 047) isn't one: the triage carries it.
pub fn digests(db: &Connection) -> Result<Vec<PipelineDigest>, String> {
    digests_where(db, "d.triage_id IS NULL", "")
}

/// One report by id, triaged or not.
pub fn digest_by_id(db: &Connection, id: &str) -> Result<Option<PipelineDigest>, String> {
    Ok(digests_where(db, "d.id = ?1", id)?.into_iter().next())
}

fn digests_where(
    db: &Connection,
    condition: &str,
    key: &str,
) -> Result<Vec<PipelineDigest>, String> {
    type Row = (
        String,
        String,
        String,
        String,
        u64,
        u64,
        String,
        bool,
        String,
        Option<String>,
        bool,
    );
    let rows: Vec<Row> = {
        let mut stmt = db
            .prepare(&format!(
                "SELECT d.id, d.watch_id, d.window_start, d.window_end, d.total, d.failed, d.newest_result,
                d.is_read, d.created_at, ws.id, d.auto_pending
                FROM pipeline_digests d
                LEFT JOIN pipeline_investigations i ON i.event_id = d.id
                LEFT JOIN workstreams ws ON ws.id = i.workstream_id
                WHERE {condition}
                ORDER BY julianday(d.created_at) DESC, d.rowid DESC",
            ))
            .map_err(|e| e.to_string())?;
        let bind: Vec<&str> = if key.is_empty() { vec![] } else { vec![key] };
        let rows = stmt
            .query_map(rusqlite::params_from_iter(bind), |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let mut out = Vec::new();
    for (id, watch_id, start, end, total, failed, newest, is_read, created, investigation, auto) in
        rows
    {
        let Some(view) = crate::pipeline_inbox::watch_view(db, &watch_id)? else {
            continue;
        };
        let mut runs: Vec<DigestRun> = runs_where(db, "digest_id=?1 AND result='failed'", &id)?
            .into_iter()
            .map(|r| {
                let item = run_item_id(&id, r.run_id);
                Ok(DigestRun {
                    url: crate::pipeline_inbox::run_url(
                        &view.organization,
                        &view.project,
                        r.run_id,
                    ),
                    investigation: crate::pipeline_investigate::existing(db, &item)?,
                    run_id: r.run_id,
                    run_number: r.run_number,
                    branch: r.branch,
                    trigger: r.trigger,
                    finished_at: r.finished_at,
                    commit: r.commit,
                    step: r.step,
                    step_state: r.step_state,
                })
            })
            .collect::<Result<_, String>>()?;
        runs.reverse();
        out.push(PipelineDigest {
            id,
            pipeline_id: watch_id,
            pipeline_name: view.name,
            project: view.project,
            organization: view.organization,
            repo: view.label,
            period: match (parse_time(&start), parse_time(&end)) {
                (Some(a), Some(b)) => period_label(a, b),
                _ => String::new(),
            },
            window_start: start,
            window_end: end,
            total,
            failed,
            state: if newest == "succeeded" {
                "passed_since"
            } else {
                "still_failing"
            }
            .into(),
            runs,
            is_read,
            created_at: created,
            investigation,
            auto_pending: auto,
        });
    }
    Ok(out)
}

// ── Failing steps ───────────────────────────────────────────────────────

/// The failing step of a run, from its build timeline: the failed task that
/// started first, else a failed job, phase or stage.
pub fn failing_step(timeline: &serde_json::Value) -> Option<String> {
    let records = timeline["records"].as_array()?;
    for kind in ["Task", "Job", "Phase", "Stage"] {
        let first = records
            .iter()
            .filter(|r| r["type"] == kind && r["result"] == "failed")
            .filter(|r| r["name"].as_str().is_some_and(|n| !n.trim().is_empty()))
            .min_by_key(|r| {
                (
                    r["startTime"]
                        .as_str()
                        .and_then(parse_time)
                        .map(|t| t.timestamp_nanos_opt().unwrap_or(i64::MAX))
                        .unwrap_or(i64::MAX),
                    r["order"].as_i64().unwrap_or(i64::MAX),
                )
            });
        if let Some(record) = first {
            return record["name"].as_str().map(|n| n.trim().to_string());
        }
    }
    None
}

/// Fetches the failing step of each of a pipeline's failed runs that has a
/// fetch slot and no step yet: one timeline request per run, without the
/// database lock. Before each request the pipeline must still be watched in
/// Daily failures, and the run must fit the day's budget: at most
/// [`FETCHES_PER_DAY`] distinct runs per pipeline per local day, retries
/// carried over from earlier days included (what doesn't fit waits for a
/// later day). A failed request leaves the run waiting; a fetched run is
/// never asked again.
pub(crate) fn fetch_steps(
    db: &std::sync::Mutex<Connection>,
    http: &dyn crate::pr_inbox::JsonTransport,
    target: &crate::pipeline_inbox::PipelineTarget,
    local_day: &dyn Fn() -> String,
) {
    let waiting: Result<Vec<u64>, String> = db.lock().map_err(|e| e.to_string()).and_then(|db| {
        db.execute(
            "DELETE FROM pipeline_step_requests WHERE day < date(?1, '-7 days')",
            [local_day()],
        )
        .map_err(|e| e.to_string())?;
        let mut stmt = db
            .prepare(
                "SELECT run_id FROM pipeline_digest_runs WHERE watch_id=?1 AND step_state='pending'
                AND result='failed' AND (digest_id IS NULL OR digest_id <> 'dropped') ORDER BY run_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([&target.id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    });
    let waiting = match waiting {
        Ok(ids) => ids,
        Err(error) => {
            eprintln!("[pipeline-digest] Could not read runs waiting for a step: {error}");
            return;
        }
    };
    for run_id in waiting {
        match db
            .lock()
            .map_err(|e| e.to_string())
            .and_then(|db| reserve_request(&db, &target.id, run_id, &local_day()))
        {
            Ok(true) => {}
            Ok(false) => break,
            Err(error) => {
                eprintln!("[pipeline-digest] Could not check a step request: {error}");
                return;
            }
        }
        let url = crate::pipeline_inbox::ado_url(
            &target.organization,
            &target.project_id,
            &["_apis", "build", "builds", &run_id.to_string(), "timeline"],
        );
        let Ok(timeline) = crate::pipeline_inbox::api_get(http, url) else {
            continue;
        };
        let step = failing_step(&timeline);
        let saved = db.lock().map_err(|e| e.to_string()).and_then(|db| {
            db.execute(
                "UPDATE pipeline_digest_runs SET step=?3, step_state='fetched'
                WHERE watch_id=?1 AND run_id=?2 AND step_state='pending'",
                params![target.id, run_id, step],
            )
            .map_err(|e| e.to_string())
        });
        if let Err(error) = saved {
            eprintln!("[pipeline-digest] Could not save a failing step: {error}");
        }
    }
}

/// Whether a timeline request for `run_id` may go out now: the pipeline is
/// still watched in Daily failures, and the run was already asked for today
/// or today has room for one more distinct run. Records it when it may.
fn reserve_request(
    db: &Connection,
    watch_id: &str,
    run_id: u64,
    day: &str,
) -> Result<bool, String> {
    let daily: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pipeline_watches WHERE id=?1 AND mode='failure_report')",
            [watch_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !daily {
        return Ok(false);
    }
    let (asked, today): (bool, i64) = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pipeline_step_requests WHERE watch_id=?1 AND run_id=?2 AND day=?3),
            (SELECT COUNT(*) FROM pipeline_step_requests WHERE watch_id=?1 AND day=?3)",
            params![watch_id, run_id, day],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    if asked {
        return Ok(true);
    }
    if today >= FETCHES_PER_DAY {
        return Ok(false);
    }
    db.execute(
        "INSERT INTO pipeline_step_requests (watch_id, run_id, day) VALUES (?1, ?2, ?3)",
        params![watch_id, run_id, day],
    )
    .map(|_| true)
    .map_err(|e| e.to_string())
}

/// Forgets one buffered run: it will never be in a digest.
pub(crate) fn drop_run(db: &Connection, watch_id: &str, run_id: u64) -> Result<(), String> {
    db.execute(
        "UPDATE pipeline_digest_runs SET digest_id='dropped' WHERE watch_id=?1 AND run_id=?2 AND digest_id IS NULL",
        params![watch_id, run_id],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// A kept run, as a digest lists it.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct KeptRun {
    pub run_id: u64,
    pub run_number: String,
    pub result: String,
    pub branch: String,
    pub trigger: String,
    pub finished_at: String,
    pub commit: String,
    /// The failing step's name, once fetched.
    pub step: Option<String>,
    /// none, pending, fetched or not_fetched.
    pub step_state: String,
}

/// The runs of a pipeline no digest has covered yet, oldest first.
pub fn undigested(db: &Connection, watch_id: &str) -> Result<Vec<KeptRun>, String> {
    runs_where(db, "watch_id=?1 AND digest_id IS NULL", watch_id)
}

fn runs_where(db: &Connection, condition: &str, key: &str) -> Result<Vec<KeptRun>, String> {
    let mut stmt = db
        .prepare(&format!(
            "SELECT run_id,run_number,result,branch,trigger_label,finished_at,commit_sha,step,step_state
            FROM pipeline_digest_runs WHERE {condition} ORDER BY julianday(finished_at), run_id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([key], |r| {
            Ok(KeptRun {
                run_id: r.get(0)?,
                run_number: r.get(1)?,
                result: r.get(2)?,
                branch: r.get(3)?,
                trigger: r.get(4)?,
                finished_at: r.get(5)?,
                commit: r.get(6)?,
                step: r.get(7)?,
                step_state: r.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::pipeline_inbox::{self as inbox, PipelineMode, ResolvedPipeline};

    pub(crate) fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        conn
    }

    pub(crate) fn watch(db: &Connection, id: u64, name: &str, mode: PipelineMode) -> String {
        let p = inbox::add(
            db,
            &ResolvedPipeline {
                organization: "skype".into(),
                project_id: "proj".into(),
                project_name: "SCC".into(),
                definition_id: id,
                name: name.into(),
                repository: None,
                default_branch: Some("main".into()),
            },
            Some(mode),
        )
        .unwrap();
        db.execute(
            "UPDATE pipeline_watches SET notify_after='2026-01-01T00:00:00.000Z' WHERE id=?1",
            [&p.id],
        )
        .unwrap();
        p.id
    }

    pub(crate) fn run(id: u64, result: &str, finished: &str) -> Run {
        Run {
            id,
            number: format!("2026.{id}"),
            result: result.into(),
            branch: "main".into(),
            trigger: "Scheduled".into(),
            finished_at: finished.into(),
            repository: None,
            commit: format!("sha{id}"),
        }
    }

    pub(crate) fn target(db: &Connection, id: &str) -> inbox::PipelineTarget {
        inbox::targets(db)
            .unwrap()
            .into_iter()
            .find(|t| t.id == id)
            .unwrap()
    }

    #[test]
    fn daily_failures_keeps_in_scope_runs_after_the_switch_and_notifies_none() {
        let db = db();
        let daily = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let failures = watch(&db, 2, "Other", PipelineMode::Failures);
        let mut feature = run(4, "failed", "2026-03-01T10:00:00Z");
        feature.branch = "feature/x".into();
        let runs = [
            run(1, "failed", "2026-03-01T08:00:00Z"),
            run(2, "failed", "2026-03-01T09:00:00Z"),
            run(3, "succeeded", "2026-03-01T09:30:00Z"),
            feature,
            run(5, "failed", "2025-12-31T23:00:00Z"),
        ];
        inbox::apply_runs_on(&db, &target(&db, &daily), &runs, "2026-03-01").unwrap();
        inbox::apply_runs_on(&db, &target(&db, &failures), &runs[..1], "2026-03-01").unwrap();
        let kept = undigested(&db, &daily).unwrap();
        assert_eq!(
            kept.iter()
                .map(|r| (
                    r.run_id,
                    r.result.as_str(),
                    r.step_state.as_str(),
                    r.commit.as_str()
                ))
                .collect::<Vec<_>>(),
            vec![
                (1, "failed", "pending", "sha1"),
                (2, "failed", "pending", "sha2"),
                (3, "succeeded", "none", "sha3"),
            ],
            "the feature-branch run and the run before the switch don't count"
        );
        assert!(undigested(&db, &failures).unwrap().is_empty());
        let notified: Vec<_> = inbox::items(&db)
            .unwrap()
            .into_iter()
            .map(|i| i.pipeline_id)
            .collect();
        assert_eq!(
            notified,
            vec![failures],
            "only the Failures pipeline notifies"
        );
        // Seen again: nothing doubles.
        inbox::apply_runs_on(&db, &target(&db, &daily), &runs, "2026-03-01").unwrap();
        assert_eq!(undigested(&db, &daily).unwrap().len(), 3);
    }

    #[test]
    fn entering_or_leaving_daily_failures_drops_kept_runs_and_removal_forgets_them() {
        let db = db();
        let daily = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let since = |db: &Connection| -> Option<String> {
            db.query_row(
                "SELECT digest_since FROM pipeline_watches WHERE id=?1",
                [&daily],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert!(
            since(&db).is_some(),
            "added in Daily failures: its window starts now"
        );
        let t = target(&db, &daily);
        inbox::apply_runs_on(
            &db,
            &t,
            &[run(1, "failed", "2026-03-01T08:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        inbox::set_mode(&db, &daily, PipelineMode::Failures).unwrap();
        assert!(undigested(&db, &daily).unwrap().is_empty());
        assert!(since(&db).is_none());
        inbox::set_mode(&db, &daily, PipelineMode::FailureReport).unwrap();
        assert!(since(&db).is_some());
        db.execute(
            "UPDATE pipeline_watches SET notify_after='2026-01-01T00:00:00.000Z'",
            [],
        )
        .unwrap();
        let t = target(&db, &daily);
        inbox::apply_runs_on(
            &db,
            &t,
            &[run(2, "failed", "2026-03-01T09:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        inbox::remove(&db, &daily).unwrap();
        let left: i64 = db
            .query_row("SELECT COUNT(*) FROM pipeline_digest_runs", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(left, 0);
    }

    /// Serves each pipeline's runs and each run's timeline, and counts requests.
    pub(crate) struct FakeAdo {
        pub runs: std::collections::HashMap<u64, serde_json::Value>,
        pub steps: std::collections::HashMap<u64, &'static str>,
        pub fail_once: std::sync::Mutex<std::collections::HashSet<u64>>,
        pub asked: std::sync::Mutex<Vec<String>>,
    }

    impl FakeAdo {
        pub(crate) fn timeline_requests(&self) -> Vec<u64> {
            self.asked
                .lock()
                .unwrap()
                .iter()
                .filter_map(|p| p.strip_suffix("/timeline"))
                .filter_map(|p| p.rsplit('/').next()?.parse().ok())
                .collect()
        }
    }

    impl crate::pr_inbox::JsonTransport for FakeAdo {
        fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
            let path = url.path().to_string();
            self.asked.lock().unwrap().push(path.clone());
            if let Some(build) = path.strip_suffix("/timeline") {
                let id: u64 = build.rsplit('/').next().unwrap().parse().unwrap();
                if self.fail_once.lock().unwrap().remove(&id) {
                    return Err("ADO connection failed or timed out.".into());
                }
                let step = self.steps.get(&id).copied().unwrap_or("Run tests");
                return Ok(serde_json::json!({"records": [
                    {"type": "Stage", "name": "Build", "result": "failed", "startTime": "2026-03-01T07:00:00Z"},
                    {"type": "Job", "name": "Linux", "result": "failed", "startTime": "2026-03-01T07:00:01Z"},
                    {"type": "Task", "name": "Checkout", "result": "succeeded", "startTime": "2026-03-01T07:00:02Z"},
                    {"type": "Task", "name": "Publish", "result": "failed", "startTime": "2026-03-01T07:09:00Z"},
                    {"type": "Task", "name": step, "result": "failed", "startTime": "2026-03-01T07:05:00Z"}
                ]}));
            }
            let definition: u64 = url
                .query_pairs()
                .find(|(k, _)| k == "definitions")
                .and_then(|(_, v)| v.parse().ok())
                .unwrap_or(0);
            Ok(self
                .runs
                .get(&definition)
                .cloned()
                .unwrap_or_else(|| serde_json::json!({"value": []})))
        }
    }

    fn wire_runs(range: std::ops::RangeInclusive<u64>, result: &str) -> serde_json::Value {
        serde_json::json!({"value": range.map(|i| serde_json::json!({
            "id": i, "buildNumber": format!("{i}"), "result": result, "sourceBranch": "refs/heads/main",
            "reason": "schedule", "finishTime": format!("2026-03-01T08:{:02}:00Z", i % 60),
            "sourceVersion": format!("sha{i}")
        })).collect::<Vec<_>>()})
    }

    #[test]
    fn reads_the_failing_task_from_a_timeline_falling_back_to_its_job() {
        let timeline = serde_json::json!({"records": [
            {"type": "Stage", "name": "Pipeline watchdog", "result": "failed", "startTime": "2026-11-25T07:00:50Z"},
            {"type": "Job", "name": "Detect actionable pipeline failures", "result": "failed", "startTime": "2026-11-25T07:00:50Z"},
            {"type": "Task", "name": "Later failure", "result": "failed", "startTime": "2026-11-25T07:09:52Z"},
            {"type": "Task", "name": "Inspect pipeline failures", "result": "failed", "startTime": "2026-11-25T07:02:52.1433333Z"},
            {"type": "Task", "name": "Checkout", "result": "succeeded", "startTime": "2026-11-25T07:01:00Z"}
        ]});
        assert_eq!(
            failing_step(&timeline).as_deref(),
            Some("Inspect pipeline failures")
        );
        let no_task = serde_json::json!({"records": [
            {"type": "Stage", "name": "Build", "result": "failed"},
            {"type": "Job", "name": "Linux", "result": "failed"}
        ]});
        assert_eq!(failing_step(&no_task).as_deref(), Some("Linux"));
        assert_eq!(failing_step(&serde_json::json!({"records": []})), None);
    }

    /// AT-5: only Daily failures asks for timelines, one per failed run, 20 a
    /// day; an error is retried on a later pass; nothing is asked twice.
    #[test]
    fn step_fetches_are_bounded_retried_and_never_repeated() {
        let conn = db();
        let daily = watch(&conn, 1, "CI-Main", PipelineMode::FailureReport);
        watch(&conn, 2, "Failures", PipelineMode::Failures);
        watch(&conn, 3, "Both", PipelineMode::Both);
        let mut runs = std::collections::HashMap::new();
        runs.insert(1, wire_runs(1..=25, "failed"));
        runs.insert(2, wire_runs(101..=103, "failed"));
        runs.insert(3, wire_runs(201..=203, "failed"));
        let ado = FakeAdo {
            runs,
            steps: [(5, "Integration tests")].into_iter().collect(),
            fail_once: std::sync::Mutex::new([3].into_iter().collect()),
            asked: Default::default(),
        };
        let all = inbox::targets(&conn).unwrap();
        let shared = std::sync::Mutex::new(conn);
        inbox::check_all(&shared, Ok(&ado), &all);
        let first = ado.timeline_requests();
        assert_eq!(first.len(), 20, "{first:?}");
        assert!(
            first.iter().all(|id| *id <= 25),
            "only the Daily-failures pipeline"
        );
        {
            let conn = shared.lock().unwrap();
            let kept = undigested(&conn, &daily).unwrap();
            assert_eq!(
                kept.iter()
                    .filter(|r| r.step_state == "not_fetched")
                    .count(),
                5
            );
            let errored = kept.iter().find(|r| r.run_id == 3).unwrap();
            assert_eq!(
                (errored.step.as_deref(), errored.step_state.as_str()),
                (None, "pending")
            );
            let five = kept.iter().find(|r| r.run_id == 5).unwrap();
            assert_eq!(
                (five.step.as_deref(), five.step_state.as_str()),
                (Some("Integration tests"), "fetched")
            );
        }
        inbox::check_all(&shared, Ok(&ado), &all);
        assert_eq!(ado.timeline_requests().len(), 21, "one retry");
        inbox::check_all(&shared, Ok(&ado), &all);
        assert_eq!(ado.timeline_requests().len(), 21, "never fetched twice");
        let conn = shared.lock().unwrap();
        let retried = undigested(&conn, &daily)
            .unwrap()
            .into_iter()
            .find(|r| r.run_id == 3)
            .unwrap();
        assert_eq!(retried.step.as_deref(), Some("Run tests"));
    }

    /// Against real Azure DevOps with your `az login`; run with
    /// `cargo test --lib real_ado_timeline -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_ado_timeline_names_the_failing_step_of_a_failed_run() {
        let http = crate::pr_inbox::AdoTransport::connect().expect("az login");
        let mut url = crate::pipeline_inbox::ado_url("skype", "SCC", &["_apis", "build", "builds"]);
        url.query_pairs_mut()
            .append_pair("definitions", "33770")
            .append_pair("resultFilter", "failed")
            .append_pair("$top", "1");
        let runs = crate::pipeline_inbox::api_get(&http, url).unwrap();
        let id = runs["value"][0]["id"].as_u64().expect("a failed run");
        let timeline = crate::pipeline_inbox::api_get(
            &http,
            crate::pipeline_inbox::ado_url(
                "skype",
                "SCC",
                &["_apis", "build", "builds", &id.to_string(), "timeline"],
            ),
        )
        .unwrap();
        let step = failing_step(&timeline);
        println!("run {id}: failing step {step:?}");
        assert!(step.is_some());
    }

    // ── Auto-investigate ──

    fn auto(db: &Connection, id: &str) {
        set_auto_investigate(db, id, AutoInvestigate::Digest).unwrap();
    }

    #[test]
    fn auto_investigate_is_only_for_daily_failures_and_resets_on_leaving_it() {
        let db = db();
        let daily = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let other = watch(&db, 2, "B", PipelineMode::Failures);
        let refused = set_auto_investigate(&db, &other, AutoInvestigate::Digest).unwrap_err();
        assert!(refused.contains("Daily failures"), "{refused}");
        assert!(set_auto_investigate(&db, "nope", AutoInvestigate::Off).is_err());
        auto(&db, &daily);
        let listed = inbox::list(&db).unwrap();
        let row = |id: &str| listed.iter().find(|p| p.id == id).unwrap().auto_investigate;
        assert_eq!(
            (row(&daily), row(&other)),
            (AutoInvestigate::Digest, AutoInvestigate::Off)
        );
        inbox::set_mode(&db, &daily, PipelineMode::Both).unwrap();
        assert_eq!(
            inbox::list(&db)
                .unwrap()
                .iter()
                .find(|p| p.id == daily)
                .unwrap()
                .auto_investigate,
            AutoInvestigate::Off
        );
        assert_eq!(
            AutoInvestigate::parse("digest").unwrap(),
            AutoInvestigate::Digest
        );
        assert!(AutoInvestigate::parse("first").is_err());
    }

    /// A pipeline with an investigation workstream whose investigation tile
    /// runs session `s-<name>`.
    fn investigated(db: &Connection, watch_id: &str, name: &str) {
        db.execute(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES (?1, ?1, 't', 't')",
            [format!("ws-{name}")],
        )
        .unwrap();
        db.execute(
            "INSERT INTO tiles (id, workstream_id, tile_type, title, config_json, created_at, updated_at)
            VALUES (?1, ?2, 'copilot_session', 'Investigate', ?3, 't', 't')",
            params![
                format!("tile-{name}"),
                format!("ws-{name}"),
                format!(r#"{{"investigation":true,"copilot_session_id":"s-{name}"}}"#)
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO pipeline_investigations (event_id, workstream_id, prompt, session_started, created_at, watch_id)
            VALUES (?1, ?2, 'p', 1, '2026-02-28T12:00:00Z', ?3)",
            params![format!("old-{name}"), format!("ws-{name}"), watch_id],
        )
        .unwrap();
    }

    fn five_digests(db: &Connection) -> Vec<String> {
        let zone = TestZone::fixed(-3);
        let ids: Vec<String> = (1..=5)
            .map(|n| watch(db, n, &format!("P{n}"), PipelineMode::FailureReport))
            .collect();
        for (n, id) in ids.iter().enumerate() {
            auto(db, id);
            since(db, id, "2026-03-01T12:00:00.000Z");
            finish(
                db,
                id,
                &[run(n as u64 * 10 + 1, "failed", "2026-03-01T15:00:00Z")],
            );
        }
        investigated(db, &ids[0], "P1");
        assert_eq!(
            run_due(db, &local_clock(&zone, "2026-03-02 09:00"))
                .unwrap()
                .len(),
            5
        );
        ids
    }

    /// AT-7/AT-8: an existing investigation gets a follow-up for its tile's
    /// session; the others wait for the app to claim them.
    #[test]
    fn a_digest_follows_up_an_existing_investigation_or_asks_for_one() {
        let db = db();
        five_digests(&db);
        let all = digests(&db).unwrap();
        let of = |name: &str| all.iter().find(|d| d.pipeline_name == name).unwrap();
        assert_eq!(of("P1").investigation.as_deref(), Some("ws-P1"));
        assert!(!of("P1").auto_pending);
        let followups = crate::pipeline_investigate::pending_followups(&db).unwrap();
        assert_eq!(followups.len(), 1);
        assert_eq!(followups[0].workstream_id, "ws-P1");
        assert_eq!(followups[0].expected_session_id.as_deref(), Some("s-P1"));
        assert!(followups[0].prompt.contains("buildId=1"));
        assert_eq!(auto_pending(&db).unwrap().len(), 4);
    }

    /// r2-f2: a follow-up only ever targets the designated investigation
    /// tile; without one the digest just links to the workstream.
    #[test]
    fn a_follow_up_targets_only_the_investigation_tile_never_another() {
        let db = db();
        five_digests(&db);
        let p1 = crate::pipeline_investigate::pending_followups(&db)
            .unwrap()
            .remove(0);
        assert_eq!(
            (
                p1.expected_tile_id.as_deref(),
                p1.expected_session_id.as_deref()
            ),
            (Some("tile-P1"), Some("s-P1"))
        );

        // A pipeline whose investigation workstream has only an ordinary session tile.
        let db = super::tests::db();
        let zone = TestZone::fixed(-3);
        let ci = watch(&db, 1, "CI", PipelineMode::FailureReport);
        auto(&db, &ci);
        investigated(&db, &ci, "CI");
        db.execute(
            "UPDATE tiles SET config_json='{\"copilot_session_id\":\"s-coding\"}' WHERE id='tile-CI'",
            [],
        )
        .unwrap();
        since(&db, &ci, "2026-03-01T12:00:00.000Z");
        finish(&db, &ci, &[run(1, "failed", "2026-03-01T15:00:00Z")]);
        run_due(&db, &local_clock(&zone, "2026-03-02 09:00")).unwrap();
        assert!(crate::pipeline_investigate::pending_followups(&db)
            .unwrap()
            .is_empty());
        assert_eq!(
            digests(&db).unwrap()[0].investigation.as_deref(),
            Some("ws-CI"),
            "still linked"
        );
    }

    /// f7: the cap is checked when the app claims a start, in a ledger that
    /// outlives the watches and digests it counts.
    #[test]
    fn auto_starts_are_capped_at_launch_by_a_ledger_that_outlives_watches() {
        let db = db();
        let ids = five_digests(&db);
        let clock_at = |t: &str| Clock {
            now: at(t),
            zone: &SystemZone,
        };
        let mut started = Vec::new();
        for digest in auto_pending(&db).unwrap() {
            match claim_auto(&db, &digest, &clock_at("2026-03-02T12:05:00Z")).unwrap() {
                AutoClaim::Start { .. } => started.push(digest),
                AutoClaim::CapReached => {}
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(started.len(), 3);
        assert!(
            auto_pending(&db).unwrap().is_empty(),
            "every request is claimed once"
        );
        for id in &ids[1..] {
            inbox::remove(&db, id).unwrap();
        }
        let p6 = watch(&db, 6, "P6", PipelineMode::FailureReport);
        auto(&db, &p6);
        since(&db, &p6, "2026-03-02T13:00:00.000Z");
        finish(&db, &p6, &[run(61, "failed", "2026-03-02T15:00:00Z")]);
        let zone = TestZone::fixed(-3);
        run_due(&db, &local_clock(&zone, "2026-03-03 09:00")).unwrap();
        let p6_digest = auto_pending(&db).unwrap().remove(0);
        assert_eq!(
            claim_auto(&db, &p6_digest, &clock_at("2026-03-02T23:00:00Z")).unwrap(),
            AutoClaim::CapReached,
            "the removed watches' starts still count"
        );
        db.execute(
            "UPDATE pipeline_digests SET auto_pending=1 WHERE id=?1",
            [&p6_digest],
        )
        .unwrap();
        assert!(matches!(
            claim_auto(&db, &p6_digest, &clock_at("2026-03-03T12:06:00Z")).unwrap(),
            AutoClaim::Start { .. }
        ));
    }

    /// f7: an investigation that appeared since the digest asked (Investigate
    /// on an earlier digest, say) turns the start into a follow-up.
    #[test]
    fn a_claim_becomes_a_follow_up_when_an_investigation_appeared_meanwhile() {
        let db = db();
        let ids = five_digests(&db);
        investigated(&db, &ids[1], "P2");
        let p2 = digests(&db)
            .unwrap()
            .into_iter()
            .find(|d| d.pipeline_name == "P2")
            .unwrap();
        let clock = Clock {
            now: at("2026-03-02T12:05:00Z"),
            zone: &SystemZone,
        };
        assert_eq!(
            claim_auto(&db, &p2.id, &clock).unwrap(),
            AutoClaim::FollowUp
        );
        let followups = crate::pipeline_investigate::pending_followups(&db).unwrap();
        assert!(followups
            .iter()
            .any(|f| f.event_id == p2.id && f.expected_session_id.as_deref() == Some("s-P2")));
        assert_eq!(
            claim_auto(&db, &p2.id, &clock).unwrap(),
            AutoClaim::Skipped,
            "claimed once"
        );
    }

    /// f4: muting drops undelivered auto work (requests, follow-ups, sessions
    /// not yet started) for good; a claim while muted starts nothing; a manual
    /// investigation is unaffected.
    #[test]
    fn muting_invalidates_undelivered_auto_work() {
        let db = db();
        five_digests(&db);
        let pending = auto_pending(&db).unwrap();
        let clock = Clock {
            now: at("2026-03-02T12:05:00Z"),
            zone: &SystemZone,
        };
        assert!(matches!(
            claim_auto(&db, &pending[0], &clock).unwrap(),
            AutoClaim::Start { .. }
        ));
        db.execute_batch(
            "INSERT INTO workstreams (id, name, created_at, updated_at) VALUES ('ws-auto','A','t','t'), ('ws-manual','M','t','t');
            INSERT INTO pipeline_investigations (event_id, workstream_id, prompt, session_started, created_at, auto)
            VALUES ('auto-digest','ws-auto','p',0,'t',1), ('manual-run','ws-manual','p',0,'t',0);",
        )
        .unwrap();
        crate::inbox_mute::mute_at(&db, None, at("2026-03-02T12:06:00Z")).unwrap();
        assert_eq!(
            claim_auto(&db, &pending[1], &clock).unwrap(),
            AutoClaim::Skipped
        );
        crate::inbox_mute::unmute_at(&db, at("2026-03-02T13:00:00Z")).unwrap();
        assert!(auto_pending(&db).unwrap().is_empty());
        assert!(crate::pipeline_investigate::pending_followups(&db)
            .unwrap()
            .is_empty());
        let sessions: Vec<String> = crate::pipeline_investigate::pending_sessions(&db)
            .unwrap()
            .into_iter()
            .map(|p| p.event_id)
            .collect();
        assert_eq!(sessions, vec!["manual-run".to_string()]);
    }

    // ── Migrating Daily failures (US-3) ──

    /// AT-3b: a database from before Failure report, started twice: Daily
    /// failures becomes every 1 day at the old global time, auto-investigate
    /// becomes triage, kept runs stay, and the second start changes nothing.
    #[test]
    fn daily_failures_migrates_once_to_failure_report_at_the_old_time() {
        let db = db();
        let a = watch(&db, 1, "A", PipelineMode::Failures);
        let b = watch(&db, 2, "B", PipelineMode::Failures);
        watch(&db, 3, "C", PipelineMode::Both);
        // The schema before this change.
        db.execute_batch(
            "ALTER TABLE pipeline_watches DROP COLUMN report_schedule;
            ALTER TABLE pipeline_watches DROP COLUMN triage;",
        )
        .unwrap();
        db.execute_batch(&format!(
            "UPDATE pipeline_watches SET mode='daily_failures', digest_since='2026-03-01T12:00:00.000Z' WHERE id IN ('{a}','{b}');
            UPDATE pipeline_watches SET auto_investigate='digest' WHERE id='{a}';
            INSERT INTO settings (key, value) VALUES ('pipeline_digest_time', '08:30');"
        ))
        .unwrap();
        for n in 1..=3 {
            db.execute(
                "INSERT INTO pipeline_digest_runs (watch_id,run_id,run_number,result,branch,trigger_label,finished_at,seen_at)
                VALUES (?1, ?2, 'n', 'failed', 'main', 'x', '2026-03-01T13:00:00Z', 'x')",
                params![a, n],
            )
            .unwrap();
        }
        type Row = (String, String, Option<String>, String, Option<String>);
        let state = |db: &Connection| -> Vec<Row> {
            let mut stmt = db
                .prepare("SELECT name, mode, report_schedule, triage, digest_since FROM pipeline_watches ORDER BY name")
                .unwrap();
            stmt.query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
        };
        crate::db::init_db(&db).unwrap();
        let first = state(&db);
        let window = Some("2026-03-01T12:00:00.000Z".to_string());
        assert_eq!(
            first[..2],
            [
                (
                    "A".into(),
                    "failure_report".into(),
                    Some("days:1@08:30".into()),
                    "on".into(),
                    window.clone()
                ),
                (
                    "B".into(),
                    "failure_report".into(),
                    Some("days:1@08:30".into()),
                    "off".into(),
                    window
                ),
            ]
        );
        assert_eq!((first[2].1.as_str(), first[2].2.as_deref()), ("both", None));
        assert_eq!(undigested(&db, &a).unwrap().len(), 3, "kept runs stay");
        crate::db::init_db(&db).unwrap();
        assert_eq!(state(&db), first, "the second start changes nothing");
        assert_eq!(undigested(&db, &a).unwrap().len(), 3);
        // Without a stored time, 09:00.
        let db = super::tests::db();
        let d = watch(&db, 4, "D", PipelineMode::Failures);
        db.execute(
            "UPDATE pipeline_watches SET mode='daily_failures' WHERE id=?1",
            [&d],
        )
        .unwrap();
        crate::db::init_db(&db).unwrap();
        assert_eq!(state(&db)[0].2.as_deref(), Some("days:1@09:00"));
    }

    // ── Report schedules ──

    #[test]
    fn schedules_parse_from_storage_and_cli_forms_and_refuse_out_of_range() {
        let parse = |s: &str| Schedule::parse(s).map(|s| s.as_str());
        assert_eq!(parse("hours:4").unwrap(), "hours:4");
        assert_eq!(parse("4h").unwrap(), "hours:4");
        assert_eq!(parse("days:2@09:00").unwrap(), "days:2@09:00");
        assert_eq!(parse("2d@9:30").unwrap(), "days:2@09:30");
        assert_eq!(
            parse("weekly:thu,MON,thu@09:00").unwrap(),
            "weekly:mon,thu@09:00"
        );
        for (bad, says) in [
            ("30h", "1 to 23"),
            ("hours:0", "1 to 23"),
            ("20d@09:00", "1 to 14"),
            ("days:0@09:00", "1 to 14"),
            ("2d", "HH:MM"),
            ("2d@25:00", "HH:MM"),
            ("weekly:@09:00", "weekday"),
            ("weekly:mon,xyz@09:00", "xyz"),
            ("monthly", "4h, 2d@09:00 or weekly:mon,thu@09:00"),
        ] {
            let error = parse(bad).unwrap_err();
            assert!(error.contains(says), "{bad}: {error}");
        }
    }

    #[test]
    fn schedules_read_as_their_row_label() {
        let label = |s: &str| Schedule::parse(s).unwrap().label();
        assert_eq!(label("4h"), "every 4 h");
        assert_eq!(label("2d@09:00"), "every 2 days at 09:00");
        assert_eq!(label("1d@08:30"), "every day at 08:30");
        assert_eq!(label("weekly:mon,thu@09:00"), "Mon, Thu at 09:00");
    }

    #[test]
    fn the_catch_up_cap_is_the_larger_of_seven_days_and_the_period() {
        let cap = |s: &str| Schedule::parse(s).unwrap().max_window().num_days();
        assert_eq!(cap("4h"), 7);
        assert_eq!(cap("2d@09:00"), 7);
        assert_eq!(cap("14d@09:00"), 14);
        assert_eq!(cap("weekly:mon@09:00"), 7);
    }

    #[test]
    fn a_report_title_names_the_period_its_window_covers() {
        assert_eq!(
            period_label(at("2026-03-01T08:00:00Z"), at("2026-03-01T12:00:01Z")),
            "last 4 h"
        );
        assert_eq!(
            period_label(at("2026-03-01T08:00:00Z"), at("2026-03-02T14:00:00Z")),
            "last 30 h"
        );
        assert_eq!(
            period_label(at("2026-03-01T08:00:00Z"), at("2026-03-08T08:00:00Z")),
            "last 7 days"
        );
    }

    /// AT-2: every N hours from entering the mode or the last report; every N
    /// days and weekly at local times on qualifying days.
    #[test]
    fn next_slots_follow_each_kind_of_schedule() {
        let zone = TestZone::fixed(-3);
        let local = |text: &str| local_clock(&zone, text).now;
        let next =
            |s: &str, since: &str| Schedule::parse(s).unwrap().next_slot(local(since), &zone);
        // 2026-03-02 is a Monday.
        assert_eq!(next("4h", "2026-03-02 08:00"), local("2026-03-02 12:00"));
        assert_eq!(
            next("2d@09:00", "2026-03-02 00:00"),
            local("2026-03-02 09:00")
        );
        assert_eq!(
            next("2d@09:00", "2026-03-02 09:00"),
            local("2026-03-04 09:00")
        );
        assert_eq!(
            next("weekly:thu@09:00", "2026-03-02 00:00"),
            local("2026-03-05 09:00")
        );
        assert_eq!(
            next("weekly:mon,thu@09:00", "2026-03-05 09:00"),
            local("2026-03-09 09:00")
        );
    }

    /// AT-2: three pipelines on their own schedules from Monday to Thursday;
    /// only windows with failures post, each once, titled with its period.
    #[test]
    fn reports_post_at_each_pipelines_own_slots() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let h = watch(&db, 1, "H", PipelineMode::FailureReport);
        let d = watch(&db, 2, "D", PipelineMode::FailureReport);
        let w = watch(&db, 3, "W", PipelineMode::FailureReport);
        set_schedule(&db, &h, &Schedule::parse("4h").unwrap()).unwrap();
        set_schedule(&db, &d, &Schedule::parse("2d@09:00").unwrap()).unwrap();
        set_schedule(&db, &w, &Schedule::parse("weekly:thu@09:00").unwrap()).unwrap();
        let entered = local_clock(&zone, "2026-03-02 08:00").stamp();
        for id in [&h, &d, &w] {
            since(&db, id, &entered);
        }
        let mut posted: Vec<(String, String)> = Vec::new();
        let mut run_id = 0;
        // Every hour Monday 08:00 to Thursday 12:00, a failed run of each at
        // 10:30 on Monday and Wednesday only.
        let start = local_clock(&zone, "2026-03-02 08:00").now;
        for hour in 0..=76 {
            let now = start + Duration::hours(hour);
            let clock = Clock { now, zone: &zone };
            let local = zone.local(now);
            if local.format("%H").to_string() == "10"
                && matches!(local.format("%a").to_string().as_str(), "Mon" | "Wed")
            {
                for id in [&h, &d, &w] {
                    run_id += 1;
                    let finished = stamp(now + Duration::minutes(30));
                    finish(&db, id, &[run(run_id, "failed", &finished)]);
                }
            }
            for p in run_due(&db, &clock).unwrap() {
                let name = digests(&db)
                    .unwrap()
                    .into_iter()
                    .find(|x| x.id == p.digest_id)
                    .unwrap()
                    .pipeline_name;
                posted.push((name, local.format("%a %H:%M").to_string()));
            }
        }
        assert_eq!(
            posted,
            vec![
                ("H".to_string(), "Mon 12:00".to_string()),
                ("D".into(), "Wed 09:00".into()),
                ("H".into(), "Wed 12:00".into()),
                ("W".into(), "Thu 09:00".into()),
            ]
        );
        let all = digests(&db).unwrap();
        let first_h = all.iter().rev().find(|x| x.pipeline_name == "H").unwrap();
        assert_eq!(first_h.period, "last 4 h");
        assert_eq!((first_h.failed, first_h.total), (1, 1));
        let w_report = all.iter().find(|x| x.pipeline_name == "W").unwrap();
        assert_eq!((w_report.failed, w_report.total), (2, 2));
    }

    /// AT-3a: a 30-hour gap on an every-4-hours pipeline posts once at start,
    /// covering the gap; a 10-day gap is capped at 7 days.
    #[test]
    fn a_missed_slot_posts_once_covering_the_gap_capped() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let h = watch(&db, 1, "H", PipelineMode::FailureReport);
        set_schedule(&db, &h, &Schedule::parse("4h").unwrap()).unwrap();
        since(&db, &h, "2026-03-02T11:00:00.000Z");
        finish(
            &db,
            &h,
            &[
                run(1, "failed", "2026-03-02T12:00:00Z"),
                run(2, "failed", "2026-03-03T12:00:00Z"),
            ],
        );
        let restart = Clock {
            now: at("2026-03-03T17:00:00Z"),
            zone: &zone,
        };
        assert_eq!(run_due(&db, &restart).unwrap().len(), 1);
        let report = &digests(&db).unwrap()[0];
        assert_eq!((report.failed, report.period.as_str()), (2, "last 30 h"));
        for minutes in [1, 60, 239] {
            let later = Clock {
                now: restart.now + Duration::minutes(minutes),
                zone: &zone,
            };
            assert!(run_due(&db, &later).unwrap().is_empty());
        }

        let db = super::tests::db();
        let h = watch(&db, 1, "H", PipelineMode::FailureReport);
        set_schedule(&db, &h, &Schedule::parse("4h").unwrap()).unwrap();
        since(&db, &h, "2026-03-01T11:00:00.000Z");
        finish(
            &db,
            &h,
            &[
                run(1, "failed", "2026-03-01T12:00:00Z"),
                run(2, "failed", "2026-03-09T12:00:00Z"),
            ],
        );
        let ten_days = Clock {
            now: at("2026-03-11T11:00:00Z"),
            zone: &zone,
        };
        run_due(&db, &ten_days).unwrap();
        let report = &digests(&db).unwrap()[0];
        assert_eq!(
            report.runs.iter().map(|r| r.run_id).collect::<Vec<_>>(),
            vec![2]
        );
        assert_eq!(report.period, "last 7 days");
    }

    #[test]
    fn the_schedule_is_only_set_in_failure_report_and_shown_on_the_row() {
        let db = db();
        let report = watch(&db, 1, "CI", PipelineMode::FailureReport);
        let other = watch(&db, 2, "B", PipelineMode::Failures);
        let row = |id: &str| {
            inbox::list(&db)
                .unwrap()
                .into_iter()
                .find(|p| p.id == id)
                .unwrap()
        };
        assert_eq!(
            row(&report).report_schedule.as_deref(),
            Some("days:1@09:00")
        );
        assert_eq!(
            row(&report).schedule_label.as_deref(),
            Some("every day at 09:00")
        );
        set_schedule(
            &db,
            &report,
            &Schedule::parse("weekly:mon,thu@09:00").unwrap(),
        )
        .unwrap();
        assert_eq!(
            row(&report).schedule_label.as_deref(),
            Some("Mon, Thu at 09:00")
        );
        let refused = set_schedule(&db, &other, &Schedule::parse("4h").unwrap()).unwrap_err();
        assert!(refused.contains("Failure report"), "{refused}");
        assert_eq!(row(&other).schedule_label, None);
        inbox::set_mode_with(
            &db,
            &other,
            PipelineMode::FailureReport,
            Some(&Schedule::parse("2d@07:15").unwrap()),
        )
        .unwrap();
        assert_eq!(row(&other).report_schedule.as_deref(), Some("days:2@07:15"));
    }

    // ── The digest ──

    /// A zone with one DST change: UTC-3 before `switch`, `after` from it.
    pub(crate) struct TestZone {
        pub switch: DateTime<Utc>,
        pub before: i64,
        pub after: i64,
    }

    impl TestZone {
        pub(crate) fn fixed(hours: i64) -> Self {
            TestZone {
                switch: parse_time("2100-01-01T00:00:00Z").unwrap(),
                before: hours * 3600,
                after: hours * 3600,
            }
        }
    }

    impl Zone for TestZone {
        fn local(&self, at: DateTime<Utc>) -> NaiveDateTime {
            let offset = if at < self.switch {
                self.before
            } else {
                self.after
            };
            at.naive_utc() + Duration::seconds(offset)
        }
        fn instant(&self, local: NaiveDateTime) -> DateTime<Utc> {
            for minutes in 0..=180 {
                let probe = local + Duration::minutes(minutes);
                let mut valid: Vec<DateTime<Utc>> = [self.before, self.after]
                    .iter()
                    .map(|o| Utc.from_utc_datetime(&(probe - Duration::seconds(*o))))
                    .filter(|at| self.local(*at) == probe)
                    .collect();
                valid.sort();
                if let Some(first) = valid.first() {
                    return *first;
                }
            }
            unreachable!()
        }
    }

    pub(crate) fn at(text: &str) -> DateTime<Utc> {
        parse_time(text).unwrap()
    }

    /// Clock at local time `text` (UTC-3, Santiago in summer).
    pub(crate) fn local_clock<'a>(zone: &'a TestZone, text: &str) -> Clock<'a> {
        Clock {
            now: zone.instant(NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap()),
            zone,
        }
    }

    pub(crate) fn since(db: &Connection, id: &str, text: &str) {
        db.execute(
            "UPDATE pipeline_watches SET digest_since=?2, notify_after='2020-01-01T00:00:00.000Z' WHERE id=?1",
            params![id, text],
        )
        .unwrap();
    }

    pub(crate) fn finish(db: &Connection, id: &str, runs: &[Run]) {
        inbox::apply_runs_on(db, &target(db, id), runs, "2026-03-02").unwrap();
    }

    /// AT-2: one entry per failing pipeline, counts and states, nothing for a
    /// clean pipeline, and nothing twice the same day.
    #[test]
    fn posts_one_digest_per_failing_pipeline_at_the_digest_time_once() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let deploy = watch(&db, 2, "Deploy-PPE", PipelineMode::FailureReport);
        let docs = watch(&db, 3, "Docs", PipelineMode::FailureReport);
        for id in [&ci, &deploy, &docs] {
            since(&db, id, "2026-03-01T12:00:00.000Z");
        }
        let at_minute = |m: u64| format!("2026-03-01T{:02}:{:02}:00Z", 13 + m / 60, m % 60);
        let mut ci_runs: Vec<Run> = (1..=12)
            .map(|i| run(i, "succeeded", &at_minute(i)))
            .collect();
        for i in [3, 5, 8, 10, 12] {
            ci_runs[i as usize - 1].result = "failed".into();
        }
        finish(&db, &ci, &ci_runs);
        let mut deploy_runs: Vec<Run> = (21..=26)
            .map(|i| run(i, "succeeded", &at_minute(i)))
            .collect();
        deploy_runs[1].result = "failed".into();
        finish(&db, &deploy, &deploy_runs);
        finish(
            &db,
            &docs,
            &(31..=34)
                .map(|i| run(i, "succeeded", &at_minute(i)))
                .collect::<Vec<_>>(),
        );

        assert!(run_due(&db, &local_clock(&zone, "2026-03-02 08:59"))
            .unwrap()
            .is_empty());
        let posted = run_due(&db, &local_clock(&zone, "2026-03-02 09:00")).unwrap();
        assert_eq!(posted.len(), 2);
        let all = digests(&db).unwrap();
        let ci_digest = all.iter().find(|d| d.pipeline_name == "CI-Main").unwrap();
        assert_eq!(
            (
                ci_digest.failed,
                ci_digest.total,
                ci_digest.state.as_str(),
                ci_digest.is_read
            ),
            (5, 12, "still_failing", false)
        );
        assert_eq!(
            ci_digest.runs.iter().map(|r| r.run_id).collect::<Vec<_>>(),
            vec![12, 10, 8, 5, 3],
            "newest first"
        );
        assert_eq!(
            ci_digest.runs[0].url,
            "https://dev.azure.com/skype/SCC/_build/results?buildId=12"
        );
        assert_eq!(ci_digest.runs[0].commit, "sha12");
        let deploy_digest = all
            .iter()
            .find(|d| d.pipeline_name == "Deploy-PPE")
            .unwrap();
        assert_eq!(
            (
                deploy_digest.failed,
                deploy_digest.total,
                deploy_digest.state.as_str()
            ),
            (1, 6, "passed_since")
        );
        assert!(all.iter().all(|d| d.pipeline_name != "Docs"));
        assert!(run_due(&db, &local_clock(&zone, "2026-03-02 15:00"))
            .unwrap()
            .is_empty());
        assert!(run_due(&db, &local_clock(&zone, "2026-03-02 23:59"))
            .unwrap()
            .is_empty());
        // Read state is per digest, like any notification.
        assert!(inbox::set_read(&db, &ci_digest.id, true).unwrap());
        assert!(digests(&db)
            .unwrap()
            .iter()
            .any(|d| d.id == ci_digest.id && d.is_read));
    }

    /// AT-4: a missed digest goes out once at the next start, covering the
    /// gap (at most 7 days); the next day covers only newer runs.
    #[test]
    fn a_missed_digest_covers_the_gap_once_and_at_most_seven_days() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        // Last digest Monday 09:00 (12:00Z); failures Monday and Tuesday.
        since(&db, &ci, "2026-03-02T12:00:00.000Z");
        finish(
            &db,
            &ci,
            &[
                run(1, "failed", "2026-03-02T15:00:00Z"),
                run(2, "failed", "2026-03-03T15:00:00Z"),
                run(3, "succeeded", "2026-03-03T16:00:00Z"),
            ],
        );
        // The app starts Wednesday 10:00.
        let posted = run_due(&db, &local_clock(&zone, "2026-03-04 10:00")).unwrap();
        assert_eq!(posted.len(), 1);
        let first = &digests(&db).unwrap()[0];
        assert_eq!((first.failed, first.total), (2, 3));
        assert_eq!(first.window_start, "2026-03-02T12:00:00.000Z");
        assert!(run_due(&db, &local_clock(&zone, "2026-03-04 10:02"))
            .unwrap()
            .is_empty());
        assert!(run_due(&db, &local_clock(&zone, "2026-03-04 23:00"))
            .unwrap()
            .is_empty());
        finish(&db, &ci, &[run(4, "failed", "2026-03-04T20:00:00Z")]);
        assert_eq!(
            run_due(&db, &local_clock(&zone, "2026-03-05 09:00"))
                .unwrap()
                .len(),
            1
        );
        let thursday = &digests(&db).unwrap()[0];
        assert_eq!(
            thursday.runs.iter().map(|r| r.run_id).collect::<Vec<_>>(),
            vec![4]
        );

        // A 10-day gap: only the last 7 days count.
        let db2 = super::tests::db();
        let p = watch(&db2, 1, "CI-Main", PipelineMode::FailureReport);
        since(&db2, &p, "2026-03-01T12:00:00.000Z");
        finish(
            &db2,
            &p,
            &[
                run(1, "failed", "2026-03-01T15:00:00Z"),
                run(2, "failed", "2026-03-03T15:00:00Z"),
                run(3, "failed", "2026-03-09T15:00:00Z"),
            ],
        );
        run_due(&db2, &local_clock(&zone, "2026-03-11 10:00")).unwrap();
        let d = &digests(&db2).unwrap()[0];
        assert_eq!(
            d.runs.iter().map(|r| r.run_id).collect::<Vec<_>>(),
            vec![3],
            "runs older than 7 days are left out"
        );
        assert_eq!(d.window_start, "2026-03-04T13:00:00.000Z");
    }

    /// DST: the digest follows the wall clock, a skipped 09:00 posts at the
    /// first instant after it, and a repeated hour never posts twice.
    #[test]
    fn digests_follow_the_wall_clock_across_dst_changes() {
        let db = db();
        let late = Schedule::parse("1d@23:30").unwrap();
        // Clocks spring forward at 03:00Z, from 23:00 to 00:00: 23:00-23:59 don't exist.
        let spring = TestZone {
            switch: at("2026-09-06T03:00:00Z"),
            before: -4 * 3600,
            after: -3 * 3600,
        };
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        set_schedule(&db, &ci, &late).unwrap();
        since(&db, &ci, "2026-09-05T05:00:00.000Z");
        finish(&db, &ci, &[run(1, "failed", "2026-09-05T20:00:00Z")]);
        let before_gap = Clock {
            now: at("2026-09-06T02:59:00Z"),
            zone: &spring,
        };
        assert!(run_due(&db, &before_gap).unwrap().is_empty());
        let after_gap = Clock {
            now: at("2026-09-06T03:00:00Z"),
            zone: &spring,
        };
        assert_eq!(
            run_due(&db, &after_gap).unwrap().len(),
            1,
            "posted at 00:00, the first instant after the skipped 23:30"
        );

        // Clocks fall back at 03:00Z, from 00:00 to 23:00: 23:30 happens twice.
        let db = super::tests::db();
        let fall = TestZone {
            switch: at("2026-04-05T03:00:00Z"),
            before: -3 * 3600,
            after: -4 * 3600,
        };
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        set_schedule(&db, &ci, &late).unwrap();
        since(&db, &ci, "2026-04-04T12:00:00.000Z");
        finish(&db, &ci, &[run(1, "failed", "2026-04-04T20:00:00Z")]);
        let first = Clock {
            now: at("2026-04-05T02:30:00Z"),
            zone: &fall,
        };
        assert_eq!(run_due(&db, &first).unwrap().len(), 1, "the earlier 23:30");
        finish(&db, &ci, &[run(2, "failed", "2026-04-05T03:10:00Z")]);
        let second = Clock {
            now: at("2026-04-05T03:30:00Z"),
            zone: &fall,
        };
        assert!(
            run_due(&db, &second).unwrap().is_empty(),
            "the repeated 23:30 posts nothing"
        );
    }

    #[test]
    fn a_digest_due_while_muted_is_dropped_and_its_window_moves_on() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        since(&db, &ci, "2026-03-01T12:00:00.000Z");
        finish(&db, &ci, &[run(1, "failed", "2026-03-01T15:00:00Z")]);
        crate::inbox_mute::mute_at(&db, None, at("2026-03-01T16:00:00Z")).unwrap();
        assert!(run_due(&db, &local_clock(&zone, "2026-03-02 09:00"))
            .unwrap()
            .is_empty());
        crate::inbox_mute::unmute_at(&db, at("2026-03-02T13:00:00Z")).unwrap();
        assert!(run_due(&db, &local_clock(&zone, "2026-03-03 09:00"))
            .unwrap()
            .is_empty());
        assert!(digests(&db).unwrap().is_empty());
        assert!(undigested(&db, &ci).unwrap().is_empty());
    }

    /// Mute all: a run that finishes while muted never notifies, even when
    /// seen again after unmuting; Daily-failures runs aren't kept either.
    #[test]
    fn runs_while_muted_never_notify_or_count() {
        let db = db();
        let failures = watch(&db, 1, "CI", PipelineMode::Failures);
        let daily = watch(&db, 2, "Daily", PipelineMode::FailureReport);
        crate::inbox_mute::mute_at(&db, None, at("2026-03-01T10:00:00Z")).unwrap();
        inbox::apply_runs_on(
            &db,
            &target(&db, &failures),
            &[run(1, "failed", "2026-03-01T11:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        inbox::apply_runs_on(
            &db,
            &target(&db, &daily),
            &[run(2, "failed", "2026-03-01T11:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        assert!(inbox::items(&db).unwrap().is_empty());
        assert!(undigested(&db, &daily).unwrap().is_empty());
        assert_eq!(
            inbox::list(&db).unwrap()[0].last_result.as_deref(),
            Some("failed"),
            "the last result still shows"
        );
        crate::inbox_mute::unmute_at(&db, at("2026-03-01T12:00:00Z")).unwrap();
        inbox::apply_runs_on(
            &db,
            &target(&db, &failures),
            &[run(1, "failed", "2026-03-01T11:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        assert!(
            inbox::items(&db).unwrap().is_empty(),
            "no replay after unmuting"
        );
        inbox::apply_runs_on(
            &db,
            &target(&db, &failures),
            &[run(3, "failed", "2026-03-01T12:30:00Z")],
            "2026-03-01",
        )
        .unwrap();
        assert_eq!(inbox::items(&db).unwrap().len(), 1);
    }

    fn wire_runs_on(range: std::ops::RangeInclusive<u64>, day: &str) -> serde_json::Value {
        serde_json::json!({"value": range.map(|i| serde_json::json!({
            "id": i, "buildNumber": format!("{i}"), "result": "failed", "sourceBranch": "refs/heads/main",
            "reason": "schedule", "finishTime": format!("{day}T08:{:02}:00Z", i % 60), "sourceVersion": format!("sha{i}")
        })).collect::<Vec<_>>()})
    }

    /// f6: no more than 20 distinct runs are asked for per pipeline per local
    /// day, retries carried over from an earlier day included.
    #[test]
    fn carried_over_retries_count_against_the_days_twenty() {
        let conn = db();
        watch(&conn, 1, "CI-Main", PipelineMode::FailureReport);
        let mut ado = FakeAdo {
            runs: [(1, wire_runs_on(1..=20, "2026-03-01"))]
                .into_iter()
                .collect(),
            steps: Default::default(),
            fail_once: std::sync::Mutex::new([3].into_iter().collect()),
            asked: Default::default(),
        };
        let shared = std::sync::Mutex::new(conn);
        let all = inbox::targets(&shared.lock().unwrap()).unwrap();
        inbox::check_all_on(&shared, Ok(&ado), &all, &|| "2026-03-01".to_string());
        assert_eq!(ado.timeline_requests().len(), 20);
        ado.runs.insert(1, wire_runs_on(21..=40, "2026-03-02"));
        ado.asked.lock().unwrap().clear();
        inbox::check_all_on(&shared, Ok(&ado), &all, &|| "2026-03-02".to_string());
        inbox::check_all_on(&shared, Ok(&ado), &all, &|| "2026-03-02".to_string());
        let day2: std::collections::HashSet<u64> = ado.timeline_requests().into_iter().collect();
        assert_eq!(day2.len(), 20, "{day2:?}");
        ado.asked.lock().unwrap().clear();
        inbox::check_all_on(&shared, Ok(&ado), &all, &|| "2026-03-03".to_string());
        assert!(
            !ado.timeline_requests().is_empty(),
            "what waited is asked on a later day"
        );
    }

    /// r2-f7: the local day is read at each request, so a poll that runs
    /// past midnight charges later requests to the new day, 20 at most each.
    #[test]
    fn a_poll_crossing_midnight_charges_each_request_to_its_own_day() {
        let conn = db();
        watch(&conn, 1, "CI-Main", PipelineMode::FailureReport);
        // 20 asked yesterday already; the poll starts at 23:59.
        for run in 1001..=1020 {
            conn.execute(
                "INSERT INTO pipeline_step_requests (watch_id, run_id, day) SELECT id, ?1, '2026-03-01' FROM pipeline_watches",
                [run],
            )
            .unwrap();
        }
        let ado = FakeAdo {
            runs: [(1, wire_runs_on(1..=25, "2026-03-01"))]
                .into_iter()
                .collect(),
            steps: Default::default(),
            fail_once: Default::default(),
            asked: Default::default(),
        };
        let shared = std::sync::Mutex::new(conn);
        let all = inbox::targets(&shared.lock().unwrap()).unwrap();
        // Midnight passes after the runs list is read (the first request).
        let day = || {
            if ado.asked.lock().unwrap().is_empty() {
                "2026-03-01"
            } else {
                "2026-03-02"
            }
            .to_string()
        };
        inbox::check_all_on(&shared, Ok(&ado), &all, &day);
        let asked = ado.timeline_requests().len();
        assert_eq!(
            asked, 20,
            "the new day's 20, none charged to the full old day"
        );
        let conn = shared.lock().unwrap();
        let (old, new): (i64, i64) = conn
            .query_row(
                "SELECT SUM(day='2026-03-01'), SUM(day='2026-03-02') FROM pipeline_step_requests",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((old, new), (20, 20));
    }

    /// f6: once a pipeline leaves Daily failures, its waiting runs are never
    /// asked for, digested ones included.
    #[test]
    fn retries_stop_when_the_pipeline_leaves_daily_failures() {
        let conn = db();
        let id = watch(&conn, 1, "CI-Main", PipelineMode::FailureReport);
        let ado = FakeAdo {
            runs: [(1, wire_runs(1..=2, "failed"))].into_iter().collect(),
            steps: Default::default(),
            fail_once: std::sync::Mutex::new([1, 2].into_iter().collect()),
            asked: Default::default(),
        };
        let shared = std::sync::Mutex::new(conn);
        let all = inbox::targets(&shared.lock().unwrap()).unwrap();
        inbox::check_all_on(&shared, Ok(&ado), &all, &|| "2026-03-01".to_string());
        assert_eq!(ado.timeline_requests().len(), 2);
        {
            let conn = shared.lock().unwrap();
            since(&conn, &id, "2026-02-28T12:00:00.000Z");
            let zone = TestZone::fixed(-3);
            assert_eq!(
                run_due(&conn, &local_clock(&zone, "2026-03-02 09:00"))
                    .unwrap()
                    .len(),
                1
            );
            inbox::set_mode(&conn, &id, PipelineMode::Failures).unwrap();
        }
        // The old target (revision) and a fresh one both ask nothing more.
        inbox::check_all_on(&shared, Ok(&ado), &all, &|| "2026-03-02".to_string());
        let fresh = inbox::targets(&shared.lock().unwrap()).unwrap();
        inbox::check_all_on(&shared, Ok(&ado), &fresh, &|| "2026-03-02".to_string());
        assert_eq!(ado.timeline_requests().len(), 2);
    }

    /// f3: a mute that ended while the app was closed ends at its `until`,
    /// so runs finishing between then and the restart still count.
    #[test]
    fn a_mute_that_expired_while_closed_ends_at_its_until_not_at_the_restart() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let daily = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let failures = watch(&db, 2, "CI", PipelineMode::Failures);
        since(&db, &daily, "2026-03-02T12:00:00.000Z");
        // Muted Monday evening until Tuesday 08:00 local (11:00Z); app closed.
        crate::inbox_mute::mute_at(
            &db,
            Some("2026-03-03T11:00:00Z"),
            at("2026-03-02T22:00:00Z"),
        )
        .unwrap();
        // Restarted Tuesday 10:00 local: the first check sees a run from 08:30.
        let restart = local_clock(&zone, "2026-03-03 10:00");
        let late = run(5, "failed", "2026-03-03T11:30:00Z");
        inbox::apply_runs_on(
            &db,
            &target(&db, &failures),
            std::slice::from_ref(&late),
            "2026-03-03",
        )
        .unwrap();
        inbox::apply_runs_on(&db, &target(&db, &daily), &[late], "2026-03-03").unwrap();
        assert!(!crate::inbox_mute::is_muted_at(&db, restart.now).unwrap());
        assert_eq!(
            inbox::items(&db).unwrap().len(),
            1,
            "the 08:30 failure notifies"
        );
        assert_eq!(run_due(&db, &restart).unwrap().len(), 1);
        assert_eq!(
            digests(&db).unwrap()[0]
                .runs
                .iter()
                .map(|r| r.run_id)
                .collect::<Vec<_>>(),
            vec![5]
        );
    }

    /// f2: Inbox retention may delete a digest and its runs, but a run a
    /// digest covered (or dropped) is never counted again when re-seen.
    #[test]
    fn runs_a_digest_consumed_are_never_counted_again_after_retention() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        since(&db, &ci, "2026-03-01T12:00:00.000Z");
        let seen = [
            run(1, "failed", "2026-03-01T18:00:00Z"),
            run(2, "succeeded", "2026-03-01T19:00:00Z"),
        ];
        finish(&db, &ci, &seen);
        assert_eq!(
            run_due(&db, &local_clock(&zone, "2026-03-02 09:00"))
                .unwrap()
                .len(),
            1
        );
        db.execute_batch("UPDATE pipeline_digests SET is_read=1")
            .unwrap();
        crate::inbox_retention::expire(&db, "2026-03-07T13:00:00Z").unwrap();
        assert!(digests(&db).unwrap().is_empty(), "the read digest expired");
        finish(&db, &ci, &seen);
        assert!(run_due(&db, &local_clock(&zone, "2026-03-08 09:00"))
            .unwrap()
            .is_empty());

        // A window with no failure drops its runs; re-seen later, they don't
        // inflate the next total.
        let db = super::tests::db();
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        since(&db, &ci, "2026-03-01T12:00:00.000Z");
        let ok = [
            run(1, "succeeded", "2026-03-01T18:00:00Z"),
            run(2, "succeeded", "2026-03-01T19:00:00Z"),
        ];
        finish(&db, &ci, &ok);
        assert!(run_due(&db, &local_clock(&zone, "2026-03-02 09:00"))
            .unwrap()
            .is_empty());
        crate::inbox_retention::expire(&db, "2026-03-02T13:00:00Z").unwrap();
        finish(&db, &ci, &ok);
        finish(&db, &ci, &[run(3, "failed", "2026-03-02T15:00:00Z")]);
        run_due(&db, &local_clock(&zone, "2026-03-03 09:00")).unwrap();
        let d = &digests(&db).unwrap()[0];
        assert_eq!((d.failed, d.total), (1, 1));
        assert!(
            parse_time(&d.window_start).unwrap() <= parse_time("2026-03-02T15:00:00Z").unwrap(),
            "the window shown covers what it counts"
        );
    }

    /// r2-f8: narrowing the branch scope drops buffered runs now out of scope.
    #[test]
    fn narrowing_the_branch_scope_drops_buffered_out_of_scope_runs() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let ci = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        inbox::set_branches(&db, &ci, inbox::BranchScope::All).unwrap();
        since(&db, &ci, "2026-03-01T12:00:00.000Z");
        let mut feature = run(1, "failed", "2026-03-01T15:00:00Z");
        feature.branch = "feature/x".into();
        finish(
            &db,
            &ci,
            &[feature, run(2, "failed", "2026-03-01T16:00:00Z")],
        );
        assert_eq!(undigested(&db, &ci).unwrap().len(), 2);
        inbox::set_branches(&db, &ci, inbox::BranchScope::Default).unwrap();
        assert_eq!(
            undigested(&db, &ci)
                .unwrap()
                .iter()
                .map(|r| r.run_id)
                .collect::<Vec<_>>(),
            vec![2]
        );
        since(&db, &ci, "2026-03-01T12:00:00.000Z");
        run_due(&db, &local_clock(&zone, "2026-03-02 09:00")).unwrap();
        assert_eq!(
            digests(&db).unwrap()[0]
                .runs
                .iter()
                .map(|r| r.run_id)
                .collect::<Vec<_>>(),
            vec![2]
        );
    }

    #[test]
    fn a_retried_run_takes_its_new_result_until_a_digest_covers_it() {
        let db = db();
        let daily = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let t = target(&db, &daily);
        inbox::apply_runs_on(
            &db,
            &t,
            &[run(7, "succeeded", "2026-03-01T08:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        inbox::apply_runs_on(
            &db,
            &t,
            &[run(7, "failed", "2026-03-01T09:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        let kept = undigested(&db, &daily).unwrap();
        assert_eq!(
            (kept[0].result.as_str(), kept[0].step_state.as_str()),
            ("failed", "pending")
        );
    }

    #[test]
    fn only_twenty_failed_runs_a_day_get_a_step_fetch() {
        let db = db();
        let daily = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let t = target(&db, &daily);
        let runs: Vec<Run> = (1..=25)
            .map(|i| run(i, "failed", &format!("2026-03-01T08:{i:02}:00Z")))
            .collect();
        inbox::apply_runs_on(&db, &t, &runs, "2026-03-01").unwrap();
        let states: Vec<String> = undigested(&db, &daily)
            .unwrap()
            .into_iter()
            .map(|r| r.step_state)
            .collect();
        assert_eq!(states.iter().filter(|s| *s == "pending").count(), 20);
        assert_eq!(states.iter().filter(|s| *s == "not_fetched").count(), 5);
        // A new local day has slots again.
        inbox::apply_runs_on(
            &db,
            &t,
            &[run(26, "failed", "2026-03-02T08:00:00Z")],
            "2026-03-02",
        )
        .unwrap();
        assert_eq!(
            undigested(&db, &daily).unwrap().last().unwrap().step_state,
            "pending"
        );
    }
}
