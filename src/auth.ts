import crypto from "node:crypto";
import net from "node:net";

import type { Request, Response, NextFunction } from "express";

// 헷갈리는 문자(0/o, 1/l/i)를 뺀 31자 알파벳
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const PASSWORD_LENGTH = 8;

/**
 * 랜덤 비밀번호 생성 (8자, 약 40비트).
 * 세션 토큰이 비밀번호와 무관하므로 오프라인 대입은 불가능하고,
 * 온라인 대입은 로그인 rate limit이 막는다.
 */
export function generatePassword(): string {
  let out = "";
  for (let i = 0; i < PASSWORD_LENGTH; i++) {
    out += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
  }
  return out;
}

/** Timing-safe string comparison */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Compare passwords (timing-safe) */
export function verifyPassword(input: string, password: string): boolean {
  // 길이를 맞추기 위해 해시끼리 비교
  return safeEqual(sha256(input), sha256(password));
}

// ── 세션 ──────────────────────────────────────────────

const SESSION_TTL_MS = 24 * 60 * 60_000;

export interface SessionStore {
  /** 새 세션 토큰 발급 */
  issue(): string;
  /** 유효한(만료되지 않은) 토큰인지 확인 */
  has(token: string): boolean;
}

/**
 * 서버 메모리 세션 저장소.
 * 토큰은 로그인마다 새로 만든 256비트 랜덤 값이며 비밀번호에서 파생되지 않는다.
 */
export function createSessionStore(ttlMs = SESSION_TTL_MS): SessionStore {
  const sessions = new Map<string, number>(); // token -> 만료 시각

  return {
    issue() {
      const now = Date.now();
      for (const [token, expiresAt] of sessions) {
        if (now >= expiresAt) sessions.delete(token);
      }
      const token = crypto.randomBytes(32).toString("hex");
      sessions.set(token, now + ttlMs);
      return token;
    },
    has(token) {
      const expiresAt = sessions.get(token);
      if (expiresAt === undefined) return false;
      if (Date.now() >= expiresAt) {
        sessions.delete(token);
        return false;
      }
      return true;
    },
  };
}

/** 쿠키 헤더에서 세션 토큰 추출 */
export function readSessionToken(cookie: string | undefined): string | null {
  const match = cookie?.match(/(?:^|;\s*)brc_token=([^;]+)/);
  return match ? match[1] : null;
}

/** Express middleware: cookie-based auth */
export function authMiddleware(sessions: SessionStore) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.path === "/login" || req.path === "/api/login") {
      next();
      return;
    }

    const token = readSessionToken(req.headers.cookie);
    if (token && sessions.has(token)) {
      next();
      return;
    }

    res.redirect("/login");
  };
}

/** Verify WebSocket (and pre-body-parser route) auth token */
export function verifyWsToken(cookie: string | undefined, sessions: SessionStore): boolean {
  const token = readSessionToken(cookie);
  return token !== null && sessions.has(token);
}

// ── 로그인 rate limit ─────────────────────────────────

export interface RateLimiterOptions {
  maxFailures?: number;
  windowMs?: number;
  maxEntries?: number;
}

export interface RateLimiter {
  /** 실패 한도를 넘겨 차단된 키인지 확인 (횟수는 늘리지 않음) */
  isBlocked(key: string): boolean;
  /** 로그인 실패 1회 기록 */
  recordFailure(key: string): void;
  /** 로그인 성공 시 실패 기록 초기화 */
  reset(key: string): void;
  size(): number;
}

/**
 * 실패한 로그인만 세는 클라이언트별 rate limiter.
 * 성공한 로그인과 다른 클라이언트의 실패는 한도에 영향을 주지 않는다.
 */
export function createRateLimiter({
  maxFailures = 5,
  windowMs = 60_000,
  maxEntries = 10_000,
}: RateLimiterOptions = {}): RateLimiter {
  const failures = new Map<string, { count: number; resetAt: number }>();

  function live(key: string, now: number) {
    const entry = failures.get(key);
    if (!entry) return undefined;
    if (now > entry.resetAt) {
      failures.delete(key);
      return undefined;
    }
    return entry;
  }

  return {
    isBlocked(key) {
      const entry = live(key, Date.now());
      return entry !== undefined && entry.count >= maxFailures;
    },
    recordFailure(key) {
      const now = Date.now();
      const entry = live(key, now);
      if (entry) {
        entry.count++;
        return;
      }

      // 메모리 상한: 만료된 항목을 먼저 지우고, 그래도 넘치면 가장 오래된 것부터 제거
      if (failures.size >= maxEntries) {
        for (const [k, v] of failures) {
          if (now > v.resetAt) failures.delete(k);
        }
        for (const k of failures.keys()) {
          if (failures.size < maxEntries) break;
          failures.delete(k);
        }
      }
      failures.set(key, { count: 1, resetAt: now + windowMs });
    },
    reset(key) {
      failures.delete(key);
    },
    size() {
      return failures.size;
    },
  };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * rate limit 키로 쓸 클라이언트 식별자.
 * cloudflared는 localhost로 접속하므로 소켓 주소만 쓰면 터널 사용자 전원이 한 버킷을 공유한다.
 * 터널 모드이고 소켓이 loopback일 때만 Cloudflare가 덮어쓰는 CF-Connecting-IP를 신뢰한다.
 * (loopback이 아닌 직접 접속이 보낸 헤더는 위조 가능하므로 무시)
 */
export function clientKey(
  remoteAddress: string | undefined,
  cfConnectingIp: string | string[] | undefined,
  trustProxyHeader: boolean,
): string {
  const addr = remoteAddress ?? "unknown";
  if (trustProxyHeader && LOOPBACK.has(addr)) {
    const header = (Array.isArray(cfConnectingIp) ? cfConnectingIp[0] : cfConnectingIp)?.trim();
    if (header && net.isIP(header)) return header;
  }
  return addr;
}
