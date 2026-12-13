/**
 * The 3D office. Beside a published snapshot (`office-state.json`, here or one folder
 * up) it shows that repository, with the same replay panel as the flat page; otherwise,
 * or with `?sim`, the demo's simulated team.
 *
 * `?character=<url of a .glb>` dresses the humans in a rigged model instead of the
 * procedural one (`&yaw=` turns a model that does not face +Z). Robots stay
 * procedural. See docs/CHARACTERS.md for what the model has to bring.
 */

import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Office3DRenderer, proceduralKit, riggedKit, type CharacterKit } from "@repofloor/engine3d";
import { decay, reduce } from "@repofloor/reducer";
import type { ActivityStatus, OfficeEvent, OfficeState } from "@repofloor/protocol";
import { fetchHistory, findPublished, logEvent, runHistory, runLive } from "../../demo/src/published.js";
import { initialState, nextEvent, seedEvents } from "../../demo/src/simulator.js";

const host = document.getElementById("office")!;
const logEl = document.getElementById("log")!;
const controls = document.getElementById("controls")!;
const charactersEl = document.getElementById("characters")!;
const modeEl = document.getElementById("mode")!;
const switchEl = document.getElementById("switch") as HTMLAnchorElement;
const flatEl = document.getElementById("flat") as HTMLAnchorElement;
const titleEl = document.querySelector("header h1")!;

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

function runSimulator(): void {
  let state: OfficeState = initialState();

  const apply = (ev: OfficeEvent): void => {
    state = reduce(state, ev);
    renderer.applyEffect(ev);
    renderer.setState(state);
    logEvent(logEl, ev);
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

/** The flat office, where a site keeps one in a folder beside the snapshot. */
async function offerFlat(base: string): Promise<void> {
  try {
    const r = await fetch(`${base}2d/`, { method: "HEAD" });
    if (!r.ok) return;
    flatEl.href = `${base}2d/`;
    flatEl.hidden = false;
  } catch {
    // no flat office here
  }
}

const found = await findPublished();
const simulate = !found || new URLSearchParams(location.search).has("sim");
if (found) {
  // A page that can show either says which one it is showing, and offers the other.
  switchEl.hidden = false;
  switchEl.textContent = simulate ? `← ${found.state.office.id}` : "simulated team →";
  switchEl.href = simulate ? "./" : "?sim";
  void offerFlat(found.base);
}
if (simulate) {
  await renderer.mount(host);
  runSimulator();
} else {
  // Shape the page before mounting, so the canvas is sized for the final layout. The
  // simulator's buttons always go; the panel stays when there is history to play in it.
  const history = await fetchHistory(found.base);
  if (!history) {
    document.querySelector("aside")?.remove();
    document.querySelector("main")!.classList.add("alone");
  }
  charactersEl.hidden = !new URLSearchParams(location.search).has("character");
  titleEl.textContent = `🏢 ${found.state.office.id}`;
  document.title = `${found.state.office.id} · Repofloor office in 3D`;
  const liveLabel = (generatedAt: string): string => `live · generated ${new Date(generatedAt).toLocaleString()}`;

  await renderer.mount(host);
  const isLive = history
    ? runHistory(renderer, history, found.state, { controls, log: logEl, mode: modeEl, heading: document.querySelector("aside h2"), liveLabel })
    : undefined;
  runLive(renderer, found, modeEl, liveLabel, isLive);
}
