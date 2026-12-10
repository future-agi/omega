// The MongoDB page's minimal example against a REAL MongoDB server in Docker: it must print exactly
// the lines the page shows. It runs only when OMEGA_TEST_MONGO_PORT names a server, and it writes to
// a database of its own that it drops afterwards; the first test always runs and checks that the
// page shows an output block at all.
//
//   docker run -d --name omega-mongo -m 1g -p 27017:27017 mongo:8
//   OMEGA_TEST_MONGO_PORT=27017 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/memory/m06/mongodb.docker.test.ts
//
// For a server with authentication, also set OMEGA_TEST_MONGO_USERNAME and OMEGA_TEST_MONGO_PASSWORD.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMongoWireClient, type MongoClientOptions } from "@omega/memory";
import { pageOutputAfter, printedBy, runPrefix, tcpOpen } from "../live-output.ts";
import { main } from "./mongodb.ts";

const PAGE = "docs/public-docs/integrations/memory/mongodb.md";
const EXAMPLE = "examples/docs/integrations/memory/m06/mongodb.ts";
const PORT = process.env.OMEGA_TEST_MONGO_PORT;
const mongo: MongoClientOptions = {
  host: process.env.OMEGA_TEST_MONGO_HOST ?? "127.0.0.1",
  port: Number(PORT ?? 27017),
  ...(process.env.OMEGA_TEST_MONGO_USERNAME ? { username: process.env.OMEGA_TEST_MONGO_USERNAME } : {}),
  ...(process.env.OMEGA_TEST_MONGO_PASSWORD ? { password: process.env.OMEGA_TEST_MONGO_PASSWORD } : {})
};
const live = PORT !== undefined && (await tcpOpen(mongo.host!, mongo.port!));

test("the page shows what the example prints", () => {
  assert.ok(pageOutputAfter(PAGE, EXAMPLE).length > 0);
});

test("the example prints the page's output against a real MongoDB", { skip: !live && "set OMEGA_TEST_MONGO_PORT to a running MongoDB" }, async () => {
  const database = runPrefix("mongo");
  const admin = createMongoWireClient(mongo);
  try {
    const hello = await admin.command("admin", { buildInfo: 1 });
    const { printed } = await printedBy(() => main({ mongo, database }));
    assert.deepEqual(printed, pageOutputAfter(PAGE, EXAMPLE));
    console.log(`mongodb ${String(hello.version)}: ${printed.join(" | ")}`);
  } finally {
    await admin.command(database, { dropDatabase: 1 });
    await admin.close?.();
  }
});
