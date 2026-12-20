import { invalidateCatalogCache } from "@/lib/catalog-cache";
import { HINT_SOURCE, HINT_STATUS } from "@/lib/domain-constants";
import { prisma } from "@/lib/prisma";
import { claimAuthenticatedSecurityState, type SecurityActor } from "@/lib/security-state";

// Editors add hints that survive imports, or reject a derived hint. A rejected
// derived hint is kept so the next import does not recreate it.
export async function addCuratedHint(operator: SecurityActor, questionId: string, content: string, position?: number) {
  const outcome = await prisma.$transaction(async (transaction) => {
    const secured = await claimAuthenticatedSecurityState(transaction, { userId: operator.id, sessionVersion: operator.sessionVersion, role: operator.role });
    if (!secured) return { status: "SECURITY_CONFLICT" as const };
    const question = await transaction.question.findUnique({ where: { id: questionId }, select: { id: true } });
    if (!question) return { status: "NOT_FOUND" as const };
    const last = await transaction.questionHint.findFirst({ where: { questionId }, orderBy: { position: "desc" }, select: { position: true } });
    const hint = await transaction.questionHint.create({
      data: { questionId, content, position: position ?? (last ? last.position + 1 : 0), source: HINT_SOURCE.CURATED, reviewStatus: HINT_STATUS.APPROVED },
      select: { id: true, content: true, position: true, source: true, reviewStatus: true },
    });
    return { status: "CREATED" as const, hint };
  });
  if (outcome.status === "CREATED") invalidateCatalogCache();
  return outcome;
}

export async function setHintStatus(operator: SecurityActor, hintId: string, reviewStatus: string) {
  return prisma.$transaction(async (transaction) => {
    const secured = await claimAuthenticatedSecurityState(transaction, { userId: operator.id, sessionVersion: operator.sessionVersion, role: operator.role });
    if (!secured) return "SECURITY_CONFLICT" as const;
    const updated = await transaction.questionHint.updateMany({ where: { id: hintId }, data: { reviewStatus } });
    return updated.count ? "UPDATED" as const : "NOT_FOUND" as const;
  });
}
