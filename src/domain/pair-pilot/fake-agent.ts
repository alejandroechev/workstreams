/**
 * The in-memory fake pair agent (ADR 051): a scripted driver for dev and E2E
 * that exercises every tool, follows an interrupted edit's REMAINING/PARTIAL
 * instructions as the real agent is told to, can issue parallel calls, and
 * remembers per-session facts so a resumed session "remembers".
 */
import { stripContext } from "./context";
import type { BuiltinRequest, PairAgentEvent } from "./types";

/** A test run that, as a side effect, writes a snapshot file (the memory port simulates it). */
export const FAKE_SNAPSHOT_COMMAND = "node --test --test-update-snapshots";

export const FAKE_FIZZBUZZ = `function fizzbuzz(n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    if (i % 15 === 0) out.push("FizzBuzz");
    else if (i % 3 === 0) out.push("Fizz");
    else if (i % 5 === 0) out.push("Buzz");
    else out.push(String(i));
  }
  return out;
}

module.exports = { fizzbuzz };
`;

export const FAKE_MAIN = `module.exports = { fizzbuzz };

if (require.main === module) {
  console.log(fizzbuzz(15).join("\\n"));
}
`;

export const FIZZBUZZ_EXPLANATION =
  "I'm writing the fizzbuzz function. It loops from one to n and checks fifteen first, so FizzBuzz wins over Fizz and Buzz.";

export const FAKE_RUNNER_QUESTION = "Should I add a little runner that prints the first fifteen values?";

/** A 120-line file for scrolling specs. */
export const FAKE_LONG = Array.from({ length: 120 }, (_, i) => `const line${i + 1} = ${i + 1};\n`).join("");

/** The fake's chapter titles (ADR 054), as the real agent is asked to give its edits. */
export const FAKE_TITLES = { fizzbuzz: "Create the fizzbuzz function", main: "Print the first fifteen" } as const;

/** What the fake "thinks" before a step: a reasoning summary line, as some models stream (ADR 054). */
export function fakeReasoning(tool: string): string {
  return `Deciding the next step: ${tool.replace(/_/g, " ")}.`;
}

/** How the fake reaches the tile: a tool call, or an engine event. */
export interface FakeAgentHost {
  call(name: string, args: Record<string, unknown>): Promise<string>;
  event(e: PairAgentEvent): void;
  /** A built-in tool (ADR 057), run by the engine after the tile's gate grants its request. */
  builtin?(name: string, args: Record<string, unknown>, request: BuiltinRequest): Promise<string>;
}

/** What a built-in write the tile applied tells the agent (the engine's APPLIED_RESULT). */
export const APPLIED_RESULT = "Applied in the navigator's shared editor (typed live). The file now contains your change; do not retry.";

/** The fake's tools scenario (ADR 057): a web search, a built-in edit, a shell command. */
export const FAKE_TOOLS_COMMAND = "echo hello | tee hello.txt";

export interface FakeMemory {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface FakeAgentOptions {
  thinkMs: number;
  memory: FakeMemory;
  isAborted(): boolean;
}

/** The navigator's words in an INTERRUPTED result. */
export function interruptionWords(result: string): string | undefined {
  if (!result.startsWith("INTERRUPTED")) return undefined;
  // The navigator's context block (ADR 052) follows their words; the fake answers the words.
  return stripContext(/Their words: "([\s\S]*?)"\./.exec(result)?.[1] ?? "");
}

type Call = { name: string; args: Record<string, unknown> };

/** The JSON of a `fake:script …` message, if it is one. */
function scriptOf(text: string): string | undefined {
  return /^fake:script ([\s\S]*)$/.exec(text.trim())?.[1];
}

/** How the fake acknowledges the navigator's drive (ADR 055): the files they changed and their note. */
export function wheelAck(text: string): string {
  const files = [...text.matchAll(/^- (\S+) \((?:created|modified),/gm)].map((m) => m[1]);
  const note = /Their note: "([\s\S]*?)"(?:\n|$)/.exec(text)?.[1];
  return `Thanks for driving.${files.length > 0 ? ` I see you changed ${files.join(", ")}.` : ""}${note ? ` You said: ${note}.` : ""} I'll carry on from there.`;
}

/**
 * How to finish an edit an interruption left partly applied: "done" when it
 * was fully applied, undefined when it should simply be redone.
 */
export function continuation(result: string): Call | "done" | undefined {
  if (/was fully (typed|applied) and saved/.test(result)) return "done";
  const file = /The edit to (\S+) was PARTLY applied/.exec(result)?.[1];
  if (!file) return undefined;
  const remaining = /<<<REMAINING\n([\s\S]*)\nREMAINING>>>/.exec(result)?.[1];
  if (remaining !== undefined) {
    return { name: "type_code", args: { path: file, code: remaining, explanation: "Picking up where I left off.", mode: "append" } };
  }
  const region = /<<<PARTIAL\n([\s\S]*)\nPARTIAL>>>/.exec(result)?.[1];
  const replace = /<<<REPLACE\n([\s\S]*)\nREPLACE>>>/.exec(result)?.[1];
  if (region !== undefined && replace !== undefined) {
    return { name: "replace_code", args: { path: file, find: region, replace, explanation: "Finishing that change." } };
  }
  return undefined;
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export class FakePairAgent {
  private thoughts = 0;

  constructor(private readonly opts: FakeAgentOptions) {}

  /** Runs one turn for `prompt` (a task or a navigator message). */
  async runTurn(prompt: string, host: FakeAgentHost, sessionId: string): Promise<void> {
    // The board list every prompt ends with (ADR 062) is not the navigator's words.
    prompt = prompt.replace(/\n\n\[Boards\] [^\n]*$/, "");
    if (prompt.startsWith("New review.") || prompt.startsWith("Go on with the tour")) return this.tour(host);
    if (prompt.startsWith("The tour of the changes is over")) return this.findings(host, [...prompt.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1]!));
    const task = /wants to build: "([\s\S]*)"\. The workspace/.exec(prompt)?.[1];
    if (task !== undefined && scriptOf(task) !== undefined) return this.script(host, scriptOf(task)!);
    if (task !== undefined) {
      if (/parallel/i.test(task)) return this.parallel(host);
      if (/shell command/i.test(task)) return this.shellWrites(host);
      if (/show me the long file/i.test(task)) return this.showLong(host);
      if (/long file/i.test(task)) return this.longFile(host);
      if (/new tools/i.test(task)) return this.tools(host);
      if (/delete the old file/i.test(task)) return this.deleteOld(host);
      if (!this.remember(task, sessionId)) return this.fizzbuzz(host, task);
      await this.step(host, { name: "say", args: { text: "Got it, I'll remember that." } });
      return;
    }
    if (prompt.startsWith("The navigator drove and changed:")) {
      if ((await this.step(host, { name: "say", args: { text: wheelAck(prompt) } })) === false) return;
      const after = /The navigator says: "([\s\S]*)"$/.exec(prompt)?.[1];
      if (after !== undefined) await this.reply(host, stripContext(after), sessionId);
      return;
    }
    const words = /^The navigator says: "([\s\S]*)"$/.exec(prompt)?.[1] ?? prompt;
    const script = scriptOf(stripContext(words));
    if (script !== undefined) return this.script(host, script);
    await this.reply(host, stripContext(words), sessionId);
  }

  /** A review's first tour (ADR 069): the fake PR's plan, its chapters, and one file left out. */
  private async tour(host: FakeAgentHost): Promise<void> {
    if ((await this.step(host, { name: "read_pr", args: {} })) === false) return;
    if ((await this.step(host, { name: "list_changes", args: {} })) === false) return;
    const chapters = [
      { title: "A retry helper", key: ["f2"] },
      { title: "Fetching users with it", key: ["f3"], routine: ["f1"] },
    ];
    for (let round = 0; ; round++) {
      const say = round === 0 ? "This PR retries fetching a user. I'll start with the helper, then where it is used." : "Here is another plan.";
      const plan = await this.step(host, { name: "propose_tour", args: { say, chapters, left_out: "I'm leaving out a deleted file that nothing used." } });
      if (plan === false) return;
      if (plan.startsWith("The user started") || plan.startsWith("ERROR: the tour has started")) break;
    }
    const steps: Call[] = [
      { name: "show_changes", args: { ids: ["f2"], kind: "key", title: "Add retry", explanation: "This helper runs some work again when it fails." } },
      { name: "show_changes", args: { ids: ["f3"], kind: "key", title: "Retry the request", explanation: "Fetching a user now tries three times." } },
      { name: "show_changes", args: { ids: ["f1"], kind: "routine", title: "The lockfile", explanation: "The lockfile follows." } },
      { name: "finish_tour", args: {} },
      { name: "say", args: { text: "That was the tour." } },
    ];
    for (const s of steps) if ((await this.step(host, s)) === false) return;
  }

  /** A review's second tour: each finding, checked (the last one doubted), until you decide on it. */
  private async findings(host: FakeAgentHost, ids: string[]): Promise<void> {
    for (const [i, id] of ids.entries()) {
      const doubted = i > 0 && i === ids.length - 1;
      let args: Record<string, unknown> = { id, verdict: doubted ? "doubted" : "confirmed", reason: doubted ? "The description may just leave it out." : "I see it in the code.", explanation: `Here is finding ${i + 1}.`, comment: `About ${id}: could you look at this?` };
      for (;;) {
        const result = await this.step(host, { name: "show_finding", args });
        if (result === false) return;
        if (!result.startsWith("The user hasn't decided")) break;
        if ((await this.step(host, { name: "say", args: { text: "I looked again, and I still think so." } })) === false) return;
        args = { id };
      }
    }
    if ((await this.step(host, { name: "finish_findings", args: {} })) === false) return;
    await this.step(host, { name: "say", args: { text: "Those were the findings." } });
  }

  /** `fake:script [{name, args}, …]` (ADR 062): those tool calls, one at a time, for E2E to drive every tool. */
  private async script(host: FakeAgentHost, json: string): Promise<void> {
    let calls: unknown;
    try {
      calls = JSON.parse(json);
    } catch {
      calls = null;
    }
    if (!Array.isArray(calls)) {
      await this.step(host, { name: "say", args: { text: "I couldn't read that script." } });
      return;
    }
    for (const c of calls as Call[]) if ((await this.step(host, { name: String(c.name), args: c.args ?? {} })) === false) return;
  }

  /** Runs a tool; on interruption answers briefly and finishes the step. False when aborted. */
  private async step(host: FakeAgentHost, first: Call): Promise<string | false> {
    let call = first;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (this.opts.isAborted()) return false;
      host.event({ kind: "reasoning", id: `r${++this.thoughts}`, text: fakeReasoning(call.name) });
      await sleep(this.opts.thinkMs);
      if (this.opts.isAborted()) return false;
      const result = await host.call(call.name, call.args);
      if (result.startsWith("ABORTED")) return false;
      if (result.startsWith("NOT RUN: the navigator took the wheel")) {
        // As the real agent is told: acknowledge their changes, then (having re-read) redo the step.
        const ack = await host.call("say", { text: wheelAck(result) });
        if (ack.startsWith("ABORTED")) return false;
        continue;
      }
      const words = interruptionWords(result);
      if (words === undefined) return result;
      await sleep(this.opts.thinkMs);
      const answer = await host.call("say", { text: `Good question. You asked: ${words}. Fifteen comes first because it is divisible by both three and five. Now I'll continue where I was.` });
      if (answer.startsWith("ABORTED")) return false;
      const next = continuation(result);
      if (next === "done") return result;
      if (next) call = next;
    }
    return false;
  }

  private async fizzbuzz(host: FakeAgentHost, task: string): Promise<void> {
    const steps: Call[] = [
      { name: "say", args: { text: `Hi! I'll drive. You asked: ${task.slice(0, 80)}. Let's start with a FizzBuzz function.` } },
      { name: "type_code", args: { path: "fizzbuzz.js", code: FAKE_FIZZBUZZ, explanation: FIZZBUZZ_EXPLANATION, title: FAKE_TITLES.fizzbuzz } },
      { name: "ask_navigator", args: { question: FAKE_RUNNER_QUESTION } },
      {
        name: "replace_code",
        args: {
          path: "fizzbuzz.js",
          find: "module.exports = { fizzbuzz };\n",
          replace: FAKE_MAIN,
          explanation: "Okay. I'm adding a main block so running the file prints the first fifteen values.",
          title: FAKE_TITLES.main,
        },
      },
      { name: "run_command", args: { command: "node fizzbuzz.js", explanation: "Let's run it and check the output." } },
      { name: "say", args: { text: "Done. FizzBuzz is in fizzbuzz dot js and it prints the first fifteen values." } },
    ];
    for (const s of steps) if ((await this.step(host, s)) === false) return;
  }

  /** Asked to write a file with the shell (AT-5): it tries, is refused, then types it; its test run updates a snapshot. */
  private async shellWrites(host: FakeAgentHost): Promise<void> {
    const steps: Call[] = [
      { name: "run_command", args: { command: "touch notes.txt", explanation: "Creating notes dot txt with a shell command." } },
      { name: "type_code", args: { path: "notes.txt", code: "", explanation: "That was refused, so I'm creating notes dot txt with my typing tool instead." } },
      { name: "run_command", args: { command: FAKE_SNAPSHOT_COMMAND, explanation: "Running the tests." } },
      { name: "say", args: { text: "Notes dot txt is created. The test run also updated a snapshot file." } },
    ];
    for (const s of steps) if ((await this.step(host, s)) === false) return;
  }

  /** A long file, then a small change near its end (scrolling specs). */
  private async longFile(host: FakeAgentHost): Promise<void> {
    const steps: Call[] = [
      { name: "type_code", args: { path: "long.js", code: FAKE_LONG, explanation: "A long file.", title: "Write the long file" } },
      { name: "replace_code", args: { path: "long.js", find: "const line110 = 110;\n", replace: "const line110 = 1100;\n", explanation: "A change near the end.", title: "Change line 110" } },
      { name: "say", args: { text: "Done with the long file." } },
    ];
    for (const s of steps) if ((await this.step(host, s)) === false) return;
  }

  /** show_file (user-requested): writes the long file, then points at lines near its end. */
  private async showLong(host: FakeAgentHost): Promise<void> {
    const steps: Call[] = [
      { name: "type_code", args: { path: "long.js", code: FAKE_LONG, explanation: "A long file.", title: "Write the long file" } },
      { name: "show_file", args: { path: "long.js", start_line: 100, end_line: 102, explanation: "Lines one hundred to one hundred and two set the last values." } },
      { name: "say", args: { text: "That's where they are." } },
    ];
    for (const s of steps) if ((await this.step(host, s)) === false) return;
  }

  /** delete_file (user-requested): it says why, deletes old.js, then says so. */
  private async deleteOld(host: FakeAgentHost): Promise<void> {
    const steps: Call[] = [
      { name: "delete_file", args: { path: "old.js", explanation: "Old dot js is not used any more, so I'm deleting it." } },
      { name: "say", args: { text: "Old dot js is gone." } },
    ];
    for (const s of steps) if ((await this.step(host, s)) === false) return;
  }

  /** The opened tool set (ADR 057): the web, a built-in edit (typed by the tile), a shell command. */
  private async tools(host: FakeAgentHost): Promise<void> {
    if (!host.builtin) return;
    const search = await host.builtin("web_search", { query: "fizzbuzz rules" }, { kind: "url", url: "https://www.bing.com/search?q=fizzbuzz+rules" });
    if (search.startsWith("ABORTED") || this.opts.isAborted()) return;
    const edit = await host.builtin("edit", { path: "fizzbuzz.js" }, { kind: "write", path: "fizzbuzz.js", content: FAKE_FIZZBUZZ, intention: "Writing fizzbuzz with the built-in edit tool." });
    if (edit.startsWith("ABORTED") || this.opts.isAborted()) return;
    const shell = await host.builtin("bash", { command: FAKE_TOOLS_COMMAND }, { kind: "shell", command: FAKE_TOOLS_COMMAND, possiblePaths: ["hello.txt"] });
    if (shell.startsWith("ABORTED") || this.opts.isAborted()) return;
    await this.step(host, { name: "say", args: { text: "Done with the new tools." } });
  }

  /** Three calls at once, as models sometimes do; the tile must run them in order. */
  private async parallel(host: FakeAgentHost): Promise<void> {
    if (this.opts.isAborted()) return;
    const results = await Promise.all([
      host.call("type_code", { path: "a.js", code: "const a = 1;\nmodule.exports = { a };\n", explanation: "First, a dot js." }),
      host.call("type_code", { path: "b.js", code: "const b = 2;\nmodule.exports = { b };\n", explanation: "Then b dot js." }),
      host.call("say", { text: "Both files are written." }),
    ]);
    const words = results.map(interruptionWords).find((w) => w !== undefined);
    if (words !== undefined) await this.step(host, { name: "say", args: { text: `You said: ${words}. I stopped there; the other files were not written.` } });
  }

  private remember(text: string, sessionId: string): boolean {
    const m = /codeword is (\w+)/i.exec(text);
    if (!m) return false;
    this.opts.memory.set(`${sessionId}:codeword`, m[1]!);
    return true;
  }

  private async reply(host: FakeAgentHost, words: string, sessionId: string): Promise<void> {
    if (this.remember(words, sessionId)) {
      await this.step(host, { name: "say", args: { text: "Got it, I'll remember that." } });
      return;
    }
    if (/what was the codeword/i.test(words)) {
      const codeword = this.opts.memory.get(`${sessionId}:codeword`);
      await this.step(host, { name: "say", args: { text: codeword ? `The codeword was ${codeword}.` : "I don't know the codeword." } });
      return;
    }
    if (/^run the tests/i.test(words)) {
      const ran = await this.step(host, { name: "run_command", args: { command: "npm test", explanation: "I can run the tests in the PR's worktree." } });
      if (ran !== false) await this.step(host, { name: "say", args: { text: ran.startsWith("NOT RUN") ? "Then I won't run them." : "They ran." } });
      return;
    }
    await this.step(host, { name: "say", args: { text: `You said: ${words}. Got it, thanks.` } });
  }
}
