/**
 * "Did this run touch a container it did not create?" for the deployment proofs, on a host that other
 * people share.
 *
 * Counting the host's running containers before and after is not that question: on a shared Docker
 * host another project starts and stops its own containers while a five-minute proof runs, and the
 * count moves for reasons the proof had nothing to do with. So the proofs record every `docker`
 * command they send, snapshot the running containers (id and name) before they create anything, and
 * after teardown ask: of the containers that were running before and are gone now, did any command
 * this run sent name one? A container that left without being named was stopped by another process
 * and is reported, not failed.
 *
 * `docker compose -p <project>` commands are left out of the naming check: compose acts only on the
 * containers of that project, and each proof's project name is unique to its run.
 */
import { execFileSync } from "node:child_process";

/** The host's running containers: full id -> name. */
export function runningContainers() {
  const out = execFileSync("docker", ["ps", "--no-trunc", "--format", "{{.ID}} {{.Names}}"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000
  });
  return new Map(
    out
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [id, ...name] = line.split(" ");
        return [id, name.join(" ")];
      })
  );
}

/** Whether one recorded docker argv names this container, by name or by an id prefix of 12+ characters. */
function names(argv, id, name) {
  if (argv[0] === "compose") return false;
  return argv.some((word) => word === name || word === `/${name}` || (word.length >= 12 && id.startsWith(word)));
}

/**
 * Compare the snapshot taken before the run with the host now.
 *
 * @param {Map<string,string>} before  `runningContainers()` from before the run created anything
 * @param {string[][]} sent            every docker argv the run sent (without the leading `docker`)
 * @returns {{ ok: boolean, detail: string }}
 */
export function untouchedByThisRun(before, sent) {
  const after = runningContainers();
  const gone = [...before].filter(([id]) => !after.has(id));
  const named = gone.filter(([id, name]) => sent.some((argv) => names(argv, id, name)));
  const byOthers = gone.filter((entry) => !named.includes(entry));
  const list = (entries) => (entries.length === 0 ? "none" : entries.map(([, name]) => name).join(", "));
  return {
    ok: named.length === 0,
    detail:
      `${before.size} running before, ${after.size} after; ` +
      `gone and named by a command this run sent: ${list(named)}; ` +
      `stopped by another process during the run: ${list(byOthers)}`
  };
}
