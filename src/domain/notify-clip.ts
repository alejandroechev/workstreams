/**
 * Bounds a pipeline run's notification text (ADR 064): the Inbox and the phone
 * refuse more than 20 000 characters, so a run never gets close.
 */
export const NOTIFY_MAX = 4000;

export function clip(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}
