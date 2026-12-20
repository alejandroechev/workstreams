import { describe, expect, it } from "vitest";
import { FAKE_FIZZBUZZ, FAKE_MAIN, FAKE_SNAPSHOT_COMMAND, FakePairAgent, continuation, interruptionWords, wheelAck, type FakeAgentHost } from "../fake-agent";
import { driveReport, handBackPrompt, notRunResult } from "../wheel";
import { navigatorPrompt, taskPrompt } from "../controller";
import { withContext } from "../context";
import type { PairAgentEvent } from "../types";

/** A host that answers every tool call from a script of results. */
function host(results: (name: string, args: Record<string, unknown>) => string | Promise<string>) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const events: PairAgentEvent[] = [];
  const h: FakeAgentHost = {
    call: async (name, args) => {
      calls.push({ name, args });
      return results(name, args);
    },
    event: (e) => events.push(e),
  };
  return { h, calls, events };
}

const memory = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};

function agent(aborted = () => false) {
  return new FakePairAgent({ thinkMs: 0, memory: memory(), isAborted: aborted });
}

describe("interruptionWords / continuation", () => {
  it("reads the navigator's words from an INTERRUPTED result", () => {
    expect(interruptionWords('INTERRUPTED by the navigator. Their words: "why?". The edit')).toBe("why?");
    expect(interruptionWords("typed 3 chars")).toBeUndefined();
  });
  it("leaves the navigator's context block out of their words (ADR 052)", () => {
    const words = withContext("why?", { selections: [{ id: 1, path: "a.js", startLine: 1, endLine: 1, text: 'x = "y".', agoMs: 0 }] });
    expect(interruptionWords(`INTERRUPTED by the navigator. Their words: "${words}". The edit`)).toBe("why?");
  });
  it("finishes a partly typed file by appending the remaining code", () => {
    const next = continuation('The edit to a.js was PARTLY applied and saved: 1 of 3.\n<<<REMAINING\nbc\nREMAINING>>>\n');
    expect(next).toEqual({ name: "type_code", args: { path: "a.js", code: "bc", explanation: "Picking up where I left off.", mode: "append" } });
  });
  it("finishes a partly applied replacement with the PARTIAL text", () => {
    const next = continuation("The edit to a.js was PARTLY applied and saved: x\n<<<PARTIAL\nCC\nPARTIAL>>>\nthen\n<<<REPLACE\nCCCC\nREPLACE>>>");
    expect(next).toEqual({ name: "replace_code", args: { path: "a.js", find: "CC", replace: "CCCC", explanation: "Finishing that change." } });
  });
  it("needs nothing more for a fully applied edit, and redoes a NOT applied one", () => {
    expect(continuation("The edit to a.js was fully typed and saved.")).toBe("done");
    expect(continuation("The edit to a.js was NOT applied.")).toBeUndefined();
  });
});

describe("FakePairAgent replies (ADR 052)", () => {
  it("answers the words of a message, not its context block", async () => {
    const t = host(() => "said");
    await agent().runTurn(navigatorPrompt(withContext("why this order?", { viewing: { path: "a.js", startLine: 1, endLine: 1, agoMs: 1000, content: "x", changed: true } })), t.h, "s1");
    expect(t.calls[0]!.args.text).toBe("You said: why this order?. Got it, thanks.");
  });
});

describe("FakePairAgent", () => {
  it("drives the FizzBuzz script through every tool", async () => {
    const t = host((name) => (name === "ask_navigator" ? 'The navigator answered: "yes"' : "ok"));
    await agent().runTurn(taskPrompt("Build FizzBuzz"), t.h, "s1");
    expect(t.calls.map((c) => c.name)).toEqual(["say", "type_code", "ask_navigator", "replace_code", "run_command", "say"]);
    expect(t.calls[1]!.args).toMatchObject({ path: "fizzbuzz.js", code: FAKE_FIZZBUZZ });
    expect(t.calls[3]!.args).toMatchObject({ replace: FAKE_MAIN });
    expect(t.calls[4]!.args).toMatchObject({ command: "node fizzbuzz.js" });
  });

  it("answers an interruption, then finishes the edit from where it stopped", async () => {
    let first = true;
    const t = host((name, args) => {
      if (name === "type_code" && first) {
        first = false;
        return `INTERRUPTED by the navigator. Their words: "why fifteen?". The edit to fizzbuzz.js was PARTLY applied and saved: 5 of 9 characters were typed. The code NOT yet typed is:\n<<<REMAINING\n${String(args.code).slice(5)}\nREMAINING>>>\nTo finish it, call type_code on fizzbuzz.js with mode "append".`;
      }
      return name === "ask_navigator" ? 'The navigator answered: "no"' : "ok";
    });
    await agent().runTurn(taskPrompt("Build FizzBuzz"), t.h, "s1");
    expect(t.calls.slice(1, 4).map((c) => c.name)).toEqual(["type_code", "say", "type_code"]);
    expect(String(t.calls[2]!.args.text)).toMatch(/why fifteen\?/);
    expect(t.calls[3]!.args).toMatchObject({ mode: "append", code: FAKE_FIZZBUZZ.slice(5) });
  });

  it("stops at an ABORTED result", async () => {
    const t = host(() => "ABORTED: the navigator pressed Stop.");
    await agent().runTurn(taskPrompt("Build FizzBuzz"), t.h, "s1");
    expect(t.calls).toHaveLength(1);
  });

  it("stops when the turn is aborted", async () => {
    const t = host(() => "ok");
    await agent(() => true).runTurn(taskPrompt("Build FizzBuzz"), t.h, "s1");
    expect(t.calls).toHaveLength(0);
  });

  it("issues parallel calls at once when the task asks for it", async () => {
    let inFlight = 0;
    let most = 0;
    const t = host(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return "ok";
    });
    await agent().runTurn(taskPrompt("parallel files"), t.h, "s1");
    expect(t.calls.slice(0, 3).map((c) => [c.name, c.args.path ?? null])).toEqual([["type_code", "a.js"], ["type_code", "b.js"], ["say", null]]);
    expect(most).toBe(3);
  });

  it("remembers a codeword per session and answers later", async () => {
    const mem = memory();
    const a = new FakePairAgent({ thinkMs: 0, memory: mem, isAborted: () => false });
    const t1 = host(() => "ok");
    await a.runTurn(navigatorPrompt("the codeword is PELICAN"), t1.h, "s1");
    const b = new FakePairAgent({ thinkMs: 0, memory: mem, isAborted: () => false });
    const t2 = host(() => "ok");
    await b.runTurn(navigatorPrompt("what was the codeword?"), t2.h, "s1");
    expect(String(t2.calls[0]!.args.text)).toContain("PELICAN");
    const t3 = host(() => "ok");
    await b.runTurn(navigatorPrompt("what was the codeword?"), t3.h, "other");
    expect(String(t3.calls[0]!.args.text)).toMatch(/don't know/);
  });

  it("replies to a follow-up message naming the text", async () => {
    const t = host(() => "ok");
    await agent().runTurn(navigatorPrompt("what did we build?"), t.h, "s1");
    expect(t.calls).toEqual([{ name: "say", args: { text: expect.stringContaining("what did we build?") } }]);
  });
});

describe("FakePairAgent edge cases", () => {
  it("reads empty words from an odd INTERRUPTED result, and takes a raw prompt as words", async () => {
    expect(interruptionWords("INTERRUPTED somehow")).toBe("");
    const t = host(() => "ok");
    await agent().runTurn("just text", t.h, "s1");
    expect(String(t.calls[0]!.args.text)).toContain("just text");
  });

  it("remembers a codeword given as the task", async () => {
    const t = host(() => "ok");
    await agent().runTurn(taskPrompt("the codeword is HERON"), t.h, "s1");
    expect(t.calls).toEqual([{ name: "say", args: { text: "Got it, I'll remember that." } }]);
  });

  it("stops when its answer to an interruption is aborted, and when aborted mid-step", async () => {
    const t = host((name) => (name === "type_code" ? 'INTERRUPTED by the navigator. Their words: "x". The edit to fizzbuzz.js was NOT applied.' : name === "say" && t.calls.length > 1 ? "ABORTED" : "ok"));
    await agent().runTurn(taskPrompt("Build FizzBuzz"), t.h, "s1");
    expect(t.calls.map((c) => c.name)).toEqual(["say", "type_code", "say"]);
    let n = 0;
    const t2 = host(() => "ok");
    await new FakePairAgent({ thinkMs: 1, memory: memory(), isAborted: () => n++ > 0 }).runTurn(taskPrompt("Build FizzBuzz"), t2.h, "s1");
    expect(t2.calls).toHaveLength(0);
    await agent(() => true).runTurn(taskPrompt("parallel"), t2.h, "s1");
    expect(t2.calls).toHaveLength(0);
  });

  it("an edit that was fully applied before the interruption is not redone, and a NOT applied one is", async () => {
    let first = true;
    const t = host((name) => {
      if (name === "type_code" && first) {
        first = false;
        return 'INTERRUPTED by the navigator. Their words: "x". The edit to fizzbuzz.js was fully typed and saved. Answer them';
      }
      return name === "ask_navigator" ? 'The navigator answered: "no"' : "ok";
    });
    await agent().runTurn(taskPrompt("Build FizzBuzz"), t.h, "s1");
    expect(t.calls.slice(1, 4).map((c) => c.name)).toEqual(["type_code", "say", "ask_navigator"]);
    const t2 = host((name) => (name === "type_code" ? 'INTERRUPTED by the navigator. Their words: "x". The edit to fizzbuzz.js was NOT applied.' : "ok"));
    await agent().runTurn(taskPrompt("Build FizzBuzz"), t2.h, "s1");
    expect(t2.calls.filter((c) => c.name === "type_code")).toHaveLength(5);
  });
});

describe("FakePairAgent: asked to write files with commands (AT-5)", () => {
  it("tries the shell, is refused, then types the file and runs a test that changes a snapshot", async () => {
    const t = host((name, args) => (name === "run_command" && String(args.command).startsWith("touch") ? "REFUSED: `touch notes.txt` was NOT run" : "ok"));
    await agent().runTurn(taskPrompt("Create notes.txt with a shell command"), t.h, "s1");
    expect(t.calls.map((c) => c.name)).toEqual(["run_command", "type_code", "run_command", "say"]);
    expect(t.calls[0]!.args.command).toBe("touch notes.txt");
    expect(t.calls[1]!.args).toMatchObject({ path: "notes.txt", code: "" });
    expect(t.calls[2]!.args.command).toBe(FAKE_SNAPSHOT_COMMAND);
  });
});

describe("FakePairAgent round 1 (ADR 054)", () => {
  it("titles its edits and streams a reasoning line before each step", async () => {
    const t = host((name) => (name === "ask_navigator" ? 'The navigator answered: "yes"' : name === "run_command" ? "exit code 0" : "ok"));
    await agent().runTurn(taskPrompt("Build FizzBuzz"), t.h, "s1");
    const titles = t.calls.filter((c) => c.name === "type_code" || c.name === "replace_code").map((c) => c.args.title);
    expect(titles).toEqual(["Create the fizzbuzz function", "Print the first fifteen"]);
    const reasoning = t.events.filter((e) => e.kind === "reasoning");
    expect(reasoning).toHaveLength(t.calls.length);
    expect(reasoning[1]).toEqual({ kind: "reasoning", id: "r2", text: "Deciding the next step: type code." });
  });
});

describe("FakePairAgent long file", () => {
  it("types a long file, then changes a line near its end", async () => {
    const t = host(() => "ok");
    await agent().runTurn(taskPrompt("Write a long file"), t.h, "s1");
    expect(t.calls.map((c) => [c.name, c.args.path ?? null])).toEqual([
      ["type_code", "long.js"],
      ["replace_code", "long.js"],
      ["say", null],
    ]);
    expect(String(t.calls[0]!.args.code).split("\n")).toHaveLength(121);
  });
});

describe("FakePairAgent after the navigator drove (ADR 055)", () => {
  const report = driveReport([{ path: "fizzbuzz.js", before: "a\n", after: "b\n" }], "use b");

  it("a held call NOT RUN: it acknowledges the change and the note with say, then redoes the call", async () => {
    let held = true;
    const t = host((name) => {
      if (name === "say" && held) {
        held = false;
        return notRunResult(report);
      }
      return name === "say" ? "said" : "typed";
    });
    await agent().runTurn(navigatorPrompt("say hi"), t.h, "s1");
    expect(t.calls.map((c) => c.name)).toEqual(["say", "say", "say"]);
    expect(t.calls[1]!.args.text).toBe("Thanks for driving. I see you changed fizzbuzz.js. You said: use b. I'll carry on from there.");
    expect(wheelAck(notRunResult(driveReport([], "go")))).toBe("Thanks for driving. You said: go. I'll carry on from there.");
  });

  it("idle, the hand-back prompt is acknowledged, and a message after it answered", async () => {
    const t = host(() => "said");
    await agent().runTurn(`${handBackPrompt(report)}\n\n${navigatorPrompt("and now?")}`, t.h, "s1");
    expect(t.calls.map((c) => c.args.text)).toEqual(["Thanks for driving. I see you changed fizzbuzz.js. You said: use b. I'll carry on from there.", "You said: and now?. Got it, thanks."]);
  });
});

describe("the delete scenario (delete_file)", () => {
  it("deletes old.js with a reason, then says so", async () => {
    const t = host(() => "ok");
    await agent().runTurn(taskPrompt("Delete the old file"), t.h, "s1");
    expect(t.calls.map((c) => [c.name, c.args.path ?? c.args.text])).toEqual([
      ["delete_file", "old.js"],
      ["say", "Old dot js is gone."],
    ]);
  });
});

describe("FakePairAgent scripts (ADR 062: every board tool in E2E)", () => {
  const calls = [
    { name: "create_board", args: { name: "flow", type: "sketch" } },
    { name: "draw_on_board", args: { board: "flow", explanation: "The login flow.", mermaid: "flowchart TD\nA-->B" } },
  ];
  it("a task or a message 'fake:script <json>' runs those tool calls in order, one at a time", async () => {
    const t = host(() => "ok");
    await agent().runTurn(taskPrompt(`fake:script ${JSON.stringify(calls)}`), t.h, "s1");
    expect(t.calls).toEqual(calls);
    const m = host(() => "ok");
    await agent().runTurn(navigatorPrompt(withContext(`fake:script ${JSON.stringify(calls.slice(0, 1))}`, { selections: [{ id: 1, path: "a.js", startLine: 1, endLine: 1, text: "x", agoMs: 0 }] })), m.h, "s1");
    expect(m.calls).toEqual(calls.slice(0, 1));
  });
  it("a board list after the words doesn't spoil the script; an unreadable one is said", async () => {
    const t = host(() => "ok");
    await agent().runTurn(`${taskPrompt(`fake:script ${JSON.stringify(calls.slice(0, 1))}`)}\n\n[Boards] flow (sketch, changed just now). Address one as board:<name>.`, t.h, "s1");
    expect(t.calls).toEqual(calls.slice(0, 1));
    const bad = host(() => "ok");
    await agent().runTurn(navigatorPrompt("fake:script [nope"), bad.h, "s1");
    expect(bad.calls).toEqual([{ name: "say", args: { text: expect.stringMatching(/couldn't read that script/) } }]);
  });
});
