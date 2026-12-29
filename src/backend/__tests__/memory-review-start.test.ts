import { describe, expect, it } from "vitest";
import { MemoryBackend } from "../memory-backend";
import { DEMO_FILES, DEMO_PR_URL } from "../memory-pr-review";
import { DEFAULT_REVIEWERS } from "../../domain/pair-pilot/review/start";
import { PairController } from "../../domain/pair-pilot/controller";
import type { PairTileConfig } from "../../domain/pair-pilot/types";

const review = { url: DEMO_PR_URL, background: true, models: DEFAULT_REVIEWERS };
const wait = async (done: () => boolean, what: string) => {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(done(), what).toBe(true);
};

/** The whole review in memory (ADR 069): started as the dialog does, narrated by the fake agent. */
describe("reviewing a PR in memory", () => {
  it("starts in Pairing in the PR's own worktree, in the topic chosen", async () => {
    const b = new MemoryBackend();
    const project = await b.createProject("Demo", "/work/demo");
    const started = await b.memoryTopics.start({ goal: "x", workMode: "pairing", review, newTopic: "Reviews" });
    expect(started).toMatchObject({ directory: "/work/demo-review-pr-42", topic: "Reviews", name: "Review: Retry fetching users" });
    const ws = (await b.listWorkstreams()).find((w) => w.id === started.workstreamId)!;
    expect(ws).toMatchObject({ mode: "pairing", workstream_type: "worktree", project_id: project.id });
    expect((await b.prReview().watched())[0]).toMatchObject({ projectId: project.id, prId: 42 });
    await expect(b.memoryTopics.start({ goal: "x", review: { ...review, url: "https://github.com/me/other/pull/1" } })).rejects.toThrow("NOT_IMPORTED: other");
  });

  it("goes from the plan to a posted comment", async () => {
    const b = new MemoryBackend();
    await b.createProject("Demo", "/work/demo");
    const started = await b.memoryTopics.start({ goal: "x", workMode: "pairing", review });
    const tile = (await b.listTiles(started.workstreamId))[0]!;
    const config = (JSON.parse(tile.config_json!) as { pair: PairTileConfig }).pair;
    const c = new PairController({
      tileId: tile.id, workspace: started.directory, port: b.pairPilot(), prReview: b.prReview(),
      voice: { speak: async () => {}, pause() {}, resume() {}, cancel() {}, setMuted() {} },
      initial: { ...config, speed: 0, pauseMs: 0, changePauseMs: 0 },
    });
    c.connect();
    const r = () => c.snapshot().review!;
    const waiting = () => c.snapshot().waitingQuestion !== null;
    try {
      await wait(() => r().plan !== null && waiting(), "a plan");
      c.review!.resizeTour("deeper");
      await wait(() => !waiting(), "the plan to change");
      await wait(waiting, "another plan");
      c.review!.startTour();
      await wait(() => r().phase === "toured" && !c.snapshot().turnActive, "the tour to end");
      for (const f of DEMO_FILES.filter((f) => f.status === "modified")) expect(c.timeline.fileAt(f.path, c.timeline.now())).toBe(f.after);
      c.submit("run the tests");
      await wait(() => r().command !== null && waiting(), "a command to allow");
      c.review!.answerCommand(false);
      await wait(() => !c.snapshot().turnActive, "the answer");
      b.prReview().finishRun(tile.id);
      await wait(() => r().run.status === "ready", "the background review");
      await c.review!.startFindings();
      await wait(() => r().current === "r2" && waiting(), "the first finding");
      c.submit("sure?");
      await wait(() => r().current === null, "the question to be heard");
      await wait(() => r().current === "r2" && waiting(), "the finding again");
      c.review!.decide("r2", "comment");
      await wait(() => r().current === "r1" && waiting(), "the second finding");
      expect(r().findings[1]!.verdict).toBe("doubted");
      c.review!.decide("r1", "dismissed");
      await wait(() => r().phase === "done", "the end");
      c.review!.approve(r().comments[0]!.id, true);
      await c.review!.postApproved();
      expect(b.prReview().posted).toMatchObject([{ path: "src/retry.ts", text: r().comments[0]!.text }]);
      expect(r().comments[0]!.url).toContain("discussionId=1");
    } finally {
      c.dispose();
    }
  });
});
