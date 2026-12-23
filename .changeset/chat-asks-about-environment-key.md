---
"@omega/cli": patch
---

Fixed: with a key only in the environment, `omega chat` at a terminal now asks one question before it starts, for example "Found OPENAI_API_KEY. Use OpenAI (gpt-4o)? Enter yes, Esc no". Enter uses the key, Esc leads to setup, and either is remembered by the variable's name (never the key), so it is asked once. The line names the host when `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` sends the key elsewhere. Before, the full screen opened the setup guide and `--no-tui` answered with the offline echo. Keys typed before the question can be read, and the Enter that ends a message typed over it, do not answer it. Nothing changes for a script, piped input, a prompt argument, `--json`, a CI run or `--no-onboarding`: they are not asked, they do not use the key, and a refusal names the command that does.
