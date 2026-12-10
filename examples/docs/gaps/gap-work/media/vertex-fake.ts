// A stand-in for Google's endpoints, for the Vertex media example's test: a throwaway service
// account key, a token endpoint, and the Imagen, Veo and Text-to-Speech answers, recorded as they
// are called. Nothing leaves the machine.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeCall {
  readonly url: string;
  readonly body: Record<string, unknown> | string;
}

const bytes = (text: string) => Buffer.from(text).toString("base64");

/** Write a throwaway key file and return its path. */
export function throwawayKeyFile(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = {
    client_email: "media@docs-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    project_id: "docs-project"
  };
  const file = join(mkdtempSync(join(tmpdir(), "vertex-key-")), "key.json");
  writeFileSync(file, JSON.stringify(key));
  return file;
}

/** Run `run` with `fetch` answering the Google endpoints; returns what was called. */
export async function withFakeGoogle<T>(run: () => Promise<T>): Promise<{ result: T; calls: FakeCall[] }> {
  const calls: FakeCall[] = [];
  const previous = globalThis.fetch;
  let polls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const raw = typeof init?.body === "string" ? init.body : "";
    const body = raw.startsWith("{") ? (JSON.parse(raw) as Record<string, unknown>) : raw;
    calls.push({ url, body });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "ya29.test", expires_in: 3600 });
    if (url.endsWith(":predict") && url.includes("imagen")) {
      return json({ predictions: [{ bytesBase64Encoded: bytes("png-bytes"), mimeType: "image/png" }] });
    }
    if (url.endsWith(":predictLongRunning")) return json({ name: "projects/docs-project/operations/op-1" });
    if (url.endsWith(":fetchPredictOperation")) {
      polls += 1;
      return polls < 2
        ? json({ done: false })
        : json({ done: true, response: { videos: [{ bytesBase64Encoded: bytes("mp4-bytes"), mimeType: "video/mp4" }] } });
    }
    if (url === "https://texttospeech.googleapis.com/v1/text:synthesize") {
      return json({ audioContent: bytes("mp3-bytes") });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}
