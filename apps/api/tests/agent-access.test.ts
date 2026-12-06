/**
 * `GitHubAgentAccess` against a faked GitHub: the write check asked as the App, what
 * counts as a yes, and what is and is not cached. Also the SQL the Postgres token
 * store sends, against a recording fake.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHubAgentAccess } from "../src/agent-access.ts";
import { PostgresAgentTokenStore, hashAgentToken, newAgentToken } from "../src/agent-tokens.ts";
import type { Queryable, QueryResult } from "../src/db.ts";
import { InMemoryInstallationStore } from "../src/installations.ts";

const OFFICE = "repofloor/repofloor";

interface Fake {
  access: GitHubAgentAccess;
  calls: Array<{ url: string; authorization: string | null }>;
  minted: number[];
  reply: { status: number; body: unknown };
  clock: { now: number };
  installations: InMemoryInstallationStore;
}

async function fake(options: { installed?: boolean; suspended?: boolean } = {}): Promise<Fake> {
  const installations = new InMemoryInstallationStore();
  if (options.installed !== false) {
    await installations.upsert({
      installationId: 42,
      accountLogin: "RepoFloor",
      suspended: options.suspended ?? false,
    });
  }

  const f: Fake = {
    calls: [],
    minted: [],
    reply: { status: 200, body: { permission: "write" } },
    clock: { now: 1_000_000 },
    installations,
    access: undefined as unknown as GitHubAgentAccess,
  };
  f.access = new GitHubAgentAccess({
    installations,
    appAuth: {
      async installationToken(id: number): Promise<string> {
        f.minted.push(id);
        return "ghs_installation";
      },
    },
    apiUrl: "https://github.test/",
    now: () => f.clock.now,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      f.calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify(f.reply.body), { status: f.reply.status });
    }) as typeof fetch,
  });
  return f;
}

test("the permission is asked as the App, about the user", async () => {
  const f = await fake();
  assert.deepEqual(await f.access.canWrite(OFFICE, "alice"), { allowed: true });
  assert.deepEqual(f.calls, [
    {
      url: "https://github.test/repos/repofloor/repofloor/collaborators/alice/permission",
      authorization: "Bearer ghs_installation",
    },
  ]);
  assert.deepEqual(f.minted, [42], "the installation is found by owner, case-insensitively");
});

test("admin and write may; read, none and a non-collaborator may not", async () => {
  for (const [reply, allowed] of [
    [{ status: 200, body: { permission: "admin" } }, true],
    [{ status: 200, body: { permission: "write" } }, true],
    [{ status: 200, body: { permission: "read" } }, false],
    [{ status: 200, body: { permission: "none" } }, false],
    [{ status: 200, body: {} }, false],
    [{ status: 404, body: { message: "Not Found" } }, false],
  ] as const) {
    const f = await fake();
    f.reply = reply;
    assert.equal((await f.access.canWrite(OFFICE, "alice")).allowed, allowed, JSON.stringify(reply));
  }
});

test("a failure of ours is an unknown, never a no, and is not cached", async () => {
  for (const status of [401, 403, 500, 502]) {
    const f = await fake();
    f.reply = { status, body: {} };
    assert.deepEqual(await f.access.canWrite(OFFICE, "alice"), { allowed: false, reason: "unavailable" });
    assert.equal(f.access.size, 0);

    f.reply = { status: 200, body: { permission: "write" } };
    assert.deepEqual(await f.access.canWrite(OFFICE, "alice"), { allowed: true }, "asked again straight away");
  }
});

test("without an installation, or with a suspended one, GitHub is not asked", async () => {
  for (const options of [{ installed: false }, { suspended: true }]) {
    const f = await fake(options);
    assert.deepEqual(await f.access.canWrite(OFFICE, "alice"), { allowed: false, reason: "forbidden" });
    assert.equal(f.calls.length, 0);
    assert.equal(f.minted.length, 0);
  }
});

test("an answer is reused for the TTL, per user and office", async () => {
  const f = await fake();
  await f.access.canWrite(OFFICE, "alice");
  await f.access.canWrite(OFFICE, "Alice");
  assert.equal(f.calls.length, 1, "logins are case-insensitive");

  await f.access.canWrite(OFFICE, "bob");
  await f.access.canWrite("repofloor/other", "alice");
  assert.equal(f.calls.length, 3);

  f.clock.now += 60_000;
  await f.access.canWrite(OFFICE, "alice");
  assert.equal(f.calls.length, 4, "expired");
});

test("a refusal is cached as well, and invalidating an office drops only its answers", async () => {
  const f = await fake();
  f.reply = { status: 200, body: { permission: "read" } };
  await f.access.canWrite(OFFICE, "alice");
  await f.access.canWrite("repofloor/other", "alice");

  f.reply = { status: 200, body: { permission: "write" } };
  assert.equal((await f.access.canWrite(OFFICE, "alice")).allowed, false, "still the cached refusal");

  f.access.invalidateOffice(OFFICE);
  assert.equal((await f.access.canWrite(OFFICE, "alice")).allowed, true);
  assert.equal((await f.access.canWrite("repofloor/other", "alice")).allowed, false);
});

class FakeDb implements Queryable {
  readonly calls: Array<{ sql: string; params: unknown[] }> = [];
  rows: object[] = [];
  rowCount: number | null = 0;

  async query<R extends object>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
    this.calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
    return { rows: this.rows as R[], rowCount: this.rowCount };
  }
}

test("a fresh token is random, prefixed, and hashes to what is stored", () => {
  const a = newAgentToken();
  const b = newAgentToken();
  assert.notEqual(a.token, b.token);
  assert.match(a.token, /^rfa_/);
  assert.equal(a.hash, hashAgentToken(a.token));
  assert.match(a.hash, /^[0-9a-f]{64}$/);
});

test("the Postgres token store writes the hash and never a token", async () => {
  const db = new FakeDb();
  const store = new PostgresAgentTokenStore(db);
  const { id, token, hash } = newAgentToken();
  await store.insert({
    id,
    hash,
    login: "alice",
    officeId: OFFICE,
    name: "claude-code",
    provider: "claude-code",
    createdAt: "2026-12-06T10:00:00.000Z",
    expiresAt: "2027-03-06T10:00:00.000Z",
  });

  assert.match(db.calls[0]!.sql, /^insert into agent_tokens \(id, token_hash, /);
  assert.ok(db.calls[0]!.params.includes(hash));
  assert.ok(!JSON.stringify(db.calls).includes(token));
});

test("the Postgres token store reads rows back, and revokes by id and owner", async () => {
  const db = new FakeDb();
  const store = new PostgresAgentTokenStore(db);
  db.rows = [
    {
      id: "t1",
      token_hash: "abc",
      login: "alice",
      office_id: OFFICE,
      name: "claude-code",
      provider: "something-newer",
      created_at: new Date("2026-12-06T10:00:00.000Z"),
      expires_at: new Date("2027-03-06T10:00:00.000Z"),
    },
  ];

  assert.deepEqual(await store.byHash("abc"), {
    id: "t1",
    hash: "abc",
    login: "alice",
    officeId: OFFICE,
    name: "claude-code",
    provider: "other",
    createdAt: "2026-12-06T10:00:00.000Z",
    expiresAt: "2027-03-06T10:00:00.000Z",
  });
  assert.deepEqual(db.calls[0]!.params, ["abc"]);

  await store.listByLogin("Alice");
  assert.match(db.calls[1]!.sql, /where lower\(login\) = lower\(\$1\) order by created_at, id$/);

  db.rowCount = 0;
  assert.equal(await store.remove("t1", "mallory"), false);
  db.rowCount = 1;
  assert.equal(await store.remove("t1", "alice"), true);
  assert.match(db.calls[3]!.sql, /^delete from agent_tokens where id = \$1 and lower\(login\) = lower\(\$2\)$/);
});
