import { describe, expect, it } from "vitest";

import { bindPayload, type PgVectorQueryClient } from "./memory-pgvector-client.js";
import { openSupabasePgVectorStore, resolveSupabaseConnectionString } from "./memory-supabase-pgvector.js";

/**
 * UNIT TESTS over the resolver's pure logic and the open() wiring, against a recording fake.
 *
 * The same honesty note as `memory-pgvector.test.ts`: a fake client proves the module asks the
 * right question, never that a Supabase server answers it. The conformance evidence — full kit,
 * falsifiers red, canary firing, against a REAL `supabase/postgres` daemon whose identity is
 * asserted first — lives in `memory-supabase-pgvector.docker.test.ts`. The resolver output itself
 * is carried through that daemon too (the suite connects with a resolved URL), so the URL forms
 * held here are daemon-proven where a daemon exists, not merely well-formed.
 */

/** Appended to every URL the resolver builds or passes through without a caller-chosen `options`:
 * supabase/postgres ships `extra_float_digits = 0` (measured, 17.6.1.160), which shaves float8
 * text output to 15 digits and breaks the byte-identity bar by ULPs in composite scores alone. */
const FLOAT_EXACT = "options=-c%20extra_float_digits%3D3";

describe("resolveSupabaseConnectionString — the three forms a real user holds", () => {
  it("builds the direct form from projectRef + password, with sslmode=require and exact-float options", () => {
    expect(resolveSupabaseConnectionString({ projectRef: "abcdefghij1234567890", password: "pw" })).toBe(
      `postgresql://postgres:pw@db.abcdefghij1234567890.supabase.co:5432/postgres?sslmode=require&${FLOAT_EXACT}`
    );
  });

  it("builds the Supavisor session-pooler form: user postgres.<ref>, port 5432, sslmode=require", () => {
    expect(
      resolveSupabaseConnectionString({
        projectRef: "abcdefghij1234567890",
        password: "pw",
        poolerHost: "aws-0-us-east-1.pooler.supabase.com"
      })
    ).toBe(`postgresql://postgres.abcdefghij1234567890:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require&${FLOAT_EXACT}`);
  });

  it("transaction mode is an explicit port choice, never a silent default", () => {
    expect(
      resolveSupabaseConnectionString({
        projectRef: "ref12345",
        password: "pw",
        poolerHost: "aws-0-eu-central-1.pooler.supabase.com",
        poolerPort: 6543
      })
    ).toContain(".pooler.supabase.com:6543/");
  });

  it("builds the supabase-local form from an explicit host — no sslmode invented for a local socket", () => {
    expect(resolveSupabaseConnectionString({ host: "127.0.0.1", port: 54322, password: "postgres" })).toBe(
      `postgresql://postgres:postgres@127.0.0.1:54322/postgres?${FLOAT_EXACT}`
    );
  });

  it("percent-encodes a hostile password so no URL metacharacter survives into the wrong position", () => {
    const url = resolveSupabaseConnectionString({ projectRef: "ref12345", password: "p@ss:w/ord?#&=" });
    expect(url).toContain(`:${encodeURIComponent("p@ss:w/ord?#&=")}@`);
    expect(new URL(url).hostname).toBe("db.ref12345.supabase.co");
  });

  it("appends sslmode=require to a dashboard URL that did not choose one", () => {
    expect(resolveSupabaseConnectionString({ connectionString: "postgresql://postgres:pw@db.ref.supabase.co:5432/postgres" })).toBe(
      `postgresql://postgres:pw@db.ref.supabase.co:5432/postgres?sslmode=require&${FLOAT_EXACT}`
    );
    // With an existing query string it appends with `&`, not a second `?`.
    expect(
      resolveSupabaseConnectionString({
        connectionString: "postgresql://postgres:pw@aws-0-x.pooler.supabase.com:5432/postgres?application_name=omega"
      })
    ).toBe(`postgresql://postgres:pw@aws-0-x.pooler.supabase.com:5432/postgres?application_name=omega&sslmode=require&${FLOAT_EXACT}`);
  });

  it("appends the exact-float options to EVERY URL form that has not chosen its own — supabase-local included", () => {
    // The GUC delta ships with the supabase/postgres DISTRIBUTION, not with a hostname: a
    // supabase-local on 127.0.0.1 renders floats at 15 digits exactly as a hosted project does.
    expect(resolveSupabaseConnectionString({ connectionString: "postgresql://postgres:pw@127.0.0.1:54322/postgres" })).toBe(
      `postgresql://postgres:pw@127.0.0.1:54322/postgres?${FLOAT_EXACT}`
    );
  });

  it("never overrides a caller's explicit sslmode or options, and never rewrites key/value strings", () => {
    // sslmode chosen by the caller survives; only the absent options is appended.
    expect(
      resolveSupabaseConnectionString({ connectionString: "postgresql://postgres:pw@db.ref.supabase.co:5432/postgres?sslmode=verify-full" })
    ).toBe(`postgresql://postgres:pw@db.ref.supabase.co:5432/postgres?sslmode=verify-full&${FLOAT_EXACT}`);
    // A caller-chosen `options` wins outright — no second options parameter is ever appended.
    for (const verbatim of [
      "postgresql://postgres:pw@127.0.0.1:54322/postgres?options=-c%20search_path%3Dpublic",
      `postgresql://postgres:pw@db.ref.supabase.co:5432/postgres?sslmode=verify-full&${FLOAT_EXACT}`,
      "host=db.ref.supabase.co port=5432 user=postgres password=pw"
    ]) {
      expect(resolveSupabaseConnectionString({ connectionString: verbatim })).toBe(verbatim);
    }
  });

  it("names what is missing instead of building a half-URL", () => {
    expect(() => resolveSupabaseConnectionString({})).toThrow(/connectionString.*projectRef.*host/s);
    expect(() => resolveSupabaseConnectionString({ projectRef: "ref12345" })).toThrow(/password/);
    expect(() => resolveSupabaseConnectionString({ host: "127.0.0.1" })).toThrow(/password/);
  });
});

/** Records every statement, so the wiring test can prove open() delegated to the pgvector driver. */
function recordingClient(): PgVectorQueryClient & { statements: string[] } {
  const statements: string[] = [];
  return {
    statements,
    async query(sql: string, payload?: unknown): Promise<unknown> {
      statements.push(bindPayload(sql, payload));
      return undefined;
    }
  };
}

describe("openSupabasePgVectorStore — WHERE is resolved here, WHAT stays the pgvector driver's", () => {
  it("with an injected client, open() runs the pgvector driver's own schema statements", async () => {
    const client = recordingClient();
    const store = await openSupabasePgVectorStore({ client, tablePrefix: "supa_test", embedder: null, lexical: null });
    // The statements are PgVectorMemoryStore's schema, verbatim — this module added no SQL of its own.
    const schema = client.statements.join("\n");
    expect(schema).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    expect(schema).toContain("CREATE TABLE IF NOT EXISTS supa_test_records");
    expect(schema).toContain("CREATE TABLE IF NOT EXISTS supa_test_vectors");
    expect(store.id).toBe("pgvector");
    await store.close();
  });

  it("refuses to open with neither a target nor a client", async () => {
    await expect(openSupabasePgVectorStore({ embedder: null, lexical: null })).rejects.toThrow(/supabase.*client/s);
  });

  it("a bad target fails at resolution, before any transport is built", async () => {
    await expect(openSupabasePgVectorStore({ supabase: { projectRef: "ref12345" }, embedder: null, lexical: null })).rejects.toThrow(
      /password/
    );
  });
});
