// Store identities come from sourceStores; qualification is a separate runtime input.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {sourceStores} from './store-source.mjs';
export const LIMITATION='File-backed JSON stores are subject to the durable-1 class issue unless the measured class is in the fixed list at that candidate SHA and a qualified fix with a passing race test is supplied at run time.';
const hash=b=>createHash('sha256').update(b).digest('hex');
function input(p) {if(!p)throw Error('DURABILITY_RUNTIME_INPUT_REQUIRED');const bytes=fs.readFileSync(p);return {path:p,sha256:hash(bytes),value:JSON.parse(bytes)};}
export function fixedEntries(value,out=[]) {
  if(Array.isArray(value))for(const v of value)fixedEntries(v,out);
  else if(value&&typeof value==='object') {
    // Deliberately never mine narrative fixOutline/fixIdea, SAFE verdicts, or absence from triage.
    if(value.status==='FIXED'&&value.race_test_status==='PASS'&&value.store_class&&value.source_path&&/^[a-f0-9]{40}$/.test(value.candidate_sha??'')&&/^[a-f0-9]{40}$/.test(value.fix_commit??'')&&value.race_test_receipt)out.push(value);
    for(const v of Object.values(value))if(v&&typeof v==='object')fixedEntries(v,out);
  }return out;
}
export function qualification(store,fixed,flags,sha) {
  const matching=x=>x.store_class===store.store_class&&x.source_path===store.source_path&&x.candidate_sha===sha;
  const evidence=fixed.filter(matching),claims=flags.stores.filter(matching);
  return flags.qualified_fix===true&&evidence.length===1&&claims.length===1&&claims[0].qualified_fix===true&&claims[0].race_test_status==='PASS'&&claims[0].fix_commit===evidence[0].fix_commit&&claims[0].race_test_receipt===evidence[0].race_test_receipt;
}
export function prepareScopes(a,receipt) {
  const triage=[input(a['filestore-triage-r1']),input(a['filestore-triage-r2'])],flag=input(a['qualified-fixes']);
  if(flag.value.candidate_sha!==a['candidate-sha']||typeof flag.value.qualified_fix!=='boolean'||!Array.isArray(flag.value.stores))throw Error('QUALIFIED_FIX_INPUT_INVALID');
  const fixed=triage.flatMap(x=>fixedEntries(x.value));
  const persisted=sourceStores(a['candidate-tree'],a['candidate-sha'],receipt,true);
  const volatile=sourceStores(a['candidate-tree'],a['candidate-sha'],receipt,false);
  function qualify(s) {const qualified_fix=qualification(s,fixed,flag.value,a['candidate-sha']);return {...s,qualified_fix,fixed_list_match:fixed.some(x=>x.store_class===s.store_class&&x.source_path===s.source_path&&x.candidate_sha===a['candidate-sha']),limitation:s.backend==='File JSON'&&!qualified_fix?LIMITATION:null};}
  return {schema:'architecture-store-scope/v1',candidate_sha:a['candidate-sha'],limitation_line:LIMITATION,
    triage_inputs:triage,qualified_fix_input:flag,fixed_entries:fixed,
    persisted:persisted.stores.map(qualify),volatile:volatile.stores.map(qualify),pure:qualify(persisted.pure),
    source_files:[...new Map([...persisted.source_files,...volatile.source_files].map(x=>[x.path,x])).values()],
    writer_count_semantics:'Peak overlapping candidate writer processes per isolated store root, from retained parent terminal spans. Initial/reload/recovery phases are sequential; parallel trials use different roots. Zero means no started writer evidenced, not a durability result.',
    registration_notes:'ARCH-03 exercises single-writer process restarts only, with up to four disjoint trial roots. No concurrent writers/pollers share a measured store. No host/power-loss durability, automatic recovery, or exactly-once guarantee is established. Registered arms, N, endpoints and tests are unchanged.'};
}
function peakWriters(row) {
  const terminals=[row.terminal,row.reload_terminal,row.initial_terminal,row.recovery_terminal].filter(t=>t&&Number.isInteger(t.pid)&&t.pid>0);
  const events=[];
  for(const t of terminals) {
    if(!Number.isFinite(t.started_parent_mono_ms)||!Number.isFinite(t.elapsed_ms)||t.elapsed_ms<0)throw Error('WRITER_INTERVAL_REQUIRED');
    events.push([t.started_parent_mono_ms,1],[t.started_parent_mono_ms+t.elapsed_ms,-1]);
  }
  events.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);let active=0,peak=0;
  for(const [,delta] of events){active+=delta;peak=Math.max(peak,active);}
  if(peak>1)throw Error('REGISTERED_SINGLE_WRITER_VIOLATION');
  return peak;
}
export function rowScopes(experiment,row,scope) {
  const pure=experiment==='ARCH-01'&&row.kind==='policy';
  const candidates=pure?[scope.pure]:(experiment==='ARCH-03'&&row.arm==='V'?scope.volatile:scope.persisted);
  const roles=experiment==='ARCH-01'?['memory','promotion']:experiment==='ARCH-02'?['promotion']:['memory','promotion','processes','queue','artifact'];
  const writer_count=pure?0:peakWriters(row);
  return measuredScopes(candidates.filter(s=>pure||roles.includes(s.role)),writer_count,pure,pure?'pure policy function; no store is exercised':'retained per-root process intervals');
}

function measuredScopes(stores,writer_count,pure,basis) {
  return stores.map(s=>({...s,writer_count,
    writer_mode:pure?'no-store':writer_count===0?'no-writer-observed':writer_count===1?'single-writer':'concurrent',
    writer_count_basis:basis,persistence_measured:!pure&&writer_count>0&&s.backend!=='in-memory',
    registered_max_writers_per_root:pure?0:1}));
}
export function operationScopes(stores,starts,root) {
  // Data is read back from retained entry records, not inferred from process.pid or a literal.
  if(!Array.isArray(starts)||!starts.length)throw Error('WORKER_START_EVIDENCE_REQUIRED');
  for(const s of starts)if(s.schema!=='architecture-overhead-start/v1'||s.root!==root||!Number.isInteger(s.pid)||s.pid<=0||!Number.isFinite(s.started_mono_ms))throw Error('WORKER_START_EVIDENCE_INVALID');
  const writer_count=new Set(starts.map(s=>s.pid)).size;
  if(writer_count>1)throw Error('REGISTERED_SINGLE_WRITER_VIOLATION');
  return measuredScopes(stores,writer_count,false,'retained worker.started.json process-entry records per isolated root; parent terminal spans bind rows.jsonl');
}
