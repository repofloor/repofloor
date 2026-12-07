/**
 * The Claude Code hook: what it is willing to say about a tool call, the event it
 * builds, where it finds its configuration, and — as a child process, the way Claude
 * Code runs it — that it sends one request and never gets in the way.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  commandSummary,
  configFor,
  eventFor,
  isSafeUrl,
  mergeHooks,
  targetFor,
  isFromCursor,
  HOOK_EVENTS,
  MAX_TARGET,
} from "../claude-code.mjs";

const SCRIPT = fileURLToPath(new URL("../claude-code.mjs", import.meta.url));
const ROOT = "/work/repofloor";

test("a file is named relative to the project, and only by name outside it", () => {
  assert.equal(targetFor("Edit", { file_path: "/work/repofloor/apps/api/src/app.ts" }, ROOT), "apps/api/src/app.ts");
  assert.equal(targetFor("Read", { file_path: "src/app.ts" }, ROOT, "/work/repofloor/apps/api"), "apps/api/src/app.ts");
  assert.equal(targetFor("Read", { file_path: "/Users/alice/.ssh/id_ed25519" }, ROOT), "id_ed25519");
  assert.equal(targetFor("Write", { file_path: "../other-client/plan.md" }, ROOT), "plan.md");
  assert.equal(targetFor("Write", { file_path: "a.ts", content: "SECRET" }, ROOT), "a.ts");
});

test("a command is its name, never its arguments", () => {
  assert.equal(commandSummary("pnpm test"), "pnpm test");
  assert.equal(commandSummary("git commit -m 'fix the thing nobody should read'"), "git commit");
  assert.equal(commandSummary("npm run build -- --watch"), "npm run build");
  assert.equal(commandSummary("cd apps/api && pnpm --filter @repofloor/api test"), "pnpm");
  assert.equal(commandSummary("FOO=bar sudo /usr/bin/docker compose up"), "docker compose up");
  assert.equal(commandSummary("curl -H 'Authorization: Bearer ghp_secret' https://api.example"), "curl");
  assert.equal(commandSummary("echo hunter2"), "echo", "a bare word after an ordinary program can be anything");
  assert.equal(commandSummary("export TOKEN=abc; ./deploy.sh prod"), undefined);
  assert.equal(commandSummary(""), undefined);

  for (const command of ["curl -u admin:hunter2 https://x", "mysql -phunter2", "git push https://user:hunter2@host/r"]) {
    assert.ok(!commandSummary(command)?.includes("hunter2"), command);
  }
});

test("a search says where, a fetch says which host, and an unknown tool says nothing", () => {
  assert.equal(targetFor("Grep", { pattern: "password=.*", path: "/work/repofloor/apps" }, ROOT), "apps");
  assert.equal(targetFor("Grep", { pattern: "password=.*" }, ROOT), undefined);
  assert.equal(targetFor("Glob", { pattern: "**/*.test.ts" }, ROOT), "**/*.test.ts");
  assert.equal(targetFor("WebFetch", { url: "https://docs.github.com/en/rest?token=abc", prompt: "…" }, ROOT), "docs.github.com");
  assert.equal(targetFor("WebFetch", { url: "not a url" }, ROOT), undefined);
  assert.equal(targetFor("Agent", { subagent_type: "Explore", prompt: "find the bug in billing" }, ROOT), "Explore");
  assert.equal(targetFor("mcp__db__execute_sql", { query: "select * from users" }, ROOT), undefined);
  assert.equal(targetFor("WebSearch", { query: "how to hide a body" }, ROOT), undefined);
  assert.equal(targetFor("Read", { file_path: `${ROOT}/${"d/".repeat(200)}f.ts` }, ROOT)!.length, MAX_TARGET);
});

const hook = (extra: object) => ({ session_id: "0b82f04c-8e18-45d5-884a-20ccb5916e78", cwd: ROOT, ...extra });
const unique = () => "u1";

test("each hook event becomes one small event, with nothing of the tool's output", () => {
  const cases = [
    [hook({ hook_event_name: "SessionStart", source: "startup" }), { type: "session", seq: "start-u1", phase: "start" }],
    [hook({ hook_event_name: "Stop", stop_hook_active: false }), { type: "session", seq: "end-u1", phase: "end" }],
    [hook({ hook_event_name: "SessionEnd", reason: "other" }), { type: "session", seq: "end-u1", phase: "end" }],
    [
      hook({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "pnpm test", description: "Run the tests" },
        tool_response: { stdout: "SECRET OUTPUT" },
        tool_use_id: "toolu_01AbC",
      }),
      { type: "tool_call", seq: "toolu_01AbC", tool: "Bash", target: "pnpm test" },
    ],
  ] as const;

  for (const [input, expected] of cases) {
    const body = eventFor(input, { root: ROOT, unique })!;
    assert.deepEqual(body, { session: input.session_id, ...expected });
    assert.ok(!JSON.stringify(body).includes("SECRET"));
  }
});

test("without Claude Code's call id a tool call still gets a unique one", () => {
  const input = hook({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "a.ts" } });
  const a = eventFor(input, { root: ROOT })!;
  const b = eventFor(input, { root: ROOT })!;
  assert.notEqual(a["seq"], b["seq"]);
});

test("detail: tool sends the tool's name and no target", () => {
  const input = hook({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "a.ts" }, tool_use_id: "t1" });
  assert.deepEqual(eventFor(input, { root: ROOT, detail: "tool" }), {
    type: "tool_call",
    session: input.session_id,
    seq: "t1",
    tool: "Edit",
  });
});

test("events the hook has nothing to say about are dropped", () => {
  assert.equal(eventFor(hook({ hook_event_name: "PreToolUse", tool_name: "Bash" }), { root: ROOT }), undefined);
  assert.equal(eventFor(hook({ hook_event_name: "UserPromptSubmit", prompt: "secret plan" }), { root: ROOT }), undefined);
  assert.equal(eventFor({ hook_event_name: "Stop" }, { root: ROOT }), undefined, "no session id");
});

test("a token only travels over TLS, or to this machine", () => {
  assert.equal(isSafeUrl("https://api.repofloor.example"), true);
  assert.equal(isSafeUrl("http://localhost:8787"), true);
  assert.equal(isSafeUrl("http://127.0.0.1:8787"), true);
  assert.equal(isSafeUrl("http://api.repofloor.example"), false);
  assert.equal(isSafeUrl("http://localhost.evil.example"), false);
  assert.equal(isSafeUrl("file:///etc/passwd"), false);
  assert.equal(isSafeUrl(""), false);
});

function sandbox(): { home: string; project: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "repofloor-hook-"));
  const project = join(home, "work", "repo");
  mkdirSync(join(project, "apps", "api"), { recursive: true });
  // A clean environment: nothing of the developer's own configuration leaks in.
  const env = { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: join(home, "config") };
  return { home, project, env };
}

test("the project is the longest configured path containing the directory", () => {
  const { home, project, env } = sandbox();
  mkdirSync(join(home, "config", "repofloor"), { recursive: true });
  writeFileSync(
    join(home, "config", "repofloor", "agent.json"),
    JSON.stringify({
      projects: {
        [join(home, "work")]: { url: "https://outer.example", token: "rfa_outer" },
        [project]: { url: "https://inner.example", token: "rfa_inner", detail: "tool" },
        [join(home, "elsewhere")]: { url: "http://plain.example", token: "rfa_plain" },
      },
    }),
  );

  assert.deepEqual(configFor(join(project, "apps", "api"), env), {
    url: "https://inner.example",
    token: "rfa_inner",
    detail: "tool",
    root: project,
  });
  assert.equal(configFor(join(home, "work", "other"), env)?.token, "rfa_outer");
  assert.equal(configFor(join(home, "work-in-progress"), env), undefined, "a prefix of the name is not an ancestor");
  assert.equal(configFor(join(home, "elsewhere"), env), undefined, "a plain-http entry is never used");
  assert.equal(configFor("/nowhere", env), undefined);

  const fromEnv = { ...env, REPOFLOOR_AGENT_TOKEN: "rfa_env", REPOFLOOR_API_URL: "https://env.example" };
  assert.equal(configFor(project, fromEnv)?.token, "rfa_env", "the environment wins");
});

test("our hooks are added beside whatever is already there, and replaced on reinstall", () => {
  const theirs = { matcher: "Bash", hooks: [{ type: "command", command: "./lint.sh" }] };
  const settings = { permissions: { allow: ["Bash(ls:*)"] }, hooks: { PostToolUse: [theirs], Notification: [theirs] } };

  const once = mergeHooks(settings, "node /x/claude-code.mjs # repofloor") as any;
  const twice = mergeHooks(once, "node /y/claude-code.mjs # repofloor") as any;

  assert.deepEqual(twice.permissions, settings.permissions);
  assert.deepEqual(twice.hooks.Notification, [theirs]);
  assert.deepEqual(twice.hooks.PostToolUse, [
    theirs,
    { matcher: "*", hooks: [{ type: "command", command: "node /y/claude-code.mjs # repofloor", timeout: 5, async: true }] },
  ]);
  for (const event of HOOK_EVENTS) assert.equal(twice.hooks[event].filter((g: any) => g !== theirs).length, 1, event);
  assert.equal(twice.hooks.Stop[0].matcher, undefined, "Stop takes no matcher");

  assert.deepEqual(mergeHooks(twice, undefined), settings, "uninstall leaves exactly what was there");
  assert.deepEqual(mergeHooks({ model: "x" }, undefined), { model: "x" });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function run(args: string[], stdin: string, env: NodeJS.ProcessEnv, cwd?: string): Promise<Run> {
  return exec(process.execPath, [SCRIPT, ...args], stdin, env, cwd);
}

/** A hook command exactly as Claude Code runs one: a string, through the shell. */
function runCommand(command: string, stdin: string, env: NodeJS.ProcessEnv, cwd: string): Promise<Run> {
  return exec("/bin/sh", ["-c", command], stdin, env, cwd);
}

function exec(file: string, args: string[], stdin: string, env: NodeJS.ProcessEnv, cwd?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(file, args, { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

interface Seen {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  body: unknown;
}

async function withApi<T>(
  fn: (url: string, seen: Seen[]) => Promise<T>,
  respond: (req: IncomingMessage) => { status: number; delayMs?: number } = () => ({ status: 202 }),
): Promise<T> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) });
      const { status, delayMs = 0 } = respond(req);
      setTimeout(() => res.writeHead(status).end("{}"), delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  try {
    return await fn(`http://127.0.0.1:${address.port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const postToolUse = (cwd: string) =>
  JSON.stringify({
    session_id: "s-1",
    cwd,
    hook_event_name: "PostToolUse",
    tool_name: "Edit",
    tool_input: { file_path: join(cwd, "apps", "api", "x.ts"), old_string: "SECRET", new_string: "SECRET" },
    tool_response: { filePath: "x", structuredPatch: "SECRET" },
    tool_use_id: "toolu_9",
  });

test("installed, the hook sends one small request and prints nothing", async () => {
  await withApi(async (url, seen) => {
    const { project, env } = sandbox();

    const installed = await run(["install", "--url", url, "--dir", project], "rfa_test-token\n", env);
    assert.equal(installed.code, 0, installed.stderr);

    const configPath = join(env.XDG_CONFIG_HOME!, "repofloor", "agent.json");
    assert.equal(statSync(configPath).mode & 0o777, 0o600, "the token file is the owner's alone");
    const settingsPath = join(project, ".claude", "settings.local.json");
    const settingsText = readFileSync(settingsPath, "utf8");
    assert.ok(!settingsText.includes("rfa_test-token"), "the token is not in the project");
    const command = JSON.parse(settingsText).hooks.PostToolUse[0].hooks[0].command as string;
    assert.ok(command.includes(join(env.XDG_CONFIG_HOME!, "repofloor", "claude-code.mjs")), "it runs its own copy");

    // Run as Claude Code would: the command from the settings file, through the shell,
    // from the project. This is what catches an installed copy that does nothing.
    const hooked = await runCommand(command, postToolUse(project), { ...env, CLAUDE_PROJECT_DIR: project }, project);
    assert.deepEqual({ code: hooked.code, stdout: hooked.stdout, stderr: hooked.stderr }, { code: 0, stdout: "", stderr: "" });
    assert.deepEqual(seen, [
      {
        method: "POST",
        url: "/agent/events",
        authorization: "Bearer rfa_test-token",
        body: { type: "tool_call", session: "s-1", seq: "toolu_9", tool: "Edit", target: "apps/api/x.ts" },
      },
    ]);

    const removed = await run(["uninstall", "--dir", project], "", env);
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {});
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { projects: {} });
    await runCommand(command, postToolUse(project), { ...env, CLAUDE_PROJECT_DIR: project }, project);
    assert.equal(seen.length, 1, "nothing is sent once it is uninstalled");
  });
});

test("an unconfigured project, a refusal and garbage on stdin are all a quiet exit 0", async () => {
  const { project, env } = sandbox();
  const quiet = { code: 0, stdout: "", stderr: "" };
  const result = async (stdin: string, extra: NodeJS.ProcessEnv = {}) => {
    const r = await run([], stdin, { ...env, ...extra }, project);
    return { code: r.code, stdout: r.stdout, stderr: r.stderr };
  };

  assert.deepEqual(await result(postToolUse(project)), quiet);
  assert.deepEqual(await result("not json"), quiet);
  await withApi(
    async (url, seen) => {
      assert.deepEqual(await result(postToolUse(project), { REPOFLOOR_AGENT_TOKEN: "rfa_x", REPOFLOOR_API_URL: url }), quiet);
      assert.equal(seen.length, 1);
    },
    () => ({ status: 401 }),
  );
  // Nothing listening at all.
  assert.deepEqual(
    await result(postToolUse(project), { REPOFLOOR_AGENT_TOKEN: "rfa_x", REPOFLOOR_API_URL: "http://127.0.0.1:9" }),
    quiet,
  );
});

test("a server that does not answer costs the agent about a second, not more", async () => {
  await withApi(
    async (url) => {
      const { project, env } = sandbox();
      const r = await run([], postToolUse(project), { ...env, REPOFLOOR_AGENT_TOKEN: "rfa_x", REPOFLOOR_API_URL: url }, project);
      assert.equal(r.code, 0);
      assert.ok(r.ms < 1500 + 1000, `took ${r.ms}ms`);
    },
    () => ({ status: 202, delayMs: 10_000 }),
  );
});

test("install refuses a plain-http URL, a missing token and a broken settings file", async () => {
  const { project, env } = sandbox();
  const settingsPath = join(project, ".claude", "settings.local.json");

  const plain = await run(["install", "--url", "http://api.example", "--dir", project], "rfa_t", env);
  assert.equal(plain.code, 1);
  assert.match(plain.stderr, /https/);

  const noToken = await run(["install", "--url", "https://api.example", "--dir", project], "", env);
  assert.equal(noToken.code, 1);
  assert.match(noToken.stderr, /token/);

  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(settingsPath, "{ not json");
  const broken = await run(["install", "--url", "https://api.example", "--dir", project], "rfa_t", env);
  assert.equal(broken.code, 1);
  assert.equal(readFileSync(settingsPath, "utf8"), "{ not json", "left exactly as it was");
  assert.throws(() => statSync(join(env.XDG_CONFIG_HOME!, "repofloor", "agent.json")), "and no token was written");
});

test("an event Cursor sends through Claude Code's settings is not Claude Code's to report", () => {
  // Cursor runs the hooks it finds in .claude/settings*.json as well as its own.
  assert.equal(isFromCursor({ hook_event_name: "PostToolUse", cursor_version: "1.7.2", conversation_id: "c1" }), true);
  assert.equal(isFromCursor({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash" }), false);
});

// The shape Claude Code 2.1.337 really sends, from a headless session on 2026-12-06:
// the keys and their nesting are as captured, the ids, paths and texts are made up. It
// carries far more than the documented fields — the tool's whole response, the last
// assistant message — and none of that may reach the body.
test("a real Claude Code session's input becomes the same small events", () => {
  const session = "11111111-2222-4333-8444-555555555555";
  const common = {
    session_id: session,
    transcript_path: `/home/someone/.claude/projects/x/${session}.jsonl`,
    cwd: ROOT,
    scratchpad_dir: "/tmp/claude/scratch",
  };
  const turn = { ...common, prompt_id: "p1", permission_mode: "default", effort: { level: "medium" } };
  const unique = () => "u";
  const options = { root: ROOT, unique };

  assert.deepEqual(eventFor({ ...common, hook_event_name: "SessionStart", source: "startup" }, options), {
    type: "session",
    session,
    seq: "start-u",
    phase: "start",
  });
  assert.deepEqual(
    eventFor(
      {
        ...turn,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "git status --short", description: "SECRET description" },
        tool_response: { stdout: "SECRET output", stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
        tool_use_id: "toolu_01AAAAAAAAAAAAAAAAAAAAAA",
        duration_ms: 98,
      },
      options,
    ),
    { type: "tool_call", session, seq: "toolu_01AAAAAAAAAAAAAAAAAAAAAA", tool: "Bash", target: "git status" },
  );
  // Claude Code names the project directory itself for a search of everything, and
  // what is sent then is that directory's own name.
  assert.deepEqual(
    eventFor(
      {
        ...turn,
        hook_event_name: "PostToolUse",
        tool_name: "Grep",
        tool_input: { pattern: "SECRET pattern", path: ROOT, output_mode: "content", "-n": true },
        tool_response: { mode: "content", numFiles: 0, filenames: [], content: "SECRET match", numLines: 1, totalLines: 1 },
        tool_use_id: "toolu_01BBBBBBBBBBBBBBBBBBBBBB",
        duration_ms: 27,
      },
      options,
    ),
    { type: "tool_call", session, seq: "toolu_01BBBBBBBBBBBBBBBBBBBBBB", tool: "Grep", target: "repofloor" },
  );
  assert.deepEqual(
    eventFor(
      {
        ...turn,
        hook_event_name: "Stop",
        stop_hook_active: false,
        last_assistant_message: "SECRET answer",
        background_tasks: [],
        session_crons: [],
      },
      options,
    ),
    { type: "session", session, seq: "end-u", phase: "end" },
  );
  assert.deepEqual(eventFor({ ...common, prompt_id: "p1", hook_event_name: "SessionEnd", reason: "other" }, options), {
    type: "session",
    session,
    seq: "end-u",
    phase: "end",
  });
});
