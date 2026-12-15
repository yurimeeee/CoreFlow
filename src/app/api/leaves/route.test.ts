import { beforeEach, describe, expect, it, vi } from "vitest";

/* Admin SDK 대역 — 경로 → 데이터. where 는 == 만 */
let docs: Record<string, Record<string, unknown>>;
let seq = 0;
const query = (col: string, filters: [string, unknown][] = []) => ({
  where: (f: string, _op: string, v: unknown) => query(col, [...filters, [f, v]]),
  get: async () => ({
    docs: Object.entries(docs)
      .filter(([p]) => p.startsWith(`${col}/`) && p.split("/").length === 2)
      .filter(([, d]) => filters.every(([f, v]) => d[f] === v))
      .map(([p, d]) => ({ id: p.split("/")[1], data: () => d })),
  }),
});
const ref = (path: string) => ({
  path,
  get: async () => ({ exists: path in docs, data: () => docs[path], updateTime: undefined }),
});
const fakeDb = {
  doc: ref,
  collection: (name: string) => ({ ...query(name), doc: () => ref(`${name}/auto${++seq}`) }),
  batch: () => {
    const ops: (() => void)[] = [];
    return {
      update: (r: { path: string }, d: Record<string, unknown>) => ops.push(() => (docs[r.path] = { ...docs[r.path], ...d })),
      create: (r: { path: string }, d: Record<string, unknown>) => ops.push(() => (docs[r.path] = d)),
      commit: async () => ops.forEach((f) => f()),
    };
  },
};

vi.mock("@/lib/firebaseAdmin", () => ({
  firebaseAdmin: () => ({
    db: fakeDb,
    auth: {
      verifyIdToken: async (t: string) => {
        const [uid, twoFactorId] = t.split(":");
        return { uid, twoFactorId };
      },
    },
  }),
}));

const { GET, POST } = await import("./route");

const get = async (token: string) => {
  const res = (await GET(new Request("http://x/api/leaves", { headers: { authorization: `Bearer ${token}` } })));
  return { status: res.status, json: await res.json() };
};
const decide = async (token: string, id: string, status: string) => {
  const res = (await POST(
    new Request("http://x/api/leaves", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ id, status, tz: "Asia/Seoul" }),
    }),
  ));
  return { status: res.status, json: await res.json() };
};

const user = (o: Record<string, unknown> = {}) => ({ role: "MEMBER", status: "ACTIVE", teamId: "dev", name: "x", ...o });
const leave = (uid: string, o: Record<string, unknown> = {}) => ({
  uid,
  who: uid,
  kind: "연차",
  start: "2026-12-21",
  end: "2026-12-21",
  days: 1,
  hours: 0,
  status: "대기",
  order: 1,
  ...o,
});
const audit = () => Object.entries(docs).filter(([p]) => p.startsWith("auditLogs/")).map(([, d]) => d);

beforeEach(() => {
  docs = {
    "users/adm": user({ role: "ADMIN", teamId: null }),
    "users/mgr": user({ role: "MANAGER", teamId: "rnd" }),
    "users/mgr2fa": user({ role: "MANAGER", teamId: "rnd", twoFactorId: "k" }),
    "users/kim": user({ teamId: "dev", joinedAt: new Date("2020-01-01T00:00:00+09:00") }),
    "users/lee": user({ teamId: "design" }),
    "users/new": user({ teamId: "dev", joinedAt: new Date("2026-10-01T00:00:00+09:00") }),
    "teams/rnd": { parentId: null },
    "teams/dev": { parentId: "rnd" },
    "teams/design": { parentId: null },
    "leaves/K1": leave("kim", { order: 2 }),
    "leaves/L1": leave("lee"),
    "leaves/M1": leave("mgr"),
    "leaves/N1": leave("new", { days: 3, end: "2026-12-23" }),
  };
});

describe("승인 대기 목록", () => {
  it("관리자는 전체, 매니저는 맡은 팀(하위 팀 포함)에서 본인 제외", async () => {
    expect((await get("adm")).json.items.map((l: { id: string }) => l.id).sort()).toEqual(["K1", "L1", "M1", "N1"]);
    expect((await get("mgr")).json.items.map((l: { id: string }) => l.id)).toEqual(["K1", "N1"]);
  });

  it("일반 구성원·2FA 안 거친 매니저는 403", async () => {
    expect((await get("kim")).status).toBe(403);
    expect((await get("mgr2fa")).status).toBe(403);
    expect((await get("mgr2fa:k")).status).toBe(200);
  });
});

describe("승인 / 반려", () => {
  it("매니저는 팀원 신청을 결정하고 감사 로그가 남는다", async () => {
    expect((await decide("mgr", "K1", "승인")).status).toBe(200);
    expect(docs["leaves/K1"].status).toBe("승인");
    expect(audit()).toEqual([
      expect.objectContaining({ actorUid: "mgr", action: "leave.approve", targets: ["leaves/K1"] }),
    ]);
  });

  it("매니저는 다른 팀·본인 신청은 결정할 수 없다", async () => {
    expect((await decide("mgr", "L1", "승인")).status).toBe(403);
    expect((await decide("mgr", "M1", "반려")).status).toBe(403);
    expect(audit()).toHaveLength(0);
    expect((await decide("adm", "M1", "반려")).status).toBe(200);
  });

  it("잔여 연차를 넘으면 승인 거부(반려는 가능), 이미 결정된 건 409", async () => {
    // 입사 2개월 남짓 — 만근 월수만큼(2일)만 있음
    const r = await decide("mgr", "N1", "승인");
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ error: "exceeds", remaining: 2, days: 3 });
    expect((await decide("mgr", "N1", "반려")).status).toBe(200);
    expect((await decide("adm", "N1", "승인")).status).toBe(409);
  });

  it("잘못된 요청", async () => {
    expect((await decide("adm", "nope", "승인")).status).toBe(404);
    expect((await decide("adm", "K1", "보류")).status).toBe(400);
  });
});
