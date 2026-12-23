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
