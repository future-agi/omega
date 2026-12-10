// ARC-MAX — strongest ARC harness: TEST-TIME AUGMENTATION (D4 symmetries + color-perm) + multi-seed program
// synthesis + invert-and-plurality-vote + top-2. This is the +10pt lever top ARC solvers use that the base lacked.
// Grounded: anekantavada (many viewpoints reveal the one truth) — solve every symmetric VIEW, vote the invariant answer.
//
// searchPrograms / arcMaxPredict / arcMax take an injected dependency bag
// ({ gem, runAgent, provider, runProg }). The module never discovers credentials,
// reads benchmark datasets, or writes run evidence on import or execution.
const ex=(o)=>{const c=o.content;return typeof c==="string"?c:Array.isArray(c)?c.map(p=>p?.text??"").join(""):"";};
const J=(x)=>JSON.stringify(x);

// ---- D4 transforms + EXACT inverses (self-tested in the CLI guard below) ----
const rot90=g=>g[0].map((_,c)=>g.map(row=>row[c]).reverse());
const flipH=g=>g.map(r=>[...r].reverse());
const comp=(...fs)=>g=>fs.reduce((a,f)=>f(a),g.map(r=>[...r]));
const id=g=>g.map(r=>[...r]);
const r2=comp(rot90,rot90), r3=comp(rot90,rot90,rot90);
// [forward, inverse]: rotations invert by complement; reflections are self-inverse
const AUGS=[[id,id],[rot90,r3],[r2,r2],[r3,rot90],[flipH,flipH],[comp(rot90,flipH),comp(rot90,flipH)],[comp(r2,flipH),comp(r2,flipH)],[comp(r3,flipH),comp(r3,flipH)]];
// color permutation augmentation (ARC is largely color-label-invariant): random non-trivial perm of 1..9 (0=background fixed)
function colorPerm(seed){const p=[0,1,2,3,4,5,6,7,8,9];for(let i=9;i>1;i--){const j=1+((seed*7+i*13)%i);[p[i],p[j]]=[p[j],p[i]];}return p;}
const applyColor=(g,p)=>g.map(r=>r.map(v=>p[v]??v));
const invColor=(p)=>{const inv=[...p];for(let i=0;i<10;i++)inv[p[i]]=i;return inv;};
const extractCode=(t)=>{const m=t.match(/```(?:python)?\s*([\s\S]*?)```/);let c=m?m[1]:t;if(!/def\s+solve/.test(c))return null;return c;};
export { AUGS, colorPerm, applyColor, invColor, extractCode };

// search programs on a (possibly augmented) task -> array of FULL test-prediction arrays from TRAIN-PASSING programs
// (each element is the program's prediction across ALL task.test inputs, aligned by index; a slot may be null if the program threw on that input)
// deps = { gem, runAgent, provider, runProg } — injected by the host so this module never builds a provider on import.
export async function searchPrograms(task, seeds, deps){
  const { gem, runAgent, provider, runProg }=deps;
  const visibleTests=(task.test||[]).map((p,i)=>({index:i,input:p.input}));
  const out=await Promise.all([...Array(seeds)].map((_,s)=>gem(async()=>{
    let fb="";
    for(let r=0;r<2;r++){
      const prompt=`Solve this ARC-AGI grid puzzle by writing a Python function def solve(grid)->grid (grid = list of lists of ints 0-9). It must map EACH train input to its exact output and generalise to the provided TEST INPUTS whose outputs are withheld. Think about the transformation: consider tiling/scaling, mirroring/symmetry completion, recoloring by rule, cropping to a sub-region, object detection + per-object ops, gravity/sorting, flood-fill, grid-line splitting, counting. Approach #${s+1} — try a DIFFERENT hypothesis than obvious.\n\nTRAIN PAIRS:\n${J(task.train)}\n\nTEST INPUTS (outputs withheld):\n${J(visibleTests)}\n\n${fb}Return ONLY the function in a \`\`\`python code block.`;
      let a; try{a=await runAgent({name:"ARC",instructions:"You are an expert ARC solver. Output only a python code block with def solve(grid).",model:"vertex:gemini-3.5-flash",tools:[]},prompt,{providers:[provider],maxTurns:1});}catch{return null;}
      const code=extractCode(ex(a)); if(!code)continue;
      const trainOut=await runProg(code, task.train.map(p=>p.input));
      if(trainOut && task.train.every((p,i)=>trainOut[i]&&J(trainOut[i])===J(p.output))){
        // run on EVERY test input (not just [0]); ARC-AGI-2 tasks can have multiple test inputs and ALL must be correct
        const testOut=await runProg(code, task.test.map(p=>p.input));
        if(testOut&&Array.isArray(testOut))return testOut; // full per-index array (some slots may be null)
        return null;
      }
      fb="Your previous attempt did NOT reproduce all train outputs. Diagnose which pair failed and fix the rule.\n";
    }
    return null;
  })));
  return out.filter(Boolean); // array of per-index prediction arrays
}

// PRODUCER ONLY — NO GOLD READ. Runs all augmentations + plurality vote and returns the voted top-2 predictions
// PER test index, as parsed grids (NOT compared to gold here — a host oracle grades them behind its firewall).
// Returns { top2:[ [grid|null, grid|null], ... ] (per test index), nCand, agree }.
export async function arcMaxPredict(task, seeds, deps){
  const nTest=task.test.length;
  // one independent vote bucket PER test index — each augmentation/seed contributes its (inverted) prediction for every index
  const counts=Array.from({length:nTest},()=>({}));
  let nCand=0;
  const jobs=[];
  const addVotes=(tos,invert)=>{
    for(const to of tos){ nCand++;
      for(let i=0;i<nTest;i++){ const g=to[i]; if(g==null)continue; try{const k=J(invert(g)); counts[i][k]=(counts[i][k]||0)+1;}catch{} }
    }
  };
  // D4 augmentations
  for(const [fwd,inv] of AUGS){
    jobs.push(async()=>{
      const aTask={train:task.train.map(p=>({input:fwd(p.input),output:fwd(p.output)})), test:task.test.map(p=>({input:fwd(p.input)}))};
      const tos=await searchPrograms(aTask, seeds, deps); // each `to` is a per-index array of predictions in the AUGMENTED frame
      addVotes(tos,inv);
    });
  }
  // 2 color-permutation augmentations (label invariance) — invert with applyColor(.,ip), NOT the D4 inverse
  for(const cs of [3,7]){
    jobs.push(async()=>{
      const p=colorPerm(cs), ip=invColor(p);
      const aTask={train:task.train.map(x=>({input:applyColor(x.input,p),output:applyColor(x.output,p)})), test:task.test.map(x=>({input:applyColor(x.input,p)}))};
      const tos=await searchPrograms(aTask, seeds, deps);
      addVotes(tos,(g)=>applyColor(g,ip));
    });
  }
  const augConc=Math.max(1, Math.min(jobs.length, Number(process.env.OMEGA_ARC_TTA_AUG_CONC || process.env.ARC_AUG_CONC || 2)));
  let next=0;
  await Promise.all([...Array(augConc)].map(async()=>{
    for(;;){
      const i=next++;
      if(i>=jobs.length) return;
      await jobs[i]();
    }
  }));
  // plurality vote -> top-2 PER index (ARC allows 2 attempts). PARSE the stringified predictions back to grids.
  const top2=[]; let minAgree=Infinity;
  for(let i=0;i<nTest;i++){
    const ranked=Object.entries(counts[i]).sort((a,b)=>b[1]-a[1]);
    top2.push(ranked.slice(0,2).map(x=>{try{return JSON.parse(x[0]);}catch{return null;}}));
    minAgree=Math.min(minAgree, ranked[0]?ranked[0][1]:0); // weakest test index = honest agreement
  }
  return { top2, nCand, agree:Number.isFinite(minAgree)?minAgree:0 };
}

// STANDALONE GRADER (CLI eval only): reads gold to compute pass. Kept producer-side here ONLY because the
// standalone eval owns its own ground truth; a HOST must instead use arcMaxPredict + its own firewalled oracle.
export async function arcMax(task, seeds, deps){
  const { top2, nCand, agree }=await arcMaxPredict(task, seeds, deps);
  let allMatch=true;
  for(let i=0;i<task.test.length;i++){
    const gold=J(task.test[i].output);
    if(!top2[i].some(g=>g!=null&&J(g)===gold)) allMatch=false;
  }
  return {pass:allMatch, nCand, agree};
}

export function runArcMaxSelftest() {
  const grid=[[1,2,3],[4,5,6]];
  const inverseOk=AUGS.every(([forward,inverse])=>J(inverse(forward(grid)))===J(grid));
  const permutation=colorPerm(7);
  const colorOk=J(applyColor(applyColor(grid,permutation),invColor(permutation)))===J(grid);
  console.log("[arc-max-selftest] " + (inverseOk&&colorOk?"2 pass / 0 fail":"FAIL"));
  return inverseOk&&colorOk;
}

if (process.argv.includes("--selftest") && /arc-max\.mjs$/.test(process.argv[1] || "")) {
  process.exitCode=runArcMaxSelftest()?0:1;
}
