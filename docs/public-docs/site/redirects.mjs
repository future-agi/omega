/**
 * @module redirects
 *
 * Pages that moved: each old slug, and where it went. The build writes a static stub at
 * `<old slug>.html` for every entry (emit/redirect-stubs.mjs), so an old link or bookmark
 * lands on the page that replaced it. Internal links never point at an old slug: the link
 * gate resolves built pages only.
 *
 *   export const REDIRECTS = {
 *     // A page that moved whole: old slug -> new slug, with an optional #anchor.
 *     "quickstart": "get-started/quickstart",
 *     "reference/cli": "reference/cli/index",
 *
 *     // A page that was split: `to` takes the old URL with no #fragment (or with one the map
 *     // does not name, which is passed on unchanged, since a heading often keeps its id when it
 *     // moves); `anchors` sends each old #fragment to its new page and anchor. A value may
 *     // name another page ("page#anchor") or an anchor on `to` ("#anchor").
 *     "faq": {
 *       to: "help/faq",
 *       anchors: {
 *         "why-does-my-model-call-fail": "help/troubleshooting/models-and-keys#unknown-model-vendor-olama",
 *         "how-do-i-install-omega": "#installation"
 *       }
 *     }
 *   };
 *
 * The build fails, before it writes any page, when an old slug still builds (or is `404`),
 * is not a plain slug (no `.html`, no `..`), or when a target page or anchor does not exist
 * on the site. The docs spec (2.10) adds one rule the `redirects` docs gate checks: a
 * redirect goes to the most specific successor page, never to a section landing page.
 *
 * Old slugs come from `published-slugs.json` beside this file: the slugs the last published site had.
 */

/**
 * The Docs v2 restructure (spec 2.10, packet S1): every page that moved goes to its primary
 * successor, the page that now holds its text. A page whose sections go to other pages (the
 * "split" guides of spec 2.3-2.9 and owner amendment A2) maps each old section anchor, and the
 * anchors of the headings inside it, to the page that receives that section. Those targets are
 * page-level until the content packets write the sections there; an unmapped anchor is passed on
 * to the successor unchanged, which still has every old heading.
 *
 * Not here: `reference/cli` and `reference/sdk-api` still build from their generators (CR5.4),
 * and the `tutorials/*` and `reference/memory/*` slugs still build from their INCLUDES until S1b.
 *
 * @type {Record<string, string | { to: string, anchors?: Record<string, string> }>}
 */
export const REDIRECTS = {
  // The measurement log is no longer built (EXCLUDE in build.mjs); its reader's version is here.
  "reference/memory/06-comparison": "help/background/memory-comparison",
  "installation": "get-started/installation",
  "quickstart": {
    to: "get-started/quickstart",
    anchors: {
      "3-an-agent-as-files-gated-from-the-cli": "get-started/project-structure",
      "4-a-governed-agent-process": "orchestration/governed-processes",
      "5-memory-across-turns": "components/short-term-memory",
      "6-a-workflow-that-waits-for-a-person": "how-to/workflows/pause-for-human-approval"
    }
  },
  "concepts": {
    to: "concepts/index",
    anchors: {
      "two-ways-to-write-an-agent": "components/agents",
      "agent-spec": "concepts/agents-as-specs",
      "tools": "components/tools",
      "approvals": "concepts/tool-calls-and-approvals",
      "the-governed-sandbox": "components/sandbox",
      "evidence-receipts-and-promotion-decisions": "concepts/receipts-and-evidence",
      "harness": "concepts/governed-runtime",
      "agent-process": "concepts/governed-runtime",
      "memory": "concepts/memory-model",
      "organs": "components/organs",
      "society": "concepts/multi-agent-patterns",
      "task-tree": "concepts/multi-agent-patterns",
      "skills": "integrations/tools/skills",
      "graduation": "concepts/agents-as-specs"
    }
  },
  "evidence-and-receipts": "concepts/receipts-and-evidence",
  "portability": "concepts/portability",
  "faq": "help/faq",
  "troubleshooting": {
    to: "help/troubleshooting/index",
    anchors: {
      "install-and-build": "help/troubleshooting/install-and-build",
      "pnpm-not-found-run-corepack-enable--corepack-prepare-pnpm10121---activate": "help/troubleshooting/install-and-build#-pnpm-not-found-run-npm-install--g-pnpm10121",
      "nodejs-22-required-found-v-the-runtime-uses-nodesqlite": "help/troubleshooting/install-and-build#omega-requires-nodejs-22180-or-later-found-20180-the-runtime-uses-nodesqlite-and-runs-typescript-with-nodes-type-stripping",
      "does-not-provide-an-export-named-x-or-err_module_not_found-while-a-build-is-running": "help/troubleshooting/install-and-build#syntaxerror-the-requested-module-omegacore-does-not-provide-an-export-named-createomegaapp",
      "cannot-find-package-omegasdk-from-the-repository-root": "help/troubleshooting/install-and-build#error-err_module_not_found-cannot-find-package-omegaagent-server",
      "an-example-fails-with-a-missing-export": "help/troubleshooting/install-and-build#syntaxerror-the-requested-module-omegacore-does-not-provide-an-export-named-createomegaapp",
      "running-agents-from-the-cli": "help/troubleshooting/running-agents",
      "agent-contract-blocked--tools0-no-tool-is-registered-for-search_docs": "help/troubleshooting/running-agents#agent-contract-blocked-tools0-no-tool-is-registered-for-search_docs",
      "omega-run-blocks-on-a-scaffolded-spec": "help/troubleshooting/running-agents#agent-contract-blocked-tools0-no-tool-is-registered-for-search_docs",
      "no-provider-is-registered-for-model-vertexgemini-35-flash": "help/troubleshooting/models-and-keys#omega-run-no-provider-for-model-vertexgemini-35-flash",
      "omega-no---backend-given-so-chat-is-using-vertex-ai--because-google_application_credentials-is-set-this-bills-google-cloud-project-": "help/troubleshooting/models-and-keys#omega-no---backend-given-so-chat-is-using-vertex-ai-gemini-35-flash-because-google_application_credentials-is-set",
      "the-gateway-backend-needs-an-openai-compatible-endpoint-set-omega_model_base_url-and-omega_model-omega_model_api_key-or-choose-another-backend-with---backend": "help/troubleshooting/models-and-keys#provider-unavailable-the-gateway-backend-needs-an-openai-compatible-endpoint",
      "a-local-ollama-or-lmstudio-account-never-resolves-keyless_account_unsupported": "help/troubleshooting/models-and-keys#unknown-model-vendor-olama",
      "omega-worker-exits-straight-away-exit-0-no-run-was-available-to-drain": "help/troubleshooting/running-agents#omega-worker-exits-straight-away-exit-0-no-run-was-available-to-drain",
      "the-cli-contacts-the-network-when-you-did-not-ask-it-to": "help/troubleshooting/running-agents#the-cli-contacts-the-network-when-you-did-not-ask-it-to",
      "memory-from-the-cli": "help/troubleshooting/memory",
      "memory-put-requires---importance-01": "help/troubleshooting/memory#memory-put-requires---importance-01",
      "refusing-to-store-a-memory-record-the-read-path-would-reject-a-workspace-scoped-record-must-carry-workspaceid": "help/troubleshooting/memory#refusing-to-store-a-memory-record-the-read-path-would-reject-a-scope-scoped-record-must-carry-id",
      "memory-search-cannot-answer-this-query---scope-workspace-requires---workspace-id": "help/troubleshooting/memory#memory-search-cannot-answer-this-query---scope-scope-requires---id",
      "memory-search-cannot-answer-this-query-it-named-no-tenant-so-it-could-only-ever-reach-global-records-while-the-store-holds-1-workspace-scoped-record-name-it-with---workspace-id-acme": "help/troubleshooting/memory#memory-search-cannot-answer-this-query-it-named-no-tenant",
      "memory-from-code": "help/troubleshooting/memory",
      "a-second-run-does-not-see-what-the-first-run-wrote-to-ctxmemory": "help/troubleshooting/memory#a-second-run-does-not-see-what-the-first-wrote-to-ctxmemory",
      "memoryeventlogerror-promotiondecision-subject-memory-does-not-name-the-promoted-event-mev_-mev_promotion_subject_mismatch": "help/troubleshooting/memory#memoryeventlogerror-memoryevent-promote-requires-a-promotiondecision-that-allows-promotion",
      "memoryeventlogerror-memoryevent-promote-requires-a-promotiondecision-that-allows-promotion-mev_decision_not_promoting": "help/troubleshooting/memory#memoryeventlogerror-memoryevent-promote-requires-a-promotiondecision-that-allows-promotion",
      "runs": "help/troubleshooting/running-agents",
      "omegafinalresponserequirederror-the-model-returned-no-user-visible-content-during-turn-n": "help/troubleshooting/running-agents#omegafinalresponserequirederror-the-model-returned-no-user-visible-content-during-turn-1",
      "omegafinalresponserequirederror-the-model-called-a-tool-during-the-required-final-response-turn-n": "help/troubleshooting/running-agents#omegafinalresponserequirederror-the-model-called-a-tool-during-the-required-final-response-turn-3",
      "tool-approval-is-required-but-no-approval-handler-is-configured": "help/troubleshooting/tools-and-mcp#tool-approval-is-required-but-no-approval-handler-is-configured",
      "omegaspendbudgetexceedederror": "help/troubleshooting/running-agents#omegaspendbudgetexceedederror-paid-model-provider-openaigpt-4o-mini-has-no-valid-positive-price-table-entry",
      "omegaagent-harness-budget_exhausted-or-loop-ended-without-a-terminal-answer": "components/benchmarking-options#harnessprofile",
      "sandboxerror-local-workspace-base-must-be-a-real-non-symlink-directory-tmp": "help/troubleshooting/sandbox-and-shell#sandboxerror-local-workspace-base-must-be-a-real-non-symlink-directory-tmp",
      "tools-and-mcp": "help/troubleshooting/tools-and-mcp",
      "tool-doubler-is-a-draft-no-probes-it-can-never-be-admitted-tool_not_admitted": "help/troubleshooting/tools-and-mcp#tool-doubler-is-a-draft-no-probes-it-can-never-be-admitted",
      "tool-name-has-no-inputschema-did-you-mean-inputschema-instead-of-parameters": "help/troubleshooting/tools-and-mcp#tool-get_order-has-no-inputschema-did-you-mean-inputschema-instead-of-parameters",
      "allowedtools-names-unknown-tool-x-toolkit-has-": "components/benchmarking-options#createharnessagentoptions",
      "an-mcp-server-does-not-load-in-chat": "help/troubleshooting/tools-and-mcp#note-project-scope-servers-never-auto-load-safety-floor",
      "societies": "help/troubleshooting/societies-and-subagents",
      "societyschedulererror-societyscheduler-illegal-assignment-transition-assigned---completed-for-release-crew-work-1-illegal_assignment_transition": "help/troubleshooting/societies-and-subagents#societyschedulererror-societyscheduler-illegal-assignment-transition-assigned---completed-for-workitemid",
      "a-society-run-ends-failed-with-no-merged-artifact": "help/troubleshooting/societies-and-subagents#a-society-run-ends-failed-and-the-cause-is-not-in-the-status",
      "evals": "help/troubleshooting/evals-and-releases",
      "an-eval-passes-but-checks-nothing": "help/troubleshooting/evals-and-releases#an-eval-passes-but-checks-nothing",
      "diagnostics": "help/troubleshooting/diagnostics"
    }
  },
  "guides/agents-and-specs": {
    to: "components/agents",
    anchors: {
      "spec-fields": "concepts/agents-as-specs",
      "memory": "concepts/agents-as-specs",
      "learning": "concepts/agents-as-specs",
      "sandbox": "concepts/agents-as-specs",
      "guardrails": "concepts/agents-as-specs",
      "handoffs-and-handoffpolicies": "concepts/agents-as-specs",
      "validation": "concepts/agents-as-specs",
      "running-a-spec-from-the-cli": "concepts/agents-as-specs",
      "scaffolding-with-omega-init": "concepts/agents-as-specs",
      "contract-policies": "concepts/agents-as-specs"
    }
  },
  "guides/models-and-providers": {
    to: "components/models-and-providers",
    anchors: {
      "zero-config-vendormodel-strings": "get-started/first-real-model",
      "openai-compatible-endpoints-local-or-hosted": "integrations/models/openai-compatible",
      "vertex-ai-the-house-model": "integrations/models/vertex-ai",
      "createvertexgeminiprovider": "integrations/models/vertex-ai",
      "createvertexgeministreamingprovider": "integrations/models/vertex-ai",
      "price": "integrations/models/vertex-ai",
      "vertex-from-the-cli": "integrations/models/vertex-ai",
      "echo": "integrations/models/scripted-and-echo",
      "spend-budgets": "production/cost-and-budgets",
      "bring-your-own-provider": "integrations/models/bring-your-own-provider"
    }
  },
  "guides/structured-output": "components/structured-output",
  "guides/streaming": "components/streaming",
  "guides/prompts": "components/prompts",
  "guides/tools-and-mcp": {
    to: "components/tools",
    anchors: {
      "the-built-in-toolkit": "integrations/tools/built-in-toolkit",
      "web-search": "integrations/tools/web-search",
      "governed-browser-agent": "integrations/tools/browser",
      "tools-from-an-openapi-document": "integrations/tools/openapi",
      "tools-from-an-mcp-server": "integrations/tools/mcp",
      "omega-mcp-configuring-omega-chat": "integrations/tools/mcp"
    }
  },
  "guides/approvals-and-permissions": "components/approvals-and-hitl",
  "guides/sandbox": "components/sandbox",
  "guides/memory": {
    to: "memory/in-agents",
    anchors: {
      "scopes-and-the-fail-closed-rule": "memory/scopes-and-tenancy",
      "stores": "memory/stores",
      "ranking-and-the-opt-in-legs": "memory/retrieval",
      "knowledge-from-documents-sites-and-databases": "memory/ingestion",
      "guarding-what-gets-written": "memory/write-guards",
      "the-governed-event-log": "memory/event-log",
      "time-expiry-and-lessons": "memory/time-and-expiry",
      "review-contradictions-and-portability": "memory/team-memory",
      "erasure": "memory/erasure-and-retention",
      "the-omega-memory-cli": "memory/cli"
    }
  },
  "guides/workflows": {
    to: "orchestration/workflows",
    anchors: {
      "workflow-runtime-providers": "integrations/protocols/workflow-runtime-providers",
      "builders": "orchestration/workflows-options",
      "running-a-workflow": "orchestration/workflows-options#running",
      "events": "orchestration/workflows-execution#streaming-a-workflow",
      "persisting-runs": "orchestration/workflows-execution#run-stores",
      "the-omega-workflow-cli": "orchestration/workflows-execution#omega-workflow",
      "limits-and-known-issues": "#limits"
    }
  },
  "guides/durable-runs-and-scheduling": {
    to: "orchestration/durable-runs",
    anchors: {
      "schedules-omega-durable-task-from-cron": "orchestration/scheduling-and-queues#schedules-omega-durable-task-from-cron",
      "when-a-schedule-is-due": "orchestration/scheduling-and-queues#when-a-schedule-is-due",
      "work-queue": "orchestration/scheduling-and-queues#work-queue",
      "omega-run---durable": "#durable-runs-from-the-cli",
      "omega-worker": "#durable-runs-from-the-cli",
      "recovery-plans": "#recover-an-interrupted-epoch",
      "workers-in-your-own-process": "orchestration/durable-runs-options#durablerunworkeroptions",
      "limits-and-known-issues": "#limits"
    }
  },
  "guides/governed-processes": "orchestration/governed-processes",
  "guides/handoffs-and-teams": "orchestration/handoffs-and-teams",
  "guides/society": "orchestration/society",
  "guides/subagents-and-delegated-workers": "orchestration/subagents",
  "guides/testing-agents-keyless": "production/testing",
  "guides/evals-and-release-gates": {
    to: "production/evals",
    anchors: {
      "release-gates": "production/release-gates",
      "contract-policies": "production/release-gates",
      "release-policies-and-record-status": "production/release-gates",
      "the-gate-in-ci": "production/release-gates",
      "promote-roll-back-read-the-history": "production/release-gates",
      "online-evals": "production/release-gates",
      "proof-receipts-and-other-evidence": "production/release-gates"
    }
  },
  "guides/observability-and-tracing": {
    to: "production/observability",
    anchors: {
      "otlp-export": "integrations/observability/otlp",
      "delivery": "integrations/observability/otlp",
      "spans": "integrations/observability/otlp",
      "what-leaves-the-process": "integrations/observability/otlp",
      "other-exporters": "integrations/observability/futureagi"
    }
  },
  "guides/governance-and-audit": "production/governance-and-audit",
  "guides/self-improvement": {
    to: "production/self-improvement",
    anchors: {
      "learning-items-from-evidence-to-reviewed-work": "concepts/self-improvement",
      "the-promotion-gate": "concepts/self-improvement",
      "the-tool-forge-and-chat-rsi": "#the-tool-forge"
    }
  },
  "guides/benchmarking": "production/benchmarking",
  "guides/python": "help/faq#how-do-i-use-the-future-agi-platform-sdk",
  "cookbook/71-python-authored-agent": "help/faq#how-do-i-use-the-future-agi-platform-sdk",
  "guides/integrations/gateway": {
    to: "integrations/channels/gateway",
    anchors: {
      "telegram-without-a-public-url": "integrations/channels/telegram"
    }
  },
  "guides/integrations/voice-and-realtime": {
    to: "integrations/realtime/voice",
    anchors: {
      "realtime-sessions-and-rooms": "integrations/realtime/realtime-rooms",
      "realtime-providers": "integrations/realtime/realtime-rooms",
      "certify-a-provider-and-gate-the-release-on-it": "integrations/realtime/realtime-rooms"
    }
  },
  "guides/integrations/a2a-and-runtime-adapters": {
    to: "integrations/protocols/a2a",
    anchors: {
      "runtime-adapters": "integrations/protocols/runtime-adapters",
      "the-manifest": "integrations/protocols/runtime-adapters",
      "the-operator-flow": "integrations/protocols/runtime-adapters",
      "omega-workflows-behind-the-bridge": "integrations/protocols/runtime-adapters"
    }
  },
  "guides/integrations/robotics": "integrations/robotics/ros2",
  // docs/developer-guide/06-coding-agent.md was rewritten as the Coding agent tutorial (spec 2.10).
  "tutorials/06-coding-agent": "tutorials/coding-agent",
  "reference/packages": "reference/index",
  "reference/events-and-callbacks": "reference/events",
  // Cookbook 74 tested code against the hosted-server client, which left Omega's public packages; the
  // platform's services are reached through the Future AGI SDK, which the pointer page introduces.
  "cookbook/74-offline-client-contract": "deploy/managed-offering"
};
