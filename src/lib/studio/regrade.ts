import type { Prisma } from "@prisma/client";
import { CONTEST_RULES, type ContestSlot } from "@/lib/contest-papers";
import { calendarDay, effectiveTimeZone } from "@/lib/dates";
import { CONTEST_SESSION_STATUS, REVIEW_ITEM_STATUS, TAG_DIMENSION } from "@/lib/domain-constants";
import { nextReviewState } from "@/lib/practice/review-scheduler";

export type RegradeSummary = { checked: number; nowCorrect: number; nowIncorrect: number; learners: number };

export async function lockQuestionLearners(transaction: Prisma.TransactionClient, questionId: string) {
  const learners = await transaction.practiceAttempt.findMany({
    where: { questionId, isCorrect: { not: null } },
    distinct: ["learnerId"],
    orderBy: { learnerId: "asc" },
    select: { learnerId: true },
  });
  for (const { learnerId } of learners) {
    await transaction.$executeRaw`UPDATE "LearnerProfile" SET "id" = "id" WHERE "id" = ${learnerId}`;
  }
}

export async function reconcileQuestionTopicStats(
  transaction: Prisma.TransactionClient,
  questionId: string,
  subjectId: string,
  tagIds: string[],
) {
  if (!tagIds.length) return;
  const learners = await transaction.practiceAttempt.findMany({
    where: { questionId, isCorrect: { not: null } },
    distinct: ["learnerId"],
    select: { learnerId: true },
  });
  for (const { learnerId } of learners) {
    for (const tagId of tagIds) {
      const groups = await transaction.practiceAttempt.groupBy({
        by: ["isCorrect"],
        where: { learnerId, isCorrect: { not: null }, question: { subjectId, tags: { some: { tagId } } } },
        _count: { _all: true },
        _max: { createdAt: true },
      });
      const attempts = groups.reduce((sum, group) => sum + group._count._all, 0);
      if (!attempts) {
        await transaction.learnerTopicStat.deleteMany({ where: { learnerId, subjectId, tagId } });
        continue;
      }
      const correct = groups.find((group) => group.isCorrect === true)?._count._all ?? 0;
      const lastAttemptAt = new Date(Math.max(...groups.map((group) => group._max.createdAt!.getTime())));
      await transaction.learnerTopicStat.upsert({
        where: { learnerId_subjectId_tagId: { learnerId, subjectId, tagId } },
        create: { learnerId, subjectId, tagId, attempts, correct, lastAttemptAt },
        update: { attempts, correct, lastAttemptAt },
      });
    }
  }
}

function sameLabels(response: string, correctLabels: string[]) {
  let labels: unknown;
  try {
    labels = JSON.parse(response);
  } catch {
    return false;
  }
  if (!Array.isArray(labels)) return false;
  const given = [...new Set(labels.map((label) => String(label).toUpperCase()))].sort();
  return JSON.stringify(given) === JSON.stringify([...correctLabels].sort());
}

// Re-grade automatically graded attempts after an editor corrects an answer
// key. Correctness, aggregates, daily activity, session counts, and review
// items follow the corrected key; XP already awarded is never taken back.
export async function regradeQuestionAttempts(
  transaction: Prisma.TransactionClient,
  questionId: string,
  correctLabels: string[],
  now = new Date(),
): Promise<RegradeSummary> {
  const attempts = await transaction.practiceAttempt.findMany({
    where: { questionId, isSelfAssessed: false, isCorrect: { not: null } },
    select: {
      id: true, learnerId: true, sessionId: true, contestSessionId: true, response: true, isCorrect: true, createdAt: true,
      learner: { select: { timeZone: true } },
    },
  });
  const question = await transaction.question.findUniqueOrThrow({
    where: { id: questionId },
    select: { subjectId: true, tags: { where: { tag: { dimension: { key: TAG_DIMENSION.TOPIC } } }, select: { tagId: true } } },
  });
  const summary: RegradeSummary = { checked: attempts.length, nowCorrect: 0, nowIncorrect: 0, learners: 0 };
  const learners = new Set<string>();
  const contestDeltas = new Map<string, number>();
  for (const attempt of attempts) {
    const isCorrect = correctLabels.length > 0 && sameLabels(attempt.response, correctLabels);
    if (isCorrect === attempt.isCorrect) continue;
    const delta = isCorrect ? 1 : -1;
    learners.add(attempt.learnerId);
    if (isCorrect) summary.nowCorrect += 1;
    else summary.nowIncorrect += 1;
    await transaction.practiceAttempt.update({ where: { id: attempt.id }, data: { isCorrect, regradedAt: now } });
    await transaction.learnerSubjectStat.updateMany({
      where: { learnerId: attempt.learnerId, subjectId: question.subjectId },
      data: { correct: { increment: delta } },
    });
    if (question.tags.length) {
      await transaction.learnerTopicStat.updateMany({
        where: { learnerId: attempt.learnerId, subjectId: question.subjectId, tagId: { in: question.tags.map(({ tagId }) => tagId) } },
        data: { correct: { increment: delta } },
      });
    }
    await transaction.dailyActivity.updateMany({
      where: { learnerId: attempt.learnerId, activityDate: calendarDay(attempt.createdAt, effectiveTimeZone(attempt.learner.timeZone)) },
      data: { correct: { increment: delta } },
    });
    if (attempt.sessionId) {
      await transaction.practiceSession.updateMany({ where: { id: attempt.sessionId }, data: { correctCount: { increment: delta } } });
    }
    if (attempt.contestSessionId) {
      contestDeltas.set(attempt.contestSessionId, (contestDeltas.get(attempt.contestSessionId) ?? 0) + delta);
    }
    if (!isCorrect) {
      // A newly wrong answer enters mistake review unless already there.
      const existing = await transaction.reviewItem.findUnique({
        where: { learnerId_questionId: { learnerId: attempt.learnerId, questionId } },
      });
      if (existing?.status !== REVIEW_ITEM_STATUS.ACTIVE) {
        const review = nextReviewState(existing, false, now);
        await transaction.reviewItem.upsert({
          where: { learnerId_questionId: { learnerId: attempt.learnerId, questionId } },
          create: { learnerId: attempt.learnerId, questionId, ...review },
          update: review,
        });
      }
    }
  }
  const contests = await transaction.contestSession.findMany({
    where: { id: { in: [...contestDeltas.keys()] }, status: CONTEST_SESSION_STATUS.SUBMITTED },
    select: { id: true, paper: { select: { level: true } } },
  });
  for (const contest of contests) {
    const delta = contestDeltas.get(contest.id)!;
    await transaction.contestSession.updateMany({
      where: { id: contest.id, status: CONTEST_SESSION_STATUS.SUBMITTED },
      data: {
        correctCount: { increment: delta },
        wrongCount: { decrement: delta },
        score: { increment: delta * CONTEST_RULES[contest.paper.level as ContestSlot["level"]].correctPoints },
      },
    });
  }
  summary.learners = learners.size;
  return summary;
}
