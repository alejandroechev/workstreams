import { expect, it } from "vitest";
import { tagColor } from "../../domain/topics";
import { laneColor } from "../protocol";

/** The protocol is copied into the phone app, so it carries its own copy of the colours. */
it("gives a tag the same colour on the phone as in the sidebar", () => {
  const ids = ["a", "tag-1", "Ünïcødé", "f3b0c2d4-1111-4a2b-9c3d-0123456789ab"];
  for (let i = 0; i < 100; i += 1) ids.push(`${i}-tag`);
  for (const id of ids) expect(laneColor(id), id).toBe(tagColor(id));
});
