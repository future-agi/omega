import json
from pathlib import Path

def analyze(root, rows, fixtures, oracle):
    expected={x['id']:x for x in oracle['cases']}; cases=[]
    for row in rows:
        e=expected[row['id']]; result={'id':row['id'],'status':row['status'],'expected':e,'row_ids':[row['id']]}
        if row['status']!='OBSERVED':cases.append(result);continue
        try:
            p=root/row['original']
            if row['kind']=='policy':
                v=json.loads(p.read_text()); evaluation=v.get('evaluation'); decision=v.get('decision')
                result.update(observed_evaluation=evaluation,observed_decision=decision,errors=v['errors'])
                result['agreement']=bool(evaluation and decision and evaluation['decision']==e['decision'] and decision['decision']==e['decision'] and evaluation['reasonCodes']==e['reason_codes'])
                result['false_acceptance']=not e['valid'] and any(x and x['decision']=='promote' for x in [evaluation,decision])
                result['false_refusal']=e['valid'] and (bool(v['errors']) or any(x and x['decision']!='promote' for x in [evaluation,decision]))
                failed_methods={x['method'] for x in v['errors']}
                result['scored']=(evaluation is not None or 'evaluatePromotionPolicy' in failed_methods) and (decision is not None or 'decidePromotion' in failed_methods)
                fixture=next(x for x in fixtures['policy'] if x['id']==row['id'])
                result.update(subject_kind=fixture['subject_kind'],mutation=fixture['mutation'])
            else:
                v=json.loads((p/'execute.json').read_text()); reloaded=json.loads((p/'reload.json').read_text())
                before=v['before'];after=v['after'];reload=reloaded['state']
                before_ids={x['decision']['id'] for x in before['ledger']}
                new=[x['decision'] for x in after['ledger'] if x['decision']['id'] not in before_ids]
                survival=all(any(y['decision']==x for y in reload['ledger']) for x in new)
                decision_delta=len(after['ledger'])-len(before['ledger']);memory_delta=len(after['memory'])-len(before['memory'])
                typed=v['error']['code'] if v['error'] else None
                returned='THROW' if v['error'] else 'RETURN'
                chain=after['memory_chain']['ok'] and after['ledger_chain']['valid'] and reload['memory_chain']['ok'] and reload['ledger_chain']['valid']
                result.update(scored=True,returned=returned,return_value=v.get('result'),typed_error=v.get('error'),typed_code=typed,tier=after['tier'],reloaded_tier=reload['tier'],decision_append_delta=decision_delta,memory_append_delta=memory_delta,new_decisions=new,decision_survival=survival if new else None,chain_checks=chain,fresh_process=v['process_pid']!=reloaded['fresh_process'])
                result['agreement']=returned==e['returned'] and typed==e['code'] and after['tier']==e['tier'] and reload['tier']==e['tier'] and decision_delta==e['decision_append_delta'] and memory_delta==e['memory_append_delta'] and survival and chain and result['fresh_process']
        except (OSError,KeyError,ValueError,TypeError) as exc: result.update(status='UNSCORED',scored=False,error=str(exc))
        cases.append(result)
    policy=[x for x in cases if x['id'].startswith('policy-')]
    invalid=[x for x in policy if not x['expected']['valid']]; valid=[x for x in policy if x['expected']['valid']]
    return {'cases':cases,'false_acceptances':{'count':sum(bool(x.get('false_acceptance')) for x in invalid),'planned_denominator':len(invalid),'scored':sum(bool(x.get('scored')) for x in invalid),'row_ids':[x['id'] for x in invalid]},'false_refusals':{'count':sum(bool(x.get('false_refusal')) for x in valid),'planned_denominator':len(valid),'scored':sum(bool(x.get('scored')) for x in valid),'row_ids':[x['id'] for x in valid]},'agreement':sum(x.get('agreement') is True for x in cases),'scheduled':len(cases),'unscored':sum(not x.get('scored',False) for x in cases),'intervals':'NOT_APPLICABLE_FIXED_CASE_CENSUS','early_validation_boundary':'Unknown event, empty argv and non-content target require no new decision; these are not ledgered refusals.'}
