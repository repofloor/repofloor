# ADR 0005 — Aider is launched, not hooked

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** @aliosmanmho (sole maintainer)
- **Builds on:** [ADR 0004](0004-agent-tokens.md) (agent tokens, `POST /agent/events`, and
  the promise about what a hook sends)

## Context

Claude Code, Codex CLI, Gemini CLI and Cursor each run a command after a tool call and
hand it a description of the call. A Repofloor hook is that command. Aider (0.86.2, the
release this was written against) has nothing of the kind, and its maintainer has
answered the requests for one by pointing at the lint and test commands.

So there is no place to put a hook. What Aider does offer is a set of options that each
do something else, and a set of files it writes while it runs.

## Options

1. **`--lint-cmd` as the reporter.** Runs once per edited file with the path as its last
   argument. But there is one command per language and the last one wins: ours would
   replace the user's linter, or Aider's built-in one, and a non-zero exit makes Aider
   ask the model to "fix" something. It also says nothing about commands or commits, and
   nothing at all for files whose language Aider cannot detect.
2. **`--notifications-command`.** Fires when Aider waits for input. It is given no
   arguments, no environment and no stdin, it blocks the prompt, and it needs
   `--notifications` on as well. It could say "idle" and nothing else.
3. **A git `post-commit` hook.** Aider commits with `--no-verify`, which does not skip
   `post-commit`, and its commits carry a `Co-authored-by: aider` trailer. But this
   writes into the repository's hooks, reports only what was committed (with
   `--no-auto-commits`, nothing), and reports it for everyone who commits there.
4. **`--analytics-log`.** A JSONL trace that works with analytics off. It has no file
   names, no commands and no session id: it can say that Aider is talking to a model.
5. **The Python scripting API.** `Coder` exposes `aider_edited_files`. Aider's own
   documentation says the API is unsupported and may change without notice, and it would
   make the adapter a Python program that replaces the `aider` command.
6. **Follow the chat history file.** Aider appends everything it prints to
   `.aider.chat.history.md` as it happens, including, as blockquote lines it writes
   itself, `Applied edit to <path>`, `Running <command>` and `Commit <hash> <message>`.
   Something has to be running to follow the file, and something has to know when the
   session starts and ends.

## Decision

**Aider is started through a launcher**: `node aider.mjs run -- <aider's arguments>`.
The launcher starts Aider as a child with the terminal untouched, follows the chat
history file while it runs (option 6), and exits with Aider's exit code.

- It is the only option that changes nothing about what Aider does. No Aider option is
  set, no configuration file of Aider's is written, no git hook is installed.
- The launcher's own lifetime is the session: it sends `start` before Aider starts and
  `end` when Aider exits. There is no per-reply "finished" signal; the reducer's decay
  takes the robot from working to idle, as it does for a person.
- It reads three kinds of line and no others. `callFor` in the script is the whole of
  that rule, as `targetFor` is in the hooks.

## Consequences

- **The user has to change how they start Aider.** Every other agent is set up once and
  forgotten. An Aider started the usual way is simply not shown. The installer and the
  agents page say so; an alias is the user's to add.
- **The launcher reads a file that holds the conversation.** The hooks are handed one
  tool call; this reads prompts, replies and diffs to find three kinds of line. Nothing
  else is parsed, kept or sent, and a test runs a session with a secret in the prompt,
  the reply, the diff, a command's arguments and a commit message and checks that no
  request contains it. But the promise is now "we read it and send none of it", which is
  weaker than "we are never given it", and the README says that plainly.
- **A reply can imitate Aider's own lines.** The model's text goes into the same file.
  Aider ends its own lines with two spaces and writes a reply as it came, so a line
  without them is not read; a reply can still end a line that way, so an edit is also
  reported only for a path that is an existing file inside the project, and a command is
  cut to its program whoever wrote the line. A forged command line could therefore send
  up to three bare words of a reply (a "program" and two "subcommands"). That gap is
  narrowed, not closed. A forged edit line can only make the robot look as if it edited
  a real file.
- **Two Aiders in one repository** share the history file, so each launcher reports both.
- **Bound to Aider's wording.** If a release rewords `Applied edit to`, that kind of
  event silently stops. Nothing breaks; the robot gets quieter. The formats are pinned in
  the tests with the version they were read from.
- **A history file moved in `.aider.conf.yml` is not found.** The option and the
  environment variable are honoured; reading YAML would cost the script its "no
  dependencies". Documented.
- **Ctrl-C.** The terminal sends an interrupt to the launcher as well as to Aider, and
  Aider treats it as "stop this reply". The launcher ignores it and leaves when Aider
  does. Tested with a stand-in; not with Aider.
- If Aider grows hooks (an issue asking for them was open when this was written), this
  ADR is superseded and `aider.mjs` becomes a hook like the others.
