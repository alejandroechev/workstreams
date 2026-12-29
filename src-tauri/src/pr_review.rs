//! Reviewing a pull request in Pairing (ADR 069): which PR a link names, its
//! commits and exact file versions from git, its own worktree, its text, its
//! history, and posting the comments the user approved.
//!
//! The diff is the PR's own: from the merge base to the PR's commit, so line
//! numbers are the ones Azure DevOps and GitHub show.

use crate::pr_inbox::{AdoRepo, AdoTransport};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::process::Stdio;

/// A file with more bytes than this shows no text.
const MAX_FILE_BYTES: u64 = 1024 * 1024;
const HISTORY_MAX_CHARS: usize = 30_000;
/// GitHub refused a line its diff doesn't show; the same word as `LINE_REFUSED` in TypeScript.
pub const LINE_REFUSED: &str = "LINE_REFUSED";

/// The background review's two models, for a start that names none (the CLI);
/// the same as `DEFAULT_REVIEWERS` in TypeScript.
pub const GPT_REVIEWER: &str = "gpt-6.3-astra";
pub const CLAUDE_REVIEWER: &str = "claude-opus-5.6";

/// Where a repository's PRs are.
#[derive(Clone, Debug)]
pub enum Host {
    Ado(AdoRepo),
    GitHub { owner: String, repo: String },
}

fn github_parts(remote: &str) -> Option<(String, String)> {
    let remote = remote.trim();
    let path = remote
        .strip_prefix("git@github.com:")
        .or_else(|| remote.strip_prefix("ssh://git@github.com/"))
        .map(str::to_string)
        .or_else(|| {
            let url = reqwest::Url::parse(remote).ok()?;
            (url.scheme() == "https" && url.host_str() == Some("github.com"))
                .then(|| url.path().trim_start_matches('/').to_string())
        })?;
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    let (owner, repo) = path.split_once('/')?;
    let ok = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    (ok(owner) && ok(repo)).then(|| (owner.to_string(), repo.to_string()))
}

impl Host {
    pub fn of_remote(remote: &str) -> Result<Self, String> {
        if let Some((owner, repo)) = github_parts(remote) {
            return Ok(Self::GitHub { owner, repo });
        }
        AdoRepo::parse(remote)
            .map(Self::Ado)
            .map_err(|_| "Only Azure DevOps and GitHub repositories have PRs to review.".into())
    }

    fn of_repo(dir: &str) -> Result<Self, String> {
        let remote = git(dir, &["remote", "get-url", "origin"])
            .map_err(|_| "This repository has no origin remote.")?;
        Self::of_remote(&remote)
    }

    pub fn provider(&self) -> &'static str {
        match self {
            Self::Ado(_) => "ado",
            Self::GitHub { .. } => "github",
        }
    }

    fn name(&self) -> String {
        match self {
            Self::Ado(repo) => repo.parts().2.to_string(),
            Self::GitHub { repo, .. } => repo.clone(),
        }
    }

    fn same(&self, other: &Self) -> bool {
        let key = |h: &Self| match h {
            Self::Ado(r) => {
                let (org, project, repo) = r.parts();
                format!("ado/{org}/{project}/{repo}").to_lowercase()
            }
            Self::GitHub { owner, repo } => format!("github/{owner}/{repo}").to_lowercase(),
        };
        key(self) == key(other)
    }
}

/// The repository and number a PR's web address names.
pub fn parse_pr_url(link: &str) -> Result<(Host, u64), String> {
    let bad = || {
        "Paste the link of an Azure DevOps or GitHub pull request, as in the browser.".to_string()
    };
    let mut url = reqwest::Url::parse(link.trim()).map_err(|_| bad())?;
    url.set_query(None);
    url.set_fragment(None);
    let text = url.to_string();
    let lower = text.to_lowercase();
    let (marker, at) = ["/pullrequest/", "/pull/"]
        .iter()
        .find_map(|m| lower.rfind(m).map(|at| (*m, at)))
        .ok_or_else(bad)?;
    let id = text[at + marker.len()..]
        .split('/')
        .next()
        .and_then(|n| n.parse::<u64>().ok())
        .filter(|n| *n > 0)
        .ok_or_else(bad)?;
    let host = Host::of_remote(&text[..at]).map_err(|_| bad())?;
    let fits = matches!(host, Host::GitHub { .. }) == (marker == "/pull/");
    if fits {
        Ok((host, id))
    } else {
        Err(bad())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lookup {
    pub project_id: String,
    pub repo_name: String,
    pub provider: String,
    pub pr_id: u64,
}

/// The user's repository a PR link belongs to. An unknown one is `NOT_IMPORTED: <name>`.
pub fn lookup(repos: &[(String, String, String)], link: &str) -> Result<Lookup, String> {
    let (host, pr_id) = parse_pr_url(link)?;
    for (id, name, remote) in repos {
        if Host::of_remote(remote).is_ok_and(|h| h.same(&host)) {
            return Ok(Lookup {
                project_id: id.clone(),
                repo_name: name.clone(),
                provider: host.provider().into(),
                pr_id,
            });
        }
    }
    Err(format!("NOT_IMPORTED: {}", host.name()))
}

/// One of the user's repositories, with the remote the app stored for it.
#[derive(Debug, Clone)]
pub struct Repository {
    id: String,
    name: String,
    directory: String,
    remote: Option<String>,
}

pub fn repositories(db: &Connection) -> Result<Vec<Repository>, String> {
    let mut stmt = db
        .prepare("SELECT id, name, directory, git_remote FROM projects WHERE archived = 0")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(Repository {
                id: r.get(0)?,
                name: r.get(1)?,
                directory: r.get(2)?,
                remote: r.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedOption {
    pub project_id: String,
    pub repo_name: String,
    pub pr_id: u64,
    pub title: String,
    pub author: String,
    pub url: String,
}

/// The open PRs the Inbox watches: those waiting for my review first, then mine, newest first.
pub fn watched(db: &Connection) -> Result<Vec<WatchedOption>, String> {
    let mut stmt = db
        .prepare(
            "SELECT s.project_id, p.name, s.pr_id, s.title, s.author, s.url
             FROM pr_inbox_seen s
             JOIN projects p ON p.id = s.project_id AND p.archived = 0
             JOIN pr_inbox_state c ON c.project_id = p.id
             WHERE s.identity = c.current_identity AND s.source = c.current_source
               AND s.pr_status = 'active'
             ORDER BY s.role = 'reviewer' DESC, s.pr_id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(WatchedOption {
                project_id: r.get(0)?,
                repo_name: r.get(1)?,
                pr_id: r.get(2)?,
                title: r.get(3)?,
                author: r.get(4)?,
                url: r.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

// ---------- the hosts' APIs ----------

/// One JSON request to a PR host; tests use a fake.
pub trait Api {
    /// `at`: a full address (Azure DevOps) or an API path (GitHub).
    fn call(&self, method: &str, at: &str, body: Option<&Value>) -> Result<Value, String>;
}

struct AdoApi(AdoTransport);

impl Api for AdoApi {
    fn call(&self, method: &str, at: &str, body: Option<&Value>) -> Result<Value, String> {
        let url = reqwest::Url::parse(at).map_err(|_| "Bad Azure DevOps address")?;
        let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
        self.0
            .send_json(method, url, body.map(|b| (b, "application/json")))
    }
}

/// GitHub through the user's `gh` login.
struct GhApi;

impl Api for GhApi {
    fn call(&self, method: &str, at: &str, body: Option<&Value>) -> Result<Value, String> {
        let mut command = crate::hidden_command("gh");
        command
            .args(["api", "--method", method, at])
            .env("GH_PROMPT_DISABLED", "1");
        if body.is_some() {
            command.args(["--input", "-"]);
        }
        let out = with_input(
            command,
            body.map(|b| b.to_string().into_bytes()).unwrap_or_default(),
        )
        .map_err(|_| "Could not run gh. Install the GitHub CLI and run gh auth login.")?;
        if !out.status.success() {
            let error = String::from_utf8_lossy(&out.stderr);
            // Never the body: only which status it was.
            let status = error
                .split("HTTP ")
                .nth(1)
                .and_then(|s| s.get(..3))
                .unwrap_or("error");
            return Err(match status {
                "401" | "403" => "GitHub access denied. Run gh auth login for the account with access to this repo.".into(),
                "422" => format!("{LINE_REFUSED}: GitHub returned HTTP 422."),
                "error" => "GitHub couldn't be reached. Check your network and gh auth status.".into(),
                code => format!("GitHub returned HTTP {code}. Check repository access and retry."),
            });
        }
        serde_json::from_slice(&out.stdout)
            .map_err(|_| "GitHub returned an invalid response".into())
    }
}

fn api_for(host: &Host) -> Result<Box<dyn Api>, String> {
    Ok(match host {
        Host::Ado(_) => Box::new(AdoApi(AdoTransport::connect()?)),
        Host::GitHub { .. } => Box::new(GhApi),
    })
}

fn ado_url(repo: &AdoRepo, rest: &[&str], query: &[(&str, &str)]) -> String {
    let (_, project, name) = repo.parts();
    let mut segments = vec![project, "_apis", "git", "repositories", name];
    segments.extend(rest);
    let mut url = repo.url(&segments);
    url.query_pairs_mut()
        .append_pair("api-version", "7.1")
        .extend_pairs(query);
    url.to_string()
}

fn text(v: &Value, pointer: &str) -> String {
    v.pointer(pointer)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// What starting a review needs to know of a PR.
#[derive(Debug, Clone, PartialEq)]
struct Info {
    title: String,
    description: String,
    author: String,
    url: String,
    /// The PR's newest commit, as the host says.
    head: String,
    source_ref: String,
    target_ref: String,
}

fn info(host: &Host, api: &dyn Api, id: u64) -> Result<Info, String> {
    let n = id.to_string();
    match host {
        Host::Ado(repo) => {
            let pr = api.call("GET", &ado_url(repo, &["pullrequests", &n], &[]), None)?;
            Ok(Info {
                title: text(&pr, "/title"),
                description: text(&pr, "/description"),
                author: text(&pr, "/createdBy/displayName"),
                url: repo.web_url(id),
                head: text(&pr, "/lastMergeSourceCommit/commitId"),
                source_ref: text(&pr, "/sourceRefName"),
                target_ref: text(&pr, "/targetRefName"),
            })
        }
        Host::GitHub { owner, repo } => {
            let pr = api.call("GET", &format!("repos/{owner}/{repo}/pulls/{n}"), None)?;
            Ok(Info {
                title: text(&pr, "/title"),
                description: text(&pr, "/body"),
                author: text(&pr, "/user/login"),
                url: format!("https://github.com/{owner}/{repo}/pull/{n}"),
                head: text(&pr, "/head/sha"),
                source_ref: format!("refs/pull/{n}/head"),
                target_ref: format!("refs/heads/{}", text(&pr, "/base/ref")),
            })
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PrComment {
    pub author: String,
    pub path: Option<String>,
    pub line: Option<u64>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PrText {
    pub title: String,
    pub description: String,
    pub comments: Vec<PrComment>,
}

/// The PR's description and what people said on it.
fn pr_text(host: &Host, api: &dyn Api, id: u64) -> Result<PrText, String> {
    let about = info(host, api, id)?;
    let n = id.to_string();
    let mut comments = Vec::new();
    match host {
        Host::Ado(repo) => {
            let page = api.call(
                "GET",
                &ado_url(repo, &["pullRequests", &n, "threads"], &[]),
                None,
            )?;
            for thread in page["value"].as_array().into_iter().flatten() {
                let path = thread
                    .pointer("/threadContext/filePath")
                    .and_then(Value::as_str)
                    .map(|p| p.trim_start_matches('/').to_string());
                let line = [
                    "/threadContext/rightFileStart/line",
                    "/threadContext/leftFileStart/line",
                ]
                .iter()
                .find_map(|p| thread.pointer(p).and_then(Value::as_u64));
                for c in thread["comments"].as_array().into_iter().flatten() {
                    if c["commentType"] == "system" || c["isDeleted"] == true {
                        continue;
                    }
                    comments.push(PrComment {
                        author: text(c, "/author/displayName"),
                        path: path.clone(),
                        line,
                        text: text(c, "/content"),
                    });
                }
            }
        }
        Host::GitHub { owner, repo } => {
            for kind in ["issues", "pulls"] {
                let page = api.call(
                    "GET",
                    &format!("repos/{owner}/{repo}/{kind}/{n}/comments?per_page=100"),
                    None,
                )?;
                for c in page.as_array().into_iter().flatten() {
                    comments.push(PrComment {
                        author: text(c, "/user/login"),
                        path: c["path"].as_str().map(str::to_string),
                        line: c["line"].as_u64().or(c["original_line"].as_u64()),
                        text: text(c, "/body"),
                    });
                }
            }
        }
    }
    Ok(PrText {
        title: about.title,
        description: about.description,
        comments,
    })
}

// ---------- git ----------

fn with_input(
    mut command: std::process::Command,
    input: Vec<u8>,
) -> std::io::Result<std::process::Output> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    // Written apart: a child that answers while it reads would otherwise block both.
    let mut stdin = child.stdin.take();
    let writer = std::thread::spawn(move || {
        if let Some(pipe) = stdin.as_mut() {
            let _ = pipe.write_all(&input);
        }
    });
    let out = child.wait_with_output();
    let _ = writer.join();
    out
}

fn git_raw(dir: &str, args: &[&str], input: Vec<u8>) -> Result<Vec<u8>, String> {
    let mut command = crate::git_command();
    command
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0");
    let out = with_input(command, input).map_err(|e| format!("git {} failed: {e}", args[0]))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(format!(
            "git {} failed: {}",
            args[0],
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

fn git(dir: &str, args: &[&str]) -> Result<String, String> {
    git_raw(dir, args, Vec::new()).map(|o| String::from_utf8_lossy(&o).trim().to_string())
}

/// The commits a review is of.
#[derive(Debug, Clone, PartialEq)]
struct Commits {
    base: String,
    head: String,
}

/// Fetches a PR and says its commits. Azure DevOps' merge commit has both
/// sides in one fetch; when there is none (conflicts) or it is out of date,
/// and on GitHub, the PR's side and its target are fetched by name. The
/// fetched refs are ours alone and gone again before this returns.
fn fetch(dir: &str, host: &Host, id: u64, about: &Info) -> Result<Commits, String> {
    let mine = format!("refs/workstreams/review/{}", uuid::Uuid::new_v4());
    let (a, b) = (format!("{mine}/a"), format!("{mine}/b"));
    let result = (|| {
        if matches!(host, Host::Ado(_)) {
            let spec = format!("+refs/pull/{id}/merge:{a}");
            if git(dir, &["fetch", "--quiet", "--no-tags", "origin", &spec]).is_ok() {
                let head = git(dir, &["rev-parse", &format!("{a}^2")]);
                if let Ok(head) = head {
                    if about.head.is_empty() || about.head == head {
                        let base = git(dir, &["merge-base", &format!("{a}^1"), &head])?;
                        return Ok(Commits { base, head });
                    }
                }
            }
        }
        if about.source_ref.is_empty() || about.target_ref == "refs/heads/" {
            return Err("The PR couldn't be read. Is it still there?".to_string());
        }
        let source = format!("+{}:{a}", about.source_ref);
        let target = format!("+{}:{b}", about.target_ref);
        git(
            dir,
            &["fetch", "--quiet", "--no-tags", "origin", &source, &target],
        )
        .map_err(|e| format!("The PR couldn't be fetched. {e}"))?;
        let head = git(dir, &["rev-parse", &a])?;
        let base = git(dir, &["merge-base", &b, &head])?;
        Ok(Commits { base, head })
    })();
    // The worktree's HEAD keeps the PR's commit from here on; the caller makes it at once.
    for name in [&a, &b] {
        let _ = git(dir, &["update-ref", "-d", name]);
    }
    result
}

fn add_worktree(repo_dir: &str, id: u64, head: &str) -> Result<String, String> {
    for attempt in 1..=50 {
        let name = if attempt == 1 {
            format!("review-pr-{id}")
        } else {
            format!("review-pr-{id}-{attempt}")
        };
        let place = crate::derive_worktree_path(repo_dir.to_string(), name)?;
        if place.exists {
            continue;
        }
        git(
            repo_dir,
            &["worktree", "add", "--quiet", "--detach", &place.path, head],
        )?;
        return Ok(place.path);
    }
    Err(format!("Couldn't find a free folder for PR {id}."))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: &'static str,
    pub before: Option<String>,
    pub after: Option<String>,
    pub binary: bool,
    pub too_big: bool,
    pub generated: bool,
}

struct RawChange {
    old: String,
    new: String,
    status: char,
    path: String,
    old_path: Option<String>,
    /// A submodule: its "content" is a commit.
    link: bool,
}

fn parse_raw(out: &[u8]) -> Vec<RawChange> {
    let mut parts = out
        .split(|b| *b == 0)
        .map(|p| String::from_utf8_lossy(p).into_owned());
    let mut changes = Vec::new();
    while let Some(head) = parts.next() {
        let fields: Vec<&str> = head.trim_start_matches(':').split(' ').collect();
        if fields.len() < 5 {
            continue;
        }
        let status = fields[4].chars().next().unwrap_or('M');
        let Some(first) = parts.next() else { break };
        let second = matches!(status, 'R' | 'C').then(|| parts.next()).flatten();
        changes.push(RawChange {
            old: fields[2].into(),
            new: fields[3].into(),
            status,
            link: fields[0] == "160000" || fields[1] == "160000",
            old_path: second
                .is_some()
                .then(|| first.clone())
                .filter(|_| status == 'R'),
            path: second.unwrap_or(first),
        });
    }
    changes
}

/// A blob as text, or why there is none.
enum Blob {
    Text(String),
    Binary,
    TooBig,
}

fn read_blobs(
    dir: &str,
    ids: &[String],
) -> Result<std::collections::HashMap<String, Blob>, String> {
    let mut found = std::collections::HashMap::new();
    if ids.is_empty() {
        return Ok(found);
    }
    let sizes = git_raw(
        dir,
        &["cat-file", "--batch-check"],
        (ids.join("\n") + "\n").into_bytes(),
    )?;
    let mut wanted = Vec::new();
    for line in String::from_utf8_lossy(&sizes).lines() {
        let mut fields = line.split(' ');
        let (Some(id), Some(_), Some(size)) = (fields.next(), fields.next(), fields.next()) else {
            continue;
        };
        if size.parse::<u64>().is_ok_and(|n| n <= MAX_FILE_BYTES) {
            wanted.push(id.to_string());
        } else {
            found.insert(id.to_string(), Blob::TooBig);
        }
    }
    let out = git_raw(
        dir,
        &["cat-file", "--batch"],
        (wanted.join("\n") + "\n").into_bytes(),
    )?;
    let mut at = 0;
    for id in wanted {
        let end = at
            + out[at..]
                .iter()
                .position(|b| *b == b'\n')
                .ok_or("git cat-file ended early")?;
        let size: usize = String::from_utf8_lossy(&out[at..end])
            .rsplit(' ')
            .next()
            .and_then(|n| n.parse().ok())
            .ok_or("git cat-file gave no size")?;
        let bytes = out
            .get(end + 1..end + 1 + size)
            .ok_or("git cat-file ended early")?;
        let blob = match std::str::from_utf8(bytes) {
            Ok(text) if !bytes.iter().take(8000).any(|b| *b == 0) => Blob::Text(text.to_string()),
            _ => Blob::Binary,
        };
        found.insert(id, blob);
        at = end + 1 + size + 1;
    }
    Ok(found)
}

/// Every file the PR changes, with both versions exactly as git has them.
pub fn changes(dir: &str, base: &str, head: &str) -> Result<Vec<ReviewFile>, String> {
    let raw = git_raw(
        dir,
        &[
            "diff",
            "--raw",
            "-z",
            "-M",
            "--no-abbrev",
            "--no-ext-diff",
            base,
            head,
            "--",
        ],
        Vec::new(),
    )?;
    let raw = parse_raw(&raw);
    let blobs: std::collections::BTreeSet<String> = raw
        .iter()
        .filter(|c| !c.link)
        .flat_map(|c| [c.old.clone(), c.new.clone()])
        .filter(|id| id.chars().any(|c| c != '0'))
        .collect();
    let texts = read_blobs(dir, &blobs.into_iter().collect::<Vec<_>>())?;
    let marked = generated_paths(dir, raw.iter().map(|c| c.path.as_str()));
    Ok(raw
        .into_iter()
        .map(|c| {
            let blob = |id: &str| texts.get(id);
            let as_text = |id: &str| match blob(id) {
                Some(Blob::Text(t)) => Some(t.clone()),
                _ => None,
            };
            let either =
                |f: fn(&Blob) -> bool| [&c.old, &c.new].iter().any(|id| blob(id).is_some_and(f));
            ReviewFile {
                status: match c.status {
                    'A' | 'C' => "added",
                    'D' => "deleted",
                    'R' => "renamed",
                    _ => "modified",
                },
                before: if matches!(c.status, 'A' | 'C') {
                    None
                } else {
                    as_text(&c.old)
                },
                after: as_text(&c.new),
                binary: c.link || either(|b| matches!(b, Blob::Binary)),
                too_big: either(|b| matches!(b, Blob::TooBig)),
                generated: marked.contains(&c.path),
                old_path: c.old_path,
                path: c.path,
            }
        })
        .collect())
}

/// Paths `.gitattributes` marks `linguist-generated`.
fn generated_paths<'a>(
    dir: &str,
    paths: impl Iterator<Item = &'a str>,
) -> std::collections::HashSet<String> {
    let input = paths.flat_map(|p| p.bytes().chain([0])).collect();
    let out = git_raw(
        dir,
        &["check-attr", "-z", "--stdin", "linguist-generated"],
        input,
    )
    .unwrap_or_default();
    let fields: Vec<_> = out
        .split(|b| *b == 0)
        .map(|f| String::from_utf8_lossy(f).into_owned())
        .collect();
    fields
        .as_chunks::<3>()
        .0
        .iter()
        .filter(|f| f[2] == "set" || f[2] == "true")
        .map(|f| f[0].clone())
        .collect()
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryRequest {
    pub action: String,
    pub path: Option<String>,
    pub rev: Option<String>,
    pub count: Option<u32>,
    pub start_line: Option<u32>,
    pub end_line: Option<u32>,
}

/// Git's own arguments for a read of the history: built here, so no option an
/// agent writes ever reaches git.
fn history_args(req: &HistoryRequest) -> Result<Vec<String>, String> {
    let path = req.path.as_deref().map(str::trim).filter(|p| !p.is_empty());
    let mut args: Vec<String> = match req.action.as_str() {
        "log" => vec![
            "log".into(),
            format!("--max-count={}", req.count.unwrap_or(20).clamp(1, 200)),
            "--date=short".into(),
            "--format=%h %ad %an: %s".into(),
        ],
        "show" => {
            let rev = req.rev.as_deref().unwrap_or_default().trim();
            let ok = !rev.is_empty()
                && !rev.starts_with('-')
                && rev
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_./~^@".contains(c));
            if !ok {
                return Err("rev must be one commit, such as a hash or HEAD~2.".into());
            }
            vec![
                "show".into(),
                "--no-ext-diff".into(),
                "--no-textconv".into(),
                rev.into(),
            ]
        }
        "blame" => {
            if path.is_none() {
                return Err("blame needs a path.".into());
            }
            let mut args = vec!["blame".into(), "--date=short".into()];
            if let Some(start) = req.start_line {
                args.push(format!("-L{},{}", start, req.end_line.unwrap_or(start)));
            }
            args
        }
        _ => return Err("action must be log, show or blame.".into()),
    };
    args.push("--".into());
    args.extend(path.map(str::to_string));
    Ok(args)
}

fn history(dir: &str, req: &HistoryRequest) -> Result<String, String> {
    let args = history_args(req)?;
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = git(dir, &args)?;
    Ok(match out.char_indices().nth(HISTORY_MAX_CHARS) {
        Some((cut, _)) => format!("{}\n(cut short)", &out[..cut]),
        None => out,
    })
}

// ---------- comments ----------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostComment {
    pub path: String,
    /// `new` or `old`: which version of the file the lines are in.
    pub side: String,
    pub start_line: u64,
    pub end_line: u64,
    /// `line`, `file` or `pr`.
    pub placement: String,
    pub text: String,
}

/// The iteration and tracking id of a file, so a comment made on `head` stays
/// on its code after newer pushes. Without one, Azure DevOps takes the lines
/// as the newest version's.
fn ado_iteration(repo: &AdoRepo, api: &dyn Api, id: &str, head: &str, path: &str) -> Option<Value> {
    let page = api
        .call(
            "GET",
            &ado_url(repo, &["pullRequests", id, "iterations"], &[]),
            None,
        )
        .ok()?;
    let n = page["value"].as_array()?.iter().rev().find(|i| {
        i.pointer("/sourceRefCommit/commitId")
            .and_then(Value::as_str)
            == Some(head)
    })?["id"]
        .as_u64()?;
    let changes = api
        .call(
            "GET",
            &ado_url(
                repo,
                &["pullRequests", id, "iterations", &n.to_string(), "changes"],
                &[("$top", "2000")],
            ),
            None,
        )
        .ok()?;
    let entry = changes["changeEntries"]
        .as_array()?
        .iter()
        .find(|e| e.pointer("/item/path").and_then(Value::as_str) == Some(path))?;
    Some(json!({
        "changeTrackingId": entry["changeTrackingId"],
        "iterationContext": {"firstComparingIteration": n, "secondComparingIteration": n},
    }))
}

/// Posts one comment with exactly `c.text`; its web address when the host says it.
fn post(
    host: &Host,
    api: &dyn Api,
    id: u64,
    head: &str,
    c: &PostComment,
    end_length: u64,
) -> Result<Option<String>, String> {
    if c.text.trim().is_empty() {
        return Err("The comment is empty.".into());
    }
    let n = id.to_string();
    match host {
        Host::Ado(repo) => {
            let mut body = json!({
                "comments": [{"parentCommentId": 0, "content": c.text, "commentType": 1}],
                "status": 1,
            });
            if c.placement == "line" {
                let path = format!("/{}", c.path);
                let side = if c.side == "old" { "left" } else { "right" };
                body["threadContext"] = json!({
                    "filePath": path,
                    format!("{side}FileStart"): {"line": c.start_line, "offset": 1},
                    format!("{side}FileEnd"): {"line": c.end_line, "offset": end_length + 1},
                });
                if let Some(at) = ado_iteration(repo, api, &n, head, &path) {
                    body["pullRequestThreadContext"] = at;
                }
            }
            let made = api.call(
                "POST",
                &ado_url(repo, &["pullRequests", &n, "threads"], &[]),
                Some(&body),
            )?;
            Ok(made["id"]
                .as_u64()
                .map(|thread| format!("{}?discussionId={thread}", repo.web_url(id))))
        }
        Host::GitHub { owner, repo } => {
            let (at, body) = if c.placement == "pr" {
                (
                    format!("repos/{owner}/{repo}/issues/{n}/comments"),
                    json!({"body": c.text}),
                )
            } else {
                let mut body = json!({"body": c.text, "commit_id": head, "path": c.path});
                if c.placement == "file" {
                    body["subject_type"] = json!("file");
                } else {
                    let side = if c.side == "old" { "LEFT" } else { "RIGHT" };
                    body["side"] = json!(side);
                    body["line"] = json!(c.end_line);
                    if c.start_line < c.end_line {
                        body["start_line"] = json!(c.start_line);
                        body["start_side"] = json!(side);
                    }
                }
                (format!("repos/{owner}/{repo}/pulls/{n}/comments"), body)
            };
            let made = api.call("POST", &at, Some(&body))?;
            Ok(made["html_url"].as_str().map(str::to_string))
        }
    }
}

/// The length of a line of `rev`'s file, in UTF-16 units as editors count.
fn line_length(dir: &str, rev: &str, path: &str, line: u64) -> u64 {
    git_raw(dir, &["show", &format!("{rev}:{path}")], Vec::new())
        .ok()
        .and_then(|bytes| {
            String::from_utf8_lossy(&bytes)
                .lines()
                .nth(line.saturating_sub(1) as usize)
                .map(|l| l.encode_utf16().count() as u64)
        })
        .unwrap_or(0)
}

// ---------- starting ----------

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReviewStart {
    /// The PR's web address.
    pub url: String,
    /// Run the background review.
    pub background: bool,
    pub models: Value,
}

/// The PR's worktree and the tile's `pair.review`.
pub struct Prepared {
    pub project_id: String,
    pub repo_directory: String,
    pub directory: String,
    pub name: String,
    pub goal: String,
    pub config: Value,
}

fn prepare(
    repo: (String, String),
    host: &Host,
    api: &dyn Api,
    id: u64,
    start: &ReviewStart,
) -> Result<Prepared, String> {
    let (project_id, repo_directory) = repo;
    let about = info(host, api, id)?;
    let commits = fetch(&repo_directory, host, id, &about)?;
    let directory = add_worktree(&repo_directory, id, &commits.head)?;
    let title = if about.title.trim().is_empty() {
        format!("PR {id}")
    } else {
        about.title.trim().to_string()
    };
    Ok(Prepared {
        project_id,
        repo_directory,
        directory,
        name: format!("Review: {title}").chars().take(80).collect(),
        goal: format!("Review PR {id}: {title}"),
        config: json!({
            "target": {
                "provider": host.provider(), "prId": id, "url": about.url, "title": title,
                "author": about.author, "base": commits.base, "head": commits.head,
            },
            "background": start.background,
            "models": if start.models.is_object() { start.models.clone() } else {
                json!({"gpt": GPT_REVIEWER, "claude": CLAUDE_REVIEWER})
            },
        }),
    })
}

/// Removes a worktree [`prepare`] just made, when its workstream couldn't be saved.
pub fn discard(prepared: &Prepared) {
    if Path::new(&prepared.directory).exists() {
        let _ = git(
            &prepared.repo_directory,
            &["worktree", "remove", "--force", &prepared.directory],
        );
    }
}

/// Fetches the PR a start names into a worktree of its own. Takes seconds, so
/// it is given the repositories rather than the database.
pub fn prepare_start(repos: Vec<Repository>, start: &ReviewStart) -> Result<Prepared, String> {
    let found = lookup_in(&repos, &start.url)?;
    let repo = repos
        .into_iter()
        .find(|r| r.id == found.project_id)
        .ok_or("The repository is gone.")?;
    let host = Host::of_repo(&repo.directory)?;
    let api = api_for(&host)?;
    prepare(
        (repo.id, repo.directory),
        &host,
        api.as_ref(),
        found.pr_id,
        start,
    )
}

fn lookup_in(repos: &[Repository], link: &str) -> Result<Lookup, String> {
    // A remote the app never stored is asked from git.
    let known: Vec<_> = repos
        .iter()
        .filter_map(|r| {
            let remote = r
                .remote
                .clone()
                .filter(|remote| Host::of_remote(remote).is_ok())
                .or_else(|| git(&r.directory, &["remote", "get-url", "origin"]).ok())?;
            Some((r.id.clone(), r.name.clone(), remote))
        })
        .collect();
    lookup(&known, link)
}

// ---------- commands ----------

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pr_review_lookup(
    state: tauri::State<'_, crate::AppState>,
    url: String,
) -> Result<Lookup, String> {
    let db = state.db.clone();
    blocking(move || {
        let repos = repositories(&*db.lock().map_err(|e| e.to_string())?)?;
        lookup_in(&repos, &url)
    })
    .await
}

#[tauri::command]
pub async fn pr_review_watched(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<WatchedOption>, String> {
    let db = state.db.clone();
    blocking(move || watched(&*db.lock().map_err(|e| e.to_string())?)).await
}

#[tauri::command]
pub async fn pr_review_changes(
    root: String,
    base: String,
    head: String,
) -> Result<Vec<ReviewFile>, String> {
    if ![&base, &head]
        .iter()
        .all(|c| c.len() >= 7 && c.chars().all(|c| c.is_ascii_hexdigit()))
    {
        return Err("The review's commits aren't valid.".into());
    }
    blocking(move || changes(&root, &base, &head)).await
}

#[tauri::command]
pub async fn pr_review_text(root: String, pr_id: u64) -> Result<PrText, String> {
    blocking(move || {
        let host = Host::of_repo(&root)?;
        pr_text(&host, api_for(&host)?.as_ref(), pr_id)
    })
    .await
}

#[tauri::command]
pub async fn pr_review_history(root: String, request: HistoryRequest) -> Result<String, String> {
    blocking(move || history(&root, &request)).await
}

/// Posts one comment the user approved, in their name. Only the tile's Post
/// button calls this; no agent tool or CLI command does.
#[tauri::command]
pub async fn pr_review_post(
    root: String,
    pr_id: u64,
    base: String,
    head: String,
    comment: PostComment,
) -> Result<Option<String>, String> {
    blocking(move || {
        let host = Host::of_repo(&root)?;
        let rev = if comment.side == "old" { &base } else { &head };
        let length = line_length(&root, rev, &comment.path, comment.end_line);
        post(
            &host,
            api_for(&host)?.as_ref(),
            pr_id,
            &head,
            &comment,
            length,
        )
    })
    .await
}

#[cfg(test)]
#[path = "pr_review_tests.rs"]
mod tests;
