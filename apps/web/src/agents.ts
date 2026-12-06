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
  { id: "codex", label: "Codex CLI", hook: false },
  { id: "gemini-cli", label: "Gemini CLI", hook: false },
  { id: "copilot", label: "Copilot", hook: false },
  { id: "cursor", label: "Cursor", hook: false },
  { id: "aider", label: "Aider", hook: false },
  { id: "other", label: "Other", hook: false },
] as const;

/** The api's own rule for an agent name, so a bad one is caught before the request. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

const HOOK_URL = "https://raw.githubusercontent.com/repofloor/repofloor/main/packages/agent-hook/claude-code.mjs";

/**
 * What to paste in the repository to connect Claude Code. The token goes in through
 * the environment, never as an argument: arguments end up in shell history's neighbour,
 * the process list. Single quotes, and a token is base64url, so nothing needs escaping.
 */
export function installCommands(origin: string, token: string): string {
  return [
    `export REPOFLOOR_AGENT_TOKEN='${token}'`,
    `curl -fsSL ${HOOK_URL} -o /tmp/repofloor-hook.mjs && node /tmp/repofloor-hook.mjs install --url ${origin}`,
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
