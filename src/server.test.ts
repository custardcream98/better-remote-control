import crypto from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// PTY는 로그인 흐름과 무관하므로 목 처리
vi.mock("node-pty", () => ({ spawn: vi.fn() }));

import { createServer } from "./server.js";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const PASSWORD = "correct-horse";

let server: Server;
let base: string;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  server = createServer({
    port: 0,
    password: PASSWORD,
    shell: "/bin/sh",
    defaultCwd: "/",
    defaultCommand: "",
    trustProxyHeader: true,
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function getCsrf(): Promise<string> {
  const html = await (await fetch(`${base}/login`)).text();
  return /id="csrf" value="([0-9a-f]+)"/.exec(html)![1];
}

async function login(password: string, ip: string, withCsrf = true) {
  return fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify({ password, csrf: withCsrf ? await getCsrf() : undefined }),
  });
}

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")!.split(";")[0];
}

describe("POST /api/login", () => {
  it("다른 클라이언트가 실패를 쌓아도 소유자는 로그인할 수 있다", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await login("wrong", "203.0.113.7");
      expect(res.status).toBe(i < 5 ? 401 : 429);
    }
    const res = await login(PASSWORD, "198.51.100.1");
    expect(res.status).toBe(200);
  });

  it("CSRF 토큰 없는 요청으로는 아무도 잠기지 않는다", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login("wrong", "198.51.100.1", false)).status).toBe(403);
    }
    expect((await login(PASSWORD, "198.51.100.1")).status).toBe(200);
  });

  it("성공한 로그인은 한도에 포함되지 않는다", async () => {
    for (let i = 0; i < 8; i++) {
      expect((await login(PASSWORD, "198.51.100.1")).status).toBe(200);
    }
  });

  it("로그인에 성공하면 실패 횟수가 초기화된다", async () => {
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) {
        expect((await login("wrong", "198.51.100.1")).status).toBe(401);
      }
      expect((await login(PASSWORD, "198.51.100.1")).status).toBe(200);
    }
  });

  it("실패 한도를 넘긴 클라이언트는 올바른 비밀번호도 막힌다", async () => {
    for (let i = 0; i < 5; i++) await login("wrong", "203.0.113.7");
    expect((await login(PASSWORD, "203.0.113.7")).status).toBe(429);
  });
});

describe("세션 쿠키", () => {
  it("발급된 쿠키로 인증된 API에 접근할 수 있다", async () => {
    const cookie = cookieOf(await login(PASSWORD, "198.51.100.1"));
    const res = await fetch(`${base}/api/config`, { headers: { cookie }, redirect: "manual" });
    expect(res.status).toBe(200);
  });

  it("쿠키는 비밀번호에서 파생되지 않고 로그인마다 다르다", async () => {
    const legacy = crypto.createHash("sha256").update(PASSWORD).digest("hex");
    const a = cookieOf(await login(PASSWORD, "198.51.100.1"));
    const b = cookieOf(await login(PASSWORD, "198.51.100.1"));
    expect(a).not.toBe(`brc_token=${legacy}`);
    expect(a).not.toBe(b);
  });

  it("SHA-256(password) 쿠키로는 인증되지 않는다", async () => {
    const legacy = crypto.createHash("sha256").update(PASSWORD).digest("hex");
    const headers = { cookie: `brc_token=${legacy}` };

    const page = await fetch(`${base}/api/config`, { headers, redirect: "manual" });
    expect(page.status).toBe(302);

    const upload = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "image/png" },
      body: "x",
    });
    expect(upload.status).toBe(401);
  });
});
