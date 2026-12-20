import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatalogImportRefused, importCatalog, type CatalogQuestion } from "@/lib/catalog-import";
import { normalizeSourceQuestion } from "@/lib/content";
import { findAttemptQuestion, recordLearnerAttempt } from "@/lib/practice/attempts";
import { contestResult, saveContestAnswers, submitContest } from "@/lib/practice/contests";
import { gradeResponse } from "@/lib/practice/grading";
import { prisma } from "@/lib/prisma";

const sourceFile = "catalog-import-integration.json";
const subjectName = "导入测试数学";
const bandName = "导入测试初中";
const gradeName = "导入测试七年级";
const userId = "catalog-import-learner";
const questionIds = Array.from({ length: 8 }, (_, index) => `catalog-import-question-${index + 1}`);
const dimensionKeys = ["TOPIC", "SKILL", "FORMAT"] as const;
let createdDimensionIds: string[] = [];
let preexistingTagIds = new Set<string>();

function catalogQuestion(id: string, stem = `${id}: 1 + 1 等于？`): CatalogQuestion {
  const normalized = normalizeSourceQuestion({
    id,
    subject: "数学",
    grade: "七年级",
    type: "单选题",
    difficulty: "容易",
    sourcePaper: "",
    stem,
    options: { A: "1", B: "2" },
    answer: "B",
    solutions: ["1 + 1 = 2。"],
    tags: [],
  }, sourceFile);
  return { ...normalized, subjectName, gradeBandName: bandName, gradeName };
}

function catalog(ids: string[]) {
  return ids.map((id) => catalogQuestion(id));
}

const scope = { deleteScope: { sourceFiles: [sourceFile] } };

beforeAll(async () => {
  preexistingTagIds = new Set((await prisma.tag.findMany({ select: { id: true } })).map(({ id }) => id));
  const subject = await prisma.subject.create({ data: { slug: "catalog-import-math", name: subjectName, icon: "∑", color: "#6c5ce7" } });
  const band = await prisma.gradeBand.create({ data: { slug: "catalog-import-middle", name: bandName } });
  await prisma.grade.create({ data: { slug: "catalog-import-grade-7", name: gradeName, sortOrder: 7, gradeBandId: band.id } });
  createdDimensionIds = [];
  for (const [index, key] of dimensionKeys.entries()) {
    const existing = await prisma.tagDimension.findUnique({ where: { key } });
    if (!existing) {
      const created = await prisma.tagDimension.create({ data: { key, label: key, sortOrder: index } });
      createdDimensionIds.push(created.id);
    }
  }
  await prisma.user.create({ data: {
    id: userId,
    email: "catalog-import-learner@example.com",
    learner: { create: {} },
  } });
  expect(subject.id).toBeTruthy();
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.contestPaper.deleteMany({ where: { key: { in: ["2098-amc-10a", "2098-amc-12b"] } } });
  await prisma.question.deleteMany({ where: { sourceFile } });
  await prisma.tag.deleteMany({ where: { id: { notIn: [...preexistingTagIds] }, questions: { none: {} } } });
  await prisma.tagDimension.deleteMany({ where: { id: { in: createdDimensionIds } } });
  await prisma.grade.deleteMany({ where: { slug: "catalog-import-grade-7" } });
  await prisma.gradeBand.deleteMany({ where: { slug: "catalog-import-middle" } });
  await prisma.subject.deleteMany({ where: { slug: { in: ["catalog-import-math", "catalog-import-secondary"] } } });
  await prisma.$disconnect();
});

describe("catalog import lifecycle", () => {
  it("deletes removed questions together with their learner and moderation history", async () => {
    const first = await importCatalog(prisma, catalog(questionIds), scope);
    expect(first).toMatchObject({ created: 8, updated: 0, deleted: 0 });

    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    const removedId = questionIds[1];
    const paperKey = "2098-amc-10a";
    await prisma.contestPaper.create({ data: {
      key: paperKey, year: 2098, contest: "AMC 10A", level: "AMC-10", questionCount: 2, durationMinutes: 75,
      slots: { create: [{ questionId: questionIds[0], problemNumber: 1 }, { questionId: removedId, problemNumber: 2 }] },
    } });
    const submitted = await prisma.contestSession.create({ data: {
      learnerId: learner.id, paperKey, status: "SUBMITTED", answersJson: "{\"1\":\"B\",\"2\":\"A\"}",
      deadlineAt: new Date(), score: 6, correctCount: 1, wrongCount: 1, blankCount: 0,
    } });
    const active = await prisma.contestSession.create({ data: {
      learnerId: learner.id, paperKey, activeKey: learner.id, answersJson: "{\"1\":\"B\",\"2\":\"A\"}", deadlineAt: new Date(Date.now() + 60_000),
    } });
    const submitting = await prisma.contestSession.create({ data: {
      learnerId: learner.id, paperKey, status: "SUBMITTING", answersJson: "{\"1\":\"B\",\"2\":\"A\"}", deadlineAt: new Date(),
    } });
    await prisma.practiceAttempt.create({ data: {
      learnerId: learner.id, questionId: removedId, contestSessionId: submitted.id, clientAttemptId: `contest-${submitted.id}-2`,
      response: "[\"A\"]", isCorrect: false, earnedXp: 2,
    } });
    await prisma.reviewItem.create({ data: {
      learnerId: learner.id, questionId: removedId, lastAttemptAt: new Date(),
    } });
    await prisma.savedQuestion.create({ data: { learnerId: learner.id, questionId: removedId } });
    const report = await prisma.questionReport.create({ data: {
      learnerId: learner.id, questionId: removedId, category: "UNCLEAR",
    } });
    await prisma.contentReviewAction.create({ data: { reportId: report.id, action: "NOTE" } });
    await prisma.practiceAttempt.create({ data: {
      learnerId: learner.id, questionId: questionIds[0], contestSessionId: submitted.id, clientAttemptId: `contest-${submitted.id}-1`,
      response: "[\"B\"]", isCorrect: true, earnedXp: 5,
    } });
    // Counters that still include the removed question's attempt.
    await prisma.learnerProfile.update({ where: { id: learner.id }, data: { xp: 7, totalAttempts: 2 } });

    const dryRun = await importCatalog(prisma, catalog(questionIds.filter((id) => id !== removedId)), {
      ...scope,
      dryRun: true,
    });
    expect(dryRun).toMatchObject({ dryRun: true, deleted: 1 });
    expect(await prisma.question.findUnique({ where: { id: removedId } })).not.toBeNull();

    const second = await importCatalog(prisma, catalog(questionIds.filter((id) => id !== removedId)), scope);
    expect(second).toMatchObject({ deleted: 1, updated: 0, unchanged: 7 });
    expect(await prisma.question.findUnique({ where: { id: removedId } })).toBeNull();
    expect(await prisma.practiceAttempt.count({ where: { questionId: removedId } })).toBe(0);
    expect(await prisma.reviewItem.count({ where: { questionId: removedId } })).toBe(0);
    expect(await prisma.savedQuestion.count({ where: { questionId: removedId } })).toBe(0);
    expect(await prisma.questionReport.count({ where: { questionId: removedId } })).toBe(0);
    expect(await prisma.contentReviewAction.count({ where: { reportId: report.id } })).toBe(0);
    expect(await prisma.catalogRelease.findFirstOrThrow({ orderBy: { completedAt: "desc" } })).toMatchObject({ deleted: 1 });
    expect(await prisma.learnerProfile.findUniqueOrThrow({ where: { id: learner.id } })).toMatchObject({ xp: 5, totalAttempts: 1, level: 1 });
    expect(await prisma.dailyActivity.findMany({ where: { learnerId: learner.id }, select: { attempts: true, correct: true, earnedXp: true } }))
      .toEqual([{ attempts: 1, correct: 1, earnedXp: 5 }]);
    expect(await prisma.learnerSubjectStat.findMany({ where: { learnerId: learner.id }, select: { attempts: true, correct: true } }))
      .toEqual([{ attempts: 1, correct: 1 }]);
    expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: submitted.id } }))
      .toMatchObject({ answersJson: "{\"1\":\"B\"}", score: 7.5, correctCount: 1, wrongCount: 0, blankCount: 1 });
    expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: active.id } })).toMatchObject({ answersJson: "{\"1\":\"B\"}" });
    expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: submitting.id } })).toMatchObject({ answersJson: "{\"1\":\"B\"}" });
    expect(await saveContestAnswers(learner.id, active.id, { 2: "A" })).toEqual({ status: "SAVED", answers: { 1: "B" } });
    expect(await submitContest(learner.id, submitting.id)).toMatchObject({
      status: "GRADED", result: { score: 7.5, correct: 1, wrong: 0, blank: 1 },
    });

    const restored = await importCatalog(prisma, catalog(questionIds), scope);
    expect(restored).toMatchObject({ created: 1, deleted: 0, unchanged: 7 });
    expect(await prisma.question.findUniqueOrThrow({ where: { id: removedId } })).toMatchObject({ status: "PUBLISHED" });
    await prisma.contestPaperSlot.create({ data: { paperKey, problemNumber: 2, questionId: removedId } });
    expect((await contestResult(learner.id, submitted.id))?.problems[1]).toMatchObject({ response: null, isCorrect: null });
    await prisma.practiceAttempt.deleteMany({ where: { learnerId: learner.id } });
    await prisma.contestPaper.delete({ where: { key: paperKey } });
  });

  it("skips an unchanged catalog and rewrites only changed questions", async () => {
    const before = new Map((await prisma.question.findMany({
      where: { sourceFile }, select: { id: true, updatedAt: true },
    })).map(({ id, updatedAt }) => [id, updatedAt.getTime()]));
    const releasesBefore = await prisma.catalogRelease.count();

    const noOp = await importCatalog(prisma, catalog(questionIds), scope);
    expect(noOp).toMatchObject({ skipped: true, created: 0, updated: 0, unchanged: 8 });
    expect(await prisma.catalogRelease.count()).toBe(releasesBefore);

    const editedId = questionIds[4];
    const edited = await importCatalog(prisma, questionIds.map((id) => (
      id === editedId ? catalogQuestion(id, `${id}: 2 + 2 等于？`) : catalogQuestion(id)
    )), scope);
    expect(edited).toMatchObject({ skipped: false, updated: 1, unchanged: 7 });
    const after = await prisma.question.findMany({ where: { sourceFile }, select: { id: true, stem: true, updatedAt: true } });
    for (const question of after) {
      if (question.id === editedId) expect(question.stem).toContain("2 + 2");
      else expect(question.updatedAt.getTime()).toBe(before.get(question.id));
    }
    expect(await prisma.questionOption.count({ where: { questionId: editedId } })).toBe(2);
    expect(await prisma.catalogRelease.findFirstOrThrow({ orderBy: { completedAt: "desc" } }))
      .toMatchObject({ scope: `files:${sourceFile}`, updated: 1, unchanged: 7, manifestHash: edited.manifestHash });
    await importCatalog(prisma, catalog(questionIds), scope);
  });

  it("rebuilds derived hints on import while preserving curated ones", async () => {
    const questionId = questionIds[7];
    await prisma.questionHint.create({ data: { questionId, position: 5, content: "编辑补充的提示", source: "CURATED" } });
    const withHint = (id: string) => ({ ...catalogQuestion(id, `${id}: 3 + 4 等于？`), hints: [{ position: 0, content: "这道题考查：加法。" }] });
    await importCatalog(prisma, questionIds.map((id) => (id === questionId ? withHint(id) : catalogQuestion(id))), scope);
    expect((await prisma.questionHint.findMany({ where: { questionId }, orderBy: { position: "asc" } })).map(({ source, content }) => ({ source, content })))
      .toEqual([{ source: "DERIVED", content: "这道题考查：加法。" }, { source: "CURATED", content: "编辑补充的提示" }]);

    await importCatalog(prisma, catalog(questionIds), scope);
    expect(await prisma.questionHint.findMany({ where: { questionId }, select: { source: true } })).toEqual([{ source: "CURATED" }]);
  });

  it("rebuilds contest papers and slots from provenance", async () => {
    const [first, second] = questionIds;
    const slot = (problemNumber: number) => ({ paperKey: "2098-amc-12b", year: 2098, contest: "AMC 12B", level: "AMC-12" as const, problemNumber });
    await importCatalog(prisma, questionIds.map((id) => (
      id === first ? { ...catalogQuestion(id, `${id}: 5 + 5 等于？`), paperSlots: [slot(1)] }
        : id === second ? { ...catalogQuestion(id, `${id}: 6 + 6 等于？`), paperSlots: [slot(2)] }
          : catalogQuestion(id)
    )), scope);
    expect(await prisma.contestPaper.findUniqueOrThrow({ where: { key: "2098-amc-12b" } }))
      .toMatchObject({ level: "AMC-12", questionCount: 25, durationMinutes: 75 });
    expect(await prisma.contestPaperSlot.findMany({ where: { paperKey: "2098-amc-12b" }, orderBy: { problemNumber: "asc" }, select: { questionId: true } }))
      .toEqual([{ questionId: first }, { questionId: second }]);
    await importCatalog(prisma, catalog(questionIds), scope);
    expect(await prisma.contestPaperSlot.count({ where: { paperKey: "2098-amc-12b" } })).toBe(0);
    await prisma.contestPaper.delete({ where: { key: "2098-amc-12b" } });
  });

  it("refuses to remap contest slots with existing sessions", async () => {
    const [first, second] = questionIds;
    const slot = (problemNumber: number) => ({ paperKey: "2098-amc-12b", year: 2098, contest: "AMC 12B", level: "AMC-12" as const, problemNumber });
    const withSlots = (firstNumber: number) => questionIds.map((id) => (
      id === first ? { ...catalogQuestion(id), paperSlots: [slot(firstNumber)] }
        : id === second ? { ...catalogQuestion(id), paperSlots: [slot(2)] } : catalogQuestion(id)
    ));
    await importCatalog(prisma, withSlots(1), scope);
    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    const session = await prisma.contestSession.create({ data: {
      learnerId: learner.id, paperKey: "2098-amc-12b", answersJson: "{\"1\":\"B\"}", deadlineAt: new Date(),
    } });
    const textOnly = withSlots(1).map((question) => question.id === first ? { ...question, stem: "Updated text" } : question);
    await expect(importCatalog(prisma, textOnly, scope)).resolves.toMatchObject({ updated: 1 });
    const addedSlot = withSlots(1).map((question) => question.id === questionIds[2] ? { ...question, paperSlots: [slot(3)] } : question);
    await expect(importCatalog(prisma, addedSlot, scope)).rejects.toThrow(CatalogImportRefused);
    await expect(importCatalog(prisma, withSlots(3), { ...scope, dryRun: true })).rejects.toThrow(CatalogImportRefused);
    await expect(importCatalog(prisma, withSlots(3), scope)).rejects.toThrow(CatalogImportRefused);
    expect(await prisma.contestPaperSlot.findFirstOrThrow({ where: { paperKey: "2098-amc-12b", questionId: first } }))
      .toMatchObject({ problemNumber: 1 });
    expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: session.id } })).toMatchObject({ answersJson: "{\"1\":\"B\"}" });
    await prisma.contestSession.delete({ where: { id: session.id } });
    await importCatalog(prisma, withSlots(3), scope);
    await importCatalog(prisma, catalog(questionIds), scope);
    await prisma.contestPaper.delete({ where: { key: "2098-amc-12b" } });
  });

  it("regrades learner and contest results when an imported answer key changes", async () => {
    const id = questionIds[0];
    const paperKey = "2098-amc-12b";
    const slot = { paperKey, year: 2098, contest: "AMC 12B", level: "AMC-12" as const, problemNumber: 1 };
    const withAnswer = (answer: string) => questionIds.map((questionId) => (
      questionId === id ? { ...catalogQuestion(id), answer, correctAnswer: JSON.stringify([answer]), paperSlots: [slot] } : catalogQuestion(questionId)
    ));
    await importCatalog(prisma, withAnswer("B"), scope);
    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    const session = await prisma.contestSession.create({ data: {
      learnerId: learner.id, paperKey, status: "SUBMITTED", answersJson: "{\"1\":\"B\"}", deadlineAt: new Date(),
      score: 42, correctCount: 1, blankCount: 24, wrongCount: 0,
    } });
    const question = await findAttemptQuestion(id);
    if (!question) throw new Error("Missing question.");
    const grading = gradeResponse(question, ["B"]);
    if (!grading.ok) throw new Error("Invalid response.");
    await recordLearnerAttempt({
      learnerId: learner.id, question, grading, contestSessionId: session.id,
      input: { questionId: id, response: ["B"], clientAttemptId: `contest-${session.id}-1` },
    });
    await importCatalog(prisma, withAnswer("A"), scope);
    expect(await prisma.practiceAttempt.findFirstOrThrow({ where: { contestSessionId: session.id } })).toMatchObject({ isCorrect: false });
    expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: session.id } }))
      .toMatchObject({ score: 36, correctCount: 0, wrongCount: 1, blankCount: 24 });
    expect(await prisma.learnerSubjectStat.findUniqueOrThrow({
      where: { learnerId_subjectId: { learnerId: learner.id, subjectId: question.subjectId } },
    })).toMatchObject({ attempts: 1, correct: 0 });
    const selfAssessed = withAnswer("A").map((item) => item.id === id ? { ...item, isAutoGradable: false, correctAnswer: null } : item);
    await expect(importCatalog(prisma, selfAssessed, { ...scope, dryRun: true })).rejects.toThrow(CatalogImportRefused);
    await expect(importCatalog(prisma, selfAssessed, scope)).rejects.toThrow(CatalogImportRefused);
    expect(await prisma.question.findUniqueOrThrow({ where: { id } })).toMatchObject({ correctAnswer: "[\"A\"]" });
    await prisma.practiceAttempt.deleteMany({ where: { contestSessionId: session.id } });
    await prisma.contestSession.delete({ where: { id: session.id } });
    await expect(importCatalog(prisma, selfAssessed, scope)).resolves.toMatchObject({ updated: 1 });
    await prisma.contestPaper.delete({ where: { key: paperKey } });
    await importCatalog(prisma, catalog(questionIds), scope);
  });

  it("rebuilds learner statistics when imported subjects and topics change", async () => {
    const id = questionIds[0];
    const secondary = await prisma.subject.create({ data: {
      slug: "catalog-import-secondary", name: "Import secondary", icon: "∑", color: "#6c5ce7",
    } });
    const topic = { dimension: "TOPIC" as const, slug: "catalog-import-topic", label: "Import topic", confidence: 1, source: "IMPORT" as const };
    const metadata = (subject: string, tagged: boolean) => questionIds.map((questionId) => (
      questionId === id ? { ...catalogQuestion(id), subjectName: subject, tags: tagged ? [topic] : [] } : catalogQuestion(questionId)
    ));
    await importCatalog(prisma, metadata(subjectName, false), scope);
    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    const question = await findAttemptQuestion(id);
    if (!question) throw new Error("Missing question.");
    const grading = gradeResponse(question, ["B"]);
    if (!grading.ok) throw new Error("Invalid response.");
    await recordLearnerAttempt({ learnerId: learner.id, question, grading, input: { questionId: id, response: ["B"] } });
    await importCatalog(prisma, metadata(secondary.name, true), scope);
    expect(await prisma.learnerSubjectStat.findMany({ where: { learnerId: learner.id }, select: { subjectId: true, attempts: true, correct: true } }))
      .toEqual([{ subjectId: secondary.id, attempts: 1, correct: 1 }]);
    expect(await prisma.learnerTopicStat.findMany({ where: { learnerId: learner.id }, select: { subjectId: true, attempts: true, correct: true } }))
      .toEqual([{ subjectId: secondary.id, attempts: 1, correct: 1 }]);
    await importCatalog(prisma, metadata(subjectName, false), scope);
    expect(await prisma.learnerTopicStat.count({ where: { learnerId: learner.id } })).toBe(0);
    await prisma.practiceAttempt.deleteMany({ where: { learnerId: learner.id, questionId: id } });
    await prisma.subject.delete({ where: { id: secondary.id } });
    await importCatalog(prisma, catalog(questionIds), scope);
  });

  it.skipIf(!process.env.DATABASE_URL?.startsWith("postgres"))("includes in-flight attempts when an imported key changes", async () => {
    const id = questionIds[0];
    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    let release!: () => void;
    let ready!: (pid: number) => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<number>((resolve) => { ready = resolve; });
    const attempt = prisma.$transaction(async (transaction) => {
      const [{ pid }] = await transaction.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await transaction.$queryRaw`SELECT "id" FROM "Question" WHERE "id" = ${id} FOR SHARE`;
      await transaction.practiceAttempt.create({ data: {
        learnerId: learner.id, questionId: id, response: "[\"B\"]", isCorrect: true,
      } });
      ready(pid);
      await gate;
    }, { timeout: 20_000 });
    const pid = await started;
    const edited = catalog(questionIds).map((question) => question.id === id
      ? { ...question, answer: "A", correctAnswer: "[\"A\"]" } : question);
    const imported = importCatalog(prisma, edited, scope);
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
    await attempt;
    await imported;
    expect(blocked).toBe(true);
    expect(await prisma.practiceAttempt.findFirstOrThrow({ where: { learnerId: learner.id, questionId: id } }))
      .toMatchObject({ isCorrect: false });
    await prisma.practiceAttempt.deleteMany({ where: { learnerId: learner.id, questionId: id } });
    await importCatalog(prisma, catalog(questionIds), scope);
  }, 20_000);

  it.skipIf(!process.env.DATABASE_URL?.startsWith("postgres"))("locks removed questions before learners while regrading", async () => {
    const [editedId, removedId] = questionIds;
    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    await prisma.practiceAttempt.create({ data: {
      learnerId: learner.id, questionId: editedId, response: "[\"B\"]", isCorrect: true,
    } });
    let release!: () => void;
    let ready!: (pid: number) => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<number>((resolve) => { ready = resolve; });
    const attempt = prisma.$transaction(async (transaction) => {
      const [{ pid }] = await transaction.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await transaction.$queryRaw`SELECT "id" FROM "Question" WHERE "id" = ${removedId} FOR SHARE`;
      ready(pid);
      await gate;
      await transaction.$executeRaw`UPDATE "LearnerProfile" SET "id" = "id" WHERE "id" = ${learner.id}`;
      await transaction.practiceAttempt.create({ data: {
        learnerId: learner.id, questionId: removedId, response: "[\"B\"]", isCorrect: true,
      } });
    }, { timeout: 20_000 });
    const pid = await started;
    const edited = catalog(questionIds.filter((id) => id !== removedId)).map((question) => question.id === editedId
      ? { ...question, answer: "A", correctAnswer: "[\"A\"]" } : question);
    const imported = importCatalog(prisma, edited, scope);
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
    await Promise.all([attempt, imported]);
    expect(blocked).toBe(true);
    expect(await prisma.question.findUnique({ where: { id: removedId } })).toBeNull();
    expect(await prisma.practiceAttempt.findFirstOrThrow({ where: { learnerId: learner.id, questionId: editedId } }))
      .toMatchObject({ isCorrect: false });
    await prisma.practiceAttempt.deleteMany({ where: { learnerId: learner.id, questionId: editedId } });
    await importCatalog(prisma, catalog(questionIds), scope);
  }, 20_000);

  it("rolls back every write when an import fails partway through", async () => {
    const broken = catalog(questionIds).map((question, index) => (
      index === 6 ? { ...question, stem: "changed before failure", gradeName: "不存在的年级" } : question
    ));
    broken[1] = { ...broken[1], stem: "this change must roll back" };
    // Two-question batches make the first changed batch write before the
    // later invalid batch throws, so this exercises a real rollback.
    await expect(importCatalog(prisma, broken, { ...scope, batchSize: 2 })).rejects.toThrow(/Unknown grade/);
    expect(await prisma.question.findUniqueOrThrow({ where: { id: questionIds[1] } }))
      .toMatchObject({ stem: expect.not.stringContaining("roll back") });
  });

  it("refuses mass deletion unless it is explicitly allowed", async () => {
    const remaining = questionIds.slice(0, 2);
    await expect(importCatalog(prisma, catalog(remaining), scope)).rejects.toBeInstanceOf(CatalogImportRefused);
    expect(await prisma.question.count({ where: { sourceFile, status: "PUBLISHED" } })).toBe(8);

    await expect(importCatalog(prisma, [], scope)).rejects.toThrow(/empty/);

    const allowed = await importCatalog(prisma, catalog(remaining), { ...scope, allowDelete: 6 });
    expect(allowed.deleted).toBe(6);
    expect(await prisma.question.count({ where: { sourceFile } })).toBe(2);
    await importCatalog(prisma, catalog(questionIds), scope);
  });
});
