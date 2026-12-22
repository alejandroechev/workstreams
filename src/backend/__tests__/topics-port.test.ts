import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn<(command: string, args?: Record<string, unknown>) => Promise<null>>(async () => null));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { tauriTopics } from "../topics-port";

it("calls only commands the app has, with the arguments they take", async () => {
  const registered = readFileSync("src-tauri/src/lib.rs", "utf8");
  const source = readFileSync("src-tauri/src/topic_commands.rs", "utf8");
  for (const call of Object.values(tauriTopics) as Array<(...args: unknown[]) => Promise<unknown>>) {
    invoke.mockClear();
    await call("a", "b", "c");
    const [command, args = {}] = invoke.mock.calls[0];
    expect(registered).toContain(`topic_commands::${command},`);
    const taken = new RegExp(`(?:fn |^    )${command}\\(([^)]*)\\) ->`, "m").exec(source)![1].replace(/<[^>]*>/g, "")
      .split(",").map((p) => p.split(":")[0].trim()).filter((p) => p && p !== "app" && p !== "state")
      .map((p) => p.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()));
    expect(Object.keys(args).sort(), command).toEqual(taken.sort());
  }
});
