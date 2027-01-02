import {
  AccountAuthError,
  attachWithRefresh,
  ensureFreshAccountSession,
  fetchAttachment,
  isAccountTokenFamilyRevokedError,
  normalizeServerUrl,
  requestEmailCode,
  signInWithPassword,
  TOKEN_FAMILY_REVOKED_MESSAGE,
  verifyEmailCode,
  type Attachment,
  type FetchLike,
  type SignInResult
} from "./account/attach-client.js";
import { OmegaAccountStore, type AccountSession } from "./account/session-store.js";
import { fetchUsage, runAttached, watchRun, type AttachedRun, type UsageReport } from "./account/run-client.js";
import { BILL_SETTLES_SENTENCE, INTERNAL_RATE_LABEL } from "./spend-labels.js";
import { resolveChatInitiator } from "./chat/run-initiator.js";
import {
  filterModelsByTierBadge,
  formatBundleStatusLines,
  formatModelTierBadge,
  parseModelTierFilter,
  resolveModelTierBadge,
  resolveModelTierBadgeLabel
} from "./bundle-status.js";
import type { OmegaModelTierBadge } from "@omega/managed-client";

/**
 * `omega account` — sign the PERSON in to an Omega deployment and show what they are attached to.
 *
 * Distinct from `omega login`, which authenticates a model vendor. This authenticates you, and the
 * session it stores is what attaches your terminal to your account, your org's memory layer, the model
 * roster your org may select from, and the ledger your usage bills to.
 *
 * Subcommands:
 *   login   — email one-time code (default) or `--password`; stores the session and prints the attachment
 *   status  — re-attach against the server and print what is true right now (never reads a cached scope)
 *   models  — the org's effective model roster with published rates
 *   run     — run a turn ON THE SERVER under this attachment, then print what it cost
 *   watch   — pick a running turn back up by conversation id
 *   usage   — this period's spend on the ledger this attachment bills to, by model; `org` shows the org, `org members` manages its membership, `org sso` shows its single sign-on
 *   logout  — forget the session ON THIS MACHINE
 *   whoami  — one line: who you are and which org layer you are on
 *   (none)  — print the help; `omega account status` is the explicit status probe
 *
 * WHY `run` EXISTS, AND WHY IT IS NOT `omega chat`. `omega chat` executes the loop in this process,
 * which is right for local work and structurally wrong for attached work: a local turn writes memory to
 * a file beside the workspace, reports its spend to nobody, and sits outside the server-side scope
 * boundary that org isolation is enforced at. Measured, not assumed — a real answered turn on a live
 * deployment left the ledger unchanged at two events and the server's memory tree unchanged at four
 * nodes, none from that turn. `omega account run` submits the turn to the daemon instead, so the same
 * run lands in the org's memory layer, on the org's ledger, at the org's model rates, under the same
 * server-side authorization as every other surface.
 *
 * WHAT THIS COMMAND WILL NOT DO. It will not print a session token. It will not display a scope it computed
 * locally — every subcommand re-asks the server, so a stale file shows as a failed attach rather than a
 * confident wrong answer. It will not compute a price: every number it prints was produced by the
 * server that charged it. And it renders the server's `notices` verbatim, because those are the places
 * this deployment cannot yet do what the pricing model describes.
 */

/** Injected IO so the whole command is drivable in a test with no TTY, no network, and no home dir. */
export interface AccountCommandIo {
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly env?: NodeJS.ProcessEnv;
  /** `masked` hides the typed answer — set for the CREDENTIAL prompts (code, password), not the email. */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean }) => Promise<string>;
  readonly fetch?: FetchLike;
  readonly store?: OmegaAccountStore;
  readonly now?: () => Date;
}

const DEFAULT_SERVER_URL = "http://127.0.0.1:8796";

export async function accountCommand(argv: readonly string[], io: AccountCommandIo = {}): Promise<number> {
  const subcommand = argv[0] ?? "help";
  switch (subcommand) {
    case "login":
      return await runLogin(argv.slice(1), io);
    case "status":
      return await runStatus(io, { verbose: true });
    case "whoami":
      return await runStatus(io, { verbose: false });
    case "models":
      return await runModels(argv.slice(1), io);
    case "refresh":
      return await runRefresh(io);
    case "run":
      return await runAttachedTurn(argv.slice(1), io);
    case "watch":
      return await runWatch(argv.slice(1), io);
    case "usage": return await runUsage(io);
    case "org": return await runOrg(argv.slice(1), io);
    case "logout":
      return await runLogout(io);
    case "--help":
    case "-h":
    case "help":
      write(io, helpText());
      return 0;
    default:
      writeErr(io, `Unknown subcommand: ${subcommand}\n\n${helpText()}`);
      return 2;
  }
}

async function runLogin(args: readonly string[], io: AccountCommandIo): Promise<number> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const fetchImpl = io.fetch ?? (globalThis.fetch as FetchLike);
  const serverUrl = normalizeServerUrl(
    valueAfter(args, "--server") ?? valueAfter(args, "--url") ?? io.env?.OMEGA_SERVER_URL ?? DEFAULT_SERVER_URL
  );
  const prompt = io.prompt;

  try { if (store.environmentActive && !hasExplicitLoginCredentials(args)) return await loginEnvironmentSession(args, store, io);
    const email = valueAfter(args, "--email") ?? (prompt !== undefined ? (await prompt("Email: ")).trim() : undefined);
    if (email === undefined || email.length === 0) {
      writeErr(io, "An email is required: `omega account login --email you@example.com`.\n");
      return 2;
    }

    const deviceId = await store.getOrCreateDeviceId();
    const signedIn = args.includes("--password")
      ? await passwordFlow(serverUrl, email, args, prompt, fetchImpl, io, deviceId)
      : await codeFlow(serverUrl, email, args, prompt, fetchImpl, io, deviceId);
    if (signedIn === undefined) {
      return 2;
    }

    // Attach BEFORE storing. A credential we cannot attach with is not a login, and writing it would
    // leave the user "signed in" to a session that does nothing.
    const attachment = await fetchAttachment(serverUrl, signedIn.token, fetchImpl);
    const session: AccountSession = {
      version: 1,
      serverUrl,
      token: signedIn.token,
      ...(signedIn.expiresAt !== undefined ? { expiresAt: signedIn.expiresAt } : {}),
      ...(signedIn.gatewayJwt !== undefined ? { gatewayJwt: signedIn.gatewayJwt } : {}),
      ...(signedIn.gatewayJwtExpiresAt !== undefined ? { gatewayJwtExpiresAt: signedIn.gatewayJwtExpiresAt } : {}),
      ...(signedIn.refreshToken !== undefined ? { refreshToken: signedIn.refreshToken } : {}),
      ...(signedIn.refreshExpiresAt !== undefined ? { refreshExpiresAt: signedIn.refreshExpiresAt } : {}),
      deviceId: signedIn.deviceId ?? deviceId,
      ...(signedIn.tokenFamilyId !== undefined ? { tokenFamilyId: signedIn.tokenFamilyId } : {}),
      accountId: attachment.account.id,
      email: attachment.account.email,
      loggedInAt: (io.now?.() ?? new Date()).toISOString(),
      ...(attachment.org !== undefined ? { orgIdHint: attachment.org.id, orgNameHint: attachment.org.name } : {})
    };
    await store.save(session); if (store.environmentActive) write(io, "Stored the authenticated session. The environment session takes precedence for other commands while set; unset OMEGA_ACCOUNT_TOKEN to use the stored session.\n\n");

    write(io, `Signed in as ${attachment.account.email}.\n\n`);
    write(io, renderAttachment(attachment, io.now?.()));
    return 0;
  } catch (error) { if (error instanceof Error && error.name === "PromptInterruptedError") throw error; // Ctrl-C is no failed sign-in
    return reportFailure(io, error, {
      url: serverUrl,
      hint: "Pass --server URL (or set OMEGA_SERVER_URL) to sign in to a different server."
    });
  }
}

async function codeFlow(
  serverUrl: string,
  email: string,
  args: readonly string[],
  prompt: ((question: string, opts?: { readonly masked?: boolean }) => Promise<string>) | undefined,
  fetchImpl: FetchLike,
  io: AccountCommandIo,
  deviceId: string
): Promise<SignInResult | undefined> {
  let code = valueAfter(args, "--code");
  if (code === undefined) {
    await requestEmailCode(serverUrl, email, fetchImpl);
    // Deliberately hedged: on a restricted deployment `/auth/start` is existence-neutral, so a success
    // here does not prove this address has an account. Promising "we sent you a code" would be a claim
    // the server did not make.
    write(io, `If ${email} can sign in to ${serverUrl}, a one-time code is on its way.\n`);
    if (prompt === undefined) {
      writeErr(io, "Re-run with the code: `omega account login --email <you> --code <code>`.\n");
      return undefined;
    }
    code = (await prompt("Code: ", { masked: true })).trim();
  }
  if (code.length === 0) {
    writeErr(io, "No code entered; nothing changed.\n");
    return undefined;
  }
  return await verifyEmailCode(serverUrl, email, code, fetchImpl, { deviceId });
}

async function passwordFlow(
  serverUrl: string,
  email: string,
  args: readonly string[],
  prompt: ((question: string, opts?: { readonly masked?: boolean }) => Promise<string>) | undefined,
  fetchImpl: FetchLike,
  io: AccountCommandIo,
  deviceId: string
): Promise<SignInResult | undefined> {
  const password = valueAfter(args, "--password-value") ?? (prompt !== undefined ? await prompt("Password: ", { masked: true }) : undefined);
  if (password === undefined || password.length === 0) {
    writeErr(io, "A password is required for `--password` sign-in.\n");
    return undefined;
  }
  return await signInWithPassword(serverUrl, email, password, fetchImpl, { deviceId });
}

async function runStatus(io: AccountCommandIo, options: { verbose: boolean }): Promise<number> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  try {
    // Always re-attach (rotating a single-use refresh token transparently when expiring/401).
    const { session: active, attachment } = await attachWithRefresh(
      store,
      session,
      io.fetch ?? (globalThis.fetch as FetchLike),
      { ...(io.now !== undefined ? { now: io.now } : {}) }
    );
    if (!options.verbose) {
      const where = attachment.org !== undefined ? `${attachment.org.name} (${attachment.org.role})` : "no org";
      write(io, `${attachment.account.email} · ${where} · ${active.serverUrl}\n`);
      return 0;
    }
    write(io, active.source === "environment" ? `Using the environment session for ${active.serverUrl}; no session file was written.\n\n` : `Signed in to ${active.serverUrl} since ${active.loggedInAt}.\n\n`);
    write(io, renderAttachment(attachment, io.now?.()));
    return 0;
  } catch (error) {
    return reportFailure(io, error, { url: session.serverUrl });
  }
}

async function runRefresh(io: AccountCommandIo): Promise<number> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  if (session.source === "environment") {
    writeErr(io, "Environment sessions (OMEGA_ACCOUNT_TOKEN) cannot be rotated locally.\n");
    return 2;
  }
  if (session.refreshToken === undefined) {
    writeErr(io, "This stored session has no rotating refresh token. Run `omega account login` to establish one.\n");
    return 2;
  }
  try {
    const rotated = await ensureFreshAccountSession(
      store,
      session,
      io.fetch ?? (globalThis.fetch as FetchLike),
      { ...(io.now !== undefined ? { now: io.now } : {}), forceRefresh: true }
    );
    write(
      io,
      `Session rotated for ${rotated.email}${rotated.deviceId !== undefined ? ` (device ${rotated.deviceId})` : ""}` +
        `${rotated.expiresAt !== undefined ? `; expires ${rotated.expiresAt}` : ""}.\n`
    );
    return 0;
  } catch (error) {
    return reportFailure(io, error, { url: session.serverUrl });
  }
}

async function runModels(args: readonly string[], io: AccountCommandIo): Promise<number> {
  const tierRaw = valueAfter(args, "--tier");
  if (args.includes("--tier") && tierRaw === undefined) {
    writeErr(io, "A value is required after `--tier` (for example, `--tier standard`).\n");
    return 2;
  }
  const tierFilter = tierRaw !== undefined ? parseModelTierFilter(tierRaw) : undefined;
  if (tierRaw !== undefined && tierFilter === undefined) {
    writeErr(io, `Invalid tier \`${tierRaw}\`. Pass a tier identifier (letters, digits, underscores, or hyphens).\n`);
    return 2;
  }

  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  try {
    const { attachment } = await attachWithRefresh(
      store,
      session,
      io.fetch ?? (globalThis.fetch as FetchLike),
      { ...(io.now !== undefined ? { now: io.now } : {}) }
    );
    write(io, renderModels(attachment, tierFilter));
    return 0;
  } catch (error) {
    return reportFailure(io, error, { url: session.serverUrl });
  }
}

/**
 * `omega account run "<prompt>"` — a turn the SERVER executes under this attachment.
 *
 * The attachment is re-read first, every time. Not for display: the roster it returns is what a
 * `--agent` selection is checked against, and the billing account it names is where the run's money
 * will land. Reading it live is the difference between an attachment and a cached claim about one.
 */
async function runAttachedTurn(args: readonly string[], io: AccountCommandIo): Promise<number> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  const prompt = positional(args);
  if (prompt === undefined) {
    writeErr(io, "A prompt is required: `omega account run \"what is 17 * 23?\"`.\n");
    return 2;
  }
  const fetchImpl = io.fetch ?? (globalThis.fetch as FetchLike);
  try {
    const { session: active, attachment } = await attachWithRefresh(store, session, fetchImpl, {
      ...(io.now !== undefined ? { now: io.now } : {})
    });
    const agentId = valueAfter(args, "--agent");
    const initiator = resolveChatInitiator(args, io.env ?? process.env);

    write(io, `Running on ${active.serverUrl} as ${attachment.account.email}`);
    write(io, attachment.org !== undefined ? ` (${attachment.org.name}).\n` : ".\n");
    // Say where this run's memory and money will go BEFORE it runs. A user who learns after the fact
    // that their work went to the wrong org has already paid for the lesson.
    write(io, `Memory    ${memoryTargetLine(attachment)}\n`);
    write(io, `Billing   ${attachment.billingAccountId}\n\n`);

    const run = await runAttached(
      active.serverUrl,
      active.token,
      { prompt, ...(agentId !== undefined ? { agentId } : {}), ...(initiator !== undefined ? { initiator } : {}) },
      fetchImpl,
      { onPhase: (phase) => write(io, `  … ${phase}\n`) }
    );
    write(io, renderRun(run, attachment.billingAccountId));
    return run.status === "failed" || run.status === "error" ? 1 : 0;
  } catch (error) {
    if (isAccountTokenFamilyRevokedError(error) && session.source !== "environment") {
      await store.clear();
    }
    return reportFailure(io, error, { url: session.serverUrl });
  }
}

/** `omega account watch <conversationId>` — re-attach to a run already in flight on the server. */
async function runWatch(args: readonly string[], io: AccountCommandIo): Promise<number> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  const conversationId = positional(args);
  if (conversationId === undefined) {
    writeErr(io, "A conversation id is required: `omega account watch conv_...`.\n");
    return 2;
  }
  const fetchImpl = io.fetch ?? (globalThis.fetch as FetchLike);
  try {
    const active = await ensureFreshAccountSession(store, session, fetchImpl, {
      ...(io.now !== undefined ? { now: io.now } : {})
    });
    const run = await watchRun(active.serverUrl, active.token, conversationId, fetchImpl, {
      onPhase: (phase) => write(io, `  … ${phase}\n`)
    });
    write(io, renderRun(run));
    return 0;
  } catch (error) {
    if (isAccountTokenFamilyRevokedError(error) && session.source !== "environment") {
      await store.clear();
    }
    return reportFailure(io, error, { url: session.serverUrl });
  }
}

/** `omega account usage` — this period on the ledger this attachment bills to, as the SERVER rolls it up. */
async function runUsage(io: AccountCommandIo): Promise<number> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  const fetchImpl = io.fetch ?? (globalThis.fetch as FetchLike);
  try {
    const { session: active, attachment } = await attachWithRefresh(store, session, fetchImpl, {
      ...(io.now !== undefined ? { now: io.now } : {})
    });
    const usage = await fetchUsage(active.serverUrl, active.token, attachment.billingAccountId, fetchImpl);
    write(io, renderUsage(usage));
    return 0;
  } catch (error) {
    if (isAccountTokenFamilyRevokedError(error) && session.source !== "environment") {
      await store.clear();
    }
    return reportFailure(io, error, { url: session.serverUrl });
  }
}

type OrganizationMemberRole = "owner" | "admin" | "member";

/** `omega account org members` — administer the attached org through its server-owned routes. */
async function runOrg(args: readonly string[], io: AccountCommandIo): Promise<number> {
  const [resource, operation = "list", ...operationArgs] = args;
  if (resource === undefined || resource === "sso") return await runOrgView(args, io); if (resource !== "members") {
    writeErr(io, `Usage: ${ORG_USAGE}.\n`);
    return 2;
  }

  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }

  let parsed: { readonly operation: "list" | "invite" | "role" | "remove"; readonly email?: string; readonly accountId?: string; readonly role?: OrganizationMemberRole; readonly yes?: boolean };
  try {
    parsed = parseOrganizationMembersOperation(operation, operationArgs);
  } catch (error) {
    writeErr(io, `${(error as Error).message}\n`);
    return 2;
  }

  const fetchImpl = io.fetch ?? (globalThis.fetch as FetchLike);
  let managed: typeof import("@omega/managed-client") | undefined;
  try {
    // The attachment is the server's current org decision. The CLI never trusts the stored org hint or
    // lets the caller nominate an arbitrary org id, and authorization remains entirely server-owned.
    const { session: active, attachment } = await attachWithRefresh(store, session, fetchImpl, {
      ...(io.now !== undefined ? { now: io.now } : {})
    });
    if (attachment.org === undefined) {
      writeErr(io, "This account is not attached to an organization.\n");
      return 1;
    }

    // Keep the existing governance routes in one typed client. The bearer is only handed to the client;
    // no operation below prints the session bearer; the invite token is deliberately revealed once.
    managed = await import("@omega/managed-client");
    const client = new managed.OmegaClient({
      baseUrl: active.serverUrl,
      bearer: active.token.reveal(),
      fetch: fetchImpl as typeof fetch
    });
    let result: unknown;
    switch (parsed.operation) {
      case "list":
        result = await client.organizations.listMembers(attachment.org.id);
        break;
      case "invite":
        result = await client.organizations.createInvite(attachment.org.id, {
          email: parsed.email!,
          role: parsed.role!,
          manualDelivery: true
        });
        if (!isIssuedInvite(result)) {
          throw new Error("The server created an invitation without returning its one-time token; nothing was printed.");
        }
        write(io, "Invitation created. Share this one-time invite token privately; it is shown once:\n");
        write(io, `Invite token: ${result.token}\n`);
        break;
      case "role":
        if (!parsed.yes) {
          writeErr(
            io,
            `Refused: changing role of ${parsed.accountId!} to ${parsed.role!} in ${attachment.org.name} (${attachment.org.id}) revokes role-incompatible organization keys and requires --yes; nothing was sent.\n`
          );
          return 2;
        }
        result = await client.organizations.updateMemberRole(attachment.org.id, parsed.accountId!, { role: parsed.role! });
        break;
      case "remove":
        if (!parsed.yes) {
          writeErr(
            io,
            `Refused: removing ${parsed.accountId!} from ${attachment.org.name} (${attachment.org.id}) revokes their organization keys and requires --yes; nothing was sent.\n`
          );
          return 2;
        }
        result = await client.organizations.removeMember(attachment.org.id, parsed.accountId!);
        break;
    }
    write(io, renderGovernanceResult(result));
    return 0;
  } catch (error) {
    if (isAccountTokenFamilyRevokedError(error) || managed?.isTokenFamilyRevokedError(error) === true) {
      if (session.source !== "environment") {
        await store.clear();
      }
      return reportFailure(
        io,
        new AccountAuthError(401, TOKEN_FAMILY_REVOKED_MESSAGE, {
          code: "token_family_revoked",
          tokenFamilyRevoked: true
        }),
        { url: session.serverUrl }
      );
    }
    if (error instanceof AccountAuthError || (error instanceof TypeError && (error as { readonly cause?: unknown }).cause !== undefined)) {
      return reportFailure(io, error, { url: session.serverUrl });
    }
    const message = governanceErrorMessage(error);
    writeErr(io, `${maskCaughtErrorText(error, message)}\n`);
    return managed !== undefined && managed.isOmegaApiError(error) && error.status === 401 ? 1 : 2;
  }
}

function isIssuedInvite(value: unknown): value is { readonly token: string } {
  return value !== null && typeof value === "object" && Object.hasOwn(value, "token") &&
    typeof (value as { readonly token?: unknown }).token === "string" &&
    (value as { readonly token: string }).token.length > 0;
}

function governanceErrorMessage(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const body = (error as { readonly body?: unknown }).body;
    if (body !== null && typeof body === "object") {
      const message = (body as { readonly message?: unknown }).message;
      if (typeof message === "string") return message;
      const nested = (body as { readonly error?: unknown }).error;
      if (nested !== null && typeof nested === "object" && typeof (nested as { readonly message?: unknown }).message === "string") {
        return (nested as { readonly message: string }).message;
      }
    }
    if (error instanceof Error) return error.message;
  }
  return String(error);
}

function parseOrganizationMembersOperation(
  operation: string,
  args: readonly string[]
): { readonly operation: "list" | "invite" | "role" | "remove"; readonly email?: string; readonly accountId?: string; readonly role?: OrganizationMemberRole; readonly yes?: boolean } {
  let roleFlag: string | undefined;
  let yes = false;
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (value === "--yes") {
      yes = true;
      continue;
    }
    if (value === "--role") {
      if (roleFlag !== undefined) throw new Error("`--role` may only be specified once.");
      index += 1;
      if (args[index] === undefined || args[index]!.startsWith("--")) throw new Error("A value is required after `--role`.");
      roleFlag = args[index]!;
      continue;
    }
    if (value.startsWith("--")) throw new Error(`Unknown option: ${value}.`);
    positionals.push(value);
  }

  const role = roleFlag === undefined ? undefined : parseOrganizationMemberRole(roleFlag);
  switch (operation) {
    case "list":
      if (positionals.length !== 0 || role !== undefined || yes) throw new Error("Usage: `omega account org members list`.");
      return { operation };
    case "invite": {
      const email = positionals[0]?.trim() ?? "";
      if (positionals.length !== 1 || email.length === 0 || yes) throw new Error("Usage: `omega account org members invite EMAIL [--role owner|admin|member]`.");
      return { operation, email, role: role ?? "member" };
    }
    case "role": {
      const accountId = positionals[0]?.trim() ?? "";
      if (positionals.length !== 2 || accountId.length === 0 || role !== undefined) throw new Error("Usage: `omega account org members role ACCOUNT_ID ROLE --yes`.");
      if (accountId === "." || accountId === "..") throw new Error("Invalid account id: `.` and `..` are not allowed.");
      return { operation, accountId, role: parseOrganizationMemberRole(positionals[1]!), yes };
    }
    case "remove": {
      const accountId = positionals[0]?.trim() ?? "";
      if (positionals.length !== 1 || accountId.length === 0 || role !== undefined) throw new Error("Usage: `omega account org members remove ACCOUNT_ID --yes`.");
      if (accountId === "." || accountId === "..") throw new Error("Invalid account id: `.` and `..` are not allowed.");
      return { operation, accountId, yes };
    }
    default:
      throw new Error(`Unknown members operation: ${operation}. Use list, invite, role, or remove.`);
  }
}

function parseOrganizationMemberRole(value: string): OrganizationMemberRole {
  if (value === "owner" || value === "admin" || value === "member") return value;
  throw new Error(`Invalid role: ${value}. Use owner, admin, or member.`);
}

function renderGovernanceResult(value: unknown): string {
  const safe = redactGovernanceSecrets(value);
  return `${JSON.stringify(safe, null, 2) ?? "null"}\n`;
}

function redactGovernanceSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactGovernanceSecrets(entry));
  if (value === null || typeof value !== "object") return value;
  const safe: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (/token|secret|password|credential/i.test(key)) continue;
    safe[key] = redactGovernanceSecrets(entry);
  }
  return safe;
}

async function runLogout(io: AccountCommandIo): Promise<number> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const removed = await store.clear();
  // Precise about what happened: this is a LOCAL sign-out. Claiming server-side revocation we did not
  // perform would leave a user believing a stolen laptop is safe.
  write(
    io,
    store.environmentActive ? "The environment session is still active; unset OMEGA_ACCOUNT_TOKEN to sign out. Any stored session was cleared; server-side sessions were not revoked.\n" : removed
      ? "Signed out on this machine. The session is not revoked server-side; an org owner does that from the console.\n"
      : "No stored session; nothing to sign out.\n"
  );
  return 0;
}

/** The human rendering of an attachment. Every line is the server's answer, including its gaps. */
function renderAttachment(attachment: Attachment, now?: Date): string {
  const lines: string[] = [];
  lines.push(`Account   ${attachment.account.email}  (${attachment.account.id})`);
  if (attachment.org !== undefined) {
    const kind = attachment.org.personal ? "personal" : "team";
    lines.push(`Org       ${attachment.org.name}  (${attachment.org.role}, ${kind}, ${attachment.org.seats} seat(s))`);
  } else {
    lines.push("Org       none — you are not a member of an organization");
  }
  lines.push(
    attachment.memory.readable
      ? `Memory    ${attachment.memory.id}  (shared with your org)`
      : `Memory    ${attachment.memory.id}  (org layer unavailable: ${attachment.memory.reason ?? "not granted"})`
  );
  if (attachment.memory.runScope !== undefined) {
    // TWO addresses, because there are two facts. The line above is the layer you are AUTHORIZED under;
    // this is the exact scope a run started from this terminal WRITES to, which is the string a
    // `?scope=` filter has to name. Printing only the first is how a customer filters on their own
    // memory address and is told they have none.
    lines.push(`  runs write to  ${attachment.memory.runScope.id}`);
  }
  lines.push(`Billing   ${attachment.billingAccountId}`);
  if (attachment.plan !== undefined) {
    const provisional = attachment.plan.provisional ? " [provisional]" : "";
    // Caps are printed only when the catalog states them. "0 messages/day" and "this catalog does not
    // state a cap" are different claims, and the second must not be rendered as the first.
    const caps = attachment.plan.chatMessagesPerDay !== undefined && attachment.plan.monthlyConsoleAllowanceUsdCents !== undefined
      ? ` — ${attachment.plan.chatMessagesPerDay} messages/day, ` +
        `$${(attachment.plan.monthlyConsoleAllowanceUsdCents / 100).toFixed(2)} included usage/month`
      : " — this deployment's catalog states no caps";
    lines.push(`Plan      ${attachment.plan.displayName}${provisional}${caps}`);
  }
  if (attachment.bundleStatus !== undefined) {
    lines.push(...formatBundleStatusLines(attachment.bundleStatus, ...(now !== undefined ? [{ now }] : [])));
  }
  lines.push(`Models    ${attachment.models.filter((model) => model.access !== "denied").length} available (\`omega account models\`)`);
  const notices = renderNotices(attachment.notices);
  return `${lines.join("\n")}\n${notices}`;
}

function renderModels(attachment: Attachment, tierFilter?: OmegaModelTierBadge): string {
  const resolveBadge = (model: Attachment["models"][number]): OmegaModelTierBadge | undefined =>
    resolveModelTierBadge(model.modelId, model.tierBadge, attachment.bundleStatus);
  const models = filterModelsByTierBadge(attachment.models, tierFilter, resolveBadge);
  const filterHeader = tierFilter !== undefined
    ? ` [tier: ${formatModelTierBadge(tierFilter, {
        badgeLabel: resolveModelTierBadgeLabel("", undefined, tierFilter, attachment.bundleStatus),
        zdrVerified: attachment.bundleStatus?.zdrVerified
      })}]`
    : "";
  const lines: string[] = [`Model roster (rate card ${attachment.rateCardVersion})${filterHeader}:`, ""];
  if (models.length === 0 && tierFilter !== undefined) {
    lines.push(`  (no models match tier "${tierFilter}")`);
  }
  for (const model of models) {
    const marker = model.orgDefault === true ? "*" : " ";
    const id = model.modelId.padEnd(28);
    const badge = resolveBadge(model);
    const badgeTag = badge !== undefined
      ? `  [${formatModelTierBadge(badge, {
          badgeLabel: resolveModelTierBadgeLabel(model.modelId, model.tierBadgeLabel, badge, attachment.bundleStatus),
          zdrVerified: model.zdrVerified
        })}]`
      : "";
    if (model.rate === undefined) {
      // No rate FIELD means no token line will be charged, for one of several different reasons. Say
      // which: "unavailable" and "free" are opposite facts and must never render the same.
      lines.push(`${marker} ${id} ${describeReason(model.reason)}${badgeTag}`);
      continue;
    }
    const scheduled = model.rate.supersededBy !== undefined
      ? `  [changes ${model.rate.supersededBy.effectiveFrom}]`
      : "";
    const provisional = model.rate.provisional ? "  [provisional rate]" : "";
    lines.push(
      `${marker} ${id} $${model.rate.inputPer1MUsd}/1M in · ` +
        `$${model.rate.outputPer1MUsd}/1M out${badgeTag}${scheduled}${provisional}`
    );
  }
  lines.push("", "* = your org's default model");
  return `${lines.join("\n")}\n${renderNotices(attachment.notices)}`;
}

/** What an attached run cost, in the server's own numbers. */
function renderRun(run: AttachedRun, billingAccountId?: string): string {
  const lines: string[] = [""];
  if (run.answer !== undefined) {
    lines.push(run.answer, "");
  }
  lines.push(`Run       ${run.conversationId}${run.taskId !== undefined ? ` · task ${run.taskId}` : ""}`);
  lines.push(`Status    ${run.status}`);
  // The cost the SERVER recorded. Nothing here multiplied a token count by a rate; a terminal that
  // computes its own price is a terminal that can disagree with the invoice. It is also NOT the
  // invoice: this is the run's cost to Omega at Omega's internal rate, and an included/BYO plan
  // bills $0 for it. An unlabelled figure next to a $0.00 ledger reads as a lost charge.
  lines.push(
    `Spend     $${run.costUsd.toFixed(6)} · ${run.tokens.toLocaleString("en-US")} tokens ` +
      `(${INTERNAL_RATE_LABEL}, as recorded by the server — not the bill)`
  );
  if (billingAccountId !== undefined) {
    lines.push(`Ledger    ${billingAccountId}  (\`omega account usage\`)`);
  }
  lines.push(
    "",
    // The meter is a sweep, not a hook on the request path. Saying so prevents the reasonable but wrong
    // conclusion that a ledger which has not caught up yet has lost the charge.
    `${BILL_SETTLES_SENTENCE} The ledger is written by a periodic sweep, so this run may take up to a minute to appear there.`
  );
  return `${lines.join("\n")}\n`;
}

/** This period's spend, exactly as the server rolled it up. */
function renderUsage(usage: UsageReport): string {
  // WHOSE usage this is, in the server's own words: "Every member's usage on billing account …" and
  // "Your own usage only (member …)" are different claims about the same numbers, and the console
  // already prints the statement. Older daemons carry no `subject.statement` — the bare billing-account
  // line is the fallback for them, not a replacement for the statement.
  const headline = usage.subjectStatement ?? `Usage for ${usage.billingAccountId}`;
  const lines: string[] = [
    headline +
      (usage.periodStart.length > 0 ? `  (${cutShaped(usage.periodStart, 10, DATE_SHAPE)} → ${cutShaped(usage.periodEnd, 10, DATE_SHAPE)})` : ""),
    ""
  ];
  if (usage.empty) {
    // An empty period and an unreachable ledger are different facts. This one is empty.
    lines.push("No metered usage in this period yet.");
    return `${lines.join("\n")}\n`;
  }
  lines.push(`Total     ${formatMicroUsd(usage.totalCostMicroUsd)} · ${usage.totalTokens.toLocaleString("en-US")} tokens · ${usage.runs} run(s)`, "");
  for (const row of usage.byModel) {
    lines.push(
      `  ${row.modelId.padEnd(28)} ${formatMicroUsd(row.costMicroUsd).padStart(12)} · ` +
        `${row.tokens.toLocaleString("en-US").padStart(12)} tokens · ${row.events} event(s)`
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Micro-dollars to a string that does not hide a sub-cent charge. A month of thousand-token turns
 * rounded to cents per line is a month of real spend displayed as $0.00.
 */
function formatMicroUsd(micros: number): string {
  const usd = (Number.isFinite(micros) ? micros : 0) / 1_000_000;
  return usd !== 0 && Math.abs(usd) < 0.01 ? `$${usd.toFixed(6)}` : `$${usd.toFixed(2)}`;
}

/** Where this session's work will be remembered, in one line. */
function memoryTargetLine(attachment: Attachment): string {
  if (!attachment.memory.readable) {
    return `${attachment.memory.id}  (private layer — ${attachment.memory.reason ?? "no org layer granted"})`;
  }
  return attachment.memory.runScope !== undefined
    ? `${attachment.memory.id}  (runs write to ${attachment.memory.runScope.id})`
    : `${attachment.memory.id}`;
}

function describeReason(reason: string | undefined): string {
  switch (reason) {
    case "included_in_plan":
      return "included in your plan (metered, $0 charged)";
    case "byo_only":
      return "unavailable — usable only with your organisation's own provider key";
    case "not_routable":
      return "unavailable — this deployment has no route for it";
    case "no_published_rate":
      return "unavailable — no published rate, so it cannot be billed";
    default:
      return reason ?? "unavailable — not available to your org";
  }
}

/**
 * Render the server's notices. These are the honest gaps — things the pricing model describes that
 * this deployment cannot yet do. Printing them is the point: a silent gap is how a customer finds out
 * from an invoice instead of from us.
 */
function renderNotices(notices: readonly string[]): string {
  if (notices.length === 0) {
    return "";
  }
  const described = notices.map((notice) => `  - ${NOTICE_TEXT[notice] ?? notice}`);
  return `\nNotes:\n${described.join("\n")}\n`;
}

const NOTICE_TEXT: Readonly<Record<string, string>> = {
  byo_not_wired:
    "Bring-your-own provider keys are not wired on this deployment, so every model shown is Omega-served.",
  model_classes_not_enforced:
    "Your plan declares model classes, but nothing maps a model to a class yet, so classes are shown and not enforced.",
  no_plan_source: "No plan is wired on this deployment, so no allowance is shown.",
  org_memory_unreachable:
    "Your org's shared memory layer is not reachable from this account yet — you are using a private layer.",
  org_scope_split:
    "Your memory layer and your billing account resolve to DIFFERENT orgs on this deployment, so usage cannot yet be reconciled against the memory it produced.",
  provisional_rates: "Some rates are provisional placeholders, not quotes.",
  unsellable_models_listed:
    "Some models on the published card are not sellable here; they are listed with a reason and no price.",
  run_memory_address_unknown:
    "This deployment could not name the exact scope your runs write memory to, so only your org layer is shown."
};

function reportFailure(
  io: AccountCommandIo,
  error: unknown,
  server?: { readonly url: string; readonly hint?: string }
): number {
  if (error instanceof AccountAuthError) {
    writeErr(io, `${maskCaughtErrorText(error, error.message)}\n`);
    return error.status === 401 || error.tokenFamilyRevoked ? 1 : 2;
  }
  const message = (error as Error).message ?? String(error);
  if (server !== undefined && error instanceof TypeError && (error as { readonly cause?: unknown }).cause !== undefined) {
    // fetch rejects with a TypeError carrying a `cause` ("fetch failed" <- ECONNREFUSED, or a URL
    // parse failure) when nothing answered at the URL. A bare "fetch failed" names neither the address
    // nor what was supposed to be there, so say both. A cause-less TypeError is a bug, not the network.
    writeErr(
      io,
      `Could not reach an Omega server at ${maskEchoedSpan(server.url)}: ${maskCaughtErrorText(error, message)}.\n` +
        "`omega account` needs a hosted Omega server there. That server is part of the hosted Future AGI product (https://app.futureagi.com) and is not included in the open-source packages.\n" +
        `${maskEchoedSpan(server.hint ?? "This is the server your stored session points at; run `omega account login --server URL` to use another.")}\n`
    );
    return 2;
  }
  writeErr(io, `${maskCaughtErrorText(error, message)}\n`);
  return 2;
}

/** The first non-flag argument — the prompt, or the conversation id. */
function positional(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (value.startsWith("--")) {
      // Skip a flag AND its value, so `--agent foo "prompt"` finds the prompt rather than the agent.
      if (args[index + 1] !== undefined && !args[index + 1]!.startsWith("--")) index += 1;
      continue;
    }
    if (value.trim().length > 0) return value;
  }
  return undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function write(io: AccountCommandIo, text: string): void {
  (io.stdout ?? process.stdout).write(text);
}

function writeErr(io: AccountCommandIo, text: string): void {
  (io.stderr ?? io.stdout ?? process.stderr).write(text);
}

function helpText(): string {
  return [
    "omega account — sign in to an Omega deployment as a person.",
    "",
    "  omega account login [--server URL] [--email you@example.com] [--code 123456]",
    "  omega account login --password [--email you@example.com]",
    "  omega account status     what your session is attached to (re-read from the server)",
    "  omega account refresh    rotate your device-bound single-use refresh token",
    "  omega account whoami     one line: who you are and which org layer you are on",
    "  omega account models [--tier <tier>]  your org's model roster, tier badges, and rates",
    "  omega account run \"...\"   run a turn ON THE SERVER: your org's memory, models and ledger",
    "  omega account watch ID   pick a run already in flight back up",
    "  omega account usage      this period's spend on the ledger you bill to, by model",
    "  omega account org        your org on one page: you, members, open invites, single sign-on\n  omega account org sso [--json]   how your org signs in\n  omega account org members [list]",
    "  omega account org members invite EMAIL [--role owner|admin|member]",
    "  omega account org members role ACCOUNT_ID ROLE --yes",
    "  omega account org members remove ACCOUNT_ID --yes",
    "  omega account logout     forget the stored session; environment sessions remain active",
    "OMEGA_ACCOUNT_TOKEN + OMEGA_SERVER_URL use an existing session without a session-file write; bare login verifies it. Explicit --email/--code/--password credentials authenticate and replace the stored session; the environment session still takes precedence for other commands until you unset OMEGA_ACCOUNT_TOKEN. Logout cannot unset the parent environment.",
    "`omega login` is a different command: it connects a MODEL VENDOR (e.g. your Anthropic key).",
    ""
  ].join("\n");
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, DATE_SHAPE } from "./display-cut.js";

// Environment login verifies attachment without an auth exchange or a persistence write.
async function loginEnvironmentSession(args: readonly string[], store: OmegaAccountStore, io: AccountCommandIo): Promise<number> {
  const session = await store.load();
  if (session?.source !== "environment") throw new Error("The environment account session changed; retry with a stable environment.");
  const explicitServer = valueAfter(args, "--server") ?? valueAfter(args, "--url");
  if (explicitServer !== undefined && credentialOriginUrl(explicitServer).origin !== session.serverUrl) {
    throw new Error("The requested server does not match the environment account session's OMEGA_SERVER_URL.");
  }
  const attachment = await fetchAttachment(session.serverUrl, session.token, io.fetch ?? (globalThis.fetch as FetchLike));
  write(io, "Using OMEGA_ACCOUNT_TOKEN; no session file was written.\n\n");
  write(io, renderAttachment(attachment));
  return 0;
}
// Imported last (imports are hoisted)
import { credentialOriginUrl } from "./store-environment.js";

// Explicit authentication is an authorized replacement, never an environment-session attach.
function hasExplicitLoginCredentials(args: readonly string[]): boolean {
  return ["--email", "--code", "--password", "--password-value"].some((flag) => args.includes(flag));
}

import { ownField } from "./own-fields.js";

const ORG_USAGE = "`omega account org`, `omega account org sso [--json]` or `omega account org members [list|invite|role|remove] ...`";

/** The person behind a session, as the server that keeps the account names them. */
export interface AuthenticatedPrincipal {
  readonly serverUrl: string;
  readonly accountId: string;
  readonly email: string;
  readonly orgId?: string;
  readonly role?: string;
}

function principalOf(serverUrl: string, attachment: Attachment): AuthenticatedPrincipal {
  return {
    serverUrl,
    accountId: attachment.account.id,
    email: attachment.account.email,
    ...(attachment.org !== undefined ? { orgId: attachment.org.id, role: attachment.org.role } : {})
  };
}

/**
 * Who is signed in here, asked of the server at this moment: never from the stored session, a flag or a variable, which anybody
 * can write. Undefined without a session; throws when the server refuses it or cannot be reached.
 */
export async function authenticatedPrincipal(io: Pick<AccountCommandIo, "env" | "fetch" | "store"> = {}): Promise<AuthenticatedPrincipal | undefined> {
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) return undefined;
  return principalOf(session.serverUrl, await fetchAttachment(session.serverUrl, session.token, io.fetch ?? (globalThis.fetch as FetchLike)));
}

/**
 * Why `approver` may not approve what `requester` asked for, or undefined when they may. Without `disallowSelfApproval` one
 * person alone approves their own work, as in a chat on their own computer. With it both have to be known, from
 * {@link authenticatedPrincipal}, and be two people of one organization: whoever cannot be told apart for certain is refused.
 */
export function selfApprovalRefusal(input: {
  readonly requester: AuthenticatedPrincipal | undefined;
  readonly approver: AuthenticatedPrincipal | undefined;
  readonly disallowSelfApproval: boolean;
}): string | undefined {
  if (!input.disallowSelfApproval) return undefined;
  const { requester, approver } = input;
  const isKnown = (person: AuthenticatedPrincipal | undefined): person is AuthenticatedPrincipal =>
    person !== undefined && person.accountId.trim() !== "" && person.email.trim() !== "";
  if (!isKnown(requester)) return "It is not known who asked for this, so nobody can approve it here.";
  if (!isKnown(approver)) return "The approver has to be signed in: `omega account login`.";
  if (requester.serverUrl !== approver.serverUrl) return "The approver has to be signed in to the same server as the person who asked for this.";
  const org = ownField(requester, "orgId");
  if (org === undefined || org !== ownField(approver, "orgId")) return "The approver has to be in the same organization as the person who asked for this.";
  const email = (person: AuthenticatedPrincipal): string => person.email.trim().toLowerCase();
  if (requester.accountId === approver.accountId || email(requester) === email(approver)) {
    return "You asked for this yourself, and your organization wants somebody else to approve it.";
  }
  return undefined;
}

/** `omega account org` and `omega account org sso`: what the server tells about the attached org. Both only read. */
async function runOrgView(args: readonly string[], io: AccountCommandIo): Promise<number> {
  const words = args.filter((arg) => arg !== "--json");
  const json = words.length < args.length;
  const isSso = words[0] === "sso" && (words.length === 1 || (words.length === 2 && words[1] === "status"));
  if (!isSso && args.length > 0) {
    writeErr(io, `Usage: ${ORG_USAGE}. These two only read.\n`);
    return 2;
  }
  const store = io.store ?? new OmegaAccountStore({ ...(io.env !== undefined ? { env: io.env } : {}) });
  const session = await store.load();
  if (session === undefined) {
    write(io, "Not signed in. Run `omega account login`.\n");
    return 1;
  }
  const fetchImpl = io.fetch ?? (globalThis.fetch as FetchLike);
  let managed: typeof import("@omega/managed-client") | undefined;
  try {
    const attachment = await fetchAttachment(session.serverUrl, session.token, fetchImpl);
    const { org } = attachment;
    if (org === undefined) {
      writeErr(io, "This account is not attached to an organization.\n");
      return 1;
    }
    managed = await import("@omega/managed-client");
    const { organizations } = new managed.OmegaClient({ baseUrl: session.serverUrl, bearer: session.token.reveal(), fetch: fetchImpl as typeof fetch });
    if (isSso) {
      const { sso } = await organizations.getSso(org.id);
      write(io, json ? renderGovernanceResult({ org: { id: org.id, name: org.name }, sso }) : renderSso(org, sso));
      return 0;
    }
    const isApiError = managed.isOmegaApiError;
    /** What the server does not show to this role is a line of the page; any other failure ends the command. */
    const unlessHidden = async <T>(answer: PromiseLike<T>): Promise<T | undefined> => {
      try {
        return await answer;
      } catch (error) {
        if (isApiError(error) && error.status === 403) return undefined;
        throw error;
      }
    };
    const [about, members, invites, sso] = await Promise.all([
      unlessHidden(organizations.get(org.id)),
      unlessHidden(organizations.listMembers(org.id)),
      unlessHidden(organizations.listInvites(org.id)),
      unlessHidden(organizations.getSso(org.id))
    ]);
    const HIDDEN = "not shown to your role";
    const open = invites?.invites.filter(({ status }) => status === "pending") ?? [];
    const roles = (["owner", "admin", "member"] as const)
      .map((role) => [members?.members.filter((member) => member.role === role).length ?? 0, role] as const)
      .filter(([count]) => count > 0);
    const me = principalOf(session.serverUrl, attachment);
    write(io, [
      `${onOneLine(org.name)} (${onOneLine(org.id)})`,
      `You       ${onOneLine(me.email)} (${onOneLine(me.role)})`,
      `Members   ${members === undefined ? HIDDEN : `${members.members.length}: ${roles.map(([count, role]) => `${count} ${role}`).join(", ")}`}`,
      `Invites   ${invites === undefined ? HIDDEN : open.length === 0 ? "none open" : `${open.length} open: ${open.map(({ email, role }) => `${onOneLine(email)} (${onOneLine(role)})`).join(", ")}`}`,
      `SSO       ${sso === undefined ? HIDDEN : sso.sso === null ? "not set up" : `${onOneLine(sso.sso.providerId)}, ${onOneLine(sso.sso.issuer)}`}`,
      `Approval  ${about === undefined ? HIDDEN : about.settings?.requireApproval === true ? "required" : "not required"}`,
      "",
      "Members: `omega account org members`. Single sign-on: `omega account org sso`.",
      ""
    ].join("\n"));
    return 0;
  } catch (error) {
    if (error instanceof AccountAuthError || (error instanceof TypeError && (error as { readonly cause?: unknown }).cause !== undefined)) {
      return reportFailure(io, error, { url: session.serverUrl });
    }
    writeErr(io, `${maskCaughtErrorText(error, governanceErrorMessage(error))}\n`);
    return managed !== undefined && managed.isOmegaApiError(error) && error.status === 401 ? 1 : 2;
  }
}

/** Text of the server on one line of the terminal: no colours, no line breaks, nothing that moves the cursor. */
function onOneLine(text: unknown): string {
  return typeof text === "string" ? text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() : "unknown";
}

function renderSso(org: NonNullable<Attachment["org"]>, sso: import("@omega/managed-client").OmegaOrganizationOidcConfig | null): string {
  const name = `${onOneLine(org.name)} (${onOneLine(org.id)})`;
  if (sso === null) return `Single sign-on is not set up for ${name}.\n`;
  return [
    `Single sign-on is set up for ${name}.`,
    `Provider  ${onOneLine(sso.providerId)}`,
    `Issuer    ${onOneLine(sso.issuer)}`,
    `Client    ${onOneLine(sso.clientId)}`,
    `Since     ${cutShaped(onOneLine(sso.createdAt), 10, DATE_SHAPE)}`,
    ""
  ].join("\n");
}
