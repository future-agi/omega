import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle } from "@omega/core";

import { createMachineDesktop, type MachineDesktop } from "./machine-desktop.js";
import { get, readPage, webSocket } from "./viewer.test-support.js";

/**
 * End to end through `createMachineDesktop`: once an input command of the machine desktop ended without confirmed termination (its
 * `docker exec` died before it reported how the command ended, a lost acknowledgement), the desktop's input state is unknown, a key or
 * button may be down, and the Take over the page of its viewer asks for is refused: the bridge answers non-2xx and goes back to the
 * agent, and the agent stays in control (its next input is refused for the unknown state, not because the person holds the desktop).
 * The same desktop whose key's end was reported hands the desktop over.
 *
 * A stand-in `docker` program answers the machine's commands, acts as the VNC server behind `socat - TCP:`, and dies on the
 * `xdotool key` exec, so no Docker daemon is needed.
 */
const dirs: string[] = [];
const made: MachineDesktop[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const desktop of made.splice(0)) await desktop.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A `docker` that logs its argument vector, answers the display wait and the viewer's commands, ends the desktop's other commands with
 * status 0 and, given `loseKey`, is killed while it runs an `xdotool key`, so the key's end is never reported.
 */
function fakeDocker(loseKey = true): { readonly docker: string; readonly commands: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  dirs.push(dir);
  const log = join(dir, "log");
  const docker = join(dir, "docker");
  writeFileSync(log, "");
  writeFileSync(docker, [
    "#!/bin/sh",
    `printf '%s\\n' "$*" | tr '\\037' ' ' >> ${log}`,
    'case "$*" in',
    '  *omega-desktop-wait*) printf "1280 800\\n"; exit 0 ;;',
    '  *omega-vnc-passwd*) cat >/dev/null; printf "/tmp/omega-vnc.Test01\\n"; exit 0 ;;',
    '  *"socat - TCP:"*) printf "RFB 003.008\\n"; exec cat ;;',
    ...(loseKey ? ['  *" xdotool key "*) kill -KILL $$ ;;'] : []),
    // The desktop's commands run through its exec wrapper, whose trailer says how they ended: here, with no output and status 0.
    "  *omega-desktop-exec*) printf '\\n#0 0\\n'; exit 0 ;;",
    "esac",
    "exit 0",
    ""
  ].join("\n"));
  chmodSync(docker, 0o755);
  return { docker, commands: () => readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0) };
}

function stubDriver(providerRef: string): MachineDriver {
  return {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { return { machineId: request.machineId, providerRef, running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() { /* nothing to remove */ }
  };
}

/** Opens the machine desktop's viewer page, presses Return as the agent, then asks for Take over as the page does: the key's outcome and the bridge's answer. */
async function keyThenTakeOver(machine: MachineDesktop): Promise<{ readonly pressed: unknown; readonly answer: number; readonly close: () => Promise<void> }> {
    const endpoint = await machine.desktop.openViewer!();
    const page = (await get(endpoint.url!)).body;
    const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(page)?.[1];
    expect(secret).toBeDefined();
    const port = Number(new URL(endpoint.url!).port);
    const { status, socket } = await webSocket(port, { origin: `http://127.0.0.1:${port}`, protocol: `omega.${readPage(page).session}` });
    sockets.push(socket);
    socket.on("error", () => undefined);
    expect(status).toBe(101);

    const pressed = await machine.desktop.perform({ type: "key", keys: "Return" }).then(() => undefined, (error: unknown) => error);
    const answer = await new Promise<number>((resolve, reject) => {
      const outgoing = request({
        host: "127.0.0.1", port, method: "POST", path: "/control", agent: false,
        headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "x-omega-control": secret!, "content-length": "3" }
      }, (incoming) => { incoming.resume(); incoming.on("end", () => resolve(incoming.statusCode ?? 0)); });
      outgoing.on("error", reject);
      outgoing.end("you");
    });

    return { pressed, answer, close: () => endpoint.close() };
}

describe("a machine desktop whose input command ended without confirmed termination", () => {
  it("answers the page's Take over with a refusal, and the agent stays in control", async () => {
    const { docker, commands } = fakeDocker();
    const machine = await createMachineDesktop({ image: "i", user: "1000:1000", driver: stubDriver("machine-ref-unknown"), dockerBinary: docker });
    made.push(machine);
    const { pressed, answer, close } = await keyThenTakeOver(machine);
    expect(pressed).toBeInstanceOf(Error);
    expect(commands().some((line) => line.includes(" xdotool key "))).toBe(true);
    expect(answer).toBe(409);

    // The agent still holds the desktop: its next input is refused for the unknown input state, not because the person took over.
    const next = await machine.desktop.perform({ type: "key", keys: "a" }).then(() => undefined, (error: unknown) => error);
    expect(next).toBeInstanceOf(Error);
    expect((next as { reason?: unknown }).reason).not.toBe("person_in_control");
    await close();
  });

  it("takes the page's Take over when the key's end was reported", async () => {
    const { docker } = fakeDocker(false);
    const machine = await createMachineDesktop({ image: "i", user: "1000:1000", driver: stubDriver("machine-ref-known"), dockerBinary: docker });
    made.push(machine);
    const { pressed, answer, close } = await keyThenTakeOver(machine);
    expect(pressed).toBeUndefined();
    expect(answer).toBe(204);
    const next = await machine.desktop.perform({ type: "key", keys: "a" }).then(() => undefined, (error: unknown) => error);
    expect(next).toMatchObject({ reason: "person_in_control" });
    await close();
  });
});
