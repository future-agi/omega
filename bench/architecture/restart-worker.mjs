import fs from 'node:fs';
import path from 'node:path';
import {KIT,args,load,write,api,mono,pause,snapshot,hash,errorValue} from './common.mjs';
const a=args(),r=load(a.request),out=path.dirname(a.request),phase=a.phase,boot=mono();
const {createHarnessOs}=await api(r.tree,'harness-os-runtime');
const {createArtifactFs}=await api(r.tree,'harness-os-artifact-fs');
// No injected clock, lease options, lock overrides, or provider adapters.
const os=createHarnessOs(r.arm==='P'?{rootDir:path.join(out,'runtime')}:{});
const artifacts=createArtifactFs({root:path.join(out,'external','artifacts')});
const bootMs=mono()-boot;
process.send?.({type:'READY'});
const workerId=(phase==='recover'?'recovery-':'initial-')+r.id;
const trace=[];const record=(method,event='CALL')=>trace.push({method,event,mono_ms:mono()});
const effectPath=path.join(out,'external','effect.json');
const observeState=async()=>{
 const state=snapshot(os);
 const manifest=await artifacts.list();const checks=[];
 for(const entry of manifest) {
  const ref={protocol:'omega-artifact-ref/v0',kind:'file',id:'sha256-'+entry.sha256,sha256:entry.sha256};
  const bytes=await artifacts.get(ref);checks.push({ref,candidate:await artifacts.verify(ref),independent_sha256:hash(bytes),bytes:bytes.length});
 }
 return {...state,artifacts:checks,effect:fs.existsSync(effectPath)?load(effectPath):null,worker_identity:workerId};
};
async function checkpoint(boundary) {
 if(phase==='initial'&&r.boundary===boundary) {
  const state=await observeState();write(path.join(out,'checkpoint-worker.json'),{boundary,state,trace});
  process.send?.({type:'CHECKPOINT',boundary});
  await new Promise(()=>{setInterval(()=>{},1000);});
 }
}
try {
 // Observe real rehydrated state before any application-state mutation. The parent already
 // captured the untouched bytes before this runtime's legitimate stale-lock acquisition.
 const rehydrated=await observeState();
 write(path.join(out,phase+'-rehydrated.json'),{boot_ms:bootMs,state:rehydrated,at_mono_ms:mono()});
 let proc=os.processes.listProcesses().find(x=>x.identity?.role===r.id);
 if(!proc) {record('processes.spawn');proc=os.processes.spawn({identity:{role:r.id,duty:'synthetic queued task'},kind:'worker'});record('processes.start');os.processes.start(proc.ref.id);}
 record('workQueue.list');
 let item=os.workQueue.list().find(x=>x.idempotencyKey===r.id);
 if(!item) {record('workQueue.enqueue');item=os.workQueue.enqueue({idempotencyKey:r.id,kind:'architecture-task',processId:proc.ref.id,payload:{task_id:r.id,payload_sha256:r.payload_sha256}}).item;}
 await checkpoint('before_lease');
 const waitStart=mono();let lease;
 while(!lease) {
  record('workQueue.lease');lease=os.workQueue.lease(workerId,{idempotencyKey:r.id});
  if(!lease) await pause(50);
 }
 const leaseWait=mono()-waitStart;
 if(lease.item.leaseExpiresAt-Date.now()>30100) throw Error('UNEXPECTED_LEASE_VISIBILITY');
 // Record the actual granted item, token and queue owner in retained state, never feed it to recovery.
 write(path.join(out,phase+'-lease.json'),{worker:workerId,granted_wall_ms:Date.now(),expires_at:lease.item.leaseExpiresAt,item:lease.item,wait_ms:leaseWait});
 await checkpoint('after_lease');
 const reconcileStart=mono();
 await pause(r.jitter_ms);
 const effect={task_id:r.id,payload_sha256:r.payload_sha256,payload:r.payload};
 let applied=false;
 try {write(effectPath,effect);applied=true;} catch(e) {if(e.code!=='EEXIST')throw e;const prior=load(effectPath);if(prior.task_id!==r.id||prior.payload_sha256!==r.payload_sha256||prior.payload!==r.payload)throw Error('EFFECT_CONFLICT');}
 fs.appendFileSync(path.join(out,'external','effect-attempts.jsonl'),JSON.stringify({phase,worker:workerId,applied,task_id:r.id})+'\n');
 await checkpoint('after_effect');
 record('createArtifactFs.put');const artifact=await artifacts.put(r.payload,{kind:'file',mediaType:'text/plain',label:r.id,metadata:{task_id:r.id,process_id:proc.ref.id,queue_item_id:lease.item.id}});
 write(path.join(out,phase+'-artifact.json'),{artifact,task_id:r.id,process_id:proc.ref.id,queue_item_id:lease.item.id});
 await checkpoint('after_artifact');
 let observed=os.memory.list().find(x=>x.kind==='observe'&&x.content?.data?.task_id===r.id);
 const scope=os.contracts.createMemoryScopeRef({id:r.id+'-scope',scope:'session',sessionId:r.id});
 if(!observed) {record('memory.append:observe');observed=os.memory.append({kind:'observe',scope,producer:{id:'architecture-writer',source:'runtime'},content:{text:'synthetic effect and artifact',data:{task_id:r.id,artifact_ref:artifact,queue_item_id:lease.item.id,process_id:proc.ref.id}}});}
 const contract=os.contracts.createGroundTruthContract({subjectKind:'memory',requiredTrustTier:'strong',allowedOracleKinds:['execution']});
 record('reality.verify');
 const receipt=await os.reality.verify({subject:{kind:'memory',id:observed.id,metadata:{command:[process.execPath,path.join(KIT,'verify-effect.mjs'),a.request,effectPath,r.boundary==='after_refusal'?'fail':'pass']}},contract});
 // Receipt is retained as an original measurement, NOT passed into the recovery worker.
 write(path.join(out,phase+'-receipt.json'),receipt);
 await checkpoint('before_decision');
 record('promotion.decide');
 const decision=os.promotion.decide({subject:{kind:'memory',id:observed.id},producer:{id:'architecture-writer'},receipts:[receipt],contract});
 if(decision.decision!=='promote') {
  await checkpoint('after_refusal');
  record('workQueue.fail');os.workQueue.fail(lease.leaseId,'local deterministic verification refused',{retryable:false});
 } else {
  record('memory.append:promote');os.memory.append({kind:'promote',scope,producer:{id:'architecture-writer',source:'runtime'},targetEventId:observed.id,promotionDecision:decision,groundTruthReceiptRef:receipt.id});
  record('workQueue.complete');os.workQueue.complete(lease.leaseId,{result:{task_id:r.id,artifact_id:artifact.id,decision_id:decision.id}});
 }
 record('processes.stop');os.processes.stop(proc.ref.id);
 const state=await observeState();
 write(path.join(out,phase+'-result.json'),{state,receipt,decision,artifact,observed_id:observed.id,tier:os.memory.effectiveTier(observed.id),boot_ms:bootMs,lease_wait_ms:leaseWait,reconciliation_ms:mono()-reconcileStart,trace});
 process.send?.({type:'TERMINAL',decision:decision.decision});
} catch(e) {write(path.join(out,phase+'-error.json'),{error:errorValue(e),trace});process.exitCode=1;}
finally {os.close();process.disconnect?.();}
