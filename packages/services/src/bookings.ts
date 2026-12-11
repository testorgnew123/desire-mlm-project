// Booking core -- Phase 2 Slice 1 (PROGRESS.md, docs/06-INVENTORY-SPEC.md §5).
// "The pivot of the whole system" per the schema's own comment on Booking:
// agreementValue and commissionableValue are frozen at confirmation and never
// recomputed. Draft is a preview; confirm is the one moment those numbers
// become permanent.
//
// Deliberately excluded from this slice (see the plan's Context section):
// discount routing (fixed at 0 -- BLOCKED#10, no approvals.ts exists yet),
// cancellation/clawback, and anything CRM (Booking.leadId is nullable, so
// none of this needs a Lead to exist).
import { Prisma } from "@desire/db";
import type { PrismaClient, Prisma as PrismaNS, Booking, CostSheetLine, HoldReleaseReason } from "@desire/db";
// Re-exported so route files (which import narrow subpaths, never the
// barrel -- see the file header of any route in this slice) can type their
// response serializers without a separate @desire/db import.
export type { Booking, CostSheetLine };
import { writeAuditLog, type AuditContext } from "./audit";
import { notifyBookingCancelled, notifyBookingConfirmed, notifyBookingDrafted } from "./booking-mail";
import { assertPermission, ForbiddenError, getAccessibleAssociateIds, type ScopeMode } from "./rbac";
import { effectiveUnitStatus, isHoldLive } from "./holds";
import { queueShowroomPush } from "./showroom-push";
import { assertValidTransition } from "./unit-transitions";
import { resolveUnitAreas, type UnitTypeAreas } from "./projects";
import {
  MAX_PRICE_OVERRIDE,
  computeCostSheet,
  parsePlcCharges,
  type ChargeHeadSpec,
  type CostSheetLineResult,
  type FixedChargeInput,
} from "./cost-sheet";
import { computeClawback } from "@desire/commission";
import Decimal from "decimal.js";
import { generateDemandSchedule } from "./payment-plans";
import { accrueCommission } from "./commission";

const CREATE_PERMISSION = "booking.create";
const CONFIRM_PERMISSION = "booking.confirm";
const SET_PRICE_PERMISSION = "booking.set_price";
const CANCEL_PERMISSION = "booking.cancel";
const READ_PERMISSION = "booking.read";
const SCOPED_ROLE_CODES: ReadonlySet<string> = new Set(["ASSOCIATE", "TEAM_LEAD"]);

// ── Errors ─────────────────────────────────────────────────────────────

export class UnitNotHeldError extends Error {
  constructor(public readonly unitId: string) {
    super(`Unit ${unitId} is not currently held; a booking can only be drafted from a held unit.`);
    this.name = "UnitNotHeldError";
  }
}

/** Carries both ids -- same reason SchemeMakerCheckerViolationError does in
 *  schemes.ts -- so the caller can say who actually holds it, not just
 *  "not you". */
export class HeldByAnotherAssociateError extends Error {
  constructor(
    public readonly unitId: string,
    public readonly holderAssociateId: string,
    public readonly requestedAssociateId: string,
  ) {
    super(
      `Unit ${unitId} is held by associate ${holderAssociateId}, not ${requestedAssociateId}; ` +
        `only the associate holding a unit may book it.`,
    );
    this.name = "HeldByAnotherAssociateError";
  }
}

export class InvalidPriceListError extends Error {
  constructor(public readonly priceListId: string) {
    super(`Price list ${priceListId} is not a usable ACTIVE list for this unit's project.`);
    this.name = "InvalidPriceListError";
  }
}

export class BookingNotFoundError extends Error {
  constructor(public readonly bookingId: string) {
    super(`Booking ${bookingId} not found.`);
    this.name = "BookingNotFoundError";
  }
}

export class InvalidBookingStateError extends Error {
  constructor(
    public readonly bookingId: string,
    public readonly currentStatus: string,
    public readonly expected: string,
  ) {
    super(`Booking ${bookingId} is ${currentStatus}, not ${expected}.`);
    this.name = "InvalidBookingStateError";
  }
}

/** Unlike InvalidBookingStateError, this names the ONE state cancellation is
 *  legal from (CONFIRMED), not an arbitrary "expected" state a caller
 *  chose -- the unit state machine (unit-transitions.ts) only has a
 *  BOOKED -> AVAILABLE path back, and nothing in this codebase yet moves a
 *  booking past CONFIRMED (no AGREEMENT_SIGNED/REGISTERED/POSSESSION_GIVEN
 *  transition exists), so CONFIRMED is not just "the current rule" but the
 *  only status this can ever legally apply to today. */
export class BookingNotCancellableError extends Error {
  constructor(
    public readonly bookingId: string,
    public readonly currentStatus: string,
  ) {
    super(`Booking ${bookingId} is ${currentStatus}, not CONFIRMED; only a confirmed booking can be cancelled.`);
    this.name = "BookingNotCancellableError";
  }
}

export class CancellationReasonRequiredError extends Error {
  constructor(public readonly bookingId: string) {
    super(`Booking ${bookingId} cancellation requires a reason.`);
    this.name = "CancellationReasonRequiredError";
  }
}

// ── Shared helpers (duplicated per file by this codebase's own convention --
//    see projects.ts/price-lists.ts/charge-heads.ts, each carries its own
//    copy rather than importing a shared one) ────────────────────────────

function requireActor(audit: AuditContext): string {
  if (!audit.actorId) {
    throw new ForbiddenError("Booking mutations require a user actor, not a system actor.");
  }
  return audit.actorId;
}

function toAuditValue(value: unknown): unknown {
  if (value instanceof Prisma.Decimal) return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value ?? null;
}

function auditSnapshot(data: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) out[key] = toAuditValue(value);
  return out;
}

const D = (v: string | number) => new Prisma.Decimal(v);

/** Resolves who a booking.create caller is allowed to name as the selling
 *  associate. Defaults to the caller's own Associate row; naming someone else
 *  requires an admin-shaped role (or, for TEAM_LEAD, a downline associate --
 *  resolved through the ONE existing scope resolver, never a hand-rolled
 *  check). docs/09-RBAC-MATRIX.md shows booking.create as a flat grant with no
 *  (O)/(T) annotation, unlike lead.read -- taken literally that would let any
 *  associate book under any other associate's name, which is treated here as
 *  a documentation gap rather than intended behaviour. */
async function resolveSellingAssociateId(
  tx: PrismaNS.TransactionClient,
  params: { callerUserId: string; orgId: string; requested?: string | null },
): Promise<string> {
  const caller = await tx.associate.findUnique({
    where: { userId: params.callerUserId },
    select: { id: true },
  });
  if (!caller) {
    throw new ForbiddenError("This account has no associate profile; only associates can be credited on a booking.");
  }
  if (!params.requested || params.requested === caller.id) {
    return caller.id;
  }

  const callerRoles = await tx.userRole.findMany({
    where: { userId: params.callerUserId },
    select: { role: { select: { code: true } } },
  });
  const roleCodes = new Set(callerRoles.map((r) => r.role.code));

  if (roleCodes.has("SUPER_ADMIN") || roleCodes.has("SALES_HEAD") || roleCodes.has("SALES_ADMIN")) {
    return params.requested;
  }
  if (roleCodes.has("TEAM_LEAD")) {
    const accessible = await getAccessibleAssociateIds(tx, caller.id, "OWN_AND_DOWNLINE");
    if (accessible.includes(params.requested)) return params.requested;
  }
  throw new ForbiddenError(
    `This session may not credit associate ${params.requested} on a booking; only their own team, if they lead one.`,
  );
}

/** Assembles computeCostSheet's inputs from a locked PriceListItem + the
 *  org's ChargeHead catalogue. Both draft and confirm call this identically --
 *  confirm's whole point is that it does NOT trust draft's cached preview, so
 *  this is re-run, not read back. */
async function buildCostSheetInput(
  tx: PrismaNS.TransactionClient,
  params: {
    orgId: string;
    unitId: string;
    priceListId: string;
    discount: Prisma.Decimal;
    priceOverride?: Prisma.Decimal | null;
  },
) {
  const unit = await tx.unit.findUniqueOrThrow({
    where: { id: params.unitId },
    select: {
      unitTypeId: true,
      plcTags: true,
      carpetAreaOverride: true,
      saleableAreaOverride: true,
      unitType: { select: { carpetArea: true, builtUpArea: true, saleableArea: true } },
    },
  });
  const areas: UnitTypeAreas = resolveUnitAreas(
    { carpetAreaOverride: unit.carpetAreaOverride, saleableAreaOverride: unit.saleableAreaOverride },
    unit.unitType,
  );

  // Exactly one of unitTypeId/unitId is set on a PriceListItem (schema
  // comment). Prefer a per-unit override item; fall back to the
  // unit-type-wide item. One read fetches both candidates and the preference
  // is applied here, in code, so it is explicit rather than left to whatever
  // row order Postgres happens to return for an OR match. (It used to be two
  // reads in a row, on every draft and every confirm.)
  const candidates = await tx.priceListItem.findMany({
    where: {
      priceListId: params.priceListId,
      OR: [{ unitId: params.unitId }, { unitTypeId: unit.unitTypeId }],
    },
  });
  const item =
    candidates.find((candidate) => candidate.unitId === params.unitId) ??
    candidates.find((candidate) => candidate.unitTypeId === unit.unitTypeId);
  if (!item) throw new InvalidPriceListError(params.priceListId);

  const otherChargesRaw = (item.otherCharges ?? []) as Array<{ chargeHeadCode: string; amount: number | string }>;

  const chargeHeadRows = await tx.chargeHead.findMany({ where: { orgId: params.orgId } });
  const chargeHeads: ChargeHeadSpec[] = chargeHeadRows.map((h) => ({
    code: h.code,
    name: h.name,
    category: h.category,
    countsTowardCommission: h.countsTowardCommission,
    displayOrder: h.displayOrder,
  }));

  const otherCharges: FixedChargeInput[] = otherChargesRaw.map((c) => ({
    chargeHeadCode: c.chargeHeadCode,
    amount: D(c.amount),
  }));

  return {
    input: {
      saleableArea: areas.saleableArea,
      carpetArea: areas.carpetArea,
      baseRate: item.baseRate,
      plcTags: unit.plcTags,
      // The SAME parser the read-only cost sheet uses. This path used to
      // hand-roll its own, which silently knew nothing about the
      // percentage-basis shape -- two parsers for one stored format is how a
      // preview and a booking end up disagreeing about a price.
      plcChargesByTag: parsePlcCharges(item.plcCharges),
      otherCharges,
      discount: params.discount,
      chargeHeads,
      priceOverride: params.priceOverride ?? null,
    },
    areas,
  };
}

/** An agreed price arrives as text from a form or a Decimal from code. Blank or
 *  absent means "no override". Anything that is not a plain positive number is
 *  refused here, before it can reach the database; the range check is
 *  computeCostSheet's. */
export function parsePriceOverride(value: Prisma.Decimal | string | null | undefined): Prisma.Decimal | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const text = value.trim().replace(/,/g, "");
    if (text === "") return null;
    if (!/^\d+(\.\d{1,2})?$/.test(text)) {
      throw new InvalidPriceOverrideError(`"${value.trim()}" is not a price: use a number such as 4800000 or 4800000.50.`);
    }
    return checkedPrice(new Prisma.Decimal(text));
  }
  return checkedPrice(value);
}

function checkedPrice(price: Prisma.Decimal): Prisma.Decimal {
  if (price.lessThanOrEqualTo(0) || price.greaterThan(MAX_PRICE_OVERRIDE)) {
    throw new InvalidPriceOverrideError(
      `The agreed price must be more than 0 and at most ${MAX_PRICE_OVERRIDE.toString()}.`,
    );
  }
  return price;
}

export class InvalidPriceOverrideError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPriceOverrideError";
  }
}

// ── Draft ──────────────────────────────────────────────────────────────

export interface CreateDraftBookingParams {
  unitId: string;
  priceListId: string;
  customerId: string;
  /** Defaults to the caller's own Associate row -- see resolveSellingAssociateId. */
  sellingAssociateId?: string;
  paymentPlanId?: string | null;
  bookingDate?: Date;
  /** An agreed final price replacing the price list's. Needs booking.set_price,
   *  which an associate does not hold: they quote the list. */
  priceOverride?: Prisma.Decimal | string | null;
  audit: AuditContext;
}

export async function createDraftBooking(
  db: PrismaClient,
  params: CreateDraftBookingParams,
): Promise<Booking> {
  const actorId = requireActor(params.audit);
  const now = params.bookingDate ?? new Date();

  const created = await db.$transaction(async (tx) => {
    await assertPermission(tx, actorId, CREATE_PERMISSION);
    const priceOverride = parsePriceOverride(params.priceOverride);
    if (priceOverride) await assertPermission(tx, actorId, SET_PRICE_PERMISSION);

    const sellingAssociateId = await resolveSellingAssociateId(tx, {
      callerUserId: actorId,
      orgId: params.audit.orgId,
      requested: params.sellingAssociateId,
    });

    // Lock-then-read: a stale read here would race the hold-liveness check
    // below, the same reasoning holds.ts documents for its own unit lock.
    await tx.$queryRaw`SELECT "id" FROM "units" WHERE "id" = ${params.unitId} FOR UPDATE`;

    const unit = await tx.unit.findUnique({
      where: { id: params.unitId },
      select: { id: true, orgId: true, projectId: true, status: true, currentHoldId: true },
    });
    if (!unit) throw new ForbiddenError(`Unit ${params.unitId} not found.`);
    if (unit.orgId !== params.audit.orgId) {
      throw new ForbiddenError(`Unit ${params.unitId} belongs to another organisation.`);
    }

    const hold = unit.currentHoldId
      ? await tx.unitHold.findUnique({ where: { id: unit.currentHoldId } })
      : null;
    const status = effectiveUnitStatus(unit, hold, now);
    if (status !== "HELD" || !hold || !isHoldLive(hold, now)) {
      throw new UnitNotHeldError(unit.id);
    }
    if (hold.associateId !== sellingAssociateId) {
      throw new HeldByAnotherAssociateError(unit.id, hold.associateId, sellingAssociateId);
    }

    const priceList = await tx.priceList.findFirst({
      where: { id: params.priceListId, orgId: params.audit.orgId, projectId: unit.projectId, status: "ACTIVE" },
      select: { id: true },
    });
    if (!priceList) throw new InvalidPriceListError(params.priceListId);

    const { input, areas } = await buildCostSheetInput(tx, {
      orgId: params.audit.orgId,
      unitId: unit.id,
      priceListId: params.priceListId,
      discount: D(0), // fixed at 0 this slice -- see the file header.
      priceOverride,
    });
    const preview = computeCostSheet(input);

    const project = await tx.project.findUniqueOrThrow({
      where: { id: unit.projectId },
      select: { code: true },
    });

    // No sequence/counter model exists in the schema. bookingNumber is a
    // format placeholder (like the grade ladder's placeholder rates) --
    // {project.code}-{4-digit sequence scoped to the project}, with the
    // @@unique([orgId, bookingNumber]) constraint as the real correctness
    // backstop against the count-then-insert race: a collision retries
    // rather than needing a project-wide lock (same shape as
    // withUniqueCode/projects.ts's P2002-to-typed-error pattern, applied to
    // a generated value instead of a caller-supplied one).
    let booking: Booking | null = null;
    for (let attempt = 0; attempt < 5 && !booking; attempt++) {
      const count = await tx.booking.count({ where: { projectId: unit.projectId } });
      const bookingNumber = `${project.code}-${String(count + 1 + attempt).padStart(4, "0")}`;
      try {
        booking = await tx.booking.create({
          data: {
            orgId: params.audit.orgId,
            projectId: unit.projectId,
            unitId: unit.id,
            customerId: params.customerId,
            bookingNumber,
            bookingDate: now,
            status: "DRAFT",
            sellingAssociateId,
            priceListId: params.priceListId,
            baseAmount: preview.baseAmount,
            plcAmount: preview.plcAmount,
            otherChargesAmount: preview.otherChargesAmount,
            discountAmount: preview.discountAmount,
            stampDutyAmount: preview.stampDutyAmount,
            registrationAmount: preview.registrationAmount,
            agreementValue: preview.agreementValue,
            commissionableValue: preview.commissionableValue,
            priceOverride,
            saleableAreaAtBooking: areas.saleableArea,
            carpetAreaAtBooking: areas.carpetArea,
            paymentPlanId: params.paymentPlanId ?? undefined,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
        throw err;
      }
    }
    if (!booking) throw new Error(`Could not allocate a unique bookingNumber for project ${unit.projectId}.`);

    await tx.bookingStatusHistory.create({
      data: {
        bookingId: booking.id,
        fromStatus: null,
        toStatus: "DRAFT",
        actorId: params.audit.actorId,
        actorLabel: params.audit.actorLabel,
      },
    });
    await writeAuditLog(tx, params.audit, {
      action: "CREATE",
      entity: "Booking",
      entityId: booking.id,
      after: auditSnapshot(booking),
    });

    return booking;
  });

  // After the commit, and never able to fail it: tell the admins it is waiting.
  await notifyBookingDrafted(db, { bookingId: created.id, actorId });
  return created;
}

// ── Confirm (the GATE) ───────────────────────────────────────────────────

export interface ConfirmBookingResult extends Booking {
  costSheetLines: CostSheetLine[];
}

const HOLD_RELEASE_REASON_CONFIRMED: HoldReleaseReason = "CONVERTED_TO_BOOKING";

export async function confirmBooking(
  db: PrismaClient,
  params: { bookingId: string; audit: AuditContext; now?: Date },
): Promise<ConfirmBookingResult> {
  const actorId = requireActor(params.audit);
  const now = params.now ?? new Date();

  const confirmedBooking = await db.$transaction(async (tx) => {
    // Lock order for this slice: Booking, then Unit. No existing code in
    // this codebase locks both in one transaction yet (holds.ts only ever
    // locks a single Unit) -- this is the precedent, chosen so a caller
    // reasoning about "what am I holding" reads top-down from the entity the
    // request is actually about.
    await tx.$queryRaw`SELECT "id" FROM "bookings" WHERE "id" = ${params.bookingId} FOR UPDATE`;

    const booking = await tx.booking.findUnique({ where: { id: params.bookingId } });
    if (!booking) throw new BookingNotFoundError(params.bookingId);
    if (booking.orgId !== params.audit.orgId) {
      throw new ForbiddenError(`Booking ${params.bookingId} belongs to another organisation.`);
    }

    await assertPermission(tx, actorId, CONFIRM_PERMISSION, { projectId: booking.projectId });

    if (booking.status !== "DRAFT") {
      throw new InvalidBookingStateError(booking.id, booking.status, "DRAFT");
    }

    await tx.$queryRaw`SELECT "id" FROM "units" WHERE "id" = ${booking.unitId} FOR UPDATE`;
    const unit = await tx.unit.findUniqueOrThrow({
      where: { id: booking.unitId },
      select: { id: true, status: true, currentHoldId: true },
    });

    // Re-verify, never trust the draft's premise: the hold can have expired
    // (or been force-released) in the time between draft and confirm.
    const hold = unit.currentHoldId
      ? await tx.unitHold.findUnique({ where: { id: unit.currentHoldId } })
      : null;
    const status = effectiveUnitStatus(unit, hold, now);
    if (status !== "HELD" || !hold || !isHoldLive(hold, now)) {
      throw new UnitNotHeldError(unit.id);
    }
    if (hold.associateId !== booking.sellingAssociateId) {
      throw new HeldByAnotherAssociateError(unit.id, hold.associateId, booking.sellingAssociateId);
    }

    // The freeze. Re-run against the PINNED price list -- never trust the
    // draft's cached preview (docs/06-INVENTORY-SPEC.md §5: "regenerating
    // from the price list later would not reproduce what the customer
    // signed" -- true from this instant, not before it).
    const { input } = await buildCostSheetInput(tx, {
      orgId: booking.orgId,
      unitId: booking.unitId,
      priceListId: booking.priceListId,
      discount: booking.discountAmount,
      // The agreed price, if an admin set one on the draft, survives the freeze.
      priceOverride: booking.priceOverride,
    });
    const final = computeCostSheet(input);

    const before = auditSnapshot(booking);

    const confirmed = await tx.booking.update({
      where: { id: booking.id },
      data: {
        status: "CONFIRMED",
        confirmedAt: now,
        confirmedById: params.audit.actorId,
        baseAmount: final.baseAmount,
        plcAmount: final.plcAmount,
        otherChargesAmount: final.otherChargesAmount,
        discountAmount: final.discountAmount,
        stampDutyAmount: final.stampDutyAmount,
        registrationAmount: final.registrationAmount,
        agreementValue: final.agreementValue,
        commissionableValue: final.commissionableValue,
      },
    });

    // Right after the freeze, same transaction: a CONFIRMED booking with a
    // payment plan but no demand schedule is an inconsistent state worth
    // preventing atomically, not patching after the fact. A booking with no
    // paymentPlanId gets no schedule -- nothing to generate, not an error.
    await generateDemandSchedule(tx, { bookingId: confirmed.id, audit: params.audit, now });

    // Same transaction: a CONFIRMED booking's commission entries must exist
    // (or the project must genuinely have no scheme yet) atomically with the
    // confirm itself -- see commission.ts's accrueCommission for why a
    // misconfigured scheme rolls back the whole confirm.
    await accrueCommission(tx, { bookingId: confirmed.id, audit: params.audit, now });

    // One statement for all the lines. They used to be created one by one --
    // Promise.all on a transaction is still a single connection, so that was a
    // round trip per line, made while the booking and unit rows are locked.
    const costSheetLines = await tx.costSheetLine.createManyAndReturn({
      data: final.lines.map((line: CostSheetLineResult) => ({
        bookingId: booking.id,
        chargeHeadCode: line.chargeHeadCode,
        description: line.description,
        quantity: line.quantity,
        rate: line.rate,
        amount: line.amount,
        countsTowardCommission: line.countsTowardCommission,
        displayOrder: line.displayOrder,
      })),
    });

    // Inlined rather than calling holds.ts's releaseHold: that function
    // unconditionally sets Unit.status back to AVAILABLE (correct for a
    // manual release, wrong here -- this unit is going to BOOKED, not back
    // to the pool) and opens its own db.$transaction, which cannot compose
    // with this one. HoldReleaseReason.CONVERTED_TO_BOOKING exists in the
    // schema specifically for this path and was unused until now.
    await tx.unitHold.update({
      where: { id: hold.id },
      data: { releasedAt: now, releaseReason: HOLD_RELEASE_REASON_CONFIRMED, releasedById: params.audit.actorId },
    });
    assertValidTransition("HELD", "BOOKED");
    await tx.unit.update({
      where: { id: unit.id },
      data: { status: "BOOKED", currentHoldId: null },
    });
    await tx.unitStatusHistory.create({
      data: {
        unitId: unit.id,
        fromStatus: "HELD",
        toStatus: "BOOKED",
        reason: `booking ${booking.bookingNumber} confirmed`,
        actorId: params.audit.actorId,
        actorLabel: params.audit.actorLabel,
      },
    });

    await tx.bookingStatusHistory.create({
      data: {
        bookingId: booking.id,
        fromStatus: "DRAFT",
        toStatus: "CONFIRMED",
        actorId: params.audit.actorId,
        actorLabel: params.audit.actorLabel,
      },
    });
    await writeAuditLog(tx, params.audit, {
      action: "UPDATE",
      entity: "Booking",
      entityId: booking.id,
      before,
      after: auditSnapshot({ ...confirmed, costSheetLines: costSheetLines.length }),
    });

    return { ...confirmed, costSheetLines };
  });

  await queueShowroomPush(db, { unitId: confirmedBooking.unitId });
  await notifyBookingConfirmed(db, { bookingId: confirmedBooking.id });
  return confirmedBooking;
}

// ── Cancellation + clawback ──────────────────────────────────────────────

export interface ClawbackPreviewLine {
  commissionEntryId: string;
  beneficiaryAssociateId: string;
  role: string;
  level: number;
  grossAmount: string;
  releasedTotal: string;
  contraAmount: string;
  nettedAgainstPending: string;
  recoveryAmount: string;
}

/** Shared by previewCancellation (read-only) and cancelBooking (which
 *  persists this same computation) -- one place computing "what would the
 *  clawback be", so preview can never drift from what confirming actually
 *  does. Takes a bare db/tx (PrismaClient or TransactionClient) since the
 *  preview runs outside any transaction while cancelBooking runs inside
 *  one. REVERSED entries are excluded -- a booking can only be cancelled
 *  once (guarded by BookingNotCancellableError), so they would only appear
 *  here if a previous clawback already superseded them. */
async function computeClawbackLines(db: PrismaClient | PrismaNS.TransactionClient, bookingId: string) {
  const entries = await db.commissionEntry.findMany({
    where: { bookingId, status: { not: "REVERSED" } },
  });

  const lines: Array<{ entry: (typeof entries)[number]; result: ReturnType<typeof computeClawback> }> = [];
  for (const entry of entries) {
    const releases = await db.commissionRelease.findMany({
      where: { entryId: entry.id, reversedAt: null },
    });
    const releasedTotal = releases.reduce(
      (sum, r) => sum.plus(new Decimal(r.amount.toString())),
      new Decimal(0),
    );

    const otherPayable = await db.commissionEntry.aggregate({
      where: { beneficiaryAssociateId: entry.beneficiaryAssociateId, status: "PAYABLE", id: { not: entry.id } },
      _sum: { grossAmount: true },
    });
    const beneficiaryPendingPayable = new Decimal((otherPayable._sum.grossAmount ?? 0).toString());

    const result = computeClawback({ releasedTotal, beneficiaryPendingPayable });
    lines.push({ entry, result });
  }
  return lines;
}

function serializeClawbackLine(line: Awaited<ReturnType<typeof computeClawbackLines>>[number]): ClawbackPreviewLine {
  return {
    commissionEntryId: line.entry.id,
    beneficiaryAssociateId: line.entry.beneficiaryAssociateId,
    role: line.entry.role,
    level: line.entry.level,
    grossAmount: line.entry.grossAmount.toString(),
    releasedTotal: line.result.contraAmount.negated().toFixed(2),
    contraAmount: line.result.contraAmount.toFixed(2),
    nettedAgainstPending: line.result.nettedAgainstPending.toFixed(2),
    recoveryAmount: line.result.recoveryAmount.toFixed(2),
  };
}

/** Sets or clears the agreed price on a booking that is still a draft. An admin
 *  (booking.set_price) agrees a different price with the customer; the draft's
 *  amounts are worked out again from it, and confirming keeps it. Pass null to go
 *  back to the price list. A confirmed booking is frozen, so it is refused. */
export async function setBookingPriceOverride(
  db: PrismaClient,
  params: { bookingId: string; price: Prisma.Decimal | string | null; audit: AuditContext },
): Promise<Booking> {
  const actorId = requireActor(params.audit);
  const priceOverride = parsePriceOverride(params.price);

  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "bookings" WHERE "id" = ${params.bookingId} FOR UPDATE`;
    const booking = await tx.booking.findUnique({ where: { id: params.bookingId } });
    if (!booking) throw new BookingNotFoundError(params.bookingId);
    if (booking.orgId !== params.audit.orgId) {
      throw new ForbiddenError(`Booking ${params.bookingId} belongs to another organisation.`);
    }
    await assertPermission(tx, actorId, SET_PRICE_PERMISSION, { projectId: booking.projectId });
    if (booking.status !== "DRAFT") {
      throw new InvalidBookingStateError(booking.id, booking.status, "DRAFT");
    }

    const { input } = await buildCostSheetInput(tx, {
      orgId: booking.orgId,
      unitId: booking.unitId,
      priceListId: booking.priceListId,
      discount: booking.discountAmount,
      priceOverride,
    });
    const preview = computeCostSheet(input);

    const before = auditSnapshot(booking);
    const updated = await tx.booking.update({
      where: { id: booking.id },
      data: {
        priceOverride,
        baseAmount: preview.baseAmount,
        plcAmount: preview.plcAmount,
        otherChargesAmount: preview.otherChargesAmount,
        discountAmount: preview.discountAmount,
        stampDutyAmount: preview.stampDutyAmount,
        registrationAmount: preview.registrationAmount,
        agreementValue: preview.agreementValue,
        commissionableValue: preview.commissionableValue,
      },
    });
    await writeAuditLog(tx, params.audit, {
      action: "UPDATE",
      entity: "Booking",
      entityId: booking.id,
      before,
      after: auditSnapshot(updated),
      reason: priceOverride ? "agreed price set" : "agreed price cleared",
    });
    return updated;
  });
}

/** Read-only: no transaction, no mutation, no lock -- shows the UI "who
 *  loses how much" before the irreversible cancelBooking call
 *  (docs/08-SCREENS.md: "cancellation shows a clawback preview before
 *  confirming"). */
export async function previewCancellation(
  db: PrismaClient,
  params: { bookingId: string; orgId: string },
): Promise<ClawbackPreviewLine[]> {
  const booking = await db.booking.findFirst({ where: { id: params.bookingId, orgId: params.orgId } });
  if (!booking) throw new BookingNotFoundError(params.bookingId);

  const lines = await computeClawbackLines(db, params.bookingId);
  return lines.map(serializeClawbackLine);
}

export interface CancelBookingResult extends Booking {
  clawback: ClawbackPreviewLine[];
}

export async function cancelBooking(
  db: PrismaClient,
  params: { bookingId: string; reason: string; audit: AuditContext },
): Promise<CancelBookingResult> {
  const actorId = requireActor(params.audit);
  const now = new Date();

  if (!params.reason || !params.reason.trim()) {
    throw new CancellationReasonRequiredError(params.bookingId);
  }

  const cancelledBooking = await db.$transaction(async (tx) => {
    // Same lock order as confirmBooking: Booking, then Unit.
    await tx.$queryRaw`SELECT "id" FROM "bookings" WHERE "id" = ${params.bookingId} FOR UPDATE`;

    const booking = await tx.booking.findUnique({ where: { id: params.bookingId } });
    if (!booking) throw new BookingNotFoundError(params.bookingId);
    if (booking.orgId !== params.audit.orgId) {
      throw new ForbiddenError(`Booking ${params.bookingId} belongs to another organisation.`);
    }

    await assertPermission(tx, actorId, CANCEL_PERMISSION, { projectId: booking.projectId });

    if (booking.status !== "CONFIRMED") {
      throw new BookingNotCancellableError(booking.id, booking.status);
    }

    await tx.$queryRaw`SELECT "id" FROM "units" WHERE "id" = ${booking.unitId} FOR UPDATE`;
    const unit = await tx.unit.findUniqueOrThrow({
      where: { id: booking.unitId },
      select: { id: true, status: true },
    });
    // A CONFIRMED booking's unit must be BOOKED -- this asserts that
    // invariant rather than silently no-op-ing if it somehow isn't.
    assertValidTransition(unit.status, "AVAILABLE");

    const before = auditSnapshot(booking);

    const cancelled = await tx.booking.update({
      where: { id: booking.id },
      data: {
        status: "CANCELLED",
        cancelledAt: now,
        cancelledById: actorId,
        cancellationReason: params.reason,
      },
    });

    await tx.unit.update({ where: { id: unit.id }, data: { status: "AVAILABLE" } });
    await tx.unitStatusHistory.create({
      data: {
        unitId: unit.id,
        fromStatus: unit.status,
        toStatus: "AVAILABLE",
        reason: `booking ${booking.bookingNumber} cancelled: ${params.reason}`,
        actorId: params.audit.actorId,
        actorLabel: params.audit.actorLabel,
      },
    });

    await tx.bookingStatusHistory.create({
      data: {
        bookingId: booking.id,
        fromStatus: "CONFIRMED",
        toStatus: "CANCELLED",
        actorId: params.audit.actorId,
        actorLabel: params.audit.actorLabel,
      },
    });

    const lines = await computeClawbackLines(tx, booking.id);
    for (const { entry, result } of lines) {
      // The original is superseded by the contra row created below --
      // CommissionEntryStatus.REVERSED's own schema comment. ADR-0006 (see
      // clawback.ts) says never edit the original's amount; this only
      // moves its status, the row's money fields are untouched.
      await tx.commissionEntry.update({ where: { id: entry.id }, data: { status: "REVERSED" } });

      // The contra is ALSO marked REVERSED, not PAYABLE: its whole effect
      // (nettedAgainstPending + recoveryAmount) is fully disposed of right
      // here -- against the beneficiary's other pending entries and via the
      // Recovery row below -- not something a future payout batch should
      // re-discover by summing PAYABLE rows. This is a genuine
      // interpretation call (no payout-batch code exists yet to confirm
      // against); revisit if Phase 3's batch logic reads status differently.
      const contra = await tx.commissionEntry.create({
        data: {
          orgId: entry.orgId,
          bookingId: entry.bookingId,
          schemeId: entry.schemeId,
          beneficiaryAssociateId: entry.beneficiaryAssociateId,
          role: entry.role,
          level: entry.level,
          baseAmount: entry.baseAmount,
          grossAmount: D(result.contraAmount.toFixed(2)),
          status: "REVERSED",
          snapshot: entry.snapshot as Prisma.InputJsonValue,
          sourceEntryId: entry.id,
          reversalReason: `Booking ${booking.bookingNumber} cancelled: ${params.reason}`,
          idempotencyKey: `${entry.idempotencyKey}:CANCEL:${booking.id}`,
        },
      });

      // Same convention as commission.ts's accrueCommission: every real
      // CommissionEntry row gets its own CREATE audit row, not just the
      // booking-level cancellation record above.
      await writeAuditLog(tx, params.audit, {
        action: "CREATE",
        entity: "CommissionEntry",
        entityId: contra.id,
        after: {
          bookingId: entry.bookingId,
          beneficiaryAssociateId: entry.beneficiaryAssociateId,
          sourceEntryId: entry.id,
          grossAmount: contra.grossAmount.toString(),
          reversalReason: contra.reversalReason,
        },
      });

      if (result.recoveryAmount.gt(0)) {
        await tx.recovery.create({
          data: {
            orgId: booking.orgId,
            associateId: entry.beneficiaryAssociateId,
            sourceEntryId: entry.id,
            amount: D(result.recoveryAmount.toFixed(2)),
            outstandingAmount: D(result.recoveryAmount.toFixed(2)),
            reason: `Booking ${booking.bookingNumber} cancelled -- clawback recovery (contra ${contra.id})`,
          },
        });
      }
    }

    await writeAuditLog(tx, params.audit, {
      action: "UPDATE",
      entity: "Booking",
      entityId: booking.id,
      before,
      after: auditSnapshot(cancelled),
      reason: params.reason,
    });

    return { ...cancelled, clawback: lines.map(serializeClawbackLine) };
  });

  await queueShowroomPush(db, { unitId: cancelledBooking.unitId });
  await notifyBookingCancelled(db, { bookingId: cancelledBooking.id });
  return cancelledBooking;
}

// ── Read ───────────────────────────────────────────────────────────────

export async function getBooking(
  db: PrismaClient,
  params: { orgId: string; bookingId: string },
): Promise<(Booking & { costSheetLines: CostSheetLine[] }) | null> {
  return db.booking.findFirst({
    where: { id: params.bookingId, orgId: params.orgId },
    include: { costSheetLines: { orderBy: { displayOrder: "asc" } } },
  });
}

async function resolveActorRoleCodes(
  db: PrismaClient | PrismaNS.TransactionClient,
  actorId: string,
): Promise<Set<string>> {
  const roles = await db.userRole.findMany({
    where: { userId: actorId },
    select: { role: { select: { code: true } } },
  });
  return new Set(roles.map((r) => r.role.code));
}

export interface ListBookingsParams {
  orgId: string;
  actorId: string;
  status?: Booking["status"];
  projectId?: string;
  /** DRAFT first (Postgres orders an enum by declaration order, and DRAFT is
   *  declared first), newest within each status. For the screens where a draft
   *  is waiting on somebody. */
  draftsFirst?: boolean;
  /** At most this many rows. Left out, every booking comes back, as before. */
  take?: number;
}

/** Phase 3.5 Slice 10 -- confirmed gap, no list existed (only a single-row
 *  getBooking). Scoped exactly as the existing GET /bookings/:id route
 *  hand-rolls it (booking.read: ASSOCIATE sees own, TEAM_LEAD sees own +
 *  downline, everyone else with the permission sees the whole org) -- same
 *  split as leads.ts's listLeads, resolved through the one scope resolver. */
export async function listBookings(db: PrismaClient, params: ListBookingsParams): Promise<Booking[]> {
  await assertPermission(db, params.actorId, READ_PERMISSION, { projectId: params.projectId });

  const where: PrismaNS.BookingWhereInput = { orgId: params.orgId };
  if (params.status) where.status = params.status;
  if (params.projectId) where.projectId = params.projectId;

  const roleCodes = await resolveActorRoleCodes(db, params.actorId);
  const isScoped = roleCodes.size > 0 && [...roleCodes].every((code) => SCOPED_ROLE_CODES.has(code));

  if (isScoped) {
    const caller = await db.associate.findUnique({ where: { userId: params.actorId }, select: { id: true } });
    if (!caller) return [];
    const mode: ScopeMode = roleCodes.has("TEAM_LEAD") ? "OWN_AND_DOWNLINE" : "OWN";
    const accessible = await getAccessibleAssociateIds(db, caller.id, mode);
    where.sellingAssociateId = { in: accessible };
  }

  return db.booking.findMany({
    where,
    orderBy: params.draftsFirst ? [{ status: "asc" }, { bookingDate: "desc" }] : { bookingDate: "desc" },
    take: params.take,
  });
}

/** Whose bookings this actor may read: null means all of the organisation's,
 *  otherwise the associates whose bookings they may see (themself, plus the
 *  downline for a team lead). The rule listBookings applies, for readers that
 *  aggregate instead of listing (the sales report). Checks booking.read. */
export async function resolveBookingScope(
  db: PrismaClient,
  params: { actorId: string; projectId?: string },
): Promise<string[] | null> {
  await assertPermission(db, params.actorId, READ_PERMISSION, { projectId: params.projectId });
  const roleCodes = await resolveActorRoleCodes(db, params.actorId);
  const isScoped = roleCodes.size > 0 && [...roleCodes].every((code) => SCOPED_ROLE_CODES.has(code));
  if (!isScoped) return null;
  const caller = await db.associate.findUnique({ where: { userId: params.actorId }, select: { id: true } });
  if (!caller) return [];
  const mode: ScopeMode = roleCodes.has("TEAM_LEAD") ? "OWN_AND_DOWNLINE" : "OWN";
  return getAccessibleAssociateIds(db, caller.id, mode);
}

/** Same row-level scope as listBookings, for a single booking -- the
 *  back-office detail screen must not let a scoped ASSOCIATE/TEAM_LEAD view
 *  a booking outside their own/downline by guessing its id. Returns null
 *  (not a thrown error) both when the booking doesn't exist and when it
 *  exists but is out of scope, same "don't reveal existence" reasoning the
 *  GET /bookings/:id route already uses. */
export async function getBookingForActor(
  db: PrismaClient,
  params: { orgId: string; actorId: string; bookingId: string },
): Promise<(Booking & { costSheetLines: CostSheetLine[] }) | null> {
  await assertPermission(db, params.actorId, READ_PERMISSION);

  const booking = await getBooking(db, { orgId: params.orgId, bookingId: params.bookingId });
  if (!booking) return null;

  const roleCodes = await resolveActorRoleCodes(db, params.actorId);
  const isScoped = roleCodes.size > 0 && [...roleCodes].every((code) => SCOPED_ROLE_CODES.has(code));
  if (!isScoped) return booking;

  const caller = await db.associate.findUnique({ where: { userId: params.actorId }, select: { id: true } });
  if (!caller) return null;
  const mode: ScopeMode = roleCodes.has("TEAM_LEAD") ? "OWN_AND_DOWNLINE" : "OWN";
  const accessible = await getAccessibleAssociateIds(db, caller.id, mode);
  return accessible.includes(booking.sellingAssociateId) ? booking : null;
}
