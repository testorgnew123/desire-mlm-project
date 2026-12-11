// Plot status to the 3D showroom websites (PROGRESS.md decision log, 2026-12-11).
//
// A showroom is a public 3D site for one project that colours each plot by its
// sale status. After anything that changes a plot's status has committed -- a
// hold, a release, a booking confirmed or cancelled, a block, an unblock -- the
// project's whole plot list is POSTed to its showroom, and the hold-expiry job
// (/api/jobs/holds/expire) posts every linked project again. A push carries the
// full picture, so one that fails is repaired by the next, and the showroom
// ignores a push older than the last one it applied (generatedAt).
//
// It costs no function invocation of its own: the push runs in the request that
// changed the plot, after the response has gone (Next's `after()`, registered in
// apps/web/instrumentation.ts), so nobody waits for the showroom.
//
// SHOWROOM_LINKS links projects to showrooms, by project code:
//   {"<PROJECT_CODE>": {"url": "https://<site>/api/crm/plots", "secret": "<32+ chars>"}}
// Set it in Netlify's PRODUCTION deploy context only: a deploy preview runs on a
// branched copy of the database and must never push to a live showroom.
import type { PrismaClient } from "@desire/db";
import { getUnitDeltas } from "./units";

const PUSH_TIMEOUT_MS = 5_000;
const MIN_SECRET_LENGTH = 32;

export interface ShowroomLink {
  url: string;
  secret: string;
}

let cached: { raw: string | undefined; links: Map<string, ShowroomLink> } | undefined;

/** Project code -> its showroom, from SHOWROOM_LINKS. Anything invalid links
 *  nothing and says why once; the secret is never logged. */
export function showroomLinks(): Map<string, ShowroomLink> {
  const raw = process.env.SHOWROOM_LINKS;
  if (cached && cached.raw === raw) return cached.links;
  const links = new Map<string, ShowroomLink>();
  cached = { raw, links };
  if (!raw?.trim()) return links;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected an object keyed by project code");
    for (const [code, value] of Object.entries(parsed)) {
      const { url, secret } = (value ?? {}) as Partial<ShowroomLink>;
      const target = new URL(String(url));
      const local = target.hostname === "localhost" || target.hostname === "127.0.0.1";
      // The secret travels in a header, so only a local test showroom may use plain http.
      if (target.protocol !== "https:" && !(local && target.protocol === "http:")) {
        throw new Error(`${code}: url must be https`);
      }
      if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
        throw new Error(`${code}: secret must be ${MIN_SECRET_LENGTH}+ characters`);
      }
      links.set(code, { url: target.toString(), secret });
    }
  } catch (error) {
    links.clear();
    console.error(`SHOWROOM_LINKS is invalid, so no showroom is linked: ${error instanceof Error ? error.message : String(error)}`);
  }
  return links;
}

/** Runs a piece of work once the response has gone (Next's `after()`). */
export type ShowroomPushScheduler = (task: () => Promise<void>) => void;

// On globalThis, not in a module variable: the host registers the scheduler from
// instrumentation.ts, which is bundled apart from the route handlers and server
// actions, and all of them must see the same one (as booking-mail.ts does).
const globals = globalThis as unknown as { __desireShowroomPushScheduler?: ShowroomPushScheduler };

/** Registered by apps/web/instrumentation.ts. Without one, a push is sent and
 *  awaited at once (scripts, tests). */
export function setShowroomPushScheduler(scheduler: ShowroomPushScheduler | null): void {
  globals.__desireShowroomPushScheduler = scheduler ?? undefined;
}

// Plots whose project needs a push. Blocking 30 plots queues 30 times in one
// request: the first flush takes all of them and the others find nothing to do.
const pending = new Set<string>();

/** Queues a push of the plot's project to its showroom, if it has one. Call it
 *  once the transaction that changed the plot's status has committed. Never throws. */
export async function queueShowroomPush(db: PrismaClient, params: { unitId: string }): Promise<void> {
  if (showroomLinks().size === 0) return;
  pending.add(params.unitId);
  const scheduler = globals.__desireShowroomPushScheduler;
  if (scheduler) {
    try {
      scheduler(() => flush(db));
      return;
    } catch {
      // Not inside a request (a script, a job runner): there is no response to
      // come after, so push here and now.
    }
  }
  await flush(db);
}

async function flush(db: PrismaClient): Promise<void> {
  // Take the queue BEFORE reading anything. Every change queued so far has
  // committed, so the read below includes it; a change committed later queues
  // its own flush.
  const unitIds = [...pending];
  pending.clear();
  if (unitIds.length === 0) return;
  try {
    const units = await db.unit.findMany({
      where: { id: { in: unitIds }, project: { code: { in: [...showroomLinks().keys()] } } },
      select: { project: { select: { id: true, code: true } } },
    });
    const projects = new Map(units.map((unit) => [unit.project.id, unit.project]));
    await Promise.all([...projects.values()].map((project) => pushProject(db, project)));
  } catch (error) {
    console.error(`showroom push failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Pushes every linked project now and waits for the answers: the hold-expiry
 *  job's reconcile, which also carries holds that lapsed. Never throws. */
export async function pushAllShowrooms(db: PrismaClient): Promise<void> {
  const links = showroomLinks();
  if (links.size === 0) return;
  try {
    const projects = await db.project.findMany({
      where: { code: { in: [...links.keys()] } },
      select: { id: true, code: true },
    });
    await Promise.all(projects.map((project) => pushProject(db, project)));
  } catch (error) {
    console.error(`showroom push failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function pushProject(db: PrismaClient, project: { id: string; code: string }): Promise<void> {
  const link = showroomLinks().get(project.code);
  if (!link) return;
  // Without `since`, getUnitDeltas returns every plot, with a lapsed but not yet
  // swept hold already AVAILABLE, and its serverTime is taken before the read.
  const { units, serverTime } = await getUnitDeltas(db, { projectId: project.id });
  const body = JSON.stringify({
    project: project.code,
    generatedAt: serverTime.toISOString(),
    plots: units.map((unit) => ({ no: unit.unitNumber, status: unit.status })),
  });
  try {
    const res = await fetch(link.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${link.secret}` },
      body,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      console.error(`showroom push for ${project.code}: HTTP ${res.status} ${detail}`);
    }
  } catch (error) {
    console.error(`showroom push for ${project.code} failed: ${error instanceof Error ? error.name : String(error)}`);
  }
}
