import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMacosSeatbeltProfile } from "./sandbox-seatbelt-profile.js";
import {
  applySandboxShellConfinement,
  MACOS_SEATBELT_EXECUTABLE,
  resolveSandboxShellConfinement,
} from "./sandbox-shell-confinement.js";

const LIVE = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
/** The rule under test, with every path in it. */
const SOCKET_DENY =
  /\(deny network-outbound\n(?: {2}\(remote unix-socket \(subpath "[^"\n]+"\)\)\n)+\)\n?/;

describe("the seatbelt rule for Unix sockets in secret paths", () => {
  const planFor = (extra: object = {}) =>
    resolveSandboxShellConfinement({
      root: "/w/ws",
      mode: "auto",
      platform: "darwin",
      hasExecutable: () => true,
      homeDirectory: "/h",
      omegaHome: "/data/omega",
      protectedPaths: [".ssh", ".env", ".git"],
      ...extra,
    });

  it("names every secret path, and no path that stays readable", () => {
    const plan = planFor();
    const rule = SOCKET_DENY.exec(plan.profile!)?.[0] ?? "";
    for (const secret of plan.kernelRules!.secretPaths) {
      expect(rule).toContain(`(remote unix-socket (subpath "${secret}"))`);
    }
    expect(plan.kernelRules!.secretPaths).toEqual(
      expect.arrayContaining(["/data/omega", "/h/.omega", "/w/ws/.ssh"]),
    );
    expect(rule).not.toMatch(/"\/w\/ws(?:\/\.env|\/\.git)?"/);
    expect(plan.profile).not.toContain("(allow network-outbound");
  });

  it("leaves out a secret path the operator made readable, and nothing else", () => {
    const plan = planFor({ kernelReadableProtectedPaths: ["/h/.gnupg", "/h/.omega/tools"] });
    const rule = SOCKET_DENY.exec(plan.profile!)?.[0] ?? "";
    const named = [...rule.matchAll(/subpath "([^"\n]+)"/g)].map((match) => match[1]);
    expect(plan.kernelRules!.secretPaths).toContain("/h/.gnupg");
    expect(named).toEqual(plan.kernelRules!.secretPaths.filter((secret) => secret !== "/h/.gnupg"));
    expect(plan.profile).not.toContain("(allow network-outbound");
  });

  it("is absent where there is no secret path", () => {
    expect(buildMacosSeatbeltProfile(["/w/ws"])).not.toContain("network-outbound");
  });
});

describe.runIf(LIVE)("a confined command and a listener inside a secret path", () => {
  let base: string;
  let root: string;
  let reached: string[];
  const servers: Server[] = [];
  const listen = async (...parts: string[]): Promise<string> => {
    const socket = path.join(base, ...parts);
    mkdirSync(path.dirname(socket), { recursive: true });
    const server = createServer((client) => {
      reached.push(parts.join("/"));
      client.on("error", () => undefined).end("reached-listener");
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    return socket;
  };
  beforeEach(() => {
    // Short: a Unix socket path holds about 100 characters on macOS.
    base = realpathSync(mkdtempSync("/private/tmp/omega-sock-"));
    root = path.join(base, "work");
    mkdirSync(root);
    reached = [];
  });
  afterEach(async () => {
    for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
    rmSync(base, { recursive: true, force: true });
  });

  const plan = (extra: object = {}) => {
    const confinement = resolveSandboxShellConfinement({
      root,
      mode: "required",
      homeDirectory: base,
      ...extra,
    });
    expect(confinement.active, confinement.inactiveReason).toBe(true);
    return confinement;
  };
  // Not spawnSync: the listeners answer from this process.
  const run = (
    command: string,
    args: readonly string[],
  ): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd: root, timeout: 20_000 });
      let out = "";
      child.stdout.on("data", (data) => (out += String(data)));
      child.stderr.on("data", (data) => (out += String(data)));
      child.on("error", reject).on("close", (code) => resolve({ code, out }));
    });
  const CONNECT =
    "require('net').connect(process.argv[1]).on('data', (d) => process.stdout.write(String(d))).on('error', (e) => process.stdout.write('BLOCKED ' + e.code))";

  it("cannot connect to it, and ordinary commands still run", async () => {
    const socket = await listen(".ssh", "s");
    const wrapped = applySandboxShellConfinement(plan(), process.execPath, ["-e", CONNECT, socket]);
    expect(wrapped.args[1]).toMatch(SOCKET_DENY);
    expect((await run(wrapped.command, wrapped.args)).out).toMatch(/^BLOCKED (EPERM|EACCES)$/);
    expect(reached).toEqual([]);

    const ordinary = applySandboxShellConfinement(plan(), "/bin/sh", [
      "-c",
      "echo made > made.txt && cat made.txt",
    ]);
    expect(await run(ordinary.command, ordinary.args)).toEqual({ code: 0, out: "made\n" });
  }, 60_000);

  it("still connects in its workspace and in a secret path the operator made readable", async () => {
    const workspace = await listen("work", "s");
    const readable = await listen(".gnupg", "s");
    const secret = await listen(".omega", "s");
    const confinement = plan({ kernelReadableProtectedPaths: [path.dirname(readable)] });
    const outcomes: string[] = [];
    for (const socket of [workspace, readable, secret]) {
      const wrapped = applySandboxShellConfinement(confinement, process.execPath, [
        "-e",
        CONNECT,
        socket,
      ]);
      outcomes.push((await run(wrapped.command, wrapped.args)).out);
    }
    expect(outcomes.map((outcome) => outcome.split(" ")[0])).toEqual([
      "reached-listener",
      "reached-listener",
      "BLOCKED",
    ]);
  }, 60_000);

  it("cannot connect through a link or a relative path either", async () => {
    const socket = await listen(".ssh", "s");
    symlinkSync(path.dirname(socket), path.join(root, "link"));
    symlinkSync(socket, path.join(root, "one.sock"));
    for (const way of ["link/s", "one.sock", path.relative(root, socket)]) {
      const wrapped = applySandboxShellConfinement(plan(), process.execPath, ["-e", CONNECT, way]);
      expect((await run(wrapped.command, wrapped.args)).out, way).toMatch(
        /^BLOCKED (EPERM|EACCES)$/,
      );
    }
  }, 60_000);
});
