# omega update
<!-- page: type=reference status=ready applies-to=cli -->

Run and configure `omega update` from the CLI. See [Full CLI help](../cli.md#omega-update) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/update/update-load-sites.test.ts -->
```text
omega update
  omega update [--check] [--yes] [--json]         update this CLI in place (also: omega upgrade); --json goes with --check
  omega update rollback                           put back the version the last update replaced
```

## Options and usage

Subcommands documented in `omega update --help`:

- `rollback`

Accepted flags: `--check`, `--yes`, `--json` (with `--check`), `--all`.

`omega update --check --json` prints one JSON object, also when the check fails, with the exit code of `omega update --check`:

<!-- verified-by: packages/cli/src/update/update-check-json.test.ts -->
```text
{"protocol":"omega-update-check/v1","status":"update-available","currentVersion":"1.9.0","latestVersion":"1.9.1"}
```

`status` is `up-to-date`, `update-available` or `not-checked`. `reason` says in words why it could not check, or why the newer version cannot be installed here. In a source checkout, `commitsBehind` takes the place of the versions.

Run `omega update --help` for interactive option descriptions and defaults without performing writes or network calls.

On a global npm install, open omega windows keep working while `omega update` runs. Type `/restart` in each window to move it to the new version. See [Restart to use a new version](../../help/upgrading.md#restart-to-use-a-new-version).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
