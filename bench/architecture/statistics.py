"""Data-only seeded block inference. No candidate imports and no chart generation."""
import bisect, collections, random, statistics

def mean(x):
    return statistics.fmean(x) if x else None

def quantile(values, p):
    if not values: return None
    x = sorted(values); h = (len(x)-1)*p; lo = int(h); hi = min(lo+1,len(x)-1)
    return x[lo] + (x[hi]-x[lo])*(h-lo)

def ci(values): return [quantile(values,.025),quantile(values,.975)]

def paired(differences, seed, permutation_seed, resamples=10000):
    if not differences: return {'n_blocks':0,'estimate':None,'ci95':None,'p_two_sided':None}
    rng=random.Random(seed); n=len(differences); estimate=mean(differences)
    draws=[sum(differences[rng.randrange(n)] for _ in range(n))/n for _ in range(resamples)]
    perm=random.Random(permutation_seed)
    extreme=sum(abs(sum(d*(1 if perm.getrandbits(1) else -1) for d in differences)/n)>=abs(estimate)-1e-15 for _ in range(resamples))
    return {'n_blocks':n,'estimate':estimate,'ci95':ci(draws),'p_two_sided':(extreme+1)/(resamples+1),'resamples':resamples,'seed':seed,'permutation_seed':permutation_seed}

def cluster_pooled_quantiles(blocks, seed, resamples=10000):
    if not blocks: return None
    blocks=[sorted(x) for x in blocks]; domain=sorted(set(v for b in blocks for v in b)); n=len(blocks)
    rng=random.Random(seed); result={p:[] for p in [.5,.95,.99]}
    def value_at(k,weights):
        left=0;right=len(domain)-1
        while left<right:
            mid=(left+right)//2
            count=sum(w*bisect.bisect_right(blocks[i],domain[mid]) for i,w in weights.items())
            if count>k:right=mid
            else:left=mid+1
        return domain[left]
    for _ in range(resamples):
        weights=collections.Counter(rng.randrange(n) for _ in range(n)); size=sum(w*len(blocks[i]) for i,w in weights.items())
        for p in result:
            h=(size-1)*p; lo=int(h); frac=h-lo
            a=value_at(lo,weights); b=value_at(min(lo+1,size-1),weights)
            result[p].append(a+(b-a)*frac)
    pooled=[v for b in blocks for v in b]
    return {str(p):{'estimate':quantile(pooled,p),'ci95':ci(draws),'resamples':resamples,'unit':'whole arm/block resampling','descriptive':True} for p,draws in result.items()}
