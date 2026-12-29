import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { PrInboxModal } from "../PrInboxModal";
import type { PrInboxItem, PrInboxSnapshot } from "../../domain/pr-inbox";
import type { PipelineItem } from "../../domain/pipeline-inbox";
import type { AgentMessage } from "../../domain/agent-messages";
import type { DigestRun, PipelineDigest } from "../../domain/pipeline-digest";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));

function event(over: Partial<PrInboxItem> = {}): PrInboxItem {
  return {
    id: "n",
    project_id: "p",
    repo_name: "Repo",
    pr_id: 42,
    kind: "assigned",
    title: "Fix race",
    summary: "Assigned to you as reviewer",
    author: "Author",
    url: "https://dev.azure.com/o/p/_git/r/pullrequest/42",
    is_read: false,
    discovered_at: "2026-01-01T00:00:00Z",
    subject: "Author",
    outcome: "",
    ...over,
  };
}

const snapshot: PrInboxSnapshot = {
  items: [event()],
  repos: [{
    project_id: "p", repo_name: "Repo", enabled: true, mode: "both",
    last_checked: null, error: "Run az login", workstream_id: "ws-prs",
  }],
};

describe("Inbox, pull requests", () => {
  it("shows assignments and connection errors, opens ADO and marks read", async () => {
    const onRead = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<PrInboxModal snapshot={snapshot} error={null} loading={false} onRead={onRead} onClose={onClose} />);
    expect(screen.getByText("Run az login")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "#42 Fix race" }));
    await waitFor(() => expect(onRead).toHaveBeenCalledWith("n", true));
    expect(openUrl).toHaveBeenCalledWith(snapshot.items[0].url);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("offers to review an open PR, not a closed one (ADR 069)", () => {
    const onReviewPr = vi.fn();
    const props = { error: null, loading: false, onRead: vi.fn(), onClose: vi.fn(), onReviewPr };
    const { rerender } = render(<PrInboxModal snapshot={snapshot} {...props} />);
    fireEvent.click(screen.getByTestId("pr-review-p-42"));
    expect(onReviewPr).toHaveBeenCalledWith(snapshot.items[0].url);
    rerender(<PrInboxModal snapshot={{ ...snapshot, items: [event({ id: "c", kind: "closed" }), event()] }} {...props} />);
    expect(screen.queryByTestId("pr-review-p-42")).toBeNull();
  });

  it("can mark unread and reports failed writes and browser opens", async () => {
    const onRead = vi.fn().mockRejectedValue(new Error("Write failed"));
    render(<PrInboxModal snapshot={{ ...snapshot, items: [event({ is_read: true })] }}
      error={null} loading={false} onRead={onRead} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "With read" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark unread" }));
    await waitFor(() => expect(screen.getByText("Write failed")).toBeInTheDocument());
    expect(onRead).toHaveBeenCalledWith("n", false);
    vi.mocked(openUrl).mockRejectedValueOnce(new Error("Browser failed"));
    fireEvent.click(screen.getByRole("button", { name: "#42 Fix race" }));
    await waitFor(() => expect(screen.getByText("Browser failed")).toBeInTheDocument());
  });

  it("distinguishes loading, read failure and a genuinely empty inbox", () => {
    const props = { snapshot: { items: [], repos: [] }, onRead: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<PrInboxModal {...props} loading error={null} />);
    expect(screen.getByText("Loading inbox...")).toBeInTheDocument();
    rerender(<PrInboxModal {...props} loading={false} error="Read failed" />);
    expect(screen.getByText("Read failed")).toBeInTheDocument();
    expect(screen.queryByText("No notifications yet.")).not.toBeInTheDocument();
    rerender(<PrInboxModal {...props} loading={false} error={null} />);
    expect(screen.getByText("No notifications yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close inbox" }));
    expect(props.onClose).toHaveBeenCalled();
  });

  describe("chrome consistent with the repo manager", () => {
    it("uses the shared backdrop and panel shell", () => {
      render(<PrInboxModal snapshot={snapshot} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      expect(screen.getByTestId("pr-inbox-backdrop")).toHaveStyle({ background: "rgba(0,0,0,0.5)" });
      expect(screen.getByTestId("pr-inbox-panel")).toHaveStyle({
        background: "#1e1e2e",
        border: "1px solid #313244",
      });
    });

    it("closes on backdrop click but not on a click inside the panel", () => {
      const onClose = vi.fn();
      render(<PrInboxModal snapshot={snapshot} error={null} loading={false} onRead={vi.fn()} onClose={onClose} />);
      fireEvent.click(screen.getByTestId("pr-inbox-panel"));
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("pr-inbox-backdrop"));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("summarises unread and total counts in the header subtitle", () => {
      render(<PrInboxModal snapshot={snapshot} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("1 unread of 1 notification");
    });

    it("pluralises the subtitle and counts only unread items", () => {
      const two = { ...snapshot, items: [event(), event({ id: "n2", pr_id: 43, is_read: true })] };
      render(<PrInboxModal snapshot={two} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("1 unread of 2 notifications");
    });

    it("names the repo's watch mode alongside its last check", () => {
      render(<PrInboxModal snapshot={snapshot} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      expect(screen.getByText(/Both · waiting for first successful check/)).toBeInTheDocument();
    });
  });

  /**
   * A PR that gets three comments and a failed build is one thing happening,
   * not four. Flat rows buried the PR identity and made "I have dealt with
   * this" a four-click operation.
   */
  describe("grouping a PR's events", () => {
    const busy: PrInboxSnapshot = {
      repos: snapshot.repos,
      items: [
        event({ id: "a", kind: "assigned", discovered_at: "2026-01-01T00:00:00Z", is_read: true }),
        event({ id: "b", kind: "comment", summary: "Dev commented: needs a test", discovered_at: "2026-01-03T00:00:00Z" }),
        event({ id: "c", kind: "policy", summary: "CI build failed", discovered_at: "2026-01-02T00:00:00Z" }),
        event({ id: "d", pr_id: 7, title: "Other PR", kind: "vote", summary: "Dev approved", discovered_at: "2026-01-04T00:00:00Z" }),
      ],
    };

    it("collects every event for a PR under one entry, newest first", () => {
      render(<PrInboxModal snapshot={busy} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "With read" }));
      const group = screen.getByTestId("pr-group-p-42");
      const rows = within(group).getAllByRole("listitem");
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "pr-notification-b",
        "pr-notification-c",
        "pr-notification-a",
      ]);
      expect(within(group).getByText("Build gate")).toBeInTheDocument();
      expect(within(group).getByText("CI build failed")).toBeInTheDocument();
    });

    it("orders PRs by their most recent event", () => {
      render(<PrInboxModal snapshot={busy} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      const groups = screen.getAllByTestId(/^pr-group-/);
      expect(groups.map((g) => g.getAttribute("data-testid"))).toEqual([
        "pr-group-p-7",
        "pr-group-p-42",
      ]);
    });

    it("marks a whole PR read in one click, touching only what needs it", async () => {
      const onRead = vi.fn().mockResolvedValue(undefined);
      render(<PrInboxModal snapshot={busy} error={null} loading={false} onRead={onRead} onClose={vi.fn()} />);
      const group = screen.getByTestId("pr-group-p-42");
      expect(group).toHaveAttribute("data-unread", "true");
      fireEvent.click(within(group).getByRole("button", { name: "Mark read" }));
      await waitFor(() => expect(onRead).toHaveBeenCalledTimes(2));
      expect(onRead.mock.calls.map(([id]) => id).sort()).toEqual(["b", "c"]);
    });

    it("still allows dismissing a single event", async () => {
      const onRead = vi.fn().mockResolvedValue(undefined);
      render(<PrInboxModal snapshot={busy} error={null} loading={false} onRead={onRead} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Mark read: Dev commented: needs a test" }));
      await waitFor(() => expect(onRead).toHaveBeenCalledWith("b", true));
    });

    it("opening the PR clears its unread events but not the ones already read", async () => {
      const onRead = vi.fn().mockResolvedValue(undefined);
      render(<PrInboxModal snapshot={busy} error={null} loading={false} onRead={onRead} onClose={vi.fn()} />);
      const group = screen.getByTestId("pr-group-p-42");
      fireEvent.click(within(group).getByRole("button", { name: "#42 Fix race" }));
      await waitFor(() => expect(onRead).toHaveBeenCalledTimes(2));
      expect(onRead.mock.calls.every(([, read]) => read === true)).toBe(true);
    });
  });
  /**
   * Read notifications are history. Leaving them in the default view buried
   * the one new comment under every PR already dealt with.
   */
  describe("hiding read notifications", () => {
    const mixed: PrInboxSnapshot = {
      repos: snapshot.repos,
      items: [
        event({ id: "old", kind: "assigned", is_read: true }),
        event({ id: "new", kind: "comment", summary: "Dev: needs a test" }),
        event({ id: "done", pr_id: 7, title: "Settled PR", kind: "vote", summary: "Dev approved", is_read: true }),
      ],
    };

    it("shows only unread events by default and drops PRs with nothing unread", () => {
      render(<PrInboxModal snapshot={mixed} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      expect(screen.getByRole("button", { name: "Unread" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("pr-notification-new")).toBeInTheDocument();
      expect(screen.queryByTestId("pr-notification-old")).not.toBeInTheDocument();
      expect(screen.queryByTestId("pr-group-p-7")).not.toBeInTheDocument();
    });

    it("reveals read notifications when switched to All, and hides them again", () => {
      render(<PrInboxModal snapshot={mixed} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "With read" }));
      expect(screen.getByRole("button", { name: "With read" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("pr-notification-old")).toBeInTheDocument();
      expect(screen.getByTestId("pr-group-p-7")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Unread" }));
      expect(screen.queryByTestId("pr-group-p-7")).not.toBeInTheDocument();
    });

    it("says the inbox is caught up rather than empty when everything is read", () => {
      const read = { ...mixed, items: mixed.items.map((item) => ({ ...item, is_read: true })) };
      render(<PrInboxModal snapshot={read} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
      expect(screen.getByTestId("pr-inbox-caught-up")).toHaveTextContent("No unread notifications. 3 read hidden.");
      expect(screen.queryByText("No notifications yet.")).not.toBeInTheDocument();
    });
  });

  describe("muting events", () => {
    const gate = event({ id: "g", kind: "policy", summary: "Comment requirements passed", subject: "Comment requirements", outcome: "approved" });

    it("mutes events like one, saying exactly which", async () => {
      const onMute = vi.fn().mockResolvedValue(undefined);
      render(<PrInboxModal snapshot={{ ...snapshot, items: [gate] }} error={null} loading={false}
        onRead={vi.fn()} onClose={vi.fn()} onMute={onMute} />);
      fireEvent.click(screen.getByRole("button", { name: 'Stop tracking: Build gate "Comment requirements" passed' }));
      await waitFor(() => expect(onMute).toHaveBeenCalledWith("g"));
    });

    it("offers no mute for an event that can't be matched", () => {
      render(<PrInboxModal snapshot={{ ...snapshot, items: [event({ subject: "" })] }} error={null} loading={false}
        onRead={vi.fn()} onClose={vi.fn()} onMute={vi.fn()} />);
      expect(screen.queryByRole("button", { name: /^Stop tracking/ })).toBeNull();
    });

    it("offers Stop tracking only for a repo a PR reviews thread is configured in", () => {
      const off = { ...snapshot, items: [gate], repos: [{ ...snapshot.repos[0], workstream_id: null }] };
      render(<PrInboxModal snapshot={off} error={null} loading={false}
        onRead={vi.fn()} onClose={vi.fn()} onMute={vi.fn()} />);
      expect(screen.queryByRole("button", { name: /^Stop tracking/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Muted/ })).toBeNull();
    });

    it("opens a repo's PR reviews thread, where its mutes are", () => {
      const onOpenWorkstream = vi.fn();
      render(<PrInboxModal snapshot={{ ...snapshot, items: [gate] }} error={null} loading={false}
        onRead={vi.fn()} onClose={vi.fn()} onOpenWorkstream={onOpenWorkstream} />);
      fireEvent.click(screen.getByTestId("pr-repo-thread-p"));
      expect(onOpenWorkstream).toHaveBeenCalledWith("ws-prs");
    });

    it("reports a failed mute", async () => {
      render(<PrInboxModal snapshot={{ ...snapshot, items: [gate] }} error={null} loading={false}
        onRead={vi.fn()} onClose={vi.fn()} onMute={vi.fn().mockRejectedValue(new Error("Mute failed"))} />);
      fireEvent.click(screen.getByRole("button", { name: /^Stop tracking/ }));
      await waitFor(() => expect(screen.getByText("Mute failed")).toBeInTheDocument());
    });
  });
});

describe("Inbox, pipelines (ADR 038)", () => {
  const run = (over: Partial<PipelineItem>): PipelineItem => ({
    id: "r", pipeline_id: "w", pipeline_name: "agency_pipeline_watchdog", project: "SCC", run_id: 81746328,
    run_number: "81746328", result: "failed", branch: "main", trigger: "Scheduled",
    finished_at: "2026-10-26T19:08:00Z", url: "https://dev.azure.com/skype/SCC/_build/results?buildId=81746328",
    is_read: false, discovered_at: "2026-10-26T19:09:00Z", ...over,
  });
  const both: PrInboxSnapshot = {
    ...snapshot,
    pipelines: [],
    pipeline_items: [
      run({ id: "r2" }),
      run({ id: "r1", run_id: 81723251, run_number: "81723251", finished_at: "2026-10-26T07:06:00Z" }),
      run({ id: "n1", pipeline_id: "n", pipeline_name: "Agency NgcServer Update", run_id: 1, run_number: "20261026.1", result: "succeeded",
        branch: "master", trigger: "Manual · Ana", finished_at: "2026-10-26T08:10:00Z" }),
    ],
  };
  const renderInbox = (over: Partial<React.ComponentProps<typeof PrInboxModal>> = {}) => {
    const onRead = vi.fn().mockResolvedValue(undefined);
    render(<PrInboxModal snapshot={both} error={null} loading={false} onRead={onRead} onClose={vi.fn()} {...over} />);
    return { onRead };
  };

  it("names each pipeline's repo, when it has one", () => {
    renderInbox({ snapshot: { ...both, pipeline_items: [run({ id: "r2", repo: "media_components" }), run({ id: "n1", pipeline_id: "n", repo: null })] } });
    expect(screen.getByTestId("pipeline-group-repo-w")).toHaveTextContent("media_components");
    expect(screen.queryByTestId("pipeline-group-repo-n")).toBeNull();
  });

  it("is the Inbox: pull requests and pipelines in their own sections", () => {
    renderInbox();
    expect(screen.getByRole("dialog", { name: "Inbox" })).toBeInTheDocument();
    expect(screen.queryByText(/PR inbox/)).not.toBeInTheDocument();
    expect(screen.getByTestId("inbox-section-prs")).toHaveTextContent("Pull requests");
    const pipelines = screen.getByTestId("inbox-section-pipelines");
    expect(pipelines).toHaveTextContent("Pipelines");
    // Grouped by pipeline, the one with the newest run first, its runs newest first.
    const groups = within(pipelines).getAllByTestId(/^pipeline-group-/).map((g) => g.getAttribute("data-testid"));
    expect(groups).toEqual(["pipeline-group-w", "pipeline-group-n"]);
    const runs = within(screen.getByTestId("pipeline-group-w")).getAllByTestId(/^pipeline-notification-/).map((r) => r.getAttribute("data-testid"));
    expect(runs).toEqual(["pipeline-notification-r2", "pipeline-notification-r1"]);
    const row = screen.getByTestId("pipeline-notification-n1");
    for (const text of ["Succeeded", "#20261026.1", "master", "Manual · Ana"]) expect(row).toHaveTextContent(text);
    expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("4 unread of 4 notifications");
  });

  it("filters by kind and by read state", () => {
    renderInbox({ snapshot: { ...both, pipeline_items: [...both.pipeline_items!, run({ id: "old", is_read: true, run_id: 5, finished_at: "2026-10-20T00:00:00Z" })] } });
    fireEvent.click(screen.getByRole("button", { name: "Pipelines" }));
    expect(screen.queryByTestId("inbox-section-prs")).not.toBeInTheDocument();
    expect(screen.getByTestId("inbox-section-pipelines")).toBeInTheDocument();
    expect(screen.queryByTestId("pipeline-notification-old")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "With read" }));
    expect(screen.getByTestId("pipeline-notification-old")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Pull requests" }));
    expect(screen.queryByTestId("inbox-section-pipelines")).not.toBeInTheDocument();
    expect(screen.getByTestId("inbox-section-prs")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByTestId("inbox-section-pipelines")).toBeInTheDocument();
  });

  it("opens a run in ADO and marks it read; marks read and unread without opening", async () => {
    const { onRead } = renderInbox();
    fireEvent.click(screen.getByTestId("pipeline-open-r2"));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://dev.azure.com/skype/SCC/_build/results?buildId=81746328"));
    await waitFor(() => expect(onRead).toHaveBeenCalledWith("r2", true));
    fireEvent.click(screen.getByRole("button", { name: /^Read: agency_pipeline_watchdog #81723251/ }));
    await waitFor(() => expect(onRead).toHaveBeenCalledWith("r1", true));
  });

  it("explains an empty Pipelines section, and has no Pipelines dialog any more", () => {
    renderInbox({ snapshot: { ...snapshot, pipelines: [], pipeline_items: [] } });
    expect(screen.queryByTestId("inbox-pipelines-open")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Pipelines" }));
    expect(screen.getByTestId("inbox-pipelines-empty")).toHaveTextContent("ADO pipeline watch thread");
  });

  it("still opens a run's investigation made before triage, and offers no Triage now", () => {
    const onOpenWorkstream = vi.fn();
    renderInbox({ onOpenWorkstream, snapshot: { ...both, pipeline_items: [run({ id: "r2", investigation: "ws-9" }), run({ id: "r3", run_id: 3 })] } });
    const button = screen.getByTestId("pipeline-investigate-r2");
    expect(button).toHaveTextContent("Open investigation");
    fireEvent.click(button);
    expect(onOpenWorkstream).toHaveBeenCalledWith("ws-9");
    expect(screen.queryByText("Triage now")).toBeNull();
    expect(screen.queryByTestId("pipeline-investigate-r3")).toBeNull();
  });

  it("shows a pipeline whose check failed", () => {
    renderInbox({ snapshot: { ...both, pipelines: [{
      id: "w", organization: "skype", project: "SCC", definition_id: 1, name: "agency_pipeline_watchdog", url: "u", default_branch: null,
      last_result: null, last_run_number: null, last_run_url: null, last_finished_at: null, last_checked: null, error: "ADO access denied.",
      ado_repo: null, repo_label: null, threads: ["ws-1"],
    }] } });
    expect(screen.getByTestId("pipeline-check-error-w")).toHaveTextContent("agency_pipeline_watchdog: ADO access denied.");
  });
});

describe("Inbox caught-up message with pipeline runs", () => {
  const run = (id: string, is_read: boolean): PipelineItem => ({
    id, pipeline_id: "w", pipeline_name: "watchdog", project: "SCC", run_id: id.length, run_number: id, result: "failed",
    branch: "main", trigger: "Scheduled", finished_at: "2026-10-26T19:08:00Z", url: "u", is_read, discovered_at: "2026-10-26T19:09:00Z",
  });

  it("doesn't claim everything is read while pipeline runs are unread", () => {
    render(<PrInboxModal snapshot={{ items: [], repos: [], pipelines: [], pipeline_items: [run("a", false), run("bb", false)] }}
      error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByTestId("pr-inbox-caught-up")).not.toBeInTheDocument();
  });

  it("counts read runs as hidden when everything is read, and says nothing in the With read view", () => {
    render(<PrInboxModal snapshot={{ items: [event({ is_read: true })], repos: snapshot.repos, pipelines: [], pipeline_items: [run("a", true)] }}
      error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId("pr-inbox-caught-up")).toHaveTextContent("No unread notifications. 2 read hidden.");
    fireEvent.click(screen.getByRole("button", { name: "With read" }));
    expect(screen.queryByTestId("pr-inbox-caught-up")).not.toBeInTheDocument();
  });

  it("counts only the selected kind", () => {
    render(<PrInboxModal snapshot={{ items: [event({ is_read: false })], repos: snapshot.repos, pipelines: [], pipeline_items: [run("a", true)] }}
      error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Pipelines" }));
    // The unread PR is in another kind: only the read run is hidden here.
    expect(screen.getByTestId("pr-inbox-caught-up")).toHaveTextContent("No unread notifications. 1 read hidden.");
    expect(screen.queryByTestId("inbox-pipelines-empty")).not.toBeInTheDocument();
  });
});

describe("sync server alerts in the Inbox", () => {
  const syncEvent = (id: string, is_read: boolean, event: "started" | "resolved" = "started") => ({
    id, kind: "unreachable", event, at: Date.parse("2026-10-30T12:00:00Z"), message: `Sync server unreachable ${id}`, hint: "Check the VPS", is_read,
  });

  it("lists them with their hint, counts them as unread, and marks them read", async () => {
    const onSyncRead = vi.fn(async () => {});
    render(<PrInboxModal snapshot={{ ...snapshot, items: [] }} error={null} loading={false} onRead={vi.fn()} onClose={vi.fn()}
      syncEvents={[syncEvent("a", false), syncEvent("b", true, "resolved")]} onSyncRead={onSyncRead} />);
    expect(screen.getByTestId("inbox-section-sync")).toBeInTheDocument();
    expect(screen.getByTestId("sync-event-a")).toBeInTheDocument();
    expect(screen.queryByTestId("sync-event-b")).toBeNull();
    expect(screen.getByTestId("sync-event-hint-a")).toHaveTextContent("Check the VPS");
    expect(screen.getByText(/1 unread of 2 notifications/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Read: Sync server unreachable a" }));
    await waitFor(() => expect(onSyncRead).toHaveBeenCalledWith("a", true));
    fireEvent.click(screen.getByTestId("inbox-kind-prs"));
    expect(screen.queryByTestId("inbox-section-sync")).toBeNull();
  });
});

describe("Inbox, agent messages (ADR 041)", () => {
  const message = (over: Partial<AgentMessage>): AgentMessage => ({
    id: "m1", workstream_id: "w1", workstream_name: "Bench", tile_id: "t1", level: "done", title: "Benchmarks finished",
    body: "## Results\n\n- p95: 38 → 21 ms\n- p99: 61 → 40 ms\n\n`bench/out.md`", is_read: false,
    created_at: "2026-11-09T16:41:00Z", available: true, ...over,
  });
  const withMessages = (messages: AgentMessage[]): PrInboxSnapshot => ({ ...snapshot, agent_messages: messages });
  const renderInbox = (over: Partial<React.ComponentProps<typeof PrInboxModal>> = {}) => {
    const onRead = vi.fn().mockResolvedValue(undefined);
    const onOpenAgentMessage = vi.fn();
    render(<PrInboxModal snapshot={withMessages([message({}), message({ id: "m2", workstream_id: "w2", workstream_name: "Investigate", level: "needs-you", title: "Root cause found", created_at: "2026-11-09T15:58:00Z" })])}
      error={null} loading={false} onRead={onRead} onOpenAgentMessage={onOpenAgentMessage} onClose={vi.fn()} {...over} />);
    return { onRead, onOpenAgentMessage };
  };

  it("shows agent messages first, grouped by workstream, with level, title, a two-line preview and time", () => {
    renderInbox();
    const sections = screen.getAllByTestId(/^inbox-section-/).map((s) => s.getAttribute("data-testid"));
    expect(sections[0]).toBe("inbox-section-agents");
    expect(sections[1]).toBe("inbox-section-prs");
    const groups = within(screen.getByTestId("inbox-section-agents")).getAllByTestId(/^agent-group-/);
    expect(groups.map((g) => g.textContent)).toEqual([expect.stringContaining("Bench"), expect.stringContaining("Investigate")]);
    const row = screen.getByTestId("agent-message-m1");
    for (const text of ["Done", "Benchmarks finished"]) expect(row).toHaveTextContent(text);
    expect(within(row).getAllByTestId("agent-message-preview-line").map((l) => l.textContent)).toEqual(["Results", "p95: 38 → 21 ms"]);
    expect(screen.getByTestId("agent-message-m2")).toHaveTextContent("Needs you");
    expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("3 unread of 3 notifications");
  });

  it("expands the full body in place without opening or marking it read", () => {
    const { onRead, onOpenAgentMessage } = renderInbox();
    expect(screen.queryByTestId("agent-message-body-m1")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-message-expand-m1"));
    const body = screen.getByTestId("agent-message-body-m1");
    expect(within(body).getByRole("heading", { name: "Results" })).toBeInTheDocument();
    expect(within(body).getAllByRole("listitem")).toHaveLength(2);
    expect(onRead).not.toHaveBeenCalled();
    expect(onOpenAgentMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("agent-message-expand-m1"));
    expect(screen.queryByTestId("agent-message-body-m1")).toBeNull();
  });

  it("opens the sending session on click, and can't when it is gone", () => {
    const { onOpenAgentMessage } = renderInbox({ snapshot: withMessages([message({}), message({ id: "gone", available: false })]) });
    fireEvent.click(screen.getByTestId("agent-message-open-m1"));
    expect(onOpenAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "m1" }));
    expect(screen.getByTestId("agent-message-open-gone")).toBeDisabled();
    expect(screen.getByTestId("agent-message-gone-gone")).toHaveTextContent("The workstream no longer exists");
  });

  it("filters to agent messages only, and no longer shows the long description", async () => {
    const { onRead } = renderInbox();
    expect(screen.queryByText(/ADO activity on the PRs each repo watches/)).toBeNull();
    fireEvent.click(screen.getByTestId("inbox-kind-agents"));
    expect(screen.getAllByTestId(/^inbox-section-/).map((s) => s.getAttribute("data-testid"))).toEqual(["inbox-section-agents"]);
    fireEvent.click(screen.getByRole("button", { name: "Read: Benchmarks finished" }));
    await waitFor(() => expect(onRead).toHaveBeenCalledWith("m1", true));
  });
});

describe("Inbox, daily digests (ADR 045)", () => {
  const run = (id: number, over: Partial<DigestRun> = {}): DigestRun => ({
    run_id: id, run_number: `2026.${id}`, branch: "main", trigger: "Scheduled", finished_at: "2026-03-01T13:00:00Z",
    commit: `sha${id}`, url: `https://dev.azure.com/skype/SCC/_build/results?buildId=${id}`, step: `Step ${id}`,
    step_state: "fetched", investigation: null, ...over,
  });
  const digest = (over: Partial<PipelineDigest> = {}): PipelineDigest => ({
    id: "d1", pipeline_id: "p1", pipeline_name: "CI-Main", project: "SCC", organization: "skype", repo: "media_components",
    window_start: "2026-03-01T12:00:00Z", window_end: "2026-03-02T12:00:00Z", period: "last 24 h", total: 12, failed: 5, state: "still_failing",
    runs: [run(12), run(10), run(8, { step: null, step_state: "not_fetched" }), run(5), run(3)],
    is_read: false, created_at: "2026-03-02T12:00:00Z", investigation: null, ...over,
  });
  const base: PrInboxSnapshot = { items: [], repos: [], pipeline_digests: [
    digest(), digest({ id: "d2", pipeline_id: "p2", pipeline_name: "Deploy-PPE", total: 6, failed: 1, state: "passed_since", runs: [run(22)] }),
  ] };

  it("shows each digest with its counts, state and last failed run, each one unread", async () => {
    const onRead = vi.fn().mockResolvedValue(undefined);
    render(<PrInboxModal snapshot={base} error={null} loading={false} onRead={onRead} onClose={() => {}} />);
    expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("2 unread of 2 notifications");
    expect(screen.getByTestId("pipeline-digest-counts-d1")).toHaveTextContent("5 of 12 failed");
    expect(screen.getByTestId("pipeline-digest-state-d1")).toHaveTextContent("Still failing");
    expect(screen.getByTestId("pipeline-digest-state-d2")).toHaveTextContent("Passed since");
    fireEvent.click(screen.getByTestId("pipeline-digest-last-d1"));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://dev.azure.com/skype/SCC/_build/results?buildId=12"));
    await waitFor(() => expect(onRead).toHaveBeenCalledWith("d1", true));
  });

  it("expands into its failed runs with number, branch, time, link and failing step, titled with its period", () => {
    const onOpenWorkstream = vi.fn();
    const old = { ...base, pipeline_digests: [digest({ runs: [run(12, { investigation: "ws-old" }), run(10), run(8, { step: null, step_state: "not_fetched" }), run(5), run(3)] }), base.pipeline_digests![1]] };
    render(<PrInboxModal snapshot={old} error={null} loading={false} onRead={vi.fn()} onOpenWorkstream={onOpenWorkstream} onClose={() => {}} />);
    expect(screen.getByTestId("pipeline-digest-title-d1")).toHaveTextContent("Failure report — CI-Main · last 24 h");
    expect(screen.queryByTestId("pipeline-digest-runs-d1")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-digest-expand-d1"));
    const rows = within(screen.getByTestId("pipeline-digest-runs-d1")).getAllByRole("listitem");
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent("#2026.12");
    expect(rows[0]).toHaveTextContent("main");
    expect(rows[0]).toHaveTextContent("Step 12");
    expect(rows[2]).toHaveTextContent("step not fetched");
    fireEvent.click(within(rows[0]).getByTestId("pipeline-investigate-drun:d1:12"));
    expect(onOpenWorkstream).toHaveBeenCalledWith("ws-old");
    expect(within(rows[1]).queryByRole("button", { name: /Investigate|Triage/ })).toBeNull();
    expect(screen.queryByTestId("pipeline-triage-now-d1")).toBeNull();
  });

  it("shows Issue found and Triage inconclusive entries, each unread, with the report collapsed, to fix or open in their thread (US-9)", async () => {
    const onFixTriage = vi.fn().mockResolvedValue(undefined);
    const onOpenWorkstream = vi.fn();
    const onRead = vi.fn().mockResolvedValue(undefined);
    const entry = (over: object) => ({
      id: "t1", status: "issue", verdict: "ISSUE", reason: null, question: null, summary: "Unit test FooTest broke in commit abc123",
      automatic: true, started_at: "2026-03-02T12:00:00Z", ended_at: "2026-03-02T12:10:00Z", in_inbox: true, workstream_id: null,
      pipeline_id: "p1", pipeline_name: "CI-Main", session_id: "S", is_read: false, report: digest(), thread_id: "thread-1", ...over,
    }) as NonNullable<PrInboxSnapshot["pipeline_triages"]>[number];
    const snapshot: PrInboxSnapshot = { items: [], repos: [], pipeline_triages: [
      entry({}), entry({ id: "t2", status: "inconclusive", verdict: null, summary: null, reason: "The agent needs input to decide", question: "Is FooTest Linux-only?", thread_id: null }),
    ] };
    render(<PrInboxModal snapshot={snapshot} error={null} loading={false} onRead={onRead} onFixTriage={onFixTriage} onOpenWorkstream={onOpenWorkstream} onClose={() => {}} />);
    expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("2 unread of 2 notifications");
    expect(screen.getByTestId("pipeline-triage-title-t1")).toHaveTextContent("Issue found — CI-Main");
    expect(screen.getByTestId("pipeline-triage-summary-t1")).toHaveTextContent("FooTest broke");
    expect(screen.getByTestId("pipeline-triage-title-t2")).toHaveTextContent("Triage inconclusive — CI-Main");
    expect(screen.getByTestId("pipeline-triage-reason-t2")).toHaveTextContent("The agent needs input to decide: Is FooTest Linux-only?");
    expect(screen.getByTestId("pipeline-digest-counts-t1")).toHaveTextContent("5 of 12 failed");
    expect(screen.queryByTestId("pipeline-digest-runs-t1")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-digest-expand-t1"));
    expect(within(screen.getByTestId("pipeline-digest-runs-t1")).getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getByTestId("pipeline-triage-fix-t1")).toHaveTextContent("Fix in a new workstream");
    expect(screen.queryByTestId("pipeline-triage-fix-t2")).toBeNull();
    expect(screen.queryByTestId("pipeline-triage-thread-t2")).toBeNull();
    expect(screen.queryByText("Open in new workstream")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-triage-fix-t1"));
    await waitFor(() => expect(onFixTriage).toHaveBeenCalledWith(expect.objectContaining({ id: "t1", thread_id: "thread-1" })));
    fireEvent.click(screen.getByTestId("pipeline-triage-thread-t1"));
    expect(onOpenWorkstream).toHaveBeenCalledWith("thread-1");
    fireEvent.click(screen.getByRole("button", { name: "Read: Issue found — CI-Main" }));
    await waitFor(() => expect(onRead).toHaveBeenCalledWith("t1", true));
  });

  it("shows why a fix could not start", async () => {
    const entry = { id: "t1", status: "issue", verdict: "ISSUE", reason: null, question: null, summary: "Broke", automatic: true,
      started_at: "2026-03-02T12:00:00Z", ended_at: null, in_inbox: true, workstream_id: null, pipeline_id: "p1", pipeline_name: "CI-Main",
      session_id: "S", is_read: false, report: digest(), thread_id: "thread-1" } as NonNullable<PrInboxSnapshot["pipeline_triages"]>[number];
    render(<PrInboxModal snapshot={{ items: [], repos: [], pipeline_triages: [entry] }} error={null} loading={false} onRead={vi.fn()}
      onFixTriage={vi.fn().mockRejectedValue(new Error("No repository matches"))} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId("pipeline-triage-fix-t1"));
    expect(await screen.findByText(/No repository matches/)).toBeInTheDocument();
  });

  it("hides read digests until With read, and filters to Pipelines", () => {
    render(<PrInboxModal snapshot={{ ...base, pipeline_digests: [digest({ is_read: true })] }} error={null} loading={false} onRead={vi.fn()} onClose={() => {}} />);
    expect(screen.queryByTestId("pipeline-digest-d1")).toBeNull();
    fireEvent.click(screen.getByTestId("pr-inbox-filter-all"));
    fireEvent.click(screen.getByTestId("inbox-kind-pipelines"));
    expect(screen.getByTestId("pipeline-digest-d1")).toBeInTheDocument();
  });
});

describe("Inbox, Mute all (ADR 045)", () => {
  const base: PrInboxSnapshot = { items: [event()], repos: [] };

  it("mutes until turned off, or until a chosen time", async () => {
    const onSetMute = vi.fn().mockResolvedValue(undefined);
    render(<PrInboxModal snapshot={base} error={null} loading={false} onRead={vi.fn()} onSetMute={onSetMute} onClose={() => {}} />);
    expect(screen.queryByTestId("inbox-muted-banner")).toBeNull();
    fireEvent.click(screen.getByTestId("inbox-mute-all"));
    expect(screen.getByTestId("inbox-mute-forever")).toBeChecked();
    fireEvent.click(screen.getByTestId("inbox-mute-confirm"));
    await waitFor(() => expect(onSetMute).toHaveBeenCalledWith(true, null));

    fireEvent.click(screen.getByTestId("inbox-mute-all"));
    fireEvent.click(screen.getByTestId("inbox-mute-until"));
    fireEvent.change(screen.getByTestId("inbox-mute-until-input"), { target: { value: "2099-12-01T08:00" } });
    fireEvent.click(screen.getByTestId("inbox-mute-confirm"));
    await waitFor(() => expect(onSetMute).toHaveBeenLastCalledWith(true, new Date(2099, 11, 1, 8, 0).toISOString()));
  });

  it("shows a Muted banner with its end, and unmutes", async () => {
    const onSetMute = vi.fn().mockResolvedValue(undefined);
    const until = new Date(2099, 11, 1, 8, 0).toISOString();
    render(<PrInboxModal snapshot={{ ...base, mute: { muted: true, until } }} error={null} loading={false} onRead={vi.fn()} onSetMute={onSetMute} onClose={() => {}} />);
    expect(screen.getByTestId("inbox-muted-banner")).toHaveTextContent(`Muted until ${new Date(until).toLocaleString()}`);
    expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("1 unread of 1");
    fireEvent.click(screen.getByTestId("inbox-mute-all"));
    await waitFor(() => expect(onSetMute).toHaveBeenCalledWith(false));
  });

  it("names the sources that aren't working above what the others found", () => {
    const problems = [{ source: "ADO pipelines", message: "Couldn't be moved to threads." }];
    render(<PrInboxModal snapshot={{ ...base, problems }} error={null} loading={false} onRead={vi.fn()} onClose={() => {}} />);
    expect(screen.getByTestId("inbox-problem")).toHaveTextContent("ADO pipelines: Couldn't be moved to threads.");
    expect(screen.getByTestId("pr-inbox-summary")).toHaveTextContent("1 unread of 1");
  });
});
