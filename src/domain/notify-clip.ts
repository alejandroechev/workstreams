/**
 * Bounds a feature run's notification text (ADR 049): the Inbox and the phone
 * refuse more than 20 000 characters, so a run never gets close (`clip` in
 * feature_runs.rs).
 */
export const NOTIFY_MAX = 4000;

export function clip(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}
