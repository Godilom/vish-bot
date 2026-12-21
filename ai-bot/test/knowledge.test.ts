import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRequest, SYSTEM, SYSTEM_WEB } from "../src/claude.js";
import { loadConfig } from "../src/config.js";
import { Knowledge, knowledgeBlock, parseKnowledge, QA_PROMPT_CHARS, type KnowledgeData } from "../src/knowledge.js";
import { buildChatRequest, OpenAICompat } from "../src/openai.js";

const env = { AI_BOT_TOKEN: "t", ANTHROPIC_API_KEY: "k" };
const KEY = "k".repeat(32);
const DATA: KnowledgeData = {
  updatedAt: "2026-12-21T10:00:00.000Z",
  teachers: [{ name: "Петров Пётр Петрович", position: "доцент", degree: "к.т.н." }, { name: "Иванова Анна Сергеевна", position: null, degree: null }],
  qa: [{ questions: ["где деканат", "деканат где"], answer: "Корпус Т, 3 этаж", hint: "дословно" }],
};

describe("промпты без ВИШбота", () => {
  it("ни бот, ни приложение не отсылают в ВИШбот и не обещают расписание", () => {
    for (const p of [SYSTEM, SYSTEM_WEB]) {
      expect(p).not.toMatch(/ВИШбот|основной бот/i);
      expect(p).toMatch(/Расписание пар, сессии и пересдач ты не видишь/);
      expect(p).toMatch(/Не упоминай и не советуй другие боты/);
      expect(p).toMatch(/не называй модель и компанию/);
      expect(p).toMatch(/не хватает данных .*спроси.*не подставляй свои значения/);
    }
  });
});

describe("справка ВИШ в промпте", () => {
  it("преподаватели строкой, заготовки с подсказкой, без расписания", () => {
    const b = knowledgeBlock(DATA)!;
    expect(b).toContain("Петров Пётр Петрович, доцент, к.т.н.");
    expect(b).toContain("Иванова Анна Сергеевна\n");
    expect(b).toContain("В: где деканат | деканат где\nО: Корпус Т, 3 этаж\n(как отвечать: дословно)");
    expect(b).toMatch(/Кто что ведёт, у каких групп и когда, ты не знаешь/);
    expect(knowledgeBlock(null)).toBeNull();
    expect(knowledgeBlock({ updatedAt: "", teachers: [], qa: [] })).toBeNull();
  });
  it("длинная база режется по потолку, а не целиком в промпт", () => {
    const qa = Array.from({ length: 2000 }, (_, i) => ({ questions: [`вопрос ${i}`], answer: "о".repeat(100), hint: null }));
    const b = knowledgeBlock({ updatedAt: "", teachers: [], qa })!;
    expect(b.length).toBeLessThan(QA_PROMPT_CHARS + 2000);
    expect(b).toContain("вопрос 0");
    expect(b).not.toContain("вопрос 1999");
  });
  it("кривой ответ ВИШбота не принимается, лишние поля отбрасываются", () => {
    expect(parseKnowledge(null)).toBeNull();
    expect(parseKnowledge({ teachers: "x", qa: [] })).toBeNull();
    const k = parseKnowledge({ updatedAt: "t", teachers: [{ name: " А ", position: 5, lessons: [1] }, { name: "" }], qa: [{ questions: ["q", 3], answer: "a" }, { questions: [], answer: "b" }] });
    expect(k).toEqual({ updatedAt: "t", teachers: [{ name: "А", position: null, degree: null }], qa: [{ questions: ["q"], answer: "a", hint: null }] });
  });
  it("Claude: справка отдельным блоком с кешем; без неё промпт как был", () => {
    const cfg = loadConfig(env);
    expect(buildRequest(cfg, [], "x").system).toBe(SYSTEM);
    expect(buildRequest(cfg, [], "x", [], SYSTEM_WEB, "СПРАВКА").system).toEqual([
      { type: "text", text: SYSTEM_WEB },
      { type: "text", text: "СПРАВКА", cache_control: { type: "ephemeral" } },
    ]);
  });
  it("OpenAI-формат: справка дописана к системному сообщению", async () => {
    const cfg = loadConfig({ AI_BOT_TOKEN: "t", AI_API: "openai", AI_API_KEY: "x", AI_MODEL: "m" });
    let body: { messages: { role: string; content: string }[] } | undefined;
    const c = new OpenAICompat(
      cfg,
      (async (_u: string, init: RequestInit) => {
        body = JSON.parse(String(init.body));
        return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
      }) as unknown as typeof fetch,
      () => "СПРАВКА",
    );
    await c.reply([], "x");
    expect(body?.messages[0]?.content).toBe(`${SYSTEM}\n\nСПРАВКА`);
    expect(buildChatRequest(cfg, "s", [], "x", [], false).messages).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "x" },
    ]);
  });
});

describe("настройки знаний", () => {
  it("без адреса знаний нет; с адресом нужен ключ от 24 символов", () => {
    expect(loadConfig(env).knowledgeUrl).toBe("");
    const c = loadConfig({ ...env, AI_KNOWLEDGE_URL: "https://bot.example/ai/knowledge", AI_KNOWLEDGE_KEY: KEY });
    expect(c.knowledgeUrl).toBe("https://bot.example/ai/knowledge");
    expect(c.knowledgeEveryMin).toBe(10);
    expect(() => loadConfig({ ...env, AI_KNOWLEDGE_URL: "https://bot.example/ai/knowledge", AI_KNOWLEDGE_KEY: "short" })).toThrow(/AI_KNOWLEDGE_KEY/);
    expect(() => loadConfig({ ...env, AI_KNOWLEDGE_URL: "https://bot.example/ai/knowledge # ВИШбот", AI_KNOWLEDGE_KEY: KEY })).toThrow(/AI_KNOWLEDGE_URL/);
  });
});

describe("загрузка знаний", () => {
  const file = () => path.join(mkdtempSync(path.join(tmpdir(), "kn-")), "knowledge.json");

  it("забирает с ключом, сохраняет копию, переживает перезапуск", async () => {
    const f = file();
    const seen: string[] = [];
    const logs: string[] = [];
    const k = new Knowledge({
      url: "https://bot.example/ai/knowledge",
      key: KEY,
      file: f,
      everyMs: 60_000,
      log: (e) => logs.push(e),
      fetchImpl: (async (_u: string, init: RequestInit) => {
        seen.push(new Headers(init.headers).get("authorization") ?? "");
        return Response.json(DATA);
      }) as unknown as typeof fetch,
    });
    expect(k.text()).toBeNull();
    expect(await k.refresh()).toBe(true);
    expect(seen).toEqual([`Bearer ${KEY}`]);
    expect(k.text()).toContain("Петров Пётр Петрович");
    expect(k.stats()).toEqual({ teachers: 2, qa: 1, updatedAt: DATA.updatedAt });
    expect(logs).toEqual(["knowledge"]);
    expect(existsSync(f)).toBe(true);
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual(DATA);
    // Новый запуск: копия с диска есть сразу, до первого запроса.
    const again = new Knowledge({ url: "x", key: KEY, file: f, everyMs: 60_000, fetchImpl: (async () => new Response("", { status: 500 })) as unknown as typeof fetch });
    expect(again.text()).toContain("Корпус Т, 3 этаж");
  });

  it("ошибка ВИШбота не стирает прошлые знания; в лог — только код", async () => {
    const statuses = [200, 401];
    const logs: Array<[string, unknown]> = [];
    const k = new Knowledge({
      url: "u",
      key: KEY,
      file: file(),
      everyMs: 60_000,
      log: (e, d) => logs.push([e, d]),
      fetchImpl: (async () => {
        const s = statuses.shift()!;
        return s === 200 ? Response.json(DATA) : new Response("unauthorized", { status: s });
      }) as unknown as typeof fetch,
    });
    await k.refresh();
    expect(await k.refresh()).toBe(false);
    expect(k.text()).toContain("Петров");
    expect(logs.at(-1)).toEqual(["knowledge_error", { status: 401 }]);
  });
});
