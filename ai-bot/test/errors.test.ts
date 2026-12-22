import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { Claude } from "../src/claude.js";
import { loadConfig } from "../src/config.js";
import { BUSY_TEXT, ERROR_TEXT, errorInfo, userErrorText } from "../src/errors.js";
import { OpenAICompat } from "../src/openai.js";

async function errorServer(status: number, body: unknown, headers: Record<string, string> = {}): Promise<{ url: string; hits: () => number; close: () => void }> {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json", "retry-after-ms": "1", ...headers });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, hits: () => hits, close: () => srv.close() };
}

describe("ошибки сервиса ИИ", () => {
  it("Claude: 429 повторяется SDK дважды, в лог — тип и код, без текста", async () => {
    const s = await errorServer(429, { type: "error", error: { type: "rate_limit_error", message: "Секретный текст прокси", details: { error_code: "enforced_spend_limit_reached" } } }, { "retry-after": "30" });
    try {
      const err = await new Claude(loadConfig({ AI_BOT_TOKEN: "t", ANTHROPIC_API_KEY: "k", AI_BASE_URL: s.url })).reply([], "ку").catch((e: unknown) => e);
      expect(s.hits()).toBe(3); // первая попытка и два повтора SDK
      const info = errorInfo(err);
      expect(info).toEqual({ status: 429, type: "rate_limit_error", code: "enforced_spend_limit_reached", retryAfter: 30 });
      expect(JSON.stringify(info)).not.toContain("Секретный");
      expect(userErrorText(info)).toBe(BUSY_TEXT);
    } finally {
      s.close();
    }
  });

  it("OpenAI-формат: тип и код из тела ошибки", async () => {
    const s = await errorServer(429, { error: { type: "insufficient_quota", code: "insufficient_quota", message: "текст" } }, { "retry-after": "5" });
    try {
      const c = new OpenAICompat(loadConfig({ AI_BOT_TOKEN: "t", AI_API: "openai", AI_API_KEY: "x", AI_MODEL: "m", AI_BASE_URL: s.url }));
      const info = errorInfo(await c.reply([], "x").catch((e: unknown) => e));
      expect(info).toEqual({ status: 429, type: "insufficient_quota", code: "insufficient_quota", retryAfter: 5 });
    } finally {
      s.close();
    }
  });

  it("метки только машинные: свободный текст и мусор отбрасываются", () => {
    expect(errorInfo({ status: 400, error: { error: { type: "Привет мир", code: "a b" } } })).toEqual({ status: 400 });
    expect(errorInfo(new Error("boom"))).toEqual({ status: 0 });
    expect(userErrorText({ status: 500 })).toBe(ERROR_TEXT);
    expect(userErrorText({ status: 529 })).toBe(BUSY_TEXT);
  });
});
