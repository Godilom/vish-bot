/**
 * Белый список — «глухой занавес» (решение 180): кроме лички основного бота
 * человек не из списка не получает ничего и через остальные входы —
 * бот Санты, кнопки под inline-сообщениями, ВИШБанк, форма записи, лента
 * календаря, прямая запись в Google/Яндекс.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createBot } from "../src/bot/index.js";
import { createSantaBot } from "../src/bot/santaBot.js";
import { createHttpServer } from "../src/http/server.js";
import { wlAllows } from "../src/bot/whitelist.js";
import type { Deps, PendingState } from "../src/bot/context.js";
import type { ScheduleService } from "../src/schedule/service.js";
import type { LogicalGroup } from "../src/schedule/groups.js";

const ADMIN = 900;
const TG = "123456:WL_TEST_TOKEN_abcdefghij";
const config = { ADMIN_IDS: [ADMIN], MAX_ADMIN_IDS: [], SUPPORT_CONTACT: "@support", POISK: false, BOT_TOKEN: TG, NEWS_CHANNEL_IDS: [], MEDIA_CHAT_IDS: [] };
const me = (id: number, username: string): UserFromGetMe => ({ id, is_bot: true, first_name: username, username, can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false });

function deps(repo: Repo): Deps {
  return {
    repo,
    config,
    service: { group: () => null, groups: () => [], materialize: () => [], intakes: () => [], stream: () => [] },
    renderer: null,
    ask: null,
    teachers: null,
    students: null,
    known: null,
    http: null,
    inline: false,
    botUsername: "vish_bot",
    pending: new Map<number, PendingState>(),
    startedAt: new Date(),
  } as unknown as Deps;
}

function lock(repo: Repo, list: number[] = []): void {
  repo.setMeta("techtime:on", "1");
  repo.setMeta("techtime:list", JSON.stringify(list));
}

let uid = 100;
const from = (id: number) => ({ id, is_bot: false, first_name: "U" });
const text = (t: string, id: number): Update => ({
  update_id: uid,
  message: { message_id: uid++, date: 0, chat: { id, type: "private", first_name: "U" }, from: from(id), text: t, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(/\s/)[0]!.length }] } : {}) },
});

describe("белый список: кто пропускается", () => {
  it("выключен — все; включён — только админ и список", () => {
    const repo = new Repo(openDatabase(":memory:"));
    expect(wlAllows(repo, config, 7)).toBe(true);
    lock(repo, [8]);
    expect(wlAllows(repo, config, 7)).toBe(false);
    expect(wlAllows(repo, config, 8)).toBe(true);
    expect(wlAllows(repo, config, ADMIN)).toBe(true);
  });
});

describe("белый список: бот Санты", () => {
  it("чужому — тишина на /start и кнопку; из списка и админу — как обычно", async () => {
    const repo = new Repo(openDatabase(":memory:"));
    const santa = createSantaBot(deps(repo), "456:FAKE-SANTA-TOKEN-FOR-TESTS");
    santa.botInfo = me(2, "santa_bot");
    const calls: Array<{ method: string; chat?: unknown }> = [];
    santa.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, chat: (payload as { chat_id?: unknown }).chat_id });
      return { ok: true, result: { message_id: 1, date: 0, chat: { id: 1, type: "private" } } as never };
    });
    lock(repo, [8]);
    await santa.handleUpdate(text("/start", 7));
    await santa.handleUpdate({ update_id: uid++, callback_query: { id: "cb", from: from(7), chat_instance: "1", data: "sa:join", message: { message_id: 3, date: 0, chat: { id: 7, type: "private", first_name: "U" }, text: "x" } as never } });
    expect(calls.filter((c) => c.method !== "answerCallbackQuery")).toEqual([]);
    await santa.handleUpdate(text("/start", 8));
    await santa.handleUpdate(text("/start", ADMIN));
    expect(calls.filter((c) => c.method === "sendMessage").map((c) => c.chat)).toEqual([8, ADMIN]);
  });

  it("уведомления Санты чужому не уходят: вызовы API проходят через белый список", async () => {
    const repo = new Repo(openDatabase(":memory:"));
    const santa = createSantaBot(deps(repo), "456:FAKE-SANTA-TOKEN-FOR-TESTS");
    // Собираем цепочку его же преобразователей поверх подставной сети: так
    // проверяется ровно то, что уйдёт в Telegram при уведомлении.
    const sent: unknown[] = [];
    type Call = (method: string, payload: Record<string, unknown>) => Promise<unknown>;
    let call: Call = async (_method, payload) => {
      sent.push(payload.chat_id);
      return { ok: true, result: { message_id: 9, date: 0, chat: { id: payload.chat_id, type: "private" } } };
    };
    for (const t of santa.api.config.installedTransformers()) {
      const prev = call;
      call = (method, payload) => (t as unknown as (p: Call, m: string, pl: Record<string, unknown>, s?: AbortSignal) => Promise<unknown>)(prev, method, payload);
    }
    lock(repo, [8]);
    const r = (await call("sendMessage", { chat_id: 7, text: "твой подопечный — …" })) as { result: { message_id: number } };
    expect(r.result.message_id).toBe(0);
    expect(sent).toEqual([]);
    await call("sendMessage", { chat_id: 8, text: "твой подопечный — …" });
    expect(sent).toEqual([8]);
  });
});

describe("белый список: кнопка под inline-сообщением", () => {
  it("чужому — пустой ответ, без всплывашки и правок", async () => {
    const repo = new Repo(openDatabase(":memory:"));
    const bot = createBot(deps(repo));
    bot.botInfo = me(1, "vish_bot");
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: true as never };
    });
    lock(repo);
    await bot.handleUpdate({ update_id: uid++, callback_query: { id: "cb", from: from(7), chat_instance: "1", inline_message_id: "AAA", data: "more:session" } });
    expect(calls).toEqual([{ method: "answerCallbackQuery", payload: { callback_query_id: "cb" } }]);
  });
});

function sign(token: string, userId: number): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: "q1", user: JSON.stringify({ id: userId, first_name: "S" }) };
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort();
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

describe("белый список: входы через сайт", () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  async function start(repo: Repo, extra: Partial<Parameters<typeof createHttpServer>[0]> = {}): Promise<string> {
    const group: LogicalGroup = { key: "виш-12-23", title: "ВИШ-12-23", prefix: "ВИШ", number: 12, intake: 23, course: 4, portalIds: [], portalNames: [] };
    const service = { group: (k: string) => (k === group.key ? group : null), groups: () => [group], materialize: () => [], ppaLessons: () => [], weekInfo: () => ({ week: 3, parity: "odd" as const, semester: 1 as const }), semesterFor: () => 1 as const, weekOneMonday: () => "2026-09-01" } as unknown as ScheduleService;
    server = createHttpServer({ repo, service, port: 0, host: "127.0.0.1", botToken: TG, allows: (u) => wlAllows(repo, config, u), ...extra });
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  it("лента календаря: чужому — 404, из списка — лента", async () => {
    const repo = new Repo(openDatabase(":memory:"));
    for (const id of [7, 8]) {
      repo.touchUser(id, "s", "S");
      repo.updateUser(id, { groupKey: "виш-12-23" });
    }
    const t7 = repo.ensureCalToken(7);
    const t8 = repo.ensureCalToken(8);
    const base = await start(repo);
    expect((await fetch(`${base}/cal/${t7}.ics`)).status).toBe(200);
    lock(repo, [8]);
    expect((await fetch(`${base}/cal/${t7}.ics`)).status).toBe(404);
    expect((await fetch(`${base}/cal/${t8}.ics`)).status).toBe(200);
  });

  it("форма записи (/tma): чужому — 403", async () => {
    const repo = new Repo(openDatabase(":memory:"));
    const base = await start(repo);
    lock(repo, [8]);
    const call = (u: number) => fetch(`${base}/tma/context`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ initData: sign(TG, u) }) });
    expect((await call(7)).status).toBe(403);
    expect((await call(8)).status).not.toBe(403);
  });
});
