// How-to: walk through the memory journey. Ingest a handbook whose third section hides a secret,
// recall a fact inside an agent run, reopen the same store in a new process, erase the user and
// check each receipt. Five steps, one printed line each. No model key: the agent runs a scripted model.
import { spawnSync } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { agent, runAgent, type ModelRequest } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import {
  FileMemoryStore,
  ingestMemoryDocument,
  MemoryFileKeyError,
  MemoryIngestError,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt
} from "@omega/memory";

export const USER = "u-demo";
export const FACT = "bay C";
export const QUESTION = "Where do visitors park?";

/** An obviously fake JWT-shaped test token, assembled at run time. It is not printed. */
export function demoToken() {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signature = Buffer.from("journey-demo-signature-not-a-real-key").toString("base64url");
  return [part({ alg: "HS256", typ: "JWT" }), part({ sub: "demo", note: "fake test token" }), signature].join(".");
}

export function handbook() {
  return [
    { id: "hours", text: "Office hours. The support desk is open from 9:00 to 17:00 on weekdays." },
    { id: "parking", text: `Parking. Visitors park in ${FACT} behind the main building.` },
    { id: "deploy", text: `Deploy access. The staging token is ${demoToken()} for the nightly job.` }, // (1)
    { id: "lunch", text: "Lunch. The team orders lunch from the noodle bar on Fridays." }
  ];
}

// STEP 1: ingest each section as one document. A section that holds a secret is refused whole.
export async function ingestHandbook(store: FileMemoryStore) {
  let stored = 0;
  const refused: string[] = [];
  for (const section of handbook()) {
    try {
      const receipt = await ingestMemoryDocument({
        id: `handbook/${section.id}`,
        title: "Team handbook",
        text: section.text,
        binding: { scope: "user", ownerId: USER }, // (2)
        provenance: { sourceUri: `file:///handbook.md#${section.id}`, channel: "upload", actor: USER }
      }, { store });
      stored += receipt.chunkCount;
    } catch (error) {
      if (!(error instanceof MemoryIngestError) || error.code !== "MEMING_WRITE_BLOCKED") throw error;
      refused.push("secret"); // (3)
    }
  }
  return { stored, refused };
}

// STEP 2: look at what was stored. No 12-character piece of the token is in a record or a store file.
export function tokenPieces(size = 12) {
  const token = demoToken();
  return Array.from({ length: token.length - size + 1 }, (_, at) => token.slice(at, at + size));
}

export async function checkStore(store: FileMemoryStore, dir: string) {
  const records = (await store.list()).filter((record) => record.ownerId === USER);
  const texts = [JSON.stringify(records)];
  for (const name of await readdir(dir)) texts.push(await readFile(join(dir, name), "utf8")); // (1)
  const found = tokenPieces().filter((piece) => texts.some((text) => text.includes(piece)));
  return { records: records.length, tokenPiecesFound: found.length };
}

// STEP 3: recall inside an agent run. The scripted model answers from the memory context it is sent.
export function answerFromMemory(request: ModelRequest) {
  const system = request.messages.find((message) => message.role === "system")?.content;
  const memory = typeof system === "string" ? system.slice(Math.max(0, system.indexOf("Memory context"))) : "";
  return memory.includes(FACT) ? `Visitors park in ${FACT}.` : "I do not know.";
}

export async function recallInAgent(store: FileMemoryStore, question = QUESTION) {
  const model = scriptedModel({ id: "scripted-handbook", turns: [answerFromMemory] });
  const helper = agent({
    id: "handbook-helper",
    name: "Handbook helper",
    instructions: "Answer from the memory context in one sentence.",
    model: model.id,
    memory: { enabled: true, scopes: ["user"], topK: 3, writeUserMessages: false } // (1)
  });
  const result = await runAgent(helper, question, { providers: [model], memory: store, run: { userId: USER } });
  const system = model.requests[0]?.messages.find((message) => message.role === "system")?.content;
  return { result, inPrompt: typeof system === "string" && system.includes(FACT) };
}

// STEP 4: a new process opens the same store file and recalls the fact.
export async function recallFromFile(file: string) {
  try {
    const store = new FileMemoryStore(file);
    const hits = await store.search({ text: QUESTION, scopes: ["user"], ownerId: USER, limit: 3 });
    return { recalled: hits.some((hit) => String(hit.record.content).includes(FACT)) };
  } catch (error) {
    if (error instanceof MemoryFileKeyError) return { recalled: false, error: error.code }; // (1)
    throw error;
  }
}

export function recallInNewProcess(file: string, env: NodeJS.ProcessEnv = process.env) {
  const flags = process.execArgv.flatMap((arg, at, all) => { // (2)
    const loader = /^--(?:import|require|loader|experimental-loader)(=?)/.exec(arg);
    return loader === null ? [] : loader[1] === "=" ? [arg] : [arg, all[at + 1]!];
  });
  const child = spawnSync(process.execPath, [...flags, import.meta.filename, "--recall", file],
    { encoding: "utf8", env, timeout: 60_000 });
  const last = child.stdout?.trim().split("\n").at(-1);
  if (child.status !== 0 || !last) {
    throw new Error(`The recall process failed (${child.signal ?? child.status}): ${child.stderr?.trim()}`); // (3)
  }
  return JSON.parse(last) as { pid: number; recalled: boolean; error?: MemoryFileKeyError["code"] };
}

// STEP 5: erase every record the user owns, one receipt per record, then count what is left.
export async function eraseUser(store: FileMemoryStore) {
  const owned = (await store.list()).filter((record) => record.ownerId === USER);
  const receipts = [];
  for (const record of owned) {
    receipts.push(await verifiablyDeleteMemory(store, record.id, {
      reason: "Erasure request from the data subject",
      requestedBy: "privacy@example.com"
    }));
  }
  const verified = receipts.length > 0 &&
    receipts.every((receipt) => receipt.found && receipt.verified && !receipt.auditContentResidual); // (1)
  const erasedTexts = new Map(owned.map((record) => [record.id, String(record.content)]));
  return { receipts, verified, erasedTexts };
}

// Check one receipt as the key holder: its flags, then its keyed digest against the erased text.
export function checkReceipt(receipt: MemoryDeletionReceipt, erasedText: string, key: Buffer) {
  if (!receipt.found || !receipt.verified || receipt.auditContentResidual) {
    return { verified: false, reason: "not erased" };
  }
  const subkey = createHmac("sha256", key).update("omega.memory.erased-digest.v1/contentSha256").digest(); // (1)
  const plain = createHash("sha256").update(erasedText).digest("hex");
  const expected = createHmac("sha256", subkey).update(plain).digest();
  const given = Buffer.from(receipt.contentSha256 ?? "", "hex");
  const match = given.length === expected.length && timingSafeEqual(given, expected); // (2)
  return match ? { verified: true } : { verified: false, reason: "digest mismatch" };
}

export async function readStoreKey(file: string) {
  const text = (process.env.OMEGA_MEMORY_FILE_KEY ?? await readFile(`${file}.key`, "utf8")).trim(); // (3)
  return Buffer.from(text, /^[0-9a-fA-F]{64}$/.test(text) ? "hex" : "base64");
}

/** The receipt fields a reviewer reads: ids, flags and the first 12 hex digits of the digest. No text. */
export function receiptSummary(receipt: MemoryDeletionReceipt, verified: boolean) {
  return {
    protocol: receipt.protocol,
    recordId: receipt.recordId,
    found: receipt.found,
    deleted: receipt.deleted,
    verified,
    digestPrefix: receipt.contentSha256?.slice(0, 12),
    cascadedLinkIds: receipt.cascadedLinkIds,
    auditEntriesRedacted: receipt.auditEntriesRedacted
  };
}

export const FAIL_MODES = ["key-missing", "no-recall", "unverified"] as const;
export type FailMode = (typeof FAIL_MODES)[number];
export const MISSING_QUESTION = "Which locker holds a spare laptop charger?";
export const VERIFY_CALL = "checkReceipt(receipt, erasedText, key) in journey.ts recomputes the keyed digest";

export async function main(dir?: string, options: { fail?: FailMode; inspect?: boolean } = {}) {
  const home = dir ?? await mkdtemp(join(tmpdir(), "omega-journey-"));
  const file = join(home, "memory.json");
  try {
    const ingest = await ingestHandbook(new FileMemoryStore(file));
    console.log(`STEP 1 ingest: ${ingest.stored} chunks stored, ${ingest.refused.length} refused (${ingest.refused.join(", ")})`);

    const store = new FileMemoryStore(file);
    const check = await checkStore(store, home);
    console.log(`STEP 2 store: ${check.records} records for user ${USER}, ${check.tokenPiecesFound} pieces of the token stored`);

    if (options.fail === "no-recall") {
      const { result } = await recallInAgent(store, MISSING_QUESTION);
      const recalled = (result.memoriesRecalled?.length ?? 0) > 0;
      console.log(`STEP 3 agent run: ${recalled ? "a stored fact matched, recalled=true" : "no stored fact matched, recalled=false. Check the userId, scope and session the fact was written under, or store the fact first."}`);
      console.log(`STEP 3 answer: "${result.content}" from ${recalled ? "memory" : "no memory"}`);
      return { dir: home, failure: "no-recall" as const, recalled, answer: result.content };
    }
    const { inPrompt } = await recallInAgent(store);
    console.log(`STEP 3 agent run: the recalled fact was in the model's prompt=${inPrompt}`);

    const { OMEGA_MEMORY_FILE_KEY: _envKey, ...withoutEnvKey } = process.env;
    if (options.fail === "key-missing") await rm(`${file}.key`, { force: true });
    const restart = recallInNewProcess(file, options.fail === "key-missing" ? withoutEnvKey : process.env);
    if (restart.error !== undefined) {
      const cause = restart.error === "key_missing" ? "the store's key file is missing" : "the store's key does not open it";
      console.log(`STEP 4 restart: refused, ${cause} (${restart.error}). Restore ${basename(file)}.key or set OMEGA_MEMORY_FILE_KEY.`);
      return { dir: home, failure: restart.error, restart };
    }
    console.log(`STEP 4 restart: new process ${restart.pid === process.pid ? "(same pid)" : "(new pid)"} recalled the fact=${restart.recalled}`);

    const key = await readStoreKey(file);
    const erased = await eraseUser(store);
    if (options.fail === "unverified") {
      const first = erased.receipts[0]!;
      const digest = first.contentSha256!;
      erased.receipts[0] = { ...first, contentSha256: `${digest[0] === "0" ? "1" : "0"}${digest.slice(1)}` };
    }
    const checks = erased.receipts.map((receipt) => checkReceipt(receipt, erased.erasedTexts.get(receipt.recordId) ?? "", key));
    const failed = checks.findIndex((result) => !result.verified);
    if (failed !== -1) {
      console.log(`STEP 5 erase: receipt for ${erased.receipts[failed]!.recordId} verified=false (${checks[failed]!.reason}). ${receiptNextStep(checks[failed]!.reason)}`);
      return { dir: home, failure: "unverified" as const, erased, checks };
    }
    const left = (await new FileMemoryStore(file).list()).filter((record) => record.ownerId === USER).length;
    console.log(`STEP 5 erase: ${erased.receipts.length} receipts, verified=${erased.verified}, ${left} records left for user ${USER}`);
    if (options.inspect === true) {
      const shown = erased.receipts.find((receipt) => erased.erasedTexts.get(receipt.recordId)?.includes(FACT)) ?? erased.receipts[0]!;
      console.log(JSON.stringify(receiptSummary(shown, checks[erased.receipts.indexOf(shown)]!.verified), null, 2));
      console.log(`verify: ${VERIFY_CALL}`);
    }
    return { dir: home, file, ingest, check, inPrompt, restart, erased, checks, left };
  } finally {
    if (dir === undefined) await rm(home, { recursive: true, force: true });
  }
}

/** Reads `--fail <mode>` and `--inspect`. An unknown flag or mode is an error with the modes listed. */
export function parseArgs(argv: readonly string[]) {
  const options: { fail?: FailMode; inspect?: boolean } = {};
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === "--inspect") options.inspect = true;
    else if (argv[at] === "--fail" && (FAIL_MODES as readonly string[]).includes(argv[at + 1] ?? "")) options.fail = argv[++at] as FailMode;
    else return { error: `Unknown option ${argv[at]} ${argv[at + 1] ?? ""}. Use --inspect or --fail ${FAIL_MODES.join("|")}.` };
  }
  return { options };
}

if (process.argv[1] === import.meta.filename) {
  const at = process.argv.indexOf("--recall");
  if (at !== -1) console.log(JSON.stringify({ pid: process.pid, ...await recallFromFile(process.argv[at + 1]!) }));
  else {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.error !== undefined) {
      console.error(parsed.error);
      process.exitCode = 2;
    } else if ((await main(undefined, parsed.options)).failure !== undefined) process.exitCode = 1;
  }
}

/** Next step printed after an unverified erasure receipt. */
export function receiptNextStep(reason?: string) {
  return reason === "digest mismatch"
    ? "Re-run the erase and compare the receipt against the original text."
    : "Re-run the erase.";
}
