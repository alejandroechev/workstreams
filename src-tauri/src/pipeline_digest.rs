//! Failure reports (ADR 045, ADR 047; monitors as pipelines).
//!
//! A pipeline an ADO pipeline watch thread watches in Failure report mode
//! notifies no single run. Its runs are kept here instead, and at each slot
//! of the thread's schedule, a window with at least one failed run becomes
//! one report: stored here (the Inbox's report view) and handed to the
//! thread as an event, whose steps triage it or post it. Each failed run also
//! gets the name of its failing step, from one ADO timeline request, capped
//! per pipeline per day.
//!
//! Everything clock-dependent takes a [`Clock`], so tests drive time (DST
//! days included) without waiting for it.

use chrono::{
    DateTime, Datelike, Duration, NaiveDateTime, NaiveTime, SubsecRound, TimeZone, Utc, Weekday,
};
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

    /// `now` as the database stores times, in milliseconds.
    pub fn stamp(&self) -> String {
        stamp(self.now.trunc_subsecs(3))
    }
}

/// A time as text, in milliseconds, or exactly when it has more: ADO's have
/// seven decimals, and one cut short would be from before the run it is of.
pub fn stamp(at: DateTime<Utc>) -> String {
    let format = if at.timestamp_subsec_nanos().is_multiple_of(1_000_000) {
        "%Y-%m-%dT%H:%M:%S%.3fZ"
    } else {
        "%Y-%m-%dT%H:%M:%S%.9fZ"
    };
    at.format(format).to_string()
}

/// Reads a stored or ADO time (any number of fractional digits).
pub fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

// ── Keeping runs ────────────────────────────────────────────────────────

/// A failure-report thread and what it may still report of its pipeline.
struct Reporter {
    workstream: String,
    branches: crate::pipeline_inbox::BranchScope,
    default_branch: Option<String>,
    /// It reports only runs that finished after this: the pipeline's quiet
    /// period, and since it watches as it does (`ado_watchers.since`).
    floor: DateTime<Utc>,
    consumed: std::collections::HashSet<u64>,
}

impl Reporter {
    fn wants(&self, run: u64, branch: &str, finished_at: &str) -> bool {
        self.branches
            .includes(branch, self.default_branch.as_deref())
            && parse_time(finished_at).is_some_and(|at| at > self.floor)
            && !self.consumed.contains(&run)
    }
}

/// The failure-report threads watching a pipeline, and those that would if
/// their settings could be read: what they have yet to report is kept.
fn reporters(db: &Connection, watch_id: &str) -> Result<Vec<Reporter>, String> {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT subject, notify_after, default_branch FROM ado_pipelines WHERE id=?1",
            [watch_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((Some(subject), notify_after, default_branch)) = row else {
        return Ok(vec![]);
    };
    let mut found = vec![];
    let mut reporting: Vec<_> = crate::ado_monitor::watchers_of(db, &subject)?
        .into_iter()
        .filter(|w| w.mode == crate::ado_monitor::Mode::FailureReport)
        .map(|w| (w.workstream_id, w.branches))
        .collect();
    reporting.extend(crate::ado_monitor::unreadable_reporters(db, &subject)?);
    for (workstream, branches) in reporting {
        let since: Option<String> = db
            .query_row(
                "SELECT since FROM ado_watchers WHERE workstream_id=?1 AND subject=?2 AND report_since IS NOT NULL",
                params![workstream, subject],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        // Not known to the poller yet: it takes runs from its next pass on.
        if since.is_none() {
            continue;
        }
        let Some(floor) = crate::ado_monitor::later(notify_after.clone(), since) else {
            continue;
        };
        let consumed = db
            .prepare("SELECT run_id FROM ado_report_consumed WHERE workstream_id=?1")
            .and_then(|mut s| s.query_map([&workstream], |r| r.get(0))?.collect())
            .map_err(|e| e.to_string())?;
        found.push(Reporter {
            workstream,
            branches,
            default_branch: default_branch.clone(),
            floor,
            consumed,
        });
    }
    Ok(found)
}

/// Keeps the runs a check saw that a failure-report thread watching the
/// pipeline may still report, once for all of them, as each is now: a run
/// retried since it was last seen has a new result and finish, and its step is
/// read again. The reports that list it keep what they said. A failed run gets
/// a fetch slot for its failing step while the pipeline has fewer than
/// [`FETCHES_PER_DAY`] today; later ones are marked "not fetched".
pub(crate) fn store_runs(
    db: &Connection,
    watch_id: &str,
    runs: &[Run],
    local_day: &str,
) -> Result<(), String> {
    let reporters = reporters(db, watch_id)?;
    for run in runs {
        // What still waits for the step of the attempt before won't get it:
        // ADO's timeline is the new one's. Whoever may still report the run.
        for table in ["pipeline_digest_runs", "pipeline_digest_members"] {
            db.execute(
                &format!(
                    "UPDATE {table} SET step_state='fetched'
                    WHERE watch_id=?1 AND run_id=?2 AND step_state='pending' AND finished_at<>?3"
                ),
                params![watch_id, run.id, run.finished_at],
            )
            .map_err(|e| e.to_string())?;
        }
        if !reporters
            .iter()
            .any(|r| r.wants(run.id, &run.branch, &run.finished_at))
        {
            continue;
        }
        db.execute(
            "INSERT INTO pipeline_digest_runs
            (watch_id,run_id,run_number,result,branch,trigger_label,finished_at,commit_sha,seen_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
            ON CONFLICT(watch_id,run_id) DO UPDATE SET result=excluded.result,
              run_number=excluded.run_number, finished_at=excluded.finished_at,
              commit_sha=excluded.commit_sha, step=NULL, step_state='none', fetch_day=NULL
            WHERE result <> excluded.result OR finished_at <> excluded.finished_at",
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
            WHERE watch_id=?1 AND run_id=?2 AND result='failed' AND step_state='none'",
            params![watch_id, run.id, state, day],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Drops a pipeline's kept runs that no report lists and no thread will
/// report: covered, passed over, or from before every thread's window.
pub(crate) fn drop_unwanted(db: &Connection, watch_id: &str) -> Result<(), String> {
    let reporters = reporters(db, watch_id)?;
    let loose = runs_where(
        db,
        "watch_id=?1 AND NOT EXISTS (SELECT 1 FROM pipeline_digest_members m
          WHERE m.watch_id=pipeline_digest_runs.watch_id AND m.run_id=pipeline_digest_runs.run_id)",
        watch_id,
    )?;
    for run in loose {
        if !reporters
            .iter()
            .any(|r| r.wants(run.run_id, &run.branch, &run.finished_at))
        {
            db.execute(
                "DELETE FROM pipeline_digest_runs WHERE watch_id=?1 AND run_id=?2",
                params![watch_id, run.run_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Forgets which runs a thread reported: it starts afresh, or is gone.
pub(crate) fn forget_thread(db: &Connection, workstream: &str) -> Result<(), String> {
    db.execute(
        "DELETE FROM ado_report_consumed WHERE workstream_id=?1",
        [workstream],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// Inbox retention's part: runs no report lists any more go, and so do the
/// records of runs reported more than 30 days ago, each once its thread's
/// no-replay point has moved past it. ADO may list such a run for months; a
/// window is never that long, so nothing unreported is passed over.
pub(crate) fn expire_runs(db: &Connection, now: DateTime<Utc>) -> Result<(), String> {
    let cutoff = now - Duration::milliseconds(crate::pipeline_events::KEEP_EVENTS_MS);
    let rows: Vec<(String, u64, String, String)> = db
        .prepare(
            "SELECT c.workstream_id, c.run_id, c.finished_at, w.subject FROM ado_report_consumed c
             JOIN ado_watchers w ON w.workstream_id=c.workstream_id",
        )
        .and_then(|mut s| {
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect()
        })
        .map_err(|e| e.to_string())?;
    for (workstream, run, finished_at, subject) in rows {
        if parse_time(&finished_at).is_none_or(|at| at >= cutoff) {
            continue;
        }
        crate::ado_monitor::raise_since(db, &workstream, &subject, &finished_at)?;
        db.execute(
            "DELETE FROM ado_report_consumed WHERE workstream_id=?1 AND run_id=?2",
            params![workstream, run],
        )
        .map_err(|e| e.to_string())?;
    }
    let pipelines: Vec<String> = db
        .prepare("SELECT DISTINCT watch_id FROM pipeline_digest_runs")
        .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    for id in pipelines {
        drop_unwanted(db, &id)?;
    }
    Ok(())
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

// ── Posting digests ─────────────────────────────────────────────────────

/// What a due report pass did for one pipeline.
#[derive(Debug, Clone, PartialEq)]
pub struct Posted {
    pub digest_id: String,
    pub watch_id: String,
    /// The thread runs the report started (the caller kicks them).
    pub started: Vec<String>,
    /// Whether the Inbox shows the report itself (a thread with triage off took it).
    pub shown: bool,
}

/// How late a report may be and still be on time: a poll or two, with pages to
/// read. Later, its slot was missed (the app was closed or offline).
const ON_TIME_MINUTES: i64 = 15;

/// Makes every report that is due: each failure-report thread whose next slot
/// on its own schedule has come gets one report if its pipeline had a failed
/// run on its branches in its window that it hasn't reported, and its next
/// window starts now. On time, the window is all of it (across a DST change
/// too); a missed report reaches back at most the larger of 7 days and its
/// period. The report, the window, the event queued for the thread and whether
/// the Inbox shows it are saved together. While the Inbox is muted, a due
/// report is dropped and the window still moves on. A thread whose report
/// fails tries again at the next pass, and the others go on. Returns the
/// reports made.
pub fn run_due(
    db: &Connection,
    session_root: &std::path::Path,
    clock: &Clock,
    notices: &mut Vec<crate::pipelines::Notice>,
) -> Result<Vec<Posted>, String> {
    let muted = crate::inbox_mute::is_muted_at(db, clock.now)?;
    let mut posted = Vec::new();
    for w in crate::ado_monitor::watchers(db)? {
        if w.mode != crate::ado_monitor::Mode::FailureReport {
            continue;
        }
        match due_report(db, &w, muted, clock) {
            Ok(Some((watch_id, (digest_id, mut delivery, shown)))) => {
                if shown {
                    notices.push(crate::pipelines::Notice::Inbox);
                }
                crate::pipeline_events::start_queued(db, session_root, &mut delivery, notices);
                posted.push(Posted {
                    digest_id,
                    watch_id,
                    started: delivery.started,
                    shown,
                });
            }
            Ok(None) => {}
            Err(error) => eprintln!(
                "[pipeline-digest] {}'s report waits: {error}",
                w.workstream_id
            ),
        }
    }
    Ok(posted)
}

/// One thread's report, when it is due and its window is known in full, saved
/// but not started; with its pipeline's state id.
fn due_report(
    db: &Connection,
    w: &crate::ado_monitor::Watcher,
    muted: bool,
    clock: &Clock,
) -> Result<Option<(String, Made)>, String> {
    let state: Option<(String, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT id, covered_back_to, covered_at FROM ado_pipelines WHERE subject=?1",
            [&w.subject],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let since = crate::ado_monitor::report_since(db, &w.workstream_id)?;
    let (Some((watch_id, covered, covered_at)), Some(since)) =
        (state, since.as_deref().and_then(parse_time))
    else {
        return Ok(None);
    };
    let next = w.schedule.next_slot(since, clock.zone);
    if next > clock.now {
        return Ok(None);
    }
    let missed = clock.now - next > Duration::minutes(ON_TIME_MINUTES);
    let oldest = missed.then(|| clock.now - w.schedule.max_window());
    let window_start = oldest.map_or(since, |oldest| since.max(oldest));
    // Only from a check after the slot that knew every run back to the
    // window's start; otherwise it waits for a later one.
    let time = |t: Option<String>| t.as_deref().and_then(parse_time);
    let complete = time(covered).is_some_and(|c| c <= window_start)
        && time(covered_at).is_some_and(|c| c >= next);
    if !complete {
        return Ok(None);
    }
    let made = crate::db::atomic(db, || {
        make_report(db, w, &watch_id, window_start, oldest, muted, clock)
    })?;
    Ok(made.map(|made| (watch_id, made)))
}

type Made = (String, crate::pipeline_events::Delivery, bool);

/// One thread's due report, in the caller's transaction: None when it has no
/// failure to report (or the Inbox is muted). Either way every run up to now
/// is behind it.
fn make_report(
    db: &Connection,
    w: &crate::ado_monitor::Watcher,
    watch_id: &str,
    window_start: DateTime<Utc>,
    oldest: Option<DateTime<Utc>>,
    muted: bool,
    clock: &Clock,
) -> Result<Option<Made>, String> {
    let now = clock.stamp();
    let kept: Vec<KeptRun> = match reporters(db, watch_id)?
        .into_iter()
        .find(|r| r.workstream == w.workstream_id)
    {
        Some(me) => runs_where(db, "watch_id=?1", watch_id)?
            .into_iter()
            .filter(|r| me.wants(r.run_id, &r.branch, &r.finished_at))
            .collect(),
        None => vec![],
    };
    let runs: Vec<&KeptRun> = kept
        .iter()
        .filter(|r| {
            oldest.is_none_or(|oldest| parse_time(&r.finished_at).is_some_and(|t| t >= oldest))
        })
        .collect();
    let failed = runs.iter().filter(|r| r.result == "failed").count();
    let id = (!muted && failed > 0).then(|| uuid::Uuid::new_v4().to_string());
    if let Some(id) = &id {
        let newest = runs.last().map(|r| r.result.clone()).unwrap_or_default();
        // A run seen only after the previous report (it finished just
        // before it) is counted here, and the window shown covers it.
        let window_start = runs
            .iter()
            .filter_map(|r| parse_time(&r.finished_at))
            .min()
            .map_or(window_start, |first| window_start.min(first));
        db.execute(
            "INSERT INTO pipeline_digests (id, watch_id, window_start, window_end, total, failed, newest_result, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?4)",
            params![id, watch_id, stamp(window_start), now, runs.len() as i64, failed as i64, newest],
        )
        .map_err(|e| e.to_string())?;
        for run in &runs {
            db.execute(
                "INSERT INTO pipeline_digest_members
                 (digest_id, watch_id, run_id, run_number, result, branch, trigger_label, finished_at, commit_sha, step, step_state)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    id,
                    watch_id,
                    run.run_id,
                    run.run_number,
                    run.result,
                    run.branch,
                    run.trigger,
                    run.finished_at,
                    run.commit,
                    run.step,
                    run.step_state
                ],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    for run in &kept {
        db.execute(
            "INSERT OR IGNORE INTO ado_report_consumed (workstream_id, run_id, finished_at) VALUES (?1, ?2, ?3)",
            params![w.workstream_id, run.run_id, run.finished_at],
        )
        .map_err(|e| e.to_string())?;
    }
    db.execute(
        "UPDATE ado_watchers SET report_since=?2 WHERE workstream_id=?1",
        params![w.workstream_id, now],
    )
    .map_err(|e| e.to_string())?;
    drop_unwanted(db, watch_id)?;
    let Some(id) = id else {
        return Ok(None);
    };
    let report = digest_by_id(db, &id)?.ok_or("The report was not stored")?;
    let (delivery, shown) = crate::ado_monitor::queue_report(db, w, &report)?;
    if !shown {
        // Only its thread's triage speaks for it: not in the Inbox. Read,
        // so retention expires it.
        db.execute(
            "UPDATE pipeline_digests SET triage_id='thread', is_read=1 WHERE id=?1",
            [&id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(Some((id, delivery, shown)))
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
    /// The workstream investigating this digest's failures, when one was made
    /// before triage replaced investigations (ADR 047).
    pub investigation: Option<String>,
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
    );
    let rows: Vec<Row> = {
        let mut stmt = db
            .prepare(&format!(
                "SELECT d.id, d.watch_id, d.window_start, d.window_end, d.total, d.failed, d.newest_result,
                d.is_read, d.created_at, ws.id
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
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let mut out = Vec::new();
    for (id, watch_id, start, end, total, failed, newest, is_read, created, investigation) in rows {
        let Some(view) = crate::pipeline_inbox::watch_view(db, &watch_id)? else {
            continue;
        };
        let mut runs: Vec<DigestRun> = kept_in(
            db,
            "pipeline_digest_members",
            "digest_id=?1 AND result='failed'",
            &id,
        )?
        .into_iter()
        .map(|r| {
            let item = run_item_id(&id, r.run_id);
            Ok(DigestRun {
                url: crate::pipeline_inbox::run_url(&view.organization, &view.project, r.run_id),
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
/// database lock. Before each request the pipeline must still have an open
/// report window, and the run must fit the day's budget: at most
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
    let waiting: Result<Vec<(u64, String)>, String> = db.lock().map_err(|e| e.to_string()).and_then(|db| {
        db.execute(
            "DELETE FROM pipeline_step_requests WHERE day < date(?1, '-7 days')",
            [local_day()],
        )
        .map_err(|e| e.to_string())?;
        drop_unwanted(&db, &target.id)?;
        let mut stmt = db
            .prepare(
                "SELECT run_id, finished_at FROM pipeline_digest_runs WHERE watch_id=?1 AND step_state='pending'
                AND result='failed' ORDER BY run_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([&target.id], |r| Ok((r.get(0)?, r.get(1)?)))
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
    for (run_id, finished_at) in waiting {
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
            crate::db::atomic(&db, || {
                for table in ["pipeline_digest_runs", "pipeline_digest_members"] {
                    db.execute(
                        &format!(
                            "UPDATE {table} SET step=?3, step_state='fetched'
                            WHERE watch_id=?1 AND run_id=?2 AND step_state='pending' AND finished_at=?4"
                        ),
                        params![target.id, run_id, step, finished_at],
                    )
                    .map_err(|e| e.to_string())?;
                }
                Ok(())
            })
        });
        if let Err(error) = saved {
            eprintln!("[pipeline-digest] Could not save a failing step: {error}");
        }
    }
}

/// Whether a timeline request for `run_id` may go out now: the pipeline still
/// has an open report window, and the run was already asked for today
/// or today has room for one more distinct run. Records it when it may.
fn reserve_request(
    db: &Connection,
    watch_id: &str,
    run_id: u64,
    day: &str,
) -> Result<bool, String> {
    let daily: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ado_watchers w JOIN ado_pipelines p ON p.subject=w.subject
             WHERE p.id=?1 AND w.report_since IS NOT NULL)",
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

/// The kept runs of a pipeline a thread has yet to report, oldest first.
#[cfg(test)]
pub fn undigested(db: &Connection, watch_id: &str) -> Result<Vec<KeptRun>, String> {
    let reporters = reporters(db, watch_id)?;
    Ok(runs_where(db, "watch_id=?1", watch_id)?
        .into_iter()
        .filter(|run| {
            reporters
                .iter()
                .any(|r| r.wants(run.run_id, &run.branch, &run.finished_at))
        })
        .collect())
}

fn runs_where(db: &Connection, condition: &str, key: &str) -> Result<Vec<KeptRun>, String> {
    kept_in(db, "pipeline_digest_runs", condition, key)
}

fn kept_in(
    db: &Connection,
    table: &str,
    condition: &str,
    key: &str,
) -> Result<Vec<KeptRun>, String> {
    let mut stmt = db
        .prepare(&format!(
            "SELECT run_id,run_number,result,branch,trigger_label,finished_at,commit_sha,step,step_state
            FROM {table} WHERE {condition} ORDER BY julianday(finished_at), run_id"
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
    use crate::pipeline_inbox::{self as inbox};

    pub(crate) use crate::ado_monitor::tests::{db, run, target, watch};
    use crate::ado_monitor::tests::{set_input, thread_of};
    use crate::ado_monitor::Mode as PipelineMode;
    use std::path::Path;

    /// A report thread's schedule (its `schedule` input).
    fn set_schedule(db: &Connection, state: &str, schedule: &Schedule) -> Result<(), String> {
        set_input(db, &thread_of(db, state), "schedule", &schedule.as_str());
        Ok(())
    }

    /// [`super::run_due`] with no session folder and the notices dropped.
    pub(crate) fn run_due(db: &Connection, clock: &Clock) -> Result<Vec<Posted>, String> {
        super::run_due(db, Path::new("/nonexistent"), clock, &mut vec![])
    }

    fn apply_on(
        db: &Connection,
        target: &inbox::PipelineTarget,
        runs: &[Run],
        day: &str,
    ) -> Result<Vec<String>, String> {
        inbox::apply_runs_on(
            db,
            Path::new("/nonexistent"),
            target,
            runs,
            None,
            day,
            &mut vec![],
        )
    }

    fn check(
        db: &std::sync::Mutex<Connection>,
        http: Result<&dyn crate::pr_inbox::JsonTransport, &str>,
        targets: &[inbox::PipelineTarget],
    ) {
        inbox::check_all(db, Path::new("/nonexistent"), http, targets)
    }

    fn check_on(
        db: &std::sync::Mutex<Connection>,
        http: Result<&dyn crate::pr_inbox::JsonTransport, &str>,
        targets: &[inbox::PipelineTarget],
        day: &dyn Fn() -> String,
    ) {
        inbox::check_all_on(db, Path::new("/nonexistent"), http, targets, day)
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
        apply_on(&db, &target(&db, &daily), &runs, "2026-03-01").unwrap();
        apply_on(&db, &target(&db, &failures), &runs[..1], "2026-03-01").unwrap();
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
        apply_on(&db, &target(&db, &daily), &runs, "2026-03-01").unwrap();
        assert_eq!(undigested(&db, &daily).unwrap().len(), 3);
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
        watch(&conn, 3, "Both", PipelineMode::Failures);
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
        check(&shared, Ok(&ado), &all);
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
        check(&shared, Ok(&ado), &all);
        assert_eq!(ado.timeline_requests().len(), 21, "one retry");
        check(&shared, Ok(&ado), &all);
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

    // ── Migrating Daily failures (US-3) ──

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

    /// Serves a pipeline's completed runs newest first, a page of `$top` at a
    /// time before `maxTime`, as ADO does, and counts the requests.
    struct PagedAdo {
        finished: Vec<(u64, String)>,
        asked: std::sync::Mutex<usize>,
    }

    impl crate::pr_inbox::JsonTransport for PagedAdo {
        fn get(&self, url: reqwest::Url) -> Result<serde_json::Value, String> {
            if url.path().ends_with("/timeline") {
                return Ok(serde_json::json!({"records": []}));
            }
            if !url.path().ends_with("/builds") {
                return Ok(serde_json::json!({}));
            }
            *self.asked.lock().unwrap() += 1;
            let query: std::collections::HashMap<String, String> =
                url.query_pairs().into_owned().collect();
            let top: usize = query["$top"].parse().unwrap();
            let before = query.get("maxTime").map(|t| parse_time(t).unwrap());
            let mut runs: Vec<&(u64, String)> = self
                .finished
                .iter()
                .filter(|(_, at)| before.is_none_or(|b| parse_time(at).unwrap() < b))
                .collect();
            runs.sort_by(|a, b| b.1.cmp(&a.1));
            Ok(
                serde_json::json!({"value": runs.into_iter().take(top).map(|(id, at)| serde_json::json!({
                "id": id, "buildNumber": id.to_string(), "result": "failed", "sourceBranch": "refs/heads/main",
                "reason": "schedule", "finishTime": at
            })).collect::<Vec<_>>()}),
            )
        }
    }

    fn minutes_after(start: &str, n: u64) -> String {
        stamp(at(start) + Duration::minutes(n as i64))
    }

    /// r1-f3: after a long absence the poller pages back to the report's
    /// window; a window it couldn't reach yet isn't reported (or moved on)
    /// until a later check does; then no extra pages.
    #[test]
    fn the_poller_pages_back_to_the_window_and_reports_only_a_complete_one() {
        let conn = db();
        let zone = TestZone::fixed(-3);
        let h = watch(&conn, 1, "H", PipelineMode::FailureReport);
        set_schedule(&conn, &h, &Schedule::parse("4h").unwrap()).unwrap();
        conn.execute(
            "UPDATE ado_watchers SET report_since='2026-03-02T11:00:00.000Z' WHERE workstream_id=?1",
            [&thread_of(&conn, &h)],
        )
        .unwrap();
        let ado = PagedAdo {
            finished: (1..=700)
                .map(|n| (n, minutes_after("2026-03-02T11:00:00Z", n)))
                .collect(),
            asked: Default::default(),
        };
        let shared = std::sync::Mutex::new(conn);
        let restart = Clock {
            now: at("2026-03-03T11:00:00Z"),
            zone: &zone,
        };
        // The first check reaches 11 pages back: not the window's start.
        let all = inbox::targets(&shared.lock().unwrap()).unwrap();
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-03".to_string());
        assert_eq!(*ado.asked.lock().unwrap(), 11);
        {
            let conn = shared.lock().unwrap();
            assert!(
                run_due(&conn, &restart).unwrap().is_empty(),
                "waits for a complete window"
            );
            let since: String = conn
                .query_row(
                    "SELECT report_since FROM ado_watchers WHERE workstream_id=?1",
                    [&thread_of(&conn, &h)],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                since, "2026-03-02T11:00:00.000Z",
                "the window doesn't move on"
            );
        }
        // The next check carries on from there and reaches it.
        let all = inbox::targets(&shared.lock().unwrap()).unwrap();
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-03".to_string());
        {
            let conn = shared.lock().unwrap();
            assert_eq!(run_due(&conn, &restart).unwrap().len(), 1);
            let report = &digests(&conn).unwrap()[0];
            assert_eq!((report.failed, report.total), (700, 700));
        }
        // Covered: a later check asks one page.
        *ado.asked.lock().unwrap() = 0;
        let all = inbox::targets(&shared.lock().unwrap()).unwrap();
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-03".to_string());
        assert_eq!(*ado.asked.lock().unwrap(), 1);
    }

    /// A report thread on pipeline 1, every 4 hours, its window open since `from`.
    fn reporting_since(from: &str) -> (std::sync::Mutex<Connection>, String) {
        let conn = db();
        let h = watch(&conn, 1, "H", PipelineMode::FailureReport);
        set_schedule(&conn, &h, &Schedule::parse("4h").unwrap()).unwrap();
        conn.execute("UPDATE ado_watchers SET report_since=?1", [from])
            .unwrap();
        (std::sync::Mutex::new(conn), h)
    }

    fn poll_once(db: &std::sync::Mutex<Connection>, ado: Result<&PagedAdo, &str>) -> usize {
        let all = inbox::targets(&db.lock().unwrap()).unwrap();
        let http = ado.map(|a| a as &dyn crate::pr_inbox::JsonTransport);
        if let Ok(ado) = ado {
            *ado.asked.lock().unwrap() = 0;
        }
        check_on(db, http, &all, &|| "2026-03-03".to_string());
        ado.map_or(0, |a| *a.asked.lock().unwrap())
    }

    fn covered_back_to(db: &std::sync::Mutex<Connection>) -> DateTime<Utc> {
        let text: String = db
            .lock()
            .unwrap()
            .query_row("SELECT covered_back_to FROM ado_pipelines", [], |r| {
                r.get(0)
            })
            .unwrap();
        parse_time(&text).unwrap()
    }

    /// Checks that failed don't extend what is known: after an outage with
    /// more than a page of runs, the gap is read before the report is made.
    #[test]
    fn an_outage_with_more_than_a_page_of_runs_leaves_no_gap_in_the_report() {
        const START: &str = "2026-03-02T11:00:00Z";
        let zone = TestZone::fixed(-3);
        for runs in [130, 700] {
            let (db, _) = reporting_since(START);
            let ado = |n: u64| PagedAdo {
                finished: (1..=n).map(|n| (n, minutes_after(START, n))).collect(),
                asked: Default::default(),
            };
            assert_eq!(poll_once(&db, Ok(&ado(10))), 1);
            for _ in 0..3 {
                poll_once(&db, Err("offline"));
            }
            let back = ado(runs);
            let clock = Clock {
                now: at("2026-03-03T11:00:00Z"),
                zone: &zone,
            };
            let mut checks = 0;
            let report = loop {
                checks += 1;
                assert!(poll_once(&db, Ok(&back)) <= 1 + inbox::MAX_EXTRA_PAGES);
                let db = db.lock().unwrap();
                if !run_due(&db, &clock).unwrap().is_empty() {
                    break digests(&db).unwrap().remove(0);
                }
                assert!(checks < 3, "it ends");
            };
            assert_eq!(report.total as u64, runs);
            assert_eq!(checks, if runs > 600 { 2 } else { 1 });
        }
    }

    /// Joining what was known before ends the paging: only the gap is read.
    #[test]
    fn only_the_gap_after_an_outage_is_read_again() {
        const START: &str = "2026-03-02T11:00:00Z";
        let (db, _) = reporting_since(START);
        let ado = |n: u64| PagedAdo {
            finished: (1..=n).map(|n| (n, minutes_after(START, n))).collect(),
            asked: Default::default(),
        };
        assert_eq!(poll_once(&db, Ok(&ado(400))), 9);
        poll_once(&db, Err("offline"));
        assert_eq!(poll_once(&db, Ok(&ado(480))), 2);
        assert_eq!(covered_back_to(&db), parse_time(inbox::EPOCH).unwrap());
        assert_eq!(poll_once(&db, Ok(&ado(480))), 1);
    }

    /// The first check ever of a new thread asks once, however many runs
    /// there were before it.
    #[test]
    fn the_first_check_ever_asks_for_one_page() {
        let (db, _) = reporting_since("2026-03-03T11:00:00Z");
        let ado = PagedAdo {
            finished: (1..=700)
                .map(|n| (n, minutes_after("2026-03-02T11:00:00Z", n)))
                .collect(),
            asked: Default::default(),
        };
        assert_eq!(poll_once(&db, Ok(&ado)), 1);
        assert_eq!(poll_once(&db, Ok(&ado)), 1);
    }

    /// Two runs in one millisecond, one on each side of a page's end.
    #[test]
    fn a_page_ends_at_its_oldest_runs_exact_time() {
        const START: &str = "2026-03-02T11:00:00.0000000Z";
        let (db, h) = reporting_since(START);
        let mut finished: Vec<(u64, String)> = (3..=51)
            .map(|n| (n, minutes_after(START, n).replace(".000Z", ".0000000Z")))
            .collect();
        finished.push((2, "2026-03-02T11:02:00.2179804Z".into()));
        finished.push((1, "2026-03-02T11:02:00.2175000Z".into()));
        let ado = PagedAdo {
            finished,
            asked: Default::default(),
        };
        assert_eq!(poll_once(&db, Ok(&ado)), 2);
        assert_eq!(undigested(&db.lock().unwrap(), &h).unwrap().len(), 51);
    }

    /// A run its only thread reported, retried before its failing step was
    /// read: the report never gets the retry's step.
    #[test]
    fn a_retry_never_writes_its_step_into_a_report_already_made() {
        struct Retrying<'a>(&'a std::sync::Mutex<Connection>, Option<String>);
        impl crate::pr_inbox::JsonTransport for Retrying<'_> {
            fn get(&self, _: reqwest::Url) -> Result<serde_json::Value, String> {
                // The retry is seen while its timeline is being read.
                if let Some(id) = &self.1 {
                    let db = self.0.lock().unwrap();
                    finish(&db, id, &[run(1, "failed", "2026-03-02T13:00:00Z")]);
                }
                Ok(serde_json::json!({"records": [
                    {"type": "Task", "name": "The retry's step", "result": "failed"}
                ]}))
            }
        }
        for seen_meanwhile in [false, true] {
            let (db, y) = reporting_since("2026-03-02T08:00:00.000Z");
            let zone = TestZone::fixed(-3);
            let wanted = {
                let db = db.lock().unwrap();
                since(&db, &y, "2026-03-02T08:00:00.000Z");
                finish(&db, &y, &[run(1, "failed", "2026-03-02T09:00:00Z")]);
                let clock = Clock {
                    now: at("2026-03-02T12:00:00Z"),
                    zone: &zone,
                };
                assert_eq!(run_due(&db, &clock).unwrap().len(), 1);
                if !seen_meanwhile {
                    finish(&db, &y, &[run(1, "failed", "2026-03-02T13:00:00Z")]);
                }
                target(&db, &y)
            };
            let ado = Retrying(&db, seen_meanwhile.then(|| y.clone()));
            fetch_steps(&db, &ado, &wanted, &|| "2026-03-02".to_string());
            let db = db.lock().unwrap();
            let listed = &digests(&db).unwrap()[0].runs[0];
            assert_eq!(listed.finished_at, "2026-03-02T09:00:00Z");
            assert_eq!(listed.step, None, "seen meanwhile: {seen_meanwhile}");
        }
    }

    /// r1-f2: the catch-up cap is for missed slots only. A normal weekly
    /// window across a fall-back (169 h) keeps its first hour.
    #[test]
    fn a_weekly_window_across_a_fall_back_keeps_all_its_runs() {
        let db = db();
        let fall = TestZone {
            switch: at("2026-04-05T03:00:00Z"),
            before: -3 * 3600,
            after: -4 * 3600,
        };
        let w = watch(&db, 1, "W", PipelineMode::FailureReport);
        set_schedule(&db, &w, &Schedule::parse("weekly:mon@09:00").unwrap()).unwrap();
        since(&db, &w, "2026-03-30T12:00:00.000Z");
        finish(&db, &w, &[run(1, "failed", "2026-03-30T12:20:00Z")]);
        let slot = Clock {
            now: at("2026-04-06T13:00:00Z"),
            zone: &fall,
        };
        assert_eq!(run_due(&db, &slot).unwrap().len(), 1);
        let report = &digests(&db).unwrap()[0];
        assert_eq!(
            report.runs.iter().map(|r| r.run_id).collect::<Vec<_>>(),
            vec![1]
        );
        assert_eq!(report.window_start, "2026-03-30T12:00:00.000Z");
    }

    /// One missed slot is a missed report too: at most the larger of 7 days
    /// and the period, whatever the schedule. On time, the whole window.
    #[test]
    fn a_missed_report_reaches_back_no_further_than_its_limit() {
        let fall = || TestZone {
            switch: at("2026-04-05T03:00:00Z"),
            before: -3 * 3600,
            after: -4 * 3600,
        };
        // (schedule, zone, window start, now, first failure reported)
        let cases: Vec<(&str, TestZone, &str, &str, u64)> = vec![
            // Weekly: on time, five days late (one slot missed), two slots missed.
            (
                "weekly:mon@09:00",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-09T12:02:00Z",
                0,
            ),
            (
                "weekly:mon@09:00",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-14T12:00:00Z",
                5,
            ),
            (
                "weekly:mon@09:00",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-17T12:00:00Z",
                8,
            ),
            // Every day, and every 4 hours: on time, one slot missed, many.
            (
                "1d@09:00",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-03T12:02:00Z",
                0,
            ),
            (
                "4h",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-02T16:02:00Z",
                0,
            ),
            (
                "1d@09:00",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-04T11:00:00Z",
                0,
            ),
            (
                "1d@09:00",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-12T12:00:00Z",
                3,
            ),
            (
                "4h",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-02T19:00:00Z",
                0,
            ),
            (
                "4h",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-10T12:00:00Z",
                1,
            ),
            // Every 10 days, 5 days late: the limit is its period.
            (
                "10d@09:00",
                TestZone::fixed(-3),
                "2026-03-02T12:00:00Z",
                "2026-03-17T12:00:00Z",
                5,
            ),
            // Across a fall-back: 25 h, and 4 h whatever the wall clock says.
            (
                "1d@09:00",
                fall(),
                "2026-04-04T12:00:00Z",
                "2026-04-05T13:02:00Z",
                0,
            ),
            (
                "4h",
                fall(),
                "2026-04-05T01:00:00Z",
                "2026-04-05T05:02:00Z",
                0,
            ),
            // 169 h on time, and still 7 days when missed.
            (
                "weekly:mon@09:00",
                fall(),
                "2026-03-30T12:00:00Z",
                "2026-04-06T13:02:00Z",
                0,
            ),
            (
                "weekly:mon@09:00",
                fall(),
                "2026-03-30T12:00:00Z",
                "2026-04-11T13:00:00Z",
                6,
            ),
        ];
        for (schedule, zone, from, now, first) in cases {
            let db = db();
            let w = watch(&db, 1, "W", PipelineMode::FailureReport);
            set_schedule(&db, &w, &Schedule::parse(schedule).unwrap()).unwrap();
            since(&db, &w, &stamp(at(from)));
            // A failure 20 minutes into the window, then one a day.
            let runs: Vec<Run> = (0..16)
                .map(|day| at(from) + Duration::minutes(20) + Duration::days(day))
                .filter(|t| *t < at(now))
                .enumerate()
                .map(|(n, t)| run(n as u64, "failed", &stamp(t)))
                .collect();
            finish(&db, &w, &runs);
            let clock = Clock {
                now: at(now),
                zone: &zone,
            };
            assert_eq!(run_due(&db, &clock).unwrap().len(), 1, "{schedule} {now}");
            let report = digests(&db).unwrap().remove(0);
            assert_eq!(
                report.runs.iter().map(|r| r.run_id).min(),
                Some(first),
                "{schedule} at {now}"
            );
        }
    }

    /// A run retried after one thread reported it: that report stays as it
    /// was, and the thread yet to report sees how it is now.
    #[test]
    fn a_report_keeps_what_it_said_and_a_later_one_sees_the_retry() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let y = watch(&db, 1, "Y", PipelineMode::FailureReport);
        set_schedule(&db, &y, &Schedule::parse("4h").unwrap()).unwrap();
        let daily = crate::ado_monitor::tests::thread(
            &db,
            1,
            "Daily",
            &[("mode", "failure_report"), ("schedule", "8h")],
        );
        crate::ado_monitor::sync_at(&db, crate::ado_monitor::tests::OLD).unwrap();
        since(&db, &y, "2026-03-02T08:00:00.000Z");
        db.execute(
            "UPDATE ado_watchers SET report_since='2026-03-02T08:00:00.000Z'",
            [],
        )
        .unwrap();
        let clock = |t: &str| Clock {
            now: at(t),
            zone: &zone,
        };
        finish(
            &db,
            &y,
            &[
                run(1, "failed", "2026-03-02T09:00:00Z"),
                run(2, "failed", "2026-03-02T10:00:00Z"),
            ],
        );
        db.execute(
            "UPDATE pipeline_digest_runs SET step='Run tests', step_state='fetched'",
            [],
        )
        .unwrap();
        assert_eq!(
            run_due(&db, &clock("2026-03-02T12:00:00Z")).unwrap().len(),
            1
        );
        let first = digests(&db).unwrap().remove(0);
        // Both retried: one passes, the other fails again, elsewhere.
        finish(
            &db,
            &y,
            &[
                run(1, "succeeded", "2026-03-02T13:00:00Z"),
                run(2, "failed", "2026-03-02T14:00:00Z"),
            ],
        );
        assert_eq!(
            run_due(&db, &clock("2026-03-02T16:00:00Z")).unwrap().len(),
            1
        );
        let all = digests(&db).unwrap();
        assert_eq!(all.iter().find(|d| d.id == first.id), Some(&first));
        let second = all.iter().find(|d| d.id != first.id).unwrap();
        assert_eq!((second.failed, second.total), (1, 2));
        assert_eq!(second.runs[0].finished_at, "2026-03-02T14:00:00Z");
        assert_eq!(second.runs[0].step, None, "the retry's own step");
        assert_eq!(crate::ado_monitor::tests::runs_of(&db, &daily).len(), 1);
    }

    /// A step fetched after its report was made is filled in once there.
    #[test]
    fn a_step_still_being_fetched_reaches_the_report_that_waits_for_it() {
        let conn = db();
        let y = watch(&conn, 1, "Y", PipelineMode::FailureReport);
        since(&conn, &y, "2026-03-02T08:00:00.000Z");
        finish(&conn, &y, &[run(1, "failed", "2026-03-02T09:00:00Z")]);
        set_schedule(&conn, &y, &Schedule::parse("4h").unwrap()).unwrap();
        let zone = TestZone::fixed(-3);
        let clock = Clock {
            now: at("2026-03-02T12:00:00Z"),
            zone: &zone,
        };
        assert_eq!(run_due(&conn, &clock).unwrap().len(), 1);
        assert_eq!(digests(&conn).unwrap()[0].runs[0].step_state, "pending");
        let ado = FakeAdo {
            runs: Default::default(),
            steps: [(1, "Run tests")].into(),
            fail_once: Default::default(),
            asked: Default::default(),
        };
        let wanted = target(&conn, &y);
        let shared = std::sync::Mutex::new(conn);
        fetch_steps(&shared, &ado, &wanted, &|| "2026-03-02".to_string());
        let conn = shared.lock().unwrap();
        let found = &digests(&conn).unwrap()[0].runs[0];
        assert_eq!(
            (found.step.as_deref(), found.step_state.as_str()),
            (Some("Run tests"), "fetched")
        );
    }

    /// One thread's report failing never holds back the others', nor the runs
    /// they started.
    #[test]
    fn a_report_that_cannot_be_read_stops_only_its_own_thread() {
        let db = db();
        let zone = TestZone::fixed(-3);
        let mut states = vec![];
        for n in 1..=2 {
            let y = watch(&db, n, &format!("Y{n}"), PipelineMode::FailureReport);
            set_schedule(&db, &y, &Schedule::parse("4h").unwrap()).unwrap();
            since(&db, &y, "2026-03-02T08:00:00.000Z");
            finish(&db, &y, &[run(n, "failed", "2026-03-02T09:00:00Z")]);
            states.push(y);
        }
        // A blob where a time belongs can't be read as text.
        db.execute(
            "UPDATE ado_watchers SET report_since=x'ff' WHERE workstream_id=?1",
            [thread_of(&db, &states[1])],
        )
        .unwrap();
        let clock = Clock {
            now: at("2026-03-02T12:00:00Z"),
            zone: &zone,
        };
        let posted = run_due(&db, &clock).unwrap();
        assert_eq!(posted.len(), 1);
        assert_eq!(posted[0].started.len(), 1);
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
            "UPDATE ado_pipelines SET notify_after='2020-01-01T00:00:00.000Z',
            covered_back_to='1970-01-01T00:00:00.000Z', covered_at='9999-12-31T00:00:00.000Z' WHERE id=?1",
            [id],
        )
        .unwrap();
        db.execute(
            "UPDATE ado_watchers SET report_since=?2 WHERE workstream_id=?1",
            params![thread_of(db, id), text],
        )
        .unwrap();
    }

    pub(crate) fn finish(db: &Connection, id: &str, runs: &[Run]) {
        apply_on(db, &target(db, id), runs, "2026-03-02").unwrap();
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
        apply_on(
            &db,
            &target(&db, &failures),
            &[run(1, "failed", "2026-03-01T11:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        apply_on(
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
        apply_on(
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
        apply_on(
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
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-01".to_string());
        assert_eq!(ado.timeline_requests().len(), 20);
        ado.runs.insert(1, wire_runs_on(21..=40, "2026-03-02"));
        ado.asked.lock().unwrap().clear();
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-02".to_string());
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-02".to_string());
        let day2: std::collections::HashSet<u64> = ado.timeline_requests().into_iter().collect();
        assert_eq!(day2.len(), 20, "{day2:?}");
        ado.asked.lock().unwrap().clear();
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-03".to_string());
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
                "INSERT INTO pipeline_step_requests (watch_id, run_id, day) SELECT id, ?1, '2026-03-01' FROM ado_pipelines",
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
        check_on(&shared, Ok(&ado), &all, &day);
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
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-01".to_string());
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
            set_input(&conn, &thread_of(&conn, &id), "mode", "failures");
            crate::ado_monitor::sync(&conn).unwrap();
        }
        // The old target (revision) and a fresh one both ask nothing more.
        check_on(&shared, Ok(&ado), &all, &|| "2026-03-02".to_string());
        let fresh = inbox::targets(&shared.lock().unwrap()).unwrap();
        check_on(&shared, Ok(&ado), &fresh, &|| "2026-03-02".to_string());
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
        apply_on(
            &db,
            &target(&db, &failures),
            std::slice::from_ref(&late),
            "2026-03-03",
        )
        .unwrap();
        apply_on(&db, &target(&db, &daily), &[late], "2026-03-03").unwrap();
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
        db.execute_batch(
            "UPDATE pipeline_digests SET is_read=1; UPDATE pipeline_runs SET status='done';",
        )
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

    #[test]
    fn a_retried_run_takes_its_new_result_until_a_digest_covers_it() {
        let db = db();
        let daily = watch(&db, 1, "CI-Main", PipelineMode::FailureReport);
        let t = target(&db, &daily);
        apply_on(
            &db,
            &t,
            &[run(7, "succeeded", "2026-03-01T08:00:00Z")],
            "2026-03-01",
        )
        .unwrap();
        apply_on(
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
        apply_on(&db, &t, &runs, "2026-03-01").unwrap();
        let states: Vec<String> = undigested(&db, &daily)
            .unwrap()
            .into_iter()
            .map(|r| r.step_state)
            .collect();
        assert_eq!(states.iter().filter(|s| *s == "pending").count(), 20);
        assert_eq!(states.iter().filter(|s| *s == "not_fetched").count(), 5);
        // A new local day has slots again.
        apply_on(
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
