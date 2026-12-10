# Omega skills for coding agents

## What it does

Eight skills, one folder each with a `SKILL.md`, that a coding agent loads when it works on Omega code:

- `omega-core`: build, run and test Omega agents, switch model providers, test with no API key.
- `omega-integration-author`: add or document an integration with the conformance kit and a keyless example.
- `omega-migrate-from-genkit`, `-langchain`, `-langgraph`, `-mastra`, `-openai-agents`, `-vercel-ai-sdk`: port a project to Omega one working path at a time, with a keyless test for each port.

## Run it with no key

```bash
omega hub run omega-coding-skills
```

It lists the skills and checks each `SKILL.md`: the `name` equals its folder, the `description` says when to use it, and it carries a license. No model runs; a skill is files an agent reads.

## How it works

The files are the repository's `skills/` folder, so this entry and the skills cannot drift apart. `omega hub add omega-coding-skills` copies that folder into your project. With `--install` it runs `omega capability-packs inspect` and `plan` on it and prints the gated `install` command; installing stays your decision.

Point your coding agent at the folder it copied: Claude Code reads skills from `.claude/skills/`, and the [skills guide](https://github.com/future-agi/omega/blob/dev/docs/public-docs/integrations/tools/skills.md) covers the others.

## Make it yours

Start a skill of your own from the skill template, then record its run:

```bash
omega hub new my-skill --kind skill --author <your-github-handle>
omega hub check my-skill --record
```
