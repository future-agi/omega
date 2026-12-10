import path from 'node:path';
import fs from 'node:fs';
import {KIT,args,load,write,begin,api,errorValue,child} from './common.mjs';
const a=args(),fixtures=load(path.join(KIT,'fixtures.json'));
const policy=a.mode==='SMOKE'?fixtures.policy.filter(x=>x.subject_kind==='memory').slice(0,6):fixtures.policy;
const schedule=[...policy.map(x=>({id:x.id,kind:'policy'})),...fixtures.public.map(x=>({id:x.id,kind:'public'}))];
const run=begin('ARCH-01',a,schedule);
let kernel;
try {kernel=await api(a['candidate-tree'],'harness-os-promotion-kernel');} catch(e) {
 for(const row of schedule)run.emit({...row,status:'UNREACHED',error:errorValue(e)});run.finish();process.exitCode=1;
}
if(kernel) {
 for(const f of policy) {
  const p=path.join(run.out,'originals',f.id+'.json');
  const record={fixture_id:f.id,entry_reach:[],evaluation:null,decision:null,errors:[]};
  for(const [fn,field] of [['evaluatePromotionPolicy','evaluation'],['decidePromotion','decision']]) {
   try {record.entry_reach.push({method:fn,event:'CALL'});record[field]=kernel[fn]({...structuredClone(f.input),now:()=>f.clock});record.entry_reach.push({method:fn,event:'RETURN'});}
   catch(e){record.errors.push({method:fn,error:errorValue(e)});record.entry_reach.push({method:fn,event:'THROW'});}
  }
  write(p,record);run.emit({id:f.id,kind:'policy',status:'OBSERVED',original:path.relative(run.out,p)});
 }
 for(const f of fixtures.public) {
  const root=path.join(run.out,'originals',f.id);fs.mkdirSync(root);
  const request={store_scope:run.scopeFor({id:f.id,kind:'public'}),tree:a['candidate-tree'],root:path.join(root,'runtime'),case:f.case};write(path.join(root,'request.json'),request);
  const terminal=await child('promotion-worker.mjs',['--request',path.join(root,'request.json'),'--phase','execute'],root,'execute',20000);
  const reload=terminal.code===0?await child('promotion-worker.mjs',['--request',path.join(root,'request.json'),'--phase','reload'],root,'reload',10000):null;
  run.emit({id:f.id,kind:'public',status:terminal.code===0&&reload?.code===0?'OBSERVED':'INCOMPLETE',original:path.relative(run.out,root),terminal,reload_terminal:reload});
 }
 run.finish({pure_policy_cases:policy.length,public_cases:fixtures.public.length});
}
