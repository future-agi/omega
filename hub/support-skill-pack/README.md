# A support skill pack

## What it does

A skill pack is a folder of `SKILL.md` files an agent loads when a task matches. This one holds a store's support policy as three skills: refunds (30 days, then store credit), escalations (hand over when the customer asks or is upset) and closing a ticket. You get a policy you can read, review in a pull request and change without touching code.

## Run it with no key

```bash
omega hub run support-skill-pack
```

Without the Omega command line, in this folder:

```bash
node main.ts
```

It reads each `SKILL.md`, checks that the name matches the folder and that a description and version exist, and prints the pack. No model runs.

It prints:

```text
3 skills in the pack
- close-ticket v1.2.0: Close a support ticket with a short summary the customer can keep. (triggers: close,...
- escalations v1.2.0: Hand a conversation to a person when the customer asks or is upset.
- refunds v1.2.0: Decide refund requests under the store's refund policy. (triggers: refund, money back; to...
```

## How it works

- `skills/<name>/SKILL.md` is one skill: frontmatter (`name`, `description`, `version`, optional `triggers` and `allowed-tools`) and the steps in Markdown.
- `main.ts` reads and checks the pack the way `omega capability-packs inspect` does.
- `main.test.ts` is the keyless test CI runs.

## Make it yours

- Edit the numbers in `skills/refunds/SKILL.md` to match your policy.
- Add a folder with a new `SKILL.md`; the folder name must equal `name`.
- Install the pack into a project with `omega hub add support-skill-pack --install`.

After a change, run the test and record the demo again:

```bash
omega hub check support-skill-pack --record
```
