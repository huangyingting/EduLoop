import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createAssignment,
  createClassroom,
  deleteAssignment,
  joinClassroom,
  MAX_CLASSROOM_ASSIGNMENTS,
  MAX_CLASSROOM_MEMBERS,
  MAX_TEACHER_CLASSROOMS,
  removeClassroomMember,
  updateClassroom,
} from "@/lib/classes";
import { ASSIGNMENT_KIND, USER_ROLE } from "@/lib/domain-constants";
import { prisma } from "@/lib/prisma";
import { createConsentingUser } from "./fixtures";

const prefix = "classroom-concurrency";
const teacherId = `${prefix}-teacher`;
const limitedTeacherId = `${prefix}-limited-teacher`;
const guardianId = `${prefix}-guardian`;
const classId = `${prefix}-class`;
const duplicateClassId = `${prefix}-duplicate-class`;
const classCode = "RACE1234";
const duplicateCode = "RACE1235";
const learnerIds = Array.from({ length: MAX_CLASSROOM_MEMBERS + 2 }, (_, index) => `${prefix}-learner-${index}`);

beforeAll(async () => {
  await createConsentingUser(teacherId);
  await createConsentingUser(limitedTeacherId);
  await createConsentingUser(guardianId);
  await prisma.user.updateMany({
    where: { id: { in: [teacherId, limitedTeacherId] } },
    data: { role: USER_ROLE.TEACHER },
  });
  await prisma.classroom.createMany({ data: [
    { id: classId, teacherUserId: teacherId, name: "Capacity", joinCode: classCode },
    { id: duplicateClassId, teacherUserId: teacherId, name: "Duplicates", joinCode: duplicateCode },
    { id: `${prefix}-archived`, teacherUserId: limitedTeacherId, name: "Archived", joinCode: "ARCH1234", archivedAt: new Date() },
    ...Array.from({ length: MAX_TEACHER_CLASSROOMS - 1 }, (_, index) => ({
      id: `${prefix}-class-${index}`,
      teacherUserId: limitedTeacherId,
      name: "Existing",
      joinCode: `C${String(index).padStart(7, "0")}`,
    })),
  ] });
  await prisma.assignment.createMany({ data: Array.from({ length: MAX_CLASSROOM_ASSIGNMENTS - 1 }, (_, index) => ({
    id: `${prefix}-assignment-${index}`,
    classroomId: classId,
    title: "Existing",
    kind: ASSIGNMENT_KIND.PRACTICE,
  })) });
  await prisma.learnerProfile.createMany({ data: learnerIds.map((id) => ({ id, guardianUserId: guardianId })) });
  await prisma.classroomMember.createMany({ data: learnerIds.slice(0, MAX_CLASSROOM_MEMBERS - 1).map((learnerId) => ({
    classroomId: classId,
    learnerId,
  })) });
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [teacherId, limitedTeacherId, guardianId] } } });
  await prisma.$disconnect();
});

describe("concurrent classroom limits", () => {
  it("does not exceed the teacher's active classroom limit", async () => {
    const teacher = { id: limitedTeacherId, organizationId: null, role: USER_ROLE.TEACHER, sessionVersion: 0 };
    const results = await Promise.all(Array.from({ length: 3 }, () => createClassroom(teacher, "New")));
    expect(results.filter(({ status }) => status === "CREATED")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "LIMIT_REACHED")).toHaveLength(2);
    expect(await prisma.classroom.count({ where: { teacherUserId: limitedTeacherId, archivedAt: null } })).toBe(MAX_TEACHER_CLASSROOMS);
    expect(await updateClassroom(teacher, `${prefix}-archived`, { archived: false })).toEqual({ status: "LIMIT_REACHED" });
  });

  it("does not exceed the assignment limit", async () => {
    const input = { kind: ASSIGNMENT_KIND.PRACTICE, title: "New", filters: {}, questionGoal: 1, dueAt: null };
    const teacher = { id: teacherId, organizationId: null, role: USER_ROLE.TEACHER, sessionVersion: 0 };
    const results = await Promise.all(Array.from({ length: 3 }, () => createAssignment(teacher, classId, input)));
    expect(results.filter(({ status }) => status === "CREATED")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "LIMIT_REACHED")).toHaveLength(2);
    expect(await prisma.assignment.count({ where: { classroomId: classId } })).toBe(MAX_CLASSROOM_ASSIGNMENTS);
  });

  it("does not exceed the member limit", async () => {
    const results = await Promise.all(learnerIds.slice(-3).map((id) => joinClassroom(id, classCode)));
    expect(results.filter(({ status }) => status === "JOINED")).toHaveLength(1);
    expect(results.filter(({ status }) => status === "FULL")).toHaveLength(2);
    expect(await prisma.classroomMember.count({ where: { classroomId: classId } })).toBe(MAX_CLASSROOM_MEMBERS);
  });

  it("treats concurrent joins of the same learner as idempotent", async () => {
    const results = await Promise.all(Array.from({ length: 3 }, () => joinClassroom(learnerIds[0], duplicateCode)));
    expect(results.map(({ status }) => status)).toEqual(["JOINED", "JOINED", "JOINED"]);
    expect(await prisma.classroomMember.count({ where: { classroomId: duplicateClassId } })).toBe(1);
  });

  it("rejects class mutations when the teacher's authenticated role or session has changed", async () => {
    const teacher = { id: teacherId, organizationId: null, role: USER_ROLE.TEACHER, sessionVersion: 0 };
    await prisma.user.update({ where: { id: teacherId }, data: { role: USER_ROLE.LEARNER } });
    expect(await createClassroom(teacher, "Stale")).toEqual({ status: "CONFLICT" });
    expect(await updateClassroom(teacher, classId, { archived: true })).toEqual({ status: "CONFLICT" });
    expect(await createAssignment(teacher, duplicateClassId, {
      kind: ASSIGNMENT_KIND.PRACTICE, title: "Stale", filters: {}, questionGoal: 1, dueAt: null,
    })).toEqual({ status: "CONFLICT" });
    expect(await deleteAssignment(teacher, classId, `${prefix}-assignment-0`)).toBe("CONFLICT");
    expect(await removeClassroomMember(teacher, classId, learnerIds[0])).toBe("CONFLICT");
    expect((await prisma.classroom.findUniqueOrThrow({ where: { id: classId } })).archivedAt).toBeNull();
  });
});
