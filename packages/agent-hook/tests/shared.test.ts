/**
 * Each hook is one file that can be fetched and run on its own, so the hooks cannot
 * share a module. What they must still agree on is copied, and this is what notices
 * when one copy is changed and the other is not: the privacy rule for commands, the
 * rule for where a token may travel, and the bounds the API holds them to.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as claude from "../claude-code.mjs";
import * as codex from "../codex.mjs";

test("the copied parts of the hooks have not drifted apart", () => {
  for (const name of ["commandSummary", "isSafeUrl", "configDir", "eventFor", "mergeHooks"] as const) {
    const strip = (fn: unknown): string =>
      String(fn)
        .split("\n")
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n");
    if (name === "mergeHooks") {
      // The one intended difference: Codex caps SessionEnd's timeout.
      assert.equal(strip(codex[name]).replace('event === "SessionEnd" ? 3 : 5', "5"), strip(claude[name]), name);
    } else {
      assert.equal(strip(codex[name]), strip(claude[name]), name);
    }
  }
  for (const name of ["MAX_TARGET", "MAX_TOOL", "SEND_TIMEOUT_MS", "HOOK_MARKER", "HOOK_EVENTS"] as const) {
    assert.deepEqual(codex[name], claude[name], name);
  }
});

test("a command means the same thing to both hooks", () => {
  for (const command of ["pnpm test", "git commit -m 'x'", "FOO=1 sudo docker compose up", "curl -u a:b https://x", ""]) {
    assert.equal(codex.commandSummary(command), claude.commandSummary(command), command);
  }
});
