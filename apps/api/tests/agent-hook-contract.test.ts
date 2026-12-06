/**
 * The hooks and `POST /agent/events` are written in two packages and meet
 * only over HTTP, so nothing but this keeps them agreeing: what the hook builds from
 * an agent's input must be what `parseAgentEvent` accepts, unchanged.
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
// @ts-ignore -- as above
import { eventFor as codexEventFor } from "../../../packages/agent-hook/codex.mjs";
// @ts-ignore -- as above
import { eventFor as geminiEventFor, fromGemini } from "../../../packages/agent-hook/gemini.mjs";
// @ts-ignore -- as above
import { eventFor as cursorEventFor, fromCursor } from "../../../packages/agent-hook/cursor.mjs";
// @ts-ignore -- as above
import { callFor, eventFor as aiderEventFor, hookFor } from "../../../packages/agent-hook/aider.mjs";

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

const codexBase = {
  session_id: "019b2f1c-7a55-7c11-9d0e-2f6c1a7f0001",
  transcript_path: null,
  cwd: "/work/repo",
  model: "gpt-5.2-codex",
  permission_mode: "default",
  turn_id: "turn-1",
};

const codexInputs = [
  { ...codexBase, hook_event_name: "SessionStart" },
  { ...codexBase, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: null },
  { ...codexBase, hook_event_name: "SessionEnd" },
  { ...codexBase, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "call_AbC", tool_input: { command: ["bash", "-lc", "pnpm test"] }, tool_response: {} },
  {
    ...codexBase,
    hook_event_name: "PostToolUse",
    tool_name: "apply_patch",
    tool_use_id: "call_DeF",
    tool_input: { command: `*** Begin Patch\n*** Update File: ${"d/".repeat(300)}f\n*** End Patch` },
    tool_response: {},
  },
  { ...codexBase, hook_event_name: "PostToolUse", tool_name: "mcp__some_server__some_tool", tool_use_id: "call_GhI", tool_input: { anything: 1 }, tool_response: {} },
];

test("everything the Codex hook sends is an event the API accepts as it is", () => {
  for (const input of codexInputs) {
    const body = codexEventFor(input, { root: "/work/repo" });
    assert.ok(body, input.hook_event_name);
    const parsed = parseAgentEvent(body);
    assert.equal(parsed.ok, true, JSON.stringify(body));
    if (parsed.ok) assert.deepEqual({ ...parsed.input }, body);
  }
});

const geminiBase = {
  session_id: "2f87518d-52cb-48e8-9066-ea9e8feb0994",
  transcript_path: "/home/alice/.gemini/tmp/x/chats/session.json",
  cwd: "/work/repo",
  timestamp: "2026-12-06T10:00:00.000Z",
};

const geminiInputs = [
  { ...geminiBase, hook_event_name: "SessionStart", source: "startup" },
  { ...geminiBase, hook_event_name: "AfterAgent", prompt: "p", prompt_response: "r", stop_hook_active: false },
  { ...geminiBase, hook_event_name: "SessionEnd", reason: "exit" },
  // Gemini CLI gives a tool call no id: the hook has to invent one the API will take.
  { ...geminiBase, hook_event_name: "AfterTool", tool_name: "run_shell_command", tool_input: { command: "pnpm test" }, tool_response: {} },
  { ...geminiBase, hook_event_name: "AfterTool", tool_name: "read_file", tool_input: { file_path: `/work/repo/${"d/".repeat(300)}f` }, tool_response: {} },
  { ...geminiBase, hook_event_name: "AfterTool", tool_name: "mcp_some_server_some_tool", tool_input: { anything: 1 }, tool_response: {} },
];

test("everything the Gemini CLI hook sends is an event the API accepts as it is", () => {
  for (const input of geminiInputs) {
    const body = geminiEventFor(fromGemini(input), { root: "/work/repo" });
    assert.ok(body, input.hook_event_name);
    const parsed = parseAgentEvent(body);
    assert.equal(parsed.ok, true, JSON.stringify(body));
    if (parsed.ok) assert.deepEqual({ ...parsed.input }, body);
  }
});

const cursorBase = {
  conversation_id: "668320d2-2fd8-4888-b33c-2a466fec86e7",
  generation_id: "490b90b7-a2ce-4c2c-bb76-cb77b125df2f",
  model: "some-model",
  cursor_version: "1.7.2",
  workspace_roots: ["/work/repo"],
  user_email: null,
  transcript_path: null,
};

const cursorInputs = [
  { ...cursorBase, hook_event_name: "sessionStart", session_id: cursorBase.conversation_id, is_background_agent: false },
  { ...cursorBase, hook_event_name: "stop", status: "completed", loop_count: 0 },
  { ...cursorBase, hook_event_name: "sessionEnd", session_id: cursorBase.conversation_id, reason: "completed" },
  { ...cursorBase, hook_event_name: "postToolUse", tool_name: "Shell", tool_input: { command: "npm test" }, tool_output: "{}", tool_use_id: "abc123", cwd: "/work/repo" },
  { ...cursorBase, hook_event_name: "postToolUse", tool_name: "Read", tool_input: { file_path: `/work/repo/${"d/".repeat(300)}f` }, tool_output: "{}", tool_use_id: "abc124", cwd: "/work/repo" },
  // The colon is Cursor's own spelling of an MCP tool, and has to survive the API.
  { ...cursorBase, hook_event_name: "postToolUse", tool_name: "MCP:some_tool", tool_input: "{}", tool_output: "{}", tool_use_id: "abc125" },
];

test("everything the Cursor hook sends is an event the API accepts as it is", () => {
  for (const input of cursorInputs) {
    const body = cursorEventFor(fromCursor(input), { root: "/work/repo" });
    assert.ok(body, input.hook_event_name);
    const parsed = parseAgentEvent(body);
    assert.equal(parsed.ok, true, JSON.stringify(body));
    if (parsed.ok) assert.deepEqual({ ...parsed.input }, body);
  }
});

test("everything the Aider launcher sends is an event the API accepts as it is", () => {
  const session = "0123456789abcdef01234567";
  const lines = ["> Applied edit to " + "d/".repeat(300) + "f  ", "> Running pnpm test  ", "> Commit 1a2b3c4 fix: something  "];
  const hooks = [
    { hook_event_name: "SessionStart", session_id: session },
    ...lines.map((line, i) => hookFor(callFor(line, "/work/repo", () => true), session, i * 1000, "/work/repo")),
    { hook_event_name: "SessionEnd", session_id: session },
  ];
  for (const hook of hooks) {
    const body = aiderEventFor(hook, { root: "/work/repo" });
    assert.ok(body, hook.hook_event_name);
    const parsed = parseAgentEvent(body);
    assert.equal(parsed.ok, true, JSON.stringify(body));
    if (parsed.ok) assert.deepEqual({ ...parsed.input }, body);
  }
});
