import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loopbackOnlyNodeOptions } from "./loopback-only.test-helper.js";

/** 192.0.2.1 and 2001:db8::1 are addresses for documents: they belong to nobody. */
const OUTSIDE = [
  "https://192.0.2.1/v1",
  "http://192.0.2.1:8080/",
  "http://[2001:db8::1]/",
  "https://models.example.invalid/v1",
];
const PROGRAM = `
import { execFileSync } from "node:child_process";
import http from "node:http";
const said = async (url) => fetch(url).then((r) => r.text(), (e) => e.cause?.code ?? String(e));
const older = (url) => new Promise((done) => http.get(url, (r) => { r.resume(); done("answered"); }).on("error", (e) => done(e.code)));
const [here, ...outside] = JSON.parse(process.env.URLS);
const child = process.env.INNER ? "" : execFileSync(process.execPath, ["--input-type=module", "-e", process.env.PROGRAM], { env: { ...process.env, INNER: "1" }, encoding: "utf8" });
console.log(JSON.stringify({ here: await said(here), outside: await Promise.all(outside.map(said)), older: [await older(here), await older(outside[1])], child: child && JSON.parse(child) }));
`;

const root = mkdtempSync(path.join(tmpdir(), "omega-loopback-only-"));
const server = createServer((_request, response) => response.end("from this machine"));
beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

it("a process of a terminal test reaches this machine and nothing else, and so do the processes it starts", async () => {
  const here = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", PROGRAM],
    {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_OPTIONS: loopbackOnlyNodeOptions(root),
        URLS: JSON.stringify([here, ...OUTSIDE]),
        PROGRAM,
      },
      timeout: 20_000,
    },
  );
  const each = {
    here: "from this machine",
    outside: OUTSIDE.map(() => "ECONNREFUSED"),
    older: ["answered", "ECONNREFUSED"],
  };
  expect(JSON.parse(stdout)).toEqual({ ...each, child: { ...each, child: "" } });
}, 30_000);
