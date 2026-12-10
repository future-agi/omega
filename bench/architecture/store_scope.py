"""Rule-394 validation shared by the reducer and data-only controls. No product imports."""
import hashlib,json,re

def writer_mode(count,pure=False):
    return 'no-store' if pure else 'no-writer-observed' if count==0 else 'single-writer' if count==1 else 'concurrent'
LIMITATION='File-backed JSON stores are subject to the durable-1 class issue unless the measured class is in the fixed list at that candidate SHA and a qualified fix with a passing race test is supplied at run time.'
HEX=re.compile(r'^[a-f0-9]{40}$'); HASH=re.compile(r'^[a-f0-9]{64}$')
BACKENDS={'File JSON','SQLite','in-memory','filesystem blobs'}

def fixed_entries(value):
    out=[]
    if isinstance(value,list):
        for v in value:out.extend(fixed_entries(v))
    elif isinstance(value,dict):
        if (value.get('status')=='FIXED' and value.get('race_test_status')=='PASS'
            and value.get('store_class') and value.get('source_path')
            and HEX.fullmatch(value.get('candidate_sha','')) and HEX.fullmatch(value.get('fix_commit',''))
            and value.get('race_test_receipt')):out.append(value)
        for v in value.values():
            if isinstance(v,(list,dict)):out.extend(fixed_entries(v))
    return out

def qualified(store,scope):
    sha=scope['candidate_sha'];flags=scope['qualified_fix_input']['value']
    def match(x):return all(x.get(k)==store[k] for k in ['store_class','source_path']) and x.get('candidate_sha')==sha
    entries=[e for item in scope['triage_inputs'] for e in fixed_entries(item['value']) if match(e)]
    claims=[e for e in flags['stores'] if match(e)]
    return (flags.get('candidate_sha')==sha and flags.get('qualified_fix') is True and len(entries)==len(claims)==1
            and claims[0].get('qualified_fix') is True and claims[0].get('race_test_status')=='PASS'
            and claims[0].get('fix_commit')==entries[0]['fix_commit']
            and claims[0].get('race_test_receipt')==entries[0]['race_test_receipt'])

def validate_row(row,scope):
    if not isinstance(row.get('store_scope'),list) or not row['store_scope']:raise ValueError('STORE_SCOPE_REQUIRED')
    pure=row['experiment']=='ARCH-01' and row.get('kind')=='policy'
    expected=[scope['pure']] if pure else (scope['volatile'] if row['experiment']=='ARCH-03' and row['arm']=='V' else scope['persisted'])
    roles=['policy'] if pure else {'ARCH-01':['memory','promotion'],'ARCH-02':['promotion'],'ARCH-03':['memory','promotion','processes','queue','artifact']}[row['experiment']]
    expected={s['role']:s for s in expected if s['role'] in roles}
    if len(row['store_scope'])!=len(expected) or {s.get('role') for s in row['store_scope']}!=set(expected):raise ValueError('STORE_ROLE_CENSUS_MISMATCH')
    for store in row['store_scope']:
        for key in ['store_class','backend','source_path','source_commit','source_sha256','writer_mode']:
            if not isinstance(store.get(key),str) or not store[key]:raise ValueError('STORE_FIELD_REQUIRED:'+key)
        if store['backend'] not in BACKENDS or not HEX.fullmatch(store['source_commit']) or store['source_commit']!=row['candidate_sha'] or not HASH.fullmatch(store['source_sha256']):raise ValueError('STORE_SOURCE_COORDINATE_INVALID')
        if type(store.get('writer_count')) is not int or store['writer_count']<0:raise ValueError('STORE_WRITER_COUNT_REQUIRED')
        if store['writer_mode']!=writer_mode(store['writer_count'],pure):raise ValueError('WRITER_MODE_MISMATCH')
        if type(store.get('persistence_measured')) is not bool:raise ValueError('PERSISTENCE_MEASURED_REQUIRED')
        if store['persistence_measured'] and (pure or store['writer_count']==0 or store['backend']=='in-memory'):raise ValueError('PERSISTENCE_SCOPE_MISMATCH')
        store.setdefault('qualified_fix',False)
        if store['backend']=='File JSON' and not qualified(store,scope) and store.get('limitation') is None:store['limitation']=LIMITATION
        for key,value in expected[store['role']].items():
            if store.get(key)!=value:raise ValueError('REGISTERED_STORE_MISMATCH:'+key)
        if store.get('qualified_fix') is not qualified(store,scope):raise ValueError('FIX_QUALIFICATION_MISMATCH')
        # The reducer also enforces this, rather than trusting a producer's prose field.
        limitation=LIMITATION if store['backend']=='File JSON' and not qualified(store,scope) else None
        if store.get('limitation')!=limitation:raise ValueError('DURABLE_1_LIMITATION_REQUIRED')
    return row

def cell_scope(ids,rows,scope):
    groups={}
    for row_id in ids:
        if row_id not in rows:raise ValueError('CELL_ROW_NOT_REGISTERED')
        for store in rows[row_id]['store_scope']:
            key=json.dumps(store,sort_keys=True,separators=(',',':'))
            entry=groups.setdefault(key,{**store,'row_ids':[]});entry['row_ids'].append(row_id)
    if not ids:
        # An empty estimate still names registered implementations; it is explicitly unmeasured.
        for row in rows.values():
            for original in row['store_scope']:
                store={**original,'writer_count':0,'writer_mode':writer_mode(0,original.get('implementation_kind')=='pure-function-no-store'),'persistence_measured':False,'writer_count_basis':'registered scope only; this cell has no observed rows'}
                key=json.dumps(store,sort_keys=True,separators=(',',':'))
                groups.setdefault(key,{**store,'row_ids':[]})
    return list(groups.values())

class ScopeRegistry:
    """One copy per distinct scope; row membership is stored once, outside each cell."""
    def __init__(self,rows,scope):
        self.stores={};self.row_scope_ids={};self.cache={}
        for row_id,row in rows.items():
            self.row_scope_ids[row_id]=list(dict.fromkeys(self.intern(s) for s in row['store_scope']))
        self.empty_ids=[self.intern({k:v for k,v in s.items() if k!='row_ids'}) for s in cell_scope([],rows,scope)]

    def intern(self,store):
        canonical=json.dumps(store,sort_keys=True,separators=(',',':'),ensure_ascii=True,allow_nan=False)
        key='scope-'+hashlib.sha256(canonical.encode('utf-8')).hexdigest()
        if key in self.stores and self.stores[key]!=store:raise ValueError('SCOPE_HASH_COLLISION')
        if key not in self.stores:self.stores[key]=dict(store)
        return key

    def refs(self,ids):
        key=tuple(ids)
        if key not in self.cache:
            if any(row_id not in self.row_scope_ids for row_id in ids):raise ValueError('CELL_ROW_NOT_REGISTERED')
            self.cache[key]=list(dict.fromkeys(sid for row_id in ids for sid in self.row_scope_ids[row_id])) if ids else self.empty_ids
        return self.cache[key]

def contributing_ids(value,ids):
    # Per-row ARCH-03 phase/audit records must not inherit the whole panel's rows.
    if 'row_id' in value:
        single=[value['row_id']]
        if 'row_ids' in value and value['row_ids']!=single:raise ValueError('CONFLICTING_CELL_ROW_IDS')
        return single
    return value.get('row_ids',ids)

def decorate_result(value,ids,registry):
    """Compact references only; full store records live in summary.store_scope_registry."""
    if isinstance(value,dict):
        ids=contributing_ids(value,ids)
        for key,v in list(value.items()):
            if key not in ['row_ids','store_scope_ids']:decorate_result(v,ids,registry)
        value['store_scope_ids']=registry.refs(ids)
    elif isinstance(value,list):
        for v in value:decorate_result(v,ids,registry)

def missing_scope(experiment,row,scope):
    pure=experiment=='ARCH-01' and row.get('kind')=='policy'
    selected=[scope['pure']] if pure else (scope['volatile'] if experiment=='ARCH-03' and row['arm']=='V' else scope['persisted'])
    roles=['policy'] if pure else {'ARCH-01':['memory','promotion'],'ARCH-02':['promotion'],'ARCH-03':['memory','promotion','processes','queue','artifact']}[experiment]
    # A missing row has configured stores but NO observed writer count; it never becomes a pass.
    return [{**s,'writer_count':0,'writer_mode':writer_mode(0,pure),'writer_count_basis':'missing terminal row; NOT measured','persistence_measured':False,'registered_max_writers_per_root':0 if pure else 1} for s in selected if s['role'] in roles]
