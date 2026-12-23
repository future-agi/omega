import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authCommand } from "./auth-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const KEY = ["sk", "made", "up", "file", "0123456789abcdef"].join("-");

function home(...files: readonly string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-key-file-"));
  folders.push(dir);
  for (const file of files) writeFileSync(path.join(dir, file), `${KEY}\n`, { mode: 0o600 });
  return dir;
}

async function logout(dir: string, ...args: readonly string[]) {
  return logoutWith({}, dir, ...args);
}

async function logoutWith(more: NodeJS.ProcessEnv, dir: string, ...args: readonly string[]) {
  let [out, err] = ["", ""];
  const code = await authCommand(["logout", ...args], {
    env: { HOME: dir, OMEGA_HOME: dir, OMEGA_TELEMETRY: "0", ...more },
    isTty: false,
    workspaceRoot: dir,
    stdout: { write: (text: string) => ((out += text), true) },
    stderr: { write: (text: string) => ((err += text), true) },
  });
  expect(out + err).not.toContain(KEY);
  return { code, out, err };
}

const left = (dir: string, file: string, vendor: string) =>
  `omega: The key file ${path.join(dir, file)} is still there, so Omega goes on using its key for ${vendor}. Delete the file to stop that.\n`;

describe("omega logout with a key file in the home", () => {
  it("names the file, also when a stored key was removed, and leaves it there", async () => {
    const dir = home("openai.key", "groq.key");
    await new OmegaConnectStore({ dir }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(["sk", "made", "up", "stored", "0123456789abcdef"].join("-")),
    });
    const first = await logout(dir, "openai");
    expect(first).toMatchObject({ code: 0, err: left(dir, "openai.key", "openai") });
    expect(first.out).toContain("Removed openai credential");
    const second = await logout(dir, "openai", "--json");
    expect(second.err).toBe(left(dir, "openai.key", "openai"));
    expect(JSON.parse(second.out)).toMatchObject({ ok: true, loggedOut: false });
    expect(existsSync(path.join(dir, "openai.key"))).toBe(true);
  });

  it("names every file after --all", async () => {
    const dir = home("openai.key", "groq.key");
    const all = await logout(dir, "--all");
    expect(all.code).toBe(0);
    expect(all.err).toContain(left(dir, "openai.key", "openai"));
    expect(all.err).toContain(left(dir, "groq.key", "groq"));
  });

  it("names the variable first when both are there, because Omega uses that key", async () => {
    const dir = home("openai.key", "groq.key");
    const variable =
      "omega: OPENAI_API_KEY is set in the environment, so Omega goes on using its key for openai. Unset it to stop that.\n";
    const file = `omega: The key file ${path.join(dir, "openai.key")} is still there too, and Omega uses its key for openai when OPENAI_API_KEY is not set. Delete the file to stop that.\n`;
    const env = { OPENAI_API_KEY: KEY };
    expect((await logoutWith(env, dir, "openai")).err).toBe(variable + file);
    const all = await logoutWith(env, dir, "--all");
    expect(all.err).toContain(variable + file);
    expect(all.err).toContain(left(dir, "groq.key", "groq"));
  });

  it("says nothing without a file, or with an empty one", async () => {
    const dir = home("groq.key");
    writeFileSync(path.join(dir, "openai.key"), "\n");
    expect((await logout(dir, "openai")).err).toBe("");
  });
});
