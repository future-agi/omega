// Compacting solver — handles FULL CONTEXT gracefully: run in rounds; when the transcript grows past a threshold,
// DISTILL it (summary), OFFLOAD salient facts to the never-ending memory, RESET the context carrying the summary
// forward, and CONTINUE. The agent can research indefinitely without hitting the context wall + nothing is lost.
// Reusable: pass it the provider/tools/memory and it returns a solve(task) that any benchmark harness can use.
import { appendFileSync } from "node:fs";
const ex=(o)=>{const c=o.content;return typeof c==="string"?c:Array.isArray(c)?c.map(p=>p?.text??"").join(""):"";};
const extractFA=(t)=>{const m=t.match(/FINAL ANSWER:\s*(.+)/i);return (m?m[1]:t.trim().split("\n").pop()||"").trim().split("\n")[0];};
const sizeOf=(h)=>{try{return JSON.stringify(h||[]).length;}catch{return 0;}};

export function makeCompactingSolver({ runAgent, provider, tools, strategy="Solve precisely.", governance=()=>"", memoryFile=null, model="vertex:gemini-3.5-flash",
  compactCharThreshold=60000, turnsPerRound=8, maxRounds=5, onCompact=null }) {
  function remember(e){ if(memoryFile) try{ appendFileSync(memoryFile, JSON.stringify(e)+"\n"); }catch{} }
  return async function solve(task, fileNote="") {
    let history=null, summary="", compactions=0;
    for (let round=0; round<maxRounds; round++) {
      const instr = `SUPERVISOR GOVERNANCE:\n${governance()}\n\n${strategy}\n` +
        (summary ? `\nDISTILLED CONTEXT (your prior research, compacted — trust it):\n${summary}\n` : "") +
        `\nEnd with exactly: FINAL ANSWER: <answer>.`;
      const out = await runAgent({ name:"Solver", instructions:instr, model, tools }, task.question+fileNote,
        { providers:[provider], maxTurns:turnsPerRound, ...(history ? { run:{ history } } : {}) });
      const text = ex(out);
      if (/FINAL ANSWER:/i.test(text)) return { answer: extractFA(text), compactions };
      history = out.messages;
      // FULL-CONTEXT HANDLING: distill -> offload -> reset
      if (sizeOf(history) > compactCharThreshold) {
        const sum = await runAgent({ name:"Compactor", model, tools:[],
          instructions:"Distill the research so far into: (1) KEY FACTS established (with sources/numbers), (2) what is still UNKNOWN, (3) the single most promising NEXT step. Be concise and lossless on facts." },
          "Distill the research now.", { providers:[provider], run:{ history } });
        const prev = summary;
        summary = (prev ? prev+"\n" : "") + ex(sum);
        remember({ ts: process.hrtime.bigint().toString(), benchmark:"gaia", summary: task.question.slice(0,90), insight: ex(sum).slice(0,300) }); // OFFLOAD to never-ending memory
        history = null; // RESET active context — the self (summary + persistent memory) survives
        compactions++;
        if (onCompact) onCompact(compactions, sizeOf(summary));
      }
    }
    // ran out of rounds -> forced synthesis from the carried-forward summary
    const fin = await runAgent({ name:"Synth", model, tools:[],
      instructions:"Commit to the single best answer from the distilled research. End with exactly: FINAL ANSWER: <answer>." },
      "FINAL ANSWER now (do not keep researching)." + (summary ? "\n\nDistilled research:\n"+summary : ""),
      { providers:[provider], ...(history ? { run:{ history } } : {}) });
    return { answer: extractFA(ex(fin)), compactions };
  };
}
