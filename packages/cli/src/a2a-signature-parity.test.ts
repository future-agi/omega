import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { A2AHttpClient, createA2AAgentCardJwsSigningInput, type A2AAgentCardSignaturePolicyInput, type JsonObject } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { a2aCommand } from "./a2a-command.js";

/**
 * omega a2a and the library it calls agree: the same key, card and policy send or refuse the same way,
 * with the same message, the same report and the same warning. Also: a value flag before <taskId> never becomes the task
 * id; text mode says when a card failed its check under inspect; and --signature-alg beside a key it can never pin is a
 * usage error that names the key.
 */

const KID = "pub-1";
const WARNING_CODE = "OMEGA_A2A_SIGNATURE_INSPECT_SENT";
const HS256_SECRET = "fx-desk-card-signing-secret".padEnd(32, "-");
const pem = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();
const publisher = generateKeyPairSync("rsa", { modulusLength: 2048 });
const attacker = generateKeyPairSync("rsa", { modulusLength: 2048 });

type CardKind = "good" | "bad" | "unsigned" | "missing";
interface Agent {
  readonly cardUrl: string;
  readonly endpoint: string;
  card: CardKind;
  readonly methods: Array<{ readonly method: string; readonly params?: JsonObject }>;
  readonly cardRequests: string[];
}
let server: Server;
let agent: Agent;
let tmp: string;
let pemPath: string;

function card(kind: CardKind, endpoint: string): JsonObject | undefined {
  const base: JsonObject = {
    name: "Travel desk", description: "d", url: endpoint, version: "1.0.0", protocolVersion: "0.3.0",
    capabilities: {}, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
  };
  if (kind === "missing") return undefined;
  if (kind === "unsigned") return base;
  const input = createA2AAgentCardJwsSigningInput(base, { alg: "RS256", kid: KID });
  const signature = cryptoSign("RSA-SHA256", Buffer.from(input), (kind === "good" ? publisher : attacker).privateKey).toString("base64url");
  return { ...base, signatures: [{ protected: input.split(".")[0]!, signature }] };
}

beforeAll(async () => {
  const methods: Agent["methods"][number][] = [];
  const cardRequests: string[] = [];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      if (request.method === "GET") {
        cardRequests.push(request.url ?? "");
        const served = request.url?.startsWith("/.well-known/") ? card(agent.card, agent.endpoint) : undefined;
        if (served === undefined) { response.writeHead(404).end("no card"); return; }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(served));
        return;
      }
      const rpc = JSON.parse(body) as { id?: unknown; method?: string; params?: JsonObject };
      methods.push({ method: rpc.method ?? "", ...(rpc.params !== undefined ? { params: rpc.params } : {}) });
      const result = rpc.method?.startsWith("tasks/")
        ? { kind: "task", id: (rpc.params?.id as string | undefined) ?? "task-1", contextId: "ctx-1", status: { state: "working" } }
        : { kind: "message", role: "agent", messageId: "m-2", parts: [{ kind: "text", text: "booked" }] };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  agent = { cardUrl: `${origin}/.well-known/agent-card.json`, endpoint: `${origin}/a2a`, card: "good", methods, cardRequests };
  tmp = await mkdtemp(path.join(tmpdir(), "omega-a2a-parity-"));
  pemPath = path.join(tmp, "public.pem");
  await writeFile(pemPath, pem(publisher.publicKey), "utf8");
});

afterAll(async () => {
  server.close();
  await rm(tmp, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function captureStdout(): { output(): string } {
  let stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return { output: () => stdout };
}

interface Outcome {
  readonly sent: boolean;
  readonly refused?: string;
  readonly signature?: { readonly mode: string; readonly ok: boolean };
  readonly warnings: number;
}

function warningsOf(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter((call) => (call[1] as { code?: string } | undefined)?.code === WARNING_CODE).length;
}

const REJECTED = "A2A Agent Card signature policy rejected card: ";
const NO_KEY = `${REJECTED}No trusted Agent Card signature key is available for kid ${KID}.`;
const MISMATCH = `${REJECTED}A2A Agent Card signature for kid ${KID} did not verify.`;
const UNSIGNED = `${REJECTED}A2A Agent Card signature is required, but the card does not include signatures.`;
const NO_CARD = "A2A agent card fetch failed with HTTP 404.";
const sent = (mode?: string, ok?: boolean, warnings = 0): Outcome =>
  ({ sent: true, ...(mode !== undefined ? { signature: { mode, ok: ok! } } : {}), warnings });
const refused = (message: string): Outcome => ({ sent: false, refused: message, warnings: 0 });

type Keys = "none" | "key";
type Policy = "default" | "enforce" | "inspect";
// What each combination does, the same in omega a2a send and A2AHttpClient.sendMessage.
const EXPECTED: Record<Keys, Record<Policy, Record<CardKind, Outcome>>> = {
  none: {
    default: { good: sent(), bad: sent(), unsigned: sent(), missing: refused(NO_CARD) },
    enforce: { good: refused(NO_KEY), bad: refused(NO_KEY), unsigned: refused(UNSIGNED), missing: refused(NO_CARD) },
    inspect: { good: sent("inspect", false), bad: sent("inspect", false), unsigned: sent("inspect", true), missing: refused(NO_CARD) }
  },
  key: {
    default: { good: sent("enforce", true), bad: refused(MISMATCH), unsigned: refused(UNSIGNED), missing: refused(NO_CARD) },
    enforce: { good: sent("enforce", true), bad: refused(MISMATCH), unsigned: refused(UNSIGNED), missing: refused(NO_CARD) },
    inspect: { good: sent("inspect", true), bad: sent("inspect", false, 1), unsigned: sent("inspect", true), missing: refused(NO_CARD) }
  }
};

async function libraryOutcome(keys: Keys, policy: Policy): Promise<Outcome> {
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const before = agent.methods.length;
  const signaturePolicy: A2AAgentCardSignaturePolicyInput | undefined = keys === "none" && policy === "default"
    ? undefined
    : { ...(policy !== "default" ? { mode: policy } : {}), ...(keys === "key" ? { trustedKeys: { [KID]: pem(publisher.publicKey) } } : {}) };
  try {
    const result = await new A2AHttpClient({ agentCardUrl: agent.cardUrl, ...(signaturePolicy !== undefined ? { signaturePolicy } : {}) })
      .sendMessage({ content: "book a flight" });
    const report = result.agentCardSignature;
    return { sent: agent.methods.length > before, ...(report !== undefined ? { signature: { mode: report.mode, ok: report.ok } } : {}), warnings: warningsOf(warn) };
  } catch (error) {
    return { sent: agent.methods.length > before, refused: (error as Error).message, warnings: warningsOf(warn) };
  } finally {
    warn.mockRestore();
  }
}

async function cliOutcome(keys: Keys, policy: Policy): Promise<Outcome> {
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  const { output } = captureStdout();
  const before = agent.methods.length;
  const args = [
    "send", "--card", agent.cardUrl, "--input", "book a flight", "--json",
    ...(keys === "key" ? ["--signature-key", `${KID}=${pemPath}`] : []),
    ...(policy !== "default" ? ["--signature-policy", policy] : [])
  ];
  try {
    await a2aCommand(args);
    const report = (JSON.parse(output()) as { agentCardSignature?: { mode: string; ok: boolean } }).agentCardSignature;
    return { sent: agent.methods.length > before, ...(report !== undefined ? { signature: { mode: report.mode, ok: report.ok } } : {}), warnings: warningsOf(warn) };
  } catch (error) {
    return { sent: agent.methods.length > before, refused: (error as Error).message, warnings: warningsOf(warn) };
  } finally {
    vi.restoreAllMocks();
  }
}

describe("omega a2a and A2AHttpClient agree on every combination of key, card and policy", () => {
  const rows = (["none", "key"] as const).flatMap((keys) =>
    (["default", "enforce", "inspect"] as const).flatMap((policy) =>
      (["good", "bad", "unsigned", "missing"] as const).map((cardKind) => [keys, policy, cardKind] as const)
    )
  );

  it.each(rows)("keys %s, policy %s, card %s", async (keys, policy, cardKind) => {
    agent.card = cardKind;
    const library = await libraryOutcome(keys, policy);
    const cli = await cliOutcome(keys, policy);
    expect({ library, cli }).toEqual({ library: EXPECTED[keys][policy][cardKind], cli: EXPECTED[keys][policy][cardKind] });
  });
});

describe("text mode under --signature-policy inspect", () => {
  it("a card that fails its check prints one Signature: failed (<reason>) line; a card that verifies prints none", async () => {
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const inspect = ["--card", agent.cardUrl, "--signature-key", `${KID}=${pemPath}`, "--signature-policy", "inspect"];
    agent.card = "bad";
    for (const command of [["send", "--input", "book a flight"], ["task", "get", "task-1"], ["push", "list", "task-1"]]) {
      const { output } = captureStdout();
      await a2aCommand([...command, ...inspect]).catch(() => undefined);
      const lines = output().split("\n").filter((line) => line.startsWith("Signature: "));
      expect(lines).toEqual([`Signature: failed (A2A Agent Card signature for kid ${KID} did not verify.)`]);
      vi.mocked(process.stdout.write).mockRestore();
    }
    agent.card = "good";
    const { output } = captureStdout();
    await a2aCommand(["send", "--input", "book a flight", ...inspect]);
    expect(output()).not.toContain("Signature:");
    expect(output()).toMatch(/^A2A interaction: /);
  });
});

describe("a value flag before <taskId> never becomes the task id", () => {
  // Each flag whose value the parser reads, with a value valid where `task get` reads it; --task-id and --id ARE the task id.
  const TASK_ID_FLAGS = ["--task-id", "--id"];
  const CARD_FLAGS = ["--agent-card", "--card-file", "--agent-card-file"];
  const values = (dir: string): Record<string, string> => ({
    "--card": agent.cardUrl, "--agent-card": agent.cardUrl, "--card-file": path.join(dir, "card.json"), "--agent-card-file": path.join(dir, "card.json"),
    "--endpoint": agent.endpoint, "--url": agent.endpoint, "--trace-out": path.join(dir, "trace.json"), "--header": "X-Test=1",
    "--request-header": "X-Test=1", "--card-header": "X-Test=1", "--metadata-json": "{}", "--history-length": "5", "--auth-policy": "off",
    "--signature-policy": "off", "--signature-key": `k-2=${pemPath}`, "--signature-secret": `s-1=${HS256_SECRET}`, "--signature-alg": "RS256",
    "--signature-key-alg": `${KID}=RS256`, "--allowed-signature-alg": "RS256", "--allowed-signature-jku-origin": "https://keys.example",
    "--signature-jwks-url": "keys=https://keys.example/jwks.json", "--signature-trust-provider": "keys=https://keys.example/jwks.json",
    "--signature-jwks-file": `file=${path.join(dir, "trust.jwks.json")}`, "--signature-trust-kid": KID, "--signature-trust-alg": "RS256",
    "--signature-min-active-keys": "1", "--signature-min-trust-providers": "1", "--signature-renewal-window-ms": "0"
  });

  it("for every value flag, task get <flag> <value> task-1 asks the agent for task-1", async ({ signal }) => {
    const source = await readFile(fileURLToPath(new URL("./a2a-command.ts", import.meta.url)), "utf8");
    const parserFlags = new Set(["--header"]); // headersFromArgs reads --header by default
    for (const match of source.matchAll(/(?:valueAfter|valuesAfter|secretValueFromArgs|optionalInt|jsonObjectArg|headersFromArgs|a2aAliasedFlag)\((?:args|commandArgs)((?:, "--[a-z0-9-]+")+)/g)) {
      for (const flag of match[1]!.matchAll(/"(--[a-z0-9-]+)"/g)) parserFlags.add(flag[1]!);
    }
    expect(parserFlags.size).toBeGreaterThan(80);
    const dir = await mkdtemp(path.join(tmpdir(), "omega-a2a-positional-"));
    await writeFile(path.join(dir, "card.json"), JSON.stringify(card("unsigned", agent.endpoint)), "utf8");
    await writeFile(path.join(dir, "trust.jwks.json"), JSON.stringify({ keys: [{ ...publisher.publicKey.export({ format: "jwk" }), kid: KID }] }), "utf8");
    const base = [
      "--card", agent.cardUrl, "--signature-policy", "off", "--signature-key", `${KID}=${pemPath}`,
      "--signature-jwks-file", `file=${path.join(dir, "trust.jwks.json")}`, "--allow-signature-jku", "--allowed-signature-jku-origin", "https://keys.example", "--json"
    ];
    const valid = values(dir);
    const asked: Record<string, unknown> = {};
    let sentText: unknown;
    captureStdout();
    try {
      for (const flag of [...parserFlags].filter((name) => !TASK_ID_FLAGS.includes(name)).sort()) {
        // Past its own limit the test stops here, so no request of this loop lands in the next test.
        if (signal.aborted) return;
        const before = agent.methods.length;
        const value = valid[flag] ?? `value-of${flag.slice(1)}`;
        // A card flag stands in for base's --card: beside its alias or a card file, a card URL is a usage error.
        const rest = CARD_FLAGS.includes(flag) ? base.slice(2) : base;
        const outcome = await a2aCommand(["task", "get", flag, value, "task-1", ...rest]).then(() => "ok", (error: unknown) => String(error));
        asked[flag] = outcome === "ok" ? agent.methods.slice(before).map((call) => call.params?.id) : outcome;
      }
      // --input's positional twin: a value flag before send's text never becomes the text.
      if (signal.aborted) return;
      const before = agent.methods.length;
      await a2aCommand(["send", "--signature-trust-kid", KID, "book a flight", ...base]);
      sentText = (agent.methods[before]?.params?.message as JsonObject | undefined)?.parts;
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
    const wrong = Object.entries(asked).filter(([, ids]) => JSON.stringify(ids) !== JSON.stringify(["task-1"]));
    expect(wrong).toEqual([]);
    expect(Object.keys(asked).length + TASK_ID_FLAGS.length).toBe(parserFlags.size);
    expect(sentText).toEqual([{ kind: "text", text: "book a flight" }]);
  }, 30_000); // Asserts the task id each flag leaves, not speed: one CLI call for each of 80+ flags. 2.1 s and 3.1 s in two full `pnpm test` runs on 4 vCPUs and past the 5 s default in a third; 30 s is 6x that.
});

describe("--signature-alg beside a --signature-key whose type never uses it (R1-core-a2a-c verify LOW-1)", () => {
  it("is a usage error that names the key and its family, before any request; the key's own --signature-key-alg resolves it", async () => {
    const ecKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pssKey = generateKeyPairSync("rsa-pss", { modulusLength: 2048 });
    const ecPath = path.join(tmp, "p256.pem");
    const pssPath = path.join(tmp, "pss.pem");
    await writeFile(ecPath, pem(ecKey.publicKey), "utf8");
    await writeFile(pssPath, pem(pssKey.publicKey), "utf8");
    const verify = ["verify-card", "--card", agent.cardUrl, "--json"];
    const rows: Array<[string[], string]> = [
      [["--signature-key", `${KID}=${pemPath}`, "--signature-alg", "ES256"], `--signature-alg ES256 pins --signature-key ${KID}, an RSA public key, which verifies RS256 and PS256 only. Give that key its own --signature-key-alg ${KID}=<RS256|PS256>, or drop --signature-alg.`],
      [["--signature-key", `pub-ec=${ecPath}`, "--signature-alg", "RS256"], "--signature-alg RS256 pins --signature-key pub-ec, a P-256 public key, which verifies ES256 only. Give that key its own --signature-key-alg pub-ec=<ES256>, or drop --signature-alg."],
      [["--signature-key", `pub-pss=${pssPath}`, "--signature-alg", "RS256"], "--signature-alg RS256 pins --signature-key pub-pss, an RSA-PSS public key, which verifies PS256 only. Give that key its own --signature-key-alg pub-pss=<PS256>, or drop --signature-alg."]
    ];
    const before = agent.cardRequests.length;
    for (const [flags, message] of rows) {
      await expect(a2aCommand([...verify, ...flags])).rejects.toThrow(message);
    }
    expect(agent.cardRequests.length).toBe(before);
    agent.card = "good";
    const { output } = captureStdout();
    await expect(a2aCommand([...verify, "--signature-key", `${KID}=${pemPath}`, "--signature-key-alg", `${KID}=RS256`, "--signature-alg", "ES256"])).resolves.toBe(0);
    // PS256 is in an RSA key's family, so it is no usage error; this card is signed RS256, so the pinned key verifies none of it.
    await expect(a2aCommand([...verify, "--signature-key", `${KID}=${pemPath}`, "--signature-alg", "PS256"])).resolves.toBe(1);
    expect(output()).toContain('"verifiedKid": "pub-1"');
    vi.mocked(process.stdout.write).mockRestore();
    const help = captureStdout();
    await a2aCommand(["--help"]);
    expect(help.output()).toContain("--signature-alg on a key it can never pin is a usage error that names the key: a value other than HS256 beside a --signature-secret, HS256 beside a --signature-key, or an algorithm outside an RSA, RSA-PSS or P-256 --signature-key's family, such as ES256 beside an RSA key; give that key its own --signature-key-alg.");
  });
});
