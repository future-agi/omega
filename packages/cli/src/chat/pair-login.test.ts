import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  approvePairing,
  claimPairing,
  formatGrantReceipt,
  listPairings,
  loadPairingEvents,
  pairingApprovalUrl,
  pairingKeyPath,
  pairingStorePath,
  pollPairingApproval,
  requestPairing,
  revokePairing,
  runPairLogin,
  verifyPairingChain,
  type PairingIo
} from "./pair-login.js";

const tempDirs: string[] = [];

function makeEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-pair-"));
  tempDirs.push(dir);
  return { OMEGA_HOME: dir, ...extra };
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("pair-login primitive", () => {
  it("emits a pending, chain-verified artifact and never persists the verifier secret", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    const res = requestPairing({ io, scope: "login", subject: "operator" });

    expect(res.artifact.status).toBe("pending");
    expect(res.artifact.scope).toBe("login");
    expect(res.verifier).toMatch(/^[0-9a-f]{64}$/);

    const raw = readFileSync(pairingStorePath(env), "utf8");
    // The high-entropy verifier secret is NEVER written; only its sha256 commitment is.
    expect(raw).not.toContain(res.verifier);
    expect(raw).toContain(res.artifact.verifierHash);

    const snap = loadPairingEvents(env);
    expect(snap.chainOk).toBe(true);
    expect(verifyPairingChain(snap.events, env)).toBe(true);
  });

  it("writes the store and key 0600", () => {
    const env = makeEnv();
    requestPairing({ io: { env } });
    expect(statSync(pairingStorePath(env)).mode & 0o777).toBe(0o600);
    expect(statSync(pairingKeyPath(env)).mode & 0o777).toBe(0o600);
  });

  it("approves a pending request once (single-use), refusing re-approval", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    const { artifact } = requestPairing({ io });

    const first = approvePairing({ code: artifact.code, io, actor: "laptop" });
    expect(first.ok).toBe(true);
    expect(first.artifact?.status).toBe("approved");
    expect(first.artifact?.approvedBy).toBe("laptop");

    const second = approvePairing({ code: artifact.code, io });
    expect(second.ok).toBe(false);
    expect(second.reason).toBe("already-approved");
  });

  it("claim is verifier-bound and single-use, yielding the scoped grant", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    const req = requestPairing({ io });
    approvePairing({ code: req.artifact.code, io });

    const wrong = claimPairing({ code: req.artifact.code, verifier: "0".repeat(64), io });
    expect(wrong.ok).toBe(false);
    expect(wrong.reason).toBe("verifier-mismatch");

    const good = claimPairing({ code: req.artifact.code, verifier: req.verifier, io });
    expect(good.ok).toBe(true);
    expect(good.artifact?.status).toBe("consumed");
    expect(good.grant?.scope).toBe("login");
    expect(good.grant?.pairingId).toBe(req.artifact.id);

    const again = claimPairing({ code: req.artifact.code, verifier: req.verifier, io });
    expect(again.ok).toBe(false);
    expect(again.reason).toBe("already-consumed");
  });

  it("refuses a claim before approval", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    const req = requestPairing({ io });
    const claim = claimPairing({ code: req.artifact.code, verifier: req.verifier, io });
    expect(claim.ok).toBe(false);
    expect(claim.reason).toBe("not-approved");
  });

  it("is TTL-bounded: an expired request cannot be approved or claimed", () => {
    const env = makeEnv();
    const clock = { t: 1000 };
    const io: PairingIo = { env, now: () => clock.t };
    const req = requestPairing({ io, windowMs: 1000 });

    clock.t = 2001; // past expiry (1000 + 1000)
    expect(listPairings(env, clock.t).artifacts[0]?.status).toBe("expired");
    expect(approvePairing({ code: req.artifact.code, io }).reason).toBe("expired");
    expect(claimPairing({ code: req.artifact.code, verifier: req.verifier, io }).reason).toBe("expired");
  });

  it("is revocable before claim; a revoked request cannot be approved", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    const req = requestPairing({ io });

    const revoked = revokePairing({ code: req.artifact.code, io });
    expect(revoked.ok).toBe(true);
    expect(revoked.artifact?.status).toBe("revoked");
    expect(approvePairing({ code: req.artifact.code, io }).reason).toBe("revoked");
  });

  it("fails closed on a tampered receipt chain (listable, never honored)", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    const req = requestPairing({ io });

    // Escalate the stored scope out-of-band; the keyed hash no longer matches.
    const file = pairingStorePath(env);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { events: { scope: string }[] };
    parsed.events[0]!.scope = "full-access";
    writeFileSync(file, JSON.stringify(parsed));

    expect(loadPairingEvents(env).chainOk).toBe(false);
    expect(approvePairing({ code: req.artifact.code, io }).reason).toBe("chain-unverified");
    expect(claimPairing({ code: req.artifact.code, verifier: req.verifier, io }).reason).toBe("chain-unverified");

    const list = listPairings(env);
    expect(list.chainOk).toBe(false);
    expect(list.artifacts.length).toBeGreaterThan(0); // still listable for forensics
  });

  it("quarantines a broken store and starts a fresh valid chain on the next request", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    requestPairing({ io });
    const file = pairingStorePath(env);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { events: { scope: string }[] };
    parsed.events[0]!.scope = "tampered";
    writeFileSync(file, JSON.stringify(parsed));

    const next = requestPairing({ io });
    expect(next.quarantinedTo).toBeDefined();
    expect(existsSync(path.join(path.dirname(file), next.quarantinedTo as string))).toBe(true);
    expect(loadPairingEvents(env).chainOk).toBe(true);
    expect(next.artifact.status).toBe("pending");
  });

  it("grants a SCOPED society credential via the same primitive", () => {
    const env = makeEnv();
    const io: PairingIo = { env, now: () => 1000 };
    const req = requestPairing({ io, subject: "society:researcher", scope: "tools:web_search" });
    approvePairing({ code: req.artifact.code, io });
    const claim = claimPairing({ code: req.artifact.code, verifier: req.verifier, io });

    expect(claim.ok).toBe(true);
    expect(claim.grant?.subject).toBe("society:researcher");
    expect(claim.grant?.scope).toBe("tools:web_search");
  });

  it("polls to a granted outcome once the request is approved elsewhere", async () => {
    const env = makeEnv();
    const clock = { t: 1000 };
    const io: PairingIo = { env, now: () => clock.t };
    const req = requestPairing({ io, windowMs: 60_000 });

    let ticks = 0;
    const sleep = async (): Promise<void> => {
      ticks += 1;
      if (ticks === 1) {
        approvePairing({ code: req.artifact.code, io }); // a trusted device approves
      }
      clock.t += 1000;
    };
    const poll = await pollPairingApproval({ code: req.artifact.code, verifier: req.verifier, io, sleep });
    expect(poll.outcome).toBe("granted");
    expect(poll.grant?.pairingId).toBe(req.artifact.id);
  });

  it("polls to expired when never approved (bounded by the TTL clock)", async () => {
    const env = makeEnv();
    const clock = { t: 1000 };
    const io: PairingIo = { env, now: () => clock.t };
    const req = requestPairing({ io, windowMs: 2000 });
    const sleep = async (): Promise<void> => {
      clock.t += 1000;
    };
    const poll = await pollPairingApproval({ code: req.artifact.code, verifier: req.verifier, io, sleep });
    expect(poll.outcome).toBe("expired");
  });

  it("only emits an approval URL when OMEGA_PAIR_URL_BASE is configured", () => {
    expect(pairingApprovalUrl("K7QF-9M2X", {})).toBeUndefined();
    expect(pairingApprovalUrl("K7QF-9M2X", { OMEGA_PAIR_URL_BASE: "https://pair.example/a" })).toBe(
      "https://pair.example/a?code=K7QF-9M2X"
    );
  });
});

describe("runPairLogin UX driver", () => {
  it("is SSH-safe: prints a code + install-to-install path, no browser, no loopback", async () => {
    const env = makeEnv();
    const cap = capture();
    const rc = await runPairLogin(["--pair", "--emit-only"], { stdout: cap.stdout, env, now: () => 1000 });
    expect(rc).toBe(0);
    const out = cap.text();
    expect(out).toContain("omega login --pair approve");
    expect(out).toMatch(/no browser and no local port/);
    expect(out).not.toContain("localhost");
    expect(out).not.toContain("127.0.0.1");
    // Honest about the unbuilt browser route.
    expect(out).toContain("OMEGA_PAIR_URL_BASE");
  });

  it("prints the browser URL when the pairing endpoint is configured", async () => {
    const env = makeEnv({ OMEGA_PAIR_URL_BASE: "https://pair.example/approve" });
    const cap = capture();
    await runPairLogin(["--pair", "--emit-only"], { stdout: cap.stdout, env, now: () => 1000 });
    expect(cap.text()).toContain("https://pair.example/approve?code=");
  });

  it("supports approve + status across two installs sharing the account", async () => {
    const env = makeEnv();
    const capA = capture();
    await runPairLogin(["--pair", "--emit-only"], { stdout: capA.stdout, env, now: () => 1000 });
    const code = /code:\s+(\S+)/.exec(capA.text())?.[1];
    expect(code).toBeDefined();

    const capB = capture();
    const rcB = await runPairLogin(["--pair", "approve", code as string], { stdout: capB.stdout, env, now: () => 1000 });
    expect(rcB).toBe(0);
    expect(capB.text()).toContain("approved");
    expect(capB.text()).toContain("chain ✓");

    const capS = capture();
    await runPairLogin(["--pair", "status"], { stdout: capS.stdout, env, now: () => 1000 });
    expect(capS.text()).toContain("approved");
    expect(capS.text()).toContain("chain ✓");
  });

  it("runs the full request → poll → claim flow and prints a true grant receipt", async () => {
    const env = makeEnv();
    const clock = { t: 1000 };
    const cap = capture();
    const sleep = async (): Promise<void> => {
      const pending = listPairings(env, clock.t).artifacts.find((a) => a.status === "pending");
      if (pending) {
        approvePairing({ code: pending.code, io: { env, now: () => clock.t } });
      }
      clock.t += 1000;
    };
    const rc = await runPairLogin(["--pair"], { stdout: cap.stdout, env, now: () => clock.t, sleep });
    expect(rc).toBe(0);
    expect(cap.text()).toContain("✓ paired — grant");
    expect(cap.text()).toContain("recorded in the pairing receipt chain");
  });

  it("refuses an unknown approve code with a fail-closed message", async () => {
    const env = makeEnv();
    const cap = capture();
    const rc = await runPairLogin(["--pair", "approve", "ZZZZ-ZZZZ"], { stdout: cap.stdout, env, now: () => 1000 });
    expect(rc).toBe(1);
    expect(cap.text()).toContain("no pairing request matches");
  });

  it("formats a login grant receipt that states the credential boundary (no overclaim)", () => {
    const line = formatGrantReceipt({
      grantId: "grant_x",
      pairingId: "x",
      scope: "login",
      subject: "operator",
      issuedAt: "2026-07-05T00:00:00.000Z",
      expiresAt: "2026-07-06T00:00:00.000Z"
    });
    expect(line).toContain("verified pairing grant");
    expect(line).toContain("token service");
  });
});
