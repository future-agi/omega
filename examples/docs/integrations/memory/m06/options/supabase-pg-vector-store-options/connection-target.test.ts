// Each target shape resolves to the URL the page shows: the pooler user is postgres.<ref>, hosted
// forms get sslmode=require, every URL gets extra_float_digits=3, and the password is
// percent-encoded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSupabaseConnectionString } from "@omega/memory";
import { main } from "./connection-target.ts";

const FLOAT = "options=-c%20extra_float_digits%3D3";

test("the six forms resolve as documented", async () => {
  const urls = await main("p@ss word");
  assert.deepEqual(urls, {
    pooler: `postgresql://postgres.abcdefghijklmnopqrst:p%40ss%20word@aws-0-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require&${FLOAT}`,
    transaction: `postgresql://postgres.abcdefghijklmnopqrst:p%40ss%20word@aws-0-us-east-1.pooler.supabase.com:6543/postgres?sslmode=require&${FLOAT}`,
    direct: `postgresql://postgres:p%40ss%20word@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=require&${FLOAT}`,
    local: `postgresql://postgres:p%40ss%20word@127.0.0.1:54322/postgres?${FLOAT}`,
    selfHosted: `postgresql://omega:p%40ss%20word@db.internal:5432/memory?sslmode=verify-full&${FLOAT}`,
    pasted: `postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co/postgres?sslmode=require&${FLOAT}`
  });
});

test("a string that already chose sslmode and options is left alone; so is key/value form", () => {
  const chosen = "postgresql://postgres@db.x.supabase.co/postgres?sslmode=verify-full&options=-c%20x%3D1";
  assert.equal(resolveSupabaseConnectionString({ connectionString: chosen }), chosen);
  const keyValue = "host=db.x.supabase.co user=postgres dbname=postgres";
  assert.equal(resolveSupabaseConnectionString({ connectionString: keyValue }), keyValue);
});

test("database, user and sslmode override the defaults; a target with no password is refused", () => {
  assert.equal(
    resolveSupabaseConnectionString({ host: "10.0.0.5", password: "x", database: "memory", user: "omega", sslmode: "disable" }),
    `postgresql://omega:x@10.0.0.5:5432/memory?sslmode=disable&${FLOAT}`
  );
  assert.throws(() => resolveSupabaseConnectionString({ projectRef: "abc" }), /pass `connectionString`, or `projectRef` \+ `password`/);
  assert.throws(() => resolveSupabaseConnectionString({ host: "127.0.0.1" }), /an explicit host needs `password`/);
});
