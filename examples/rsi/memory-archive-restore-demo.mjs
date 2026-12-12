// In-process JSON round-trip of handcrafted lesson objects, not a society restart.
// Predetermined strings are appended to plain records, serialized, and read back.
// A separate function-string task receives one reconstructed record as metadata.
import { recursivelySelfImprove, ChatCompletionsCompatibleProvider, hashSource } from "../../packages/core/dist/index.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("OPENAI_API_KEY is required for the separate model-backed square-function task.");
const baseUrl = process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1";
const provider = new ChatCompletionsCompatibleProvider({ id: "soc", model: process.env.OMEGA_MODEL ?? "gpt-4o-mini", baseUrl, apiKey });

// Three plain records use the metadata shape accepted by the function-string API.
function newMember(name, role){ return { name, consciousness: { memory:[`born:${name}`], learnings:[], identity:{ name, role }, generation:0 } }; }
let society = { id:"omega-society-v1", members:[ newMember("Scout","explore"), newMember("Smith","build"), newMember("Sage","verify") ] };

// Each scripted round appends predetermined strings; no agent tasks run here.
function runRound(soc, round){
  for(const m of soc.members){
    m.consciousness = {
      ...m.consciousness,
      memory: [...m.consciousness.memory, `round${round}:observed-task`],
      learnings: [...m.consciousness.learnings, `round${round}:${m.identity?.role??m.consciousness.identity.role}-lesson`],
      generation: m.consciousness.generation + 1,
    };
  }
}
runRound(society, 1); runRound(society, 2); runRound(society, 3);
console.log("=== HANDCRAFTED LESSON OBJECTS after 3 scripted rounds ===");
for(const m of society.members) console.log(`  ${m.consciousness.identity.name}: gen=${m.consciousness.generation} memory=${m.consciousness.memory.length} scripted lessons=${JSON.stringify(m.consciousness.learnings)}`);

// Serialize the plain metadata objects and hash that JSON content.
const archive = JSON.stringify({ id: society.id, members: society.members.map(m=>m.consciousness) });
const archiveHash = hashSource(archive);
// Use a fresh private directory per run rather than a predictable shared file.
const archivePath = join(mkdtempSync(join(tmpdir(), "omega-society-archive-")), "archive.json");
writeFileSync(archivePath, archive);
console.log(`\n=== SERIALIZED plain records (hash ${archiveHash.slice(0,12)}) to ${archivePath} ===`);

// Read the JSON in the same process; the original objects still exist in memory.
const restored = JSON.parse(readFileSync(archivePath,"utf8"));
const restoredSociety = { id: restored.id + "-restored", members: restored.members.map(c=>({ name:c.identity.name, consciousness:c })) };
const restoredHash = hashSource(JSON.stringify({ id: society.id, members: restoredSociety.members.map(m=>m.consciousness) }));
console.log("=== RECONSTRUCTED plain records in the same process ===");
for(const m of restoredSociety.members) console.log(`  ${m.consciousness.identity.name}: gen=${m.consciousness.generation} memory=${m.consciousness.memory.length} scripted lessons=${m.consciousness.learnings.length}`);
console.log("serialized content hash match:", archiveHash === restoredHash, "(same-process JSON round-trip)");

// Separate square-function task; the handcrafted lessons are unrelated to its goal.
// Passing a record as metadata does not show that its lessons affect code generation.
const smith = restoredSociety.members.find(m=>m.consciousness.identity.name==="Smith");
let SRC = "(n) => 0"; // initial function string
const TESTS=[[1,1],[2,4],[3,9],[5,25],[8,64]]; // square(n)
const artifact={ readSource:()=>SRC, writeSource:s=>{SRC=s;} };
const evaluator={ async evaluate(src){ let f; try{ f=eval("("+src+")"); if(typeof f!=="function")return{passes:false,fitness:0}; }catch{return{passes:false,fitness:0};} let c=0,ran=true; for(const[i,e]of TESTS){try{if(f(i)===e)c++;}catch{ran=false;}} return{passes:ran,fitness:c/TESTS.length}; }};
const codegen={ async improve(cur,goal){ const r=await provider.generate({agent:{id:"s",name:"s",instructions:"Rewrite the supplied function expression.",model:"gpt-4o-mini"},messages:[{role:"system",content:"Rewrite the JS arrow function to meet the goal. Output ONLY the function expression."},{role:"user",content:`Source:\n${cur}\nGoal: ${goal}`}],tools:[],modalities:["text"]}); return { source:(typeof r.content==="string"?r.content:"").trim().replace(/^```[a-z]*\n?/i,"").replace(/```$/,"").trim() }; }};

console.log("\n=== SEPARATE SQUARE-FUNCTION TASK with reconstructed metadata gen="+smith.consciousness.generation+" ===");
const res = await recursivelySelfImprove({ artifact, goal:"(n)=>n*n, the square of n", codegen, evaluator, consciousness: smith.consciousness }, { maxGenerations:3, budget:5 });
console.log("  fitness:", res.lineage.map(l=>l.fitness.toFixed(2)).join(" -> "), "| final:", res.finalFitness);
console.log("  metadata generation after function task:", res.finalConsciousness.generation, "(input gen +", res.finalConsciousness.generation - smith.consciousness.generation, "new)");
console.log("\nThis run serialized and reconstructed plain records in-process, then scored a separate function string.");
console.log("No running society was restarted.");
