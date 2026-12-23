import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyMcpFailure } from "./chat/mcp-failure-hints.js";
import { formatMcpTestReport } from "./chat/mcp-probe.js";
import { mcpCommand } from "./mcp-command.js";
import { shownMcpCommand, shownMcpServer, shownMcpUrl } from "./mcp-shown-server.js";
import { detectMigrationSources } from "./migrate/detect.js";
import { buildMigrationPlan } from "./migrate/plan.js";

const stdio = (line: string): string => {
  const [command, ...args] = line.split(" ");
  return shownMcpServer({ command: command!, args });
};

/** The row of the migration preview for a `.mcp.json` with this one server. */
function previewed(server: object): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-shown-server-"));
  try {
    writeFileSync(path.join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { s: server } }));
    const env = { HOME: path.join(workspace, "home") };
    const plan = buildMigrationPlan(detectMigrationSources({ workspaceRoot: workspace, env }));
    return plan.rows.map((row) => row.detail).join("\n");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

describe("how an MCP server's command is shown", () => {
  it.each([
    "npx -y @modelcontextprotocol/server-filesystem@2026.8.31 /Users/me/Documents /tmp",
    "/usr/local/bin/node ./dist/server.mjs --stdio --port 8080 --log-level debug",
    "uvx --from some-package some-server --transport stdio",
    "uv run --directory /home/me/project server.py",
    "python3 -m some_server --timeout 30s",
    "docker run -i --rm -e GITHUB_TOKEN ghcr.io/acme/some-server:1.2 stdio",
    "cmd /c npx -y some-server",
    "some-server --url https://mcp.example.test:8443/v1/mcp",
    "npx some-server --token ${SOME_TOKEN} --verbose",
  ])("shows a program, its options and plain settings: %s", (line) => {
    expect(stdio(line)).toBe(line);
  });

  it.each([
    ["fetcher -su admin:pwFAKE https://a.test/x", "fetcher -su [hidden] https://a.test/[hidden]"],
    ["fetcher -sSu admin:pwFAKE https://a.test/mcp", "fetcher -sSu [hidden] https://a.test/mcp"],
    ["fetcher -uadmin:pwFAKE https://a.test/mcp", "fetcher -u[hidden] https://a.test/mcp"],
    ["redis-cli -h db -a pwFAKE", "redis-cli -h [hidden] -a [hidden]"],
    ["sqlcmd -S db -U sa -P pwFAKE", "sqlcmd -S [hidden] -U [hidden] -P [hidden]"],
    ["ldapsearch -D cn=admin -w pwFAKE", "ldapsearch -D [hidden] -w [hidden]"],
    ["mysql -uroot -ppwFAKE", "mysql -u[hidden] -p[hidden]"],
    ["mysql -ppwfake", "mysql -p[hidden]"],
    ["srv --pw pwFAKE", "srv --pw [hidden]"],
    ["srv --pw=pwFAKE", "srv --pw=[hidden]"],
    ["srv --db-pass:pwFAKE", "srv --db-pass:[hidden]"],
    ["srv --pin 123456", "srv --pin [hidden]"],
    ["srv --port pwFAKE", "srv --port [hidden]"],
    ["srv --password-file pwFAKE", "srv --password-file [hidden]"],
    ["srv --password --pwFAKE", "srv --password [hidden]"],
    ["srv -p -pwFAKE", "srv -p [hidden]"],
    ["srv -p https://pwFAKE", "srv -p [hidden]"],
    ["srv -k /pwFAKE/x", "srv -k [hidden]"],
    ["srv -p $pwFAKE", "srv -p [hidden]"],
    ["srv admin pwFAKE", "srv [hidden] [hidden]"],
    ["srv FAKE_PW_1", "srv [hidden]"],
    ["srv --pin -FAKE", "srv --pin [hidden]"],
    ["srv --db postgres://u:pwFAKE#x@db.test/x", "srv --db postgres://[hidden]"],
    ["srv --db postgres://u:pw@a.test/FAKE/@db.test/x", "srv --db postgres://[hidden]"],
    ["srv --db postgres://u:pwFAKE/@db.test/x", "srv --db postgres://[hidden]"],
    ["srv --db postgres://u:pwFAKE@db.test/x", "srv --db postgres://[hidden]@db.test/[hidden]"],
    ["env API_TOKEN=pwFAKE srv", "env API_TOKEN=[hidden] srv"],
    ["docker run -e DB=pwFAKE img", "docker run -e DB=[hidden] img"],
    ["docker run -eDB=pwFAKE img", "docker run -e[hidden] img"],
  ])("hides other values: %s", (line, shown) => {
    expect(stdio(line)).toBe(shown);
  });

  it.each([
    ["python -m srv -p pwFAKE", "python -m srv -p [hidden]"],
    ["python -m srv pwFAKE", "python -m srv [hidden]"],
    ["uv run -m srv -p pwFAKE", "uv run -m srv -p [hidden]"],
    ["npx -c x -p pwFAKE", "npx -c [hidden] -p [hidden]"],
    ["python -u srv.py pwFAKE", "python -u srv.py [hidden]"],
    ["node -r dotenv/config srv.js pwFAKE", "node -r [hidden] srv.js [hidden]"],
    [
      "node --max-old-space-size=4096 srv.js pwFAKE",
      "node --max-old-space-size=4096 srv.js [hidden]",
    ],
    ["deno run --allow-net srv.ts pwFAKE", "deno run --allow-net srv.ts [hidden]"],
    ["pnpm --filter x start pwFAKE", "pnpm --filter [hidden] start [hidden]"],
    ["bash -x srv.sh pwFAKE", "bash -x srv.sh [hidden]"],
    ["uvx --from pkg srv pwFAKE", "uvx --from pkg srv [hidden]"],
    ["npx -p pkg srv pwFAKE", "npx -p pkg srv [hidden]"],
    ["uv run --with x srv pwFAKE", "uv run --with x srv [hidden]"],
    [
      "docker run -m 512m -p 8080:80 img/name pwFAKE",
      "docker run -m 512m -p 8080:80 img/name [hidden]",
    ],
    ["sudo -u me npx -y srv pwFAKE", "sudo -u [hidden] npx -y srv [hidden]"],
    ["npx ${PKG} pwFAKE", "npx ${PKG} [hidden]"],
    ["npx -- -p pwFAKE", "npx -- -p [hidden]"],
    ["sudo -- npx -y srv pwFAKE", "sudo -- npx -y srv [hidden]"],
  ])("shows what a launcher runs, and hides the arguments of that: %s", (line, shown) => {
    expect(stdio(line)).toBe(shown);
  });

  // Each of these has named what it runs, in one spelling or another, so the words behind it are not a launcher's.
  it.each([
    ...[
      "-m srv",
      "-msrv",
      "-um srv",
      "-c x",
      "-cx",
      "-u srv.py",
      "-X dev srv.py",
      "-W error -m srv",
      "-Z srv.py",
      "-m ${MOD}",
      "-c -1",
      "srv.py",
      "-",
    ].flatMap((rest) => [
      `python ${rest}`,
      `python3.12 ${rest}`,
      `/usr/bin/python3 ${rest}`,
      `env A=b python ${rest}`,
    ]),
    ...[
      "-e x",
      "--eval x",
      "--eval=x",
      "-p x",
      "-pe x",
      "--print x",
      "--print=x",
      "--run x",
      "--unknown srv.js",
      "--inspect srv.js",
      "--import tsx srv.ts",
      "--env-file .env srv.js",
      "${FILE}",
    ].flatMap((rest) => [`node ${rest}`, `tsx ${rest}`, `bun ${rest}`]),
    ...[
      "run srv",
      "run -m srv",
      "run --module srv",
      "run --module=srv",
      "run -s srv.py",
      "run --script srv.py",
      "run --python 3.12 srv",
      "run python -m srv",
      "tool run srv",
      "tool run --from pkg srv",
      "--directory /x/y run srv.py",
    ].map((rest) => `uv ${rest}`),
    ...["srv", "--from pkg srv", "--with pkg srv", "--unknown srv", "-p 3.12 srv"].map(
      (rest) => `uvx ${rest}`,
    ),
    ...["run srv", "run --spec pkg srv", "run --unknown srv"].map((rest) => `pipx ${rest}`),
    ...[
      "run -A srv.ts",
      "run --allow-read=/x srv.ts",
      "run npm:srv",
      "srv.ts",
      "eval x",
      "run --unknown srv.ts",
      "-A srv.ts",
    ].map((rest) => `deno ${rest}`),
    ...[
      "srv",
      "-y srv",
      "-c x",
      "--call x",
      "--call=x",
      "-p pkg srv",
      "--package=pkg srv",
      "-p pkg -c x",
      "-y -- srv",
      "--unknown srv",
    ].flatMap((rest) => [`npx ${rest}`, `cmd /c npx ${rest}`, `npm exec ${rest}`]),
    ...["start", "run srv", "run srv --", "test", "--prefix /x/y start", "-w x run srv"].flatMap(
      (rest) => [`npm ${rest}`, `pnpm ${rest}`, `yarn ${rest}`],
    ),
    ...[
      "run img",
      "run -it --rm img",
      "run -e A=b img",
      "run -eA=b img",
      "run --name=x img",
      "run --unknown img",
      "run img python -m srv",
      "exec box srv",
      "compose run svc",
      "compose -f x.yml run --rm svc",
    ].flatMap((rest) => [`docker ${rest}`, `podman ${rest}`]),
    ...[
      "-c x",
      "-lc x",
      "srv.sh",
      "-x srv.sh",
      "-eu srv.sh",
      "-o pipefail srv.sh",
      "-s x",
      "--unknown srv.sh",
    ].flatMap((rest) => [`sh ${rest}`, `bash ${rest}`]),
    "powershell -File srv.ps1",
    "powershell -NoProfile -File srv.ps1",
    "pwsh srv.ps1",
    "powershell -Command x",
    "php -r x",
    "php -f srv.php",
    "php -d a=b srv.php",
    "php srv.php",
    "ruby -e x",
    "ruby -r x srv.rb",
    "ruby srv.rb",
    "perl -e x",
    "perl -ne x",
    "perl srv.pl",
    "sudo srv",
    "sudo -E srv",
    "sudo -u me srv",
    "sudo -S -p x srv",
    "env -u A srv",
    "env -i A=b srv",
    "env -S x",
    "nohup srv",
    "time -p srv",
    "command srv",
    "exec srv",
    "sudo python -m srv",
  ])("hides the arguments behind %s", (line) => {
    for (const rest of [
      "pwfake",
      "pwfake pwfake",
      "-p pwfake",
      "-m pwfake",
      "-e PWFAKE",
      "-c pwfake",
      "-- pwfake",
      "--db pwfake",
      "--from pwfake",
      "--verbose pwfake",
      "run pwfake",
      "-x -p pwfake",
      "pwfake.py",
    ])
      expect(`${rest}: ${stdio(`${line} ${rest}`)}`.slice(rest.length)).not.toMatch(/pwfake/iu);
  });

  it.each([
    ["sh", "-c"],
    ["/bin/bash", "-lc"],
    ["bash", "-ec"],
    ["cmd", "/c"],
    ["powershell", "-Command"],
  ])("says that a shell runs a script, and shows none of it: %s %s", (command, flag) => {
    const shown = `${command} ${flag} [a script, not shown]`;
    const script = "fetcher -su admin:pwFAKE https://a.test/x | srv";
    expect(shownMcpServer({ command, args: [flag, script, "pwFAKE"] })).toBe(shown);
    expect(shownMcpServer({ command: "env", args: ["A=pwFAKE", command, flag, script] })).toBe(
      `env A=[hidden] ${shown}`,
    );
  });

  it("shows of a command that is more than a program only the program", () => {
    expect(shownMcpCommand("API_TOKEN=pwFAKE srv")).toBe("API_TOKEN=[hidden]");
    expect(shownMcpCommand("srv --token pwFAKE")).toBe("srv [hidden]");
    expect(shownMcpCommand("/x/srv?token=pwFAKE")).toBe("[hidden]");
    expect(shownMcpCommand("srv\u001b[2K")).toBe("[hidden]");
    expect(shownMcpCommand("C:\\Program Files\\nodejs\\npx.cmd")).toBe(
      "C:\\Program Files\\nodejs\\npx.cmd",
    );
  });

  it.each([
    [
      "https://mcp.example.test/v1/mcp?team=pwFAKE",
      "https://mcp.example.test/v1/mcp?team=[hidden]",
    ],
    ["https://mcp.example.test/s/pwFAKE/mcp", "https://mcp.example.test/[hidden]/[hidden]/mcp"],
    ["http://localhost:3000/sse#pwFAKE", "http://localhost:3000/sse#[hidden]"],
    ["https://u:pwFAKE@mcp.example.test/sse", "https://[hidden]@mcp.example.test/sse"],
    ["https://u:pw?FAKE@mcp.example.test/sse", "https://[hidden]"],
    ["https://u:pw.x@FAKE/@mcp.example.test/sse", "https://[hidden]"],
    ["https://pw.x/FAKE@mcp.example.test/sse", "https://[hidden]"],
    ["https://pwFAKE", "https://[hidden]"],
    ["//u:pwFAKE@mcp.example.test", "[hidden]"],
  ])("shows of an address the host and the known parts of its path: %s", (url, shown) => {
    expect(shownMcpUrl(url)).toBe(shown);
  });

  it("is what the migration preview shows", () => {
    // The program or the host only: the arguments and the path can hold a key.
    expect(previewed({ command: "redis-cli", args: ["-a", "pwFAKE"] })).toContain(
      "stdio: redis-cli (",
    );
    expect(
      previewed({ command: "sh", args: ["-c", "fetcher -su a:pwFAKE https://a.test"] }),
    ).toContain("stdio: sh (");
    expect(previewed({ url: "https://mcp.example.test/pwFAKE/mcp" })).toContain(
      "http: https://mcp.example.test (",
    );
    const both = previewed({ command: "srv", args: ["-p", "$pwFAKE", "${TEAM:-pwFAKE}"] });
    expect(both).toContain("stdio: srv (");
    expect(both).not.toContain("pwFAKE");
  });
});

describe("the messages that show an MCP server", () => {
  it("omega mcp add, connect and list show no value of an option or an address; list --json keeps its fields and hides the values too", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-shown-list-"));
    const mcp = async (...args: string[]): Promise<string> => {
      let text = "";
      const stdout = (chunk: string): void => {
        text += chunk;
      };
      expect(await mcpCommand(args, { env: { OMEGA_HOME: home }, stdout })).toBe(0);
      return text;
    };
    try {
      const url = "https://u:pwFAKE@mcp.example.test/mcp?token=pwFAKE";
      const shown = "https://[hidden]@mcp.example.test/mcp?token=[hidden]";
      const args = ["-h", "db", "-a", "pwFAKE"];
      await mcp("add", "db", "redis-cli", "--", ...args);
      expect(await mcp("add", "a", "--url", url)).toContain(
        `Added remote MCP server 'a' → ${shown} (http,`,
      );
      expect(await mcp("connect", "--name", "b", "--url", url)).toContain(
        `Connected remote MCP server 'b' → ${shown} (http,`,
      );
      const list = await mcp("list");
      expect(list).toContain("• db  →  redis-cli -h [hidden] -a [hidden]   [gated]");
      expect(list).toContain(`• a  →  ${shown} (http)   [gated]`);
      expect(list).not.toContain("pwFAKE");
      expect(JSON.parse(await mcp("list", "--json")).servers).toMatchObject([
        { command: "redis-cli", args: ["-h", "db", "-a", "[redacted]"] },
        { url: "https://u:[redacted]@mcp.example.test/mcp?token=[redacted]" },
        { url: "https://u:[redacted]@mcp.example.test/mcp?token=[redacted]" },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("omega mcp test and a failure in chat show none either", () => {
    const probe = {
      transport: "stdio",
      connected: true,
      latencyMs: 1,
      toolCount: 0,
      toolNames: [],
    } as const;
    const server = { name: "db", command: "redis-cli", args: ["-a", "pwFAKE"] };
    expect(formatMcpTestReport(server, probe, "user", {})).toContain(
      "transport: stdio · redis-cli -a [hidden]\n",
    );
    const missing = classifyMcpFailure(
      { name: "s", placeholderEnvKeys: [], command: "TOKEN=pwFAKE srv" },
      "spawn x ENOENT",
      {},
    );
    expect(missing.headline).toContain('command "TOKEN=[hidden]" not found on PATH');
    const page = { name: "s", placeholderEnvKeys: [], url: "https://mcp.example.test/pwFAKE" };
    expect(
      classifyMcpFailure(page, "Unexpected token '<', \"<!doctype\" is not valid JSON", {})
        .headline,
    ).toContain("https://mcp.example.test answered, but not with MCP");
  });
});
