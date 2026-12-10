// The Swagger Petstore example, replayed: recorded/petstore.json was made by record.ts against the
// real swaggerapi/petstore3 server in Docker. The replay runs the same OpenAPI tool code on the
// recorded bytes and must print, line for line, what the live run printed. The live run itself is
// packages/core/src/openapi-petstore.docker.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { main } from "./petstore.ts";
import { record } from "./record.ts";
import { readRecording, replayFetch } from "./recording.ts";
import { replay } from "./replay.ts";

test("the replay prints what the live run printed", async (t) => {
  t.mock.method(console, "log", () => {});
  const { recording, run } = await replay();
  assert.deepEqual(run.lines, recording.printed);
  assert.deepEqual(run.tools.map((tool) => tool.name), ["addPet", "findPetsByStatus", "getPetById", "deletePet"]);
});

test("petstore.ts refuses a request the live run did not send", async (t) => {
  t.mock.method(console, "log", () => {});
  const recording = readRecording();
  const { fetchImpl } = replayFetch({ ...recording, exchanges: recording.exchanges.slice(0, 2) });
  await assert.rejects(main(recording.server, fetchImpl), /the live run sent nothing more/);
});

test("the live run read the published document, then called four real endpoints", () => {
  const { exchanges } = readRecording();
  assert.deepEqual(
    exchanges.map((e) => `${e.method} ${new URL(e.url).pathname}${new URL(e.url).search} ${e.status}`),
    [
      "GET /api/v3/openapi.json 200",
      "POST /api/v3/pet 200",
      "GET /api/v3/pet/4242 200",
      "GET /api/v3/pet/findByStatus?status=available 200",
      "DELETE /api/v3/pet/4242 200"
    ]
  );
  assert.equal(JSON.parse(exchanges[0]!.body).openapi, "3.0.4");
});

test("record.ts keeps a run that prints the same lines (a server on loopback answering from the recording)", async (t) => {
  t.mock.method(console, "log", () => {});
  const recording = readRecording();
  let next = 0;
  const server = http.createServer((req, res) => {
    const exchange = recording.exchanges[next++]!;
    assert.equal(`${req.method} ${req.url}`, `${exchange.method} ${new URL(exchange.url).pathname}${new URL(exchange.url).search}`);
    res.writeHead(exchange.status, { "content-type": exchange.contentType });
    res.end(exchange.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const file = path.join(mkdtempSync(path.join(tmpdir(), "petstore-record-")), "petstore.json");
    const again = await record(url, file, recording.image);
    assert.deepEqual(again.printed, recording.printed);
    assert.equal(next, recording.exchanges.length);
  } finally {
    server.close();
  }
});
