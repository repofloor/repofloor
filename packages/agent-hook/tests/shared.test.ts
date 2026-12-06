/**
 * Each hook is one file that can be fetched and run on its own, so the hooks cannot
 * share a module. What they must still agree on is copied, and this is what notices
 * when one copy is changed and the others are not: the privacy rule for commands, the
 * rule for where a token may travel, the event they build, and the bounds the API
 * holds them to.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as claude from "../claude-code.mjs";
import * as codex from "../codex.mjs";
import * as gemini from "../gemini.mjs";
import * as cursor from "../cursor.mjs";
import * as aider from "../aider.mjs";

/** A function's source without its comments, which are allowed to differ. */
const source = (fn: unknown): string =>
  String(fn)
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

const COPIED = ["commandSummary", "isSafeUrl", "configDir", "eventFor"] as const;
const BOUNDS = ["MAX_TARGET", "MAX_TOOL", "SEND_TIMEOUT_MS", "HOOK_MARKER"] as const;
/** The launcher writes into nobody's settings file, so it has no marker to be found by. */
const AIDER_BOUNDS = ["MAX_TARGET", "MAX_TOOL", "SEND_TIMEOUT_MS"] as const;

for (const [name, hook] of [["codex", codex], ["gemini", gemini], ["cursor", cursor]] as const) {
  test(`the parts ${name}.mjs copies from claude-code.mjs have not drifted`, () => {
    for (const fn of COPIED) assert.equal(source(hook[fn]), source(claude[fn]), fn);
    for (const bound of BOUNDS) assert.deepEqual(hook[bound], claude[bound], bound);
  });
}

test("the parts aider.mjs copies from claude-code.mjs have not drifted", () => {
  for (const fn of COPIED) assert.equal(source(aider[fn]), source(claude[fn]), fn);
  for (const bound of AIDER_BOUNDS) assert.deepEqual(aider[bound], claude[bound], bound);
});

test("Codex's hook entries differ from Claude Code's in one timeout and nothing else", () => {
  assert.equal(source(codex.mergeHooks).replace('event === "SessionEnd" ? 3 : 5', "5"), source(claude.mergeHooks));
  assert.deepEqual(codex.HOOK_EVENTS, claude.HOOK_EVENTS);
});

test("a command means the same thing to every hook", () => {
  for (const command of ["pnpm test", "git commit -m 'x'", "FOO=1 sudo docker compose up", "curl -u a:b https://x", ""]) {
    assert.equal(codex.commandSummary(command), claude.commandSummary(command), command);
    assert.equal(gemini.commandSummary(command), claude.commandSummary(command), command);
    assert.equal(cursor.commandSummary(command), claude.commandSummary(command), command);
    assert.equal(aider.commandSummary(command), claude.commandSummary(command), command);
  }
});
