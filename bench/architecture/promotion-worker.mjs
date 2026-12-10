import path from 'node:path';
import {args,load,write,api,snapshot,errorValue} from './common.mjs';
const a=args(),r=load(a.request),output=path.dirname(a.request);
const {createHarnessOs}=await api(r.tree,'harness-os-runtime');
const os=createHarnessOs({rootDir:r.root});
const producer={id:'architecture-promoter',kind:'agent'};
const passing=[process.execPath,'-e','process.exit(0)'];
try {
 if(a.phase==='reload') {
  const prev=load(path.join(output,'execute.json'));
  write(path.join(output,'reload.json'),{fresh_process:process.pid,entry_reach:['createHarnessOs','memory.list','promotion.ledger.list','verifyChain'],state:snapshot(os,prev.event_id)});
 } else {
  const reach=['createHarnessOs'];let eventId=null,target='mev_missing_fixture';
  if(r.case!=='unknown') {
   const scope=os.contracts.createMemoryScopeRef({id:'architecture-scope',scope:'session',sessionId:'architecture-fixture'});
   eventId=os.memory.append({kind:'observe',scope,producer:{id:'architecture-writer',source:'runtime'},content:{text:'synthetic local command observation'}}).id;target=eventId;
  }
  if(r.case==='non_content') {
   reach.push('promoteMemoryVerified:setup');target=(await os.promoteMemoryVerified({eventId,producer,verifyCommand:passing})).event.id;
  }
  const before=snapshot(os,eventId);let result=null,error=null;
  const command=r.case==='empty_argv'?[]:r.case==='failing'?[process.execPath,'-e','process.exit(3)']:passing;
  reach.push('promoteMemoryVerified:CALL');
  try {result=await os.promoteMemoryVerified({eventId:target,producer,verifyCommand:command,...(r.case==='quorum'?{quorum:{minDecisiveOracles:1,requireRefutation:true}}:{})});reach.push('promoteMemoryVerified:RETURN');}
  catch(e){error=errorValue(e);reach.push('promoteMemoryVerified:THROW');}
  write(path.join(output,'execute.json'),{event_id:eventId,target_id:target,before,after:snapshot(os,eventId),result,error,entry_reach:reach,process_pid:process.pid});
 }
} finally {os.close();}
