/**
 * The agent routes over a real server (ADR 0004): minting a token as a signed-in user,
 * sending events with it, and every way either of those is refused.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createApp } from "../src/app.ts";
import { parseAgentEvent } from "../src/agent.ts";
import type { AgentAccess, AgentAccessDecision } from "../src/agent-access.ts";
import { InMemoryAgentTokenStore, hashAgentToken, MAX_AGENT_TOKENS_PER_USER } from "../src/agent-tokens.ts";
import { GitHubOAuth } from "../src/oauth.ts";
import { InMemoryEventPublisher } from "../src/publisher.ts";
import { InMemorySessionStore, signValue } from "../src/session.ts";
import { SESSION_COOKIE, SignIn } from "../src/sign-in.ts";
import { signWebhook } from "../src/signature.ts";
import { InMemoryOfficeStore } from "../src/store.ts";

const SECRET = "webhook-secret";
const COOKIE_SECRET = "cookie-secret";
const OFFICE = "repofloor/repofloor";

class FakeAgentAccess implements AgentAccess {
  readonly asked: Array<{ officeId: string; login: string }> = [];
  readonly invalidated: string[] = [];
  writers = new Set<string>(["alice"]);
  unavailable = false;

  async canWrite(officeId: string, login: string): Promise<AgentAccessDecision> {
    this.asked.push({ officeId, login });
    if (this.unavailable) return { allowed: false, reason: "unavailable" };
    return this.writers.has(login) ? { allowed: true } : { allowed: false, reason: "forbidden" };
  }

  invalidateOffice(officeId: string): void {
    this.invalidated.push(officeId);
  }
}

interface Ctx {
  base: string;
  access: FakeAgentAccess;
  tokens: InMemoryAgentTokenStore;
  store: InMemoryOfficeStore;
  publisher: InMemoryEventPublisher;
  clock: { now: string };
  /** A `Cookie` header for a signed-in user. */
  cookieFor(login: string): Promise<string>;
}

async function withServer<T>(
  fn: (ctx: Ctx) => Promise<T>,
  options: { agents?: boolean; eventsPerMinute?: number } = {},
): Promise<T> {
  const access = new FakeAgentAccess();
  const tokens = new InMemoryAgentTokenStore();
  const store = new InMemoryOfficeStore();
  const publisher = new InMemoryEventPublisher();
  const sessions = new InMemorySessionStore();
  const clock = { now: "2026-12-06T10:00:00.000Z" };
  const signIn = new SignIn({
    oauth: new GitHubOAuth({ clientId: "id", clientSecret: "secret" }),
    sessions,
    cookieSecret: COOKIE_SECRET,
    baseUrl: "http://localhost",
  });

  const app = createApp({
    webhookSecret: SECRET,
    store,
    publisher,
    signIn,
    now: () => clock.now,
    ...(options.agents === false
      ? {}
      : {
          agents: {
            tokens,
            access,
            ...(options.eventsPerMinute ? { eventsPerMinute: options.eventsPerMinute } : {}),
          },
        }),
  });
  const server: Server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");

  const cookieFor = async (login: string): Promise<string> => {
    const session = await sessions.create({ login, userId: 1, token: `gho_${login}` });
    return `${SESSION_COOKIE}=${encodeURIComponent(signValue(COOKIE_SECRET, session.id))}`;
  };

  try {
    return await fn({ base: `http://127.0.0.1:${address.port}`, access, tokens, store, publisher, clock, cookieFor });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

async function deliver(base: string, event: string, deliveryId: string, payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(`${base}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signWebhook(SECRET, body),
    },
    body,
  });
}

const repository = {
  full_name: OFFICE,
  name: "repofloor",
  default_branch: "main",
  private: true,
  owner: { login: "repofloor", type: "Organization" },
};

/** A signed delivery is the only thing that creates an office. */
const openOffice = (base: string): Promise<Response> =>
  deliver(base, "push", "d-open", {
    repository,
    ref: "refs/heads/main",
    commits: [{ id: "a" }],
    sender: { login: "alice" },
  });

const mint = (base: string, cookie: string | undefined, body: unknown): Promise<Response> =>
  fetch(`${base}/agent/tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });

const send = (base: string, token: string | undefined, body: unknown): Promise<Response> =>
  fetch(`${base}/agent/events`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

async function mintedToken(ctx: Ctx, login = "alice", body: object = {}): Promise<{ id: string; token: string }> {
  const res = await mint(ctx.base, await ctx.cookieFor(login), {
    office: OFFICE,
    provider: "claude-code",
    ...body,
  });
  assert.equal(res.status, 201);
  return (await res.json()) as { id: string; token: string };
}

const toolCall = (seq: number | string, extra: object = {}) => ({
  type: "tool_call",
  session: "s1",
  seq,
  tool: "Edit",
  target: "src/engine/scene.ts",
  ...extra,
});

test("without the App identity the agent routes say what is missing", async () => {
  await withServer(
    async ({ base }) => {
      const res = await send(base, "rfa_anything", toolCall(1));
      assert.equal(res.status, 501);
      assert.deepEqual(await res.json(), { error: "agent_tokens_not_configured" });
    },
    { agents: false },
  );
});

test("minting needs a session", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const res = await mint(ctx.base, undefined, { office: OFFICE });
    assert.equal(res.status, 401);
    assert.equal(ctx.access.asked.length, 0, "GitHub is not asked on behalf of nobody");
  });
});

test("a token is shown once, and only its hash is kept", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const cookie = await ctx.cookieFor("alice");
    const res = await mint(ctx.base, cookie, { office: OFFICE, provider: "claude-code" });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const minted = (await res.json()) as Record<string, string>;
    assert.match(minted["token"]!, /^rfa_[A-Za-z0-9_-]{43}$/);
    assert.equal(minted["name"], "claude-code", "the name defaults to the provider");
    assert.equal(minted["expiresAt"], "2027-03-06T10:00:00.000Z", "90 days");

    const [stored] = await ctx.tokens.listByLogin("alice");
    assert.equal(stored!.hash, hashAgentToken(minted["token"]!));
    assert.ok(!JSON.stringify(stored).includes(minted["token"]!), "the token itself is nowhere in the record");

    const listed = await fetch(`${ctx.base}/agent/tokens`, { headers: { cookie } });
    const text = await listed.text();
    assert.ok(!text.includes(minted["token"]!) && !text.includes(stored!.hash), "a listing carries no secret");
    assert.equal((JSON.parse(text) as { tokens: unknown[] }).tokens.length, 1);
  });
});

test("an unknown office and one the user may not write to answer alike", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);

    const unknown = await mint(ctx.base, await ctx.cookieFor("alice"), { office: "repofloor/nope" });
    const forbidden = await mint(ctx.base, await ctx.cookieFor("mallory"), { office: OFFICE });
    assert.equal(unknown.status, 404);
    assert.equal(forbidden.status, 404);
    assert.equal(((await unknown.json()) as { error: string }).error, "unknown_office");
    assert.equal(((await forbidden.json()) as { error: string }).error, "unknown_office");

    ctx.access.unavailable = true;
    assert.equal((await mint(ctx.base, await ctx.cookieFor("alice"), { office: OFFICE })).status, 503);
    assert.equal((await ctx.tokens.listByLogin("alice")).length, 0, "nothing is minted on a guess");
  });
});

test("a bad mint request is refused before anything is asked", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const cookie = await ctx.cookieFor("alice");
    for (const body of [
      { office: "not-a-repo" },
      { office: OFFICE, provider: "skynet" },
      { office: OFFICE, name: "Has Spaces" },
      { office: OFFICE, name: "agent:alice:evil" },
    ]) {
      assert.equal((await mint(ctx.base, cookie, body)).status, 400, JSON.stringify(body));
    }
    assert.equal(ctx.access.asked.length, 0);
  });
});

test("an event seats a robot owned by its human, on the server's clock", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const { token } = await mintedToken(ctx);

    ctx.clock.now = "2026-12-06T10:05:00.000Z";
    const res = await send(ctx.base, token, { ...toolCall(1), at: "1999-01-01T00:00:00.000Z" });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { applied: 2 }, "the introduction and the call");

    const state = (await ctx.store.load(OFFICE))!;
    const robot = state.actors.find((a) => a.actor.id === "agent:alice:claude-code")!;
    assert.equal(robot.actor.kind, "agent");
    assert.deepEqual(robot.actor.agent, { provider: "claude-code", ownerId: "alice" });
    assert.equal(robot.status, "coding");
    assert.deepEqual(robot.agentTrail, [
      { at: "2026-12-06T10:05:00.000Z", tool: "Edit", target: "src/engine/scene.ts" },
    ]);

    const published = ctx.publisher.published.at(-1)!;
    assert.deepEqual(
      published.events.map((e) => e.type),
      ["actor.upsert", "agent.tool_call"],
    );

    const history = await ctx.store.eventsBetween(OFFICE, "2026-12-06T10:05:00.000Z", "2026-12-06T10:05:00.000Z");
    assert.equal(history.length, 2, "the history can reproduce the snapshot (ADR 0003)");

    // The second call needs no introduction.
    assert.deepEqual(await (await send(ctx.base, token, toolCall(2))).json(), { applied: 1 });
  });
});

test("a retried event is applied once", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const { token } = await mintedToken(ctx);

    await send(ctx.base, token, toolCall("toolu_01"));
    const again = await send(ctx.base, token, toolCall("toolu_01"));
    assert.equal(again.status, 202);
    assert.deepEqual(await again.json(), { applied: 0 });

    const robot = (await ctx.store.load(OFFICE))!.actors.find((a) => a.actor.kind === "agent")!;
    assert.equal(robot.agentTrail!.length, 1);
  });
});

test("two users sending the same session and seq do not collide", async () => {
  await withServer(async (ctx) => {
    ctx.access.writers.add("bob");
    await openOffice(ctx.base);
    const alice = await mintedToken(ctx, "alice");
    const bob = await mintedToken(ctx, "bob");

    await send(ctx.base, alice.token, toolCall(1));
    assert.deepEqual(await (await send(ctx.base, bob.token, toolCall(1))).json(), { applied: 2 });
  });
});

test("the server truncates what the producer should have", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const { token } = await mintedToken(ctx);

    await send(ctx.base, token, toolCall(1, { tool: "T".repeat(200), target: `a\nb\u0000c ${"x".repeat(500)}` }));
    const call = (await ctx.store.load(OFFICE))!.actors.find((a) => a.actor.kind === "agent")!.agentTrail![0]!;
    assert.equal(call.tool.length, 64);
    assert.equal(call.target!.length, 120);
    assert.ok(call.target!.startsWith("a b c x"), "control characters become spaces");
  });
});

test("a session start and end move the robot between coding and idle", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const { token } = await mintedToken(ctx);
    const status = async (): Promise<string> =>
      (await ctx.store.load(OFFICE))!.actors.find((a) => a.actor.kind === "agent")!.status;

    await send(ctx.base, token, { type: "session", session: "s1", seq: 0, phase: "start" });
    assert.equal(await status(), "coding");
    await send(ctx.base, token, { type: "session", session: "s1", seq: 99, phase: "end" });
    assert.equal(await status(), "idle");
  });
});

test("unknown, revoked and expired tokens are one answer", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const cookie = await ctx.cookieFor("alice");
    const revoked = await mintedToken(ctx);
    const expired = await mintedToken(ctx, "alice", { name: "old" });

    const del = await fetch(`${ctx.base}/agent/tokens/${revoked.id}`, { method: "DELETE", headers: { cookie } });
    assert.equal(del.status, 204);

    ctx.clock.now = "2027-03-06T10:00:00.000Z";
    const answers = [];
    for (const token of [undefined, "rfa_never-minted", "gho_a-github-token", revoked.token, expired.token]) {
      const res = await send(ctx.base, token, toolCall(1));
      answers.push({ status: res.status, body: await res.text() });
    }
    assert.deepEqual(new Set(answers.map((a) => `${a.status} ${a.body}`)).size, 1);
    assert.equal(answers[0]!.status, 401);

    const listed = (await (await fetch(`${ctx.base}/agent/tokens`, { headers: { cookie } })).json()) as {
      tokens: unknown[];
    };
    assert.equal(listed.tokens.length, 0, "an expired token is not listed");
  });
});

test("nobody revokes somebody else's token", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const { id, token } = await mintedToken(ctx);

    const res = await fetch(`${ctx.base}/agent/tokens/${id}`, {
      method: "DELETE",
      headers: { cookie: await ctx.cookieFor("mallory") },
    });
    assert.equal(res.status, 404);
    assert.equal((await send(ctx.base, token, toolCall(1))).status, 202);
  });
});

test("losing write access stops the robot, with the token untouched", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const { token } = await mintedToken(ctx);
    assert.equal((await send(ctx.base, token, toolCall(1))).status, 202);

    ctx.access.writers.delete("alice");
    assert.equal((await send(ctx.base, token, toolCall(2))).status, 403);

    ctx.access.unavailable = true;
    assert.equal((await send(ctx.base, token, toolCall(3))).status, 503, "an outage is not a yes");

    const robot = (await ctx.store.load(OFFICE))!.actors.find((a) => a.actor.kind === "agent")!;
    assert.equal(robot.agentTrail!.length, 1);
  });
});

test("a delivery that changes access clears the agent cache too", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    await deliver(ctx.base, "member", "d-member", { action: "removed", repository, member: { login: "alice" } });
    assert.deepEqual(ctx.access.invalidated, [OFFICE]);
  });
});

test("an agent event never creates an office", async () => {
  await withServer(async (ctx) => {
    await ctx.tokens.insert({
      id: "t1",
      hash: hashAgentToken("rfa_orphan"),
      login: "alice",
      officeId: "repofloor/never-delivered",
      name: "claude-code",
      provider: "claude-code",
      createdAt: ctx.clock.now,
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    assert.equal((await send(ctx.base, "rfa_orphan", toolCall(1))).status, 404);
    assert.deepEqual(await ctx.store.list(), []);
  });
});

test("a token is rate limited, and the limit resets", async () => {
  await withServer(
    async (ctx) => {
      await openOffice(ctx.base);
      const { token } = await mintedToken(ctx);

      assert.equal((await send(ctx.base, token, toolCall(1))).status, 202);
      assert.equal((await send(ctx.base, token, toolCall(2))).status, 202);
      const limited = await send(ctx.base, token, toolCall(3));
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("retry-after"), "60");

      ctx.clock.now = "2026-12-06T10:01:00.000Z";
      assert.equal((await send(ctx.base, token, toolCall(3))).status, 202);
    },
    { eventsPerMinute: 2 },
  );
});

test("a user holds a bounded number of tokens", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const cookie = await ctx.cookieFor("alice");
    for (let i = 0; i < MAX_AGENT_TOKENS_PER_USER; i++) {
      assert.equal((await mint(ctx.base, cookie, { office: OFFICE, name: `a${i}` })).status, 201);
    }
    assert.equal((await mint(ctx.base, cookie, { office: OFFICE, name: "one-more" })).status, 409);
  });
});

test("malformed events are refused, and an oversized body is not read", async () => {
  await withServer(async (ctx) => {
    await openOffice(ctx.base);
    const { token } = await mintedToken(ctx);

    for (const body of [
      [],
      { type: "chat", session: "s1", seq: 1 },
      { type: "tool_call", session: "has space", seq: 1, tool: "Edit" },
      { type: "tool_call", session: "s1", seq: -1, tool: "Edit" },
      { type: "tool_call", session: "s1", seq: 1, tool: "   " },
      { type: "tool_call", session: "s1", seq: 1, tool: "Edit", target: 7 },
      { type: "session", session: "s1", seq: 1, phase: "paused" },
    ]) {
      assert.equal((await send(ctx.base, token, body)).status, 400, JSON.stringify(body));
    }

    const huge = await send(ctx.base, token, toolCall(1, { target: "x".repeat(20_000) })).then(
      (res) => res.status,
      () => 413, // the server may close the socket before the client finishes writing
    );
    assert.equal(huge, 413);
  });
});

test("parseAgentEvent accepts a counter or the provider's own call id as seq", () => {
  assert.deepEqual(parseAgentEvent({ type: "tool_call", session: "s", seq: 3, tool: "Read" }), {
    ok: true,
    input: { type: "tool_call", session: "s", seq: "3", tool: "Read" },
  });
  assert.equal(parseAgentEvent({ type: "tool_call", session: "s", seq: "toolu_01AbC", tool: "Read" }).ok, true);
  assert.equal(parseAgentEvent({ type: "tool_call", session: "s", seq: "a:b", tool: "Read" }).ok, false);
});
