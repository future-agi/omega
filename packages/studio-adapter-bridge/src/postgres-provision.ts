// Postgres provisioning for one deployment, in Node: no Python helper and no helper interpreter.
//
// The bridge child runs customer code, so whatever its database URI reaches, raw SQL reaches. A deployment therefore gets a role
// and a schema of its own, created over an ADMIN connection the child never sees, and the child receives only the path of a 0600
// file holding that role's URI. This module is that provisioning step: the same names, the same statements in the same order,
// the same results and the same fixed error codes as `sdks/python/omega_bridge/persistence.py` (`provision_deployment`,
// `write_uri_file`, `erase_provisioned`), which it replaces wherever the host runs under per-deployment child identities.
//
// Placement. Hosted, `omega serve` runs inside the deployment's container, which carries tenant build-time layers, so the
// container holds no admin URI and no key. The control plane calls `provisionDeploymentPostgres` before the container starts and
// the container receives only OMEGA_BRIDGE_PLATFORM_PROVISIONED=1 and the child's own OMEGA_BRIDGE_POSTGRES_URI_PATH. Self-hosted,
// the host calls the same module in its own process. Both functions take every input from their arguments and read no
// environment variable, except to refuse: a set NODE_TLS_REJECT_UNAUTHORIZED, a non-empty NODE_OPTIONS, a non-empty process.execArgv or a set
// OPENSSL_CONF (the empty string included) is `config_refused` before anything else, after one fixed stderr line that names the channel.
//
// The admin URI and the key stay in this process: they are never put in an environment or an argument vector, never logged,
// and never appear in an error. A failure is one fixed code.
//
// What the module reads. Only its arguments, the files they name (the admin URI file, the key file and, when given, the CA file) and the
// launch channels it refuses. The admin URI is parsed here (`parseDeploymentAdminUri`)
// and the database client gets explicit fields only. The client runs in a worker thread created with an empty environment, so no
// PG* variable, USER, PGPASSFILE, HOME or NODE_PG_FORCE_NATIVE can reach it, and the module imports the client's pure-JavaScript
// class directly. The whole operation is bounded to 60 seconds.
import { X509Certificate, createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { Worker } from "node:worker_threads";

/** The paths of the control plane's two host-only inputs: the admin database URI and the HMAC key. Both are files, never values. */
export interface DeploymentPostgresSecrets {
  /** A regular 0600 file owned by the calling uid, at most 4096 bytes, holding the admin `postgresql://` URI. */
  readonly adminUriPath: string;
  /** A regular 0600 file owned by the calling uid, at most 1024 bytes, holding the HMAC key (at least 16 bytes once trimmed). */
  readonly keyPath: string;
  /**
   * A PEM file of the CA certificates that sign the admin Postgres server's certificate, used only for the admin connection (which then needs
   * `sslmode=verify-full`). Node's default CAs are not added for that connection, and the CA is trusted by no other client. A regular file
   * owned by root or the calling uid, not group- or other-writable, with no setuid, setgid or sticky bit, under parents (as written and as resolved) that pass the
   * same check, at most 64 KiB, certificates only.
   */
  readonly caPath?: string;
}

export interface DeploymentPostgresProvisionInput extends DeploymentPostgresSecrets {
  /** The deployment's id; it only feeds the keyed HMAC that names the role and the schema. */
  readonly deploymentId: string;
  /** Where the child's URI file is written: its directory is created 0700 (or already is, owned by the caller or `owner`, with no group or other bits). */
  readonly uriOut: string;
  /** The identity the child runs as; ownership of the directory and file moves to it only when it differs from the caller's. Linux only: elsewhere an owner is refused. */
  readonly owner?: { readonly uid: number; readonly gid: number };
  /** The bound on the whole operation, 1 to 60000 milliseconds; 60000 when unset. */
  readonly deadlineMs?: number;
  /**
   * With `caPath` only: the absolute path at which the child sees the copy of the CA certificates that provisioning writes beside `uriOut`
   * (`postgres-ca.crt`), named in the child URI's `sslrootcert`. When unset, the child URI names the written file's own path. Absolute, made only of `A-Z a-z 0-9 / . _ -`
   * with no `.` or `..` segment; any other value, and a default path (beside `uriOut`) that does not meet the same rule, is `config_refused` before any side effect.
   */
  readonly childCaPath?: string;
}

export interface DeploymentPostgresProvisioned {
  readonly schema: string;
  readonly role: string;
  readonly created: boolean;
  readonly rotated: boolean;
}

/** The only codes a provisioning failure carries. */
export type DeploymentPostgresErrorCode = "config_refused" | "database_unreachable" | "persistence_public_connect_remains" | "provision_failed" | "erase_incomplete";

/** A provisioning failure: the fixed message names a code and nothing else (no path, URI, host, password or key). */
export class DeploymentPostgresError extends Error {
  constructor(readonly code: DeploymentPostgresErrorCode) {
    super(`bridge postgres provisioning failed: ${code}`);
    this.name = "DeploymentPostgresError";
  }
}

const ADMIN_MAX_BYTES = 4096, KEY_MAX_BYTES = 1024, KEY_MIN_BYTES = 16, DEPLOYMENT_MAX_CHARS = 4096;
const ROLE_PREFIX = "omega_bridge_r_", SCHEMA_PREFIX = "omega_bridge_", EXT_SCHEMA = "omega_bridge_ext";
const ROLE_PATTERN = /^omega_bridge_r_[0-9a-f]{32}$/, SCHEMA_PATTERN = /^omega_bridge_[0-9a-f]{32}$/;
/** Every admin connection pins its own search_path: a tenant schema can never make a catalog name resolve to a tenant's object. */
const ADMIN_OPTIONS = "-csearch_path=pg_catalog";
const CONNECT_TIMEOUT_MS = 10_000;
/** The deployment role's own limits, as the Python provisioning sets them. */
const CONNECTION_LIMIT = 50, ROLE_STATEMENT_TIMEOUT_MS = 60_000, IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;
/** The whole operation is cut off at 60 seconds (the bound the Python helper's process had); the admin session's own statement, lock and query limits sit inside it. */
const OPERATION_DEADLINE_MS = 60_000;
const APPLICATION_NAME = "omega-bridge-provision";

const refuse = (): never => { throw new DeploymentPostgresError("config_refused"); };
/** The one refusal that explains itself: a fixed line on stderr, then the same `config_refused`. It echoes no part of the URI. */
const refuseTls = (): void => {
  process.stderr.write("bridge postgres provisioning: the admin URI's sslmode does not fit its host; use verify-full for a host name, require or verify-full for an IP address, and unset or disable for a socket directory.\n");
  refuse();
};
type HostClass = "socket" | "loopback-ip" | "localhost" | "other-ip" | "hostname";
/**
 * A DNS name: labels of 1 to 63 letters, digits, `_` or `-` that do not start or end with `-`, one trailing dot allowed, at most 253 characters.
 * A name that inet_aton or getaddrinfo could read as an IPv4 address is refused: a final label of digits only, a label of the form `0x...`, or a
 * numeric label with a leading zero. A valid host name does not end in an all-numeric label.
 */
function isDnsName(host: string): boolean {
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (name.length === 0 || name.length > 253) return false;
  const labels = name.split(".");
  if (/^[0-9]+$/u.test(labels[labels.length - 1]!)) return false;
  if (labels.some(label => /^0x[0-9a-f]*$/iu.test(label) || /^0[0-9]+$/u.test(label))) return false;
  return labels.every(label => label.length >= 1 && label.length <= 63 && !label.startsWith("-") && !label.endsWith("-")
    && [...label].every(character => /[A-Za-z0-9_-]/u.test(character)));
}
/**
 * Classifies the host value with `net.isIP` alone, so a form it scores 0 is not taken for an address. A value starting with "/" is a
 * socket directory. One outer pair of brackets is stripped, and the inside must be an IPv6 address. An IPv4 address in 127.0.0.0/8 or exactly
 * `::1` is loopback (`::ffff:127.0.0.1` is another IP address); exactly `localhost` is the name that may connect without TLS. Any other
 * IP address is `other-ip`, and a valid DNS name is a `hostname`. An empty value, whitespace, `%`, a comma or any other form is refused.
 * `host` is the value to dial, without brackets.
 */
function classifyHost(value: string, fromQuery: boolean): { readonly host: string; readonly kind: HostClass } {
  // Checked on the text as written, before anything is lowercased or stripped: the string classified is the string dialed. An empty value,
  // whitespace, `%`, a comma, an uppercase letter or a non-ASCII character is refused, for a socket path too.
  if (value === "" || /[\s%,A-Z]|[^\u0000-\u007f]/u.test(value)) return refuse();
  // Brackets belong to the authority only: a `?host=` value with one is refused, a socket directory included, so the child URI cannot carry a bracketed query host.
  if (fromQuery && /[\[\]]/u.test(value)) return refuse();
  if (value.startsWith("/")) return { host: value, kind: "socket" };
  let host = value;
  if (value.startsWith("[") || value.endsWith("]")) {
    if (!(value.startsWith("[") && value.endsWith("]"))) return refuse();
    host = value.slice(1, -1);
    if (net.isIP(host) !== 6) return refuse();
  }
  const family = net.isIP(host);
  if (family === 4 && host.startsWith("127.")) return { host, kind: "loopback-ip" };
  if (host === "::1") return { host, kind: "loopback-ip" };
  if (host === "localhost") return { host, kind: "localhost" };
  if (family !== 0) return { host, kind: "other-ip" };
  if (!isDnsName(host)) return refuse();
  return { host, kind: "hostname" };
}
const TLS_MODES: Readonly<Record<HostClass, readonly (AdminTarget["sslmode"])[]>> = {
  socket: [null, "disable"],
  "loopback-ip": [null, "disable", "require", "verify-full"],
  localhost: [null, "disable", "verify-full"],
  "other-ip": ["require", "verify-full"],
  hostname: ["verify-full"],
};
/**
 * The TLS mode a host class allows. A socket directory takes `sslmode` unset or `disable`, since Postgres offers no TLS on a Unix socket.
 * A loopback IP takes unset, `disable`, `require` or `verify-full`; `localhost` takes unset, `disable` or `verify-full`. Any other IP address
 * needs `require` or `verify-full`. A host name needs `verify-full`, because a name is resolved by the process's resolver (which `HOSTALIASES`,
 * `LOCALDOMAIN` and `RES_OPTIONS` can steer) and only a verified certificate ties the connection to the name. `verify-ca` is not an accepted
 * mode (it needs a trust anchor and `sslrootcert` is refused), so it is `config_refused` before this table is consulted.
 */
function checkTlsForHost(kind: HostClass, sslmode: AdminTarget["sslmode"]): void {
  if (!TLS_MODES[kind].includes(sslmode)) refuseTls();
}

/**
 * Opens `file` with O_NOFOLLOW and checks the open descriptor: a regular file, mode exactly 0600 (the setuid, setgid and sticky bits included), owned by the effective uid, at
 * most `maxBytes`. Its bytes are read through that descriptor and never from a second open of the path. Any failure is the one
 * fixed refusal.
 */
function readChecked(file: unknown, maxBytes: number): Buffer {
  if (typeof file !== "string" || !path.isAbsolute(file)) return refuse();
  let descriptor: number | undefined;
  try {
    // O_NONBLOCK: opening a FIFO with no writer returns at once, and the file-type check below then refuses it.
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || (info.mode & 0o7777) !== 0o600 || info.uid !== (process.geteuid?.() ?? -1) || info.size > maxBytes) return refuse();
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let read = readSync(descriptor, bytes, 0, bytes.length, null); read > 0; read = readSync(descriptor, bytes, length, bytes.length - length, null)) {
      length += read;
      if (length > maxBytes) return refuse();
    }
    return bytes.subarray(0, length);
  } catch (error) {
    return error instanceof DeploymentPostgresError ? (() => { throw error; })() : refuse();
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

const CA_MAX_BYTES = 64 * 1024;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]*?-----END CERTIFICATE-----/gu;
/** A directory the caller can trust: owned by root or the calling uid, and not writable by group or others. */
function trustedDirectory(directory: string): boolean {
  const info = statSync(directory);
  return info.isDirectory() && (info.uid === 0 || info.uid === (process.geteuid?.() ?? -1)) && (info.mode & 0o022) === 0;
}
/** The most symlinks one CA path may pass through, as the Linux kernel counts them (MAXSYMLINKS). */
const CA_LINK_HOPS = 40;
/** Every directory from `directory` up to `/` is trusted. */
function trustedAncestors(directory: string): boolean {
  for (let current = directory; ; current = path.dirname(current)) {
    if (!trustedDirectory(current)) return false;
    if (path.dirname(current) === current) return true;
  }
}
/**
 * Resolves `start` one symlink at a time. Each lexical prefix that `lstat` reports as a symlink has its `readlink` target resolved against
 * the real directory that holds it; every ancestor of the target's directory is checked, and the walk goes on through the target, so a link
 * that points at a link in an untrusted directory is caught at that hop. More than 40 hops is a refusal.
 */
function checkLinkHops(start: string): void {
  let hops = 0, pending = path.resolve(start);
  for (;;) {
    const parts = pending.split(path.sep).filter(part => part !== "");
    let current = path.parse(pending).root, linked: string | undefined;
    for (let index = 0; index < parts.length; index += 1) {
      const next = path.join(current, parts[index]!);
      if (lstatSync(next).isSymbolicLink()) {
        hops += 1;
        if (hops > CA_LINK_HOPS) refuse();
        const target = path.resolve(current, readlinkSync(next));
        if (!trustedAncestors(path.dirname(target))) refuse();
        linked = path.join(target, ...parts.slice(index + 1));
        break;
      }
      current = next;
    }
    if (linked === undefined) return;
    pending = linked;
  }
}
/**
 * Reads the CA file for the admin connection. The file is opened with O_NOFOLLOW and checked through the descriptor: a regular file owned by
 * root or the calling uid, not group- or other-writable, with no setuid, setgid or sticky bit, at most 64 KiB, read through that descriptor. Every
 * parent directory up to `/`, along the path as written, along every symlink hop of it (`checkLinkHops`) and along its resolved path, is owned by root or the calling uid and has no group or other write bit. The content is PEM certificate blocks and whitespace only, and each block parses as X509.
 * Any failure is the one fixed refusal.
 */
function readCaFile(file: unknown): readonly string[] {
  if (typeof file !== "string" || !path.isAbsolute(file)) return refuse();
  let descriptor: number | undefined;
  try {
    // The lexical chain first, as written: `statSync` follows links, so a symlinked component inside a group-writable directory is refused here.
    // Then the real chain: the same check over every ancestor of the resolved parent.
    for (const start of [path.dirname(path.resolve(file)), realpathSync(path.dirname(file))]) {
      if (!trustedAncestors(start)) return refuse();
    }
    // Then every hop: a link whose target sits in an untrusted directory is refused even when the final resolved chain is trusted.
    checkLinkHops(path.dirname(path.resolve(file)));
    const parent = realpathSync(path.dirname(file));
    descriptor = openSync(path.join(parent, path.basename(file)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || (info.mode & 0o7022) !== 0 || (info.uid !== 0 && info.uid !== (process.geteuid?.() ?? -1)) || info.size > CA_MAX_BYTES) return refuse();
    const bytes = Buffer.alloc(CA_MAX_BYTES + 1);
    let length = 0;
    for (let read = readSync(descriptor, bytes, 0, bytes.length, null); read > 0; read = readSync(descriptor, bytes, length, bytes.length - length, null)) {
      length += read;
      if (length > CA_MAX_BYTES) return refuse();
    }
    const text = bytes.subarray(0, length).toString("latin1");
    const blocks = text.match(PEM_CERTIFICATE) ?? [];
    if (blocks.length === 0 || text.replace(PEM_CERTIFICATE, "").trim() !== "") return refuse();
    for (const block of blocks) new X509Certificate(block);
    return Object.freeze(blocks.map(block => block.replace(/\r\n/gu, "\n")));
  } catch (error) {
    return error instanceof DeploymentPostgresError ? (() => { throw error; })() : refuse();
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

/** ASCII whitespace, as Python's bytes.strip() trims it. */
function trimBytes(bytes: Buffer): Buffer {
  const space = (byte: number) => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
  let start = 0, end = bytes.length;
  while (start < end && space(bytes[start]!)) start += 1;
  while (end > start && space(bytes[end - 1]!)) end -= 1;
  return bytes.subarray(start, end);
}

/** What the admin URI names, each part checked. Nothing here comes from the process environment. */
interface AdminTarget {
  /** The host the client dials: the authority's host, or the `?host=` value (a socket directory or any other host). */
  readonly host: string;
  /** The authority's own host text as the child URI repeats it (empty when the host is in `?host=`). */
  readonly authorityHost: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  /** The URI's database path as written, repeated in the child URI. */
  readonly path: string;
  readonly scheme: string;
  readonly sslmode: "disable" | "require" | "verify-full" | null;
  /** The query text of the child URI: the `sslmode`, `host` and `options` pairs of the admin URI as written, in its order. */
  readonly childQuery: string;
  /** `connect_timeout` seconds when the URI gives it; it bounds the admin connection only. */
  readonly connectTimeoutSeconds: number | undefined;
}

/** The query keys an admin URI may carry. `connect_timeout` is read by the admin connection and does not reach the child URI. */
const ADMIN_QUERY_KEYS = new Set(["sslmode", "host", "options", "connect_timeout"]);
const CHILD_QUERY_KEYS = new Set(["sslmode", "host", "options"]);
const SSLMODES = new Set(["disable", "require", "verify-full"]);

/** `decodeURIComponent` that refuses a bad escape and a control character with the one fixed refusal. `+` stays a plus, as in libpq. */
function decodeStrict(text: string): string {
  let decoded: string;
  try { decoded = decodeURIComponent(text); } catch { return refuse(); }
  if (/[\u0000-\u001f\u007f]/u.test(decoded)) return refuse();
  return decoded;
}

/**
 * Parses the admin URI into its parts, refusing anything else with `config_refused`. A WHATWG `URL` rejects an empty authority host
 * (the socket form `postgresql://user@:5432/db?host=%2Fdir`), so the authority is split here with the same strictness.
 *
 * The URI names its user, its database, its host (in the authority, or in `?host=` for any host, a socket directory included) and an explicit port;
 * there is no default and nothing is read from the environment to fill a gap. The query takes only `sslmode` (disable, require,
 * verify-full), `host`, `options` and `connect_timeout`, each at most once. `user`, `password`, `passfile`,
 * `sslpassword`, `sslkey`, `sslcert`, `sslrootcert`, `replication`, `port`, `dbname` and every other key are refused. A query pair holds one raw `=`: a second
 * one is refused (an escaped `%3D` stays allowed). Any non-ASCII character in the raw authority (user, password, host or port) is refused. libpq
 * accepts more keys than these and its own `prefer`/`allow` modes; the Node client cannot fall back from TLS to plain, so those
 * two modes are refused, as is `verify-ca`. The `sslmode` must fit the host class (`checkTlsForHost`): a socket directory takes none or `disable`,
 * a loopback IP address takes none or any of the three, `localhost` takes none, `disable` or `verify-full`, another IP address takes `require` or
 * `verify-full`, and a host name takes `verify-full`. The host is read as written: an uppercase letter or a non-ASCII character is refused, and a
 * `?host=` value may be a socket directory or any other host (a name or an IP address), with no bracket in it.
 */
export function parseDeploymentAdminUri(raw: string): AdminTarget {
  if (typeof raw !== "string" || raw.length === 0 || /\s/u.test(raw)) return refuse();
  const parts = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/u.exec(raw);
  if (parts === null) return refuse();
  const scheme = parts[1]!.toLowerCase();
  if (scheme !== "postgresql" && scheme !== "postgres") return refuse();
  const netloc = parts[2]!, uriPath = parts[3]!, queryText = parts[4];
  // Checked on the raw text before it is split or decoded: no non-ASCII character in the user, the password, the host or the port.
  if (/[^\u0000-\u007f]/u.test(netloc)) return refuse();
  const at = netloc.lastIndexOf("@");
  if (at < 0) return refuse();
  const userinfo = netloc.slice(0, at), hostPort = netloc.slice(at + 1);
  const colonInUser = userinfo.indexOf(":");
  const user = decodeStrict(colonInUser < 0 ? userinfo : userinfo.slice(0, colonInUser));
  const password = colonInUser < 0 ? "" : decodeStrict(userinfo.slice(colonInUser + 1));
  if (user === "") return refuse();
  let authorityHost: string, portText: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return refuse();
    authorityHost = hostPort.slice(0, close + 1);
    const rest = hostPort.slice(close + 1);
    if (!rest.startsWith(":")) return refuse();
    portText = rest.slice(1);
  } else {
    const colon = hostPort.indexOf(":");
    if (colon < 0) return refuse();
    authorityHost = hostPort.slice(0, colon);
    portText = hostPort.slice(colon + 1);
  }
  if (!/^\d{1,5}$/u.test(portText) || Number(portText) < 1 || Number(portText) > 65535) return refuse();
  const port = Number(portText);
  if (!uriPath.startsWith("/") || uriPath.length < 2 || uriPath.indexOf("/", 1) >= 0) return refuse();
  const database = decodeStrict(uriPath.slice(1));
  if (database === "") return refuse();
  let sslmode: AdminTarget["sslmode"] = null, queryHost: string | undefined, connectTimeoutSeconds: number | undefined;
  const seen = new Set<string>(), child: string[] = [];
  if (queryText !== undefined && queryText !== "") {
    for (const pair of queryText.split("&")) {
      const equals = pair.indexOf("=");
      if (equals <= 0 || pair.indexOf("=", equals + 1) >= 0) return refuse();
      const key = decodeStrict(pair.slice(0, equals)), value = decodeStrict(pair.slice(equals + 1));
      if (!ADMIN_QUERY_KEYS.has(key) || seen.has(key) || value === "") return refuse();
      seen.add(key);
      if (key === "sslmode") { if (!SSLMODES.has(value)) return refuse(); sslmode = value as AdminTarget["sslmode"]; }
      else if (key === "host") queryHost = value;
      else if (key === "connect_timeout") {
        if (!/^\d{1,2}$/u.test(value) || Number(value) < 1 || Number(value) > 60) return refuse();
        connectTimeoutSeconds = Number(value);
      }
      if (CHILD_QUERY_KEYS.has(key)) child.push(pair);
    }
  }
  if (authorityHost !== "" && queryHost !== undefined) return refuse();
  const named = authorityHost !== "" ? authorityHost : queryHost;
  if (named === undefined || named === "") return refuse();
  const { host, kind } = classifyHost(named, authorityHost === "");
  checkTlsForHost(kind, sslmode);
  return { host, authorityHost: authorityHost !== "" ? host : "", port, user, password, database, path: uriPath, scheme, sslmode, childQuery: child.join("&"), connectTimeoutSeconds };
}

const quoteUserinfo = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The child's URI: the admin target with the deployment role's credentials in place of the admin's, the allowed query keys only, and no fragment.
 * An IPv6 authority host gets its brackets back. With `rootCertificate` (provisioning with `caPath`), an `sslrootcert` pair naming that path follows
 * the admin's pairs; without it the URI is the same as before that option existed. Exported for the module's own checks, not from the package index.
 */
export function childUri(target: AdminTarget, role: string, password: string, rootCertificate?: string): string {
  const host = target.authorityHost.includes(":") ? `[${target.authorityHost}]` : target.authorityHost;
  const netloc = `${quoteUserinfo(role)}:${quoteUserinfo(password)}@${host}:${target.port}`;
  const query = [...(target.childQuery === "" ? [] : [target.childQuery]), ...(rootCertificate === undefined ? [] : [`sslrootcert=${rootCertificate}`])].join("&");
  return `${target.scheme}://${netloc}${target.path}${query === "" ? "" : `?${query}`}`;
}

/** The name of the copy of the CA certificates written beside the child URI file when provisioning takes `caPath`. */
const CHILD_CA_FILE_NAME = "postgres-ca.crt";

/**
 * The path the child URI names in `sslrootcert`: absolute, made only of `A-Z a-z 0-9 / . _ -`, no `.` or `..` segment, and not ending in `/`.
 * Anything else is the one fixed refusal, so the value goes into the URI as written and is never percent-encoded. Undefined stays undefined.
 */
// Capture exec itself: a captured test would still look up the mutable exec method.
const childCaPathExec = RegExp.prototype.exec.bind(/^\/[A-Za-z0-9/._-]+$/u);
function childCaPathOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || childCaPathExec(value) === null || value.endsWith("/")) return refuse();
  if (value.split("/").some(segment => segment === ".." || segment === ".")) return refuse();
  return value;
}

interface Inputs { readonly target: AdminTarget; readonly ca: readonly string[] | undefined; readonly key: Buffer; readonly deployment: string; readonly role: string; readonly schema: string }

/** The inputs of one verb, all read through checked descriptors before anything connects. */
function inputs(secrets: DeploymentPostgresSecrets, deploymentId: unknown): Inputs {
  if (typeof secrets !== "object" || secrets === null) return refuse();
  if (typeof deploymentId !== "string" || deploymentId === "" || deploymentId.length > DEPLOYMENT_MAX_CHARS) return refuse();
  const uri = new TextDecoder("utf-8").decode(readChecked(secrets.adminUriPath, ADMIN_MAX_BYTES)).trim();
  const key = Buffer.from(trimBytes(readChecked(secrets.keyPath, KEY_MAX_BYTES)));
  if (key.length < KEY_MIN_BYTES) return refuse();
  const target = parseDeploymentAdminUri(uri);
  // A CA only means something with verify-full: with any other mode the file would be ignored, so it is refused.
  const ca = secrets.caPath === undefined ? undefined : readCaFile(secrets.caPath);
  if (ca !== undefined && target.sslmode !== "verify-full") return refuse();
  const token = createHmac("sha256", key).update(deploymentId, "utf8").digest("hex").slice(0, 32);
  const role = ROLE_PREFIX + token, schema = SCHEMA_PREFIX + token;
  if (!ROLE_PATTERN.test(role) || !SCHEMA_PATTERN.test(schema)) return refuse();
  return { target, ca, key, deployment: deploymentId, role, schema };
}

/** The launch channels the module refuses to run under; the stderr line names one of these and nothing else. */
type LaunchChannel = "NODE_TLS_REJECT_UNAUTHORIZED" | "NODE_OPTIONS" | "execArgv" | "OPENSSL_CONF";
/**
 * The launch channels the module refuses to run under, before anything is read, connected or written: `NODE_TLS_REJECT_UNAUTHORIZED` set to any value
 * (even an empty one) would switch verification off or on behind the caller's back; a non-empty `NODE_OPTIONS` or a non-empty `process.execArgv` can
 * load code or change TLS and resolver behavior; and `OPENSSL_CONF` set to any value (the empty string included) changes the TLS library's own
 * configuration. There is no allowlist. Before the refusal, one fixed stderr line names the channel, and its value is not written. Other variables are
 * not read by the module.
 */
function refuseProcessEnvironment(): void {
  const channel: LaunchChannel | undefined =
    process.env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined ? "NODE_TLS_REJECT_UNAUTHORIZED"
    : process.env.NODE_OPTIONS !== undefined && process.env.NODE_OPTIONS !== "" ? "NODE_OPTIONS"
    : process.execArgv.length > 0 ? "execArgv"
    : process.env.OPENSSL_CONF !== undefined ? "OPENSSL_CONF"
    : undefined;
  if (channel === undefined) return;
  process.stderr.write(`bridge postgres provisioning: refused because ${channel} is set for this process; start the process without it.\n`);
  refuse();
}

/** The operation bound: at most 60 seconds, shorter when the caller says so. */
function deadlineOf(value: unknown): number {
  if (value === undefined) return OPERATION_DEADLINE_MS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > OPERATION_DEADLINE_MS) return refuse();
  return value;
}

/** The deployment owner, when given: integer ids in range. `null` and every other shape are the one fixed refusal. */
function ownerOf(owner: unknown): { readonly uid: number; readonly gid: number } | undefined {
  if (owner === undefined) return undefined;
  if (typeof owner !== "object" || owner === null) return refuse();
  const { uid, gid } = owner as { uid?: unknown; gid?: unknown };
  if (!(Number.isInteger(uid) && Number.isInteger(gid) && (uid as number) >= 0 && (gid as number) >= 0 && (uid as number) <= 2_147_483_647 && (gid as number) <= 2_147_483_647)) return refuse();
  return { uid: uid as number, gid: gid as number };
}

/** The operation's own deadline reached while a database step ran; each verb maps it to its own fixed code. */
class DeadlineReached extends Error {}

/** The worker's TLS mapping: unset or `disable` is plain, `require` skips verification, `verify-full` verifies (against `ca` alone when one is given); any other mode throws. */
export const WORKER_SSL_MAPPING_SOURCE = `
function sslOptionFor(mode, ca) {
  if (ca !== undefined && mode !== "verify-full") throw new Error("a CA needs verify-full");
  if (mode === null || mode === "disable") return false;
  if (mode === "require") return { rejectUnauthorized: false };
  // With a CA file the default CAs are replaced, not extended, and the default host name check stays on.
  if (mode === "verify-full") return ca === undefined ? { rejectUnauthorized: true } : { ca: [...ca], rejectUnauthorized: true };
  throw new Error("unknown sslmode");
}
`;
/** The database client lives in a worker thread whose environment is empty; this code runs there. It owns the one pg `Client`. */
const WORKER_SOURCE = `${WORKER_SSL_MAPPING_SOURCE}
const { parentPort, workerData } = require("node:worker_threads");
let Client;
try { Client = require(workerData.clientPath); } catch { parentPort.postMessage({ type: "load-failed" }); process.exit(0); }
let client;
const secret = (value) => async () => value;
parentPort.on("message", async (message) => {
  if (message.type === "connect") {
    try {
      const c = message.config;
      const ssl = sslOptionFor(c.sslmode, c.ca);
      client = new Client({ host: c.host, port: c.port, user: c.user, database: c.database, password: secret(c.password), ssl, sslnegotiation: "postgres",
        options: c.options, application_name: c.applicationName, client_encoding: "UTF8", binary: false, replication: undefined, connectionTimeoutMillis: c.connectTimeoutMs,
        statement_timeout: c.statementTimeoutMs, lock_timeout: c.lockTimeoutMs, query_timeout: c.queryTimeoutMs, idle_in_transaction_session_timeout: c.statementTimeoutMs });
      client.on("error", () => undefined);
      await client.connect();
      await client.query("SET search_path TO pg_catalog");
      parentPort.postMessage({ type: "connected" });
    } catch { parentPort.postMessage({ type: "connect-failed" }); }
  } else if (message.type === "query") {
    try { const result = await client.query(message.text, message.values); parentPort.postMessage({ type: "result", id: message.id, rows: result.rows }); }
    catch { parentPort.postMessage({ type: "query-failed", id: message.id }); }
  } else if (message.type === "end") {
    try { await client.end(); } catch { /* closing anyway */ }
    parentPort.postMessage({ type: "ended" });
  }
});
`;

interface AdminRows { readonly rows: readonly Record<string, unknown>[] }

/** One admin connection, held by a worker with an empty environment and cut off at the operation's deadline. */
class AdminSession {
  private readonly pending = new Map<number, { resolve: (rows: AdminRows) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  private done = false;
  private timer: NodeJS.Timeout | undefined;
  private constructor(private readonly worker: Worker) {}

  /** Opens the connection. `loadFailure` is the code of a client that cannot load; a refused or unreachable database is `database_unreachable`. */
  static async open(target: AdminTarget, ca: readonly string[] | undefined, deadlineMs: number, loadFailure: DeploymentPostgresErrorCode): Promise<AdminSession> {
    let worker: Worker;
    try {
      const clientPath = createRequire(import.meta.url).resolve("pg/lib/client");
      worker = new Worker(WORKER_SOURCE, { eval: true, env: {}, execArgv: [], argv: [], workerData: { clientPath }, stdout: false, stderr: false });
    } catch { throw new DeploymentPostgresError(loadFailure); }
    const session = new AdminSession(worker);
    const opened = await new Promise<"connected" | "connect-failed" | "load-failed" | "deadline">(resolve => {
      session.timer = setTimeout(() => resolve("deadline"), deadlineMs);
      worker.once("error", () => resolve("load-failed"));
      worker.once("exit", () => resolve("load-failed"));
      worker.on("message", (message: { type: string; id?: number; rows?: Record<string, unknown>[] }) => {
        if (message.type === "connected" || message.type === "connect-failed" || message.type === "load-failed") { resolve(message.type); return; }
        const waiting = message.id === undefined ? undefined : session.pending.get(message.id);
        if (waiting === undefined) return;
        session.pending.delete(message.id!);
        if (message.type === "result") waiting.resolve({ rows: message.rows ?? [] }); else waiting.reject(new Error("query failed"));
      });
      worker.postMessage({ type: "connect", config: {
        host: target.host, port: target.port, user: target.user, password: target.password, database: target.database, sslmode: target.sslmode, ...(ca === undefined ? {} : { ca }), options: ADMIN_OPTIONS,
        applicationName: APPLICATION_NAME, connectTimeoutMs: Math.min((target.connectTimeoutSeconds ?? CONNECT_TIMEOUT_MS / 1000) * 1000, deadlineMs),
        // The server ends a statement (a lock wait included) before the deadline does, so the session is not left waiting there.
        statementTimeoutMs: Math.max(300, Math.floor(deadlineMs * 0.9)), lockTimeoutMs: Math.max(300, Math.floor(deadlineMs * 0.9)), queryTimeoutMs: Math.max(400, Math.floor(deadlineMs * 0.95)) } });
    });
    worker.removeAllListeners("error");
    worker.removeAllListeners("exit");
    worker.once("error", () => session.fail());
    worker.once("exit", () => session.fail());
    if (opened === "connected") return session;
    await session.kill();
    if (opened === "deadline") throw new DeadlineReached();
    throw new DeploymentPostgresError(opened === "load-failed" ? loadFailure : "database_unreachable");
  }

  /** Runs one statement; the deadline timer set at open covers it. A failed statement carries nothing of the driver's error. */
  query(text: string, values?: readonly unknown[]): Promise<AdminRows> {
    if (this.done) return Promise.reject(new DeadlineReached());
    return new Promise<AdminRows>((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: "query", id, text, values });
    });
  }

  /** The deadline fired: the worker is terminated, which closes its socket, and every waiting statement is rejected. */
  expire(): void { this.fail(new DeadlineReached()); void this.worker.terminate(); }

  /** Arms the operation deadline over the statements that follow the connect. */
  arm(deadlineMs: number, startedAt: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.expire(), Math.max(1, deadlineMs - (Date.now() - startedAt)));
  }

  private fail(error: Error = new Error("admin connection closed")): void {
    this.done = true;
    for (const waiting of this.pending.values()) waiting.reject(error);
    this.pending.clear();
  }

  /** Ends the session politely, and terminates the worker when it does not finish within two seconds. */
  async close(): Promise<void> {
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (!this.done) {
      this.done = true;
      await new Promise<void>(resolve => {
        const stop = setTimeout(resolve, 2000);
        this.worker.once("message", () => { clearTimeout(stop); resolve(); });
        this.worker.once("exit", () => { clearTimeout(stop); resolve(); });
        try { this.worker.postMessage({ type: "end" }); } catch { clearTimeout(stop); resolve(); }
      });
    }
    await this.kill();
  }

  private async kill(): Promise<void> {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.done = true;
    await this.worker.terminate().catch(() => undefined);
  }
}

/** Quotes as the Postgres client does, so the statements are the ones the Python provisioning sends. */
const ident = (value: string): string => `"${value.replace(/"/gu, '""')}"`;
function literal(value: string): string {
  let escaped = "'", hasBackslash = false;
  for (const character of value) {
    if (character === "'") escaped += "''";
    else if (character === "\\") { escaped += "\\\\"; hasBackslash = true; }
    else escaped += character;
  }
  escaped += "'";
  return hasBackslash ? ` E${escaped}` : escaped;
}

/** An admin connection with its own search_path; a connect failure is `database_unreachable` and carries nothing of the driver's error. */
async function connectAdmin(target: AdminTarget, ca: readonly string[] | undefined, deadlineMs: number, startedAt: number, loadFailure: DeploymentPostgresErrorCode): Promise<AdminSession> {
  const session = await AdminSession.open(target, ca, deadlineMs - (Date.now() - startedAt), loadFailure);
  session.arm(deadlineMs, startedAt);
  return session;
}

/** Whether the role and schema exist now (`database_unreachable` when the database cannot answer). */
async function adminState(client: AdminSession, role: string, schema: string): Promise<{ readonly hasRole: boolean; readonly hasSchema: boolean }> {
  try {
    const roles = await client.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role]);
    const schemas = await client.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1", [schema]);
    return { hasRole: roles.rows.length > 0, hasSchema: schemas.rows.length > 0 };
  } catch (error) { throw error instanceof DeadlineReached ? error : new DeploymentPostgresError("database_unreachable"); }
}

/** The statements of `persistence.provision_deployment`, in its order; every identifier is quoted and every value is escaped as a literal. */
async function provisionRole(client: AdminSession, role: string, schema: string, password: string): Promise<void> {
  const database = ident(String((await client.query("SELECT pg_catalog.current_database() AS name")).rows[0]!.name));
  const lock = BigInt.asIntN(64, BigInt(`0x${createHash("sha256").update(role, "utf8").digest("hex").slice(0, 16)}`)).toString();
  await client.query("SELECT pg_catalog.pg_advisory_lock($1::bigint)", [lock]);
  try {
    const exists = (await client.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rows.length > 0;
    await client.query(`${exists ? "ALTER" : "CREATE"} ROLE ${ident(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${CONNECTION_LIMIT} PASSWORD ${literal(password)}`);
    for (const row of (await client.query("SELECT datname FROM pg_catalog.pg_database")).rows) {
      await client.query(`REVOKE CONNECT ON DATABASE ${ident(String(row.datname))} FROM PUBLIC`);
    }
    await client.query(`REVOKE CREATE ON DATABASE ${database} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${ident(role)}`);
    await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)} AUTHORIZATION ${ident(role)}`);
    await client.query(`REVOKE ALL ON SCHEMA ${ident(schema)} FROM PUBLIC`);
    await client.query(`ALTER ROLE ${ident(role)} SET search_path = ${ident(schema)}, ${ident(EXT_SCHEMA)}`);
    if ((await client.query("SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'vector'")).rows.length > 0) {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${ident(EXT_SCHEMA)}`);
      await client.query(`REVOKE ALL ON SCHEMA ${ident(EXT_SCHEMA)} FROM PUBLIC`);
      await client.query(`CREATE EXTENSION IF NOT EXISTS vector SCHEMA ${ident(EXT_SCHEMA)}`);
      await client.query(`GRANT USAGE ON SCHEMA ${ident(EXT_SCHEMA)} TO ${ident(role)}`);
    }
    await client.query(`ALTER ROLE ${ident(role)} SET statement_timeout = ${literal(`${ROLE_STATEMENT_TIMEOUT_MS}ms`)}`);
    await client.query(`ALTER ROLE ${ident(role)} SET idle_in_transaction_session_timeout = ${literal(`${IDLE_IN_TRANSACTION_TIMEOUT_MS}ms`)}`);
    // Fail closed: no URI is handed out while any database grants CONNECT to PUBLIC (a NULL ACL is the default, which does).
    const open = await client.query("SELECT d.datname FROM pg_catalog.pg_database d, pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT'");
    if (open.rows.length > 0) throw new DeploymentPostgresError("persistence_public_connect_remains");
  } finally {
    await client.query("SELECT pg_catalog.pg_advisory_unlock($1::bigint)", [lock]).catch(() => undefined);
  }
}

interface UriFileSeams {
  /** The platform the write behaves as; only `linux` names directory entries through /proc/self/fd. */
  readonly platform?: NodeJS.Platform;
  /** Runs after the temp file is written and before the rename (a test seam for swapping the directory). */
  readonly beforeRename?: () => void;
}

/** A child URI output checked before any database change: its directory exists as 0700, owned by the caller or the declared owner, and is held open by descriptor. */
interface PreparedUriFile {
  /** Writes `caCertificates`, when given, as `postgres-ca.crt` (0644, owned by the effective uid), then the URI file (0600, moved to the owner). */
  write(uri: string, caCertificates?: string): void;
  close(): void;
}

/**
 * Checks `uriOut` and opens its directory without following symlinks, as `persistence.write_uri_file` does: the directory is
 * created 0700 when absent and checked by fstat (a directory owned by the caller or the declared owner, no group or other bits).
 * `write` then creates the file under a NEW temp name inside it (O_CREAT|O_EXCL|O_NOFOLLOW, 0600), modes and owns it on its
 * descriptor, writes and fsyncs it, renames it onto the final name, and moves ownership and mode of the directory on its
 * descriptor. A final name that is a symlink or a hardlink is replaced by the rename, not followed and not written through.
 *
 * On Linux the directory's descriptor names the entries (/proc/self/fd), so no path is resolved a second time. Elsewhere the
 * directory is re-opened by path before the temp file is created, before the rename and after it, and its device and inode, and
 * the file's device, inode, owner and mode, are compared with what the descriptors reported; on a mismatch the file is
 * truncated through its descriptor and the write is refused. A host-owner change is Linux only: elsewhere an owner is refused.
 */
function prepareUriFile(uriOut: unknown, owner: { readonly uid: number; readonly gid: number } | undefined, seams: UriFileSeams = {}): PreparedUriFile {
  if (typeof uriOut !== "string" || !path.isAbsolute(uriOut)) return refuse();
  const directory = path.dirname(uriOut), name = path.basename(uriOut);
  if (name === "" || name === "." || name === "..") return refuse();
  const linux = (seams.platform ?? process.platform) === "linux";
  if (owner !== undefined && !linux) return refuse();
  try { mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch { return refuse(); }
  let directoryFd: number;
  try { directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch { return refuse(); }
  try {
    const info = fstatSync(directoryFd);
    const uid = process.geteuid?.() ?? -1;
    if (!info.isDirectory() || (info.uid !== uid && (owner === undefined || info.uid !== owner.uid)) || (info.mode & 0o077) !== 0) return refuse();
    const identity = { dev: info.dev, ino: info.ino };
    const sameDirectory = (): void => {
      let again: number | undefined;
      try {
        again = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const now = fstatSync(again);
        if (now.dev !== identity.dev || now.ino !== identity.ino) refuse();
      } catch (error) { if (error instanceof DeploymentPostgresError) throw error; refuse(); }
      finally { if (again !== undefined) closeSync(again); }
    };
    /**
     * One entry, written as `write` describes: a new temp name (O_CREAT|O_EXCL|O_NOFOLLOW), mode and owner set on its descriptor, written,
     * fsynced, renamed onto `entry`; `finish` runs after the rename. On a failure the file is emptied through its descriptor and its name removed.
     */
    const writeEntry = (entry: string, bytes: Buffer, mode: number, chown: boolean, prefix: string, finish?: () => void): void => {
      const temporary = `${prefix}${randomBytes(8).toString("hex")}`;
      const within = linux ? `/proc/self/fd/${directoryFd}` : directory;
      let descriptor: number | undefined, created = false, renamed = false;
      try {
        if (!linux) sameDirectory();
        descriptor = openSync(path.join(within, temporary), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
        created = true;
        fchmodSync(descriptor, mode);
        if (chown) fchownSync(descriptor, owner!.uid, owner!.gid);
        for (let written = 0; written < bytes.length;) written += writeSync(descriptor, bytes, written, bytes.length - written);
        fsyncSync(descriptor);
        const file = fstatSync(descriptor);
        seams.beforeRename?.();
        if (!linux) sameDirectory();
        renameSync(path.join(within, temporary), path.join(within, entry));
        created = false;
        renamed = true;
        if (!linux) {
          sameDirectory();
          const final = lstatSync(path.join(directory, entry));
          if (!final.isFile() || final.dev !== file.dev || final.ino !== file.ino || final.uid !== file.uid || (final.mode & 0o7777) !== mode) refuse();
        }
        finish?.();
      } catch (error) {
        // The descriptor still names the file this call wrote: empty it, so no child password stays where a swap put it.
        if (descriptor !== undefined) { try { ftruncateSync(descriptor, 0); } catch { /* nothing more to empty */ } }
        if (renamed) { try { unlinkSync(path.join(within, entry)); } catch { /* the name may be another file now */ } }
        throw error;
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
        if (created) { try { unlinkSync(path.join(within, temporary)); } catch { /* nothing left to remove */ } }
      }
    };
    let closed = false;
    return {
      write(uri: string, caCertificates?: string): void {
        const change = owner !== undefined && (owner.uid !== process.getuid?.() || owner.gid !== process.getgid?.());
        // The public copy of the CA first: a URI write that fails after it leaves certificates behind, and no password.
        if (caCertificates !== undefined) writeEntry(CHILD_CA_FILE_NAME, Buffer.from(caCertificates, "utf8"), 0o644, false, ".ca-");
        writeEntry(name, Buffer.from(uri, "utf8"), 0o600, change, ".uri-", () => {
          if (change) fchownSync(directoryFd, owner!.uid, owner!.gid);
          fchmodSync(directoryFd, 0o700);
          fsyncSync(directoryFd);
        });
      },
      close(): void { if (!closed) { closed = true; closeSync(directoryFd); } }
    };
  } catch (error) { closeSync(directoryFd); throw error; }
}

/** The child URI write on its own: `prepareUriFile`, one `write`, `close`. Exported for the module's own checks, not from the package index. */
export function writeDeploymentUriFile(uriOut: string, uri: string, owner: { readonly uid: number; readonly gid: number } | undefined, seams?: UriFileSeams): void {
  const prepared = prepareUriFile(uriOut, owner === undefined ? undefined : ownerOf(owner), seams);
  try { prepared.write(uri); } finally { prepared.close(); }
}

/**
 * Creates or rotates the deployment's own role and schema over the admin connection and writes the child's URI file. Calling it
 * again rotates the random password, so an earlier URI file stops working. Errors are `DeploymentPostgresError` with one fixed code.
 * Run by the control plane before the container starts, or by the host in its own process; it reads no environment variable other than the
 * launch channels it refuses (`refuseProcessEnvironment`).
 * Every input, the output path included, is checked before the database changes; the whole operation is cut off at 60 seconds.
 * Order: the launch channels, the deployment id, the admin URI file, the key file, the URI parse, the CA file, the owner, the deadline, the child
 * CA path, the output path (its directory is created 0700 here when absent, the one filesystem change before the connection); only then does the admin
 * connection open, a role change run (the password rotates here), and the files get written. With `caPath`, the CA's certificates are written first
 * beside the URI file as `postgres-ca.crt` (0644, owned by the effective uid), and the child URI names that file (or `childCaPath`) in `sslrootcert`.
 * Any failure of those writes comes after the rotation, so it is `provision_failed` whatever the write's own code.
 */
export async function provisionDeploymentPostgres(input: DeploymentPostgresProvisionInput): Promise<DeploymentPostgresProvisioned> {
  return provisionDeploymentPostgresWithSeams(input, {});
}

/** `provisionDeploymentPostgres` with the URI file's test seams. Exported for the module's own checks, not from the package index. */
export async function provisionDeploymentPostgresWithSeams(input: DeploymentPostgresProvisionInput, seams: UriFileSeams): Promise<DeploymentPostgresProvisioned> {
  refuseProcessEnvironment();
  const startedAt = Date.now();
  const { target, ca, role, schema } = inputs(input, input?.deploymentId);
  const owner = ownerOf(input.owner);
  const deadlineMs = deadlineOf(input.deadlineMs);
  // The child's copy of the CA: only with caPath, at a path checked here, and under a name other than the URI file's own.
  const childCaPath = childCaPathOf(input.childCaPath);
  if (ca === undefined && childCaPath !== undefined) return refuse();
  if (ca !== undefined && (typeof input.uriOut !== "string" || path.basename(input.uriOut) === CHILD_CA_FILE_NAME)) return refuse();
  // The default path goes into the URI too, so it meets the same rule before the output directory is created.
  if (ca !== undefined && childCaPath === undefined) childCaPathOf(path.join(path.dirname(input.uriOut), CHILD_CA_FILE_NAME));
  const output = prepareUriFile(input.uriOut, owner, seams);
  try {
    const client = await connectAdmin(target, ca, deadlineMs, startedAt, "provision_failed").catch(error => { throw error instanceof DeadlineReached ? new DeploymentPostgresError("provision_failed") : error; });
    let password: string, hadRole: boolean;
    try {
      ({ hasRole: hadRole } = await adminState(client, role, schema));
      password = randomBytes(32).toString("base64url");
      await provisionRole(client, role, schema, password);
    } catch (error) {
      throw error instanceof DeploymentPostgresError ? error : new DeploymentPostgresError("provision_failed");
    } finally { await client.close(); }
    // The password has rotated: a refusal from the write (a swapped directory on a platform without /proc) is a failed provisioning, not a refused input.
    try {
      if (ca === undefined) output.write(childUri(target, role, password));
      else output.write(childUri(target, role, password, childCaPath ?? path.join(path.dirname(input.uriOut), CHILD_CA_FILE_NAME)), `${ca.join("\n")}\n`);
    } catch { throw new DeploymentPostgresError("provision_failed"); }
    return { schema, role, created: !hadRole, rotated: hadRole };
  } finally { output.close(); }
}

/**
 * Drops the deployment's sessions, schema, grants and role over the admin connection. Idempotent: erasing a deployment that was
 * not provisioned succeeds with `existed: false`. A failure part-way, or the 60-second bound, is `erase_incomplete`.
 */
export async function eraseDeploymentPostgres(input: DeploymentPostgresSecrets & { readonly deploymentId: string }): Promise<{ readonly existed: boolean }> {
  refuseProcessEnvironment();
  const startedAt = Date.now();
  const { target, ca, role, schema } = inputs(input, input?.deploymentId);
  const deadlineMs = OPERATION_DEADLINE_MS;
  const client = await connectAdmin(target, ca, deadlineMs, startedAt, "erase_incomplete").catch(error => { throw error instanceof DeadlineReached ? new DeploymentPostgresError("erase_incomplete") : error; });
  try {
    const { hasRole, hasSchema } = await adminState(client, role, schema).catch(error => { throw error instanceof DeadlineReached ? new DeploymentPostgresError("erase_incomplete") : error; });
    try {
      await client.query("SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename = $1 AND pid <> pg_catalog.pg_backend_pid()", [role]);
      await client.query(`DROP SCHEMA IF EXISTS ${ident(schema)} CASCADE`);
      if ((await client.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rows.length > 0) {
        await client.query(`DROP OWNED BY ${ident(role)}`);
        await client.query(`DROP ROLE ${ident(role)}`);
      }
    } catch { throw new DeploymentPostgresError("erase_incomplete"); }
    return { existed: hasRole || hasSchema };
  } finally { await client.close(); }
}
