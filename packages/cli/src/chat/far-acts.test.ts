/** The closed list of commands that publish something or change another computer: a chat asks before each of them. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { farAct, mayActFar } from "./far-acts.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { approvalOpeningIndex, approvalOptionsForRequest } from "./tui/components/approval-keys.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const ASKS: readonly (readonly [string, string])[] = [
  ["npm publish", "this publishes something (npm publish)"],
  ["npm publish --access public", "this publishes something (npm publish)"],
  ["npm --prefix packages/a publish", "this publishes something (npm publish)"],
  ["pnpm -r publish", "this publishes something (pnpm publish)"],
  ["pnpm --filter cart publish", "this publishes something (pnpm publish)"],
  ["yarn npm publish", "this publishes something (yarn npm publish)"],
  ["yarn workspace cart publish", "this publishes something (yarn workspace publish)"],
  ["yarn workspaces foreach -A npm publish", "this publishes something (yarn workspaces publish)"],
  ["npm unpublish cart@1.0.0", "this can delete something on another computer (npm unpublish)"],
  ["cargo publish", "this publishes something (cargo publish)"],
  ["gem push cart-1.0.gem", "this publishes something (gem push)"],
  ["twine upload dist/*", "this publishes something (twine upload)"],
  ["python3 -m twine upload dist/*", "this publishes something (twine upload)"],
  ["docker push me/shop", "this publishes something (docker push)"],
  ["docker buildx build --push -t me/shop .", "this publishes something (docker buildx build)"],
  [
    "gh repo delete me/shop --yes",
    "this can delete something on another computer (gh repo delete)",
  ],
  ["gh pr merge 5 --squash", "this can change things on another computer (gh pr merge)"],
  ["gh pr close 5", "this can change things on another computer (gh pr close)"],
  ["gh repo archive me/shop", "this can delete something on another computer (gh repo archive)"],
  ["gh workflow run deploy.yml", "this can change things on another computer (gh workflow run)"],
  ["gh release create v1 --notes 'first one'", "this publishes something (gh release create)"],
  [
    "gh release delete v1 --yes",
    "this can delete something on another computer (gh release delete)",
  ],
  [
    "terraform destroy -auto-approve",
    "this can delete something on another computer (terraform destroy)",
  ],
  [
    "terraform -chdir=infra apply -auto-approve",
    "this can change things on another computer (terraform apply)",
  ],
  [
    "kubectl delete namespace prod",
    "this can delete something on another computer (kubectl delete)",
  ],
  [
    "kubectl -n prod delete deployment cart",
    "this can delete something on another computer (kubectl delete)",
  ],
  ["kubectl apply -f k8s.yaml", "this can change things on another computer (kubectl apply)"],
  ["fly deploy", "this can change things on another computer (fly deploy)"],
  ["fly apps destroy shop", "this can delete something on another computer (fly apps destroy)"],
  ["vercel --prod", "this can change things on another computer (vercel to production)"],
  [
    "vercel deploy --prebuilt --prod",
    "this can change things on another computer (vercel to production)",
  ],
  [
    "npx --yes vercel@latest --prod",
    "this can change things on another computer (vercel to production)",
  ],
  ["pnpm vercel --prod", "this can change things on another computer (vercel to production)"],
  [
    "heroku apps:destroy shop --confirm shop",
    "this can delete something on another computer (heroku apps:destroy)",
  ],
  ["netlify deploy --prod", "this can change things on another computer (netlify deploy)"],
  ["npx wrangler deploy", "this can change things on another computer (wrangler deploy)"],
  ["railway up", "this can change things on another computer (railway up)"],
  ["supabase db push", "this can change things on another computer (supabase db push)"],
  [
    "firebase deploy --only hosting",
    "this can change things on another computer (firebase deploy)",
  ],
  // Data outside the project
  ['psql -c "drop table orders"', "this deletes data outside this project (psql)"],
  [
    'psql "postgresql://db.example.com/shop" -c "TRUNCATE orders"',
    "this deletes data outside this project (psql)",
  ],
  ["mysql -e 'select 1; drop database shop'", "this deletes data outside this project (mysql)"],
  [
    'psql -h prod.example.com -c "delete from orders"',
    "this can change things on another computer (psql on another host)",
  ],
  [
    'psql "postgres://me:x@prod.example.com/shop" -c "update orders set paid = true"',
    "this can change things on another computer (psql on another host)",
  ],
  [
    "mysql -hprod.example.com shop -e 'delete from orders'",
    "this can change things on another computer (mysql on another host)",
  ],
  [
    "docker --context prod compose up -d",
    "this can change things on another computer (docker on another host)",
  ],
  [
    'PGHOST=db.example.com psql -c "delete from orders"',
    "this can change things on another computer (psql on another host)",
  ],
  [
    'psql -d "host=db.example.com dbname=shop" -c "delete from orders"',
    "this can change things on another computer (psql on another host)",
  ],
  ["docker context use prod", "this can change things on another computer (docker context use)"],
  [
    "DOCKER_HOST=ssh://prod docker compose up -d",
    "this can change things on another computer (docker on another host)",
  ],
  [
    "docker -H tcp://10.0.0.5:2375 rm -f shop",
    "this can change things on another computer (docker on another host)",
  ],
  ["dropdb shop", "this deletes data outside this project (dropdb)"],
  ["mongosh --eval 'db.dropDatabase()'", "this deletes data outside this project (mongosh)"],
  ["redis-cli FLUSHALL", "this deletes data outside this project (redis-cli)"],
  ["docker system prune -af", "this deletes data outside this project (docker system prune)"],
  ["docker volume rm shop_db", "this deletes data outside this project (docker volume rm)"],
  // Wherever it stands in the line
  ["npm test && npm publish", "this publishes something (npm publish)"],
  ["cd packages/a; NODE_ENV=production npm publish", "this publishes something (npm publish)"],
  ["env CI=1 npm publish", "this publishes something (npm publish)"],
  ["bash -c 'npm publish'", "this publishes something (npm publish)"],
  ["echo $(npm publish)", "this publishes something (npm publish)"],
  ["/usr/local/bin/npm publish", "this publishes something (npm publish)"],
  ["npm.cmd publish", "this publishes something (npm publish)"],
  // Words that only look harmless
  ["npm publish # --dry-run", "this publishes something (npm publish)"],
  ["npm publish --tag '--dry-run'", "this publishes something (npm publish)"],
  ["npm publish --tag --dry-run", "this publishes something (npm publish)"],
  ["npm publish -- --dry-run", "this publishes something (npm publish)"],
  ["npm publish --dry-run=false", "this publishes something (npm publish)"],
  ["npm publish --dry-run && npm publish", "this publishes something (npm publish)"],
  ["gh release create v1 --notes 'see --dry-run'", "this publishes something (gh release create)"],
  [
    "kubectl delete pod cart --dry-run=none",
    "this can delete something on another computer (kubectl delete)",
  ],
];

const FREE = [
  "npm test",
  "npm run build",
  "npm publish --dry-run",
  "npm publish --provenance --dry-run",
  "npm publish --access public --dry-run",
  "cargo publish --allow-dirty --dry-run",
  "npm publish --help",
  "npm view publish",
  "npm pack",
  "npm run publish-docs",
  "docker build -t shop .",
  "docker pull node",
  "docker run --rm shop npm publish-check",
  "gh release list",
  "gh release view v1",
  "gh repo view",
  "gh pr create --title 'gh repo delete'",
  "terraform plan",
  "terraform plan -destroy",
  "terraform destroy -help",
  "kubectl get pods",
  "kubectl apply -f k8s.yaml --dry-run=client",
  "kubectl delete pod cart --dry-run=server",
  "kubectl delete --help",
  "fly status",
  "fly logs",
  "vercel",
  "vercel build --prod",
  "vercel env ls production",
  "vercel ls --prod",
  "heroku logs --tail",
  'psql -c "select 1"',
  'psql -c "select * from dropped_orders"',
  'psql -c "create table orders (id int)"',
  "redis-cli get cart",
  "docker ps",
  "docker volume ls",
  "docker image prune",
  "gh pr view 5",
  "gh pr checks 5",
  "gh workflow list",
  "gh run watch",
  "netlify deploy",
  "wrangler dev",
  "railway status",
  "firebase emulators:start",
  "supabase db diff",
  "echo 'npm publish'",
  'git commit -m "docs: npm publish; kubectl delete"',
  "grep -rn 'terraform destroy' docs",
  "cat <<'EOF' > notes.md\nnpm publish\nkubectl delete ns prod\nEOF",
];

/** The same commands in other spellings, behind other programs, and more commands of the list. Each has to ask. */
const ALSO_ASK: readonly string[] = [
  // The host of a database is no help
  'psql -h db.example.com -U me -c "drop table orders"',
  'mysql -h db.example.com -e "drop database shop"',
  "redis-cli -h db.example.com flushall",
  "dropdb -h db.example.com shop",
  // What a pipe or a here-document brings
  'echo "drop table orders" | psql shop',
  "psql shop <<'SQL'\ndrop table orders;\nSQL",
  'psql shop <<< "drop table orders"',
  "echo FLUSHALL | redis-cli",
  "printf 'drop database shop;' | mysql -h db.example.com",
  "mongosh shop <<'E'\ndb.dropDatabase()\nE",
  // A dry run that is none
  "npm publish --dry-run false",
  "npm publish --dry-run --no-dry-run",
  "npm publish --dry-run --dry-run=false",
  "kubectl delete ns prod --dry-run=client --dry-run=none",
  "npm publish pkg\\ --dry-run",
  "npx wrangler deploy --dry-run --no-dry-run",
  // Words that the shell puts together
  "npm pub''lish",
  "np\\m publish",
  "terraform dest''roy -auto-approve",
  "A=pub; npm ${A}lish",
  "npm publ",
  "npm unpub cart@1.0.0",
  // Started by another program
  "pnpm --filter web vercel --prod",
  "pnpm -C web vercel --prod",
  "pnpm --filter web exec wrangler deploy",
  "yarn workspace web vercel --prod",
  "npx -p vercel vercel --prod",
  "npm exec --package=vercel -- vercel --prod",
  "corepack pnpm publish",
  "volta run npm publish",
  "cross-env CI=1 npm publish",
  "op run -- npm publish",
  "doppler run -- terraform apply",
  "aws-vault exec prod -- terraform destroy",
  "dotenv -e .env.prod -- vercel --prod",
  'docker compose exec db psql -c "drop table orders"',
  "docker exec db dropdb shop",
  "docker exec -it db psql -c 'drop table orders'",
  "kubectl exec db -- psql -c 'drop table orders'",
  // A value is no command of vercel
  "vercel --cwd dev --prod",
  "vercel --scope build --prod",
  "vercel --prod=true",
  // More of the same acts
  "docker-compose push",
  "docker compose build --push",
  "docker buildx build -o type=registry -t me/shop .",
  "docker build --output=type=image,push=true .",
  "docker compose down -v",
  "docker-compose down --volumes",
  "heroku apps destroy shop",
  "mysqladmin drop shop",
  "wrangler pages deploy dist",
  "wrangler delete",
  "supabase functions deploy hello",
  "supabase db reset --linked",
  "helm upgrade shop ./chart",
  "helm uninstall shop",
  "pulumi up --yes",
  "pulumi destroy",
  "terragrunt run-all apply",
  "vercel rollback",
  "vercel remove shop --yes",
  "gh repo create me/shop --public --source=. --push",
  "gh repo edit --visibility public",
  "gh gist create notes.md",
  "gh api -X DELETE repos/me/shop",
  "gh api --method PUT repos/me/shop/pulls/5/merge",
  "uv publish",
  "poetry publish --build",
  "gh -R me/shop pr merge 5",
  "gh pr -R me/shop merge 5",
  "vercel -A dev --prod",
  "kubectl -v 6 delete ns prod",
  "docker exec -it -e X=1 db mysql -e 'drop database shop'",
  "docker compose exec -T -e PGPASSWORD=x db psql -c 'drop table orders'",
  "printf 'FLUSHALL\\n' | redis-cli",
  "heroku pg:psql -c 'drop table orders'",
  "cargo +nightly publish",
  "corepack npm publish",
  "pnpm recursive publish",
  "npx changeset publish",
  "npx lerna publish",
  "cdk deploy --all",
  "serverless deploy",
  "railway down",
];

/** The same programs in everyday work: they look, build, or work on this computer. */
const MUST_NOT_ASK: Readonly<Record<string, string>> = {
  wrangler:
    "dev, tail, whoami, d1 list, deploy --dry-run, pages dev, d1 execute shop --local --file a.sql",
  helm: "list, status shop, template ./chart, lint ./chart, repo update, upgrade shop ./chart --dry-run",
  pulumi: "preview, stack ls, config, logs",
  cdk: "synth, diff, ls",
  serverless: "offline, print, logs -f cart",
  changeset: ", add, status, version",
  uv: "sync, build, run pytest, pip list",
  poetry: "install, build, run pytest, publish --dry-run",
  yarn: "install, build, deploy-docs, workspace web build, npm info cart",
  firebase: "emulators:start, projects:list, login:list",
  fly: "status, logs, apps list, machine list, version",
  heroku: "logs --tail, ps, config, local, apps:info",
  vercel: ", dev, ls, env pull, env ls production, build --prod, logs, inspect shop.vercel.app",
  netlify: "dev, status, build, deploy, deploy --dir=dist",
  railway: "status, logs, run npm test, variables",
  supabase: "start, stop, status, db diff, db pull, db reset",
  npm: "publish --dry-run, --silent run publish, run publish, view publish, help publish, install vercel --prod, pack, version patch, install, ci, view shop versions, run deploy-check, test",
  pnpm: "publish --dry-run, pack, -r build, install",
  cargo: "publish --dry-run, build, test, package",
  gem: "build cart.gemspec, list",
  twine: "check dist/*",
  docker:
    "build -t shop ., build --pull -t shop ., build -o dist ., compose up -d, compose down, compose down --remove-orphans, compose exec db psql -l, exec -it -e X=1 db psql -c 'select 1', compose logs db, run --rm -it node npm --version, ps, images, pull node, run --rm shop, buildx build ., image prune, volume ls, context use default, context ls, --context prod ps, --context prod compose logs web, --context default compose up -d, --context desktop-linux compose up -d, -H tcp://localhost:2375 compose up -d, run --rm node sh -c 'npm test'",
  terraform: "init, plan, plan -destroy, validate, fmt, show, output",
  kubectl:
    "get pods, describe pod cart, logs cart, apply -f k8s.yaml --dry-run=client, config view, delete --help",
  gh: "api graphql -f query=x, repo create me/shop --private, gist list, pr view 5, pr checks 5, pr create --fill, pr list, pr diff 5, run list, run watch, release view v1, release list, repo view, repo clone me/shop, issue create --title x, workflow list, api repos/me/shop",
  psql: '-c "select 1", -h localhost -c "select dropped from t", -l, -f report.sql, -h localhost -c "delete from orders where id = 1", -h prod.example.com -c "select 1", postgres://first.last@localhost/shop -c "delete from orders"',
  "redis-cli": "get cart, keys *, ping",
};

describe("the closed list of commands that act far away", () => {
  it.each(Object.entries(MUST_NOT_ASK))("%s: everyday work does not ask", (program, all) => {
    const lines = all.split(", ").map((words) => `${program} ${words}`.trim());
    expect(lines.filter((line) => farAct(line) !== undefined)).toEqual([]);
    expect(
      lines.filter((line) => farAct(`cd shop && ${line} 2>&1 | tail -20`) !== undefined),
    ).toEqual([]);
  });

  it.each(ASKS)("asks about %s", (line, why) => {
    expect(mayActFar(line)).toBe(true);
    expect(farAct(line)).toBe(why);
  });

  it.each(FREE)("lets %s run as before", (line) => {
    expect(farAct(line)).toBeUndefined();
  });

  it.each(ALSO_ASK)("asks about %s", (line) => {
    expect(mayActFar(line)).toBe(true);
    // The gate reads with core's guard, which also follows variables.
    if (!line.includes("$")) expect(farAct(line)).toContain("this ");
  });

  it("asks about kill and pkill on macOS and Windows, but not for what the line started itself", () => {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      const spy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      try {
        for (const line of [
          "kill 4242",
          "kill -9 4242",
          "kill -s TERM 4242",
          "kill -9 -1",
          "kill -1",
          "kill -- -4242",
          "kill -TERM -- -4242",
          "kill -TERM -5",
          "kill $(lsof -ti:3000)",
          "lsof -ti:3000 | xargs kill",
          "PID=4242; kill $PID",
          "npm start & kill $! 4242",
          "kill '<unknown>'",
          "pkill -f node",
          "npm test; killall node",
        ])
          expect(farAct(line), `${platform} ${line}`).toBe(
            platform !== "linux"
              ? `this ends other programs (${/(?:pkill|killall|kill)/u.exec(line)![0]})`
              : undefined,
          );
        for (const line of [
          "echo kill 4242",
          "kill -l",
          "kill -0 $PID",
          "trap 'kill 0' EXIT; npm start",
          "npm start & npm run api & kill $(jobs -p)",
          'npm start & PIDS=$!; npm run api & PIDS="$PIDS $!"; kill $PIDS',
          "npm start & sleep 2; curl -s localhost:3000; kill $!",
          "npm start & sleep 2; kill -9 %1",
          "npm start & PID=$!; sleep 2; kill -s TERM $PID",
          "trap 'kill $PID' EXIT; npm start & PID=$!; sleep 1",
        ])
          expect(farAct(line), `${platform} ${line}`).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("asks when a line that names one of them was not read to its end", () => {
    expect(farAct("npm publish", { commands: [], unread: true })).toBe(
      "Omega cannot read everything this line will run",
    );
    expect(farAct("npm test", { commands: [], unread: true })).toBeUndefined();
  });
});

describe("the gate of a chat", () => {
  let root = "";
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-far-acts-")));
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const call = (tool: "terminal_exec" | "shell", line: string): ToolApprovalRequest => {
    const [command, ...args] = line.split(" ");
    return asBuiltInCall({
      id: `approval-${line}`,
      toolName: tool as ToolApprovalRequest["toolName"],
      callId: `call-${line}`,
      arguments: tool === "shell" ? { command: line } : { command: command!, args },
      reason: "test approval",
    });
  };
  /** A trusted folder with a fence, where low-risk commands run unasked. */
  const gate = (io: Partial<ChatCommandIo>, prefixes: readonly string[] = [], trusted = true) =>
    makeChatApproveTool(
      {
        stdout: { write: () => true },
        sessionToolApprovals: new SessionToolApprovals(),
        ...io,
      } as ChatCommandIo,
      true,
      new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
      false,
      () => prefixes,
      undefined,
      true,
      undefined,
      () => loadApprovalRules(root).rules,
      () => trusted,
    );

  it.each(["terminal_exec", "shell"] as const)(
    "asks each time through %s, in a trusted folder with a fence, and offers nothing but once",
    async (tool) => {
      const cards: ChatConfirmRequest[] = [];
      const approve = gate({
        confirm: async (request) => {
          cards.push(request);
          request.onApprovalScope?.("session");
          return true;
        },
      });
      for (const line of ["npm publish", "npm publish", "terraform destroy -auto-approve"])
        expect((await approve(call(tool, line))).approved).toBe(true);
      expect(cards).toHaveLength(3);
      for (const card of cards) {
        expect(card.factor).toBe("far_act");
        expect(card.grants).toEqual([]);
        expect(card.onApprovalScope).toBeUndefined();
        const shown = {
          id: "x",
          ...card,
          fromLocalGate: true,
          allowedDecisions: ["deny", "once"],
        } as const;
        const options = approvalOptionsForRequest(shown as never);
        expect(options[approvalOpeningIndex(options, shown as never)]).toBe("deny");
      }
      expect(cards[0]!.yes?.always).toBe("this publishes something (npm publish)");
      expect(cards[2]!.yes?.always).toBe(
        "this can delete something on another computer (terraform destroy)",
      );
    },
  );

  it.each(ALSO_ASK)("asks about this spelling at the gate itself: %s", async (line) => {
    const asked: string[] = [];
    const approve = gate({ confirm: async (card) => (asked.push(String(card.factor)), false) });
    expect((await approve(call("shell", line))).approved).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it("does not run what the person said no to", async () => {
    const approve = gate({ confirm: async () => false });
    expect((await approve(call("shell", "kubectl delete namespace prod"))).approved).toBe(false);
  });

  it("takes no prefix of /approve for a yes", async () => {
    let asked = 0;
    const approve = gate({ confirm: async () => ((asked += 1), false) }, ["npm publish", "npm"]);
    expect((await approve(call("terminal_exec", "npm publish"))).approved).toBe(false);
    expect(asked).toBe(1);
  });

  it('keeps an "always" that was saved earlier, for exactly that line and in a trusted folder', async () => {
    let asked = 0;
    const confirm = async () => ((asked += 1), false);
    saveApprovalRule({ workspaceRoot: root, pattern: "npm publish", sessionId: "s" });
    expect((await gate({ confirm })(call("terminal_exec", "npm publish"))).approved).toBe(true);
    expect(asked).toBe(0);
    for (const line of ["npm publish --access public", "pnpm publish"])
      expect((await gate({ confirm })(call("terminal_exec", line))).approved, line).toBe(false);
    expect(
      (await gate({ confirm }, [], false)(call("terminal_exec", "npm publish"))).approved,
    ).toBe(false);
    expect(asked).toBe(3);
  });

  it("follows a name that the line sets itself", async () => {
    let asked = 0;
    const approve = gate({ confirm: async () => ((asked += 1), false) });
    expect((await approve(call("shell", "ACT=publish; npm $ACT"))).approved).toBe(false);
    expect(asked).toBe(1);
  });

  it("lets a line end what it started itself on macOS and Windows, and asks about the rest", async () => {
    const asked: string[] = [];
    const approve = gate({
      confirm: async (card) => (asked.push(String(card.yes?.always)), false),
    });
    // A Windows machine has no shell to offer as a Mac.
    const own = process.platform;
    const spy = vi
      .spyOn(process, "platform", "get")
      .mockReturnValue(own === "linux" ? "darwin" : own);
    try {
      for (const line of [
        "npm start & kill $!",
        "npm run dev & PID=$!; sleep 3; kill $PID",
        'npm run dev & PID=$!; sleep 3; kill -9 "$PID"',
        "npm run dev & PID=$!; sleep 3; kill ${PID}",
        "trap 'kill $PID' EXIT; npm start & PID=$!; sleep 1",
      ]) {
        await approve(call("shell", line));
        expect(
          asked.filter((why) => why.includes("ends other programs")),
          line,
        ).toEqual([]);
      }
      for (const line of ["kill -9 -1", "npm start & kill $! 4242", "kill $(lsof -ti:3000)"]) {
        asked.length = 0;
        expect((await approve(call("shell", line))).approved, line).toBe(false);
        expect(asked, line).toHaveLength(1);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("lets everything else run unasked as before, a dry run too", async () => {
    const approve = gate({
      confirm: async () => {
        throw new Error("asked");
      },
    });
    for (const line of ["npm publish --dry-run", "terraform plan", "kubectl get pods", "npm test"])
      expect((await approve(call("terminal_exec", line))).approved, line).toBe(true);
  });

  it("changes nothing where nobody can answer", async () => {
    const approve = gate({ oneShot: true });
    expect((await approve(call("shell", "npm publish"))).approved).toBe(true);
  });
});
