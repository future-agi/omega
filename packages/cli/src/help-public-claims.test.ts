import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { CONNECT_VENDORS, VENDOR_PROFILES, resolveConnectBackend } from "./connect/backend.js";
import { OmegaConnectStore } from "./connect/store.js";
import { API_KEY_VENDORS, LOCAL_SERVER_VENDORS, localServerLine, localServerNote, resolveVendorArgument, vendorListText } from "./connect/vendor-argument.js";
import { PUBLIC_HELP_GROUPS } from "./help-public.js";
import { modelSmokeExitCodeHelp } from "./model-smoke-exit-code.js";

/**
 * What the public help pages say about credentials, held to what the resolver does.
 *
 * `omega web --help` said a Connect vendor with no credential is "refused when there is none", `omega chat --help`
 * that "a requested backend with no credential fails closed" and that every backend past vertex is a Connect vendor,
 * and `omega setup --help` and `omega login --help` listed ollama and lmstudio among the vendors that need an API key.
 * A local Ollama answers with no key. The fix is where the lists enter: connect/vendor-argument.ts splits the vendors
 * by `VendorProfile.keyless`, and every page names the keyless ones with the same note. This file checks that the
 * split matches the resolver, and that no public page lists a local server as needing a key or states the refusal
 * without the note.
 */
const home = mkdtempSync(path.join(os.tmpdir(), "omega-help-claims-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const word = (id: string): RegExp => new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w-])`, "u");
const localNames = LOCAL_SERVER_VENDORS.flatMap((vendor) => [vendor, ...(VENDOR_PROFILES[vendor].aliases ?? [])]);

describe("the vendor lists the help prints follow VendorProfile.keyless", () => {
  it("split CONNECT_VENDORS into the vendors that need a key and the local servers that need none", () => {
    expect([...LOCAL_SERVER_VENDORS].sort()).toEqual(CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless === true).sort());
    expect(LOCAL_SERVER_VENDORS).toEqual(expect.arrayContaining(["ollama", "lmstudio"]));
    expect([...API_KEY_VENDORS, ...LOCAL_SERVER_VENDORS].sort()).toEqual([...CONNECT_VENDORS].sort());
    for (const name of localNames) expect(vendorListText(), name).not.toMatch(word(name));
    for (const vendor of LOCAL_SERVER_VENDORS) {
      expect(localServerNote()).toMatch(word(vendor));
      expect(localServerLine()).toMatch(word(vendor));
    }
  });

  it("as the resolver does: a local server resolves with no key, every other vendor is refused without one", async () => {
    const store = new OmegaConnectStore({ dir: home });
    const env = { HOME: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    for (const vendor of CONNECT_VENDORS) {
      const resolved = await resolveConnectBackend({ vendor, store, env });
      expect(resolved.ok, vendor).toBe(LOCAL_SERVER_VENDORS.includes(vendor));
    }
    // The pages name three credentials: `omega login`, the API-key env and ~/.omega/<vendor>.key. Each one resolves.
    expect((await resolveConnectBackend({ vendor: "openai", store, env: { ...env, OPENAI_API_KEY: "sk-env" } })).ok).toBe(true);
    writeFileSync(path.join(home, "openai.key"), "sk-file\n", { mode: 0o600 });
    expect((await resolveConnectBackend({ vendor: "openai", store, env })).ok).toBe(true);
    rmSync(path.join(home, "openai.key"));
  });
});

/**
 * A help page in units: an option row or usage line with the deeper-indented lines under it, or a column-0
 * paragraph. Whitespace is collapsed, so a sentence the 160-column fold split reads whole.
 */
export function helpUnits(text: string): string[] {
  const units: string[][] = [];
  let current: string[] | undefined;
  let entryIndent = -1;
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      current = undefined;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const entry = indent >= 1 && indent <= 4 && /^(?:--?[A-Za-z0-9]|omega\s)/u.test(line.trimStart());
    const continues = current !== undefined && (entry ? false : indent > entryIndent || (indent === 0 && entryIndent === 0));
    if (!continues) {
      current = [];
      units.push(current);
      entryIndent = entry ? indent : 0;
    }
    current!.push(line.trim());
  }
  return units.map((lines) => lines.join(" ").replace(/\s+/gu, " "));
}

/** A unit that lists the vendors that need an API key: the text after its API-key label, with the keyless note taken out. */
export function apiKeyListLeak(unit: string): string | undefined {
  const label = /\bAPI[- ]key\b/iu.exec(unit);
  if (label === null) return undefined;
  const after = unit.slice(label.index).split(localServerNote()).join(" ").split(localServerLine()).join(" ");
  if (API_KEY_VENDORS.filter((vendor) => word(vendor).test(after)).length < 5) return undefined;
  return localNames.find((name) => word(name).test(after));
}

/** A unit that says a vendor with no credential is refused, without naming the vendors that need none. */
export function refusalWithoutKeylessNote(unit: string): boolean {
  // The provider-check probe's outcome list describes the vendor's response, not a credential requirement; the same
  // tuple in any other clause stays part of the claim.
  const claim = unit.replace(/--live asks the vendor \(active, refused or unreachable\)/giu, "--live asks the vendor");
  return /\b(?:refused|refuses|fails? closed)\b/iu.test(claim) && /\b(?:credential|key)\b/iu.test(unit) && /\b(?:vendors?|connect|every other)\b/iu.test(unit) &&
    !unit.includes(localServerNote());
}

/** Planning words a user cannot act on: a status the build does not have. */
const PLANNING = /follow-up slices?|later slices?|\blands? in (?:a )?(?:later|follow-up|future)\b|coming soon|not yet (?:shipped|available)|\bTODO\b/iu;

describe("the claim checks", () => {
  it("read a page in units and find each false sentence the pages printed", () => {
    expect(helpUnits("  --a <x>   one\n                 two\n  --b        three\n\nPara one\nwraps here.\n  omega x  y")).toEqual([
      "--a <x> one two",
      "--b three",
      "Para one wraps here.",
      "omega x y"
    ]);
    const all = CONNECT_VENDORS.join(", ");
    expect(apiKeyListLeak(`More model vendors (API key — \`omega login <vendor> --api-key\`): ${all}`)).toBe("ollama");
    expect(apiKeyListLeak(`Supported API-key vendors: ${CONNECT_VENDORS.join(" · ")}.`)).toBe("ollama");
    expect(apiKeyListLeak(`store a model API key (vendors: ${vendorListText()}; ${localServerNote()})`)).toBeUndefined();
    expect(apiKeyListLeak(`--backend <b> All accepted backends: ${all} (... the credential from its API-key env)`)).toBeUndefined();
    expect(refusalWithoutKeylessNote("--backend <vendor> an Omega Connect vendor ... API-key env; refused when there is none.")).toBe(true);
    expect(refusalWithoutKeylessNote("Connect vendors use an Omega Connect credential; a requested backend with no credential fails closed.")).toBe(true);
    expect(refusalWithoutKeylessNote(`a Connect vendor with no credential fails closed (${localServerNote()}).`)).toBe(false);
    expect(refusalWithoutKeylessNote("--backend vertex ... a service-account key file; refused when there is none.")).toBe(false);
    expect(refusalWithoutKeylessNote("(echo = offline default; ...) Every other one needs the credential from `omega login`, and fails closed.)")).toBe(true);
    const probe = "omega provider check <vendor>/<model> [--live] the key a route binds; --live asks the vendor (active, refused or unreachable)";
    expect(refusalWithoutKeylessNote(probe)).toBe(false);
    expect(refusalWithoutKeylessNote(`${probe}. A vendor without a key is refused.`)).toBe(true);
    expect(refusalWithoutKeylessNote("A Connect vendor without a key gets the middle outcome (active, refused or unreachable).")).toBe(true);
    expect("Subscription paths ... land in follow-up slices.").toMatch(PLANNING);
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "dist", "index.js");

const run = (args: readonly string[]): Promise<{ status: number | null; stdout: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: home,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("close", (status) => resolve({ status, stdout }));
  });

describe.skipIf(!existsSync(bin))("every public help page (built CLI)", () => {
  it("lists no local server as needing a key, states no refusal without the keyless note, and shows no planning status or tab", async () => {
    const families = PUBLIC_HELP_GROUPS.flatMap((group) => group.families.map((entry) => entry.family));
    const pages: Array<readonly string[]> = [["help"], ["--help"], ["help", "--all"], ...families.map((family) => [family, "--help"])];
    const problems: string[] = [];
    for (let start = 0; start < pages.length; start += 8) {
      const batch = pages.slice(start, start + 8);
      const outputs = await Promise.all(batch.map((args) => run(args)));
      outputs.forEach((output, index) => {
        const page = batch[index]!.join(" ");
        expect(output.status, page).toBe(0);
        for (const unit of helpUnits(output.stdout)) {
          const leak = apiKeyListLeak(unit);
          if (leak !== undefined) problems.push(`${page}: ${leak} listed as needing an API key: ${unit.slice(0, 120)}`);
          if (refusalWithoutKeylessNote(unit)) problems.push(`${page}: refusal without the keyless note: ${unit.slice(0, 160)}`);
        }
        const planning = PLANNING.exec(output.stdout);
        if (planning !== null) problems.push(`${page}: planning status "${planning[0]}"`);
        if (output.stdout.split("\n").some((line) => line.includes("\t"))) problems.push(`${page}: a line with a tab`);
      });
    }
    expect(problems).toEqual([]);
    // The pages that state the rule name the local servers with the same note.
    for (const args of [["chat", "--help"], ["web", "--help"], ["help", "--all"]]) {
      expect(helpUnits((await run(args)).stdout).join("\n"), args.join(" ")).toContain(localServerNote());
    }
    for (const args of [["setup", "--help"], ["login", "--help"]]) {
      expect(helpUnits((await run(args)).stdout).join("\n"), args.join(" ")).toContain(localServerLine());
    }
  }, 300_000);

  it("model smoke's exit codes sit under model smoke, not under the family's last line", async () => {
    // They printed after `route-policy drift-worker-runs`, so `model route-policy --help` showed them as its own.
    const smoke = (await run(["model", "smoke", "--help"])).stdout;
    for (const line of modelSmokeExitCodeHelp()) expect(smoke).toContain(line);
    expect((await run(["model", "route-policy", "--help"])).stdout).not.toContain("Exit codes");
    const all = (await run(["help", "--all"])).stdout.split("\n");
    const at = all.findIndex((line) => line.trim() === modelSmokeExitCodeHelp()[0]);
    expect(all[at - 1]).toMatch(/^ {2}omega model smoke /u);
  }, 60_000);

  it("setup --help names the subscription logins that login --help offers, and `claude` names the anthropic vendor", async () => {
    const setup = (await run(["setup", "--help"])).stdout;
    const login = (await run(["login", "--help"])).stdout;
    for (const command of ["omega login claude", "omega login --reuse"]) {
      expect(setup).toContain(command);
      expect(login).toContain(command);
    }
    expect(setup).not.toMatch(/omega auth login --anthropic --oauth`? \(opt-in/u);
    // `omega login claude` resolves the anthropic vendor; `--reuse` names no vendor, so login uses its anthropic default.
    expect(resolveVendorArgument(["claude"])).toEqual({ kind: "vendor", vendor: "anthropic" });
    expect(resolveVendorArgument(["--reuse"])).toEqual({ kind: "none" });
  }, 60_000);
});
