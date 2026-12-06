/**
 * The Gemini CLI hook: what it is willing to say about Gemini's tools, how its events
 * are renamed, where it installs itself, and — as a child process, the way Gemini CLI
 * runs it — that it sends one request, answers `{}` and never gets in the way. What it
 * shares with the other hooks is held together by shared.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configFor, eventFor, firstHost, fromGemini, geminiHome, mergeHooks, targetFor, HOOK_EVENTS } from "../gemini.mjs";

const SCRIPT = fileURLToPath(new URL("../gemini.mjs", import.meta.url));
const ROOT = "/work/repofloor";
const TOKEN = `rfa_${"a".repeat(43)}`;

/** Gemini CLI's base hook input, as its reference gives it. */
const base = {
  session_id: "2f87518d-52cb-48e8-9066-ea9e8feb0994",
  transcript_path: "/home/alice/.gemini/tmp/x/chats/session.json",
  cwd: ROOT,
  timestamp: "2026-12-06T10:00:00.000Z",
};
const after = (tool_name: string, tool_input: unknown) => ({
  ...base,
  hook_event_name: "AfterTool",
  tool_name,
  tool_input,
  tool_response: { llmContent: "SECRET OUTPUT", returnDisplay: "SECRET OUTPUT" },
});

test("a file or a directory is named relative to the project, and only by name outside it", () => {
  assert.equal(targetFor("read_file", { file_path: "/work/repofloor/apps/api/src/app.ts", offset: 0 }, ROOT), "apps/api/src/app.ts");
  assert.equal(targetFor("write_file", { file_path: "a.ts", content: "SECRET" }, ROOT, `${ROOT}/apps/web`), "apps/web/a.ts");
  assert.equal(targetFor("replace", { file_path: "a.ts", instruction: "rotate hunter2", old_string: "hunter2", new_string: "x" }, ROOT), "a.ts");
  assert.equal(targetFor("read_file", { file_path: "/home/alice/.ssh/id_ed25519" }, ROOT), "id_ed25519");
  assert.equal(targetFor("list_directory", { dir_path: "/work/repofloor/docs" }, ROOT), "docs");
  assert.equal(targetFor("read_file", {}, ROOT), undefined);
});

test("a command is its program, a search says where, a fetch says which host", () => {
  assert.equal(targetFor("run_shell_command", { command: "git commit -m 'nobody should read this'", description: "commit the SECRET" }, ROOT), "git commit");
  assert.equal(targetFor("run_shell_command", { command: "curl -u admin:hunter2 https://x" }, ROOT), "curl");
  assert.equal(targetFor("grep_search", { pattern: "password=.*", path: "/work/repofloor/apps" }, ROOT), "apps");
  assert.equal(targetFor("search_file_content", { pattern: "password=.*", dir_path: "apps/web" }, ROOT), "apps/web");
  assert.equal(targetFor("grep_search", { pattern: "password=.*" }, ROOT), undefined, "never the pattern");
  assert.equal(targetFor("glob", { pattern: "**/*.test.ts" }, ROOT), "**/*.test.ts");
  assert.equal(
    targetFor("web_fetch", { prompt: "Summarise https://docs.github.com/en/rest?token=abc and compare with my SECRET notes" }, ROOT),
    "docs.github.com",
  );
  assert.equal(firstHost("see (https://example.com/a)."), "example.com");
  assert.equal(firstHost("no address here, only hunter2"), undefined);
});

test("every other tool says its name and nothing else", () => {
  assert.equal(targetFor("google_web_search", { query: "how to rotate a leaked key" }, ROOT), undefined);
  assert.equal(targetFor("read_many_files", { include: ["secrets/**"] }, ROOT), undefined);
  assert.equal(targetFor("mcp_db_execute_sql", { query: "select * from users" }, ROOT), undefined);
  assert.equal(targetFor("save_memory", { fact: "the password is hunter2" }, ROOT), undefined);
});

test("Gemini's events are renamed, and become the same small events", () => {
  const unique = (): string => "u1";
  const session = base.session_id;

  assert.deepEqual(eventFor(fromGemini(after("replace", { file_path: "a.ts", old_string: "hunter2", new_string: "x" })), { root: ROOT, unique }), {
    type: "tool_call",
    session,
    seq: "u1",
    tool: "replace",
    target: "a.ts",
  });
  assert.deepEqual(eventFor(fromGemini({ ...base, hook_event_name: "SessionStart", source: "startup" }), { root: ROOT, unique }), {
    type: "session",
    session,
    seq: "start-u1",
    phase: "start",
  });
  // The agent has finished its answer: the robot goes idle, as on Claude Code's Stop.
  const done = eventFor(
    fromGemini({ ...base, hook_event_name: "AfterAgent", prompt: "SECRET question", prompt_response: "SECRET answer", stop_hook_active: false }),
    { root: ROOT, unique },
  );
  assert.deepEqual(done, { type: "session", session, seq: "end-u1", phase: "end" });
  assert.deepEqual(eventFor(fromGemini({ ...base, hook_event_name: "SessionEnd", reason: "exit" }), { root: ROOT, unique }), done);

  for (const name of ["BeforeTool", "BeforeAgent", "BeforeModel", "AfterModel", "Notification", "PreCompress"]) {
    assert.equal(eventFor(fromGemini({ ...base, hook_event_name: name, prompt: "SECRET" }), { root: ROOT }), undefined, name);
  }
});

test("without a call id from Gemini, two calls still get two ids", () => {
  const a = eventFor(fromGemini(after("glob", { pattern: "*" })), { root: ROOT });
  const b = eventFor(fromGemini(after("glob", { pattern: "*" })), { root: ROOT });
  assert.notEqual(a!["seq"], b!["seq"]);
});

test("Gemini's tokens are kept apart from the other agents' for the same repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "repofloor-gemini-config-"));
  mkdirSync(join(dir, "repofloor"));
  writeFileSync(
    join(dir, "repofloor", "agent.json"),
    JSON.stringify({
      projects: { [ROOT]: { url: "https://floor.example", token: "rfa_claude" } },
      codex: { projects: { [ROOT]: { url: "https://floor.example", token: "rfa_codex" } } },
      gemini: { projects: { [ROOT]: { url: "https://floor.example", token: "rfa_gemini" } } },
    }),
  );
  assert.equal(configFor(`${ROOT}/apps/api`, { XDG_CONFIG_HOME: dir })?.token, "rfa_gemini");
  assert.equal(configFor("/work/elsewhere", { XDG_CONFIG_HOME: dir }), undefined);
  assert.equal(geminiHome({ GEMINI_CLI_HOME: "/x" }), "/x/.gemini");
});

test("the entries are Gemini's: its event names, a name, and a timeout in milliseconds", () => {
  const merged = mergeHooks({ theme: "dark" }, "node x # repofloor") as { theme: string; hooks: Record<string, unknown[]> };
  assert.equal(merged.theme, "dark");
  assert.deepEqual(Object.keys(merged.hooks), [...HOOK_EVENTS]);
  assert.deepEqual(merged.hooks["AfterTool"], [
    { matcher: "*", hooks: [{ name: "repofloor", type: "command", command: "node x # repofloor", timeout: 5000 }] },
  ]);
  assert.deepEqual(merged.hooks["AfterAgent"], [{ hooks: [{ name: "repofloor", type: "command", command: "node x # repofloor", timeout: 5000 }] }]);
  assert.deepEqual(mergeHooks(mergeHooks(merged, "node y # repofloor"), undefined), { theme: "dark" }, "replaced, then gone");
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

test("installed, it goes into your own settings.json, and the command there sends one request and answers {}", async () => {
  const requests: Array<{ url: string | undefined; authorization: string | undefined; body: Record<string, unknown> }> = [];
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

  const home = mkdtempSync(join(tmpdir(), "repofloor-gemini-home-"));
  const project = mkdtempSync(join(tmpdir(), "repofloor-gemini-project-"));
  const other = mkdtempSync(join(tmpdir(), "repofloor-gemini-other-"));
  const env = { XDG_CONFIG_HOME: join(home, "config"), GEMINI_CLI_HOME: home, HOME: home };
  mkdirSync(join(home, ".gemini"));
  const settingsPath = join(home, ".gemini", "settings.json");
  const theirs = {
    general: { vimMode: true },
    hooks: { BeforeTool: [{ matcher: "write_file", hooks: [{ name: "their-linter", type: "command", command: "their-linter" }] }] },
  };
  writeFileSync(settingsPath, JSON.stringify(theirs));

  try {
    const installed = await run(["install", "--url", `http://127.0.0.1:${port}`, "--dir", project], {
      env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN },
    });
    assert.equal(installed.code, 0, installed.stderr);
    assert.ok(!installed.stdout.includes(TOKEN));
    assert.ok(!existsSync(join(project, ".gemini")), "nothing is written into the repository");

    const agentJson = join(env.XDG_CONFIG_HOME, "repofloor", "agent.json");
    assert.equal(statSync(agentJson).mode & 0o777, 0o600);
    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as typeof theirs & { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    assert.deepEqual(settings.general, theirs.general, "the rest of the settings are left alone");
    assert.deepEqual(settings.hooks["BeforeTool"], theirs.hooks.BeforeTool, "and so is somebody else's hook");
    assert.ok(!readFileSync(settingsPath, "utf8").includes(TOKEN));
    const command = settings.hooks["AfterTool"]![0]!.hooks[0]!.command;

    // As Gemini CLI runs it: a sanitized environment, so no XDG_CONFIG_HOME to lean on.
    const sanitized = { HOME: join(home, "not-where-the-config-is"), GEMINI_PROJECT_DIR: project };
    const stdin = JSON.stringify({ ...after("run_shell_command", { command: "pnpm test -- --secret hunter2" }), cwd: join(project, "apps") });
    const hook = await run([], { env: sanitized, shell: command, cwd: project, stdin });
    assert.deepEqual(hook, { code: 0, stdout: "{}\n", stderr: "" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, "/agent/events");
    assert.equal(requests[0]!.authorization, `Bearer ${TOKEN}`);
    const { seq, ...rest } = requests[0]!.body;
    assert.match(String(seq), /^[A-Za-z0-9_.-]+$/);
    assert.deepEqual(rest, { type: "tool_call", session: base.session_id, tool: "run_shell_command", target: "pnpm test" });

    // The hook is global to Gemini CLI; a project nobody configured must stay silent.
    const elsewhere = await run([], { env: { ...sanitized, GEMINI_PROJECT_DIR: other }, shell: command, cwd: other, stdin });
    assert.deepEqual(elsewhere, { code: 0, stdout: "{}\n", stderr: "" });
    assert.equal(requests.length, 1);

    // Whatever happens, stdout is the JSON object Gemini CLI expects.
    const garbage = await run([], { env: sanitized, shell: command, cwd: project, stdin: "not json" });
    assert.deepEqual(garbage, { code: 0, stdout: "{}\n", stderr: "" });

    await run(["install", "--url", `http://127.0.0.1:${port}`, "--dir", other], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
    await run(["uninstall", "--dir", project], { env });
    assert.ok(readFileSync(settingsPath, "utf8").includes("repofloor"), "a second project still needs the hook");
    await run(["uninstall", "--dir", other], { env });
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), theirs, "and with the last project the file is as it was");
    assert.ok(!readFileSync(agentJson, "utf8").includes(TOKEN));
  } finally {
    server.close();
  }
});

test("a settings file that is not plain JSON is left exactly as it is", async () => {
  const home = mkdtempSync(join(tmpdir(), "repofloor-gemini-jsonc-"));
  const env = { XDG_CONFIG_HOME: join(home, "config"), GEMINI_CLI_HOME: home, HOME: home };
  mkdirSync(join(home, ".gemini"));
  const settingsPath = join(home, ".gemini", "settings.json");
  const commented = '{\n  // my theme\n  "ui": { "theme": "dark" }\n}\n';
  writeFileSync(settingsPath, commented);

  const result = await run(["install", "--url", "https://floor.example", "--dir", home], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /left alone/);
  assert.equal(readFileSync(settingsPath, "utf8"), commented);
  assert.ok(!existsSync(join(env.XDG_CONFIG_HOME, "repofloor", "agent.json")), "and no token was stored for a hook that is not there");
});

test("install says so when hooks are switched off, and refuses a plain-http URL", async () => {
  const home = mkdtempSync(join(tmpdir(), "repofloor-gemini-off-"));
  const env = { XDG_CONFIG_HOME: join(home, "config"), GEMINI_CLI_HOME: home, HOME: home };
  mkdirSync(join(home, ".gemini"));
  writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ hooksConfig: { enabled: false } }));

  const off = await run(["install", "--url", "https://floor.example", "--dir", home], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /hooksConfig\.enabled/);

  const plain = await run(["install", "--url", "http://floor.example", "--dir", home], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } });
  assert.equal(plain.code, 1);
});
