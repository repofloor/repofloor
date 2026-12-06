/**
 * Webhook → OfficeEvent[] → OfficeState.
 *
 * The conversion itself is `githubToEvents` from `@repofloor/reducer`, and the state
 * change is `reduce` — the same pure functions the Lite action and the browser run.
 * This file only wires them to storage and publishing.
 */

import {
  emptyOfficeState,
  type Actor,
  type Building,
  type Office,
  type OfficeEvent,
  type OfficeState,
} from "@repofloor/protocol";
import { githubToEvents, reduce, type GithubWebhook } from "@repofloor/reducer";
import { withOfficeTransaction, type OfficeStore } from "./store.js";
import type { EventPublisher } from "./publisher.js";
import { KeyedQueue } from "./serialize.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * The `repository` block of any repo-scoped webhook identifies both the office and the
 * building it belongs to. Returns undefined for payloads without one (`ping`,
 * org-level events), which the caller treats as "nothing to ingest".
 */
export function officeFromPayload(payload: Obj): { building: Building; office: Office } | undefined {
  const repo = obj(payload["repository"]);
  const fullName = str(repo["full_name"]);
  const owner = obj(repo["owner"]);
  const ownerLogin = str(owner["login"]) || fullName.split("/")[0] || "";
  if (!fullName || !ownerLogin) return undefined;

  const ownerAvatar = str(owner["avatar_url"]);
  const building: Building = {
    id: ownerLogin,
    name: ownerLogin,
    kind: str(owner["type"]) === "Organization" ? "organization" : "user",
    ...(ownerAvatar ? { avatarUrl: ownerAvatar } : {}),
  };

  const description = str(repo["description"]);
  const defaultBranch = str(repo["default_branch"]);
  const office: Office = {
    id: fullName,
    buildingId: ownerLogin,
    name: str(repo["name"]) || fullName,
    ...(description ? { description } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(typeof repo["private"] === "boolean" ? { private: repo["private"] } : {}),
  };

  return { building, office };
}

export interface IngestResult {
  /** "owner/repo", or undefined when the delivery carried no repository. */
  officeId?: string;
  /** Events the webhook produced. */
  events: OfficeEvent[];
  /** Events actually applied — the rest were duplicate deliveries. */
  applied: OfficeEvent[];
  /** The snapshot after applying, when anything was applied. */
  state?: OfficeState;
}

export interface IngestDeps {
  store: OfficeStore;
  publisher: EventPublisher;
  /** Serializes deliveries per office; one per store is created on demand. */
  queue?: KeyedQueue;
}

/**
 * The queue belongs to the store it protects, so a direct `ingestWebhook` call is as
 * safe as one through the HTTP handler and two stores never block each other.
 */
const queues = new WeakMap<OfficeStore, KeyedQueue>();

function queueFor(store: OfficeStore): KeyedQueue {
  let queue = queues.get(store);
  if (!queue) {
    queue = new KeyedQueue();
    queues.set(store, queue);
  }
  return queue;
}

/**
 * Convert one verified delivery, apply it to the office snapshot and publish.
 * Re-deliveries are dropped: event ids are derived from the delivery id, so applying
 * the same delivery twice is a no-op. Deliveries for the same office are serialized.
 */
export async function ingestWebhook(hook: GithubWebhook, deps: IngestDeps): Promise<IngestResult> {
  const payload = obj(hook.payload);
  const identity = officeFromPayload(payload);
  if (!identity) return { events: [], applied: [] };

  // One office is written by one delivery at a time: the loop below reads a snapshot
  // and writes it back, so overlapping deliveries would lose each other's events.
  const queue = deps.queue ?? queueFor(deps.store);
  return queue.run(identity.office.id, () => applyDelivery(hook, identity, deps));
}

async function applyDelivery(
  hook: GithubWebhook,
  identity: { building: Building; office: Office },
  deps: IngestDeps,
): Promise<IngestResult> {
  const { building, office } = identity;
  const events = githubToEvents(hook);
  if (events.length === 0) return { officeId: office.id, events, applied: [] };

  // Marking an event delivered and saving the snapshot it produced are one unit of
  // work. Split, a crash in between leaves the ledger saying "applied" and the
  // snapshot never having seen it — the event is then lost for good, because the
  // re-delivery is deduped away.
  const { applied, state } = await withOfficeTransaction(deps.store, office.id, async (store) => {
    const loaded = (await store.load(office.id)) ?? emptyOfficeState(building, office, "full");
    // Repo metadata (description, default branch, visibility) can change between
    // deliveries; the newest payload wins.
    return commitEvents(store, office.id, { ...loaded, building, office }, events);
  });

  if (applied.length === 0) return { officeId: office.id, events, applied, state };

  // After the commit, never inside it: a publish is not rolled back, and a transaction
  // that has not landed yet must not be announced.
  await deps.publisher.publish({ officeId: office.id, events: applied, state });
  return { officeId: office.id, events, applied, state };
}

/**
 * Apply the events nobody has applied yet and write the result. Runs inside the
 * office's transaction; shared by every way an event can arrive, so a webhook and an
 * agent event cannot come to differ in what "applied" means.
 */
async function commitEvents(
  store: OfficeStore,
  officeId: string,
  from: OfficeState,
  events: OfficeEvent[],
): Promise<{ applied: OfficeEvent[]; state: OfficeState }> {
  const applied: OfficeEvent[] = [];
  let state = from;

  for (const event of events) {
    if (!(await store.markDelivered(event.id))) continue;
    state = reduce(state, event);
    applied.push(event);
  }

  if (applied.length > 0) {
    await store.save(officeId, state);
    // The history and the snapshot it produced land together or not at all — they
    // are the same fact written twice, and a snapshot its own events cannot
    // reproduce would make every replay disagree with the live view (ADR 0003).
    await store.appendEvents(officeId, applied);
  }
  return { applied, state };
}

export interface AgentIngest {
  officeId: string;
  /** The robot these events belong to, with its provider and owner. */
  actor: Actor;
  events: OfficeEvent[];
}

/**
 * Events from a coding agent (ADR 0004), through the same reduce → save → append →
 * publish path as a delivery. Returns undefined when the office is unknown: an agent
 * event never creates an office, only a signed GitHub delivery does.
 */
export async function ingestAgentEvents(input: AgentIngest, deps: IngestDeps): Promise<IngestResult | undefined> {
  const { officeId, actor } = input;
  const first = input.events[0];
  if (!first) return { officeId, events: [], applied: [] };

  const queue = deps.queue ?? queueFor(deps.store);
  return queue.run(officeId, async () => {
    const result = await withOfficeTransaction(deps.store, officeId, async (store) => {
      const loaded = await store.load(officeId);
      if (!loaded) return undefined;

      // The reducer seats an unknown `agent:` id as a robot, but only an upsert says
      // whose it is and which provider. Sent when that is missing or has changed, with
      // an id derived from the event, so a retried request dedups it too.
      const known = loaded.actors.find((a) => a.actor.id === actor.id)?.actor;
      const introduced =
        known?.agent?.provider === actor.agent?.provider && known?.agent?.ownerId === actor.agent?.ownerId;
      const events: OfficeEvent[] = introduced
        ? input.events
        : [{ id: `${first.id}:actor`, at: first.at, officeId, type: "actor.upsert", actor }, ...input.events];

      return { events, ...(await commitEvents(store, officeId, loaded, events)) };
    });

    if (!result) return undefined;
    const { events, applied, state } = result;
    if (applied.length > 0) await deps.publisher.publish({ officeId, events: applied, state });
    return { officeId, events, applied, state };
  });
}
