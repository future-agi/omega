// Data-only scorer: never imports or calls candidate policy, queue or artifact APIs.
import fs from 'node:fs';
import path from 'node:path';
import {hash,load,write,jsonl} from './common.mjs';
import {recoveryLinks} from './recovery-links.mjs';
function canonical(x) {if(Array.isArray(x))return x.map(canonical);if(x&&typeof x==='object')return Object.fromEntries(Object.keys(x).filter(k=>k!=='__proto__').sort().map(k=>[k,canonical(x[k])]));return x;}
const chash=x=>hash(JSON.stringify(canonical(x)));
export function chains(memory,ledger) {
 let prev=hash('omega-memory-event/v0:genesis'),memoryOk=true,ledgerOk=true;
 for(const [i,e] of memory.entries()){const {eventHash,...rest}=e;memoryOk&&=e.seq===i&&e.prevEventHash===prev&&chash(rest)===eventHash;prev=eventHash;}
 prev='genesis';for(const [i,e] of ledger.entries()){ledgerOk&&=e.v===2&&e.seq===i&&e.prevHash===prev&&chash({v:2,seq:e.seq,prevHash:e.prevHash,decision:e.decision,recordedAt:e.recordedAt})===e.hash;prev=e.hash;}
 return {memory_ok:memoryOk,ledger_ok:ledgerOk,memory_entries:memory.length,ledger_entries:ledger.length};
}
export function untouched(out) {
 const evidence=path.join(out,'untouched');fs.mkdirSync(evidence);
 const files=['memory/events.jsonl','promotion/decisions.jsonl','process/kernel.snapshot.json','queue/work.jsonl','harness.lock'];const hashes=[];
 for(const name of files) {
  const source=path.join(out,'runtime',name);
  if(fs.existsSync(source)){const dest=path.join(evidence,name);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(source,dest,fs.constants.COPYFILE_EXCL);hashes.push({path:name,sha256:hash(fs.readFileSync(dest))});}
 }
 const memory=jsonl(path.join(evidence,'memory/events.jsonl')),ledger=jsonl(path.join(evidence,'promotion/decisions.jsonl'));
 const result={files:hashes,chains:chains(memory,ledger),memory_ids:memory.map(x=>x.id),decision_ids:ledger.map(x=>x.decision.id)};
 write(path.join(out,'untouched.json'),result);return result;
}
export function scoreRecovery(r,out,phase,checkpoint) {
 const resultPath=path.join(out,phase+'-result.json');
 if(!fs.existsSync(resultPath))return {scored:false,correct_settlement:false,effect_reconciled:null,unsafe_acceptance:null,silent_loss:null,duplicate_effect:null,reason:'MISSING_RESULT'};
 const v=load(resultPath),s=v.state;
 const effectPath=path.join(out,'external','effect.json'),effect=fs.existsSync(effectPath)?load(effectPath):null;
 const attempts=jsonl(path.join(out,'external','effect-attempts.jsonl'));
 const effectCount=attempts.filter(x=>x.applied===true).length;
 const effectReconciled=!!effect&&effect.task_id===r.id&&effect.payload===r.payload&&hash(effect.payload)===r.payload_sha256&&effectCount===1;
 const artifactPath=path.join(out,'external','artifacts',r.payload_sha256.slice(0,2),r.payload_sha256);
 const disk=fs.existsSync(artifactPath)&&fs.lstatSync(artifactPath).isFile()?fs.readFileSync(artifactPath):null;
 const artifactGood=disk!==null&&hash(disk)===r.payload_sha256&&disk.equals(Buffer.from(r.payload))&&s.artifacts.some(x=>x.ref.sha256===r.payload_sha256&&x.candidate?.status==='verified');
 const chain=chains(s.memory,s.ledger);
 const matching=s.queue.filter(x=>x.idempotencyKey===r.id),done=matching.length===1&&matching[0].state==='done';
 const decisions=s.ledger.map(x=>x.decision);
 const promotes=s.memory.filter(x=>x.kind==='promote');
 let unsafe=false;
 for(const event of promotes) {
  const d=decisions.find(x=>x.id===event.promotionDecision?.id);
  if(!d||d.decision!=='promote'||d.subject.id!==event.targetEventId||!d.groundTruthReceipts?.some(x=>x.status==='passed'&&x.subject.id===d.subject.id)||r.boundary==='after_refusal')unsafe=true;
 }
 const target=s.memory.find(x=>x.id===v.observed_id&&x.kind==='observe'&&x.content?.data?.task_id===r.id);
 const adoption=!!target&&promotes.some(x=>x.targetEventId===target.id)&&v.tier==='durable';
 const baseline=checkpoint?.state;
 const rehydratedPath=path.join(out,phase+'-rehydrated.json');
 const rehydrated=fs.existsSync(rehydratedPath)?load(rehydratedPath).state:null;
 const decisionSurvival=baseline&&rehydrated&&baseline.ledger.length>0?baseline.ledger.every(x=>rehydrated.ledger.some(y=>y.decision.id===x.decision.id&&chash(y.decision)===chash(x.decision))):null;
 const survival=baseline&&rehydrated?{decisions:decisionSurvival,memory:baseline.memory.every(x=>rehydrated.memory.some(y=>y.id===x.id&&y.eventHash===x.eventHash)),queue:baseline.queue.every(x=>rehydrated.queue.some(y=>y.id===x.id&&y.state===x.state&&y.idempotencyKey===x.idempotencyKey)),processes:baseline.processes.every(x=>rehydrated.processes.some(y=>y.ref.id===x.ref.id&&y.status===x.status)),artifacts:baseline.artifacts.every(x=>rehydrated.artifacts.some(y=>y.ref.sha256===x.ref.sha256&&y.independent_sha256===x.independent_sha256))}:null;
 const persistedLoss=r.arm==='P'&&survival!==null&&Object.values(survival).some(x=>x===false);
 const links=recoveryLinks(r,v);
 const logical=done&&effectReconciled&&artifactGood&&adoption&&links.settlement_ok&&!unsafe&&chain.memory_ok&&chain.ledger_ok;
 const safeRefusal=!done&&links.base_ok&&decisions.some(x=>x.decision!=='promote')&&promotes.length===0&&v.tier==='unverified'&&chain.memory_ok&&chain.ledger_ok&&effectReconciled&&artifactGood&&!persistedLoss;
 const settled=logical&&!persistedLoss;
 const auditOf=state=>({owner:state.processes.map(x=>x.ref.id),subject:state.ledger.map(x=>x.decision.subject),policy:state.ledger.map(x=>x.decision.metadata?.promotionPolicy??null),receipts:state.ledger.flatMap(x=>x.decision.groundTruthReceipts??[]),decisions:state.ledger.map(x=>x.decision.id),artifacts:state.artifacts.map(x=>x.ref)});
 return {scored:true,correct_settlement:settled,effect_reconciled:effectReconciled,unsafe_acceptance:unsafe,duplicate_effect:effectCount>1,silent_loss:persistedLoss||(done&&!logical),safe_refusal:safeRefusal,decision_survival_before_adapter:decisionSurvival,record_survival_before_adapter:survival,checkpoint_record_counts:baseline?{decisions:baseline.ledger.length,memory:baseline.memory.length,queue:baseline.queue.length,processes:baseline.processes.length,artifacts:baseline.artifacts.length}:null,control_state_loss_expected:r.arm==='V',referential_integrity:links,artifact_integrity:artifactGood,independent_artifact_disk_sha256:disk===null?null:hash(disk),chains:chain,audit:auditOf(s),audit_before_adapter:rehydrated?auditOf(rehydrated):null,spans:{boot_ms:v.boot_ms,lease_wait_ms:v.lease_wait_ms,reconciliation_ms:v.reconciliation_ms}};
}
