from statistics import mean,median
from statistics_helpers import paired

def analyze(root,rows,fixtures,oracle):
    config=fixtures['restart']; panels=[]; contrasts=[]
    for boundary in [*config['boundaries'],'no_crash']:
        for arm in 'PV':
            subset=[r for r in rows if r['boundary']==boundary and r['arm']==arm]
            attempted=[r for r in subset if r.get('injected') or boundary=='no_crash' and r['status'] not in ['NOT_RUN','NOT_INSTRUMENTABLE']]
            scores=[r.get('score',{}) for r in attempted]
            panel={'boundary':boundary,'arm':arm,'planned':len(subset),'attempted':len(attempted),'correct_settlements':sum(r.get('correct_settlement') is True for r in attempted),'safe_refusals':sum(s.get('safe_refusal') is True for s in scores),'effect_reconciled':sum(s.get('effect_reconciled') is True for s in scores),'unknown_score':sum(not s.get('scored',False) for s in scores),'row_ids':[r['id'] for r in subset],'dispositions':{status:sum(r['status']==status for r in subset) for status in sorted(set(r['status'] for r in subset))}}
            for key in ['unsafe_acceptance','silent_loss','duplicate_effect']:
                panel[key]={'count':sum(s.get(key) is True for s in scores),'unknown':sum(s.get(key) is None for s in scores)}
            panel['decision_survival_before_adapter']={'present':sum(s.get('decision_survival_before_adapter') is True for s in scores),'lost':sum(s.get('decision_survival_before_adapter') is False for s in scores),'not_applicable_or_unscored':sum(s.get('decision_survival_before_adapter') is None for s in scores)}
            panel['phase_spans']=[{'row_id':r['id'],'spans':r.get('score',{}).get('spans'),'safe_terminal_ms':r.get('kill_to_safe_terminal_ms'),'settlement_ms':r.get('kill_to_settlement_ms'),'capped_settlement_ms':r.get('capped_kill_to_settlement_ms')} for r in attempted]
            panel['audit_queries']=[{'row_id':r['id'],'before_adapter':r.get('score',{}).get('audit_before_adapter'),'after_adapter':r.get('score',{}).get('audit'),'record_survival':r.get('score',{}).get('record_survival_before_adapter')} for r in attempted]
            panel['correct_settlement_fraction']=panel['correct_settlements']/len(attempted) if attempted else None
            panel['effect_reconciliation_fraction']=panel['effect_reconciled']/len(attempted) if attempted else None
            capped=[r['capped_kill_to_settlement_ms'] for r in attempted if r.get('injected') and r.get('capped_kill_to_settlement_ms') is not None]
            time_mean=paired(capped,config['bootstrap_seed'],config['permutation_seed'],config['resamples']);time_mean.pop('p_two_sided',None)
            panel['mean_capped_kill_to_settlement_ms']=time_mean
            success=[r['kill_to_settlement_ms'] for r in attempted if r.get('kill_to_settlement_ms') is not None]
            panel['conditional_success_time_ms']={'n':len(success),'mean':mean(success) if success else None,'median':median(success) if success else None,'range':[min(success),max(success)] if success else None,'conditional_success_only':True}
            panels.append(panel)
        if boundary in ['during_activation','no_crash']:continue
        blocks={}
        for row in rows:
            if row['boundary']==boundary and row.get('injected'):blocks.setdefault(row['block'],{})[row['arm']]=row
        pairs=[b for b in blocks.values() if set(b)==set('PV')]
        delta=[int(b['P'].get('correct_settlement') is True)-int(b['V'].get('correct_settlement') is True) for b in pairs]
        times=[b['P']['capped_kill_to_settlement_ms']-b['V']['capped_kill_to_settlement_ms'] for b in pairs]
        contrast=paired(delta,config['bootstrap_seed'],config['permutation_seed'],config['resamples'])
        timecontrast=paired(times,config['bootstrap_seed'],config['permutation_seed'],config['resamples']);timecontrast.pop('p_two_sided',None)
        contrasts.append({'boundary':boundary,'settlement_persisted_minus_volatile':contrast,'capped_time_ms_persisted_minus_volatile':timecontrast,'exploratory':True,'row_ids':[b[a]['id'] for b in pairs for a in 'PV']})
    return {'panels':panels,'contrasts':contrasts,'interval_warning':'Whole matched workload-block resampling. Degenerate intervals do not bound rare risk. Missing injection checkpoints have no invented kill timestamps or capped observations. No-crash controls are separate.','scope':'Process-crash recovery with local simulated effects and explicit adapter-assisted settlement; not automatic recovery, host loss, or arbitrary external effects.'}
