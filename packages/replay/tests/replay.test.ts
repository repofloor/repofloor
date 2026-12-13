/**
 * The arithmetic behind showing an office at a past moment.
 *
 * Pure, which is why it lives in a package rather than in whichever page asked for it
 * first — the Lite page and the hosted UI both scrub the same way, and two
 * implementations would drift into two answers for "what did this look like then".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyOfficeState, type OfficeEvent, type OfficeState } from "@repofloor/protocol";
import {
  MAX_DWELL_MS,
  advance,
  eventsBetween,
  isPublishedHistory,
  paceFor,
  presetsFor,
  spanOf,
  stamp,
  stateAt,
  type PublishedHistory,
} from "../src/index.ts";

const OFFICE = "repofloor/repofloor";
const HOUR = 3600_000;

const base: OfficeState = emptyOfficeState(
  { id: "repofloor", name: "repofloor", kind: "organization" },
  { id: OFFICE, buildingId: "repofloor", name: "repofloor", private: false },
  "lite",
);

const push = (id: string, at: string, actorId = "ali"): OfficeEvent => ({
  id,
  at,
  officeId: OFFICE,
  type: "push",
  actorId,
  branch: "main",
  commits: 1,
});

const history = (events: OfficeEvent[], generatedAt = "2026-10-16T12:00:00.000Z"): PublishedHistory => ({
  officeId: OFFICE,
  hours: 72,
  generatedAt,
  events,
});

// ── spans ────────────────────────────────────────────────────────────────────

test("the span covers the events, not the window that was asked for", () => {
  // A young repository has less history than the look-back, and a slider over time
  // nobody has any events for does nothing for most of its travel.
  const h = history([push("a", "2026-10-16T10:00:00.000Z"), push("b", "2026-10-16T11:00:00.000Z")]);
  const span = spanOf(h);

  assert.equal(span.from, Date.parse("2026-10-16T10:00:00.000Z"));
  assert.equal(span.to, Date.parse("2026-10-16T12:00:00.000Z"));
});

test("an empty history falls back to the asked-for window", () => {
  const span = spanOf(history([]));
  assert.equal(span.to - span.from, 72 * HOUR);
});

test("a single event still gives a span a slider can move along", () => {
  // Same moment at both ends would be a control that looks broken.
  const at = "2026-10-16T12:00:00.000Z";
  const span = spanOf(history([push("a", at)], at));
  assert.ok(span.to > span.from, "a zero-width span is a slider that cannot move");
});

// ── the office at a moment ───────────────────────────────────────────────────

test("the state at a moment includes what had happened and nothing after", () => {
  const h = history([
    push("a", "2026-10-16T09:00:00.000Z", "ali"),
    push("b", "2026-10-16T10:00:00.000Z", "ayse"),
    push("c", "2026-10-16T11:00:00.000Z", "mete"),
  ]);

  const at10 = stateAt(h, base, Date.parse("2026-10-16T10:30:00.000Z"));
  assert.deepEqual(at10.actors.map((a) => a.actor.id).sort(), ["ali", "ayse"]);

  const atEnd = stateAt(h, base, Date.parse("2026-10-16T12:00:00.000Z"));
  assert.deepEqual(atEnd.actors.map((a) => a.actor.id).sort(), ["ali", "ayse", "mete"]);
});

test("the moment is exact: an event at the cursor counts, one after does not", () => {
  const h = history([push("a", "2026-10-16T10:00:00.000Z")]);

  assert.equal(stateAt(h, base, Date.parse("2026-10-16T10:00:00.000Z")).actors.length, 1);
  assert.equal(stateAt(h, base, Date.parse("2026-10-16T09:59:59.000Z")).actors.length, 0);
});

test("scrubbing backwards really goes back, rather than accumulating", () => {
  // Built from empty every time on purpose. Applying events to whatever is on screen
  // would make the cursor a one-way trip.
  const h = history([push("a", "2026-10-16T09:00:00.000Z"), push("b", "2026-10-16T11:00:00.000Z", "ayse")]);

  const late = stateAt(h, base, Date.parse("2026-10-16T11:30:00.000Z"));
  const early = stateAt(h, base, Date.parse("2026-10-16T09:30:00.000Z"));

  assert.equal(late.actors.length, 2);
  assert.equal(early.actors.length, 1, "going back must drop what had not happened yet");
});

test("the office keeps its identity at every moment", () => {
  const h = history([push("a", "2026-10-16T09:00:00.000Z")]);
  const at = stateAt(h, base, Date.parse("2026-10-16T09:30:00.000Z"));
  assert.equal(at.office.id, OFFICE);
  assert.equal(at.mode, "lite");
});

// ── what to animate ──────────────────────────────────────────────────────────

test("only what just went past is animated", () => {
  const h = history([
    push("a", "2026-10-16T09:00:00.000Z"),
    push("b", "2026-10-16T10:00:00.000Z"),
    push("c", "2026-10-16T11:00:00.000Z"),
  ]);

  const crossed = eventsBetween(h, Date.parse("2026-10-16T09:30:00.000Z"), Date.parse("2026-10-16T10:30:00.000Z"));
  assert.deepEqual(crossed.map((e) => e.id), ["b"]);
});

test("going backwards animates nothing", () => {
  const h = history([push("a", "2026-10-16T10:00:00.000Z")]);
  assert.deepEqual(eventsBetween(h, Date.parse("2026-10-16T11:00:00.000Z"), Date.parse("2026-10-16T09:00:00.000Z")), []);
});

// ── presets ──────────────────────────────────────────────────────────────────

test("presets longer than the history are not offered", () => {
  // "this week" on an office two hours old is a button that does nothing.
  const twoHours = { from: Date.now() - 2 * HOUR, to: Date.now() };
  const labels = presetsFor(twoHours).map((p) => p.label);

  assert.ok(labels.includes("last hour"));
  assert.ok(!labels.includes("this week"));
  assert.ok(labels.includes("everything"), "everything is always offered");
});

test("a preset never starts before the history does", () => {
  const span = { from: Date.now() - 2 * HOUR, to: Date.now() };
  for (const preset of presetsFor(span)) assert.ok(preset.from >= span.from, preset.label);
});

// ── parsing ──────────────────────────────────────────────────────────────────

test("a published history is shape-checked, because it came off the network", () => {
  assert.equal(isPublishedHistory(history([])), true);
  for (const bad of [null, "a string", {}, { officeId: OFFICE }, { officeId: OFFICE, events: "no" }]) {
    assert.equal(isPublishedHistory(bad), false, JSON.stringify(bad));
  }
});

test("the stamp says a moment a person can check against their own clock", () => {
  const text = stamp(Date.parse("2026-10-16T12:00:00.000Z"));
  assert.ok(text.length > 0);
  assert.ok(/\d/.test(text));
});

/** Play `history` from its start the way the page does, on a clock that is not the wall's. Returns the seconds it took. */
function watch(history: PublishedHistory, seconds: number): { took: number; seen: number } {
  const TICK = 50;
  const { from, to } = spanOf(history);
  const pace = paceFor(history, from, to, seconds, TICK);
  let cursor = from;
  let sinceEvent = Infinity;
  let seen = eventsBetween(history, from - 1, from).length;
  let ticks = 0;
  while (cursor < to) {
    const next = advance(history, cursor, to, pace, sinceEvent);
    assert.ok(next >= cursor, "a replay never runs backwards");
    const passed = eventsBetween(history, cursor, next).length;
    seen += passed;
    sinceEvent = passed > 0 ? 0 : sinceEvent + TICK;
    cursor = next;
    assert.ok(++ticks < 1_000_000, "a replay ends");
  }
  return { took: (ticks * TICK) / 1000, seen };
}

/** Forty events over six days, in bursts with nights between them: what a small repository's week looks like. */
function week(): PublishedHistory {
  const start = Date.parse("2026-12-07T09:00:00Z");
  const events: OfficeEvent[] = [];
  for (let day = 0; day < 6; day++) {
    for (let n = 0; n < 7; n++) events.push(push(`e${day}-${n}`, new Date(start + day * 24 * HOUR + n * 9 * 60_000).toISOString()));
  }
  return { officeId: OFFICE, hours: 168, generatedAt: new Date(start + 6 * 24 * HOUR).toISOString(), events };
}

test("a replay takes about as long as the viewer asked for, not as long as its event count", () => {
  const history = week();
  for (const seconds of [10, 30, 60, 180]) {
    const { took, seen } = watch(history, seconds);
    assert.equal(seen, history.events.length, "every event goes past once");
    assert.ok(took > seconds * 0.6 && took < seconds * 1.4, `asked for ${seconds}s, took ${took}s`);
  }
});

test("a slower speed is slower, and a handful of events is still not a slideshow", () => {
  const history = week();
  assert.ok(watch(history, 180).took > watch(history, 30).took * 3);

  const three: PublishedHistory = { ...history, events: history.events.filter((_, i) => i % 14 === 0) };
  assert.equal(paceFor(three, spanOf(three).from, spanOf(three).to, 180, 50).dwellMs, MAX_DWELL_MS);
  assert.ok(watch(three, 180).took < 40);
});

test("an empty stretch at the end of the history is crossed in one step", () => {
  const history = week();
  const { to } = spanOf(history);
  const last = Date.parse(history.events[history.events.length - 1]!.at);
  const pace = paceFor(history, spanOf(history).from, to, 30, 50);
  assert.ok(advance(history, last, to, pace, 0) < to, "the last event is given its time first");
  assert.equal(advance(history, last, to, pace, pace.dwellMs), to);
});

test("a history too long to give every event a tick still ends about when it was asked to", () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const events: OfficeEvent[] = [];
  for (let n = 0; n < 6000; n++) events.push(push(`y${n}`, new Date(start + n * HOUR).toISOString()));
  const year: PublishedHistory = { officeId: OFFICE, hours: 0, generatedAt: new Date(start + 6000 * HOUR).toISOString(), events };
  assert.equal(paceFor(year, spanOf(year).from, spanOf(year).to, 30, 50).dwellMs, 0);
  const { took, seen } = watch(year, 30);
  assert.equal(seen, events.length);
  assert.ok(took > 20 && took < 40, `asked for 30s, took ${took}s`);
});
