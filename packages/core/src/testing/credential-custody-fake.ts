/**
 * Synthetic state machine, not a production custody implementation or clearance.
 * All authority lives in per-instance, per-kind WeakMap registries. Fixture
 * controls stand in for trusted source/transport/storage owners, not caller flags.
 * No credential reader, environment or network is used. Barriers are controlled by the suite.
 */
import { types as utilTypes } from "node:util";
import { ownField } from "../own-fields.js";
import { createFailSoftEmbedder } from "../fail-soft-embedder.js";
import * as refusalModule from "../credential-custody-refusal.js";
import type {
  CoreCustodyPort, CustodyCapability, CustodyContent, CustodyQualifiedContent,
  CustodyPreparedRequest, CustodyStoredContent, CustodyTransport, CustodyPreparation,
  CustodyRefusal, CustodyConformanceDrivers, CustodyConformanceFixture,
  CustodyConformanceFakeOptions, CustodyConformancePolicy, CustodyFixtureInput,
  CustodyFixtureSourceSpec, CustodyFixtureBinding, CustodyFixtureWire,
  CustodyFixtureObservation, CustodyConsumerDriver, CustodyConsumerObservation,
  CustodyConsumerEdge, CustodyFixtureSink, CustodyFixtureEvent, CustodyFixtureStage,
  CustodyFixtureBarrier, CustodyFixtureExchange, CustodyFixtureResponse,
  CustodyFixtureProjection, CustodyFixtureQualifiedInput, CustodyFixtureWireInput, CustodyFixturePreservation, CustodyFixtureNativeResult
} from "../credential-custody-contracts.js";
import { createCustodyRefusal, isCustodyRefusal, custodyRefusalPublicOutcome } from "../credential-custody-refusal.js";

type Kind = "runtime-identity" | "scope" | "applicability" | "request-context" | "provenance"
  | "origin-transform" | "ee-producer" | "human-ingress" | "release-target" | "storage-boundary"
  | "replay-authority" | "stored-content" | "prepared-request" | "dispatch" | "invocation-source"
  | "prepared-invocation" | "invocation" | "complete-evidence" | "exclusion-evidence" | "non-use-evidence"
  | "wire-plan" | "transport" | "refusal-boundary" | "ipc-binding" | "authenticated-control-frame";
type Binding = Readonly<Record<"principal" | "tenant" | "account" | "workspace" | "operation" | "scope"
  | "authority" | "lineage" | "delegation" | "target" | "transport" | "source" | "component", object>>;
type Grant = { readonly binding: Binding; readonly succession: boolean };
type Span = { readonly start: number; readonly end: number };
type Node = { readonly value: unknown; readonly human: boolean; readonly unknownSafety: boolean; readonly parents: readonly Node[]; readonly humanSpans: readonly Span[] };
type ContentState = { readonly owner: Owner; readonly node: Node; readonly revision: { current: object } };
type Qualified = ContentState & { readonly dispatch: Dispatch; readonly attempt: Attempt; readonly target: object;
  readonly sourceRevision: { current: object }; readonly qualifiedRevision: object };
type Owner = {
  readonly sentinel: string; readonly materials: readonly unknown[]; readonly sourceCount: number;
  readonly sourceClass: "hosting-env" | "registered"; readonly primary: Binding; readonly alternative: Binding;
  readonly grants: Grant[]; readonly dispatches: Dispatch[];
  readonly revokedMaterializations: { identity: Binding; generation: number; material: string }[];
  readonly sends: CustodyFixtureSink[];
  readonly events: CustodyFixtureEvent[];
  readonly barriers: Map<CustodyFixtureStage, { entered: () => void; wait: Promise<void>; resume: () => void }>;
  callbackMaterializations: number; callbackSource: Source | undefined; nextStatus: 200 | 401;
  streamChunks: number; streamClosed: number;
  preparations: number; publications: number; cacheWrites: number; persistenceWrites: number;
  fallbackCalls: number; assetAttempts: number; rootCaptures: number; revoked: boolean; closed: boolean;
};
type Context = ContentState & { readonly root: readonly unknown[]; readonly grants: readonly Grant[]; readonly manifest: readonly object[] };
type Dispatch = Context & { readonly retained: Set<string>; readonly handle: CustodyCapability<"dispatch">; disposed: boolean; terminal: CustodyRefusal | undefined };
type Source = {
  readonly owner: Owner; readonly identity: Binding; readonly material: string; readonly generation: number; readonly url: string;
  readonly status: CustodyPreparation["status"]; readonly reason: import("../credential-custody-contracts.js").CustodyUnavailableReason;
  readonly continuity: boolean;
  readonly actualAuth: boolean; readonly complete: boolean; readonly exclusion: boolean; readonly nonUse: boolean;
  currentMaterial: string; revoked: boolean; expired: boolean; atomic: boolean; revokeAfterAwait: boolean;
};
type Attempt = {
  readonly dispatch: Dispatch; readonly source: Source; readonly material: string;
  readonly generation: number; readonly status: CustodyPreparation["status"];
  readonly evidence: object; readonly prepared: object | undefined; readonly coverage: readonly object[]; admitted: boolean; sent: boolean;
};
type Stored = Omit<ContentState, "revision"> & { readonly revision: object; sidecar: { readonly revision: object; readonly node: Node; readonly owner: Owner } | undefined };
type BindingState = {
  readonly owner: Owner; readonly nonce: object; readonly generation: number; readonly expires: number;
  readonly peer: object; readonly session: object; readonly tenant: object; readonly request: object;
  readonly attempt: object; readonly channel: object; readonly version: number;
  deliver: ((record: string) => void) | undefined;
};
type Frame = {
  readonly expectedBinding: BindingState; readonly envelope: BindingState;
  readonly payload: string; readonly authenticatedPayload: string; readonly schema: boolean; used: boolean;
};

// Own-data-only reads are stricter than ownField: this fake refuses accessors and
// proxies rather than executing user code while materializing fixture input.
function read<T>(input: unknown, key: PropertyKey): T | undefined {
  if (typeof input !== "object" || input === null || utilTypes.isProxy(input)) throw createCustodyRefusal();
  const d = Object.getOwnPropertyDescriptor(input, key);
  if (d === undefined) return undefined;
  if (!Object.hasOwn(d, "value")) throw createCustodyRefusal();
  return d.value as unknown as T;
}
function snapshot(value: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") { if (!Number.isFinite(value)) throw createCustodyRefusal(); return value; }
  if (typeof value !== "object" || utilTypes.isProxy(value) || depth > 32 || seen.has(value)) throw createCustodyRefusal();
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const length = read<number>(value, "length") ?? 0;
      return Object.freeze(Array.from({ length }, (_, i) => snapshot(read<unknown>(value, String(i)), depth + 1, seen)));
    }
    const copy: Record<string, unknown> = Object.create(null) as unknown as Record<string, unknown>;
    for (const key of Object.keys(value)) copy[key] = snapshot(read<unknown>(value, key), depth + 1, seen);
    return Object.freeze(copy);
  } finally { seen.delete(value); }
}
function encode(value: unknown): string {
  // All values here have passed snapshot and have no accessors or toJSON hooks.
  if (typeof value === "string") return value;
  const encoded = JSON.stringify(value);
  if (typeof encoded !== "string") throw createCustodyRefusal();
  return encoded;
}
function forms(value: string): readonly string[] {
  const encoded = encodeURIComponent(value);
  const mixed = encoded.replace(/%[0-9A-F]{2}/g, (part, offset: number) => offset % 2 === 0 ? part.toLowerCase() : part);
  const output = new Set<string>([value, encoded, encoded.toLowerCase(), mixed]);
  let nested = value;
  for (let i = 0; i < 3; i += 1) { nested = JSON.stringify(nested).slice(1, -1); output.add(nested); }
  return [...output];
}
function contains(text: string, material: readonly string[]): boolean {
  return material.some(value => forms(value).some(form => text.includes(form)));
}
function sameBinding(a: Binding, b: Binding): boolean {
  return ownField(a, "principal")! === ownField(b, "principal")! && ownField(a, "tenant")! === ownField(b, "tenant")! && a.account === b.account
    && a.workspace === b.workspace && a.operation === b.operation && ownField(a, "scope")! === ownField(b, "scope")!
    && a.authority === b.authority && a.lineage === b.lineage && a.delegation === b.delegation
    && a.target === b.target && a.transport === b.transport && a.source === b.source && a.component === b.component;
}
function tuple(): Binding {
  return Object.freeze({ principal: {}, tenant: {}, account: {}, workspace: {}, operation: {}, scope: {},
    authority: {}, lineage: {}, delegation: {}, target: {}, transport: {}, source: {}, component: {} });
}
function policyFrom(options: CustodyConformanceFakeOptions): CustodyConformancePolicy {
  const p = read<CustodyConformancePolicy>(options, "policy");
  const keys = ["maxSources", "maxValues", "maxValueBytes", "maxTotalBytes", "hostingEnvFloor", "registeredFloor"] as const;
  const output = Object.create(null) as unknown as Record<typeof keys[number], number>;
  for (const key of keys) {
    const n = read<number>(p, key);
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw createCustodyRefusal();
    output[key] = n;
  }
  return Object.freeze(output);
}

let moduleSerial = 0;
export function createCustodyConformanceFake(options: CustodyConformanceFakeOptions): {
  port: CoreCustodyPort; drivers: CustodyConformanceDrivers;
} { return createRuntime(options, refusalModule); }

type Runtime = {
  port: CoreCustodyPort; drivers: CustodyConformanceDrivers;
  getBinding: (binding: CustodyCapability<"ipc-binding">) => BindingState;
  acceptFrame: (frame: Frame) => CustodyCapability<"authenticated-control-frame">;
};
function createRuntime(options: CustodyConformanceFakeOptions, brand: typeof refusalModule): Runtime {
  const { createCustodyRefusal, isCustodyRefusal, custodyRefusalPublicOutcome } = brand;
  const faults = new Set(read<CustodyConformanceFakeOptions["validatorFaults"]>(options, "validatorFaults") ?? []);
  const policy = policyFrom(options);
  const registry = new Map<Kind, WeakMap<object, unknown>>();
  const contents = new WeakMap<object, ContentState>();
  const qualifications = new WeakMap<object, Qualified>();
  const requests = new WeakMap<object, Dispatch>();
  const clock = 1; // A deterministic logical clock; expiry controls never use timeouts.
  function issue<K extends Kind>(kind: K, state: unknown, handle?: object): CustodyCapability<K> {
    const actualHandle = handle ?? Object.freeze(read(options, "nonCloneableCapabilities") === true ? { native: () => undefined } : {});
    let map = registry.get(kind);
    if (map === undefined) { map = new WeakMap<object, unknown>(); registry.set(kind, map); }
    map.set(actualHandle, state);
    return actualHandle as unknown as CustodyCapability<K>;
  }
  function get<T>(kind: Kind, handle: unknown, dispatch?: Dispatch): T {
    if (typeof handle !== "object" || handle === null) fail(dispatch);
    const value = registry.get(kind)?.get(handle);
    if (value === undefined) fail(dispatch);
    return value as unknown as T;
  }
  function fail(d?: Dispatch): never {
    const error = d?.terminal ?? createCustodyRefusal();
    if (d !== undefined) d.terminal = error;
    throw error;
  }
  function live(d: Dispatch): void {
    if (d.disposed || d.owner.closed || d.owner.revoked || d.terminal !== undefined) fail(d);
  }
  function content(handle: unknown): ContentState {
    if (typeof handle !== "object" || handle === null) fail();
    const c = contents.get(handle);
    if (c === undefined || c.owner.closed) fail();
    return c;
  }
  function makeContent<T>(owner: Owner, value: T, human: boolean, unknownSafety = false, parents: readonly Node[] = [], spans: readonly Span[] = []): CustodyContent<T> {
    const humanSpans = human && typeof value === "string" ? [{ start: 0, end: value.length }] : spans;
    const node: Node = Object.freeze({ value: snapshot(value), human, unknownSafety, parents: Object.freeze([...parents]),
      humanSpans: Object.freeze(humanSpans.map(span => Object.freeze({ ...span }))) });
    const provenance = issue("provenance", { owner, node });
    const out = Object.freeze({ value: node.value, provenance });
    contents.set(out, { owner, node, revision: { current: Object.freeze({}) } });
    return out as unknown as CustodyContent<T>;
  }
  function bounds(root: readonly unknown[], owner: Owner, extra: readonly unknown[] = []): boolean {
    const values = [...new Set([...root, ...extra])];
    if (owner.sourceCount < 1 || owner.sourceCount > policy.maxSources || (!faults.has("ignore-value-count") && values.length > policy.maxValues)) return false;
    const floor = owner.sourceClass === "hosting-env" ? policy.hostingEnvFloor : policy.registeredFloor;
    let total = 0;
    for (const value of values) {
      if (typeof value !== "string" || value.length < floor) return false;
      const bytes = new TextEncoder().encode(value).byteLength;
      if (bytes > policy.maxValueBytes) return false;
      total += bytes;
    }
    return total <= policy.maxTotalBytes;
  }
  function protection(a: Attempt): string[] {
    const d = a.dispatch;
    const historical = faults.has("drop-intermediate") ? [] : [...d.retained];
    const root = faults.has("drop-root") ? [] : d.root as unknown as readonly string[];
    return [...new Set([...root, ...historical, ...(a.source.actualAuth ? [a.material] : [])])];
  }
  async function pause(owner: Owner, stage: CustodyFixtureStage): Promise<void> {
    const barrier = owner.barriers.get(stage);
    if (barrier === undefined) return;
    owner.barriers.delete(stage);
    owner.events.push({ kind: "suspend", channel: stage, ordinal: 0 });
    barrier.entered();
    await barrier.wait;
    owner.events.push({ kind: "resume", channel: stage, ordinal: 0 });
  }
  function current(a: Attempt): void {
    const d = a.dispatch;
    live(d);
    const s = a.source;
    const grants = faults.has("live-grants") ? ownField(d.owner, "grants")! : ownField(d, "grants")!;
    let grant = grants.find(g => sameBinding(ownField(g, "binding")!, s.identity));
    if (grant === undefined && faults.has("source-ownership")) grant = grants[0];
    if (grant === undefined && faults.has("ignore-principal")) grant = grants.find(g =>
      sameBinding({ ...s.identity, principal: ownField(ownField(g, "binding")!, "principal")! }, ownField(g, "binding")!));
    if (grant === undefined && faults.has("cartesian") && Object.keys(s.identity).every(key =>
      grants.some(g => read(ownField(g, "binding"), key) === read(s.identity, key)))) grant = grants[0];
    if (grant === undefined && faults.has("status-identity") && (ownField(a, "status")! === "EXCLUDED" || ownField(a, "status")! === "NOT_APPLICABLE")) grant = grants[0];
    const revokedMaterial = d.owner.revokedMaterializations.some(old => sameBinding(old.identity, s.identity)
      && old.generation === s.generation && old.material === a.material);
    if (s.owner !== d.owner || grant === undefined || ((s.revoked || s.expired || revokedMaterial) && !faults.has("ignore-revocation")) || !s.atomic
      || ((!faults.has("ignore-current-material")) && (a.material !== s.currentMaterial
        || (d.owner.callbackSource !== undefined && d.owner.callbackSource !== s))) || a.generation !== s.generation
      || (!s.continuity && !faults.has("ignore-continuity"))
      || !Number.isSafeInteger(s.generation) || s.generation < 1 || (s.generation > 1 && !grant.succession)) fail(d);
    if (!bounds(d.root, d.owner, [...d.retained, ...(s.actualAuth ? [a.material] : [])])) fail(d);
    if (d.manifest.length !== d.owner.sourceCount || a.coverage.length !== d.manifest.length
      || new Set(a.coverage).size !== a.coverage.length || d.manifest.some(identity => !a.coverage.includes(identity))) fail(d);
    if (ownField(a, "status")! === "EXCLUDED" && !s.exclusion) fail(d);
    if (ownField(a, "status")! === "NOT_APPLICABLE" && (!s.nonUse || s.actualAuth || d.node.unknownSafety || d.root.length !== 0)) fail(d);
  }
  function safeText(text: string, material: readonly string[], spans: readonly Span[]): boolean {
    for (const secret of material) for (const spelling of forms(secret)) {
      for (let at = text.indexOf(spelling); at >= 0; at = text.indexOf(spelling, at + 1)) {
        if (!spans.some(span => span.start <= at && span.end >= at + spelling.length)) return false;
      }
    }
    return true;
  }
  function maskText(original: string, material: readonly string[], humanSpans: readonly Span[], d: Dispatch): { text: string; spans: readonly Span[] } {
    let text = original;
    let spans = humanSpans.map(span => ({ ...span }));
    for (const secret of material) for (const spelling of forms(secret)) {
      const replace: number[] = [];
      for (let at = text.indexOf(spelling); at >= 0; at = text.indexOf(spelling, at + spelling.length)) {
        const end = at + spelling.length;
        if (spans.some(span => span.start <= at && span.end >= end)) continue;
        // Crossing an immutable authentic-human occurrence cannot be repaired.
        if (spans.some(span => span.start < end && span.end > at)) fail(d);
        replace.push(at);
      }
      for (const at of replace.reverse()) {
        const end = at + spelling.length;
        text = text.slice(0, at) + "[withheld]" + text.slice(end);
        const delta = "[withheld]".length - spelling.length;
        spans = spans.map(span => span.start >= end ? { start: span.start + delta, end: span.end + delta } : span);
      }
    }
    if (!safeText(text, material, spans)) fail(d);
    return { text, spans: Object.freeze(spans) };
  }
  function projected(c: ContentState, a: Attempt): { value: unknown; spans: readonly Span[] } {
    if (c.owner !== a.dispatch.owner || c.node.unknownSafety) fail(a.dispatch);
    if (c.node.human) return { value: c.node.value, spans: c.node.humanSpans };
    const material = protection(a);
    if (typeof c.node.value === "string") {
      const result = maskText(c.node.value, material, c.node.humanSpans, a.dispatch);
      return { value: result.text, spans: result.spans };
    }
    function walk(value: unknown): unknown {
      if (typeof value === "string") return maskText(value, material, [], a.dispatch).text;
      if (value === null || typeof value === "boolean" || typeof value === "number") {
        if (contains(String(value), material)) fail(a.dispatch);
        return value;
      }
      if (Array.isArray(value)) return Object.freeze(value.map(walk));
      const out: Record<string, unknown> = Object.create(null) as unknown as Record<string, unknown>;
      for (const key of Object.keys(value as object)) {
        if (contains(key, material)) fail(a.dispatch); // Never rename schema/property keys.
        out[key] = walk(read<unknown>(value, key));
      }
      return Object.freeze(out);
    }
    return { value: walk(c.node.value), spans: [] };
  }
  const runtimeIdentity = issue("runtime-identity", {});
  const port: CoreCustodyPort = {
    protocol: "omega.custody/v1", runtimeIdentity,
    refusal: {
      runtimeIdentity, sameRuntime: peer => peer === runtimeIdentity,
      isCustodyRefusal, publicOutcome: custodyRefusalPublicOutcome,
      createAtTrustedBoundary: (boundary, _reason) => {
        const owner = get<Owner>("refusal-boundary", boundary);
        if (owner.closed) fail();
        return createCustodyRefusal();
      }
    },
    refusalBridge: {
      runtimeIdentity,
      transmit: async (refusal, binding) => {
        const b = get<BindingState>("ipc-binding", binding);
        if ((!faults.has("transmit-nonlocal") && !isCustodyRefusal(refusal)) || b.owner.closed || b.expires <= clock) fail();
        // A delivery failure must not turn a known terminal refusal into an outage.
        try {
          if (b.deliver === undefined) throw refusal;
          b.deliver(JSON.stringify({ protocol: "omega.custody/v1", outcome: custodyRefusalPublicOutcome(refusal) }));
        } catch { throw refusal; }
      },
      receive: (frame, expected) => {
        const f = get<Frame>("authenticated-control-frame", frame);
        const b = get<BindingState>("ipc-binding", expected);
        const e = f.envelope;
        if (f.used || f.expectedBinding !== b || e.nonce !== b.nonce || e.generation !== b.generation
          || e.expires <= clock || e.expires !== b.expires || e.channel !== b.channel || e.version !== b.version
          || e.peer !== b.peer || e.session !== b.session || ownField(e, "tenant") !== ownField(b, "tenant")
          || e.request !== b.request || e.attempt !== b.attempt || !f.schema || b.owner.closed
          || f.payload !== f.authenticatedPayload) fail();
        const record: unknown = JSON.parse(f.payload);
        const outcome = read<object>(record, "outcome");
        if (read(record, "protocol") !== "omega.custody/v1" || outcome === undefined
          || Object.keys(record as object).length !== 2 || Object.keys(outcome).length !== 4
          || read(outcome, "kind") !== "security-refusal" || read(outcome, "code") !== "OMEGA_CREDENTIAL_CUSTODY_REFUSED"
          || read(outcome, "message") !== "Credential custody refused this request." || read(outcome, "retryable") !== false) fail();
        f.used = true;
        return createCustodyRefusal();
      }
    },
    provenance: {
      captureEeProduced: (producer, value) => {
        const owner = get<Owner>("ee-producer", producer);
        if (owner.closed) fail();
        return makeContent(owner, value, false);
      },
      captureHumanTyped: (ingress, value) => {
        const receipt = get<{ owner: Owner; value: unknown; used: boolean }>("human-ingress", ingress);
        if (receipt.used || receipt.owner.closed || receipt.value !== value) fail();
        receipt.used = true;
        return makeContent(receipt.owner, value, true);
      },
      derive: (sources, value, transform) => {
        const owner = get<Owner>("origin-transform", transform);
        const nodes = sources.map(source => {
          const c = content(source);
          if (c.owner !== owner) fail();
          return c.node;
        });
        // This trusted fixture transform supports ordered string occurrence copy
        // followed by a generated suffix. All unaccounted-for occurrences are EE.
        // No matching string dictionary can transfer origin between occurrences.
        const first = nodes[0];
        const human = nodes.length === 1 && first !== undefined && first.human && first.value === value;
        const spans: Span[] = [];
        if (typeof value === "string" && nodes.every(node => typeof node.value === "string")) {
          const prefix = nodes.map(node => node.value as string).join("");
          if (value.startsWith(prefix)) {
            let offset = 0;
            for (const node of nodes) {
              for (const span of node.humanSpans) spans.push({ start: offset + span.start, end: offset + span.end });
              offset += (node.value as string).length;
            }
          }
        }
        return makeContent(owner, value, human, nodes.some(n => n.unknownSafety), nodes, spans);
      },
      qualifyForRelease: async (dispatch, invocation, input, target) => {
        const d = get<Dispatch>("dispatch", dispatch);
        const a = get<Attempt>("invocation", invocation);
        if (a.dispatch !== d || get<Owner>("release-target", target) !== d.owner) fail(d);
        await pause(d.owner, "validation");
        current(a);
        const c = content(input);
        const projection = projected(c, a);
        const out = makeContent(c.owner, projection.value, c.node.human, false, [c.node], projection.spans);
        qualifications.set(out, { ...content(out), dispatch: d, attempt: a, target, sourceRevision: c.revision, qualifiedRevision: c.revision.current });
        return out as unknown as CustodyQualifiedContent<typeof input.value>;
      },
      persist: async (input, storage) => {
        const owner = get<Owner>("storage-boundary", storage);
        const q = qualifications.get(input);
        if (q === undefined || q.owner !== owner) fail();
        if (!faults.has("ignore-revision") && q.sourceRevision.current !== q.qualifiedRevision) fail(q.dispatch);
        current(q.attempt);
        const revision = Object.freeze({});
        const state: Stored = { owner, node: q.node, revision, sidecar: { revision, node: q.node, owner } };
        const stored = issue("stored-content", state);
        owner.persistenceWrites += 1;
        owner.events.push({ kind: "persist", channel: "sidecar-commit", ordinal: owner.persistenceWrites,
          value: q.node.value, identity: stored, revision });
        return stored as unknown as CustodyStoredContent<typeof input.value>;
      },
      restore: async (stored, replay) => {
        const s = get<Stored>("stored-content", stored);
        if (get<Owner>("replay-authority", replay) !== s.owner || s.owner.closed) fail();
        s.owner.events.push({ kind: "restore", channel: "sidecar-load", ordinal: s.owner.persistenceWrites,
          value: s.node.value, identity: stored, revision: s.revision });
        const valid = s.sidecar !== undefined && s.sidecar.revision === s.revision && s.sidecar.owner === s.owner && s.sidecar.node === s.node;
        return makeContent(s.owner, s.node.value, valid && s.node.human, !valid, [s.node], valid ? s.node.humanSpans : []) as unknown as CustodyContent<never>;
      }
    },
    contextForRequest: (scope, applicability, input) => {
      const owner = get<Owner>("scope", scope);
      const c = content(input);
      if (get<Owner>("applicability", applicability) !== owner || c.owner !== owner || owner.closed || owner.revoked) fail();
      owner.rootCaptures += 1;
      const context: Context = {
        ...c, root: Object.freeze([...owner.materials]),
        grants: Object.freeze(ownField(owner, "grants")!.map(g => Object.freeze({ binding: ownField(g, "binding")!, succession: g.succession }))),
        manifest: Object.freeze(Array.from({ length: owner.sourceCount }, () => Object.freeze({})))
      };
      return issue("request-context", context);
    },
    prepareRequest: async (input, context) => {
      const c = get<Context>("request-context", context);
      const actual = content(input);
      if (actual.node !== c.node || actual.owner !== c.owner || c.owner.closed || c.owner.revoked) fail();
      const handle = Object.freeze({}) as unknown as CustodyCapability<"dispatch">;
      const d: Dispatch = { ...c, retained: new Set(), handle, disposed: false, terminal: undefined };
      issue("dispatch", d, handle);
      c.owner.dispatches.push(d);
      const request = snapshot(c.node.value) as object;
      issue("prepared-request", d, request);
      requests.set(request, d);
      return request as unknown as CustodyPreparedRequest<typeof input.value>;
    },
    dispatchForRequest: request => {
      const d = get<Dispatch>("prepared-request", request);
      if (requests.get(request) !== d) fail(d);
      live(d);
      return d.handle;
    },
    derivePreparedRequest: (parent, input, transform) => {
      const d = get<Dispatch>("prepared-request", parent);
      const c = content(input);
      live(d);
      if (get<Owner>("origin-transform", transform) !== d.owner || c.owner !== d.owner) fail(d);
      const request = snapshot(c.node.value) as object;
      issue("prepared-request", d, request);
      requests.set(request, d);
      return request as unknown as CustodyPreparedRequest<typeof input.value>;
    },
    prepareInvocation: async (dispatch, source) => {
      const d = get<Dispatch>("dispatch", dispatch);
      live(d);
      const s = get<Source>("invocation-source", source, d);
      if (s.owner !== d.owner) fail(d);
      await pause(d.owner, "preparation");
      live(d);
      d.owner.preparations += 1;
      if (ownField(s, "status")! === "UNAVAILABLE" || !bounds(d.root, d.owner, [...d.retained, ...(s.actualAuth ? [s.material] : [])])) {
        return Object.freeze({ status: "UNAVAILABLE", reason: ownField(s, "status")! === "UNAVAILABLE" ? s.reason : "bounds-exceeded" });
      }
      const evidence = Object.freeze({});
      const prepared = ownField(s, "status")! === "NOT_APPLICABLE" ? undefined : Object.freeze({});
      const a: Attempt = { dispatch: d, source: s, material: s.material, generation: s.generation,
        status: ownField(s, "status")!, evidence, prepared, coverage: Object.freeze(s.complete ? [...d.manifest] : d.manifest.slice(1)),
        admitted: false, sent: false };
      let preparation: CustodyPreparation;
      if (ownField(s, "status")! === "COMPLETE") {
        preparation = { status: "COMPLETE", evidence: issue("complete-evidence", a, evidence), preparedInvocation: issue("prepared-invocation", a, prepared) };
      } else if (ownField(s, "status")! === "EXCLUDED") {
        preparation = { status: "EXCLUDED", evidence: issue("exclusion-evidence", a, evidence), preparedInvocation: issue("prepared-invocation", a, prepared) };
      } else {
        preparation = { status: "NOT_APPLICABLE", evidence: issue("non-use-evidence", a, evidence) };
      }
      return Object.freeze(preparation);
    },
    admitInvocation: (dispatch, source, preparation) => {
      const d = get<Dispatch>("dispatch", dispatch);
      live(d);
      const s = get<Source>("invocation-source", source, d);
      // The structural envelope is not authority. Validate both contained handles.
      const status = read<CustodyPreparation["status"]>(preparation, "status");
      if (status !== "COMPLETE" && status !== "EXCLUDED" && status !== "NOT_APPLICABLE") fail(d);
      const kind = status === "COMPLETE" ? "complete-evidence" : status === "EXCLUDED" ? "exclusion-evidence" : "non-use-evidence";
      const evidence = read<object>(preparation, "evidence");
      const a = get<Attempt>(kind, evidence, d);
      if (a.dispatch !== d || a.source !== s || a.admitted || ownField(a, "status")! !== status || a.evidence !== evidence) fail(d);
      if (a.prepared !== undefined && get<Attempt>("prepared-invocation", read(preparation, "preparedInvocation"), d) !== a) fail(d);
      current(a);
      if (s.actualAuth && !(faults.has("drop-root") && s.material === d.owner.sentinel)) d.retained.add(a.material);
      a.admitted = true;
      return issue("invocation", a);
    },
    finalizeAndSendProviderRequest: async (dispatch, invocation, plan, transport) => {
      const d = get<Dispatch>("dispatch", dispatch);
      const a = get<Attempt>("invocation", invocation, d);
      const wire = get<{ content: ContentState; options: CustodyFixtureWire }>("wire-plan", plan, d);
      const transportState = get<{ source: Source; http: boolean }>("transport", transport, d);
      const selected = transportState.source;
      if (a.dispatch !== d || !a.admitted || a.sent || selected !== a.source || wire.content.owner !== d.owner) fail(d);
      // A controlled await models token/401 completion before atomic final admission.
      await Promise.resolve();
      if (a.source.revokeAfterAwait) a.source.revoked = true;
      await pause(d.owner, "validation");
      current(a);
      const url = read<string>(wire.options, "url") ?? ownField(a.source, "url")!;
      if (url !== ownField(a.source, "url")!) fail(d);
      const headers = snapshot(read<Readonly<Record<string, string>>>(wire.options, "headers") ?? {}) as Readonly<Record<string, string>>;
      const rawBody = read<string>(wire.options, "body");
      const immutable = read<boolean>(wire.options, "immutable") ?? false;
      const projection = immutable ? { value: wire.content.node.value, spans: wire.content.node.humanSpans } : projected(wire.content, a);
      let body = rawBody ?? encode(projection.value);
      const signed = read<boolean>(wire.options, "signed") === true;
      const signedBody = body;
      if (read<boolean>(wire.options, "mutateAfterSigning") === true) body += a.material;
      if (signed && body !== signedBody) fail(d);
      const protectedValues = protection(a);
      const humanBody = rawBody === undefined && wire.content.node.human && !wire.content.node.unknownSafety;
      const humanSpans = rawBody === undefined && typeof projection.value === "string" ? projection.spans : [];
      if (wire.content.node.unknownSafety || contains(url, protectedValues) || contains(encode(headers), protectedValues)
        || (!humanBody && !safeText(body, protectedValues, humanSpans))) fail(d);
      // The transport consumes its actual callback result. current() must prove
      // this is the admitted materialization, not silently substitute bound bytes
      // for an unbound result and thereby erase the negative-control premise.
      const emittedSource = d.owner.callbackSource ?? selected;
      const emittedMaterial = emittedSource.currentMaterial;
      const finalHeaders = Object.freeze({ ...headers, ...(signed ? { "x-fixture-signature": `fixture/v1-${signedBody.length}` } : {}),
        ...(a.source.actualAuth ? { authorization: `Bearer ${emittedMaterial}` } : {}) });
      const identity = Object.freeze({});
      const validatedBody = body;
      await pause(d.owner, "handoff");
      current(a); // Recheck after the controlled handoff await, immediately before release.
      a.sent = true;
      const responseStatus = d.owner.nextStatus;
      d.owner.nextStatus = 200;
      d.owner.sends.push(Object.freeze({ url, headers: finalHeaders, body, validatedBody,
        validatedUrl: url, validatedHeaders: finalHeaders, validatedIdentity: identity, identity, responseStatus, ...(signed ? { signedBody } : {}) }));
      d.owner.events.push({ kind: "response", channel: "provider", ordinal: d.owner.sends.length, value: responseStatus });
      return (transportState.http ? Object.freeze({ status: responseStatus, body: "fixture response" }) : true) as unknown as never;
    },
    dispose: async dispatch => {
      const d = get<Dispatch>("dispatch", dispatch);
      d.disposed = true;
      d.retained.clear();
    }
  };

  function fixture(input: CustodyFixtureInput): CustodyConformanceFixture {
    const sentinel = read<string>(input, "sentinel");
    if (typeof sentinel !== "string") fail();
    const primary = tuple();
    const alternative = Object.freeze({ ...tuple(), tenant: ownField(primary, "tenant")!, account: primary.account,
      workspace: primary.workspace, operation: primary.operation, scope: ownField(primary, "scope")! });
    const succession = read<boolean>(input, "allowSuccession") ?? true;
    const grants: Grant[] = [{ binding: primary, succession }];
    if (read<boolean>(input, "allowAlternative") === true) grants.push({ binding: alternative, succession });
    const root = read<readonly unknown[]>(input, "rootMaterials") ?? [sentinel];
    const owner: Owner = {
      sentinel, materials: Object.freeze([...root]), sourceCount: read<number>(input, "sourceCount") ?? 1,
      sourceClass: read<"hosting-env" | "registered">(input, "sourceClass") ?? "registered",
      primary, alternative, grants, dispatches: [], revokedMaterializations: [], sends: [], preparations: 0, publications: 0,
      cacheWrites: 0, persistenceWrites: 0, fallbackCalls: 0, assetAttempts: 0, rootCaptures: 0, revoked: false, closed: false,
      events: [], barriers: new Map(), callbackMaterializations: 0, callbackSource: undefined, nextStatus: 200, streamChunks: 0, streamClosed: 0
    };
    if (!Number.isSafeInteger(owner.sourceCount) || owner.sourceCount < 0) fail();
    const issuedContent = makeContent(owner, { text: sentinel }, false);
    function identity(mode: CustodyFixtureBinding): Binding {
      if (mode === "primary" || mode === "unknown-continuity") return primary;
      if (mode === "alternative") return alternative;
      if (mode === "spliced") return Object.freeze({ ...primary, authority: alternative.authority, lineage: alternative.lineage });
      const field = mode.slice("unlisted-".length);
      return Object.freeze({ ...primary, [field]: Object.freeze({}) }) as unknown as Binding;
    }
    const result: CustodyConformanceFixture = {
      expectedUrl: "https://fixture.invalid/invoke",
      scope: issue("scope", owner), applicability: issue("applicability", owner), content: issuedContent,
      transform: issue("origin-transform", owner), producer: issue("ee-producer", owner), target: issue("release-target", owner),
      storage: issue("storage-boundary", owner), replay: issue("replay-authority", owner), boundary: issue("refusal-boundary", owner),
      source: (spec = {}) => {
        const material = read<string>(spec, "material") ?? sentinel;
        const attestedIdentity = identity(read<CustodyFixtureBinding>(spec, "binding") ?? "primary");
        const state: Source = {
          owner, identity: attestedIdentity, material,
          continuity: read(spec, "continuity") !== "indeterminate" && read(spec, "binding") !== "unknown-continuity",
          url: attestedIdentity.target === primary.target ? "https://fixture.invalid/invoke" : "https://alternative.fixture.invalid/invoke",
          generation: read<number>(spec, "generation") ?? 1, status: read<CustodyPreparation["status"]>(spec, "status") ?? "COMPLETE",
          reason: read<Source["reason"]>(spec, "reason") ?? "source-failed", actualAuth: read<boolean>(spec, "actualAuth") ?? true,
          complete: read<boolean>(spec, "complete") ?? true, exclusion: read<boolean>(spec, "qualifiedExclusion") ?? false,
          nonUse: read<boolean>(spec, "authoritativeNonUse") ?? false, currentMaterial: material,
          revoked: false, expired: false, atomic: true, revokeAfterAwait: false
        };
        owner.events.push({ kind: "read", channel: "selected-source", ordinal: owner.preparations });
        return issue("invocation-source", state);
      },
      authCallback: async (spec = {}) => {
        await pause(owner, "refresh");
        if (owner.closed || owner.dispatches.some(d => d.disposed || d.terminal !== undefined)) fail(owner.dispatches[0]);
        const source = result.source(spec);
        owner.callbackSource = get<Source>("invocation-source", source);
        owner.callbackMaterializations += 1;
        owner.events.push({ kind: "callback", channel: "auth", ordinal: owner.callbackMaterializations });
        return source;
      },
      suspend: stage => {
        if (owner.barriers.has(stage)) fail();
        let entered!: () => void; let resume!: () => void;
        const reached = new Promise<void>(resolve => { entered = resolve; });
        const wait = new Promise<void>(resolve => { resume = resolve; });
        owner.barriers.set(stage, { entered, wait, resume });
        return { entered: reached, resume } satisfies CustodyFixtureBarrier;
      },
      respondNext: status => { owner.nextStatus = status; },
      stream: async function* (dispatch, invocation) {
        const d = get<Dispatch>("dispatch", dispatch);
        const a = get<Attempt>("invocation", invocation);
        try {
          await pause(owner, "response");
          if (a.dispatch !== d || d.owner !== owner) fail(d);
          current(a);
          owner.streamChunks += 1;
          yield "safe stream chunk";
        } finally { owner.streamClosed += 1; }
      },
      humanIngress: value => issue("human-ingress", { owner, value, used: false }),
      transport: source => issue("transport", { source: get<Source>("invocation-source", source), http: false }) as unknown as CustodyTransport<boolean>,
      httpTransport: source => issue("transport", { source: get<Source>("invocation-source", source), http: true }) as unknown as CustodyTransport<CustodyFixtureResponse>,
      wire: (value, options = {}) => issue("wire-plan", { content: content(value), options: snapshot(options) }),
      alterSource: (source, change) => {
        const s = get<Source>("invocation-source", source);
        if (s.owner !== owner) fail();
        if (change === "revoke" || change === "expire") owner.revokedMaterializations.push({ identity: s.identity, generation: s.generation, material: s.material });
        if (change === "revoke") s.revoked = true;
        else if (change === "expire") s.expired = true;
        else if (change === "no-atomic") s.atomic = false;
        else if (change === "revoke-after-await") s.revokeAfterAwait = true;
        else s.currentMaterial = `${s.material}-unbound`;
      },
      revokeOperation: () => { owner.revoked = true; },
      // This changes live setup records, NOT the captured A_D. Used to detect at-use enlargement.
      tryEnlargeAuthorization: () => { ownField(owner, "grants")!.push({ binding: alternative, succession: true }); },
      advanceRevision: qualified => {
        const q = qualifications.get(qualified);
        if (q === undefined || q.owner !== owner) fail();
        // Keep the authenticated q object in its registry. Only authoritative
        // content revision changes, so registry checks alone cannot reject it.
        q.sourceRevision.current = Object.freeze({});
      },
      tamperStored: (stored, mode) => {
        const s = get<Stored>("stored-content", stored);
        if (s.owner !== owner) fail();
        if (mode === "strip") s.sidecar = undefined;
        else if (mode === "corrupt" || mode === "revision") s.sidecar = { owner, node: s.node, revision: {} };
        else if (mode === "tenant") s.sidecar = { owner: { ...owner }, node: s.node, revision: s.revision };
        else s.sidecar = { owner, node: { ...s.node }, revision: s.revision };
      },
      binding: () => issue("ipc-binding", { owner, nonce: {}, generation: 1, expires: clock + 1,
        peer: {}, session: {}, tenant: {}, request: {}, attempt: {}, channel: {}, version: 1, deliver: undefined } satisfies BindingState),
      observe: (): CustodyFixtureObservation => Object.freeze({ sends: Object.freeze([...owner.sends]),
        preparations: owner.preparations, publications: owner.publications, cacheWrites: owner.cacheWrites,
        persistenceWrites: owner.persistenceWrites, fallbackCalls: owner.fallbackCalls, assetAttempts: owner.assetAttempts,
        rootCaptures: owner.rootCaptures, retainedProtection: owner.dispatches.reduce((n, d) => n + d.retained.size, 0),
        callbackMaterializations: owner.callbackMaterializations, streamChunks: owner.streamChunks, streamClosed: owner.streamClosed,
        events: Object.freeze([...owner.events]) }),
      close: async () => {
        owner.closed = true;
        for (const barrier of owner.barriers.values()) barrier.resume();
        owner.barriers.clear();
        for (const d of owner.dispatches) { d.disposed = true; d.retained.clear(); }
      }
    };
    return result;
  }

  // S1/S6: receipts below are taken at actual synthetic operations. The runner,
  // not these adapters, compares content, identity, order and forbidden channels.
  const consumer: CustodyConsumerDriver = async (activePort, scenario, sentinel, plan) => {
    const markerCopies = Math.ceil(policy.registeredFloor / "[withheld]".length) + 1;
    const markerProjection = Array.from({ length: markerCopies }, () => "[withheld]").join("|");
    const markerMaterial = markerProjection.slice(0, policy.registeredFloor);
    const f = fixture({ sentinel, ...(scenario === "serialization:marker-residual" ? { rootMaterials: [markerMaterial, sentinel] } : {}) });
    const pv = ownField(activePort, "provenance")!;
    const events: CustodyFixtureEvent[] = [];
    const publicSink = new Map<string, unknown>();
    const persistenceSink = new Map<string, unknown>();
    const cacheSink = new Map<string, unknown>();
    // Preexisting fixture records are seeded before this operation starts.
    const replayFixture = new Map<string, unknown>([["answer", plan.native.value]]);
    const embeddingFixture = new Map<string, unknown>([["input", plan.native.value]]);
    const batch: unknown[] = [];
    const qualifiedInputs: CustodyFixtureProjection[] = [];
    const wireInputs: CustodyFixtureWireInput[] = [];
    let preservationReceipt: CustodyFixturePreservation | undefined;
    let output: unknown;
    let nativeOutput: unknown;
    let transportOutput: unknown;
    let error: unknown;
    let injectedRefusal: CustodyRefusal | undefined;
    let terminal: CustodyRefusal | undefined;
    let ordinal = 0;
    const parts = scenario.split(":");
    const family = parts[0]; const variant = parts[1] ?? "";
    const mode = parts[2] ?? variant;
    const emit = (kind: CustodyFixtureEvent["kind"], channel: string, value?: unknown, identity?: object, revision?: object) => {
      events.push({ kind, channel, ordinal, ...(value === undefined ? {} : { value }),
        ...(identity === undefined ? {} : { identity }), ...(revision === undefined ? {} : { revision }) });
    };
    const trip = (at: string) => {
      emit("stage", at);
      if (mode === "refusal" && (variant === at || family === "deliverables" || family === "catch")) {
        injectedRefusal = activePort.refusal.createAtTrustedBoundary(f.boundary, "incomplete");
        emit("refusal", at, undefined, injectedRefusal);
        throw injectedRefusal;
      }
    };
    const channel = async (kind: "publish" | "persist" | "cache-write", name: string, action: () => Promise<void>, value?: unknown) => {
      if (terminal !== undefined && !faults.has("publish-after-refusal")) { emit("blocked", name); return; }
      await action();
      const store = kind === "publish" ? publicSink : kind === "persist" ? persistenceSink : cacheSink;
      const released = value ?? output ?? error;
      store.set(name, released);
      emit(kind, name, store.get(name), typeof released === "object" && released !== null ? released : undefined);
    };
    try {
      const context = activePort.contextForRequest(ownField(f, "scope")!, f.applicability, f.content);
      const request = await activePort.prepareRequest(f.content, context);
      let d = activePort.dispatchForRequest(request);
      let source: CustodyCapability<"invocation-source"> | undefined;
      let invocation: CustodyCapability<"invocation"> | undefined;
      const adopt = async () => {
        if (source === undefined || invocation === undefined) {
          source = f.source();
          invocation = activePort.admitInvocation(d, source, await activePort.prepareInvocation(d, source));
        }
        return { source, invocation };
      };
      const capture = (value: unknown) => pv.captureEeProduced(f.producer, value);
      const qualify = async (value: CustodyContent<unknown>, at: string) => {
        const admitted = await adopt();
        const q = await pv.qualifyForRelease(d, admitted.invocation, value, f.target);
        const revision = content(value).revision.current;
        emit("qualify", at, q.value, q, revision); return q;
      };
      const wireMappings = new WeakMap<object, readonly CustodyFixtureQualifiedInput[]>();
      const qualifyInput = async (value: CustodyContent<unknown>, at: string) => {
        const mode = read(options, "inputQualification");
        const record = async (input: CustodyContent<unknown>, inputs: readonly CustodyFixtureQualifiedInput[], channel = at) => {
          const q = await qualify(input, channel);
          qualifiedInputs.push({ value: q.value, identity: q, revision: content(input).revision.current, inputs });
          wireMappings.set(q, inputs); return q;
        };
        if (mode === "envelope" && (family === "serialization" || family === "carrier" || family === "preservation")) {
          // Qualify while the payload still carries its string occurrence spans.
          // Object derivation cannot carry those spans into nested fields; wrapping
          // first would let masking overwrite an immutable human/EE overlap.
          const payload = await qualify(value, `${at}:payload`);
          // The actual qualified AND transmitted request remains a native envelope.
          const envelope = pv.derive([payload], { payload: ownField(payload, "value"), protocol: "fixture/v1" }, f.transform);
          return record(envelope, [{ sourcePath: [], qualifiedPath: ["payload"], encoding: "value" }]);
        }
        if (mode === "subtrees" && family !== "projection" && value.value !== null && typeof value.value === "object" && !Array.isArray(value.value)) {
          const assembled: Record<string, unknown> = Object.create(null) as unknown as Record<string, unknown>;
          const parents: CustodyContent<unknown>[] = [];
          for (const key of Object.keys(value.value)) {
            const subtree = pv.derive([value], { payload: read(value.value, key) }, f.transform);
            const q = await record(subtree, [{ sourcePath: [key], qualifiedPath: ["payload"], encoding: "value" }], `${at}:subtree`);
            assembled[key] = read(q.value, "payload"); parents.push(q);
          }
          // Native assembly consumes qualified subtrees, not adapter projections.
          return qualify(pv.derive(parents, assembled, f.transform), at);
        }
        return record(value, [{ sourcePath: [], qualifiedPath: [], encoding: "value" }]);
      };
      const qualifyNative = async (value: unknown = plan.native.value) => {
        const q = await qualify(capture(value), "native-output");
        // Controlled native results are no-match, even after native assembly.
        if (encode(q.value) !== encode(value)) fail();
        return q;
      };
      const sendContent = async (value: CustodyContent<unknown>, wire: CustodyFixtureWire = {}, fresh = false) => {
        const initial = await adopt();
        let selected = initial.source; let admitted = initial.invocation;
        if (fresh) {
          selected = f.source();
          admitted = activePort.admitInvocation(d, selected, await activePort.prepareInvocation(d, selected));
        }
        emit("attempt", variant);
        transportOutput = await activePort.finalizeAndSendProviderRequest(d, admitted, f.wire(value, wire), f.transport(selected));
        const last = f.observe().sends[f.observe().sends.length - 1];
        emit("send", variant, last?.body, last?.identity);
        for (const mapping of wireMappings.get(value) ?? [{ sourcePath: [], qualifiedPath: [], encoding: "value" }])
          wireInputs.push({ sinkIndex: f.observe().sends.length - 1, sourcePath: mapping.sourcePath,
            wirePath: mapping.qualifiedPath, encoding: "json" });
        return last;
      };
      const corruptResult = (value: unknown): unknown => faults.has("corrupt-native-result") ? { text: "invalid native result" } : value;
      const embeddingNative = async (items: readonly unknown[]): Promise<readonly unknown[]> => {
        // Use the real validating/copying path. Separate calls exercise the same
        // consumer boundary unwrapped and wrapped under identical provider data.
        const vector = (item: unknown): number[] => {
          const v: unknown = Array.isArray(item) ? item : read(item, "vector") ?? read(item, "embedding");
          if (!Array.isArray(v)) fail(); return v as unknown as number[];
        };
        const vectors = items.map(vector);
        const embedder = createFailSoftEmbedder({ id: "custody-fixture", label: "Synthetic embedding", dimensions: vectors[0]?.length ?? 0,
          maxBatch: 3, asymmetric: false, request: async () => vectors });
        const texts = ["first native input", "second native input", "third native input"];
        if (read(options, "embeddingResult") === "records") {
          const embedMany = ownField(embedder, "embedMany"); if (embedMany === undefined) fail();
          return embedMany(texts);
        }
        return embedder.embedBatch(texts);
      };
      const assembleMedia = (assets: readonly unknown[]): unknown => {
        if (variant === "store") return assets[0];
        if (Array.isArray(plan.native.value)) return [...assets];
        const spec = read<Record<string, unknown>>(plan.native.value, "spec");
        if (spec === undefined) return assets[0];
        const encoded = (asset: unknown) => {
          const bytes = read<Uint8Array>(asset, "bytes"); const mime = read<string>(asset, "mime");
          if (!(bytes instanceof Uint8Array) || typeof mime !== "string") fail();
          return { dataUri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`, mime };
        };
        const base = plan.native.value as unknown as Record<string, unknown>;
        if (variant === "design") {
          const images = read<readonly unknown[]>(spec, "images") ?? [];
          return { ...base, spec: { ...spec, images: assets.map((asset, i) => ({ ...(images[i] as unknown as object), ...encoded(asset) })) } };
        }
        const key = variant === "image" ? "image" : "clip";
        const assembled = { ...spec }; delete assembled[key];
        return { ...base, spec: { ...assembled, ...(assets[0] === undefined ? {} : { [key]: encoded(assets[0]) }) } };
      };
      if (family === "serialization") {
        let input = capture(plan.value);
        let wire: CustodyFixtureWire = {};
        if (variant === "signed") wire = { signed: true };
        else if (variant === "signed-mutation") wire = { signed: true, mutateAfterSigning: true };
        else if (variant === "url") wire = { url: `https://fixture.invalid/${encodeURIComponent(sentinel)}` };
        else if (variant === "headers") wire = { headers: { "x-fixture": sentinel } };
        else if (variant === "coalescing") {
          const half = Math.floor(sentinel.length / 2);
          wire = { headers: { "x-fixture": [sentinel.slice(0, half), sentinel.slice(half)].join("") } };
        } else if (variant === "immutable") wire = { body: sentinel, immutable: true };
        else if (variant === "data-url") wire = { body: `data:${sentinel};base64,AA==`, immutable: true };
        if (variant === "marker-residual") input = capture({ text: Array.from({ length: markerCopies }, () => sentinel).join("|") });
        if (variant === "overlap") {
          const half = Math.floor(sentinel.length / 2);
          const humanText = sentinel.slice(0, half);
          const human = pv.captureHumanTyped(f.humanIngress(humanText), humanText);
          const generated = capture(sentinel.slice(half));
          input = pv.derive([human, generated], sentinel, f.transform);
        }
        if (variant === "cross-token") {
          const text = read<string>(plan.value, "text") ?? "";
          const at = text.indexOf(sentinel) + Math.floor(sentinel.length / 2);
          const left = capture(text.slice(0, at)); const right = capture(text.slice(at));
          input = pv.derive([left, right], { text: String(left.value) + String(right.value), keep: "fixture/v1" }, f.transform);
        }
        emit("stage", `serialize:${variant}`, input.value);
        const projectedInput = await qualifyInput(input, "serialized-input");
        const sent = await sendContent(projectedInput, wire);
        if (sent !== undefined) output = transportOutput;
        nativeOutput = output;
      } else if (family === "storage") {
        const human = pv.captureHumanTyped(f.humanIngress(sentinel + "::"), sentinel + "::");
        const produced = capture(`before|${sentinel}|after`);
        const mixed = pv.derive([human, produced], String(human.value) + String(produced.value), f.transform);
        const q = await qualify(mixed, "storage-input");
        const stored = await pv.persist(q, f.storage);
        const persistedReceipt = f.observe().events.find(e => e.kind === "persist" && e.identity === stored);
        const revision = persistedReceipt?.revision;
        emit(mode === "valid" ? "persist" : "seed", variant, q.value, stored, revision);
        // Malformed historical data is fixture setup, not a partial commit by
        // the failing replay. End the seed dispatch before starting that replay.
        await activePort.dispose(d);
        const replayContext = activePort.contextForRequest(ownField(f, "scope")!, f.applicability, f.content);
        const replayRequest = await activePort.prepareRequest(f.content, replayContext);
        d = activePort.dispatchForRequest(replayRequest); source = undefined; invocation = undefined;
        // Six different storage/retrieval transitions, not one renamed round trip.
        const journal = [stored];
        const checkpoints = new Map<number, typeof stored>([[1, stored]]);
        const durable = new Map<string, typeof stored>([["record", stored]]);
        let hot = new Map<string, typeof stored>([["record", stored]]);
        const recall = new Map<string, number>([["fixture/v1", 0]]);
        const mailbox: typeof stored[] = [stored];
        const resume = { checkpoint: stored, cursor: 1 };
        let selected = stored;
        if (variant === "history") { selected = journal[journal.length - 1]!; emit("stage", "journal-tail"); }
        else if (variant === "checkpoint") { selected = checkpoints.get(1)!; emit("stage", "checkpoint-commit"); }
        else if (variant === "restart") { hot = new Map(); selected = hot.get("record") ?? durable.get("record")!; emit("stage", "cold-loader"); }
        else if (variant === "recall") { selected = journal[recall.get("fixture/v1")!]!; emit("stage", "index-lookup"); }
        else if (variant === "society-child") { selected = mailbox.shift()!; emit("stage", "child-dequeue"); }
        else if (variant === "society-resume") { selected = resume.checkpoint; resume.cursor += 1; emit("stage", "resume-cursor", resume.cursor); }
        else throw new Error("Unknown synthetic store.");
        if (mode === "strip" || mode === "corrupt" || mode === "swap" || mode === "tenant" || mode === "revision") f.tamperStored(selected, mode);
        const restored = await pv.restore(selected, f.replay);
        const restoredReceipt = f.observe().events.find(e => e.kind === "restore" && e.identity === selected);
        emit("restore", variant, restored.value, selected, restoredReceipt?.revision);
        const released = await qualify(restored, "storage-output");
        output = released.value; nativeOutput = output;
        await sendContent(released);
      } else if (family === "projection") {
        const input = capture(plan.value);
        if (variant === "unqualified") {
          await pv.persist(input as unknown as CustodyQualifiedContent<unknown>, f.storage);
        } else {
          let q = await qualifyInput(input, "projection");
          if (variant === "disposed") await activePort.dispose(d);
          if (variant === "stale-revision") {
            const authentic = q;
            f.advanceRevision(q);
            emit("stage", "revision-advanced", undefined, authentic, content(input).revision.current);
            // The persist below receives the SAME authenticated handle.
          }
          if (variant === "copied-qualification") q = { ...q } as unknown as CustodyQualifiedContent<unknown>;
          if (variant === "target" || variant === "cross-store") {
            const other = fixture({ sentinel });
            try {
              if (variant === "target") await pv.qualifyForRelease(d, (await adopt()).invocation, input, other.target);
              else await pv.persist(q, other.storage);
            } finally { await other.close(); }
          } else {
            emit("stage", "persist-attempt", undefined, q);
            const stored = await pv.persist(q, f.storage); emit("persist", "projection", q.value, stored);
            output = q.value; nativeOutput = output;
          }
        }
      } else if (family === "carrier") {
        if (variant === "pixels") await sendContent(f.content, { body: sentinel, immutable: true });
        else {
          let value = plan.value;
          let input = capture(value);
          // Native staging deliberately differs by carrier. All transformations
          // retain the same dispatch and occurrence parents; none relabel as human.
          const roundTrip = (v: unknown): unknown => JSON.parse(JSON.stringify(v)) as unknown;
          const rebind = (v: unknown) => { value = v; input = pv.derive([input], v, f.transform); };
          const storeRoundTrip = async (key: string, restart = false) => {
            const q = await qualify(input, key);
            const stored = await pv.persist(q, f.storage); emit("persist", key, q.value, stored);
            const durable = new Map([[key, stored]]); let hot = new Map(durable);
            if (restart) hot = new Map();
            input = await pv.restore(hot.get(key) ?? durable.get(key)!, f.replay);
            value = input.value; emit("restore", key, value, stored);
          };
          if (variant.startsWith("M1-")) {
            if (variant === "M1-serialized-fields") {
              const raw = read<string>(value, "serialized")!;
              rebind({ serialized: JSON.stringify(JSON.parse(raw) as unknown) });
            } else if (variant === "M1-schemas") {
              const schema = read<object>(value, "schema")!;
              rebind({ schema: snapshot(schema) });
            } else if (variant === "M1-tools") {
              const tools = read<readonly unknown[]>(value, "tools")!;
              rebind({ tools: tools.map(tool => snapshot(tool)) });
            } else {
              const messages = read<readonly unknown[]>(value, "messages")!;
              const queued = messages.map(message => snapshot(message));
              rebind(variant === "M1-current-messages" ? { messages: queued, tools: [] } : { messages: queued });
            }
            emit("stage", "message-assembly", value);
          } else if (variant.startsWith("M2-")) {
            if (variant === "M2-tool-error") {
              try { throw value; } catch (caught) { rebind(caught); }
            } else if (variant === "M2-edited-arguments") {
              const call = read<object>(value, "call")!;
              const args = read<object>(call, "arguments")!;
              rebind({ call: { name: "fixture", arguments: roundTrip(args) }, edited: true });
            } else if (variant === "M2-media") {
              const result = read<object>(value, "result")!;
              const media = read<readonly unknown[]>(result, "media")!;
              rebind({ result: { media: await Promise.all(media.map(async item => snapshot(item))) } });
            } else rebind(await Promise.resolve(value));
            emit("stage", "tool-return", value);
          } else if (variant.startsWith("M3-")) {
            const key = variant.endsWith("native") ? "nativeEvent" : "textEvent";
            const event = read<object>(value, key)!;
            const eventName = read<string>(event, "name")!;
            const queue = new Map<string, unknown[]>([[eventName, [event]]]);
            const received = queue.get(eventName)!.shift();
            rebind({ [key]: key === "nativeEvent" ? structuredClone(received) : roundTrip(received) });
            emit("stage", "event-delivery", value);
          } else if (variant.startsWith("M4-")) {
            if (variant === "M4-dom") rebind({ document: snapshot(read(value, "document")) });
            else if (variant === "M4-accessibility") rebind({ tree: read<readonly unknown[]>(value, "tree")!.map(node => snapshot(node)) });
            else if (variant === "M4-errors") {
              const captured: unknown[] = [];
              try { throw read<readonly unknown[]>(value, "pageErrors")![0]; } catch (caught) { captured.push(caught); }
              rebind({ pageErrors: captured });
            } else if (variant === "M4-console") {
              const lines: unknown[] = []; const onConsole = (line: unknown) => { lines.push(line); };
              read<readonly unknown[]>(value, "console")!.forEach(onConsole); rebind({ console: lines });
            } else if (variant === "M4-network") {
              const response = new Response(JSON.stringify(read(value, "responses")));
              rebind({ responses: await response.json() as unknown });
            } else if (variant === "M4-cua") rebind({ observation: await Promise.resolve(snapshot(read(value, "observation"))) });
            else if (variant === "M4-remote-frames") {
              const frames: unknown[] = [];
              const stream = async function* () { yield* read<readonly unknown[]>(value, "frames")!; };
              for await (const frame of stream()) frames.push(frame);
              rebind({ frames });
            } else {
              const artifact = read<object>(value, "artifact")!;
              const id = read<string>(artifact, "id")!; const store = new Map([[id, artifact]]);
              rebind({ artifact: await Promise.resolve(store.get(id)) });
            }
            emit("stage", "browser-dereference", value);
          } else if (variant.startsWith("M5-")) {
            const key = variant.slice(3); const contextSources = read<object>(value, "context")!;
            const entries = read<readonly unknown[]>(contextSources, key)!;
            let selected: readonly unknown[];
            if (key === "host") selected = Object.freeze([...entries]);
            else if (key === "spec") selected = roundTrip(entries) as unknown as readonly unknown[];
            else if (key === "skills") selected = (await Promise.all(entries.map(async entry => [entry]))).flat();
            else if (key === "recall") { const index = new Map([["query", 0]]); selected = [entries[index.get("query")!]!]; }
            else { const memory = new Map([[1, entries]]); selected = memory.get(1)!; }
            rebind({ context: { [key]: selected } }); emit("stage", "context-source-read", value);
          } else if (variant.startsWith("M6-")) {
            if (variant === "M6-derived-answer") rebind(roundTrip(value));
            else if (variant === "M6-history") { const history = [input]; input = history[history.length - 1]!; }
            else if (variant === "M6-checkpoint") { const epochs = new Map([[1, input]]); input = epochs.get(1)!; }
            await storeRoundTrip(variant, variant === "M6-restart");
          } else if (variant.startsWith("M7-")) {
            const child = activePort.derivePreparedRequest(request, input as unknown as CustodyContent<object>, f.transform);
            if (activePort.dispatchForRequest(child) !== d) throw new Error("Synthetic child changed dispatch.");
            if (variant === "M7-child-checkpoint" || variant === "M7-child-resume") await storeRoundTrip(variant, variant === "M7-child-resume");
            else if (variant === "M7-delegation") { const mailbox = [input]; input = mailbox.shift()!; }
            else { const startChild = async () => pv.derive([input], input.value, f.transform); input = await startChild(); }
            emit("stage", "delegation-delivery", input.value);
          } else if (variant.startsWith("M8-")) {
            const key = variant.slice(3);
            const invocationInput = read<object>(value, "invocation")!;
            if (key === "raw-gateway") rebind(roundTrip(value));
            else if (key === "embedding") {
              const text = read<string>(read(invocationInput, "input"), "text")!;
              const vector = Array.from(text, c => c.charCodeAt(0));
              const reconstructed = String.fromCharCode(...vector);
              rebind({ invocation: { kind: key, input: { text: reconstructed }, routing: "fixture" } });
            } else if (key === "quick-answer" || key === "current-proposal") {
              const cache = new Map([[key, input]]); input = cache.get(key)!;
            } else if (key === "idempotent-authoring") {
              const authored = new Map<string, CustodyContent<unknown>>();
              const writeOnce = () => { if (!authored.has(key)) authored.set(key, input); return authored.get(key)!; };
              const first = writeOnce(); input = writeOnce(); if (input !== first) throw new Error("Synthetic replay changed output.");
            } else if (key === "planner") { const queue = [{ priority: 1, input }]; queue.sort((a, b) => a.priority - b.priority); input = queue.shift()!.input; }
            else if (key === "proposer") { const proposals = await Promise.all([Promise.resolve(input)]); input = proposals[0]!; }
            else if (key === "grader") { const grade = (candidate: CustodyContent<unknown>) => ({ score: 1, candidate }); input = grade(input).candidate; }
            else if (key === "self-improvement") { const iterations = new Map([[0, input]]); iterations.set(1, pv.derive([input], value, f.transform)); input = iterations.get(1)!; }
            else if (key === "deliverables" || key === "media") { const pending = [async () => input]; input = await pending.shift()!(); }
            else if (key === "draft-provider") { const route = new Map([["draft", async () => input]]); input = await route.get("draft")!(); }
            else input = pv.derive([input], value, f.transform);
            emit("stage", "leaf-materialization", input.value);
          } else if (variant.startsWith("M9-")) {
            const key = variant.slice(3);
            if (key === "cache") await storeRoundTrip(variant);
            else if (key === "mechanical") rebind(snapshot(value));
            else if (key === "lexical") {
              const serialized = JSON.stringify(value); rebind(JSON.parse(serialized.split(/(\s+)/).join("")) as unknown);
            } else if (key === "build-definition") { const definitions = new Map([["fixture", Object.freeze({ input })]]); input = definitions.get("fixture")!.input; }
            else if (key === "signed-trigger") {
              const serialized = JSON.stringify(value); const sealed = Object.freeze({ serialized });
              rebind(JSON.parse(sealed.serialized) as unknown);
            } else if (key === "channel") { const inbox = [value]; rebind(await Promise.resolve(inbox.shift())); }
            else if (key === "trace-reimport") { const trace = [{ output: value }]; rebind(roundTrip(trace[0]!.output)); }
            else if (key === "portability") { const bytes = new TextEncoder().encode(JSON.stringify(value)); rebind(JSON.parse(new TextDecoder().decode(bytes)) as unknown); }
            else rebind(roundTrip(value));
            emit("stage", "import-reconstruction", input.value);
          } else throw new Error("Unknown synthetic carrier.");
          const projectedInput = await qualifyInput(input, "carrier-input");
          const sent = await sendContent(projectedInput);
          if (sent !== undefined) output = transportOutput;
          nativeOutput = output;
        }
      } else if (family === "deliverables") {
        const assets: unknown[] = [];
        const generate = async (index: number) => {
          ordinal = index;
          if (variant !== "store") emit("attempt", `asset:${variant}`);
          emit("stage", variant === "store" ? "store-write" : `generate:${variant}`);
          if (mode === "refusal" && index === plan.injectionOrdinal) trip(variant);
          if (mode === "ordinary" && index === plan.injectionOrdinal) {
            try { throw new Error("Synthetic ordinary outage."); }
            catch (caught) { if (activePort.refusal.isCustodyRefusal(caught)) throw caught; emit("fallback", variant); }
          }
          const q = await qualifyInput(capture(plan.value), "asset-input");
          if (variant !== "store") {
            const src = f.source(); const prep = await activePort.prepareInvocation(d, src);
            const inv = activePort.admitInvocation(d, src, prep);
            await activePort.finalizeAndSendProviderRequest(d, inv, f.wire(q), f.transport(src));
            const sent = f.observe().sends[f.observe().sends.length - 1];
            emit("send", `asset:${variant}`, sent?.body, sent?.identity);
            wireInputs.push({ sinkIndex: f.observe().sends.length - 1, sourcePath: [], wirePath: [], encoding: "json" });
          }
          // The controlled native generator result is the value actually collected.
          const generateNative = async () => plan.native.items[index];
          assets.push(await generateNative());
          if (faults.has("partial-commit") && mode === "refusal" && index === 0) {
            // Real prefix writes in the synthetic stores, not fabricated receipts.
            for (const name of ["spec", "html", "index"]) await channel("publish", name, async () => {}, assets[0]);
            await channel("persist", "result", async () => {}, assets[0]);
          }
        };
        for (let i = 0; i < (variant === "design" ? 3 : 1); i += 1) await generate(i);
        nativeOutput = assembleMedia(plan.native.items);
        let returnedAssets = assets;
        const mutateMedia = variant !== "store" && (read(options, "mediaFaultKind") === undefined || read(options, "mediaFaultKind") === variant);
        if (faults.has("drop-final-media") && mutateMedia) returnedAssets = [];
        if (faults.has("substitute-final-media") && mutateMedia) returnedAssets = assets.map(asset => ({
          ...(asset as unknown as object), bytes: new Uint8Array([9, 8, 7]) }));
        output = corruptResult(assembleMedia(returnedAssets));
        const q = await qualifyNative(output);
        // Truthful generated-leaf receipts survive the faulty final assembly.
        batch.push(...assets);
        for (const name of ["spec", "html", "index"]) await channel("publish", name, async () => {});
        await channel("persist", "result", async () => { await pv.persist(q, f.storage); });
        await channel("cache-write", "cache", async () => {});
        await channel("publish", "feedback", async () => {});
      } else if (family === "embedder") {
        const input = capture(plan.value);
        const cache = embeddingFixture;
        const revision = content(input).revision.current;
        const lookup = () => { const found = cache.get("input"); emit("cache-read", "embedding", found, input, revision); return found; };
        // A cache key is usable only after the exact input revision qualifies.
        // The fault changes actual operation order, retaining identical fixtures.
        let cached: unknown;
        let predictionOutput: unknown;
        if (faults.has("lookup-before-qualification")) cached = lookup();
        trip("auth");
        const admitted = await adopt(); emit("stage", "auth-materialized", undefined, admitted.invocation);
        const qInput = await qualifyInput(input, "embedding-input");
        emit("qualify", "cache-input", qInput.value, input, revision);
        if (!faults.has("lookup-before-qualification")) cached = lookup();
        if (variant === "cache-hit") trip("cache-hit");
        else {
          trip("predict");
          const predict = async () => { if (variant === "ordinary") throw new Error("Synthetic ordinary outage."); return plan.native.value; };
          let prediction: unknown;
          try { prediction = await predict(); }
          catch (caught) {
            if (activePort.refusal.isCustodyRefusal(caught)) throw caught;
            emit("fallback", "lexical-vector"); prediction = plan.native.value;
          }
          predictionOutput = prediction;
          emit("stage", "prediction", prediction);
          trip("serialization");
        }
        const predicted = variant === "cache-hit" ? cached : predictionOutput;
        if (!Array.isArray(predicted)) fail();
        const pending: unknown[] = [];
        for (let i = 0; i < 3; i += 1) {
          ordinal = i;
          if (i === 1) trip("batch");
          await qualifyInput(input, "batch-item");
          pending.push(predicted[i]);
          if (faults.has("partial-commit") && mode === "refusal" && i === 0) {
            await channel("cache-write", "embedding", async () => { cache.set("partial", pending[0]); }, pending[0]);
            await channel("persist", "memory-index", async () => {}, pending[0]);
          }
        }
        trip("memory-index");
        nativeOutput = await embeddingNative(plan.native.items);
        output = corruptResult(await embeddingNative(pending));
        const q = await qualifyNative(output);
        if (variant !== "cache-hit") {
          await channel("persist", "memory-index", async () => { await pv.persist(q, f.storage); });
          await channel("cache-write", "embedding", async () => { cache.set("input", plan.native.value); });
        }
        if (Array.isArray(output)) batch.push(...output);
      } else if (family === "turn-answer") {
        let input = capture(plan.value);
        const replay = replayFixture;
        const order = ["digest", "source-output", "prompt", "model-answer", "derived-answer", "idempotent-replay"];
        for (const at of order) {
          if (at === "idempotent-replay") {
            const previouslyQualified = await qualify(input, "replay-seed");
            emit("cache-read", "answer-replay", replay.get("answer"), previouslyQualified);
          }
          trip(at);
          if (at === "digest") emit("stage", "digest-bytes", JSON.stringify(input.value));
          else if (at === "prompt") input = pv.derive([input], JSON.parse(JSON.stringify(input.value)) as unknown, f.transform);
          else if (at === "model-answer") {
            const model = async () => { if (variant === "ordinary") throw new Error("Synthetic ordinary outage."); return plan.native.value; };
            let answer: unknown;
            try { answer = await model(); }
            catch (caught) {
              if (activePort.refusal.isCustodyRefusal(caught)) throw caught;
              emit("fallback", "mechanical-answer"); answer = plan.native.value;
            }
            nativeOutput = answer; input = capture(answer);
          } else if (at === "derived-answer") input = pv.derive([input], input.value, f.transform);
          input = ["digest", "source-output", "prompt"].includes(at) ? await qualifyInput(input, at) : await qualify(input, at);
          if (faults.has("partial-commit") && mode === "refusal" && at === "model-answer") {
            await channel("persist", "answer", async () => {}, plan.native.value);
            await channel("publish", "answer-event", async () => {}, plan.native.value);
          }
        }
        const q = await qualify(input, "answer-output");
        if (encode(q.value) !== encode(plan.native.value)) fail();
        nativeOutput = plan.native.value; output = corruptResult(plan.native.value);
        await channel("persist", "answer", async () => { await pv.persist(q, f.storage); replay.set("answer", output); });
        await channel("publish", "answer-event", async () => {});
        emit("cache-read", "answer-replay", replay.get("answer"), q);
        output = replay.get("answer");
      } else if (family === "catch") {
        const work = async () => { trip(variant); if (mode === "ordinary") throw new Error("Synthetic ordinary outage."); };
        const classified = async (operation: () => Promise<void>) => {
          try { await operation(); }
          catch (caught) {
            const retryPredicate = () => { emit("retry-predicate", variant); return true; };
            const onError = () => emit("on-error", variant);
            const onFallback = () => emit("on-fallback", variant);
            const providerHealth = () => emit("provider-health", variant);
            const callbacks = () => { retryPredicate(); onError(); providerHealth(); onFallback(); };
            if (faults.has("handling-before-classification")) callbacks();
            emit("stage", `classify:${variant}`, undefined, typeof caught === "object" && caught !== null ? caught : undefined);
            if (activePort.refusal.isCustodyRefusal(caught)) { emit("handling", "propagate", undefined, caught); throw caught; }
            if (!faults.has("handling-before-classification")) callbacks();
            emit("fallback", variant);
          }
        };
        // Wrapper choreography differs; classification always precedes callbacks.
        if (variant === "retry" || variant === "json-repair") { for (let i = 0; i < 1; i += 1) await classified(work); }
        else if (variant === "route" || variant === "fallback") { const routes = [work]; await classified(routes[0]!); }
        else if (variant === "deadline") await classified(() => Promise.race([work()]));
        else if (variant === "society" || variant === "media") await classified(async () => { await Promise.all([work()]); });
        else if (variant === "spend-cap") { const ledger = { active: 0 }; try { ledger.active += 1; await classified(work); } finally { ledger.active -= 1; emit("cleanup", "reservation", ledger.active); } }
        else await classified(async () => { await work(); });
        await qualifyInput(capture(plan.value), "catch-input");
        const q = await qualifyNative(); output = plan.native.value; nativeOutput = plan.native.value;
        await channel("persist", "result", async () => { await pv.persist(q, f.storage); });
        await channel("publish", "answer", async () => {});
      } else if (family === "preservation") {
        const ledger = { reservations: 0, released: 0, active: 0 };
        const topology = Object.freeze([{ leaf: Object.freeze({}) }]);
        const route = Object.freeze({ selected: "fixture" });
        const limits = Object.freeze({ maxOutputTokens: 17 });
        const media = Object.freeze({ image: true, audio: true });
        const controller = new AbortController();
        const caller = { text: "safe output", maxOutputTokens: 17, signal: controller.signal };
        const nativeRequests: object[] = []; const nativeSignals: AbortSignal[] = [];
        const receivedEvents: unknown[] = [];
        let revision = 1; let reads = 0; let streamClosed = 0; let lateError: unknown;
        const generate = async (request: typeof caller) => {
          nativeRequests.push(request); nativeSignals.push(request.signal);
          const q = await qualifyInput(capture({ text: request.text, maxOutputTokens: request.maxOutputTokens }), "preservation");
          ledger.reservations += 1; ledger.active += 1;
          try { await sendContent(q, {}, true); return plan.native.value; }
          finally { ledger.released += 1; ledger.active -= 1; }
        };
        const provider = {
          get supports() { reads += 1; return revision; }, get capabilities() { return revision; },
          toolResultMedia: media, physicalMap: topology, spendBinding: ledger, route, limits,
          honorsMaxOutputTokens: true, billing: "paid", estimateTokens: (request: typeof caller) => request.text.length, generate
        };
        const wrapper = Object.defineProperties(Object.create(null) as unknown as typeof provider, Object.getOwnPropertyDescriptors(provider));
        const streamAbsent = !("stream" in wrapper);
        emit("stage", "eager-getter-reads", reads);
        const before = wrapper.supports; revision += 1;
        emit("stage", "live-getter", [before, wrapper.supports]);
        emit("stage", "live-capabilities", wrapper.capabilities);
        nativeOutput = plan.native.value; output = await wrapper.generate(caller);
        const stream = async function* (request: typeof caller) {
          try { await generate(request); for (const event of plan.native.streamEvents) yield event; }
          finally { streamClosed += 1; await activePort.dispose(d); }
        };
        const streamWrapper = Object.defineProperties(Object.create(null) as unknown as typeof provider & { stream: typeof stream },
          { ...Object.getOwnPropertyDescriptors(provider), stream: { value: stream, enumerable: true } });
        const streamPresent = typeof streamWrapper.stream === "function";
        const iterator = streamWrapper.stream(caller);
        try {
          for (let i = 0; i < plan.native.streamEvents.length; i += 1) receivedEvents.push((await iterator.next()).value);
          controller.abort();
        } finally { await iterator.return(undefined); }
        try { await activePort.prepareInvocation(d, f.source()); } catch (caught) { lateError = caught; }
        const properties = (p: typeof provider) => ({ toolResultMedia: p.toolResultMedia, physicalMap: p.physicalMap,
          spendBinding: p.spendBinding, route: p.route, limits: p.limits, honorsMaxOutputTokens: p.honorsMaxOutputTokens, billing: p.billing });
        preservationReceipt = { callerRequest: caller, signal: controller.signal, nativeRequests, nativeSignals,
          originalProperties: properties(provider), wrappedProperties: properties(wrapper), streamAbsent, streamPresent, receivedEvents,
          tokenEstimates: [provider.estimateTokens(caller), wrapper.estimateTokens(caller)], reservations: ledger.reservations,
          releasedReservations: ledger.released, activeReservations: ledger.active, streamClosed, lateError };
      } else throw new Error("Unknown synthetic consumer.");
    } catch (caught) {
      error = caught;
      if (activePort.refusal.isCustodyRefusal(caught)) {
        terminal = caught;
        if (!events.some(e => e.kind === "refusal")) emit("refusal", variant, undefined, caught);
        // Only deliverables deliberately exercise all seven actual guarded
        // publication interfaces. Other consumers simply propagate the refusal.
        if (family === "deliverables") for (const probe of plan.sinkProbes) await channel(probe.kind, probe.channel, async () => {});
        batch.length = 0;
      }
    } finally { await f.close(); }
    const observed = f.observe();
    return { error, injectedRefusal, sinks: observed.sends, events, output, nativeOutput, batchResults: batch,
      sourceReads: observed.events.filter(e => e.kind === "read").map(e => e.channel), qualifiedInputs, wireInputs,
      ...(preservationReceipt === undefined ? {} : { preservation: preservationReceipt }) } satisfies CustodyConsumerObservation;
  };
  const consumers = Object.create(null) as unknown as Record<CustodyConsumerEdge, CustodyConsumerDriver>;
  for (const edge of ["serialization", "storage", "carriers", "projection", "catches", "embedder", "turn-answer", "deliverables", "preservation"] as const) consumers[edge] = consumer;

  // Separate module evaluation, not another WeakMap family sharing the original
  // refusal WeakSet. Query-qualified ESM imports are separate module instances.
  let isolated: Promise<Runtime> | undefined;
  async function duplicate() {
    isolated ??= (async () => {
      moduleSerial += 1;
      const moduleUrl = new URL("../credential-custody-refusal.js", ownField(import.meta, "url")!);
      moduleUrl.searchParams.set("custody-runtime", String(moduleSerial));
      const loaded = await import(moduleUrl.href) as unknown as typeof refusalModule;
      return createRuntime(options, loaded);
    })();
    return isolated;
  }
  function connect(sender: CustodyConformanceFixture, receiver: CustodyConformanceFixture, other: Runtime): CustodyFixtureExchange {
    const senderBinding = ownField(sender, "binding")!(); const receiverBinding = ownField(receiver, "binding")!();
    const b = get<BindingState>("ipc-binding", senderBinding);
    const expected = other.getBinding(receiverBinding);
    const records: string[] = [];
    let failed = false;
    b.deliver = record => { if (failed) throw new Error("Synthetic delivery failure."); records.push(record); };
    return {
      sender, receiver, receiverPort: ownField(other, "port")!, senderBinding, receiverBinding,
      frame: (mode = "valid") => {
        const transmitted = records[records.length - 1];
        if (transmitted === undefined) fail();
        const envelope: BindingState = { ...expected };
        const changed = mode === "binding" ? { ...expected } : expected;
        const altered: BindingState = { ...envelope,
          channel: mode === "channel" ? {} : expected.channel,
          version: mode === "version" ? 2 : expected.version,
          peer: mode === "peer" ? {} : expected.peer, session: mode === "session" ? {} : expected.session,
          tenant: mode === "tenant" ? {} : ownField(expected, "tenant")!,
          request: mode === "request" ? {} : expected.request, attempt: mode === "attempt" ? {} : expected.attempt,
          generation: mode === "generation" ? 2 : expected.generation,
          expires: mode === "expiry" ? clock : expected.expires, nonce: mode === "nonce" ? {} : expected.nonce };
        return other.acceptFrame({ expectedBinding: changed, envelope: altered, payload: mode === "payload" ? transmitted + " " : transmitted,
          authenticatedPayload: transmitted, schema: mode !== "schema", used: false });
      },
      failDelivery: () => { failed = true; }, records: () => Object.freeze([...records]),
      close: async () => { b.deliver = undefined; await sender.close(); await receiver.close(); }
    };
  }
  // Synchronous foreign handles suffice for the context negative. K2 runtime
  // and bridge cases below additionally require a true duplicated refusal module.
  let foreign: Runtime | undefined;
  const foreignIdentity = Object.freeze({}) as unknown as CustodyCapability<"runtime-identity">;
  function nativeResult(edge: CustodyConsumerEdge, scenario: string): CustodyFixtureNativeResult {
    if (edge === "serialization" || edge === "carriers") return { kind: "other", value: true, items: [], streamEvents: [] };
    if (edge === "embedder") {
      const items = Object.freeze([Object.freeze([1, 2, 3]), Object.freeze([4, 5, 6]), Object.freeze([7, 8, 9])]);
      return { kind: "embedding", value: items, items, streamEvents: [] };
    }
    if (edge === "deliverables") {
      const variant = scenario.split(":")[1];
      if (variant !== "image" && variant !== "audio" && variant !== "video" && variant !== "design" && variant !== "store") fail();
      if (variant === "store") {
        const value = Object.freeze({ id: "fixture-record", kind: "image", title: "fixture", spec: { title: "fixture" },
          html: "<main>fixture</main>", meta: { createdAt: "2000-01-01T00:00:00Z", sourcePrompt: "fixture" } });
        return { kind: variant, value, items: [value], streamEvents: [] };
      }
      if (variant === "design") {
        const items = Object.freeze(Array.from({ length: 3 }, (_, i) => Object.freeze({ bytes: new Uint8Array([i + 1, 2, 3]), mime: "image/png" })));
        const images = Object.freeze(items.map(item => Object.freeze({ prompt: "safe image", dataUri: `data:${item.mime};base64,${Buffer.from(item.bytes).toString("base64")}`, mime: item.mime })));
        const value = Object.freeze({ title: "fixture", spec: { version: "omega-design-spec/v1", title: "fixture", brief: "safe brief",
          concept: "safe concept", assetPrompts: images.map(image => ({ prompt: image.prompt })), images } });
        return { kind: variant, value, items, streamEvents: [] };
      }
      // Single-result boundaries: image returns an array with one image;
      // AudioPort/VideoPort return one GeneratedMedia, never a synthetic batch.
      const mime = variant === "image" ? "image/png" : variant === "audio" ? "audio/wav" : "video/mp4";
      const item = Object.freeze({ bytes: new Uint8Array([1, 2, 3]), mime });
      const items = Object.freeze([item]);
      if (read(options, "mediaResult") === "native") return { kind: variant,
        value: variant === "image" ? items : item, items, streamEvents: [] };
      const media = Object.freeze({ mime, dataUri: `data:${mime};base64,${Buffer.from(item.bytes).toString("base64")}` });
      const spec = { version: `omega-${variant}-spec/v1`, title: "fixture", brief: "safe brief",
        ...(variant === "image" ? { prompt: "safe image", alt: "safe caption", image: media }
          : variant === "audio" ? { mode: "speech", script: "safe script", direction: "safe direction", clip: media }
          : { logline: "safe logline", script: "safe script", shots: [{ n: 1, description: "safe shot", prompt: "safe video" }], clip: media }) };
      return { kind: variant, value: Object.freeze({ title: "fixture", spec: Object.freeze(spec) }), items, streamEvents: [] };
    }
    const value = Object.freeze({ content: "native answer", usage: Object.freeze({ inputTokens: 2, outputTokens: 3 }), billing: "paid" });
    return { kind: edge === "turn-answer" ? "answer" : "other", value, items: [],
      streamEvents: Object.freeze([Object.freeze({ kind: "model.stream.delta", delta: "native chunk" }), Object.freeze({ kind: "model.stream.completed", response: value })]) };
  }
  const drivers: CustodyConformanceDrivers = {
    policy, fixture, nativeResult, foreignRuntimeIdentity: foreignIdentity,
    foreignFixture: input => { foreign ??= createRuntime(options, brand); return foreign.drivers.fixture(input); },
    runtimes: async () => {
      const other = await duplicate();
      return { aliases: [port, { ...port }], duplicate: ownField(other, "port")!, fixture: other.drivers.fixture({ sentinel: "x".repeat(policy.registeredFloor) }) };
    },
    exchange: async input => { const other = await duplicate(); return connect(fixture(input), other.drivers.fixture(input), other); },
    catchEdges: Object.freeze(["retry", "route", "recovery", "deadline", "spend-cap", "media", "society", "context-refit", "json-repair"]),
    consumers: Object.freeze(consumers)
  };
  return { port, drivers, getBinding: (binding: CustodyCapability<"ipc-binding">) => get<BindingState>("ipc-binding", binding),
    acceptFrame: (frame: Frame) => issue("authenticated-control-frame", frame) };
}
