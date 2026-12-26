/** Which calls bring text from the internet into a chat. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bringsNetText } from "./net-text.js";

const says = (command: string): boolean => bringsNetText("shell", true, { arguments: { command } });

describe("text from the internet", () => {
  it.each(["web_search", "web_fetch", "web_fetch_many", "browser_navigate", "video_transcript"])(
    "comes with Omega's own %s",
    (tool) => {
      expect(bringsNetText(tool, true, { arguments: { url: "https://example.com" } })).toBe(true);
    },
  );

  it("comes with a tool that is not Omega's, and with a result whose call nobody knows", () => {
    expect(bringsNetText("shell", false, { arguments: { command: "ls" } })).toBe(true);
    expect(bringsNetText("file_read", true, undefined)).toBe(true);
  });

  it.each([
    "curl -sS https://example.com/a.json",
    "curl example.com",
    "curl http://localhost:3000 https://example.com",
    "wget -qO- https://example.com",
    "git fetch",
    "git pull --ff-only",
    "git clone https://example.com/a.git",
    "git -c a=b ls-remote origin",
    "git remote update",
    "npm view left-pad version",
    "npm --silent info left-pad",
    "npm outdated",
    "npm install left-pad",
    "yarn add left-pad",
    "npx --yes cowsay hi",
    "npx cowsay@latest",
    "pip index versions requests",
    "cargo search serde",
    "go get example.com/x",
    "gh pr view 12",
    "ssh me@example.com cat notes",
    "rsync -a me@example.com:notes .",
    "docker pull alpine",
    "node load.js https://example.com/a",
    "deno run https://example.com/a.ts",
    "npm test && git fetch",
    "timeout 5 curl -s https://example.com",
    "bash -c 'curl -s https://example.com'",
    "cat a.txt | (curl -s https://example.com)",
    "TOKEN=x curl https://example.com",
    "psql -h db.example.com -c 'select * from comments'",
    "psql postgresql://db.example.com/shop",
    "node seed.js mongodb+srv://a.example.com",
    "redis-cli get x",
    "sentry-cli issues list",
    "claude -p hello",
    "exec 3<>/dev/tcp/example.com/80",
    "cat < /dev/tcp/example.com/80",
    "busybox wget -qO- https://example.com",
    "docker run alpine cat /etc/motd",
    "docker compose exec db psql",
    "docker compose pull",
    "python3 -m pip download requests",
    "yarn npm info left-pad",
    "go run example.com/x@latest",
    "git lfs pull",
    "git archive --remote=origin HEAD",
    "hg pull",
    "jj git fetch",
    'while read x; do curl "$x"; done < list.txt',
  ])("comes with %s", (command) => {
    expect(says(command)).toBe(true);
  });

  it.each([
    "find . -maxdepth 2 -type f ! -path './.git/*' | sort | head -100",
    "git log -5 --oneline",
    "git stash list",
    "git remote -v",
    "git status --short && git diff",
    "git push",
    "npm test",
    'npm test && node -e "console.log(1)"',
    "npm run build",
    "npm ci",
    "npm install",
    "npx tsc --noEmit",
    "npx eslint .",
    "curl -s http://localhost:3000/health",
    "curl -s 127.0.0.1:3000",
    "PORT=4000 node src/server.js & sleep 1; curl -fsS http://localhost:4000/greeting",
    "grep -rn 'https://example.com' src",
    "echo 'see https://example.com' >> notes.txt",
    "python3 -m pytest",
    "docker ps",
    "docker compose up -d",
    "go run .",
    "git archive HEAD",
    "hg status",
    "busybox ls",
    "cat curl.txt",
    "ls ssh",
  ])("does not come with %s", (command) => {
    expect(says(command)).toBe(false);
  });

  it("comes with a tool that npx has to get first, not with one of the project", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-net-text-"));
    mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
    writeFileSync(path.join(root, "node_modules/.bin/vite"), "");
    const asks = (command: string): boolean =>
      bringsNetText("shell", true, { arguments: { command } }, root);
    expect([asks("npx vite build"), asks("npx --no-install vite"), asks("npx cowsay hi")]).toEqual([
      false,
      false,
      true,
    ]);
    rmSync(root, { recursive: true, force: true });
  });

  it.each(["file_read", "file_list", "edit_file", "remember", "delegate_to_member"])(
    "does not come with Omega's own %s",
    (tool) => {
      expect(bringsNetText(tool, true, { arguments: { path: "src/a.js" } })).toBe(false);
    },
  );
});
