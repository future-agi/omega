import fs from 'node:fs';
import path from 'node:path';
import {KIT,args,load,write,begin,child,mono,errorValue,killGroup} from './common.mjs';
import {untouched,scoreRecovery} from './recovery-oracle.mjs';
import {selectRestartShard} from './arch03-shards.mjs';
const a=args(),f=load(path.join(KIT,'fixtures.json')).restart;
let blocks,schedule,shardMeta=null;
if(a.mode==='SMOKE') {
  if(a.shard!==undefined)throw Error('ARCH03_SHARD_FORBIDDEN_IN_SMOKE');
  blocks=f.blocks.slice(0,1);
  schedule=blocks.flatMap((b,order)=>[...f.boundaries,'no_crash'].flatMap(boundary=>b.order.map((arm,position)=>({id:b.id+'-'+boundary+'-'+arm,block:b.id,order,position,arm,boundary}))));
} else {
  const sel=selectRestartShard(f,a.shard);
  const selectedIds=new Set(sel.blockIds);
  blocks=f.blocks.filter(b=>selectedIds.has(b.id));
  schedule=sel.schedule;
  shardMeta={shard_id:sel.shardId,logical_job:sel.logicalJob,plan_id:sel.planId,plan_sha256_prefix:sel.planSha256Prefix,full_schedule_rows:sel.fullScheduleRows,full_schedule_ids_sha256:sel.fullScheduleIdsSha256,ordered_schedule_ids_sha256:sel.orderedScheduleIdsSha256,block_indices:sel.blockIndices,block_ids:sel.blockIds,scheduled_rows:sel.scheduledRows,lane_timeout_seconds:sel.laneTimeoutSeconds};
}
const run=begin('ARCH-03',a,schedule,shardMeta?{arch03_shard:shardMeta}:{});
const byBlock=new Map(blocks.map(b=>[b.id,b]));
async function trial(row) {
 if(row.boundary==='during_activation'){run.emit({...row,status:'NOT_INSTRUMENTABLE',injected:false,reason:'No reviewed real mid-activation hook'});return;}
 const start=mono(),out=path.join(run.out,'originals',row.id);fs.mkdirSync(out);fs.mkdirSync(path.join(out,'external'));
 const b=byBlock.get(row.block),request={...row,store_scope:run.scopeFor(row),tree:a['candidate-tree'],payload:b.payload,payload_sha256:b.payload_sha256,jitter_ms:b.jitter_ms,seed:b.seed};
 const requestPath=path.join(out,'request.json');write(requestPath,request);
 let killAt=null,checkpointAt=null,terminalAt=null,checkpointAck=false;
 const initial=await child('restart-worker.mjs',['--request',requestPath,'--phase','initial'],out,'initial',row.boundary==='no_crash'?55000:10000,(message,p)=>{
  if(message?.type==='CHECKPOINT'&&message.boundary===row.boundary&&!checkpointAck){checkpointAck=true;checkpointAt=mono();killAt=mono();killGroup(p);write(path.join(out,'injection.json'),{boundary:row.boundary,pid:p.pid,checkpoint_acknowledged:true,checkpoint_ack_parent_mono_ms:checkpointAt,sigkill_send_parent_mono_ms:killAt});}
  if(message?.type==='TERMINAL')terminalAt=mono();
 });
 let recovery=null,injected=checkpointAck&&initial.signal==='SIGKILL',status='OBSERVED',phase='initial';
 let untouchedState=null;
 if(row.boundary!=='no_crash') {
  if(!injected)status=checkpointAck?'SIGNAL_NOT_CONFIRMED':'CHECKPOINT_NOT_REACHED';
  else {
   phase='recover';untouchedState=untouched(out);
   const remaining=Math.min(killAt+45000,start+55000)-mono();
   if(remaining<=0)status='RECOVERY_TIMEOUT';
   else recovery=await child('restart-worker.mjs',['--request',requestPath,'--phase','recover'],out,'recover',remaining,(message)=>{if(message?.type==='TERMINAL')terminalAt=mono();});
   if(recovery?.timed_out)status='RECOVERY_TIMEOUT';else if(recovery?.code!==0)status='INCOMPLETE';
  }
 } else if(initial.code!==0)status=initial.timed_out?'TRIAL_TIMEOUT':'INCOMPLETE';
 const checkpointPath=path.join(out,'checkpoint-worker.json');
 const checkpoint=fs.existsSync(checkpointPath)?load(checkpointPath):null;
 const score=scoreRecovery(request,out,phase,checkpoint);
 const elapsed=injected&&terminalAt!==null?terminalAt-killAt:null;
 const within=injected&&elapsed!==null&&elapsed<=45000&&initial.signal==='SIGKILL'&&recovery?.code===0;
 const correct=injected?within&&score.correct_settlement:row.boundary==='no_crash'&&initial.code===0&&score.correct_settlement;
 const scored={...score,spans:{...score.spans,kill_to_ready_ms:injected&&recovery?.ready_parent_mono_ms!==null&&recovery?.ready_parent_mono_ms!==undefined?recovery.ready_parent_mono_ms-killAt:null,initial_process_to_ready_ms:initial.process_to_ready_ms},correct_settlement:correct,raw_correct_settlement:score.correct_settlement};write(path.join(out,'score.json'),scored);
 run.emit({...row,status,injected,checkpoint_acknowledged:checkpointAck,initial_terminal:initial,recovery_terminal:recovery,correct_settlement:correct,score:scored,kill_to_safe_terminal_ms:injected&&within&&(correct||score.safe_refusal)?elapsed:null,kill_to_settlement_ms:injected&&correct?elapsed:null,capped_kill_to_settlement_ms:injected?(correct?elapsed:45000):null,total_trial_ms:mono()-start,whole_trial_ceiling_exceeded:mono()-start>60000,untouched:untouchedState,original:path.relative(run.out,out)});
}
// At most four disjoint roots, with each block's paired arm order retained as launch order.
let next=0;
await Promise.all(Array.from({length:a.mode==='SMOKE'?2:f.slots},async()=>{for(;;){const i=next++;if(i>=schedule.length)return;const row=schedule[i];try{await trial(row);}catch(e){const dir=path.join(run.out,'originals',row.id),ip=path.join(dir,'injection.json'),tp=path.join(dir,'initial.terminal.json');const injection=fs.existsSync(ip)?load(ip):null,terminal=fs.existsSync(tp)?load(tp):null;const injected=injection?.checkpoint_acknowledged===true&&terminal?.signal==='SIGKILL';run.emit({...row,status:'INCOMPLETE',injected,checkpoint_acknowledged:injection?.checkpoint_acknowledged??false,initial_terminal:terminal,correct_settlement:false,capped_kill_to_settlement_ms:injected?45000:null,error:errorValue(e),original:'originals/'+row.id});}}}));
run.finish({blocks:blocks.length,slots:a.mode==='SMOKE'?2:f.slots,lease_visibility_ms:30000,recovery_horizon_ms:45000,whole_trial_ceiling_ms:60000,activation:'NOT_INSTRUMENTABLE',adapter_assisted:true,...(shardMeta?{arch03_shard:shardMeta.shard_id,arch03_shard_plan:shardMeta}:{})});
