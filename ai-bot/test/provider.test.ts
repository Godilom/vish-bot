import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createAi } from "../src/ai.js";
import { Claude, REFUSAL_TEXT, SYSTEM_WEB, webSystem } from "../src/claude.js";
import { loadConfig } from "../src/config.js";
import { imageBlock, pdfBlock, textBlock } from "../src/files.js";
import { ApiStatusError, buildChatMessages, buildChatRequest, OpenAICompat } from "../src/openai.js";

const base = { AI_BOT_TOKEN: "t", ANTHROPIC_API_KEY: "k" };
const openaiEnv = { AI_BOT_TOKEN: "t", AI_API: "openai", AI_API_KEY: "sk-x", AI_BASE_URL: "https://llm.example/v1/", AI_MODEL: "some-model" };

describe("выбор сервиса ИИ", () => {
  it("по умолчанию — Claude по официальному адресу", () => {
    const c = loadConfig(base);
    expect(c.api).toBe("anthropic");
    expect(c.baseUrl).toBe("");
    expect(c.apiKey).toBe("k");
    expect(createAi(c)).toBeInstanceOf(Claude);
  });
  it("AI_API_KEY важнее ANTHROPIC_API_KEY, хватает любого из двух", () => {
    expect(loadConfig({ ...base, AI_API_KEY: "own" }).apiKey).toBe("own");
    expect(loadConfig({ AI_BOT_TOKEN: "t", AI_API_KEY: "own" }).apiKey).toBe("own");
    expect(() => loadConfig({ AI_BOT_TOKEN: "t" })).toThrow(/ANTHROPIC_API_KEY/);
  });
  it("openai: свой адрес без слэша на конце, модель обязательна", () => {
    const c = loadConfig(openaiEnv);
    expect(c.api).toBe("openai");
    expect(c.baseUrl).toBe("https://llm.example/v1");
    expect(createAi(c)).toBeInstanceOf(OpenAICompat);
    expect(() => loadConfig({ ...openaiEnv, AI_MODEL: "" })).toThrow(/AI_MODEL/);
  });
  it("понятные ошибки на кривые AI_API и AI_BASE_URL", () => {
    expect(() => loadConfig({ ...base, AI_API: "gemini" })).toThrow(/AI_API/);
    expect(() => loadConfig({ ...base, AI_BASE_URL: "llm.example # прокси" })).toThrow(/AI_BASE_URL/);
  });
  it("промпт приложения не называет модель и компанию ни для какого сервиса", () => {
    expect(webSystem("anthropic")).toBe(SYSTEM_WEB);
    expect(webSystem("anthropic")).not.toMatch(/Работаешь на модели|Claude от Anthropic/);
    expect(webSystem("anthropic")).toMatch(/не называй модель и компанию/);
    expect(webSystem("anthropic")).not.toMatch(/мини-приложени|Telegram/);
    expect(webSystem("openai")).not.toMatch(/Claude|Anthropic/);
    expect(webSystem("openai")).toMatch(/ВИШ AI/);
  });
});

describe("OpenAI-совместимый запрос", () => {
  it("система первой, история парами, файлы перед вопросом", () => {
    const m = buildChatMessages("sys", [{ user: "q1", assistant: "a1" }], "что тут?", [
      imageBlock(new Uint8Array([1, 2]), "image/png"),
      pdfBlock(new Uint8Array([3])),
      textBlock("lab.txt", "текст", false),
    ]);
    expect(m.map((x) => x.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(m[3]?.content).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,AQI=" } },
      { type: "file", file: { filename: "file.pdf", file_data: "data:application/pdf;base64,Aw==" } },
      { type: "text", text: "Файл «lab.txt»:\nтекст" },
      { type: "text", text: "что тут?" },
    ]);
  });
  it("без effort и thinking; поток просит счётчик токенов", () => {
    const r = buildChatRequest(loadConfig(openaiEnv), "sys", [], "x", [], true);
    expect(r).toMatchObject({ model: "some-model", max_tokens: 10240, stream: true, stream_options: { include_usage: true } });
    expect(r).not.toHaveProperty("thinking");
    expect(r).not.toHaveProperty("output_config");
  });
});

type FakeFetch = (url: string, init: RequestInit) => Promise<Response>;

function sse(events: unknown[], raw = ""): Response {
  const text = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("") + raw;
  // Режем посреди строк: разбор не должен зависеть от того, как пришли куски.
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function client(fake: FakeFetch, calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = []): OpenAICompat {
  return new OpenAICompat(loadConfig(openaiEnv), (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") });
    return fake(url, init);
  }) as unknown as typeof fetch);
}

describe("OpenAI-совместимый ответ", () => {
  it("обычный ответ: адрес, ключ, текст и токены", async () => {
    const calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
    const c = client(async () => Response.json({ choices: [{ message: { content: " Привет " }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } }), calls);
    const r = await c.reply([], "ку");
    expect(r).toEqual({ text: "Привет", inputTokens: 12, outputTokens: 3, cut: false, refused: false });
    expect(calls[0]?.url).toBe("https://llm.example/v1/chat/completions");
    expect(calls[0]?.auth).toBe("Bearer sk-x");
    expect(calls[0]?.body.stream).toBeUndefined();
  });
  it("обрезанный и отклонённый ответы", async () => {
    const cut = await client(async () => Response.json({ choices: [{ message: { content: "длинно" }, finish_reason: "length" }] })).reply([], "x");
    expect(cut.cut).toBe(true);
    const refused = await client(async () => Response.json({ choices: [{ message: { content: null }, finish_reason: "content_filter" }] })).reply([], "x");
    expect(refused).toMatchObject({ text: REFUSAL_TEXT, refused: true });
  });
  it("ошибка сервиса — с HTTP-кодом для лога", async () => {
    const err = await client(async () => new Response("{}", { status: 401 })).reply([], "x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiStatusError);
    expect((err as ApiStatusError).status).toBe(401);
  });
  it("поток: куски текста, итог и токены из последнего события", async () => {
    const deltas: string[] = [];
    const calls: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
    const c = client(
      async () =>
        sse(
          [
            { choices: [{ delta: { role: "assistant", content: "" } }] },
            { choices: [{ delta: { content: "При" } }] },
            { choices: [{ delta: { content: "вет, студент" } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }] },
            { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } },
            "[DONE]",
          ],
          ": keep-alive\n\n",
        ),
      calls,
    );
    const r = await c.stream([], "ку", [], (d) => deltas.push(d));
    expect(deltas.join("")).toBe("Привет, студент");
    expect(r).toEqual({ text: "Привет, студент", inputTokens: 20, outputTokens: 4, cut: false, refused: false });
    expect((calls[0]?.body.messages as { role: string; content: string }[])[0]?.content).toBe(webSystem("openai"));
  });
  it("ошибка внутри потока не выдаётся за ответ", async () => {
    const c = client(async () => sse([{ choices: [{ delta: { content: "нача" } }] }, { error: { code: 429, message: "x" } }]));
    await expect(c.stream([], "x", [], () => {})).rejects.toMatchObject({ status: 429 });
  });
  it("остановка человеком — ответ помечен оборванным, без ошибки", async () => {
    const ac = new AbortController();
    const c = client(async (_url, init) => {
      const signal = init.signal as AbortSignal;
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "часть" } }] })}\n\n`));
          signal.addEventListener("abort", () => ctrl.error(signal.reason));
        },
      });
      return new Response(body, { status: 200 });
    });
    const r = await c.stream([], "x", [], () => ac.abort(), ac.signal);
    expect(r).toMatchObject({ text: "часть", aborted: true });
  });
});

describe("Claude по своему адресу", () => {
  it("AI_BASE_URL уходит в SDK вместо api.anthropic.com", async () => {
    const seen: { url?: string; key?: string } = {};
    const srv = http.createServer((req, res) => {
      seen.url = req.url;
      seen.key = String(req.headers["x-api-key"]);
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "m",
            type: "message",
            role: "assistant",
            model: "claude-haiku-5-5",
            content: [{ type: "text", text: "ок" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 5, output_tokens: 1 },
          }),
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as AddressInfo).port;
      const r = await new Claude(loadConfig({ ...base, AI_BASE_URL: `http://127.0.0.1:${port}/proxy` })).reply([], "ку");
      expect(r.text).toBe("ок");
      expect(seen).toEqual({ url: "/proxy/v1/messages", key: "k" });
    } finally {
      srv.close();
    }
  });
});
