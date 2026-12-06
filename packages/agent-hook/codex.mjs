#!/usr/bin/env node
// @ts-check
/**
 * Repofloor hook for Codex CLI: your agent shows up in the repository's office as a
 * robot at your desk (docs/adr/0004-agent-tokens.md).
 *
 * One file, no dependencies, so it can be fetched and run as it is. Two modes:
 *
 *   node codex.mjs                 the hook itself: reads Codex's JSON on stdin,
 *                                  sends one small event, prints nothing
 *   node codex.mjs install …       sets it up for the repository you are in
 *   node codex.mjs uninstall       takes it out again
 *
 * Codex's hooks are deliberately shaped like Claude Code's, and this file is shaped
 * like claude-code.mjs beside it. It is a copy rather than an import because each hook
 * has to work as one fetched file; tests/shared.test.ts fails when the parts that must
 * stay the same drift apart.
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
/** Short enough that the last event of a session fits in the time Codex gives SessionEnd. */
export const SEND_TIMEOUT_MS = 1200;
/** How our entries in a settings file are recognised, so install is repeatable. */
export const HOOK_MARKER = "repofloor";
export const HOOK_EVENTS = /** @type {const} */ (["SessionStart", "PostToolUse", "Stop", "SessionEnd"]);

/** @typedef {{ url: string, token: string, detail?: "target" | "tool" }} ProjectConfig */
/** @typedef {{ codex?: { projects?: Record<string, ProjectConfig> } }} ConfigFile */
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

/** The words that carry a shell script rather than being one: `bash -lc "<script>"`. */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish"]);

/**
 * Codex hands a shell call over as a string or as argv. Either way, the script.
 * @param {unknown} command
 * @returns {string}
 */
export function scriptOf(command) {
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || !command.every((word) => typeof word === "string")) return "";
  const [program, option, script] = /** @type {string[]} */ (command);
  if (program && SHELLS.has(basename(program)) && option && /^-[a-z]*c$/.test(option)) return script ?? "";
  // Plain argv: only the words that can be a program and its subcommands. The rest
  // are arguments, and joined back into one string they could read as a new command.
  const words = [];
  for (const word of command.slice(0, 3)) {
    if (/[\s;|&]/.test(word)) break;
    words.push(word);
  }
  return words.join(" ");
}

/**
 * The first file a patch touches. `apply_patch` gets the whole patch as its input,
 * and the header lines are the only part of it this hook reads.
 * @param {string} patch
 * @returns {string}
 */
export function patchedFile(patch) {
  return /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(patch)?.[1]?.trim() ?? "";
}

/**
 * The short target for one tool call, or undefined when there is nothing safe to say.
 * An unknown tool gets no target at all: its input is not ours to guess at.
 * @param {string} tool @param {Obj} input @param {string} root @param {string} [cwd]
 * @returns {string | undefined}
 */
export function targetFor(tool, input, root, cwd = root) {
  /** @type {string | undefined} */
  let target;
  switch (tool) {
    case "Bash":
      target = commandSummary(scriptOf(input["command"]));
      break;
    case "apply_patch": {
      const file = patchedFile(str(input["command"]));
      target = file && projectPath(file, root, cwd);
      break;
    }
    default:
      target = undefined;
  }
  const clipped = target ? clip(target, MAX_TARGET) : "";
  return clipped || undefined;
}

/** @param {string} value */
const idPart = (value) => value.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);

/**
 * Codex's hook input → the body of `POST /agent/events`, or undefined for an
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
      // Codex's own id for the call, so a retry is deduplicated.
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

  const projects = readConfigFile(configDir(env)).codex?.projects ?? {};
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
 * Our entries added to a Codex hooks.json object, whatever else is in it left
 * alone. Entries from an earlier install are replaced, so installing twice is safe.
 * @param {Obj} settings @param {string | undefined} command undefined removes them
 * @returns {Obj}
 */
export function mergeHooks(settings, command) {
  const hooks = /** @type {Record<string, unknown[]>} */ ({
    ...(typeof settings["hooks"] === "object" && settings["hooks"] !== null ? settings["hooks"] : {}),
  });

  for (const event of HOOK_EVENTS) {
    const kept = (Array.isArray(hooks[event]) ? hooks[event] : []).filter((group) => {
      const list = /** @type {Obj} */ (group ?? {})["hooks"];
      return !(Array.isArray(list) && list.some((h) => str(/** @type {Obj} */ (h ?? {})["command"]).includes(HOOK_MARKER)));
    });
    if (command) {
      kept.push({
        ...(event === "PostToolUse" ? { matcher: "*" } : {}),
        // In the background where it fires often: a tool call never waits for us.
        // Codex allows SessionEnd three seconds at most, and one unless told otherwise.
        hooks: [{ type: "command", command, timeout: event === "SessionEnd" ? 3 : 5, ...(event === "PostToolUse" ? { async: true } : {}) }],
      });
    }
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }

  const { hooks: _dropped, ...rest } = settings;
  return Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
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

async function runHook() {
  const hook = /** @type {Obj} */ (JSON.parse(await readStdin()));
  const dir = str(hook["cwd"]) || process.cwd();
  const config = configFor(dir);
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

/** @param {NodeJS.ProcessEnv} [env] */
export function codexHome(env = process.env) {
  return env["CODEX_HOME"] || join(homedir(), ".codex");
}

/**
 * Unlike Claude Code there is no per-project file that is yours alone: a project's
 * `.codex/hooks.json` is shared with everyone who clones it. So the hook goes into
 * your own `~/.codex/hooks.json`, runs in every project, and stays silent in all but
 * the ones configured here.
 * @param {string[]} args @param {boolean} install
 */
async function setup(args, install) {
  const root = projectRoot(resolve(flag(args, "dir") ?? process.cwd()));
  const dir = configDir();
  const hooksPath = join(codexHome(), "hooks.json");
  const config = readConfigFile(dir);
  const projects = { ...(config.codex?.projects ?? {}) };

  if (install) {
    const url = flag(args, "url") ?? process.env["REPOFLOOR_API_URL"] ?? "";
    // From the environment or stdin, never an argument: arguments end up in shell
    // history and in the process list.
    const token = (process.env["REPOFLOOR_AGENT_TOKEN"] ?? (process.stdin.isTTY ? "" : await readStdin())).trim();
    const detail = flag(args, "detail");
    if (!isSafeUrl(url)) throw new Error("--url must be https (or http://localhost): the token travels with every event");
    if (!token.startsWith("rfa_")) throw new Error("no agent token: set REPOFLOOR_AGENT_TOKEN or pipe it on stdin");
    if (detail !== undefined && detail !== "tool" && detail !== "target") throw new Error("--detail must be tool or target");

    const script = join(dir, "codex.mjs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const self = fileURLToPath(import.meta.url);
    if (resolve(self) !== resolve(script)) copyFileSync(self, script);
    projects[root] = { url, token, ...(detail === "tool" ? { detail } : {}) };
    writeJson(hooksPath, mergeHooks(readSettings(hooksPath), `node ${JSON.stringify(script)} # ${HOOK_MARKER}`));
    writeJson(join(dir, "agent.json"), { ...config, codex: { ...config.codex, projects } }, 0o600);
    console.log(`repofloor: Codex in ${root} now reports to ${url}`);
    console.log(`  hooks   ${hooksPath}`);
    console.log(`  token   ${join(dir, "agent.json")} (readable by you only)`);
    console.log("  Codex runs a new hook only after you have trusted it: open Codex, run /hooks, and approve these.");
    return;
  }

  delete projects[root];
  // The hook is shared by every configured project, so it goes with the last of them.
  if (Object.keys(projects).length === 0 && existsSync(hooksPath)) writeJson(hooksPath, mergeHooks(readSettings(hooksPath), undefined));
  if (existsSync(join(dir, "agent.json"))) writeJson(join(dir, "agent.json"), { ...config, codex: { ...config.codex, projects } }, 0o600);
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
    // The hook: silent, and never a reason for the agent to stop.
    runHook()
      .catch((err) => {
        if (process.env["REPOFLOOR_DEBUG"]) console.error(`repofloor: ${err instanceof Error ? err.message : err}`);
      })
      .finally(() => process.exit(0));
  }
}
