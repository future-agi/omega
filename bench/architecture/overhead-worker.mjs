import fs from 'node:fs';
import path from 'node:path';
import {operationScopes} from './store-scope.mjs';
import {KIT,args,load,write,api,mono,bytes,hash} from './common.mjs';
const boot=mono(),a=args(),r=load(a.request),out=path.dirname(a.request),f=load(path.join(KIT,'fixtures.json')).overhead;
// Persist actual child entry before candidate imports, outside every measured call/phase.
write(path.join(out,'worker.started.json'),{schema:'architecture-overhead-start/v1',id:r.block+'-'+r.arm,block:r.block,arm:r.arm,root:r.root,pid:process.pid,started_mono_ms:mono()});
const store_scope=operationScopes(r.store_scope,[load(path.join(out,'worker.started.json'))],r.root);
const {createHarnessOs}=await api(r.tree,'harness-os-runtime');
const {createPromotedAgentReleaseRecord}=await api(r.tree,'releases');
const imported=mono(),os=createHarnessOs({rootDir:r.root}),initialized=mono();
process.send?.({type:'READY'});
const timings=fs.openSync(path.join(out,'operations.jsonl'),'wx');
const outputs=fs.openSync(path.join(r.root,'release-records.jsonl'),'wx');
const semanticKeys=['agentId','agentName','environment','status','createdBy','agent','promptVersions','gates','evidence','approvals','artifacts','policy'];
let serial=0,good=true;
function call(phase,i) {
 const release={...structuredClone(f.release),id:`rel_${r.block}_${String(serial++).padStart(6,'0')}`};
 const input={...f.input};
 const start=process.hrtime.bigint();
 const value=r.arm==='G'?os.promoteRelease(release,input):createPromotedAgentReleaseRecord(release,input);
 const us=Number(process.hrtime.bigint()-start)/1000;
 // Identical sink is outside each latency span, but inside phase CPU/wall/root-byte accounting.
 fs.writeSync(outputs,JSON.stringify(value)+'\n');
 const semantic={...Object.fromEntries(semanticKeys.map(k=>[k,value[k]??null])),id:value.id,createdAt:value.createdAt,metadata:Object.fromEntries(Object.entries(value.metadata??{}).filter(([k])=>!['promotionDecisionId','promotionDecision','promotionReceiptCount','promotionDecidedBy'].includes(k)))};
 const gov=r.arm==='G'?(value.metadata?.promotionDecision==='promote'&&typeof value.metadata?.promotionDecisionId==='string'):value.metadata?.promotionDecisionId===undefined;
 good &&= value.status==='promoted'&&gov;
 fs.writeSync(timings,JSON.stringify({store_scope,phase,index:i,latency_us:us,input_bytes:Buffer.byteLength(JSON.stringify({release,input})),input_sha256:hash(JSON.stringify({release,input})),semantic_sha256:hash(JSON.stringify(semantic)),fingerprint:value.fingerprint,lineage:value.metadata??null,correct_status:value.status==='promoted',governance_reach:gov})+'\n');
}
function phase(name,n) {
 const before={bytes:bytes(r.root),ledger:os.promotion.ledger.size(),ledger_bytes:bytes(path.join(r.root,'promotion'))};
 const wall=mono(),cpu=process.cpuUsage();for(let i=0;i<n;i++)call(name,i);
 const usage=process.cpuUsage(cpu),elapsed=mono()-wall;
 return {n,cpu_us:usage.user+usage.system,wall_ms:elapsed,root_delta_bytes:bytes(r.root)-before.bytes,ledger_delta_bytes:bytes(path.join(r.root,'promotion'))-before.ledger_bytes,ledger_appends:os.promotion.ledger.size()-before.ledger};
}
try {
 const cold=phase('cold',1),warmup=phase('warmup',r.warmups),steady=phase('steady',r.operations);
 const entries=os.promotion.ledger.list();const expected=r.arm==='G'?1+r.warmups+r.operations:0;
 good &&= entries.length===expected&&os.promotion.ledger.verifyChain().valid;
 write(path.join(out,'block.json'),{store_scope,arm:r.arm,block:r.block,import_ms:imported-boot,runtime_init_ms:initialized-imported,process_to_runtime_ms:initialized-boot,cold,warmup,steady,correct:good,ledger_appends:entries.length,decision_sizes_bytes:entries.map(x=>Buffer.byteLength(JSON.stringify(x.decision))),flush_options:load(path.join(KIT,'backend-contract.json')),entry_reach:r.arm==='G'?['createHarnessOs','promoteRelease','promotion.ledger.list','promotion.ledger.verifyChain']:['createHarnessOs','createPromotedAgentReleaseRecord','promotion.ledger.list'],first_decision:entries[0]??null});
} finally {fs.closeSync(timings);fs.closeSync(outputs);os.close();}
