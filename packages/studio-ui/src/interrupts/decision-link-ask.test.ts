// A row of the waiting list opens its own question: the address names it, and Chat takes the one that is named.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { pendingAsk } from "../chat/ChatAsk.js";
import { parseRoute, routeHash } from "../router/routes.js";
import { decisionLink } from "./WaitingBadge.js";

const ask = (id: string, threadId: string | null = "thread_1") =>
  ({
    id,
    runId: "run_1",
    threadId,
    entryId: "tenancy",
    workflowId: "tenancy",
    kind: "approval",
    status: "pending",
    resolution: null,
  }) as unknown as StudioInterrupt;

describe("the question a waiting row stands for", () => {
  it("is in its address, for a chat and for a run without one", () => {
    expect(parseRoute(decisionLink(ask("intr_fire")))).toMatchObject({
      kind: "thread",
      threadId: "thread_1",
      runId: "run_1",
      tab: "decision",
      ask: "intr_fire",
    });
    expect(parseRoute(decisionLink(ask("intr_fire", null)))).toMatchObject({
      kind: "entry",
      entryId: "tenancy",
      ask: "intr_fire",
    });
    expect(decisionLink(ask("intr_rent"))).not.toBe(decisionLink(ask("intr_fire")));
  });

  it("is left out of an address that names none", () => {
    const route = parseRoute("#/t/thread_1?run=run_1&ask=");
    expect(route).not.toHaveProperty("ask");
    expect(routeHash(route)).toBe("#/t/thread_1?run=run_1");
  });

  it("is the one Chat offers, and the first one once it is decided", () => {
    const rent = ask("intr_rent"),
      fire = ask("intr_fire");
    expect(pendingAsk([rent, fire], {}, "thread_1", "run_1", null, "intr_fire")).toBe(fire);
    expect(pendingAsk([rent, fire], {}, "thread_1", "run_1", null)).toBe(rent);
    expect(
      pendingAsk(
        [rent, fire],
        { intr_fire: { ...fire, status: "resolved" } as StudioInterrupt },
        "thread_1",
        "run_1",
        null,
        "intr_fire",
      ),
    ).toBe(rent);
  });
});
