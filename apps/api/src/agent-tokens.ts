/**
 * Agent tokens: how a coding agent on somebody's machine says who it is (ADR 0004).
 *
 * A token is an identity — this user, this repository, this agent — and never a
 * permission. Whether its events are accepted is still GitHub's answer, asked on every
 * event (agent-access.ts, CLAUDE.md rule 6).
 *
 * Only the SHA-256 of a token is ever stored. The token itself is 256 bits of
 * randomness, so there is nothing to brute-force and a plain hash is the right tool; a
 * leaked table is then a list of who minted what, not a set of working keys.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AgentProvider } from "@repofloor/protocol";
import type { Queryable } from "./db.js";

export const AGENT_TOKEN_PREFIX = "rfa_";
export const DEFAULT_AGENT_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_AGENT_TOKENS_PER_USER = 20;

export const AGENT_PROVIDERS = [
  "claude-code",
  "codex",
  "gemini-cli",
  "copilot",
  "cursor",
  "aider",
  "other",
] as const satisfies readonly AgentProvider[];

export interface AgentTokenRecord {
  /** Public handle, used to list and revoke. Not a secret. */
  id: string;
  /** Hex SHA-256 of the token. */
  hash: string;
  /** The GitHub login that minted it, and that owns the agent. */
  login: string;
  /** "owner/repo". A token moves a robot in exactly one office. */
  officeId: string;
  /** The agent's name within its owner: the last part of `agent:<login>:<name>`. */
  name: string;
  provider: AgentProvider;
  createdAt: string;
  expiresAt: string;
}

export interface AgentTokenStore {
  insert(record: AgentTokenRecord): Promise<void>;
  byHash(hash: string): Promise<AgentTokenRecord | undefined>;
  /** By owner, case-insensitively — GitHub logins are. Oldest first. */
  listByLogin(login: string): Promise<AgentTokenRecord[]>;
  /** True when a row was removed. The login is part of the key: nobody revokes another's. */
  remove(id: string, login: string): Promise<boolean>;
}

export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** A fresh token and the only two things kept about it. The token is returned once. */
export function newAgentToken(): { id: string; token: string; hash: string } {
  const token = `${AGENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { id: randomUUID(), token, hash: hashAgentToken(token) };
}

/** Process-local tokens. Lost on restart; fine without `DATABASE_URL`. */
export class InMemoryAgentTokenStore implements AgentTokenStore {
  readonly #byId = new Map<string, AgentTokenRecord>();

  async insert(record: AgentTokenRecord): Promise<void> {
    this.#byId.set(record.id, record);
  }

  async byHash(hash: string): Promise<AgentTokenRecord | undefined> {
    for (const record of this.#byId.values()) if (record.hash === hash) return record;
    return undefined;
  }

  async listByLogin(login: string): Promise<AgentTokenRecord[]> {
    const wanted = login.toLowerCase();
    return [...this.#byId.values()]
      .filter((record) => record.login.toLowerCase() === wanted)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  async remove(id: string, login: string): Promise<boolean> {
    const record = this.#byId.get(id);
    if (!record || record.login.toLowerCase() !== login.toLowerCase()) return false;
    return this.#byId.delete(id);
  }
}

interface Row {
  id: string;
  token_hash: string;
  login: string;
  office_id: string;
  name: string;
  provider: string;
  created_at: Date | string;
  expires_at: Date | string;
}

/** `agent_tokens` from `migrations/006_agent_tokens.sql`, plain SQL (ADR 0001). */
export class PostgresAgentTokenStore implements AgentTokenStore {
  readonly #db: Queryable;

  constructor(db: Queryable) {
    this.#db = db;
  }

  async insert(record: AgentTokenRecord): Promise<void> {
    await this.#db.query(
      `insert into agent_tokens (id, token_hash, login, office_id, name, provider, created_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        record.id,
        record.hash,
        record.login,
        record.officeId,
        record.name,
        record.provider,
        record.createdAt,
        record.expiresAt,
      ],
    );
  }

  async byHash(hash: string): Promise<AgentTokenRecord | undefined> {
    const { rows } = await this.#db.query<Row>(`${SELECT} where token_hash = $1`, [hash]);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async listByLogin(login: string): Promise<AgentTokenRecord[]> {
    const { rows } = await this.#db.query<Row>(
      `${SELECT} where lower(login) = lower($1) order by created_at, id`,
      [login],
    );
    return rows.map(fromRow);
  }

  async remove(id: string, login: string): Promise<boolean> {
    const { rowCount } = await this.#db.query(
      "delete from agent_tokens where id = $1 and lower(login) = lower($2)",
      [id, login],
    );
    return (rowCount ?? 0) > 0;
  }
}

const SELECT = `select id, token_hash, login, office_id, name, provider, created_at, expires_at
                  from agent_tokens`;

const iso = (value: Date | string): string => new Date(value).toISOString();

function fromRow(row: Row): AgentTokenRecord {
  return {
    id: row.id,
    hash: row.token_hash,
    login: row.login,
    officeId: row.office_id,
    name: row.name,
    provider: (AGENT_PROVIDERS as readonly string[]).includes(row.provider)
      ? (row.provider as AgentProvider)
      : "other",
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
  };
}
