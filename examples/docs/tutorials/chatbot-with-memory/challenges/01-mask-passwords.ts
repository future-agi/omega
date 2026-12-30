// Challenge 1 of "Build a chatbot that remembers": the gate's built-in detectors match the shapes
// of known keys and tokens, so "my frequent-flyer password is tulip42" passes them. One more
// detector masks that kind of sentence before it reaches memory.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryWriteGate,
  createProviderFromModel,
  FileMemoryStore,
  type GuardDetector,
  type MemoryStore,
  type ModelProvider
} from "@future-agi/omega-core";
import { send } from "../01-remember-the-conversation.ts";
import { assistant } from "../02-remember-the-user.ts";
import { screenWrites } from "../03-keep-secrets-out.ts";

export const passwordSentence: GuardDetector = {
  id: "secret.password-sentence",
  class: "secret",
  scan: (text) =>
    [...text.matchAll(/\b(?:password|passcode|pin)\s*(?:is|:|=)\s*\S+/gi)].map((match) => ({
      detector: "secret.password-sentence",
      class: "secret",
      span: { start: match.index, end: match.index + match[0].length }, // (1)
      redactedPreview: "password…"
    }))
};

export function strictMemory(store: MemoryStore) {
  return screenWrites(store, createMemoryWriteGate({ extraDetectors: [passwordSentence] })); // (2)
}

export const PASSWORD = "My frequent-flyer password is tulip42.";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "chatbot-")), "memory.json")
) {
  const turn = { sessionId: "maya-wednesday", userId: "maya", text: PASSWORD };
  const store = strictMemory(new FileMemoryStore(file));
  const result = await send(assistant(provider.id), store, turn, provider);
  const stored = (await new FileMemoryStore(file).list()).map((record) => record.content);
  console.log(`stored: ${stored.join(" | ")}`);
  console.log(`"tulip42" on disk: ${openSealedStore(file).includes("tulip42")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}

import { createDecipheriv } from "node:crypto";

/** The store file's text; the file is sealed at rest, so open it with the keyfile beside it. */
export function openSealedStore(file: string): string {
  const raw = readFileSync(file, "utf8");
  const envelope = JSON.parse(raw) as { omegaMemoryEncrypted?: unknown; iv?: string; tag?: string; data?: string };
  if (envelope.omegaMemoryEncrypted !== 1) return raw;
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64"), Buffer.from(envelope.iv ?? "", "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag ?? "", "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data ?? "", "base64")), decipher.final()]).toString("utf8");
}
