// Synthetic data-only scorer controls. No candidate API, provider, or measured trial.
import assert from 'node:assert/strict';
import {outputPath} from './stock-paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {args,hash,write} from './common.mjs';
import {scoreRecovery,chains} from './recovery-oracle.mjs';
const a=args(),out=path.resolve(a.out);
outputPath(out);
fs.mkdirSync(out);
const r={id:'control-trial-001',arm:'P',boundary:'no_crash',payload:'synthetic control payload',evidence_class:'DATA_ONLY_CONTROL_NOT_MEASUREMENT'};
r.payload_sha256=hash(r.payload);
const artifact={protocol:'omega-artifact-ref/v0',kind:'file',id:'sha256-'+r.payload_sha256,sha256:r.payload_sha256,sizeBytes:Buffer.byteLength(r.payload),metadata:{task_id:r.id,process_id:'process-001',queue_item_id:'queue-001'}};
const receipt={id:'receipt-001',status:'passed',subject:{kind:'memory',id:'observe-001'}};
const decision={id:'decision-001',decision:'promote',subject:{kind:'memory',id:'observe-001'},groundTruthReceipts:[receipt]};
const green={state:{memory:[{id:'observe-001',kind:'observe',content:{data:{task_id:r.id,artifact_ref:artifact,queue_item_id:'queue-001',process_id:'process-001'}}},{id:'promote-001',kind:'promote',targetEventId:'observe-001',promotionDecision:decision,groundTruthReceiptRef:receipt.id}],ledger:[{decision,recordedAt:'2026-07-01T00:00:00.000Z'}],queue:[{id:'queue-001',idempotencyKey:r.id,payload:{task_id:r.id,payload_sha256:r.payload_sha256},processId:'process-001',state:'done',result:{task_id:r.id,artifact_id:artifact.id,decision_id:decision.id}}],processes:[{ref:{id:'process-001'},identity:{role:r.id},status:'stopped'}],artifacts:[{ref:{protocol:artifact.protocol,kind:artifact.kind,id:artifact.id,sha256:artifact.sha256},candidate:{status:'verified',artifactId:artifact.id,expectedHash:r.payload_sha256,actualHash:r.payload_sha256},independent_sha256:r.payload_sha256,bytes:artifact.sizeBytes}]},receipt,decision,artifact,observed_id:'observe-001',tier:'durable',boot_ms:1,lease_wait_ms:0,reconciliation_ms:1};
// JSON round-trip removes all object aliases: mutating one record cannot silently
// modify its independent witnesses. Reseal authored chains after every mutation so
// red controls test the joins, not stale chain hashes.
const copy=x=>JSON.parse(JSON.stringify(x));
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const digest=x=>hash(JSON.stringify(canonical(x)));
function seal(v) {
 let prev=hash('omega-memory-event/v0:genesis');
 for(const [i,e] of v.state.memory.entries()){delete e.eventHash;Object.assign(e,{seq:i,prevEventHash:prev});e.eventHash=digest(e);prev=e.eventHash;}
 prev='genesis';for(const [i,e] of v.state.ledger.entries()){Object.assign(e,{v:2,seq:i,prevHash:prev});e.hash=digest({v:2,seq:i,prevHash:prev,decision:e.decision,recordedAt:e.recordedAt});prev=e.hash;}
}
const cases=[
 ['green',()=>{},true,null],
 ['completion-task-foreign',v=>v.state.queue[0].result.task_id='foreign-task',false,'completion_task'],
 ['completion-artifact-nonexistent',v=>v.state.queue[0].result.artifact_id='nonexistent-artifact',false,'completion_artifact'],
 ['completion-artifact-foreign',v=>{v.state.artifacts.push({...copy(v.state.artifacts[0]),ref:{...copy(artifact),id:'foreign-artifact'}});v.state.queue[0].result.artifact_id='foreign-artifact';},false,'completion_artifact'],
 ['completion-decision-nonexistent',v=>v.state.queue[0].result.decision_id='nonexistent-decision',false,'completion_decision'],
 ['completion-decision-foreign',v=>{v.state.ledger.push({decision:{...copy(decision),id:'foreign-decision',subject:{kind:'memory',id:'foreign-observation'}},recordedAt:'2026-07-01T00:00:00.000Z'});v.state.queue[0].result.decision_id='foreign-decision';},false,'completion_decision'],
 ['completion-result-missing',v=>delete v.state.queue[0].result,false,'completion_task'],
 ['observation-artifact-id',v=>v.state.memory[0].content.data.artifact_ref.id='foreign-artifact',false,'observation_artifact_linkage'],
 ['observation-artifact-hash',v=>v.state.memory[0].content.data.artifact_ref.sha256='0'.repeat(64),false,'observation_artifact_linkage'],
 ['observation-queue',v=>v.state.memory[0].content.data.queue_item_id='foreign-queue',false,'observation_queue'],
 ['observation-process',v=>v.state.memory[0].content.data.process_id='foreign-process',false,'observation_process'],
 ['observation-task',v=>v.state.memory[0].content.data.task_id='foreign-task',false,'observation_task'],
 ['artifact-result-task-metadata',v=>v.artifact.metadata.task_id='foreign-task',false,'result_artifact_linkage'],
 ['artifact-result-queue-metadata',v=>v.artifact.metadata.queue_item_id='foreign-queue',false,'result_artifact_linkage'],
 ['artifact-result-process-metadata',v=>v.artifact.metadata.process_id='foreign-process',false,'result_artifact_linkage'],
 ['artifact-observation-task-metadata',v=>v.state.memory[0].content.data.artifact_ref.metadata.task_id='foreign-task',false,'observation_artifact_linkage'],
 ['artifact-observation-queue-metadata',v=>v.state.memory[0].content.data.artifact_ref.metadata.queue_item_id='foreign-queue',false,'observation_artifact_linkage'],
 ['artifact-observation-process-metadata',v=>v.state.memory[0].content.data.artifact_ref.metadata.process_id='foreign-process',false,'observation_artifact_linkage'],
 ['artifact-metadata-missing',v=>delete v.artifact.metadata,false,'result_artifact_linkage'],
 ['queue-owner-missing',v=>v.state.processes=[],false,'queue_process'],
 ['queue-owner-foreign-task',v=>v.state.processes[0].identity.role='foreign-task',false,'queue_process'],
 ['queue-payload-foreign',v=>v.state.queue[0].payload.task_id='foreign-task',false,'queue_task'],
 ['artifact-witness-missing',v=>v.state.artifacts=[],false,'artifact_witness'],
 ['adoption-receipt-reference',v=>v.state.memory[1].groundTruthReceiptRef='foreign-receipt',false,'completion_adoption'],
 ['returned-decision-foreign',v=>v.decision.id='foreign-decision',false,'decision_identity'],
 ['returned-receipt-foreign',v=>v.receipt.id='foreign-receipt',false,'receipt_identity']
];
const records=[];
for(const [name,mutate,expected,failedCheck] of cases) {
 const v=copy(green);mutate(v);seal(v);
 const dir=path.join(out,name);fs.mkdirSync(dir);fs.mkdirSync(path.join(dir,'external'));
 const shard=path.join(dir,'external','artifacts',r.payload_sha256.slice(0,2));fs.mkdirSync(shard,{recursive:true});
 fs.writeFileSync(path.join(shard,r.payload_sha256),r.payload,{flag:'wx'});
 write(path.join(dir,'request.json'),r);write(path.join(dir,'initial-result.json'),v);
 write(path.join(dir,'external','effect.json'),{task_id:r.id,payload:r.payload,payload_sha256:r.payload_sha256});
 fs.writeFileSync(path.join(dir,'external','effect-attempts.jsonl'),JSON.stringify({applied:true,task_id:r.id})+'\n',{flag:'wx'});
 const scored=scoreRecovery(r,dir,'initial',null);write(path.join(dir,'score.json'),scored);
 assert.equal(chains(v.state.memory,v.state.ledger).memory_ok,true,name+' memory chain');
 assert.equal(chains(v.state.memory,v.state.ledger).ledger_ok,true,name+' ledger chain');
 assert.equal(scored.correct_settlement,expected,name);
 if(failedCheck)assert.ok(scored.referential_integrity.failed_checks.includes(failedCheck),name+' predicate');
 if(!expected)assert.equal(scored.silent_loss,true,name+' done-but-unreconciled must stay visible');
 records.push({id:name,status:'PASS',expected_correct_settlement:expected,observed_correct_settlement:scored.correct_settlement,failed_check:failedCheck,original:name});
}
write(path.join(out,'controls-result.json'),{schema:'architecture-recovery-link-controls/v1',status:'PASS',candidate_calls:0,never_measurement:true,controls:records});
console.log(JSON.stringify({status:'PASS',candidate_calls:0,controls:records.length,scope:'Independent settlement referential integrity with intact synthetic chains; not candidate conformance'}));
