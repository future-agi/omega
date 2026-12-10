// Measurement support only. No cloud launcher or network implementation lives here.
import fs from 'node:fs';
import {outputPath} from './stock-paths.mjs';
import {validateStockBuild} from './stock-provenance.mjs';
import {prepareScopes,rowScopes} from './store-scope.mjs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
export const KIT = path.dirname(fileURLToPath(import.meta.url));
export const load = p => JSON.parse(fs.readFileSync(p, 'utf8'));
export const hash = b => createHash('sha256').update(b).digest('hex');
export function hashFile(p) {const h=createHash('sha256'),fd=fs.openSync(p,'r'),buffer=Buffer.allocUnsafe(65536);try{let n;while((n=fs.readSync(fd,buffer,0,buffer.length,null))>0)h.update(buffer.subarray(0,n));}finally{fs.closeSync(fd);}return h.digest('hex');}
export function originalManifest(root) {const files=[];function visit(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())visit(p);else if(e.isFile())files.push(path.relative(root,p).split(path.sep).join('/'));else throw Error('ORIGINAL_LINK_REFUSED');}}visit(root);return files.sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))).map(p=>({path:p,sha256:hashFile(path.join(root,p))}));}
export const mono = () => Number(process.hrtime.bigint()) / 1e6;
export const pause = ms => new Promise(r => setTimeout(r, ms));
export const write = (p, x) => fs.writeFileSync(p, JSON.stringify(x, null, 2) + '\n', {flag:'wx'});
export function args() {
  const a = {};
  for (let i=2; i<process.argv.length; i+=2) {
    if (!process.argv[i].startsWith('--') || process.argv[i+1] === undefined) throw Error('KEY_VALUE_ARG_REQUIRED');
    a[process.argv[i].slice(2)] = process.argv[i+1];
  }
  return a;
}
export function fresh(p) {
  const absolute = outputPath(p);
  fs.mkdirSync(absolute); return absolute;
}
export async function api(tree, module) {
  return import(pathToFileURL(path.join(tree, 'packages/core/dist', module + '.js')).href);
}
export function errorValue(e) { return {name:e?.name ?? 'Error', code:e?.code ?? null, message:String(e?.message ?? e), decision:e?.decision ?? null}; }
export function begin(experiment, a, schedule, extraRegistration = {}) {
  if (!['SMOKE', 'MEASUREMENT'].includes(a.mode)) throw Error('MODE_REQUIRED');
  if (!/^[a-f0-9]{40}$/.test(a['candidate-sha'] ?? '')) throw Error('EXACT_CANDIDATE_SHA_REQUIRED');
  const receipt = load(a['build-receipt']);
  if (receipt.candidate_sha !== a['candidate-sha'] || path.resolve(receipt.tree) !== path.resolve(a['candidate-tree'])) throw Error('BUILD_COORDINATE_MISMATCH');
  if (!Array.isArray(receipt.entry_files) || !receipt.entry_files.length) throw Error('BUILD_ENTRY_HASHES_REQUIRED');
  for(const name of ['harness-os-runtime','harness-os-promotion-kernel','releases','harness-os-artifact-fs'])if(!receipt.entry_files.some(f=>f.path==='packages/core/dist/'+name+'.js'))throw Error('REQUIRED_BUILD_ENTRY_MISSING');
  for (const f of receipt.entry_files) {
    if (!/^packages\/core\/dist\/[a-z0-9/-]+\.js$/.test(f.path) || hashFile(path.join(receipt.tree,f.path)) !== f.sha256) throw Error('BUILD_ENTRY_DIGEST_MISMATCH');
  }
  const stock=receipt.schema==='architecture-stock-build-observation/v1';
  if(stock)validateStockBuild(a,receipt,experiment);
  if (a.mode === 'MEASUREMENT' && !stock) {
    const admission = load(a.admission);
    if (admission.candidate_sha !== a['candidate-sha'] || admission.candidate_label !== 'RC2-c2' || admission.experiment !== experiment || admission.status !== 'ADMITTED_OFFLINE' || admission.model_cost_usd !== 0 || !admission.accepted_runtime_receipt || !admission.final_configuration_review) throw Error('MEASUREMENT_ADMISSION_REQUIRED');
    if (!receipt.source_receipt || !receipt.dependency_receipt || !receipt.artifact_receipt) throw Error('EXACT_BUILD_PROVENANCE_REQUIRED');
    if(experiment==='ARCH-03' && admission.composed_queue_visibility_ms!==30000)throw Error('FINAL_QUEUE_DEFAULT_NOT_CONFIRMED');
  }
  const storeScope=prepareScopes(a,receipt);
  const out=fresh(a.out); fs.mkdirSync(path.join(out,'originals'));
  const kit_files=fs.readdirSync(KIT).filter(p=>/\.(mjs|py)$/.test(p)||['fixtures.json','oracle.json','preregistration.json','results-schema.json','backend-contract.json','durability-input-contract.json','paper-summary-template.json'].includes(p)).sort().map(p=>({path:p,sha256:hashFile(path.join(KIT,p))}));
  const reg={store_scope:storeScope,kit_files,backend_defaults:load(path.join(KIT,'backend-contract.json')),schema:'architecture-registration/v1',experiment,mode:a.mode,candidate_sha:a['candidate-sha'],build_receipt:a['build-receipt'],build_receipt_sha256:hashFile(a['build-receipt']),schedule,fixture_sha256:hashFile(path.join(KIT,'fixtures.json')),oracle_sha256:hashFile(path.join(KIT,'oracle.json')),started_at:new Date().toISOString(),evidence_class:a.mode==='SMOKE'?'SMOKE_NOT_A_RESULT':'SYNTHETIC_SYSTEMS_MEASUREMENT',...extraRegistration};
  write(path.join(out,'registration.json'),reg);
  fs.writeFileSync(path.join(out,'rows.jsonl'),'',{flag:'wx'});
  return {out,reg,a,scopeFor:row=>rowScopes(experiment,row,storeScope),rows:0,emit(row) {
    if (!schedule.some(x=>x.id===row.id)) throw Error('UNREGISTERED_ROW');
    fs.appendFileSync(path.join(out,'rows.jsonl'),JSON.stringify({experiment,mode:a.mode,candidate_sha:a['candidate-sha'],...row,store_scope:rowScopes(experiment,row,storeScope),receipt:'receipt.json'})+'\n'); this.rows++;
  },finish(extra={}) {
    write(path.join(out,'receipt.json'),{schema:'architecture-run-receipt/v1',experiment,mode:a.mode,candidate_sha:a['candidate-sha'],registration_sha256:hashFile(path.join(out,'registration.json')),raw_rows_sha256:hashFile(path.join(out,'rows.jsonl')),scheduled:schedule.length,recorded:this.rows,ended_at:new Date().toISOString(),model_calls:0,originals:originalManifest(path.join(out,'originals')),...extra});
  }};
}
// Each direct child owns a fresh process group; a timeout also kills its local-command descendants.
export function killGroup(p,signal='SIGKILL') {if(!p.pid)return;try{process.kill(-p.pid,signal);}catch(e){if(e.code!=='ESRCH')throw e;}}
export function child(script, argv, out, prefix, timeoutMs=60000, onMessage=undefined) {
  const stdout=fs.openSync(path.join(out,prefix+'.stdout'),'wx'), stderr=fs.openSync(path.join(out,prefix+'.stderr'),'wx');
  const started=mono();
  const p=spawn(process.execPath,['--max-old-space-size=768',path.join(KIT,script),...argv],{cwd:KIT,detached:true,env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',LANG:'C.UTF-8',TZ:'UTC'},stdio:['ignore',stdout,stderr,'ipc']});
  fs.closeSync(stdout);fs.closeSync(stderr);
  let timedOut=false,readyAt=null;
  const timer=setTimeout(()=>{timedOut=true;killGroup(p);},timeoutMs);
  p.on('message',m=>{if(m?.type==='READY'&&readyAt===null)readyAt=mono();if(onMessage)onMessage(m,p);});
  return new Promise(resolve=>{
    let launchError;
    p.on('error',e=>{launchError=errorValue(e);});
    p.on('close',(code,signal)=>{clearTimeout(timer);const terminal={pid:p.pid??null,process_group:p.pid??null,code,signal,timed_out:timedOut,elapsed_ms:mono()-started,started_parent_mono_ms:started,ready_parent_mono_ms:readyAt,process_to_ready_ms:readyAt===null?null:readyAt-started,launch_error:launchError??null};write(path.join(out,prefix+'.terminal.json'),terminal);resolve(terminal);});
  });
}
export function bytes(root) {
  if(!fs.existsSync(root))return 0;
  let n=0;for(const e of fs.readdirSync(root,{withFileTypes:true})) {const p=path.join(root,e.name);if(e.isDirectory())n+=bytes(p);else if(e.isFile())n+=fs.statSync(p).size;else throw Error('UNEXPECTED_OUTPUT_LINK');}return n;
}
export function snapshot(os,eventId) {
  return {memory:os.memory.list(),tier:eventId?os.memory.effectiveTier(eventId)??null:null,ledger:os.promotion.ledger.list(),memory_chain:os.memory.verifyChain(),ledger_chain:os.promotion.ledger.verifyChain(),processes:os.processes.listProcesses(),queue:os.workQueue.list()};
}
export function jsonl(p) {
  return fs.existsSync(p)?fs.readFileSync(p,'utf8').split('\n').filter(Boolean).map(JSON.parse):[];
}
