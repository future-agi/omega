// resource-scaler.mjs — RSI decides bounded team/member counts from live host resources (CPU load + free RAM).
// Separation of concerns: this gates the process/agent count by host headroom; the adaptive budget + HA fallback
// regulate the API call rate underneath (back off on 429 / overflow to OpenRouter). So we scale the host
// without runaway: more idle CPU + free RAM => more teams + bigger teams, up to the hard caps.
import os from "node:os";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";
// The workload is API-BOUND (CPU sits idle WAITING on Gemini), so CPU-idle alone under-reads true headroom ~3x.
// Read the shared budget's rolling window (win: {t0, ok, bo}, maintained by adaptive-budget.mjs) for the
// CURRENT 429 rate. NOT the lifetime `backoffs` counter — that only ever grows, so `1 - backoffs/8`
// decayed to 0 forever after the first 8 events and the scaler flew blind on the true bottleneck.
export const apiHeadroom=({env=process.env,readFile=readFileSync}={})=>{
  const budgetFile=env.OMEGA_GEM_BUDGET_FILE||resolve(resolveRuntimeLayout({env}).stateRoot,"adaptive-budget.json");
  try{ const b=JSON.parse(readFile(budgetFile,"utf8"));
       const w=b.win||{}; const ok=Number(w.ok)||0, bo=Number(w.bo)||0, n=ok+bo;
       if(n<5) return 1; // too little recent signal => optimistic (cold start / idle window)
       // head 1.0 at a 0% quota-error rate, linearly down to 0 at >=20% (sustained-throttle territory).
       return Math.max(0,Math.min(1, 1-(bo/n)/0.2)); }
  catch{ return 1; } // file absent (cold start / just reset) => optimistic: API is fine.
};
export function decideScale({maxTeams=6, maxMembers=16, minTeams=1, minMembers=3, env=process.env}={}){
  const cores=os.cpus().length;
  const load=os.loadavg()[0];                            // 1-min load average
  const freeGB=os.freemem()/1e9, totalGB=os.totalmem()/1e9;
  const cpuHead=Math.max(0,Math.min(1,(cores-load)/cores));   // fraction of CPU idle — UNDER-reads on an API-bound workload
  const ramHead=Math.max(0,Math.min(1,freeGB/totalGB));       // Host caches can make "free" memory read low before pressure is critical.
  const apiHead=apiHeadroom({env});                           // API-rate headroom from shared budget backoffs (the TRUE bottleneck)
  const ramBrake=freeGB<1.0?0.5:1.0; // Brake only when free memory is genuinely critical.
  // Take the MAX of CPU-idle and API-headroom: when the API isn't throttling we scale up even if CPU reads idle (it's idle WAITING on the API). RAM brake still clamps.
  const head=Math.max(0,Math.min(1, Math.max(cpuHead, apiHead)*ramBrake));
  const teams=Math.max(minTeams, Math.min(maxTeams, Math.round(minTeams+(maxTeams-minTeams)*head)));
  const members=Math.max(minMembers, Math.min(maxMembers, Math.round(minMembers+(maxMembers-minMembers)*head)));
  return { teams, members, head:+head.toFixed(2), load:+load.toFixed(1), cores, freeGB:+freeGB.toFixed(1),
           cpuHead:+cpuHead.toFixed(2), ramHead:+ramHead.toFixed(2), apiHead:+apiHead.toFixed(2),
           reason:`load ${load.toFixed(1)}/${cores} (cpuHead ${(cpuHead*100).toFixed(0)}%, apiHead ${(apiHead*100).toFixed(0)}%), free ${freeGB.toFixed(0)}/${totalGB.toFixed(0)}GB -> ${teams} teams x ${members} members` };
}
