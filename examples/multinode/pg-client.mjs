/**
 * A SYNCHRONOUS Postgres query client for `createTenantLeasePostgresStore`.
 *
 * ## Why this file exists at all, and why it shells out
 *
 * `TenantLeaseStore` is synchronous BY CONSTRUCTION (see
 * `packages/core/src/harness-os/tenant-lease/types.ts`): a durable ownership decision must be
 * committed before the call returns, so a hard kill at any instant cannot leave an
 * authorized-but-unrecorded write. That rules out every async Node Postgres driver - `pg`,
 * `postgres`, `pg-native` - regardless of whether one is installed. A synchronous client has to
 * block, and the only way a Node process blocks on a database is a synchronous child process.
 *
 * So the bridge is `psql`, run with `execFileSync`. The SQL, the parameters, and the row parsing
 * are the store's own (`renderSql` / `parseRows` are exported from `@omega/core` for exactly this).
 *
 * ## How the node reaches Postgres, in each of the two places it runs
 *
 * | Where | How | Set |
 * | --- | --- | --- |
 * | A container / K8s pod you build | `psql` is installed in the image (`postgresql-client`) | `OMEGA_LEASE_PG=postgres://...` only |
 * | A dev host with no `psql` | borrow the `psql` binary inside a container you already run | `OMEGA_LEASE_PG=...` **and** `OMEGA_LEASE_PG_PSQL_DOCKER=<container>` |
 *
 * Only the LOCATION OF THE BINARY changes. Both shapes pass the same `--dbname`, so a connection
 * string that works in one works in the other. The docker shim is a development convenience and is
 * documented as such; it is not something to deploy.
 *
 * ## Nothing secret goes on the command line
 *
 * Any local user can read another process's argv (`ps`), and `execFileSync` copies it into the
 * error it throws. So the SQL is written to psql's stdin (with `ON_ERROR_STOP=1`, a failed
 * statement is a non-zero exit), the connection string's password is lifted out and handed to psql
 * as `PGPASSWORD`, and `--dbname` gets the password-free rest. Through the docker shim the variable
 * is forwarded by name (`docker exec -e PGPASSWORD`), so its value never reaches argv either.
 * `@omega/memory`'s Postgres event store uses the same transport.
 *
 * HONEST LIMIT of the docker shim: `psql` then runs inside that container, so the connection is
 * made from the container's network namespace, not the node process's. The SQL executed and the
 * concurrency semantics are identical - but the shim does not exercise the node host's own TCP
 * path to the database. In a container image (`psql` present, shim unset) it does.
 */
import { execFileSync } from "node:child_process";

/**
 * Statements that psql cannot wrap in a CTE and that return no rows. `BEGIN` is in the class
 * because the store's `setup()` sends ONE `BEGIN; SELECT pg_advisory_xact_lock(...); <DDL>; COMMIT;`
 * script (concurrency-safe first boot, fixed in @omega/core) - it must go through verbatim.
 */
const DDL = /^\s*(BEGIN|CREATE|DROP|ALTER)\b/iu;

/**
 * @param {object} options
 * @param {string} options.connectionString  libpq connection string / URI. Its password reaches
 *   psql as `PGPASSWORD`, never argv.
 * @param {(sql: string, params: readonly unknown[]) => string} options.renderSql  from `@omega/core`.
 * @param {(output: string) => readonly Record<string, unknown>[]} options.parseRows  from `@omega/core`.
 * @param {string} [options.psqlCommand]  binary name/path when running psql locally. Default `psql`.
 * @param {string} [options.dockerExecContainer]  dev shim: run `psql` inside this container instead.
 * @param {string} [options.dockerCommand]  docker binary for the shim. Default `docker`.
 * @param {number} [options.timeoutMs]  per-query timeout. Default 30000.
 * @returns {{ query(sql: string, params?: readonly unknown[]): readonly Record<string, unknown>[], describe(): string }}
 */
export function createPsqlQueryClient(options) {
  const connectionString = requireText(options.connectionString, "connectionString");
  const renderSql = requireFunction(options.renderSql, "renderSql");
  const parseRows = requireFunction(options.parseRows, "parseRows");
  const psqlCommand = options.psqlCommand ?? "psql";
  const dockerExecContainer = options.dockerExecContainer;
  const dockerCommand = options.dockerCommand ?? "docker";
  const timeoutMs = options.timeoutMs ?? 30_000;

  const { connection, password } = splitConnectionPassword(connectionString);
  const psqlArgs = ["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align", "--dbname", connection];
  const viaDocker = !(dockerExecContainer === undefined || dockerExecContainer === "");
  const command = viaDocker ? dockerCommand : psqlCommand;
  // `-e PGPASSWORD` with no `=value`: docker reads the value from its own environment (set below).
  const args = viaDocker
    ? ["exec", "-i", ...(password === undefined ? [] : ["-e", "PGPASSWORD"]), dockerExecContainer, "psql", ...psqlArgs]
    : psqlArgs;
  // A connection-string password outranks an ambient PGPASSWORD in libpq; setting the variable for
  // the child keeps that precedence. With no password in the string the environment is untouched.
  const env = password === undefined ? undefined : { ...process.env, PGPASSWORD: password };

  return {
    describe() {
      return dockerExecContainer === undefined || dockerExecContainer === ""
        ? `psql(${psqlCommand})`
        : `psql-via-docker-exec(${dockerExecContainer})`;
    },

    query(sql, params = []) {
      const rendered = renderSql(sql, params);
      const isDdl = DDL.test(sql);
      // Non-DDL is wrapped so that INSERT/UPDATE ... RETURNING and plain SELECT come back through
      // ONE code path, as typed JSON rather than positional text.
      const statement = isDdl
        ? rendered
        : `WITH q AS (${rendered.trim().replace(/;\s*$/u, "")}) ` +
          `SELECT coalesce(json_agg(row_to_json(q)), '[]'::json)::text FROM q`;
      let output;
      try {
        output = execFileSync(command, args, {
          input: /;\s*$/u.test(statement) ? statement : `${statement};\n`,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          maxBuffer: 50 * 1024 * 1024,
          timeout: timeoutMs,
          ...(env === undefined ? {} : { env })
        });
      } catch (error) {
        const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
        throw new Error(
          `postgres query failed via ${this.describe()}: ${error instanceof Error ? error.message : String(error)}` +
            (stderr.length > 0 ? `\n${stderr}` : "")
        );
      }
      return isDdl ? [] : parseRows(output);
    }
  };
}

/**
 * Split a libpq connection string into what may appear on a command line and the password.
 *
 * Both libpq forms: a `postgres://` / `postgresql://` URI (`user:password@...` or a `password=`
 * query parameter, percent-decoded) and `key=value` pairs (bare or single-quoted, backslash
 * escapes). A later `password` overrides an earlier one, as in libpq. A string with no password, or
 * one this cannot parse, comes back unchanged, so psql reports its own error.
 *
 * @param {string} connectionString
 * @returns {{ connection: string, password?: string }}
 */
function splitConnectionPassword(connectionString) {
  const unchanged = { connection: connectionString };
  const uri = /^(postgres(?:ql)?:\/\/)(?:([^@/]*)@)?([^?]*)(?:\?(.*))?$/su.exec(connectionString);
  if (uri !== null) {
    try {
      const [, prefix, userspec, location, query] = uri;
      let user = userspec;
      let password;
      const colon = user === undefined ? -1 : user.indexOf(":");
      if (colon >= 0) {
        password = decodeURIComponent(user.slice(colon + 1));
        user = user.slice(0, colon);
      }
      const kept = [];
      for (const param of query === undefined ? [] : query.split("&")) {
        const eq = param.indexOf("=");
        if (eq >= 0 && decodeURIComponent(param.slice(0, eq)) === "password") {
          password = decodeURIComponent(param.slice(eq + 1));
        } else {
          kept.push(param);
        }
      }
      if (password === undefined) return unchanged;
      const userPart = user !== undefined && user.length > 0 ? `${user}@` : "";
      return { connection: `${prefix}${userPart}${location}${kept.length > 0 ? `?${kept.join("&")}` : ""}`, password };
    } catch {
      return unchanged; // malformed percent-encoding: libpq rejects it too
    }
  }
  const pairs = parseConninfoPairs(connectionString);
  const secret = pairs?.filter((pair) => pair.key === "password").pop();
  if (pairs === undefined || secret === undefined) return unchanged;
  return {
    connection: pairs.filter((pair) => pair.key !== "password").map((pair) => pair.text).join(" "),
    password: secret.value
  };
}

/** libpq `key = value` pairs with each pair's original text; undefined when the syntax is not libpq's. */
function parseConninfoPairs(conninfo) {
  const pairs = [];
  const space = (index) => index < conninfo.length && /\s/u.test(conninfo[index]);
  let i = 0;
  for (;;) {
    while (space(i)) i += 1;
    if (i >= conninfo.length) return pairs;
    const start = i;
    while (i < conninfo.length && conninfo[i] !== "=" && !space(i)) i += 1;
    const key = conninfo.slice(start, i);
    while (space(i)) i += 1;
    if (key.length === 0 || conninfo[i] !== "=") return undefined;
    i += 1;
    while (space(i)) i += 1;
    let value = "";
    const quoted = conninfo[i] === "'";
    if (quoted) i += 1;
    while (i < conninfo.length && (quoted ? conninfo[i] !== "'" : !space(i))) {
      if (conninfo[i] === "\\" && i + 1 < conninfo.length) i += 1;
      value += conninfo[i];
      i += 1;
    }
    if (quoted) {
      if (i >= conninfo.length) return undefined;
      i += 1;
    }
    pairs.push({ key, value, text: conninfo.slice(start, i) });
  }
}

function requireText(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`createPsqlQueryClient: ${field} must be a non-empty string.`);
  }
  return value.trim();
}

function requireFunction(value, field) {
  if (typeof value !== "function") {
    throw new Error(`createPsqlQueryClient: ${field} must be a function (import it from @omega/core).`);
  }
  return value;
}
