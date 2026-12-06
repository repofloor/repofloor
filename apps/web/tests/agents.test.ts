import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ApiClient, ApiError } from "../src/api.js";
import { AGENT_NAME, HOOKS, PROVIDERS, dateText, hookAccepts, installCommands, mintFailureText } from "../src/agents.js";

interface Call {
  method: string;
  url: string;
  body: string | undefined;
  contentType: string | undefined;
}

function stub(answer: (call: Call) => Response): { client: ApiClient; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" ? init.body : undefined,
      contentType: (init?.headers as Record<string, string> | undefined)?.["content-type"],
    };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { client: new ApiClient({ fetchImpl }), calls };
}

const respond = (status: number, body?: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });

const summary = {
  id: "t1",
  officeId: "repofloor/repofloor",
  name: "claude-code",
  provider: "claude-code",
  createdAt: "2026-12-06T10:00:00.000Z",
  expiresAt: "2027-03-06T10:00:00.000Z",
};

test("minting posts JSON and hands back the token it is given once", async () => {
  const { client, calls } = stub(() => respond(201, { ...summary, token: "rfa_abc" }));
  const minted = await client.mintAgentToken({ office: "repofloor/repofloor", provider: "claude-code" });

  assert.equal(minted.token, "rfa_abc");
  assert.deepEqual(calls, [
    {
      method: "POST",
      url: "/agent/tokens",
      body: '{"office":"repofloor/repofloor","provider":"claude-code"}',
      contentType: "application/json",
    },
  ]);
});

test("a mint answer without a token is not passed off as one", async () => {
  const { client } = stub(() => respond(201, summary));
  await assert.rejects(client.mintAgentToken({ office: "a/b", provider: "other" }), (err: unknown) => {
    return err instanceof ApiError && err.kind === "bad_response";
  });
});

test("listing and revoking use the routes the api has", async () => {
  const { client, calls } = stub((call) => (call.method === "DELETE" ? respond(204) : respond(200, { tokens: [summary] })));

  assert.deepEqual(await client.agentTokens(), [summary]);
  await client.revokeAgentToken("a/b c");
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    ["GET /agent/tokens", "DELETE /agent/tokens/a%2Fb%20c"],
  );
});

test("a server without agents is told apart by its status, not swallowed", async () => {
  const { client } = stub(() => respond(501, { error: "agent_tokens_not_configured" }));
  await assert.rejects(client.agentTokens(), (err: unknown) => err instanceof ApiError && err.status === 501);
});

test("a refused mint never claims to know why", async () => {
  // 404 is both "no such office" and "you cannot write to it"; the text must fit both.
  const text = mintFailureText(new ApiError("not_found", 404));
  assert.match(text, /could not confirm/);
  assert.match(text, /write access/);
  assert.doesNotMatch(text, /does not exist|do not have/i);
});

test("every refusal says what to do next", () => {
  assert.match(mintFailureText(new ApiError("unavailable", 409)), /Revoke one/);
  assert.match(mintFailureText(new ApiError("unavailable", 400)), /lower-case/);
  assert.match(mintFailureText(new ApiError("unauthenticated", 401)), /Sign in again/);
  assert.match(mintFailureText(new ApiError("offline")), /offline/);
  assert.match(mintFailureText(new ApiError("unavailable", 503)), /Try again/);
  assert.match(mintFailureText(new Error("anything else")), /Try again/);
});

test("the install commands pass the token through the environment, never as an argument", () => {
  const commands = installCommands("https://floor.example", "rfa_a-b_C");
  const [first, second] = commands.split("\n");

  assert.equal(first, "export REPOFLOOR_AGENT_TOKEN='rfa_a-b_C'");
  assert.ok(!second!.includes("rfa_"), "the token is not on the line that runs the installer");
  assert.match(second!, /^curl -fsSL https:\/\/raw\.githubusercontent\.com\/repofloor\/repofloor\/main\/packages\/agent-hook\/claude-code\.mjs /);
  assert.match(second!, /install --url https:\/\/floor\.example$/);
});

test("the page knows when the hook will refuse its origin", () => {
  assert.equal(hookAccepts("https://floor.example"), true);
  assert.equal(hookAccepts("http://localhost:8080"), true);
  assert.equal(hookAccepts("http://127.0.0.1:5174"), true);
  assert.equal(hookAccepts("http://floor.example"), false);
  assert.equal(hookAccepts("nonsense"), false);
});

test("each agent with a hook gets its own script, and Codex is told about /hooks", () => {
  const second = installCommands("https://floor.example", "rfa_x", "codex").split("\n")[1]!;
  assert.match(second, /\/packages\/agent-hook\/codex\.mjs /);
  assert.match(second, /install --url https:\/\/floor\.example$/);
  assert.match(HOOKS["codex"]!.after ?? "", /\/hooks/);
  assert.equal(HOOKS["claude-code"]!.after, undefined);
  assert.match(installCommands("https://floor.example", "rfa_x", "gemini-cli").split("\n")[1]!, /\/packages\/agent-hook\/gemini\.mjs /);
  assert.match(installCommands("https://floor.example", "rfa_x", "cursor").split("\n")[1]!, /\/packages\/agent-hook\/cursor\.mjs /);
  assert.match(installCommands("https://floor.example", "rfa_x", "aider").split("\n")[1]!, /\/packages\/agent-hook\/aider\.mjs /);
  assert.match(HOOKS["aider"]!.after ?? "", /aider\.mjs run -- /, "Aider is launched, and the page has to say how");
  assert.equal(installCommands("https://floor.example", "rfa_x", "copilot"), "", "no script, no command to paste");
});

test("the name rule is the api's, and the providers with a hook are the ones with a script", () => {
  for (const good of ["claude-code", "a", "laptop-2", "0"]) assert.ok(AGENT_NAME.test(good), good);
  for (const bad of ["", "Claude", "-x", "has space", "agent:me:x", "a".repeat(33)]) assert.ok(!AGENT_NAME.test(bad), bad);
  assert.deepEqual(PROVIDERS.filter((p) => p.hook).map((p) => p.id), ["claude-code", "codex", "gemini-cli", "cursor", "aider"]);
  assert.deepEqual(Object.keys(HOOKS), ["claude-code", "codex", "gemini-cli", "cursor", "aider"]);
});

test("a date is a date", () => {
  assert.equal(dateText("2027-03-06T10:00:00.000Z"), "2027-03-06");
  assert.equal(dateText("garbage"), "");
});
