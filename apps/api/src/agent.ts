/**
 * The agent routes (ADR 0004).
 *
 *   POST   /agent/tokens        mint a token for one repository   ─┐ signed-in user
 *   GET    /agent/tokens        the caller's tokens, never hashes  │ (session cookie)
 *   DELETE /agent/tokens/:id    revoke one                        ─┘
 *   POST   /agent/events        one event from a coding agent, `Authorization: Bearer rfa_…`
 *
 * The three token routes change state on a cookie. The session cookie is
 * `SameSite=Lax`, which a browser does not send on a cross-site POST or DELETE, so a
 * third-party page cannot mint or revoke on someone's behalf.
 *
 * Nothing here decides who may write: every path ends in `AgentAccess.canWrite`, which
 * asks GitHub (CLAUDE.md rule 6).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { agentActorId, type Actor, type AgentProvider, type OfficeEvent } from "@repofloor/protocol";
import { bearerToken } from "./access.js";
import type { AgentAccess } from "./agent-access.js";
import {
  AGENT_PROVIDERS,
  AGENT_TOKEN_PREFIX,
  DEFAULT_AGENT_TOKEN_TTL_MS,
  MAX_AGENT_TOKENS_PER_USER,
  hashAgentToken,
  newAgentToken,
  type AgentTokenRecord,
  type AgentTokenStore,
} from "./agent-tokens.js";
import { json, readBody } from "./http.js";
import { ingestAgentEvents, type IngestDeps } from "./ingest.js";
import type { SignIn } from "./sign-in.js";
import type { OfficeStore } from "./store.js";

/** An agent request is a few short strings; anything larger is not one. */
export const MAX_AGENT_BODY_BYTES = 16 * 1024;
export const MAX_TOOL_LENGTH = 64;
/** The protocol's own bound on `AgentToolCall.target`. */
export const MAX_TARGET_LENGTH = 120;
export const DEFAULT_AGENT_EVENTS_PER_MINUTE = 120;

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SESSION = /^[A-Za-z0-9_.-]{1,64}$/;
const OFFICE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface AgentOptions {
  tokens: AgentTokenStore;
  access: AgentAccess;
  /** How long a minted token lives. Default 90 days. */
  tokenTtlMs?: number | undefined;
  /** Events one token may send per minute. Default 120. */
  eventsPerMinute?: number | undefined;
}

export interface AgentRoutesDeps extends AgentOptions {
  store: OfficeStore;
  publisher: IngestDeps["publisher"];
  signIn?: Pick<SignIn, "currentSession"> | undefined;
  now: () => string;
}

export type AgentInput =
  | { type: "tool_call"; session: string; seq: string; tool: string; target?: string }
  | { type: "session"; session: string; seq: string; phase: "start" | "end" };

type Obj = Record<string, unknown>;

/** Control characters out, whitespace collapsed, cut to `max`. */
function clean(value: string, max: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Validate one event body. The producer is asked to truncate; this truncates again,
 * because "no file contents leave the machine" is the hook's promise and the server
 * can only bound what a broken hook sends.
 */
export function parseAgentEvent(body: unknown): { ok: true; input: AgentInput } | { ok: false; detail: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, detail: "body must be a JSON object" };
  }
  const obj = body as Obj;

  const session = obj["session"];
  if (typeof session !== "string" || !SESSION.test(session)) {
    return { ok: false, detail: "session must be 1-64 characters of A-Z a-z 0-9 _ . -" };
  }

  // A counter or the provider's own id for the call: either way, unique in the session.
  const rawSeq = obj["seq"];
  const seq = typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? String(rawSeq) : rawSeq;
  if (typeof seq !== "string" || !SESSION.test(seq)) {
    return { ok: false, detail: "seq must be a non-negative integer or a short id" };
  }

  if (obj["type"] === "session") {
    const phase = obj["phase"];
    if (phase !== "start" && phase !== "end") return { ok: false, detail: "phase must be start or end" };
    return { ok: true, input: { type: "session", session, seq, phase } };
  }

  if (obj["type"] === "tool_call") {
    const tool = typeof obj["tool"] === "string" ? clean(obj["tool"], MAX_TOOL_LENGTH) : "";
    if (!tool) return { ok: false, detail: "tool must be a non-empty string" };
    const rawTarget = obj["target"];
    if (rawTarget !== undefined && typeof rawTarget !== "string") {
      return { ok: false, detail: "target must be a string" };
    }
    const target = rawTarget === undefined ? "" : clean(rawTarget, MAX_TARGET_LENGTH);
    return { ok: true, input: { type: "tool_call", session, seq, tool, ...(target ? { target } : {}) } };
  }

  return { ok: false, detail: "type must be tool_call or session" };
}

/** Fixed one-minute windows per key. In process: see ADR 0004, consequences. */
class RateLimiter {
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}

  /** Seconds until the caller may try again, or 0 when this request is within the limit. */
  take(key: string, now: number): number {
    const current = this.#windows.get(key);
    if (!current || now - current.start >= this.windowMs) {
      if (this.#windows.size >= 10_000) {
        for (const [k, w] of this.#windows) if (now - w.start >= this.windowMs) this.#windows.delete(k);
      }
      this.#windows.set(key, { start: now, count: 1 });
      return 0;
    }
    if (current.count >= this.limit) return Math.max(1, Math.ceil((current.start + this.windowMs - now) / 1000));
    current.count += 1;
    return 0;
  }
}

export interface AgentRoutes {
  /** Handles every `/agent/...` path. */
  handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>;
}

export function createAgentRoutes(deps: AgentRoutesDeps): AgentRoutes {
  const { tokens, access, store, publisher, signIn, now } = deps;
  const ttlMs = deps.tokenTtlMs ?? DEFAULT_AGENT_TOKEN_TTL_MS;
  const limiter = new RateLimiter(deps.eventsPerMinute ?? DEFAULT_AGENT_EVENTS_PER_MINUTE);

  async function readJson(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | undefined> {
    try {
      return { body: JSON.parse((await readBody(req, MAX_AGENT_BODY_BYTES)).toString("utf8")) };
    } catch (err) {
      const tooLarge = err instanceof Error && err.message === "body_too_large";
      json(res, tooLarge ? 413 : 400, { error: tooLarge ? "body_too_large" : "invalid_json" });
      return undefined;
    }
  }

  /** The signed-in login, or an answer already written. */
  async function owner(req: IncomingMessage, res: ServerResponse): Promise<string | undefined> {
    if (!signIn) {
      json(res, 501, { error: "sign_in_not_configured" });
      return undefined;
    }
    const session = await signIn.currentSession(req);
    if (!session) json(res, 401, { error: "unauthenticated", signIn: "/auth/github" });
    return session?.login;
  }

  const summary = (record: AgentTokenRecord) => ({
    id: record.id,
    officeId: record.officeId,
    name: record.name,
    provider: record.provider,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  });

  async function mint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const login = await owner(req, res);
    if (!login) return;
    const parsed = await readJson(req, res);
    if (!parsed) return;

    const body = (typeof parsed.body === "object" && parsed.body !== null ? parsed.body : {}) as Obj;
    const officeId = body["office"];
    if (typeof officeId !== "string" || !OFFICE.test(officeId)) {
      return json(res, 400, { error: "invalid_request", detail: 'office must be "owner/repo"' });
    }
    const provider = (body["provider"] ?? "other") as AgentProvider;
    if (!(AGENT_PROVIDERS as readonly unknown[]).includes(provider)) {
      return json(res, 400, { error: "invalid_request", detail: `provider must be one of ${AGENT_PROVIDERS.join(", ")}` });
    }
    const name = body["name"] ?? provider;
    if (typeof name !== "string" || !NAME.test(name)) {
      return json(res, 400, { error: "invalid_request", detail: "name must be 1-32 characters of a-z 0-9 -" });
    }

    // An unknown office and one this user may not write to answer alike: whether a
    // private repository exists is itself private.
    if (!(await store.load(officeId))) return json(res, 404, { error: "unknown_office", officeId });
    const decision = await access.canWrite(officeId, login);
    if (!decision.allowed) {
      return decision.reason === "unavailable"
        ? json(res, 503, { error: "access_check_unavailable", officeId })
        : json(res, 404, { error: "unknown_office", officeId });
    }

    // Expired tokens stop counting against the cap the moment anyone mints again.
    const nowIso = now();
    let held = 0;
    for (const record of await tokens.listByLogin(login)) {
      if (Date.parse(record.expiresAt) <= Date.parse(nowIso)) await tokens.remove(record.id, login);
      else held += 1;
    }
    if (held >= MAX_AGENT_TOKENS_PER_USER) {
      return json(res, 409, { error: "too_many_tokens", limit: MAX_AGENT_TOKENS_PER_USER });
    }

    const fresh = newAgentToken();
    const record: AgentTokenRecord = {
      id: fresh.id,
      hash: fresh.hash,
      login,
      officeId,
      name,
      provider,
      createdAt: nowIso,
      expiresAt: new Date(Date.parse(nowIso) + ttlMs).toISOString(),
    };
    await tokens.insert(record);
    // The only response that ever carries the token.
    return json(res, 201, { ...summary(record), token: fresh.token });
  }

  async function list(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const login = await owner(req, res);
    if (!login) return;
    const at = Date.parse(now());
    const live = (await tokens.listByLogin(login)).filter((record) => Date.parse(record.expiresAt) > at);
    return json(res, 200, { tokens: live.map(summary) });
  }

  async function revoke(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const login = await owner(req, res);
    if (!login) return;
    if (!(await tokens.remove(id, login))) return json(res, 404, { error: "unknown_token" });
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
  }

  async function events(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const presented = bearerToken(req.headers.authorization);
    const nowIso = now();
    const record = presented?.startsWith(AGENT_TOKEN_PREFIX)
      ? await tokens.byHash(hashAgentToken(presented))
      : undefined;
    // Unknown, revoked and expired are one answer: the holder learns nothing about which.
    if (!record || Date.parse(record.expiresAt) <= Date.parse(nowIso)) {
      res.setHeader("www-authenticate", 'Bearer realm="repofloor-agent", error="invalid_token"');
      return json(res, 401, { error: "invalid_token" });
    }

    const retryAfter = limiter.take(record.id, Date.parse(nowIso));
    if (retryAfter > 0) {
      res.setHeader("retry-after", String(retryAfter));
      return json(res, 429, { error: "rate_limited" });
    }

    const parsed = await readJson(req, res);
    if (!parsed) return;
    const event = parseAgentEvent(parsed.body);
    if (!event.ok) return json(res, 400, { error: "invalid_event", detail: event.detail });

    const decision = await access.canWrite(record.officeId, record.login);
    if (!decision.allowed) {
      return decision.reason === "unavailable"
        ? json(res, 503, { error: "access_check_unavailable" })
        : json(res, 403, { error: "forbidden" });
    }

    const actorId = agentActorId(record.login, record.provider, record.name);
    const actor: Actor = {
      id: actorId,
      kind: "agent",
      name: record.name,
      agent: { provider: record.provider, ownerId: record.login },
    };
    // Namespaced by token: the dedup ledger is global, and without the prefix one
    // user could pre-empt another's ids. Time is ours, never the producer's clock.
    const base = {
      id: `agent:${record.id}:${event.input.session}:${event.input.seq}`,
      at: nowIso,
      officeId: record.officeId,
      actorId,
    };
    const officeEvent: OfficeEvent =
      event.input.type === "session"
        ? { ...base, type: "agent.session", phase: event.input.phase }
        : {
            ...base,
            type: "agent.tool_call",
            call: {
              at: nowIso,
              tool: event.input.tool,
              ...(event.input.target ? { target: event.input.target } : {}),
            },
          };

    const result = await ingestAgentEvents(
      { officeId: record.officeId, actor, events: [officeEvent] },
      { store, publisher },
    );
    if (!result) return json(res, 404, { error: "unknown_office" });
    return json(res, 202, { applied: result.applied.length });
  }

  return {
    async handle(req, res, path) {
      const notAllowed = (): void => json(res, 405, { error: "method_not_allowed" });

      if (path === "/agent/events") return req.method === "POST" ? events(req, res) : notAllowed();
      if (path === "/agent/tokens") {
        if (req.method === "POST") return mint(req, res);
        if (req.method === "GET") return list(req, res);
        return notAllowed();
      }
      const one = path.match(/^\/agent\/tokens\/([^/]+)$/);
      if (one) return req.method === "DELETE" ? revoke(req, res, decodeURIComponent(one[1]!)) : notAllowed();

      return json(res, 404, { error: "not_found" });
    },
  };
}
