//! Tests of `pr_review.rs`, which includes them under `#[cfg(test)]`: links, git against real scratch repositories, and
//! the requests it sends, through a fake API.

use super::*;
use std::cell::RefCell;
use std::path::PathBuf;

const ADO: &str = "https://dev.azure.com/org/My%20Project/_git/media";

struct FakeApi {
    answers: Vec<(&'static str, Value)>,
    calls: RefCell<Vec<(String, String, Option<Value>)>>,
}

impl FakeApi {
    fn new(answers: Vec<(&'static str, Value)>) -> Self {
        Self {
            answers,
            calls: RefCell::new(vec![]),
        }
    }
    fn posted(&self) -> Value {
        self.calls
            .borrow()
            .iter()
            .rev()
            .find_map(|c| c.2.clone())
            .unwrap()
    }
}

impl Api for FakeApi {
    fn call(&self, method: &str, at: &str, body: Option<&Value>) -> Result<Value, String> {
        self.calls
            .borrow_mut()
            .push((method.into(), at.into(), body.cloned()));
        self.answers
            .iter()
            .find(|(part, _)| at.contains(part))
            .map(|(_, v)| v.clone())
            .ok_or_else(|| format!("no answer for {at}"))
    }
}

struct Repo(PathBuf);

impl Repo {
    fn dir(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }
    fn write(&self, repo: &str, path: &str, bytes: &[u8]) {
        let at = self.0.join(repo).join(path);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, bytes).unwrap();
    }
    fn commit(&self, repo: &str, message: &str) -> String {
        let dir = self.dir(repo);
        git(&dir, &["add", "-A"]).unwrap();
        git(
            &dir,
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-qm",
                message,
                "--no-verify",
            ],
        )
        .unwrap();
        git(&dir, &["rev-parse", "HEAD"]).unwrap()
    }
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// `origin` with a PR 7 (`work` onto `main`, which moved on), and `mine`, a clone from before it.
fn repo() -> (Repo, String, String) {
    let r = Repo(std::env::temp_dir().join(format!("ws-review-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir_all(r.0.join("origin")).unwrap();
    let origin = r.dir("origin");
    git(&origin, &["init", "-q", "-b", "main"]).unwrap();
    r.write("origin", "a.txt", b"one\r\ntwo\nthree");
    r.write("origin", "gone.txt", b"bye\n");
    r.write("origin", "old name.txt", b"same\nsame2\nsame3\n");
    r.write("origin", ".gitattributes", b"gen/* linguist-generated\n");
    let base = r.commit("origin", "base");
    git(&r.dir(""), &["clone", "-q", &origin, "mine"]).unwrap();
    git(&origin, &["switch", "-qc", "work"]).unwrap();
    r.write("origin", "a.txt", b"one\r\nTWO\nthree");
    r.write("origin", "gen/x.txt", b"made\n");
    r.write("origin", "p.bin", &[0, 1, 2]);
    r.write("origin", "big.txt", "x\n".repeat(600_000).as_bytes());
    std::fs::remove_file(r.0.join("origin/gone.txt")).unwrap();
    std::fs::rename(
        r.0.join("origin/old name.txt"),
        r.0.join("origin/new name.txt"),
    )
    .unwrap();
    let head = r.commit("origin", "work");
    git(&origin, &["update-ref", "refs/pull/7/head", &head]).unwrap();
    git(&origin, &["switch", "-q", "main"]).unwrap();
    r.write("origin", "main.txt", b"later\n");
    r.commit("origin", "main moved");
    (r, base, head)
}

fn about(head: &str) -> Info {
    Info {
        title: "Better".into(),
        description: String::new(),
        author: "Ana".into(),
        url: String::new(),
        head: head.into(),
        source_ref: "refs/heads/work".into(),
        target_ref: "refs/heads/main".into(),
    }
}

fn ado() -> Host {
    Host::of_remote(ADO).unwrap()
}

#[test]
fn links_name_their_repository_and_number() {
    for (link, provider, id) in [
        (format!("{ADO}/pullrequest/123?_a=files#x"), "ado", 123),
        (
            "https://org.visualstudio.com/P/_git/media/pullRequest/9".into(),
            "ado",
            9,
        ),
        (
            "https://github.com/me/app/pull/45/files".into(),
            "github",
            45,
        ),
    ] {
        let (host, n) = parse_pr_url(&link).unwrap();
        assert_eq!((host.provider(), n), (provider, id), "{link}");
    }
    for bad in [
        "",
        "nope",
        "https://github.com/me/app/issues/4",
        "https://github.com/me/app/pull/x",
        "https://evil.com/me/app/pull/4",
        "https://github.com/me/app/pullrequest/4",
    ] {
        assert!(parse_pr_url(bad).is_err(), "{bad}");
    }
}

#[test]
fn a_link_is_matched_with_your_repositories_or_says_which_to_import() {
    let repos = vec![
        (
            "p1".to_string(),
            "Media".to_string(),
            "git@ssh.dev.azure.com:v3/org/My%20Project/MEDIA".to_string(),
        ),
        (
            "p2".to_string(),
            "App".to_string(),
            "git@github.com:me/app.git".to_string(),
        ),
    ];
    assert_eq!(
        lookup(&repos, &format!("{ADO}/pullrequest/1"))
            .unwrap()
            .project_id,
        "p1"
    );
    assert_eq!(
        lookup(&repos, "https://github.com/Me/App/pull/2")
            .unwrap()
            .project_id,
        "p2"
    );
    assert_eq!(
        lookup(&repos, "https://github.com/me/other/pull/2").unwrap_err(),
        "NOT_IMPORTED: other"
    );
}

#[test]
fn an_ado_pr_is_fetched_by_its_merge_commit_and_starts_at_the_merge_base() {
    let (r, base, head) = repo();
    let origin = r.dir("origin");
    git(
        &origin,
        &[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
            "merge",
            "-q",
            "--no-ff",
            "--no-verify",
            "-m",
            "m",
            "work",
        ],
    )
    .unwrap();
    git(&origin, &["update-ref", "refs/pull/7/merge", "HEAD"]).unwrap();
    git(&origin, &["reset", "-q", "--hard", "HEAD^1"]).unwrap();
    git(&origin, &["branch", "-qD", "work"]).unwrap();
    let mine = r.dir("mine");
    let got = fetch(&mine, &ado(), 7, &about(&head)).unwrap();
    assert_eq!(
        got,
        Commits {
            base,
            head: head.clone()
        }
    );
    // Nothing is left behind in the repository, and your checkout is as it was.
    assert_eq!(
        git(&mine, &["for-each-ref", "refs/workstreams"]).unwrap(),
        ""
    );
    assert_eq!(git(&mine, &["status", "--porcelain"]).unwrap(), "");
    let path = add_worktree(&mine, 7, &head).unwrap();
    assert!(path.ends_with("review-pr-7"), "{path}");
    assert_eq!(git(&path, &["rev-parse", "HEAD"]).unwrap(), head);
    assert!(add_worktree(&mine, 7, &head)
        .unwrap()
        .ends_with("review-pr-7-2"));
}

#[test]
fn a_pr_without_a_current_merge_commit_is_fetched_by_its_branches() {
    let (r, base, head) = repo();
    let got = fetch(&r.dir("mine"), &ado(), 7, &about(&head)).unwrap();
    assert_eq!(
        got,
        Commits {
            base: base.clone(),
            head: head.clone()
        }
    );
    let github = Host::GitHub {
        owner: "me".into(),
        repo: "app".into(),
    };
    let from_pull = Info {
        source_ref: "refs/pull/7/head".into(),
        ..about(&head)
    };
    assert_eq!(
        fetch(&r.dir("mine"), &github, 7, &from_pull).unwrap(),
        Commits { base, head }
    );
}

#[test]
fn changes_are_both_versions_exactly_as_git_has_them() {
    let (r, base, head) = repo();
    let files = changes(&r.dir("origin"), &base, &head).unwrap();
    let f = |p: &str| {
        files
            .iter()
            .find(|f| f.path == p)
            .unwrap_or_else(|| panic!("{p}"))
    };
    assert_eq!(files.len(), 6);
    let a = f("a.txt");
    assert_eq!(
        (a.before.as_deref(), a.after.as_deref()),
        (Some("one\r\ntwo\nthree"), Some("one\r\nTWO\nthree"))
    );
    assert_eq!(
        (f("gone.txt").status, f("gone.txt").after.as_deref()),
        ("deleted", None)
    );
    assert_eq!(
        (
            f("new name.txt").status,
            f("new name.txt").old_path.as_deref()
        ),
        ("renamed", Some("old name.txt"))
    );
    assert!(f("p.bin").binary && f("p.bin").after.is_none());
    assert!(f("big.txt").too_big && !f("big.txt").binary);
    assert!(f("gen/x.txt").generated && !a.generated);
    assert_eq!(
        (f("gen/x.txt").status, f("gen/x.txt").before.as_deref()),
        ("added", None)
    );
}

#[test]
fn history_takes_no_options_from_the_agent() {
    let args = |action: &str, rev: Option<&str>, path: Option<&str>| {
        history_args(&HistoryRequest {
            action: action.into(),
            rev: rev.map(Into::into),
            path: path.map(Into::into),
            ..Default::default()
        })
    };
    assert!(args("show", Some("--output=/tmp/x"), None).is_err());
    assert!(args("show", Some("HEAD --output=x"), None).is_err());
    assert!(args("push", None, None).is_err());
    assert!(args("blame", None, None).is_err());
    let log = args("log", None, Some("--output=x")).unwrap();
    assert_eq!(
        log[log.len() - 2..],
        ["--".to_string(), "--output=x".to_string()]
    );
    let (r, _, head) = repo();
    let one = HistoryRequest {
        action: "log".into(),
        count: Some(1),
        ..Default::default()
    };
    assert!(history(&r.dir("origin"), &one)
        .unwrap()
        .ends_with("t: main moved"));
    let show = HistoryRequest {
        action: "show".into(),
        rev: Some(head),
        path: Some("a.txt".into()),
        ..Default::default()
    };
    assert!(history(&r.dir("origin"), &show).unwrap().contains("+TWO"));
}

fn comment(placement: &str, side: &str, start: u64, end: u64) -> PostComment {
    PostComment {
        path: "src/a.rs".into(),
        side: side.into(),
        start_line: start,
        end_line: end,
        placement: placement.into(),
        text: "Exactly this.".into(),
    }
}

#[test]
fn an_ado_comment_goes_on_its_lines_and_the_reviewed_iteration() {
    let api = FakeApi::new(vec![
        (
            "iterations/2/changes",
            json!({"changeEntries": [{"changeTrackingId": 5, "item": {"path": "/src/a.rs"}}]}),
        ),
        (
            "/iterations?",
            json!({"value": [{"id": 1, "sourceRefCommit": {"commitId": "x"}}, {"id": 2, "sourceRefCommit": {"commitId": "h"}}, {"id": 3, "sourceRefCommit": {"commitId": "newer"}}]}),
        ),
        ("/threads", json!({"id": 77})),
    ]);
    let url = post(&ado(), &api, 9, "h", &comment("line", "new", 3, 4), 12).unwrap();
    assert_eq!(
        url.unwrap(),
        "https://dev.azure.com/org/My%20Project/_git/media/pullrequest/9?discussionId=77"
    );
    assert_eq!(
        api.posted(),
        json!({
            "comments": [{"parentCommentId": 0, "content": "Exactly this.", "commentType": 1}],
            "status": 1,
            "threadContext": {"filePath": "/src/a.rs", "rightFileStart": {"line": 3, "offset": 1}, "rightFileEnd": {"line": 4, "offset": 13}},
            "pullRequestThreadContext": {"changeTrackingId": 5, "iterationContext": {"firstComparingIteration": 2, "secondComparingIteration": 2}},
        })
    );
    // A line outside the diff: no tracking, the same lines.
    let api = FakeApi::new(vec![("/threads", json!({"id": 1}))]);
    post(&ado(), &api, 9, "h", &comment("line", "old", 3, 3), 0).unwrap();
    assert_eq!(api.posted()["threadContext"]["leftFileStart"]["line"], 3);
    assert!(api.posted().get("pullRequestThreadContext").is_none());
}

#[test]
fn a_github_comment_goes_on_its_lines_its_file_or_the_pr() {
    let host = Host::GitHub {
        owner: "me".into(),
        repo: "app".into(),
    };
    let api = FakeApi::new(vec![("comments", json!({"html_url": "https://c"}))]);
    let send = |c: PostComment| {
        assert_eq!(
            post(&host, &api, 9, "h", &c, 0).unwrap().as_deref(),
            Some("https://c")
        );
        (api.calls.borrow().last().unwrap().1.clone(), api.posted())
    };
    assert_eq!(
        send(comment("line", "new", 3, 4)),
        (
            "repos/me/app/pulls/9/comments".into(),
            json!({"body": "Exactly this.", "commit_id": "h", "path": "src/a.rs", "side": "RIGHT", "line": 4, "start_line": 3, "start_side": "RIGHT"})
        )
    );
    assert_eq!(
        send(comment("line", "old", 3, 3)).1,
        json!({"body": "Exactly this.", "commit_id": "h", "path": "src/a.rs", "side": "LEFT", "line": 3})
    );
    assert_eq!(
        send(comment("file", "new", 3, 3)).1,
        json!({"body": "Exactly this.", "commit_id": "h", "path": "src/a.rs", "subject_type": "file"})
    );
    assert_eq!(
        send(comment("pr", "new", 3, 3)),
        (
            "repos/me/app/issues/9/comments".into(),
            json!({"body": "Exactly this."})
        )
    );
}

#[test]
fn a_prs_text_has_its_description_and_what_people_said() {
    let api = FakeApi::new(vec![
        (
            "/threads",
            json!({"value": [
                {"threadContext": {"filePath": "/a.rs", "rightFileStart": {"line": 4}}, "comments": [{"author": {"displayName": "Bo"}, "content": "Why?", "commentType": "text"}]},
                {"comments": [{"author": {"displayName": "Bot"}, "content": "voted", "commentType": "system"}]},
            ]}),
        ),
        ("pullrequests/9", json!({"title": "T", "description": "D"})),
    ]);
    let t = pr_text(&ado(), &api, 9).unwrap();
    assert_eq!((t.title.as_str(), t.description.as_str()), ("T", "D"));
    assert_eq!(
        t.comments,
        vec![PrComment {
            author: "Bo".into(),
            path: Some("a.rs".into()),
            line: Some(4),
            text: "Why?".into()
        }]
    );
}
