// What a turn shows under "You": the input step's value, or, for an agent of another framework or in its own process, what its
// one step was given.
import type { StudioRunView } from "@omega/studio-protocol/client";
import { expect, it } from "vitest";
import { shownInput } from "./shown-input.js";

const view = (...steps: object[]) => ({ steps }) as unknown as StudioRunView;
const agent = { nodeId: "agent", kind: "agent", superstep: 0, input: "How many lamps do we have?" };

it("reads the question of an agent that has no input step", () => {
  expect(shownInput(view(agent))).toBe("How many lamps do we have?");
  expect(shownInput(view({ ...agent, input: { claim: "C-304" } }))).toEqual({ claim: "C-304" });
});

it("keeps to the input step where there is one, and shows nothing where the first step is no agent's", () => {
  expect(
    shownInput(view(agent, { nodeId: "input", kind: "input", superstep: 0, input: "asked" })),
  ).toBe("asked");
  expect(shownInput(view({ ...agent, superstep: 1 }))).toBeUndefined();
  expect(shownInput(view({ ...agent, kind: "tool" }))).toBeUndefined();
  expect(shownInput(undefined)).toBeUndefined();
});
