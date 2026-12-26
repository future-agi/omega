import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkBundleUpdate } from "./bundle-update.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const manifest = JSON.stringify({
  version: "9.9.9",
  url: "https://releases.example.com/stable/omega.tgz",
  sha256: "a".repeat(64),
});

/** One check of a release server, with the setting as given; `requests` are the addresses that were asked. */
async function check(source: Record<string, string>, key?: string) {
  const requests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    return new Response(
      url.endsWith(".sig") ? sign(null, Buffer.from(manifest), privateKey) : manifest,
    );
  }) as typeof fetch;
  const result = await checkBundleUpdate({
    currentVersion: "1.0.0",
    env: { ...source, ...(key !== undefined ? { OMEGA_RELEASE_PUBLIC_KEY: key } : {}) },
    seams: { fetchImpl, nodeMajor: 24 },
  });
  return { result, requests };
}

describe("OMEGA_RELEASE_PUBLIC_KEY", () => {
  const server = { OMEGA_RELEASE_BASE_URL: "https://releases.example.com" };

  it.each(["", "   ", "\n", " \t\r\n"])(
    "set but blank (%j) is named, and nothing is requested",
    async (key) => {
      const { result, requests } = await check(server, key);
      expect(result).toMatchObject({
        kind: "error",
        reason:
          "OMEGA_RELEASE_PUBLIC_KEY is set but blank. Set it to your Ed25519 public key in PEM form, or unset it",
      });
      expect(requests).toEqual([]);
    },
  );

  it("not set, or set to a key, works as before", async () => {
    const unset = await check(server);
    expect(unset.result).toMatchObject({ kind: "checked", remoteVersion: "9.9.9" });
    expect(unset.requests).toHaveLength(1);
    const signed = await check(server, `\n${PEM}\n`);
    expect(signed.result).toMatchObject({ kind: "checked", remoteVersion: "9.9.9" });
    expect(signed.requests).toHaveLength(2);
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
    expect((await check(server, other.toString())).result).toMatchObject({ kind: "error" });
  });
});
