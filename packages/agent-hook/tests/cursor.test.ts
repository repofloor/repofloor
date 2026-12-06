/**
 * The Cursor hook: what it is willing to say about Cursor's tools, how its input is
 * renamed, where it installs itself, and — as a child process, the way Cursor runs it
 * — that it sends one request, answers `{}` and never gets in the way. What it shares
 * with the other hooks is held together by shared.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configFor, eventFor, fromCursor, mergeHooks, targetFor, HOOK_EVENTS } from "../cursor.mjs";

const SCRIPT = fileURLToPath(new URL("../cursor.mjs", import.meta.url));
const ROOT = "/work/repofloor";
const TOKEN = `rfa_${"a".repeat(43)}`;

/** Cursor's base hook input, as its documentation gives it. */
const base = {
  conversation_id: "668320d2-2fd8-4888-b33c-2a466fec86e7",
  generation_id: "490b90b7-a2ce-4c2c-bb76-cb77b125df2f",
  model: "some-model",
  cursor_version: "1.7.2",
  workspace_roots: [ROOT],
  user_email: "alice@example.com",
  transcript_path: null,
};
const post = (tool_name: string, tool_input: unknown) => ({
  ...base,
  hook_event_name: "postToolUse",
  tool_name,
  tool_input,
  tool_output: '{"exitCode":0,"stdout":"SECRET OUTPUT"}',
  tool_use_id: "abc123",
  cwd: ROOT,
  duration: 5432,
});

test("a command is its program; a file is its path when Cursor names it one of the usual ways", () => {
  assert.equal(targetFor("Shell", { command: "npm test -- --token hunter2", working_directory: "/work/repofloor" }, ROOT), "npm test");
  assert.equal(targetFor("Shell", { command: "curl -u admin:hunter2 https://x" }, ROOT), "curl");
  assert.equal(targetFor("Read", { file_path: "/work/repofloor/apps/api/src/app.ts" }, ROOT), "apps/api/src/app.ts");
  assert.equal(targetFor("Write", { path: "a.ts", contents: "SECRET" }, ROOT, `${ROOT}/apps/web`), "apps/web/a.ts");
  assert.equal(targetFor("Delete", { target_file: "/home/alice/.ssh/id_ed25519" }, ROOT), "id_ed25519");
  assert.equal(targetFor("Write", { contents: "SECRET", something_else: "hunter2" }, ROOT), undefined, "an unknown key is not read");
  assert.equal(targetFor("Grep", { pattern: "password=.*", path: "/work/repofloor/apps" }, ROOT), "apps");
  assert.equal(targetFor("Grep", { pattern: "password=.*" }, ROOT), undefined, "never the pattern");
  assert.equal(targetFor("Task", { subagent_type: "explore", prompt: "find the bug in billing" }, ROOT), "explore");
});

test("an MCP tool and anything unknown say their name and nothing else", () => {
  assert.equal(targetFor("MCP:execute_sql", { query: "select * from users" }, ROOT), undefined);
  assert.equal(targetFor("WebSearch", { query: "how to rotate a leaked key" }, ROOT), undefined);
});

test("Cursor's input is renamed, and becomes the same small events", () => {
  const unique = (): string => "u1";
  const session = base.conversation_id;

  const call = eventFor(fromCursor(post("Shell", { command: "git commit -m 'nobody should read this'" })), { root: ROOT, unique });
  assert.deepEqual(call, { type: "tool_call", session, seq: "abc123", tool: "Shell", target: "git commit" });
  assert.ok(!JSON.stringify(call).includes("alice@example.com"), "the account's email goes nowhere");

  assert.deepEqual(
    eventFor(fromCursor({ ...base, hook_event_name: "sessionStart", session_id: session, is_background_agent: false, composer_mode: "agent" }), { root: ROOT, unique }),
    { type: "session", session, seq: "start-u1", phase: "start" },
  );
  const done = { type: "session", session, seq: "end-u1", phase: "end" };
  assert.deepEqual(eventFor(fromCursor({ ...base, hook_event_name: "stop", status: "completed", loop_count: 0 }), { root: ROOT, unique }), done);
  assert.deepEqual(eventFor(fromCursor({ ...base, hook_event_name: "sessionEnd", session_id: session, reason: "user_close" }), { root: ROOT, unique }), done);

  for (const name of ["preToolUse", "afterShellExecution", "afterFileEdit", "beforeSubmitPrompt", "afterAgentResponse", "afterTabFileEdit"]) {
    assert.equal(eventFor(fromCursor({ ...base, hook_event_name: name, prompt: "SECRET", text: "SECRET" }), { root: ROOT }), undefined, name);
  }
});

test("an MCP tool's name is sent as Cursor gives it, cut to the API's bound", () => {
  const body = eventFor(fromCursor(post(`MCP:${"x".repeat(100)}`, '{"query":"SECRET"}')), { root: ROOT });
  assert.equal(String(body!["tool"]).length, 64);
  assert.equal(body!["target"], undefined, "a tool_input that is a string is not read at all");
});

test("without a cwd the first workspace root stands in for it", () => {
  const { cwd: _cwd, ...noCwd } = post("Read", { file_path: "docs/a.md" });
  assert.equal(eventFor(fromCursor(noCwd), { root: ROOT })!["target"], "docs/a.md");
});

test("Cursor's tokens are kept apart from the other agents' for the same repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "repofloor-cursor-config-"));
  mkdirSync(join(dir, "repofloor"));
  writeFileSync(
    join(dir, "repofloor", "agent.json"),
    JSON.stringify({
      projects: { [ROOT]: { url: "https://floor.example", token: "rfa_claude" } },
      cursor: { projects: { [ROOT]: { url: "https://floor.example", token: "rfa_cursor" } } },
    }),
  );
  assert.equal(configFor(`${ROOT}/apps/api`, { XDG_CONFIG_HOME: dir })?.token, "rfa_cursor");
  assert.equal(configFor("/work/elsewhere", { XDG_CONFIG_HOME: dir }), undefined);
});

test("the entries are Cursor's: a version, its event names, flat hooks, seconds", () => {
  const merged = mergeHooks({}, "node x # repofloor") as { version: number; hooks: Record<string, unknown[]> };
  assert.equal(merged.version, 1);
  assert.deepEqual(Object.keys(merged.hooks), [...HOOK_EVENTS]);
  assert.deepEqual(merged.hooks["postToolUse"], [{ command: "node x # repofloor", timeout: 5 }]);

  const theirs = { version: 1, hooks: { afterFileEdit: [{ command: ".cursor/hooks/format.sh" }], stop: [{ command: "./notify.sh" }] } };
  const both = mergeHooks(mergeHooks(theirs, "node x # repofloor"), "node y # repofloor") as typeof merged;
  assert.deepEqual(both.hooks["afterFileEdit"], theirs.hooks.afterFileEdit);
  assert.deepEqual(both.hooks["stop"], [{ command: "./notify.sh" }, { command: "node y # repofloor", timeout: 5 }], "replaced, not doubled");
  assert.deepEqual(mergeHooks(both, undefined), theirs);
});

function run(args: string[], options: { env: Record<string, string>; stdin?: string; cwd?: string; shell?: string }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const env = { PATH: process.env["PATH"] ?? "", ...options.env };
    const child = options.shell
      ? spawn("/bin/sh", ["-c", options.shell], { env, cwd: options.cwd })
      : spawn(process.execPath, [SCRIPT, ...args], { env, cwd: options.cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.stdin ?? "");
  });
}

test("installed, it goes into your own hooks.json, and the command there sends one request and answers {}", async () => {
  const requests: Array<{ url: string | undefined; authorization: string | undefined; body: unknown; raw: string }> = [];
  const server = createServer((req: IncomingMessage, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(text), raw: text });
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const home = mkdtempSync(join(tmpdir(), "repofloor-cursor-home-"));
  const project = mkdtempSync(join(tmpdir(), "repofloor-cursor-project-"));
  const other = mkdtempSync(join(tmpdir(), "repofloor-cursor-other-"));
  const env = { XDG_CONFIG_HOME: join(home, "config"), HOME: home, USERPROFILE: home };
  mkdirSync(join(home, ".cursor"));
  const hooksPath = join(home, ".cursor", "hooks.json");
  const theirs = { version: 1, hooks: { afterFileEdit: [{ command: "./hooks/format.sh" }] } };
  writeFileSync(hooksPath, JSON.stringify(theirs));

  try {
    const installed = await run(["install", "--url", `http://127.0.0.1:${port}`, "--dir", project], {
      env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN },
    });
    assert.equal(installed.code, 0, installed.stderr);
    assert.ok(!installed.stdout.includes(TOKEN));
    assert.ok(!existsSync(join(project, ".cursor")), "nothing is written into the repository");

    const agentJson = join(env.XDG_CONFIG_HOME, "repofloor", "agent.json");
    assert.equal(statSync(agentJson).mode & 0o777, 0o600);
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks: Record<string, Array<{ command: string }>> };
    assert.deepEqual(hooks.hooks["afterFileEdit"], theirs.hooks.afterFileEdit, "somebody else's hook is left alone");
    assert.ok(!readFileSync(hooksPath, "utf8").includes(TOKEN));
    const command = hooks.hooks["postToolUse"]![0]!.command;

    // As Cursor runs a user hook: from ~/.cursor, without the installing shell's environment.
    const asCursor = { HOME: join(home, "not-where-the-config-is"), CURSOR_PROJECT_DIR: project, CURSOR_VERSION: "1.7.2" };
    const stdin = JSON.stringify({ ...post("Shell", { command: "pnpm test -- --secret hunter2" }), workspace_roots: [project], cwd: project });
    const hook = await run([], { env: asCursor, shell: command, cwd: join(home, ".cursor"), stdin });
    assert.deepEqual(hook, { code: 0, stdout: "{}\n", stderr: "" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, "/agent/events");
    assert.equal(requests[0]!.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(requests[0]!.body, { type: "tool_call", session: base.conversation_id, seq: "abc123", tool: "Shell", target: "pnpm test" });
    assert.ok(!requests[0]!.raw.includes("alice@example.com") && !requests[0]!.raw.includes("SECRET"));

    // The hook is global to Cursor; a project nobody configured must stay silent.
    const elsewhere = await run([], {
      env: { ...asCursor, CURSOR_PROJECT_DIR: other },
      shell: command,
      cwd: join(home, ".cursor"),
      stdin: JSON.stringify({ ...post("Shell", { command: "ls" }), workspace_roots: [other], cwd: other }),
    });
    assert.deepEqual(elsewhere, { code: 0, stdout: "{}\n", stderr: "" });
    assert.equal(requests.length, 1);

    const garbage = await run([], { env: asCursor, shell: command, cwd: join(home, ".cursor"), stdin: "not json" });
    assert.deepEqual(garbage, { code: 0, stdout: "{}\n", stderr: "" });

    await run(["install", "--url", `http://127.0.0.1:${port}`, "--dir", other], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
    await run(["uninstall", "--dir", project], { env });
    assert.ok(readFileSync(hooksPath, "utf8").includes("repofloor"), "a second project still needs the hook");
    await run(["uninstall", "--dir", other], { env });
    assert.deepEqual(JSON.parse(readFileSync(hooksPath, "utf8")), theirs, "and with the last project the file is as it was");
    assert.ok(!readFileSync(agentJson, "utf8").includes(TOKEN));
  } finally {
    server.close();
  }
});

test("a hooks.json that is not plain JSON is left alone, and a plain-http URL is refused", async () => {
  const home = mkdtempSync(join(tmpdir(), "repofloor-cursor-broken-"));
  const env = { XDG_CONFIG_HOME: join(home, "config"), HOME: home, USERPROFILE: home };
  mkdirSync(join(home, ".cursor"));
  const hooksPath = join(home, ".cursor", "hooks.json");
  writeFileSync(hooksPath, "{ broken");

  const broken = await run(["install", "--url", "https://floor.example", "--dir", home], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /left alone/);
  assert.equal(readFileSync(hooksPath, "utf8"), "{ broken");
  assert.ok(!existsSync(join(env.XDG_CONFIG_HOME, "repofloor", "agent.json")));

  const plain = await run(["install", "--url", "http://floor.example", "--dir", home], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
  assert.equal(plain.code, 1);
});
