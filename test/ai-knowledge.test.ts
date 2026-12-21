import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAiKnowledge } from "../src/ai/knowledge.js";
import { QaBase } from "../src/chat/qa.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createHttpServer } from "../src/http/server.js";
import type { ScheduleService } from "../src/schedule/service.js";

function qaFile(content: string): QaBase {
  const dir = mkdtempSync(path.join(tmpdir(), "aik-"));
  const file = path.join(dir, "qa.csv");
  writeFileSync(file, content);
  return new QaBase(file);
}

describe("знания для ВИШ AI", () => {
  it("преподаватели без повторов, должность из вебинаров; база — только текст", () => {
    const qa = qaFile("вопрос;ответ;подсказка\nгде деканат|деканат где;Корпус Т, 3 этаж;\nкак дела;gif:ABC;\nпривет;gif:XYZ Привет-привет;шутливо\n");
    const k = buildAiKnowledge({
      webinarTeachers: [{ name: "Петров Пётр Петрович", position: "доцент", degree: "к.т.н." }],
      directory: [
        { id: 1, name: "Петров Пётр Петрович" },
        { id: 2, name: "Иванова Анна Сергеевна" },
      ],
      qa: qa.entries(),
      now: new Date("2026-12-21T10:00:00Z"),
    });
    expect(k.updatedAt).toBe("2026-12-21T10:00:00.000Z");
    expect(k.teachers).toEqual([
      { name: "Иванова Анна Сергеевна", position: null, degree: null },
      { name: "Петров Пётр Петрович", position: "доцент", degree: "к.т.н." },
    ]);
    expect(k.qa).toEqual([
      { questions: ["где деканат", "деканат где"], answer: "Корпус Т, 3 этаж", hint: null },
      { questions: ["привет"], answer: "Привет-привет", hint: "шутливо" },
    ]);
    // Ничего из расписания: ни предметов, ни групп, ни дат.
    expect(JSON.stringify(k)).not.toMatch(/subjects|groups|lessons|date"/);
  });

  it("ключ: 24 символа и больше, иначе адрес выключен", () => {
    const base = { BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz" };
    expect(loadConfig({ ...base, AI_KNOWLEDGE_KEY: "short" } as NodeJS.ProcessEnv).AI_KNOWLEDGE_KEY).toBeUndefined();
    expect(loadConfig({ ...base, AI_KNOWLEDGE_KEY: " " + "k".repeat(24) + " " } as NodeJS.ProcessEnv).AI_KNOWLEDGE_KEY).toBe("k".repeat(24));
  });
});

describe("GET /ai/knowledge", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });
  const service = { groups: () => [] } as unknown as ScheduleService;
  const KEY = "s".repeat(32);

  async function start(withKnowledge: boolean): Promise<string> {
    const repo = new Repo(openDatabase(":memory:"));
    server = createHttpServer({
      repo,
      service,
      port: 0,
      host: "127.0.0.1",
      ...(withKnowledge ? { aiKnowledge: { key: KEY, build: async () => ({ updatedAt: "t", teachers: [{ name: "Петров П. П.", position: null, degree: null }], qa: [] }) } } : {}),
    });
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/ai/knowledge`;
  }

  it("без ключа в настройках адреса нет", async () => {
    const url = await start(false);
    expect((await fetch(url, { headers: { Authorization: `Bearer ${KEY}` } })).status).toBe(404);
  });

  it("чужой или пустой ключ — 401, свой — JSON без кеша", async () => {
    const url = await start(true);
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${KEY}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ updatedAt: "t", teachers: [{ name: "Петров П. П.", position: null, degree: null }], qa: [] });
  });
});
