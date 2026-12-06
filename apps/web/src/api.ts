/**
 * The api, as this page sees it.
 *
 * Every call is same-origin and carries the session cookie; nothing here ever handles
 * a GitHub token, because the whole point of the api holding sessions in memory is
 * that the browser never sees one.
 *
 * The failure vocabulary is small on purpose, and rule 6 is why: `404` and a refused
 * read are the same answer from the api (whether a private repository exists is itself
 * private), so this page cannot do anything cleverer than offer to sign in. There is no
 * second ACL to consult and no "you need access" to render, because we do not know that.
 */

import { assertOfficeState, type OfficeEvent, type OfficeState } from "@repofloor/protocol";
import { normalizeBase, officeApiPath, officeEventsPath } from "./endpoints.js";

export type FailureKind =
  /** Not signed in (or signed out), and the thing asked for is not public. */
  | "unauthenticated"
  /** No such office — or one we may not know about. Identical answers, deliberately. */
  | "not_found"
  /** The api could not ask GitHub, or is not there. Try again later. */
  | "unavailable"
  /** The network failed under us. */
  | "offline"
  /** A 2xx we could not make sense of. */
  | "bad_response";

export class ApiError extends Error {
  readonly kind: FailureKind;
  readonly status: number | undefined;

  constructor(kind: FailureKind, status?: number, message?: string) {
    super(message ?? `${kind}${status ? ` (${status})` : ""}`);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

/** HTTP status → what the page should do about it. */
export function failureFor(status: number): FailureKind {
  if (status === 401) return "unauthenticated";
  if (status === 404) return "not_found";
  if (status === 403) return "not_found";
  return "unavailable";
}

/** `GET /auth/me`. */
export interface Viewer {
  login: string;
  id: number;
  avatarUrl?: string;
  expiresAt: string;
}

/** One row of `GET /offices`. Mirrors `OfficeSummary` in `apps/api/src/authorize.ts`. */
export interface OfficeSummary {
  officeId: string;
  name: string;
  buildingId: string;
  private?: boolean;
  generatedAt: string;
  actors: number;
}

export interface OfficeListing {
  offices: OfficeSummary[];
  /**
   * The api left at least one office out because GitHub could not be asked about it.
   * Shown to the reader rather than swallowed: a short list that looks complete is
   * worse than a short list that says it is short.
   */
  partial: boolean;
}

export interface OfficeHistory {
  officeId: string;
  events: OfficeEvent[];
  /** The span held more than one request returns; narrow it to see the rest. */
  truncated: boolean;
}

/** One row of `GET /agent/tokens`. Never the token: that is shown once, at minting. */
export interface AgentTokenSummary {
  id: string;
  officeId: string;
  name: string;
  provider: string;
  createdAt: string;
  expiresAt: string;
}

/** The answer to minting: the summary, and the token for the only time it exists here. */
export interface MintedAgentToken extends AgentTokenSummary {
  token: string;
}

export interface AgentTokenRequest {
  office: string;
  provider: string;
  /** Left out, the api names the agent after its provider. */
  name?: string;
}

export interface Session {
  viewer: Viewer | null;
  /** False when the server has no sign-in configured: `/auth/github` would answer 501. */
  signIn: boolean;
}

export interface ApiClientOptions {
  /** Empty means this page's own origin, which is the deployment we document. */
  base?: string;
  fetchImpl?: typeof fetch;
}

export class ApiClient {
  readonly #base: string;
  readonly #fetch: typeof fetch;

  constructor(options: ApiClientOptions = {}) {
    this.#base = normalizeBase(options.base ?? "");
    this.#fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /**
   * Who is signed in, and whether this server can sign anybody in at all. Both `401`
   * (nobody signed in) and `501` (sign-in not configured) are "no viewer", and neither
   * is an error — but only after the first is a sign-in link worth offering.
   */
  async session(): Promise<Session> {
    try {
      return { viewer: await this.#get<Viewer>("/auth/me"), signIn: true };
    } catch (err) {
      if (err instanceof ApiError && err.status === 501) return { viewer: null, signIn: false };
      if (err instanceof ApiError && err.kind === "unauthenticated") return { viewer: null, signIn: true };
      throw err;
    }
  }

  /** Who is signed in, or `null`. Not an error: being anonymous is a normal state. */
  async viewer(): Promise<Viewer | null> {
    return (await this.session()).viewer;
  }

  async offices(): Promise<OfficeListing> {
    const listing = await this.#get<OfficeListing>("/offices");
    if (!Array.isArray(listing.offices)) throw new ApiError("bad_response");
    return { offices: listing.offices, partial: listing.partial === true };
  }

  /**
   * The events behind an office, for replay. Behind the same authorization as the
   * snapshot — the server decides that, this only asks.
   */
  async officeEvents(officeId: string, span?: { from?: string; to?: string }): Promise<OfficeHistory> {
    const body = await this.#get<OfficeHistory>(officeEventsPath(officeId, span));
    if (!Array.isArray(body.events)) throw new ApiError("bad_response");
    return { officeId, events: body.events, truncated: body.truncated === true };
  }

  async office(officeId: string): Promise<OfficeState> {
    const state = await this.#get<unknown>(officeApiPath(officeId));
    try {
      assertOfficeState(state);
    } catch (err) {
      throw new ApiError("bad_response", 200, err instanceof Error ? err.message : undefined);
    }
    return state;
  }

  /**
   * The viewer's agent tokens (ADR 0004). `501` means the server has no App identity
   * and cannot accept agents at all; the caller reads that off `error.status`.
   */
  async agentTokens(): Promise<AgentTokenSummary[]> {
    const body = await this.#get<{ tokens?: unknown }>("/agent/tokens");
    if (!Array.isArray(body.tokens)) throw new ApiError("bad_response");
    return body.tokens as AgentTokenSummary[];
  }

  async mintAgentToken(request: AgentTokenRequest): Promise<MintedAgentToken> {
    const response = await this.#request("/agent/tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    let minted: MintedAgentToken;
    try {
      minted = (await response.json()) as MintedAgentToken;
    } catch {
      throw new ApiError("bad_response", response.status);
    }
    if (typeof minted.token !== "string" || typeof minted.id !== "string") throw new ApiError("bad_response", response.status);
    return minted;
  }

  async revokeAgentToken(id: string): Promise<void> {
    await this.#request(`/agent/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async logout(): Promise<void> {
    await this.#request("/auth/logout", { method: "POST" });
  }

  async #get<T>(path: string): Promise<T> {
    const response = await this.#request(path, { method: "GET" });
    try {
      return (await response.json()) as T;
    } catch {
      throw new ApiError("bad_response", response.status);
    }
  }

  async #request(path: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${path}`, {
        ...init,
        // Same-origin is the default, stated anyway: the session cookie is the only
        // identity this page has, and losing it silently would look like a 401.
        credentials: "same-origin",
        headers: { accept: "application/json", ...(init.headers ?? {}) },
        cache: "no-store",
      });
    } catch {
      throw new ApiError("offline");
    }
    if (!response.ok) throw new ApiError(failureFor(response.status), response.status);
    return response;
  }
}
