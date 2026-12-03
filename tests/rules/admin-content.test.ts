import type { RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteDoc, doc, setDoc, updateDoc, writeBatch, type Firestore } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, auditedBatch, createEnv, db, member, members, seed } from "./helpers";

/**
 * 관리자가 남의 콘텐츠를 고치거나 지울 때는 같은 배치에 감사 로그가 있어야
 * 합니다. 본인 것은 관리자도 평소처럼 바로 씁니다.
 */
let env: RulesTestEnvironment;
beforeAll(async () => {
  env = await createEnv();
});
afterAll(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await seed(env, {
    ...member("admin", "ADMIN"),
    ...members("me", "a1"),
    "notices/n1": { status: "published", authorUid: "me" },
    "notices/n1/comments/k": { uid: "me", body: "a" },
    "notices/n1/comments/mine": { uid: "admin", body: "a" },
    "tasks/t1": { title: "T", colKey: "todo", order: 0, createdBy: "me", assigneeId: "me" },
    "tasks/t1/comments/k": { uid: "me", body: "a" },
    "tasks/own": { title: "O", colKey: "todo", order: 1, createdBy: "admin" },
    "approvals/A": { authorUid: "me", status: "Waiting", bucket: "pending", currentApproverUid: "a1" },
    "approvals/A/comments/k": { uid: "me", body: "a" },
    "bookings/b1": { title: "B", ownerUid: "me" },
    "events/e1": { title: "E", owner: "me" },
    "delegations/me": { delegateUid: "a1" },
  });
});

const admin = () => db(env, "admin") as unknown as Firestore;

describe("감사 로그 없이 남의 콘텐츠를 바꾸면 거부", () => {
  it.each([
    ["tasks/t1", { title: "x" }],
    ["approvals/A", { status: "Approved" }],
    ["bookings/b1", { title: "x" }],
    ["events/e1", { title: "x" }],
  ])("%s 수정", async (path, patch) => {
    await assertFails(updateDoc(doc(admin(), path), patch));
  });

  it.each([
    "tasks/t1",
    "approvals/A",
    "bookings/b1",
    "events/e1",
    "delegations/me",
    "notices/n1/comments/k",
    "tasks/t1/comments/k",
    "approvals/A/comments/k",
  ])("%s 삭제", async (path) => {
    await assertFails(deleteDoc(doc(admin(), path)));
  });
});

describe("감사 로그와 함께면 허용", () => {
  it.each([
    ["tasks/t1", { title: "x" }],
    ["approvals/A", { status: "Rejected" }],
    ["bookings/b1", { title: "x" }],
    ["events/e1", { title: "x" }],
  ])("%s 수정", async (path, patch) => {
    await assertSucceeds(auditedBatch(env, "admin", [path], (b, d) => b.update(doc(d, path), patch)));
  });

  it.each([
    "tasks/t1",
    "approvals/A",
    "bookings/b1",
    "events/e1",
    "delegations/me",
    "notices/n1/comments/k",
    "tasks/t1/comments/k",
    "approvals/A/comments/k",
  ])("%s 삭제", async (path) => {
    await assertSucceeds(auditedBatch(env, "admin", [path], (b, d) => b.delete(doc(d, path))));
  });

  it("로그의 대상(targets)에 없는 문서는 여전히 거부", async () => {
    await assertFails(
      auditedBatch(env, "admin", ["tasks/other"], (b, d) => b.delete(doc(d, "tasks/t1"))),
    );
  });

  it("감사 로그가 있어도 작성자·예약자·일정 주인은 바꿀 수 없다", async () => {
    await assertFails(
      auditedBatch(env, "admin", ["tasks/t1"], (b, d) => b.update(doc(d, "tasks/t1"), { createdBy: "admin" })),
    );
    await assertFails(
      auditedBatch(env, "admin", ["bookings/b1"], (b, d) => b.update(doc(d, "bookings/b1"), { ownerUid: "admin" })),
    );
    await assertFails(
      auditedBatch(env, "admin", ["events/e1"], (b, d) => b.update(doc(d, "events/e1"), { owner: "admin" })),
    );
  });
});

describe("본인 것은 관리자도 그대로", () => {
  it("내 Task·내 댓글은 감사 로그 없이", async () => {
    await assertSucceeds(updateDoc(doc(admin(), "tasks/own"), { title: "y" }));
    await assertSucceeds(deleteDoc(doc(admin(), "notices/n1/comments/mine")));
  });

  it("칸반 정렬(order)만 바꾸는 건 구성원처럼 허용", async () => {
    const d = admin();
    const b = writeBatch(d);
    b.update(doc(d, "tasks/t1"), { order: 9 });
    await assertSucceeds(b.commit());
  });

  it("구성원은 남의 콘텐츠를 감사 로그로도 우회할 수 없다", async () => {
    await assertFails(
      auditedBatch(env, "a1", ["tasks/t1"], (b, d) => b.delete(doc(d, "tasks/t1"))),
    );
    await assertSucceeds(setDoc(doc(db(env, "a1"), "tasks", "n"), { title: "x", createdBy: "a1" }));
  });
});
