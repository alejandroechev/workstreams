/**
 * run_command is for running, testing, inspecting and project tooling (an
 * install, a build, codegen: what they change is shown as steps); every
 * hand-written change goes through type_code / replace_code so the navigator
 * sees it typed (ADR 051).
 * This matcher refuses commands that plainly write files. It is a guard for
 * an honest agent, not a sandbox: the snapshot after each command reports
 * anything that still changed.
 */

/** Commands whose job is to create, change, move or delete files. */
const WRITERS = new Set(["touch", "rm", "rmdir", "mv", "cp", "mkdir", "ln", "truncate", "install", "rsync", "unlink", "shred", "patch", "mkfifo"]);
/** Prefixes that run the next word as the command. */
const WRAPPERS = new Set(["sudo", "env", "command", "exec", "time", "nohup", "xargs", "nice", "builtin", "doas"]);
/** git subcommands that rewrite the working tree. `git mv` is allowed: a move has nothing to type, and it is shown as a step. */
const GIT_WRITERS = new Set(["checkout", "restore", "apply", "reset", "stash", "clean", "rm", "switch", "merge", "rebase", "pull", "am", "cherry-pick", "revert"]);
/** Where output may go without touching the workspace. */
const HARMLESS_TARGETS = /^(\/dev\/null|\/dev\/stdout|\/dev\/stderr|\/dev\/tty)$/;
/** Code that writes files, in an inline script (`node -e`, `python -c`, …). */
const CODE_WRITES =
  /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|write_text|write_bytes|os\.remove|os\.rename|shutil\.\w+)\b|\bopen\([^)]*,\s*['"][wax]b?\+?['"]/;

/** An interpreter given inline code: `node -e`, `python3 -c`, `ruby -e`, or a here-document. */
const INLINE_SCRIPT = /(^|[\s;&|(])(node|nodejs|python3?|ruby|perl|deno|bun)\b[^;&|\n]*(\s(-e|-c|-p|-pe|--eval|--print)\b|\s-\s*<<|<<)/;

/** Drops here-document bodies: their text is data, not shell. */
function stripHeredocBodies(command: string): string {
  const out: string[] = [];
  const pending: string[] = [];
  for (const line of command.split("\n")) {
    if (pending.length > 0) {
      if (line.trim() === pending[0]) pending.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/<<-?\s*(['"]?)([A-Za-z_][\w]*)\1/g)) pending.push(m[2]);
  }
  return out.join("\n");
}

/** Blanks the inside of quoted strings, so `echo "a > b"` reads as `echo "     "`. */
function maskQuotes(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < text.length) {
        out += "  ";
        i++;
      } else if (c === quote) {
        quote = null;
        out += c;
      } else out += c === "\n" ? "\n" : " ";
    } else if (c === "\\" && i + 1 < text.length) {
      out += ` ${text[i + 1] === ";" ? ";" : " "}`;
      i++;
    } else {
      if (c === "'" || c === '"') quote = c;
      out += c;
    }
  }
  return out;
}

function redirectReason(masked: string): string | null {
  for (const m of masked.matchAll(/(\d*|&)?(>>|>\||>)(&)?\s*([^\s;&|()<>]*)/g)) {
    if (m[3]) continue; // `2>&1`, `>&2`: duplicating a stream
    const target = m[4] ?? "";
    if (!HARMLESS_TARGETS.test(target)) return `it redirects output into ${target ? `"${target}"` : "a file"}`;
  }
  return null;
}

function segmentReason(segment: string): string | null {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || WRAPPERS.has(base(words[i])) || (i > 0 && WRAPPERS.has(base(words[i - 1])) && words[i].startsWith("-")))) i++;
  if (i >= words.length) return null;
  const name = base(words[i]);
  const args = words.slice(i + 1);
  if (WRITERS.has(name)) return `it uses ${name}, which creates, changes, moves or deletes files`;
  if (name === "tee" && args.some((a) => !a.startsWith("-") && !HARMLESS_TARGETS.test(a))) return "it uses tee, which writes into a file";
  if (name === "sed" && args.some((a) => a === "--in-place" || a.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(a))) return "it uses sed -i, which edits a file in place";
  if (name === "perl" && args.some((a) => /^-[A-Za-z]*i/.test(a))) return "it uses perl -i, which edits a file in place";
  if (name === "dd" && args.some((a) => a.startsWith("of="))) return "it uses dd with of=, which writes a file";
  if (name === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub && GIT_WRITERS.has(sub)) return `it uses git ${sub}, which rewrites files in the working tree`;
  }
  if (name === "find") {
    const exec = args.findIndex((a) => a === "-exec" || a === "-execdir" || a === "-ok");
    if (args.includes("-delete") || (exec >= 0 && WRITERS.has(base(args[exec + 1] ?? "")))) return "it uses find to delete or change files";
  }
  return null;
}

function base(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/**
 * Why `command` would write files in the workspace, or null when it only runs,
 * tests or inspects. Redirections to /dev/null (and stream duplication such
 * as `2>&1`) are fine.
 */
export function fileWritingReason(command: string): string | null {
  if (INLINE_SCRIPT.test(command) && CODE_WRITES.test(command)) return "it writes files from code";
  const masked = maskQuotes(stripHeredocBodies(command));
  const redirect = redirectReason(masked);
  if (redirect) return redirect;
  for (const segment of masked.split(/\|\||&&|\$\(|[;|&\n()`]/)) {
    const reason = segmentReason(segment);
    if (reason) return reason;
  }
  return null;
}

/** The tool result for a refused command. */
export function refusedCommand(command: string, reason: string): string {
  return `REFUSED: \`${command}\` was NOT run because ${reason}. run_command is for running, testing, inspecting and project tooling (installs, builds, codegen, formatters). Create or change source files with type_code or replace_code, so the navigator watches every change being typed. To move or rename a file use \`git mv\`; you cannot delete files — if that is needed, ask the navigator to do it with ask_navigator.`;
}

/** `git mv` somewhere in the command: its moved files are shown as a step, not warned about. */
export function isGitMove(command: string): boolean {
  return maskQuotes(stripHeredocBodies(command))
    .split(/\|\||&&|\$\(|[;|&\n()`]/)
    .some((segment) => {
      const words = segment.trim().split(/\s+/).filter(Boolean);
      return base(words[0] ?? "") === "git" && words.slice(1).find((a) => !a.startsWith("-")) === "mv";
    });
}
