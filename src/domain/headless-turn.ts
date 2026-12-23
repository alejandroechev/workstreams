/**
 * One headless Copilot turn (ADR 046): its argv and how its answer asks for
 * input. The same as `headless_argv` and `needs_input_question` in
 * `periodic_runner.rs`.
 */

export const NEEDS_INPUT_MARKER = "NEEDS INPUT:";

/** Program and argv of a headless run, as `headless_argv` in `periodic_runner.rs` builds them. */
export function headlessArgv(command: string | null | undefined, prompt: string, sessionId: string, firstRun: boolean): { program: string; args: string[] } {
  const template = command?.trim() || "agency copilot --yolo";
  const [program, ...args] = template.split(/\s+/);
  return {
    program,
    args: [...args, "-p", prompt, firstRun ? `--session-id=${sessionId}` : `--resume=${sessionId}`, "--no-ask-user", "--output-format", "json"],
  };
}

/** The question of a needs-input answer, or null (as `needs_input_question` in Rust). */
export function needsInputQuestion(answer: string): string | null {
  const strip = (text: string) => text.replace(/^[\s*_]+/, "");
  const rest = strip(answer);
  if (!rest.startsWith(NEEDS_INPUT_MARKER)) return null;
  return strip(rest.slice(NEEDS_INPUT_MARKER.length)).trimEnd();
}

