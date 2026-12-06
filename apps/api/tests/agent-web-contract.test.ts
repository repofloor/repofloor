/**
 * `apps/web`'s client against the real routes. The browser's `ApiClient` is written in
 * another package to this one's wire format, and the two meet only over HTTP — the
 * same kind of drift `apps/web/src/wire.ts` is exposed to, here with something
 * checking it.
 *
 * Imported by path, not as a workspace dependency: a browser bundle and a server
 * package must not depend on each other, and a test may look at both.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createApp } from "../src/app.ts";
import { AGENT_PROVIDERS, InMemoryAgentTokenStore, hashAgentToken } from "../src/agent-tokens.ts";
import { GitHubOAuth } from "../src/oauth.ts";
import { InMemorySessionStore, signValue } from "../src/session.ts";
import { SESSION_COOKIE, SignIn } from "../src/sign-in.ts";
import { signWebhook } from "../src/signature.ts";
import { ApiClient, ApiError } from "../../web/src/api.ts";
import { AGENT_NAME, PROVIDERS } from "../../web/src/agents.ts";

const OFFICE = "repofloor/repofloor";

async function withClient<T>(
  fn: (as: (login: string | undefined) => Promise<ApiClient>, tokens: InMemoryAgentTokenStore) => Promise<T>,
  agents = true,
): Promise<T> {
  const sessions = new InMemorySessionStore();
  const tokens = new InMemoryAgentTokenStore();
  const app = createApp({
    webhookSecret: "w",
    signIn: new SignIn({
      oauth: new GitHubOAuth({ clientId: "i", clientSecret: "s" }),
      sessions,
      cookieSecret: "c",
      baseUrl: "http://localhost",
    }),
    ...(agents
      ? {
          agents: {
            tokens,
            access: {
              canWrite: async (_office, login) =>
                login === "alice" ? { allowed: true } : { allowed: false, reason: "forbidden" },
              invalidateOffice() {},
            },
          },
        }
      : {}),
  });
  const server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;

  const payload = JSON.stringify({
    repository: { full_name: OFFICE, name: "repofloor", private: true, owner: { login: "repofloor", type: "Organization" } },
    ref: "refs/heads/main",
    commits: [{ id: "a" }],
    sender: { login: "alice" },
  });
  await fetch(`${base}/webhook`, {
    method: "POST",
    headers: { "x-github-event": "push", "x-github-delivery": "d1", "x-hub-signature-256": signWebhook("w", payload) },
    body: payload,
  });

  // A browser sends its cookie by itself; here the fetch the client is given does.
  const as = async (login: string | undefined): Promise<ApiClient> => {
    const cookie = login
      ? `${SESSION_COOKIE}=${encodeURIComponent(signValue("c", (await sessions.create({ login, userId: 1, token: "gho" })).id))}`
      : undefined;
    return new ApiClient({
      base,
      fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
        const { credentials: _c, cache: _k, ...rest } = init ?? {};
        return fetch(input, { ...rest, headers: { ...(rest.headers as Record<string, string>), ...(cookie ? { cookie } : {}) } });
      }) as typeof fetch,
    });
  };

  try {
    return await fn(as, tokens);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("the web client mints, lists and revokes against the real routes", async () => {
  await withClient(async (as, tokens) => {
    const alice = await as("alice");

    const minted = await alice.mintAgentToken({ office: OFFICE, provider: "claude-code", name: "laptop" });
    assert.match(minted.token, /^rfa_/);
    assert.equal((await tokens.byHash(hashAgentToken(minted.token)))?.id, minted.id, "the token it returns is the one that works");

    const listed = await alice.agentTokens();
    assert.deepEqual(listed, [
      { id: minted.id, officeId: OFFICE, name: "laptop", provider: "claude-code", createdAt: minted.createdAt, expiresAt: minted.expiresAt },
    ]);

    await alice.revokeAgentToken(minted.id);
    assert.deepEqual(await alice.agentTokens(), []);
  });
});

test("each refusal reaches the page as the status it explains", async () => {
  await withClient(async (as) => {
    const status = (promise: Promise<unknown>): Promise<number | undefined> =>
      promise.then(
        () => 0,
        (err: unknown) => (err instanceof ApiError ? err.status : -1),
      );

    assert.equal(await status((await as(undefined)).agentTokens()), 401);
    const mallory = await as("mallory");
    assert.equal(await status(mallory.mintAgentToken({ office: OFFICE, provider: "claude-code" })), 404, "cannot write");
    const alice = await as("alice");
    assert.equal(await status(alice.mintAgentToken({ office: "repofloor/nope", provider: "claude-code" })), 404, "unknown");
    assert.equal(await status(alice.mintAgentToken({ office: OFFICE, provider: "claude-code", name: "Bad Name" })), 400);
    assert.equal(await status(alice.revokeAgentToken("no-such-token")), 404);
  });
});

test("a server without the App identity answers 501 to the page", async () => {
  await withClient(async (as) => {
    const err = await (await as("alice")).agentTokens().then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(err instanceof ApiError && err.status === 501);
  }, false);
});

test("the page's provider list and name rule are the api's", () => {
  assert.deepEqual(PROVIDERS.map((p) => p.id), [...AGENT_PROVIDERS]);
  // Same rule, written twice; a name the page lets through must not be a 400.
  assert.equal(AGENT_NAME.source, "^[a-z0-9][a-z0-9-]{0,31}$");
});
