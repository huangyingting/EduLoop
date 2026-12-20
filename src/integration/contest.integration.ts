import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as listContests } from "@/app/api/contests/route";
import { GET as getContestSession, PATCH as saveContestAnswers } from "@/app/api/contests/session/route";
import { POST as startContest } from "@/app/api/contests/start/route";
import { POST as submitContest } from "@/app/api/contests/submit/route";
import { invalidateCatalogCache } from "@/lib/catalog-cache";
import { USER_ROLE } from "@/lib/domain-constants";
import * as attempts from "@/lib/practice/attempts";
import { removeQuestionHistory } from "@/lib/practice/history-removal";
import { prisma } from "@/lib/prisma";
import { createRevision, reviewRevision } from "@/lib/studio/revisions";
import {
  authCookie,
  createCatalogFixture,
  createChoiceQuestion,
  createConsentingUser,
  integrationHeaders,
  jsonRequest,
  type CatalogFixture,
} from "./fixtures";

const prefix = "contest-flow";
const userId = `${prefix}-learner`;
const raceUserId = `${prefix}-race-learner`;
const editorId = `${prefix}-editor`;
const paperKey = "2099-amc-10a";
const otherPaperKey = "2099-amc-10b";
const deletedPaperKey = "2099-amc-10p";
let catalog: CatalogFixture;

function getRequest(url: string, cookie: string) {
  return new NextRequest(url, { headers: { ...integrationHeaders, cookie } });
}

async function createPaper(key: string, correctAnswers: string[]) {
  await prisma.contestPaper.create({ data: {
    key, year: 2099, contest: key.endsWith("a") ? "AMC 10A" : "AMC 10B", level: "AMC-10",
    questionCount: correctAnswers.length, durationMinutes: 75,
  } });
  for (const [index, correct] of correctAnswers.entries()) {
    const id = `${prefix}-${key}-${index + 1}`;
    await createChoiceQuestion(catalog, id, { correct });
    await prisma.contestPaperSlot.create({ data: { paperKey: key, problemNumber: index + 1, questionId: id } });
  }
}

beforeAll(async () => {
  catalog = await createCatalogFixture(prefix);
  await createPaper(paperKey, ["B", "B", "B"]);
  await createPaper(otherPaperKey, ["A", "B"]);
  await createConsentingUser(userId);
  await createConsentingUser(raceUserId);
  await prisma.user.create({ data: { id: editorId, email: `${editorId}@example.com`, role: USER_ROLE.CONTENT_EDITOR } });
  invalidateCatalogCache();
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [userId, raceUserId, editorId] } } });
  await prisma.contestPaper.deleteMany({ where: { key: { in: [paperKey, otherPaperKey, deletedPaperKey] } } });
  await catalog.cleanup();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.$disconnect();
});

describe("AMC contest mode", () => {
  let sessionId = "";

  it("lists complete papers and starts one timed session without revealing answers", async () => {
    const cookie = await authCookie(userId);
    const list = await (await listContests(getRequest("http://localhost/api/contests?level=AMC-10", cookie))).json();
    expect(list.papers).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: paperKey, available: true, bestScore: null, attempts: 0, durationMinutes: 75 }),
    ]));
    expect(list.activeSession).toBeNull();

    const started = await startContest(jsonRequest("http://localhost/api/contests/start", "POST", { paperKey }, cookie));
    expect(started.status).toBe(201);
    const view = await started.json();
    sessionId = view.id;
    expect(view.questions.map(({ number }: { number: number }) => number)).toEqual([1, 2, 3]);
    expect(JSON.stringify(view)).not.toMatch(/correctAnswer|"answer"|explanation/);
    expect(new Date(view.deadlineAt).getTime() - new Date(view.startedAt).getTime()).toBeGreaterThan(74 * 60_000);

    const resumed = await startContest(jsonRequest("http://localhost/api/contests/start", "POST", { paperKey }, cookie));
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).id).toBe(sessionId);
    const other = await startContest(jsonRequest("http://localhost/api/contests/start", "POST", { paperKey: otherPaperKey }, cookie));
    expect(other.status).toBe(409);
    expect((await other.json()).details).toEqual({ sessionId, paperKey });
  });

  it("autosaves answers, scores with AMC rules, and records each answered problem once", async () => {
    const cookie = await authCookie(userId);
    const saved = await saveContestAnswers(jsonRequest("http://localhost/api/contests/session", "PATCH", {
      sessionId, answers: { 1: "B", 2: "A", 3: "C" },
    }, cookie));
    expect(await saved.json()).toEqual({ answers: { 1: "B", 2: "A", 3: "C" } });
    await saveContestAnswers(jsonRequest("http://localhost/api/contests/session", "PATCH", { sessionId, answers: { 3: null } }, cookie));

    const original = attempts.findAttemptQuestion;
    const stale = vi.spyOn(attempts, "findAttemptQuestion").mockImplementationOnce(async (questionId) => {
      const question = await original(questionId);
      await prisma.question.update({ where: { id: questionId }, data: { updatedAt: new Date("2000-01-01T00:00:00.000Z") } });
      return question;
    });
    try {
      const retry = await submitContest(jsonRequest("http://localhost/api/contests/submit", "POST", { sessionId }, cookie));
      expect(retry.status).toBe(409);
      expect(await prisma.practiceAttempt.count({ where: { contestSessionId: sessionId } })).toBe(0);
    } finally {
      stale.mockRestore();
    }

    const submitted = await submitContest(jsonRequest("http://localhost/api/contests/submit", "POST", { sessionId }, cookie));
    expect(submitted.status).toBe(200);
    const result = await submitted.json();
    expect(result).toMatchObject({ status: "SUBMITTED", score: 7.5, maxScore: 18, correct: 1, wrong: 1, blank: 1 });
    expect(result.problems.map(({ isCorrect }: { isCorrect: boolean | null }) => isCorrect)).toEqual([true, false, null]);
    expect(result.problems[1]).toMatchObject({ response: "A", correctLabels: ["B"] });

    const learner = await prisma.learnerProfile.findUniqueOrThrow({ where: { userId } });
    expect(await prisma.practiceAttempt.count({ where: { contestSessionId: sessionId } })).toBe(2);
    expect(await prisma.reviewItem.count({ where: { learnerId: learner.id, questionId: `${prefix}-${paperKey}-2` } })).toBe(1);

    const again = await submitContest(jsonRequest("http://localhost/api/contests/submit", "POST", { sessionId }, cookie));
    expect((await again.json()).score).toBe(7.5);
    expect(await prisma.practiceAttempt.count({ where: { contestSessionId: sessionId } })).toBe(2);

    const view = await getContestSession(getRequest(`http://localhost/api/contests/session?id=${sessionId}`, cookie));
    expect(await view.json()).toMatchObject({ status: "SUBMITTED", score: 7.5 });
    const list = await (await listContests(getRequest("http://localhost/api/contests?level=AMC-10", cookie))).json();
    expect(list.papers.find(({ key }: { key: string }) => key === paperKey)).toMatchObject({ bestScore: 7.5, attempts: 1 });
    expect(list.activeSession).toBeNull();
  });

  it("updates submitted contest scores when an answer key is corrected", async () => {
    const operator = { id: editorId, sessionVersion: 0, role: USER_ROLE.CONTENT_EDITOR };
    const created = await createRevision({
      questionId: `${prefix}-${paperKey}-1`, stem: "Corrected", options: [{ label: "A", content: "1" }, { label: "B", content: "2" }],
      answer: "A", correctLabels: ["A"], explanation: null, topicTagIds: null, reason: "Correct the answer",
    }, operator);
    if (created.status !== "CREATED") throw new Error("Could not create revision.");
    expect((await reviewRevision(created.revision.id, "APPROVE", operator, null)).status).toBe("APPLIED");
    const cookie = await authCookie(userId);
    const view = await getContestSession(getRequest(`http://localhost/api/contests/session?id=${sessionId}`, cookie));
    const result = await view.json();
    expect(result).toMatchObject({ score: 1.5, correct: 0, wrong: 2, blank: 1 });
    expect(result.problems[0].isCorrect).toBe(false);
  });

  it("uses regraded attempts when an answer key changes during submission", async () => {
    const cookie = await authCookie(raceUserId);
    const started = await (await startContest(jsonRequest("http://localhost/api/contests/start", "POST", { paperKey }, cookie))).json();
    await saveContestAnswers(jsonRequest("http://localhost/api/contests/session", "PATCH", {
      sessionId: started.id, answers: { 1: "A", 2: "B" },
    }, cookie));
    const original = attempts.findAttemptQuestion;
    const lookup = vi.spyOn(attempts, "findAttemptQuestion").mockImplementation(async (questionId) => {
      if (questionId === `${prefix}-${paperKey}-2`) {
        const operator = { id: editorId, sessionVersion: 0, role: USER_ROLE.CONTENT_EDITOR };
        const revision = await createRevision({
          questionId: `${prefix}-${paperKey}-1`, stem: "Corrected again", options: [{ label: "A", content: "1" }, { label: "B", content: "2" }],
          answer: "B", correctLabels: ["B"], explanation: null, topicTagIds: null, reason: "Correct the answer",
        }, operator);
        if (revision.status !== "CREATED") throw new Error("Could not create revision.");
        expect((await reviewRevision(revision.revision.id, "APPROVE", operator, null)).status).toBe("APPLIED");
      }
      return original(questionId);
    });
    try {
      const submitted = await submitContest(jsonRequest("http://localhost/api/contests/submit", "POST", { sessionId: started.id }, cookie));
      expect(submitted.status).toBe(200);
      expect(await submitted.json()).toMatchObject({ score: 7.5, correct: 1, wrong: 1, blank: 1 });
      expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: sessionId } }))
        .toMatchObject({ score: 7.5, correctCount: 1, wrongCount: 1, blankCount: 1 });
    } finally {
      lookup.mockRestore();
    }
  });

  it("closes answers after the deadline and grades an expired paper before starting another", async () => {
    const cookie = await authCookie(userId);
    const started = await (await startContest(jsonRequest("http://localhost/api/contests/start", "POST", { paperKey: otherPaperKey }, cookie))).json();
    await saveContestAnswers(jsonRequest("http://localhost/api/contests/session", "PATCH", { sessionId: started.id, answers: { 1: "A" } }, cookie));
    await prisma.contestSession.update({ where: { id: started.id }, data: { deadlineAt: new Date(Date.now() - 5 * 60_000) } });

    const late = await saveContestAnswers(jsonRequest("http://localhost/api/contests/session", "PATCH", { sessionId: started.id, answers: { 2: "B" } }, cookie));
    expect(late.status).toBe(409);

    const next = await startContest(jsonRequest("http://localhost/api/contests/start", "POST", { paperKey }, cookie));
    expect(next.status).toBe(201);
    expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: started.id } }))
      .toMatchObject({ status: "SUBMITTED", score: 7.5, correctCount: 1, blankCount: 1, activeKey: null });
  });

  it("does not revive an answer when a question is removed and restored during grading", async () => {
    await createPaper(deletedPaperKey, ["B", "B"]);
    invalidateCatalogCache();
    const cookie = await authCookie(raceUserId);
    const started = await (await startContest(jsonRequest("http://localhost/api/contests/start", "POST", { paperKey: deletedPaperKey }, cookie))).json();
    await saveContestAnswers(jsonRequest("http://localhost/api/contests/session", "PATCH", {
      sessionId: started.id, answers: { 1: "B", 2: "B" },
    }, cookie));
    const removedId = `${prefix}-${deletedPaperKey}-2`;
    const original = attempts.findAttemptQuestion;
    const lookup = vi.spyOn(attempts, "findAttemptQuestion").mockImplementation(async (questionId) => {
      if (questionId === removedId) {
        await prisma.$transaction(async (transaction) => {
          await removeQuestionHistory(transaction, [removedId]);
          await transaction.question.delete({ where: { id: removedId } });
        });
        await createChoiceQuestion(catalog, removedId, { correct: "B" });
        await prisma.contestPaperSlot.create({ data: { paperKey: deletedPaperKey, problemNumber: 2, questionId: removedId } });
      }
      return original(questionId);
    });
    try {
      const retry = await submitContest(jsonRequest("http://localhost/api/contests/submit", "POST", { sessionId: started.id }, cookie));
      expect(retry.status).toBe(409);
    } finally {
      lookup.mockRestore();
    }
    const submitted = await submitContest(jsonRequest("http://localhost/api/contests/submit", "POST", { sessionId: started.id }, cookie));
    expect(await submitted.json()).toMatchObject({ score: 7.5, correct: 1, wrong: 0, blank: 1 });
    expect(await prisma.contestSession.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({ answersJson: "{\"1\":\"B\"}" });
  });
});
