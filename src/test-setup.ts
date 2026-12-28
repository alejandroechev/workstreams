// @test-skip: vitest setup file — runs once per test process, no logic to test
import { configure } from "@testing-library/dom";

// Default asyncUtilTimeout (1s) is too tight for tests that wait on
// lazy-loaded Monaco editors and other dynamic imports under coverage
// instrumentation. Bumping to 10s removes the timing-related flakiness
// without changing test semantics.
configure({ asyncUtilTimeout: 10000 });

// Git runs hooks with GIT_DIR and friends set (always, from a linked worktree).
// Inherited, they point a fixture's `git init` and commits at this repository.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) delete process.env[name];
}
