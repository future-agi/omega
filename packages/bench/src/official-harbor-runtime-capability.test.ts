import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createTerminalBenchOfficialVerifierIsolation,
  terminalBenchOfficialVerifierIsolationKwargs,
} from "./official-adapter.js";
import {
  claimTerminalBenchOfficialHarborRuntimeCapability,
  consumeTerminalBenchOfficialHarborRuntimeReference,
  createTerminalBenchOfficialHarborRuntimeCapability,
  OMEGA_TERMINAL_BENCH_HARBOR_RUNTIME_PROTOCOL,
  type TerminalBenchOfficialHarborRuntimeCapability,
  type TerminalBenchOfficialHarborRuntimeReference,
} from "./official-harbor-runtime-capability.js";

const CONTAINER_ID = "a".repeat(64);
const IMAGE_ID = `sha256:${"b".repeat(64)}`;
const TASK_BINDING_SHA256 = "c".repeat(64);
const DIFFERENT_TASK_BINDING_SHA256 = "d".repeat(64);
const TASK_ID = "configure-git-webserver";
const TRIAL_NAME = "configure-git-webserver__QFei5V9";
const COMPOSE_PROJECT = "configure-git-webserver__qfei5v9";
const CONTAINER_NAME = `${COMPOSE_PROJECT}-main-1`;
const IMAGE_TAG = "alexgshaw/configure-git-webserver:20251031";
const DOCKER_CONTEXT = "omega-test";
const DOCKER_DAEMON_ID = "omega-test-daemon";
const DOCKER_ENDPOINT = "unix:///tmp/omega-test-docker.sock";
const FAKE_DOCKER_STATE_ENV = "OMEGA_TEST_FAKE_DOCKER_STATE_FILE";
const CAPABILITY_ENV_KEYS = [
  "DOCKER_CERT_PATH",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
  "OMEGA_TB_AGENT_PARITY",
  "OMEGA_TB_CONTAINER",
  "OMEGA_TB_HARBOR_DOCKER_BIN",
  "OMEGA_TB_HARBOR_DOCKER_BIN_SHA256",
  "OMEGA_TB_HARBOR_TRIAL_NAME",
  "OMEGA_TB_LLM_CALL_TIMEOUT_MS",
  "OMEGA_TB_MAX_TURNS",
  "OMEGA_TB_OFFICIAL_RUN",
  "OMEGA_TB_TOOL_TIMEOUT_MS",
  "TUI_SIM_RELEASE_TASK_BINDING_SHA256",
  "TUI_SIM_RELEASE_TASK_ID",
  "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE",
  FAKE_DOCKER_STATE_ENV,
] as const;

const FAKE_DOCKER_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = process.env.${FAKE_DOCKER_STATE_ENV};
if (!statePath) process.exit(70);
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "context" && args[1] === "show") {
  process.stdout.write(state.context.Name + "\\n");
  process.exit(0);
}
if (args[0] === "context" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify(state.context));
  process.exit(0);
}
if (args[0] === "info") {
  process.stdout.write(JSON.stringify(state.daemon));
  process.exit(0);
}
if (args[0] === "container" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify(state.container));
  process.exit(0);
}
if (args[0] === "image" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify(state.image));
  process.exit(0);
}
if (args[0] === "exec") {
  if (state.privateGraderPathPresent === true) process.exit(19);
  process.exit(0);
}
process.exit(64);
`;

interface FakeMount {
  Type: string;
  Source: string;
  Destination: string;
  RW: boolean;
  Propagation: string;
}

interface FakeDockerState {
  container: {
    Id: string;
    Image: string;
    Name: string;
    AppArmorProfile: string;
    Config: {
      Image: string;
      WorkingDir: string;
      Labels: Record<string, string>;
    };
    HostConfig: {
      NetworkMode: string;
      Privileged: boolean;
      ReadonlyRootfs: boolean;
      PidMode: string;
      IpcMode: string;
      UTSMode: string;
      UsernsMode: string;
      CgroupnsMode: string;
      CapAdd: string[] | null;
      Devices: unknown[] | null;
      DeviceRequests: unknown[] | null;
      SecurityOpt: string[] | null;
      Sysctls: Record<string, string> | null;
      Links: string[] | null;
      VolumesFrom: string[] | null;
    };
    State: { Running: boolean };
    Mounts: FakeMount[];
  };
  image: {
    Id: string;
    Architecture: string;
    Os: string;
    RepoDigests: string[];
    RootFS: { Layers: string[] };
  };
  context: {
    Name: string;
    Endpoints: { docker: { Host: string; SkipTLSVerify: boolean } };
  };
  daemon: {
    ID: string;
    Name: string;
    ServerVersion: string;
    OSType: string;
    Architecture: string;
  };
  privateGraderPathPresent?: boolean;
}

interface FakeDockerFixture {
  root: string;
  dockerPath: string;
  state: FakeDockerState;
  taskRoot: string;
  trialRoot: string;
  writeState: () => Promise<void>;
  writeTaskToml: (options?: {
    allowInternet?: boolean;
    dockerImage?: string;
    taskName?: string;
    verifierMode?: string;
  }) => Promise<void>;
}

describe.sequential("official Harbor runtime capability", () => {
  it("issues and claims a lease for the exact isolated Harbor 0.15 runtime", async () => {
    await withFakeDocker(async (fixture) => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const lease = claimTerminalBenchOfficialHarborRuntimeCapability(capability, {
        taskId: TASK_ID,
        taskBindingSha256: TASK_BINDING_SHA256,
      });

      expect(lease.reference).toMatchObject({
        protocol: OMEGA_TERMINAL_BENCH_HARBOR_RUNTIME_PROTOCOL,
        trialName: TRIAL_NAME,
        taskId: TASK_ID,
        taskBindingSha256: TASK_BINDING_SHA256,
        containerId: CONTAINER_ID,
        containerName: CONTAINER_NAME,
        imageId: IMAGE_ID,
        composeProject: COMPOSE_PROJECT,
        composeService: "main",
        networkMode: `${COMPOSE_PROJECT}_default`,
        dockerExecutableSha256: sha256(FAKE_DOCKER_SOURCE),
      });
      expect(lease.reference.runtimeBindingSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(lease.dockerExecutable.path).toBe(await realpath(fixture.dockerPath));
      expect(lease.dockerExecutable.fileIdentity.device).toMatch(/^\d+$/u);
      expect(lease.dockerExecutable.fileIdentity.inode).toMatch(/^\d+$/u);
      expect(lease.runtimeAttestation).toMatchObject({
        dockerContext: DOCKER_CONTEXT,
        dockerDaemonId: DOCKER_DAEMON_ID,
        dockerEndpointSha256: sha256(DOCKER_ENDPOINT),
      });
      expect(lease.runtimeAttestation.dockerConnectionSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(lease.runtimeAttestation.imageIdentitySha256).toMatch(/^[a-f0-9]{64}$/u);
    });
  });

  it("preserves Harbor isolated verification when task networking is disabled", async () => {
    await withFakeDocker(async (fixture) => {
      await fixture.writeTaskToml({ allowInternet: false });
      fixture.state.container.HostConfig.NetworkMode = "none";
      await fixture.writeState();

      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const lease = claimTerminalBenchOfficialHarborRuntimeCapability(capability, {
        taskId: TASK_ID,
        taskBindingSha256: TASK_BINDING_SHA256,
      });
      expect(lease.reference.networkMode).toBe("none");
    });
  });

  it.each([
    ["task id", { taskId: "different-task", taskBindingSha256: TASK_BINDING_SHA256 }],
    ["task binding", { taskId: TASK_ID, taskBindingSha256: DIFFERENT_TASK_BINDING_SHA256 }],
  ])("rejects a mismatched %s at claim time", async (_label, expected) => {
    await withFakeDocker(() => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      expect(() => claimTerminalBenchOfficialHarborRuntimeCapability(
        capability,
        expected,
      )).toThrow(/belongs to another release task/i);
    });
  });

  it("rejects replay after a successful claim", async () => {
    await withFakeDocker(() => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const expected = { taskId: TASK_ID, taskBindingSha256: TASK_BINDING_SHA256 };
      claimTerminalBenchOfficialHarborRuntimeCapability(capability, expected);
      expect(() => claimTerminalBenchOfficialHarborRuntimeCapability(
        capability,
        expected,
      )).toThrow(/single-use/i);
    });
  });

  it("rejects copied and handwritten capability objects", async () => {
    await withFakeDocker(() => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const copied = Object.freeze({
        ...capability,
      }) as TerminalBenchOfficialHarborRuntimeCapability;
      const handwritten = Object.freeze({}) as TerminalBenchOfficialHarborRuntimeCapability;
      const expected = { taskId: TASK_ID, taskBindingSha256: TASK_BINDING_SHA256 };

      for (const candidate of [copied, handwritten]) {
        expect(() => claimTerminalBenchOfficialHarborRuntimeCapability(
          candidate,
          expected,
        )).toThrow(/not issued by this process/i);
      }

      expect(claimTerminalBenchOfficialHarborRuntimeCapability(
        capability,
        expected,
      ).reference.taskId).toBe(TASK_ID);
    });
  });

  it("consumes only the exact host-issued live reference for a completion handoff", async () => {
    await withFakeDocker(() => {
      const expected = { taskId: TASK_ID, taskBindingSha256: TASK_BINDING_SHA256 };
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const lease = claimTerminalBenchOfficialHarborRuntimeCapability(capability, expected);
      const copied = Object.freeze({ ...lease.reference });
      const archived = JSON.parse(JSON.stringify(
        lease.reference,
      )) as TerminalBenchOfficialHarborRuntimeReference;
      const manuallyManufactured = Object.freeze({
        ...lease.reference,
        runtimeBindingSha256: lease.reference.runtimeBindingSha256,
      });

      for (const candidate of [copied, archived, manuallyManufactured]) {
        expect(() => consumeTerminalBenchOfficialHarborRuntimeReference(
          candidate,
          expected,
        )).toThrow(/not issued by a live host capability/i);
      }

      expect(consumeTerminalBenchOfficialHarborRuntimeReference(
        lease.reference,
        expected,
      )).toBe(lease.reference);
      expect(() => consumeTerminalBenchOfficialHarborRuntimeReference(
        lease.reference,
        expected,
      )).toThrow(/single-use for completion handoff/i);
    });
  });

  it("re-inspects the exact Harbor attempt when its handoff authority is consumed", async () => {
    await withFakeDocker(async (fixture) => {
      const expected = { taskId: TASK_ID, taskBindingSha256: TASK_BINDING_SHA256 };
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const lease = claimTerminalBenchOfficialHarborRuntimeCapability(capability, expected);
      fixture.state.container.State.Running = false;
      await fixture.writeState();

      expect(() => consumeTerminalBenchOfficialHarborRuntimeReference(
        lease.reference,
        expected,
      )).toThrow(/failed immutable identity/i);
    });
  });

  it("requires the parent to supply the full immutable container id", async () => {
    await withFakeDocker(() => {
      process.env.OMEGA_TB_CONTAINER = CONTAINER_NAME;
      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).toThrow(
        /exact full Harbor container id/i,
      );
    });
  });

  it.each([
    ["container id", (state: FakeDockerState) => {
      state.container.Id = "e".repeat(64);
    }],
    ["image id", (state: FakeDockerState) => {
      const changedImageId = `sha256:${"f".repeat(64)}`;
      state.container.Image = changedImageId;
      state.image.Id = changedImageId;
    }],
    ["image layers", (state: FakeDockerState) => {
      state.image.RootFS.Layers = [`sha256:${"9".repeat(64)}`];
    }],
    ["Docker daemon", (state: FakeDockerState) => {
      state.daemon.ID = "different-daemon";
    }],
    ["Docker endpoint", (state: FakeDockerState) => {
      state.context.Endpoints.docker.Host = "unix:///tmp/different-docker.sock";
    }],
  ])("rejects %s drift between issuance and claim", async (_label, mutate) => {
    await withFakeDocker(async (fixture) => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      mutate(fixture.state);
      await fixture.writeState();

      expect(() => claimTerminalBenchOfficialHarborRuntimeCapability(capability, {
        taskId: TASK_ID,
        taskBindingSha256: TASK_BINDING_SHA256,
      })).toThrow(/runtime changed after capability issuance|failed immutable identity/i);
    });
  });

  it("binds Docker connection-selecting environment at claim time", async () => {
    await withFakeDocker(() => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      process.env.DOCKER_HOST = "unix:///tmp/other-daemon.sock";

      expect(() => claimTerminalBenchOfficialHarborRuntimeCapability(capability, {
        taskId: TASK_ID,
        taskBindingSha256: TASK_BINDING_SHA256,
      })).toThrow(/runtime changed after capability issuance/i);
    });
  });

  it.each([
    ["stopped container", (state: FakeDockerState) => {
      state.container.State.Running = false;
    }],
    ["privileged mode", (state: FakeDockerState) => {
      state.container.HostConfig.Privileged = true;
    }],
    ["host network", (state: FakeDockerState) => {
      state.container.HostConfig.NetworkMode = "host";
    }],
    ["cross-trial network", (state: FakeDockerState) => {
      state.container.HostConfig.NetworkMode = "another-trial_default";
    }],
    ["host PID namespace", (state: FakeDockerState) => {
      state.container.HostConfig.PidMode = "host";
    }],
    ["host IPC namespace", (state: FakeDockerState) => {
      state.container.HostConfig.IpcMode = "host";
    }],
    ["host UTS namespace", (state: FakeDockerState) => {
      state.container.HostConfig.UTSMode = "host";
    }],
    ["host user namespace", (state: FakeDockerState) => {
      state.container.HostConfig.UsernsMode = "host";
    }],
    ["host cgroup namespace", (state: FakeDockerState) => {
      state.container.HostConfig.CgroupnsMode = "host";
    }],
    ["added Linux capability", (state: FakeDockerState) => {
      state.container.HostConfig.CapAdd = ["SYS_ADMIN"];
    }],
    ["device mapping", (state: FakeDockerState) => {
      state.container.HostConfig.Devices = [{ PathOnHost: "/dev/kvm" }];
    }],
    ["device request", (state: FakeDockerState) => {
      state.container.HostConfig.DeviceRequests = [{ Driver: "nvidia" }];
    }],
    ["unconfined seccomp", (state: FakeDockerState) => {
      state.container.HostConfig.SecurityOpt = ["seccomp=unconfined"];
    }],
    ["unconfined AppArmor", (state: FakeDockerState) => {
      state.container.AppArmorProfile = "unconfined";
    }],
    ["kernel sysctl", (state: FakeDockerState) => {
      state.container.HostConfig.Sysctls = { "kernel.unprivileged_userns_clone": "1" };
    }],
    ["container link", (state: FakeDockerState) => {
      state.container.HostConfig.Links = ["other:other"];
    }],
    ["volumes-from", (state: FakeDockerState) => {
      state.container.HostConfig.VolumesFrom = ["other:rw"];
    }],
    ["wrong Compose project", (state: FakeDockerState) => {
      state.container.Config.Labels["com.docker.compose.project"] = "another-trial";
    }],
    ["wrong Compose service", (state: FakeDockerState) => {
      state.container.Config.Labels["com.docker.compose.service"] = "verifier";
    }],
    ["wrong Compose container number", (state: FakeDockerState) => {
      state.container.Config.Labels["com.docker.compose.container-number"] = "2";
    }],
    ["Compose one-off container", (state: FakeDockerState) => {
      state.container.Config.Labels["com.docker.compose.oneoff"] = "True";
    }],
    ["cross-trial container name", (state: FakeDockerState) => {
      state.container.Name = "/another-trial-main-1";
    }],
    ["wrong workdir", (state: FakeDockerState) => {
      state.container.Config.WorkingDir = "/workspace";
    }],
    ["wrong task image tag", (state: FakeDockerState) => {
      state.container.Config.Image = "attacker/image:latest";
    }],
  ])("rejects isolation matrix case: %s", async (_label, mutate) => {
    await withFakeDocker(async (fixture) => {
      mutate(fixture.state);
      await fixture.writeState();

      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).toThrow();
    });
  });

  it.each([
    ["missing agent mount", (fixture: FakeDockerFixture) => {
      fixture.state.container.Mounts = fixture.state.container.Mounts.filter(
        (mount) => mount.Destination !== "/logs/agent",
      );
    }],
    ["unexpected writable bind", (fixture: FakeDockerFixture) => {
      fixture.state.container.Mounts.push(bindMount(
        path.join(fixture.root, "cache"),
        "/cache",
      ));
    }],
    ["host-root bind", (fixture: FakeDockerFixture) => {
      fixture.state.container.Mounts.push(bindMount("/", "/host"));
    }],
    ["Docker socket source alias", (fixture: FakeDockerFixture) => {
      fixture.state.container.Mounts[0]!.Source = "/run/docker.sock";
    }],
    ["Docker socket destination alias", (fixture: FakeDockerFixture) => {
      fixture.state.container.Mounts[0]!.Destination = "/docker.sock";
    }],
    ["private tests mount", (fixture: FakeDockerFixture) => {
      fixture.state.container.Mounts[0]!.Destination = "/tests";
    }],
    ["solution mount", (fixture: FakeDockerFixture) => {
      fixture.state.container.Mounts[0]!.Destination = "/solution";
    }],
    ["shared agent and verifier source", (fixture: FakeDockerFixture) => {
      const agent = fixture.state.container.Mounts.find(
        (mount) => mount.Destination === "/logs/agent",
      )!;
      const verifier = fixture.state.container.Mounts.find(
        (mount) => mount.Destination === "/logs/verifier",
      )!;
      verifier.Source = agent.Source;
    }],
    ["cross-trial log source", (fixture: FakeDockerFixture) => {
      const agent = fixture.state.container.Mounts.find(
        (mount) => mount.Destination === "/logs/agent",
      )!;
      agent.Source = path.join(fixture.root, "another-trial", "agent");
    }],
  ])("rejects mount matrix case: %s", async (_label, mutate) => {
    await withFakeDocker(async (fixture) => {
      mutate(fixture);
      await fixture.writeState();

      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).toThrow();
    });
  });

  it.each([
    ["shared", "shared"],
    ["default shared", undefined],
  ])("accepts %s task topology with the private verifier policy", async (_label, verifierMode) => {
    await withFakeDocker(async (fixture) => {
      await fixture.writeTaskToml({ verifierMode });
      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).not.toThrow();
    });
  });

  it("rejects helper-image policy drift in the parent Harbor job config", async () => {
    await withFakeDocker(async (fixture) => {
      const verifierIsolation = createTerminalBenchOfficialVerifierIsolation();
      const verifierKwargs = Object.fromEntries(
        terminalBenchOfficialVerifierIsolationKwargs(verifierIsolation).map((entry) => {
          const separator = entry.indexOf("=");
          return [entry.slice(0, separator), entry.slice(separator + 1)];
        }),
      );
      verifierKwargs.helper_image_id = `sha256:${"0".repeat(64)}`;
      await writeFile(path.join(path.dirname(fixture.trialRoot), "config.json"), JSON.stringify({
        verifier: {
          disable: false,
          import_path: verifierIsolation.verifierImportPath,
          kwargs: verifierKwargs,
        },
        plugins: [{
          import_path: verifierIsolation.preflightPluginImportPath,
          kwargs: verifierKwargs,
        }],
        environment: {
          type: "docker",
          import_path: null,
        },
      }), "utf8");

      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).toThrow(
        /verifier.*policy|policy.*verifier/i,
      );
    });
  });

  it("rejects native separate verification because it loses live task state", async () => {
    await withFakeDocker(async (fixture) => {
      await fixture.writeTaskToml({ verifierMode: "separate" });
      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).toThrow(
        /shared live-state verifier topology/i,
      );
    });
  });

  it("accepts only the safe no-new-privileges security option", async () => {
    await withFakeDocker(async (fixture) => {
      fixture.state.container.HostConfig.SecurityOpt = ["no-new-privileges:true"];
      await fixture.writeState();
      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).not.toThrow();
    });
  });

  it("rejects a container when the private-grader-path absence probe fails", async () => {
    await withFakeDocker(async (fixture) => {
      fixture.state.privateGraderPathPresent = true;
      await fixture.writeState();

      expect(() => createTerminalBenchOfficialHarborRuntimeCapability()).toThrow();
    });
  });

  it("rejects Docker executable content drift after issuance", async () => {
    await withFakeDocker(async (fixture) => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      await writeFile(fixture.dockerPath, `${FAKE_DOCKER_SOURCE}\n// digest drift\n`, "utf8");

      expect(() => claimTerminalBenchOfficialHarborRuntimeCapability(capability, {
        taskId: TASK_ID,
        taskBindingSha256: TASK_BINDING_SHA256,
      })).toThrow(/Docker executable changed after parent pinning/i);
    });
  });

  it("rejects same-content Docker executable inode replacement after issuance", async () => {
    await withFakeDocker(async (fixture) => {
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      await rename(fixture.dockerPath, path.join(fixture.root, "docker.original"));
      await writeFile(fixture.dockerPath, FAKE_DOCKER_SOURCE, "utf8");
      await chmod(fixture.dockerPath, 0o700);

      expect(() => claimTerminalBenchOfficialHarborRuntimeCapability(capability, {
        taskId: TASK_ID,
        taskBindingSha256: TASK_BINDING_SHA256,
      })).toThrow(/Docker executable changed after parent pinning/i);
    });
  });
});

async function withFakeDocker(
  run: (fixture: FakeDockerFixture) => Promise<void> | void,
): Promise<void> {
  const createdRoot = await mkdtemp(path.join(os.tmpdir(), "omega-official-harbor-runtime-"));
  const root = await realpath(createdRoot);
  const dockerPath = path.join(root, "docker");
  const statePath = path.join(root, "state.json");
  const taskRoot = path.join(root, "tasks", TASK_ID);
  const trialRoot = path.join(root, "jobs", TRIAL_NAME);
  await Promise.all([
    mkdir(path.join(taskRoot, "environment"), { recursive: true }),
    mkdir(path.join(trialRoot, "agent"), { recursive: true }),
    mkdir(path.join(trialRoot, "verifier"), { recursive: true }),
    mkdir(path.join(trialRoot, "artifacts", "logs", "artifacts"), { recursive: true }),
    mkdir(path.join(root, "cache"), { recursive: true }),
    mkdir(path.join(root, "another-trial", "agent"), { recursive: true }),
  ]);
  const state = validFakeDockerState({ taskRoot, trialRoot });
  const previousEnvironment = new Map<string, string | undefined>(
    CAPABILITY_ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  const writeState = async (): Promise<void> => {
    await writeFile(statePath, `${JSON.stringify(state)}\n`, "utf8");
  };
  const writeTaskToml: FakeDockerFixture["writeTaskToml"] = async (options = {}) => {
    const selectedVerifierMode = Object.hasOwn(options, "verifierMode")
      ? options.verifierMode
      : undefined;
    const verifierMode = selectedVerifierMode === undefined
      ? ""
      : `environment_mode = ${JSON.stringify(selectedVerifierMode)}\n`;
    await writeFile(path.join(taskRoot, "task.toml"), [
      "[task]",
      `name = ${JSON.stringify(options.taskName ?? `terminal-bench/${TASK_ID}`)}`,
      "",
      "[[task.authors]]",
      "name = \"Omega Test\"",
      "",
      "[verifier]",
      verifierMode.trimEnd(),
      "",
      "[environment]",
      `docker_image = ${JSON.stringify(options.dockerImage ?? IMAGE_TAG)}`,
      `allow_internet = ${options.allowInternet ?? true}`,
      "",
    ].filter((line, index, lines) =>
      line.length > 0 || index === 0 || lines[index - 1]?.length !== 0
    ).join("\n"), "utf8");
  };

  try {
    const verifierIsolation = createTerminalBenchOfficialVerifierIsolation();
    const verifierKwargs = Object.fromEntries(
      terminalBenchOfficialVerifierIsolationKwargs(verifierIsolation).map((entry) => {
        const separator = entry.indexOf("=");
        return [entry.slice(0, separator), entry.slice(separator + 1)];
      }),
    );
    await writeFile(dockerPath, FAKE_DOCKER_SOURCE, "utf8");
    await chmod(dockerPath, 0o700);
    await writeFile(path.join(path.dirname(trialRoot), "config.json"), JSON.stringify({
      verifier: {
        disable: false,
        import_path: verifierIsolation.verifierImportPath,
        kwargs: verifierKwargs,
      },
      plugins: [{
        import_path: verifierIsolation.preflightPluginImportPath,
        kwargs: verifierKwargs,
      }],
      environment: {
        type: "docker",
        import_path: null,
      },
    }), "utf8");
    await writeTaskToml({ verifierMode: undefined });
    await writeState();
    delete process.env.DOCKER_CERT_PATH;
    delete process.env.DOCKER_HOST;
    delete process.env.DOCKER_TLS_VERIFY;
    Object.assign(process.env, {
      DOCKER_CONTEXT,
      OMEGA_TB_AGENT_PARITY: "1",
      OMEGA_TB_CONTAINER: CONTAINER_ID,
      OMEGA_TB_HARBOR_DOCKER_BIN: dockerPath,
      OMEGA_TB_HARBOR_DOCKER_BIN_SHA256: sha256(FAKE_DOCKER_SOURCE),
      OMEGA_TB_HARBOR_TRIAL_NAME: TRIAL_NAME,
      OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
      OMEGA_TB_MAX_TURNS: "unbounded",
      OMEGA_TB_OFFICIAL_RUN: "1",
      OMEGA_TB_TOOL_TIMEOUT_MS: "0",
      TUI_SIM_RELEASE_TASK_BINDING_SHA256: TASK_BINDING_SHA256,
      TUI_SIM_RELEASE_TASK_ID: TASK_ID,
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      [FAKE_DOCKER_STATE_ENV]: statePath,
    });

    await run({
      root,
      dockerPath,
      state,
      taskRoot,
      trialRoot,
      writeState,
      writeTaskToml,
    });
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(root, { recursive: true, force: true });
  }
}

function validFakeDockerState(input: {
  taskRoot: string;
  trialRoot: string;
}): FakeDockerState {
  return {
    container: {
      Id: CONTAINER_ID,
      Image: IMAGE_ID,
      Name: `/${CONTAINER_NAME}`,
      AppArmorProfile: "docker-default",
      Config: {
        Image: IMAGE_TAG,
        WorkingDir: "/app",
        Labels: {
          "com.docker.compose.container-number": "1",
          "com.docker.compose.oneoff": "False",
          "com.docker.compose.project": COMPOSE_PROJECT,
          "com.docker.compose.project.working_dir": path.join(input.taskRoot, "environment"),
          "com.docker.compose.service": "main",
        },
      },
      HostConfig: {
        NetworkMode: `${COMPOSE_PROJECT}_default`,
        Privileged: false,
        ReadonlyRootfs: false,
        PidMode: "",
        IpcMode: "private",
        UTSMode: "",
        UsernsMode: "",
        CgroupnsMode: "private",
        CapAdd: null,
        Devices: null,
        DeviceRequests: null,
        SecurityOpt: null,
        Sysctls: null,
        Links: null,
        VolumesFrom: null,
      },
      State: { Running: true },
      Mounts: [
        bindMount(path.join(input.trialRoot, "verifier"), "/logs/verifier"),
        bindMount(path.join(input.trialRoot, "agent"), "/logs/agent"),
        bindMount(
          path.join(input.trialRoot, "artifacts", "logs", "artifacts"),
          "/logs/artifacts",
        ),
      ],
    },
    image: {
      Id: IMAGE_ID,
      Architecture: "amd64",
      Os: "linux",
      RepoDigests: [`alexgshaw/configure-git-webserver@sha256:${"8".repeat(64)}`],
      RootFS: {
        Layers: [`sha256:${"7".repeat(64)}`],
      },
    },
    context: {
      Name: DOCKER_CONTEXT,
      Endpoints: {
        docker: {
          Host: DOCKER_ENDPOINT,
          SkipTLSVerify: false,
        },
      },
    },
    daemon: {
      ID: DOCKER_DAEMON_ID,
      Name: "omega-test-engine",
      ServerVersion: "29.2.1",
      OSType: "linux",
      Architecture: "aarch64",
    },
  };
}

function bindMount(source: string, destination: string): FakeMount {
  return {
    Type: "bind",
    Source: source,
    Destination: destination,
    RW: true,
    Propagation: "rprivate",
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
