/**
 * The 3D office on the demo's simulated team.
 *
 * `?character=<url of a .glb>` dresses the humans in a rigged model instead of the
 * procedural one (`&yaw=` turns a model that does not face +Z). Robots stay
 * procedural. See docs/CHARACTERS.md for what the model has to bring.
 */

import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Office3DRenderer, proceduralKit, riggedKit, type CharacterKit } from "@repofloor/engine3d";
import { decay, reduce } from "@repofloor/reducer";
import type { ActivityStatus, OfficeEvent, OfficeState } from "@repofloor/protocol";
import { initialState, nextEvent, seedEvents } from "../../demo/src/simulator.js";

const host = document.getElementById("office")!;
const logEl = document.getElementById("log")!;
const controls = document.getElementById("controls")!;
const charactersEl = document.getElementById("characters")!;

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
await renderer.mount(host);

let state: OfficeState = initialState();

function apply(ev: OfficeEvent): void {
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
}

for (const ev of seedEvents()) apply(ev);

let paused = false;
setInterval(() => {
  if (!paused) apply(nextEvent(state));
}, 1400);
setInterval(() => {
  state = decay(state, new Date().toISOString());
  renderer.setState(state);
}, 15_000);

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
button("reset camera", () => renderer.resetCamera());
