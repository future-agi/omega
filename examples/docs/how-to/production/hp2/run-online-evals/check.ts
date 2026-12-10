// The command behind "Check that it works" on "Run online evals", in a scratch copy of the project:
// record a staging release, serve three requests as runs pinned to it (the model fails the second
// with a 503), then judge the release with the built CLI, by hand and with the scheduled job. The
// model is the real OpenAI provider code against recorded responses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { fileURLToPath } from "node:url";
import { MODELS } from "../../../../_shared/models.ts";
import {
  type ReplayExchange,
  type ReplayFixture,
  replyExchange,
  vendorEndpoint,
  withReplay
} from "@omega/core/testing";
import { mask, scratchProject, type CommandRun, type ScratchProject } from "../support/omega-cli.ts";
import { recordRelease, serve } from "./serve.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
export const QUESTIONS = [
  "Where is order A-100?",
  "Can I change the address on order B-200?",
  "When does order C-300 arrive?"
];

/** The vendor refusing a request with 503: the run it belongs to fails. */
const unavailable: ReplayExchange = {
  request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
  response: { status: 503, json: { error: { message: "The server is overloaded.", type: "server_error" } } }
};

/** Three production requests; the second fails. */
export const fixture = (failSecond = true): ReplayFixture => ({
  exchanges: QUESTIONS.map((question, index) =>
    failSecond && index === 1
      ? unavailable
      : replyExchange(MODELS.openai, { id: `r${index}`, text: `Answer ${index + 1}.` }, { userIncludes: [question] })
  )
});

/** Run `fn` with the scratch project as the working directory, as a reader runs the steps. */
export async function inProject<T>(project: ScratchProject, fn: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(project.dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

/** Record a release and serve the questions in `project`; returns the release id and run statuses. */
export async function production(project: ScratchProject, failSecond = true) {
  const { result } = await withReplay(fixture(failSecond), () => inProject(project, async () => {
    const release = await recordRelease();
    const statuses: string[] = [];
    for (const question of QUESTIONS) statuses.push((await serve(release, question)).status);
    return { release, statuses };
  }));
  return result;
}

function show(command: string, run: CommandRun, lines: string[]): void {
  lines.push(`$ ${command}`, ...mask(run.stdout).trimEnd().split("\n"), `(exit ${run.exit})`);
}

export async function main(): Promise<{ lines: string[]; runs: CommandRun[] }> {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const { release, statuses } = await production(project);
    const lines = [`release ${release.id}: ${release.status}, ${release.environment}`, `runs: ${statuses.join(", ")}`];
    const byHand = await project.omega(["release", "online-evals", release.id, "--min-observations", "3"]);
    show(`omega release online-evals ${release.id} --min-observations 3`, byHand, lines);
    const job = await project.bash("bash online-eval-job.sh");
    show("bash online-eval-job.sh", job, lines);
    const history = await project.omega(["release", "online-eval-worker-runs", "--schedule-id", "staging-online-eval"]);
    show("omega release online-eval-worker-runs --schedule-id staging-online-eval", history, lines);
    const masked = lines.map((line) => mask(line).replaceAll(release.id, "<release id>"));
    for (const line of masked) console.log(line);
    return { lines: masked, runs: [byHand, job, history] };
  } finally {
    project.remove();
  }
}

if (process.argv[1] === import.meta.filename) await main();
