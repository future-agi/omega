import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatSendRefusal } from "./chat-send-refusal.js";

let base: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  base = realpathSync(mkdtempSync("/tmp/omega-refusal-"));
  env = { OMEGA_HOME: path.join(base, ".omega") };
  mkdirSync(path.join(base, ".omega", "live-sessions"), { recursive: true });
  mkdirSync(path.join(base, "work"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const sandbox = (shell: object): LocalSandbox =>
  ({
    describeConfinement: () => ({ shell }),
    describeShellWrites: () => shell,
  }) as unknown as LocalSandbox;
const confined = (root: string, hiddenPaths?: readonly string[]): LocalSandbox =>
  sandbox({
    requested: "auto",
    mechanism: "linux-landlock",
    writeConfinement: "enforced",
    writableRoots: [root],
    ...(hiddenPaths === undefined
      ? {}
      : { mountNamespace: { enforced: true, hiddenPaths, readOnlyPaths: [] } }),
  });

describe("when omega chat send is refused", () => {
  it("not in a project folder", () => {
    expect(chatSendRefusal(confined(path.join(base, "work")), env)).toBeUndefined();
  });

  it("not in the folder that holds the Omega home where commands cannot see that home", () => {
    expect(chatSendRefusal(confined(base, [path.join(base, ".omega")]), env)).toBeUndefined();
    const profile = { ...env, OMEGA_PROFILE: "work" };
    mkdirSync(path.join(base, ".omega", "profiles", "work", "live-sessions"), { recursive: true });
    expect(chatSendRefusal(confined(base, [path.join(base, ".omega")]), profile)).toBeUndefined();
  });

  it("in the folder that holds the Omega home where commands can write there, with the way out", () => {
    expect(chatSendRefusal(confined(base), env)).toMatch(/Start the chat in a project folder$/);
  });

  it("where a link puts the socket in the project folder", () => {
    rmSync(path.join(base, ".omega", "live-sessions"), { recursive: true });
    mkdirSync(path.join(base, "work", "live"));
    symlinkSync(path.join(base, "work", "live"), path.join(base, ".omega", "live-sessions"));
    expect(chatSendRefusal(confined(path.join(base, "work")), env)).toBeDefined();
  });

  it("where a link puts the messages in the project folder", () => {
    mkdirSync(path.join(base, "work", "inbox"));
    symlinkSync(
      path.join(base, "work", "inbox"),
      path.join(base, ".omega", "live-session-messages"),
    );
    expect(chatSendRefusal(confined(path.join(base, "work")), env)).toBeDefined();
  });

  it("where the host gives no isolation, and where that is not known", () => {
    const none = { mechanism: "none", writeConfinement: "none", writableRoots: [] };
    expect(chatSendRefusal(sandbox({ ...none, requested: "auto" }), env)).toMatch(/no isolation/);
    const broken = {
      describeConfinement: () => {
        throw new Error("no answer");
      },
    };
    expect(chatSendRefusal(broken as unknown as LocalSandbox, env)).toMatch(/no isolation/);
  });

  it("not where the person turned the sandbox off", () => {
    const off = {
      requested: "off",
      mechanism: "none",
      writeConfinement: "none",
      writableRoots: [],
    };
    expect(chatSendRefusal(sandbox(off), env)).toBeUndefined();
  });

  it("not where a command does not see the Omega home, though its writes are not confined", () => {
    const shell = {
      requested: "auto",
      mechanism: "none",
      writeConfinement: "none",
      writableRoots: [],
    };
    const mountNamespace = { enforced: true, hiddenPaths: [path.join(base, ".omega")] };
    expect(chatSendRefusal(sandbox({ ...shell, mountNamespace }), env)).toBeUndefined();
    const off = { ...mountNamespace, enforced: false };
    expect(chatSendRefusal(sandbox({ ...shell, mountNamespace: off }), env)).toMatch(
      /no isolation/,
    );
  });

  it("where a command could replace a link on the way to a hidden Omega home", () => {
    const shell = {
      requested: "auto",
      mechanism: "none",
      writeConfinement: "none",
      writableRoots: [],
    };
    const dot = path.join(base, "dot");
    mkdirSync(path.join(dot, "omega", "live-sessions"), { recursive: true });
    rmSync(path.join(base, ".omega"), { recursive: true });
    symlinkSync(path.join(dot, "omega"), path.join(base, ".omega"));
    const hides = (...hiddenPaths: string[]): LocalSandbox =>
      sandbox({ ...shell, mountNamespace: { enforced: true, hiddenPaths } });
    expect(chatSendRefusal(hides(path.join(dot, "omega")), env)).toMatch(/no isolation/);
    expect(chatSendRefusal(hides(base), env)).toBeUndefined(); // the link is hidden too
  });
});
