"""Synthetic reducer input ONLY. Never candidate provenance or measured rows."""
SHA='fea6293519e557c47b61f842cb34398b3ad3f116'
LIMITATION='File-backed JSON stores are subject to the durable-1 class issue unless the measured class is in the fixed list at that candidate SHA and a qualified fix with a passing race test is supplied at run time.'
def fixture():
    store={'role':'promotion','store_class':'SyntheticFileStore','implementation_kind':'class','backend':'File JSON','file_format':'JSON','source_path':'packages/core/src/synthetic-control.ts','source_commit':SHA,'source_sha256':'0'*64,'qualified_fix':False,'fixed_list_match':False,'limitation':LIMITATION}
    scope={'candidate_sha':SHA,'persisted':[store],'volatile':[],'pure':{},'triage_inputs':[{'value':[]},{'value':[]}],'qualified_fix_input':{'value':{'candidate_sha':SHA,'qualified_fix':False,'stores':[]}}}
    row_store={**store,'writer_count':1,'writer_mode':'single-writer','writer_count_basis':'synthetic control only','persistence_measured':False,'registered_max_writers_per_root':1}
    return scope,[row_store]
