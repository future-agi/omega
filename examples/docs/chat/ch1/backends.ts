// How `omega chat` finds a model and its credential, shown on chat/setup-and-login: each launch asks
// `/model` (no model turn, no network call) and prints the backend and model it resolved, or the
// setup-required message when it found no credential. Keys are placeholders; the local servers
// (Ollama, LM Studio) are not running, which is fine because resolution never contacts them.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/backends.ts
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv, mask, omega, records, sandbox, type Sandbox } from "./chat-cli.ts";

export interface Launch {
  /** What the reader types, as the page shows it. */
  readonly shown: string;
  readonly args: readonly string[];
  readonly env?: Record<string, string>;
  /** Files to create first, relative to the home directory (`~`) or the project (`./`). */
  readonly setup?: (box: Sandbox) => void | Promise<void>;
}

/** The custom provider file the page shows (`custom-providers.json` beside this script). */
export const CUSTOM_PROVIDERS_FILE = fileURLToPath(new URL("./custom-providers.json", import.meta.url));

/** The default `omega setup` saves in `.omega/chat.config.json`. */
export const SAVED = '{"backend":"ollama","model":"qwen3"}';

export const LAUNCHES: readonly Launch[] = [
  { shown: "omega chat --backend echo", args: ["--backend", "echo"] },
  { shown: "omega chat --backend ollama --model qwen3", args: ["--backend", "ollama", "--model", "qwen3"] },
  { shown: "omega chat --backend lmstudio", args: ["--backend", "lmstudio"] },
  { shown: "GROQ_API_KEY=... omega chat --backend groq", args: ["--backend", "groq"], env: { GROQ_API_KEY: "placeholder" } },
  {
    shown: "OPENROUTER_API_KEY=... OMEGA_OPENROUTER_MODEL=qwen/qwen3-coder omega chat --backend openrouter",
    args: ["--backend", "openrouter"],
    env: { OPENROUTER_API_KEY: "placeholder", OMEGA_OPENROUTER_MODEL: "qwen/qwen3-coder" }
  },
  {
    shown: "omega chat --backend mistral    # key in ~/.omega/mistral.key",
    args: ["--backend", "mistral"],
    setup: (box) => {
      mkdirSync(join(box.home, ".omega"), { recursive: true, mode: 0o700 });
      writeFileSync(join(box.home, ".omega", "mistral.key"), "placeholder\n", { mode: 0o600 });
    }
  },
  {
    shown: "TEAM_VLLM_KEY=... OMEGA_PROVIDERS_FILE=~/.omega/custom-providers.json omega chat --backend team-vllm",
    args: ["--backend", "team-vllm"],
    env: { TEAM_VLLM_KEY: "placeholder" },
    setup: (box) => {
      mkdirSync(join(box.home, ".omega"), { recursive: true, mode: 0o700 });
      const file = join(box.home, ".omega", "custom-providers.json");
      copyFileSync(CUSTOM_PROVIDERS_FILE, file);
      chmodSync(file, 0o600);
    }
  },
  {
    shown: `omega setup --answers '${SAVED}' --apply --check --yes && omega chat`,
    args: [],
    setup: async (box) => {
      const env = cleanEnv(box.home);
      // The dry run the page shows first: it checks the answers and writes nothing.
      const preview = await omega(["setup", "--answers", SAVED, "--dry-run", "--check"], { cwd: box.project, env });
      if (preview.status !== 0 || existsSync(join(box.project, ".omega", "chat.config.json"))) {
        throw new Error(`omega setup --dry-run failed or wrote the config: ${preview.stdout}${preview.stderr}`);
      }
      const run = await omega(["setup", "--answers", SAVED, "--apply", "--check", "--yes"], { cwd: box.project, env });
      if (run.status !== 0) throw new Error(`omega setup failed: ${run.stdout}${run.stderr}`);
    }
  },
  { shown: "omega chat --backend openai", args: ["--backend", "openai"] },
  { shown: "omega chat --backend gateway", args: ["--backend", "gateway"] },
  { shown: "omega chat --backend vertex", args: ["--backend", "vertex"] }
];

/** One launch: a new home and project, `/model` on stdin, one line of result. */
export async function resolve(launch: Launch): Promise<string> {
  const box = sandbox();
  try {
    await launch.setup?.(box);
    const extra = { ...launch.env };
    if (launch.shown.includes("OMEGA_PROVIDERS_FILE")) extra.OMEGA_PROVIDERS_FILE = join(box.home, ".omega", "custom-providers.json");
    const run = await omega(["chat", ...launch.args, "--json"], { cwd: box.project, env: cleanEnv(box.home, extra), input: "/model\n" });
    const all = records(run.stdout);
    const model = all.find((record) => record.model?.current)?.model.current;
    if (model !== undefined) return `backend=${model.backend}  model=${model.model}`;
    const setup = all.find((record) => record.setupRequired)?.setupRequired;
    const detail = String(setup?.detail ?? run.stdout + run.stderr);
    return `setup required: ${mask(detail.split(". ")[0]!.replace(/\.$/, ""), box)}.`;
  } finally {
    box.dispose();
  }
}

export async function main() {
  const results = await Promise.all(LAUNCHES.map((launch) => resolve(launch)));
  const lines = LAUNCHES.flatMap((launch, index) => [`$ ${launch.shown}`, `  ${results[index]}`]);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
