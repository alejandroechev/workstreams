/**
 * Workspace path safety for Pair Pilot's tools (ADR 051). Pure string logic
 * (no node:path) so it runs in the WebView; the native writer re-checks.
 */

export class PathError extends Error {}

function segments(p: string): string[] {
  return p.replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
}

/** Normalised workspace-relative display path (forward slashes, no `./`). */
export function normalizeRel(p: string): string {
  const out: string[] = [];
  for (const s of segments(String(p))) {
    if (s === ".." && out.length > 0 && out[out.length - 1] !== "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
}

/** Resolves a workspace-relative path, rejecting anything that escapes the workspace. */
export function resolveInWorkspace(root: string, rel: string): string {
  if (typeof rel !== "string" || rel.trim() === "") throw new PathError("Path must be a non-empty string.");
  if (rel.includes("\0")) throw new PathError("Path contains a NUL byte.");
  const unified = rel.replace(/\\/g, "/");
  if (unified.startsWith("/") || /^[A-Za-z]:\//.test(unified)) {
    throw new PathError(`Path "${rel}" is outside the workspace.`);
  }
  const parts: string[] = [];
  for (const s of segments(unified)) {
    if (s === "..") {
      if (parts.length === 0) throw new PathError(`Path "${rel}" is outside the workspace.`);
      parts.pop();
    } else parts.push(s);
  }
  if (parts.length === 0) throw new PathError(`Path "${rel}" is outside the workspace.`);
  return `${root.replace(/[\\/]+$/, "")}/${parts.join("/")}`;
}

/** The workspace-relative form of an absolute path inside `root`, or null. */
export function relativeTo(root: string, abs: string): string | null {
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = abs.replace(/\\/g, "/");
  if (!a.startsWith(`${r}/`)) return null;
  return a.slice(r.length + 1);
}
