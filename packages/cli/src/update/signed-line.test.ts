// `omega update` names the key that signed the release, before and after it installs one.
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runUpdateCommand } from "./update-command.js";

let home = "";
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("names the key for --check and for --yes, refuses another one, and says nothing about one where no signature was checked", async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-signed-line-"));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const sha256 = "a".repeat(64);
  const url = "https://releases.example.com/omega.tgz";
  const manifest = JSON.stringify({ version: "0.2.0", url, sha256 });
  const fetchImpl = (async (input: string | URL | Request) =>
    new Response(
      String(input).endsWith(".sig")
        ? new Uint8Array(sign(null, Buffer.from(manifest), privateKey))
        : manifest,
    )) as typeof fetch;
  const omega = async (flag: string, key?: string, exit = 0): Promise<string> => {
    let text = "";
    const env = {
      OMEGA_HOME: home,
      OMEGA_RELEASE_BASE_URL: "https://releases.example.com",
      ...(key === undefined ? {} : { OMEGA_RELEASE_PUBLIC_KEY: key }),
    };
    const write = (value: string): boolean => {
      text += value;
      return true;
    };
    const code = await runUpdateCommand(
      [flag],
      { env, stdout: { write } },
      { kind: "npm-bundle", version: "0.1.0" },
      {
        installDir: path.join(home, "install"),
        bundleSeams: {
          fetchImpl,
          computeSha256: () => sha256,
          applySwap: async () => undefined,
          checkInstallOwner: () => ({ ok: true, installRoot: home }),
        },
      },
    );
    expect(code, text).toBe(exit);
    return text;
  };
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  for (const flag of ["--check", "--yes"]) {
    expect(await omega(flag, pem)).toMatch(
      /\n {2}verified: signed by the key in OMEGA_RELEASE_PUBLIC_KEY, [0-9a-f]{64}\n/u,
    );
    expect(await omega(flag)).not.toContain("signed by");
  }
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  expect(await omega("--check", other.toString(), 1)).toContain(
    "refused the release at https://releases.example.com/stable/latest.json: manifest Ed25519 signature verification failed",
  );
});
