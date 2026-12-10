// adaptive-budget.mjs — shared, rate-aware concurrency: SCALE UP when clean, BACK OFF on 429s. Gemini-only.
// All harnesses import makeAdaptiveGem() and share one state-root cap, so a 429 in any
// sub-society lowers the cap for ALL of them (coordinated back-off), and sustained success raises it toward the ceiling.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";
const BF=process.env.OMEGA_GEM_BUDGET_FILE||resolve(resolveRuntimeLayout().stateRoot,"adaptive-budget.json");
// floor/ceil ALWAYS come from code/env every read (never pinned by the persisted file); only `cap` + counters persist.
const FLOOR=()=>Number(process.env.OMEGA_GEM_FLOOR||12);
const CEIL=()=>Math.max(1,Number(process.env.OMEGA_GEM_CEIL||96));
const NUM_TEAMS=()=>Math.max(1,Number(process.env.NUM_TEAMS||1)); // TRUE GLOBAL coordination: N team-processes share one global cap.
const sane=(n,fb)=>{const v=Number(n);return Number.isFinite(v)?v:fb;};
// SHARED-CAP INTEGRITY: the persisted cap is FLEET-WIDE. It must NEVER be clamped into THIS
// process's env ceil — canary/smoke lanes run with OMEGA_GEM_CEIL=1/8, and clamping cap into
// [floor, localCeil] on write made every canary write re-pin the whole fleet's cap to the floor
// (the cap could never climb no matter the AIMD constants). A low-CEIL process bounds ITSELF at
// admission time (effCap below) and never climbs the shared cap past its own ceil; the persisted
// value stays global.
const normalize=(p={})=>({
  ...p,
  cap: Math.max(1,sane(p.cap,40)),
  ok: Math.max(0,sane(p.ok,0)),
  backoffs: Math.max(0,sane(p.backoffs,0)),
  floor: FLOOR(),
  ceil: Math.max(FLOOR(),CEIL()),
});
// Rolling ok/backoff window: resource-scaler needs a CURRENT 429 rate — the lifetime `backoffs`
// counter is monotonic, so any headroom derived from it decays to 0 forever after a few events.
const WINDOW_MS=()=>Math.max(60000,Number(process.env.OMEGA_GEM_WINDOW_MS||900000));
const bumpWin=(c,k)=>{const now=Date.now();let w=c.win;if(!w||!Number.isFinite(Number(w.t0))||now-Number(w.t0)>WINDOW_MS())w={t0:now,ok:0,bo:0};w[k]=(Number(w[k])||0)+1;c.win=w;};
const rd=()=>{let p; try{p=JSON.parse(readFileSync(BF,"utf8"));}catch{p={cap:40,ok:0,backoffs:0};} return normalize(p);};
const wr=(c)=>{try{writeFileSync(BF,JSON.stringify({cap:Math.max(1,sane(c.cap,FLOOR())),ok:Math.max(0,sane(c.ok,0)),backoffs:Math.max(0,sane(c.backoffs,0)),win:c.win||null,floor:c.floor,ceil:c.ceil}));}catch{}};
// Per-process effective cap = floor(min(global cap, local ceil) / NUM_TEAMS): N teams x cap/N
// approximate the intended global cap (no fork-bomb); the local env ceil bounds this process only.
const effCap=(c)=>Math.max(1,Math.floor(Math.min(c.cap,CEIL())/NUM_TEAMS()));
// 2026-07-03 FIX — the cap was permanently pinned at floor (12/96). Two causes, both here:
//  (1) the single is429() predicate treated ordinary NETWORK blips (ECONNRESET/ETIMEDOUT/fetch
//      failed/…) as quota exhaustion, so every transient fault slashed the shared cap. Split it:
//      isQuota() = real quota only → drops the cap; isTransient() = network/timeout → RETRY but
//      NEVER drop the cap. Retry gate = either; backoff gate = quota only.
//  (2) the climb was 20 clean calls for +1 while ONE error dropped it -4, so with a ~2-3% real
//      backoff rate the cap could never leave the floor. Softened steps (BACKOFF_STEP/OKS_PER_STEP
//      below) let the AIMD settle at the true Vertex ceiling without manufacturing a 429 storm.
const isQuota=(e)=>/429|exhausted|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(String((e&&e.message)||e||""));
const isTransient=(e)=>/fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|socket|timeout/i.test(String((e&&e.message)||e||""));
const isRetryable=(e)=>isQuota(e)||isTransient(e);
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const RETRIES=()=>Math.max(1,Number(process.env.OMEGA_GEM_ADAPTIVE_RETRIES||4));
// 2/8, not 1/5: AIMD equilibrates where drops ≈ climbs, i.e. 429 rate ≈ 1/(1+STEP·OKS). 1/5 settles
// at ~17% quota errors — each one stamping a fleet-wide cooldown — while 2/8 settles near ~6%.
const BACKOFF_STEP=()=>Math.max(1,Number(process.env.OMEGA_GEM_BACKOFF_STEP||2));
const OKS_PER_STEP=()=>Math.max(3,Number(process.env.OMEGA_GEM_OKS_PER_STEP||8));
const backoffMs=(attempt,active)=>Math.min(60000,1500*Math.pow(1.7,attempt)+Math.floor(active*120)+Math.floor(Math.random()*500));
export function makeAdaptiveGem(){
  let active=0; const q=[];
  const pump=()=>{const c=rd(); while(active<effCap(c) && q.length) q.shift()();};
  function gem(fn){return new Promise((res,rej)=>{
    const run=async()=>{active++;
      try{
        for(let attempt=0;;attempt++){
          try{ const v=await fn(); const c=rd(); if(++c.ok>=OKS_PER_STEP() && c.cap<c.ceil){c.cap=Math.min(c.ceil,c.cap+1);c.ok=0;} bumpWin(c,"ok"); wr(c); res(v); return; }
          catch(e){
            if(!isRetryable(e)||attempt>=RETRIES()) throw e;
            // Only a REAL quota error lowers the shared cap; transient network faults just retry.
            if(isQuota(e)){ const c=rd(); c.cap=Math.max(c.floor,c.cap-BACKOFF_STEP()); c.ok=0; c.backoffs=(c.backoffs||0)+1; bumpWin(c,"bo"); wr(c); }
            await sleep(backoffMs(attempt,active));
          }
        }
      }
      catch(e){ if(isQuota(e)){ const c=rd(); c.cap=Math.max(c.floor,c.cap-BACKOFF_STEP()); c.ok=0; c.backoffs=(c.backoffs||0)+1; bumpWin(c,"bo"); wr(c); } rej(e); }
      finally{ active--; pump(); }
    };
    const c=rd(); active<effCap(c) ? run() : q.push(run);
  });}
  return { gem, cap:()=>rd().cap, effCap:()=>effCap(rd()) };
}
