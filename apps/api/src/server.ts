/**
 * Entry point. Reads configuration from the environment and listens.
 *
 *   WEBHOOK_SECRET            required — the GitHub App webhook secret
 *   DATABASE_URL              Postgres connection string; without it the store is in-memory
 *   DATABASE_SSL              require | no-verify | disable (default: whatever the URL says)
 *   DATABASE_POOL_MAX         max pooled connections (default: pg's own default, 10)
 *   EVENT_RETENTION_DAYS      how long applied event ids are kept (default 7)
 *   ACCESS_TTL_MS             repo-read cache TTL (default 60000)
 *   GITHUB_API_URL            default https://api.github.com
 *   GITHUB_WEB_URL            default https://github.com (where the browser is sent)
 *   PORT                      default 8787
 *   HOST                      default 0.0.0.0
 *   LOG_LEVEL                 debug | info | warn | error | silent (default info)
 *   RESYNC_INTERVAL_MS        how often every office is rebuilt from the REST API as the
 *                             App (default 6h). 0 turns it off. Needs the App identity
 *                             and Postgres; without either it does not start.
 *   RESYNC_HOURS              how far back a resync looks (default 72)
 *   BACKFILL_INTERVAL_MS      how often one office takes a step back through its own
 *                             history (default 60000). 0 turns it off. Needs the App
 *                             identity and Postgres, like the resync.
 *   BACKFILL_BUDGET           API requests one step may spend (default 12)
 *   AGENT_TOKEN_TTL_DAYS      how long a minted agent token lives (default 90)
 *   AGENT_EVENTS_PER_MINUTE   events one agent token may send per minute (default 120)
 *
 * Sign-in and the App identity are optional. Set them and `/auth/...` comes alive;
 * leave them unset and the service behaves exactly as before, with every caller
 * presenting its own token.
 *
 *   PUBLIC_BASE_URL           our own public origin, e.g. https://repofloor.example
 *   GITHUB_CLIENT_ID          the App's OAuth client id
 *   GITHUB_CLIENT_SECRET      the App's OAuth client secret
 *   SESSION_SECRET            signs the session cookie; rotating it signs everyone out
 *   SESSION_TTL_MS            session lifetime (default 12h)
 *   GITHUB_APP_ID             the App id, for minting installation tokens
 *   GITHUB_APP_PRIVATE_KEY    the App's private key, PEM (\n escapes accepted)
 *   GITHUB_APP_PRIVATE_KEY_PATH  … or a path to read it from
 *   GITHUB_APP_SLUG           the App's slug, for the /auth/install link
 */

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createApp } from "./app.js";
import { GitHubRepoAccess } from "./access.js";
import { GitHubAgentAccess } from "./agent-access.js";
import { InMemoryAgentTokenStore, PostgresAgentTokenStore, type AgentTokenStore } from "./agent-tokens.js";
import { GitHubAppAuth } from "./app-auth.js";
import { createPool, migrate, type PoolOptions } from "./db.js";
import { createLogger, errorFields, levelFromEnv } from "./log.js";
import {
  InMemoryInstallationStore,
  PostgresInstallationStore,
  type InstallationStore,
} from "./installations.js";
import { GitHubOAuth } from "./oauth.js";
import { NoopEventPublisher, type EventPublisher } from "./publisher.js";
import { PostgresEventPublisher } from "./publisher-postgres.js";
import { scheduleResync, DEFAULT_RESYNC_INTERVAL_MS, type ResyncSchedule } from "./resync.js";
import {
  scheduleBackfill,
  InMemoryBackfillStore,
  PostgresBackfillStore,
  DEFAULT_BACKFILL_INTERVAL_MS,
  type BackfillSchedule,
  type BackfillStore,
} from "./backfill.js";
import { InMemorySessionStore } from "./session.js";
import { SignIn } from "./sign-in.js";
import { InMemoryOfficeStore, type OfficeStore } from "./store.js";
import { PostgresOfficeStore } from "./store-postgres.js";

const log = createLogger({ level: levelFromEnv(process.env["LOG_LEVEL"]), base: { service: "api" } });

const secret = process.env["WEBHOOK_SECRET"];
if (!secret) {
  log.error("WEBHOOK_SECRET is not set; refusing to start, unsigned deliveries cannot be trusted");
  process.exit(1);
}

const port = Number(process.env["PORT"] ?? 8787);
const host = process.env["HOST"] ?? "0.0.0.0";
const databaseUrl = process.env["DATABASE_URL"];
const apiUrl = process.env["GITHUB_API_URL"];

/** Hourly, so the applied-event ledger cannot grow forever. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

let store: OfficeStore;
let installations: InstallationStore;
/**
 * Without Postgres there is nobody to notify: apps/realtime listens on the database.
 * The noop keeps that honest rather than pretending an in-memory run has fan-out.
 */
let publisher: EventPublisher = new NoopEventPublisher();
let backfills: BackfillStore = new InMemoryBackfillStore();
let agentTokens: AgentTokenStore = new InMemoryAgentTokenStore();
let close: () => Promise<void> = async () => {};

if (databaseUrl) {
  const poolOptions: PoolOptions = {};
  const ssl = process.env["DATABASE_SSL"];
  if (ssl === "require" || ssl === "no-verify" || ssl === "disable") poolOptions.ssl = ssl;
  const max = Number(process.env["DATABASE_POOL_MAX"]);
  if (Number.isFinite(max) && max > 0) poolOptions.max = max;

  const pool = await createPool(databaseUrl, poolOptions);
  try {
    const applied = await migrate(pool);
    if (applied.length > 0) log.info("migrations applied", { migrations: applied });
    else log.info("schema up to date");
  } catch (err) {
    // Starting without the schema would mean dropping deliveries, so refuse instead.
    log.error("could not reach DATABASE_URL or apply migrations", errorFields(err));
    await pool.end().catch(() => {});
    process.exit(1);
  }

  const retention = Number(process.env["EVENT_RETENTION_DAYS"]);
  const pg = new PostgresOfficeStore(pool, {
    ...(Number.isFinite(retention) && retention > 0 ? { eventRetentionDays: retention } : {}),
  });
  store = pg;
  installations = new PostgresInstallationStore(pool);
  publisher = new PostgresEventPublisher(pool, { logger: log });
  backfills = new PostgresBackfillStore(pool);
  agentTokens = new PostgresAgentTokenStore(pool);

  const prune = (): void => {
    pg.pruneDeliveries()
      .then((n) => n > 0 && log.info("pruned applied event ids", { pruned: n }))
      .catch((err: unknown) => log.error("prune failed", errorFields(err)));
  };
  prune();
  const timer = setInterval(prune, PRUNE_INTERVAL_MS);
  timer.unref();
  close = async () => {
    clearInterval(timer);
    await pool.end();
  };
} else {
  store = new InMemoryOfficeStore();
  installations = new InMemoryInstallationStore();
}

/**
 * The App identity: what lets the service act as the App rather than as a caller.
 * Optional, and only used for installations — never for authorizing a read.
 */
const appAuth = buildAppAuth();
const signIn = buildSignIn();

const ttl = Number(process.env["ACCESS_TTL_MS"]);
const accessTtl = Number.isFinite(ttl) && ttl > 0 ? { ttlMs: ttl } : {};
const agentTtlDays = Number(process.env["AGENT_TOKEN_TTL_DAYS"]);
const agentRate = Number(process.env["AGENT_EVENTS_PER_MINUTE"]);
const app = createApp({
  webhookSecret: secret,
  store,
  publisher,
  installations,
  ...(signIn ? { signIn } : {}),
  // The write check asks GitHub as the App (ADR 0004), so without the App identity
  // there is no honest way to accept an agent event and the routes answer 501.
  ...(appAuth
    ? {
        agents: {
          tokens: agentTokens,
          access: new GitHubAgentAccess({ appAuth, installations, ...(apiUrl ? { apiUrl } : {}), ...accessTtl }),
          ...(Number.isFinite(agentTtlDays) && agentTtlDays > 0
            ? { tokenTtlMs: agentTtlDays * 24 * 60 * 60 * 1000 }
            : {}),
          ...(Number.isFinite(agentRate) && agentRate > 0 ? { eventsPerMinute: agentRate } : {}),
        },
      }
    : {}),
  logger: log,
  access: new GitHubRepoAccess({
    ...(apiUrl ? { apiUrl } : {}),
    ...accessTtl,
  }),
});
/**
 * Periodic resync (2D-3). Webhooks are a stream and streams have gaps; this is what
 * closes them. It needs the App identity to mint installation tokens and a real store
 * to have offices worth rebuilding, so it simply does not start without both.
 */
let resync: ResyncSchedule | undefined;
const resyncInterval = Number(process.env["RESYNC_INTERVAL_MS"] ?? DEFAULT_RESYNC_INTERVAL_MS);
if (appAuth && databaseUrl && Number.isFinite(resyncInterval) && resyncInterval > 0) {
  const resyncHours = Number(process.env["RESYNC_HOURS"]);
  resync = scheduleResync(
    {
      store,
      publisher,
      installations,
      appAuth,
      logger: log,
      ...(apiUrl ? { apiUrl } : {}),
      ...(Number.isFinite(resyncHours) && resyncHours > 0 ? { hours: resyncHours } : {}),
    },
    resyncInterval,
  );
  log.info("periodic resync scheduled", { intervalMs: resyncInterval });
} else if (resyncInterval > 0) {
  log.info("periodic resync off", {
    reason: !appAuth ? "no App identity" : !databaseUrl ? "in-memory store" : "disabled",
  });
}

/**
 * The backfill (2.5-H4). Reaches backwards to the first commit so an office can be
 * replayed from the beginning, one bounded step at a time. Same preconditions as the
 * resync, and the same reason: it needs to act as the App and have somewhere to put
 * what it finds.
 */
let backfill: BackfillSchedule | undefined;
const backfillInterval = Number(process.env["BACKFILL_INTERVAL_MS"] ?? DEFAULT_BACKFILL_INTERVAL_MS);
if (appAuth && databaseUrl && Number.isFinite(backfillInterval) && backfillInterval > 0) {
  const backfillBudget = Number(process.env["BACKFILL_BUDGET"]);
  backfill = scheduleBackfill(
    {
      store,
      backfills,
      installations,
      appAuth,
      logger: log,
      ...(apiUrl ? { apiUrl } : {}),
      ...(Number.isFinite(backfillBudget) && backfillBudget > 0 ? { budget: backfillBudget } : {}),
    },
    backfillInterval,
  );
  log.info("backfill scheduled", { intervalMs: backfillInterval });
}

const server = createServer(app.handler);

server.listen(port, host, () => {
  // One line with the whole shape of this process: which optional halves are on is
  // the first thing anyone asks when a deployment behaves unlike another.
  log.info("listening", {
    url: `http://${host}:${port}`,
    store: databaseUrl ? "postgres" : "memory",
    fanOut: databaseUrl ? "postgres notify" : "none",
    signIn: signIn ? "enabled" : "disabled",
    ...(signIn ? { callbackUrl: signIn.redirectUri } : {}),
    appIdentity: appAuth ? "configured" : "absent",
    agents: appAuth ? "enabled" : "disabled",
  });
  if (!databaseUrl) log.warn("in-memory store: snapshots are lost on restart; set DATABASE_URL for Postgres");
  if (!appAuth) log.warn("no App identity (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY): installations go unrecorded");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log.info("shutting down", { signal });
    resync?.stop();
    backfill?.stop();
    server.close(() => {
      close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  });
}

function buildAppAuth(): GitHubAppAuth | undefined {
  const appId = process.env["GITHUB_APP_ID"];
  const keyPath = process.env["GITHUB_APP_PRIVATE_KEY_PATH"];
  let privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];

  if (!privateKey && keyPath) {
    try {
      privateKey = readFileSync(keyPath, "utf8");
    } catch (err) {
      log.error("could not read GITHUB_APP_PRIVATE_KEY_PATH", { path: keyPath, ...errorFields(err) });
      process.exit(1);
    }
  }

  if (!appId && !privateKey) return undefined;
  if (!appId || !privateKey) {
    // Half-configured is a mistake, not a mode: say so instead of silently running
    // without an App identity.
    log.error("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY (or _PATH) must be set together");
    process.exit(1);
  }

  return new GitHubAppAuth({ appId, privateKey, ...(apiUrl ? { apiUrl } : {}) });
}

function buildSignIn(): SignIn | undefined {
  const clientId = process.env["GITHUB_CLIENT_ID"];
  const clientSecret = process.env["GITHUB_CLIENT_SECRET"];
  const cookieSecret = process.env["SESSION_SECRET"];
  const baseUrl = process.env["PUBLIC_BASE_URL"];

  if (!clientId && !clientSecret && !cookieSecret && !baseUrl) return undefined;

  const missing = [
    ["GITHUB_CLIENT_ID", clientId],
    ["GITHUB_CLIENT_SECRET", clientSecret],
    ["SESSION_SECRET", cookieSecret],
    ["PUBLIC_BASE_URL", baseUrl],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0 || !clientId || !clientSecret || !cookieSecret || !baseUrl) {
    log.error("sign-in is partly configured; set all four or none", { missing });
    process.exit(1);
  }

  if (!baseUrl.startsWith("https://") && !baseUrl.startsWith("http://localhost")) {
    // The session cookie can only be Secure over https, so anything else in production
    // would send it in clear.
    log.warn("PUBLIC_BASE_URL is not https: the session cookie will not be Secure", { baseUrl });
  }

  const sessionTtl = Number(process.env["SESSION_TTL_MS"]);
  const sessions = new InMemorySessionStore(
    Number.isFinite(sessionTtl) && sessionTtl > 0 ? { ttlMs: sessionTtl } : {},
  );

  return new SignIn({
    oauth: new GitHubOAuth({
      clientId,
      clientSecret,
      ...(apiUrl ? { apiUrl } : {}),
      ...(process.env["GITHUB_WEB_URL"] ? { webUrl: process.env["GITHUB_WEB_URL"] } : {}),
    }),
    sessions,
    cookieSecret,
    baseUrl,
    ...(appAuth ? { appAuth } : {}),
    installations,
    ...(process.env["GITHUB_APP_SLUG"] ? { appSlug: process.env["GITHUB_APP_SLUG"] } : {}),
    ...(Number.isFinite(sessionTtl) && sessionTtl > 0 ? { cookieMaxAge: Math.floor(sessionTtl / 1000) } : {}),
  });
}
