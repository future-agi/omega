import { expect, it } from "vitest";
import { withStudioAskHandleBinding } from "./ask-handle-scope.js";
import type { StudioRouteContext } from "../routes/route.js";
import type { StudioExecutionContext } from "../run-execution.js";

it("denies the standalone operator partition in Serve without private principal verification", () => {
  const context = { tokenAccepted: true, state: { identity: { mode: "serve" } }, req: { headers: {} } } as StudioRouteContext;
  const execution = { server: "fixture-server" } as StudioExecutionContext;
  expect(withStudioAskHandleBinding(context, execution, "thread").askHandles).toBeNull();
});
