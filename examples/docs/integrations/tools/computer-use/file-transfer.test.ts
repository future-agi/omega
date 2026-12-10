// "Computer use": the file-transfer example, run against a Docker desktop whose transfer methods keep files in memory. It uploads the report, downloads it back, and prints whether the sizes match. The real transfer needs Docker (machine-desktop.docker.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DockerDesktop } from "@omega/computer-use-provider";
import { main } from "./file-transfer.ts";

class MemoryDesktop extends DockerDesktop {
  readonly files = new Map<string, Uint8Array>();
  started = 0;
  override async start(): Promise<void> {
    this.started += 1;
  }
  override async uploadFile(path: string, data: Uint8Array) {
    this.files.set(path, data);
    return { path, size: data.length };
  }
  override async downloadFile(path: string) {
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`${path} was not uploaded`);
    return { path, size: data.length, data };
  }
}

test("the example starts the desktop, uploads reports/q3.csv, downloads it and prints that the sizes match", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const desktop = new MemoryDesktop();
  await main(desktop);
  assert.equal(desktop.started, 1);
  assert.deepEqual([...desktop.files.keys()], ["reports/q3.csv"]);
  assert.equal(new TextDecoder().decode(desktop.files.get("reports/q3.csv")), "quarterly numbers");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [true]);
});
