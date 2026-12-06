#!/usr/bin/env node
// @ts-check
/**
 * Repofloor for Aider: your agent shows up in the repository's office as a robot at
 * your desk (docs/adr/0004-agent-tokens.md, docs/adr/0005-aider-launcher.md).
 *
 * Aider has no hooks. Nothing in it runs a command after a tool call without also
 * changing what Aider does, so this file is not a hook but a launcher:
 *
 *   node aider.mjs run -- <aider's arguments>   starts Aider and reports while it runs
 *   node aider.mjs install …                    sets it up for the repository you are in
 *   node aider.mjs uninstall                    takes it out again
 *
 * While Aider runs, the launcher follows the chat history file Aider already writes
 * (`.aider.chat.history.md`) and reads three kinds of line from it: a file was edited,
 * a command was run, a commit was made. `callFor` below is the whole of what is read.
 *
 * That file also holds your prompts, the model's replies and the code. None of it is
 * sent, and none of it is kept: what leaves the machine is the tool's name and a short
 * target — a path relative to the project, a command's name. Never a prompt, never a
 * reply, never a command's arguments, never a commit message.
 *
 * Shaped like the hooks beside it, and a copy rather than an import because each has
 * to work as one fetched file; tests/shared.test.ts fails when the parts that must
 * stay the same drift apart.
 *
 * The launcher must never get in Aider's way: Aider gets the terminal untouched, every
 * failure here is swallowed, and the exit code is Aider's own.
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The protocol's bound on a target. The server cuts again; this is the promise. */
export const MAX_TARGET = 120;
export const MAX_TOOL = 64;
/** The most one event may take. Events are sent one after another, never over Aider. */
export const SEND_TIMEOUT_MS = 1200;
/** How often the chat history file is looked at while Aider runs. */
export const POLL_MS = 300;
/** After Aider exits: how long the last events may take before the launcher gives up on them. */
export const DRAIN_MS = 3000;

/** @typedef {{ url: string, token: string, detail?: "target" | "tool" }} ProjectConfig */
/** @typedef {{ aider?: { projects?: Record<string, ProjectConfig> } }} ConfigFile */
/** @typedef {Record<string, unknown>} Obj */

/**
 * Programs whose first word after the name says what they are doing (`git commit`,
 * `pnpm test`). For anything else only the program's name is sent: a bare word after
 * `echo` or `curl` can be anything, a secret included.
 */
const MULTIPLEXERS = new Set([
  "git", "gh", "npm", "pnpm", "yarn", "bun", "npx", "deno", "turbo", "nx", "make", "just",
  "cargo", "go", "docker", "kubectl", "terraform", "pip", "uv", "poetry", "dotnet", "gradle", "mvn",
]);
/** Segments that only set the scene for the command that follows. */
const PREAMBLE = new Set(["cd", "export", "source", "set", "pushd", "popd"]);
const BARE_WORD = /^[a-z][a-z0-9:_-]*$/i;

/** @param {unknown} value @returns {string} */
const str = (value) => (typeof value === "string" ? value : "");

/** @param {string} value @param {number} max */
function clip(value, max) {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * `FOO=1 sudo /usr/bin/git commit -m "…"` → `git commit`. The program, and for a
 * known multiplexer up to two plain subcommand words. Arguments never.
 * @param {string} command
 * @returns {string | undefined}
 */
export function commandSummary(command) {
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words[0] && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || words[0] === "sudo")) words.shift();
    const first = words[0];
    if (!first) continue;
    const program = basename(first);
    if (!BARE_WORD.test(program) || PREAMBLE.has(program)) continue;

    const parts = [program];
    if (MULTIPLEXERS.has(program)) {
      for (const word of words.slice(1, 3)) {
        if (!BARE_WORD.test(word)) break;
        parts.push(word);
      }
    }
    return parts.join(" ");
  }
  return undefined;
}

/**
 * A path as the office may see it: relative to the project, or only the file's name
 * when it lies outside — a home directory's layout is nobody's business.
 * @param {string} path @param {string} root @param {string} cwd
 */
function projectPath(path, root, cwd) {
  const absolute = resolve(cwd, path);
  const inside = relative(root, absolute);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return basename(absolute);
  return inside.split(sep).join("/");
}

/**
 * The short target for one tool call, or undefined when there is nothing safe to say.
 * @param {string} tool @param {Obj} input @param {string} root @param {string} [cwd]
 * @returns {string | undefined}
 */
export function targetFor(tool, input, root, cwd = root) {
  /** @type {string | undefined} */
  let target;
  switch (tool) {
    case "Edit":
      target = str(input["file_path"]) && projectPath(str(input["file_path"]), root, cwd);
      break;
    case "Bash":
      target = commandSummary(str(input["command"]));
      break;
    default:
      target = undefined;
  }
  const clipped = target ? clip(target, MAX_TARGET) : "";
  return clipped || undefined;
}

/**
 * One line of Aider's chat history → the tool call it records, or undefined. Aider
 * writes what it does itself as a blockquote (`io.tool_output`); these are the three
 * such lines this launcher reads. Every other line — the prompt (`#### …`), the reply,
 * the diff — returns undefined here and goes no further.
 *
 * The model's reply goes into the same file and could contain a line that looks like
 * one of these. Two things stand in the way. Aider ends its own lines with two spaces
 * (a markdown line break) and writes a reply as it came, so a line without them is not
 * Aider's. And since a reply could end a line that way too, an edit only counts for a
 * file that exists in the project, and a command is cut to its program whoever wrote it.
 *
 * @param {string} line @param {string} root
 * @param {(path: string, root: string) => boolean} [isFile]
 * @returns {{ tool: string, input: Obj } | undefined}
 */
export function callFor(line, root, isFile = isFileInside) {
  // `> <text>` and then exactly Aider's two spaces, with a \r before the newline on Windows.
  const own = /^(> .*\S) {2}\r?$/.exec(line)?.[1];
  if (!own) return undefined;
  const text = own;

  const edited = /^> Applied edit to (.+)$/.exec(text)?.[1];
  if (edited) return isFile(resolve(root, edited), root) ? { tool: "Edit", input: { file_path: resolve(root, edited) } } : undefined;

  const ran = /^> Running (.+)$/.exec(text)?.[1];
  if (ran) return { tool: "Bash", input: { command: ran } };

  // The hash, then the message. The message is not read.
  if (/^> Commit [0-9a-f]{7,40} /.test(text)) return { tool: "Commit", input: {} };
  return undefined;
}

/** @param {string} path @param {string} root */
function isFileInside(path, root) {
  const inside = relative(root, path);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A recorded call, in the shape `eventFor` reads. Where the line starts in the file is
 * its id: stable if the same line is read twice, different for every line.
 * @param {{ tool: string, input: Obj }} call @param {string} session @param {number} offset @param {string} root
 * @returns {Obj}
 */
export function hookFor(call, session, offset, root) {
  return { hook_event_name: "PostToolUse", session_id: session, tool_name: call.tool, tool_input: call.input, tool_use_id: `l${offset}`, cwd: root };
}

/**
 * Where Aider writes its chat history: the option if it was given, then the
 * environment, then Aider's own default. A path set only in `.aider.conf.yml` is not
 * seen — reading YAML would take a dependency — and is the one case to pass by hand.
 * @param {string[]} args Aider's arguments @param {string} root @param {NodeJS.ProcessEnv} [env]
 */
export function historyFile(args, root, env = process.env) {
  let given;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--chat-history-file") given = args[i + 1];
    else if (arg.startsWith("--chat-history-file=")) given = arg.slice("--chat-history-file=".length);
  }
  const path = given || env["AIDER_CHAT_HISTORY_FILE"] || join(root, ".aider.chat.history.md");
  return resolve(path);
}

/**
 * Reads what has been appended to a file since the last call, as whole lines with the
 * offset each starts at. Starts at the file's end: what an earlier session wrote is
 * not this one's. A file that got shorter was replaced, and is read from its start.
 * @param {string} path
 */
export function follow(path) {
  /** @param {string} file */
  const sizeOf = (file) => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  };
  let offset = sizeOf(path);
  let pending = Buffer.alloc(0);

  return {
    /** @returns {Array<{ line: string, offset: number }>} */
    read() {
      const size = sizeOf(path);
      if (size < offset) {
        offset = 0;
        pending = Buffer.alloc(0);
      }
      if (size === offset) return [];

      const chunk = Buffer.alloc(size - offset);
      let fd;
      try {
        fd = openSync(path, "r");
        const got = readSync(fd, chunk, 0, chunk.length, offset);
        pending = Buffer.concat([pending, chunk.subarray(0, got)]);
        offset += got;
      } catch {
        return [];
      } finally {
        if (fd !== undefined) closeSync(fd);
      }

      const lines = [];
      let start = offset - pending.length;
      for (;;) {
        const end = pending.indexOf(10);
        if (end < 0) break;
        lines.push({ line: pending.subarray(0, end).toString("utf8"), offset: start });
        start += end + 1;
        pending = pending.subarray(end + 1);
      }
      return lines;
    },
  };
}

/** @param {string} value */
const idPart = (value) => value.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);

/**
 * A hook input, in the common shape → the body of `POST /agent/events`, or undefined for an
 * event this hook has nothing to say about.
 * @param {Obj} hook
 * @param {{ root: string, detail?: "target" | "tool" | undefined, unique?: () => string }} options
 * @returns {Obj | undefined}
 */
export function eventFor(hook, options) {
  const session = idPart(str(hook["session_id"]));
  if (!session) return undefined;
  const unique = options.unique ?? (() => `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`);

  switch (hook["hook_event_name"]) {
    case "SessionStart":
      return { type: "session", session, seq: `start-${unique()}`, phase: "start" };
    case "Stop":
    case "SessionEnd":
      // Stop is "the agent has finished answering": the robot goes idle until the
      // next tool call sets it working again.
      return { type: "session", session, seq: `end-${unique()}`, phase: "end" };
    case "PostToolUse": {
      const tool = clip(str(hook["tool_name"]), MAX_TOOL);
      if (!tool) return undefined;
      const input = /** @type {Obj} */ (
        typeof hook["tool_input"] === "object" && hook["tool_input"] !== null ? hook["tool_input"] : {}
      );
      const target =
        options.detail === "tool" ? undefined : targetFor(tool, input, options.root, str(hook["cwd"]) || options.root);
      // The agent's own id for the call when it gives one, so a retry is deduplicated.
      const seq = idPart(str(hook["tool_use_id"])) || unique();
      return { type: "tool_call", session, seq, tool, ...(target ? { target } : {}) };
    }
    default:
      return undefined;
  }
}

/** @param {NodeJS.ProcessEnv} [env] */
export function configDir(env = process.env) {
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "repofloor");
}

/** @param {string} dir @returns {ConfigFile} */
function readConfigFile(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "agent.json"), "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * A token only ever travels over TLS, or to this machine.
 * @param {string} url
 */
export function isSafeUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Where to send, and with what: the environment first, then the entry for the project
 * this directory is in — the longest configured path that contains it.
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {(ProjectConfig & { root: string }) | undefined}
 */
export function configFor(dir, env = process.env) {
  const detail = env["REPOFLOOR_DETAIL"] === "tool" ? "tool" : undefined;

  if (env["REPOFLOOR_AGENT_TOKEN"] && env["REPOFLOOR_API_URL"]) {
    const found = { url: env["REPOFLOOR_API_URL"], token: env["REPOFLOOR_AGENT_TOKEN"], root: dir };
    return isSafeUrl(found.url) ? { ...found, ...(detail ? { detail } : {}) } : undefined;
  }

  const projects = readConfigFile(configDir(env)).aider?.projects ?? {};
  const here = resolve(dir);
  let best;
  for (const root of Object.keys(projects)) {
    const inside = relative(root, here);
    if (inside.startsWith("..") || isAbsolute(inside)) continue;
    if (!best || root.length > best.length) best = root;
  }
  const project = best ? projects[best] : undefined;
  if (!best || !project || !project.token || !isSafeUrl(project.url)) return undefined;
  return { ...project, ...(detail ? { detail } : {}), root: best };
}

/** @param {(ProjectConfig & { root: string })} config @param {Obj} body */
async function send(config, body) {
  await fetch(`${config.url.replace(/\/+$/, "")}/agent/events`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/**
 * Starts Aider and reports while it runs. Aider is the foreground program in every
 * sense: it owns the terminal, and Ctrl-C is its to interpret (it means "stop this
 * reply", not "quit"), so the launcher ignores the interrupt it also receives and
 * leaves only when Aider does.
 * @param {string[]} args Aider's arguments, passed on untouched
 * @returns {Promise<number>} Aider's exit code
 */
async function runAider(args) {
  // Reporting is optional from its first line: a failure leaves Aider running, unreported.
  // Set up before Aider starts, so that the end of the history file is found before
  // Aider writes to it.
  /** @type {(() => Promise<void>) | undefined} */
  let finish;
  try {
    finish = report(args);
  } catch (err) {
    if (process.env["REPOFLOOR_DEBUG"]) console.error(`repofloor: ${err instanceof Error ? err.message : err}`);
  }

  process.on("SIGINT", () => {});
  const program = process.env["REPOFLOOR_AIDER_BIN"] || "aider";
  const child = spawn(program, args, { stdio: "inherit" });
  for (const signal of /** @type {const} */ (["SIGTERM", "SIGHUP"])) process.on(signal, () => child.kill(signal));

  const exited = /** @type {Promise<number>} */ (
    new Promise((done) => {
      child.on("error", (err) => {
        console.error(`repofloor: could not start ${program}: ${err.message}`);
        done(127);
      });
      child.on("exit", (code, signal) => done(code ?? (signal ? 128 : 1)));
    })
  );

  const code = await exited;
  if (finish) await finish().catch(() => {});
  return code;
}

/**
 * Follows the chat history and sends what `callFor` finds, one event after another.
 * Returns the function that reads the last lines, says the session has ended, and
 * waits — for a bounded time — until that has been sent.
 * @param {string[]} args
 * @returns {(() => Promise<void>) | undefined}
 */
function report(args) {
  // Aider's own idea of the project: its paths and its history file are relative to this.
  const root = projectRoot(process.cwd());
  const config = configFor(root);
  if (!config) return undefined;

  const session = randomBytes(12).toString("hex");
  const tail = follow(historyFile(args, root));
  let queue = Promise.resolve();
  /** @param {Obj} hook */
  const enqueue = (hook) => {
    const body = eventFor(hook, { root, detail: config.detail });
    if (body) queue = queue.then(() => send(config, body)).catch(() => {});
  };
  const drain = () => {
    for (const { line, offset } of tail.read()) {
      const call = callFor(line, root);
      if (call) enqueue(hookFor(call, session, offset, root));
    }
  };

  enqueue({ hook_event_name: "SessionStart", session_id: session });
  const timer = setInterval(drain, POLL_MS);

  return async () => {
    clearInterval(timer);
    drain();
    enqueue({ hook_event_name: "SessionEnd", session_id: session });
    await Promise.race([queue, new Promise((done) => setTimeout(done, DRAIN_MS))]);
  };
}

/** @param {string[]} args @param {string} name */
function flag(args, name) {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
}

/** @param {string} dir */
function projectRoot(dir) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || dir;
  } catch {
    return dir;
  }
}

/** @param {string} path @param {unknown} value @param {number} [mode] */
function writeJson(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, mode === undefined ? {} : { mode });
  if (mode !== undefined) chmodSync(path, mode);
}

/**
 * Nothing of Aider's is touched: no `.aider.conf.yml`, no lint or test command, no git
 * hook. Setting up is storing the token and keeping a copy of this script to launch
 * Aider with.
 * @param {string[]} args @param {boolean} install
 */
async function setup(args, install) {
  const root = projectRoot(resolve(flag(args, "dir") ?? process.cwd()));
  const dir = configDir();
  const config = readConfigFile(dir);
  const projects = { ...(config.aider?.projects ?? {}) };

  if (install) {
    const url = flag(args, "url") ?? process.env["REPOFLOOR_API_URL"] ?? "";
    // From the environment or stdin, never an argument: arguments end up in shell
    // history and in the process list.
    const token = (process.env["REPOFLOOR_AGENT_TOKEN"] ?? (process.stdin.isTTY ? "" : await readStdin())).trim();
    const detail = flag(args, "detail");
    if (!isSafeUrl(url)) throw new Error("--url must be https (or http://localhost): the token travels with every event");
    if (!token.startsWith("rfa_")) throw new Error("no agent token: set REPOFLOOR_AGENT_TOKEN or pipe it on stdin");
    if (detail !== undefined && detail !== "tool" && detail !== "target") throw new Error("--detail must be tool or target");

    const script = join(dir, "aider.mjs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const self = fileURLToPath(import.meta.url);
    if (resolve(self) !== resolve(script)) copyFileSync(self, script);
    projects[root] = { url, token, ...(detail === "tool" ? { detail } : {}) };
    writeJson(join(dir, "agent.json"), { ...config, aider: { ...config.aider, projects } }, 0o600);
    console.log(`repofloor: Aider in ${root} reports to ${url} when you start it like this:`);
    console.log("");
    console.log(`  node ${JSON.stringify(script)} run -- <your usual aider arguments>`);
    console.log("");
    console.log("  Aider has no hooks, so nothing is reported when you start it any other way.");
    console.log(`  token   ${join(dir, "agent.json")} (readable by you only)`);
    return;
  }

  delete projects[root];
  if (existsSync(join(dir, "agent.json"))) writeJson(join(dir, "agent.json"), { ...config, aider: { ...config.aider, projects } }, 0o600);
  console.log(`repofloor: removed from ${root}. Revoke the token too: DELETE /agent/tokens/:id`);
}

/**
 * Run directly, rather than imported by a test? Compared as real paths: Node resolves
 * symlinks for the module it starts, so under a symlinked home or temp directory
 * (macOS's /var is one) the two spellings differ, and a hook that decided it was not
 * the entry point would do nothing at all, silently.
 */
function isEntryPoint() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

const invoked = isEntryPoint();
if (invoked) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "install" || command === "uninstall") {
    setup(args, command === "install").catch((err) => {
      console.error(`repofloor: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    });
  } else if (command === "run") {
    runAider(args[0] === "--" ? args.slice(1) : args).then(
      (code) => process.exit(code),
      () => process.exit(1),
    );
  } else {
    console.error("usage: node aider.mjs run -- <aider arguments> | install --url <url> | uninstall");
    process.exit(2);
  }
}
