import json,math
from statistics import mean,median
from statistics_helpers import paired,cluster_pooled_quantiles


def finite_time(value):
    return type(value) in (int,float) and math.isfinite(value) and value>=0


def terminal_started(value):
    return isinstance(value,dict) and finite_time(value.get('started_parent_mono_ms')) and (
        (type(value.get('pid')) is int and value['pid']>0) or isinstance(value.get('launch_error'),dict))


def execution_evidence(root,row):
    """Status/scheduling alone never establishes an attempt; retain failed launches too."""
    sources=[]
    if terminal_started(row.get('terminal')):sources.append('raw_row.terminal')
    relative=row.get('original') or 'originals/'+row['id']
    directory=(root/relative).resolve()
    if not directory.is_relative_to((root/'originals').resolve()):raise ValueError('ORIGINAL_PATH_ESCAPE')
    for filename in ['worker.started.json','worker.terminal.json']:
        path=directory/filename
        if not path.exists():continue
        value=json.loads(path.read_text())
        if filename=='worker.started.json':
            valid=isinstance(value,dict) and value.get('schema')=='architecture-overhead-start/v1' and all(value.get(k)==row[k] for k in ['id','block','arm']) and type(value.get('pid')) is int and value['pid']>0 and finite_time(value.get('started_mono_ms'))
        else:valid=terminal_started(value)
        if not valid:raise ValueError('INVALID_EXECUTION_EVIDENCE')
        sources.append(path.relative_to(root).as_posix())
    return sources


def complete_census(root,schedule,raw):
    """Missing terminal rows are unstarted only when no retained start/exit proves entry."""
    census=[]
    for key,registered in schedule.items():
        row=dict(raw.get(key,{**registered,'status':'NOT_RUN','injected':False,'reason':'No terminal raw row or execution evidence'}))
        evidence=execution_evidence(root,row)
        row['execution_evidence']=evidence
        if key not in raw and evidence:
            row.update(status='INCOMPLETE',reason='Started/attempted worker lacks a terminal raw row; outcome not imputed')
        census.append(row)
    return census

def analyze(root,rows,fixtures,oracle):
    config=fixtures['overhead']; by={}; descriptive=[]; incomplete=[]
    evidence={r['id']:execution_evidence(root,r) for r in rows}
    scheduled_blocks={r['block'] for r in rows}
    attempted_rows=[r for r in rows if evidence[r['id']]]
    attempted_blocks={r['block'] for r in attempted_rows}
    for row in rows:
        if row['status']!='OBSERVED' or not evidence[row['id']]: incomplete.append(row['id']);continue
        try:
            p=root/row['original']; block=json.loads((p/'block.json').read_text()); operations=[]
            with (p/'operations.jsonl').open() as stream:
                for line in stream: operations.append(json.loads(line))
            steady=[x['latency_us'] for x in operations if x['phase']=='steady'];cold=[x['latency_us'] for x in operations if x['phase']=='cold']
            if not block['correct'] or len(steady)!=block['steady']['n'] or len(cold)!=1 or not all(x['governance_reach'] and x['correct_status'] for x in operations): raise ValueError('CORRECTNESS_OR_REACH_FAILURE')
            item={'id':row['id'],'arm':row['arm'],'block':row['block'],'order':row['order'],'data':block,'process_to_ready_ms':row['terminal'].get('process_to_ready_ms'),'steady':steady,'cold':cold[0],'input_hashes':[x['input_sha256'] for x in operations],'semantic_hashes':[x['semantic_sha256'] for x in operations]}
            by.setdefault(row['block'],{})[row['arm']]=item
            descriptive.append({'id':row['id'],'arm':row['arm'],'block':row['block'],'median_us':median(steady),'cold_us':cold[0],'cpu_us_per_op':block['steady']['cpu_us']/len(steady),'root_bytes_per_op':block['steady']['root_delta_bytes']/len(steady),'ledger_bytes_per_op':block['steady']['ledger_delta_bytes']/len(steady),'ledger_appends':block['steady']['ledger_appends'],'decision_size_bytes_summary':{'count':len(block['decision_sizes_bytes']),'mean':mean(block['decision_sizes_bytes']) if block['decision_sizes_bytes'] else 0,'range':[min(block['decision_sizes_bytes']),max(block['decision_sizes_bytes'])] if block['decision_sizes_bytes'] else [0,0]},'parent_process_to_ready_ms':row['terminal'].get('process_to_ready_ms'),'runtime_init_ms':block['runtime_init_ms'],'process_to_runtime_ms':block['process_to_runtime_ms'],'wall_ms':block['steady']['wall_ms'],'row_ids':[row['id']]})
        except (OSError,KeyError,ValueError,TypeError):incomplete.append(row['id'])
    pairs=[]
    for key,v in by.items():
        if set(v)!=set('UG'):continue
        if v['U']['input_hashes']!=v['G']['input_hashes'] or v['U']['semantic_hashes']!=v['G']['semantic_hashes']:
            incomplete.extend([v['U']['id'],v['G']['id']]);continue
        u=median(v['U']['steady']);g=median(v['G']['steady'])
        pairs.append({'block':key,'U':v['U'],'G':v['G'],'delta':g-u,'percent':100*(g-u)/u,'order':v['U']['order']})
    pairs.sort(key=lambda x:x['order']);n=config['resamples'];seed=config['bootstrap_seed'];ps=config['permutation_seed']
    primary=paired([x['delta'] for x in pairs],seed,ps,n);pct=paired([x['percent'] for x in pairs],seed,ps,n);pct.pop('p_two_sided',None)
    primary['row_ids']=[p[a]['id'] for p in pairs for a in 'UG'];pct['row_ids']=primary['row_ids']
    primary['alpha']=0.05
    secondary={}
    metrics={'cpu_us_per_op':lambda x:x['data']['steady']['cpu_us']/x['data']['steady']['n'],'wall_ms_per_op':lambda x:x['data']['steady']['wall_ms']/x['data']['steady']['n'],'ledger_bytes_per_op':lambda x:x['data']['steady']['ledger_delta_bytes']/x['data']['steady']['n'],'root_bytes_per_op':lambda x:x['data']['steady']['root_delta_bytes']/x['data']['steady']['n'],'runtime_init_ms':lambda x:x['data']['runtime_init_ms'],'process_to_ready_ms':lambda x:x['process_to_ready_ms']}
    for key,metric in metrics.items():
        selected=[p for p in pairs if metric(p['G']) is not None and metric(p['U']) is not None]
        values=[metric(p['G'])-metric(p['U']) for p in selected]
        secondary[key]={'mean_signed_G_minus_U':mean(values) if values else None,'n_blocks':len(selected),'descriptive':True,'row_ids':[p[a]['id'] for p in selected for a in 'UG']}
    arms={}
    for arm in 'UG':
        selected=[p[arm] for p in pairs]; cold=[v['cold'] for v in selected]
        arms[arm]={'steady_pooled_quantiles_us':cluster_pooled_quantiles([v['steady'] for v in selected],seed,n),'cold_median_us':median(cold) if cold else None,'cold_range_us':[min(cold),max(cold)] if cold else None,'cold_n':len(cold),'row_ids':[v['id'] for v in selected]}
    adjacent=[mean([p['delta'] for p in pairs[i:i+2]]) for i in range(0,len(pairs)-1,2)]
    sensitivity=paired(adjacent,seed+1,ps+1,n);sensitivity['descriptive']=True;sensitivity['cluster']='adjacent retained block pairs; omitted unpaired tail';sensitivity['row_ids']=primary['row_ids']
    return {'primary_delta_us':primary,'paired_percent_difference':pct,'secondary_signed_contrasts':secondary,'scheduled_blocks':len(scheduled_blocks),'attempted_blocks':len(attempted_blocks),'unstarted_blocks':len(scheduled_blocks-attempted_blocks),'attempted_row_ids':[r['id'] for r in attempted_rows],'attempt_evidence':[{'row_ids':[r['id']],'sources':evidence[r['id']]} for r in attempted_rows],'usable_blocks':len(pairs),'incomplete_row_ids':sorted(set(incomplete)),'per_arm':arms,'block_descriptives':descriptive,'block_order':[{k:p[k] for k in ['block','order','delta','percent']} for p in pairs],'adjacent_block_sensitivity':sensitivity,'scope':'Conditional on measured host/storage and usable paired blocks; sole confirmatory endpoint is primary_delta_us. Intervals spanning zero are unresolved, not equivalence.'}
