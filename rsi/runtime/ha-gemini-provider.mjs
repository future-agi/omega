// ha-gemini-provider.mjs — HIGH-AVAILABILITY Gemini 3.5 Flash: tries Vertex first, FALLS BACK to OpenRouter's
// google/gemini-3.5-flash (SAME model — zero benchmark-integrity cost) on a 429/quota error. OpenRouter has no Vertex
// rate limit, so this lifts the throughput ceiling while staying 100% Gemini-3.5-Flash. Keeps the vertex:gemini-3.5-flash
// id so NO harness call-site changes — drop-in replacement for createVertexGeminiProvider.
import { readFileSync, appendFileSync, writeFileSync, statSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";
const RUNTIME_LAYOUT=resolveRuntimeLayout();
const CORE=RUNTIME_LAYOUT.coreDist;
const { createVertexGeminiProvider, ChatCompletionsCompatibleProvider }=await import(CORE);
// RETRYABLE split (2026-07-03): quota vs overload vs transient are DIFFERENT signals. Only a real
// quota error may lower the shared adaptive cap; 503/overloaded gets the fleet cooldown but keeps
// the cap; a plain network blip just retries locally. The old single predicate slashed the shared
// cap -4 and stamped a fleet-wide cooldown on every ECONNRESET.
const isQuotaErr=(e)=>/429|exhausted|RESOURCE_EXHAUSTED|quota|rate.?limit|too many/i.test(String((e&&e.message)||e||""));
const isOverloadErr=(e)=>/503|overloaded|unavailable/i.test(String((e&&e.message)||e||""));
const isTransientErr=(e)=>/fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|socket/i.test(String((e&&e.message)||e||""));
const is429=(e)=>isQuotaErr(e)||isOverloadErr(e)||isTransientErr(e); // retry/fallback gate (name kept for call sites)
const isVertexInvalidArg=(e)=>/400|INVALID_ARGUMENT|Request contains an invalid argument/i.test(String((e&&e.message)||e||""));
// ── LLM-CALL LOG: every Gemini call (prompt + response + transport) appended to one JSONL file ──
const LLMLOG=process.env.OMEGA_LLM_LOG||resolve(RUNTIME_LAYOUT.stateRoot,"llm-calls.jsonl");
const flatMsgs=(req)=>{try{const m=req?.messages||req?.input||req;if(Array.isArray(m))return m.map(x=>`[${x.role||"?"}] ${typeof x.content==="string"?x.content:JSON.stringify(x.content)}`).join("\n");return JSON.stringify(m);}catch{return"";}};
const chunkText=(c)=>{try{return c?.delta?.content??c?.content??c?.text??c?.choices?.[0]?.delta?.content??(typeof c==="string"?c:"")??"";}catch{return"";}};
let _llmN=0;
const LLMLOG_MAX_BYTES=Math.max(16,Number(process.env.OMEGA_LLM_LOG_MAX_MB||256))*1024*1024;
const LLMLOG_PROMPT_CHARS=Math.max(0,Number(process.env.OMEGA_LLM_LOG_PROMPT_CHARS||800));
const LLMLOG_RESPONSE_CHARS=Math.max(0,Number(process.env.OMEGA_LLM_LOG_RESPONSE_CHARS||1200));
const rotateLLMLog=()=>{try{if(statSync(LLMLOG).size>LLMLOG_MAX_BYTES)renameSync(LLMLOG,LLMLOG+"."+Date.now()+".bak");}catch{}};
const logLLM=(rec)=>{try{if((++_llmN%25)===0)rotateLLMLog();appendFileSync(LLMLOG,JSON.stringify({n:_llmN,ts:new Date().toISOString(),model:rec.model,transport:rec.transport,kind:rec.kind,promptChars:String(rec.prompt||"").length,respChars:String(rec.response||"").length,prompt:String(rec.prompt||"").slice(0,LLMLOG_PROMPT_CHARS),response:String(rec.response||"").slice(0,LLMLOG_RESPONSE_CHARS),...(rec.error?{error:rec.error}:{})})+"\n");}catch{}};
const MAX_PROMPT_CHARS=Number(process.env.OMEGA_GEM_MAX_PROMPT_CHARS||3000000);
const preflightPrompt=(prompt)=>{if(MAX_PROMPT_CHARS>0&&String(prompt||"").length>MAX_PROMPT_CHARS)throw new Error("INVALID_ARGUMENT: input token count exceeds preflight promptChars="+String(prompt||"").length+" maxPromptChars="+MAX_PROMPT_CHARS);};
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const RL=process.env.OMEGA_GEM_RATE_LIMIT_FILE||resolve(RUNTIME_LAYOUT.stateRoot,"gemini-rate-limit.json");
const ABF=process.env.OMEGA_GEM_BUDGET_FILE||resolve(RUNTIME_LAYOUT.stateRoot,"adaptive-budget.json");
const MAX_VERTEX_RETRIES=()=>Math.max(1,Number(process.env.OMEGA_GEM_VERTEX_RETRIES||6));
const MAX_RETRY_SLEEP_MS=()=>Math.max(5000,Number(process.env.OMEGA_GEM_MAX_RETRY_SLEEP_MS||60000));
const readRL=()=>{try{return JSON.parse(readFileSync(RL,"utf8"));}catch{return{until:0,streak:0};}};
const writeRL=(s)=>{try{writeFileSync(RL,JSON.stringify(s));}catch{}};
const noteAdaptiveQuota=()=>{try{const floor=Number(process.env.OMEGA_GEM_FLOOR||12); const step=Math.max(1,Number(process.env.OMEGA_GEM_BACKOFF_STEP||2)); const c=JSON.parse(readFileSync(ABF,"utf8")); c.cap=Math.max(floor,Number(c.cap||40)-step); c.ok=0; c.backoffs=(Number(c.backoffs)||0)+1; const now=Date.now(); const wm=Math.max(60000,Number(process.env.OMEGA_GEM_WINDOW_MS||900000)); let w=c.win; if(!w||!Number.isFinite(Number(w.t0))||now-Number(w.t0)>wm)w={t0:now,ok:0,bo:0}; w.bo=(Number(w.bo)||0)+1; c.win=w; writeFileSync(ABF,JSON.stringify(c));}catch{}};
const waitSharedCooldown=async()=>{const until=Number(readRL().until||0);const ms=until-Date.now();if(ms>0)await sleep(Math.min(ms,MAX_RETRY_SLEEP_MS()));};
const noteQuota=(attempt)=>{noteAdaptiveQuota();const cur=readRL();const streak=Math.min(20,Number(cur.streak||0)+1);const ms=Math.min(MAX_RETRY_SLEEP_MS(),2500*Math.pow(1.55,Math.min(8,streak+attempt)))+Math.floor(Math.random()*500);writeRL({until:Date.now()+ms,streak,lastQuotaAt:new Date().toISOString()});return ms;};
const noteOverload=(attempt)=>{const cur=readRL();const streak=Math.min(20,Number(cur.streak||0)+1);const ms=Math.min(MAX_RETRY_SLEEP_MS(),2500*Math.pow(1.55,Math.min(8,streak+attempt)))+Math.floor(Math.random()*500);writeRL({until:Date.now()+ms,streak,lastOverloadAt:new Date().toISOString()});return ms;};
// quota → cap-drop + fleet cooldown; overload → fleet cooldown only; transient → short local sleep, no shared state.
const notePressure=(e,attempt)=>isQuotaErr(e)?noteQuota(attempt):(isOverloadErr(e)?noteOverload(attempt):Math.min(4000,750*(attempt+1))+Math.floor(Math.random()*250));
const noteOk=()=>{const cur=readRL();if(Number(cur.streak||0)>0&&Date.now()>=Number(cur.until||0))writeRL({...cur,streak:Math.max(0,Number(cur.streak||0)-1),until:0,lastOkAt:new Date().toISOString()});};
// PER-CALL REQUEST TIMEOUT — gemini-3.5-flash is a THINKING model: on a hard reasoning prompt (e.g. an ARC puzzle) it
// can think ~210s+ before emitting any output (measured: a real ARC solve returned at 213s). The deadline MUST exceed
// that thinking time or every hard call is cut off mid-think and the task dies. Default 360s (margin over the ~213s
// observed); only a call that blows past that is treated as a true hang and retried. 0 disables. (Was 60s — that was a
// regression: it guillotined the slow-but-working thinking calls.)
const REQ_TIMEOUT_MS=()=>Math.max(0,Number(process.env.OMEGA_GEM_REQ_TIMEOUT_MS||360000));
const withTimeout=(p,ms,label)=>{ if(!(ms>0))return p; let t; const to=new Promise((_,j)=>{t=setTimeout(()=>j(Object.assign(new Error("OMEGA_REQ_TIMEOUT "+label+" exceeded "+ms+"ms (hung call)"),{omegaTimeout:true})),ms);}); return Promise.race([Promise.resolve(p).finally(()=>clearTimeout(t)),to]); };
async function* withGeneratorTimeout(iterable, ms, label) {
  if (!(ms > 0)) {
    yield* iterable;
    return;
  }
  const iterator = iterable[Symbol.asyncIterator]();
  while (true) {
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(Object.assign(new Error("OMEGA_REQ_TIMEOUT " + label + " stream chunk exceeded " + ms + "ms"), { omegaTimeout: true }));
      }, ms);
    });
    try {
      const nextPromise = iterator.next();
      const result = await Promise.race([nextPromise, timeoutPromise]);
      clearTimeout(timeoutId);
      if (result.done) break;
      yield result.value;
    } catch (err) {
      clearTimeout(timeoutId);
      throw err;
    }
  }
}
async function generateWithRetries(provider,req,{model,transport,prompt,retryTimeout=true}){
  let last;
  for(let attempt=0;attempt<=MAX_VERTEX_RETRIES();attempt++){
    await waitSharedCooldown();
    try{const r=await withTimeout(provider.generate(req),REQ_TIMEOUT_MS(),"generate");noteOk();logLLM({model,transport:attempt?transport+"(quota-retry"+attempt+")":transport,kind:"generate",prompt,response:r?.content});return r;}
    catch(e){last=e;const retryable=is429(e)||(e.omegaTimeout&&retryTimeout);if(!retryable||attempt>=MAX_VERTEX_RETRIES()){logLLM({model,transport,kind:"generate",prompt,error:String(e&&e.message).slice(0,200)});throw e;}const ms=e.omegaTimeout?Math.min(2000,500*(attempt+1)):notePressure(e,attempt);logLLM({model,transport:transport+(e.omegaTimeout?"(timeout-retry"+attempt+")":"(quota-backoff)"),kind:"generate",prompt,error:String(e&&e.message).slice(0,200)});await sleep(ms);}
  }
  throw last;
}
async function* streamWithRetries(provider,req,{model,transport,prompt}){
  let last;
  for(let attempt=0;attempt<=MAX_VERTEX_RETRIES();attempt++){
    await waitSharedCooldown();
    let n=0,acc="";
    try{for await(const c of withGeneratorTimeout(provider.stream(req),REQ_TIMEOUT_MS(),"stream")){n++;acc+=chunkText(c);yield c;}noteOk();logLLM({model,transport:attempt?transport+"(quota-retry"+attempt+")":transport,kind:"stream",prompt,response:acc});return;}
    catch(e){e.omegaStreamChunks=n;e.omegaStreamAccumulated=acc;last=e;const retryable=is429(e)||(e.omegaTimeout&&n===0);if(!retryable||attempt>=MAX_VERTEX_RETRIES()){logLLM({model,transport,kind:"stream",prompt,response:acc,error:String(e&&e.message).slice(0,200)});throw e;}const ms=e.omegaTimeout?Math.min(2000,500*(attempt+1)):notePressure(e,attempt);logLLM({model,transport:transport+(e.omegaTimeout?"(timeout-retry"+attempt+")":"(quota-backoff)"),kind:"stream",prompt,response:acc,error:String(e&&e.message).slice(0,200)});await sleep(ms);}
  }
  throw last;
}
// OVERFLOW SPEND CAP: OpenRouter balance is THIN (~$39). Cap fallback calls so we never drain/go negative. When the cap
// is hit, stop overflowing — sleep + retry VERTEX instead (free SA quota). Shared across processes via a counter file.
const FBF=process.env.OMEGA_OR_FALLBACK_FILE||resolve(RUNTIME_LAYOUT.stateRoot,"or-fallback-count.json");
const MAX_FB=Number(process.env.OMEGA_OR_MAX_FALLBACKS ?? 0); // default-off: live traces showed OpenRouter credit 402s; set explicitly to overflow.
const readFB=()=>{try{return JSON.parse(readFileSync(FBF,"utf8")).fb||0;}catch{return 0;}};
const bumpFB=()=>{const v=readFB()+1;try{require("node:fs").writeFileSync(FBF,JSON.stringify({fb:v}));}catch{}return v;};
let FB=0; export const fallbackCount=()=>readFB();
import { createRequire as _cr } from "node:module"; const require=_cr(import.meta.url);
const configuredSecret=(valueKeys,fileKey)=>{
  for(const key of valueKeys){const value=String(process.env[key]||"").trim();if(value)return value;}
  const file=String(process.env[fileKey]||"").trim();
  return file?readFileSync(file,"utf8").trim():"";
};
export function createHAGeminiProvider({serviceAccount, project, location="global", model="gemini-3.5-flash"}){
  // MAX CONFIG (explicit, both transports): reasoning_effort "high" = full thinking budget; no output cap; full context.
  const EFFORT=process.env.OMEGA_GEM_EFFORT||"high";
  // EFFORT LADDER: a THINKING model can think past the request deadline on a hard prompt (hung call → empty response
  // → the member never proposes → infinite degraded loop, the failure we diagnosed live). On a hung-call TIMEOUT, drop
  // the reasoning budget one rung (configured → "low" → none) so the call RETURNS in bounded time instead of retrying
  // the identical hang forever. The model stays gemini-3.5-flash; only its thinking budget shrinks. Default-ON;
  // OMEGA_GEM_EFFORT_LADDER=0 restores the old behavior (a timeout just retries the same effort).
  const LADDER_ON=process.env.OMEGA_GEM_EFFORT_LADDER!=="0";
  const vertex=createVertexGeminiProvider({serviceAccount,project,location,model,reasoningEffort:EFFORT});
  const vertexLow=createVertexGeminiProvider({serviceAccount,project,location,model,reasoningEffort:"low"});
  const vertexPlain=createVertexGeminiProvider({serviceAccount,project,location,model,reasoningEffort:""});
  const orKey=configuredSecret(["OMEGA_OPENROUTER_API_KEY","OPENROUTER_API_KEY"],"OMEGA_OPENROUTER_KEY_FILE");
  const or=orKey?new ChatCompletionsCompatibleProvider({id:vertex.id,apiKey:orKey,baseUrl:"https://openrouter.ai/api/v1",model:"google/"+model,reasoningEffort:EFFORT,defaultHeaders:{"HTTP-Referer":"https://omega.local","X-Title":"omega-rsi"}}):null;
	  const capped=()=>readFB()>=MAX_FB;
	  // QWEN OVERFLOW TIER (2026-07-03, owner-directed): when Vertex 429s (the real evening ceiling),
	  // spill to Alibaba DashScope Qwen — a DIFFERENT model family with high limits + funded credits,
	  // so an overflow call SUCCEEDS instead of failing. Unlike the OpenRouter tier (thin $39, same
	  // gemini model, default-off), Qwen is a distinct model: overflow-served cells are model-MIXED,
	  // logged transport "qwen:<model>" so attribution stays honest. Default model = best available
	  // (qwen3.7-max). No spend cap by default (owner has good limits); OMEGA_QWEN_MAX_FALLBACKS to bound.
	  let qwen=null, qwenModel=null;
	  try{ const qk=configuredSecret(["OMEGA_QWEN_API_KEY","DASHSCOPE_API_KEY"],"OMEGA_QWEN_KEY_FILE");
	    if(qk){ qwenModel=process.env.OMEGA_QWEN_MODEL||"qwen3.7-max";
	      qwen=new ChatCompletionsCompatibleProvider({id:vertex.id,apiKey:qk,baseUrl:process.env.OMEGA_QWEN_BASE_URL||"https://ws-yvkkibjqumql9swl.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",model:qwenModel,reasoningEffort:process.env.OMEGA_QWEN_EFFORT||EFFORT}); } }catch{}
	  // 2026-07-03 20:30Z: Qwen path DORMANT by default — the DashScope key is on "use free quota" and
	  // qwen3.7-max's free allowance is EXHAUSTED (insufficient_quota 403 on every call → wasted attempt
	  // then Gemini fallback). Owner runs pure Gemini until they disable "use free quota"/attach payment.
	  // RE-ENABLE: set OMEGA_QWEN_PRIMARY=1 (Qwen primary) or OMEGA_QWEN_OVERFLOW=1 (Qwen as 429 spill).
	  const QWEN_ENABLED=()=>!!qwen && process.env.OMEGA_QWEN_OVERFLOW==="1";
	  // PRIMARY vs OVERFLOW (2026-07-03, owner-directed): default order is now
	  //   Qwen 3.7 Max (primary)  →  Vertex Gemini (effort ladder)  →  OpenRouter Gemini  →  rethrow.
	  // Qwen is the SOLVE model; Gemini is the fallback when Qwen errors/429s/hangs. Two independent
	  // quota pools, so a stall on one spills to the other. OMEGA_QWEN_PRIMARY=0 reverts to the old
	  // Gemini-primary / Qwen-overflow order. INTEGRITY: with Qwen primary, most cells are Qwen-solved
	  // (transport "qwen:<model>" in the ledger) — the fleet is no longer a clean Gemini-flash benchmark.
	  const QWEN_PRIMARY=()=>!!qwen && process.env.OMEGA_QWEN_PRIMARY==="1";
	  // Gemini-chain overflow: OpenRouter Gemini. Only re-tries Qwen here when Qwen is NOT the primary
	  // (i.e. old overflow mode) — when Qwen is primary it was already attempted upstream.
	  const overflowGenerate=async(req,prompt,origErr)=>{
	    if(!QWEN_PRIMARY() && QWEN_ENABLED()){ try{ const r=await withTimeout(qwen.generate(req),REQ_TIMEOUT_MS(),"qwen-generate"); logLLM({model:qwenModel,transport:"qwen:"+qwenModel,kind:"generate",prompt,response:r?.content}); return r; }catch(qe){ logLLM({model:qwenModel,transport:"qwen:"+qwenModel,kind:"generate",prompt,error:String(qe&&qe.message).slice(0,200)}); } }
	    if(or&&!capped()){ FB=bumpFB(); try{ const r=await or.generate(req); logLLM({model,transport:"openrouter",kind:"generate",prompt,response:r?.content}); return r; }catch(oe){ logLLM({model,transport:"openrouter",kind:"generate",prompt,error:String(oe&&oe.message).slice(0,200)}); } }
	    throw origErr; };
	  // The Gemini fallback chain (Vertex effort ladder → overflowGenerate). Shared by both modes.
	  const geminiGenerate=async(req,prompt)=>{
	    const ladder = LADDER_ON ? [[vertex,"vertex"],[vertexLow,"vertex(low-effort-after-hang)"],[vertexPlain,"vertex(no-reasoning-after-hang)"]] : [[vertex,"vertex"]];
	    let lastErr;
	    for(let i=0;i<ladder.length;i++){ const [p,t]=ladder[i]; const isLast=i===ladder.length-1;
	      try{ return await generateWithRetries(p,req,{model,transport:t,prompt,retryTimeout:isLast}); }
	      catch(e){ lastErr=e;
	        if(e.omegaTimeout && !isLast) continue;
	        if(isVertexInvalidArg(e)){return await generateWithRetries(vertexPlain,req,{model,transport:"vertex(no-reasoning-400-retry)",prompt});}
	        if(!is429(e)){throw e;}
	        return await overflowGenerate(req,prompt,e); }
	    }
	    throw lastErr; };
	  const artifactGenerate=async(req,prompt)=>{
	    try{ return await generateWithRetries(vertexPlain,req,{model,transport:"vertex(artifact-no-reasoning)",prompt,retryTimeout:false}); }
	    catch(e){
	      if(isVertexInvalidArg(e)){ return await generateWithRetries(vertexPlain,req,{model,transport:"vertex(artifact-no-reasoning-400-retry)",prompt,retryTimeout:false}); }
	      if(is429(e)) return await overflowGenerate(req,prompt,e);
	      throw e;
	    }
	  };
	  return {
	    id: vertex.id,                          // "vertex:gemini-3.5-flash" — harnesses' model string still matches
	    supports: vertex.supports,
	    async generateArtifact(req){ const prompt=flatMsgs(req); preflightPrompt(prompt); return await artifactGenerate(req,prompt); },
	    async generatePlain(req){ const prompt=flatMsgs(req); preflightPrompt(prompt); return await artifactGenerate(req,prompt); },
	    async generate(req){ const prompt=flatMsgs(req); preflightPrompt(prompt);
	      // PRIMARY: Qwen. On any failure/timeout, fall through to the Gemini chain (Vertex → OpenRouter).
	      if(QWEN_PRIMARY()){ try{ const r=await withTimeout(qwen.generate(req),REQ_TIMEOUT_MS(),"qwen-generate-primary"); logLLM({model:qwenModel,transport:"qwen:"+qwenModel+"(primary)",kind:"generate",prompt,response:r?.content}); return r; }catch(qe){ logLLM({model:qwenModel,transport:"qwen:"+qwenModel+"(primary)",kind:"generate",prompt,error:String(qe&&qe.message).slice(0,200)}); } }
	      return await geminiGenerate(req,prompt); },
	    async *stream(req){ const prompt=flatMsgs(req); preflightPrompt(prompt);
	      // PRIMARY stream: Qwen. Only fall to Gemini if Qwen yields NOTHING (no partial-yield corruption).
	      if(QWEN_PRIMARY()){ let acc="",n=0; try{ for await(const c of withGeneratorTimeout(qwen.stream(req),REQ_TIMEOUT_MS(),"qwen-stream-primary")){n++;acc+=chunkText(c);yield c;} logLLM({model:qwenModel,transport:"qwen:"+qwenModel+"(primary)",kind:"stream",prompt,response:acc}); return; }catch(qe){ logLLM({model:qwenModel,transport:"qwen:"+qwenModel+"(primary)",kind:"stream",prompt,response:acc,error:String(qe&&qe.message).slice(0,200)}); if(n>0) throw qe; } }
	      try{for await(const c of streamWithRetries(vertex,req,{model,transport:"vertex",prompt}))yield c;return;}catch(e){ const n=Number(e.omegaStreamChunks||0); if(isVertexInvalidArg(e)&&n===0){for await(const c of streamWithRetries(vertexPlain,req,{model,transport:"vertex(no-reasoning-400-retry)",prompt}))yield c;return;} if(!is429(e)||n>0)throw e;
	      // Gemini overflow: (Qwen if not primary), then OpenRouter, else rethrow.
	      if(!QWEN_PRIMARY() && QWEN_ENABLED()){ try{ let acc=""; for await(const c of qwen.stream(req)){acc+=chunkText(c);yield c;} logLLM({model:qwenModel,transport:"qwen:"+qwenModel,kind:"stream",prompt,response:acc}); return; }catch(qe){ logLLM({model:qwenModel,transport:"qwen:"+qwenModel,kind:"stream",prompt,error:String(qe&&qe.message).slice(0,200)}); } }
	      if(or&&!capped()){ FB=bumpFB(); let acc=""; for await(const c of or.stream(req)){acc+=chunkText(c);yield c;} logLLM({model,transport:"openrouter",kind:"stream",prompt,response:acc}); return; }
	      throw e; } },
	  };
	}
