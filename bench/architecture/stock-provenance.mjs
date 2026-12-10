// Adapter observations of real stock-lane originals; NOT a synthetic lane receipt.
// No build/install/network operation is performed here. Native final audits are external.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {STOCK_OUT,outputPath} from './stock-paths.mjs';
import {SEAL,stockGit as git,validateStockTree} from './stock-tree.mjs';
export {SEAL} from './stock-tree.mjs';
export const TIMEOUTS={'ARCH-SMOKE':1800,'ARCH-01':3000,'ARCH-02':4800,'ARCH-03-S1':6096,'ARCH-03-S2':6096,'ARCH-03-S3':5808};
const digest=b=>createHash('sha256').update(b).digest('hex');
const load=p=>JSON.parse(fs.readFileSync(p,'utf8'));
function need(ok,code){if(!ok)throw Error(code);}
function regular(p) {
  need(fs.lstatSync(p).isFile(),'PROVENANCE_REGULAR_FILE_REQUIRED');
  for(let d=path.dirname(p);;d=path.dirname(d)) {
    need(!fs.lstatSync(d).isSymbolicLink(),'PROVENANCE_SYMLINK_REFUSED');
    if(d===path.dirname(d))break;
  }
  return fs.readFileSync(p);
}
export function stockArgv(job,attempt) {
  return ['node','--max-old-space-size=768','bench/architecture/stock-entry.mjs','--job',job,'--attempt',attempt];
}
function nativeState(tree,job,attempt) {
  need(Object.hasOwn(TIMEOUTS,job)&&/^\d{3}$/.test(attempt),'STOCK_JOB_REQUIRED');
  const transport=git(tree,'rev-parse','HEAD').toString().trim();
  need(/^[a-f0-9]{40}$/.test(transport)&&process.env.OMEGA_TREE_SHA===transport,'STOCK_TRANSPORT_MISMATCH');
  validateStockTree(tree,transport);
  // The bench child changes no product, workspace or dependency bytes.
  git(tree,'diff','--quiet',transport,'--','bench/architecture','packages/core/src','packages/memory/src','package.json','pnpm-lock.yaml','pnpm-workspace.yaml');
  const request=load(path.join(STOCK_OUT,'request.json'));
  need(request.sha===transport&&path.resolve(request.repo)===tree&&request.kitRound===4,'STOCK_NATIVE_REQUEST_MISMATCH');
  need(request.spec?.mode==='exec'&&JSON.stringify(request.spec.command)===JSON.stringify(stockArgv(job,attempt)),'STOCK_ONE_ARGV_REQUIRED');
  need(request.spec.timeoutSeconds===TIMEOUTS[job],'STOCK_TIMEOUT_MISMATCH');
  need(regular(path.join(STOCK_OUT,'prepared.ok')).toString()==='prepared\n','STOCK_PREPARED_MARKER_REQUIRED');
  need(fs.readFileSync('/proc/self/cgroup','utf8').split('\n').includes('0::/omega-walk-work'),'STOCK_NATIVE_BOUNDARY_REQUIRED');
  // These exist and are closed before EXEC; final boundary/manifests do not yet exist.
  const originals=['request.json','prepared.ok','install.log','install.log.capture.json','build.log','build.log.capture.json','prepare-console.log','prepare-console.log.capture.json'].map(name=>{
    const p=path.join(STOCK_OUT,name),bytes=regular(p);return {path:p,sha256:digest(bytes),bytes:bytes.length};
  });
  for(const label of ['install','build','prepare-console']) {
    const c=load(path.join(STOCK_OUT,label+'.log.capture.json'));
    // capture() and console() have different number encodings; both expose complete.
    need(c.complete===true,'STOCK_NATIVE_CAPTURE_INCOMPLETE');
  }
  return {transport,originals};
}
function sourceBlobs(tree,entries) {
  // One local reader, in the same no-fetch/no-replacement environment as stockGit.
  // Size bounds come from the exact reachable blobs, not an assumed aggregate cap.
  const maxBuffer=entries.reduce((n,e)=>n+e.size+128,0);
  need(Number.isSafeInteger(maxBuffer),'STOCK_SOURCE_BATCH_SIZE_REQUIRED');
  const batch=execFileSync('git',['-c','core.fsmonitor=false','-C',tree,'cat-file','--batch'],{
    input:entries.map(e=>e.id+'\n').join(''),
    env:{PATH:process.env.PATH,LC_ALL:'C',GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'},
    maxBuffer:Math.max(16*1024*1024,maxBuffer),stdio:['pipe','pipe','pipe']});
  let offset=0;
  const blobs=entries.map(e=>{
    const newline=batch.indexOf(10,offset);
    need(newline>=offset&&batch.subarray(offset,newline).toString('ascii')===`${e.id} blob ${e.size}`,'STOCK_SOURCE_BATCH_HEADER_MISMATCH');
    const start=newline+1,end=start+e.size;
    need(end<batch.length&&batch[end]===10,'STOCK_SOURCE_BATCH_TRUNCATED');
    offset=end+1;return batch.subarray(start,end);
  });
  need(offset===batch.length,'STOCK_SOURCE_BATCH_TRAILING_DATA');
  return blobs;
}
function sourceFiles(tree,transport) {
  // nativeState proved transport minus bench/architecture is exactly SEAL_TREE.
  // Source blobs are therefore sealed bytes reachable from the shipped child.
  const roots=['packages/core/src','packages/memory/src'];
  const entries=git(tree,'ls-tree','-r','-l','-z',transport,'--',...roots).toString().split('\0').filter(Boolean).map(row=>{
    const tab=row.indexOf('\t'),p=row.slice(tab+1);
    if(!p.endsWith('.ts'))return null;
    const meta=row.slice(0,tab).trim().split(/\s+/),size=Number(meta[3]);
    need(tab>0&&meta.length===4&&meta[1]==='blob'&&/^[a-f0-9]{40}$/.test(meta[2])&&Number.isSafeInteger(size)&&size>=0&&size<=16*1024*1024,'STOCK_SOURCE_BLOB_REQUIRED');
    return {path:p,id:meta[2],size};
  }).filter(Boolean).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  const tracked=entries.map(e=>e.path);
  const observed=[];
  function visit(dir) {
    for(const e of fs.readdirSync(path.join(tree,dir),{withFileTypes:true})) {
      const p=dir+'/'+e.name;
      if(e.isDirectory())visit(p);
      else if(e.name.endsWith('.ts')){need(e.isFile(),'STOCK_SOURCE_LINK_REFUSED');observed.push(p);}
    }
  }
  roots.forEach(visit);observed.sort();
  need(JSON.stringify(tracked)===JSON.stringify(observed),'STOCK_SOURCE_COVERAGE_MISMATCH');
  const blobs=sourceBlobs(tree,entries);
  return tracked.map((p,i)=>{
    const bytes=regular(path.join(tree,p));
    need(bytes.equals(blobs[i]),'STOCK_SEALED_SOURCE_MISMATCH');
    return {path:p,sha256:digest(bytes)};
  });
}
export function observeStockBuild(tree,job,attempt) {
  tree=fs.realpathSync(tree);
  const state=nativeState(tree,job,attempt);
  const entry_files=['harness-os-runtime','harness-os-promotion-kernel','releases','harness-os-artifact-fs'].map(n=>{
    const p='packages/core/dist/'+n+'.js';return {path:p,sha256:digest(regular(path.join(tree,p)))};
  });
  return {schema:'architecture-stock-build-observation/v1',candidate_sha:SEAL,transport_sha:state.transport,tree,job,attempt,
    native_originals:state.originals,entry_files,source_files:sourceFiles(tree,state.transport),
    dependency_lock:{path:'pnpm-lock.yaml',sha256:digest(regular(path.join(tree,'pnpm-lock.yaml')))},
    observed_at:new Date().toISOString(),observed_stage:'AFTER_NATIVE_PREPARE_BEFORE_DRIVER',
    evidence_boundary:'Native install/build logs plus prepared marker and request; entry/source hashes observed by adapter. Not a signed artifact, separate admission receipt, final audit, qualification or scientific result.'};
}
export function validateStockBuild(a,receipt,experiment) {
  need(receipt.schema==='architecture-stock-build-observation/v1'&&receipt.candidate_sha===SEAL&&a['candidate-sha']===SEAL,'STOCK_OBSERVATION_REQUIRED');
  need(receipt.tree===fs.realpathSync(a['candidate-tree']),'STOCK_TREE_MISMATCH');
  const state=nativeState(receipt.tree,receipt.job,receipt.attempt);
  need(receipt.transport_sha===state.transport&&JSON.stringify(receipt.native_originals)===JSON.stringify(state.originals),'STOCK_NATIVE_ORIGINAL_DRIFT');
  const validArch03Shard=experiment==='ARCH-03'&&['S1','S2','S3'].includes(a.shard)&&receipt.job==='ARCH-03-'+a.shard;
  need(a.mode==='SMOKE'?receipt.job==='ARCH-SMOKE':(receipt.job===experiment&&['ARCH-01','ARCH-02'].includes(experiment))||validArch03Shard,'STOCK_MODE_OR_TTL_REFUSED');
  const expected=path.join(STOCK_OUT,'bench-architecture','attempt-'+receipt.attempt,receipt.job,experiment.toLowerCase());
  need(outputPath(a.out)===expected,'STOCK_DRIVER_OUTPUT_MISMATCH');
  need(regular(path.join(receipt.tree,'pnpm-lock.yaml')).equals(git(receipt.tree,'show',state.transport+':pnpm-lock.yaml')),'STOCK_LOCKFILE_DRIFT');
  need(digest(regular(path.join(receipt.tree,'pnpm-lock.yaml')))===receipt.dependency_lock.sha256,'STOCK_LOCK_OBSERVATION_DRIFT');
  need(JSON.stringify(sourceFiles(receipt.tree,state.transport))===JSON.stringify(receipt.source_files),'STOCK_SOURCE_OBSERVATION_DRIFT');
}
