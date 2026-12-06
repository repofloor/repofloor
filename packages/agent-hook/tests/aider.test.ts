/**
 * The Aider launcher: which lines of Aider's chat history it reads and what it makes
 * of them, how it follows the file, and — started the way a person would start it,
 * around a stand-in for Aider — that it reports what happened, leaks nothing of the
 * conversation, and stays out of Aider's way. What it shares with the hooks is held
 * together by shared.test.ts.
 *
 * The line formats are Aider 0.86.2's: `io.tool_output` writes `> <text>  \n`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { callFor, configFor, eventFor, follow, historyFile, hookFor, targetFor } from "../aider.mjs";

const SCRIPT = fileURLToPath(new URL("../aider.mjs", import.meta.url));
const ROOT = "/work/repofloor";
const TOKEN = `rfa_${"a".repeat(43)}`;
const anyFile = (): boolean => true;

test("an edit, a command and a commit are read; the line is Aider's blockquote", () => {
  assert.deepEqual(callFor("> Applied edit to apps/api/src/app.ts  ", ROOT, anyFile), {
    tool: "Edit",
    input: { file_path: "/work/repofloor/apps/api/src/app.ts" },
  });
  assert.deepEqual(callFor("> Running pnpm test -- --token hunter2  \r", ROOT), { tool: "Bash", input: { command: "pnpm test -- --token hunter2" } });
  assert.deepEqual(callFor("> Commit 1a2b3c4 fix: rotate the leaked key hunter2  ", ROOT), { tool: "Commit", input: {} });
});

test("nothing else in the file is read: not the prompt, the reply, the diff or other notices", () => {
  for (const line of [
    "#### my password is hunter2, please fix the login",
    "#### /run curl -u admin:hunter2 https://x",
    "I'll change `SECRET = 'hunter2'` in app.ts.",
    "-SECRET = 'hunter2'",
    "+SECRET = os.environ['SECRET']",
    "Applied edit to apps/api/src/app.ts",
    // Aider's own lines end in two spaces. Without them it is the model quoting something.
    "> Applied edit to apps/api/src/app.ts",
    "> Running make sure the password is rotated",
    "> Running make deploy ",
    "> Running make deploy   ",
    "> Commit 1a2b3c4 fix: something",
    "> Tokens: 12k sent, 340 received. Cost: $0.04 message, $0.31 session.  ",
    ">   ",
    "> Add file to the chat? (Y)es/(N)o [Yes]: y  ",
    "> Did not apply edit to app.ts (--dry-run)  ",
    "> Committing app.ts before applying edits.  ",
    "> Commit message was hunter2  ",
    "# aider chat started at 2026-12-06 10:00:00",
    "",
  ]) {
    assert.equal(callFor(line, ROOT, anyFile), undefined, line);
  }
});

test("an edit only counts for a file that exists in the project", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "repofloor-aider-files-")));
  writeFileSync(join(root, "real.ts"), "x");
  assert.ok(callFor("> Applied edit to real.ts  ", root));
  // A reply can contain a line shaped like Aider's own. Text that is not a path stops here.
  assert.equal(callFor("> Applied edit to my password is hunter2  ", root), undefined);
  assert.equal(callFor("> Applied edit to ../outside.ts  ", root), undefined);
  assert.equal(callFor("> Applied edit to /etc/passwd  ", root), undefined);
  assert.equal(callFor("> Applied edit to .  ", root), undefined, "a directory is not a file");
});

test("a read line becomes the common small event", () => {
  const edit = hookFor(callFor("> Applied edit to docs/a.md  ", ROOT, anyFile)!, "s1", 420, ROOT);
  assert.deepEqual(eventFor(edit, { root: ROOT }), { type: "tool_call", session: "s1", seq: "l420", tool: "Edit", target: "docs/a.md" });

  const ran = hookFor(callFor("> Running git push https://user:hunter2@host/repo  ", ROOT)!, "s1", 500, ROOT);
  assert.deepEqual(eventFor(ran, { root: ROOT }), { type: "tool_call", session: "s1", seq: "l500", tool: "Bash", target: "git push" });

  const commit = hookFor(callFor("> Commit 1a2b3c4 fix: hunter2  ", ROOT)!, "s1", 600, ROOT);
  assert.deepEqual(eventFor(commit, { root: ROOT }), { type: "tool_call", session: "s1", seq: "l600", tool: "Commit" });
  assert.equal(targetFor("Commit", { message: "hunter2" }, ROOT), undefined);

  assert.deepEqual(eventFor(edit, { root: ROOT, detail: "tool" }), { type: "tool_call", session: "s1", seq: "l420", tool: "Edit" });
});

test("the history file is the option, then the environment, then Aider's default", () => {
  assert.equal(historyFile([], ROOT, {}), "/work/repofloor/.aider.chat.history.md");
  assert.equal(historyFile(["--model", "x"], ROOT, { AIDER_CHAT_HISTORY_FILE: "/tmp/h.md" }), "/tmp/h.md");
  assert.equal(historyFile(["--chat-history-file", "/a/b.md", "x.py"], ROOT, { AIDER_CHAT_HISTORY_FILE: "/tmp/h.md" }), "/a/b.md");
  assert.equal(historyFile(["--chat-history-file=/a/c.md"], ROOT, {}), "/a/c.md");
});

test("following starts at the end, gives whole lines with their offsets, and survives a replaced file", () => {
  const dir = mkdtempSync(join(tmpdir(), "repofloor-aider-follow-"));
  const file = join(dir, "h.md");
  writeFileSync(file, "> Applied edit to old.ts  \n");
  const tail = follow(file);
  assert.deepEqual(tail.read(), [], "an earlier session's lines are not this one's");

  appendFileSync(file, "first\nsec");
  assert.deepEqual(tail.read(), [{ line: "first", offset: 27 }]);
  appendFileSync(file, "ond ş\nthird\n");
  assert.deepEqual(tail.read(), [
    { line: "second ş", offset: 33 },
    { line: "third", offset: 43 },
  ]);
  assert.deepEqual(tail.read(), []);

  writeFileSync(file, "new\n");
  assert.deepEqual(tail.read(), [{ line: "new", offset: 0 }]);

  const missing = follow(join(dir, "not-yet.md"));
  assert.deepEqual(missing.read(), []);
  writeFileSync(join(dir, "not-yet.md"), "a\n");
  assert.deepEqual(missing.read(), [{ line: "a", offset: 0 }]);
});

test("Aider's tokens are kept apart from the other agents' for the same repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "repofloor-aider-config-"));
  mkdirSync(join(dir, "repofloor"));
  writeFileSync(
    join(dir, "repofloor", "agent.json"),
    JSON.stringify({
      projects: { [ROOT]: { url: "https://floor.example", token: "rfa_claude" } },
      aider: { projects: { [ROOT]: { url: "https://floor.example", token: "rfa_aider" } } },
    }),
  );
  assert.equal(configFor(`${ROOT}/apps/api`, { XDG_CONFIG_HOME: dir })?.token, "rfa_aider");
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function start(args: string[], options: { env: Record<string, string>; cwd?: string; stdin?: string }) {
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env["PATH"] ?? "", ...options.env }, cwd: options.cwd });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  child.stdin.end(options.stdin ?? "");
  const done = new Promise<Run>((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
  return { child, done };
}

/** A stand-in for Aider: writes a session into its chat history, the way Aider does, and exits 7. */
function fakeAider(dir: string, body: string): string {
  const path = join(dir, "fake-aider.mjs");
  writeFileSync(path, `#!/usr/bin/env node\nimport { appendFileSync } from "node:fs";\nconst sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nconst say = (text) => appendFileSync(process.env.HISTORY, text);\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function receiver() {
  const requests: Array<{ authorization: string | undefined; body: Record<string, unknown>; raw: string }> = [];
  const server = createServer((req: IncomingMessage, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      requests.push({ authorization: req.headers.authorization, body: JSON.parse(text), raw: text });
      res.writeHead(202, { "content-type": "application/json" }).end("{}");
    });
  });
  return { requests, server, listen: () => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as { port: number }).port))) };
}

test("started through the launcher, a session is reported and nothing of the conversation leaves", async () => {
  const { requests, server, listen } = receiver();
  const port = await listen();
  const home = mkdtempSync(join(tmpdir(), "repofloor-aider-home-"));
  const project = realpathSync(mkdtempSync(join(tmpdir(), "repofloor-aider-project-")));
  const history = join(project, ".aider.chat.history.md");
  writeFileSync(join(project, "app.py"), "SECRET = 'hunter2'\n");
  writeFileSync(history, "\n# aider chat started at 2026-12-05 09:00:00\n\n> Applied edit to app.py  \n");
  const env = { XDG_CONFIG_HOME: join(home, "config"), HOME: home };

  const aider = fakeAider(
    project,
    `
    console.log("aider got: " + JSON.stringify(process.argv.slice(2)));
    say("\\n# aider chat started at 2026-12-06 10:00:00\\n\\n");
    say("\\n#### my password is hunter2, move it to the environment  \\n");
    say("\\nI'll replace \`SECRET = 'hunter2'\` with a lookup.\\n\\n\`\`\`python\\n-SECRET = 'hunter2'\\n+SECRET = os.environ['SECRET']\\n\`\`\`\\n\\n");
    say("> Tokens: 2k sent, 80 received.  \\n");
    say("> Applied edit to app.py  \\n");
    say("> Commit 1a2b3c4 fix: stop hard-coding hunter2  \\n");
    await sleep(700);
    say("> Running curl -u admin:hunter2 https://example.com/deploy  \\n");
    process.exit(7);
    `,
  );

  try {
    const installed = await start(["install", "--url", `http://127.0.0.1:${port}`, "--dir", project], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } }).done;
    assert.equal(installed.code, 0, installed.stderr);
    assert.match(installed.stdout, /run -- <your usual aider arguments>/);
    assert.ok(!installed.stdout.includes(TOKEN));
    assert.equal(statSync(join(env.XDG_CONFIG_HOME, "repofloor", "agent.json")).mode & 0o777, 0o600);
    assert.ok(!existsSync(join(project, ".aider.conf.yml")), "nothing of Aider's is written");

    const run = await start(["run", "--", "--model", "sonnet", "app.py"], {
      env: { ...env, REPOFLOOR_AIDER_BIN: aider, HISTORY: history },
      cwd: project,
    }).done;
    assert.equal(run.code, 7, "the exit code is Aider's");
    assert.equal(run.stdout, 'aider got: ["--model","sonnet","app.py"]\n', "Aider's arguments and output pass through untouched");
    assert.equal(run.stderr, "");

    const session = requests[0]!.body["session"];
    assert.deepEqual(
      requests.map((r) => ({ ...r.body, seq: undefined, session: undefined })),
      [
        { type: "session", phase: "start", seq: undefined, session: undefined },
        { type: "tool_call", tool: "Edit", target: "app.py", seq: undefined, session: undefined },
        { type: "tool_call", tool: "Commit", seq: undefined, session: undefined },
        { type: "tool_call", tool: "Bash", target: "curl", seq: undefined, session: undefined },
        { type: "session", phase: "end", seq: undefined, session: undefined },
      ],
      "the earlier session's edit is not reported again, and the last line before exit is not lost",
    );
    assert.ok(requests.every((r) => r.body["session"] === session && r.authorization === `Bearer ${TOKEN}`));
    assert.equal(new Set(requests.map((r) => r.body["seq"])).size, 5);
    for (const r of requests) assert.ok(!/hunter2|password|SECRET|example\.com|sonnet/.test(r.raw), r.raw);
  } finally {
    server.close();
  }
});

test("Ctrl-C is Aider's: the launcher ignores the interrupt and leaves when Aider does", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "repofloor-aider-sigint-")));
  const aider = fakeAider(project, `process.on("SIGINT", () => {}); console.log("ready"); await sleep(900); console.log("still here"); process.exit(3);`);
  const { child, done } = start(["run", "--"], { env: { REPOFLOOR_AIDER_BIN: aider, HISTORY: join(project, "h.md"), HOME: project, XDG_CONFIG_HOME: project }, cwd: project });
  // Aider is up, so the launcher has long since installed its handler: it does that before starting Aider.
  await new Promise<void>((ready) => child.stdout.on("data", (d) => String(d).includes("ready") && ready()));
  child.kill("SIGINT");
  const result = await done;
  assert.deepEqual(result, { code: 3, stdout: "ready\nstill here\n", stderr: "" });
});

test("unconfigured, or with a server that never answers, Aider runs just the same", async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "repofloor-aider-plain-")));
  const aider = fakeAider(project, `console.log("hello"); process.exit(0);`);
  const plain = await start(["run", "--", "--help"], { env: { REPOFLOOR_AIDER_BIN: aider, HISTORY: join(project, "h.md"), HOME: project, XDG_CONFIG_HOME: project }, cwd: project }).done;
  assert.deepEqual(plain, { code: 0, stdout: "hello\n", stderr: "" });

  // Accepts the connection and says nothing: the worst a server can do.
  const silent = createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  const port = (silent.address() as { port: number }).port;
  try {
    const began = Date.now();
    const slow = await start(["run", "--"], {
      env: { REPOFLOOR_AIDER_BIN: aider, HISTORY: join(project, "h.md"), HOME: project, XDG_CONFIG_HOME: project, REPOFLOOR_API_URL: `http://127.0.0.1:${port}`, REPOFLOOR_AGENT_TOKEN: TOKEN },
      cwd: project,
    }).done;
    assert.deepEqual(slow, { code: 0, stdout: "hello\n", stderr: "" });
    assert.ok(Date.now() - began < 4500, "the wait after Aider exits is bounded");
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
});

test("a missing aider is said plainly, and install refuses a plain-http URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repofloor-aider-missing-"));
  const env = { HOME: dir, XDG_CONFIG_HOME: dir };
  const missing = await start(["run", "--"], { env: { ...env, REPOFLOOR_AIDER_BIN: join(dir, "no-such-aider") }, cwd: dir }).done;
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /could not start/);

  const plain = await start(["install", "--url", "http://floor.example", "--dir", dir], { env: { ...env, REPOFLOOR_AGENT_TOKEN: TOKEN } }).done;
  assert.equal(plain.code, 1);
});
