---
"@omega/core": patch
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: more keys are hidden in what Omega shows and saves and in what a tool gives to the model, also where no name such as `API_KEY=` stands before them: those of LangSmith, Perplexity, NVIDIA, Cerebras, Replicate, Firecrawl, ElevenLabs, Jina, LlamaCloud and Mem0, GitLab, Bitbucket, npm, PyPI, Docker, Terraform, Heroku, Fly, DigitalOcean, Vault, Doppler and Tailscale, Google sign-ins, Slack apps, Telegram bots, Linear, Notion, Airtable, Atlassian, Apify, Figma, Postman, Shopify, Square, SendGrid, Resend, Supabase, Databricks, PostHog, Sentry and Grafana. A key of any service is now also hidden right behind a line break that is written as `\n`, as in a JSON text or a Python error, and those of Anthropic, OpenAI projects and Langfuse are hidden whole. The errors of a Python project hide the same ones.
