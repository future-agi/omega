import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// The installed Harbor entry against a local HTTP server that advertises a 60 s keep-alive. The provider class
// is a stand-in that sends three POSTs through the fetch the entry gave it; the server reports each request's
// client port, so a reused connection shows as a repeated port. No network beyond 127.0.0.1.
test("Harbor entry's Anthropic calls do not reuse a connection idle past 2 s, whatever Keep-Alive the server advertises", async (t) => {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => response.end(String(request.socket.remotePort)));
  });
  server.keepAliveTimeout = 60_000; // Node then sends "Keep-Alive: timeout=60"
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const root = new URL("../../", import.meta.url);
  const scratch = new URL(".omega/harbor-keepalive/", root);
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch.pathname, "harbor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), join(dir, "omega-entry.mjs"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), `
    export const resolveProfile = (id) => ({ id });
    export const createHarnessAgent = ({ provider }) => ({ async runTask() {
      await provider.generate({ messages: [{ role: "user", content: "Finish." }] });
      return { status: "completed", turns: 1, toolCalls: 0 };
    }});
  `);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `
    export * from ${JSON.stringify(new URL("packages/core/dist/index.js", root).href)};
    import { writeFileSync } from "node:fs";
    export class AnthropicMessagesProvider {
      supports = ["text"];
      constructor(options) { this.id = options.id; this.send = options.fetch ?? globalThis.fetch; }
      async generate() {
        const ports = [];
        for (const pauseMs of [0, 0, 4500]) { // undici's coarse timers can close up to ~1 s late
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
          ports.push(await (await this.send(process.env.TEST_SERVER, { method: "POST", body: "{}" })).text());
        }
        writeFileSync(process.env.TEST_EVENTS, JSON.stringify(ports));
        return { content: "Done." };
      }
    }
  `);
  writeFileSync(join(dir, "instruction.txt"), "Finish.");
  const child = spawn(process.execPath, [join(dir, "omega-entry.mjs"),
    "--instruction-file", join(dir, "instruction.txt"), "--workdir", dir,
    "--model", "anthropic/fixture", "--result", join(dir, "result.json")], {
    cwd: dir, stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH, HOME: dir, ANTHROPIC_API_KEY: "fixture-not-a-key",
      TEST_SERVER: `http://127.0.0.1:${server.address().port}/v1/messages`,
      TEST_EVENTS: join(dir, "ports.json"), OMEGA_TRACE_EXPORT_MODE: "off" }
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 20_000);
  const [code] = await once(child, "exit");
  clearTimeout(timer);
  assert.equal(code, 0, stderr);
  const [first, second, afterPause] = JSON.parse(readFileSync(join(dir, "ports.json"), "utf8"));
  assert.equal(second, first, "back-to-back calls still share a pooled connection");
  assert.notEqual(afterPause, first, "a connection idle for 4.5 s must not be reused");
});
