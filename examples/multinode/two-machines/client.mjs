// The proof driver, run on host A. Value-free output: statuses, node ids, counts, token numbers (fencing counters), seconds. Never a secret.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
const [tokFile, here] = process.argv.slice(2);
const TOK = readFileSync(tokFile, "utf8").trim();
const A = process.env.NODE_A_URL, B = process.env.PEER_B_URL, R = process.env.ROUTER_URL, CTL = process.env.CTL_CMD_SCRIPT;
let fails = 0;
const ok = (name, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` | ${detail}` : ""}`); if (!cond) fails += 1; };
const call = async (base, method, path, body) => {
  try {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOK}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000) });
    let json; try { json = await res.json(); } catch { json = undefined; }
    return { status: res.status, json, routed: res.headers.get("x-omega-routed-to"), hops: res.headers.get("x-omega-route-hops") };
  } catch (e) { return { status: 0, json: undefined, error: e.name }; }
};
const ctl = (...args) => execFileSync("bash", [CTL, ...args], { encoding: "utf8" }).trim();
const waitFor = async (what, fn, secs) => { const t0 = Date.now(); while ((Date.now() - t0) / 1000 < secs) { if (await fn()) return (Date.now() - t0) / 1000; await sleep(1000); } return -1; };

// 1. cross-node join: both nodes answer, and share one lease store.
const bUp = await waitFor("B", async () => (await fetch(`${B}/healthz`, { signal: AbortSignal.timeout(3000) }).catch(() => ({ status: 0 }))).status === 200, 240);
ok("join: node-b answers healthz across the network (tcp:7419)", bUp >= 0, `after ${Math.round(bUp)}s`);
const oa = await call(A, "GET", "/owned"), ob = await call(B, "GET", "/owned");
ok("join: both nodes answer /owned (2 nodes, one lease store)", oa.status === 200 && ob.status === 200 && oa.json?.nodeId === "node-a" && ob.json?.nodeId === "node-b", `nodes=${[oa.json?.nodeId, ob.json?.nodeId].join(",")}`);

// 2. task dispatch through the router: tenants spread over both machines.
const tenants = Array.from({ length: 24 }, (_, i) => `t${i}`);
const owner = {}; let dispatched = 0, hops2 = 0;
for (const t of tenants) {
  const r = await call(R, "POST", `/tenants/${t}/work`, { step: 1 });
  if (r.status === 200) { dispatched += 1; owner[t] = r.json.nodeId; if (r.hops === "2") hops2 += 1; }
}
const byNode = { "node-a": 0, "node-b": 0 }; for (const n of Object.values(owner)) byNode[n] += 1;
ok("dispatch: 24 tasks through the router all answered 200", dispatched === 24, `200s=${dispatched}`);
ok("dispatch: both machines took tenants", byNode["node-a"] > 0 && byNode["node-b"] > 0, `node-a=${byNode["node-a"]} node-b=${byNode["node-b"]} two-hop=${hops2}`);
// owners are disjoint
const oa2 = await call(A, "GET", "/owned"), ob2 = await call(B, "GET", "/owned");
const sa = new Set(oa2.json?.tenants ?? []), sb = new Set(ob2.json?.tenants ?? []);
ok("dispatch: the nodes' owned sets are disjoint and cover every tenant", [...sa].every((t) => !sb.has(t)) && sa.size + sb.size === 24, `a=${sa.size} b=${sb.size}`);

// 3. result return: a journal written on B is read back through A (and the other way), and a wrong-node write is refused naming the owner.
const tb = tenants.find((t) => owner[t] === "node-b"), ta = tenants.find((t) => owner[t] === "node-a");
const w2 = await call(R, "POST", `/tenants/${tb}/work`, { step: 2 });
const jr = await call(A, "GET", `/tenants/${tb}/journal`);
ok("result: a tenant owned by node-b journals 2 entries, readable through node-a on the other machine", jr.status === 200 && jr.json?.entries?.length === 2 && w2.status === 200, `entries=${jr.json?.entries?.length}`);
const wrong = await call(A, "POST", `/tenants/${tb}/work`, { step: 3 });
ok("result: a direct write to the non-owner is refused 409 lease_held naming node-b", wrong.status === 409 && wrong.json?.error === "lease_held" && wrong.json?.currentOwnerId === "node-b", `status=${wrong.status}`);
const wrongB = await call(B, "POST", `/tenants/${ta}/work`, { step: 3 });
ok("result: and the reverse (node-b refuses node-a's tenant, naming node-a)", wrongB.status === 409 && wrongB.json?.currentOwnerId === "node-a", `status=${wrongB.status}`);
const tokenBefore = jr.json?.currentToken;

// 4. node loss: SIGKILL node-b (a crash, no goodbye), then takeover by node-a once the lease runs out, then recovery.
ctl("cmd", "kill9");
const downT = await waitFor("down", async () => ctl("get", "b") === "down", 60);
ok("loss: node-b was killed (SIGKILL) on the other machine", downT >= 0);
const gone = await call(B, "GET", "/healthz");
ok("loss: node-b no longer answers across the network", gone.status === 0, `error=${gone.error}`);
const t0 = Date.now(); let takeover = { status: 0 }; let first = true; let firstStatus = 0;
while ((Date.now() - t0) < 60000) {
  takeover = await call(R, "POST", `/tenants/${tb}/work`, { step: 4 });
  if (first) { firstStatus = takeover.status; first = false; }
  if (takeover.status === 200) break;
  await sleep(1000);
}
const took = (Date.now() - t0) / 1000;
ok("loss: the dead node's tenant is NOT served at once (a TTL is not a heartbeat)", firstStatus !== 200, `first answer status=${firstStatus}`);
ok("loss: node-a takes the tenant over after the lease runs out, under a higher fencing token", takeover.status === 200 && takeover.json?.nodeId === "node-a" && (tokenBefore === undefined || takeover.json?.token > tokenBefore), `status=${takeover.status} after ${Math.round(took)}s token ${tokenBefore}->${takeover.json?.token}`);
const j2 = await call(A, "GET", `/tenants/${tb}/journal`);
ok("loss: the journal kept node-b's pre-crash entries and carries the new write (3 entries)", j2.status === 200 && j2.json?.entries?.length === 3, `entries=${j2.json?.entries?.length}`);

// 5. recovery: node-b comes back; its stale claim is refused at the store, and it serves new tenants again.
ctl("cmd", "restart");
const upT = await waitFor("up", async () => /^up\d/.test(ctl("get", "b")) && ctl("get", "b") !== "up1", 90);
ok("recovery: node-b restarted on the other machine", upT >= 0);
const back = await waitFor("healthz", async () => (await call(B, "GET", "/healthz")).status === 200, 60);
ok("recovery: node-b answers across the network again", back >= 0, `after ${Math.round(back)}s`);
const stale = await call(B, "POST", `/tenants/${tb}/work`, { step: 5 });
ok("recovery: node-b's late write for the tenant it lost is refused (fenced_out or lease_held naming node-a)", stale.status === 409 && ["fenced_out", "lease_held"].includes(stale.json?.error) && (stale.json?.currentOwnerId === "node-a" || stale.json?.error === "fenced_out"), `status=${stale.status} error=${stale.json?.error}`);
let newOnB = 0; for (let i = 0; i < 30 && newOnB === 0; i += 1) { const r = await call(B, "POST", `/tenants/fresh-${i}/work`, { step: 1 }); if (r.status === 200 && r.json?.nodeId === "node-b") newOnB += 1; }
ok("recovery: node-b takes a new tenant again", newOnB === 1);
ctl("cmd", "done");
console.log(`SUMMARY nodes=2 hosts=2 tasks=${dispatched + 6} failures=${fails}`);
process.exit(fails === 0 ? 0 : 1);
