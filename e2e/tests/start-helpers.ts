/**
 * Shared e2e helpers for the Start dialog, which the sidebar's "+" opens
 * (ADR 063): one place to start any workstream.
 */
import { expect, type Page } from "@playwright/test";

export type StartPlace = "repo" | "worktree" | "folder" | "existing";
export type StartWorkMode = "conversation" | "pairing" | "pipeline";

export interface StartWorkstreamOptions {
  /** The repository's (project's) name, as listed in the dialog. Ignored for "folder". */
  repo?: string;
  place?: StartPlace;
  /** For "existing": the worktree's option label (`<branch> · <folder>`). Defaults to the first one. */
  worktree?: string;
  mode?: StartWorkMode;
}

/** Clicks the sidebar's "+" and waits for the Start dialog. */
export async function openStartDialog(page: Page) {
  await page.getByTestId("new-workstream-button").click();
  await expect(page.getByTestId("start-dialog")).toBeVisible();
}

/** Chooses where the dialog's workstream works: the place, then its repository. */
export async function chooseStartPlace(page: Page, place: StartPlace, repo = "Demo") {
  await page.getByTestId("start-place").selectOption(place);
  if (place !== "folder") await page.getByTestId("start-repo").selectOption({ label: repo });
}

/**
 * Starts a workstream from "+". The workstream is named from the goal's first
 * words with the first letter upper-cased (`autoName`), so pass a goal that
 * starts with the name a spec looks for. Defaults: the Demo repository itself,
 * in Conversation mode.
 */
export async function startWorkstream(page: Page, goal: string, options: StartWorkstreamOptions = {}) {
  const { repo = "Demo", place = "repo", worktree, mode = "conversation" } = options;
  await openStartDialog(page);
  await page.getByTestId(`start-work-mode-${mode}`).click();
  await page.getByTestId("start-goal").fill(goal);
  await chooseStartPlace(page, place, repo);
  if (place === "existing" && worktree) await page.getByTestId("start-worktree").selectOption({ label: worktree });
  await expect(page.getByTestId("start-submit")).toBeEnabled();
  await page.getByTestId("start-submit").click();
  await expect(page.getByTestId("start-dialog")).toHaveCount(0);
}
