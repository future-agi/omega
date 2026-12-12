# omega auth
<!-- page: type=reference status=ready applies-to=cli -->

`omega auth` manages stored model-vendor credentials in `~/.omega/connect.json` (mode `0600`, inside a `0700` directory, scoped by `$OMEGA_HOME` and `$OMEGA_PROFILE`). Every secret is redacted before display. For the top-level shorthand entry point, see [`omega login`](login.md). For provider tables and TUI `/login` details, see [Set up and log in](../../chat/setup-and-login.md).

## Synopsis

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```text
omega auth login [--<vendor> | <vendor>] [--api-key] [--key <value>] [--yes]
omega auth login [--<vendor> | <vendor>] --oauth [--device | --headless | --browser] [--enterprise-url <url>] [--client-id <id>] [--accept-subscription-terms]
omega auth login --anthropic --reuse
omega auth login --openai --reuse [--accept-subscription-terms]
omega auth status [--json]
omega auth logout [--<vendor> | <vendor>] [--yes]
omega auth logout --claude-token [--yes]
omega auth --help
```

## Subcommands

### `omega auth login`

Authenticates a vendor and persists its credential in `~/.omega/connect.json` (mode `0600`). If no vendor is specified, the vendor defaults to `anthropic`. An unknown vendor name is refused immediately with exit code `2` before touching the store.

#### API-key mode (default)

Stores a vendor API key:

- Pass `--key <value>` for non-interactive use, or omit it in a terminal to paste the key into a masked prompt.
- Runs local backend resolution (no network request) and prints the redacted preview (`secret(<vendor>-apiKey:…<last4>)`) and default model.

#### OAuth / subscription mode (`--oauth`)

Runs OAuth 2.0 PKCE S256 (browser loopback) or headless device-code / manual code-paste for any vendor in `CONNECT_OAUTH_PROVIDERS`:

- `openai` — Sign in with ChatGPT (browser PKCE on `http://localhost:1455/auth/callback` + RFC 8628 device-code flow)
- `anthropic` — Claude Pro/Max OAuth 2.0 PKCE S256 (`claude.ai/oauth/authorize`, token exchange & automatic refresh at `console.anthropic.com/v1/oauth/token`, loopback callback + headless manual code-paste fallback)
- `github-copilot` — GitHub Copilot Device OAuth (`github.com/login/device`, plus GitHub Enterprise via `--enterprise-url` or `GH_HOST`) + browser PKCE option
- `xai` — xAI SuperGrok / X Premium device-code OAuth with automatic token refresh (+ browser PKCE option)
- `google` — Google Gemini AI Ultra (**pilot**, Sign in with Google / `ai.dev/connect`, browser PKCE + device-code flow; displays Google's Unpaid Services Terms warning that prompts/code may be logged for training)
- `openrouter` — OpenRouter OAuth PKCE (`openrouter.ai/auth`) exchanging the code for a user-owned API key

**Validation order (fail-closed):**

1. **Vendor check first:** if `<vendor>` is not in `CONNECT_OAUTH_PROVIDERS` (for example `omega auth login --groq --oauth`), Omega immediately prints:
   ```text
   OAuth sign-in isn't available for groq; use `omega login groq --api-key`.
   ```
   to stderr and exits `2`. No terms notice is ever displayed for an unsupported vendor.
2. **Per-vendor terms gate:** each OAuth vendor displays **only its own** terms notice and records acceptance per vendor (`tosAcknowledgedVendors`) in `~/.omega/connect.json`. Accepting OpenAI's terms never silently accepts Google's Unpaid Services Terms or another vendor's terms.
3. **Non-interactive acknowledgment (`--accept-subscription-terms`):** in non-interactive shells or CI, `--yes` alone is refused with an explanation that `--yes` does not bypass vendor subscription terms. Pass `--accept-subscription-terms` to acknowledge that vendor's terms explicitly.
4. **Automatic token refresh:** stored OAuth tokens with a `refreshToken` are refreshed proactively (within 60s of expiry) and on HTTP `401` using atomic compare-and-set updates to `~/.omega/connect.json`.

#### Reuse mode (`--reuse`)

- `--anthropic --reuse`: verifies that the user's own `claude` binary is on `PATH` and prints the `omega code-worker chat --provider claude-code` route. Reads no Claude credentials and stores nothing.
- `--openai --reuse`: imports an existing local Codex credential read-only into Omega's store (terms-gated; never modifies the source store).

### `omega auth status`

Reports the credential store path, whether subscription/OAuth terms have been acknowledged, active Future AGI AI Gateway configuration, every supported Connect vendor's state (`oauth`, `apiKey`, environment fallback, or `not configured`), expiry timestamps, enterprise host metadata (for GHE Copilot), and whether `claude` is on `PATH`.

- **Never prints secrets:** stored credentials show only a redacted preview (at most the final four characters; values shorter than eight characters show no tail).
- Pass `--json` for machine-readable output.

### `omega auth logout`

Removes a stored vendor credential from `~/.omega/connect.json` without affecting environment variables or other vendors:

- `omega auth logout <vendor>` or `omega auth logout --<vendor>`: removes `<vendor>`'s stored API key or OAuth token. If nothing is stored for `<vendor>`, prints `No <vendor> credential stored; nothing removed.` and exits `0`.
- `omega auth logout --claude-token [--yes]`: removes only a stored Anthropic OAuth token after asking for confirmation (`y`), or non-interactively with `--yes`. Never removes an Anthropic API key or any other vendor entry.

## Flags

| Flag | Subcommand(s) | Description |
| --- | --- | --- |
| `--<vendor>`, `<vendor>` | `login`, `logout` | Target vendor ID or alias (`anthropic`/`claude`, `openai`/`codex`/`gpt`, `github-copilot`/`copilot`/`github`, `xai`/`grok`, `google`/`gemini`, `openrouter`, `groq`, etc.). |
| `--api-key` | `login` | Store an API key (default when no method flag is passed). |
| `--key <value>` | `login` | Provide the API key inline instead of prompting. |
| `--oauth` | `login` | Run OAuth / subscription sign-in for a supported provider. |
| `--device`, `--headless` | `login` | Force headless device-code or code-paste OAuth flow (auto-selected over SSH, CI, and containers). |
| `--browser` | `login` | Force browser loopback PKCE S256 flow. |
| `--enterprise-url <url>` | `login` | GitHub Enterprise Server host/URL for `--github-copilot` (overrides `GH_HOST`). |
| `--client-id <id>` | `login` | Override the public OAuth client ID (also read from `OMEGA_OAUTH_<VENDOR>_CLIENT_ID`). |
| `--accept-subscription-terms` | `login` | Acknowledge the selected vendor's subscription/OAuth terms non-interactively. |
| `--reuse` | `login` | Anthropic: check local `claude` binary route. OpenAI: import local Codex login read-only. |
| `--yes` | `login`, `logout` | Confirm replacement/removal prompts non-interactively. Does **not** bypass vendor subscription terms (use `--accept-subscription-terms`). |
| `--json` | `status` | Output structured JSON status without secrets. |
| `--claude-token` | `logout` | Remove only a stored Anthropic OAuth token (never an API key). |
| `-h`, `--help` | all | Print help and exit `0`. |

## Examples

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```bash
# Inspect all configured backends without printing secrets
omega auth status
omega auth status --json

# OAuth sign-in for each supported provider
omega auth login --openai --oauth
omega auth login --anthropic --oauth
omega auth login --github-copilot --oauth
omega auth login --github-copilot --oauth --enterprise-url https://github.acme.example
omega auth login --xai --oauth
omega auth login --google --oauth
omega auth login --openrouter --oauth

# Headless CI / SSH login with explicit terms acknowledgment
omega auth login --openai --oauth --device --accept-subscription-terms

# Unsupported OAuth vendor (exits 2, no ChatGPT notice)
omega auth login --groq --oauth

# Remove a stored credential
omega auth logout openai
omega auth logout --github-copilot
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Operation succeeded. |
| `1` | Refused without terms acknowledgment, unreadable/loose-permission credential store, missing key in non-interactive mode, cancelled flow, or OAuth/token error. |
| `2` | Usage error: unknown subcommand option, unknown vendor, invalid `--enterprise-url`, or `--oauth` requested for a vendor without OAuth support. |
