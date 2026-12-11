// Showroom pushes (src/showroom-push.ts): after a plot's status changes, its
// project's plots go to the project's 3D showroom. Runs against LOCAL Docker
// Postgres like the other inventory tests, since what is pushed is read back
// from committed rows; only `fetch` is stubbed, because the showroom is another site.
import "dotenv/config";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { getPrismaClient } from "@desire/db";
import { acquireHold, releaseHold } from "../src/holds";
import { pushAllShowrooms, setShowroomPushScheduler, showroomLinks } from "../src/showroom-push";
import { blockUnit, unblockUnit } from "../src/units";
import type { AuditContext } from "../src/audit";

const db = getPrismaClient();
const ORG = "org_test_showroom";
const LINKED = "SHOWROOM_LINKED";
const UNLINKED = "SHOWROOM_UNLINKED";
const SHOWROOM_URL = "https://showroom.test/api/crm/plots";
const SECRET = "s".repeat(40);

const audit: AuditContext = { orgId: ORG, actorId: null, actorLabel: "test" };

async function reset() {
  await db.auditLog.deleteMany({ where: { orgId: ORG } });
  await db.unitStatusHistory.deleteMany({ where: { unit: { orgId: ORG } } });
  await db.unitHold.deleteMany({ where: { orgId: ORG } });
  await db.unit.deleteMany({ where: { orgId: ORG } });
  await db.priceListItem.deleteMany({ where: { priceList: { orgId: ORG } } });
  await db.priceList.deleteMany({ where: { orgId: ORG } });
  await db.unitType.deleteMany({ where: { orgId: ORG } });
  await db.associateGrade.deleteMany({ where: { associate: { orgId: ORG } } });
  await db.associate.deleteMany({ where: { orgId: ORG } });
  await db.userRole.deleteMany({ where: { role: { orgId: ORG } } });
  await db.rolePermission.deleteMany({ where: { role: { orgId: ORG } } });
  await db.role.deleteMany({ where: { orgId: ORG } });
  await db.user.deleteMany({ where: { orgId: ORG } });
  await db.project.deleteMany({ where: { orgId: ORG } });
  await db.grade.deleteMany({ where: { orgId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
}

/** Two holdable projects -- one linked to a showroom, one not -- with plots
 *  1, 2 and 3, an associate who may hold, and an admin who may block. */
async function seed() {
  await db.organization.create({ data: { id: ORG, name: "Showroom Test Org", legalName: "Showroom Test Org Pvt Ltd" } });
  const grade = await db.grade.create({ data: { orgId: ORG, code: "GS", name: "Test Grade", rank: 1, holdQuota: 10 } });
  const projects: Record<string, { id: string; plots: { id: string; unitNumber: string }[] }> = {};
  for (const code of [LINKED, UNLINKED]) {
    const project = await db.project.create({
      data: { orgId: ORG, code, name: code, reraRegNo: `P-${code}`, reraValidTill: new Date("2030-01-01"), holdTtlMinutes: 60 },
    });
    await db.priceList.create({
      data: { orgId: ORG, projectId: project.id, version: 1, name: "v1", status: "ACTIVE", validFrom: new Date("2020-01-01"), preparedById: "u_test" },
    });
    const plotType = await db.unitType.create({
      data: { orgId: ORG, projectId: project.id, code: "PLOT-200", name: "200 sq yd", areaBasis: "SQYD", saleableArea: "200.00" },
    });
    const plots = [];
    for (const unitNumber of ["1", "2", "3"]) {
      plots.push(await db.unit.create({ data: { orgId: ORG, projectId: project.id, unitTypeId: plotType.id, unitNumber } }));
    }
    projects[code] = { id: project.id, plots };
  }

  const holder = await db.user.create({ data: { orgId: ORG, email: "holder@showroom.test", name: "Holder", passwordHash: "unused" } });
  const associate = await db.associate.create({
    data: { orgId: ORG, userId: holder.id, code: "S-0001", engagementType: "EMPLOYEE", joinDate: new Date("2024-01-01") },
  });
  await db.associateGrade.create({ data: { associateId: associate.id, gradeId: grade.id, validFrom: new Date("2024-01-01") } });

  const admin = await db.user.create({ data: { orgId: ORG, email: "admin@showroom.test", name: "Admin", passwordHash: "unused" } });
  const role = await db.role.create({ data: { orgId: ORG, code: "ROLE_SHOWROOM_ADMIN", name: "Admin" } });
  const permission = await db.permission.upsert({
    where: { code: "unit.block" },
    update: {},
    create: { code: "unit.block", resource: "unit", action: "block" },
  });
  await db.rolePermission.create({ data: { roleId: role.id, permissionId: permission.id } });
  await db.userRole.create({ data: { userId: admin.id, roleId: role.id, projectId: null } });

  return {
    linked: projects[LINKED]!,
    unlinked: projects[UNLINKED]!,
    associateId: associate.id,
    adminAudit: { orgId: ORG, actorId: admin.id, actorLabel: "admin" } satisfies AuditContext,
  };
}

let fetchMock: Mock<typeof fetch>;
let world: Awaited<ReturnType<typeof seed>>;

/** What the showroom received, one entry per POST. */
function pushes() {
  return fetchMock.mock.calls.map(([url, init]) => {
    const body = JSON.parse(String(init?.body)) as { project: string; generatedAt: string; plots: { no: string; status: string }[] };
    return {
      url: String(url),
      authorization: (init?.headers as Record<string, string>).authorization,
      project: body.project,
      generatedAt: body.generatedAt,
      statuses: Object.fromEntries(body.plots.map((p) => [p.no, p.status])),
    };
  });
}

const hold = (unitId: string) => acquireHold(db, { orgId: ORG, unitId, associateId: world.associateId, audit });

beforeEach(async () => {
  await reset();
  world = await seed();
  fetchMock = vi.fn<typeof fetch>(async () => Response.json({ applied: true }));
  vi.stubGlobal("fetch", fetchMock);
  process.env.SHOWROOM_LINKS = JSON.stringify({ [LINKED]: { url: SHOWROOM_URL, secret: SECRET } });
  setShowroomPushScheduler(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.SHOWROOM_LINKS;
  setShowroomPushScheduler(null);
});

afterAll(async () => {
  await reset();
  await db.$disconnect();
});

describe("a plot whose status changes is pushed to its project's showroom", () => {
  it("a hold sends every plot of the project, that one HELD, with the link's secret", async () => {
    await hold(world.linked.plots[0]!.id);

    const sent = pushes();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: SHOWROOM_URL,
      authorization: `Bearer ${SECRET}`,
      project: LINKED,
      statuses: { "1": "HELD", "2": "AVAILABLE", "3": "AVAILABLE" },
    });
    expect(Number.isNaN(Date.parse(sent[0]!.generatedAt))).toBe(false);
  });

  it("releasing the hold sends the plot back as AVAILABLE, in a newer push", async () => {
    const { holdId } = await hold(world.linked.plots[0]!.id);
    await releaseHold(db, { holdId, reason: "RELEASED_BY_ASSOCIATE", audit });

    const [first, second] = pushes();
    expect(second!.statuses["1"]).toBe("AVAILABLE");
    expect(Date.parse(second!.generatedAt)).toBeGreaterThanOrEqual(Date.parse(first!.generatedAt));
  });

  it("a lapsed hold that is not swept yet goes out as AVAILABLE", async () => {
    const { holdId } = await hold(world.linked.plots[0]!.id);
    await db.unitHold.update({ where: { id: holdId }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    fetchMock.mockClear();

    await pushAllShowrooms(db);

    expect(pushes()).toHaveLength(1);
    expect(pushes()[0]!.statuses["1"]).toBe("AVAILABLE");
  });

  it("blocking three plots in one request sends one push, after the response", async () => {
    const tasks: Array<() => Promise<void>> = [];
    setShowroomPushScheduler((task) => tasks.push(task));

    for (const plot of world.linked.plots) {
      await blockUnit(db, { unitId: plot.id, reason: "survey", audit: world.adminAudit });
    }
    expect(fetchMock).not.toHaveBeenCalled(); // nothing goes out before the response
    for (const task of tasks) await task();

    expect(pushes()).toHaveLength(1);
    expect(pushes()[0]!.statuses).toEqual({ "1": "BLOCKED", "2": "BLOCKED", "3": "BLOCKED" });

    await unblockUnit(db, { unitId: world.linked.plots[1]!.id, audit: world.adminAudit });
    for (const task of tasks.splice(0)) await task();
    expect(pushes().at(-1)!.statuses["2"]).toBe("AVAILABLE");
  });

  it("a scheduler that refuses the work (no request) means the push is sent at once", async () => {
    setShowroomPushScheduler(() => {
      throw new Error("`after` was called outside a request scope");
    });
    await hold(world.linked.plots[0]!.id);
    expect(pushes()).toHaveLength(1);
  });
});

describe("what is never pushed", () => {
  it("nothing, without SHOWROOM_LINKS", async () => {
    delete process.env.SHOWROOM_LINKS;
    await hold(world.linked.plots[0]!.id);
    await pushAllShowrooms(db);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a project that has no showroom", async () => {
    await hold(world.unlinked.plots[0]!.id);
    await pushAllShowrooms(db);
    expect(pushes().map((p) => p.project)).toEqual([LINKED]);
  });
});

describe("a showroom that fails never fails the change", () => {
  it("an unreachable or slow showroom: the hold stands, and the failure is logged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValue(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));

    await expect(hold(world.linked.plots[0]!.id)).resolves.toMatchObject({ unitId: world.linked.plots[0]!.id });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(`showroom push for ${LINKED} failed: TimeoutError`));
  });

  it("a showroom that answers with an error is logged with its status", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValue(Response.json({ error: "Unauthorized" }, { status: 401 }));

    await hold(world.linked.plots[0]!.id);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(`showroom push for ${LINKED}: HTTP 401`));
  });
});

describe("SHOWROOM_LINKS", () => {
  it.each([
    ["not JSON", "{"],
    ["an array", JSON.stringify([{ url: SHOWROOM_URL, secret: SECRET }])],
    ["plain http to a real host", JSON.stringify({ [LINKED]: { url: "http://showroom.test/api/crm/plots", secret: SECRET } })],
    ["a short secret", JSON.stringify({ [LINKED]: { url: SHOWROOM_URL, secret: "short" } })],
    ["no url", JSON.stringify({ [LINKED]: { secret: SECRET } })],
  ])("links nothing when it is %s, and says so without the secret", async (_label, raw) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.SHOWROOM_LINKS = raw;

    expect(showroomLinks().size).toBe(0);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("SHOWROOM_LINKS is invalid"));
    expect(logged.mock.calls.flat().join(" ")).not.toContain(SECRET);
    await hold(world.linked.plots[0]!.id);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows plain http only for a showroom on this machine", () => {
    process.env.SHOWROOM_LINKS = JSON.stringify({ [LINKED]: { url: "http://127.0.0.1:3101/api/crm/plots", secret: SECRET } });
    expect(showroomLinks().get(LINKED)?.url).toBe("http://127.0.0.1:3101/api/crm/plots");
  });
});
