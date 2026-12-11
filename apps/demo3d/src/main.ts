/**
 * The 3D office. Beside a published snapshot (`office-state.json`, here or one folder
 * up) it shows that repository; otherwise, or with `?sim`, the demo's simulated team.
 *
 * `?character=<url of a .glb>` dresses the humans in a rigged model instead of the
 * procedural one (`&yaw=` turns a model that does not face +Z). Robots stay
 * procedural. See docs/CHARACTERS.md for what the model has to bring.
 */

import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Office3DRenderer, proceduralKit, riggedKit, type CharacterKit } from "@repofloor/engine3d";
import { decay, reduce } from "@repofloor/reducer";
import { assertOfficeState, type ActivityStatus, type OfficeEvent, type OfficeState } from "@repofloor/protocol";
import { initialState, nextEvent, seedEvents } from "../../demo/src/simulator.js";

const host = document.getElementById("office")!;
const logEl = document.getElementById("log")!;
const controls = document.getElementById("controls")!;
const charactersEl = document.getElementById("characters")!;
const modeEl = document.getElementById("mode")!;
const switchEl = document.getElementById("switch") as HTMLAnchorElement;
const titleEl = document.querySelector("header h1")!;

const POLL_MS = 15_000;
const DECAY_MS = 15_000;

async function characters(): Promise<CharacterKit> {
  const query = new URLSearchParams(location.search);
  const url = query.get("character");
  const procedural = proceduralKit();
  if (!url) return procedural;
  try {
    const model = await new GLTFLoader().loadAsync(url);
    const kit = riggedKit(model, {
      yaw: Number(query.get("yaw") ?? 0),
      accepts: (spec) => spec.kind === "human",
      fallback: procedural,
    });
    charactersEl.textContent = `rigged: ${url.split("/").pop()} (${model.animations.map((c) => c.name).join(", ")})`;
    return kit;
  } catch (err) {
    charactersEl.textContent = `could not use ${url}: ${err instanceof Error ? err.message : String(err)}`;
    return procedural;
  }
}

const renderer = new Office3DRenderer({
  characters: await characters(),
  onActorClick: (a) => {
    if (a.link) window.open(a.link, "_blank");
  },
});
document.getElementById("reset")!.addEventListener("click", () => renderer.resetCamera());

/**
 * The snapshot the Lite action publishes: beside this page, or one folder up — on a
 * published site this page sits in a folder under the flat office and reads the same
 * file. Anything that is not an office (a dev server's fallback page, a 404) is null.
 */
let publishedAt: string | undefined;
async function fetchPublished(): Promise<OfficeState | null> {
  // Once it is found, only that place is asked again: a poll should not 404 every time.
  for (const url of publishedAt ? [publishedAt] : ["./office-state.json", "../office-state.json"]) {
    try {
      // no-cache: revalidate every time, but let an unchanged poll answer 304.
      const r = await fetch(url, { cache: "no-cache" });
      if (!r.ok) continue;
      const json: unknown = await r.json();
      assertOfficeState(json);
      publishedAt = url;
      return json;
    } catch {
      // not there, or not an office: try the next place
    }
  }
  return null;
}

/** A published office has no event stream: poll the snapshot, and decay between polls. */
function runPublished(first: OfficeState): void {
  let snapshot = first;
  const label = (): void => {
    modeEl.textContent = `live · generated ${new Date(snapshot.generatedAt).toLocaleString()}`;
  };
  const show = (): void => renderer.setState(decay(snapshot, new Date().toISOString()));
  label();
  show();
  setInterval(show, DECAY_MS);

  let inFlight = false;
  const poll = async (): Promise<void> => {
    if (document.hidden || inFlight) return;
    inFlight = true;
    try {
      const next = await fetchPublished();
      if (!next || next.generatedAt === snapshot.generatedAt) return;
      // The snapshot carries no events, but "celebrating" appearing on someone is a merge.
      const before = new Map(snapshot.actors.map((a) => [a.actor.id, a.status]));
      for (const a of next.actors) {
        if (a.status !== "celebrating" || before.get(a.actor.id) === "celebrating") continue;
        renderer.applyEffect({ id: `merge:${a.actor.id}:${next.generatedAt}`, at: next.generatedAt, officeId: next.office.id, type: "pr.merged", number: 0, actorId: a.actor.id });
      }
      snapshot = next;
      label();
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

function runSimulator(): void {
  let state: OfficeState = initialState();

  const apply = (ev: OfficeEvent): void => {
    state = reduce(state, ev);
    renderer.applyEffect(ev);
    renderer.setState(state);
    const line = document.createElement("div");
    const who = "actorId" in ev ? ev.actorId.replace(/^agent:[^:]+:/, "🤖") : "";
    const bold = document.createElement("b");
    bold.textContent = ev.type;
    line.append(bold, ` ${who}`);
    logEl.prepend(line);
    while (logEl.childElementCount > 40) logEl.lastElementChild?.remove();
  };

  for (const ev of seedEvents()) apply(ev);

  let paused = false;
  setInterval(() => {
    if (!paused) apply(nextEvent(state));
  }, 1400);
  setInterval(() => {
    state = decay(state, new Date().toISOString());
    renderer.setState(state);
  }, DECAY_MS);

  let seq = 0;
  const base = () => ({ id: `manual-${++seq}`, at: new Date().toISOString(), officeId: state.office.id });
  const button = (label: string, run: () => void): void => {
    const b = document.createElement("button");
    b.textContent = label;
    b.addEventListener("click", run);
    controls.appendChild(b);
  };
  const someone = (): string => {
    const humans = state.actors.filter((a) => a.actor.kind === "human");
    return humans[Math.floor(Math.random() * humans.length)]!.actor.id;
  };
  const status = (label: string, value: ActivityStatus): void =>
    button(label, () => apply({ ...base(), type: "actor.status", actorId: someone(), status: value }));

  button("push", () => apply({ ...base(), type: "push", actorId: someone(), branch: "feat/3d", commits: 2 }));
  button("merge 🎉", () => {
    const pr = state.pullRequests[0];
    if (pr) apply({ ...base(), type: "pr.merged", number: pr.number, actorId: pr.authorId });
  });
  button("CI fails", () => apply({ ...base(), type: "ci.status", branch: "main", status: "failure" }));
  button("CI passes", () => apply({ ...base(), type: "ci.status", branch: "main", status: "success" }));
  button("to standup", () => apply({ ...base(), type: "actor.move", actorId: someone(), roomId: `${state.office.id}#standup` }));
  button("back to desk", () => {
    const inRoom = state.actors.find((a) => a.roomId);
    if (inRoom) apply({ ...base(), type: "actor.move", actorId: inRoom.actor.id });
  });
  status("blocked", "blocked");
  status("discussing", "discussing");
  status("idle", "idle");
  button("pause", () => (paused = !paused));
}

const published = await fetchPublished();
const simulate = !published || new URLSearchParams(location.search).has("sim");
if (published) {
  // A page that can show either says which one it is showing, and offers the other.
  switchEl.hidden = false;
  switchEl.textContent = simulate ? `← ${published.office.id}` : "see a simulated team →";
  switchEl.href = simulate ? "./" : "?sim";
}
if (!simulate) {
  // Shape the page before mounting, so the canvas is sized for the final layout. The
  // panel goes with the simulator: its buttons drive one, and its log is the simulator's.
  document.querySelector("aside")?.remove();
  (document.querySelector("main") as HTMLElement).style.gridTemplateColumns = "1fr";
  charactersEl.hidden = !new URLSearchParams(location.search).has("character");
  titleEl.textContent = `🏢 ${published.office.id}`;
  document.title = `${published.office.id} · Repofloor office in 3D`;
}
await renderer.mount(host);
if (simulate) runSimulator();
else runPublished(published);
