import { OfficeRenderer } from "@repofloor/engine";
import { reduce, decay } from "@repofloor/reducer";
import type { OfficeEvent, OfficeState } from "@repofloor/protocol";
import { fetchHistory, findPublished, logEvent, runHistory, runLive } from "./published.js";
import { initialState, seedEvents, nextEvent } from "./simulator.js";

const host = document.getElementById("office")!;
const logEl = document.getElementById("log")!;
const controls = document.getElementById("controls")!;
const modeEl = document.getElementById("mode")!;
const clockEl = document.getElementById("clock")!;
const titleEl = document.querySelector("header h1")!;

const renderer = new OfficeRenderer({
  onActorClick: (a) => {
    if (a.link) window.open(a.link, "_blank");
  },
});

let state: OfficeState;

function apply(ev: OfficeEvent) {
  state = reduce(state, ev);
  renderer.applyEffect(ev);
  renderer.setState(state);
  logEvent(logEl, ev);
}

async function boot() {
  // Lite mode: if office-state.json is beside the page (or one folder up, where a site
  // keeps this page in a folder), use it and stop simulating.
  const found = await findPublished();
  if (found) {
    const lite = found.state;
    // Shape the page before mounting, so the canvas is sized for the final layout.
    //
    // The simulator's buttons always go: they drive a simulator that is not running.
    // The panel only goes if there is no history to put in it — an older published
    // page, or one from an action that predates office-events.json.
    const history = await fetchHistory(found.base);
    if (!history) {
      document.querySelector("aside")?.remove();
      (document.querySelector("main") as HTMLElement | null)?.style.setProperty("grid-template-columns", "1fr");
    }
    // one published page per repository: say which one, in the header and the tab
    titleEl.textContent = `🏢 ${lite.office.id}`;
    document.title = `${lite.office.id} · Repofloor office`;
    const liveLabel = (generatedAt: string) => `lite · generated ${new Date(generatedAt).toLocaleString()}`;

    await renderer.mount(host);
    const isLive = history
      ? runHistory(renderer, history, lite, { controls, log: logEl, mode: modeEl, heading: document.querySelector("aside h2"), liveLabel })
      : undefined;
    runLive(renderer, found, modeEl, liveLabel, isLive);
    return;
  }

  await renderer.mount(host);

  state = initialState();
  for (const ev of seedEvents()) apply(ev);

  // simulated stream
  let paused = false;
  const tickSim = () => {
    if (!paused) apply(nextEvent(state));
    setTimeout(tickSim, 1200 + Math.random() * 2200);
  };
  setTimeout(tickSim, 1500);
  setInterval(() => {
    state = decay(state, new Date().toISOString());
    renderer.setState(state);
  }, 10_000);

  const btn = (label: string, fn: () => OfficeEvent | null) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = () => {
      const ev = fn();
      if (ev) apply(ev);
    };
    controls.appendChild(b);
  };
  const base = () => ({ id: `ui-${Date.now()}`, at: new Date().toISOString(), officeId: state.office.id });
  btn("🎉 merge a PR", () => (state.pullRequests[0] ? { ...base(), type: "pr.merged", number: state.pullRequests[0].number, actorId: state.pullRequests[0].authorId } : null));
  btn("🔴 CI fails", () => ({ ...base(), type: "ci.status", status: "failure", branch: "main", actorId: "mehmet-k" }));
  btn("🟢 CI green", () => ({ ...base(), type: "ci.status", status: "success", branch: "main" }));
  btn("🤖 agent edit", () => ({ ...base(), type: "agent.tool_call", actorId: "agent:aliosmanmho:claude", call: { at: new Date().toISOString(), tool: "Edit", target: "src/renderer.ts" } }));
  btn("💬 standup", () => ({ ...base(), type: "actor.move", actorId: "aliosmanmho", roomId: `${state.office.id}#standup` }));
  btn("🎧 focus", () => ({ ...base(), type: "actor.move", actorId: "aliosmanmho", roomId: `${state.office.id}#focus` }));
  btn("🚪 back to desk", () => ({ ...base(), type: "actor.move", actorId: "aliosmanmho" }));
  const p = document.createElement("button");
  p.textContent = "⏸ pause sim";
  p.onclick = () => { paused = !paused; p.textContent = paused ? "▶ resume sim" : "⏸ pause sim"; };
  controls.appendChild(p);

  setInterval(() => (clockEl.textContent = new Date().toLocaleTimeString()), 1000);
}

boot().catch((e) => {
  console.error(e);
  host.textContent = String(e);
});
