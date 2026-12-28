// @test-skip: constant icon mapping; rendered and asserted by the Tile and sidebar tests
import { ChatBubbleLeftRightIcon, QueueListIcon, UsersIcon } from "@heroicons/react/24/outline";
import type { ComponentType, SVGProps } from "react";
import type { WorkstreamMode } from "../domain/types";

/** The order the mode control and the Start dialog show the modes in. */
export const MODE_ORDER: readonly WorkstreamMode[] = ["conversation", "pairing", "pipeline"];

/** One icon per mode, wherever a mode is shown (ADR 064). */
export const MODE_ICONS: Record<WorkstreamMode, ComponentType<SVGProps<SVGSVGElement>>> = {
  conversation: ChatBubbleLeftRightIcon,
  pairing: UsersIcon,
  pipeline: QueueListIcon,
};

/** A pipeline that runs on its own: the pipeline's lines and a clock. Drawn, as Heroicons has none and two of its icons overlaid can't be read this small. */
export function AutomaticPipelineIcon({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path stroke="currentColor" d="M2.5 4h19M2.5 10.5h5M2.5 17h4" />
      <circle stroke="#cba6f7" cx="15.5" cy="15.5" r="6.5" />
      <path stroke="#cba6f7" d="M15.5 12v3.8l2.4 1.4" />
    </svg>
  );
}
