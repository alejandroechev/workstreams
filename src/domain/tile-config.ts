import type { TerminalConfig, CopilotSessionConfig } from "./types";
import { defaultRootDir, defaultTerminalCommand } from "./platform";

/**
 * Create a JSON config string for a terminal tile.
 *
 * When no command is supplied we fall back to the platform default; on
 * macOS/Linux that is `null`, so no shell is persisted and the backend
 * resolves the user's login shell at spawn time.
 */
export function createTerminalConfig(cwd: string, command?: string): string {
  const resolved = command ?? defaultTerminalCommand() ?? undefined;
  const config: TerminalConfig = {
    cwd,
    ...(resolved ? { command: resolved } : {}),
    process_status: "spawning",
  };
  return JSON.stringify(config);
}

/**
 * Parse a JSON config string into a TerminalConfig object.
 */
export function parseTerminalConfig(configJson: string): TerminalConfig {
  const fallback = (): TerminalConfig => {
    const command = defaultTerminalCommand();
    return { cwd: defaultRootDir(), ...(command ? { command } : {}) };
  };
  if (!configJson || configJson.trim() === "") {
    return fallback();
  }
  try {
    return JSON.parse(configJson) as TerminalConfig;
  } catch {
    return fallback();
  }
}

/**
 * Create a JSON config string for a copilot session tile.
 */
export function createCopilotSessionConfig(
  sessionName: string,
  cwd: string,
  commandTemplate: string = "agency copilot --yolo",
): string {
  const config: CopilotSessionConfig = {
    session_name: sessionName,
    command_template: commandTemplate,
    cwd,
    is_resumed: false,
    created_at: new Date().toISOString(),
  };
  return JSON.stringify(config);
}

/**
 * Parse a copilot session config from JSON.
 */
export function parseCopilotSessionConfig(configJson: string): CopilotSessionConfig {
  try {
    return JSON.parse(configJson) as CopilotSessionConfig;
  } catch {
    return {
      session_name: "unknown",
      command_template: "agency copilot --yolo",
      cwd: defaultRootDir(),
      is_resumed: false,
      created_at: new Date().toISOString(),
    };
  }
}

/**
 * Build the shell command to launch a copilot session.
 * New session: just runs the command template (no --name flag)
 * Resume by ID: uses --resume=<id>
 */
export function buildCopilotCommand(config: CopilotSessionConfig, isResume: boolean): string {
  const configAny = config as unknown as Record<string, unknown>;
  if (isResume && configAny.resume_by_id) {
    return `${config.command_template} --resume=${configAny.resume_by_id}`;
  }
  if (isResume && config.copilot_session_id) {
    return `${config.command_template} --resume=${config.copilot_session_id}`;
  }
  // New session — no flags, just launch
  return config.command_template;
}

const LANGUAGE_MAP: Record<string, string> = {
  // TS / JS
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  // Systems
  rs: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  cs: "csharp",
  csx: "csharp",
  go: "go",
  // JVM
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  groovy: "groovy",
  // Scripting
  py: "python",
  rb: "ruby",
  php: "php",
  pl: "perl",
  lua: "lua",
  r: "r",
  dart: "dart",
  swift: "swift",
  // Shells / configs
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "powershell",
  psm1: "powershell",
  bat: "bat",
  cmd: "bat",
  dockerfile: "dockerfile",
  // Markup / data
  json: "json",
  jsonc: "json",
  json5: "json",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  md: "markdown",
  mdx: "markdown",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  proto: "proto",
  // Plain text
  csv: "plaintext",
  txt: "plaintext",
  log: "plaintext",
  ini: "ini",
  conf: "ini",
};

/**
 * Detect the programming language from a file path extension.
 * Returns a Monaco editor-compatible language identifier.
 */
export function detectLanguage(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  return LANGUAGE_MAP[ext] || "plaintext";
}

/**
 * Detect the Monaco language for a git hook. Hooks are usually extensionless
 * (e.g. `pre-commit`), so we first honour any real extension, then fall back
 * to the shebang line, and finally default to `shell` since the overwhelming
 * majority of git hooks are POSIX shell / bash scripts.
 */
export function detectHookLanguage(name: string, content: string): string {
  if (name.includes(".")) {
    const byExt = detectLanguage(name);
    if (byExt !== "plaintext") return byExt;
  }
  const firstLine = content.split("\n", 1)[0] ?? "";
  if (firstLine.startsWith("#!")) {
    const shebang = firstLine.toLowerCase();
    if (/\b(bash|sh|zsh|dash|ksh)\b/.test(shebang)) return "shell";
    if (/\b(pwsh|powershell)\b/.test(shebang)) return "powershell";
    if (/\bnode\b/.test(shebang)) return "javascript";
    if (/\bpython[0-9.]*\b/.test(shebang)) return "python";
    if (/\b(perl)\b/.test(shebang)) return "perl";
    if (/\b(ruby)\b/.test(shebang)) return "ruby";
  }
  return "shell";
}

/**
 * A tile's new config in its own workstream's state, whether that
 * workstream is on screen or not (a hidden Pair Pilot keeps saving, ADR 051).
 * Returns the same map when nothing matches.
 */
export function withTileConfig<T extends { tiles: Array<{ id: string; config_json: string }> }>(
  states: Map<string, T>,
  workstreamId: string,
  tileId: string,
  configJson: string,
): Map<string, T> {
  const state = states.get(workstreamId);
  if (!state || !state.tiles.some((t) => t.id === tileId)) return states;
  const next = new Map(states);
  next.set(workstreamId, { ...state, tiles: state.tiles.map((t) => (t.id === tileId ? { ...t, config_json: configJson } : t)) });
  return next;
}
