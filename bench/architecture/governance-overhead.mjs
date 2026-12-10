import fs from 'node:fs';
import path from 'node:path';
import {KIT,args,load,write,begin,child} from './common.mjs';
const a=args(),f=load(path.join(KIT,'fixtures.json')).overhead;
const blocks=a.mode==='SMOKE'?f.blocks.slice(0,2):f.blocks;
const schedule=blocks.flatMap((b,order)=>b.order.map((arm,position)=>({id:b.id+'-'+arm,block:b.id,arm,order,position})));
const run=begin('ARCH-02',a,schedule);
for(const row of schedule) {
 const root=path.join(run.out,'originals',row.id);fs.mkdirSync(root);
 write(path.join(root,'request.json'),{store_scope:run.scopeFor(row),tree:a['candidate-tree'],arm:row.arm,block:row.block,root:path.join(root,'runtime'),warmups:a.mode==='SMOKE'?2:f.warmups,operations:a.mode==='SMOKE'?5:f.operations});
 const terminal=await child('overhead-worker.mjs',['--request',path.join(root,'request.json')],root,'worker',a.mode==='SMOKE'?30000:90000);
 run.emit({...row,status:terminal.code===0?'OBSERVED':'INCOMPLETE',terminal,original:path.relative(run.out,root)});
}
run.finish({blocks:blocks.length,process_isolation:'one fresh process and root per arm/block',timing_scope:'public record call; equal record sink outside timed call; no verifier calls'});
