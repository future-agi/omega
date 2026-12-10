# How-to guides
<!-- page: type=landing status=ready -->

Short guides that each do one task end to end, with a tested example you can run from a checkout. Start from what you want to do; the component pages hold every option.

## Choose a guide

| If you want | Read | Tested example |
| --- | --- | --- |
| An agent kept as a file, checked in CI | [Define an agent in files](agents/define-an-agent-in-files.md) | [Cookbook 03](../../../examples/cookbook/03-cli-spec-agent/README.md) |
| A chat that remembers earlier turns | [Continue a conversation](agents/continue-a-conversation.md) | [continue-a-conversation.ts](../../../examples/docs/how-to/agents/ha/continue-a-conversation.ts) |
| A hard cap on what a run may spend | [Cap spend](models/cap-spend.md) | [Cookbook 09](../../../examples/cookbook/09-budget-capped-agent/README.md) |
| A person to approve risky tool calls | [Require approval](tools/require-approval.md) | [Cookbook 12](../../../examples/cookbook/12-approval-gated-ops-agent/README.md) |
| Answers grounded in your documents | [Answer questions over documents](memory/answer-questions-over-documents.md) | [Cookbook 26](../../../examples/cookbook/26-document-qa-rag/README.md) |
| Save and load workflow checkpoints | [Resume after a crash](workflows/resume-after-a-crash.md) | [Cookbook 39](../../../examples/cookbook/39-crash-safe-workflow/README.md) |
| Requests split among specialist agents | [Route tickets to specialist agents](multi-agent/route-to-specialists.md) | [Cookbook 36](../../../examples/cookbook/36-support-ticket-router/README.md) |
| A CI job that fails when quality drops | [Gate a release in CI](production/gate-a-release-in-ci.md) | [Cookbook 54](../../../examples/cookbook/54-ci-release-gate/README.md) |
| An agent that answers in Slack or WhatsApp | [Put an agent in Slack or WhatsApp](deploy/put-an-agent-in-slack-or-whatsapp.md) | [Cookbook 63](../../../examples/cookbook/63-slack-and-whatsapp-handlers/README.md) |

## All guides

Every guide, grouped by area. Type in the box to filter by area, title or outcome.

<!-- table: filter -->
| Area | Guide | What you get |
| --- | --- | --- |
| Agents | [Define an agent in files](agents/define-an-agent-in-files.md) | Keep an agent as JSON spec files, and validate, run and gate them from the CLI |
| Agents | [Define agents in Markdown](agents/define-agents-in-markdown.md) | Write an agent as one Markdown file with YAML frontmatter, and load a folder of them |
| Agents | [Build an agent from a brief](agents/build-an-agent-from-a-brief.md) | Turn one paragraph into a runnable app with a first-run eval suite and a readiness verdict |
| Agents | [Run a personal agent](agents/run-a-personal-agent.md) | Give an agent sandboxed files and a terminal, and read its process health |
| Agents | [Continue a conversation](agents/continue-a-conversation.md) | Carry a conversation across requests and restarts |
| Agents | [Keep a conversation across harness turns](agents/keep-a-conversation-across-harness-turns.md) | Pass the transcript as `history` so each harness task sees the turns before it |
| Agents | [Limit turns and tool calls](agents/limit-turns-and-tool-calls.md) | Stop a run after a number of tool turns or tool calls, and read which limit ended it |
| Agents | [Cancel a run](agents/cancel-a-run.md) | Stop a run from a stop button or a deadline |
| Agents | [Read token usage](agents/read-token-usage.md) | Read each run's tokens and cost, and total them across runs |
| Agents | [Verify before you answer](agents/verify-before-you-answer.md) | Accept an answer only with two independent sources, and grade it against a hidden reference |
| Agents | [Stop a stuck loop](agents/stop-a-stuck-loop.md) | Warn an agent that repeats a failing call, and end the run if it keeps looping |
| Observability | [Trace your own functions](observability/trace-your-own-functions.md) | Record spans for your functions and an OpenAI-style client in process, with no server |
| Models | [Switch providers](models/switch-providers.md) | Move an agent between vendors without changing its code |
| Models | [Use a local model](models/use-a-local-model.md) | Point an agent at Ollama, LM Studio or vLLM |
| Models | [Use Vertex AI](models/use-vertex-ai.md) | Run on Gemini through Vertex AI with a service account |
| Models | [Use an open model on Vertex AI](models/use-open-models-on-vertex-ai.md) | Run on GLM or another Model Garden open model, in a region, under a dollar cap |
| Models | [Run the cookbook on your provider](models/run-the-cookbook-on-your-provider.md) | Run most cookbook recipes on any supported vendor or a local server with one variable |
| Models | [Fall back between models](models/fall-back-between-models.md) | Route to a backup model when the primary fails |
| Models | [Retry failed model calls](models/retry-failed-model-calls.md) | Retry transient provider errors |
| Models | [Cap spend](models/cap-spend.md) | Put a hard dollar or token cap on a run |
| Models | [Set model parameters](models/set-model-parameters.md) | Set temperature, the output limit and reasoning effort, and check what the vendor receives |
| Models | [Version prompts](models/version-prompts.md) | Version prompts and roll one back |
| Models | [Write a custom provider](models/write-a-custom-provider.md) | Wrap your own model endpoint and certify it |
| Models | [Stream tokens](models/stream-tokens.md) | Stream tokens and tool events to a terminal or a UI |
| Models | [Get typed JSON](models/get-typed-json.md) | Get schema-checked JSON back from a run |
| Models | [Send images and files](models/send-images-and-files.md) | Send an image or a file to a model |
| Models | [Work with message lists](models/work-with-message-lists.md) | Filter, merge, convert and count a message list |
| Tools and safety | [Define a validated tool](tools/define-a-validated-tool.md) | Write a tool whose input the runtime validates |
| Tools and safety | [Handle a failing tool](tools/handle-a-failing-tool.md) | Let the model recover from a tool that throws |
| Tools and safety | [Require approval](tools/require-approval.md) | Make a person approve a risky tool call |
| Tools and safety | [Keep approvals across restarts](tools/keep-approvals-across-restarts.md) | Keep pending approvals in a file-backed inbox |
| Tools and safety | [Deny tools by default](tools/deny-tools-by-default.md) | Allow only the tools you list |
| Tools and safety | [Call a REST API](tools/call-a-rest-api.md) | Turn an OpenAPI document into tools |
| Tools and safety | [Connect an MCP server](tools/connect-an-mcp-server.md) | Mount an MCP server behind an allowlist |
| Tools and safety | [Run commands in a sandbox](tools/run-commands-in-a-sandbox.md) | Run shell commands in a local or Docker sandbox |
| Tools and safety | [Give an agent a computer](tools/give-an-agent-a-computer.md) | Run an agent in a sandboxed desktop and review what it did |
| Tools and safety | [Keep a shell session](tools/keep-a-shell-session.md) | Carry the directory and exports from one shell call to the next |
| Tools and safety | [Let an agent edit code safely](tools/let-an-agent-edit-code-safely.md) | Give a coding agent write access under governance |
| Tools and safety | [Audit every tool call](tools/audit-every-tool-call.md) | Keep a least-privilege audit trail of tool calls |
| Tools and safety | [Trial a tool before trusting it](tools/trial-a-tool-before-trusting-it.md) | Measure a new tool before you admit it |
| Tools and safety | [Run read-only tools in parallel](tools/run-read-only-tools-in-parallel.md) | Fan out read-only tool calls safely |
| Tools and safety | [Package and sign a skill](tools/package-and-sign-a-skill.md) | Package a skill, sign it, and admit only signed skills |
| Tools and safety | [Install a plugin](tools/install-a-plugin.md) | Add, verify and enable a plugin from the CLI |
| Tools and safety | [Moderate inputs and outputs](tools/moderate-inputs-and-outputs.md) | Check text with a moderation model and replace, refuse or flag it |
| Memory | [Remember a conversation](memory/remember-a-conversation.md) | Capture a live chat or [import a transcript with session and turn positions](../memory/ingestion.md#import-a-positioned-conversation) |
| Memory | [Remember a user](memory/remember-a-user.md) | Keep a user profile that survives sessions |
| Memory | [Isolate tenants](memory/isolate-tenants.md) | Keep each tenant's memory separate |
| Memory | [Answer questions over documents](memory/answer-questions-over-documents.md) | Ingest PDF, HTML or CSV files and answer with citations |
| Memory | [Index a website or database](memory/index-a-website-or-database.md) | Crawl a site or ingest database rows |
| Memory | [Extract a knowledge graph](memory/extract-a-knowledge-graph.md) | Pull entities and relations into a graph |
| Memory | [Explain a recall](memory/explain-a-recall.md) | Show why a memory was recalled |
| Memory | [Erase a user's data](memory/erase-a-users-data.md) | Delete a user's data and check that it is gone |
| Memory | [Store only verified claims](memory/store-only-verified-claims.md) | Accept a memory only with evidence |
| Memory | [Expire stale facts](memory/expire-stale-facts.md) | Query memory as of a date, and expire old lessons |
| Memory | [Review team memory](memory/review-team-memory.md) | Share memory across a team, with a review step |
| Memory | [Keep secrets out of memory](memory/keep-secrets-out-of-memory.md) | Screen notes for recognized secret patterns |
| Memory | [Move memory between backends](memory/move-memory-between-backends.md) | Export and import memory, and bring your own backend |
| Memory | [Serve memory over HTTP](memory/serve-memory-over-http.md) | Put a memory store behind HTTP and use it from another process |
| Memory | [Use Omega memory as a LangGraph store](memory/use-omega-as-a-langgraph-store.md) | Use Omega's authenticated agent-server store through the Python LangGraph adapter |
| Memory | [Walk through the memory journey](memory/walk-through-the-memory-journey.md) | Ingest, recall, reopen, erase and verify in one script |
| Retrieval | [Load a folder of files](retrieval/load-a-folder-of-files.md) | Load every supported file in a local folder, with file metadata and a report of what was skipped |
| Workflows and durability | [Pause for human approval](workflows/pause-for-human-approval.md) | Build a workflow that waits for a person to approve |
| Workflows and durability | [Wait for a reply](workflows/wait-for-a-reply.md) | Pause for a customer's reply, then resume |
| Workflows and durability | [Resume after a crash](workflows/resume-after-a-crash.md) | Persist a workflow and resume it |
| Workflows and durability | [Keep workflow state on a thread](workflows/keep-workflow-state-on-a-thread.md) | Save every round under a thread id, continue the thread, and read its state and history |
| Workflows and durability | [Save checkpoints to your own store](workflows/save-checkpoints-to-your-own-store.md) | Save each workflow checkpoint where you choose, and resume from it |
| Workflows and durability | [Encrypt checkpoints at rest](workflows/encrypt-checkpoints-at-rest.md) | Seal stored workflow runs with AES-256-GCM and rotate the key |
| Workflows and durability | [Fork a run from a checkpoint](workflows/fork-a-run-from-a-checkpoint.md) | Start a new run from an earlier checkpoint |
| Workflows and durability | [Inspect a workflow run](workflows/inspect-a-workflow-run.md) | List runs, read one run's state and evidence, and follow its lineage |
| Workflows and durability | [Run background jobs](workflows/run-background-jobs.md) | Queue agent runs in a run store for workers |
| Workflows and durability | [Scale out workers](workflows/scale-out-workers.md) | Run several workers over one lease store and recover stale leases |
| Workflows and durability | [Schedule a nightly agent](workflows/schedule-a-nightly-agent.md) | Run an agent on a schedule |
| Workflows and durability | [Make side effects idempotent](workflows/make-side-effects-idempotent.md) | Undo completed steps with a saga when a later one fails |
| Workflows and durability | [Share a queue fairly](workflows/share-a-queue-fairly.md) | Share one work queue fairly across tenants |
| Workflows and durability | [Recover a crashed process](workflows/recover-a-crashed-process.md) | Recover a governed process after a crash |
| Multi-agent | [Route tickets to specialist agents](multi-agent/route-to-specialists.md) | Route tickets to specialist agents |
| Multi-agent | [Fan out research](multi-agent/fan-out-research.md) | Research in parallel, then merge the results |
| Multi-agent | [Hand off between agents](multi-agent/hand-off-between-agents.md) | Triage a request and hand it to another agent |
| Multi-agent | [Plan, solve and verify](multi-agent/plan-solve-verify.md) | Run a planner, solver and verifier team |
| Multi-agent | [Review research with a society](multi-agent/review-research-with-a-society.md) | Have a society review research |
| Multi-agent | [Let a model delegate](multi-agent/let-a-model-delegate.md) | Let a model hand work to a society through a tool |
| Multi-agent | [Scale workers elastically](multi-agent/scale-workers-elastically.md) | Use society trees and elastic workers |
| Multi-agent | [Verify a task tree](multi-agent/verify-a-task-tree.md) | Run a verified task tree with a reviewer |
| Multi-agent | [Supervise CLI coding agents](multi-agent/supervise-cli-coding-agents.md) | Supervise coding agents that run as CLI subagents |
| Multi-agent | [Admit delegated workers](multi-agent/admit-delegated-workers.md) | Put admission control in front of delegated workers |
| Multi-agent | [Run parallel coding lanes](multi-agent/run-parallel-coding-lanes.md) | Split a change into lanes in their own git worktrees, and merge a lane only when the suite passes |
| Multi-agent | [Recover crashed workers](multi-agent/recover-crashed-workers.md) | Re-deliver the work of workers that went quiet after the lead's process died |
| Multi-agent | [Run an orchestration plan](multi-agent/run-an-orchestration-plan.md) | Run a declared orchestration plan from the CLI |
| Evals and observability | [Test without an API key](production/test-without-an-api-key.md) | Script a model and assert on what it saw |
| Evals and observability | [Write an eval suite](production/write-an-eval-suite.md) | Write a first eval suite and run it from the CLI |
| Evals and observability | [Write a model-graded judge](production/write-a-model-graded-judge.md) | Grade answers with a model as the judge |
| Evals and observability | [Compare two answers with a judge](production/compare-two-answers-with-a-judge.md) | Decide whether an answer beats a reference, with an order swap, or score their embedding similarity |
| Evals and observability | [Gate a release in CI](production/gate-a-release-in-ci.md) | Fail CI when an eval regresses |
| Evals and observability | [Catch regressions](production/catch-regressions.md) | Catch regressions with regression and trajectory evals |
| Evals and observability | [A/B test a workflow](production/ab-test-a-workflow.md) | Compare two versions of a workflow |
| Evals and observability | [Simulate conversations](production/simulate-conversations.md) | Test an agent against simulated users over many turns |
| Evals and observability | [Optimize a prompt or workflow](production/optimize-a-prompt-or-workflow.md) | Search for a better prompt or workflow against an eval |
| Evals and observability | [Run online evals](production/run-online-evals.md) | Score live traffic with the online eval worker |
| Evals and observability | [Run an experiment](production/run-an-experiment.md) | Compare variants in an experiment |
| Evals and observability | [Evaluate a function from code](production/evaluate-from-code.md) | Score your own function over examples with your own scorers, and wait for a server experiment to finish |
| Evals and observability | [Turn a trace into feedback](production/turn-a-trace-into-feedback.md) | Turn a recorded trace into feedback and a regression suite |
| Evals and observability | [Export traces to OTLP](production/export-traces-to-otlp.md) | Send traces to an OTLP collector |
| Evals and observability | [Benchmark your agent](production/benchmark-your-agent.md) | Run a benchmark and read the result |
| Evals and observability | [Check a deployment](production/check-a-deployment.md) | Check a deployment's configuration before you ship it |
| Evals and observability | [Trace your own Python functions](observability/trace-your-own-python-functions.md) | Record a span for each call of a Python function and each chat completion of an OpenAI-style client |
| Channels, UI and deploy | [Put an agent in Slack or WhatsApp](deploy/put-an-agent-in-slack-or-whatsapp.md) | Answer Slack and WhatsApp messages with an agent |
| Channels, UI and deploy | [Run a Telegram bot](deploy/run-a-telegram-bot.md) | Run a Telegram DM bot, with or without a public URL |
| Channels, UI and deploy | [Verify signed webhooks](deploy/verify-signed-webhooks.md) | Accept only signed webhook calls |
| Channels, UI and deploy | [Pair users with a bot](deploy/pair-users-with-a-bot.md) | Let users pair with a bot by code instead of an allowlist |
| Channels, UI and deploy | [Stream events to a browser](deploy/stream-events-to-a-browser.md) | Stream run events to a browser over server-sent events |
| Channels, UI and deploy | [Approve tool calls from a web UI](deploy/approve-tool-calls-from-a-web-ui.md) | Send a pending approval to a web page and apply the decision |
| Channels, UI and deploy | [Protect an agent endpoint](deploy/protect-an-agent-endpoint.md) | Check a bearer token and map the caller to a memory scope |
| Channels, UI and deploy | [Add dataset rows in bulk](deploy/add-dataset-rows-in-bulk.md) | Add many rows to a dataset from code and filter them on read |

## Next steps

<!-- cards -->
- [Quickstart](../get-started/quickstart.md): a first agent, then the same agent on a real model.
- [Cookbook](../../../examples/cookbook/README.md): complete recipes, each run by CI.
- [Agents](../components/agents.md): every option of an agent, and how a run works.
<!-- /cards -->
