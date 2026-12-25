import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatSandboxPolicy } from "../sandbox-policy.js";
import { createOperatorChannel, OPERATOR_CHANNEL_PROTOCOL } from "./operator-channel.js";

// Any program of the same user can find the socket, a command that this chat started too. That one must not get a prompt in.
let base: string;
let root: string;
beforeEach(() => {
  // Short: a Unix socket path holds about 100 characters on macOS.
  base = realpathSync(
    mkdtempSync(process.platform === "darwin" ? "/private/tmp/omega-op-" : "/tmp/omega-op-"),
  );
  root = path.join(base, "work");
  mkdirSync(root);
  vi.stubEnv("OMEGA_PROFILE", "");
  vi.stubEnv("OMEGA_HOME", path.join(base, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

/** The whole exchange, as `omega chat send` does it: the request, the file, the answer. */
const CLIENT = `
const socket = Buffer.from(process.argv[1], "hex").toString();
const done = (text) => { process.stdout.write(text); process.exit(0); };
const s = require("net").connect(socket);
s.on("error", (e) => done("NO CONNECTION " + e.code));
s.on("connect", () => s.write(process.argv[2] + "\\n"));
s.on("data", (data) => {
  const answer = JSON.parse(String(data));
  if (answer.proof === undefined) return done(answer.ok ? "TAKEN" : answer.error);
  try { require("fs").writeFileSync(socket + "." + answer.proof, "", { flag: "wx" }); }
  catch (e) { return done("NO FILE " + e.code); }
  s.write("\\n");
});`;

describe("the chat's operator channel and its confined commands", () => {
  it("a command under chat's policy cannot submit a prompt; the same program outside it can", async ({
    skip,
  }) => {
    const sandbox = new LocalSandbox(chatSandboxPolicy(root));
    skip(
      sandbox.describeConfinement().shell.writeConfinement !== "enforced",
      "this host does not confine the shell, so the chat takes no prompt at all",
    );
    const prompts: string[] = [];
    const channel = createOperatorChannel({
      sessionId: () => "s1",
      submit: (text) => (prompts.push(text), { accepted: true }),
    });
    const open = new LocalSandbox({ mode: "local", root, confineShell: "off" });
    const submit = (text: string) => ({
      command: process.execPath,
      // The path as hex: the shell-line guard would refuse a line that names it, and the kernel is what is tested here.
      args: [
        "-e",
        CLIENT,
        Buffer.from(channel.socketPath).toString("hex"),
        JSON.stringify({ protocol: OPERATOR_CHANNEL_PROTOCOL, type: "submit", text }),
      ],
    });
    try {
      await vi.waitFor(() => expect(existsSync(channel.socketPath)).toBe(true));
      expect((await open.run(submit("outside"))).stdout).toBe("TAKEN");
      expect((await sandbox.run(submit("confined"))).stdout).toMatch(
        /^NO (?:CONNECTION|FILE) (?:EPERM|EACCES|ENOENT|EROFS)$/,
      );
      expect(prompts).toEqual(["outside"]);
      expect((await sandbox.run({ command: "echo", args: ["ordinary"] })).stdout).toBe(
        "ordinary\n",
      );
    } finally {
      channel.close();
      await sandbox.dispose();
      await open.dispose();
    }
  }, 60_000);
});
