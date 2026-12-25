# {{title}}

## What it does

{{tagline}}

## Run it with no key

```bash
omega hub run {{id}}
```

Without the Omega command line, in this folder:

```bash
node main.ts
```

It lists the skills and checks their frontmatter. No model runs.

## How it works

Each skill folder under `skills/` contains a `SKILL.md` with a `name` and a `description`. This template reads and prints those fields; its test checks that the name matches the folder and the description has at least 20 characters. It makes no model calls.

In the Omega Agents SDK, `createOmegaAgent` reads skills only from the absolute directories the host passes in `skills.directories`; the `omega agents` command has no skills option. Valid skills are selected by name through `skills.use`, or all loaded names when `use` is omitted, and their instructions are included in the prompt. Descriptions are not a selection predicate in this loader.

The chat stored-skill loader is separate. Subject to directory trust, the session opt-out and tool policy, it admits skill/runbook records with a matching applied review, and active signed packs whose signatures verify. It indexes admitted names and descriptions; a model can request an entry's text by calling `load_skill` with its name. Text longer than 16,000 characters is truncated. Dropping a `SKILL.md` into `.omega/skills/` alone does not load it.

## Make it yours

Rename `skills/example-skill`, set `name` to the new folder name, write the steps, then record the run again:

```bash
omega hub check {{id}} --record
```
