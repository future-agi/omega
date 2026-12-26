import { mkdtempSync, rmSync } from "node:fs";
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
