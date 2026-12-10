/**
 * The real model a component page's `*.live.test.ts` runs against.
 *
 * The keyless tests beside each example replay recorded vendor replies. A live test runs the same
 * component against a real model instead, so the vendor boundary is exercised too. It runs only when
 * you ask for it, and never inside the snippet runner (whose network guard blocks every non-loopback
 * call):
 *
 *     OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
 *       node --import tsx --test examples/docs/components/<page>/<name>.live.test.ts
 *
 * The model is Gemini 3.5 Flash on Vertex AI, authenticated with the service-account key file that
 * `OMEGA_VERTEX_CREDS` (or `OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS`) names. The project is
 * `GOOGLE_CLOUD_PROJECT`, or the key file's own `project_id`. Set `OMEGA_DOCS_LIVE_OLLAMA=<model>` to
 * use a model on a local Ollama server instead (no key, no cost).
 *
 * `liveModel()` returns `{ skip }` with the reason when a live run was not asked for or cannot run, so
 * a test can pass it straight to `test(name, { skip }, fn)`.
 */

import { readFileSync } from "node:fs";
import {
  createOllamaChatProvider,
  createVertexGeminiProvider,
  createVertexGeminiStreamingProvider,
  resolveVertexCredentialsPath,
  type ModelProvider
} from "@omega/core";
import { networkGuardInstalled } from "./no-network.ts";

/** The provider to run against, or the reason the live test is skipped. */
export type LiveModel =
  | { readonly provider: ModelProvider; readonly id: string; readonly label: string; readonly skip?: undefined }
  | { readonly provider?: undefined; readonly id?: undefined; readonly label?: undefined; readonly skip: string };

export interface LiveModelOptions {
  /**
   * Gemini's thinking level, sent as `reasoning_effort`. `""` (the default here) turns thinking off,
   * which keeps a smoke test fast and cheap.
   */
  readonly reasoningEffort?: string;
  /**
   * Use Vertex AI's native streaming route (`createVertexGeminiStreamingProvider`), Gemini's own
   * streaming endpoint. The default route is the OpenAI-compatible endpoint, which streams too.
   */
  readonly streaming?: boolean;
}

/** The real model for a live test, or `{ skip }` with the reason it cannot run. */
export function liveModel(options: LiveModelOptions = {}): LiveModel {
  if (process.env.OMEGA_DOCS_LIVE !== "1") return { skip: "set OMEGA_DOCS_LIVE=1 to run against a real model" };
  if (networkGuardInstalled()) {
    return { skip: "the snippet runner blocks the network; run this file with node --import tsx --test" };
  }
  const ollamaModel = process.env.OMEGA_DOCS_LIVE_OLLAMA;
  if (ollamaModel !== undefined && ollamaModel !== "") {
    const provider = createOllamaChatProvider({
      model: ollamaModel,
      ...(process.env.OLLAMA_HOST ? { baseUrl: process.env.OLLAMA_HOST } : {})
    });
    return { provider, id: provider.id, label: `Ollama ${ollamaModel}` };
  }
  const keyFile = resolveVertexCredentialsPath();
  if (keyFile === undefined) {
    return { skip: "set OMEGA_VERTEX_CREDS to a service-account key file, or OMEGA_DOCS_LIVE_OLLAMA to a local model" };
  }
  const serviceAccount = JSON.parse(readFileSync(keyFile, "utf8")) as { project_id?: string; client_email: string; private_key: string };
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? serviceAccount.project_id;
  if (project === undefined) return { skip: "set GOOGLE_CLOUD_PROJECT: the key file names no project_id" };
  const route = { serviceAccount, project, location: "global", model: "gemini-3.5-flash", reasoningEffort: options.reasoningEffort ?? "" };
  const provider = options.streaming === true ? createVertexGeminiStreamingProvider(route) : createVertexGeminiProvider(route);
  return { provider, id: provider.id, label: `Gemini 3.5 Flash on Vertex AI${options.streaming === true ? " (streaming route)" : ""}` };
}

/** Print one line of a live run, so the recorded output shows what the real model did. */
export function liveLog(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** A run's answer as text: `result.content` is a string, or content parts whose text is joined. */
export function liveText(content: string | readonly { readonly type: string; readonly text?: string }[]): string {
  return typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
}
