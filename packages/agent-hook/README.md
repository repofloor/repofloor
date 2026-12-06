# @repofloor/agent-hook

Hook scripts that put your coding agent in the repository's office, as a robot at your
desk. One file per agent, no dependencies. Today: **Claude Code**
([`claude-code.mjs`](claude-code.mjs)), **Codex CLI** ([`codex.mjs`](codex.mjs)),
**Gemini CLI** ([`gemini.mjs`](gemini.mjs)), **Cursor** ([`cursor.mjs`](cursor.mjs)) and
**Aider** ([`aider.mjs`](aider.mjs)). What follows describes the Claude Code hook;
[Codex CLI](#codex-cli), [Gemini CLI](#gemini-cli) and [Cursor](#cursor) list what
differs. [Aider](#aider) has no hooks and works differently: read that section first.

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

## Codex CLI

The same thing for Codex, with `codex.mjs` in place of `claude-code.mjs` in the install
line. Codex's hooks are shaped like Claude Code's, so the events, the bounds and the
"never gets in the way" rules below are the same. What differs:

- **Where the hooks go.** Codex has no per-project hooks file that is yours alone: a
  repository's `.codex/hooks.json` is shared with everyone who clones it. So `install`
  adds the four hooks to your own `~/.codex/hooks.json` (`$CODEX_HOME` is honoured). The
  hook then runs in every project and sends only from the ones you have installed it
  for; anywhere else it exits without a request.
- **You have to trust it once.** Codex does not run a hook it has not been told to trust.
  After installing, open Codex, run `/hooks` and approve the new entries. The command is
  the same for every repository, so this is once per machine, and again only if the
  command changes.
- **The token is kept apart.** In `~/.config/repofloor/agent.json` Codex's tokens are
  under `codex.projects`, so one repository can have a Claude Code robot and a Codex
  robot, each with its own token.
- **`uninstall`** forgets the repository, and takes the hooks out of `~/.codex/hooks.json`
  when it was the last one.
- **What leaves your machine:**

| Tool | Target |
|---|---|
| `Bash` (Codex's shell tools) | As above: the program, a multiplexer's subcommand, never an argument. Codex may hand the call over as `["bash", "-lc", "…"]`; the script inside is what is read. |
| `apply_patch` | The first file the patch touches, relative to the project. Read from the patch's `*** Update File:` header; nothing else of the patch is looked at. |
| anything else, MCP tools included | No target. |

Needs a Codex with hooks on (`codex features list` shows `hooks … true`; it is the
default in current releases).

## Gemini CLI

The same thing for Gemini CLI, with `gemini.mjs` in the install line. Written against
Gemini CLI 0.62 to 0.72, where hooks are on by default (`hooksConfig.enabled`). What
differs:

- **Where the hooks go.** As with Codex, a repository's `.gemini/settings.json` is shared
  with everyone who clones it, so `install` adds the hooks to your own
  `~/.gemini/settings.json` (`GEMINI_CLI_HOME` is honoured). The hook runs in every
  project and sends only from the ones you have installed it for.
- **That file is your whole Gemini CLI configuration.** Everything else in it is kept, but
  it is rewritten as plain JSON. If it has comments, `install` refuses and leaves it
  alone; add the four entries by hand, copying the command from another machine or from
  `mergeHooks` in the script.
- **Other names for the same events.** `AfterTool` is a tool call, `AfterAgent` is the
  agent finishing its answer. `SessionStart` and `SessionEnd` are as elsewhere.
- **No background mode.** Gemini CLI waits for every hook, so each tool call waits for
  this one: a few tens of milliseconds normally, and at most 1.2 seconds when the server
  does not answer.
- **Trusted folders.** With Gemini CLI's folder trust on, hooks do not run in a folder
  you have not trusted, yours included.
- **It prints `{}`.** Gemini CLI reads a hook's stdout as JSON, so this hook's silence is
  an empty object.
- **The token** is under `gemini.projects` in `agent.json`.
- **What leaves your machine:**

| Tool | Target |
|---|---|
| `read_file`, `write_file`, `replace` | The path relative to the project. Outside the project, only the file's name. |
| `list_directory` | The directory, likewise. |
| `run_shell_command` | The program, a multiplexer's subcommand, never an argument. |
| `grep_search` | The directory searched. Never the pattern. |
| `glob` | The glob. |
| `web_fetch` | The host of the first URL in the prompt. Nothing else of the prompt. |
| anything else, MCP tools included | No target. |

## Cursor

The same thing for the agent in the Cursor app, with `cursor.mjs` in the install line.
Written against Cursor's hooks documentation (`hooks.json`, `"version": 1`). What differs:

- **Where the hooks go.** A repository's `.cursor/hooks.json` is shared with everyone who
  clones it, so `install` adds the hooks to your own `~/.cursor/hooks.json`. The hook
  runs in every project and sends only from the ones you have installed it for. A file
  there that is not plain JSON is left alone.
- **Other names.** The events are `sessionStart`, `postToolUse` (every tool), `stop` and
  `sessionEnd`; the session is Cursor's `conversation_id`.
- **It prints `{}`**, which is what Cursor's own example of a hook with nothing to say does.
- **Cloud agents are not shown.** They load hooks from the repository only, never from
  your home directory. So is anything Cursor's terminal product does through its own,
  different, hook system.
- **Cursor also runs Claude Code's hooks.** By default it loads `.claude/settings*.json`
  and runs what it finds there. If the Claude Code hook is installed in the same
  repository, that hook recognises an event that came from Cursor and stays quiet, so a
  Cursor tool call does not move the Claude Code robot.
- **The token** is under `cursor.projects` in `agent.json`. Your Cursor account's email,
  which Cursor puts in every hook's input, is not read and is not sent.
- **What leaves your machine:**

| Tool | Target |
|---|---|
| `Shell` | The program, a multiplexer's subcommand, never an argument. |
| `Read`, `Write`, `Delete` | The path relative to the project, when the input names it `file_path`, `path` or `target_file`. Cursor does not document these inputs; any other key is not read, and then there is no target. |
| `Grep` | The directory searched, if given as `path`. Never the pattern. |
| `Task` | The subagent's type. |
| anything else, `MCP:*` tools included | No target. |

## Aider

Aider has no hooks, so `aider.mjs` is a **launcher**: you start Aider through it, and it
reports while Aider runs. [ADR 0005](../../docs/adr/0005-aider-launcher.md) has the
options that were turned down and why. Written against Aider 0.86.2.

Install as above with `aider.mjs` in the line. That stores the token (under
`aider.projects` in `agent.json`) and keeps a copy of the script; nothing of Aider's is
touched — no `.aider.conf.yml`, no lint or test command, no git hook. Then start Aider
with the line the installer prints, and the arguments you always use. With the default
config directory that is:

```bash
node ~/.config/repofloor/aider.mjs run -- --model sonnet app.py
```

An alias makes that the default: `alias aider='node ~/.config/repofloor/aider.mjs run --'`.
**An Aider started any other way is not shown.**

- **What it does.** Starts Aider with your terminal untouched and exits with Aider's exit
  code. Ctrl-C stays Aider's. If the project is not set up, or the server is away, Aider
  runs exactly the same and nothing is sent.
- **What it reads.** While Aider runs, the launcher follows the chat history file Aider
  already writes (`.aider.chat.history.md`), from where it ended when Aider started.
  **That file holds your prompts, the model's replies and the code.** The launcher looks
  for three kinds of line that Aider writes about itself and passes over everything
  else; `callFor` in the script is the whole of that rule. A line counts as Aider's own
  only if it ends the way Aider ends its lines (two spaces); the model's reply is in the
  same file, which is why an edit is also checked against the files that exist. What
  that leaves: a reply that quotes a line shaped exactly like Aider's `Running …`, two
  trailing spaces included, would be read as a command, and up to three plain words of
  it sent. Not seen, not impossible. This is a weaker position than
  the hooks', which are never handed the conversation at all, and it is the price of
  Aider having no hooks.
- **What leaves your machine:**

| Line in the history | Sent |
|---|---|
| `> Applied edit to <path>` | `Edit` and the path relative to the project, if it is an existing file inside it. |
| `> Running <command>` | `Bash` and the program, a multiplexer's subcommand, never an argument. |
| `> Commit <hash> <message>` | `Commit`. Not the hash, not the message. |
| anything else | Nothing. |

- **When.** The session starts when the launcher does and ends when Aider exits. Lines
  are picked up within a third of a second.
- **If you moved the history file** with `--chat-history-file` or
  `AIDER_CHAT_HISTORY_FILE`, the launcher follows it there. If you moved it in
  `.aider.conf.yml` or in a `.env` file it is not found: pass the option on the command
  line as well.
- **Two Aiders in one repository** write to the same history file, so each launcher
  reports what both do.
- **`REPOFLOOR_AIDER_BIN`** names the program to start, if `aider` is not on your `PATH`.

## It never gets in the way

Every failure is swallowed, the request is abandoned after 1.2 seconds, the exit code
is always 0, and nothing is printed, so nothing reaches the model's context.
`PostToolUse` is registered as a background hook. If the API is down, the only thing
that changes is that the robot stops moving.
