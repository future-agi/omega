// R01 deterministic reducer witnesses. No Docker, filesystem, timing or SQLite behavior is simulated here.
import { describe, expect, it } from "vitest";
import { events, phases, table } from "./deployment-authority.js";
import type * as A from "./deployment-authority.js";
import { step, residual } from "./deployment-step.js";

function plan(r: A.RecordState, key = "new"): A.Plan {
  return { key, epoch: r.epoch, image: `image-${key}`, imageDigest:"a".repeat(64), network:"backend", restartPolicy:"no", credentialDigest:"b".repeat(64), port: 4317, credential: `credential-ref-${key}`, revision: key === "p" ? 1 : 2, control: `control-${key}` };
}
function boot(p: A.Plan, id = "q", incarnation = "i1"): A.Boot {
  return { plan: p, id, runtime: `runtime-${id}`, incarnation };
}
function base(phase: A.Phase = "active"): A.RecordState {
  const epoch: A.Epoch = { deployment: "demo", daemon: "engine1", root: "data1", volume: "v1", nonce: "nonce1", epoch: 1, floor: 0 };
  const r: A.RecordState = { phase, scope: "demo", h: 4, fence: 3, mode: "managed", epoch, active: null, admission: { generation: 7, owner: null },
    launch: null, purpose: null, request: null, requests: [], receipts: [], slots: [], history: [], usedKeys: ["p"], legacy: null, seal: null, certificate: null, last: null };
  const p = boot(plan(r,"p"),"p"), q = boot(plan(r,"q"));
  r.admission = { generation: 7, owner: p };
  const previous: A.Request = { expected: { generation: 6, owner: null }, target: p, operation: "old-p", ticket: null };
  r.receipts = [{ request: previous, phase: "active", generation: 7 }];
  if (phase === "none") return r;
  r.active = p;
  if (phase === "active") return r;
  r.usedKeys = ["p","q"];
  r.launch = { plan: q.plan, predecessor: p, id: phase === "candidate-reserved" ? null : q.id, ticket: null };
  if (phase === "candidate-reserved" || phase === "candidate-bound") return r;
  r.request = { operation: "elect-q", expected: r.admission, target: q, ticket: null }; r.requests = [r.request];
  if (phase === "activating") return r;
  r.admission = { generation: 8, owner: q }; r.receipts = [...r.receipts, { request: r.request, phase: "active", generation: 8 }];
  r.active = q; r.launch = null; r.purpose = "publish"; r.slots = [{ plan: p.plan, id: p.id, role: "original" }];
  return r;
}
function env(r: A.RecordState, kind: A.Kind, evidence: A.Fact = {}): A.Envelope { return { h: r.h, fence: r.fence, scope: r.scope, pass: `pass-${r.h}`, kind, evidence }; }
const apply = (r: A.RecordState, kind: A.Kind, evidence: A.Fact = {}) => step(r,env(r,kind,evidence));
function reject(r: A.RecordState, kind: A.Kind, evidence: A.Fact) {
  const bytes = JSON.stringify(r); const out = apply(r,kind,evidence);
  expect(out.status).toBe("REJECT"); expect(JSON.stringify(out.record)).toBe(bytes); expect(out.intents).toEqual([]);
}
function pass(r: A.RecordState, kind: A.Kind, evidence: A.Fact): A.RecordState {
  const bytes = JSON.stringify(r); const out = apply(r,kind,evidence);
  expect(out.status, `${r.phase}/${kind}`).toBe("ACCEPT"); expect(JSON.stringify(r)).toBe(bytes);
  expect(out.record.h).toBe(r.h+1); expect(out.record.admission.generation).toBeGreaterThanOrEqual(r.admission.generation);
  expect(out.intents.map(i=>i.kind)).toEqual(out.record.phase === 'none' ? ['persist'] : ['persist','after-durability']);
  for (const i of out.intents) expect(i).toMatchObject({ h: out.record.h, fence: out.record.fence });
  return out.record;
}

// Independent transcription of the accepted r5 coordinates. A non-X cell is not unconditional permission.
const oracle = [
  "R X X X X U X X T0 O0 L",
  "R X J C X U D X T O X",
  "X B X C X U D X T X X",
  "X X Q C X U D X T X X",
  "X X J C P U D X T X X",
  "X BT J C X U D F T OD L",
];
const matrix = phases.flatMap((phase,i) => events.map((kind,j) => ({ phase, kind, j, rule: oracle[i]!.split(" ")[j]! })));
it.each(matrix)("r5 cell $phase × $kind = $rule", ({ phase, kind, j, rule }) => {
  const r = base(phase), bytes = JSON.stringify(r), out = apply(r,kind,{ unknown: "no authenticated evidence" });
  expect(table[phase][j]).toBe(rule);
  expect(out.status).toBe(rule === "U" ? "UNCHANGED" : "REJECT");
  expect(JSON.stringify(out.record)).toBe(bytes); expect(out.intents).toEqual([]);
});
it("guards the entire envelope before unknown, duplicate and table dispatch", () => {
  for (const phase of phases) {
    const r = base(phase), event = env(r,"receipt-unknown");
    for (const changed of [{ h:r.h-1 },{ h:r.h+1 },{ fence:r.fence-1 },{ fence:r.fence+1 },{ scope:"elsewhere" },{ extra:"seventh-key" }]) {
      expect(step(r,{ ...event,...changed })).toEqual({ status:"REJECT", record:r, intents:[] });
    }
    expect(step(r,event)).toEqual({ status:"UNCHANGED", record:r, intents:[] });
  }
});
it("rejects inherited, accessor and cyclic evidence without invoking getters or changing record bytes", () => {
  const r = base(), plain = env(r,"receipt-unknown"), cycle: Record<string,unknown> = {}; cycle.self = cycle;
  let reads = 0;
  for (const e of [Object.create(plain), { ...plain, evidence:Object.create({ foreign:true }) }, { ...plain, evidence:cycle },
    { ...plain, evidence:Object.defineProperty({},"x",{ enumerable:true, get(){ reads++; return "forged"; } }) }]) {
    expect(step(r,e)).toEqual({ status:"REJECT", record:r, intents:[] });
  }
  expect(reads).toBe(0);
});

// Deterministic facts from a simulated exclusive supervisor, not system qualification.
function proofSubject(r: A.RecordState) {
  return { h: r.h, fence: r.fence, scope: r.scope, epoch: r.epoch };
}
function cf(r: A.RecordState) {
  const binding = proofSubject(r);
  const issued = r.history.filter(f => f.kind === 'closed-ingress' && f.scope === r.scope && Array.isArray(f.issued)).flatMap(f => f.issued as string[]);
  return { ...binding, kind: 'cold-cut', issued: [...new Set(issued)], terminal: [] as string[],
    allocation: r.epoch, inventory: { ...binding, source: 'post-reconciliation', ambiguities: [],
      captured: { launch: r.launch, slots: r.slots, requests: r.requests, active: r.active, deleteOperation: r.seal?.operation ?? null } },
    cut: { profile: 'enrolled-exclusive-local-no-replay', gate: 'all-prior-ingress-permanently-revoked',
      oldBoot: 'boot-1', newBoot: 'boot-2', host: r.epoch.daemon, root: r.epoch.root,
      kernel: 'cold-boot', recovered: 'same-storage-no-restore', workers: 'startup-complete' } };
}
type ProofVolume = 'present' | 'uninitialized' | 'marked' | 'never';
function vf(r: A.RecordState, kind: ProofVolume = 'present') {
  const absent = kind === 'never';
  return { ...proofSubject(r), kind, closure: cf(r), driver: 'local', namespace: 'exclusive-no-recreate',
    inspect: absent ? 'authoritative-not-found' : 'positive-original-incarnation',
    origin: { allocation: r.epoch, before: 'exclusive-negative', result: absent ? 'never-created-or-mounted' : 'original-create' },
    snapshot: { source: absent ? 'allocation-history' : 'coherent-original-volume', schema: 'supported',
      marker: kind === 'marked' || kind === 'present' ? r.epoch : null,
      ticket: kind === 'marked' ? r.launch?.ticket ?? null : null, admission: kind === 'present' ? r.admission : null,
      ledger: kind === 'present' ? r.receipts.filter(x => x.request.target.plan.epoch.nonce === r.epoch.nonce) : [],
      history: 'unbroken', writers: 'excluded' } };
}
function proofBarrier(r: A.RecordState) {
  return { ...proofSubject(r), kind: 'renewed-under-exclusive-egress', pass: 'egress-pass-12', synced: ['current-file', 'leaf', 'all-ancestors'],
    ingress: { namespace: r.scope, cursor: 11, source: 'durable-append-only', pending: [] }, closure: cf(r) };
}
function proofResidual(r: A.RecordState, fact: A.Fact, barrier: A.Fact) {
  const { posture, ...command } = fact;
  const observed = { ...proofSubject(r), pass: 'egress-pass-12', serial: fact.serial, posture };
  return residual(r, command, { ...barrier, observed });
}
function proofStart(r: A.RecordState) {
  const target = r.launch!;
  const predecessor = target.predecessor?.plan.port === target.plan.port ? target.predecessor : null;
  return { ...proofSubject(r), verb: 'start', key: target.plan.key, target, scopeSerial: 12, serial: 12,
    posture: { id: target.id, plan: target.plan, state: 'inert-never-started', mapping: 'loopback-tcp-free',
      port: target.plan.port, predecessor, retainedPolicy: predecessor ? 'stopped-restart-excluded' : null } };
}
describe('fresh residual admission (pure; never emits or writes a serial)', () => {
  it('allows only the bound immutable target under a renewed durable barrier', () => {
    const reserved = base('candidate-reserved'), r = pass(reserved, 'bound', launchEvidence(reserved, 'B'));
    const q = proofStart(r), gate = proofBarrier(r);
    expect(proofResidual(r, q, gate)).toEqual([{ kind: 'admit-once', verb: 'start', key: q.key, target: r.launch,
      h: r.h, fence: r.fence, scope: r.scope, epoch: r.epoch, scopeSerial: 12, serial: 12 }]);
    for (const bad of [{ ...q, h: r.h - 1 }, { ...q, key: 'other' }, { ...q, serial: 11 }, { ...q, scopeSerial: 11 },
      { ...q, target: { ...q.target, id: 'alias' } }, { ...q, posture: { ...q.posture, state: 'running' } },
      { ...q, posture: { ...q.posture, mapping: 'unknown' } }, { ...q, verb: 'create' }])
      expect(proofResidual(r, bad, gate)).toEqual([]);
    for (const bad of [{ ...gate, pass: 'stale' }, { ...gate, synced: ['current-file', 'leaf'] }, { ...gate, ingress: { ...gate.ingress, pending: ['n6'] } },
      { ...gate, closure: { ...gate.closure, cut: { ...gate.closure.cut, oldBoot: gate.closure.cut.newBoot } } },
      { ...gate, closure: { ...gate.closure, cut: { ...gate.closure.cut, root: 'foreign' } } }])
      expect(proofResidual(r, q, bad)).toEqual([]);
    expect(proofResidual({ ...r, phase: 'retiring', purpose: 'keep' }, q, gate)).toEqual([]);
  });
  it('unbound create is inert only, after positive prior negative preimage and exact retained mount', () => {
    const r = base('candidate-reserved'), target = r.launch!, gate = proofBarrier(r);
    const cmd = { ...proofSubject(r), verb: 'create', key: target.plan.key, target, serial: 12, scopeSerial: 12,
      posture: { name: target.plan.key, before: 'exclusive-negative', now: 'absent-no-original',
        profile: 'inert-no-autostart', volume: vf(r) } };
    expect(proofResidual(r, cmd, gate)).toHaveLength(1);
    for (const field of [{ before: 'name-not-found' }, { now: 'original-present' }, { profile: 'run' }, { volume: null }])
      expect(proofResidual(r, { ...cmd, posture: { ...cmd.posture, ...field } }, gate)).toEqual([]);
  });
  it('terminal evidence cannot certify its own empty/incomplete serial set', () => {
    const r = base('candidate-bound'), q = proofStart(r), gate = proofBarrier(r);
    const manifest = { kind: 'closed-ingress', ...proofSubject(r), issued: ['S1/n1','S1/n2'] };
    const anchored = { ...r, history: [...r.history, manifest] };
    const closure = { ...proofSubject(r), kind: 'terminal-transcript', issued: manifest.issued, terminal: manifest.issued,
      outcomes: ['engine-completed', 'engine-definitive-rejection'] };
    expect(proofResidual(anchored, q, { ...gate, closure })).toHaveLength(1);
    for (const bad of [{ ...closure, issued: [], terminal: [], outcomes: [] }, { ...closure, terminal: ['S1/n2','S1/n2'] },
      { ...closure, outcomes: ['engine-completed','cli-exit'] }]) expect(proofResidual(anchored, q, { ...gate, closure: bad })).toEqual([]);
    expect(proofResidual(r, q, { ...gate, closure })).toEqual([]);
  });
  it('activation may submit only the persisted request after fresh noncommit, not a rewritten request or replacement', () => {
    const s = base('candidate-bound'), r = pass(s, 'ready', launchPrepared(s)), k = r.request!;
    const cmd = { ...proofSubject(r), verb: 'activate', key: k.operation, target: k, serial: 12, scopeSerial: 12,
      posture: { probe: k.target, credential: k.target.plan.credential, via: 'private-exec-by-id', state: 'control-only-no-lease', store: sf(r), volume: vf(r) } };
    expect(proofResidual(r, cmd, proofBarrier(r))).toHaveLength(1);
    for (const bad of [{ ...cmd, target: { ...k, expected: { generation: 8, owner: k.target } } },
      { ...cmd, posture: { ...cmd.posture, probe: { ...k.target, incarnation: 'i2' } } },
      { ...cmd, posture: { ...cmd.posture, store: {} } }]) expect(proofResidual(r, bad, proofBarrier(r))).toEqual([]);
    const c = pass(r, 'receipt', electEvidence(r, 'C')); expect(proofResidual(c, { ...cmd, ...proofSubject(c) }, proofBarrier(c))).toEqual([]);
  });
  it('replacement quiescence binds the exact unadmitted control-only boot; commit or unknown denies', () => {
    const r = base('activating'), k = r.request!, target = { ...k.target, incarnation: 'i2' };
    const posture = { probe: target, credential: target.plan.credential, via: 'private-exec-by-id', state: 'control-only-no-lease', old: k.target,
      oldProcess: 'irrevocably-exited', excluded: 'all-starts-controls-and-election-writers',
      policy: 'settled-restart-no', reinspection: target, store: sf(r), volume: vf(r) };
    const cmd = { ...proofSubject(r), verb: 'stop-replacement', key: r.launch!.plan.key, target,
      scopeSerial: 12, serial: 12, posture };
    expect(proofResidual(r, cmd, proofBarrier(r))).toHaveLength(1);
    for (const field of [{ reinspection: { ...target, incarnation: 'i3' } }, { oldProcess: 'uncertain' },
      { policy: 'restart-possible' }, { store: { ...posture.store, absent: [] } }])
      expect(proofResidual(r, { ...cmd, posture: { ...posture, ...field } }, proofBarrier(r))).toEqual([]);
    expect(proofResidual(r, { ...cmd, target: r.active }, proofBarrier(r))).toEqual([]);
    const policy = { ...cmd, verb: 'exclude-replacement-restart', posture: { ...posture, policy: 'restart-policy-enabled' } };
    expect(proofResidual(r, policy, proofBarrier(r))).toHaveLength(1);
    expect(proofResidual(r, { ...policy, verb: 'stop-replacement' }, proofBarrier(r))).toEqual([]);
  });
  it('BOUND-FLOOR-RESTART: pre-Q stop needs attested original boot and positive election nonissuance', () => {
    const s = base('candidate-bound'), l = { ...s.launch!, ticket: 'floor-ticket', predecessor: null };
    const r = { ...s, launch: l, receipts: [], active: null, admission: { generation: 0, owner: null } };
    const old = boot(l.plan, l.id!), target = { ...old, incarnation: 'i2' };
    const posture = { probe: target, credential: l.plan.credential, via: 'private-exec-by-id', state: 'control-only-no-lease', old,
      original: { source: 'supervised-original-start', launch: l, boot: old, electionSubmissions: [] },
      oldProcess: 'irrevocably-exited', excluded: 'all-starts-controls-and-election-writers',
      reinspection: target, policy: 'settled-restart-no', store: sf(r), volume: vf(r, 'marked') };
    const cmd = { ...proofSubject(r), verb: 'stop-replacement', key: l.plan.key, target, scopeSerial: 12, serial: 12, posture };
    expect(proofResidual(r, cmd, proofBarrier(r))).toHaveLength(1);
    for (const original of [null, { ...posture.original, boot: target }, { ...posture.original, electionSubmissions: ['queued'] }])
      expect(proofResidual(r, { ...cmd, posture: { ...posture, original } }, proofBarrier(r))).toEqual([]);
  });
  it('uses current sealed authority for a retry; recovered absence is confirmation only', () => {
    const seed = base(), full = pass(seed, 'teardown', retireCapture(seed, 'full'));
    const r = pass(full, 'teardown', { action: 'seal', ...retireCompletion(full) });
    const gate = proofBarrier(r), posture = { volume: vf(r), mounts: [], issuers: 'excluded-no-recreate' };
    const rm = { ...proofSubject(r), verb: 'delete-volume', key: r.seal!.operation, target: r.epoch, serial: 12, scopeSerial: 12, posture };
    expect(proofResidual(r, rm, gate)).toHaveLength(1);
    for (const bad of [{ ...rm, posture: { ...posture, mounts: ['mounted'] } },
      { ...rm, posture: { ...posture, volume: { ...posture.volume, inspect: 'authoritative-not-found' } } },
      { ...rm, posture: { ...posture, volume: { ...posture.volume, origin: { ...posture.volume.origin, allocation: { ...r.epoch, nonce: 'reused' } } } } }])
      expect(proofResidual(r, bad, gate)).toEqual([]);
    expect(proofResidual({ ...r, seal: null, purpose: 'keep' }, rm, gate)).toEqual([]);
    const none = pass(r, 'old-retired', retireDelete(r));
    expect(none.certificate?.epoch).toEqual(r.epoch); expect(proofResidual(none, rm, gate)).toEqual([]);
  });
  it('ordinary needs a fresh explicit call on the exact retained materialization after complete inventory', () => {
    const seed = base('none'), r = { ...seed, mode: 'ordinary' as const }, gate = proofBarrier(r);
    const cmd = { ...proofSubject(r), verb: 'ordinary-run', key: r.epoch.nonce, target: r.epoch, serial: 12, scopeSerial: 12,
      posture: { call: 'explicit-ordinary', inventory: [], mounts: [], volume: vf(r), store: sf(r) } };
    expect(proofResidual(r, cmd, gate)).toHaveLength(1);
    for (const bad of [{ ...cmd, serial: 11 }, { ...cmd, posture: { ...cmd.posture, inventory: ['unattributed'] } },
      { ...cmd, posture: { ...cmd.posture, call: 'resume-closed' } },
      { ...cmd, posture: { ...cmd.posture, volume: { ...vf(r), inspect: 'authoritative-not-found' } } }])
      expect(proofResidual(r, bad, gate)).toEqual([]);
  });
});

// Synthetic observations of one recovery pass. These do not qualify an Engine, supervisor or SQLite VFS.
function launchStamp(r: A.RecordState) { return { h:r.h, fence:r.fence, scope:r.scope, epoch:r.epoch, pass:`pass-${r.h}` }; }
function live(r: A.RecordState, b: A.Boot | null) {
  const stamp = launchStamp(r);
  return { ...stamp, before:r.admission, after:r.admission, boot:b, lease:{ boot:b, generation:r.admission.generation, state:'live' },
    route:{ host:'127.0.0.1', port:b?.plan.port, protocol:'tcp', target:8080, identity:b, health:'ok' },
    entries:{ source:'full-public-list', total:2, rows:[{id:'chat',state:'ready'}, {id:'search',state:'ready'}] } };
}
function launchReserve(r: A.RecordState) {
  return { ...launchStamp(r), plan:plan(r), predecessor:r.active, checkpoint:r.admission, store:sf(r), volume:vf(r),
    closure:cf(r), serving:r.active ? live(r,r.active) : null, bootstrap:null, previous:r.certificate,
    enrollment:{ daemon:r.epoch.daemon, root:r.epoch.root, profile:'exclusive-managed', ordinaryUsers:[], portRelease:'stop-only-retain-exact-id' } };
}
function launchBinding(r: A.RecordState, slot: A.Slot, role: A.Slot['role'] = 'original') {
  const id = slot.id ?? 'q', p = slot.plan;
  const spec = role === 'original' ? p : { name:p.key, mounts:[], network:'none', credentials:[], restart:'no', command:'inert-holder' };
  const inspection = { daemon:r.epoch.daemon, id, plan:p, role, spec, state:'created-never-started' };
  return { ...launchStamp(r), key:p.key, closure:cf(r), inventory:[inspection],
    attribution:{ source:'qualified-post-cut', before:'exclusive-negative', creator:'only-authorized', role, spec, id, serial:`create/${p.key}` } };
}
function launchPrepared(r: A.RecordState, restart = false) {
  const prior = r.admission.owner!;
  const b = restart ? { ...prior, incarnation:prior.incarnation+'-next' } : boot(r.launch!.plan,r.launch!.id!);
  const stamp = launchStamp(r), predecessor = !restart && r.launch?.predecessor?.plan.port === b.plan.port ? r.launch.predecessor : null;
  const inspect = { ...stamp, boot:b, state:'running', mount:b.plan.epoch, mapping:{ host:'127.0.0.1', protocol:'tcp', port:b.plan.port, target:8080 }, publishedControl:[] };
  const ticket = restart ? null : r.launch!.ticket, expected = ticket ? { generation:r.epoch.floor, owner:null } : r.admission;
  return { ...stamp, before:inspect, after:inspect,
    prepared:{ ...stamp, boot:b, credential:b.plan.credential, execId:b.id, channel:'private-exec-loopback', posture:'control-only-no-lease',
      snapshot:{ epoch:r.epoch, admission:expected, schema:'validated-anchored', path:'pinned-live-wal', source:['main','wal','shm'], image:null, isolation:'original-readonly-pinned' }, servingListener:'closed' },
    retained:predecessor ? { boot:predecessor, state:'stopped-restart-excluded-retained' } : null,
    request:{ operation:`activate/${r.fence}/${b.plan.key}/${b.incarnation}`, expected, target:b, ticket }, store:sf(r),
    volume:vf(r,ticket ? 'marked' : 'present'),
    excluded:restart ? { ...stamp, boot:prior, process:'irrevocably-dead', receiver:'old-writers-and-retries-excluded', closure:cf(r) } : null };
}
function launchEvidence(r: A.RecordState, rule: string): A.Fact {
  switch(rule) {
    case 'R': return launchReserve(r);
    case 'B': return launchBinding(r,{ plan:r.launch!.plan, id:null, role:'original' });
    case 'BT': return launchBinding(r,r.slots.find(s=>s.id===null) ?? r.slots[0]!);
    case 'J': case 'Q': return launchPrepared(r,rule==='J');
    case 'P': return { ...launchStamp(r), serving:live(r,r.admission.owner), receipt:r.receipts.at(-1) };
    default: throw new Error('not a launch rule');
  }
}
describe('r5 reservation, observed binding and selected restart', () => {
  it('R copies actual predecessor, endpoint and checkpoint, or refuses before disruption', () => {
    const r = base(), good = launchReserve(r), s = pass(r,'reserve',good);
    expect(s.launch).toMatchObject({ plan:good.plan, predecessor:r.active, id:null, ticket:null }); expect(s.request).toBeNull();
    for (const bad of [{predecessor:null},{ checkpoint:{ ...r.admission,generation:6 } },{ volume:vf(r,'never') },{ closure:{} },
      {store:{ ...sf(r), admission:{...r.admission,owner:null} }},{ plan:{ ...good.plan,key:r.active!.plan.key } },
      { serving:live(r,{...r.active!,incarnation:'restarted'}) },{ enrollment:{...good.enrollment,ordinaryUsers:['foreign']} },
      {enrollment:{...good.enrollment,portRelease:'stop-and-remove'}}]) reject(r,'reserve',{...good,...bad});
  });
  it('RESERVE-EXACT: observed generation 9 rejects old 7, equal conflicting and omitted predecessor', () => {
    const seed=base(), k8=electRestart(seed.admission,'i2'), row8=electRow(k8);
    const k9=electRestart({generation:8,owner:k8.target},'i3');
    const r=pass(seed,'receipt',electReceipt(seed,[row8,electRow(k9)])), e=launchReserve(r);
    expect(pass(r,'reserve',e).launch!.predecessor).toEqual(k9.target);
    for(const bad of [{checkpoint:seed.admission},{checkpoint:{...r.admission,owner:seed.active}},{predecessor:seed.active},{predecessor:null}])
      reject(r,'reserve',{...e,...bad});
  });
  it('retained empty allocations require exact classified V, positive old installed ticket, and a single-use replacement', () => {
    const t={...base('none'),admission:{generation:0,owner:null},receipts:[]};
    for(const kind of ['never','uninitialized','marked'] as const){
      const ticket=kind==='marked'?'prior-ticket':null, vol=vf(t,kind), volume={...vol,snapshot:{...vol.snapshot,ticket}};
      const r={...t,history:[{kind:'retirement-complete',epoch:t.epoch,volume}]};
      const bootstrap={ticket:'replacement-ticket',previousTicket:ticket,runtime:'runtime-q',incarnation:'i1'};
      const e={...launchReserve(r),volume,store:kind==='marked'?{...sf(r),ticket}:null,bootstrap};
      const s=pass(r,'reserve',e); expect(s.launch?.ticket).toBe(bootstrap.ticket); expect(s.epoch).toEqual(t.epoch);
      reject(r,'reserve',{...e,bootstrap:{...bootstrap,previousTicket:'unrelated'}});
      reject(r,'reserve',{...e,volume:{...volume,closure:{}}}); reject(r,'reserve',{...e,bootstrap:null});
    }
  });
  it('NV-R: full seal then F permits only a fresh physical epoch at carried G7; bootstrap Q/C8 bind original runtime', () => {
    const old = base(), t = pass(old,'teardown',retireCapture(old,'full'));
    const ed = pass(t,'teardown',{action:'seal',...retireCompletion(t)}), r = pass(ed,'old-retired',retireDelete(ed));
    const epoch = {...r.epoch,epoch:r.epoch.epoch+1,nonce:'fresh-nonce',volume:'fresh-v',floor:7};
    const fresh = {...r,epoch,admission:{generation:7,owner:null}}, p = plan(fresh), volume = vf(fresh,'never');
    const bootstrap = {ticket:'single-use',runtime:'runtime-q',incarnation:'i1',previousTicket:null};
    const e = {...launchReserve(r),plan:p,bootstrap,volume};
    for (const bad of [{previous:null},{previous:{...r.certificate,kind:'keep'}},{plan:{...p,epoch:{...epoch,volume:r.epoch.volume}}},
      {plan:{...p,epoch:{...epoch,epoch:epoch.epoch+1}}},{volume:{...volume,origin:{...volume.origin,result:'unknown'}}}]) reject(r,'reserve',{...e,...bad});
    // Matching the caller's bad certificate is NOT proof. Revalidate the durable seal and closed deletion evidence.
    for (const forged of [{...r.certificate,seal:{...ed.seal,disposition:null}},{...r.certificate,deletion:{...retireDelete(ed).deletion,submission:null}}]) {
      const corrupt={...r,certificate:forged,history:[...r.history.slice(0,-1),{...r.history.at(-1),certificate:forged}]};
      reject(corrupt,'reserve',{...e,previous:forged});
    }
    const rr = pass(r,'reserve',e); expect(rr.epoch).toEqual(epoch); expect(rr.receipts).toEqual(r.receipts);
    const b = pass(rr,'bound',launchEvidence(rr,'B')), q = launchPrepared(b), switched = {...q.request.target,incarnation:'other'};
    reject(b,'ready',{...q,request:{...q.request,target:switched},before:{...q.before,boot:switched},after:{...q.after,boot:switched},prepared:{...q.prepared,boot:switched}});
    const a = pass(b,'ready',q); expect(a.request!.expected).toEqual({generation:7,owner:null});
    expect(pass(a,'receipt',electEvidence(a,'C')).admission).toEqual({generation:8,owner:q.request.target});
  });
  it('CLEAN-CLOSE-J: closed exact-V observes main and every committed WAL on a private image; no fallback to main alone', () => {
    const r = base(), e = launchPrepared(r,true), snap = {...e.prepared.snapshot,path:'closed-managed-copy',isolation:'exclusive-stable-private-copy'};
    for (const files of [['main'],['main','wal']]) {
      const snapshot = {...snap,source:files,image:files};
      expect(pass(r,'ready',{...e,prepared:{...e.prepared,snapshot}}).request).toEqual(e.request);
    }
    for (const bad of [{source:['main','wal'],image:['main']},{source:['main','journal'],image:['main','journal']},{source:[],image:[]}])
      reject(r,'ready',{...e,prepared:{...e.prepared,snapshot:{...snap,...bad}}});
  });
  it('B requires one attributed immutable ID; BT original/blocker binds only the captured slot', () => {
    const r = base('candidate-reserved'), g = launchEvidence(r,'B'), bound = pass(r,'bound',g);
    expect(bound.launch).toEqual({...r.launch,id:'q'}); expect(bound.fence).toBe(r.fence);
    const seed = base('retiring'), slot:A.Slot = { plan:plan(seed,'stray'), id:null, role:'original' };
    const t:A.RecordState = {...seed,active:null,purpose:'keep',slots:[...seed.slots,slot]};
    for (const role of ['original','blocker'] as const) {
      const e = launchBinding(t,slot,role), [found] = e.inventory, s = pass(t,'bound',e);
      expect(s.slots).toContainEqual({...slot,role,id:'q'}); expect(s.slots).toContainEqual(seed.slots[0]); expect(s.launch).toBeNull();
      for (const bad of [{inventory:[]},{inventory:[found,found]},{key:'foreign'}, {attribution:{...e.attribution,role:'unknown'}},
        {inventory:[{...found,spec:{name:slot.plan.key}}]}, {attribution:{...e.attribution,source:'labels'}}]) reject(t,'bound',{...e,...bad});
      expect(apply(s,'bound',launchBinding(s,{...slot,id:'q'},role))).toEqual({status:'UNCHANGED',record:s,intents:[]});
      reject(s,'bound',launchBinding(s,{...slot,id:'replacement'},role));
    }
  });
  it('B/BT accept a scoped terminal result for just this serial; a blocker does not settle the original create', () => {
    const initial=base('candidate-reserved'), t=pass(initial,'teardown',retireCapture(initial));
    for(const role of ['original','blocker'] as const){
      const r=role==='original'?initial:t, slot=role==='original'?{id:null,plan:initial.launch!.plan,role}:t.slots.find(s=>s.id===null)!;
      const e=launchBinding(r,slot,role), serial=`${role}/${slot.plan.key}/n2`, a={...e.attribution,source:'terminal-engine-result',serial};
      const result={...launchStamp(r),source:'authenticated-engine-completion',serial,id:a.id,plan:slot.plan,spec:a.spec,role};
      const ok={...e,closure:null,attribution:a,result};
      const s=pass(r,'bound',ok);
      if(role==='blocker') reject(s,'old-retired',{...retireCompletion(s),closure:null});
      for(const patch of [{serial:'other'},{id:'foreign'},{role:'misattributed'},{source:'cli-exit'},{plan:plan(r,'unrelated')}]) reject(r,'bound',{...ok,result:{...result,...patch}});
    }
  });
  it('SAME-PORT-Q requires exact live mapping before AND after private prepared control, not a serving reply', () => {
    const r = base('candidate-bound'), e = launchPrepared(r), q = pass(r,'ready',e);
    expect(q.request).toEqual(e.request); expect(q.active).toEqual(r.active); expect(q.launch).toEqual(r.launch);
    expect(q.requests).toContainEqual(e.request); expect(q.phase).toBe('activating');
    for (const bad of [{before:{...e.before,state:'configured'}}, {after:{...e.after,boot:{...e.after.boot,incarnation:'i3'}}},
      {after:{...e.after,mapping:{...e.after.mapping,port:2}}},{before:{...e.before,publishedControl:[8081]}}, {retained:null},
      {retained:{...e.retained,state:'stopped-restartable'}}, {prepared:{...e.prepared,execId:'foreign'}},
      {prepared:{...e.prepared,boot:{...e.prepared.boot,runtime:'substituted'}}}, {prepared:{...e.prepared,channel:'public-health'}},
      {prepared:{...e.prepared,snapshot:{...e.prepared.snapshot,path:'main-only'}}}, {prepared:{...e.prepared,pass:'previous-pass'}},
      {prepared:{...e.prepared,h:r.h-1}},{request:{...e.request,ticket:'foreign'}}]) reject(r,'ready',{...e,...bad});
    reject(q,'publish',{...launchStamp(q),serving:live(q,e.request.target),receipt:q.receipts.at(-1)});
  });
  it('LIVE-RESTART-THEN-DEPLOY (deterministic reducer path): J7/C8/P/F; R8/B/Q8/C9', () => {
    const r = base(), j = launchPrepared(r,true), a = pass(r,'ready',j);
    expect(a.fence).toBeGreaterThan(r.fence); expect(a.request).toEqual(j.request); expect(a.active).toEqual(r.active);
    reject(a,'reserve',launchReserve(a));
    const c = pass(a,'receipt',electEvidence(a,'C')), p = pass(c,'publish',launchEvidence(c,'P'));
    expect(p.active).toEqual(j.request.target); expect(p.slots).toEqual([]);
    const f = pass(p,'old-retired',retireEvidence(p,'F')), re = launchReserve(f);
    reject(f,'reserve',{...re,checkpoint:r.admission}); const rr = pass(f,'reserve',re);
    const b = pass(rr,'bound',launchEvidence(rr,'B')), ready = launchPrepared(b);
    reject(b,'ready',{...ready,request:{...ready.request,expected:r.admission}});
    const q = pass(b,'ready',ready); expect(q.request!.expected).toEqual({generation:8,owner:j.request.target});
    expect(pass(q,'receipt',electEvidence(q,'C')).admission.generation).toBe(9);
  });
  it('PRE-Q-REFRESH (injected only): Q/C use the refreshed owner/G without rewriting a request', () => {
    const r = base('candidate-bound'), c = pass(r,'receipt',electEvidence(r,'C')), e = launchPrepared(c);
    reject(c,'ready',{...e,request:{...e.request,expected:r.admission}});
    const q = pass(c,'ready',e); expect(q.request!.expected).toEqual(c.admission); expect(q.request!.expected.generation).toBe(8);
    expect(pass(q,'receipt',electEvidence(q,'C')).admission.generation).toBe(9);
  });
  it('J resolves only admitted selected boot; timeout, new ID/runtime, stale receiver or a teardown posture cannot elect', () => {
    const r = base('activating'), commit = pass(r,'receipt',electEvidence(r,'C')), e = launchPrepared(commit,true);
    reject(r,'ready',launchPrepared(r,true)); const j = pass(commit,'ready',e);
    expect(j.requests).toContainEqual(r.request); expect(j.request!.target.id).toBe(r.request!.target.id); expect(j.slots.map(s=>s.id)).toContain('p');
    for (const patch of [{excluded:{...e.excluded,receiver:'unknown'}},{excluded:{...e.excluded,process:'unreachable'}},
      {excluded:{...e.excluded,boot:e.request.target}},{excluded:{...e.excluded,closure:{}}},{store:{...e.store,upper:r.admission}}])
      reject(commit,'ready',{...e,...patch});
    const t = base('retiring'); for (const purpose of ['keep','delete','full','import','handoff'] as const)
      reject({...t,purpose},'ready',launchPrepared(t,true));
  });
  it('ABORT-SELECTED-RESTART: only retained predecessor gets J/C/P; failed q stays a retirement', () => {
    const s = base('activating'), abort = pass(s,'candidate-dead',electDeath(s,'abort',true)), e = launchPrepared(abort,true);
    reject(abort,'ready',{...e,before:{...e.before,boot:s.request!.target},after:{...e.after,boot:s.request!.target}});
    const j = pass(abort,'ready',e), c = pass(j,'receipt',electEvidence(j,'C')), p = pass(c,'publish',launchEvidence(c,'P'));
    expect(p.slots).toEqual(abort.slots); expect(p.active).toEqual(e.request.target);
    expect(pass(p,'old-retired',retireEvidence(p,'F')).active).toEqual(e.request.target);
  });
  it('P requires exact accepted C and public serving on this pass, including every entry and last owner recheck', () => {
    const a = base('activating'), r = pass(a,'receipt',electEvidence(a,'C')), g = launchEvidence(r,'P'), l = live(r,r.admission.owner);
    const p = pass(r,'publish',g); expect(p.active).toEqual(r.request!.target); expect(p.slots.map(s=>s.id)).toEqual(['p']);
    reject(r,'publish',{...g,receipt:r.receipts[0]});
    for (const bad of [{pass:'old-pass'},{h:r.h-1},{after:a.admission},{boot:a.active},{lease:{...l.lease,state:'expired'}},
      {route:{...l.route,identity:a.active}},{route:{...l.route,target:'control'}},{route:{...l.route,health:'unknown'}},
      {entries:{...l.entries,rows:[l.entries.rows[0]]}},{entries:{...l.entries,rows:[l.entries.rows[0],l.entries.rows[0]]}},
      {entries:{...l.entries,rows:[l.entries.rows[0],{id:'search',state:'failed'}]}}]) reject(r,'publish',{...g,serving:{...l,...bad}});
  });
});

// All store/engine transcripts below are deterministic reducer inputs, not I/O results.
const epochRows = (r: A.RecordState) => r.receipts.filter(x => x.request.target.plan.epoch.nonce === r.epoch.nonce);
function sf(r: A.RecordState) {
  if (r.admission.owner && r.admission.owner.plan.epoch.nonce !== r.epoch.nonce) r = {...r,admission:{generation:r.admission.generation,owner:null}};
  const ledger = epochRows(r), first = ledger[0], tuple = { h: r.h, fence: r.fence, scope: r.scope, epoch: r.epoch, pass:`pass-${r.h}` };
  return { ...tuple, source: 'coherent-original-sqlite', closure: cf(r), writers: 'all-election-ingress-and-transactions-excluded',
    lower: first?.request.expected ?? r.admission, upper: r.admission, admission: r.admission, ledger,
    ticket: r.admission.owner ? null : r.launch?.ticket ?? r.request?.ticket ?? null,
    absent: r.requests.filter(k => !ledger.some(x => x.request.operation === k.operation) && k.target.plan.epoch.nonce === r.epoch.nonce) };
}
function electRow(k: A.Request): A.Receipt { return { phase: 'active', generation: k.expected.generation + 1, request: k }; }
function electRestart(expected: A.Admission, incarnation: string): A.Request {
  return { expected, target: { ...expected.owner!, incarnation }, operation: `restart-${incarnation}`, ticket: null };
}
function electReceipt(r: A.RecordState, rows: A.Receipt[], anchor: A.Request | A.Receipt = r.request ?? epochRows(r).at(-1)!) {
  const end = rows.at(-1)!, admission = { generation: end.generation, owner: end.request.target }, before = sf(r);
  return { anchor, rows, store: { ...before, upper: admission, admission, ledger: [...before.ledger, ...rows], absent:before.absent.filter(k => !rows.some(x => x.request.operation === k.operation)) } };
}
function electDeath(r: A.RecordState, mode: 'abort' | 'forward' = 'forward', replacement = false) {
  const l = r.launch, active = r.active!, id = l ? l.id : active.id, p = l?.plan ?? active.plan;
  const target = id === null ? null : r.request && l && r.request.target.id === id ? r.request.target : boot(p,id, r.admission.owner?.id === id ? r.admission.owner.incarnation : 'i1');
  const stopped = replacement ? { ...target!, incarnation: 'replacement-2' } : target;
  const death = { pass:`pass-${r.h}`, h:r.h, fence:r.fence, scope:r.scope, epoch:r.epoch, plan:p, id, target, state: id ? 'exited' : 'allocation-never-executed',
    election: l && !r.request ? 'never-issued' : 'disposed', restart:'excluded', pendingStarts:[], terminal:stopped,
    original:l && !r.request && id ? {source:'supervised-original-start',launch:l,boot:target,electionSubmissions:[]} : null,
    replacement: replacement ? { probe:stopped, via:'private-exec-by-id', prepared:'control-only-no-lease', old:'irrevocably-exited',
      policyRecheck:stopped, stop:stopped, result:'settled-terminal' } : null };
  return { pass:`pass-${r.h}`, death, store:sf(r), volume:vf(r, r.admission.owner ? 'present' : 'marked'), mode,
    serving:mode === 'abort' ? live(r,r.admission.owner!) : null,
    unavailable:mode === 'forward' ? { selected:r.admission, result:'no-serving-lease-at-current-pass' } : null,
    key:'retry-new', retryPlan:{...p,key:'retry-new',credential:'ref-next',credentialDigest:'d'.repeat(64),control:'next-control'}, ticket:r.admission.owner ? null : 'retry-ticket-new',
    bootstrap:r.admission.owner ? null : {runtime:'runtime-q-new',incarnation:'i1'} };
}
function electEvidence(r: A.RecordState, rule: string): A.Fact {
  if (rule === 'D') return electDeath(r);
  const k = r.phase === 'activating' ? r.request! : electRestart(r.admission,'later-boot');
  return electReceipt(r,[electRow(k)],r.phase === 'activating' ? k : epochRows(r).at(-1)!);
}
describe('immutable elections: C, settled death and replacement D', () => {
  it('SV01 exact frozen request, coherent store tail, and lower/equal conflicting receipts', () => {
    const r = base('activating'), k = r.request!, good = electReceipt(r,[electRow(k)]), s = pass(r,'receipt',good);
    expect(s.admission).toEqual({generation:8,owner:k.target}); expect(s.request).toEqual(k); expect(s.active).toEqual(r.active);
    expect(apply(s,'receipt',good)).toEqual({status:'UNCHANGED',record:s,intents:[]});
    for (const field of [{ operation:'other' },{ target:{...k.target,runtime:'wrong'} },{ expected:{...k.expected,owner:null} },
      {target:{...k.target,plan:{...k.target.plan,key:'foreign'}}}]) {
      const fake = { ...k,...field }; reject(r,'receipt',electReceipt(r,[electRow(fake)],fake));
    }
    reject(r,'receipt',{...good, store:{...good.store,admission:r.admission}});
    reject(r,'receipt',electReceipt(r,[{...electRow(k),generation:9}]));
    reject(s,'receipt',electReceipt(s,[r.receipts[0]!]));
    reject(s,'receipt',electReceipt(s,[electRow({...k,target:{...k.target,incarnation:'other'}})]));
  });
  it.each(['active','candidate-reserved','candidate-bound','retiring'] as const)('SV02 anchored, contiguous selected refresh in %s (injected PRE-Q-REFRESH)', phase => {
    const r = base(phase), old = r.receipts.at(-1)!, one = electRow(electRestart(r.admission,'i2'));
    const two = electRow(electRestart({ generation:one.generation, owner:one.request.target },'i3'));
    const s = pass(r,'receipt',electReceipt(r,[one,two],old));
    expect(s.admission.owner).toEqual(two.request.target); expect(s.admission.generation).toBe(r.admission.generation+2);
    expect(s.request).toEqual(r.request); expect(s.launch?.plan).toEqual(r.launch?.plan); expect(s.slots).toEqual(r.slots);
    reject(r,'receipt',electReceipt(r,[two],old)); reject(r,'receipt',electReceipt(r,[one],{...old,generation:0}));
    reject(r,'receipt',electReceipt(r,[one,{...two,request:{...two.request,operation:one.request.operation}}],old));
    reject(r,'receipt',electReceipt(r,[electRow({...one.request,target:{...one.request.target,id:'unrelated'}})],old));
  });
  it('activating already committed: lineage follows only the admitted candidate, not stale publication', () => {
    const r = base('activating'), row = electRow(r.request!), k = electRestart({generation:8,owner:row.request.target},'i2');
    const s = pass(r,'receipt',electReceipt(r,[row,electRow(k)])); expect(s.active).toEqual(r.active); expect(s.admission.owner).toEqual(k.target);
    reject(r,'receipt',electReceipt(r,[electRow(electRestart(r.admission,'p-restarted'))],r.receipts[0]!));
  });
  it.each(['keep','full'] as const)('TEARDOWN-COMMIT adopts only a captured election under current %s E', purpose => {
    const seed = base('activating'), r: A.RecordState = {...seed,phase:'retiring',purpose, launch:null,active:null,
      slots:[{id:seed.launch!.id,plan:seed.launch!.plan,role:'original'}], fence:seed.fence+1};
    const good = electReceipt(r,[electRow(seed.request!)]), s = pass(r,'receipt',good);
    expect(s.fence).toBe(r.fence); expect(s.phase).toBe('retiring'); expect(s.slots).toEqual(r.slots); expect(s.active).toBeNull();
    reject(r,'receipt',electReceipt(r,[electRow(electRestart(r.admission,'p-i2'))],r.receipts[0]!));
    for (const off of ['delete','import','handoff'] as const) reject({...r,purpose:off},'receipt',good);
  });
  it('NORMAL-POST-Q-RESTART: q/i2 exact quiescence and retained immutable noncommit; p may serve or require forward repair', () => {
    const seed = base('activating'), l = {...seed.launch!,plan:{...seed.launch!.plan,port:4318}}, k = {...seed.request!,target:boot(l.plan)};
    const r: A.RecordState = {...seed,launch:l,request:k,requests:[k]}, good = {...electDeath(r,'abort',true),volume:null}, s = pass(r,'candidate-dead',good);
    expect(s.phase).toBe('retiring'); expect(s.purpose).toBe('abort'); expect(s.active).toEqual(r.active); expect(s.admission).toEqual(r.admission);
    expect(s.slots.map(x=>x.id)).toEqual([r.launch!.id]); expect(s.requests).toContainEqual(r.request);
    const f = pass(r,'candidate-dead',electDeath(r,'forward',true)); expect(f.phase).toBe('candidate-reserved'); expect(f.request).toBeNull();
    expect(f.launch?.plan.key).not.toBe(r.launch!.plan.key); expect(f.requests).toContainEqual(r.request); expect(f.admission).toEqual(r.admission);
    const d = good.death, q = d.replacement!, drift = {...q.stop!,incarnation:'i3'};
    for (const bad of [{...d,pass:'old-pass'}, {...d,state:'running'}, {...d, pendingStarts:['late-start']}, {...d,restart:'on-failure'}, {...d,target:{...d.target!,id:'p'}},
      {...d,terminal:drift},{...d,replacement:{...q,policyRecheck:drift}}, {...d,replacement:{...q,stop:drift}},
      {...d,replacement:{...q,probe:{...q.probe!,incarnation:r.request!.target.incarnation}}}, {...d,replacement:{...q,via:'name'}}])
      reject(r,'candidate-dead',{...good,death:bad});
    for (const store of [{...good.store,absent:[]}, {...good.store,writers:'live-handler'}, {...good.store,epoch:{...r.epoch,nonce:'other'}},
      {...good.store,ledger:[]}, {...good.store,ledger:[...good.store.ledger,electRow(r.request!)]}, {...good.store,closure:{}},
      {...good.store,admission:{generation:7,owner:{...r.active!,incarnation:'other'}}}]) reject(r,'candidate-dead',{...good,store});
    const committed = pass(r,'receipt',electReceipt(r,[electRow(r.request!)]));
    reject(committed,'candidate-dead',electDeath(committed,'forward',true));
    const forward = pass(committed,'candidate-dead',electDeath(committed)); expect(forward.admission).toEqual(committed.admission);
    expect(forward.requests).toContainEqual(r.request); expect(forward.launch?.ticket).toBeNull();
  });
  it.each([0,7])('FLOOR-DEATH: retry on the same anchor at floor %i, retain historical receipts but never borrow them', floor => {
    const seed = base('candidate-bound'), epoch = {...seed.epoch, floor, epoch:2,volume:'allocated-v2',nonce:'nonce2'};
    const l = {...seed.launch!,plan:{...seed.launch!.plan,epoch},predecessor:null,ticket:'ticket-1'};
    const r: A.RecordState = {...seed, epoch, launch:l, active:null,receipts:floor === 0 ? [] : seed.receipts,admission:{generation:floor,owner:null}};
    for (const kind of ['uninitialized','marked'] as const) {
      const d = electDeath(r,'forward',kind === 'marked');
      const good = {...d,store:{...d.store,ticket:kind === 'marked' ? l.ticket : null},volume:vf(r,kind)};
      const s = pass(r,'candidate-dead',good); expect(s.epoch).toEqual(epoch); expect(s.receipts).toEqual(r.receipts);
      const b = pass(s,'bound',launchBinding(s,{plan:s.launch!.plan,id:'q-new',role:'original'}));
      const q = pass(b,'ready',launchPrepared(b)), c = pass(q,'receipt',electEvidence(q,'C'));
      expect(c.admission.generation).toBe(floor+1); expect(c.active).toBeNull();
      const p = pass(c,'publish',launchEvidence(c,'P')); expect(p.slots.map(x=>x.id)).toEqual(['q']);
      expect(pass(p,'old-retired',retireEvidence(p,'F')).phase).toBe('active');
      expect(s.admission).toEqual(r.admission); expect(s.fence).toBe(r.fence+1); expect(s.launch?.ticket).toBe(good.ticket);
      reject(r,'candidate-dead',{...good,ticket:l.ticket}); reject(r,'candidate-dead',{...good,volume:vf(seed,kind)});
      if (kind === 'marked') {
        reject(r,'candidate-dead',{...good,store:{...good.store,ticket:'third-ticket'}});
        reject(r,'candidate-dead',{...good,death:{...good.death,original:null}});
        reject(r,'candidate-dead',{...good,death:{...good.death,original:{...good.death.original,electionSubmissions:['forwarded']}}});
      }
    }
  });
  it('virgin floor nonexecution: no SQLite query of a volume that has never existed', () => {
    const seed = base('candidate-reserved'), r: A.RecordState = {...seed, admission:{generation:0,owner:null}, active:null, receipts:[],
      launch:{...seed.launch!,predecessor:null,ticket:'virgin-1'}};
    const good = {...electDeath(r),store:null,volume:vf(r,'never')};
    const s = pass(r,'candidate-dead',good); expect(s.epoch).toEqual(r.epoch); expect(s.launch?.ticket).toBe(good.ticket);
    reject(r,'candidate-dead',{...good,volume:{...good.volume,inspect:'missing'}});
  });
  it('post-Q floor replacement: commit beats noncommit; same epoch, ticket and exact request are mandatory', () => {
    const seed = base('activating'), epoch = {...seed.epoch,floor:7,volume:'v2',nonce:'nonce-2',epoch:2};
    const l = {...seed.launch!,plan:{...seed.launch!.plan,epoch},ticket:'installed-1',predecessor:null};
    const k: A.Request = {...seed.request!,target:boot(l.plan),expected:{generation:7,owner:null},ticket:l.ticket};
    const r: A.RecordState = {...seed,epoch,admission:k.expected,active:null,launch:l,request:k,requests:[k]};
    const good = electDeath(r,'forward',true), s = pass(r,'candidate-dead',good);
    expect(s.requests).toContainEqual(k); expect(s.history).toContainEqual(expect.objectContaining({kind:'bootstrap-ticket',previousTicket:k.ticket,ticket:good.ticket}));
    reject(r,'candidate-dead',{...good,volume:vf(r,'uninitialized')});
    reject(r,'candidate-dead',{...good,store:{...sf(r),ticket:'foreign'}});
    const committed = pass(r,'receipt',electReceipt(r,[electRow(k)])); reject(committed,'candidate-dead',electDeath(committed,'forward',true));
  });
  it('a bound inert ID may never have had a boot; exclusion must name the actual retained ID', () => {
    const r = base('candidate-bound'), d = electDeath(r,'abort');
    const terminal = {plan:r.launch!.plan,id:r.launch!.id,state:'created-never-started',policy:'no'};
    const good = {...d,death:{...d.death,state:'inert-never-executed',target:null,original:null,terminal}};
    expect(pass(r,'candidate-dead',good).slots.map(s=>s.id)).toEqual([r.launch!.id]);
    reject(r,'candidate-dead',{...good,death:{...good.death,terminal:{...terminal,id:'p'}}});
  });
  it('SV06 pre-ID requires positive nonexecution and nonissuance, not missing replies or a reused key', () => {
    const r = base('candidate-reserved'), good = electDeath(r), s = pass(r,'candidate-dead',good);
    expect(s.phase).toBe(r.phase); expect(s.history.length).toBeGreaterThan(r.history.length); expect(s.launch?.plan.key).toBe(good.key);
    reject(r,'candidate-dead',{...good,death:{...good.death,state:'not-found'}});
    reject(r,'candidate-dead',{...good,death:{...good.death,election:'unknown'}});
    reject(r,'candidate-dead',{...good,key:r.launch!.plan.key});
    for (const bad of [{imageDigest:'c'.repeat(64)}, {network:'unowned'}, {credentialDigest:'not-a-digest'}])
      reject(r,'candidate-dead',{...good,retryPlan:{...good.retryPlan,...bad}});
  });
});

// Deterministic supervisor and resource observations. The record, not this fixture, selects obligations.
function retireUnion(r: A.RecordState): A.Slot[] {
  const rows = [...r.slots];
  for (const b of [r.active, r.launch?.predecessor, r.launch]) if (b && !rows.some(s => s.plan.key === b.plan.key))
    rows.push({ plan: b.plan, id: b.id, role: 'original' });
  return rows.sort((a,b) => a.plan.key.localeCompare(b.plan.key));
}
function retireCapture(r: A.RecordState, purpose: 'keep'|'full'|'handoff' = 'keep') {
  const last=r.history.filter(x=>x.kind==='capture' && (x.epoch as A.Epoch).nonce===r.epoch.nonce).at(-1);
  const after=Number(last?.cursor??0);
  return { action: 'capture', purpose, capture: { ...proofSubject(r), slots: retireUnion(r), requests: r.requests,
    journal:{source:'exclusive-append-only-through-close',after,through:after,rows:[]},
    manifests: r.history.filter(f => f.kind === 'closed-ingress'), ingress: 'superseded-under-issuer-lock' } };
}
function retireInventory(r: A.RecordState, holders: A.Slot[] = []) {
  return { ...proofSubject(r), source:'complete-post-closure-inventory', unknown:[],
    holders: holders.map(slot => ({ slot, daemon:r.epoch.daemon, mount:r.epoch, attribution:'exclusive-allocation-inspection' })) };
}
function retireDischarge(r: A.RecordState) {
  return { ...proofSubject(r), source:'settled-post-cut-inspection', users:[], creators:'excluded-no-recreate',
    outcomes:r.slots.map(slot => ({ slot, state:slot.id ? 'removed-exact-id' : 'allocation-excluded', restart:'excluded' })) };
}
function retireCompletion(r: A.RecordState) {
  return { closure:cf(r), discharge:retireDischarge(r), store:sf(r), volume:vf(r), serving:r.active ? live(r,r.active) : null };
}
function retireDelete(r:A.RecordState) {
  return { closure:cf(r), deletion:{...proofSubject(r), operation:r.seal!.operation, driver:'local', namespace:'burned-no-recreate',
    result:'authoritative-not-found', users:[], submission:{operation:r.seal!.operation, epoch:r.epoch, fence:r.fence,
      serial:'delete-S/n1', source:'closed-durable-delete-journal'} } };
}
function retireLegacySeed(): A.RecordState {
  return { ...base('none'), admission:{generation:0,owner:null}, usedKeys:[], receipts:[] };
}
function retireLegacy(r: A.RecordState, pending=true, generation=7) {
  const p = boot(plan(r,'old-p'),'p'), q = boot(plan(r,'old-q'),'q');
  const holders: A.Slot[] = [p,...(pending ? [q] : [])].map(b=>({plan:b.plan,id:b.id,role:'original'}));
  const source = {schema:1,digest:'c'.repeat(64),epoch:r.epoch,recordRevision:99,checkpointGeneration:7,ids:['p'],
    ...(pending ? { pendingBootstrap:{revision:q.plan.revision, expectedAdmissionGeneration:7, controlPort:q.plan.port, candidateContainerId:q.id} } : {})};
  return { source, gate:{...proofSubject(r),sourceDigest:source.digest, boundary:'external-persistent-predecode', access:'old-entrypoints-and-writers-revoked'},
    closure:cf(r), inventory:retireInventory(r,holders), observation:{...proofSubject(r),read:'coherent-exact-volume',
      writers:'gated-legacy-issuers', admission:{generation,owner:generation>7 && pending ? q : p}} };
}
function retireFinal(r: A.RecordState, generation=r.admission.generation) {
  const slot=r.slots.at(-1)!, owner=generation===r.admission.generation ? r.admission.owner : boot(slot.plan,slot.id!,'later');
  return { closure:cf(r), discharge:retireDischarge(r), observation:{...proofSubject(r),read:'coherent-exact-volume',
    writers:'all-legacy-writers-quiesced',admission:{generation,owner}}, digest:r.legacy!.digest };
}
function retireEvidence(r: A.RecordState, rule: string): A.Fact {
  switch (rule) {
    case 'T': return retireCapture(r);
    case 'T0': return {...retireCapture(r,'full'), closure:cf(r), inventory:retireInventory(r),volume:vf(r),store:sf(r)};
    case 'F': return r.purpose==='import' ? retireFinal(r) : r.purpose==='delete' ? retireDelete(r) : retireCompletion(r);
    case 'O': return {...retireCapture(r,'handoff'), closure:cf(r), store:sf(r),volume:vf(r),
      restart:{boot:r.active,state:'restart-excluded'}};
    case 'O0': return {epoch:r.epoch,purpose:'handoff',closure:cf(r),volume:vf(r),store:sf(r),inventory:retireInventory(r)};
    case 'OD': return {epoch:r.epoch,purpose:'handoff'};
    default: return r.purpose==='import' ? retireFinal(r,r.admission.generation+1) : retireLegacy(r);
  }
}
function retireUnchanged(r:A.RecordState, kind:A.Kind, evidence:A.Fact) {
  expect(apply(r,kind,evidence)).toEqual({status:'UNCHANGED',record:r,intents:[]});
}
describe('retirement and handoff authority', () => {
  it('SV07 captures union and closed submission manifests across supersession; no downgrade, missing slot or capture rewrite', () => {
    const seed=base('retiring'), r={...seed, history:[{...proofSubject(seed),kind:'closed-ingress',issued:['s1/n1','s2/n1']}]};
    const t=retireCapture(r), keep=pass(r,'teardown',t);
    expect(keep.slots).toEqual(retireUnion(r)); expect(keep.requests).toEqual(r.requests); expect(keep.history).toContainEqual(r.history[0]);
    expect(keep.fence).toBe(r.fence+1); expect(keep.active).toBeNull(); expect(keep.launch).toBeNull();
    for(const capture of [{...t.capture,slots:[]},{...t.capture,requests:[]},{...t.capture,manifests:[]}]) reject(r,'teardown',{...t,capture});
    const full=pass(keep,'teardown',retireCapture(keep,'full')); expect(full.fence).toBe(keep.fence+1);
    expect(full.seal).toBeNull(); expect(full.slots).toEqual(keep.slots); expect(full.admission).toEqual(r.admission);
    retireUnchanged(full,'teardown',retireCapture(full,'full')); reject(full,'teardown',retireCapture(full));
  });
  it('T captures a previously unrecorded forwarded election and retry; daemon terminality is not database disposition',()=>{
    const r=base('activating'), t=retireCapture(r), one={...proofSubject(r),ordinal:1,serial:'new-s/n1',verb:'elect',target:r.request};
    const rows=[one,{...one,ordinal:2,serial:'retry-s/n1'}], journal={...t.capture.journal,through:2,rows};
    const evidence={...t,capture:{...t.capture,journal}};
    for(const j of [{...journal,rows:[one]},{...journal,after:1},{...journal,rows:[one,{...one,ordinal:2}]},
      {...journal,rows:[one,{...rows[1],target:{...r.request,operation:'retargeted'}}]}]) reject(r,'teardown',{...t,capture:{...t.capture,journal:j}});
    const s=pass(r,'teardown',evidence); expect(s.history).toContainEqual(expect.objectContaining({kind:'closed-ingress',issued:rows.map(x=>x.serial)}));
    const terminal={...proofSubject(s),kind:'terminal-transcript',issued:rows.map(x=>x.serial),terminal:rows.map(x=>x.serial),outcomes:rows.map(()=>'engine-completed')};
    const end={...retireCompletion(s),closure:terminal}; reject(s,'old-retired',{...end,closure:{...terminal,terminal:[one.serial]}});
    reject(s,'old-retired',{...end,store:{...end.store,absent:[]}}); expect(pass(s,'old-retired',end).requests).toContainEqual(one.target);
  });
  it('NV-R / DELETE-LOST / SV10: only positively materialized V can be sealed, only closed delete confirms it', () => {
    const start=base(), r=pass(start,'teardown',retireCapture(start,'full'));
    const seal={action:'seal',...retireCompletion(r)};
    reject(r,'old-retired',retireCompletion(r));
    for (const bad of [{...seal,volume:{...seal.volume,epoch:{...r.epoch,nonce:'foreign'}}}, {...seal,discharge:{...seal.discharge,users:['still-mounted']}},
      {...seal,store:{...seal.store,admission:{generation:8,owner:start.active}}},{...seal,volume:vf(r,'never')},{...seal,closure:{}}]) reject(r,'teardown',bad);
    const ed=pass(r,'teardown',seal); expect(ed.purpose).toBe('delete'); expect(ed.fence).toBe(r.fence+1);
    expect(ed.slots).toEqual(r.slots); expect(ed.seal).toMatchObject({epoch:r.epoch,admission:r.admission,preimage:seal.volume});
    retireUnchanged(ed,'teardown',seal); reject(ed,'teardown',{...seal,action:'different'});
    for(const kind of ['candidate-dead','ready','receipt','bound'] as const) reject(ed,kind,{grant:ed.seal});
    const finish=retireDelete(ed);
    for(const seal of [{...ed.seal,preimage:null},{...ed.seal,disposition:{ledger:[]}},{...ed.seal,discharge:{users:['mounted']}}]) {
      const damaged={...ed,seal}; reject(damaged,'old-retired',retireDelete(damaged));
    }
    for(const bad of [{...finish,closure:{}},{...finish,deletion:{...finish.deletion,submission:null}},
      {...finish,deletion:{...finish.deletion,epoch:{...ed.epoch,volume:'another'}}},{...finish,deletion:{...finish.deletion,result:'driver-error'}}]) reject(ed,'old-retired',bad);
    const none=pass(ed,'old-retired',finish); expect(none.phase).toBe('none'); expect(none.seal).toBeNull();
    expect(none.certificate).toMatchObject({kind:'full',epoch:start.epoch,admission:start.admission,seal:ed.seal});
    expect(none.slots).toEqual([]); expect(none.receipts).toEqual(start.receipts);
    reject(none,'ordinary-redeploy-over-managed',retireEvidence(none,'O0'));
    const confirm={...retireEvidence(none,'T0'),certificate:none.certificate};
    retireUnchanged(none,'teardown',confirm); reject(none,'teardown',{...confirm,certificate:{}});
  });
  it('ELECTION-NONCOMMIT keep/full: retain original election and exact disposition even without a daemon rejection',()=>{
    const seed=base('activating');
    for(const purpose of ['keep','full'] as const){
      const r=pass(seed,'teardown',retireCapture(seed,purpose)); expect(r.requests).toEqual(seed.requests);
      const good=retireCompletion(r), kind=purpose==='full'?'teardown':'old-retired', e={...good,action:'seal'};
      for(const store of [{...good.store,absent:[]},{...good.store,writers:'open'},{...good.store,ledger:[]}]) reject(r,kind,{...e,store});
      const s=pass(r,kind,e); expect(s.requests).toEqual(seed.requests); expect(s.receipts).toEqual(seed.receipts);
      expect(s.certificate).toBeNull(); if(purpose==='keep') {
        const rr=pass(s,'reserve',launchReserve(s)), b=pass(rr,'bound',launchEvidence(rr,'B')), a=pass(b,'ready',launchEvidence(b,'Q'));
        const c=pass(a,'receipt',electEvidence(a,'C')), p=pass(c,'publish',launchEvidence(c,'P'));
        expect(pass(p,'old-retired',retireEvidence(p,'F')).requests).toContainEqual(seed.request);
      }
    }
  });
  it('F requires fresh selected health and never accepts the selected container as an obsolete slot',()=>{
    for(const purpose of ['abort','publish'] as const){
      const r={...base('retiring'),purpose}, good=retireCompletion(r);
      reject(r,'old-retired',{...good,serving:null}); reject(r,'old-retired',{...good,discharge:{...good.discharge,outcomes:[]}});
      const mixed={...r,slots:[...r.slots,{plan:r.active!.plan,id:r.active!.id,role:'original' as const}]};
      reject(mixed,'old-retired',retireCompletion(mixed)); expect(pass(r,'old-retired',good).phase).toBe('active');
    }
  });
  it('ORD-KEEP / SV08: exact O-F-O0 handoff, identical OD only, no H/E bump on ordinary no-op T0',()=>{
    const seed=base(), o=retireEvidence(seed,'O');
    reject(seed,'ordinary-redeploy-over-managed',{...o,volume:{}});
    const r=pass(seed,'ordinary-redeploy-over-managed',o); expect(r.purpose).toBe('handoff');
    retireUnchanged(r,'ordinary-redeploy-over-managed',retireEvidence(r,'OD'));
    reject(r,'ordinary-redeploy-over-managed',{purpose:'handoff',epoch:{...r.epoch,volume:'default'}});
    const f=pass(r,'old-retired',retireCompletion(r)); expect(f.mode).toBe('ordinary'); expect(f.epoch).toEqual(seed.epoch);
    const managed={...f,mode:'managed' as const}, sw=pass(managed,'ordinary-redeploy-over-managed',retireEvidence(managed,'O0'));
    expect(sw.fence).toBe(managed.fence+1); expect(sw.admission).toEqual(seed.admission);
    retireUnchanged(sw,'ordinary-redeploy-over-managed',retireEvidence(sw,'O0'));
    const e={...retireEvidence(sw,'T0'), ...retireCapture(sw,'keep')}; retireUnchanged(sw,'teardown',e);
    for (const bad of [{...e,inventory:{}},{...e,closure:{}},{...e,volume:{...vf(sw),inspect:'not-found'}}]) reject(sw,'teardown',bad);
    const slot:A.Slot={plan:plan(sw,'ordinary-run'),id:'unjournaled-id',role:'original'};
    const captured=pass(sw,'teardown',{...e,inventory:retireInventory(sw,[slot])}); expect(captured.slots).toContainEqual(slot);
    reject(sw,'teardown',{...e,inventory:{...retireInventory(sw),unknown:['unattributed-run']}});
    const unresolved={...managed,slots:[slot]}; reject(unresolved,'ordinary-redeploy-over-managed',retireEvidence(unresolved,'O0'));
  });
  it.each([false,true])('LEGACY-SETTLED / LEGACY-PENDING (pending=%s): final floor equality, never an inferred receipt',pending=>{
    const seed=retireLegacySeed(), e=retireLegacy(seed,pending,pending?7:9);
    for(const bad of [{...e,gate:{...e.gate,boundary:'after-decode'}},{...e,closure:{...e.closure,kind:'terminal-transcript'}},
      {...e,inventory:{...e.inventory,unknown:['foreign']}},{...e,source:{...e.source,schema:3}},
      {...e,source:{...e.source,pendingBootstrap:{...e.source.pendingBootstrap,operation:'fabricated'}}}]) reject(seed,'legacy-import',bad);
    const imported=pass(seed,'legacy-import',e); expect(imported.purpose).toBe('import'); expect(imported.legacy).toEqual(e.source);
    expect(imported.receipts).toEqual([]); expect(imported.requests).toEqual([]); expect(imported.admission.generation).toBe(pending?7:9);
    reject(imported,'teardown',retireCapture(imported,'full')); reject(imported,'old-retired',retireFinal(imported,10));
    reject(imported,'legacy-import',retireFinal(imported,6));
    const f=retireFinal(imported); reject(imported,'legacy-import',{...f,observation:{...f.observation,admission:{...imported.admission,owner:null}}});
    retireUnchanged(imported,'legacy-import',f);
    const {discharge: _notYetRetired,...quiescent}=retireFinal(imported,9);
    const final=pending?pass(imported,'legacy-import',quiescent):imported;
    reject(final,'old-retired',{...quiescent,closure:cf(final)});
    const done=pass(final,'old-retired',retireFinal(final)); expect(done.phase).toBe('none'); expect(done.admission.generation).toBe(9);
    expect(done.legacy).toEqual(e.source); expect(done.receipts).toEqual([]); expect(done.requests).toEqual([]);
    reject(done,'legacy-import',retireLegacy(done));
    const volume={...vf(done),kind:'legacy-present',origin:{allocation:done.epoch,source:'post-cut-legacy-mount-inspection',digest:done.legacy!.digest,
      slots:imported.slots},snapshot:{source:'legacy-unledgered-read',digest:done.legacy!.digest,admission:done.admission}};
    const rr=pass(done,'reserve',{...launchReserve(done),volume,store:null});
    const b=pass(rr,'bound',launchEvidence(rr,'B')), q=launchPrepared(b), exact={...volume,...proofSubject(b),closure:cf(b)};
    const a=pass(b,'ready',{...q,volume:exact,store:null}); expect(a.request?.expected).toEqual(done.admission);
    reject(a,'receipt',electReceipt(a,[electRow({...a.request!,expected:{generation:10,owner:done.admission.owner}})]));
    const c=pass(a,'receipt',electEvidence(a,'C')), p=pass(c,'publish',launchEvidence(c,'P'));
    expect(pass(p,'old-retired',retireEvidence(p,'F')).admission.generation).toBe(10);
    const t=pass(done,'teardown',{...retireEvidence(done,'T0'),volume,store:null});
    const pre={...volume,...proofSubject(t),closure:cf(t)};
    const ed=pass(t,'teardown',{...retireCompletion(t),volume:pre,store:null,action:'seal'});
    expect(ed.seal?.admission).toEqual(final.admission); expect(ed.receipts).toEqual([]);
  });
  it('LEGACY-PENDING-UNCHANGED: absent optional candidate ID stays absent; imported G7 never becomes a receipt',()=>{
    const seed=retireLegacySeed(), original=retireLegacy(seed), {candidateContainerId:_notRecorded,...pending}=original.source.pendingBootstrap!;
    const e={...original,source:{...original.source,pendingBootstrap:pending}};
    reject(seed,'legacy-import',{...e,receipt:{generation:7,owner:null}});
    const t=pass(seed,'legacy-import',e), f=pass(t,'old-retired',retireFinal(t));
    expect(f.legacy?.pendingBootstrap).toEqual(pending); expect(f.admission.generation).toBe(7); expect(f.receipts).toEqual([]); expect(f.requests).toEqual([]);
  });
  it.each(['KD-BEFORE-R','KD-ACCEPT-R','KD-REFUSE-R'])('%s: exact binding, mandatory serial settlement, new key, same allocation',trace=>{
    const s=base('candidate-reserved'), initial:A.RecordState={...s,admission:{generation:0,owner:null},active:null,receipts:[],
      launch:{...s.launch!,predecessor:null,ticket:'ticket-1'},usedKeys:[s.launch!.plan.key]};
    const t=pass(initial,'teardown',retireCapture(initial)); expect(t.slots.map(s=>s.id)).toEqual([null]);
    reject(t,'old-retired',{...retireCompletion(t),volume:{inspect:'not-found'}});
    const role=trace==='KD-ACCEPT-R'?'original':'blocker';
    const bt=pass(t,'bound',launchBinding(t,t.slots[0]!,role)); expect(bt.launch).toBeNull(); expect(bt.slots[0]?.role).toBe(role);
    // The original inert create mounted the allocated V; unlike a blocker it proves positive materialization.
    const volumeClass=role==='original'?'uninitialized':'never';
    const finish={...retireCompletion(bt),volume:vf(bt,volumeClass),store:null};
    if(role==='original') reject(bt,'old-retired',{...retireCompletion(bt),volume:vf(bt,'never'),store:null});
    reject(bt,'old-retired',{...finish,closure:{issued:['create','retry'],terminal:['create']}});
    const f=pass(bt,'old-retired',finish); expect(f.epoch).toEqual(initial.epoch); expect(f.certificate).toBeNull();
    const bootstrap={ticket:'ticket-2',previousTicket:null,runtime:'runtime-q',incarnation:'i1'};
    const reserve={...launchReserve(f),volume:vf(f,volumeClass),bootstrap,plan:plan(f,'redeploy')};
    reject(f,'reserve',{...reserve,plan:initial.launch!.plan});
    const rr=pass(f,'reserve',reserve), b=pass(rr,'bound',launchEvidence(rr,'B')), a=pass(b,'ready',launchEvidence(b,'Q'));
    const c=pass(a,'receipt',electEvidence(a,'C')), p=pass(c,'publish',launchEvidence(c,'P'));
    expect(pass(p,'old-retired',retireEvidence(p,'F')).admission.generation).toBe(1);
  });
  it('FLOOR-KEEP before Q: the actual installed ticket still matches the immutable captured launch',()=>{
    const initial=base('candidate-bound'), ticket='floor-allocated';
    const r:A.RecordState={...initial,active:null,admission:{generation:0,owner:null},receipts:[],launch:{...initial.launch!,predecessor:null,ticket}};
    const t=pass(r,'teardown',retireCapture(r)), good=retireCompletion(t), v=vf(t,'marked');
    const e={...good,volume:{...v,snapshot:{...v.snapshot,ticket}},store:{...good.store,ticket}};
    reject(t,'old-retired',{...e,volume:{...v,snapshot:{...v.snapshot,ticket:'third'}}});
    reject(t,'old-retired',{...e,store:{...e.store,ticket:'third'}});
    const f=pass(t,'old-retired',e); expect(f.certificate).toBeNull(); expect(f.history.at(-1)?.volume).toEqual(e.volume);
  });
  it('VIRGIN-ALLOCATION and PRESENT-KEEP/FULL: no erased ledger read, no new epoch from F-absent or keep',()=>{
    const seed={...base('none'),admission:{generation:0,owner:null},receipts:[]};
    for(const purpose of ['full','keep'] as const) for(const kind of ['never','uninitialized'] as const){
      const v=vf(seed,kind), begin={...retireEvidence(seed,'T0'),...retireCapture(seed,purpose),volume:v,store:null};
      if(purpose==='keep'){retireUnchanged(seed,'teardown',begin); continue;}
      const t=pass(seed,'teardown',begin), good={...retireCompletion(t),volume:vf(t,kind),store:null};
      const keep={...t,purpose:'keep' as const}; expect(pass(keep,'old-retired',good).certificate).toBeNull();
      reject(keep,'teardown',{...good,action:'seal'});
      if(kind==='never'){
        reject(t,'teardown',{...good,action:'seal'}); expect(pass(t,'old-retired',good).certificate).toBeNull();
      } else {
        reject(t,'old-retired',good); expect(pass(t,'teardown',{...good,action:'seal'}).purpose).toBe('delete');
      }
    }
  });
});

// Some guarded cells need a different purpose/checkpoint from the phase's default seed.
function enabledCell(phase:A.Phase, rule:string): A.RecordState {
  const r = base(phase);
  if (rule === 'L') { const s = retireLegacySeed(); return phase === 'none' ? s : pass(s,'legacy-import',retireLegacy(s)); }
  if (rule === 'BT') return {...r,active:null,purpose:'keep',slots:[...r.slots,{plan:plan(r,'unbound'),id:null,role:'original'}]};
  if (rule === 'OD') return {...r,active:null,purpose:'handoff'};
  if (phase === 'activating' && (rule === 'P' || rule === 'J')) return pass(r,'receipt',electEvidence(r,'C'));
  return r;
}
it.each(matrix.filter(c=>c.rule !== 'X' && c.rule !== 'U'))('guarded witness $phase × $kind = $rule', ({phase,kind,rule}) => {
  const r = enabledCell(phase,rule);
  const e = ['R','B','BT','Q','J','P'].includes(rule) ? launchEvidence(r,rule) : ['C','D'].includes(rule) ? electEvidence(r,rule) : retireEvidence(r,rule);
  if (rule === 'OD') { retireUnchanged(r,kind,e); return; }
  const next = pass(r,kind,e);
  const destination: Record<string,A.Phase> = { R:'candidate-reserved', B:'candidate-bound', BT:'retiring', Q:'activating', J:'activating', C:phase,
    P:'retiring',D:'candidate-reserved',F:'active',T:'retiring',T0:'retiring',O:'retiring',O0:'none',L:'retiring' };
  expect(next.phase).toBe(destination[rule]);
});

it('GUARD-ORDER: stale B before duplicate, current full B before X, changed ID and superseded E refuse', () => {
  const r = base('candidate-reserved'), proof = launchEvidence(r,'B'), old = env(r,'bound',proof), bound = pass(r,'bound',proof);
  expect(step(bound,old)).toEqual({status:'REJECT',record:bound,intents:[]});
  expect(apply(bound,'bound',proof)).toEqual({status:'UNCHANGED',record:bound,intents:[]});
  const refreshed = launchBinding(bound,{plan:bound.launch!.plan,id:bound.launch!.id,role:'original'});
  expect(apply(bound,'bound',refreshed)).toEqual({status:'UNCHANGED',record:bound,intents:[]});
  reject(bound,'bound',launchBinding(bound,{plan:bound.launch!.plan,id:'other',role:'original'}));
  const newer = pass(bound,'teardown',retireCapture(bound));
  expect(step(newer,env(bound,'bound',proof))).toEqual({status:'REJECT',record:newer,intents:[]});
});
it('THREE-DEPLOYS: monotone generation, immutable issued requests and no retirement of the selected owner across cycles', () => {
  let r = base(); const issued: A.Request[] = [];
  for (let i=1; i<=3; i++) {
    const predecessor = r.active!, floor = r.admission.generation, start = r;
    const proposal = { ...launchReserve(r),plan:plan(r,`cycle-${i}`) };
    reject(r,'reserve',{...proposal,checkpoint:{ ...r.admission,generation:floor-1 }});
    r = pass(r,'reserve',proposal); expect(r.launch!.predecessor).toEqual(predecessor);
    r = pass(r,'bound',launchBinding(r,{plan:r.launch!.plan,id:`q-${i}`,role:'original'}));
    r = pass(r,'ready',launchEvidence(r,'Q')); issued.push(r.request!);
    for (const phase of [start,r]) expect(apply(phase,'receipt-unknown')).toEqual({ status:'UNCHANGED',record:phase,intents:[] });
    reject(r,'candidate-dead',{death:{state:'timeout'}}); expect(r.active).toEqual(predecessor);
    r = pass(r,'receipt',electEvidence(r,'C')); expect(r.admission.generation).toBe(floor+1);
    r = pass(r,'publish',launchEvidence(r,'P')); expect(r.slots.map(s=>s.id)).toContain(predecessor.id);
    expect(r.slots.map(s=>s.id)).not.toContain(r.active!.id);
    reject(r,'old-retired',{...retireCompletion(r),serving:null});
    r = pass(r,'old-retired',retireCompletion(r)); expect(r.phase).toBe('active');
    for (const k of issued) { expect(r.requests).toContainEqual(k); expect(r.receipts).toContainEqual(electRow(k)); }
  }
});

it('RESERVE-EXACT / NO-REGRESSION: G9 cannot adopt predecessor7 or an equal conflicting owner; activating/retiring G10 never restore G7', () => {
  const old = base(), row8 = electRow(electRestart(old.admission,'i2'));
  const row9 = electRow(electRestart({generation:8,owner:row8.request.target},'i3'));
  const active = pass(old,'receipt',electReceipt(old,[row8,row9],old.receipts.at(-1)!)), proposal = launchReserve(active);
  const wrong = {...active.active!,id:'unrelated'};
  for (const patch of [{checkpoint:old.admission},{checkpoint:{generation:9,owner:wrong}}, {predecessor:wrong},
    {predecessor:null,bootstrap:{ticket:'dropped-predecessor',runtime:'r',incarnation:'i',previousTicket:null}}]) reject(active,'reserve',{...proposal,...patch});
  const rr = pass(active,'reserve',proposal), b = pass(rr,'bound',launchEvidence(rr,'B')), a = pass(b,'ready',launchEvidence(b,'Q'));
  const c = pass(a,'receipt',electEvidence(a,'C')), p = pass(c,'publish',launchEvidence(c,'P'));
  for (const current of [c,p]) {
    expect(current.admission.generation).toBe(10);
    const dead = electDeath(current);
    reject(current,'candidate-dead',{...dead,mode:'abort',serving:live(old,old.active),store:{...dead.store,admission:old.admission,upper:old.admission}});
    reject(current,'receipt',electReceipt(current,[old.receipts[0]!],old.receipts[0]!));
    const forward = pass(current,'candidate-dead',dead); expect(forward.admission).toEqual(current.admission);
  }
});
it.each(['keep','full'] as const)('TEARDOWN-COMMIT to completion (%s): settle before seal or F; dead boot receipt never publishes', purpose => {
  const a=base('activating'), k=a.request!, t=pass(a,'teardown',retireCapture(a,purpose));
  const observed=electReceipt(t,[electRow(k)],k), finish=purpose==='keep'?'old-retired':'teardown';
  reject(t,finish,{...retireCompletion(t),action:'seal',store:observed.store});
  const c=pass(t,'receipt',observed); expect(c.active).toBeNull(); expect(c.requests).toContainEqual(k); expect(c.admission.generation).toBe(8);
  const settled=pass(c,finish,{...retireCompletion(c),action:'seal'});
  const tombstone=purpose==='full'?pass(settled,'old-retired',retireDelete(settled)):settled;
  expect(tombstone.phase).toBe('none'); expect(tombstone.admission).toEqual(c.admission); expect(tombstone.requests).toContainEqual(k);
});

// R01b witnesses (review #3955). Each pins a guard that a deletion or widening would otherwise leave green.
describe('R01b exact keys, X cells, envelope and named retained traces', () => {
  const exact: [string, () => void][] = [
    ['receipt row', () => { const a = base('activating'); reject(a,'receipt',electReceipt(a,[{...electRow(a.request!),forged:'publish-now'} as A.Receipt])); }],
    ['restart target', () => { const r = base(), k = electRestart(r.admission,'i2');
      reject(r,'receipt',electReceipt(r,[electRow({...k,target:{...k.target,lease:'forged'}})],r.receipts.at(-1)!)); }],
    ['R plan', () => { const r = base(), e = launchReserve(r); reject(r,'reserve',{...e,plan:{...e.plan,extra:'not-in-schema'}}); }],
    ['Q request', () => { const b = base('candidate-bound'), q = launchPrepared(b); reject(b,'ready',{...q,request:{...q.request,extra:'not-in-schema'}}); }],
    ['observed legacy admission', () => { const seed = retireLegacySeed(), e = retireLegacy(seed);
      reject(seed,'legacy-import',{...e,observation:{...e.observation,admission:{...e.observation.admission,extra:'not-in-schema'}}}); }],
    ['record launch/slot/receipt/boot/epoch/admission', () => { const a = base('activating'), r = base();
      for (const record of [{...a,launch:{...a.launch!,extra:'x'}},{...r,slots:[{plan:plan(r,'s'),id:null,role:'original' as const,extra:'x'}]},
        {...a,receipts:[{...a.receipts[0]!,extra:'x'}]},{...r,active:{...r.active!,extra:'x'}},{...r,epoch:{...r.epoch,extra:'x'}},{...r,admission:{...r.admission,extra:'x'}}])
        expect(step(record as A.RecordState,env(record as A.RecordState,'receipt-unknown'))).toEqual({status:'REJECT',record,intents:[]}); }],
  ];
  it.each(exact)('EXACT-KEYS: an extra field in the %s is never persisted', (_name, run) => run());
  // Every X coordinate gets the evidence of each rule its event takes elsewhere; none of it may be routed.
  const near: Record<A.Kind, string[]> = { reserve:['R'], bound:['B','BT'], ready:['Q','J'], receipt:['C'], publish:['P'], 'receipt-unknown':[],
    'candidate-dead':['D'], 'old-retired':['F'], teardown:['T','T0'], 'ordinary-redeploy-over-managed':['O','O0','OD'], 'legacy-import':['L'] };
  it.each(matrix.filter(c => c.rule === 'X'))('X cell $phase × $kind rejects nearest-rule evidence', ({phase,kind}) => {
    let seeded = 0;
    for (const rule of near[kind]) for (const r of [base(phase),enabledCell(phase,rule)].filter(x => x.phase === phase)) {
      // A donor that names the admitted owner as active lets D evidence exist for a phase with no selected boot.
      for (const donor of [r,{...r,active:r.active ?? r.admission.owner}]) {
        let e: A.Fact;
        try { e = ['R','B','BT','Q','J','P'].includes(rule) ? launchEvidence(donor,rule) : ['C','D'].includes(rule) ? electEvidence(donor,rule) : retireEvidence(donor,rule); }
        catch { continue; }
        seeded++; reject(r,kind,e);
      }
    }
    expect(seeded).toBeGreaterThan(0);
  });
  // F, D and R depend on the envelope guard alone; Q/J also check their own pass and are kept as negatives.
  it('ENVELOPE-NESTED-PASS: a stale nested live proof refuses R, F, D, Q and J', () => {
    const a = base(), reserve = launchReserve(a);
    reject(a,'reserve',{...reserve,serving:{...reserve.serving!,pass:'stale-pass'}});
    const f = base('retiring'), good = retireCompletion(f);
    reject(f,'old-retired',{...good,serving:{...good.serving!,pass:'stale-pass'}});
    const d = base('activating'), abort = electDeath(d,'abort');
    reject(d,'candidate-dead',{...abort,serving:{...abort.serving!,pass:'stale-pass'}});
    const b = base('candidate-bound'), q = launchPrepared(b), c = pass(base(),'ready',launchPrepared(base(),true)), j = launchPrepared(pass(c,'receipt',electEvidence(c,'C')),true);
    const jr = pass(c,'receipt',electEvidence(c,'C'));
    for (const field of ['before','after','prepared'] as const) {
      reject(b,'ready',{...q,[field]:{...q[field],pass:'stale-pass'}});
      reject(jr,'ready',{...j,[field]:{...j[field],pass:'stale-pass'}});
    }
    reject(jr,'ready',{...j,excluded:{...j.excluded!,pass:'stale-pass'}});
  });
  it.each(['candidate-bound','activating'] as const)('SAME-PORT-UNKNOWN (%s): abort needs actual p serving; forward keeps exact p', phase => {
    const r = base(phase), p = r.admission.owner!;
    expect(r.launch!.plan.port).toBe(p.plan.port);
    const abort = electDeath(r,'abort'), l = live(r,p);
    for (const serving of [null, {...l,lease:{...l.lease,state:'stopped'}}, {...l,route:{...l.route,health:'unknown'}}, live(r,{...p,incarnation:'stopped'})])
      reject(r,'candidate-dead',{...abort,serving});
    expect(pass(r,'candidate-dead',abort).active).toEqual(p);
    const f = pass(r,'candidate-dead',electDeath(r,'forward'));
    expect(f.active).toEqual(p); expect(f.launch!.predecessor).toEqual(p); expect(f.admission).toEqual(r.admission);
    expect(f.launch!.predecessor!.plan.imageDigest).toBe(p.plan.imageDigest);
    expect(f.slots.some(s => s.id === p.id || s.plan.key === p.plan.key)).toBe(false);
    expect(f.slots.map(s => s.id)).toEqual([r.launch!.id]);
  });
  it('LEGACY-T-FLOOR: import at 7, refresh to 9, only the final floor equality retires before T', () => {
    const seed = retireLegacySeed(), imported = pass(seed,'legacy-import',retireLegacy(seed,true,7));
    expect(imported.admission.generation).toBe(7);
    reject(imported,'teardown',retireCapture(imported,'full')); reject(imported,'teardown',retireCapture(imported,'keep'));
    const {discharge:_none,...refresh} = retireFinal(imported,9), floor = pass(imported,'legacy-import',refresh);
    expect(floor.admission.generation).toBe(9); expect(floor.history.at(-1)).toMatchObject({kind:'legacy-floor'});
    reject(floor,'legacy-import',retireFinal(floor,8)); reject(floor,'teardown',retireCapture(floor,'full'));
    reject(floor,'old-retired',{...retireFinal(floor),observation:{...retireFinal(floor).observation,admission:imported.admission}});
    reject(floor,'old-retired',retireFinal(floor,10));
    const done = pass(floor,'old-retired',retireFinal(floor)); expect(done.phase).toBe('none'); expect(done.admission).toEqual(floor.admission);
    expect(done.receipts).toEqual([]); expect(done.requests).toEqual([]);
  });
});
it('OWNED-DAG: a small shared acyclic evidence graph decodes and compares once per node instead of once per path', () => {
  const dag = (leaf: number) => { let node: A.Fact = { leaf }; for (let i = 0; i < 40; i++) node = { left: node, right: node }; return node; };
  const r = base();
  expect(apply(r,'receipt-unknown',{ dag: dag(1) })).toEqual({ status:'UNCHANGED', record:r, intents:[] });
  const seen = { ...r, last: { kind: 'receipt-unknown' as const, evidence: { dag: dag(1), y: 1 } } };
  expect(apply(seen,'receipt-unknown',{ dag: dag(1), y: 1 })).toEqual({ status:'UNCHANGED', record:seen, intents:[] });
  expect(apply(seen,'receipt-unknown',{ dag: dag(1), y: 2 })).toEqual({ status:'UNCHANGED', record:seen, intents:[] });
});

// R01c witnesses (reviews #4140 on R01b and #4141 on R02). Each pins a guard a deletion or widening would leave green.
describe('R01c observation keys, donor-seeded X cells, combined stale pass, same-port start and sorted import', () => {
  const evidenceFor = (r: A.RecordState, rule: string): A.Fact =>
    ['R','B','BT','Q','J','P'].includes(rule) ? launchEvidence(r,rule) : ['C','D'].includes(rule) ? electEvidence(r,rule) : retireEvidence(r,rule);
  // The honest import path, through to the fresh request Q issues and its receipt C.
  function importThenDeploy(final: (done: A.RecordState) => A.Fact) {
    const seed = retireLegacySeed(), imported = pass(seed,'legacy-import',retireLegacy(seed,false,9));
    const done = pass(imported,'old-retired',final(imported));
    const volume = {...vf(done),kind:'legacy-present',origin:{allocation:done.epoch,source:'post-cut-legacy-mount-inspection',digest:done.legacy!.digest,
      slots:imported.slots},snapshot:{source:'legacy-unledgered-read',digest:done.legacy!.digest,admission:done.admission}};
    const rr = pass(done,'reserve',{...launchReserve(done),volume,store:null}), b = pass(rr,'bound',launchEvidence(rr,'B'));
    const a = pass(b,'ready',{...launchPrepared(b),volume:{...volume,...proofSubject(b),closure:cf(b)},store:null});
    return { imported, a };
  }
  it('EXACT-KEYS: an L or F observation with an extra key REJECTs; a forged `absent` never settles a later fresh request', () => {
    const seed = retireLegacySeed(), e = retireLegacy(seed);
    reject(seed,'legacy-import',{...e,observation:{...e.observation,absent:[]}});
    reject(seed,'legacy-import',{...e,observation:{...e.observation,extra:'not-in-schema'}});
    const imported = pass(seed,'legacy-import',e), {discharge:_none,...refresh} = retireFinal(imported,9);
    reject(imported,'legacy-import',{...refresh,observation:{...refresh.observation,extra:'not-in-schema'}});
    // The honest path issues exactly this fresh request; a forged final F that names it `absent` must not be accepted.
    const honest = importThenDeploy(retireFinal), k = honest.a.request!;
    const forged = (r: A.RecordState) => { const f = retireFinal(r); return {...f,observation:{...f.observation,absent:[k]}}; };
    reject(honest.imported,'old-retired',forged(honest.imported));
    reject(honest.imported,'old-retired',{...retireFinal(honest.imported),observation:{...retireFinal(honest.imported).observation,extra:'x'}});
    expect(pass(honest.a,'receipt',electEvidence(honest.a,'C')).admission.generation).toBe(10);
    // A record persisted before R01c stored the observation whole; its forged `absent` still settles nothing.
    const history = honest.a.history.map(h => h.kind === 'retirement-complete' && h.purpose === 'import' ? {...h,disposition:{absent:[k]}} : h);
    expect(history.some(h => h.kind === 'retirement-complete' && h.purpose === 'import')).toBe(true);
    const old = {...honest.a,history}; expect(pass(old,'receipt',electEvidence(old,'C')).admission.generation).toBe(10);
  });
  it('the import F disposition is reducer-built: a retirement-complete import never carries observation keys into authority', () => {
    const { imported } = importThenDeploy(retireFinal), f = retireFinal(imported), done = pass(imported,'old-retired',f);
    const disposition = done.history.at(-1)!.disposition as A.Fact;
    expect(disposition).toEqual({kind:'legacy-observed',admission:done.admission});
  });
  // For every X cell, every rule its event takes elsewhere, and every donor phase where that rule is enabled, the donor's
  // own accepted evidence is replayed with only the phase changed: a routed X cell would accept it.
  const near: Record<A.Kind, string[]> = { reserve:['R'], bound:['B','BT'], ready:['Q','J'], receipt:['C'], publish:['P'], 'receipt-unknown':[],
    'candidate-dead':['D'], 'old-retired':['F'], teardown:['T','T0'], 'ordinary-redeploy-over-managed':['O','O0','OD'], 'legacy-import':['L'] };
  it.each(matrix.filter(c => c.rule === 'X'))('X cell $phase × $kind rejects every donor phase evidence', ({phase,kind,j}) => {
    let seeded = 0;
    for (const rule of near[kind]) for (const donorPhase of phases.filter(d => table[d][j] === rule)) {
      const d = enabledCell(donorPhase,rule), e = evidenceFor(d,rule), out = apply(d,kind,e);
      expect(out.status, `${donorPhase}/${rule}`).toBe(rule === 'OD' ? 'UNCHANGED' : 'ACCEPT');
      seeded++; reject({...d,phase},kind,e);
    }
    expect(seeded).toBeGreaterThan(0);
  });
  it('ENVELOPE-NESTED-PASS combined: before AND after stale together refuse q, j and jr', () => {
    const b = base('candidate-bound'), q = launchPrepared(b), c = pass(base(),'ready',launchPrepared(base(),true));
    const jr = pass(c,'receipt',electEvidence(c,'C')), j = launchPrepared(jr,true), r = base(), jj = launchPrepared(r,true);
    const stale = (x: A.Fact) => ({...x,before:{...(x.before as A.Fact),pass:'stale-pass'},after:{...(x.after as A.Fact),pass:'stale-pass'}});
    reject(b,'ready',stale(q)); reject(jr,'ready',stale(j)); reject(r,'ready',stale(jj));
    expect(apply(b,'ready',q).status).toBe('ACCEPT'); expect(apply(jr,'ready',j).status).toBe('ACCEPT'); expect(apply(r,'ready',jj).status).toBe('ACCEPT');
  });
  it('SAME-PORT-UNKNOWN residual: the same-port start needs exactly p stopped-restart-excluded, and no verb targets p', () => {
    const r = base('candidate-bound'), p = r.launch!.predecessor!, start = proofStart(r), barrier = proofBarrier(r);
    expect(p.plan.port).toBe(r.launch!.plan.port);
    expect(proofResidual(r,start,barrier)).toHaveLength(1);
    for (const posture of [{...start.posture,predecessor:null},{...start.posture,predecessor:{...p,id:'other'}},
      {...start.posture,predecessor:{...p,incarnation:'other'}},{...start.posture,retainedPolicy:'running'},{...start.posture,retainedPolicy:null}])
      expect(proofResidual(r,{...start,posture},barrier)).toEqual([]);
    for (const verb of ['create','start','activate','stop-replacement','exclude-replacement-restart','delete-volume','ordinary-run'])
      expect(proofResidual(r,{...start,verb,key:p.plan.key,target:p},barrier)).toEqual([]);
  });
  it('EXACT-KEYS: an extra key in a T0 holder slot, an L holder slot or slot.plan REJECTs', () => {
    const r = base('none'), held: A.Slot = {plan:plan(r,'held'),id:'held-id',role:'original'};
    const t0 = (slot: unknown) => ({...retireEvidence(r,'T0'),inventory:retireInventory(r,[slot as A.Slot])});
    expect(apply(r,'teardown',t0(held)).status).toBe('ACCEPT');
    reject(r,'teardown',t0({...held,extra:'x'})); reject(r,'teardown',t0({...held,plan:{...held.plan,extra:'x'}}));
    const seed = retireLegacySeed(), e = retireLegacy(seed), holder = e.inventory.holders[0]!;
    const legacy = (slot: unknown) => ({...e,inventory:{...e.inventory,holders:[{...holder,slot},...e.inventory.holders.slice(1)]}});
    expect(apply(seed,'legacy-import',legacy(holder.slot)).status).toBe('ACCEPT');
    reject(seed,'legacy-import',legacy({...holder.slot,extra:'x'})); reject(seed,'legacy-import',legacy({...holder.slot,plan:{...holder.slot.plan,extra:'x'}}));
  });
  it('EXACT-KEYS: an extra top-level record key REJECTs', () => {
    const r = {...base(),extra:'x'} as A.RecordState;
    expect(step(r,env(r,'receipt-unknown'))).toEqual({status:'REJECT',record:r,intents:[]});
  });
  it('IMPORT-SORTED: holders in descending key order import with slots and used keys in ascending plan.key order', () => {
    const seed = retireLegacySeed(), e = retireLegacy(seed), holders = [...e.inventory.holders].reverse();
    expect(holders.map(h => h.slot.plan.key)).toEqual(['old-q','old-p']);
    const imported = pass(seed,'legacy-import',{...e,inventory:{...e.inventory,holders}});
    expect(imported.slots.map(s => s.plan.key)).toEqual(['old-p','old-q']); expect(imported.usedKeys).toEqual(['old-p','old-q']);
  });
});
