// A run count follows the deployment's final status: the list item and the detail carry `runCount` only when that status reads
// live. A live record whose running server holds a stop reads stopped, and one whose stop could not be read reads unknown; both
// leave the count out. Pure: the builders.
import { expect, it } from "vitest";
import { studioLocalDeploymentDetailOf, studioLocalDeploymentOf } from "./local-deployments.js";

const live = { name: "walk", port: 18761, current: 1, revisions: [{ revision: 1, createdAt: "2026-11-29T09:00:00.000Z", status: "live", image: "omega-deploy-walk:r1" }] };
const actor = { actor: "token", actorDisplayName: "the deployment token (Studio or the API)" };

it("RUNCOUNT-LIVE: a held runtime stop or an unreadable one leaves runCount out of the list item and the detail; a live one keeps it", () => {
  const held = studioLocalDeploymentOf(live as never, [], "p", actor, false, 5);
  expect(held.status).toBe("stopped");
  expect(Object.hasOwn(held, "runCount")).toBe(false);
  expect(Object.hasOwn(studioLocalDeploymentDetailOf(live as never, [], "p", actor, false, 5), "runCount")).toBe(false);
  const unreadable = studioLocalDeploymentOf(live as never, [], "p", undefined, true, 5);
  expect(unreadable.status).toBe("unknown");
  expect(Object.hasOwn(unreadable, "runCount")).toBe(false);
  expect(Object.hasOwn(studioLocalDeploymentDetailOf(live as never, [], "p", undefined, true, 5), "runCount")).toBe(false);
  expect(studioLocalDeploymentOf(live as never, [], "p", undefined, false, 5)).toMatchObject({ status: "live", runCount: 5 });
  expect(studioLocalDeploymentDetailOf(live as never, [], "p", undefined, false, 5)).toMatchObject({ status: "live", runCount: 5 });
});
