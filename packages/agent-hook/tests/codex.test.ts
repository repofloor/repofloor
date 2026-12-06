/**
 * The Codex hook: what it is willing to say about Codex's tools, where it installs
 * itself, and — as a child process, the way Codex runs it — that it sends one request
 * and never gets in the way. What it shares with the Claude Code hook is covered by
 * that hook's tests and held together by shared.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { codexHome, configFor, eventFor, mergeHooks, patchedFile, scriptOf, targetFor } from "../codex.mjs";

const SCRIPT = fileURLToPath(new URL("../codex.mjs", import.meta.url));
const ROOT = "/work/repofloor";
const TOKEN = `rfa_${"a".repeat(43)}`;

/** Codex's PostToolUse input, as its generated schema requires it. */
const post = (tool_name: string, tool_input: unknown, extra: object = {}) => ({
  session_id: "019b2f1c-7a55-7c11-9d0e-2f6c1a7f0001",
  transcript_path: null,
  cwd: ROOT,
  hook_event_name: "PostToolUse",
  model: "gpt-5.2-codex",
  permission_mode: "default",
  turn_id: "turn-1",
  tool_name,
  tool_use_id: "call_AbC123",
  tool_input,
  tool_response: { output: "SECRET OUTPUT" },
  ...extra,
});

test("a shell call is its program, whether Codex sends a string or argv", () => {
  assert.equal(targetFor("Bash", { command: "pnpm test --filter api" }, ROOT), "pnpm test");
  assert.equal(targetFor("Bash", { command: ["bash", "-lc", "git commit -m 'nobody should read this'"] }, ROOT), "git commit");
  assert.equal(targetFor("Bash", { command: ["/bin/zsh", "-c", "cd apps && cargo build"] }, ROOT), "cargo build");
  assert.equal(targetFor("Bash", { command: ["git", "status", "--short"] }, ROOT), "git status");
  assert.equal(targetFor("Bash", { command: ["curl", "-u", "admin:hunter2", "https://x"] }, ROOT), "curl");
  assert.equal(targetFor("Bash", { command: ["bash", "-lc"] }, ROOT), undefined);
  assert.equal(targetFor("Bash", { command: { not: "a command" } }, ROOT), undefined);
  assert.equal(targetFor("Bash", {}, ROOT), undefined);
});

test("an argument in argv is never read as a command of its own", () => {
  assert.equal(scriptOf(["git", "log && hunter2 push"]), "git");
  assert.equal(targetFor("Bash", { command: ["git", "x; hunter2"] }, ROOT), "git");
  assert.equal(targetFor("Bash", { command: ["echo", "hunter2"] }, ROOT), "echo");
  assert.equal(scriptOf(["git", 7]), "");
});

test("a patch is the first file it touches, and nothing of what it changes", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: apps/api/src/app.ts",
    "@@",
    "-const secret = 'hunter2'",
    "+const secret = process.env.SECRET",
    "*** Add File: /work/repofloor/docs/new.md",
    "+hello",
    "*** End Patch",
  ].join("\n");
  assert.equal(patchedFile(patch), "apps/api/src/app.ts");
  assert.equal(targetFor("apply_patch", { command: patch }, ROOT), "apps/api/src/app.ts");
  assert.equal(targetFor("apply_patch", { command: "*** Begin Patch\n*** Delete File: /home/alice/.ssh/id_ed25519\n*** End Patch" }, ROOT), "id_ed25519");
  assert.equal(targetFor("apply_patch", { command: "*** Begin Patch\n*** Add File: src/a.ts\n+x" }, ROOT, `${ROOT}/apps/web`), "apps/web/src/a.ts");
  assert.equal(targetFor("apply_patch", { command: "not a patch, const secret = 'hunter2'" }, ROOT), undefined);
  assert.equal(targetFor("apply_patch", {}, ROOT), undefined);
});

test("every other tool says its name and nothing else", () => {
  assert.equal(targetFor("mcp__db__execute_sql", { query: "select * from users" }, ROOT), undefined);
  assert.equal(targetFor("update_plan", { plan: [{ step: "rotate the leaked key" }] }, ROOT), undefined);
  assert.equal(targetFor("spawn_agent", { prompt: "find the bug in billing" }, ROOT), undefined);
});

test("Codex's events become the same small events, with nothing of the output", () => {
  const unique = (): string => "u1";
  const body = eventFor(post("apply_patch", { command: "*** Begin Patch\n*** Update File: a.ts\n-hunter2\n*** End Patch" }), { root: ROOT, unique });
  assert.deepEqual(body, {
    type: "tool_call",
    session: "019b2f1c-7a55-7c11-9d0e-2f6c1a7f0001",
    seq: "call_AbC123",
    tool: "apply_patch",
    target: "a.ts",
  });
  assert.ok(!JSON.stringify(body).includes("SECRET"));

  const base = { session_id: "s1", cwd: ROOT, model: "m", permission_mode: "default", turn_id: "t", transcript_path: null };
  assert.deepEqual(eventFor({ ...base, hook_event_name: "SessionStart" }, { root: ROOT, unique }), { type: "session", session: "s1", seq: "start-u1", phase: "start" });
  assert.deepEqual(
    eventFor({ ...base, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "the SECRET answer" }, { root: ROOT, unique }),
    { type: "session", session: "s1", seq: "end-u1", phase: "end" },
  );
  assert.equal(eventFor({ ...base, hook_event_name: "UserPromptSubmit", prompt: "SECRET" }, { root: ROOT }), undefined);
  assert.equal(eventFor({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash" }, { root: ROOT }), undefined);
});

test("Codex's tokens are kept apart from Claude Code's for the same repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "repofloor-codex-config-"));
  mkdirSync(join(dir, "repofloor"));
  writeFileSync(
    join(dir, "repofloor", "agent.json"),
    JSON.stringify({
      projects: { "/work/repofloor": { url: "https://floor.example", token: "rfa_claude" } },
      codex: { projects: { "/work/repofloor": { url: "https://floor.example", token: "rfa_codex" } } },
    }),
  );
  const env = { XDG_CONFIG_HOME: dir };
  assert.equal(configFor("/work/repofloor/apps/api", env)?.token, "rfa_codex");
  assert.equal(configFor("/work/elsewhere", env), undefined);
  assert.equal(codexHome({ CODEX_HOME: "/x/codex" }), "/x/codex");
});

test("SessionEnd gets a timeout Codex will accept", () => {
  const merged = mergeHooks({}, "node x # repofloor") as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> };
  assert.equal(merged.hooks["SessionEnd"]![0]!.hooks[0]!["timeout"], 3);
  assert.deepEqual(merged.hooks["PostToolUse"]![0], {
    matcher: "*",
    hooks: [{ type: "command", command: "node x # repofloor", timeout: 5, async: true }],
  });
});

function run(args: string[], options: { env: Record<string, string>; stdin?: string; cwd?: string; shell?: string }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = options.shell
      ? spawn("/bin/sh", ["-c", options.shell], { env: { PATH: process.env["PATH"] ?? "", ...options.env }, cwd: options.cwd })
      : spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env["PATH"] ?? "", ...options.env }, cwd: options.cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.stdin ?? "");
  });
}

test("installed, it goes into your own hooks.json, and the command there sends one small request", async () => {
  const requests: Array<{ url: string | undefined; authorization: string | undefined; body: unknown }> = [];
  const server = createServer((req: IncomingMessage, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(text) });
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const home = mkdtempSync(join(tmpdir(), "repofloor-codex-home-"));
  const project = mkdtempSync(join(tmpdir(), "repofloor-codex-project-"));
  const other = mkdtempSync(join(tmpdir(), "repofloor-codex-other-"));
  const env = { XDG_CONFIG_HOME: join(home, "config"), CODEX_HOME: join(home, "codex"), HOME: home };
  mkdirSync(env.CODEX_HOME);
  const hooksPath = join(env.CODEX_HOME, "hooks.json");
  const theirs = { hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "their-linter" }] }] } };
  writeFileSync(hooksPath, JSON.stringify(theirs));

  try {
    const installed = await run(["install", "--url", `http://127.0.0.1:${port}`, "--dir", project], {
      env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN },
    });
    assert.equal(installed.code, 0, installed.stderr);
    assert.match(installed.stdout, /\/hooks/, "says that Codex has to be told to trust it");
    assert.ok(!installed.stdout.includes(TOKEN));
    assert.ok(!existsSync(join(project, ".codex")), "nothing is written into the repository");

    const agentJson = join(env.XDG_CONFIG_HOME, "repofloor", "agent.json");
    assert.equal(statSync(agentJson).mode & 0o777, 0o600);
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    assert.deepEqual(hooks.hooks["PreToolUse"], theirs.hooks.PreToolUse, "somebody else's hook is left alone");
    const command = hooks.hooks["PostToolUse"]![0]!.hooks[0]!.command;
    assert.ok(!readFileSync(hooksPath, "utf8").includes(TOKEN));

    const hook = await run([], { env, shell: command, cwd: project, stdin: JSON.stringify({ ...post("Bash", { command: ["bash", "-lc", "pnpm test -- --secret hunter2"] }), cwd: project }) });
    assert.deepEqual(hook, { code: 0, stdout: "", stderr: "" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, "/agent/events");
    assert.equal(requests[0]!.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(requests[0]!.body, {
      type: "tool_call",
      session: "019b2f1c-7a55-7c11-9d0e-2f6c1a7f0001",
      seq: "call_AbC123",
      tool: "Bash",
      target: "pnpm test",
    });

    // The hook is global to Codex; a project nobody configured must stay silent.
    const elsewhere = await run([], { env, shell: command, cwd: other, stdin: JSON.stringify({ ...post("Bash", { command: "ls" }), cwd: other }) });
    assert.deepEqual(elsewhere, { code: 0, stdout: "", stderr: "" });
    assert.equal(requests.length, 1);

    const garbage = await run([], { env, shell: command, cwd: project, stdin: "not json" });
    assert.deepEqual(garbage, { code: 0, stdout: "", stderr: "" });

    // A second project shares the hook; removing one must not take it from the other.
    await run(["install", "--url", `http://127.0.0.1:${port}`, "--dir", other], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
    await run(["uninstall", "--dir", project], { env });
    assert.ok(readFileSync(hooksPath, "utf8").includes("repofloor"));
    await run(["uninstall", "--dir", other], { env });
    assert.deepEqual(JSON.parse(readFileSync(hooksPath, "utf8")), theirs, "and with the last project the file is as it was");
    assert.ok(!readFileSync(agentJson, "utf8").includes(TOKEN));
  } finally {
    server.close();
  }
});

test("install refuses a plain-http URL and a missing token, and touches nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "repofloor-codex-refuse-"));
  const env = { XDG_CONFIG_HOME: join(home, "config"), CODEX_HOME: join(home, "codex"), HOME: home };
  const plain = await run(["install", "--url", "http://floor.example", "--dir", home], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
  assert.equal(plain.code, 1);
  const noToken = await run(["install", "--url", "https://floor.example", "--dir", home], { env });
  assert.equal(noToken.code, 1);
  assert.ok(!existsSync(join(env.CODEX_HOME, "hooks.json")));
});
