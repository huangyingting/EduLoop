import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { findAttemptQuestion, recordLearnerAttempt } from "@/lib/practice/attempts";
import { gradeResponse } from "@/lib/practice/grading";
import { reconcileLearnerHistory, removeQuestionHistory } from "@/lib/practice/history-removal";
import { createCatalogFixture, createChoiceQuestion, createConsentingUser, type CatalogFixture } from "./fixtures";

const prefix = "reconciliation-concurrency";
const userId = `${prefix}-learner`;
const questionId = `${prefix}-question`;
const postgres = process.env.DATABASE_URL?.startsWith("postgres");
let catalog: CatalogFixture;

describe.skipIf(!postgres)("concurrent learner reconciliation", () => {
  beforeAll(async () => {
    catalog = await createCatalogFixture(prefix);
    await createChoiceQuestion(catalog, questionId);
    await createConsentingUser(userId);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await catalog.cleanup();
    await prisma.$disconnect();
  });

  it("preserves an attempt submitted while counters are being rebuilt", async () => {
    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    const question = await findAttemptQuestion(questionId);
    if (!question) throw new Error("Missing question.");
    const grading = gradeResponse(question, ["B"]);
    if (!grading.ok) throw new Error("Invalid response.");
    let release!: () => void;
    let ready!: (pid: number) => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const captured = new Promise<number>((resolve) => { ready = resolve; });
    const reconciliation = prisma.$transaction(async (transaction) => {
      const [{ pid }] = await transaction.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      const instrumented = new Proxy(transaction, {
        get(target, property, receiver) {
          if (property !== "practiceAttempt") return Reflect.get(target, property, receiver);
          return new Proxy(target.practiceAttempt, {
            get(delegate, method, delegateReceiver) {
              if (method !== "findMany") return Reflect.get(delegate, method, delegateReceiver);
              return async (...args: Parameters<typeof delegate.findMany>) => {
                const result = await delegate.findMany(...args);
                ready(pid);
                await gate;
                return result;
              };
            },
          });
        },
      });
      await reconcileLearnerHistory(instrumented, [learner.id]);
    }, { timeout: 20_000 });
    const pid = await captured;
    let finished = false;
    const attempt = recordLearnerAttempt({ learnerId: learner.id, question, grading, input: { questionId, response: ["B"] } })
      .finally(() => { finished = true; });
    try {
      for (let index = 0; index < 100 && !finished; index += 1) {
        const [row] = await prisma.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))) AS blocked
        `;
        if (row.blocked) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      release();
    }
    const [outcome] = await Promise.all([attempt, reconciliation]);
    expect(outcome.status).toBe("RECORDED");
    if (outcome.status !== "RECORDED") throw new Error("Attempt was not recorded.");
    expect(await prisma.learnerProfile.findUniqueOrThrow({ where: { id: learner.id } }))
      .toMatchObject({ totalAttempts: 1, xp: outcome.result.earnedXp });
    expect(await prisma.learnerSubjectStat.findUniqueOrThrow({
      where: { learnerId_subjectId: { learnerId: learner.id, subjectId: catalog.subjectId } },
    })).toMatchObject({ attempts: 1, correct: 1 });
    expect(await prisma.dailyActivity.findFirstOrThrow({ where: { learnerId: learner.id } })).toMatchObject({ attempts: 1, correct: 1 });
  }, 20_000);

  it("waits for in-flight answers before deleting a question and its history", async () => {
    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    let release!: () => void;
    let ready!: (pid: number) => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<number>((resolve) => { ready = resolve; });
    const answer = prisma.$transaction(async (transaction) => {
      const [{ pid }] = await transaction.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await transaction.$queryRaw`SELECT "id" FROM "Question" WHERE "id" = ${questionId} FOR SHARE`;
      await transaction.practiceAttempt.create({
        data: { learnerId: learner.id, questionId, response: "[\"B\"]", isCorrect: true, earnedXp: 0 },
      });
      ready(pid);
      await gate;
    }, { timeout: 20_000 });
    const pid = await started;
    const removal = prisma.$transaction(async (transaction) => {
      const result = await removeQuestionHistory(transaction, [questionId]);
      await transaction.question.delete({ where: { id: questionId } });
      return result;
    }, { timeout: 20_000 });
    let blocked = false;
    try {
      for (let index = 0; index < 100; index += 1) {
        const [row] = await prisma.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))) AS blocked
        `;
        if (row.blocked) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      release();
    }
    await answer;
    expect(await removal).toEqual({ attempts: 2, learners: 1 });
    expect(blocked).toBe(true);
    expect(await prisma.learnerProfile.findUniqueOrThrow({ where: { id: learner.id } }))
      .toMatchObject({ totalAttempts: 0, xp: 0 });
    expect(await prisma.learnerSubjectStat.count({ where: { learnerId: learner.id } })).toBe(0);
  }, 20_000);
});
