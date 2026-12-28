import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import ClosingOverlay from "../ClosingOverlay";

afterEach(cleanup);

it("says how far closing got, and shows nothing until then", () => {
  const { rerender } = render(<ClosingOverlay progress={null} />);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  rerender(<ClosingOverlay progress={{ closed: 0, total: 0 }} />);
  expect(screen.getByRole("status")).toHaveTextContent("Closing Workstreams…Stopping what is running");
  rerender(<ClosingOverlay progress={{ closed: 2, total: 8 }} />);
  expect(screen.getByRole("status")).toHaveTextContent("Stopped 2 of 8 sessions");
  rerender(<ClosingOverlay progress={{ closed: 8, total: 8 }} />);
  expect(screen.getByRole("status")).toHaveTextContent("Finishing");
});
