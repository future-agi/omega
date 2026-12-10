#!/usr/bin/env python3
"""Run with python3 -I. Loads kit modules explicitly, never via cwd/sys.path."""
import argparse,csv,hashlib,importlib.util,json,os,pathlib,sys
HERE=pathlib.Path(__file__).resolve().parent
sys.dont_write_bytecode=True

def module(name,file):
    spec=importlib.util.spec_from_file_location(name,HERE/file); value=importlib.util.module_from_spec(spec);sys.modules[name]=value;spec.loader.exec_module(value);return value

def sha(path):
    h=hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda:stream.read(65536),b''):h.update(chunk)
    return h.hexdigest()

def data(p):return json.loads(p.read_text())

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--run',required=True);parser.add_argument('--out',required=True);a=parser.parse_args()
    root=pathlib.Path(a.run).resolve();out=pathlib.Path(a.out).resolve()
    stock=pathlib.Path(os.environ.get('OMEGA_BENCH_STOCK_OUT', '.omega/bench-out/bench-architecture')).resolve()
    historical=pathlib.Path(os.environ.get('OMEGA_BENCH_HISTORICAL_OUT', '.omega/bench-historical/architecture')).resolve()
    if not (out.is_relative_to(stock) or out.is_relative_to(historical)) or not any(__import__('re').fullmatch(r'attempt-\d{3}',part) for part in out.parts):raise ValueError('OUTPUT_OUTSIDE_LANE')
    out.mkdir()
    registration=data(root/'registration.json');receipt=data(root/'receipt.json') if (root/'receipt.json').exists() else None
    if receipt and (receipt['registration_sha256']!=sha(root/'registration.json') or receipt['raw_rows_sha256']!=sha(root/'rows.jsonl')):raise ValueError('RUN_RECEIPT_MISMATCH')
    if receipt:
        for original in receipt.get('originals',[]):
            p=(root/'originals'/original['path']).resolve()
            if not p.is_relative_to(root/'originals') or sha(p)!=original['sha256']:raise ValueError('ORIGINAL_DIGEST_MISMATCH')
    for source in registration.get('kit_files',[]):
        p=(HERE/source['path']).resolve()
        if p.parent!=HERE or sha(p)!=source['sha256']:raise ValueError('KIT_SOURCE_DRIFT')
    fixtures=data(HERE/'fixtures.json');oracle=data(HERE/'oracle.json')
    if registration['fixture_sha256']!=sha(HERE/'fixtures.json') or registration['oracle_sha256']!=sha(HERE/'oracle.json'):raise ValueError('FROZEN_INPUT_DRIFT')
    durability=module('store_scope_helpers','store_scope.py')
    store_scope=registration.get('store_scope')
    if not store_scope or store_scope.get('candidate_sha')!=registration['candidate_sha']:raise ValueError('REGISTRATION_STORE_SCOPE_REQUIRED')
    rows={};schedule={x['id']:x for x in registration['schedule']}
    if len(schedule)!=len(registration['schedule']):raise ValueError('DUPLICATE_SCHEDULE_ID')
    if (root/'rows.jsonl').exists():
        with (root/'rows.jsonl').open() as stream:
            for line in stream:
                row=json.loads(line);key=row['id']
                if key in rows or key not in schedule:raise ValueError('DUPLICATE_OR_UNREGISTERED_ROW')
                if row['mode']!=registration['mode'] or row['candidate_sha']!=registration['candidate_sha']:raise ValueError('MIXED_BUILD_OR_MODE')
                if row.get('original') and not (root/row['original']).resolve().is_relative_to(root/'originals'):raise ValueError('ORIGINAL_PATH_ESCAPE')
                durability.validate_row(row,store_scope)
                rows[key]=row
    if registration['experiment']=='ARCH-02':
        for row in rows.values():
            operations=root/(row.get('original') or ('originals/'+row['id']))/'operations.jsonl'
            if operations.exists():
                with operations.open() as stream:
                    for line in stream:
                        op=json.loads(line)
                        if not isinstance(op,dict) or 'store_scope' not in op:raise ValueError('OP_STORE_SCOPE_REQUIRED')
                        durability.validate_row({**row,**op},store_scope)
    module('statistics_helpers','statistics.py')
    name={'ARCH-01':'promotion','ARCH-02':'overhead','ARCH-03':'recovery'}[registration['experiment']]
    analyzer=module('analysis_'+name,'analyze-'+name+'.py')
    census=analyzer.complete_census(root,schedule,rows) if name=='overhead' else [rows.get(key,{**s,'status':'NOT_RUN','injected':False,'reason':'No terminal raw row; not imputed'}) for key,s in schedule.items()]
    for row in census:
        if 'store_scope' not in row:row['store_scope']=durability.missing_scope(registration['experiment'],row,store_scope)
    scope_rows={row['id']:row for row in census}
    result=analyzer.analyze(root,census,fixtures,oracle)
    result['durability_limitation_line']=durability.LIMITATION
    result['interpretation_scope']='Only the listed store implementations, backends, source commits and per-root writer counts were exercised. Contrasts retain both labeled store scopes; no pooled cross-backend durability claim is permitted.'
    registry=durability.ScopeRegistry(scope_rows,store_scope)
    durability.decorate_result(result,list(schedule),registry)
    report={'schema':'architecture-summary/v2','experiment':registration['experiment'],'mode':registration['mode'],'candidate_sha':registration['candidate_sha'],'evidence_status':'SMOKE_NOT_A_RESULT' if registration['mode']=='SMOKE' else ('MEASURED_PENDING_INDEPENDENT_AUDIT' if receipt else 'FAILED_EVIDENCE_INCOMPLETE'),'run_root':str(root),'registration_sha256':sha(root/'registration.json'),'receipt_sha256':sha(root/'receipt.json') if receipt else None,'row_ids':list(schedule),'store_scope_ids':registry.refs(list(schedule)),'store_scope_registry':registry.stores,'row_scope_ids':registry.row_scope_ids,'durability_limitation_line':durability.LIMITATION,'result':result,'census':[{**{k:r.get(k) for k in ['id','status','reason','execution_evidence']},'store_scope_ids':registry.row_scope_ids[r['id']]} for r in census]}
    with (out/'summary.json').open('x') as stream:json.dump(report,stream,indent=2,allow_nan=False);stream.write('\n')
    def walk(value,pointer,ids):
        if isinstance(value,dict):
            ids=durability.contributing_ids(value,ids)
            for k,v in value.items():
                if k not in ['row_ids','store_scope_ids']:yield from walk(v,pointer+'/'+k.replace('~','~0').replace('/','~1'),ids)
        elif isinstance(value,list):
            for i,v in enumerate(value):yield from walk(v,pointer+'/'+str(i),ids)
        else:yield {'store_scope_ids':registry.refs(ids),'durability_limitation_line':durability.LIMITATION,'cell':pointer,'value':value,'row_ids':ids,'raw_rows':str(root/'rows.jsonl'),'receipt':str(root/'receipt.json') if receipt else None,'receipt_sha256':report['receipt_sha256'],'registration_sha256':report['registration_sha256'],'evidence_class':report['evidence_status']}
    # Stream cells to both formats; never retain tens of thousands of provenance dicts.
    with (out/'table.csv').open('x',newline='') as table,(out/'cell-provenance.json').open('x') as provenance:
        writer=csv.DictWriter(table,fieldnames=['cell','value','row_ids','raw_rows','receipt','receipt_sha256','registration_sha256','evidence_class','store_scope_ids','durability_limitation_line']);writer.writeheader()
        provenance.write('[');first=True
        for cell in walk(result,'/result',list(schedule)):
            writer.writerow({**cell,'value':json.dumps(cell['value']),'row_ids':json.dumps(cell['row_ids']),'store_scope_ids':json.dumps(cell['store_scope_ids'])})
            provenance.write('\n' if first else ',\n');json.dump(cell,provenance,allow_nan=False,separators=(',',':'));first=False
        provenance.write('\n]\n')
    with (out/'analysis-receipt.json').open('x') as stream:json.dump({'mode':registration['mode'],'input_receipt_sha256':report['receipt_sha256'],'summary_sha256':sha(out/'summary.json'),'table_sha256':sha(out/'table.csv'),'provenance_sha256':sha(out/'cell-provenance.json'),'analysis_modules':{p.name:sha(p) for p in sorted(HERE.glob('*.py'))}},stream,indent=2);stream.write('\n')
if __name__=='__main__':main()
