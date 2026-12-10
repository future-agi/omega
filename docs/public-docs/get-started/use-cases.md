# What you can build
<!-- page: type=landing status=ready -->

Pick what you want to build. Each row links the page that builds it and the example CI runs for it with no API key. New to Omega? Start with [Build a chatbot that remembers](../tutorials/chatbot-with-memory.md). To run an example yourself, set up a checkout first: [Installation](installation.md).

## Agents that work together

| If you want to build | Read | Tested example |
| --- | --- | --- |
| A supervisor that hands work to specialist agents | [Build a supervisor with specialist agents](../tutorials/supervisor-team.md) | [supervisor-team](../../../examples/docs/tutorials/supervisor-team/checkpoints.test.ts) |
| A plan that runs, checks its result and revises itself | [Plan, execute and check](../tutorials/plan-and-execute.md) | [plan-and-execute](../../../examples/docs/tutorials/plan-and-execute/checkpoints.test.ts) |
| Agents that run in a fixed order, each on the last one's output | [Workflow patterns](../concepts/workflow-patterns.md) | [Planner, solver, verifier team](../../../examples/cookbook/46-planner-solver-verifier-team/README.md) |
| Research split across agents that work in parallel | [Fan out research](../how-to/multi-agent/fan-out-research.md) | [fan-out-research](../../../examples/docs/how-to/multi-agent/hma1/fan-out-research.test.ts) |
| A support desk that routes and hands off conversations | [Build a support desk](../tutorials/support-desk.md) | [support-desk](../../../examples/docs/tutorials/support-desk/checkpoints.test.ts) |
| A research brief that keeps only the claims its sources support | [Build a research assistant](../tutorials/research-assistant.md) | [research-assistant](../../../examples/docs/tutorials/research-assistant/checkpoints.test.ts) |
| A coding agent that fixes a failing test under your approval policy | [Build a governed coding agent](../tutorials/coding-agent.md) | [coding-agent](../../../examples/docs/tutorials/coding-agent/checkpoints.test.ts) |
| A project changed from the terminal, with approvals and a team of agents | [Work with the terminal agent](../tutorials/terminal-agent.md) | [terminal-agent](../../../examples/docs/tutorials/terminal-agent/checkpoints.test.ts) |

## Knowledge and data

| If you want to build | Read | Tested example |
| --- | --- | --- |
| A chatbot that remembers each user | [Build a chatbot that remembers](../tutorials/chatbot-with-memory.md) | [chatbot-with-memory](../../../examples/docs/tutorials/chatbot-with-memory/checkpoints.test.ts) |
| Answers from your own documents | [Answer questions over your documents](../tutorials/document-qa.md) | [document-qa](../../../examples/docs/tutorials/document-qa/checkpoints.test.ts) |
| Structured data from a pile of documents | [Extract structured data from a pile of documents](../tutorials/extract-documents.md) | [extract-documents](../../../examples/docs/tutorials/extract-documents/checkpoints.test.ts) |
| A nightly feedback digest that stops for a person when it must | [Summarize a week of feedback](../tutorials/summarize-feedback.md) | [summarize-feedback](../../../examples/docs/tutorials/summarize-feedback/checkpoints.test.ts) |
| An agent that answers questions with SQL | [Build a SQL analyst](../tutorials/sql-analyst.md) | [sql-analyst](../../../examples/docs/tutorials/sql-analyst/checkpoints.test.ts) |
| An analyst that charts a CSV | [Build a data analyst that charts a CSV](../tutorials/data-analyst.md) | [data-analyst](../../../examples/docs/tutorials/data-analyst/checkpoints.test.ts) |

## Tools and people

| If you want to build | Read | Tested example |
| --- | --- | --- |
| A workflow that waits for a person's sign-off, even hours later | [Build an approval workflow](../tutorials/approval-workflow.md) | [approval-workflow](../../../examples/docs/tutorials/approval-workflow/checkpoints.test.ts) |
| An inbox assistant that asks before it sends | [Build an inbox assistant that asks before it sends](../tutorials/inbox-assistant.md) | [inbox-assistant](../../../examples/docs/tutorials/inbox-assistant/checkpoints.test.ts) |
| An agent with skills, keeping only the ones that help | [Give an agent skills, and keep only the ones that help](../tutorials/agent-skills.md) | [agent-skills](../../../examples/docs/tutorials/agent-skills/checkpoints.test.ts) |
| An agent that browses only the sites you allow | [Browse the web inside an allow-list](../tutorials/browse-the-web.md) | [browse-the-web](../../../examples/docs/tutorials/browse-the-web/checkpoints.test.ts) |
| An agent that operates a desktop app | [Operate a desktop app with an agent](../tutorials/computer-use.md) | [computer-use](../../../examples/docs/tutorials/computer-use/checkpoints.test.ts) |
| A web chat app that streams its replies | [Build a web chat app](../tutorials/web-chat-app.md) | [web-chat-app](../../../examples/docs/tutorials/web-chat-app/checkpoints.test.ts) |
| A voice agent | [Build a voice agent](../tutorials/voice-agent.md) | [voice-agent](../../../examples/docs/tutorials/voice-agent/checkpoints.test.ts) |
| A bot in Slack or WhatsApp | [Put an agent in Slack or WhatsApp](../how-to/deploy/put-an-agent-in-slack-or-whatsapp.md) | [Slack and WhatsApp handlers](../../../examples/cookbook/63-slack-and-whatsapp-handlers/README.md) |
| An agent that runs on a schedule | [Schedule a nightly agent](../how-to/workflows/schedule-a-nightly-agent.md) | [Nightly scheduled agent](../../../examples/cookbook/41-nightly-scheduled-agent/README.md) |
| Your tools, served to any MCP client | [Serve tools over MCP](../integrations/tools/mcp-server.md) | [mcp-server](../../../examples/docs/integrations/tools/it1/mcp/serve/serve.test.ts) |

## Production

| If you want to build | Read | Tested example |
| --- | --- | --- |
| Guardrails, call limits and a reviewer who edits a tool call | [Guard a support agent](../tutorials/guard-a-support-agent.md) | [guard-a-support-agent](../../../examples/docs/tutorials/guard-a-support-agent/checkpoints.test.ts) |
| Evals, a spend cap and a release gate for an agent | [Ship to production](../tutorials/ship-to-production.md) | [ship-to-production](../../../examples/docs/tutorials/ship-to-production/checkpoints.test.ts) |
| An agent, team or skill that others can run, check and reuse | [Share your agent, team or skill](../tutorials/share-your-agent.md) | [share-your-agent](../../../examples/docs/tutorials/share-your-agent/checkpoints.test.ts) |

## Start from a finished one

The [Omega Hub](../showcases/community.md) holds apps, agents, teams, skills, plugins and workflows you can copy and run with no key. `omega hub list` shows them and `omega hub run <id>` runs one; [Use the Omega Hub](../how-to/tools/use-the-omega-hub.md) walks through it.

## Coming from another framework

Each guide maps the other framework's concepts to Omega and ports a working agent.

<!-- cards cols=2 -->
- [From LangChain](migrate/from-langchain.md): LangChain.js and Deep Agents, side by side with Omega.
- [From LangGraph](migrate/from-langgraph.md): a LangGraph.js graph as an Omega workflow.
- [From the OpenAI Agents SDK](migrate/from-openai-agents-sdk.md): agents, tools and handoffs; most code maps line for line.
- [From Mastra](migrate/from-mastra.md): a Mastra project, one working path at a time.
- [From the Vercel AI SDK](migrate/from-vercel-ai-sdk.md): the server side of an AI SDK app, one route at a time.
- [From Genkit](migrate/from-genkit.md): tools, flows and agents from a Genkit app.
- [From CrewAI](migrate/from-crewai.md): agents, tasks, crews and flows.
- [Memory from Mem0](migrate/memory-from-mem0-and-others.md): move the data, then check that each user's memories stay theirs.
- [Memory from Zep, Letta and others](migrate/memory-from-zep-letta-and-others.md): port each product's memory calls to Omega memory stores.
<!-- /cards -->
