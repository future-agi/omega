// Pure R01 dispatcher. Resource observations and effect postconditions are evidence, never commands.
import { events, phases, table } from "./deployment-authority.js";
import type * as A from "./deployment-authority.js";
import type { Admission, Boot, Envelope, Epoch, Fact, Intent, Outcome, Plan, Receipt, RecordState, Request, Rule, Slot } from "./deployment-authority.js";

const obj = (v: unknown): v is Fact => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
// An own data field only: an inherited control field never answers (no-proto-reads).
const ownField = (v: unknown, k: string): unknown => v !== null && typeof v === "object" && Object.hasOwn(v, k) ? Reflect.get(v, k) : undefined;
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
// Decode plain finite JSON once. Reject accessors without invoking them; never read inherited control fields.
// A shared acyclic node is copied once (copies are never mutated); eq() likewise compares each node pair once.
function owned(v: unknown, seen = new Set<object>(), done = new Map<object, unknown>()): unknown {
  if (v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return v;
  if (typeof v !== "object" || seen.has(v)) throw new TypeError("not record data");
  if (done.has(v)) return done.get(v);
  const array = Array.isArray(v), proto: unknown = Object.getPrototypeOf(v);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new TypeError("unexpected prototype");
  seen.add(v);
  const out: Record<string, unknown> = array ? [] as unknown as Record<string, unknown> : Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(v)) {
    if (array && key === "length") continue;
    const d = Object.getOwnPropertyDescriptor(v, key)!;
    if (typeof key !== "string" || key === "__proto__" || !d.enumerable || !("value" in d) || (array && !/^(0|[1-9]\d*)$/.test(key))) throw new TypeError("not own data");
    out[key] = owned(d.value,seen,done);
  }
  if (array && (Object.keys(out).length !== v.length || out.length !== v.length)) throw new TypeError("sparse array");
  seen.delete(v); done.set(v,out); return out;
}
// Pairs already proven equal are remembered, so shared decoded nodes are compared once per pair rather than once per path.
function eq(a: unknown, b: unknown, same = new Map<object, Set<object>>()): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  if (same.get(a)?.has(b)) return true;
  const names = Object.keys(a);
  if (!(names.length === Object.keys(b).length && names.every(k => Object.hasOwn(b,k) && eq(Reflect.get(a,k),Reflect.get(b,k),same)))) return false;
  (same.get(a) ?? same.set(a,new Set()).get(a)!).add(b); return true;
}
const byKey = (a: Slot, b: Slot) => a.plan.key < b.plan.key ? -1 : a.plan.key > b.plan.key ? 1 : 0;
function slotsOf(r: RecordState): Slot[] {
  const slots = new Map(r.slots.map(s => [s.plan.key,s]));
  for (const item of [r.active, r.launch?.predecessor, r.launch]) if (item) {
    const prior = slots.get(item.plan.key);
    if (prior && (!eq(prior.plan,item.plan) || (prior.id !== null && item.id !== null && prior.id !== item.id) || prior.role === "blocker")) throw new TypeError("conflicting allocation");
    slots.set(item.plan.key, { plan: item.plan, id: prior?.id ?? item.id, role: "original" });
  }
  return [...slots.values()].sort(byKey);
}
// Strict typed own fields: a non-schema field is never carried into authority state.
const keys = (x: unknown, ks: readonly string[]): x is Fact => obj(x) && Object.keys(x).length === ks.length && ks.every(k => Object.hasOwn(x,k));
const validEpoch = (x: Epoch) => keys(x,["deployment","daemon","root","volume","nonce","epoch","floor"]) && [x.deployment,x.daemon,x.root,x.volume,x.nonce].every(text) && integer(x.epoch) && integer(x.floor);
const validPlan = (x: Plan) => keys(x,["key","epoch","image","imageDigest","network","restartPolicy","port","credential","credentialDigest","revision","control"]) && validEpoch(x.epoch) && [x.key,x.image,x.control,x.credential,x.network].every(text) &&
  [x.credentialDigest,x.imageDigest].every(x=>text(x) && /^[0-9a-f]{64}$/.test(x)) && ["no","on-failure","unless-stopped","always"].includes(x.restartPolicy) && integer(x.revision) && integer(x.port) && x.port > 0 && x.port <= 65535;
const validBoot = (x: Boot) => keys(x,["plan","id","runtime","incarnation"]) && validPlan(x.plan) && [x.id,x.runtime,x.incarnation].every(text);
const validAdmission = (x: Admission) => keys(x,["generation","owner"]) && integer(x.generation) && (x.owner === null || validBoot(x.owner));
const validRequest = (x: Request) => keys(x,["operation","expected","target","ticket"]) && text(x.operation) && validAdmission(x.expected) && validBoot(x.target) && (x.ticket === null || text(x.ticket));
const validRow = (x: Receipt) => keys(x,["request","generation","phase"]) && x.phase === "active" && validRequest(x.request) && integer(x.generation);
const validSlot = (s: Slot) => keys(s,["plan","id","role"]) && validPlan(s.plan) && (s.id === null || text(s.id)) && ["original","blocker"].includes(s.role);
const recordKeys = ["phase","scope","h","fence","mode","epoch","active","admission","launch","purpose","request","requests","receipts","slots","history",
  "usedKeys","legacy","seal","certificate","last"];
function validRecord(r: RecordState) {
  return keys(r,recordKeys) && integer(r.h) && integer(r.fence) && text(r.scope) && validEpoch(r.epoch) && validAdmission(r.admission) && phases.includes(r.phase) &&
    (r.mode === "managed" || r.mode === "ordinary") && [null,"publish","abort","keep","full","delete","handoff","import"].includes(r.purpose) &&
    [r.seal,r.certificate,r.legacy].every(v=>v === null || obj(v)) && (r.last === null || (events.includes(r.last.kind) && obj(r.last.evidence))) &&
    (r.active === null || validBoot(r.active)) &&
    (r.launch === null || (keys(r.launch,["plan","id","predecessor","ticket"]) && validPlan(r.launch.plan) && (r.launch.id === null || text(r.launch.id)) &&
      (r.launch.predecessor === null || validBoot(r.launch.predecessor)) && (r.launch.ticket === null || text(r.launch.ticket)))) &&
    (r.request === null || validRequest(r.request)) && Array.isArray(r.requests) && r.requests.every(validRequest) &&
    Array.isArray(r.receipts) && r.receipts.every(x => validRow(x) && x.generation === x.request.expected.generation+1 && x.generation <= r.admission.generation) &&
    Array.isArray(r.slots) && r.slots.every(validSlot) &&
    new Set(r.slots.map(s => s.plan.key)).size === r.slots.length && Array.isArray(r.history) && r.history.every(obj) && Array.isArray(r.usedKeys) && r.usedKeys.every(text);
}
function authority(r: RecordState) { return [r.phase, r.admission.generation, r.active, r.launch?.plan, r.launch?.id, r.slots, r.fence]; }
const launchRules = new Set<Rule>(["R","B","BT","Q","J","P"]);
/** Step does not perform a durable write or authorize immediate submission. A decision that changes authority must be persisted first. */
export function step(record: RecordState, event: Envelope): Outcome {
  const no = (status: "REJECT" | "UNCHANGED"): Outcome => ({ status, record, intents: [] });
  try {
    const r = owned(record) as RecordState, e = owned(event) as Envelope;
    if (!validRecord(r) || Object.keys(e).length !== 6 || !text(e.pass) ||
        !events.includes(e.kind) || e.h !== r.h || e.fence !== r.fence || e.scope !== r.scope || !obj(e.evidence)) return no("REJECT");
    if (r.last?.kind === e.kind && eq(r.last.evidence,e.evidence)) return no("UNCHANGED");
    const liveProofs = [e.evidence,e.evidence.serving,e.evidence.prepared,e.evidence.before,e.evidence.after,e.evidence.excluded];
    if (liveProofs.some(x => obj(x) && Object.hasOwn(x,"pass") && x.pass !== e.pass)) return no("REJECT");
    // B moves to an X cell: a newly collected proof of the same bind has current subject stamps.
    // Re-run attribution; never classify a matching key alone as a completed bind.
    if (e.kind === "bound" && r.last?.kind === "bound" && r.phase === "candidate-bound" && r.launch?.id &&
        eq(e.evidence.inventory,r.last.evidence.inventory) && eq(e.evidence.attribution,r.last.evidence.attribution)) {
      if (launchProject("B",r,e.evidence) === "unchanged") return no("UNCHANGED");
    }
    const rule = table[r.phase][events.indexOf(e.kind)]!;
    if (rule === "X" || rule === "U") return no(rule === "X" ? "REJECT" : "UNCHANGED");
    const delta = launchRules.has(rule) ? launchProject(rule,r,e.evidence) : rule === "C" ? adoptReceipts(launchVolumeView(r),e.evidence) :
      rule === "D" ? text(e.evidence.pass) ? repairDead(launchVolumeView(r),e.evidence) : undefined : retireProject(rule,r,e.evidence);
    if (delta === "unchanged") return no("UNCHANGED");
    if (!delta || !integer(r.h+1)) return no("REJECT");
    const next = { ...r, ...delta, h: r.h+1, last: { kind: e.kind, evidence: e.evidence } };
    if (!integer(next.fence) || next.fence < r.fence || !integer(next.admission.generation) || next.admission.generation < r.admission.generation ||
        (next.admission.generation === r.admission.generation && !eq(next.admission,r.admission) &&
          !(rule === "R" && next.epoch.epoch === r.epoch.epoch+1 && next.admission.owner === null && eq(next.receipts,r.receipts))) ||
        eq(authority(next),authority(r))) return no("REJECT");
    const subject = { rule, h: next.h, fence: next.fence };
    // The second intent asks for fresh residual evaluation, never submission under this pass.
    const intents: Intent[] = [{ kind: "persist", ...subject }];
    if (next.phase !== "none") intents.push({ kind: "after-durability", ...subject });
    return { status: "ACCEPT", record: next, intents };
  } catch { return no("REJECT"); }
}

// Evidence is already authenticated by its observer; these guards check its subject, coverage
// and consistency. A cold cut covers the whole ingress domain, including unenumerated calls.
const exclusiveLocal = (v: Fact) => v.driver === 'local' && ownField(v,"namespace") === 'exclusive-no-recreate';
function proofBound(r: RecordState, v: unknown): v is Fact {
  return obj(v) && v.h === r.h && v.fence === r.fence && ownField(v,"scope") === r.scope && eq(v.epoch, r.epoch);
}
function serialVector(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(text) && new Set(v).size === v.length;
}
function closed(r: RecordState, c: unknown): boolean {
  if (!proofBound(r, c) || !serialVector(c.issued) || !serialVector(c.terminal)) return false;
  const issued = c.issued;
  const manifests = r.history.filter(x => x.kind === 'closed-ingress' && ownField(x,"scope") === r.scope && eq(x.epoch, r.epoch));
  if (!manifests.every(x => serialVector(x.issued) && x.issued.every(n => issued.includes(n)))) return false;
  if (c.kind === 'terminal-transcript') {
    // Never take the required serial set from the certificate which purports to discharge it.
    return manifests.some(x => proofBound(r, x) && eq(x.issued, issued)) && eq(c.terminal, issued) &&
      Array.isArray(c.outcomes) && c.outcomes.length === c.issued.length && c.outcomes.every(x => x === 'engine-completed' || x === 'engine-definitive-rejection');
  }
  const cut = c.cut, inv = c.inventory;
  return c.kind === 'cold-cut' && eq(c.allocation, r.epoch) && c.terminal.every(n => issued.includes(n)) && obj(cut) &&
    cut.profile === 'enrolled-exclusive-local-no-replay' && cut.gate === 'all-prior-ingress-permanently-revoked' &&
    text(cut.oldBoot) && text(cut.newBoot) && cut.oldBoot !== cut.newBoot && cut.kernel === 'cold-boot' &&
    ownField(cut,"host") === r.epoch.daemon && cut.root === r.epoch.root && cut.recovered === 'same-storage-no-restore' && cut.workers === 'startup-complete' &&
    proofBound(r, inv) && inv.source === 'post-reconciliation' && eq(inv.ambiguities, []) &&
    eq(inv.captured, { launch: r.launch, slots: r.slots, requests: r.requests, active: r.active, deleteOperation: r.seal?.operation ?? null });
}
type VolumeClass = 'present' | 'uninitialized' | 'marked' | 'never';
function material(r: RecordState, v: unknown): VolumeClass | undefined {
  if (!proofBound(r, v) || !closed(r, v.closure) || !exclusiveLocal(v) ||
      eq(r.certificate?.epoch, r.epoch) || !obj(v.origin) || !eq(v.origin.allocation, r.epoch) || v.origin.before !== 'exclusive-negative') return;
  const s = v.snapshot, absent = v.kind === 'never';
  if (!obj(s) || s.source !== (absent ? 'allocation-history' : 'coherent-original-volume') || s.schema !== 'supported' ||
      s.history !== 'unbroken' || s.writers !== 'excluded' || v.inspect !== (absent ? 'authoritative-not-found' : 'positive-original-incarnation') ||
      v.origin.result !== (absent ? 'never-created-or-mounted' : 'original-create')) return;
  const rows = currentRows(r);
  if (v.kind === 'present') return eq(s.marker, r.epoch) && eq(s.admission, r.admission) && eq(r.admission.owner?.plan.epoch, r.epoch) &&
    eq(s.ledger, rows) && s.ticket === null ? 'present' : undefined;
  if (eq(r.admission.owner?.plan.epoch, r.epoch) || r.admission.generation !== r.epoch.floor || rows.length || s.admission !== null || !eq(s.ledger, [])) return;
  if (absent && (r.seal || r.launch?.id || r.slots.some(x => x.id && x.role === 'original') || eq(r.legacy?.epoch, r.epoch))) return;
  const saved = [...r.history.map(x => x.volume), r.last?.evidence.volume, r.seal?.preimage].filter((x): x is Fact => obj(x) && eq(x.epoch, r.epoch));
  if (v.kind === 'marked') {
    const captured = r.history.filter(x => x.kind === 'capture' && eq(x.epoch, r.epoch) && obj(x.launch)).at(-1)?.launch;
    const lastVolume = saved.at(-1), req = r.requests.filter(k => eq(k.target.plan.epoch, r.epoch)).at(-1);
    const ticket = r.launch?.ticket ?? (obj(captured) ? captured.ticket : null) ?? req?.ticket;
    return eq(s.marker, r.epoch) && text(s.ticket) && (s.ticket === ticket || obj(lastVolume?.snapshot) && lastVolume.snapshot.ticket === s.ticket) ? 'marked' : undefined;
  }
  if (s.marker !== null || s.ticket !== null || r.requests.some(k => eq(k.target.plan.epoch, r.epoch)) ||
      saved.some(x => x.kind === 'marked' || x.kind === 'present' || (absent && x.kind === 'uninitialized'))) return;
  return absent ? 'never' : v.kind === 'uninitialized' ? 'uninitialized' : undefined;
}

// An intent requests CAS admission to the supervisor transcript. It is NOT an executable
// serial: persist/burn that serial at most once under the same gate, recheck, then emit.
// These numbers share a persistent namespace-wide cursor; a restart does not reset either.
export function residual(record: RecordState, command: unknown, barrier: unknown): readonly A.ResidualIntent[] {
  try {
    const r = owned(record) as RecordState, q = owned(command), gate = owned(barrier);
    if (!validRecord(r) || !proofBound(r, q) || !proofBound(r, gate) || !text(gate.pass) || !proofBound(r, gate.observed) ||
        gate.observed.pass !== gate.pass || gate.observed.serial !== q.serial || !obj(gate.observed.posture) || gate.kind !== 'renewed-under-exclusive-egress' ||
        !eq(gate.synced, ['current-file', 'leaf', 'all-ancestors']) || !closed(r, gate.closure)) return [];
    const log = gate.ingress;
    if (!obj(log) || ownField(log,"namespace") !== r.scope || log.source !== 'durable-append-only' || !eq(log.pending, []) ||
        !integer(log.cursor) || !integer(q.serial) || q.serial !== log.cursor + 1 || q.scopeSerial !== q.serial) return [];
    const p = gate.observed.posture, l = r.launch, seal = r.seal;
    const intent = (verb: A.ResidualIntent['verb'], key: string, target: A.ResidualIntent['target']): A.ResidualIntent[] =>
      q.verb === verb && q.key === key && eq(q.target, target) ? [{ kind: 'admit-once', verb, key, target,
        h: r.h, fence: r.fence, scope: r.scope, epoch: r.epoch, serial: q.serial as number, scopeSerial: q.serial as number }] : [];
    if (q.verb === 'ordinary-run' && r.mode === 'ordinary' && r.phase === 'none' && !r.active && !l && !r.purpose && !r.request && !r.slots.length &&
        p.call === 'explicit-ordinary' && eq(p.inventory, []) && eq(p.mounts, [])) {
      const kind = retainedVolume(r, p);
      if (kind && kind !== 'never') return intent(q.verb, r.epoch.nonce, r.epoch);
    }
    if (q.verb === 'delete-volume' && r.phase === 'retiring' && r.purpose === 'delete' && seal?.fence === r.fence && eq(seal.epoch, r.epoch) &&
        eq(seal.requests, r.requests) && eq(seal.admission, r.admission) && obj(seal.preimage) && seal.preimage.inspect === 'positive-original-incarnation' &&
        proofBound(r, p.volume) && p.volume.inspect === seal.preimage.inspect && exclusiveLocal(p.volume) &&
        eq(seal.preimage.origin, p.volume.origin) && text(seal.operation) && p.issuers === 'excluded-no-recreate' && eq(p.mounts, [])) return intent(q.verb, seal.operation, r.epoch);
    if (r.mode !== 'managed' || !l || !eq(l.plan.epoch, r.epoch) || !r.usedKeys.includes(l.plan.key)) return [];
    if (q.verb === 'create' && r.phase === 'candidate-reserved' && l.id === null && p.name === l.plan.key && p.before === 'exclusive-negative' &&
        p.now === 'absent-no-original' && p.profile === 'inert-no-autostart' && ![undefined, 'never'].includes(material(r, p.volume))) return intent(q.verb, l.plan.key, l);
    if (!text(l.id)) return [];
    if (q.verb === 'start' && r.phase === 'candidate-bound' && p.id === l.id && eq(p.plan, l.plan) &&
        p.state === 'inert-never-started' && ownField(p,"port") === l.plan.port && p.mapping === 'loopback-tcp-free') {
      const previous = l.predecessor?.plan.port === l.plan.port ? l.predecessor : null;
      if (eq(p.predecessor, previous) && p.retainedPolicy === (previous ? 'stopped-restart-excluded' : null)) return intent(q.verb, l.plan.key, l);
    }
    // Only stop the distinct, authenticated replacement on the unadmitted immutable ID.
    // After Q the old process/request is durable; its exact settled noncommit must match.
    const k = r.request, boot = p.probe, view = launchVolumeView(r), old = k?.target ?? p.old;
    if (k ? r.phase !== 'activating' || !eq(k.expected, view.admission) || k.ticket !== l.ticket :
        r.phase !== 'candidate-bound' || r.requests.some(req => req.target.plan.key === l.plan.key) ||
        !eq(p.original, { source: 'supervised-original-start', launch: l, boot: old, electionSubmissions: [] })) return [];
    const launchBoot = (x: unknown): x is Fact & { runtime: string; incarnation: string } => obj(x) && eq(x.plan, l.plan) && x.id === l.id && text(x.runtime) && text(x.incarnation);
    if (!launchBoot(old) || !launchBoot(boot) ||
        p.credential !== l.plan.credential || p.via !== 'private-exec-by-id' || p.state !== 'control-only-no-lease' || !settled(view, p.store, k ?? undefined) ||
        material(view, p.volume) !== (l.ticket ? 'marked' : 'present') || (l.ticket && (!obj(p.volume) || !obj(p.volume.snapshot) ||
          p.volume.snapshot.ticket !== l.ticket || !obj(p.store) || p.store.ticket !== l.ticket))) return [];
    if (q.verb === 'activate' && k && eq(k.target, boot)) return intent(q.verb, k.operation, k);
    if (boot.incarnation !== old.incarnation && eq(p.old, old) && eq(p.reinspection, boot) && view.admission.owner?.id !== l.id &&
        p.oldProcess === 'irrevocably-exited' && p.excluded === 'all-starts-controls-and-election-writers' &&
        (q.verb === 'stop-replacement' && p.policy === 'settled-restart-no' || q.verb === 'exclude-replacement-restart' && p.policy === 'restart-policy-enabled'))
      return intent(q.verb, l.plan.key, { plan: l.plan, id: l.id, runtime: boot.runtime, incarnation: boot.incarnation });
    return [];
  } catch { return []; }
}

// A snapshot is anchored at the durable checkpoint for *this* allocation, not at a reply-supplied G.
const currentRows = (r: RecordState) => r.receipts.filter(x => eq(x.request.target.plan.epoch,r.epoch));
const afterReceipt = (x: Receipt): Admission => ({ generation:x.generation, owner:x.request.target });
function ledgerView(r: RecordState, store: unknown, suffix: readonly Receipt[], end: Admission): store is Fact {
  const rows = currentRows(r), lower = rows[0]?.request.expected ?? r.admission, last = rows.at(-1);
  const ledger = [...rows,...suffix], absent = r.requests.filter(k => eq(k.target.plan.epoch,r.epoch) && !ledger.some(x => eq(x.request,k)));
  return proofBound(r,store) && store.source === 'coherent-original-sqlite' && eq(store.absent,absent) &&
    eq(store.lower,lower) && eq(store.upper,end) && eq(store.admission,end) && eq(store.ledger,ledger) &&
    rows.every((row,i) => i === 0 || eq(row.request.expected,afterReceipt(rows[i-1]!))) &&
    (last ? eq(afterReceipt(last),r.admission) : r.admission.owner === null ? r.admission.generation === r.epoch.floor : r.legacy !== null);
}
// An imported retirement records only the observed admission: it never settles a request.
const deadNoncommit = (r: RecordState, k: Request) => r.history.some(h => (h.kind === 'dead-attempt' && h.disposition === 'settled-no-commit' && eq(h.request,k)) ||
  (h.kind === 'retirement-complete' && h.purpose !== 'import' && eq(h.epoch,k.target.plan.epoch) && obj(h.disposition) && Array.isArray(h.disposition.absent) && h.disposition.absent.some(x => eq(x,k))));
function settled(r: RecordState, store: unknown, req?: Request): boolean {
  if (!ledgerView(r,store,[],r.admission) || !closed(r,store.closure) || store.writers !== 'all-election-ingress-and-transactions-excluded') return false;
  const rows = currentRows(r), disputed = r.requests.filter(k => eq(k.target.plan.epoch,r.epoch) && !rows.some(row => eq(row.request,k)));
  if ((r.admission.owner ? store.ticket !== null : store.ticket !== null && !text(store.ticket)) || (r.request && !r.requests.some(k => eq(k,r.request)))) return false;
  const noncommit = (k: Request) => eq(k.expected,r.admission) && !rows.some(row => row.request.operation === k.operation) &&
    (k.expected.owner ? k.ticket === null : text(k.ticket) && k.ticket === store.ticket && k.expected.generation === r.epoch.floor);
  return disputed.every(k => deadNoncommit(r,k) || noncommit(k)) && (!req || disputed.some(k => eq(k,req) && noncommit(k)));
}
const sameContainer = (a: Boot | null | undefined, b: Boot | null | undefined) => !!a && !!b && a.id === b.id && eq(a.plan,b.plan);
function adoptReceipts(r: RecordState, e: Fact): Partial<RecordState> | undefined {
  if (!Array.isArray(e.rows) || !e.rows.length || r.mode !== 'managed' || r.seal) return;
  const rows = e.rows as Receipt[], first = rows[0]!, known = currentRows(r), checkpoint = known.at(-1);
  const teardown = r.phase === 'retiring' && (r.purpose === 'keep' || r.purpose === 'full');
  const pending = r.phase === 'activating' ? r.request : teardown ? r.requests.find(k => eq(k,e.anchor) &&
    !deadNoncommit(r,k) && r.slots.some(s => s.role === 'original' && s.id === k.target.id && eq(s.plan,k.target.plan))) : null;
  const exact = !!pending && eq(e.anchor,pending) && eq(first.request,pending) && r.requests.some(k => eq(k,pending));
  const selected = r.phase === 'activating' ? r.request?.target : r.launch ? r.launch.predecessor : r.active;
  if (teardown ? !exact : r.phase === 'retiring' && !['publish','abort'].includes(r.purpose ?? '')) return;
  if (r.phase === 'activating' && (!pending || !r.launch || pending.target.id !== r.launch.id || !eq(pending.target.plan,r.launch.plan) || pending.ticket !== r.launch.ticket)) return;
  if (!exact && (!checkpoint || !eq(e.anchor,checkpoint) || !sameContainer(selected,r.admission.owner) ||
      (r.phase === 'activating' && !known.some(x => eq(x.request,r.request))) || (r.launch && r.phase !== 'activating' && (r.request || r.launch.ticket)))) return;
  let admission = r.admission;
  const operations = new Set(r.receipts.map(x => x.request.operation));
  const oldBoots = known.map(x => x.request.target);
  for (const [i,row] of rows.entries()) {
    const k = row.request;
    if (!validRow(row) || row.generation !== admission.generation+1 ||
        !eq(k.expected,admission) || !eq(k.target.plan.epoch,r.epoch) || operations.has(k.operation) ||
        r.requests.some(prior => prior.operation === k.operation && (!eq(prior,k) || deadNoncommit(r,prior)))) return;
    if (!(exact && i === 0) && (!sameContainer(admission.owner,k.target) || admission.owner!.runtime !== k.target.runtime || admission.owner!.incarnation === k.target.incarnation || k.ticket !== null)) return;
    if (oldBoots.some(b => sameContainer(b,k.target) && b.incarnation === k.target.incarnation)) return;
    oldBoots.push(k.target); operations.add(k.operation); admission = afterReceipt(row);
  }
  if (!ledgerView(r,e.store,rows,admission) || (teardown && (!closed(r,e.store.closure) || e.store.writers !== 'all-election-ingress-and-transactions-excluded'))) return;
  // A selected refresh updates only incarnation evidence for an already published endpoint. Candidate C is never P.
  const refresh = r.phase !== 'activating' && !teardown;
  return { admission, receipts:[...r.receipts,...rows], ...(refresh && sameContainer(r.active,admission.owner) ? {active:admission.owner} : {}),
    ...(refresh && r.launch ? { launch:{...r.launch,predecessor:admission.owner} } : {}) };
}
function deathEvidence(r: RecordState, d: unknown, plan: Plan, id: string | null, original: Boot | null, noncommit: boolean) {
  if (!proofBound(r,d) || !eq(d.plan,plan) || d.id !== id || d.restart !== 'excluded' || !eq(d.pendingStarts,[]) ||
      d.election !== (r.launch && !r.request ? 'never-issued' : 'disposed')) return false;
  if (!id) return d.state === 'allocation-never-executed' && d.target === null && d.terminal === null && d.replacement === null;
  if (d.state === 'inert-never-executed') return !!r.launch && !r.request && d.target === null && d.replacement === null &&
    d.original === null && eq(d.terminal,{plan,id,state:'created-never-started',policy:'no'});
  const old = d.target as Boot;
  if (d.state !== 'exited' || !validBoot(old) || old.id !== id || !eq(old.plan,plan) || (original && !eq(old,original))) return false;
  if (r.launch && !r.request && !eq(d.original,{source:'supervised-original-start',launch:r.launch,boot:old,electionSubmissions:[]})) return false;
  if (d.replacement === null) return eq(d.terminal,old);
  const q = d.replacement, next = d.terminal as Boot;
  return !!r.launch && noncommit && id !== r.admission.owner?.id && obj(q) && validBoot(next) && sameContainer(old,next) &&
    next.runtime === old.runtime && next.incarnation !== old.incarnation && q.via === 'private-exec-by-id' && q.prepared === 'control-only-no-lease' &&
    q.old === 'irrevocably-exited' && eq(q.probe,next) && eq(q.policyRecheck,next) && eq(q.stop,next) && q.result === 'settled-terminal';
}
const ticketFact = (ticket: unknown, previousTicket: unknown, b: Fact, plan: Plan, expected: Admission): Fact =>
  ({kind:'bootstrap-ticket',ticket,previousTicket,runtime:b.runtime,incarnation:b.incarnation,plan,expected});
function repairDead(r: RecordState, e: Fact): Partial<RecordState> | undefined {
  if (r.mode !== 'managed' || r.seal || (r.phase === 'retiring' && r.purpose !== 'publish' && r.purpose !== 'abort')) return;
  const l = r.launch, selected = l ?? r.active, k = l ? r.request : null, admitted = r.admission.owner;
  // On the admitted volume a coherent election snapshot suffices; unrelated business writes need not stop.
  const volume = admitted && e.volume === null ? 'present' : material(r,e.volume);
  const actual = obj(e.volume) && obj(e.volume.snapshot) ? e.volume.snapshot.ticket : null;
  if (!obj(e.death) || e.death.pass !== e.pass || (e.store !== null && (!obj(e.store) || e.store.pass !== e.pass))) return;
  if (!volume || !selected || (!l && !eq(r.active,admitted)) || (k && (selected.id !== k.target.id || !eq(selected.plan,k.target.plan)))) return;
  // A certified absence of the election namespace is NOT a successful empty SQLite query.
  if (e.store === null && !admitted) {
    if ((volume !== 'never' && volume !== 'uninitialized') || (volume === 'never' && selected.id !== null) || k) return;
  } else if (volume === 'never' || !settled(r,e.store) || !obj(e.store) || e.store.ticket !== actual) return;
  const noncommit = k ? settled(r,e.store,k) : true;
  // With a committed chain the dead boot must be its current tail, not merely the original request target.
  const old = l ? (k && !noncommit ? admitted : k?.target ?? null) : admitted;
  if ((k && !noncommit && (!sameContainer(k.target,admitted) || !currentRows(r).some(x => eq(x.request,k)))) ||
      !deathEvidence(r,e.death,selected.plan,selected.id,old,noncommit)) return;
  const awaitingCas = !k && l && r.history.some(h => h.kind === 'bootstrap-ticket' && h.ticket === l.ticket && eq(h.plan,l.plan) && h.previousTicket === actual);
  if (admitted ? volume !== 'present' : (!l?.ticket || volume === 'present' || (k && volume !== 'marked') ||
      (volume === 'marked' && actual !== l.ticket && !awaitingCas))) return;
  const failed = { kind:'dead-attempt', launch:l, request:k, death:e.death, store:e.store, volume:e.volume,
    disposition:k ? noncommit ? 'settled-no-commit' : 'committed' : 'not-issued', previousTicket:l?.ticket ?? null };
  const history: Fact[] = [...r.history,failed], fence = r.fence+1, slots = slotsOf(r).filter(s => !r.active || s.id !== r.active.id);
  if (e.mode === 'abort' && l && admitted && selected.id !== admitted.id && eq(l.predecessor,admitted) && eq(r.active,admitted) && serving(r,e.serving,admitted))
    return { phase:'retiring', purpose:'abort', fence, launch:null, request:null, slots, history };
  if (e.mode !== 'forward' || !eq(e.unavailable,{selected:r.admission,result:'no-serving-lease-at-current-pass'}) || !text(e.key) ||
      r.usedKeys.includes(e.key) || (admitted ? e.ticket !== null : !text(e.ticket) || e.ticket === l?.ticket || r.requests.some(x => x.ticket === e.ticket) ||
        r.history.some(h => h.ticket === e.ticket || h.previousTicket === e.ticket || h.nextTicket === e.ticket))) return;
  const plan = e.retryPlan as Plan;
  if (!validPlan(plan) || plan.key !== e.key || plan.credential === selected.plan.credential || plan.control === selected.plan.control ||
      !eq({...plan,key:selected.plan.key,credential:selected.plan.credential,credentialDigest:selected.plan.credentialDigest,control:selected.plan.control},selected.plan)) return;
  const bootstrap = e.bootstrap;
  if (!admitted && (!obj(bootstrap) || !text(bootstrap.runtime) || !text(bootstrap.incarnation))) return;
  history[history.length-1] = {...failed,nextTicket:e.ticket};
  if (!admitted && obj(bootstrap)) history.push(ticketFact(e.ticket,actual,bootstrap,plan,r.admission));
  return { phase:'candidate-reserved', purpose:null, fence, request:null, slots, usedKeys:[...r.usedKeys,e.key],
    launch:{ plan, id:null, predecessor:admitted, ticket:e.ticket as string | null }, history };
}

// Inputs are authenticated typed observations. Their subjects and their relationships are checked here.
function serving(r: RecordState, v: unknown, b: Boot | null): v is Fact {
  if (!b || !proofBound(r,v) || !text(v.pass) || !eq(r.admission.owner,b) || !eq(v.before,r.admission) || !eq(v.after,r.admission)) return false;
  const a = v.entries;
  return eq(v.boot,b) && eq(v.lease,{boot:b,generation:r.admission.generation,state:'live'}) &&
    eq(v.route,{host:'127.0.0.1',port:b.plan.port,protocol:'tcp',target:8080,identity:b,health:'ok'}) && obj(a) && a.source === 'full-public-list' &&
    Array.isArray(a.rows) && a.total === a.rows.length && a.rows.length > 0 && a.rows.every(row => obj(row) && text(row.id) && row.state === 'ready') &&
    new Set(a.rows.map(row => row.id)).size === a.total;
}
// In a replacement allocation the host retains the old checkpoint, not an admission on the empty V.
function launchVolumeView(r: RecordState, epoch = r.epoch): RecordState {
  return r.admission.owner && !eq(r.admission.owner.plan.epoch,epoch) ? {...r,epoch,admission:{generation:r.admission.generation,owner:null}} : {...r,epoch};
}
function fullRetired(r: RecordState, supplied: unknown) {
  const c = r.certificate;
  if (r.phase !== 'none' || !c || !eq(supplied,c) || c.kind !== 'full' || !eq(c.epoch,r.epoch) || !eq(c.admission,r.admission)) return false;
  const finish = r.history.at(-1), s = c.seal, d = c.deletion;
  if (!finish || finish.kind !== 'retirement-complete' || finish.purpose !== 'delete' || !eq(finish.epoch,r.epoch) ||
      !Array.isArray(finish.slots) || !eq(finish.requests,r.requests) || !obj(s) || !obj(s.preimage) || !obj(d) ||
      !integer(d.h) || !integer(d.fence) || !integer(s.preimage.h) || !integer(s.preimage.fence)) return false;
  const historical: RecordState = {...r,phase:'retiring',purpose:'full',h:s.preimage.h,fence:s.preimage.fence,slots:finish.slots,
    certificate:null,history:r.history.slice(0,-1),last:null};
  const seal = retireSeal(historical,{closure:s.closure,store:s.disposition,discharge:s.discharge,volume:s.preimage})?.seal;
  return eq(seal,s) && eq(finish.certificate,c) && eq(c,retirementCertificate({...historical,purpose:'delete',h:d.h,fence:d.fence,seal:s},
    {closure:finish.closure,deletion:d}));
}
function reserveLaunch(r: RecordState, e: Fact): Partial<RecordState> | undefined {
  const p = e.plan as Plan, profile = e.enrollment;
  if (!validPlan(p) || r.launch || r.slots.length || r.purpose || r.request || r.seal || r.usedKeys.includes(p.key) || !closed(r,e.closure) ||
      !eq(e.checkpoint,r.admission) || !eq(e.predecessor,r.active) || !obj(profile) || profile.profile !== 'exclusive-managed' ||
      profile.daemon !== r.epoch.daemon || profile.root !== r.epoch.root || !eq(profile.ordinaryUsers,[])) return;
  if (r.phase === 'active' ? !serving(r,e.serving,r.active) : r.active || e.serving !== null) return;
  if (r.active?.plan.port === p.port && profile.portRelease !== 'stop-only-retain-exact-id') return;
  const epoch = p.epoch, replaced = !eq(epoch,r.epoch), view = replaced ? launchVolumeView(r,epoch) : r, kind = retainedVolume(view,e);
  if (!kind || replaced && (!fullRetired(r,e.previous) || epoch.daemon !== r.epoch.daemon || epoch.root !== r.epoch.root ||
      epoch.deployment !== r.epoch.deployment || epoch.epoch !== r.epoch.epoch+1 || epoch.floor !== r.admission.generation ||
      epoch.volume === r.epoch.volume || epoch.nonce === r.epoch.nonce || kind !== 'never' || r.history.some(x =>
        obj(x.epoch) && (x.epoch.volume === epoch.volume || x.epoch.nonce === epoch.nonce)))) return;
  if (!replaced && r.certificate) return;
  const history = [...r.history], bootstrap = e.bootstrap;
  let ticket: string | null = null;
  if (kind === 'present' || kind === 'legacy-present') { if (bootstrap !== null) return; }
  else {
    if (view.admission.owner || epoch.floor !== view.admission.generation || !obj(bootstrap) || !text(bootstrap.ticket) ||
        !text(bootstrap.runtime) || !text(bootstrap.incarnation) || !obj(e.volume) || !obj(e.volume.snapshot) ||
        bootstrap.previousTicket !== e.volume.snapshot.ticket || bootstrap.previousTicket === bootstrap.ticket ||
        r.history.some(x => x.ticket === bootstrap.ticket || x.nextTicket === bootstrap.ticket) || r.requests.some(x => x.ticket === bootstrap.ticket)) return;
    ticket = bootstrap.ticket; history.push(ticketFact(ticket,bootstrap.previousTicket,bootstrap,p,view.admission));
  }
  if (replaced) history.push({kind:'retired-volume',epoch:r.epoch,certificate:r.certificate});
  history.push({kind:'reserved-volume',epoch,volume:e.volume});
  return {phase:'candidate-reserved',mode:'managed',fence:r.fence+1,epoch,launch:{plan:p,id:null,predecessor:r.active,ticket},
    usedKeys:[...r.usedKeys,p.key],history,certificate:null,...(replaced ? {admission:view.admission} : {})};
}
function bindLaunch(r: RecordState, e: Fact, retirement: boolean): Partial<RecordState> | 'unchanged' | undefined {
  const slot = retirement ? r.slots.find(s => s.plan.key === e.key) : r.launch;
  if (!slot || r.seal || slot.plan.key !== e.key || !Array.isArray(e.inventory) || e.inventory.length !== 1) return;
  const x: unknown = e.inventory[0], a = e.attribution, p = slot.plan;
  if (!obj(x) || !text(x.id) || x.daemon !== r.epoch.daemon || !eq(x.plan,p) || !obj(a) || a.id !== x.id || a.role !== x.role ||
      !text(a.serial) || !eq(a.spec,x.spec) || a.creator !== 'only-authorized' || a.before !== 'exclusive-negative') return;
  // A terminal result attributes *this* ID. Unlike a qualified cut it does not close any other outstanding create.
  const result = e.result;
  if (a.source === 'qualified-post-cut' ? !obj(e.closure) || e.closure.kind !== 'cold-cut' || !closed(r,e.closure) :
      a.source !== 'terminal-engine-result' || !proofBound(r,result) || result.pass !== e.pass || result.source !== 'authenticated-engine-completion' ||
      result.serial !== a.serial || result.id !== x.id || result.role !== x.role || !eq(result.plan,p) || !eq(result.spec,x.spec)) return;
  const role = x.role;
  if (role !== 'original' && (role !== 'blocker' || !retirement)) return;
  if (!eq(x.spec,role === 'original' ? p : {name:p.key,mounts:[],network:'none',credentials:[],restart:'no',command:'inert-holder'}) ||
      (x.state !== 'created-never-started' && !(retirement && role === 'original' && ['import','handoff'].includes(r.purpose ?? '') && x.state === 'inspected-existing'))) return;
  if (slot.id !== null) return slot.id === x.id && (!retirement || 'role' in slot && slot.role === role) ? 'unchanged' : undefined;
  if (slotsOf(r).some(s => s.id === x.id && s.plan.key !== p.key)) return;
  return retirement ? {slots:r.slots.map(s => s.plan.key === p.key ? {...s,role,id:x.id as string} : s)} : {phase:'candidate-bound',launch:{...r.launch!,id:x.id}};
}
function preparedImage(v: unknown, r: RecordState, admission: Admission) {
  if (!obj(v) || !eq(v.epoch,r.epoch) || !eq(v.admission,admission) || v.schema !== 'validated-anchored') return false;
  if (v.path === 'pinned-live-wal') return v.isolation === 'original-readonly-pinned' && eq(v.source,['main','wal','shm']) && v.image === null;
  return v.path === 'closed-managed-copy' && v.isolation === 'exclusive-stable-private-copy' &&
    (eq(v.source,['main']) || eq(v.source,['main','wal'])) && eq(v.image,v.source);
}
function freezeLaunch(r: RecordState, e: Fact, restart: boolean): Partial<RecordState> | undefined {
  const k = e.request as Request, q = e.prepared, engine = e.before, l = r.launch, old = r.admission.owner;
  if (!validRequest(k) || r.requests.some(x => x.operation === k.operation) || r.receipts.some(x => x.request.operation === k.operation)) return;
  const b = k.target, view = launchVolumeView(r), admission = view.admission, ticket = restart ? null : l?.ticket;
  if (k.ticket !== ticket || !eq(k.expected,admission) || !eq(b.plan.epoch,r.epoch) || !proofBound(r,q) || q.pass !== e.pass ||
      !eq(q.boot,b) || q.execId !== b.id || q.credential !== b.plan.credential || q.channel !== 'private-exec-loopback' ||
      q.posture !== 'control-only-no-lease' || q.servingListener !== 'closed' || !preparedImage(q.snapshot,r,admission) ||
      !proofBound(r,engine) || engine.pass !== e.pass || !eq(engine,e.after) || !eq(engine.boot,b) || engine.state !== 'running' ||
      !eq(engine.mount,r.epoch) || !eq(engine.publishedControl,[]) || !eq(engine.mapping,{host:'127.0.0.1',protocol:'tcp',port:b.plan.port,target:8080})) return;
  const prior = !restart && l?.predecessor?.plan.port === b.plan.port ? l.predecessor : null;
  if (!eq(e.retained,prior ? {boot:prior,state:'stopped-restart-excluded-retained'} : null)) return;
  const volume = retainedVolume(view,e);
  if (ticket ? volume !== 'marked' : volume !== 'present' && volume !== 'legacy-present') return;
  const pending = {phase:'activating' as const,request:k,requests:[...r.requests,k]};
  if (!restart) {
    if (!l || l.id !== b.id || !eq(l.plan,b.plan) || r.request || (ticket && (!obj(e.volume) || !obj(e.volume.snapshot) || e.volume.snapshot.ticket !== ticket ||
        !r.history.some(x => x.kind === 'bootstrap-ticket' && x.ticket === ticket && eq(x.plan,b.plan) && eq(x.expected,admission) && x.runtime === b.runtime && x.incarnation === b.incarnation)))) return;
    return pending;
  }
  const selected = r.phase === 'activating' ? r.request?.target : r.active, d = e.excluded;
  if (!old || !sameContainer(selected,old) || !sameContainer(b,old) || old.runtime !== b.runtime || old.incarnation === b.incarnation ||
      (r.phase === 'activating' && !r.receipts.some(x => eq(x.request,r.request))) || (r.phase === 'retiring' && r.purpose !== 'publish' && r.purpose !== 'abort') ||
      !proofBound(r,d) || d.pass !== e.pass || !eq(d.boot,old) || d.process !== 'irrevocably-dead' ||
      d.receiver !== 'old-writers-and-retries-excluded' || !closed(r,d.closure)) return;
  return {...pending,purpose:null,fence:r.fence+1,launch:{id:b.id,plan:b.plan,predecessor:null,ticket:null},
    slots:slotsOf(r).filter(s => s.id !== b.id),history:[...r.history,{kind:'selected-restart',old,excluded:d,request:r.request,launch:l}]};
}
function launchProject(rule: Rule, r: RecordState, e: Fact): Partial<RecordState> | 'unchanged' | undefined {
  if (!proofBound(r,e) || !text(e.pass) || (rule !== 'R' && r.mode !== 'managed') || r.seal) return;
  if (rule === 'R') return reserveLaunch(r,e);
  if (rule === 'B' || rule === 'BT') return bindLaunch(r,e,rule === 'BT');
  if (rule === 'Q' || rule === 'J') return freezeLaunch(r,e,rule === 'J');
  const k = r.request, b = r.admission.owner, c = r.receipts.at(-1);
  if (!k || !b || !c || !eq(e.receipt,c) || !sameContainer(b,k.target) || !r.receipts.some(x=>eq(x.request,k)) ||
      !eq(c.request.target,b) || c.generation !== r.admission.generation || !serving(r,e.serving,b)) return;
  return {phase:'retiring',purpose:'publish',fence:r.fence+1,active:b,launch:null,slots:slotsOf(r).filter(s => s.id !== b.id)};
}

// Retirement observations narrow an existing durable set; an event cannot supply replacement targets.
function retirementInventory(r: RecordState, v: unknown): Slot[] | undefined {
  if (!proofBound(r,v) || v.source !== 'complete-post-closure-inventory' || !eq(v.unknown,[]) || !Array.isArray(v.holders)) return;
  const rows: Slot[] = [];
  for (const holder of v.holders) {
    if (!obj(holder) || holder.attribution !== 'exclusive-allocation-inspection' || holder.daemon !== r.epoch.daemon || !eq(holder.mount,r.epoch)) return;
    const s = holder.slot as Slot;
    if (!validSlot(s) || !eq(s.plan.epoch,r.epoch) || !text(s.id) || s.role !== 'original' ||
        rows.some(prior => prior.id === s.id || prior.plan.key === s.plan.key)) return;
    rows.push(s);
  }
  return rows;
}
function retirementDischarged(r: RecordState, e: Fact) {
  const d=e.discharge;
  return closed(r,e.closure) && proofBound(r,d) && d.source === 'settled-post-cut-inspection' && eq(d.users,[]) && d.creators === 'excluded-no-recreate' &&
    eq(d.outcomes,r.slots.map(slot => ({slot, state:slot.id ? 'removed-exact-id' : 'allocation-excluded', restart:'excluded'})));
}
function retirementObserved(r: RecordState, v: unknown, slots: readonly Slot[], writers: string): Admission | undefined {
  if (!keys(v,['h','fence','scope','epoch','read','writers','admission']) || !proofBound(r,v) || v.read !== 'coherent-exact-volume' || v.writers !== writers || !obj(v.admission)) return;
  const a=v.admission as unknown as Admission;
  if (validAdmission(a) && (a.owner ? slots.some(s => s.role === 'original' && s.id === a.owner!.id && eq(s.plan,a.owner!.plan)) : a.generation === 0)) return a;
}
function legacySource(r: RecordState, x: unknown, slots: readonly Slot[]): x is Fact {
  if (!obj(x) || x.schema !== 1 || !text(x.digest) || !/^[0-9a-f]{64}$/.test(x.digest) || !eq(x.epoch,r.epoch) ||
      !integer(x.recordRevision) || !integer(x.checkpointGeneration) || !serialVector(x.ids) || !x.ids.every(id => slots.some(s=>s.id===id)) ||
      !Object.keys(x).every(k=>['schema','digest','epoch','recordRevision','checkpointGeneration','ids','pendingBootstrap'].includes(k))) return false;
  const p=x.pendingBootstrap;
  return p === undefined || (obj(p) && integer(p.revision) && integer(p.expectedAdmissionGeneration) && integer(p.controlPort) && p.controlPort>0 && p.controlPort<=65535 &&
    Object.keys(p).every(k=>['revision','expectedAdmissionGeneration','controlPort','candidateContainerId'].includes(k)) &&
    (p.candidateContainerId===undefined || (text(p.candidateContainerId) && slots.some(s=>s.id===p.candidateContainerId && s.plan.revision===p.revision))));
}
function retireImport(r: RecordState, e: Fact): Partial<RecordState> | undefined {
  const slots=retirementInventory(r,e.inventory)?.sort(byKey), source=e.source, gate=e.gate;
  if (Object.keys(e).some(k=>!['source','gate','closure','inventory','observation'].includes(k)) || r.legacy || r.history.length || r.usedKeys.length || r.requests.length || r.receipts.length || slotsOf(r).length || r.seal || r.certificate ||
      !slots || !legacySource(r,source,slots) || !proofBound(r,gate) || gate.sourceDigest!==source.digest || gate.boundary!=='external-persistent-predecode' ||
      gate.access!=='old-entrypoints-and-writers-revoked' || !obj(e.closure) || e.closure.kind!=='cold-cut' || !closed(r,e.closure)) return;
  const admission=retirementObserved(r,e.observation,slots,'gated-legacy-issuers'), p=source.pendingBootstrap;
  if (!admission || admission.generation < Math.max(source.checkpointGeneration as number,obj(p) ? p.expectedAdmissionGeneration as number : 0)) return;
  return {phase:'retiring',purpose:'import',mode:'managed',slots,usedKeys:slots.map(s=>s.plan.key),legacy:source,admission,fence:r.fence+1,
    history:[...r.history,{kind:'legacy-import',gate,source,inventory:e.inventory,closure:e.closure,observation:e.observation}]};
}
// The supervisor supplies an authenticated closed journal prefix. Serial rows are facts, never reusable commands.
function retirementManifest(r: RecordState, journal: unknown, slots: readonly Slot[]) {
  const last=r.history.filter(f=>f.kind==='capture' && eq(f.epoch,r.epoch)).at(-1);
  if (!obj(journal) || journal.source!=='exclusive-append-only-through-close' || journal.after!==(last?.cursor??0) || !integer(journal.after) ||
      !integer(journal.through) || !Array.isArray(journal.rows) || journal.rows.length!==journal.through-journal.after) return;
  const issued=new Set<string>(r.history.filter(f=>f.kind==='closed-ingress' && eq(f.epoch,r.epoch)).flatMap(f=>f.issued as string[]));
  for(const [i,row] of journal.rows.entries()) {
    if (!obj(row) || row.ordinal!==journal.after+i+1 || !text(row.serial) || issued.has(row.serial) || ownField(row,"scope")!==r.scope || !eq(row.epoch,r.epoch) ||
        !integer(row.h) || row.h>r.h || !integer(row.fence) || row.fence>r.fence) return;
    if (row.verb==='elect' ? !r.requests.some(k=>eq(k,row.target)) : row.verb==='materialize' ? !eq(row.target,r.epoch) :
        !['create','start','stop','exclude-restart','remove'].includes(String(row.verb)) || !slots.some(s=>eq(row.target,s))) return;
    issued.add(row.serial);
  }
  return {kind:'closed-ingress',h:r.h+1,fence:r.fence+1,epoch:r.epoch,scope:r.scope,issued:[...issued],through:journal.through};
}
function retireInstall(r: RecordState, e: Fact, purpose:'keep'|'full'|'handoff', inventory: Slot[] = []): Partial<RecordState> | 'unchanged' | undefined {
  const slots=slotsOf(r), c=e.capture;
  if (e.action!=='capture' || !proofBound(r,c) || c.ingress!=='superseded-under-issuer-lock' || !eq(c.slots,slots) || !eq(c.requests,r.requests) ||
      (r.request && !r.requests.some(k=>eq(k,r.request))) || !eq(c.manifests,r.history.filter(x=>x.kind==='closed-ingress'))) return;
  if (r.purpose==='import' || r.purpose==='delete' || (r.purpose==='full' && purpose!=='full')) return;
  const manifest=retirementManifest(r,c.journal,[...slots,...inventory]);
  if (!manifest) return;
  if (r.purpose===purpose) return 'unchanged';
  for(const slot of inventory) {
    const prior=slots.find(s=>s.plan.key===slot.plan.key || s.id===slot.id);
    if (prior && !eq(prior,slot)) return;
    if (!prior) slots.push(slot);
  }
  slots.sort(byKey);
  return {phase:'retiring',purpose,fence:r.fence+1,active:null,launch:null,slots,usedKeys:[...new Set([...r.usedKeys,...slots.map(s=>s.plan.key)])],
    history:[...r.history,manifest,{kind:'capture',purpose,epoch:r.epoch,capture:c,cursor:manifest.through,launch:r.launch,request:r.request,inventory:e.inventory??null}]};
}
// An untouched allocation has no SQLite store to read. Imported stores have no managed ledger.
function retainedVolume(r: RecordState, e: Fact) {
  const v=e.volume;
  if (r.legacy && r.admission.owner && !currentRows(r).length) {
    const final=r.history.find(f=>f.kind==='retirement-complete' && f.purpose==='import' && eq(f.epoch,r.epoch));
    return final && proofBound(r,v) && closed(r,v.closure) && v.kind==='legacy-present' && v.inspect==='positive-original-incarnation' &&
      exclusiveLocal(v) && eq(v.origin,{allocation:r.epoch,source:'post-cut-legacy-mount-inspection',digest:r.legacy.digest,slots:final.slots}) &&
      eq(v.snapshot,{source:'legacy-unledgered-read',digest:r.legacy.digest,admission:r.admission}) &&
      (!r.requests.some(k=>eq(k.target.plan.epoch,r.epoch)) || settled(r,e.store)) ? 'legacy-present' : undefined;
  }
  const kind=material(r,v);
  if (kind==='marked' && (!obj(v) || !obj(v.snapshot) || !obj(e.store) || v.snapshot.ticket!==e.store.ticket)) return;
  return kind==='never' || kind==='uninitialized' || (kind && settled(r,e.store)) ? kind : undefined;
}
function retireSeal(r: RecordState, e: Fact): Partial<RecordState> | undefined {
  if (r.purpose!=='full' || r.seal || !retirementDischarged(r,e) || !obj(e.closure) || !obj(e.discharge) || !obj(e.volume)) return;
  const kind=retainedVolume(r,e);
  if (!kind || kind==='never') return;
  const seal:A.DeleteOnlyGrant={operation:`delete/${r.epoch.nonce}/${r.fence+1}`,epoch:r.epoch,fence:r.fence+1,admission:r.admission,
    preimage:e.volume,disposition:e.store && settled(r,e.store) ? e.store as Fact : {kind,requests:[],admission:r.admission},requests:r.requests,closure:e.closure,discharge:e.discharge};
  return {purpose:'delete',fence:seal.fence,seal};
}
function retirementCertificate(r: RecordState, e: Fact): A.RetirementCertificate | undefined {
  const d=e.deletion, seal=r.seal;
  if (!seal || !text(seal.operation) || seal.fence!==r.fence || !eq(seal.epoch,r.epoch) || !eq(seal.admission,r.admission) || !eq(seal.requests,r.requests) ||
      !closed(r,e.closure) || !proofBound(r,d) || d.operation!==seal.operation || d.driver!=='local' || ownField(d,"namespace")!=='burned-no-recreate' ||
      d.result!=='authoritative-not-found' || !eq(d.users,[]) || !obj(d.submission)) return;
  // Recheck the stored off-volume preimage and disposition, never query the now-erased store.
  const pre={...r,purpose:'full' as const,h:r.h-1,fence:r.fence-1,seal:null,last:null};
  if (!eq(retireSeal(pre,{closure:seal.closure,discharge:seal.discharge,volume:seal.preimage,store:seal.disposition})?.seal,seal)) return;
  const sub=d.submission, c=e.closure as Fact;
  if (sub.operation!==seal.operation || sub.fence!==r.fence || !eq(sub.epoch,r.epoch) || !text(sub.serial) || sub.source!=='closed-durable-delete-journal' ||
      (c.kind!=='cold-cut' && !(c.terminal as string[]).includes(sub.serial))) return;
  return {kind:'full',epoch:r.epoch,admission:r.admission,operation:seal.operation,seal,deletion:d};
}
function retireProject(rule: Rule,r: RecordState,e: Fact): Partial<RecordState> | 'unchanged' | undefined {
  if (rule==='L' && r.phase==='none') return retireImport(r,e);
  const idle=!r.active && !r.launch && !r.request && !r.slots.length && !r.purpose && !r.seal;
  if (rule==='OD') return r.purpose==='handoff' && eq(e,{epoch:r.epoch,purpose:'handoff'}) ? 'unchanged' : undefined;
  if (rule==='T' && e.action==='seal') return retireSeal(r,e);
  if (rule==='T') return e.purpose==='keep' || e.purpose==='full' ? retireInstall(r,e,e.purpose) : undefined;
  if (rule==='O') return e.purpose==='handoff' && r.active && eq(r.active,r.admission.owner) && eq(e.restart,{boot:r.active,state:'restart-excluded'}) &&
    closed(r,e.closure) && material(r,e.volume)==='present' && settled(r,e.store) ? retireInstall(r,e,'handoff') : undefined;
  if (rule==='O0' || rule==='T0') {
    const inv=retirementInventory(r,e.inventory);
    if (!idle || !inv || !closed(r,e.closure)) return;
    if (r.certificate && eq(r.certificate.epoch,r.epoch)) return rule==='T0' && e.purpose==='full' && !inv.length && eq(e.certificate,r.certificate) ? 'unchanged' : undefined;
    if (!retainedVolume(r,e)) return;
    if (rule==='O0') return e.purpose==='handoff' && eq(e.epoch,r.epoch) && !inv.length ? (r.mode==='ordinary' ? 'unchanged' : {mode:'ordinary',fence:r.fence+1}) : undefined;
    if (e.purpose!=='keep' && e.purpose!=='full') return;
    const plan=retireInstall(r,e,e.purpose,inv);
    return plan && e.purpose==='keep' && !inv.length ? 'unchanged' : plan;
  }
  let certificate: Fact|null=null;
  if (r.purpose==='import') {
    if (!r.legacy || e.digest!==r.legacy.digest || !closed(r,e.closure) || ((rule==='F' || e.discharge!==undefined) && !retirementDischarged(r,e)) ||
        Object.keys(e).some(k=>!['closure','discharge','observation','digest'].includes(k))) return;
    const a=retirementObserved(r,e.observation,r.slots,'all-legacy-writers-quiesced');
    if (!a || a.generation < r.admission.generation || (a.generation===r.admission.generation && !eq(r.admission,a))) return;
    if (rule==='L') return eq(a,r.admission) ? 'unchanged' : {admission:a,history:[...r.history,{kind:'legacy-floor',observation:e.observation}]};
    if (rule!=='F' || !eq(a,r.admission)) return;
  } else if (rule!=='F') return;
  else if (r.purpose==='delete') {
    certificate=retirementCertificate(r,e)??null;
    if (!certificate) return;
  } else {
    if (!retirementDischarged(r,e)) return;
    if (r.purpose==='publish' || r.purpose==='abort') {
      if (!r.active || !settled(r,e.store) || !serving(r,e.serving,r.active) || r.slots.some(s=>s.id===r.active!.id || s.plan.key===r.active!.plan.key)) return;
    } else {
      const v=retainedVolume(r,e);
      if (!v || !['keep','full','handoff'].includes(r.purpose??'') || (r.purpose==='full' && v!=='never')) return;
    }
  }
  const selected=r.purpose==='publish' || r.purpose==='abort' ? r.active : null;
  return {phase:selected?'active':'none',active:selected,mode:r.purpose==='handoff'?'ordinary':r.mode,slots:[],request:null,launch:null,seal:null,certificate,purpose:null,
    history:[...r.history,{kind:'retirement-complete',purpose:r.purpose,epoch:r.epoch,slots:r.slots,requests:r.requests,
      closure:e.closure,discharge:r.purpose==='delete'?null:e.discharge,volume:['keep','full','handoff'].includes(r.purpose??'')?e.volume:null,
      disposition:r.purpose==='import'?{kind:'legacy-observed',admission:r.admission}:e.store && settled(r,e.store)?e.store:null,certificate}]};
}
