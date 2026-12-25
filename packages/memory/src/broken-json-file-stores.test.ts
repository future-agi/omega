import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCassandraCqlClient } from "./backends/memory-cassandra-client.js";
import { DreamScheduler } from "./dreaming/scheduler.js";
import * as memory from "./index.js";
import { FileSystemMediaVault } from "./multimodal/vault.js";

type Store = Readonly<Record<string, (...args: unknown[]) => unknown>>;
/** Made up, and of no shape that a masker knows, so only an error that quotes nothing leaves it out. */
const VALUE = ["zqv", "wkx", "jyp"].join("");

describe("a memory file that is not valid JSON", () => {
  let root = "";
  let file = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-broken-memory-"));
    file = join(root, "a.json");
    writeFileSync(file, `{\n  "note": ${VALUE}\n}`);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const stores = Object.entries(memory)
    .filter(
      ([name, value]) =>
        /^File.*Store$/u.test(name) &&
        "list" in ((value as { prototype?: object }).prototype ?? {}),
    )
    .map(
      ([name, value]) =>
        [
          name,
          (at: string) =>
            new (value as unknown as new (file: string, options: object) => Store)(at, {
              encryption: false,
            })["list"]!(name === "FileMemoryStore" ? undefined : {}),
        ] as const,
    );

  it("covers the stores of the package", () => expect(stores.length).toBeGreaterThan(3));

  it.each([
    ...stores,
    [
      "DreamScheduler",
      (at: string) => new DreamScheduler({ configPath: at } as never).loadConfig(),
    ] as const,
  ])("%s names the file and the place and quotes nothing", async (_name, open) => {
    const error = await Promise.resolve()
      .then(() => open(file))
      .then(
        () => undefined,
        (thrown: Error) => thrown,
      );
    expect(error?.message).toContain(`${file} is not valid JSON at line 2 column 11`);
    const said = `${String(error)} ${String(error?.cause)}`;
    for (let at = 0; at + 4 <= VALUE.length; at += 1)
      expect(said).not.toContain(VALUE.slice(at, at + 4));
  });

  const failure = (run: Promise<unknown>): Promise<string> =>
    run.then(
      () => "nothing was thrown",
      (error: Error) => `${error.message} ${String(error.cause)}`,
    );

  it("the settings of a Cassandra connect bundle", async () => {
    for (const name of ["ca.crt", "cert", "key"]) writeFileSync(join(root, name), "x");
    writeFileSync(join(root, "config.json"), `{\n  "keyStorePassword": ${VALUE}\n}`);
    const client = createCassandraCqlClient({ secureConnectBundle: root });
    const said = await failure(client.execute("SELECT now() FROM system.local"));
    expect(said).toContain(`config.json of ${root} is not valid JSON at line 2 column 23`);
    for (let at = 0; at + 4 <= VALUE.length; at += 1)
      expect(said).not.toContain(VALUE.slice(at, at + 4));
  });

  it("the record of a stored picture", async () => {
    const vault = new FileSystemMediaVault(join(root, "vault"));
    const tenant = { scope: "workspace", orgId: "o", workspaceId: "w" } as const;
    const bytes = new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    await vault.put({ tenant, bytes, filename: "a.png", recordIds: ["r"] });
    const names = readdirSync(join(root, "vault"), { recursive: true }).map(String);
    const meta = names.find((name) => name.endsWith(".meta.json"))!;
    writeFileSync(join(root, "vault", meta), `{\n  "note": ${VALUE}\n}`);
    const said = await failure(vault.list(tenant));
    expect(said).toContain(".meta.json is not valid JSON at line 2 column 11");
    for (let at = 0; at + 4 <= VALUE.length; at += 1)
      expect(said).not.toContain(VALUE.slice(at, at + 4));
  });
});
