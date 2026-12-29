/**
 * The release key a user pins with `OMEGA_RELEASE_PUBLIC_KEY`, and the detached Ed25519 signature `omega update`
 * then requires on the release manifest (`latest.json.sig`, `SHA256SUMS.txt.sig`).
 *
 * The rules are the installer's too (scripts/install-remote.sh `pinned_public_key` and `verify_pinned_signature`), so one
 * key setting and one signature work for both:
 *   - the key is a public key in PEM form, the same with its line ends written as `\n` (how a .env file holds one), or
 *     the path of a file that holds one;
 *   - the signature covers the published file's exact bytes, its last newline included;
 *   - the `.sig` file is the 64 signature bytes, or those in base64 (what scripts/release/cli-archive-provenance.mjs writes).
 *
 * No message here repeats the setting's value: a private key pasted by mistake must not reach a terminal or a log.
 *
 * Without that setting, Omega's own GitHub releases are checked with the key below, which ships with this file. Any other
 * release server may be somebody's own: it is checked with a signature only when its key is set.
 */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

const WANTED =
  "it must be an Ed25519 public key in PEM form (-----BEGIN PUBLIC KEY-----), or the path of a file that holds one";
/** Far more than any PEM file holds; a larger file is not one. */
const MAX_KEY_FILE_BYTES = 64 * 1024;

/** The public half of the key that signs Omega's GitHub releases: scripts/release/release-signing-public.pem, byte for byte. */
export const RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAtBxFyy5m9M1w3S20ZROYRoEr/PWGhD2Do+42aTkk8HA=
-----END PUBLIC KEY-----
`;

/** Which key signed a release that was checked. */
export interface ReleaseSigner {
  /** The SHA-256 of the key's PEM file, as `sha256sum` prints it and docs/maintainers/release-verification.md names it. */
  readonly fingerprint: string;
  /** True for the key that ships with Omega, false for the one in `OMEGA_RELEASE_PUBLIC_KEY`. */
  readonly shipped: boolean;
}

export type PinnedReleaseKey =
  | { readonly kind: "unset" }
  | { readonly kind: "key"; readonly key: KeyObject; readonly signer: ReleaseSigner }
  | { readonly kind: "unusable"; readonly reason: string };

/** The key `OMEGA_RELEASE_PUBLIC_KEY` pins, or why the value cannot be used. */
export function pinnedReleaseKey(env: NodeJS.ProcessEnv): PinnedReleaseKey {
  const value = env["OMEGA_RELEASE_PUBLIC_KEY"]?.trim();
  if (value === undefined) {
    return { kind: "unset" };
  }
  if (value.length === 0) {
    return {
      kind: "unusable",
      reason:
        "OMEGA_RELEASE_PUBLIC_KEY is set but blank. Set it to your Ed25519 public key in PEM form, or unset it",
    };
  }
  const text = value.includes("-----BEGIN") ? value : readKeyFile(value);
  if (text === undefined) {
    return unusable(`is not a key, and there is no readable file at that path; ${WANTED}`);
  }
  const pem = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(
    text.split("\\n").join("\n"),
  )?.[0];
  if (pem === undefined) {
    return unusable(
      `holds ${text.includes("PRIVATE KEY-----") ? "a private key" : "no PEM public key"}; ${WANTED}`,
    );
  }
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    return unusable(`holds a damaged key; ${WANTED}`);
  }
  return key.asymmetricKeyType === "ed25519"
    ? { kind: "key", key, signer: { fingerprint: fingerprintOf(key), shipped: false } }
    : unusable(`holds a key of another type (${key.asymmetricKeyType ?? "unknown"}); ${WANTED}`);
}

/** The key that must have signed what `baseUrl` serves: the user's own, else the shipped one for Omega's GitHub releases. */
export function releaseKeyFor(env: NodeJS.ProcessEnv, baseUrl: string): PinnedReleaseKey {
  const pinned = pinnedReleaseKey(env);
  if (pinned.kind !== "unset" || !isOmegaReleases(baseUrl)) return pinned;
  const key = createPublicKey(RELEASE_PUBLIC_KEY_PEM);
  return { kind: "key", key, signer: { fingerprint: fingerprintOf(key), shipped: true } };
}

/** What `omega update` says about a release whose signature was checked. */
export function signedLine(signer: ReleaseSigner): string {
  return `verified: signed by ${signer.shipped ? "Future AGI release key" : "the key in OMEGA_RELEASE_PUBLIC_KEY,"} ${signer.fingerprint}`;
}

/** Omega's own releases on github.com. A fork, a mirror and a server of one's own are not signed with Omega's key. */
function isOmegaReleases(baseUrl: string): boolean {
  try {
    const { hostname, pathname } = new URL(baseUrl);
    return (
      /^(?:www\.)?github\.com$/u.test(hostname) &&
      /^\/future-agi\/omega\/releases\/*$/iu.test(pathname)
    );
  } catch {
    return false;
  }
}

function fingerprintOf(key: KeyObject): string {
  return createHash("sha256")
    .update(key.export({ type: "spki", format: "pem" }))
    .digest("hex");
}

/** Whether `signature` (the bytes of a `.sig` file) is the key's signature of `signed`. A malformed one is not. */
export function verifyReleaseSignature(
  signed: Uint8Array,
  signature: Uint8Array,
  key: KeyObject,
): boolean {
  const bytes = signature.length === 64 ? signature : decodeBase64Signature(signature);
  return bytes !== undefined && verify(null, signed, key, bytes);
}

function decodeBase64Signature(file: Uint8Array): Uint8Array | undefined {
  const text = Buffer.from(file).toString("latin1").replace(/\s+/g, "");
  return /^[A-Za-z0-9+/]{86}==$/.test(text) ? Buffer.from(text, "base64") : undefined;
}

function readKeyFile(file: string): string | undefined {
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size <= MAX_KEY_FILE_BYTES
      ? readFileSync(file, "utf8")
      : undefined;
  } catch {
    return undefined;
  }
}

function unusable(problem: string): PinnedReleaseKey {
  return { kind: "unusable", reason: `OMEGA_RELEASE_PUBLIC_KEY ${problem}` };
}
