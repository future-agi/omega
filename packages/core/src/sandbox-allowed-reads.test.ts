import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBaselineBashTools, LocalSandbox, type JsonObject } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const FILES = [".env", ".env.local", "api/.env", "api/.env.local", "web/.env", "keys/.ssh/id"];
function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-allowed-reads-"));
  dirs.push(root);
  for (const file of FILES) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), `MARK=${file}\n`);
  }
  return root;
}
const sandboxOf = (root: string, allowedReads?: readonly string[], hint?: string): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: [".env"],
      forbiddenNames: [".env", ".env.*", ".ssh"],
      ...(allowedReads !== undefined ? { allowedReads } : {}),
      ...(hint !== undefined ? { readRefusalHint: (file) => `${hint} ${file}` } : {}),
    },
  });
const sh = (line: string) => ({ command: "bash", args: ["-c", line] });
const tools = createBaselineBashTools({ loginShell: false });
const found = async (sandbox: LocalSandbox, input: JsonObject): Promise<string[]> => {
  const grep = tools.find((tool) => tool.name === "grep")!;
  const result = (await grep.execute(
    { pattern: "MARK", includeHidden: true, includeIgnored: true, ...input },
    { sandbox } as never,
  )) as Record<string, unknown>;
  return [...String(result["matches"]).matchAll(/MARK=(\S+)/gu)].map((match) => match[1]!).sort();
};
const readable = async (sandbox: LocalSandbox): Promise<string[]> => {
  const files: string[] = [];
  for (const file of FILES) {
    const read = await sandbox.readFile(file).then(
      () => true,
      () => false,
    );
    const shown = await sandbox.run(sh(`cat ${file}`)).then(
      (r) => r.stdout.includes("MARK"),
      () => false,
    );
    expect(shown, `the shell and ${file}`).toBe(read);
    if (read) files.push(file);
  }
  return files;
};

describe("antiLeak.allowedReads", () => {
  it("opens what it lists for file reads, searches and commands alike", {
    timeout: 60_000,
  }, async () => {
    const root = project();
    for (const [allowed, expected] of [
      [[], []],
      [[".env.local"], [".env.local", "api/.env.local"]],
      [[".env.*"], [".env.local", "api/.env.local"]],
      [[".env"], ["api/.env", "web/.env"]],
      [["api/.env"], ["api/.env"]],
      [["./.env"], [".env"]],
      [["keys/.ssh"], ["keys/.ssh/id"]],
      [[path.join(root, "web/.env")], ["web/.env"]],
    ] as const) {
      const sandbox = sandboxOf(root, allowed);
      expect(await readable(sandbox), String(allowed)).toEqual(expected);
      expect(await found(sandbox, {}), `grep with ${String(allowed)}`).toEqual(
        [...expected].sort(),
      );
    }
  });

  it("follows the rule of readOnlyNames for commands", { timeout: 60_000 }, async () => {
    const root = project();
    const sandbox = sandboxOf(root, [".env.local"]);
    const file = "api/.env.local";
    writeFileSync(path.join(root, "show.js"), 'console.log("MARK=" + process.env.MARK);');
    await expect(sandbox.writeFile(file, "new")).rejects.toThrow("protected path");
    for (const line of [
      `cat ${file}`,
      `grep M ${file} | head -1`,
      `cat < ${file}`,
      "cat api/.env.l* > copy.txt; cat copy.txt",
      `node --env-file=${file} show.js`,
      `node --env-file ${file} show.js && cat ${file}`,
    ]) {
      expect((await sandbox.inspectCommand(sh(line))).unresolved, line).toEqual([]);
      expect((await sandbox.run(sh(line))).stdout, line).toContain(`MARK=${file}`);
    }
    for (const line of [
      `uv run --env-file ${file} app.py`,
      `uv run --env-file=${file} --offline python app.py --flag`,
      `deno run --env-file=${file} --allow-env src/app.ts`,
    ])
      expect(await sandbox.inspectCommand(sh(line)), line).toMatchObject({ unresolved: [] });
    for (const line of [
      `rm ${file}`,
      `cat ${file}; rm ${file}`,
      `mv ${file} other`,
      `sed -i s/M/N/ ${file}`,
      `truncate -s0 ${file}`,
      "find api -name .env.local -delete",
      `echo ${file} | xargs rm`,
      `while read -r f; do rm "$f"; done <<< ${file}`,
      `echo | awk '{print > "${file}"}'`,
      `exec 3<>${file}; echo new >&3`,
      `cat ${file} .env`,
    ])
      await expect(sandbox.run(sh(line)), line).rejects.toThrow("protected path");
    // It may do either, or only creates and writes the file: for the caller to ask about.
    for (const line of [
      `node --env-file=${file} -e 1`,
      `node --env-file=${file} show.js ${file}`,
      `uv run --env-file ${file} python -c "import os; print(os.environ)"`,
      `uv run --env-file ${file} python "-cimport os" app.py`,
      `uv run --env-file ${file} python -Bcpass app.py`,
      `uv run --env-file ${file} -m app.py`,
      `uv run --env-file ${file} -`,
      `uv run --env-file ${file} app.py ${file}`,
      `uv run --env-file ${file} --with app.py pytest`,
      `uv run --env-file ${file} printenv app.py`,
      `deno run --env-file ${file} app.ts`,
      `deno run --env-file=${file} https://host.example/app.ts`,
      `deno eval --env-file=${file} 1`,
      `python3 -c "print(open('${file}').read())"`,
      `node -e 'require("fs").rmSync("${file}")'`,
      `sort -o ${file} web/.env.example`,
      `rm $(echo ${file})`,
      `echo new > ${file}`,
      `echo new | tee ${file}`,
    ]) {
      const { refusal, unresolved } = await sandbox.inspectCommand(sh(line));
      const named = unresolved.some((entry) => entry.path === path.normalize(file));
      expect([refusal, named], line).toEqual([undefined, true]);
    }
    // `source` asks for a reason of its own: the shell runs the file.
    const sourced = await sandbox.inspectCommand(sh(`set -a; . ./${file}; set +a`));
    expect([sourced.refusal, sourced.unresolved.length > 0]).toEqual([undefined, true]);
    expect(await sandbox.readFile(file)).toBe(`MARK=${file}\n`);
  });

  it("opens a file of a closed folder and not its neighbour", { timeout: 60_000 }, async () => {
    const root = project();
    mkdirSync(path.join(root, "secrets/pub"), { recursive: true });
    for (const file of ["secrets/pub.txt", "secrets/key.txt", "secrets/pub/x", "keys/.ssh/id.pub"])
      writeFileSync(path.join(root, file), `MARK=${file}\n`);
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: {
        forbiddenPaths: ["secrets"],
        forbiddenNames: [".ssh"],
        allowedReads: ["secrets/pub.txt", "keys/.ssh/id.pub"],
      },
    });
    for (const file of ["secrets/pub.txt", "keys/.ssh/id.pub"]) {
      expect(await sandbox.readFile(file)).toContain("MARK");
      expect((await sandbox.run(sh(`cat ${file}`))).stdout).toContain("MARK");
    }
    for (const file of ["secrets/key.txt", "secrets/pub/x", "keys/.ssh/id"]) {
      await expect(sandbox.readFile(file), file).rejects.toThrow("protected path");
      await expect(sandbox.run(sh(`cat ${file}`)), file).rejects.toThrow("protected path");
    }
    expect(await found(sandbox, {})).toEqual(
      [
        ...FILES.filter((file) => file !== "keys/.ssh/id"),
        "keys/.ssh/id.pub",
        "secrets/pub.txt",
      ].sort(),
    );
  });

  it("judges a link by where it leads", async () => {
    const root = project();
    mkdirSync(path.join(root, "links"));
    symlinkSync("../.env", path.join(root, "links", ".env.local"));
    symlinkSync("../api/.env.local", path.join(root, "links", "plain"));
    const sandbox = sandboxOf(root, [".env.local"]);
    await expect(sandbox.readFile("links/.env.local")).rejects.toThrow("protected path");
    await expect(sandbox.run(sh("cat links/.env.local"))).rejects.toThrow("protected path");
    expect(await found(sandbox, { path: "links" })).not.toContain(".env");
    expect(await sandbox.readFile("links/plain")).toBe("MARK=api/.env.local\n");
    const ofLink = sandboxOf(root, ["links/.env.local"]);
    for (const file of ["links/.env.local", ".env"]) {
      await expect(ofLink.readFile(file), file).rejects.toThrow("protected path");
      await expect(ofLink.run(sh(`cat ${file}`)), file).rejects.toThrow("protected path");
    }
  });

  it("opens nothing through a listed path that goes through a linked folder", async () => {
    const root = project();
    symlinkSync(path.join(root, "keys"), path.join(root, "linked"), "junction");
    const sandbox = sandboxOf(root, ["linked/.ssh/id"]);
    for (const file of ["linked/.ssh/id", "keys/.ssh/id"]) {
      await expect(sandbox.readFile(file), file).rejects.toThrow("protected path");
      await expect(sandbox.run(sh(`cat ${file}`)), file).rejects.toThrow("protected path");
    }
    const ofFile = sandboxOf(root, ["keys/.ssh/id"]);
    expect(await ofFile.readFile("keys/.ssh/id")).toBe("MARK=keys/.ssh/id\n");
    await expect(ofFile.readFile("linked/.ssh/id")).rejects.toThrow("protected path");
  });

  it("adds readRefusalHint to a refused read, and to no refused write", async () => {
    const sandbox = sandboxOf(project(), undefined, "Allow");
    await expect(sandbox.readFile("api/.env")).rejects.toThrow(
      /protected path: api[\\/]\.env\. Allow api[\\/]\.env$/u,
    );
    await expect(sandbox.run(sh("cat api/.env"))).rejects.toThrow(
      /protected path: api[\\/]\.env$/u,
    );
    await expect(sandbox.writeFile("api/.env", "x")).rejects.toThrow(
      /protected path: api[\\/]\.env$/u,
    );
  });

  it("inspectCommand says what a command would do if a path were listed", async () => {
    const sandbox = sandboxOf(project());
    const would = async (line: string, listed: readonly string[]): Promise<string> => {
      const { refusal, unresolved } = await sandbox.inspectCommand(sh(line), listed);
      return refusal !== undefined ? "refused" : unresolved.length > 0 ? "asks" : "runs";
    };
    for (const [line, now, then] of [
      ["cat api/.env", "refused", "runs"],
      ["node --env-file=api/.env show.js", "asks", "runs"],
      ["python3 show.py api/.env", "refused", "asks"],
      ["mv api/.env other", "refused", "refused"],
      ["cat web/.env", "refused", "refused"],
    ] as const) {
      expect([await would(line, []), await would(line, ["api/.env"])], line).toEqual([now, then]);
      expect(await would(line, []), line).toBe(now); // it opened nothing
    }
    // The question changes nothing for the sandbox itself.
    const asked = sandboxOf(project());
    for (const file of ["api/.env", ".env"]) {
      const entry = file === ".env" ? "./.env" : file;
      expect(
        (await asked.inspectCommand(sh(`cat ${file}`), [entry])).refusal,
        file,
      ).toBeUndefined();
      expect((await asked.inspectCommand(sh(`cat ${file}`))).refusal, file).toContain(
        path.normalize(file),
      );
      await expect(asked.run(sh(`cat ${file}`)), file).rejects.toThrow("protected path");
      await expect(asked.readFile(file), file).rejects.toThrow("protected path");
    }
    expect(await found(asked, {})).toEqual([]);
  });

  it("counts for nothing when it holds an entry of another kind", async () => {
    const root = project();
    for (const entry of ["", "*", "/", ".", "./", "..", "../x"])
      expect(
        await readable(sandboxOf(root, [entry])).catch((error: Error) => error.message),
        entry,
      ).not.toContain(".env");
  });
});
