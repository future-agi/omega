import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadModelRegistry } from "../../../connect/model-registry-overlay.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { OwnServiceScreen } from "./OwnServiceScreen.js";

const { render, cleanup } = createTrackedInkRenderer();
const KEY = "made-up-key-0001";
const ESC = "\u001b";
let home = "";
let server: http.Server;
let place = "";
let status = 200;
beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-own-screen-"));
  status = 200;
  server = http.createServer((request, response) => {
    const isGood = request.headers.authorization === `Bearer ${KEY}`;
    response.writeHead(status !== 200 ? status : isGood ? 200 : 401, {
      "content-type": "application/json",
    });
    response.end(
      JSON.stringify(
        isGood && status === 200
          ? { data: [{ id: "gpt-6.3-astra" }, { id: "gpt-image-2.5" }] }
          : {},
      ),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  place = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  cleanup();
  await new Promise((done) => server.close(done));
  rmSync(home, { recursive: true, force: true });
});

function screen() {
  const onConnected = vi.fn();
  const onBack = vi.fn();
  const host = { env: { HOME: home, OMEGA_HOME: path.join(home, ".omega") }, cwd: home };
  const view = render(
    <OwnServiceScreen
      theme={defaultTuiTheme}
      columns={100}
      host={host}
      onConnected={onConnected}
      onBack={onBack}
    />,
  );
  const saved = () => loadModelRegistry({ env: host.env, projectRoot: home }).providers;
  return {
    ...view,
    onConnected,
    onBack,
    saved,
    frame: () => view.lastFrame() ?? "",
    sees: (text: string) => vi.waitFor(() => expect(view.lastFrame() ?? "").toContain(text)),
  };
}

describe("another service with its own address", () => {
  it("never shows a key that is pasted behind an address that stands there already; the address stays", async () => {
    const { stdin, lastFrame, frames } = screen();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Its address"));
    stdin.write(place);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`❯ ${place}`));
    await new Promise((done) => setTimeout(done, 1_100));
    stdin.write(`\u001b[200~${KEY}\u001b[201~`);
    await vi.waitFor(() =>
      expect(lastFrame() ?? "").toContain("That is no part of the address, so it is not shown."),
    );
    expect(lastFrame() ?? "").toContain(`❯ ${place}`);
    expect(frames.join("")).not.toContain("made-up");
  });

  it("asks for the address, then for the key, which is never shown, and connects", async () => {
    const { stdin, frames, onConnected, saved, sees } = screen();
    await sees("Its address, for example");
    stdin.write(place);
    await sees(`❯ ${place}`);
    stdin.write("\r");
    await sees(`The key for ${place}`);
    stdin.write(`\u001b[200~${KEY}\u001b[201~`);
    await sees("•".repeat(KEY.length));
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(onConnected).toHaveBeenCalledWith(expect.stringMatching(/^local-/), "gpt-6.3-astra"),
    );
    expect(saved()).toHaveLength(1);
    expect(frames.join("\n")).not.toContain(KEY);
  });

  it("a wrong key leads back to the empty key field, and nothing is saved; the next one connects", async () => {
    const { stdin, onConnected, saved, sees, frame } = screen();
    stdin.write(place);
    stdin.write("\r");
    await sees("The key for");
    stdin.write("wrong-one");
    await sees("•••••••••");
    stdin.write("\r");
    await sees("did not accept this key");
    expect(frame()).not.toContain("•");
    expect(saved()).toEqual([]);
    stdin.write(KEY);
    await sees("•".repeat(KEY.length));
    stdin.write("\r");
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledOnce());
  });

  it("Enter without a key says that the service wants one", async () => {
    const { stdin, sees } = screen();
    stdin.write(place);
    stdin.write("\r");
    await sees("The key for");
    stdin.write("\r");
    await sees("wants a key");
  });

  it("a service without a list is asked about by the name of a model", async () => {
    status = 404;
    const { stdin, onConnected, sees } = screen();
    stdin.write(`${place}/v1`);
    stdin.write("\r");
    await sees("The key for");
    stdin.write("\r");
    await sees("does not say which models it has");
    stdin.write("my-model");
    await sees("❯ my-model");
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(onConnected).toHaveBeenCalledWith(expect.any(String), "my-model"),
    );
  });

  it("a key typed where the address belongs is not shown", async () => {
    const { stdin, sees, frames } = screen();
    await sees("Its address");
    stdin.write("\u001b[200~sk-ant-api03-FAKEfakeFAKEfakeFAKEfake\u001b[201~");
    await sees("looks like a key");
    expect(frames.join("\n")).not.toContain("FAKEfake");
  });

  it("Esc goes one question back, with the address still there, and from the address back to where it was opened", async () => {
    const { stdin, sees, onBack } = screen();
    stdin.write(place);
    stdin.write("\r");
    await sees("The key for");
    stdin.write(ESC);
    await sees(`❯ ${place}`);
    expect(onBack).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(onBack).toHaveBeenCalledOnce());
  });

  it("says in plain words what is wrong with an address", async () => {
    const { stdin, sees } = screen();
    stdin.write("http://api.example.com/v1");
    stdin.write("\r");
    await sees("has to begin with https://");
  });
});

describe("a saved service that has no model yet", () => {
  let count = 0;
  function saved(answer: "silent" | "no-list" = "silent", refused?: string) {
    const id = `own${(count += 1)}`;
    mkdirSync(path.join(home, ".omega"), { recursive: true });
    const file = path.join(home, ".omega", "models.json");
    writeFileSync(file, JSON.stringify({ version: 1, providers: { [id]: { baseUrl: `http://${place}/v1`, auth: { env: "OWN_KEY" } } } }));
    const onConnected = vi.fn(), onBack = vi.fn(), onMessage = vi.fn();
    const view = render(
      <OwnServiceScreen
        theme={defaultTuiTheme}
        columns={100}
        host={{ env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OWN_KEY: KEY }, cwd: home }}
        saved={{ id, name: `own at ${place}`, answer, refused }}
        onConnected={onConnected}
        onMessage={onMessage}
        onBack={onBack}
      />,
    );
    const sees = (text: string) => vi.waitFor(() => expect(view.lastFrame() ?? "").toContain(text));
    return { ...view, id, file, onConnected, onBack, onMessage, sees };
  }

  it("is asked for the name of one", async () => {
    status = 404;
    const { stdin, sees, onConnected, id } = saved();
    await sees("Which model does this server have?");
    await sees("does not say which models it has. Type the name of one:");
    stdin.write("stub-large");
    await sees("❯ stub-large");
    stdin.write("\r");
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledWith(id, "stub-large"));
  });

  it("goes on by itself once its server runs", async () => {
    status = 503;
    const down = saved("silent");
    await down.sees("has not answered yet");
    down.unmount();
    status = 200;
    const up = saved("silent");
    await vi.waitFor(() => expect(up.onConnected).toHaveBeenCalledWith(up.id, undefined));
  });

  it("a list that comes while a name is typed does not take the field away", async () => {
    const { stdin, onConnected, file } = saved();
    stdin.write("st");
    await vi.waitFor(() => expect(readFileSync(file, "utf8")).toContain("gpt-6.3-astra"));
    await new Promise((done) => setTimeout(done, 100));
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("letters that no model name has are a message, and a name that the server refused is named", async () => {
    const words = saved("no-list");
    words.stdin.write("\u5e2e\u6211");
    await vi.waitFor(() => expect(words.onMessage).toHaveBeenCalledWith("\u5e2e\u6211"));
    const again = saved("no-list", "stub-lrage");
    await again.sees("It does not have stub-lrage.");
  });

  it("words with a space are a message and a slash begins a command: both go to the message box; Esc leaves", async () => {
    status = 404;
    const words = saved("no-list");
    words.stdin.write("hello");
    await words.sees("❯ hello");
    words.stdin.write(" ");
    await vi.waitFor(() => expect(words.onMessage).toHaveBeenCalledWith("hello "));
    const command = saved("no-list");
    command.stdin.write("/");
    await vi.waitFor(() => expect(command.onMessage).toHaveBeenCalledWith("/"));
    const left = saved("no-list");
    left.stdin.write(ESC);
    await vi.waitFor(() => expect(left.onBack).toHaveBeenCalled());
  });

  it("a key that is typed there is not shown", async () => {
    status = 404;
    const { stdin, sees, lastFrame } = saved("no-list");
    stdin.write("sk-proj-madeupmadeupmadeupmadeup0000");
    await sees("That looks like a key, so it is not shown.");
    expect(lastFrame()).not.toContain("sk-proj-");
  });
});
