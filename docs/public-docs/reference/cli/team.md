# omega team
<!-- page: type=reference status=ready -->

Stop one agent's reply in an agent-team room from the terminal, while the agent is still answering.

The agent stays in the team and the other agents' replies keep going. The room shows the reply as stopped, with who stopped it and the reason.

The command talks to the Omega server your `omega account` session is signed in to. Team rooms are part of the Future AGI product's server, which the open-source packages do not include.

## Synopsis

<!-- verified-by: packages/cli/src/team-command.test.ts -->
```text
omega team stop-reply <teamId> <messageId> [--reason <text>]
```

`omega team --help` prints the family's help without reading a session or sending a request. Any other subcommand fails with `Unknown team command: <name>` (exit 2).

## omega team stop-reply

Stops the reply `<messageId>` in the room of the team `<teamId>`. The server cancels that agent's turn only, so the agent answers the next message in the room as usual.

The session is the one `omega account login` stored, or `OMEGA_ACCOUNT_TOKEN` with `OMEGA_SERVER_URL`. Without a session it prints ``Not signed in. Run `omega account login`.`` and exits 1.

| Flag | Default | Description |
| --- | --- | --- |
| `--reason <text>` | none | Why you stopped the reply, at most 280 characters after the server trims it. The room shows it with the stopped reply. |

What it prints:

- **Stopped:** `Stopped <agent>'s reply.`, with the agent's name from the room.
- **Reason:** `Reason: <reason>` on a second line when you gave one, as the server kept it.
- **Refused:** the server's own sentence on stderr, and exit 1.

The server refuses a stop in these cases:

- you may not stop that reply;
- the reply already finished;
- the reply started before replies could be stopped;
- the team or the reply is not one you can see;
- the reason is too long.

| Exit code | Meaning |
| --- | --- |
| 0 | The reply was stopped. |
| 1 | The server refused the stop, the call failed, or you are not signed in. |
| 2 | A usage error: a missing id, an unknown option or a second `--reason`. |
