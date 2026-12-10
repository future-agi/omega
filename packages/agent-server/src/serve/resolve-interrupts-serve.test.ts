// resolveInterrupts (one run's waits and approvals in one resume) is classified like resolveInterrupt.
import { expect, it } from "vitest";
import { serveActionOf } from "./auth/actions.js";
import { startsRun } from "./front-server.js";

it("classifies resolveInterrupts as a run update, like resolveInterrupt", () => {
  expect(serveActionOf("resolveInterrupts")).toEqual(serveActionOf("resolveInterrupt"));
  expect(serveActionOf("resolveInterrupts")).toEqual({ resource: "runs", action: "update" });
});

it("treats resolveInterrupts as a run start, refused while draining like resolveInterrupt", () => {
  expect(startsRun("POST", "/studio/v1/interrupts/resolve")).toBe(true);
  expect(startsRun("POST", "/studio/v1/interrupts/i-1/resolve")).toBe(true);
});
