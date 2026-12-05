import crypto from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clientKey,
  createRateLimiter,
  createSessionStore,
  generatePassword,
  readSessionToken,
  verifyPassword,
  verifyWsToken,
} from "./auth.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("generatePassword", () => {
  it("헷갈리는 문자를 뺀 8자리 비밀번호를 만든다", () => {
    for (let i = 0; i < 200; i++) {
      expect(generatePassword()).toMatch(/^[a-hjkmnp-z2-9]{8}$/);
    }
  });

  it("매번 다른 값을 만든다", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generatePassword()));
    expect(seen.size).toBe(200);
  });
});

describe("verifyPassword", () => {
  it("일치할 때만 true", () => {
    expect(verifyPassword("abc", "abc")).toBe(true);
    expect(verifyPassword("abd", "abc")).toBe(false);
    expect(verifyPassword("", "abc")).toBe(false);
  });
});

describe("createSessionStore", () => {
  it("비밀번호와 무관한 랜덤 토큰을 발급한다", () => {
    const store = createSessionStore();
    const a = store.issue();
    const b = store.issue();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(store.has(a)).toBe(true);
    expect(store.has(b)).toBe(true);
  });

  it("발급하지 않은 토큰은 거부한다", () => {
    const store = createSessionStore();
    store.issue();
    const legacy = crypto.createHash("sha256").update("secret").digest("hex");
    expect(store.has(legacy)).toBe(false);
    expect(store.has("")).toBe(false);
  });

  it("TTL이 지나면 서버에서 만료된다", () => {
    const store = createSessionStore(1000);
    const token = store.issue();
    vi.advanceTimersByTime(999);
    expect(store.has(token)).toBe(true);
    vi.advanceTimersByTime(2);
    expect(store.has(token)).toBe(false);
  });
});

describe("readSessionToken / verifyWsToken", () => {
  it("쿠키에서 brc_token을 읽는다", () => {
    expect(readSessionToken("a=1; brc_token=xyz; b=2")).toBe("xyz");
    expect(readSessionToken("a=1")).toBeNull();
    expect(readSessionToken(undefined)).toBeNull();
  });

  it("발급된 세션 토큰만 통과시킨다", () => {
    const store = createSessionStore();
    const token = store.issue();
    expect(verifyWsToken(`brc_token=${token}`, store)).toBe(true);
    expect(verifyWsToken("brc_token=nope", store)).toBe(false);
    expect(verifyWsToken(undefined, store)).toBe(false);
  });
});

describe("createRateLimiter", () => {
  it("실패가 한도에 도달하면 해당 키만 차단한다", () => {
    const limiter = createRateLimiter({ maxFailures: 5, windowMs: 60_000 });
    for (let i = 0; i < 4; i++) limiter.recordFailure("attacker");
    expect(limiter.isBlocked("attacker")).toBe(false);
    limiter.recordFailure("attacker");
    expect(limiter.isBlocked("attacker")).toBe(true);
    expect(limiter.isBlocked("owner")).toBe(false);
  });

  it("차단 여부 확인만으로는 횟수가 늘지 않는다", () => {
    const limiter = createRateLimiter({ maxFailures: 5, windowMs: 60_000 });
    for (let i = 0; i < 100; i++) expect(limiter.isBlocked("owner")).toBe(false);
  });

  it("성공 시 reset하면 실패 횟수가 초기화된다", () => {
    const limiter = createRateLimiter({ maxFailures: 5, windowMs: 60_000 });
    for (let i = 0; i < 4; i++) limiter.recordFailure("owner");
    limiter.reset("owner");
    for (let i = 0; i < 4; i++) limiter.recordFailure("owner");
    expect(limiter.isBlocked("owner")).toBe(false);
  });

  it("윈도우가 지나면 차단이 풀린다", () => {
    const limiter = createRateLimiter({ maxFailures: 5, windowMs: 60_000 });
    for (let i = 0; i < 5; i++) limiter.recordFailure("a");
    expect(limiter.isBlocked("a")).toBe(true);
    vi.advanceTimersByTime(60_001);
    expect(limiter.isBlocked("a")).toBe(false);
  });

  it("키가 무한히 쌓이지 않는다", () => {
    const limiter = createRateLimiter({ maxFailures: 5, windowMs: 60_000, maxEntries: 100 });
    for (let i = 0; i < 1000; i++) limiter.recordFailure(`ip-${i}`);
    expect(limiter.size()).toBeLessThanOrEqual(100);
  });
});

describe("clientKey", () => {
  it("터널 모드 + loopback 소켓이면 CF-Connecting-IP를 쓴다", () => {
    expect(clientKey("127.0.0.1", "203.0.113.7", true)).toBe("203.0.113.7");
    expect(clientKey("::1", "2001:db8::1", true)).toBe("2001:db8::1");
    expect(clientKey("::ffff:127.0.0.1", "203.0.113.7", true)).toBe("203.0.113.7");
  });

  it("loopback이 아닌 소켓이 보낸 헤더는 무시한다", () => {
    expect(clientKey("192.168.0.5", "203.0.113.7", true)).toBe("192.168.0.5");
  });

  it("터널 모드가 아니면 헤더를 무시한다", () => {
    expect(clientKey("127.0.0.1", "203.0.113.7", false)).toBe("127.0.0.1");
  });

  it("헤더가 없거나 IP가 아니면 소켓 주소를 쓴다", () => {
    expect(clientKey("127.0.0.1", undefined, true)).toBe("127.0.0.1");
    expect(clientKey("127.0.0.1", "not-an-ip", true)).toBe("127.0.0.1");
    expect(clientKey(undefined, undefined, true)).toBe("unknown");
  });
});
