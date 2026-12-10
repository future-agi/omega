// "Computer use": the typed-errors example. The keyless checks run the error types the example reads; the desktop itself needs Docker (machine-desktop.docker.test.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ComputerDesktopError, createMachineDesktop, sandboxExecFromProvider } from "@omega/computer-use-provider";
import { MachineError } from "@omega/core";
import { main } from "./machine-desktop-errors.ts";

const source = readFileSync(new URL("./machine-desktop-errors.ts", import.meta.url), "utf8");

test("the example is a function and branches on error.reason alone", () => {
  assert.equal(typeof main, "function");
  assert.match(source, /error instanceof ComputerDesktopError\) return \{ started: false as const, reason: error\.reason \}/);
  assert.doesNotMatch(source, /MachineError|error\.code/);
  assert.match(source, /throw error;/);
});

test("a container-kind provider is refused with a ComputerDesktopError whose reason is provider_cannot_host_desktop", () => {
  const error = (() => { try { sandboxExecFromProvider({ kind: "container" } as never, {} as never); } catch (cause) { return cause; } return undefined; })();
  assert.ok(error instanceof ComputerDesktopError);
  assert.equal(error.reason, "provider_cannot_host_desktop");
  assert.match(error.message, /^Use createMachineDesktop/);
});

test("a machine refusal reaches the caller with its code as the reason", async () => {
  const cause = new MachineError("pool_exhausted", "no machine is free");
  const driver = { kind: "stand-in", isolationClass: "container", async provision() { throw cause; }, async probe() { return { running: true, exists: true }; }, async terminate() {} };
  const error = await createMachineDesktop({ image: "i", user: "1000:1000", driver: driver as never }).catch((reason: unknown) => reason);
  assert.ok(error instanceof ComputerDesktopError);
  assert.equal(error.reason, "pool_exhausted");
  assert.equal(error.cause, cause);
});
