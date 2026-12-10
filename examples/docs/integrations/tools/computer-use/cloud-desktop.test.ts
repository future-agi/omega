// "Computer use": the cloud desktop example against a fake E2B server, keyless. The fake runs commands on this machine, so the result depends on its tools.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SandboxComputerDesktop, sandboxExecFromProvider } from "@omega/computer-use-provider";
import { createE2BSandboxProvider } from "@omega/sandbox-hosted-provider";
import { startFakeE2B } from "@omega/sandbox-hosted-provider/testing";
import { main } from "./cloud-desktop.ts";

test("the cloud desktop starts and takes a screenshot, or refuses with a start error", async () => {
  const fake = await startFakeE2B();
  try {
    const result = await main({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
    if (result.started) {
      assert.ok(result.screenshotBytes > 0);
    } else {
      // Which tool or display is missing depends on this machine: the missing-tool line, or a failing display command.
      assert.ok(result.error.length > 0);
      assert.ok(result.error.includes("in the sandbox desktop"), result.error);
    }
  } finally {
    await fake.close();
  }
});

test("typed text with quotes, a command substitution and a newline reaches xdotool as one argument and runs nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-cloud-quote-"));
  const log = join(dir, "xdotool.argv");
  const marker = join(dir, "x");
  await mkdir(join(dir, "bin"));
  const stub = `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> '${log}'; done\ncase "$1" in\n  getdisplaygeometry) echo '1280 800' ;;\nesac\nexit 0\n`;
  await writeFile(join(dir, "bin", "xdotool"), stub, { mode: 0o755 });
  await writeFile(join(dir, "bin", "scrot"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${join(dir, "bin")}:${oldPath ?? ""}`;
  const fake = await startFakeE2B();
  try {
    const provider = createE2BSandboxProvider({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
    try {
      const workspace = await provider.createWorkspace();
      const desktop = new SandboxComputerDesktop({ exec: sandboxExecFromProvider(provider, workspace) });
      await desktop.start();
      const text = `it's "quoted" $(touch ${marker})\nsecond line \`touch ${marker}\``;
      await desktop.perform({ type: "type", text });
      const args = (await readFile(log, "utf8")).split("\0");
      // Each xdotool call's arguments end in a NUL, so the split leaves a trailing empty string: the display probe, then the whole type vector.
      assert.deepEqual(args, ["getdisplaygeometry", "type", "--delay", "12", "--", text, ""]);
      assert.equal(existsSync(marker), false);
      // Positive control: the fake recorded the envd requests, and exactly one carries one shell string that holds the typed text in single quotes, with each quote written as '\'' (the quoting in Core's shell.ts).
      const quoted = `'${text.replaceAll("'", "'\\''")}'`;
      const scripts = fake.requests.filter((request) => request.path.endsWith("/process.Process/Start")).map((request) => {
        const message = JSON.parse(request.body.slice(request.body.indexOf('{"process"'))) as { process: { cmd: string; args: string[] } };
        assert.equal(message.process.cmd, "/bin/sh");
        assert.equal(message.process.args.length, 2);
        return message.process.args[1]!;
      });
      assert.equal(scripts.filter((script) => script.includes(quoted)).length, 1);
      assert.ok(!scripts.some((script) => script.includes(`"${text}"`) || script.includes(` ${text} `)));
      // Control: a shell that is given the same kind of text as a positional argument keeps it literal through the adapter and the fake.
      const exec = sandboxExecFromProvider(provider, workspace);
      const echoed = await exec("sh", ["-c", 'printf %s "$1"', "_", "$(echo hi)"]);
      assert.equal(echoed.exitCode, 0);
      assert.equal(new TextDecoder().decode(echoed.stdout), "$(echo hi)");
    } finally {
      await provider.close();
    }
  } finally {
    process.env.PATH = oldPath;
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});
