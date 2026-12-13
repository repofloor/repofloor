/**
 * What a published office page does beside its picture: find the snapshot the Lite
 * action wrote, keep it current, and turn the side panel into a history player.
 *
 * Shared by the flat page (apps/demo) and the 3D page (apps/demo3d), so it knows
 * neither renderer: it drives anything with `setState` and `applyEffect`.
 */

import { decay } from "@repofloor/reducer";
import {
  advance,
  eventsBetween,
  isPublishedHistory,
  paceFor,
  presetsFor,
  spanOf,
  stamp,
  stateAt,
  type PublishedHistory,
} from "@repofloor/replay";
import { assertOfficeState, type OfficeEvent, type OfficeState } from "@repofloor/protocol";

/** The part of a renderer this module needs. */
export interface OfficeView {
  setState(state: OfficeState): void;
  applyEffect(event: OfficeEvent): void;
}

/** How often the published page looks for a newer snapshot, and how often it ages the one it has. */
const POLL_MS = 15_000;
const DECAY_MS = 15_000;
/** How often the replay advances while playing. 20fps is plenty for a floor. */
const TICK_MS = 50;
/** Floor between two fetches: visibilitychange can fire in bursts. */
const MIN_GAP_MS = POLL_MS / 2;
const LOG_LINES = 40;

/** One line of the event log. Text only: titles and chat come from a public repository. */
export function logEvent(logEl: HTMLElement, ev: OfficeEvent): void {
  const who = "actorId" in ev && ev.actorId ? ev.actorId : "pr" in ev ? ev.pr.authorId : "reviewerId" in ev ? ev.reviewerId : "";
  const what =
    ev.type === "agent.tool_call" ? `${ev.call.tool} ${ev.call.target ?? ""}` :
    ev.type === "push" ? `${ev.commits} commit(s) → ${ev.branch}` :
    ev.type === "pr.opened" ? `PR #${ev.pr.number} ${ev.pr.title}` :
    ev.type === "pr.reviewed" ? `#${ev.number} ${ev.verdict}` :
    ev.type === "pr.merged" ? `#${ev.number} merged 🎉` :
    ev.type === "ci.status" ? `${ev.branch}: ${ev.status}` :
    ev.type === "chat.message" ? `"${ev.text}"` :
    ev.type === "actor.move" ? (ev.roomId ? `→ ${ev.roomId.split("#")[1]}` : "→ floor") : "";
  const line = document.createElement("div");
  const bold = document.createElement("b");
  bold.textContent = ev.type;
  line.append(bold, ` ${who.replace(/^agent:[^:]+:/, "🤖")} ${what}`);
  logEl.prepend(line);
  while (logEl.childElementCount > LOG_LINES) logEl.lastElementChild?.remove();
}

/** A published snapshot and the folder it was found in (`./`, `../`). */
export interface Published {
  state: OfficeState;
  base: string;
}

async function fetchState(base: string): Promise<OfficeState | null> {
  try {
    // no-cache, not no-store: Pages sends max-age=600 and an ETag, so revalidate every
    // time (never serve a 10-minute-old copy) but let an unchanged poll answer 304.
    const r = await fetch(`${base}office-state.json`, { cache: "no-cache" });
    if (!r.ok) return null;
    const json: unknown = await r.json();
    assertOfficeState(json);
    return json;
  } catch {
    return null; // offline, mid-deploy, or not an office (a dev server's fallback page)
  }
}

/**
 * The snapshot the Lite action publishes: beside this page, or one folder up when the
 * page sits in a folder of a published site (`/2d/`, `/3d/`) and reads the same file.
 */
export async function findPublished(folders: string[] = ["./", "../"]): Promise<Published | null> {
  for (const base of folders) {
    const state = await fetchState(base);
    if (state) return { state, base };
  }
  return null;
}

/** The events behind a published snapshot, if the action wrote them. */
export async function fetchHistory(base: string): Promise<PublishedHistory | null> {
  try {
    const r = await fetch(`${base}office-events.json`, { cache: "no-cache" });
    if (!r.ok) return null;
    const json: unknown = await r.json();
    return isPublishedHistory(json) && json.events.length > 0 ? json : null;
  } catch {
    return null; // an older published page simply has no history file
  }
}

export interface PanelElements {
  /** Where the player's controls go; emptied first. */
  controls: HTMLElement;
  log: HTMLElement;
  /** The header pill that says what is on screen. */
  mode: HTMLElement;
  /** The heading above the controls, renamed "Replay". */
  heading?: Element | null;
  /** What the pill says at "now". */
  liveLabel: (generatedAt: string) => string;
}

/**
 * Turn the side panel into a history player.
 *
 * Returns a function the live path calls when a newer snapshot arrives, so the page
 * stays live while the cursor is at "now" and stops arguing with the viewer the moment
 * they scrub back.
 */
export function runHistory(view: OfficeView, history: PublishedHistory, first: OfficeState, els: PanelElements): () => boolean {
  const span = spanOf(history);
  let cursor = span.to;
  let playing = false;
  /**
   * How long the whole span should take to watch, in seconds — not a multiplier.
   *
   * Absolute speeds ("a minute of history per second") read sensibly and are useless:
   * at that rate a week takes nearly three hours, and a repository's whole life never
   * finishes. What someone means by "play" is "show me this, in about a minute".
   */
  let runFor = 30;
  let timer: number | undefined;

  els.controls.replaceChildren();
  if (els.heading) els.heading.textContent = "Replay";

  const readout = document.createElement("div");
  readout.style.cssText = "color:#9aa3b5;font-size:11px;margin-bottom:6px";

  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = String(span.from);
  slider.max = String(span.to);
  slider.value = String(cursor);
  slider.step = "1000";
  slider.style.cssText = "width:100%;margin:4px 0";

  const playBtn = document.createElement("button");
  playBtn.textContent = "▶ play"; // set here too: stop() is what labels it, and it has not run yet
  const nowBtn = document.createElement("button");
  nowBtn.textContent = "now";

  const atEnd = (): boolean => cursor >= span.to - 1000;

  const render = (animateFrom?: number): void => {
    const events = animateFrom === undefined ? [] : eventsBetween(history, animateFrom, cursor);
    const state = stateAt(history, first, cursor);
    // Animate what just went past, then settle on the exact state for that moment.
    for (const ev of events) view.applyEffect(ev);
    view.setState(state);

    const past = history.events.filter((e) => Date.parse(e.at) <= cursor);
    readout.textContent = atEnd() ? `now · ${stamp(cursor)}` : stamp(cursor);
    els.mode.textContent = atEnd()
      ? els.liveLabel(history.generatedAt)
      : `replaying · ${past.length}/${history.events.length} events`;

    els.log.replaceChildren();
    for (const ev of past.slice(-LOG_LINES)) logEvent(els.log, ev);
  };

  const setCursor = (at: number, animate: boolean): void => {
    const from = cursor;
    cursor = Math.max(span.from, Math.min(span.to, at));
    slider.value = String(cursor);
    render(animate && cursor > from ? from : undefined);
  };

  const stop = (): void => {
    playing = false;
    playBtn.textContent = "▶ play";
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };

  const start = (): void => {
    // Playing from the end means replaying the whole thing, which is what someone
    // pressing play at "now" almost certainly meant.
    if (atEnd()) setCursor(span.from, false);
    playing = true;
    playBtn.textContent = "⏸ pause";
    // The speed is for what is left to watch: "today, in 30s" is thirty seconds of today.
    const pace = paceFor(history, cursor, span.to, runFor, TICK_MS);
    let lastEvent = -Infinity;
    timer = window.setInterval(() => {
      const from = cursor;
      setCursor(advance(history, cursor, span.to, pace, performance.now() - lastEvent), true);
      if (eventsBetween(history, from, cursor).length > 0) lastEvent = performance.now();
      if (atEnd()) stop();
    }, TICK_MS);
  };

  playBtn.onclick = () => (playing ? stop() : start());
  nowBtn.onclick = () => {
    stop();
    setCursor(span.to, false);
  };
  slider.oninput = () => {
    stop();
    setCursor(Number(slider.value), false);
  };

  els.controls.append(readout, slider, playBtn, nowBtn);

  for (const p of presetsFor(span)) {
    const b = document.createElement("button");
    b.textContent = p.label;
    b.onclick = () => {
      stop();
      setCursor(p.from, false);
      start();
    };
    els.controls.appendChild(b);
  }

  const speeds = document.createElement("div");
  speeds.style.cssText = "margin-top:6px;color:#9aa3b5;font-size:11px";
  speeds.textContent = "watch in ";
  const speedButtons = new Map<number, HTMLButtonElement>();
  const markSpeed = (): void => {
    for (const [seconds, b] of speedButtons) {
      b.style.borderColor = seconds === runFor ? "#8ab4ff" : "";
      b.setAttribute("aria-pressed", String(seconds === runFor));
    }
  };
  for (const seconds of [10, 30, 60, 180, 600]) {
    const b = document.createElement("button");
    b.textContent = seconds < 60 ? `${seconds}s` : `${seconds / 60}m`;
    b.title = `play what is left in about ${b.textContent}, skipping the quiet stretches`;
    b.onclick = () => {
      runFor = seconds;
      markSpeed();
      if (playing) {
        stop();
        start();
      }
    };
    speedButtons.set(seconds, b);
    speeds.appendChild(b);
  }
  markSpeed();
  els.controls.appendChild(speeds);

  render();

  // The live path asks before replacing what the viewer is looking at: a page that
  // yanked you back to "now" mid-scrub would be unusable.
  return () => atEnd() && !playing;
}

/** The snapshot carries no events, but "celebrating" appearing on someone is a merge. */
function celebrateMerges(view: OfficeView, prev: OfficeState, next: OfficeState): void {
  const before = new Map(prev.actors.map((a) => [a.actor.id, a.status]));
  for (const a of next.actors) {
    if (a.status !== "celebrating" || before.get(a.actor.id) === "celebrating") continue;
    view.applyEffect({
      id: `merge:${a.actor.id}:${next.generatedAt}`,
      at: next.generatedAt,
      officeId: next.office.id,
      type: "pr.merged",
      number: 0,
      actorId: a.actor.id,
    });
  }
}

/**
 * Lite has no event stream, so the page polls its own snapshot. The renderer diffs by
 * actor id, so a newer snapshot makes people walk to their new desk or room instead of
 * teleporting; between snapshots decay runs again so an open tab still goes quiet.
 */
export function runLive(
  view: OfficeView,
  found: Published,
  mode: HTMLElement,
  liveLabel: (generatedAt: string) => string,
  isLive: () => boolean = () => true,
): void {
  let snapshot = found.state;
  const show = (): void => {
    // While someone is scrubbing, the live path keeps its snapshot current and its
    // hands off the screen.
    if (isLive()) view.setState(decay(snapshot, new Date().toISOString()));
  };
  if (isLive()) mode.textContent = liveLabel(snapshot.generatedAt);
  show();
  setInterval(show, DECAY_MS);

  let inFlight = false;
  let lastPoll = 0;
  const poll = async (): Promise<void> => {
    if (document.hidden || inFlight) return; // a background tab costs nothing
    const now = Date.now();
    if (now - lastPoll < MIN_GAP_MS) return;
    lastPoll = now;
    inFlight = true;
    try {
      const next = await fetchState(found.base);
      if (!next || next.generatedAt === snapshot.generatedAt) return;
      if (isLive()) celebrateMerges(view, snapshot, next);
      snapshot = next;
      if (isLive()) mode.textContent = liveLabel(next.generatedAt);
      show();
    } finally {
      inFlight = false;
    }
  };
  setInterval(() => void poll(), POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void poll();
  });
}
