# Omega Hub
<!-- page: type=landing status=ready -->

Follow the [Omega Hub](../how-to/tools/use-the-omega-hub.md) guide to find approved registry entries. Every uploaded version goes through automated checks and maintainer review. To list the same registry from the CLI, use `omega hub list --registry https://api.futureagi.com/omega-hub/v1`, or the `--registry` URL an entry page's commands show when the catalog uses another registry. Use `omega hub list --local` for the checkout catalog.

## Choose where to start

| You want to | Read | Tested example |
| --- | --- | --- |
| Find an entry, copy it and run it with no key, then with yours | [Use the Omega Hub](../how-to/tools/use-the-omega-hub.md) | [hub.test.ts](../../../examples/docs/how-to/tools/hub/hub.test.ts) |
| Package a team and publish it to the Hub | [Share your agent, team or skill](../tutorials/share-your-agent.md) | [checkpoints.test.ts](../../../examples/docs/tutorials/share-your-agent/checkpoints.test.ts) |
| Install a plugin entry's server | [Install a plugin](../how-to/tools/install-a-plugin.md) | [install-a-plugin.test.ts](../../../examples/docs/how-to/tools/ht1/install-a-plugin.test.ts) |
| Load a skill entry into an agent | [Skills](../integrations/tools/skills.md) | [cli.test.ts](../../../examples/docs/integrations/tools/it1/skills/cli.test.ts) |

## What is on the Hub

| Kind | What it is |
| --- | --- |
| App | Something with a user surface: a web page, a voice line, a chat bot |
| Agent | One agent with tools, memory and guards |
| Team | Several agents: a supervisor, a society, a task tree |
| Skill | `SKILL.md` folders a coding agent or an Omega agent loads |
| Plugin | An `omega.plugin.json` and the MCP server it declares |
| MCP server | A server that gives tools over MCP, or a client that connects one |
| Workflow | Workflows: sagas, gates, nightly jobs, pipelines |

[A café chat page](../../../hub/cafe-chat-page/README.md) and [Omega skills for coding agents](../../../hub/omega-coding-skills/README.md).

Every entry runs keyless, ships a recording of that run that CI compares with a fresh run, and names the keys a live run reads, not their values.

## Use an entry

[Use the Omega Hub](../how-to/tools/use-the-omega-hub.md) covers each step.

<!-- verified-by: examples/docs/how-to/tools/hub/hub.test.ts -->
```bash
omega hub show cafe-chat-page
omega hub add cafe-chat-page
omega hub run cafe-chat-page
```

## Add yours

Scaffold an entry, put files in it, record its keyless run, and open a pull request. [Share your agent, team or skill](../tutorials/share-your-agent.md) does it for a team; [hub/README.md](../../../hub/README.md) is the contributor guide.

<!-- verified-by: examples/docs/how-to/tools/hub/hub-publish.test.ts -->
```bash
omega hub new my-entry --kind agent --author your-account
omega hub check my-entry --record
```

`omega hub check` is what CI runs, plus two rules: one community entry per pull request, opened by its author. A maintainer reviews every entry. Rather not? Post in [Show and tell](https://github.com/future-agi/omega/discussions/categories/show-and-tell) and tick "Add it to the Hub for me".

## Likes and discussion

Each merged entry gets one Discussion in the repository's Hub category. A thumbs-up on it is a like, and its comments are the entry's discussion. The site counts likes from GitHub when built, and shows no number when it cannot read them.

## Add the badge

Add to your entry's or project's README. Not run by CI:

```text
[![Run it on Omega Hub](https://img.shields.io/badge/Omega%20Hub-run%20it-6d5dfc)](https://docs.futureagi.com/hub/<id>)
```

Tag your repository with the topic `built-with-omega`.

## Limits

> [!WARNING]
> **Limits.**
> - Checkout-backed Hub entries use workspace imports: run them from a built checkout, or adapt those imports in your project to the package names in Installation. Registry `omega hub add hub:<publisher>/<name>@<version>` needs no checkout; `omega hub run` still needs one. [Installation](../get-started/installation.md)
> - Show and tell and Hub pull requests target the public `future-agi/omega` repository, and `--from github:...` downloads it without credentials. When building the site offline or without GitHub API access, the site shows no like counts.
> - CI runs each entry's keyless path. The models an entry lists for live runs are the ones its code is for; the site says "checked live" only for a model someone ran with `omega hub check <id> --live <model> --stamp`.
> - Entry code runs with your permissions: read a skill or a plugin before you install it. [Skills](../integrations/tools/skills.md#limits), [Plugins and capability packs](../integrations/plugins-and-packs.md)
