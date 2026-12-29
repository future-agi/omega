// The key that ships with Omega, checked with what a real release published: 1.15.3's SHA256SUMS.txt and its signature.
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { type BundleUpdateSeams, checkBundleUpdate, performBundleUpdate } from "./bundle-update.js";
import { RELEASE_PUBLIC_KEY_PEM, signedLine } from "./release-signature.js";

const SUMS = `0827dcb1268902b9e2db7d5f68e58f577baa483a1f0f8535671f52c058fcbc82  omega-cli-1.15.3.tar.gz
3f90e4a3a2e506cf3851d8eeb11b0a147b8de7b012d3c0ff7682ffdf7cf860a4  omega-cli-1.15.3.tar.gz.sig
f11a306990458f811f25ebb19f7680f5f86782e16d7fdb0a9bb8532ad2105a70  omega-cli-1.15.3.tar.gz.intoto.jsonl
ed274f728eb87977322b6b37159b1ef56e4f871cf4d271fd39ede56ca607b1d6  omega-cli-1.15.3.tar.gz.intoto.jsonl.sig
4a3c29c6b6654d6cf29663fa3931042e005b74cb69132ff57e42c1cdeb33fa5f  omega-cli-1.15.3.tar.gz.sbom.cdx.json
715a9ce9c02cc782fcb9a186c2e7ed54c0e88cc9abc57c235148c73a65fa4672  omega-cli-1.15.3.tar.gz.sbom.cdx.json.sig
50eb095bb24bf6b7d407f1a614bff020a31de79d652e4cfc39bf749f84730c18  release-signing-public.pem
7e391dea67ef5683f2c88037bd30bad34078fe642187502d515aadd9628e6361  release-metadata.json
4178ba5db284b10acf9cd78a54ff413b1c1f8a9d9e85eea2b93c53cab8501b4a  release-metadata.json.sig
ae82194ba692705189cc24d6802edc30a12242e16719666fba231823d8705189  omega-vscode-1.15.3.vsix
54c22181802c8206627c0b244aaa5ab4f3be9322e3529b35573b71b106378a80  omega.rb
e28f9166c4d9a0fddf0d192412641a732245d9f2aff69394c7cf448a126ada5c  omega-1.15.3.all.bottle.tar.gz
`;
const SIGNATURE =
  "YHBLNW1WSa3cHgJZ6HZzqm6Ju1DzJPn2vnFfTBs1GuH65/9NqxnPGucGTcbHF7urwJGXa1yp48I7x9WdCHQEAA==\n";
const OMEGA = "https://github.com/future-agi/omega/releases";
const FORK = "https://github.com/someone/omega/releases";
const repoFile = (name: string): string =>
  readFileSync(new URL(`../../../../scripts/release/${name}`, import.meta.url), "utf8");
const FINGERPRINT = JSON.parse(repoFile("release-signing-key.json"))
  .pinnedPublicKeySha256 as string;

/** One look at a release server that publishes `sums` and, when given, `signature`; `asked` are the files it asked for. */
async function look(
  base: string,
  { sums = SUMS, signature = SIGNATURE as string | Uint8Array | null, env = {} } = {},
) {
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url.slice(url.lastIndexOf("/") + 1));
    if (!url.endsWith(".sig")) return new Response(sums);
    return signature === null
      ? new Response("", { status: 404 })
      : new Response(typeof signature === "string" ? signature : new Uint8Array(signature));
  }) as typeof fetch;
  const release = { OMEGA_RELEASE_BASE_URL: base, OMEGA_RELEASE_CHANNEL: "github", ...env };
  const seams: BundleUpdateSeams = { fetchImpl, nodeMajor: 24 };
  const result = await checkBundleUpdate({ currentVersion: "1.15.2", env: release, seams });
  return { result, asked, release, seams };
}

describe("the release key that ships with Omega", () => {
  it("is the key the repository pins, byte for byte", () => {
    expect(RELEASE_PUBLIC_KEY_PEM).toBe(repoFile("release-signing-public.pem"));
  });

  it("accepts a real release without any setting, and names the key by its published fingerprint", async () => {
    for (const base of [OMEGA, `${OMEGA}/`, "https://www.github.com/Future-AGI/omega/releases"]) {
      const { result, asked } = await look(base);
      expect(result).toMatchObject({
        kind: "checked",
        remoteVersion: "1.15.3",
        signer: { shipped: true, fingerprint: FINGERPRINT },
      });
      expect(asked).toEqual(["SHA256SUMS.txt", "SHA256SUMS.txt.sig"]);
    }
    expect(signedLine({ shipped: true, fingerprint: FINGERPRINT })).toBe(
      `verified: signed by Future AGI release key ${FINGERPRINT}`,
    );
  });

  it("refuses a changed file, another key's signature and a missing one, and installs nothing", async () => {
    const other = generateKeyPairSync("ed25519").privateKey;
    const changed = SUMS.replace("0827dcb1", "1827dcb1");
    const refused: [Parameters<typeof look>[1], string][] = [
      [{ sums: changed }, "signature verification failed"],
      [{ signature: sign(null, Buffer.from(SUMS), other) }, "signature verification failed"],
      [{ signature: "" }, "signature verification failed"],
      [{ signature: null }, "manifest signature check failed: HTTP 404"],
    ];
    for (const [published, why] of refused) {
      const { result, release, seams } = await look(OMEGA, published);
      expect(result).toMatchObject({
        kind: "error",
        refused: true,
        reason: expect.stringContaining(why),
      });
      const applySwap = vi.fn(async () => undefined);
      const outcome = await performBundleUpdate({
        currentVersion: "1.15.2",
        installDir: "/opt/omega",
        confirmed: true,
        env: release,
        seams: {
          ...seams,
          applySwap,
          checkInstallOwner: () => ({ ok: true, installRoot: "/opt" }),
        },
      });
      expect([outcome.kind, applySwap.mock.calls]).toEqual(["error", []]);
    }
  });

  it("is not asked of a fork, a mirror or a server of one's own", async () => {
    for (const base of [
      FORK,
      "https://mirror.example.com/future-agi/omega/releases",
      "https://github.com.example.com/future-agi/omega/releases",
    ]) {
      const { result, asked } = await look(base, { signature: null });
      expect(result, base).toMatchObject({ kind: "checked", remoteVersion: "1.15.3" });
      expect(result).not.toHaveProperty("signer");
      expect(asked).toEqual(["SHA256SUMS.txt"]);
    }
  });

  it("gives way to a key of one's own, which the swap reports too", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const env = {
      OMEGA_RELEASE_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
    expect((await look(OMEGA, { env })).result.kind).toBe("error");
    const signature = sign(null, Buffer.from(SUMS), privateKey);
    const { result, release, seams } = await look(OMEGA, { env, signature });
    const signer = { shipped: false, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u) };
    expect(result).toMatchObject({ kind: "checked", signer });
    const outcome = await performBundleUpdate({
      currentVersion: "1.15.2",
      installDir: "/opt/omega",
      confirmed: true,
      env: release,
      seams: {
        ...seams,
        computeSha256: () => SUMS.slice(0, 64),
        writeTempTarball: async () => "/tmp/omega-cli.tgz",
        applySwap: async () => undefined,
        checkInstallOwner: () => ({ ok: true, installRoot: "/opt" }),
      },
    });
    expect(outcome).toMatchObject({ kind: "swapped", toVersion: "1.15.3", signer });
  });
});
