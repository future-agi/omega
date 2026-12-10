import { strict as assert } from "node:assert";
import test from "node:test";
import {
  DEFAULT_DOCKER_READY_ATTEMPTS,
  MAX_DOCKER_READY_ATTEMPTS,
  backoffDelayMs,
  dockerFailureDetail,
  dockerReadinessPolicy,
  isDockerDaemonUnreachable,
  isTransientDockerFailure,
  retryDescription,
  retryTransientDocker,
} from "./docker-readiness.mjs";

const versionOk = (run) => run?.status === 0 && String(run?.stdout ?? "").trim().length > 0;

test("the two signatures that burned 8 live attempts are classified transient", () => {
  // Verbatim from a corpus-10k campaign log (`$HOME/omega-bench-runs/corpus10k/campaign.log`).
  assert.equal(
    isTransientDockerFailure(
      "failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is " +
      "correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory",
    ),
    true,
  );
  assert.equal(isTransientDockerFailure("spawnSync docker ETIMEDOUT"), true);
});

test("structural failures are NOT retried", () => {
  for (const detail of [
    "permission denied while trying to connect to the Docker daemon socket",
    "Terminal-Bench release task runtime does not match its immutable amd64 repository-digest binding",
    "spawnSync docker ENOENT",
    "invalid reference format",
    "",
    undefined,
  ]) {
    assert.equal(isTransientDockerFailure(detail), false, `should be structural: ${detail}`);
  }
});

test("readiness policy defaults and clamps", () => {
  const policy = dockerReadinessPolicy({});
  assert.equal(policy.attempts, DEFAULT_DOCKER_READY_ATTEMPTS);
  assert.equal(dockerReadinessPolicy({ TUI_SIM_DOCKER_READY_ATTEMPTS: "0" }).attempts, 1);
  assert.equal(
    dockerReadinessPolicy({ TUI_SIM_DOCKER_READY_ATTEMPTS: "9999" }).attempts,
    MAX_DOCKER_READY_ATTEMPTS,
  );
  // maxBackoff can never be below the base backoff.
  const odd = dockerReadinessPolicy({ TUI_SIM_DOCKER_READY_BACKOFF_MS: "9000", TUI_SIM_DOCKER_READY_MAX_BACKOFF_MS: "10" });
  assert.equal(odd.maxBackoffMs, 9_000);
});

test("backoff is exponential and capped", () => {
  const policy = { attempts: 6, backoffMs: 1_000, maxBackoffMs: 5_000 };
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => backoffDelayMs(policy, i)), [1_000, 2_000, 4_000, 5_000, 5_000]);
  assert.equal(backoffDelayMs({ attempts: 3, backoffMs: 0, maxBackoffMs: 0 }, 2), 0);
});

test("a transient daemon window is ridden out instead of burning the attempt", () => {
  // REGRESSION for model-isolation.mjs:582 — six live attempts across six
  // families died on a single-shot `docker version` probe during one daemon
  // restart window.
  let calls = 0;
  const slept = [];
  const outcome = retryTransientDocker({
    policy: { attempts: 6, backoffMs: 1_000, maxBackoffMs: 8_000 },
    sleep: (ms) => slept.push(ms),
    attempt: () => {
      calls += 1;
      if (calls < 3) {
        return { status: 1, stdout: "", stderr: "dial unix /var/run/docker.sock: connect: no such file or directory" };
      }
      return { status: 0, stdout: "29.2.1\n", stderr: "" };
    },
    succeeded: versionOk,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.attempts, 3);
  assert.deepEqual(slept, [1_000, 2_000]);
  assert.equal(outcome.waitedMs, 3_000);
});

test("a structural failure fails on the FIRST attempt, never masked by retries", () => {
  let calls = 0;
  const outcome = retryTransientDocker({
    policy: { attempts: 6, backoffMs: 1_000, maxBackoffMs: 8_000 },
    sleep: () => assert.fail("must not sleep on a structural failure"),
    attempt: () => {
      calls += 1;
      return { status: 1, stdout: "", stderr: "permission denied while trying to connect" };
    },
    succeeded: versionOk,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.transient, false);
  assert.equal(calls, 1);
});

test("a host that never recovers stops at the attempt budget and says so", () => {
  const outcome = retryTransientDocker({
    policy: { attempts: 3, backoffMs: 500, maxBackoffMs: 500 },
    sleep: () => {},
    attempt: () => ({ error: { message: "spawnSync docker ETIMEDOUT" } }),
    succeeded: versionOk,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.transient, true);
  assert.equal(outcome.attempts, 3);
  assert.match(retryDescription(outcome), /after 3 attempts over 1s; transient host failure/);
});

test("a zero exit with EMPTY output is not readiness", () => {
  // `docker info` passed for 38 hours while the containerd content store was
  // returning EIO; the probe's own success predicate has to require output.
  const outcome = retryTransientDocker({
    policy: { attempts: 2, backoffMs: 0, maxBackoffMs: 0 },
    sleep: () => {},
    attempt: () => ({ status: 0, stdout: "   \n", stderr: "" }),
    succeeded: versionOk,
  });
  assert.equal(outcome.ok, false);
});

test("failure detail joins the error class and the daemon message", () => {
  assert.match(dockerFailureDetail({ error: { message: "spawnSync docker ETIMEDOUT" } }), /ETIMEDOUT/);
  assert.match(dockerFailureDetail({ status: 1, stderr: "dial unix /var/run/docker.sock" }), /docker\.sock/);
  assert.match(dockerFailureDetail({ status: 7 }), /status 7/);
  assert.match(dockerFailureDetail(undefined), /no result/);
});

test("retryDescription stays silent when nothing was retried", () => {
  assert.equal(retryDescription({ attempts: 1, waitedMs: 0 }), "");
  assert.equal(retryDescription(undefined), "");
});

test("only PROVABLY-unreached failures are safe to replay for a mutating command", () => {
  // A mutating `docker run` may only be retried when the call never reached the
  // daemon. A client-side timeout may have left a container running, so it is
  // deliberately NOT in this set.
  assert.equal(isDockerDaemonUnreachable("dial unix /var/run/docker.sock: connect: no such file or directory"), true);
  assert.equal(isDockerDaemonUnreachable("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"), true);
  assert.equal(isDockerDaemonUnreachable("spawnSync docker ETIMEDOUT"), false);
  assert.equal(isDockerDaemonUnreachable("read ECONNRESET"), false);
  assert.equal(isDockerDaemonUnreachable(""), false);
  // …while the readiness probe, which is a pure read, may retry both.
  assert.equal(isTransientDockerFailure("spawnSync docker ETIMEDOUT"), true);
});

test("a custom retryable predicate governs which failures are replayed", () => {
  let calls = 0;
  const outcome = retryTransientDocker({
    policy: { attempts: 4, backoffMs: 0, maxBackoffMs: 0 },
    sleep: () => {},
    retryable: isDockerDaemonUnreachable,
    attempt: () => {
      calls += 1;
      return { error: { message: "spawnSync docker ETIMEDOUT" } };
    },
    succeeded: (run) => run?.status === 0,
  });
  assert.equal(calls, 1, "a timeout must not be replayed for a mutating command");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.transient, false);
});
