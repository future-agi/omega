#!/usr/bin/env python3
"""Registry-aware R4 copy of data-only full reducer controls; synthetic inputs are not measurements."""
import argparse,copy,hashlib,importlib.util,json,pathlib,subprocess,sys
sys.dont_write_bytecode=True
HERE=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('synthetic_scope',HERE/'scope_control_data.py');fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
p=argparse.ArgumentParser();p.add_argument('--out',required=True);a=p.parse_args();out=pathlib.Path(a.out);out.mkdir()
def save(p,x):
    with p.open('x') as f:json.dump(x,f,indent=2);f.write('\n')
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
scope,stores=fixture.fixture();block=json.loads((HERE/'fixtures.json').read_text())['overhead']['blocks'][0]
schedule=[{'id':block['id']+'-U','block':block['id'],'arm':'U','order':0,'position':0}]
base={**schedule[0],'experiment':'ARCH-02','mode':'SMOKE','candidate_sha':fixture.SHA,'status':'INCOMPLETE','receipt':'receipt.json','store_scope':stores,'control_only':True}
cases=[('file-unqualified',None,True),('missing-store-class','store_class',False),('missing-backend','backend',False),('missing-writer-count','writer_count',False),('missing-source-path','source_path',False),('missing-source-commit','source_commit',False),('no-fixed-flag','qualified_fix',True),('wrong-sha','wrong_sha',False),('forged-qualified-fix','forge',False),('missing-scope','scope',False)]
records=[]
for name,mutation,passed in cases:
    root=out/name;root.mkdir();(root/'originals').mkdir();row=copy.deepcopy(base)
    if mutation=='scope':del row['store_scope']
    elif mutation=='wrong_sha':row['store_scope'][0]['source_commit']='b'*40
    elif mutation=='forge':row['store_scope'][0]['qualified_fix']=True;row['store_scope'][0]['limitation']=None
    elif mutation:
        del row['store_scope'][0][mutation]
        if mutation=='qualified_fix':row['store_scope'][0].pop('limitation')
    save(root/'registration.json',{'store_scope':scope,'experiment':'ARCH-02','mode':'SMOKE','candidate_sha':fixture.SHA,'schedule':schedule,'fixture_sha256':sha(HERE/'fixtures.json'),'oracle_sha256':sha(HERE/'oracle.json'),'kit_files':[],'control_only':True})
    with (root/'rows.jsonl').open('x') as f:f.write(json.dumps(row)+'\n')
    save(root/'receipt.json',{'registration_sha256':sha(root/'registration.json'),'raw_rows_sha256':sha(root/'rows.jsonl'),'originals':[],'control_only':True})
    argv=[sys.executable,'-I',str(HERE/'analyze.py'),'--run',str(root),'--out',str(root/'analysis')]
    with (root/'stdout.log').open('x') as stdout,(root/'stderr.log').open('x') as stderr:r=subprocess.run(argv,stdout=stdout,stderr=stderr,timeout=30)
    assert (r.returncode==0)==passed,(name,r.returncode)
    if passed:
        summary=json.loads((root/'analysis/summary.json').read_text());cells=json.loads((root/'analysis/cell-provenance.json').read_text())
        assert summary['durability_limitation_line']==fixture.LIMITATION
        assert cells and all(c['durability_limitation_line']==fixture.LIMITATION for c in cells)
        assert all(s['limitation']==fixture.LIMITATION and s['qualified_fix'] is False for c in cells for sid in c['store_scope_ids'] for s in [summary['store_scope_registry'][sid]])
        assert all(all(k in s for k in ['store_class','backend','source_path','source_commit','writer_count','writer_mode']) for c in cells for sid in c['store_scope_ids'] for s in [summary['store_scope_registry'][sid]])
    records.append({'control':name,'expected':'ACCEPT_WITH_LIMITATION' if passed else 'REDUCER_REFUSAL','observed_exit':r.returncode,'status':'PASS'})
save(out/'controls-result.json',{'status':'PASS','candidate_calls':0,'never_measurement':True,'controls':records})
print(json.dumps({'status':'PASS','controls':len(records),'candidate_calls':0,'never_measurement':True}))
