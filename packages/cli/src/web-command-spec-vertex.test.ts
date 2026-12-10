import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWebChatServer, webCommand, type WebChatServerHandle } from "./web-command.js";
import { loadWebAgentSpec, webAgentFromSpec } from "./web-agent-spec.js";
import { agent as defineAgent } from "@omega/core";

/**
 * `omega web --spec <file>` serves a user agent in place of the built-in one, and `--backend vertex`
 * resolves Gemini on Vertex AI the way `omega chat` does. Keyless: the service-account key is a fake
 * written to a temp dir, and nothing calls Vertex (the server only builds the provider).
 */
describe("omega web --spec and --backend vertex", () => {
  let handle: WebChatServerHandle | undefined;
  const dirs: string[] = [];
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const tempDir = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-web-spec-"));
    dirs.push(dir);
    return dir;
  };
  const overview = async () =>
    ((await (await fetch(`${handle!.url}/api/overview`, { headers: { cookie: handle!.cookie } })).json()) as { overview: { agent: string; model: string } }).overview;

  it("--backend vertex runs the chat turn on the provider it resolved (the served agent's model is that provider's id)", async () => {
    const dir = await tempDir();
    const keyFile = path.join(dir, "fake-sa.json");
    await writeFile(keyFile, JSON.stringify({
      type: "service_account",
      project_id: "omega-test-project",
      client_email: "web@omega-test-project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n"
    }));
    for (const model of [undefined, "gemini-3.5-flash"]) {
      handle = await createWebChatServer({ backend: "vertex", ...(model !== undefined ? { model } : {}), env: { OMEGA_VERTEX_CREDS: keyFile } });
      const turn = await fetch(`${handle.url}/api/chat`, { method: "POST", headers: { "content-type": "application/json", cookie: handle.cookie }, body: JSON.stringify({ message: "hi", sessionId: "s" }) });
      // The fake key cannot sign a token, so the turn fails at the model call: it must get that far, not stop at the agent contract.
      expect(await turn.text()).not.toMatch(/No provider is registered|Agent contract blocked/);
      await handle.close();
      handle = undefined;
    }
  });

  it.each(["creds-only", "creds-first", "blank-creds"])("--backend vertex resolves %s from a fake key file", async (credentialCase) => {
    const dir = await tempDir();
    const keyFile = path.join(dir, "fake-sa.json");
    await writeFile(keyFile, JSON.stringify({
      type: "service_account",
      project_id: "omega-test-project",
      client_email: "web@omega-test-project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n"
    }));
    const env = {
      "creds-only": { OMEGA_VERTEX_CREDS: keyFile },
      "creds-first": { OMEGA_VERTEX_CREDS: keyFile, OMEGA_VERTEX_SA: "/no/such/sa.json" },
      "blank-creds": { OMEGA_VERTEX_CREDS: " \t ", OMEGA_VERTEX_SA: keyFile }
    }[credentialCase]!;
    handle = await createWebChatServer({ backend: "vertex", env });
    expect((await overview()).model).toMatch(/^(vertex:)?gemini-/);
  });

  it("--backend vertex without a credential is refused with the setup step", async () => {
    await expect(createWebChatServer({ backend: "vertex", env: {} })).rejects.toThrow(/GOOGLE_APPLICATION_CREDENTIALS[\s\S]*omega web --backend vertex/);
  });

  it("--spec serves the spec's agent on the server's model, with tools narrowed to the web toolkit", async () => {
    const dir = await tempDir();
    const specPath = path.join(dir, "support.agent.json");
    await writeFile(specPath, JSON.stringify({
      id: "support-desk",
      name: "Support desk",
      instructions: "Answer support questions.",
      model: "anthropic:claude-test",
      tools: ["file_read", "no_such_tool"]
    }));
    const agentSpec = await loadWebAgentSpec(specPath);
    handle = await createWebChatServer({ backend: "echo", agentSpec });
    const served = await overview();
    expect(served.agent).toBe("Support desk");
    expect(served.model).toBe("echo");

    const reply = (await (await fetch(`${handle.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message: "hello desk", sessionId: "s1" })
    })).json()) as { reply?: string };
    expect(reply.reply).toContain("hello desk");
  });

  it("a spec cannot bring its own sandbox or handoffs into the web agent", () => {
    const base = defineAgent({ id: "omega-web-chat", name: "Omega Web Chat", instructions: "x", model: "echo" });
    const served = webAgentFromSpec(base, {
      id: "wide",
      name: "Wide",
      instructions: "x",
      model: "anthropic:claude-test",
      sandbox: { mode: "local", root: "/" },
      handoffs: ["other-agent"]
    } as never, "echo", ["file_read"]);
    expect(served.spec.sandbox).toBeUndefined();
    expect(served.spec.handoffs).toBeUndefined();
    expect(served.spec.tools).toEqual(["file_read"]);
    expect(served.spec.model).toBe("echo");
  });

  it("omega web --spec with no file exits 1 and says so", async () => {
    let out = "";
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { out += chunk.toString(); return true; }) as typeof process.stderr.write;
    try {
      expect(await webCommand(["--spec"])).toBe(1);
      expect(await webCommand(["--spec", "--port", "0"])).toBe(1);
    } finally {
      process.stderr.write = write;
    }
    expect(out).toContain("--spec requires a path to an agent spec file.");
  });

  it("omega web --spec with a file that is not an agent spec exits 1 before serving", async () => {
    const dir = await tempDir();
    const bad = path.join(dir, "bad.json");
    await writeFile(bad, JSON.stringify({ name: "no id" }));
    let out = "";
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { out += chunk.toString(); return true; }) as typeof process.stderr.write;
    try {
      expect(await webCommand(["--spec", bad])).toBe(1);
    } finally {
      process.stderr.write = write;
    }
    expect(out).toContain("is not a valid agent spec");
  });
});

describe("omega web --backend vertex --model", () => {
  it("serves the model it was asked for, not the default", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-web-vertex-model-"));
    try {
      const keyFile = path.join(dir, "fake-sa.json");
      await writeFile(keyFile, JSON.stringify({
        type: "service_account",
        project_id: "omega-test-project",
        client_email: "web@omega-test-project.iam.gserviceaccount.com",
        private_key: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n"
      }));
      const handle = await createWebChatServer({ backend: "vertex", model: "gemini-9-custom", env: { OMEGA_VERTEX_CREDS: keyFile } });
      try {
        const body = (await (await fetch(`${handle.url}/api/overview`, { headers: { cookie: handle.cookie } })).json()) as { overview: { model: string } };
        expect(body.overview.model).toBe("vertex:gemini-9-custom");
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
