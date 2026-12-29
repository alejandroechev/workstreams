/**
 * A REAL review (ADR 069): the real Copilot SDK (the `pair_bridge` example)
 * narrates a small PR in a scratch repository through the real controller. The
 * background review's findings are given; that session has its own real test
 * (`cargo test --lib real_review -- --ignored`).
 *
 *   cargo build -p workstreams --example pair_bridge   (in src-tauri)
 *   npx vitest run --config vitest.smoke.config.ts scripts/pair-pilot-review.smoke.ts
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { PairController, type PairSnapshot } from "../src/domain/pair-pilot/controller";
import type { PrReviewPort, ReviewFile } from "../src/domain/pair-pilot/review/types";
import { BRIDGE, BridgePort, loggingVoice, waitFor } from "./pair-pilot-bridge";

const MODEL = process.env.PAIR_SMOKE_MODEL ?? "claude-opus-5.5";

const BEFORE: Record<string, string> = {
  "src/cache.ts": "const items = new Map<string, string>();\n\nexport function get(key: string) {\n  return items.get(key);\n}\n\nexport function set(key: string, value: string) {\n  items.set(key, value);\n}\n",
  "src/user.ts": 'import { get } from "./cache";\n\nexport const user = (id: string) => get("user:" + id);\n',
  "package-lock.json": '{\n  "lockfileVersion": 2\n}\n',
};
const AFTER: Record<string, string> = {
  "src/cache.ts": "const MAX_AGE = 60_000;\nconst items = new Map<string, { value: string; at: number }>();\n\nexport function get(key: string) {\n  const found = items.get(key);\n  if (!found) return undefined;\n  if (Date.now() - found.at > MAX_AGE) return undefined;\n  return found.value;\n}\n\nexport function set(key: string, value: string) {\n  items.set(key, { value, at: Date.now() });\n}\n",
  "src/user.ts": 'import { get } from "./cache";\n\n/** Undefined when it is not cached, or too old. */\nexport const user = (id: string) => get("user:" + id);\n',
  "package-lock.json": '{\n  "lockfileVersion": 3\n}\n',
};

test("a real agent tours a PR, answers, and goes through a finding, without writing a line", async () => {
  expect(existsSync(BRIDGE), "build the bridge first").toBe(true);
  const root = mkdtempSync(join(tmpdir(), "ws-review-smoke-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
    git("add", "-A");
    git("commit", "-qm", "Expire cached items", "--no-verify");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const base = commit(BEFORE);
  const head = commit(AFTER);
  let ended = false;
  const review: PrReviewPort = {
    watched: async () => [],
    changes: async () => Object.keys(BEFORE).map((path): ReviewFile => ({ path, oldPath: null, status: "modified", before: BEFORE[path]!, after: AFTER[path]!, binary: false, tooBig: false, generated: false })),
    text: async () => ({ title: "Expire cached items", description: "Cached items are now ignored after a minute.", comments: [] }),
    history: async () => git("log", "--oneline"),
    startRun: async () => {},
    run: async () => ({ status: "ready", error: null }),
    onRunChanged: () => () => {},
    tourEnded: async () => void (ended = true),
    findings: async () => {
      if (!ended) throw new Error("The tour hasn't ended yet.");
      return [{ id: "r1", title: "Expired items are never removed", path: "src/cache.ts", startLine: 7, endLine: 7, severity: "medium", problem: "get ignores an expired item but leaves it in the map, so it grows forever.", suggestion: "Delete the key when it has expired.", foundBy: ["gpt", "claude"] }];
    },
    post: async () => {
      throw new Error("Nothing is posted in a smoke run.");
    },
  };
  const child = spawn(BRIDGE, [], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
  const port = new BridgePort(child, "smoke-review");
  const spoken: string[] = [];
  let snap: PairSnapshot | null = null;
  let typed = 0;
  const c = new PairController({
    tileId: "smoke-review", workspace: root, port, voice: loggingVoice(spoken), prReview: review,
    initial: { model: MODEL, speed: 40, pauseMs: 0, changePauseMs: 0, review: { target: { provider: "ado", prId: 1, url: "https://pr", title: "Expire cached items", author: "Ana", base, head }, background: true, models: { gpt: "g", claude: "c" } } },
    onChange: (s) => (snap = s),
    trace: (e) => e.type === "editor_insert" && (typed += e.text.length),
  });
  const phase = () => snap?.review?.phase;
  try {
    c.connect();
    await waitFor(() => !!snap?.review?.plan && snap.waitingQuestion !== null, 5 * 60_000, "a proposed tour");
    console.log("plan", JSON.stringify(snap!.review!.plan));
    c.review!.startTour();
    await waitFor(() => typed > 20, 3 * 60_000, "some typing");
    c.submit("Why sixty thousand?");
    const shows = () => port.tools.filter((t) => t.name === "show_changes");
    await waitFor(() => shows().length > 0, 30_000, "the interruption");
    expect(shows()[0]!.result).toContain("NOT finished");
    const half = typed;
    await waitFor(() => shows().length > 1, 5 * 60_000, "the rest of that change");
    expect(shows()[1]!.result).toMatch(/^Shown: f/);
    expect(typed).toBeGreaterThan(half);
    c.setSpeed(400);
    await waitFor(() => phase() === "toured" && !snap!.turnActive, 8 * 60_000, "the tour to end");
    c.submit("What happens to an expired item in the map?");
    await waitFor(() => snap!.turnActive, 30_000, "the question's turn");
    await waitFor(() => !snap!.turnActive, 3 * 60_000, "an answer");
    await c.review!.startFindings();
    await waitFor(() => snap!.review!.current === "r1" && snap!.waitingQuestion !== null, 5 * 60_000, "the finding");
    c.review!.decide("r1", "comment");
    await waitFor(() => phase() === "done" && !snap!.turnActive, 3 * 60_000, "the findings to end");
    console.log(port.tools.map((t) => `${t.name} ${JSON.stringify(t.args).slice(0, 160)} -> ${t.result.slice(0, 120)}`).join("\n"));
    console.log("spoken:\n" + spoken.join("\n"));
    const { coverage, findings, comments } = snap!.review!;
    expect(coverage!.shownLines).toBeGreaterThan(8);
    for (const path of ["src/cache.ts"]) expect(c.timeline.fileAt(path, c.timeline.now())).toBe(AFTER[path]);
    expect(findings[0]!.verdict).toBe("confirmed");
    expect(comments).toHaveLength(1);
    expect(git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(root, "src/cache.ts"), "utf8")).toBe(AFTER["src/cache.ts"]);
  } finally {
    c.dispose();
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});
