/**
 * Test support: a real `node:http` registry on loopback that answers the Hub registry's paths
 * (`/omega-hub/v1/...`) the way the Future AGI registry does: approved versions only, 404 for anything
 * else, 410 tombstones, 301 `{movedTo}`, the bundle headers, the blocklist with its ETag (304 on
 * `If-None-Match`), Hub-token-only submissions. It records every request, so tests can count them
 * and check what they carry.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { packEntry, readBundle, readManifest } from "@omega/hub";

export const TEST_TOKEN = `ohp_${"T".repeat(20)}${"0123456789".repeat(2)}`;
/** A well-formed Hub token of an organisation the rollout has not admitted. */
export const OTHER_TOKEN = `ohp_${"U".repeat(20)}${"0123456789".repeat(2)}`;

/**
 * The Hub's rollout as the Future AGI registry enforces it (READINESS 3.13; `omega_rollout.hub_gate`):
 * `open` answers everyone (S3 at 100%); `admitted` answers only requests carrying an admitted Hub
 * token and gives everyone else 404 `product_not_admitted`; `installs-paused` answers bundle
 * downloads with 503 `product_paused`; `unavailable` answers every request with 503
 * `verification_unavailable`. Both 503s carry Retry-After: 30.
 */
export type FakeRollout = "open" | "admitted" | "installs-paused" | "unavailable";

export interface FakeVersion {
  readonly publisher: string;
  readonly name: string;
  readonly version: string;
  readonly tier: "official" | "verified" | "community";
  bundle: Buffer;
  digest: string;
  bundleSha256: string;
  readonly manifest: Record<string, unknown>;
  status: "approved" | "yanked";
  /** The approved bundle's files as the registry lists them (`files` in a version's detail); undefined serves none. */
  files: { path: string; bytes: number; sha256: string }[] | undefined;
  /** Served instead of the real bundle bytes, or as the header (a tampered transfer). */
  servedBytes?: Buffer | undefined;
  servedHeader?: string | undefined;
}

export interface FakeSubmission {
  readonly id: string;
  status: string;
  readonly name: string | null;
  readonly version: string | null;
  readonly fields: Record<string, string>;
  readonly bundle: Buffer;
  /** States the next GETs move through, one per GET. */
  script: string[];
  extra: Record<string, unknown>;
}

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

const DISCLOSURE = {
  summary: "Runs on a scripted model with no key; calls your chosen vendor when you pass --live.",
  network: "Your chosen model vendor only, and only in a live run.",
  files: "Reads nothing outside its folder. Writes nothing.",
  shell: "None.",
  background: "None. It exits when it has printed its answer.",
  credentials: "Reads the model key named under Keys needed. Stores nothing."
};

export interface FakeBlocklist {
  entries: { ref: string; versions: string[]; digests: string[]; bundleSha256: string[]; category: string; at: string }[];
  digests: { digest: string | null; bundleSha256: string | null; category: string; at: string }[];
}

/** The registry's file list for a bundle (`omega_hub.services.bundles.file_list`): `rel` for entry/, `source/<rel>` for source/. */
export function fileList(bundle: Buffer): { path: string; bytes: number; sha256: string }[] {
  const { entry, source } = readBundle(bundle);
  const row = (name: string, data: Buffer) => ({ path: name, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  return [...[...entry].map(([rel, data]) => row(rel, data)), ...[...source].map(([rel, data]) => row(`source/${rel}`, data))];
}

export class FakeRegistry {
  readonly requests: RecordedRequest[] = [];
  readonly versions = new Map<string, FakeVersion>();
  readonly tombstones = new Map<string, { category: string; at: string }>();
  /** `GET /blocklist` (`omega-hub-blocklist/v1`), served with an ETag and 304 on `If-None-Match`. */
  readonly blocklist: FakeBlocklist = { entries: [], digests: [] };
  /** `remixOf` in a version's detail, by `publisher/name@version`. */
  readonly remixOf = new Map<string, string>();
  readonly moves = new Map<string, string>();
  readonly submissions = new Map<string, FakeSubmission>();
  readonly publisher = { handle: "future-agi", tier: "official" as const };
  rollout: FakeRollout = "open";
  readonly admittedTokens = new Set([TEST_TOKEN]);
  url = "";
  private readonly server = createServer((req, res) => void this.handle(req, res));

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/omega-hub/v1`;
    return this;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Approve a version: pack `entryDir` the way the registry's checker canonicalises an upload. */
  approve(entryDir: string, options: { publisher?: string; tier?: FakeVersion["tier"]; version?: string } = {}): FakeVersion {
    const packed = packEntry(entryDir);
    const manifest = readManifest(entryDir).manifest as unknown as Record<string, unknown>;
    const found: FakeVersion = {
      publisher: options.publisher ?? "future-agi", name: packed.id, version: options.version ?? packed.version ?? "1.0.0", tier: options.tier ?? "official",
      bundle: packed.bundle, digest: packed.digest, bundleSha256: packed.bundleSha256, manifest, status: "approved", files: fileList(packed.bundle)
    };
    this.versions.set(`${found.publisher}/${found.name}@${found.version}`, found);
    return found;
  }

  /** Remove an entry as a maintainer does: a tombstone (410) and every version's digest and bundle hash on the blocklist. */
  remove(ref: string, category: string, at = "2026-10-14"): void {
    const versions = [...this.versions.values()].filter((item) => `${item.publisher}/${item.name}` === ref);
    this.tombstones.set(ref, { category, at: `${at}T00:00:00Z` });
    this.blocklist.entries.push({ ref, versions: versions.map((item) => item.version), digests: versions.map((item) => item.digest), bundleSha256: versions.map((item) => item.bundleSha256), category, at });
  }

  /** Move an entry as a maintainer does: its versions answer at `to`, and `from` answers 301 `{movedTo}`. */
  move(from: string, to: string): void {
    const [publisher = "", name = ""] = to.split("/");
    for (const [key, item] of [...this.versions]) {
      if (`${item.publisher}/${item.name}` !== from) continue;
      this.versions.delete(key);
      this.versions.set(`${to}@${item.version}`, { ...item, publisher, name });
    }
    this.moves.set(from, to);
  }

  /** Lift every block (a maintainer's restore). */
  restore(ref: string): void {
    this.tombstones.delete(ref);
    this.blocklist.entries = this.blocklist.entries.filter((item) => item.ref !== ref);
  }

  private blocklistBody(): { body: string; etag: string } {
    const body = JSON.stringify({ schema: "omega-hub-blocklist/v1", generatedAt: "2026-10-14T09:00:00+00:00", entries: this.blocklist.entries, digests: this.blocklist.digests });
    return { body, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
  }

  private latest(ref: string): FakeVersion | null {
    const all = [...this.versions.values()].filter((item) => `${item.publisher}/${item.name}` === ref && item.status === "approved");
    return all.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0] ?? null;
  }

  private detail(item: FakeVersion) {
    const { disclosure: _draft, ...manifest } = item.manifest;
    return {
      ref: `${item.publisher}/${item.name}@${item.version}`, version: item.version, manifest, digest: item.digest, bundleSha256: item.bundleSha256,
      bundleBytes: item.bundle.length, ...(item.files ? { files: item.files } : {}), status: item.status, yankedReason: item.status === "yanked" ? "a test yank" : null, disclosure: DISCLOSURE,
      sourceCommit: "a".repeat(40), approvedAt: "2026-10-14T00:00:00Z", remixOf: this.remixOf.get(`${item.publisher}/${item.name}@${item.version}`) ?? null, capabilities: { cli: true }, checkSummary: { steps: { "sandbox-run": "pass" } }
    };
  }

  private card(ref: string) {
    const latest = this.latest(ref);
    const any = latest ?? [...this.versions.values()].find((item) => `${item.publisher}/${item.name}` === ref);
    if (!any) return null;
    return {
      ref, publisher: { handle: any.publisher, displayName: any.publisher === "future-agi" ? "Future AGI" : any.publisher, tier: any.tier }, name: any.name,
      kind: any.manifest.kind, title: any.manifest.title, tagline: any.manifest.tagline, tags: any.manifest.tags ?? [], latestVersion: latest?.version ?? null,
      likes: 0, installs30d: 0, noKeyNeeded: true, remixOf: null, ranked: true
    };
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    if (Buffer.isBuffer(body)) {
      res.writeHead(status, { "content-type": "application/gzip", ...headers });
      res.end(body);
      return;
    }
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  private error(res: ServerResponse, status: number, code: string, extra: Record<string, unknown> = {}) {
    this.send(res, status, { error: { code, message: code.toLowerCase().replaceAll("_", " "), fix: "" }, ...extra });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    this.requests.push({ method: req.method ?? "GET", path: `${url.pathname}${url.search}`, headers: req.headers });
    const route = url.pathname.replace(/^\/omega-hub\/v1/, "");
    const token = req.headers["x-omega-hub-token"];
    const authed = token === TEST_TOKEN;
    if (this.rollout === "unavailable") return this.send(res, 503, { error: { code: "verification_unavailable", message: "Verification unavailable", fix: "" } }, { "retry-after": "30" });
    if (this.rollout === "admitted" && !(typeof token === "string" && this.admittedTokens.has(token))) return this.send(res, 404, { error: { code: "product_not_admitted", message: "Not found.", fix: "" } });
    if (this.rollout === "installs-paused" && route.endsWith("/bundle")) return this.send(res, 503, { error: { code: "product_paused", message: "Paused", fix: "" } }, { "retry-after": "30" });
    if (route === "/me") return authed ? this.send(res, 200, { user: { email: "a@example.test" }, publishers: [this.publisher], isMaintainer: false, token: { publisher: this.publisher.handle, expiresAt: "2027-01-12T00:00:00Z" } }) : this.error(res, 401, "OMEGA_HUB_UNAUTHENTICATED");
    if (route === "/blocklist") {
      const { body: list, etag } = this.blocklistBody();
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { etag });
        res.end();
        return;
      }
      return this.send(res, 200, JSON.parse(list), { etag, "cache-control": "public, max-age=300" });
    }
    if (route === "/submissions") return this.submissionsRoute(req.method ?? "GET", authed, req.headers["content-type"] ?? "", body, res);
    const sub = /^\/submissions\/([0-9a-f-]{36})$/.exec(route);
    if (sub) return this.submissionRoute(sub[1] as string, authed, res);
    if (route === "/entries") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const refs = [...new Set([...this.versions.values()].map((item) => `${item.publisher}/${item.name}`))].sort();
      const results = refs.map((ref) => this.card(ref)).filter((card) => card && card.latestVersion && (!q || `${card.ref} ${card.title}`.toLowerCase().includes(q)));
      return this.send(res, 200, { count: results.length, next: null, previous: null, results });
    }
    const match = /^\/entries\/([^/]+)\/([^/]+)(?:\/versions\/([^/]+)(\/bundle)?)?$/.exec(route);
    if (!match) return this.error(res, 404, "OMEGA_HUB_NOT_FOUND");
    const [, publisher, name, version, bundle] = match;
    const ref = `${publisher}/${name}`;
    const moved = this.moves.get(ref);
    if (moved) return this.send(res, 301, { movedTo: moved }, { location: url.pathname.replace(`/entries/${ref}`, `/entries/${moved}`) });
    const stone = this.tombstones.get(ref);
    if (stone) return this.error(res, 410, "OMEGA_HUB_GONE", { tombstone: { ref, ...stone } });
    const card = this.card(ref);
    if (!card) return this.error(res, 404, "OMEGA_HUB_NOT_FOUND");
    if (version === undefined) {
      const latest = this.latest(ref);
      return this.send(res, 200, { ...card, latest: latest ? this.detail(latest) : null, discord: "https://discord.com/invite/n2tCUKBkAw" });
    }
    const item = this.versions.get(`${ref}@${version}`);
    if (!item) return this.error(res, 404, "OMEGA_HUB_NOT_FOUND");
    if (!bundle) return this.send(res, 200, this.detail(item));
    const bytes = item.servedBytes ?? item.bundle;
    return this.send(res, 200, bytes, { "x-omega-hub-digest": item.digest, "x-omega-hub-bundle-sha256": item.servedHeader ?? createHash("sha256").update(bytes).digest("hex"), "cache-control": "no-store" });
  }

  private async submissionsRoute(method: string, authed: boolean, contentType: string, body: Buffer, res: ServerResponse): Promise<void> {
    if (!authed) return this.error(res, 401, "OMEGA_HUB_UNAUTHENTICATED");
    if (method === "GET") return this.send(res, 200, [...this.submissions.values()].map((item) => this.submissionView(item)));
    const form = await new Request("http://127.0.0.1/", { method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(body) }).formData();
    const upload = form.get("bundle");
    if (!(upload instanceof Blob)) return this.error(res, 400, "OMEGA_HUB_INVALID");
    const fields: Record<string, string> = {};
    form.forEach((value, key) => {
      if (typeof value === "string") fields[key] = value;
    });
    const id = randomUUID();
    this.submissions.set(id, { id, status: "received", name: fields.name ?? null, version: fields.version ?? null, fields, bundle: Buffer.from(await upload.arrayBuffer()), script: [], extra: {} });
    return this.send(res, 201, { id, status: "received", url: `http://127.0.0.1/app/dashboard/hub/submissions/${id}` });
  }

  private submissionRoute(id: string, authed: boolean, res: ServerResponse): void {
    const found = this.submissions.get(id);
    if (!authed) return this.error(res, 401, "OMEGA_HUB_UNAUTHENTICATED");
    if (!found) return this.error(res, 404, "OMEGA_HUB_NOT_FOUND");
    const next = found.script.shift();
    if (next) found.status = next;
    return this.send(res, 200, this.submissionView(found));
  }

  private submissionView(item: FakeSubmission) {
    return {
      id: item.id, publisher: this.publisher.handle, channel: "cli", status: item.status, statusText: `the ${item.status} text`, name: item.name, version: item.version,
      hints: { name: item.name, version: item.version }, createdAt: "2026-10-14T00:00:00Z", updatedAt: "2026-10-14T00:05:00Z", report: null, checkSummary: null,
      decision: null, confirmedDisclosure: null, published: null, url: `http://127.0.0.1/app/dashboard/hub/submissions/${item.id}`, ...item.extra
    };
  }
}
