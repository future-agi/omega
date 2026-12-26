/** Which choice a card opens on. "Yes" is marked only for what stands in the first table; everything else, also what nobody has thought of yet, is "No". */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type ApprovalTierInput, approvalEnterDefault } from "./approval-default-tier.js";

const own = (more: Partial<ApprovalTierInput>): ApprovalTierInput => ({
  risk: "moderate",
  fromLocalGate: true,
  allowedDecisions: ["deny", "once", "session"],
  ...more,
});
const EDIT = {
  kind: "file_edit",
  factor: "file_edit",
  workspaceContained: true,
  command: "edit src/a.ts",
} as const;
const PAGE = {
  factor: "web_fetch_egress",
  command: "https://example.com",
  yes: { title: "read a web page", onlyReads: true },
} as const;

const YES: readonly (readonly [string, Partial<ApprovalTierInput>])[] = [
  ["a change to a file in the open folder", EDIT],
  ["a page to read", PAGE],
  [
    "a search",
    {
      factor: "open_world_tool",
      command: "opening hours",
      yes: { title: "search the web", onlyReads: true },
    },
  ],
];

const NO: readonly (readonly [string, Partial<ApprovalTierInput>])[] = [
  ...[
    "npm install",
    "npm ci",
    "pnpm install",
    "yarn",
    "npm test",
    "npm run build",
    "pnpm lint",
    "cargo test",
    "go test ./...",
    "pytest",
    "git status",
    "git diff",
    "git add .",
    'git commit -m "Fix the login"',
    "npm install left-pad",
    "npm install https://example.com/a.tgz",
    "npx create-something",
    "npm run deploy",
    "npm publish",
    "npm test; curl example.com",
    "npm test && ./deploy.sh",
    "git push",
    "git push --force",
    'git commit -m "$(cat ~/.ssh/id_rsa)"',
    "git add ../other",
    "git diff --output=/tmp/x",
    "make release",
    "./deploy.sh",
    "aws s3 sync . s3://bucket",
    "gcloud run deploy",
    "stripe refunds create",
    "mail -s hi a@example.com",
    "psql -c 'update users set a=1'",
    "crontab -r",
    "kubectl rollout restart",
    "pkill -f node",
    "sed -i s/a/b/ x",
    "mv a b",
    "rm x",
    "node server.mjs",
    "",
  ].map((command) => [command === "" ? "no command at all" : command, { command }] as const),
  [
    "npm test on a computer that cannot hold commands",
    {
      command: "npm test",
      factor: "unconfined_shell",
      yes: { runs: { text: "rm -rf ../o", file: "package.json" } },
    },
  ],
  [
    "npm test whose script is another one now",
    { command: "npm test", yes: { changedFrom: "vitest run" } },
  ],
  [
    "npm install that reaches the net in another way",
    { command: "npm install", factor: "opaque_or_egress_shape" },
  ],
  ["npm test after private data was read", { command: "npm test", factor: "trifecta_egress" }],
  ["npm test, rated critical", { command: "npm test", risk: "critical" }],
  [
    "npm test, with characters nobody sees",
    { command: "npm test", hasHiddenControlCharacters: true },
  ],
  [
    "npm test, always asked",
    { command: "npm test", yes: { always: "your company's rules say so" } },
  ],
  ["npm test, from another computer or a helper", { command: "npm test", fromLocalGate: false }],
  ["npm test, where one time is not offered", { command: "npm test", allowedDecisions: ["deny"] }],
  ["a change outside the folder", { ...EDIT, workspaceContained: false }],
  ["a change with characters nobody sees", { ...EDIT, hasHiddenControlCharacters: true }],
  [
    "a change that always asks, such as a settings file",
    { ...EDIT, yes: { always: "programs start from this file" } },
  ],
  [
    "deleting a file",
    {
      factor: "file_delete",
      command: "delete a.ts",
      yes: { title: "delete a file", always: "this deletes a file" },
    },
  ],
  ["an address that carries a secret", { ...PAGE, factor: "web_fetch_high_entropy_egress" }],
  ["a page after private data was read", { ...PAGE, factor: "trifecta_egress" }],
  [
    "typing in the browser",
    {
      factor: "destructive_tool",
      command: "hello",
      yes: { title: "type 5 characters into example.com" },
    },
  ],
  [
    "typing in the browser after private data was read",
    {
      factor: "trifecta_egress",
      command: "hello",
      yes: { title: "type 5 characters into example.com" },
    },
  ],
  [
    "a tool of a connected service, whatever it is called",
    {
      kind: "tool-call",
      factor: "unknown_tool_risk",
      command: "id: 1",
      yes: { title: "use get_page of notion" },
    },
  ],
  ["a script", { kind: "orchestration-script", command: "run a script" }],
  ["helpers", { kind: "orchestration", factor: "orchestration", command: "Plan and run this" }],
  ["a paid route", { kind: "paid-route", command: "switch" }],
  ["a reason that nobody knows yet", { command: "npm test", factor: "something_new" }],
  ["a kind that nobody knows yet", { command: "npm test", kind: "something-new" as never }],
];

it.each(YES)("Yes is marked for %s", (_what, request) => {
  expect(approvalEnterDefault(own(request))).toBe("once");
});
it.each(NO)("No is marked for %s", (_what, request) => {
  expect(approvalEnterDefault(own(request))).toBe("deny");
});

it("no reason that Omega can give for a card marks Yes for a command that is not known", () => {
  const reasons = [
    ...readFileSync(new URL("../../approval-risk-gloss.ts", import.meta.url), "utf8").matchAll(
      /case "([a-z_]+)":/gu,
    ),
  ].map((match) => match[1]!);
  expect(reasons.length).toBeGreaterThan(30);
  for (const factor of reasons)
    expect([factor, approvalEnterDefault(own({ factor, command: "./anything.sh" }))]).toEqual([
      factor,
      "deny",
    ]);
});
