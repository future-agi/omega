// Data/source-only controls; no candidate module is imported and no store is constructed.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sourceStores} from './store-source.mjs';
import {fixedEntries,qualification,rowScopes,LIMITATION} from './store-scope.mjs';
const [tree,sha,out]=process.argv.slice(2);
if(!tree||!/^[a-f0-9]{40}$/.test(sha??''))throw Error('CONTROL_COORDINATES_REQUIRED');
fs.mkdirSync(out);
const source_files=[];
for(const dir of ['packages/core/src','packages/memory/src']) {
  function walk(p) {for(const e of fs.readdirSync(p,{withFileTypes:true})) {
    const f=path.join(p,e.name);if(e.isDirectory())walk(f);
    else if(e.isFile()&&/\.ts$/.test(f))source_files.push({path:path.relative(tree,f).split(path.sep).join('/'),sha256:createHash('sha256').update(fs.readFileSync(f)).digest('hex')});
  }}walk(path.join(tree,dir));
}
const receipt={candidate_sha:sha,source_files};
const persisted=sourceStores(tree,sha,receipt,true),volatile=sourceStores(tree,sha,receipt,false);
for(const s of persisted.stores)assert.equal(s.source_commit,sha);
for(const s of persisted.stores.filter(s=>s.role!=='artifact'))assert.equal(s.backend,'File JSON');
for(const s of volatile.stores.filter(s=>s.role!=='artifact'))assert.equal(s.backend,'in-memory');
assert(persisted.stores.some(s=>s.role==='memory'&&s.implementation_kind==='class'));
const store=persisted.stores.find(s=>s.role==='memory');
assert.throws(()=>sourceStores(tree,sha,{candidate_sha:sha,source_files:[]},true),/STORE_SOURCE_DIGEST/);
const fixed={store_class:store.store_class,source_path:store.source_path,candidate_sha:sha,fix_commit:'a'.repeat(40),status:'FIXED',race_test_status:'PASS',race_test_receipt:'synthetic-only'};
const flag={candidate_sha:sha,qualified_fix:true,stores:[{...fixed,qualified_fix:true}]};
assert.equal(qualification(store,[],flag,sha),false);
assert.equal(qualification(store,[fixed],{...flag,qualified_fix:false},sha),false);
assert.equal(qualification(store,[{...fixed,candidate_sha:'b'.repeat(40)}],flag,sha),false);
assert.equal(qualification(store,[fixed],flag,sha),true);
assert.equal(fixedEntries([{store:'FileExample',verdict:'SAFE',fixOutline:'fixed by future patch'}]).length,0);
const scopes={persisted:persisted.stores,volatile:volatile.stores,pure:persisted.pure};
const terminal=(start)=>({pid:101,started_parent_mono_ms:start,elapsed_ms:3});
const rows=rowScopes('ARCH-03',{arm:'P',initial_terminal:terminal(1),recovery_terminal:terminal(5)},scopes);
assert(rows.every(s=>s.writer_count===1&&s.writer_mode==='single-writer'));
assert.throws(()=>rowScopes('ARCH-03',{arm:'P',initial_terminal:terminal(1),recovery_terminal:terminal(2)},scopes),/SINGLE_WRITER/);
assert(rowScopes('ARCH-03',{arm:'P'},scopes).every(s=>s.writer_count===0&&!s.persistence_measured));
fs.writeFileSync(path.join(out,'source-controls.json'),JSON.stringify({status:'PASS',candidate_calls:0,never_measurement:true,controls:13,limitation_line:LIMITATION,source_sha:sha,persisted,volatile},null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({status:'PASS',controls:13,candidate_calls:0,never_measurement:true}));
