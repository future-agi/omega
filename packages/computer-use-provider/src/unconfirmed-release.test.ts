import { expect, it } from "vitest";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { isAppLookup } from "./test-desktop.test-support.js";

it("retries only an unconfirmed release and admits no new key while it remains unconfirmed", async () => {
  const events: string[] = [];
  let unavailable = true;
  const desktop = new SandboxComputerDesktop({ exec: async (_program, args) => {
    if (isAppLookup(args)) return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    const op = args[0]!;
    events.push(op);
    if (op === "mouseup" && unavailable) throw new Error("lost display acknowledgement");
    return { exitCode: 0, stdout: Buffer.from("800 600"), stderr: "" };
  } });
  await desktop.start();
  await expect(desktop.perform({ type: "left_mouse_down" })).rejects.toThrow("release is unconfirmed");
  await expect(desktop.perform({ type: "key", keys: "a" })).rejects.toThrow("further input is blocked");
  expect(events).toEqual(["getdisplaygeometry", "mousedown", "mouseup", "mouseup", "mouseup"]);
  unavailable = false;
  await desktop.perform({ type: "key", keys: "a" });
  expect(events.slice(-2)).toEqual(["mouseup", "key"]);
});
