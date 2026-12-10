#!/usr/bin/env python3
"""Data-only full analysis-entry controls; synthetic rows are never candidate results."""
import os
import argparse,hashlib,json,pathlib,subprocess,sys,importlib.util
sys.dont_write_bytecode=True
HERE=pathlib.Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('synthetic_scope',HERE/'scope_control_data.py');synthetic_scope=importlib.util.module_from_spec(spec);spec.loader.exec_module(synthetic_scope)
STORE_SCOPE,ROW_STORES=synthetic_scope.fixture()
p=argparse.ArgumentParser();p.add_argument('--out',required=True);a=p.parse_args()
out=pathlib.Path(a.out).resolve()
if not (out.is_relative_to(pathlib.Path(os.environ.get('OMEGA_BENCH_HISTORICAL_OUT', '.omega/bench-historical/architecture')).resolve()) or out.is_relative_to(pathlib.Path(os.environ.get('OMEGA_BENCH_STOCK_OUT', '.omega/bench-out/bench-architecture')).resolve())) or not any(__import__('re').fullmatch(r'attempt-\d{3}',part) for part in out.parts):raise ValueError('CONTROL_OUTPUT_OUTSIDE_ATTEMPT')
out.mkdir()

def save(path,value):
    with path.open('x') as stream:json.dump(value,stream,indent=2,allow_nan=False);stream.write('\n')

def sha(path):
    h=hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda:stream.read(65536),b''):h.update(chunk)
    return h.hexdigest()

fixtures=json.loads((HERE/'fixtures.json').read_text())
schedule=[{'id':b['id']+'-'+arm,'block':b['id'],'arm':arm,'order':order,'position':position} for order,b in enumerate(fixtures['overhead']['blocks']) for position,arm in enumerate(b['order'])]
index={r['id']:r for r in schedule}
first=fixtures['overhead']['blocks'][0]['id'];second=fixtures['overhead']['blocks'][1]['id']
SHA='fea6293519e557c47b61f842cb34398b3ad3f116'


def terminal(code=0,timed_out=False):
    return {'pid':101,'started_parent_mono_ms':1,'code':code,'signal':'SIGKILL' if timed_out else None,'timed_out':timed_out,'launch_error':None,'process_to_ready_ms':2}


def row(key,status='OBSERVED',evidence=True,code=0,timed_out=False):
    value={'store_scope':ROW_STORES,**index[key],'experiment':'ARCH-02','mode':'SMOKE','candidate_sha':SHA,'status':status,'original':'originals/'+key,'receipt':'receipt.json','control_only':True}
    if evidence:value['terminal']=terminal(code,timed_out)
    return value


def successful_originals(root,key):
    r=index[key];directory=root/'originals'/key;directory.mkdir(exist_ok=True)
    save(directory/'block.json',{'correct':True,'steady':{'n':1,'cpu_us':1,'wall_ms':1,'root_delta_bytes':1,'ledger_delta_bytes':0,'ledger_appends':0},'decision_sizes_bytes':[],'runtime_init_ms':1,'process_to_runtime_ms':1,'control_only':True})
    with (directory/'operations.jsonl').open('x') as stream:
        for phase in ['cold','steady']:stream.write(json.dumps({'store_scope':ROW_STORES,'phase':phase,'latency_us':2 if r['arm']=='U' else 3,'governance_reach':True,'correct_status':True,'input_sha256':'synthetic-matched-input','semantic_sha256':'synthetic-matched-output','control_only':True})+'\n')

cases=[
    {'id':'zero-start','rows':[],'attempted':0,'usable':0},
    {'id':'one-of-thirty-complete','rows':[row(first+'-U'),row(first+'-G')],'attempted':1,'usable':1},
    {'id':'partial-pair','rows':[row(first+'-U')],'attempted':1,'usable':0},
    {'id':'failed-and-timeout-arms','rows':[row(first+'-U','INCOMPLETE',code=1),row(second+'-G','INCOMPLETE',code=None,timed_out=True)],'attempted':2,'usable':0},
    {'id':'started-no-terminal-row','rows':[],'marker':first+'-U','attempted':1,'usable':0},
    {'id':'terminal-original-no-raw-row','rows':[],'orphan_terminal':first+'-G','attempted':1,'usable':0},
    {'id':'status-alone-not-entry','rows':[row(first+'-U',evidence=False)],'attempted':0,'usable':0},
    {'id':'paired-failed-arm','rows':[row(first+'-U'),row(first+'-G','INCOMPLETE',code=1)],'attempted':1,'usable':0}
]
records=[]
for case in cases:
    root=out/case['id'];root.mkdir();(root/'originals').mkdir()
    for raw in case['rows']:
        if raw['status']=='OBSERVED':successful_originals(root,raw['id'])
    if case.get('marker'):
        key=case['marker'];directory=root/'originals'/key;directory.mkdir()
        save(directory/'worker.started.json',{'schema':'architecture-overhead-start/v1',**{k:index[key][k] for k in ['id','arm','block']},'pid':102,'started_mono_ms':1,'control_only':True})
    if case.get('orphan_terminal'):
        directory=root/'originals'/case['orphan_terminal'];directory.mkdir();save(directory/'worker.terminal.json',terminal(1))
    registration={'store_scope':STORE_SCOPE,'experiment':'ARCH-02','mode':'SMOKE','candidate_sha':SHA,'schedule':schedule,'fixture_sha256':sha(HERE/'fixtures.json'),'oracle_sha256':sha(HERE/'oracle.json'),'kit_files':[{'path':p.name,'sha256':sha(p)} for p in sorted(HERE.glob('*.py'))],'evidence_class':'DATA_ONLY_CONTROL_NOT_MEASUREMENT','control_only':True}
    save(root/'registration.json',registration)
    with (root/'rows.jsonl').open('x') as stream:
        for raw in case['rows']:stream.write(json.dumps(raw)+'\n')
    save(root/'receipt.json',{'registration_sha256':sha(root/'registration.json'),'raw_rows_sha256':sha(root/'rows.jsonl'),'originals':[{'path':p.relative_to(root/'originals').as_posix(),'sha256':sha(p)} for p in sorted((root/'originals').rglob('*')) if p.is_file()],'control_only':True})
    argv=[sys.executable,'-I',str(HERE/'analyze.py'),'--run',str(root),'--out',str(root/'analysis')]
    with (root/'analysis.stdout').open('x') as stdout,(root/'analysis.stderr').open('x') as stderr:
        run=subprocess.run(argv,cwd=HERE,stdout=stdout,stderr=stderr,timeout=20,check=False)
    save(root/'analysis.terminal.json',{'argv':argv,'exit':run.returncode,'control_only':True})
    assert run.returncode==0,case['id']
    report=json.loads((root/'analysis'/'summary.json').read_text());result=report['result']
    expected={'scheduled_blocks':30,'attempted_blocks':case['attempted'],'usable_blocks':case['usable'],'unstarted_blocks':30-case['attempted']}
    for key,value in expected.items():assert result[key]==value,(case['id'],key,result[key],value)
    assert len(report['census'])==60,case['id']
    if case.get('marker') or case.get('orphan_terminal'):
        key=case.get('marker') or case['orphan_terminal']
        c=next(r for r in report['census'] if r['id']==key)
        assert c['status']=='INCOMPLETE' and c['execution_evidence'],case['id']
        assert key in result['incomplete_row_ids'] and key in result['attempted_row_ids']
    for raw in case['rows']:
        if raw.get('terminal') and raw['status']=='INCOMPLETE':assert raw['id'] in result['incomplete_row_ids'] and raw['id'] in result['attempted_row_ids']
    cells=json.loads((root/'analysis'/'cell-provenance.json').read_text())
    for key,value in expected.items():
        cell=next(c for c in cells if c['cell']=='/result/'+key)
        assert cell['value']==value and cell['receipt_sha256']==sha(root/'receipt.json') and len(cell['row_ids'])==60
    records.append({'id':case['id'],'status':'PASS','expected':expected,'observed':{k:result[k] for k in expected},'analysis_receipt':str(root/'analysis'/'analysis-receipt.json')})
save(out/'controls-result.json',{'schema':'architecture-overhead-accounting-controls/v1','status':'PASS','candidate_calls':0,'never_measurement':True,'controls':records})
print(json.dumps({'status':'PASS','candidate_calls':0,'controls':len(records),'scope':'Scheduled/attempted/usable accounting through full analysis entry on synthetic rows only'}))
