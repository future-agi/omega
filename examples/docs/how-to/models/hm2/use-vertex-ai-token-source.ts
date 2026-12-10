// Variation of the Use Vertex AI how-to: authenticate with an access token you get yourself, here
// from Application Default Credentials through gcloud, instead of a service-account key file.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createVertexGeminiProvider, runAgent } from "@omega/core";

const run = promisify(execFile);

export async function gcloudAccessToken(): Promise<string> {
  try {
    const { stdout } = await run("gcloud", ["auth", "application-default", "print-access-token"]); // (1)
    return stdout.trim();
  } catch (error) {
    throw gcloudFailure(error); // (2)
  }
}

function gcloudFailure(error: unknown): Error {
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") {
    return new Error("gcloud is not on PATH, so no access token was printed. Install the Google Cloud CLI, then run this again.");
  }
  return new Error(
    `gcloud auth application-default print-access-token failed (${typeof code === "number" ? `exit code ${code}` : "it was stopped"}), so no access token was printed. ` +
      "Run `gcloud auth application-default login`, then run this again."
  );
}

export function geminiWithYourToken(project = process.env.GOOGLE_CLOUD_PROJECT ?? "my-project") {
  return createVertexGeminiProvider({
    tokenSource: gcloudAccessToken, // (3)
    project,
    location: "global",
    model: "gemini-3.5-flash"
  });
}

export async function main(project?: string) {
  const gemini = geminiWithYourToken(project);
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: gemini.id },
    "What is the capital of Portugal?",
    { providers: [gemini], spendBudget: { maxRunUsd: 0.1, reserveOutputTokens: 4096 } }
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
