import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { PipelinesModal } from "../PipelinesModal";
import type { PipelineStatus } from "../../domain/pipeline-inbox";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));

const pipeline = (over: Partial<PipelineStatus> = {}): PipelineStatus => ({
  id: "p1", organization: "skype", project: "SCC", definition_id: 33995, name: "Agency NgcServer Update",
  url: "https://dev.azure.com/skype/SCC/_build?definitionId=33995", mode: "both", branches: "default", default_branch: "main",
  last_result: "failed", last_run_number: "81724709", last_run_url: "https://dev.azure.com/skype/SCC/_build/results?buildId=81724709",
  last_finished_at: "2026-10-26T08:10:44Z", last_checked: "2026-10-26T09:00:00Z", error: null,
  ado_repo: { id: "g", kind: "azure", organization: "skype", project: "SCC", name: "media_components" },
  repos: [{ id: "mc", name: "media_components" }], auto_repos: [{ id: "mc", name: "media_components" }],
  repo_source: "auto", repo_label: "media_components", ...over,
});
const REPOS = [{ id: "mc", name: "media_components" }, { id: "acs", name: "acs_media_sdk" }];

function setup(pipelines: PipelineStatus[] = [pipeline()], overrides: Partial<React.ComponentProps<typeof PipelinesModal>> = {}) {
  const props = {
    pipelines,
    onAdd: vi.fn().mockResolvedValue(undefined),
    onSetMode: vi.fn().mockResolvedValue(undefined),
    onSetBranches: vi.fn().mockResolvedValue(undefined),
    onRemove: vi.fn().mockResolvedValue(undefined),
    onSetRepo: vi.fn().mockResolvedValue(undefined),
    repos: REPOS,
    onClose: vi.fn(),
    ...overrides,
  };
  render(<PipelinesModal {...props} />);
  return props;
}

describe("Pipelines manager", () => {
  it("lists each pipeline with its project, mode, last result and error", () => {
    setup([pipeline(), pipeline({ id: "p2", name: "watchdog", mode: "off", last_result: null, last_run_number: null, last_run_url: null, error: "ADO access denied." })]);
    expect(screen.getByRole("dialog", { name: "Pipelines" })).toBeInTheDocument();
    expect(screen.getByTestId("pipeline-row-p1")).toHaveTextContent("Agency NgcServer Update");
    expect(screen.getByTestId("pipeline-row-p1")).toHaveTextContent("SCC");
    expect(screen.getByTestId("pipeline-mode-p1")).toHaveValue("both");
    expect(screen.getByTestId("pipeline-last-p1")).toHaveTextContent("Failed · #81724709");
    expect(screen.getByTestId("pipeline-last-p2")).toHaveTextContent("No finished runs yet");
    expect(screen.getByTestId("pipeline-error-p2")).toHaveTextContent("ADO access denied.");
    expect(screen.queryByTestId("pipeline-error-p1")).toBeNull();
  });

  it("offers exactly Off, Failures, Successes, Both and Failure report", () => {
    const props = setup();
    const options = [...screen.getByTestId("pipeline-mode-p1").querySelectorAll("option")].map((o) => o.textContent);
    expect(options).toEqual(["Off", "Failures", "Successes", "Both", "Failure report"]);
    fireEvent.change(screen.getByTestId("pipeline-mode-p1"), { target: { value: "failure_report" } });
    expect(props.onSetMode).toHaveBeenCalledWith("p1", "failure_report");
  });

  it("offers Triage only to Failure-report pipelines (US-4)", async () => {
    const onSetTriage = vi.fn().mockResolvedValue(undefined);
    setup([pipeline({ id: "p1", mode: "failure_report", triage: "off" }), pipeline({ id: "p2", mode: "failures" })], { onSetTriage });
    const report = screen.getByTestId("pipeline-triage-p1");
    expect([...report.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["Triage: Off", "Triage: On"]);
    expect(report).toBeEnabled();
    expect(screen.getByTestId("pipeline-triage-p2")).toBeDisabled();
    fireEvent.change(report, { target: { value: "on" } });
    await waitFor(() => expect(onSetTriage).toHaveBeenCalledWith("p1", "on"));
  });

  it("shows a Failure-report pipeline's schedule and edits it, refusing out-of-range values (US-1)", async () => {
    const onSetSchedule = vi.fn().mockResolvedValue(undefined);
    setup([pipeline({ id: "p1", mode: "failure_report", report_schedule: "days:1@09:00", schedule_label: "every day at 09:00" }), pipeline({ id: "p2", mode: "failures" })], { onSetSchedule });
    expect(screen.getByTestId("pipeline-schedule-p1")).toHaveTextContent("every day at 09:00");
    expect(screen.queryByTestId("pipeline-schedule-p2")).toBeNull();
    expect(screen.queryByTestId("pipeline-digest-time")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-schedule-p1"));
    fireEvent.change(screen.getByTestId("pipeline-schedule-kind-p1"), { target: { value: "hours" } });
    fireEvent.change(screen.getByTestId("pipeline-schedule-hours-p1"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("pipeline-schedule-save-p1"));
    expect(await screen.findByTestId("pipeline-schedule-error-p1")).toHaveTextContent("1 to 23");
    expect(onSetSchedule).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("pipeline-schedule-hours-p1"), { target: { value: "4" } });
    fireEvent.click(screen.getByTestId("pipeline-schedule-save-p1"));
    await waitFor(() => expect(onSetSchedule).toHaveBeenCalledWith("p1", "hours:4"));
    await waitFor(() => expect(screen.queryByTestId("pipeline-schedule-editor-p1")).toBeNull());
    fireEvent.click(screen.getByTestId("pipeline-schedule-p1"));
    fireEvent.change(screen.getByTestId("pipeline-schedule-kind-p1"), { target: { value: "days" } });
    fireEvent.change(screen.getByTestId("pipeline-schedule-days-p1"), { target: { value: "20" } });
    fireEvent.click(screen.getByTestId("pipeline-schedule-save-p1"));
    expect(await screen.findByTestId("pipeline-schedule-error-p1")).toHaveTextContent("1 to 14");
    fireEvent.change(screen.getByTestId("pipeline-schedule-kind-p1"), { target: { value: "weekly" } });
    fireEvent.click(screen.getByTestId("pipeline-schedule-day-p1-mon"));
    fireEvent.click(screen.getByTestId("pipeline-schedule-save-p1"));
    expect(await screen.findByTestId("pipeline-schedule-error-p1")).toHaveTextContent("weekday");
    fireEvent.click(screen.getByTestId("pipeline-schedule-day-p1-mon"));
    fireEvent.click(screen.getByTestId("pipeline-schedule-day-p1-thu"));
    fireEvent.click(screen.getByTestId("pipeline-schedule-save-p1"));
    await waitFor(() => expect(onSetSchedule).toHaveBeenLastCalledWith("p1", "weekly:mon,thu@09:00"));
    fireEvent.click(screen.getByTestId("pipeline-schedule-p1"));
    fireEvent.click(screen.getByTestId("pipeline-schedule-cancel-p1"));
    expect(screen.queryByTestId("pipeline-schedule-editor-p1")).toBeNull();
  });

  it("shows the last triage as a chip with its history, opens one and triages now (US-5, US-6, US-8)", async () => {
    const brief = (over: object) => ({ id: "t", status: "no_issue", verdict: "NO_ISSUE", reason: null, question: null, summary: null, automatic: true,
      started_at: "2026-03-02T12:00:00Z", ended_at: "2026-03-02T12:06:00Z", in_inbox: false, workstream_id: null, ...over }) as NonNullable<PipelineStatus["last_triage"]>;
    const done = brief({ id: "t2", summary: "All three failures were the agent pool outage; passed since." });
    const issue = brief({ id: "t1", status: "issue", verdict: "ISSUE", summary: "FooTest broke", in_inbox: true, automatic: false });
    const onOpenTriage = vi.fn().mockResolvedValue(undefined);
    const onShowInbox = vi.fn();
    const onTriageNow = vi.fn().mockResolvedValue(undefined);
    setup([
      pipeline({ id: "p1", mode: "failure_report", triage: "on", last_triage: done, triages: [done, issue] }),
      pipeline({ id: "p2", mode: "failure_report", last_triage: brief({ id: "t3", status: "running", ended_at: null }), triages: [] }),
      pipeline({ id: "p3", mode: "failures", last_triage: brief({ id: "t4", status: "inconclusive", reason: "timed out" }), triages: [] }),
    ], { onOpenTriage, onShowInbox, onTriageNow });
    const chip = screen.getByTestId("pipeline-triage-chip-p1");
    expect(chip).toHaveTextContent(/^No issue · /);
    expect(chip).toHaveAttribute("data-tone", "green");
    expect(screen.getByTestId("pipeline-triage-chip-p2")).toHaveTextContent("Triaging…");
    expect(screen.getByTestId("pipeline-triage-chip-p3")).toHaveAttribute("data-tone", "amber");
    expect(screen.getByTestId("pipeline-triage-now-p2")).toBeDisabled();
    fireEvent.click(chip);
    expect(screen.getByTestId("pipeline-triage-summary-t2")).toHaveTextContent("agent pool outage");
    expect(screen.getByTestId("pipeline-triage-history-p1").querySelectorAll("[data-testid^='pipeline-triage-entry-']")).toHaveLength(2);
    expect(screen.queryByTestId("pipeline-triage-open-t2")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-triage-open-t1"));
    await waitFor(() => expect(onOpenTriage).toHaveBeenCalledWith("t1"));
    fireEvent.click(screen.getByTestId("pipeline-triage-show-t1"));
    expect(onShowInbox).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pipeline-triage-now-p1"));
    await waitFor(() => expect(onTriageNow).toHaveBeenCalledWith("p1"));
  });

  it("sets the automatic-triage cap in the header, refusing values out of range (US-8)", async () => {
    const onSetTriageCap = vi.fn().mockResolvedValue(undefined);
    setup([pipeline()], { triageCap: 10, onSetTriageCap });
    const cap = screen.getByTestId("pipeline-triage-cap");
    expect(cap).toHaveValue(10);
    fireEvent.change(cap, { target: { value: "500" } });
    fireEvent.blur(cap);
    expect(await screen.findByTestId("pipeline-triage-cap-error")).toHaveTextContent("0 to 100");
    fireEvent.change(cap, { target: { value: "4" } });
    fireEvent.keyDown(cap, { key: "Enter" });
    await waitFor(() => expect(onSetTriageCap).toHaveBeenCalledWith(4));
  });

  it("adds a pasted link, clears the field, and shows a refusal without clearing it", async () => {
    const props = setup();
    const input = screen.getByTestId("pipeline-url-input");
    expect(screen.getByTestId("pipeline-add")).toBeDisabled();
    fireEvent.change(input, { target: { value: "https://dev.azure.com/skype/SCC/_build/results?buildId=1" } });
    fireEvent.click(screen.getByTestId("pipeline-add"));
    await waitFor(() => expect(props.onAdd).toHaveBeenCalledWith("https://dev.azure.com/skype/SCC/_build/results?buildId=1"));
    await waitFor(() => expect(input).toHaveValue(""));

    vi.mocked(props.onAdd).mockRejectedValueOnce(new Error("Already watching “Agency NgcServer Update”."));
    fireEvent.change(input, { target: { value: "https://x" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByTestId("pipeline-add-error")).toHaveTextContent("Already watching");
    expect(input).toHaveValue("https://x");
  });

  it("notifies the default branch by default, naming it, and can switch to all branches", async () => {
    const props = setup([pipeline(), pipeline({ id: "p2", name: "watchdog", branches: "all", default_branch: null })]);
    const scope = screen.getByTestId("pipeline-branches-p1");
    expect(scope).toHaveValue("default");
    expect(scope).toHaveTextContent("Default branch (main)");
    expect(screen.getByTestId("pipeline-branches-p2")).toHaveValue("all");
    expect(screen.getByTestId("pipeline-branches-p2")).toHaveTextContent("Default branch");
    fireEvent.change(scope, { target: { value: "all" } });
    await waitFor(() => expect(props.onSetBranches).toHaveBeenCalledWith("p1", "all"));
  });

  it("changes the mode, removes, opens the pipeline and its last run", async () => {
    const props = setup();
    fireEvent.change(screen.getByTestId("pipeline-mode-p1"), { target: { value: "off" } });
    await waitFor(() => expect(props.onSetMode).toHaveBeenCalledWith("p1", "off"));
    fireEvent.click(screen.getByTestId("pipeline-open-p1"));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://dev.azure.com/skype/SCC/_build?definitionId=33995"));
    fireEvent.click(screen.getByTestId("pipeline-last-p1"));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://dev.azure.com/skype/SCC/_build/results?buildId=81724709"));
    fireEvent.click(screen.getByTestId("pipeline-remove-p1"));
    await waitFor(() => expect(props.onRemove).toHaveBeenCalledWith("p1"));
  });

  it("shows an empty state, and closes on Escape and on the backdrop", () => {
    const props = setup([]);
    expect(screen.getByTestId("pipelines-empty")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByTestId("pipelines-backdrop"));
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it("shows a failed mode change or removal", async () => {
    setup([pipeline()], { onRemove: vi.fn().mockRejectedValue(new Error("That pipeline isn't watched")) });
    fireEvent.click(screen.getByTestId("pipeline-remove-p1"));
    expect(await screen.findByRole("alert")).toHaveTextContent("That pipeline isn't watched");
  });

  describe("repo chip", () => {
    it("shows the repo and whether it is automatic, set by you, or not in Workstreams", () => {
      setup([
        pipeline(),
        pipeline({ id: "p2", repos: [{ id: "acs", name: "acs_media_sdk" }], repo_source: "manual", repo_label: "acs_media_sdk" }),
        pipeline({ id: "p3", ado_repo: { id: "e", kind: "azure", organization: "skype", project: "SCC", name: "engaine" }, repos: [], auto_repos: [], repo_label: "SCC/engaine" }),
        pipeline({ id: "p4", repos: [], repo_source: "manual", repo_label: null }),
      ]);
      expect(screen.getByTestId("pipeline-repo-p1")).toHaveTextContent("media_components");
      expect(screen.getByTestId("pipeline-repo-p1")).toHaveTextContent("auto");
      expect(screen.getByTestId("pipeline-repo-p2")).toHaveTextContent("acs_media_sdk");
      expect(screen.getByTestId("pipeline-repo-p2")).toHaveTextContent("set by you");
      expect(screen.getByTestId("pipeline-repo-p3")).toHaveTextContent("SCC/engaine — not in Workstreams");
      expect(screen.getByTestId("pipeline-repo-p4")).toHaveTextContent("No repo");
    });

    it("offers Automatic with ADO's value, every repo, and No repo, and sets the choice", async () => {
      const props = setup([pipeline({ repos: [{ id: "acs", name: "acs_media_sdk" }], repo_source: "manual", repo_label: "acs_media_sdk" })]);
      fireEvent.click(screen.getByTestId("pipeline-repo-p1"));
      const menu = screen.getByTestId("pipeline-repo-menu-p1");
      expect([...menu.querySelectorAll("[role=menuitemradio]")].map((o) => o.textContent)).toEqual([
        "Automatic — media_components", "media_components", "acs_media_sdk", "No repo",
      ]);
      fireEvent.click(screen.getByTestId("pipeline-repo-option-p1-none"));
      await waitFor(() => expect(props.onSetRepo).toHaveBeenCalledWith("p1", "none"));
      expect(screen.queryByTestId("pipeline-repo-menu-p1")).toBeNull();
      fireEvent.click(screen.getByTestId("pipeline-repo-p1"));
      fireEvent.click(screen.getByTestId("pipeline-repo-option-p1-auto"));
      await waitFor(() => expect(props.onSetRepo).toHaveBeenCalledWith("p1", "auto"));
    });

    it("says what Automatic would be when ADO's repo isn't in Workstreams or unknown", () => {
      setup([pipeline({ ado_repo: null, auto_repos: [], repos: [], repo_label: null })]);
      fireEvent.click(screen.getByTestId("pipeline-repo-p1"));
      expect(screen.getByTestId("pipeline-repo-option-p1-auto")).toHaveTextContent("Automatic — not known yet");
    });
  });
});
