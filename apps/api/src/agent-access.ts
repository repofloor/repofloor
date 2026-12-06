/**
 * "May this user put a robot in this office?" — asked of GitHub, as the App.
 *
 * An agent token names a user and a repository; it does not carry a GitHub token, so
 * the read check in access.ts (which asks with the caller's own token) cannot be used.
 * Instead the service asks, with an installation token, what that user's permission on
 * the repository is, and accepts `admin` or `write` (ADR 0004 decision 2).
 *
 * Still not a second ACL (CLAUDE.md rule 6): nothing here is recorded beyond a short
 * cache, dropped on the same deliveries that clear the read cache.
 */

import { DEFAULT_ACCESS_TTL_MS, DEFAULT_GITHUB_API_URL } from "./access.js";
import type { GitHubAppAuth } from "./app-auth.js";
import type { InstallationStore } from "./installations.js";

export type AgentAccessDecision =
  | { allowed: true }
  /** GitHub says no, or the App is not installed where it could be asked. */
  | { allowed: false; reason: "forbidden" }
  /** GitHub could not be asked. We fail closed. */
  | { allowed: false; reason: "unavailable" };

export interface AgentAccess {
  canWrite(officeId: string, login: string): Promise<AgentAccessDecision>;
  invalidateOffice(officeId: string): void;
}

export interface GitHubAgentAccessOptions {
  appAuth: Pick<GitHubAppAuth, "installationToken">;
  installations: Pick<InstallationStore, "byAccount">;
  apiUrl?: string | undefined;
  ttlMs?: number | undefined;
  maxEntries?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => number) | undefined;
}

interface CacheEntry {
  officeId: string;
  allowed: boolean;
  expiresAt: number;
}

export class GitHubAgentAccess implements AgentAccess {
  readonly #appAuth: Pick<GitHubAppAuth, "installationToken">;
  readonly #installations: Pick<InstallationStore, "byAccount">;
  readonly #apiUrl: string;
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #cache = new Map<string, CacheEntry>();

  constructor(options: GitHubAgentAccessOptions) {
    this.#appAuth = options.appAuth;
    this.#installations = options.installations;
    this.#apiUrl = (options.apiUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
    this.#ttlMs = options.ttlMs ?? DEFAULT_ACCESS_TTL_MS;
    this.#maxEntries = options.maxEntries ?? 10_000;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  async canWrite(officeId: string, login: string): Promise<AgentAccessDecision> {
    const key = `${login.toLowerCase()} ${officeId}`;
    const hit = this.#cache.get(key);
    if (hit && hit.expiresAt > this.#now()) return decision(hit.allowed);

    let allowed: boolean;
    try {
      allowed = await this.#ask(officeId, login);
    } catch {
      // Never cached: an outage must neither lock an agent out for a minute nor let one in.
      return { allowed: false, reason: "unavailable" };
    }

    if (this.#cache.size >= this.#maxEntries && !this.#cache.has(key)) {
      const oldest = this.#cache.keys().next();
      if (!oldest.done) this.#cache.delete(oldest.value);
    }
    this.#cache.set(key, { officeId, allowed, expiresAt: this.#now() + this.#ttlMs });
    return decision(allowed);
  }

  invalidateOffice(officeId: string): void {
    for (const [key, entry] of this.#cache) if (entry.officeId === officeId) this.#cache.delete(key);
  }

  /** Cached decisions, for tests and logging. */
  get size(): number {
    return this.#cache.size;
  }

  async #ask(officeId: string, login: string): Promise<boolean> {
    const [owner, repo] = officeId.split("/");
    if (!owner || !repo || !login) return false;

    const installation = await this.#installations.byAccount(owner);
    if (!installation || installation.suspended) return false;

    const token = await this.#appAuth.installationToken(installation.installationId);
    const res = await this.#fetch(
      `${this.#apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
        `/collaborators/${encodeURIComponent(login)}/permission`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "repofloor-api",
        },
      },
    );

    // 404: the repository is not one this installation can see, or the user is unknown.
    if (res.status === 404) return false;
    // 401 and 403 are about *our* token or rate limit, not about the user, so they are
    // an unknown rather than a "no".
    if (res.status !== 200) throw new Error(`github_permission_status_${res.status}`);

    // The legacy base role: maintain is reported as write, triage as read.
    const body = (await res.json()) as { permission?: unknown };
    return body.permission === "admin" || body.permission === "write";
  }
}

function decision(allowed: boolean): AgentAccessDecision {
  return allowed ? { allowed: true } : { allowed: false, reason: "forbidden" };
}
