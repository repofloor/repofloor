# ADR 0004 — Agent tokens and `POST /agent/events`

- **Status:** accepted
- **Date:** 2026-12-06
- **Deciders:** @aliosmanmho (sole maintainer)
- **Builds on:** [ADR 0001](0001-full-mode-stack.md) (GitHub is the only ACL, the
  database holds no credential) and [ADR 0003](0003-history-and-replay.md) (the history
  and the snapshot are one fact written twice)

## Context

The protocol has carried `agent.tool_call` and `agent.session` since Phase 0, the
reducer applies them and the engine draws the robot. Nothing can send them. Every event
the service accepts today is a GitHub delivery, and its origin is proven by GitHub's
signature. A coding agent runs on somebody's laptop: there is no signature to check, so
the service needs its own way to answer two questions about each event.

1. **Who is sending it?** A hook script cannot walk an OAuth redirect on every tool
   call, and a browser session cookie does not belong in a shell profile.
2. **May they put a robot in this office?** Rule 6 says GitHub answers that, not us.

Two earlier decisions press on the answer. The database holds no credential at all
(migration 002 says so in as many words), and there is no permissions table.

## Decision 1 — An agent token is a long random secret, and only its hash is kept

A signed-in user mints a token for **one repository**. The token is `rfa_` followed by
32 random bytes, shown once in the response to the mint and never again. The database
stores its SHA-256 and nothing that can be turned back into it.

A plain hash is enough here, and a password KDF would be the wrong tool: the input is
256 bits of randomness, so there is nothing to brute-force, and the lookup happens on
every tool call. What the hash buys is that a leaked `agent_tokens` table is a list of
who minted what, not a set of working keys. That keeps the sentence "the database holds
no credential" true in the sense it was written in.

Tokens expire (90 days by default) and can be listed and revoked by their owner.
Revoking deletes the row. A user holds at most 20.

## Decision 2 — The token is an identity; GitHub still decides

The token says *which user, which repository, which agent*. It does not say *allowed*.
On every event the service asks GitHub, as the App, what that user's permission on that
repository is (`GET /repos/{owner}/{repo}/collaborators/{username}/permission`) and
accepts the event only for `admin` or `write`. The answer is cached for 60 seconds per
(user, repository) and dropped on the same `member` and `installation_repositories`
deliveries that already clear the read cache.

So removing somebody from a repository stops their agent within a minute, with no token
to hunt down, and there is still no table that says who may do what. The same check
runs when the token is minted.

**Write, not read.** Reading a public repository is something everyone can do. If read
were enough, anyone could seat a robot in any public office.

This needs the App identity. Without `GITHUB_APP_ID` and its key the agent routes answer
`501`, the same way `/auth/...` does without a client id. The endpoint is documented as
needing only the Metadata permission the App already has. **It has not yet been run
against the real github.com as an installation**; that is owed, like the sign-in walk
was before 2D.

### Considered and not chosen

- **Check once at mint, trust the token until it expires.** No App identity needed, but
  a removed collaborator keeps a working robot for up to 90 days. That is a second ACL
  with a slow clock.
- **Have the hook send the user's own GitHub token.** No new credential type, but a
  GitHub token with repository access would then sit in a hook script and travel on
  every tool call, to buy what a token that can only move a robot buys.

## Decision 3 — The server does not trust the producer

- **Time is the server's.** `event.at` is stamped on arrival. A laptop clock would let
  an event land anywhere in the history.
- **Truncation happens twice.** Producers are asked to cut `target` to 120 characters;
  the server cuts it again, and `tool` to 64. "No file contents leave the machine" is a
  promise the hook makes; the server can only bound the damage if a hook breaks it.
- **Ids are namespaced by token.** The event id is `agent:<token id>:<session>:<seq>`.
  The dedup ledger is global, so without the prefix one user could pre-empt another's
  ids.
- **Rate limit per token**, 120 events a minute, in process. A runaway hook must not be
  able to grow an office's history without bound.
- **The office must already exist.** An agent event never creates an office; only a
  signed GitHub delivery does.

## Consequences

- Agent events take the same path as webhook events: reduce, save, append to the
  history, publish. A replay therefore shows the robots too, with the tool and the
  truncated target of each call. That is consistent with ADR 0003, and it is also the
  most detailed record the service keeps about anyone's working day. If that turns out
  to be more than rule 6 wants, the place to change it is here: keep `agent.session` in
  the history and drop `agent.tool_call` from it.
- The rate limit is per process. With more than one `apps/api` instance the effective
  limit multiplies; fine until it is not, and D4 is where that gets revisited.
- `agent_tokens` is the first table keyed by a GitHub login. It is not an ACL: a row
  grants nothing on its own.
