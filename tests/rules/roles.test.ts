import type { RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, Timestamp, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, auditedBatch, createEnv, db, member, seed } from "./helpers";

let env: RulesTestEnvironment;
beforeAll(async () => {
  env = await createEnv();
});
afterAll(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await seed(env, {
    ...member("sup", "SUPER_ADMIN"),
    ...member("adm", "ADMIN"),
    ...member("mgr", "MANAGER"),
    ...member("m"),
    ...member("sup2", "SUPER_ADMIN"),
  });
});

const setRole = (actor: string, uid: string, role: unknown) =>
  auditedBatch(env, actor, [`users/${uid}`], (b, d) => b.update(doc(d, "users", uid), { role }));

const invite = (actor: string, id: string, role: unknown) =>
  auditedBatch(env, actor, [`invites/${id}`], (b, d) =>
    b.set(doc(d, "invites", id), {
      token: id,
      email: `${id}@x.com`,
      role,
      status: "INVITED",
      expiresAt: Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
    }),
  );

describe("구성원 역할 변경", () => {
  it("관리자는 구성원·매니저·관리자 사이로 바꿀 수 있다", async () => {
    await assertSucceeds(setRole("adm", "m", "MANAGER"));
    await assertSucceeds(setRole("adm", "mgr", "ADMIN"));
    await assertSucceeds(setRole("adm", "m", "MEMBER"));
  });

  it("관리자는 최고 관리자를 만들거나 최고 관리자의 역할을 바꿀 수 없다", async () => {
    await assertFails(setRole("adm", "m", "SUPER_ADMIN"));
    await assertFails(setRole("adm", "adm", "SUPER_ADMIN"));
    await assertFails(setRole("adm", "sup", "MEMBER"));
  });

  it("최고 관리자는 최고 관리자 역할을 주고 뺄 수 있다", async () => {
    await assertSucceeds(setRole("sup", "adm", "SUPER_ADMIN"));
    await assertSucceeds(setRole("sup", "sup2", "ADMIN"));
  });

  it("정해진 넷 밖의 역할 값은 거부", async () => {
    await assertFails(setRole("sup", "m", "OWNER"));
    await assertFails(setRole("sup", "m", null));
  });

  it("매니저·구성원은 본인 역할도 바꿀 수 없다", async () => {
    await assertFails(updateDoc(doc(db(env, "mgr"), "users", "mgr"), { role: "ADMIN" }));
    await assertFails(setRole("mgr", "m", "MANAGER"));
  });
});

describe("초대장 역할", () => {
  it("관리자는 매니저·관리자 초대 가능, 최고 관리자 초대는 최고 관리자만", async () => {
    await assertSucceeds(invite("adm", "i1", "MANAGER"));
    await assertSucceeds(invite("adm", "i2", "ADMIN"));
    await assertFails(invite("adm", "i3", "SUPER_ADMIN"));
    await assertSucceeds(invite("sup", "i4", "SUPER_ADMIN"));
    await assertFails(invite("sup", "i5", "OWNER"));
  });

  it("관리자가 발급된 초대장을 최고 관리자로 고칠 수 없다", async () => {
    await assertSucceeds(invite("adm", "i6", "MEMBER"));
    await assertFails(
      auditedBatch(env, "adm", ["invites/i6"], (b, d) => b.update(doc(d, "invites", "i6"), { role: "SUPER_ADMIN" })),
    );
  });
});
