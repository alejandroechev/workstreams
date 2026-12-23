/**
 * Tile icon registry.
 *
 * Each tile carries an optional `icon` key in its `config_json` that maps to
 * one of these Heroicon components. If absent, the icon defaults based on
 * the tile type via `defaultIconForType`.
 */
import {
  ChatBubbleLeftRightIcon,
  CommandLineIcon,
  FolderOpenIcon,
  DocumentTextIcon,
  CodeBracketIcon,
  InformationCircleIcon,
  BeakerIcon,
  PuzzlePieceIcon,
  SparklesIcon,
  RocketLaunchIcon,
  BugAntIcon,
  CogIcon,
  ClipboardDocumentListIcon,
  ArrowPathRoundedSquareIcon,
  PencilSquareIcon,
  ClockIcon,
  UserGroupIcon,
  QueueListIcon,
} from "@heroicons/react/24/outline";
import type { ComponentType, SVGProps } from "react";
import type { TileType } from "../domain/types";

export type TileIconKey =
  | "session"
  | "terminal"
  | "folder"
  | "document"
  | "code"
  | "info"
  | "beaker"
  | "puzzle"
  | "sparkles"
  | "rocket"
  | "bug"
  | "cog"
  | "plan"
  | "loop"
  | "diagram"
  | "clock"
  | "pair"
  | "pipeline";

type IconComponent = ComponentType<SVGProps<SVGSVGElement>>;

export const TILE_ICONS: Record<TileIconKey, IconComponent> = {
  session: ChatBubbleLeftRightIcon,
  terminal: CommandLineIcon,
  folder: FolderOpenIcon,
  document: DocumentTextIcon,
  code: CodeBracketIcon,
  info: InformationCircleIcon,
  beaker: BeakerIcon,
  puzzle: PuzzlePieceIcon,
  sparkles: SparklesIcon,
  rocket: RocketLaunchIcon,
  bug: BugAntIcon,
  cog: CogIcon,
  plan: ClipboardDocumentListIcon,
  loop: ArrowPathRoundedSquareIcon,
  diagram: PencilSquareIcon,
  clock: ClockIcon,
  pair: UserGroupIcon,
  pipeline: QueueListIcon,
};

export const TILE_ICON_LABELS: Record<TileIconKey, string> = {
  session: "Session",
  terminal: "Terminal",
  folder: "Folder",
  document: "Document",
  code: "Code",
  info: "Info",
  beaker: "Beaker",
  puzzle: "Puzzle",
  sparkles: "Sparkles",
  rocket: "Rocket",
  bug: "Bug",
  cog: "Cog",
  plan: "Plan",
  loop: "Loop",
  diagram: "Diagram",
  clock: "Clock",
  pair: "Pair",
  pipeline: "Pipeline",
};

export function defaultIconForType(tileType: TileType): TileIconKey {
  switch (tileType) {
    case "copilot_session":
      return "session";
    case "terminal":
      return "terminal";
    case "file_explorer":
      return "folder";
    case "file_viewer":
    case "doc_viewer":
      return "document";
    case "code_viewer":
      return "code";
    case "session_meta":
      return "info";
    case "workbench":
      return "beaker";
    case "plan":
      return "plan";
    case "code_review":
      return "code";
    case "loop_control":
      return "loop";
    case "diagram":
      return "diagram";
    case "periodic_session":
      return "clock";
    case "pair_pilot":
      return "pair";
    case "pipeline":
      return "pipeline";
    default:
      return "puzzle";
  }
}

export function resolveTileIcon(tileType: TileType, configIcon: string | undefined | null): IconComponent {
  const key = (configIcon && configIcon in TILE_ICONS ? configIcon : defaultIconForType(tileType)) as TileIconKey;
  return TILE_ICONS[key];
}
