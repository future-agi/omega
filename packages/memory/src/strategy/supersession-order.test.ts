import { describe, expect, it, vi } from "vitest";
import type { MemoryRetrievalPolicy } from "../types.js";
import { planMemoryRetrieval } from "./plan.js";

// Direct planner calls: the store's descriptor filtering must not mask this boundary.
describe("OFF-2: supersessionOrder planner descriptors", () => {
  it("OFF_PLANNER_THROWING_ACCESSOR_NOT_RUN", () => {
    const getter = vi.fn(() => { throw new Error("planner getter must not run"); });
    const policy: MemoryRetrievalPolicy = Object.defineProperty({}, "supersessionOrder", { get: getter, enumerable: true });
    expect(planMemoryRetrieval("Paris", policy, "auto")).toEqual(planMemoryRetrieval("Paris", {}, "auto"));
    expect(getter).not.toHaveBeenCalled();
  });

  it("OFF_PLANNER_ACCESSOR_TRUE_NOT_LAUNDERED", () => {
    const getter = vi.fn(() => true);
    const policy: MemoryRetrievalPolicy = Object.defineProperty({}, "supersessionOrder", { get: getter, enumerable: true });
    const plan = planMemoryRetrieval("Paris", policy, "focused");
    expect(Object.getOwnPropertyDescriptor(plan.policy, "supersessionOrder")).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });

  it("ON_PLANNER_OWN_TRUE_KEPT", () => {
    const plan = planMemoryRetrieval("Paris", { supersessionOrder: true } as MemoryRetrievalPolicy, "auto");
    expect(Object.getOwnPropertyDescriptor(plan.policy, "supersessionOrder")?.value).toBe(true);
  });
});
