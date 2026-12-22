import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { Workstream } from "../domain/types";
import {
  PencilSquareIcon,
  ArrowsRightLeftIcon,
  ArrowTopRightOnSquareIcon,
  ArrowTurnDownRightIcon,
  ArrowUturnLeftIcon,
  ArchiveBoxIcon,
  CheckCircleIcon,
  FolderArrowDownIcon,
  RectangleStackIcon,
  MoonIcon,
  ClipboardDocumentListIcon,
} from "@heroicons/react/20/solid";

type WorkstreamStatus = Workstream["status"];

export interface WorkstreamActionMenuProps {
  workstream: Workstream;
  onClose: () => void;
  onRename: () => void;
  /** @deprecated kept for prop compatibility; UI no longer surfaces this. */
  onChangeStatus?: (status: WorkstreamStatus) => void;
  onChangeWorktree?: () => void;
  /** Start a workstream from this one, with a brief or its whole conversation. */
  onBranchOff?: () => void;
  /** What this one was started from, and what was started from it. */
  parent?: Workstream | null;
  startedHere?: readonly Workstream[];
  onOpenRelated?: (id: string) => void;
  onMoveToTopic?: () => void;
  onOpenTopic?: () => void;
  /** How many of its topic's workstreams are archived, and a way to them. */
  archivedCount?: number;
  onShowArchived?: () => void;
  /** Ask its agent what the topic should keep, then archive. */
  onFinish?: () => void;
  onArchive: () => void;
  /**
   * Create a task for this workstream and open it on the board. Optional so
   * the menu stays renderable without a backend.
   */
  onCreateTask?: () => void;
  /**
   * Open this workstream's task on the board. Supplied only when one exists;
   * its presence is what replaces "Create task…", since the task↔workstream
   * relation is 1:1 and a second one could never be created anyway.
   */
  onGoToTask?: () => void;
  /**
   * Stop a loaded workstream's inner tiles/processes without archiving it. The
   * workstream stays in the active list and reverts to the "stopped" (moon)
   * indicator. Only surfaced when the workstream is currently loaded.
   */
  onCloseWorkstream?: () => void;
  /** Whether the workstream is currently loaded (has running tiles/PTYs). */
  isLoaded?: boolean;
  /** Absolute coordinates for the popover (top-left of the trigger button). */
  anchor: { top: number; left: number };
}

/**
 * Single popover that surfaces every per-workstream action so the sidebar
 * row stays uncluttered. Triggered by the "⋯" button on each row.
 */
export function WorkstreamActionMenu({
  workstream,
  onClose,
  onRename,
  onChangeStatus: _onChangeStatus,
  onChangeWorktree,
  onBranchOff,
  parent,
  startedHere = [],
  onOpenRelated,
  onMoveToTopic,
  onOpenTopic,
  archivedCount,
  onShowArchived,
  onFinish,
  onArchive,
  onCreateTask,
  onGoToTask,
  onCloseWorkstream,
  isLoaded,
  anchor,
}: WorkstreamActionMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: anchor.top, left: anchor.left });

  // Rows near the bottom or right of the window would push part of the menu
  // off screen, so shift it back inside once its size is known.
  const clampPosition = useCallback(() => {
    const menu = ref.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPosition({
      top: Math.max(MARGIN, Math.min(anchor.top, window.innerHeight - height - MARGIN)),
      left: Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - width - MARGIN)),
    });
  }, [anchor.top, anchor.left]);

  useLayoutEffect(() => {
    clampPosition();
    window.addEventListener("resize", clampPosition);
    return () => window.removeEventListener("resize", clampPosition);
  }, [clampPosition]);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Element;
      if (ref.current?.contains(target)) return;
      // The `…` button toggles the menu itself; closing here too would make
      // that click reopen it.
      if (target.closest?.("[data-action-menu-trigger]")) return;
      onClose();
    };
    const handleEsc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    // A click into an iframe (Plan tile visuals, previews) never reaches the
    // document; the window losing focus is the only sign of it.
    const handleBlur = () => onClose();
    // Defer the listener install so the click that opened the menu doesn't
    // immediately close it. Capture phase: terminals (xterm with mouse
    // tracking) stop mousedown from bubbling, so a bubbling listener never
    // heard clicks there.
    const t = setTimeout(() => {
      document.addEventListener("mousedown", handleClick, true);
      document.addEventListener("keydown", handleEsc);
      window.addEventListener("blur", handleBlur);
    }, 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", handleClick, true);
      document.removeEventListener("keydown", handleEsc);
      window.removeEventListener("blur", handleBlur);
    };
  }, [onClose]);

  const close = (fn: () => void) => () => { onClose(); fn(); };

  return (
    <div
      ref={ref}
      data-testid="workstream-action-menu"
      data-workstream-id={workstream.id}
      // The menu renders as a DOM descendant of its sidebar row (which selects
      // the workstream on click). Stop clicks here so invoking an action
      // (rename, change worktree, archive, …) on a NON-loaded workstream does
      // not bubble up and open/load it.
      onClick={(e) => e.stopPropagation()}
      style={{
        ...menuStyle,
        top: position.top,
        left: position.left,
      }}
      role="menu"
    >
      <div style={headerStyle}>{workstream.name}</div>

      <MenuItem
        icon={<PencilSquareIcon style={iconStyle} />}
        label="Rename"
        onClick={close(onRename)}
        testid="action-rename"
      />

      {onChangeWorktree && (
        <MenuItem
          icon={<ArrowsRightLeftIcon style={iconStyle} />}
          label="Change worktree…"
          onClick={close(onChangeWorktree)}
          testid="action-change-worktree"
        />
      )}

      {onBranchOff && (
        <MenuItem icon={<ArrowTopRightOnSquareIcon style={iconStyle} />} label="New workstream from here…" onClick={close(onBranchOff)} testid="action-branch-off" />
      )}
      {parent && onOpenRelated && (
        <MenuItem icon={<ArrowUturnLeftIcon style={iconStyle} />} label={`Started from “${parent.name}”`} onClick={close(() => onOpenRelated(parent.id))} testid="action-open-parent" />
      )}
      {onOpenRelated && startedHere.map((child) => (
        <MenuItem key={child.id} icon={<ArrowTurnDownRightIcon style={iconStyle} />} label={`Started “${child.name}”`} onClick={close(() => onOpenRelated(child.id))} testid={`action-open-child-${child.id}`} />
      ))}
      {onMoveToTopic && (
        <MenuItem icon={<FolderArrowDownIcon style={iconStyle} />} label="Move to topic…" onClick={close(onMoveToTopic)} testid="action-move-topic" />
      )}
      {onOpenTopic && (
        <MenuItem icon={<RectangleStackIcon style={iconStyle} />} label="Open topic page" onClick={close(onOpenTopic)} testid="action-open-topic" />
      )}
      {!!archivedCount && onShowArchived && (
        <MenuItem icon={<ArchiveBoxIcon style={iconStyle} />} label={`Archived workstreams (${archivedCount})`} onClick={close(onShowArchived)} testid="action-topic-archived" />
      )}

      {onGoToTask ? (
        <MenuItem
          icon={<ClipboardDocumentListIcon style={iconStyle} />}
          label="Go to task"
          onClick={close(onGoToTask)}
          testid="action-go-to-task"
        />
      ) : (
        onCreateTask && (
          <MenuItem
            icon={<ClipboardDocumentListIcon style={iconStyle} />}
            label="Create task…"
            onClick={close(onCreateTask)}
            testid="action-create-task"
          />
        )
      )}

      <Divider />

      {isLoaded && onCloseWorkstream && (
        <MenuItem
          icon={<MoonIcon style={iconStyle} />}
          label="Close (stop processes)"
          onClick={close(onCloseWorkstream)}
          testid="action-close"
        />
      )}

      {onFinish && (
        <MenuItem icon={<CheckCircleIcon style={iconStyle} />} label="Finish…" onClick={close(onFinish)} testid="action-finish" />
      )}

      <MenuItem
        icon={<ArchiveBoxIcon style={{ ...iconStyle, color: "#f38ba8" }} />}
        label="Archive"
        onClick={close(onArchive)}
        testid="action-archive"
        danger
      />
    </div>
  );
}

function MenuItem({
  icon,
  label,
  onClick,
  testid,
  danger,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  testid: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={testid}
      onClick={onClick}
      style={{ ...itemStyle, color: danger ? "#f38ba8" : "#cdd6f4" }}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function Divider() {
  return <div style={dividerStyle} />;
}

const MARGIN = 8;

const menuStyle: CSSProperties = {
  position: "fixed",
  maxHeight: `calc(100vh - ${MARGIN * 2}px)`,
  overflowY: "auto",
  zIndex: 2000,
  minWidth: 200,
  background: "#181825",
  border: "1px solid #45475a",
  borderRadius: 6,
  padding: 4,
  boxShadow: "0 6px 16px rgba(0,0,0,0.45)",
  color: "#cdd6f4",
  fontSize: 12,
  fontFamily: "inherit",
};

const headerStyle: CSSProperties = {
  padding: "6px 10px 8px",
  borderBottom: "1px solid #313244",
  marginBottom: 4,
  color: "#bac2de",
  fontWeight: 500,
  fontSize: 11,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const itemStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  width: "100%",
  padding: "6px 10px",
  background: "transparent",
  border: "none",
  cursor: "pointer",
  color: "#cdd6f4",
  fontSize: 12,
  textAlign: "left",
  borderRadius: 4,
};

const iconStyle: CSSProperties = { width: 14, height: 14, color: "#a6adc8", flexShrink: 0 };

const dividerStyle: CSSProperties = {
  height: 1,
  background: "#313244",
  margin: "4px 0",
};
