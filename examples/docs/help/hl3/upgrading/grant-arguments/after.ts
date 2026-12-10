import { InMemoryPermissionStore, PermissionController } from "@omega/core";
import { context, deployCall } from "./deploy-call.ts";

export async function main() {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const queued = await controller.requestFromToolApproval(deployCall("2.4.0"), context("run-1"));
  await controller.approve(queued.id, { reviewerId: "ops-lead", argumentScope: "any" });

  const next = await controller.resolveToolApproval(deployCall("2.4.1"), context("run-2"));
  return next.approved; // expects true: the grant covers every version
}

if (process.argv[1] === import.meta.filename) console.log(await main());
