/**
 * The Claude Code hook and `POST /agent/events` are written in two packages and meet
 * only over HTTP, so nothing but this keeps them agreeing: what the hook builds from
 * Claude Code's input must be what `parseAgentEvent` accepts, unchanged.
 *
 * Imported by path rather than as a workspace dependency on purpose. The hook is one
 * file with no dependencies, and a manifest edge between the two would have to be
 * carried into every Docker image.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAgentEvent } from "../src/agent.ts";
// @ts-ignore -- a plain .mjs with JSDoc types, outside this package
import { eventFor } from "../../../packages/agent-hook/claude-code.mjs";

const base = { session_id: "0b82f04c-8e18-45d5-884a-20ccb5916e78", cwd: "/work/repo" };

const inputs = [
  { ...base, hook_event_name: "SessionStart", source: "startup" },
  { ...base, hook_event_name: "Stop", stop_hook_active: false },
  { ...base, hook_event_name: "SessionEnd", reason: "other" },
  { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "/work/repo/a.ts" }, tool_use_id: "toolu_01AbC" },
  // No call id from Claude Code: the hook has to invent an id the API will take.
  { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" } },
  { ...base, hook_event_name: "PostToolUse", tool_name: "mcp__some_server__some_tool", tool_input: { anything: 1 } },
  { ...base, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: `/work/repo/${"d/".repeat(300)}f` } },
];

test("everything the Claude Code hook sends is an event the API accepts as it is", () => {
  for (const input of inputs) {
    const body = eventFor(input, { root: "/work/repo" });
    assert.ok(body, input.hook_event_name);
    const parsed = parseAgentEvent(body);
    assert.equal(parsed.ok, true, JSON.stringify(body));
    // Nothing was cut or rewritten on the way in: the hook already kept the bounds.
    if (parsed.ok) assert.deepEqual({ ...parsed.input }, body);
  }
});
