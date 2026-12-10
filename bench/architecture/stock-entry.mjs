// One stock-lane EXEC argv. All smoke steps run in order; failure stops the chain.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {SEAL,observeStockBuild,stockArgv} from './stock-provenance.mjs';
import {createStockRoot} from './stock-paths.mjs';
import {shardFromJob} from './arch03-shards.mjs';
const KIT=path.dirname(fileURLToPath(import.meta.url));
const argv=process.argv.slice(2);
if(argv.length!==4||argv[0]!=='--job'||argv[2]!=='--attempt')throw Error('EXACT_STOCK_ARGV_REQUIRED');
const job=argv[1],attempt=argv[3],tree=fs.realpathSync(process.cwd());
if(fs.realpathSync(KIT)!==path.join(tree,'bench/architecture'))throw Error('COMMITTED_KIT_LOCATION_REQUIRED');
if(job==='ARCH-03')throw Error('ARCH_03_NOT_RUN_TTL');
const arch03Shard=shardFromJob(job);
const observation=observeStockBuild(tree,job,attempt);
const out=createStockRoot(attempt,job);
const save=(p,x)=>fs.writeFileSync(p,JSON.stringify(x,null,2)+'\n',{flag:'wx'});
const receipt=path.join(out,'build-observation.json');save(receipt,observation);
const steps=[];let exit=0;
function run(id,command) {
  if(exit)return false;
  const started_at=new Date().toISOString();
  const p=spawnSync(command[0],command.slice(1),{cwd:tree,env:process.env,stdio:['ignore','inherit','inherit']});
  const code=p.status===null?1:p.status;
  const terminal={id,argv:command,exit:code,signal:p.signal??null,launch_error:p.error?.code??null,started_at,ended_at:new Date().toISOString()};
  save(path.join(out,'step-'+String(steps.length+1).padStart(2,'0')+'.json'),terminal);steps.push(terminal);
  if(code!==0)exit=code;
  return code===0;
}
const node=(file,...args)=>[process.execPath,'--max-old-space-size=768',path.join(KIT,file),...args];
const python=(file,...args)=>['python3','-I',path.join(KIT,file),...args];
if(job==='ARCH-SMOKE') {
  run('overhead-accounting-controls',python('overhead-accounting-controls.py','--out',path.join(out,'overhead-accounting-controls')));
  run('recovery-link-controls',node('recovery-link-controls.mjs','--out',path.join(out,'recovery-link-controls')));
  run('durability-registry-controls',python('durability-registry-controls.py','--out',path.join(out,'durability-controls')));
  run('store-scope-controls',node('store-scope-controls.mjs',tree,SEAL,path.join(out,'source-controls')));
}
const drivers={'ARCH-01':'promotion-matrix.mjs','ARCH-02':'governance-overhead.mjs','ARCH-03':'restart-matrix.mjs'};
const selected=job==='ARCH-SMOKE'?Object.keys(drivers):[arch03Shard?'ARCH-03':job];
const operational=[];
for(const id of selected) {
  if(exit)break;
  const root=path.join(out,id.toLowerCase());
  const shardArgs=id==='ARCH-03'&&arch03Shard?['--shard',arch03Shard]:[];
  const command=node(drivers[id],'--mode',job==='ARCH-SMOKE'?'SMOKE':'MEASUREMENT',
    '--candidate-tree',tree,'--candidate-sha',SEAL,'--build-receipt',receipt,'--out',root,
    ...shardArgs,
    '--filestore-triage-r1',path.join(KIT,'filestore-triage-r1.json'),
    '--filestore-triage-r2',path.join(KIT,'filestore-triage-r2.json'),
    '--qualified-fixes',path.join(KIT,'qualified-fixes.json'));
  if(!run(id,command))break;
  if(!run(id+'-analysis',python('analyze.py','--run',root,'--out',path.join(root,'analysis'))))break;
  if(job==='ARCH-SMOKE') {
    const registration=JSON.parse(fs.readFileSync(path.join(root,'registration.json'),'utf8'));
    const rows=fs.readFileSync(path.join(root,'rows.jsonl'),'utf8').split('\n').filter(Boolean).map(JSON.parse);
    const ids=rows.map(x=>x.id),scheduled=registration.schedule.map(x=>x.id);
    const complete=scheduled.length>0&&rows.length===scheduled.length&&new Set(ids).size===ids.length&&
      ids.every(id=>scheduled.includes(id))&&rows.every(x=>x.status==='OBSERVED'||(x.status==='NOT_INSTRUMENTABLE'&&x.boundary==='during_activation'));
    operational.push({experiment:id,scheduled:scheduled.length,recorded:rows.length,complete});
    if(!complete)exit=1;
  }
}
save(path.join(out,'stock-entry-receipt.json'),{schema:'architecture-stock-entry/v1',job,attempt,candidate_sha:SEAL,
  transport_sha:observation.transport_sha,argv:stockArgv(job,attempt),arch03_shard:arch03Shard,steps,operational,exit,
  status:exit===0?'COMPLETE_PENDING_NATIVE_AUDIT':'FAILED_OR_INCOMPLETE',
  smoke_never_a_result:job==='ARCH-SMOKE',native_final_audit:'NOT_YET_AVAILABLE',
  required_smoke_steps:job==='ARCH-SMOKE'?7:null,archive_03_measurement:arch03Shard?`SHARD_${arch03Shard}`:'NOT_RUN_ON_THIS_LANE_TTL'});
console.log(JSON.stringify({job,exit,completed_steps:steps.length}));
process.exitCode=exit;
