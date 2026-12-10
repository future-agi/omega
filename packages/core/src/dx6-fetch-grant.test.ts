// NOT_RUN by the writer; the orchestrator runs these co-located red-first regressions.
import { describe, expect, it, vi } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { guardBaselineBashTools } from "./baseline-bash-permission-guard.js";
import { InMemoryPermissionStore, PermissionController, ToolPermissionRequiredError } from "./permissions.js";
import type { ToolExecutionContext } from "./types.js";

const context = {
  runId: "run", traceId: "trace", sessionId: "session",
  agent: { id: "agent", name: "agent", model: "fixture", instructions: "fixture", tools: ["fetch_url"] },
} as ToolExecutionContext;

describe("fetch_url grant before network (FW28, from DX6)", () => {
  it("queues a typed permission request without even entering the DNS resolver, then admits only the granted arguments", async () => {
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const resolve = vi.fn(async () => { throw new Error("FIXTURE_RESOLVER_REACHED"); });
    const tool = createBaselineBashTools({ permissionController: controller, fetchUrlResolve: resolve }).find((t) => t.name === "fetch_url")!;
    const args = { url: "https://fixture.invalid/item" };
    await expect(tool.execute(args, context)).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(resolve).not.toHaveBeenCalled();
    const [request] = await store.listRequests({ status: "pending" });
    expect(request).toMatchObject({ toolName: "fetch_url", arguments: args });
    expect(request!.permissions.some((p) => p.surface === "network")).toBe(true);
    await controller.approve(request!.id, { reviewerId: "fixture" });
    await expect(tool.execute({ url: "https://fixture.invalid/other" }, context)).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(resolve).not.toHaveBeenCalled();
    await expect(tool.execute(args, context)).resolves.toMatchObject({
      ok: false, status: "dns lookup failed", body: "",
      stderr: "fetch_url could not resolve fixture.invalid: FIXTURE_RESOLVER_REACHED",
      evidence: { url: args.url },
    });
    expect(resolve).toHaveBeenCalledTimes(1); // actual network method seam reached, not a mock of the guard
  });

  it("wraps fetch_url only with an enabled controller, leaving opt-outs and non-network readers unchanged", () => {
    const tools = createBaselineBashTools();
    const controller = new PermissionController(new InMemoryPermissionStore());
    expect(guardBaselineBashTools(tools, {})).toBe(tools);
    expect(guardBaselineBashTools(tools, { permissionController: controller, permissionEnforcement: false })).toBe(tools);
    const guarded = guardBaselineBashTools(tools, { permissionController: controller });
    expect(guarded.find((t) => t.name === "fetch_url")).not.toBe(tools.find((t) => t.name === "fetch_url"));
    for (const name of ["grep", "find_files"]) expect(guarded.find((t) => t.name === name)).toBe(tools.find((t) => t.name === name));
  });
});
