import { invalidateCatalogCache } from "@/lib/catalog-cache";
import { REVISION_STATUS, TAG_DIMENSION } from "@/lib/domain-constants";
import { topicTagSelect } from "@/lib/practice/learner-stats";
import { prisma } from "@/lib/prisma";
import { claimAuthenticatedSecurityState, type SecurityActor } from "@/lib/security-state";
import { applyRevision } from "./apply-revision";
import { lockQuestionLearners, reconcileQuestionTopicStats, regradeQuestionAttempts, type RegradeSummary } from "./regrade";

export type RevisionInput = {
  questionId: string;
  stem: string;
  options: Array<{ label: string; content: string }>;
  answer: string;
  correctLabels: string[];
  explanation: string | null;
  topicTagIds: string[] | null;
  reason: string;
};

export type Operator = SecurityActor;

export function requiresSecondApprover(
  environment: { CONTENT_REQUIRE_SECOND_APPROVER?: string } = { CONTENT_REQUIRE_SECOND_APPROVER: process.env.CONTENT_REQUIRE_SECOND_APPROVER },
) {
  return environment.CONTENT_REQUIRE_SECOND_APPROVER === "true";
}

function revisionChangesAnswerKey(
  revision: { correctAnswer: string | null; answer: string },
  question: { correctAnswer: string | null; answer: string },
) {
  return revision.correctAnswer !== question.correctAnswer || revision.answer !== question.answer;
}

export async function createRevision(input: RevisionInput, operator: Operator) {
  const labels = new Set(input.options.map(({ label }) => label));
  if (input.correctLabels.some((label) => !labels.has(label))) return { status: "INVALID_ANSWER_KEY" as const };
  if (input.topicTagIds && new Set(input.topicTagIds).size !== input.topicTagIds.length) return { status: "INVALID_TOPICS" as const };
  return prisma.$transaction(async (transaction) => {
    const secured = await claimAuthenticatedSecurityState(transaction, { userId: operator.id, sessionVersion: operator.sessionVersion, role: operator.role });
    if (!secured) return { status: "SECURITY_CONFLICT" as const };
    const question = await transaction.question.findUnique({ where: { id: input.questionId }, select: { id: true } });
    if (!question) return { status: "NOT_FOUND" as const };
    const revision = await transaction.questionRevision.create({ data: {
      questionId: input.questionId,
      stem: input.stem,
      optionsJson: JSON.stringify(input.options),
      answer: input.answer,
      correctAnswer: input.correctLabels.length ? JSON.stringify([...input.correctLabels].sort()) : null,
      explanation: input.explanation,
      topicTagIdsJson: input.topicTagIds ? JSON.stringify(input.topicTagIds) : null,
      reason: input.reason,
      authorId: operator.id,
    } });
    return { status: "CREATED" as const, revision };
  });
}

export type ReviewRevisionOutcome =
  | { status: "APPLIED"; regrade: RegradeSummary | null }
  | { status: "DECLINED" }
  | { status: "NOT_FOUND" | "STATE_CONFLICT" | "SECURITY_CONFLICT" | "SECOND_APPROVER_REQUIRED" | "INVALID_TOPICS" };

export async function reviewRevision(
  revisionId: string,
  action: "APPROVE" | "REJECT",
  operator: Operator,
  note: string | null,
  now = new Date(),
): Promise<ReviewRevisionOutcome> {
  const outcome = await prisma.$transaction(async (transaction): Promise<ReviewRevisionOutcome> => {
    const secured = await claimAuthenticatedSecurityState(transaction, {
      userId: operator.id, sessionVersion: operator.sessionVersion, role: operator.role,
    });
    if (!secured) return { status: "SECURITY_CONFLICT" };
    const target = await transaction.questionRevision.findUnique({ where: { id: revisionId }, select: { questionId: true } });
    if (!target) return { status: "NOT_FOUND" };
    await transaction.question.updateMany({ where: { id: target.questionId }, data: { id: target.questionId } });
    const revision = await transaction.questionRevision.findUnique({
      where: { id: revisionId },
      include: { question: { select: { correctAnswer: true, answer: true, revisionId: true, subjectId: true, tags: topicTagSelect } } },
    });
    if (!revision) return { status: "NOT_FOUND" };
    const nextTopics = revision.topicTagIdsJson ? JSON.parse(revision.topicTagIdsJson) as string[] : null;
    if (action === "APPROVE" && nextTopics?.length) {
      const valid = await transaction.tag.count({ where: { id: { in: nextTopics }, dimension: { key: TAG_DIMENSION.TOPIC } } });
      if (valid !== nextTopics.length) return { status: "INVALID_TOPICS" };
    }
    const claimed = await transaction.questionRevision.updateMany({
      where: { id: revisionId, status: REVISION_STATUS.DRAFT },
      data: {
        status: action === "APPROVE" ? REVISION_STATUS.APPROVED : REVISION_STATUS.REJECTED,
        reviewerId: operator.id,
        reviewNote: note,
        reviewedAt: now,
      },
    });
    if (!claimed.count) return { status: "STATE_CONFLICT" };
    if (action === "REJECT") return { status: "DECLINED" };

    const changesKey = revisionChangesAnswerKey(revision, revision.question);
    if (changesKey && requiresSecondApprover() && revision.authorId === operator.id) {
      throw new SecondApproverRequired();
    }
    if (revision.question.revisionId) {
      await transaction.questionRevision.updateMany({
        where: { id: revision.question.revisionId, status: REVISION_STATUS.APPROVED },
        data: { status: REVISION_STATUS.SUPERSEDED },
      });
    }
    if (changesKey || nextTopics) await lockQuestionLearners(transaction, revision.questionId);
    await applyRevision(transaction, revision);
    const regrade = changesKey
      ? await regradeQuestionAttempts(transaction, revision.questionId, revision.correctAnswer ? JSON.parse(revision.correctAnswer) as string[] : [], now)
      : null;
    if (nextTopics) {
      const previous = new Set(revision.question.tags.map(({ tagId }) => tagId));
      const next = new Set(nextTopics);
      const changed = [...previous, ...next].filter((tagId) => previous.has(tagId) !== next.has(tagId));
      await reconcileQuestionTopicStats(transaction, revision.questionId, revision.question.subjectId, changed);
    }
    return { status: "APPLIED", regrade };
  }, { timeout: 60_000 }).catch((error: unknown) => {
    if (error instanceof SecondApproverRequired) return { status: "SECOND_APPROVER_REQUIRED" as const };
    throw error;
  });
  if (outcome.status === "APPLIED") invalidateCatalogCache();
  return outcome;
}

class SecondApproverRequired extends Error {}
