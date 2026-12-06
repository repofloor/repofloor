-- Agent tokens (ADR 0004): how a coding agent on somebody's machine identifies itself
-- to `POST /agent/events`.
--
-- No credential lives here. `token_hash` is the SHA-256 of a 256-bit random token that
-- was shown to its owner once and is stored nowhere; the hash cannot be turned back
-- into it. The sentence in 002 still holds: the database holds no credential at all.
--
-- This table is **not** an ACL either (CLAUDE.md rule 6). A row says who minted a
-- token for which repository. Whether that user may still put a robot in that office
-- is asked of GitHub on every event; a row on its own grants nothing.
--
-- Plain Postgres only (ADR 0001): no extension, no vendor SQL.

create table if not exists agent_tokens (
  id         text primary key,
  token_hash text not null unique,
  login      text not null,
  -- "owner/repo": a token moves a robot in exactly one office.
  office_id  text not null,
  -- The agent's name within its owner, the last part of `agent:<login>:<name>`.
  name       text not null,
  provider   text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Listing and revoking go by owner, case-insensitively, because GitHub logins are.
create index if not exists agent_tokens_login_idx on agent_tokens (lower(login));
