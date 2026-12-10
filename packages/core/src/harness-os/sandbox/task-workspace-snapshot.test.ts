import { expect, it } from "vitest";
import { dispatchAuthorityPermits, runWithDispatchAuthority } from "./dispatch-authority.js";
import { installProviderOperationBoundaries } from "./provider-operation-boundary.js";
import { snapshotTaskWorkspace } from "./task-workspace-snapshot.js";
import type { SandboxWorkspace } from "./types.js";

it("F9-SNAPSHOT-001", () => {
  let reads = 0; let hooks = 0; let outside = true;
  const attachment = { kind: "existing-project" as const, controlDir: "/fixture/control", rootDevice: "1", rootInode: "2" };
  const source: SandboxWorkspace = { id: "fixture-id", providerId: "fixture-provider", rootDir: "/fixture/root", createdAt: "fixture-time",
    label: "fixture-label", recoveryToken: "fixture-proof", projectAttachment: attachment };
  const handle = { ...source };
  for (const key of Object.keys(source) as unknown as (keyof SandboxWorkspace)[]) {
    Object.defineProperty(handle, key, { get() { reads++; outside &&= dispatchAuthorityPermits(); return source[key]; } });
  }
  Object.defineProperty(handle, "toJSON", { get() { hooks++; throw new Error("Fixture hook must not run."); } });
  Object.defineProperty(attachment, "toJSON", { get() { hooks++; throw new Error("Fixture nested hook must not run."); } });
  const captured = runWithDispatchAuthority(() => false, () => snapshotTaskWorkspace(handle));
  attachment.controlDir = "/fixture/changed"; attachment.rootInode = "3";
  expect(reads === 7 && outside && hooks === 0, "F9 snapshot runs own field accessors once outside authority and ignores all hooks").toBe(true);
  expect(Object.isFrozen(captured) && Object.getPrototypeOf(captured) === null
    && Object.isFrozen(captured.projectAttachment) && Object.getPrototypeOf(captured.projectAttachment) === null,
    "F9 scope and nested binding are frozen plain objects with no prototype hooks").toBe(true);
  expect(captured.id === "fixture-id" && captured.providerId === "fixture-provider" && captured.rootDir === "/fixture/root"
    && captured.createdAt === "fixture-time" && captured.recoveryToken === "fixture-proof" && captured.label === "fixture-label"
    && captured.projectAttachment?.kind === "existing-project" && captured.projectAttachment.controlDir === "/fixture/control"
    && captured.projectAttachment.rootDevice === "1" && captured.projectAttachment.rootInode === "2",
    "F9 every stable scope field is captured, including the separate project registry and root identity").toBe(true);
  JSON.stringify(captured);
  expect(reads === 7 && hooks === 0 && Object.values(Object.getOwnPropertyDescriptors(captured)).every(value => Object.hasOwn(value, "value")),
    "F9 serialization and guarded data reads cannot re-enter the caller handle").toBe(true);
});

it("F9-SNAPSHOT-002", () => {
  let coerced = 0;
  const root = { toString() { coerced++; return "/fixture/root"; }, toJSON() { coerced++; return "/fixture/root"; } };
  const forged = { id: "fixture-id", providerId: "fixture-provider", createdAt: "fixture-time", rootDir: root } as unknown as SandboxWorkspace;
  let rejected = false;
  try { snapshotTaskWorkspace(forged); } catch { rejected = true; }
  expect(rejected && coerced === 0, "F9 nonprimitive handle values are refused without coercion or serialization").toBe(true);
  const prototype = { recoveryToken: "fixture-inherited", label: "fixture-inherited" };
  const plain = Object.assign(Object.create(prototype) as object,
    { id: "fixture-id", providerId: "fixture-provider", createdAt: "fixture-time", rootDir: "/fixture/root" });
  const captured = snapshotTaskWorkspace(plain);
  expect(!Object.hasOwn(captured, "recoveryToken") && !Object.hasOwn(captured, "label"),
    "F9 an inherited optional field is never promoted into the own-data scope binding").toBe(true);
});

it("F9-BOUNDARY-001", async () => {
  const observations: boolean[] = [];
  class FixtureProvider {
    readonly identity = "fixture-receiver";
    async operation(initial = dispatchAuthorityPermits()): Promise<string> {
      observations.push(initial, dispatchAuthorityPermits());
      await Promise.resolve(); observations.push(dispatchAuthorityPermits());
      return this.identity;
    }
  }
  installProviderOperationBoundaries(FixtureProvider.prototype, ["operation"]);
  const original = FixtureProvider.prototype.operation;
  installProviderOperationBoundaries(FixtureProvider.prototype, ["operation"]);
  const provider = new FixtureProvider();
  const result = await runWithDispatchAuthority(() => false, async () => {
    observations.push(!dispatchAuthorityPermits());
    const value = await original.call(provider);
    observations.push(!dispatchAuthorityPermits());
    return value;
  });
  expect(result === "fixture-receiver" && original === FixtureProvider.prototype.operation
    && observations.length === 5 && observations.every(Boolean),
    "F9 public boundaries cover defaults and every await, preserve receivers and leave the caller store live").toBe(true);
});
