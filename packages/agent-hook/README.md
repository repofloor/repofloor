# @repofloor/agent-hook

Hook scripts that put your coding agent in the repository's office, as a robot at your
desk. One file per agent, no dependencies. Today: **Claude Code**
([`claude-code.mjs`](claude-code.mjs)).

The receiving end is `POST /agent/events` in [`apps/api`](../../apps/api/README.md#agents);
the decisions behind it are in [ADR 0004](../../docs/adr/0004-agent-tokens.md).

## Install

You need Node 20 or newer, a Repofloor API you can sign in to, and write access to the
repository.

1. Mint an agent token for the repository (`POST /agent/tokens`, see the API README).
   It is shown once.
2. In the repository, with the token in the environment:

```bash
curl -fsSL https://raw.githubusercontent.com/repofloor/repofloor/main/packages/agent-hook/claude-code.mjs -o /tmp/repofloor-hook.mjs && node /tmp/repofloor-hook.mjs install --url https://your-repofloor-api.example
```

`install` reads the token from `REPOFLOOR_AGENT_TOKEN` or from stdin, never from an
argument: arguments end up in shell history and in the process list. It then

- copies the script to `~/.config/repofloor/claude-code.mjs`,
- writes the URL and the token to `~/.config/repofloor/agent.json`, readable by you
  only, keyed by the repository's path,
- adds four hooks (`SessionStart`, `PostToolUse`, `Stop`, `SessionEnd`) to the
  repository's `.claude/settings.local.json`, beside whatever is already there.

The token never goes into the repository. Running `install` again replaces the earlier
entries. `node ~/.config/repofloor/claude-code.mjs uninstall` takes all of it out again;
revoke the token as well (`DELETE /agent/tokens/:id`).

| Option | |
|---|---|
| `--url` | The API's origin. `https`, or `http://localhost` for development. |
| `--dir` | The repository, if it is not the current directory. |
| `--detail tool` | Send only the tool's name, with no target at all. |

Without `install`, the hook also runs from `REPOFLOOR_API_URL` and
`REPOFLOOR_AGENT_TOKEN` alone. `REPOFLOOR_DETAIL=tool` and `REPOFLOOR_DEBUG=1` (errors
to stderr) work either way.

## What leaves your machine

The tool's name and a short target, cut to 120 characters. Nothing else: no file
contents, no command output, no prompts, no arguments.

| Tool | Target |
|---|---|
| `Read`, `Edit`, `Write`, `NotebookEdit` | The path relative to the project. Outside the project, only the file's name. |
| `Bash` | The program: `curl`, `python`. For a known multiplexer its subcommand too: `git commit`, `pnpm test`. Never an argument. |
| `Grep` | The directory searched. Never the pattern. |
| `Glob` | The glob. |
| `WebFetch` | The host. |
| `Agent` | The subagent's type. |
| anything else, MCP tools included | No target. |

`targetFor` in the script is the whole of this rule, and the tests pin it down. The
server cuts the target again, but it cannot un-send what a hook sent, so this file is
where the promise is kept.

## It never gets in the way

Every failure is swallowed, the request is abandoned after 1.2 seconds, the exit code
is always 0, and nothing is printed, so nothing reaches the model's context.
`PostToolUse` is registered as a background hook. If the API is down, the only thing
that changes is that the robot stops moving.
