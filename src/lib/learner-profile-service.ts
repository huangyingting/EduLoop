import { canChangeTimeZone } from "@/lib/learner-profile";
import { prisma } from "@/lib/prisma";
import { claimAuthenticatedSecurityState } from "@/lib/security-state";

type ProfileActor = { id: string; displayName: string | null; sessionVersion: number };
type ProfileUpdate = { displayName: string | null; knowledgeBandId: string | null; knowledgeGradeId: string | null; timeZone?: string };

export async function updatePersonalLearnerProfile(actor: ProfileActor, input: ProfileUpdate) {
  return prisma.$transaction(async (transaction) => {
    const secured = await claimAuthenticatedSecurityState(transaction, { userId: actor.id, sessionVersion: actor.sessionVersion });
    if (!secured) return "SECURITY_CONFLICT" as const;
    const learner = await transaction.learnerProfile.upsert({
      where: { userId: actor.id },
      create: { userId: actor.id, displayName: actor.displayName },
      update: {},
    });
    const changesTimeZone = Boolean(input.timeZone && input.timeZone !== learner.timeZone);
    if (changesTimeZone && learner.timeZone && !canChangeTimeZone(learner.timeZoneUpdatedAt)) return "TIME_ZONE_LOCKED" as const;
    await transaction.user.update({ where: { id: actor.id }, data: { name: input.displayName } });
    await transaction.learnerProfile.update({
      where: { id: learner.id },
      data: {
        displayName: input.displayName,
        knowledgeBandId: input.knowledgeBandId,
        knowledgeGradeId: input.knowledgeGradeId,
        ...(changesTimeZone ? { timeZone: input.timeZone, timeZoneUpdatedAt: new Date() } : {}),
      },
    });
    return "UPDATED" as const;
  });
}
