/**
 * The words on the agents page, kept apart from the DOM so they can be tested.
 *
 * The page mints a token and then has one job: get it from this tab into a hook on the
 * reader's machine without anybody typing it. `installCommands` is that hand-off.
 */

import { ApiError } from "./api.js";

/** The providers the api accepts. Mirrors `AGENT_PROVIDERS` in `apps/api/src/agent-tokens.ts`. */
export const PROVIDERS = [
  { id: "claude-code", label: "Claude Code", hook: true },
  { id: "codex", label: "Codex CLI", hook: true },
  { id: "gemini-cli", label: "Gemini CLI", hook: true },
  { id: "copilot", label: "Copilot", hook: false },
  { id: "cursor", label: "Cursor", hook: true },
  { id: "aider", label: "Aider", hook: true },
  { id: "other", label: "Other", hook: false },
] as const;

/** The api's own rule for an agent name, so a bad one is caught before the request. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

const HOOK_BASE = "https://raw.githubusercontent.com/repofloor/repofloor/main/packages/agent-hook";

/**
 * One entry per file in `packages/agent-hook`: the script, what running it changes on
 * the reader's machine, and anything still left for them to do afterwards.
 */
export const HOOKS: Record<string, { file: string; body: string; after?: string }> = {
  "claude-code": {
    file: "claude-code.mjs",
    body: "Run this in the repository. It installs a hook for that repository only and keeps the token in your home directory, not in the project.",
  },
  codex: {
    file: "codex.mjs",
    body: "Run this in the repository. It adds a hook to your own ~/.codex/hooks.json, which reports from the repositories you connect and stays silent everywhere else. The token is kept in your home directory, not in the project.",
    after: "Then open Codex, run /hooks and approve the new entries. Codex does not run a hook until you have told it to trust it.",
  },
  "gemini-cli": {
    file: "gemini.mjs",
    body: "Run this in the repository. It adds a hook to your own ~/.gemini/settings.json, which reports from the repositories you connect and stays silent everywhere else. The token is kept in your home directory, not in the project.",
    after: "Gemini CLI runs hooks only in folders it trusts, and waits for each one: if this server cannot be reached, a tool call takes about a second longer.",
  },
  cursor: {
    file: "cursor.mjs",
    body: "Run this in the repository. It adds a hook to your own ~/.cursor/hooks.json, which reports from the repositories you connect and stays silent everywhere else. The token is kept in your home directory, not in the project.",
    after: "This covers the agent in the Cursor app on your machine. Cloud agents do not load hooks from your home directory, so they are not shown.",
  },
  aider: {
    file: "aider.mjs",
    body: "Run this in the repository. Aider has no hooks, so this installs a launcher instead and changes nothing in Aider's own configuration. The token is kept in your home directory, not in the project.",
    after: "Then start Aider through the launcher, with the arguments you always use: node ~/.config/repofloor/aider.mjs run -- <aider arguments>. Started any other way, Aider is not shown.",
  },
};

/**
 * What to paste in the repository to connect an agent. The token goes in through
 * the environment, never as an argument: arguments end up in shell history's neighbour,
 * the process list. Single quotes, and a token is base64url, so nothing needs escaping.
 */
export function installCommands(origin: string, token: string, provider: string = "claude-code"): string {
  const file = HOOKS[provider]?.file;
  if (!file) return "";
  return [
    `export REPOFLOOR_AGENT_TOKEN='${token}'`,
    `curl -fsSL ${HOOK_BASE}/${file} -o /tmp/repofloor-hook.mjs && node /tmp/repofloor-hook.mjs install --url ${origin}`,
  ].join("\n");
}

/** The hook refuses to send a token over plain http unless it is to this machine. */
export function hookAccepts(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Why a token could not be minted, in words a reader can act on.
 *
 * `404` is the careful one. The api answers alike for an office it has never heard of
 * and for one this account cannot write to, so this must not claim either (rule 6).
 */
export function mintFailureText(error: unknown): string {
  const status = error instanceof ApiError ? error.status : undefined;
  const kind = error instanceof ApiError ? error.kind : undefined;
  if (status === 404) {
    return "Repofloor could not confirm that your GitHub account has write access to this repository. Reading it is not enough: an agent is something you put in the office, so it needs the permission a push needs.";
  }
  if (status === 409) return "You already hold the most tokens one account may have. Revoke one you no longer use, then try again.";
  if (status === 400) return "The server did not accept that name. Use lower-case letters, digits and hyphens, at most 32.";
  if (kind === "unauthenticated") return "Your session has ended. Sign in again, then mint the token.";
  if (kind === "offline") return "The request never left this browser. You are probably offline.";
  return "Repofloor could not reach GitHub to check your access, so it refused rather than guess. Try again in a moment.";
}

/** `2027-03-06` — a date is enough for something that lasts ninety days. */
export function dateText(iso: string): string {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "";
}
