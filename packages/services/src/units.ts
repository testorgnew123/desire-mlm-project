// Unit status transitions, blocking, and the delta read that backs the live
// inventory board. Hold-specific operations live in holds.ts.
import type { PrismaClient, Prisma, UnitStatus } from "@desire/db";
import { writeAuditLog, type AuditContext } from "./audit";
import { assertValidTransition, InvalidTransitionError } from "./unit-transitions";
import { effectiveUnitStatus } from "./holds";
import { ForbiddenError, assertPermission } from "./rbac";
import { queueShowroomPush } from "./showroom-push";

/** Longest reason accepted; it is shown on the board and kept in the history. */
export const MAX_BLOCK_REASON_LENGTH = 500;

export class UnitBlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnitBlockError";
  }
}

/** Applies a status transition, writing UnitStatusHistory and an audit row in
 *  the same transaction as the change itself -- a transition and its history
 *  entry must commit or roll back together, never one without the other. */
export async function transitionUnitStatus(
  db: PrismaClient,
  params: {
    unitId: string;
    to: UnitStatus;
    reason?: string;
    audit: AuditContext;
  },
): Promise<void> {
  await db.$transaction(async (tx) => {
    const unit = await tx.unit.findUniqueOrThrow({
      where: { id: params.unitId },
      select: { id: true, status: true },
    });
    assertValidTransition(unit.status, params.to);
    await applyTransition(tx, unit.id, unit.status, params.to, params.reason, params.audit);
  });
  await queueShowroomPush(db, { unitId: params.unitId });
}

async function applyTransition(
  tx: Prisma.TransactionClient,
  unitId: string,
  from: UnitStatus,
  to: UnitStatus,
  reason: string | undefined,
  audit: AuditContext,
): Promise<void> {
  await tx.unit.update({ where: { id: unitId }, data: { status: to } });
  await tx.unitStatusHistory.create({
    data: {
      unitId,
      fromStatus: from,
      toStatus: to,
      reason,
      actorId: audit.actorId,
      actorLabel: audit.actorLabel,
    },
  });
  await writeAuditLog(tx, audit, {
    action: "UPDATE",
    entity: "Unit",
    entityId: unitId,
    before: { status: from },
    after: { status: to },
    reason,
  });
}

/** Blocking takes a plot off sale while it is sorted out. It needs the
 *  `unit.block` permission for the unit's project (Admin, Super Admin) and a
 *  reason, and it is for plots that are still for sale: AVAILABLE, or HELD -- the
 *  hold is released in the same transaction, since a hold pointing at a blocked
 *  unit would look holdable on a stale read. A plot with a booking waiting on it
 *  (a draft) is refused, and so is anything already sold: cancel the booking
 *  first, otherwise the cancel would later put a blocked plot back on sale
 *  behind the admin's back. */
export async function blockUnit(
  db: PrismaClient,
  params: { unitId: string; reason: string; audit: AuditContext; now?: Date },
): Promise<void> {
  const actorId = requireUserActor(params.audit, "Blocking a plot");
  const reason = params.reason?.trim() ?? "";
  if (!reason) {
    throw new UnitBlockError("Blocking a unit requires a reason.");
  }
  if (reason.length > MAX_BLOCK_REASON_LENGTH) {
    throw new UnitBlockError(`The reason can be at most ${MAX_BLOCK_REASON_LENGTH} characters.`);
  }
  const now = params.now ?? new Date();

  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "units" WHERE "id" = ${params.unitId} FOR UPDATE`;
    const unit = await tx.unit.findUniqueOrThrow({
      where: { id: params.unitId },
      select: { id: true, orgId: true, projectId: true, status: true, currentHoldId: true },
    });
    if (unit.orgId !== params.audit.orgId) {
      throw new UnitBlockError("Unit not found.");
    }
    await assertPermission(tx, actorId, "unit.block", { projectId: unit.projectId });

    if (unit.status !== "AVAILABLE" && unit.status !== "HELD") {
      throw new UnitBlockError(
        unit.status === "BLOCKED"
          ? "This plot is already blocked."
          : `This plot is ${unit.status.toLowerCase().replaceAll("_", " ")}. Cancel the booking first; only plots that are still for sale can be blocked.`,
      );
    }
    if (unit.status === "HELD") {
      const waiting = await tx.booking.findFirst({
        where: { unitId: unit.id, status: { in: ["DRAFT", "PENDING_APPROVAL"] } },
        select: { bookingNumber: true },
      });
      if (waiting) {
        throw new UnitBlockError(
          `Booking ${waiting.bookingNumber} is waiting on this plot. Confirm or cancel it first.`,
        );
      }
    }
    assertValidTransition(unit.status, "BLOCKED");

    if (unit.currentHoldId) {
      await tx.unitHold.updateMany({
        where: { id: unit.currentHoldId, releasedAt: null },
        data: { releasedAt: now, releaseReason: "UNIT_BLOCKED", releasedById: actorId },
      });
    }
    await tx.unit.update({
      where: { id: unit.id },
      data: {
        status: "BLOCKED",
        currentHoldId: null,
        blockReason: reason,
        blockedById: actorId,
        blockedAt: now,
      },
    });
    await tx.unitStatusHistory.create({
      data: {
        unitId: unit.id,
        fromStatus: unit.status,
        toStatus: "BLOCKED",
        reason,
        actorId,
        actorLabel: params.audit.actorLabel,
      },
    });
    await writeAuditLog(tx, params.audit, {
      action: "UPDATE",
      entity: "Unit",
      entityId: unit.id,
      before: { status: unit.status },
      after: { status: "BLOCKED" },
      reason,
    });
  });
  await queueShowroomPush(db, { unitId: params.unitId });
}

function requireUserActor(audit: AuditContext, what: string): string {
  if (!audit.actorId) {
    throw new ForbiddenError(`${what} requires a user actor, not a system actor.`);
  }
  return audit.actorId;
}

/** Unblocking returns the unit to whatever status it held immediately before
 *  being blocked -- read from UnitStatusHistory, not passed in by the caller,
 *  so an admin can't accidentally "unblock" a sold unit back to AVAILABLE.
 *
 *  One deliberate exception: a unit blocked while HELD returns to AVAILABLE,
 *  not HELD, because blockUnit released that hold. Returning it to HELD would
 *  point at a released hold and make the unit unholdable by anyone. */
export async function unblockUnit(
  db: PrismaClient,
  params: { unitId: string; reason?: string; audit: AuditContext },
): Promise<{ restoredTo: UnitStatus }> {
  const actorId = requireUserActor(params.audit, "Unblocking a plot");
  const result = await db.$transaction(async (tx) => {
    // Locked like blockUnit, so two admins unblocking at once write one history
    // row, not two.
    await tx.$queryRaw`SELECT "id" FROM "units" WHERE "id" = ${params.unitId} FOR UPDATE`;
    const unit = await tx.unit.findUniqueOrThrow({
      where: { id: params.unitId },
      select: { id: true, orgId: true, projectId: true, status: true },
    });
    if (unit.orgId !== params.audit.orgId) {
      throw new UnitBlockError("Unit not found.");
    }
    await assertPermission(tx, actorId, "unit.block", { projectId: unit.projectId });
    if (unit.status !== "BLOCKED") {
      throw new UnitBlockError(`Unit is not blocked (status: ${unit.status}).`);
    }

    const lastBlock = await tx.unitStatusHistory.findFirst({
      where: { unitId: unit.id, toStatus: "BLOCKED" },
      orderBy: { createdAt: "desc" },
      select: { fromStatus: true },
    });
    const prior = lastBlock?.fromStatus;
    if (!prior) {
      throw new UnitBlockError(
        "No prior status recorded for this unit; cannot determine what to unblock to.",
      );
    }

    const restoredTo: UnitStatus = prior === "HELD" ? "AVAILABLE" : prior;
    if (!isRestorable(restoredTo)) {
      throw new InvalidTransitionError("BLOCKED", restoredTo);
    }

    await tx.unit.update({
      where: { id: unit.id },
      data: { status: restoredTo, blockReason: null, blockedById: null, blockedAt: null },
    });
    await tx.unitStatusHistory.create({
      data: {
        unitId: unit.id,
        fromStatus: "BLOCKED",
        toStatus: restoredTo,
        reason: params.reason ?? "unblocked",
        actorId,
        actorLabel: params.audit.actorLabel,
      },
    });
    await writeAuditLog(tx, params.audit, {
      action: "UPDATE",
      entity: "Unit",
      entityId: unit.id,
      before: { status: "BLOCKED" },
      after: { status: restoredTo },
      reason: params.reason,
    });

    return { restoredTo };
  });
  await queueShowroomPush(db, { unitId: params.unitId });
  return result;
}

function isRestorable(status: UnitStatus): boolean {
  return status !== "BLOCKED";
}

// ── Delete ─────────────────────────────────────────────────────────────

export class UnitDeleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnitDeleteError";
  }
}

/** Deletes a plot that was never held or booked: it is for sale or blocked, and no
 *  hold, booking or price-list rate of its own has ever pointed at it. Anything with
 *  that history is refused, because erasing it would erase the record of a sale; such
 *  a plot is blocked instead. Its own status history (written when it was created,
 *  blocked or unblocked) goes with it, and the audit log keeps what was deleted.
 *  Every model that points at a unit is checked here by name; a test fails if the
 *  schema gains another. Same permission as adding a plot (project.write). */
export async function deleteUnit(
  db: PrismaClient,
  params: { unitId: string; audit: AuditContext },
): Promise<{ unitId: string; unitNumber: string }> {
  const actorId = requireUserActor(params.audit, "Deleting a plot");
  return db.$transaction(async (tx) => {
    // Locked like blockUnit. acquireHold takes the same lock first, so a hold cannot
    // land between the checks below and the delete.
    await tx.$queryRaw`SELECT "id" FROM "units" WHERE "id" = ${params.unitId} FOR UPDATE`;
    const unit = await tx.unit.findUnique({
      where: { id: params.unitId },
      select: {
        id: true,
        orgId: true,
        projectId: true,
        towerId: true,
        unitTypeId: true,
        unitNumber: true,
        status: true,
        currentHoldId: true,
        plcTags: true,
        facing: true,
        blockReason: true,
        saleableAreaOverride: true,
        carpetAreaOverride: true,
      },
    });
    if (!unit || unit.orgId !== params.audit.orgId) {
      throw new UnitDeleteError("Plot not found.");
    }
    await assertPermission(tx, actorId, "project.write", { projectId: unit.projectId });

    if ((unit.status !== "AVAILABLE" && unit.status !== "BLOCKED") || unit.currentHoldId) {
      throw new UnitDeleteError(
        `${unit.unitNumber} is ${unit.status.toLowerCase().replaceAll("_", " ")}, so it cannot be deleted.`,
      );
    }
    const [holds, bookings, rates] = await Promise.all([
      tx.unitHold.count({ where: { unitId: unit.id } }),
      tx.booking.count({ where: { unitId: unit.id } }),
      tx.priceListItem.count({ where: { unitId: unit.id } }),
    ]);
    if (holds + bookings > 0) {
      throw new UnitDeleteError(
        `${unit.unitNumber} has holds or bookings on record, so it cannot be deleted. Block it instead.`,
      );
    }
    // A plot's own rate sits in a price list, and price lists are never changed once
    // made. The database would not refuse this delete: that link is optional, so it
    // would quietly clear it and leave the list with a rate for no plot.
    if (rates > 0) {
      throw new UnitDeleteError(
        `${unit.unitNumber} has its own rate in a price list, so it cannot be deleted. Block it instead.`,
      );
    }

    await tx.unitStatusHistory.deleteMany({ where: { unitId: unit.id } });
    await tx.unit.delete({ where: { id: unit.id } });
    await writeAuditLog(tx, params.audit, {
      action: "DELETE",
      entity: "Unit",
      entityId: unit.id,
      before: {
        unitNumber: unit.unitNumber,
        projectId: unit.projectId,
        towerId: unit.towerId,
        unitTypeId: unit.unitTypeId,
        status: unit.status,
        plcTags: unit.plcTags,
        facing: unit.facing,
        blockReason: unit.blockReason,
        saleableAreaOverride: unit.saleableAreaOverride?.toString() ?? null,
        carpetAreaOverride: unit.carpetAreaOverride?.toString() ?? null,
      },
    });
    return { unitId: unit.id, unitNumber: unit.unitNumber };
  });
}

// ── Delta read for the live board ──────────────────────────────────────

export interface UnitDelta {
  id: string;
  unitNumber: string;
  /** Null for a plot in a BLOCK -- plots have no floor. */
  floor: number | null;
  status: UnitStatus;
  currentHoldExpiresAt: Date | null;
  updatedAt: Date;
}

/** Returns only units changed since `since`, for the board's polling refresh
 *  (docs/21-TIER-LIMITS.md section 1 -- 60s on the free tier). Status is the
 *  EFFECTIVE status: a hold that has expired but not yet been swept reads as
 *  AVAILABLE, so the board is never wrong between sweeps. */
export async function getUnitDeltas(
  db: PrismaClient,
  params: { projectId: string; since?: Date; now?: Date },
): Promise<{ units: UnitDelta[]; serverTime: Date }> {
  const now = params.now ?? new Date();
  const rows = await db.unit.findMany({
    where: {
      projectId: params.projectId,
      ...(params.since ? { updatedAt: { gt: params.since } } : {}),
    },
    select: {
      id: true,
      unitNumber: true,
      floor: true,
      status: true,
      updatedAt: true,
      currentHoldId: true,
    },
    orderBy: { updatedAt: "asc" },
  });

  const holdIds = rows.map((r) => r.currentHoldId).filter((id): id is string => id !== null);
  const holds = holdIds.length
    ? await db.unitHold.findMany({
        where: { id: { in: holdIds } },
        select: { id: true, expiresAt: true, releasedAt: true },
      })
    : [];
  const holdById = new Map(holds.map((h) => [h.id, h]));

  const units = rows.map((r) => {
    const hold = r.currentHoldId ? (holdById.get(r.currentHoldId) ?? null) : null;
    const status = effectiveUnitStatus({ status: r.status }, hold, now);
    return {
      id: r.id,
      unitNumber: r.unitNumber,
      floor: r.floor,
      status,
      currentHoldExpiresAt: status === "HELD" && hold ? hold.expiresAt : null,
      updatedAt: r.updatedAt,
    };
  });

  return { units, serverTime: now };
}

// ── Back-office reads (Phase 3.5 Slice 8) ───────────────────────────────
//
// No permission check inside these two -- same convention getUnitDeltas
// above already established in this file: the caller (an RSC page)
// asserts unit.read itself, the same way board/[projectId]/page.tsx does.

export interface ActiveHoldRow {
  holdId: string;
  unitId: string;
  unitNumber: string;
  projectId: string;
  projectName: string;
  expiresAt: Date;
  associateId: string;
  associateName: string;
  associateCode: string;
}

/** Every currently-live hold org-wide (or scoped to one project) -- the
 *  delta-since endpoint the board polls cannot answer "list them all",
 *  only "what changed"; this is the narrow full-list read Slice 8 needs. */
export async function listActiveHolds(
  db: PrismaClient,
  params: { orgId: string; projectId?: string; now?: Date },
): Promise<ActiveHoldRow[]> {
  const now = params.now ?? new Date();
  const holds = await db.unitHold.findMany({
    where: {
      orgId: params.orgId,
      releasedAt: null,
      expiresAt: { gt: now },
      ...(params.projectId ? { unit: { projectId: params.projectId } } : {}),
    },
    select: {
      id: true,
      expiresAt: true,
      unit: { select: { id: true, unitNumber: true, projectId: true, project: { select: { name: true } } } },
      associate: { select: { id: true, code: true, user: { select: { name: true } } } },
    },
    orderBy: { expiresAt: "asc" },
  });

  return holds.map((hold) => ({
    holdId: hold.id,
    unitId: hold.unit.id,
    unitNumber: hold.unit.unitNumber,
    projectId: hold.unit.projectId,
    projectName: hold.unit.project.name,
    expiresAt: hold.expiresAt,
    associateId: hold.associate.id,
    associateName: hold.associate.user.name,
    associateCode: hold.associate.code,
  }));
}

export interface BlockedUnitRow {
  unitId: string;
  unitNumber: string;
  projectId: string;
  projectName: string;
  blockReason: string | null;
  blockedAt: Date | null;
  blockedByLabel: string | null;
}

/** Every unit currently BLOCKED org-wide (or scoped to one project). */
export async function listBlockedUnits(
  db: PrismaClient,
  params: { orgId: string; projectId?: string },
): Promise<BlockedUnitRow[]> {
  const units = await db.unit.findMany({
    where: {
      orgId: params.orgId,
      status: "BLOCKED",
      ...(params.projectId ? { projectId: params.projectId } : {}),
    },
    select: {
      id: true,
      unitNumber: true,
      projectId: true,
      project: { select: { name: true } },
      blockReason: true,
      blockedAt: true,
      blockedById: true,
    },
    orderBy: { blockedAt: "desc" },
  });

  const blockerIds = units.map((unit) => unit.blockedById).filter((id): id is string => id !== null);
  const blockers = blockerIds.length
    ? await db.user.findMany({ where: { id: { in: blockerIds } }, select: { id: true, name: true } })
    : [];
  const blockerNameById = new Map(blockers.map((user) => [user.id, user.name]));

  return units.map((unit) => ({
    unitId: unit.id,
    unitNumber: unit.unitNumber,
    projectId: unit.projectId,
    projectName: unit.project.name,
    blockReason: unit.blockReason,
    blockedAt: unit.blockedAt,
    blockedByLabel: unit.blockedById ? (blockerNameById.get(unit.blockedById) ?? null) : null,
  }));
}

export interface StockStatementRow {
  towerName: string | null;
  unitTypeName: string;
  status: UnitStatus;
  count: number;
}

/** Units grouped by tower/unit-type/EFFECTIVE status for one project -- the
 *  "Stock statement" screen. No existing aggregation covers this shape
 *  (getUnitDeltas is a flat per-unit list; board's own page.tsx loads the
 *  full catalogue for display, not a grouped count).
 *
 *  Deliberately fetch-then-reduce in JS, not a SQL-side groupBy on the raw
 *  `status` column: a hold past its expiresAt reads as AVAILABLE everywhere
 *  else in this codebase (effectiveUnitStatus) even before the sweep
 *  materialises the release, and a statement grouping on the raw column
 *  would disagree with the board and the holds screen for as long as an
 *  expired hold sits unswept -- confirmed live during Slice 8's own
 *  verification. A project's unit count is bounded (hundreds, per board's
 *  own precedent of loading the full catalogue), so this is cheap. */
export async function getStockStatement(
  db: PrismaClient,
  params: { orgId: string; projectId: string; now?: Date },
): Promise<StockStatementRow[]> {
  const now = params.now ?? new Date();

  const units = await db.unit.findMany({
    where: { orgId: params.orgId, projectId: params.projectId },
    select: { towerId: true, unitTypeId: true, status: true, currentHoldId: true },
  });

  const holdIds = units.map((unit) => unit.currentHoldId).filter((id): id is string => id !== null);
  const holds = holdIds.length
    ? await db.unitHold.findMany({ where: { id: { in: holdIds } }, select: { id: true, expiresAt: true, releasedAt: true } })
    : [];
  const holdById = new Map(holds.map((hold) => [hold.id, hold]));

  const [towers, unitTypes] = await Promise.all([
    db.tower.findMany({ where: { projectId: params.projectId }, select: { id: true, name: true } }),
    db.unitType.findMany({ where: { projectId: params.projectId }, select: { id: true, name: true } }),
  ]);
  const towerNameById = new Map(towers.map((tower) => [tower.id, tower.name]));
  const unitTypeNameById = new Map(unitTypes.map((unitType) => [unitType.id, unitType.name]));

  const counts = new Map<string, StockStatementRow>();
  for (const unit of units) {
    const hold = unit.currentHoldId ? (holdById.get(unit.currentHoldId) ?? null) : null;
    const status = effectiveUnitStatus({ status: unit.status }, hold, now);
    const towerName = unit.towerId ? (towerNameById.get(unit.towerId) ?? null) : null;
    const unitTypeName = unitTypeNameById.get(unit.unitTypeId) ?? unit.unitTypeId;
    const key = `${towerName ?? ""} ${unitTypeName} ${status}`;

    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { towerName, unitTypeName, status, count: 1 });
    }
  }

  return [...counts.values()].sort(
    (a, b) => (a.towerName ?? "").localeCompare(b.towerName ?? "") || a.unitTypeName.localeCompare(b.unitTypeName),
  );
}
