// Stock EXEC output lives exclusively in the venue's pulled kit/out subtree.
import fs from 'node:fs';
import path from 'node:path';
export const STOCK_OUT=process.env.OMEGA_BENCH_STOCK_OUT||path.resolve('.omega/bench-out');
export const BENCH_OUT=STOCK_OUT+'/bench-architecture';
export function outputPath(value) {
  const absolute=path.resolve(value);
  const stock=absolute.startsWith(BENCH_OUT+'/') && /^attempt-\d{3}\/(ARCH-SMOKE|ARCH-01|ARCH-02|ARCH-03-S[123])(\/|$)/.test(path.relative(BENCH_OUT,absolute));
  const histBase=process.env.OMEGA_BENCH_HISTORICAL_OUT?path.resolve(process.env.OMEGA_BENCH_HISTORICAL_OUT):null;
  const historical=Boolean(histBase && absolute.startsWith(histBase+'/') && /\/attempt-\d{3}(\/|$)/.test(absolute));
  if(!stock&&!historical)throw Error('OUTPUT_NOT_IN_COLLECTED_LANE_ROOT');
  // Never follow an output ancestor supplied as a symlink.
  for(let p=absolute;;p=path.dirname(p)) {
    try {if(fs.lstatSync(p).isSymbolicLink())throw Error('OUTPUT_SYMLINK_REFUSED');}
    catch(e){if(e.code!=='ENOENT')throw e;}
    if(p===path.dirname(p))break;
  }
  return absolute;
}
export function createStockRoot(attempt,job) {
  if(!/^\d{3}$/.test(attempt)||!['ARCH-SMOKE','ARCH-01','ARCH-02','ARCH-03-S1','ARCH-03-S2','ARCH-03-S3'].includes(job))throw Error('STOCK_JOB_COORDINATES_REQUIRED');
  if(!fs.statSync(STOCK_OUT).isDirectory())throw Error('STOCK_PREPARE_REQUIRED');
  const root=outputPath(path.join(BENCH_OUT,'attempt-'+attempt,job));
  for(const p of [BENCH_OUT,path.dirname(root)]) {
    try{fs.mkdirSync(p);}catch(e){if(e.code!=='EEXIST'||!fs.lstatSync(p).isDirectory())throw e;}
  }
  fs.mkdirSync(root); // The job root itself MUST be absent, including on a retry.
  return root;
}
