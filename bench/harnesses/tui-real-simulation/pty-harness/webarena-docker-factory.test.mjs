import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import {
  FACTORY_RECEIPT_KIND,
  FACTORY_REQUEST_KIND,
  GITLAB_IMAGE,
  LEASE_LABEL,
  MANAGED_LABEL,
  MANAGED_LABEL_VALUE,
  NONCE_LABEL,
  SHOPPING_ADMIN_IMAGE,
  SITE_LABEL,
  TASK_LABEL,
  createWebArenaTaskContainer,
  destroyWebArenaTaskContainer,
  getWebArenaSiteDefinition,
  runDocker,
  runWebArenaFactoryCli,
} from "./webarena-docker-factory.mjs";

test("factory image overrides must remain digest-pinned", () => {
  assert.throws(
    () => getWebArenaSiteDefinition("shopping_admin", {
      TUI_SIM_WEBARENA_SHOPPING_ADMIN_IMAGE: "example.invalid/admin:latest",
    }),
    /immutable image digest/u,
  );
});

function labelsFromRun(args) {
  const labels = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "--label") continue;
    const [key, ...value] = args[index + 1].split("=");
    labels[key] = value.join("=");
  }
  return labels;
}

function argumentAfter(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function fakeDockerDaemon({ badPublishedPort = false, collision = false, site, phpSpawnErrors = 0 }) {
  const calls = [];
  let container;
  let mysqlPings = 0;
  let successfulRunInspects = 0;
  let runAttempts = 0;
  let phpStartAttempts = 0;

  function inspected() {
    const health = site === "gitlab"
      ? { Status: successfulRunInspects < 2 ? "starting" : "healthy" }
      : undefined;
    return {
      Id: container.id,
      Name: `/${container.name}`,
      Config: { Labels: container.labels },
      State: { Running: true, Status: "running", Health: health },
      NetworkSettings: {
        Ports: {
          [`${container.containerPort}/tcp`]: [{
            HostIp: "127.0.0.1",
            HostPort: String(container.hostPort + (badPublishedPort ? 1 : 0)),
          }],
        },
      },
    };
  }

  async function docker(args) {
    calls.push([...args]);
    if (args[0] === "run") {
      runAttempts += 1;
      const publish = argumentAfter(args, "--publish").split(":");
      container = {
        exists: true,
        hostPort: Number(publish[1]),
        containerPort: Number(publish[2]),
        id: `container-${runAttempts}`,
        labels: labelsFromRun(args),
        name: argumentAfter(args, "--name"),
      };
      if (collision && runAttempts === 1) {
        container.running = false;
        return { status: 125, stdout: "", stderr: "Bind for 127.0.0.1 failed: port is already allocated" };
      }
      successfulRunInspects = 0;
      return { status: 0, stdout: `${container.id}\n`, stderr: "" };
    }
    if (args[0] === "inspect") {
      const target = args[1];
      if (!container?.exists || (target !== container.name && target !== container.id)) {
        return { status: 1, stdout: "[]", stderr: "No such container" };
      }
      if (container.running !== false) successfulRunInspects += 1;
      const value = inspected();
      if (container.running === false) value.State = { Running: false, Status: "created" };
      return { status: 0, stdout: JSON.stringify([value]), stderr: "" };
    }
    if (args[0] === "rm") {
      assert.equal(args[1], "--force");
      assert.equal(args[2], container.id);
      container.exists = false;
      return { status: 0, stdout: `${container.id}\n`, stderr: "" };
    }
    if (args[0] === "exec") {
      if (args.includes("mysqladmin")) {
        mysqlPings += 1;
        return mysqlPings === 1
          ? { status: 1, stdout: "", stderr: "not ready" }
          : { status: 0, stdout: "mysqld is alive\n", stderr: "" };
      }
      if (args.includes("SELECT 1;")) return { status: 0, stdout: "1\n", stderr: "" };
      if (args.includes("gitlab-healthcheck")) return { status: 0, stdout: "ok\n", stderr: "" };
      if (args.includes("supervisorctl")) {
        if (args.includes("start")) {
          phpStartAttempts += 1;
          if (phpStartAttempts <= phpSpawnErrors) {
            return { status: 0, stdout: "php-fpm: ERROR (spawn error)\n", stderr: "" };
          }
          return { status: 0, stdout: "php-fpm: started\n", stderr: "" };
        }
        if (args.includes("stop")) return { status: 0, stdout: "php-fpm: stopped\n", stderr: "" };
        // status query
        const running = phpStartAttempts > phpSpawnErrors;
        return { status: 0, stdout: `php-fpm ${running ? "RUNNING   pid 1, uptime 0:00:01" : "STOPPED   Not started"}\n`, stderr: "" };
      }
      return { status: 0, stdout: "configured\n", stderr: "" };
    }
    throw new Error(`unexpected fake Docker command: ${args.join(" ")}`);
  }

  return { calls, docker, get runAttempts() { return runAttempts; } };
}

function createRequest(site, overrides = {}) {
  return {
    kind: FACTORY_REQUEST_KIND,
    action: "create",
    taskId: `webarena-${site}-42`,
    site,
    nonce: `nonce-${site}-42`,
    requireReset: true,
    ...overrides,
  };
}

function healthyFetch(body) {
  return async (url) => ({
    ok: true,
    status: 200,
    url,
    text: async () => body,
  });
}

const deterministicOptions = {
  healthIntervalMs: 1,
  healthTimeoutMs: 10,
  hostArch: "arm64",
  now: () => new Date("2026-07-10T20:00:00.000Z"),
  sleep: async () => {},
};

test("creates a fresh shopping_admin container, retries a bound port, configures Magento, and returns MySQL oracle details", async () => {
  const daemon = fakeDockerDaemon({ collision: true, site: "shopping_admin" });
  const ports = [41000, 41001];
  const request = createRequest("shopping_admin");
  const receipt = await createWebArenaTaskContainer(request, {
    ...deterministicOptions,
    choosePort: (attempt) => ports[attempt],
    docker: daemon.docker,
    fetch: healthyFetch("<title>Magento Admin</title>"),
  });

  assert.equal(daemon.runAttempts, 2);
  assert.equal(receipt.kind, FACTORY_RECEIPT_KIND);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.fresh, true);
  assert.equal(receipt.resetApplied, true);
  assert.equal(receipt.image, SHOPPING_ADMIN_IMAGE);
  assert.equal(receipt.targets.shoppingAdminUrl, "http://127.0.0.1:41001/admin/");
  assert.deepEqual(receipt.oracle, {
    kind: "mysql",
    container: receipt.leaseId,
    database: "magentodb",
    username: "magentouser",
    password: "MyPassword",
  });

  const runs = daemon.calls.filter((args) => args[0] === "run");
  assert.equal(argumentAfter(runs[1], "--platform"), "linux/amd64");
  assert.equal(argumentAfter(runs[1], "--publish"), "127.0.0.1:41001:80");
  assert.ok(runs[1].includes("WA_ENV_CTRL_ENABLE=false"));
  assert.ok(runs[1].includes("WA_ENV_CTRL_EXTERNAL_SITE_URL=http://127.0.0.1:41001"));
  assert.equal(runs[1].some((value) => /8877/u.test(value)), false);
  assert.equal(runs[1].at(-1), SHOPPING_ADMIN_IMAGE);
  assert.equal(labelsFromRun(runs[1])[NONCE_LABEL], request.nonce);
  assert.equal(labelsFromRun(runs[1])[TASK_LABEL], request.taskId);
  assert.equal(labelsFromRun(runs[1])[LEASE_LABEL], receipt.leaseId);
  assert.equal(labelsFromRun(runs[1])[SITE_LABEL], "shopping_admin");
  assert.equal(labelsFromRun(runs[1])[MANAGED_LABEL], MANAGED_LABEL_VALUE);
  assert.ok(daemon.calls.some((args) => args.includes("--base-url=http://127.0.0.1:41001/")));
  assert.ok(daemon.calls.some((args) => args.includes("cache:flush")));
  assert.ok(daemon.calls.some((args) => args.some((value) => /zz-omega-emulation\.ini/u.test(value))));
  assert.ok(daemon.calls.some((args) => args.includes("supervisorctl") && args.includes("stop") && args.includes("php-fpm")));
  assert.ok(daemon.calls.some((args) => args.includes("supervisorctl") && args.includes("start") && args.includes("php-fpm")));
  assert.ok(daemon.calls.some((args) => args[0] === "rm" && args[2] === "container-1"));
});

test("retries php-fpm start past a transient supervisor spawn error until it reaches RUNNING", async () => {
  const daemon = fakeDockerDaemon({ site: "shopping_admin", phpSpawnErrors: 2 });
  const receipt = await createWebArenaTaskContainer(createRequest("shopping_admin"), {
    ...deterministicOptions,
    choosePort: () => 41010,
    docker: daemon.docker,
    fetch: healthyFetch("<title>Magento Admin</title>"),
  });
  assert.equal(receipt.resetApplied, true);
  const startCalls = daemon.calls.filter((args) => args.includes("supervisorctl") && args.includes("start") && args.includes("php-fpm"));
  assert.equal(startCalls.length, 3, "start retried twice past the spawn errors, then succeeded");
  assert.ok(
    daemon.calls.some((args) => args.includes("supervisorctl") && args.includes("status") && args.includes("php-fpm")),
    "polls php-fpm status to confirm RUNNING",
  );
});

test("fails closed when php-fpm never reaches RUNNING after the retry budget", async () => {
  const daemon = fakeDockerDaemon({ site: "shopping_admin", phpSpawnErrors: 99 });
  await assert.rejects(
    createWebArenaTaskContainer(createRequest("shopping_admin"), {
      ...deterministicOptions,
      choosePort: () => 41011,
      docker: daemon.docker,
      fetch: healthyFetch("<title>Magento Admin</title>"),
    }),
    /php-fpm did not reach RUNNING/u,
  );
});

test("prefers GitLab port 8023, disables env-control, and waits for real GitLab health", async () => {
  const daemon = fakeDockerDaemon({ site: "gitlab" });
  const receipt = await createWebArenaTaskContainer(createRequest("gitlab"), {
    ...deterministicOptions,
    docker: daemon.docker,
    fetch: healthyFetch("<title>Sign in - GitLab</title>"),
  });

  assert.equal(receipt.image, GITLAB_IMAGE);
  assert.deepEqual(receipt.targets, { gitlabUrl: "http://127.0.0.1:8023/" });
  assert.deepEqual(receipt.oracle, { kind: "gitlab-container", container: receipt.leaseId });
  const run = daemon.calls.find((args) => args[0] === "run");
  assert.equal(argumentAfter(run, "--publish"), "127.0.0.1:8023:8023");
  assert.ok(run.includes("WA_ENV_CTRL_ENABLE=false"));
  assert.ok(run.includes("WA_ENV_CTRL_EXTERNAL_SITE_URL=http://127.0.0.1:8023"));
  assert.equal(run.some((value) => /8877/u.test(value)), false);
  assert.equal(run.at(-1), GITLAB_IMAGE);
  assert.ok(daemon.calls.some((args) => args.includes("/opt/gitlab/bin/gitlab-healthcheck")));
});

test("a post-run port attestation failure removes only the newly labelled container", async () => {
  const daemon = fakeDockerDaemon({ badPublishedPort: true, site: "shopping_admin" });
  await assert.rejects(
    createWebArenaTaskContainer(createRequest("shopping_admin"), {
      ...deterministicOptions,
      choosePort: () => 42000,
      docker: daemon.docker,
      fetch: healthyFetch("Magento"),
    }),
    /did not publish the requested collision-free loopback port/,
  );
  assert.ok(daemon.calls.some((args) => args[0] === "rm" && args[2] === "container-1"));
});

test("destroy checks every ownership label before removing the exact inspected container id", async () => {
  const taskId = "webarena-gitlab-42";
  const nonce = "nonce-gitlab-42";
  const leaseId = "omega-wa-gitlab-lease";
  let labels = {
    [MANAGED_LABEL]: MANAGED_LABEL_VALUE,
    [NONCE_LABEL]: "wrong-nonce",
    [TASK_LABEL]: taskId,
    [LEASE_LABEL]: leaseId,
  };
  let exists = true;
  const calls = [];
  const docker = async (args) => {
    calls.push([...args]);
    if (args[0] === "inspect") {
      return exists
        ? { status: 0, stdout: JSON.stringify([{ Id: "exact-container-id", Config: { Labels: labels } }]), stderr: "" }
        : { status: 1, stdout: "[]", stderr: "No such container" };
    }
    if (args[0] === "rm") {
      assert.deepEqual(args, ["rm", "--force", "exact-container-id"]);
      exists = false;
      return { status: 0, stdout: "exact-container-id\n", stderr: "" };
    }
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };
  const request = { kind: FACTORY_REQUEST_KIND, action: "destroy", taskId, nonce, leaseId };

  await assert.rejects(
    destroyWebArenaTaskContainer(request, { ...deterministicOptions, docker }),
    /label omega\.tui-sim\.webarena\.nonce does not match/,
  );
  assert.equal(calls.some((args) => args[0] === "rm"), false);

  labels = { ...labels, [NONCE_LABEL]: nonce };
  const receipt = await destroyWebArenaTaskContainer(request, { ...deterministicOptions, docker });
  assert.equal(receipt.action, "destroy");
  assert.equal(receipt.ok, true);
  assert.equal(receipt.leaseId, leaseId);
  assert.equal(exists, false);
});

test("the JSON-stdin CLI writes one receipt line and delegates the parsed request", async () => {
  const input = createRequest("gitlab");
  let stdout = "";
  let stderr = "";
  const status = await runWebArenaFactoryCli({
    stdin: Readable.from([JSON.stringify(input)]),
    stdout: { write: (value) => { stdout += value; } },
    stderr: { write: (value) => { stderr += value; } },
    handleRequest: async (request) => ({ kind: FACTORY_RECEIPT_KIND, action: request.action, ok: true }),
  });

  assert.equal(status, 0);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), { kind: FACTORY_RECEIPT_KIND, action: "create", ok: true });
  assert.equal(stdout.endsWith("\n"), true);
});

test("runDocker exposes spawn injection without invoking a shell", () => {
  let invocation;
  const result = runDocker(["inspect", "lease"], {
    spawn: (command, args, options) => {
      invocation = { command, args, options };
      return { status: 0, stdout: "[]", stderr: "" };
    },
  });
  assert.equal(invocation.command, "docker");
  assert.deepEqual(invocation.args, ["inspect", "lease"]);
  assert.equal(invocation.options.shell, undefined);
  assert.equal(result.status, 0);
});
