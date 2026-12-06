#!/usr/bin/env node
// @ts-check
/**
 * Repofloor hook for Cursor: your agent shows up in the repository's office as a
 * robot at your desk (docs/adr/0004-agent-tokens.md).
 *
 * One file, no dependencies, so it can be fetched and run as it is. Two modes:
 *
 *   node cursor.mjs                 the hook itself: reads Cursor's JSON on stdin,
 *                                   sends one small event, prints `{}`
 *   node cursor.mjs install …       sets it up for the repository you are in
 *   node cursor.mjs uninstall       takes it out again
 *
 * Shaped like the other hooks beside it, and a copy rather than an import because each
 * hook has to work as one fetched file; tests/shared.test.ts fails when the parts that
 * must stay the same drift apart. Cursor names its events and its session differently
 * (`postToolUse`, `conversation_id`), so `fromCursor` renames them and the rest is the
 * common code.
 *
 * What leaves the machine, and nothing else: the tool's name and a short target —
 * a path relative to the project, a command's name, a host. Never file contents, never
 * a command's arguments, never a prompt. `targetFor` below is the whole of that rule.
 *
 * A hook must never get in the agent's way: every failure here is swallowed, the
 * request is cut off after 1.2 seconds, and the exit code is always 0.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The protocol's bound on a target. The server cuts again; this is the promise. */
export const MAX_TARGET = 120;
export const MAX_TOOL = 64;
/** If a tool call waits for this hook, this is the most a dead server can cost one. */
export const SEND_TIMEOUT_MS = 1200;
/** How our entries in a settings file are recognised, so install is repeatable. */
export const HOOK_MARKER = "repofloor";
/** Cursor's names. `postToolUse` is the one that fires for every tool. */
export const HOOK_EVENTS = /** @type {const} */ (["sessionStart", "postToolUse", "stop", "sessionEnd"]);
/** What the common code calls them. */
const COMMON_EVENT = /** @type {Record<string, string>} */ ({
  sessionStart: "SessionStart",
  postToolUse: "PostToolUse",
  stop: "Stop",
  sessionEnd: "SessionEnd",
});

/** @typedef {{ url: string, token: string, detail?: "target" | "tool" }} ProjectConfig */
/** @typedef {{ cursor?: { projects?: Record<string, ProjectConfig> } }} ConfigFile */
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
 * An unknown tool gets no target at all: its input is not ours to guess at.
 *
 * Cursor documents the input of `Shell` and of no other tool. For the file tools this
 * reads the key if it is one of the names a path goes by and otherwise says nothing;
 * a key that is not a path is never read.
 * @param {string} tool @param {Obj} input @param {string} root @param {string} [cwd]
 * @returns {string | undefined}
 */
export function targetFor(tool, input, root, cwd = root) {
  /** @type {string | undefined} */
  let target;
  switch (tool) {
    case "Read":
    case "Write":
    case "Delete": {
      const file = str(input["file_path"]) || str(input["path"]) || str(input["target_file"]);
      target = file && projectPath(file, root, cwd);
      break;
    }
    case "Grep":
      // Where it searched, not what for: a pattern is free text.
      target = str(input["path"]) && projectPath(str(input["path"]), root, cwd);
      break;
    case "Shell":
      target = commandSummary(str(input["command"]));
      break;
    case "Task":
      target = str(input["subagent_type"]);
      break;
    default:
      target = undefined;
  }
  const clipped = target ? clip(target, MAX_TARGET) : "";
  return clipped || undefined;
}

/**
 * Cursor's hook input, renamed to what `eventFor` reads: its event names, and
 * `conversation_id` for the session (only the session events carry a `session_id`,
 * and it is the same value).
 * @param {Obj} hook
 * @returns {Obj}
 */
export function fromCursor(hook) {
  const name = str(hook["hook_event_name"]);
  const roots = Array.isArray(hook["workspace_roots"]) ? hook["workspace_roots"] : [];
  return {
    ...hook,
    hook_event_name: COMMON_EVENT[name] ?? "",
    session_id: str(hook["session_id"]) || str(hook["conversation_id"]),
    cwd: str(hook["cwd"]) || str(roots[0]),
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

  const projects = readConfigFile(configDir(env)).cursor?.projects ?? {};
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

/**
 * Our entries added to a Cursor hooks.json object, whatever else is in it left alone.
 * Entries from an earlier install are replaced, so installing twice is safe. Cursor's
 * file is flat: an event holds the hooks themselves, with no groups around them.
 * @param {Obj} settings @param {string | undefined} command undefined removes them
 * @returns {Obj}
 */
export function mergeHooks(settings, command) {
  const hooks = /** @type {Record<string, unknown[]>} */ ({
    ...(typeof settings["hooks"] === "object" && settings["hooks"] !== null ? settings["hooks"] : {}),
  });

  for (const event of HOOK_EVENTS) {
    const kept = (Array.isArray(hooks[event]) ? hooks[event] : []).filter(
      (hook) => !str(/** @type {Obj} */ (hook ?? {})["command"]).includes(HOOK_MARKER),
    );
    // Seconds. Nothing says whether Cursor waits for a hook; see SEND_TIMEOUT_MS.
    if (command) kept.push({ command, timeout: 5 });
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }

  return { version: 1, ...settings, hooks };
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
 * Cursor is a desktop app, and what a hook inherits from it is not the environment of
 * the shell `install` ran in. The installed copy sits beside its own agent.json, so
 * it finds its configuration from where it is rather than from a variable.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
function hookEnv(env = process.env) {
  const here = dirname(fileURLToPath(import.meta.url));
  if (basename(here) !== "repofloor" || !existsSync(join(here, "agent.json"))) return env;
  return { ...env, XDG_CONFIG_HOME: dirname(here) };
}

async function runHook() {
  const hook = fromCursor(/** @type {Obj} */ (JSON.parse(await readStdin())));
  const dir = process.env["CURSOR_PROJECT_DIR"] || str(hook["cwd"]) || process.cwd();
  const config = configFor(dir, hookEnv());
  if (!config) return;
  const body = eventFor(hook, { root: config.root, detail: config.detail });
  if (body) await send(config, body);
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

/** @param {string} path @returns {Obj} */
function readSettings(path) {
  if (!existsSync(path)) return {};
  // A settings file we cannot parse is left exactly as it is.
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not a JSON object");
  return parsed;
}

/** @param {string} path @param {unknown} value @param {number} [mode] */
function writeJson(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, mode === undefined ? {} : { mode });
  if (mode !== undefined) chmodSync(path, mode);
}

/**
 * A project's `.cursor/hooks.json` is shared with everyone who clones it. So the hook
 * goes into your own `~/.cursor/hooks.json`, runs in every project, and stays silent
 * in all but the ones configured here. Cursor documents no way to move that folder.
 * @param {string[]} args @param {boolean} install
 */
async function setup(args, install) {
  const root = projectRoot(resolve(flag(args, "dir") ?? process.cwd()));
  const dir = configDir();
  const hooksPath = join(homedir(), ".cursor", "hooks.json");
  const config = readConfigFile(dir);
  const projects = { ...(config.cursor?.projects ?? {}) };

  if (install) {
    const url = flag(args, "url") ?? process.env["REPOFLOOR_API_URL"] ?? "";
    // From the environment or stdin, never an argument: arguments end up in shell
    // history and in the process list.
    const token = (process.env["REPOFLOOR_AGENT_TOKEN"] ?? (process.stdin.isTTY ? "" : await readStdin())).trim();
    const detail = flag(args, "detail");
    if (!isSafeUrl(url)) throw new Error("--url must be https (or http://localhost): the token travels with every event");
    if (!token.startsWith("rfa_")) throw new Error("no agent token: set REPOFLOOR_AGENT_TOKEN or pipe it on stdin");
    if (detail !== undefined && detail !== "tool" && detail !== "target") throw new Error("--detail must be tool or target");

    // Read before anything is written: a file we cannot parse must stay as it is.
    let settings;
    try {
      settings = readSettings(hooksPath);
    } catch {
      throw new Error(`${hooksPath} is not plain JSON, so it was left alone. Add the hooks by hand: see the README`);
    }

    const script = join(dir, "cursor.mjs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const self = fileURLToPath(import.meta.url);
    if (resolve(self) !== resolve(script)) copyFileSync(self, script);
    projects[root] = { url, token, ...(detail === "tool" ? { detail } : {}) };
    writeJson(hooksPath, mergeHooks(settings, `node ${JSON.stringify(script)} # ${HOOK_MARKER}`));
    writeJson(join(dir, "agent.json"), { ...config, cursor: { ...config.cursor, projects } }, 0o600);
    console.log(`repofloor: Cursor in ${root} now reports to ${url}`);
    console.log(`  hooks   ${hooksPath}`);
    console.log(`  token   ${join(dir, "agent.json")} (readable by you only)`);
    console.log("  Cloud agents do not load hooks from your home directory, so they are not reported.");
    return;
  }

  delete projects[root];
  // The hook is shared by every configured project, so it goes with the last of them.
  if (Object.keys(projects).length === 0 && existsSync(hooksPath)) writeJson(hooksPath, mergeHooks(readSettings(hooksPath), undefined));
  if (existsSync(join(dir, "agent.json"))) writeJson(join(dir, "agent.json"), { ...config, cursor: { ...config.cursor, projects } }, 0o600);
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
  } else {
    // The hook: never a reason for the agent to stop. Cursor reads stdout as JSON, and
    // its own example of a hook with nothing to say prints `{}`.
    runHook()
      .catch((err) => {
        if (process.env["REPOFLOOR_DEBUG"]) console.error(`repofloor: ${err instanceof Error ? err.message : err}`);
      })
      .finally(() => process.stdout.write("{}\n", () => process.exit(0)));
  }
}
