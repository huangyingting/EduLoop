import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupOrganizationRetention } from "@/lib/organizations";
import { prisma } from "@/lib/prisma";
import { createConsentingUser } from "./fixtures";

const userId = "retention-concurrency-user";
const slug = "retention-concurrency";
const postgres = process.env.DATABASE_URL?.startsWith("postgres");

describe.skipIf(!postgres)("concurrent organization retention", () => {
  beforeAll(async () => {
    const organization = await prisma.organization.create({ data: { slug, name: "Retention", retentionDays: 90 } });
    await createConsentingUser(userId);
    await prisma.user.update({ where: { id: userId }, data: { organizationId: organization.id } });
    const old = new Date("2020-01-01T00:00:00.000Z");
    await prisma.user.update({ where: { id: userId }, data: { createdAt: old, updatedAt: old } });
    await prisma.learnerProfile.update({ where: { userId }, data: { updatedAt: old, lastActiveOn: null } });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.organization.deleteMany({ where: { slug } });
    await prisma.$disconnect();
  });

  it("does not delete an account whose activity commits while cleanup waits", async () => {
    let release!: () => void;
    let ready!: (pid: number) => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<number>((resolve) => { ready = resolve; });
    const activity = prisma.$transaction(async (transaction) => {
      const [{ pid }] = await transaction.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await transaction.learnerProfile.update({ where: { userId }, data: { lastActiveOn: "2026-01-01" } });
      ready(pid);
      await gate;
    }, { timeout: 20_000 });
    const pid = await started;
    const cleanup = cleanupOrganizationRetention(new Date("2026-01-02T00:00:00.000Z"));
    let blocked = false;
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const rows = await prisma.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))) AS blocked
        `;
        if (rows[0].blocked) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      release();
    }
    await activity;
    const deleted = await cleanup;
    expect(blocked).toBe(true);
    expect(deleted[slug]).toBe(0);
    expect(await prisma.user.findUnique({ where: { id: userId } })).not.toBeNull();
  }, 20_000);
});
