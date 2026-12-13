/**
 * Office3DRenderer: the same contract as the flat `OfficeRenderer` — mount once, push
 * states, feed events for one-shot effects — drawn as a 3D office.
 *
 * It consumes `OfficeState` and `OfficeEvent` and nothing else (rule 1). The floor
 * plan and who sits where come from `@repofloor/engine`, so the two renderers always
 * show the same office.
 */

import {
  BoxGeometry,
  CanvasTexture,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PCFShadowMap,
  PlaneGeometry,
  Raycaster,
  SRGBColorSpace,
  Scene,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { ActorState, OfficeEvent, OfficeState } from "@repofloor/protocol";
import { computeLayout, type Layout } from "@repofloor/engine/layout";
import { paletteFor } from "@repofloor/engine/palette";
import { resolveTargets, type Tile } from "@repofloor/engine/seating";
import { CHARACTER_HEIGHT, type Character, type CharacterKit } from "./character.js";
import { actorOf, buildOffice, seatAt, tileCentre, WALL_HEIGHT, type Office3D, type Seat } from "./office.js";
import { findPath } from "./path.js";
import { CONFETTI_COLORS, CONFETTI_PIECES, confettiSize, fall, launch, opacityOf, type Piece } from "./fx.js";
import { MAX_ZOOM, MIN_ZOOM, ZOOM_IN, ZOOM_OUT, steppedZoom } from "./camera.js";
import { poseFor } from "./pose.js";
import { proceduralKit } from "./procedural-kit.js";

export interface Office3DRendererOptions {
  /** Called when the user clicks an actor. */
  onActorClick?: (actor: ActorState) => void;
  /** Provide tooltip HTML for an actor; return "" to hide. Default renders name/status/detail. */
  tooltip?: (actor: ActorState) => string;
  /** Background colour behind the office. */
  background?: number;
  /** Where characters come from. Default: the procedural, file-free ones. */
  characters?: CharacterKit;
  /** The − / + / fit buttons in the corner, so zoom works without a wheel. Default true. */
  buttons?: boolean;
}

/** Tiles per second. */
const WALK_SPEED = 3.2;
const TURN_SPEED = 10;
/** Pointer travel (px) before a press counts as a drag instead of a click. */
const DRAG_SLOP = 4;
/** A label is small and has to stay readable, so it fades less than the body. */
const LABEL_FADED_OPACITY = 0.55;

const STATUS_COLOR: Record<ActorState["status"], string> = {
  offline: "#6b7280",
  idle: "#9aa3b5",
  coding: "#4ade80",
  reviewing: "#60a5fa",
  discussing: "#facc15",
  building: "#fb923c",
  blocked: "#f87171",
  celebrating: "#f472b6",
  in_room: "#c084fc",
  focus: "#a78bfa",
};

interface Entity {
  state: ActorState;
  /** Moved and turned by the renderer; holds the character and its label. */
  holder: Group;
  character: Character | null;
  label: Sprite;
  labelKey: string;
  labelAspect: number;
  /** Tile it is heading for, or standing on. */
  goal: Tile;
  seat: Seat | null;
  /** World points still to walk through. */
  route: Array<{ x: number; z: number }>;
  yaw: number;
}

export class Office3DRenderer {
  readonly #opts: Office3DRendererOptions;
  readonly #kit: CharacterKit;
  readonly #scene = new Scene();
  readonly #camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
  readonly #sun = new DirectionalLight(0xfff1dc, 2.4);
  readonly #entities = new Map<string, Entity>();
  readonly #actors = new Group();
  readonly #fx = new Group();
  /** A unit square of paper; each piece is scaled to `confettiSize` every frame. */
  readonly #confettiGeometry = new BoxGeometry(1, 0.6, 0.08);
  readonly #confetti: Array<{ mesh: Mesh; piece: Piece; spin: Vector3 }> = [];
  readonly #cleanup: Array<() => void> = [];
  #renderer: WebGLRenderer | null = null;
  #controls: OrbitControls | null = null;
  #host: HTMLElement | null = null;
  #tooltip: HTMLDivElement | null = null;
  #office: Office3D | null = null;
  #boardMesh: Mesh<PlaneGeometry, MeshBasicMaterial> | null = null;
  #boardKey = "";
  #layout: Layout | null = null;
  #layoutKey = "";
  #state: OfficeState | null = null;
  #t = 0;
  #last = 0;
  #wander = 0;
  #flash = 0;
  #cameraTouched = false;

  constructor(opts: Office3DRendererOptions = {}) {
    this.#opts = opts;
    this.#kit = opts.characters ?? proceduralKit();
  }

  async mount(host: HTMLElement): Promise<void> {
    this.#host = host;
    const renderer = new WebGLRenderer({ antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.domElement.style.display = "block";
    host.appendChild(renderer.domElement);
    this.#renderer = renderer;

    this.#scene.background = new Color(this.#opts.background ?? 0x0f1116);
    this.#scene.add(new HemisphereLight(0xffffff, 0x8a8f9c, 1.25));
    this.#sun.castShadow = true;
    this.#sun.shadow.mapSize.set(2048, 2048);
    this.#sun.shadow.bias = -0.0006;
    this.#sun.shadow.normalBias = 0.03;
    this.#scene.add(this.#sun, this.#sun.target, this.#actors, this.#fx);

    const controls = new OrbitControls(this.#camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.minPolarAngle = 0.25;
    // Never below the floor, and never so flat that the back row hides the front.
    controls.maxPolarAngle = 1.25;
    controls.minZoom = MIN_ZOOM;
    controls.maxZoom = MAX_ZOOM;
    controls.zoomToCursor = true;
    controls.addEventListener("start", () => (this.#cameraTouched = true));
    this.#controls = controls;

    const tip = document.createElement("div");
    Object.assign(tip.style, {
      position: "absolute",
      pointerEvents: "none",
      padding: "6px 8px",
      background: "rgba(15,17,22,0.95)",
      border: "1px solid #3a3f4d",
      borderRadius: "6px",
      color: "#e8ebf2",
      font: "12px/1.4 ui-monospace, monospace",
      maxWidth: "260px",
      display: "none",
      zIndex: "10",
    });
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    host.appendChild(tip);
    this.#tooltip = tip;

    if (this.#opts.buttons !== false) this.#buttons(host);
    this.#listen(renderer.domElement);
    const resize = new ResizeObserver(() => this.#resize());
    resize.observe(host);
    this.#cleanup.push(() => resize.disconnect());
    this.#resize();

    this.#last = performance.now();
    renderer.setAnimationLoop((now) => {
      const dt = Math.min(0.5, (now - this.#last) / 1000);
      this.#last = now;
      this.#tick(dt);
      controls.update();
      renderer.render(this.#scene, this.#camera);
    });

    if (this.#state) this.setState(this.#state);
  }

  destroy(): void {
    this.#renderer?.setAnimationLoop(null);
    for (const fn of this.#cleanup.splice(0)) fn();
    for (const e of this.#entities.values()) this.#drop(e);
    this.#entities.clear();
    this.#office?.dispose();
    this.#office = null;
    this.#dropBoard();
    this.#confettiGeometry.dispose();
    this.#controls?.dispose();
    this.#tooltip?.remove();
    this.#renderer?.domElement.remove();
    this.#renderer?.dispose();
    this.#renderer = null;
    this.#host = null;
  }

  /** Zoom about the middle of the view; above 1 is closer. Stays inside the wheel's limits. */
  zoomBy(factor: number): void {
    this.#cameraTouched = true;
    this.#camera.zoom = steppedZoom(this.#camera.zoom, factor);
    this.#camera.updateProjectionMatrix();
    this.#controls?.update();
  }

  /** The same small cluster the flat office has, so zoom is discoverable without a wheel. */
  #buttons(host: HTMLElement): void {
    const bar = document.createElement("div");
    Object.assign(bar.style, { position: "absolute", right: "8px", bottom: "8px", display: "flex", gap: "4px", zIndex: "10" });
    const make = (label: string, title: string, run: () => void): void => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.title = title;
      b.setAttribute("aria-label", title);
      Object.assign(b.style, {
        width: "26px",
        height: "26px",
        margin: "0",
        padding: "0",
        background: "rgba(20,22,28,0.9)",
        color: "#e8ebf2",
        border: "1px solid #4a5265",
        borderRadius: "4px",
        font: "14px/1 ui-monospace, monospace",
        cursor: "pointer",
      });
      b.addEventListener("click", run);
      bar.appendChild(b);
    };
    make("−", "Zoom out", () => this.zoomBy(ZOOM_OUT));
    make("+", "Zoom in", () => this.zoomBy(ZOOM_IN));
    make("⤢", "Fit the whole office", () => this.resetCamera());
    host.appendChild(bar);
    this.#cleanup.push(() => bar.remove());
  }

  /** Back to the whole office, from the front. */
  resetCamera(): void {
    this.#cameraTouched = false;
    this.#frame();
  }

  /** Replace the whole state; characters are diffed by id and walk to where they belong. */
  setState(state: OfficeState): void {
    this.#state = state;
    if (!this.#host) return;

    const key = layoutKey(state);
    if (key !== this.#layoutKey || !this.#layout) {
      this.#layoutKey = key;
      this.#layout = computeLayout(state);
      this.#office?.dispose();
      this.#office = buildOffice(this.#layout);
      this.#scene.add(this.#office.group);
      this.#light(this.#layout);
      if (!this.#cameraTouched) this.#frame();
    }
    const layout = this.#layout;
    const office = this.#office!;

    const targets = resolveTargets(state, layout, Math.floor(this.#t / 20));
    const seen = new Set<string>();
    for (const a of state.actors) {
      seen.add(a.actor.id);
      const target = targets.get(a.actor.id)!;
      let e = this.#entities.get(a.actor.id);
      if (!e) {
        // New actors walk in through the entrance.
        e = this.#spawn(a, { tx: layout.entrance.tx, ty: layout.entrance.ty - 1 });
      }
      e.state = a;
      // Someone offline stays where they were, dimmed, as in the flat office.
      e.character?.setFaded(a.status === "offline");
      e.label.material.opacity = a.status === "offline" ? LABEL_FADED_OPACITY : 1;
      this.#head(e, target, layout);
      this.#label(e);
      const working = a.status !== "offline" && a.status !== "idle" && !a.roomId;
      office.setMonitor(a.actor.id, !working ? "off" : a.actor.kind === "agent" ? "agent" : "human");
    }
    for (const [id, e] of this.#entities) {
      if (seen.has(id)) continue;
      this.#drop(e);
      this.#entities.delete(id);
    }

    office.setLamp(state.defaultBranchCi);
    this.#board(state, office);
  }

  /** Optional: feed events for one-shot effects. State must still be set separately. */
  applyEffect(event: OfficeEvent): void {
    if (event.type === "pr.merged") {
      const e = this.#entities.get(event.actorId);
      if (e) this.#burst(e.holder.position.x, CHARACTER_HEIGHT + 0.4, e.holder.position.z);
    }
    if (event.type === "ci.status" && event.status === "failure") this.#flash = 1.1;
  }

  // ── actors ─────────────────────────────────────────────────────────────────

  #spawn(a: ActorState, at: Tile): Entity {
    const holder = new Group();
    holder.userData["actorId"] = a.actor.id;
    const c = tileCentre(at);
    holder.position.set(c.x, 0, c.z);
    holder.rotation.y = Math.PI;
    this.#actors.add(holder);

    const label = new Sprite(new SpriteMaterial({ depthTest: false, transparent: true }));
    label.position.y = CHARACTER_HEIGHT + 0.42;
    label.renderOrder = 10;
    holder.add(label);

    const entity: Entity = { state: a, holder, character: null, label, labelKey: "", labelAspect: 1, goal: at, seat: null, route: [], yaw: Math.PI };
    // Registered before the character is made: a kit that answers at once must find
    // its actor still here, the same as one that answers after a download.
    this.#entities.set(a.actor.id, entity);
    const made = this.#kit.create({ id: a.actor.id, kind: a.actor.kind, colors: paletteFor(a.actor.id) });
    const adopt = (character: Character): void => {
      // The actor may have left while its model was still loading.
      if (this.#entities.get(a.actor.id) !== entity) return character.dispose();
      entity.character = character;
      character.setFaded(entity.state.status === "offline");
      holder.add(character.object);
    };
    if (made instanceof Promise) void made.then(adopt, (err: unknown) => console.error("repofloor: a character could not be made", err));
    else adopt(made);
    return entity;
  }

  /** Point an entity at a tile, working out the way there if the tile is new. */
  #head(e: Entity, target: Tile, layout: Layout): void {
    const seat = seatAt(layout, target);
    const same = e.goal.tx === target.tx && e.goal.ty === target.ty;
    e.seat = seat;
    if (same && (e.route.length > 0 || this.#arrived(e, target))) return;

    const from = { tx: Math.floor(e.holder.position.x), ty: Math.floor(e.holder.position.z) };
    const tiles = findPath(layout, from, target);
    e.route = tiles.map(tileCentre);
    // The last step is onto the chair itself, which is not in the middle of its tile.
    if (seat) {
      if (e.route.length > 0) e.route[e.route.length - 1] = { x: seat.x, z: seat.z };
      else e.route = [{ x: seat.x, z: seat.z }];
    }
    e.goal = target;
  }

  #arrived(e: Entity, target: Tile): boolean {
    const end = e.seat ?? tileCentre(target);
    return Math.hypot(e.holder.position.x - end.x, e.holder.position.z - end.z) < 0.02;
  }

  #drop(e: Entity): void {
    e.character?.dispose();
    e.label.material.map?.dispose();
    e.label.material.dispose();
    e.holder.removeFromParent();
  }

  #label(e: Entity): void {
    const a = e.state;
    const raw = a.actor.name ?? a.actor.id;
    const name = a.actor.kind === "agent" ? raw.replace(/^agent:[^:]+:/, "") : raw;
    const text = name.length > 14 ? `${name.slice(0, 13)}…` : name;
    const key = `${text}|${a.status}|${a.actor.kind}`;
    if (key === e.labelKey) return;
    e.labelKey = key;

    const scale = 4;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    const font = `600 ${11 * scale}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.font = font;
    const pad = 7 * scale;
    const dot = 7 * scale;
    const w = Math.ceil(ctx.measureText(text).width) + pad * 2 + dot + 5 * scale;
    const h = 20 * scale;
    canvas.width = w;
    canvas.height = h;
    ctx.font = font;
    ctx.fillStyle = a.actor.kind === "agent" ? "rgba(46,34,74,0.92)" : "rgba(15,17,22,0.9)";
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, h / 2);
    ctx.fill();
    ctx.fillStyle = STATUS_COLOR[a.status];
    ctx.beginPath();
    ctx.arc(pad + dot / 2, h / 2, dot / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#e8ebf2";
    ctx.textBaseline = "middle";
    ctx.fillText(text, pad + dot + 5 * scale, h / 2 + scale);

    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    e.label.material.map?.dispose();
    e.label.material.map = texture;
    e.label.material.needsUpdate = true;
    e.labelAspect = w / h;
  }

  // ── the room around them ───────────────────────────────────────────────────

  #board(state: OfficeState, office: Office3D): void {
    if (!office.board) return this.#dropBoard();
    const online = state.actors.filter((a) => a.status !== "offline").length;
    const agents = state.actors.filter((a) => a.actor.kind === "agent" && a.status !== "offline").length;
    const line = `${online} online · ${agents} agents · ${state.pullRequests.length} PRs · ${state.issues.length} issues`;
    const key = `${state.office.id}|${line}|${office.board.x}|${office.board.w}`;
    if (key === this.#boardKey && this.#boardMesh) return;
    this.#dropBoard();
    this.#boardKey = key;

    const px = 96;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(office.board.w * px);
    canvas.height = Math.round(office.board.h * px);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#f3f4f6";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#111318";
    ctx.textBaseline = "middle";
    ctx.font = `700 ${px * 0.3}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillText(fit(ctx, state.office.id, canvas.width - px * 0.5), px * 0.25, canvas.height * 0.33);
    ctx.fillStyle = "#4b5563";
    ctx.font = `500 ${px * 0.2}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillText(fit(ctx, line, canvas.width - px * 0.5), px * 0.25, canvas.height * 0.72);

    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    const mesh = new Mesh(new PlaneGeometry(office.board.w, office.board.h), new MeshBasicMaterial({ map: texture }));
    mesh.position.set(office.board.x, office.board.y, office.board.z);
    this.#scene.add(mesh);
    this.#boardMesh = mesh;
  }

  #dropBoard(): void {
    const mesh = this.#boardMesh;
    if (!mesh) return;
    mesh.material.map?.dispose();
    mesh.material.dispose();
    mesh.geometry.dispose();
    mesh.removeFromParent();
    this.#boardMesh = null;
  }

  #light(layout: Layout): void {
    const cx = layout.cols / 2;
    const cz = layout.rows / 2;
    const reach = Math.hypot(layout.cols, layout.rows) / 2 + 2;
    this.#sun.position.set(cx - reach * 0.55, reach * 1.5, cz + reach * 0.75);
    this.#sun.target.position.set(cx, 0, cz);
    const cam = this.#sun.shadow.camera;
    cam.left = -reach;
    cam.right = reach;
    cam.top = reach;
    cam.bottom = -reach;
    cam.near = 0.5;
    cam.far = reach * 4;
    cam.updateProjectionMatrix();
  }

  #burst(x: number, y: number, z: number): void {
    for (let i = 0; i < CONFETTI_PIECES; i++) {
      const material = new MeshBasicMaterial({ color: CONFETTI_COLORS[i % CONFETTI_COLORS.length]!, transparent: true });
      const mesh = new Mesh(this.#confettiGeometry, material);
      mesh.position.set(x, y, z);
      mesh.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
      this.#fx.add(mesh);
      this.#confetti.push({ mesh, piece: launch(Math.random), spin: new Vector3(Math.random() * 8 - 4, Math.random() * 8 - 4, Math.random() * 8 - 4) });
    }
  }

  // ── every frame ────────────────────────────────────────────────────────────

  #tick(dt: number): void {
    this.#t += dt;
    const layout = this.#layout;

    // A label keeps its size on screen while the camera zooms, within limits: it is
    // text, and text that shrinks with the room stops being read.
    const labelHeight = Math.max(0.3, Math.min(1.1, ((this.#camera.top - this.#camera.bottom) / this.#camera.zoom) * 0.032));
    for (const e of this.#entities.values()) {
      // Spend the frame's distance along the route, through as many corners as it
      // reaches: a frame can be long (a tab coming back from the background).
      const moving = e.route.length > 0;
      const p = e.holder.position;
      for (let budget = WALK_SPEED * dt; budget > 0 && e.route.length > 0; ) {
        const next = e.route[0]!;
        const dx = next.x - p.x;
        const dz = next.z - p.z;
        const distance = Math.hypot(dx, dz);
        if (distance > 1e-6) e.yaw = Math.atan2(dx, dz);
        if (distance <= budget) {
          p.x = next.x;
          p.z = next.z;
          e.route.shift();
          budget -= distance;
        } else {
          p.x += (dx / distance) * budget;
          p.z += (dz / distance) * budget;
          budget = 0;
        }
      }
      if (!moving && e.seat) e.yaw = e.seat.yaw;
      // Turn the short way round.
      const turn = Math.atan2(Math.sin(e.yaw - e.holder.rotation.y), Math.cos(e.yaw - e.holder.rotation.y));
      e.holder.rotation.y += turn * Math.min(1, dt * TURN_SPEED);

      e.label.scale.set(e.labelAspect * labelHeight, labelHeight, 1);
      if (e.character) {
        e.character.setPose(poseFor(e.state.status, { moving, seated: !moving && e.seat !== null }));
        e.character.update(dt);
      }
    }

    // Re-evaluate targets every few seconds so idle people drift to the lounge and back.
    this.#wander += dt;
    if (this.#wander > 4 && this.#state && layout) {
      this.#wander = 0;
      const targets = resolveTargets(this.#state, layout, Math.floor(this.#t / 20));
      for (const e of this.#entities.values()) {
        const target = targets.get(e.state.actor.id);
        if (target && e.route.length === 0 && e.state.status !== "offline") this.#head(e, target, layout);
      }
    }

    const pieceSize = confettiSize((this.#camera.top - this.#camera.bottom) / this.#camera.zoom);
    for (let i = this.#confetti.length - 1; i >= 0; i--) {
      const c = this.#confetti[i]!;
      const p = c.mesh.position;
      p.y = fall(c.piece, p.y, dt);
      p.x += c.piece.vx * dt;
      p.z += c.piece.vz * dt;
      if (p.y > 0) {
        c.mesh.rotation.x += c.spin.x * dt;
        c.mesh.rotation.y += c.spin.y * dt;
        c.mesh.rotation.z += c.spin.z * dt;
      }
      c.mesh.scale.setScalar(pieceSize);
      (c.mesh.material as MeshBasicMaterial).opacity = opacityOf(c.piece);
      if (c.piece.life <= 0) {
        (c.mesh.material as MeshBasicMaterial).dispose();
        c.mesh.removeFromParent();
        this.#confetti.splice(i, 1);
      }
    }

    if (this.#office) {
      if (this.#flash > 0) {
        this.#flash = Math.max(0, this.#flash - dt);
        this.#office.setLampLevel(Math.floor(this.#flash * 8) % 2 ? 0.1 : 1);
      } else if (this.#state?.defaultBranchCi === "running") {
        this.#office.setLampLevel(0.65 + Math.sin(this.#t * 5) * 0.35);
      } else this.#office.setLampLevel(1);
    }
  }

  // ── camera and pointer ─────────────────────────────────────────────────────

  #resize(): void {
    const host = this.#host;
    if (!host || !this.#renderer) return;
    const w = Math.max(1, host.clientWidth);
    const h = Math.max(1, host.clientHeight);
    this.#renderer.setSize(w, h);
    const aspect = w / h;
    const half = this.#camera.top;
    this.#camera.left = -half * aspect;
    this.#camera.right = half * aspect;
    this.#camera.updateProjectionMatrix();
    if (!this.#cameraTouched) this.#frame();
  }

  /** Look at the whole building from the front, a little to one side, from above. */
  #frame(): void {
    const layout = this.#layout;
    const host = this.#host;
    if (!layout || !host || !this.#controls) return;
    const aspect = Math.max(0.1, host.clientWidth / Math.max(1, host.clientHeight));
    const yaw = 0.6;
    const pitch = 0.66;
    const centre = new Vector3(layout.cols / 2, 0, layout.rows / 2);
    const direction = new Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    this.#camera.position.copy(centre).addScaledVector(direction, 120);
    this.#controls.target.copy(centre);

    // What the building measures on screen from there, with room for labels above.
    const across = layout.cols * Math.cos(yaw) + layout.rows * Math.sin(yaw);
    const up = (layout.cols * Math.sin(yaw) + layout.rows * Math.cos(yaw)) * Math.sin(pitch) + (WALL_HEIGHT + 1.2) * Math.cos(pitch);
    const half = (Math.max(across / aspect, up) / 2) * 1.06;
    this.#camera.top = half;
    this.#camera.bottom = -half;
    this.#camera.left = -half * aspect;
    this.#camera.right = half * aspect;
    this.#camera.zoom = 1;
    this.#camera.updateProjectionMatrix();
    this.#controls.update();
  }

  #listen(canvas: HTMLCanvasElement): void {
    const raycaster = new Raycaster();
    const pointer = new Vector2();
    let down: { x: number; y: number } | null = null;

    const pick = (event: PointerEvent): Entity | undefined => {
      const rect = canvas.getBoundingClientRect();
      pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(pointer, this.#camera);
      for (const hit of raycaster.intersectObjects(this.#actors.children, true)) {
        const id = actorOf(hit.object);
        const e = id ? this.#entities.get(id) : undefined;
        if (e && e.holder.visible) return e;
      }
      return undefined;
    };

    const move = (event: PointerEvent): void => {
      const tip = this.#tooltip;
      if (!tip || !this.#host) return;
      const e = down ? undefined : pick(event);
      const html = e ? (this.#opts.tooltip ?? defaultTooltip)(e.state) : "";
      canvas.style.cursor = e ? "pointer" : "grab";
      if (!html) {
        tip.style.display = "none";
        return;
      }
      const rect = this.#host.getBoundingClientRect();
      tip.innerHTML = html;
      tip.style.display = "block";
      tip.style.left = `${Math.min(event.clientX - rect.left + 14, rect.width - 270)}px`;
      tip.style.top = `${event.clientY - rect.top + 14}px`;
    };
    const press = (event: PointerEvent): void => {
      down = { x: event.clientX, y: event.clientY };
    };
    const release = (event: PointerEvent): void => {
      const start = down;
      down = null;
      if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_SLOP) return;
      const e = pick(event);
      if (e) this.#opts.onActorClick?.(e.state);
    };
    const leave = (): void => {
      if (this.#tooltip) this.#tooltip.style.display = "none";
    };

    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerdown", press);
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointerleave", leave);
    this.#cleanup.push(() => {
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerdown", press);
      canvas.removeEventListener("pointerup", release);
      canvas.removeEventListener("pointerleave", leave);
    });
  }
}

function fit(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  if (ctx.measureText(text).width <= width) return text;
  let cut = text;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > width) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** The same key as the flat renderer: the plan changes when who needs a desk does. */
function layoutKey(s: OfficeState): string {
  return s.actors.map((a) => `${a.actor.id}:${a.status === "offline" ? 0 : 1}`).sort().join("|") + "#" + s.rooms.map((r) => r.id).join("|");
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function defaultTooltip(a: ActorState): string {
  const name = esc(a.actor.name ?? a.actor.id);
  const kind = a.actor.kind === "agent" ? ` <span style="color:#c084fc">${esc(a.actor.agent?.provider ?? "agent")}</span>` : "";
  const detail = a.detail ? `<div style="color:#9aa3b5">${esc(a.detail)}</div>` : "";
  const trail = a.agentTrail?.length
    ? `<div style="margin-top:4px;color:#9aa3b5">${a.agentTrail.slice(-4).map((c) => `› ${esc(c.tool)} ${esc(c.target ?? "")}`).join("<br>")}</div>`
    : "";
  return `<b>${name}</b>${kind}<div>${esc(a.status)}</div>${detail}${trail}`;
}
