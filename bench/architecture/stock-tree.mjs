// Shallow-safe provenance: read only the transported child and its reachable tree.
// The accepted rig deliberately cuts parent traversal at the shipped commit.
// No seal/ancestor object, fetch, Git write, or external inventory is required.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
export const SEAL='bbaf4184dbbfe1c9d43efe7220f2cc0e6209117d';
// git rev-parse <SEAL>^{tree}, verified on the host before ref creation/review.
export const SEAL_TREE='7d687af80fcfdf7e14255e71237b5ed190e79c30';
function need(ok,code){if(!ok)throw Error(code);}
export function stockGit(tree,...argv) {
  return execFileSync('git',['-c','core.fsmonitor=false','-C',tree,...argv],{
    env:{PATH:process.env.PATH,LC_ALL:'C',GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'},
    maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']});
}
const oid=(kind,bytes)=>createHash('sha1').update(`${kind} ${bytes.length}\0`).update(bytes).digest('hex');
function object(tree,kind,id) {
  need(/^[a-f0-9]{40}$/.test(id),'STOCK_OBJECT_ID_REQUIRED');
  const bytes=stockGit(tree,'cat-file',kind,id);
  need(oid(kind,bytes)===id,'STOCK_OBJECT_DIGEST_MISMATCH');
  return bytes;
}
function treeRows(bytes) {
  const rows=[],names=new Set();
  for(let start=0;start<bytes.length;) {
    const nul=bytes.indexOf(0,start),end=nul+21,space=bytes.indexOf(32,start);
    need(nul>start&&end<=bytes.length&&space>start&&space<nul,'STOCK_TREE_ENCODING_REQUIRED');
    const mode=bytes.subarray(start,space).toString('ascii'),name=bytes.subarray(space+1,nul);
    need(['40000','100644','100755','120000','160000'].includes(mode)&&name.length>0&&!name.includes(47),'STOCK_TREE_ENTRY_REQUIRED');
    const key=name.toString('hex');need(!names.has(key),'STOCK_TREE_DUPLICATE_ENTRY');names.add(key);
    rows.push({mode,name,head:bytes.subarray(start,nul+1),id:bytes.subarray(nul+1,end).toString('hex'),raw:bytes.subarray(start,end)});
    start=end;
  }
  return rows;
}
function named(rows,name) {
  const found=rows.filter(r=>r.name.equals(Buffer.from(name)));
  need(found.length===1&&found[0].mode==='40000','STOCK_BENCH_DIRECTORY_REQUIRED');return found[0];
}
export function validateStockTree(tree,transport) {
  // cat-file reads the raw parent header even when rev-list hides it as shallow.
  const commit=object(tree,'commit',transport),separator=commit.indexOf('\n\n');
  need(separator>0,'STOCK_COMMIT_HEADERS_REQUIRED');
  const headers=commit.subarray(0,separator).toString('utf8').split('\n');
  need(headers.filter(x=>x.startsWith('parent ')).join('\n')===`parent ${SEAL}`,'STOCK_SINGLE_SEAL_PARENT_REQUIRED');
  const trees=headers.filter(x=>x.startsWith('tree '));
  need(trees.length===1&&/^tree [a-f0-9]{40}$/.test(trees[0]),'STOCK_COMMIT_TREE_REQUIRED');
  const root=treeRows(object(tree,'tree',trees[0].slice(5))),bench=named(root,'bench');
  const rows=treeRows(object(tree,'tree',bench.id)),architecture=named(rows,'architecture');
  // Undo only the new bench/architecture subtree, preserving every other entry's
  // exact byte order, mode, name and object ID. The reconstructed root must equal
  // the pinned sealed root: no product/dependency/other-bench edit can pass.
  const oldBench=oid('tree',Buffer.concat(rows.filter(r=>r!==architecture).map(r=>r.raw)));
  const restored=Buffer.concat(root.map(r=>r===bench?Buffer.concat([r.head,Buffer.from(oldBench,'hex')]):r.raw));
  need(oid('tree',restored)===SEAL_TREE,'STOCK_BENCH_ONLY_CHILD_REQUIRED');
  const files=stockGit(tree,'ls-tree','-r','-z',transport,'--','bench/architecture').toString('utf8').split('\0').filter(Boolean);
  need(files.length>0&&files.every(x=>/^100644 blob [a-f0-9]{40}\tbench\/architecture\/[A-Za-z0-9_./-]+$/.test(x)),'STOCK_REGULAR_BENCH_FILES_REQUIRED');
  return {candidate_sha:SEAL,sealed_tree:SEAL_TREE,transport_sha:transport,bench_files:files.length};
}
