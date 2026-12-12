/**
 * Белый список (/whitelist, решение 180; раньше техработы /techtime, решение 173):
 * в личке бот отвечает только админам и людям из списка — в Telegram и в МАКС;
 * остальным не отвечает ничем и ничего не присылает.
 */
import { describe, expect, it } from "vitest";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { loadConfig } from "../src/config.js";
import { createBot } from "../src/bot/index.js";
import { MaxBridge } from "../src/max/bridge.js";
import { menuFor } from "../src/bot/keyboards.js";
import { sendPastWhitelist, whitelistOutbox, wlList as techList, wlOn as techOn } from "../src/bot/whitelist.js";
import type { Deps, PendingState } from "../src/bot/context.js";
import type { MaxUpdate } from "../src/max/api.js";

const ME: UserFromGetMe = { id: 1, is_bot: true, first_name: "vish", username: "vish_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false };
const ADMIN = 900;
type Call = { method: string; payload: Record<string, unknown> };

function setup() {
  const repo = new Repo(openDatabase(":memory:"));
  const deps = {
    repo,
    config: { ADMIN_IDS: [ADMIN], SUPPORT_CONTACT: "@support", POISK: false, BOT_TOKEN: "123:FAKE-TOKEN-FOR-TESTS-ONLY", NEWS_CHANNEL_IDS: [], MEDIA_CHAT_IDS: [] },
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
  const bot = createBot(deps);
  bot.botInfo = ME;
  const calls: Call[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as Record<string, unknown>;
    calls.push({ method, payload: p });
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: p.chat_id, type: "private" } } as never };
  });
  return { repo, bot, calls };
}

let uid = 100;
const from = (id: number, username?: string) => ({ id, is_bot: false, first_name: "U", ...(username ? { username } : {}) });
const chat = (id: number) => ({ id, type: "private" as const, first_name: "U" });
const text = (t: string, id = ADMIN, username?: string): Update => ({ update_id: uid, message: { message_id: uid++, date: 0, chat: chat(id), from: from(id, username), text: t, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(" ")[0]!.length }] } : {}) } });
const press = (data: string, id = ADMIN): Update => ({ update_id: uid++, callback_query: { id: "cb", from: from(id), chat_instance: "1", data, message: { message_id: 3, date: 0, chat: chat(id), text: "x" } as never } });
const texts = (calls: Call[], to: number) => calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === to).map((c) => String(c.payload.text));

describe("белый список в Telegram", () => {
  it("включаются кнопкой и командой, переживают перезапуск (meta)", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(text("/whitelist"));
    expect(texts(calls, ADMIN)[0]).toContain("Белый список: выключен");
    await bot.handleUpdate(press("wl:on"));
    expect(techOn(repo)).toBe(true);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("включён"))).toBe(true);
    await bot.handleUpdate(text("/whitelist выкл"));
    expect(techOn(repo)).toBe(false);
    await bot.handleUpdate(text("/whitelist on"));
    expect(techOn(repo)).toBe(true);
  });

  it("чужой: на /start, текст и команды — тишина; кнопка гаснет без всплывашки", async () => {
    const { bot, calls } = setup();
    await bot.handleUpdate(text("/whitelist on"));
    calls.length = 0;
    await bot.handleUpdate(text("/start", 7));
    await bot.handleUpdate(text("12-23", 7));
    await bot.handleUpdate(text("/today", 7));
    expect(calls.filter((c) => c.payload.chat_id === 7)).toEqual([]);
    await bot.handleUpdate(press("d:2026-10-21", 7));
    const answers = calls.filter((c) => c.method === "answerCallbackQuery");
    expect(answers).toHaveLength(1);
    expect(answers[0]!.payload.text).toBeUndefined();
    expect(calls.filter((c) => c.method !== "answerCallbackQuery")).toEqual([]);
  });

  it("/my работает у всех; список по id и @нику; админ и список — как обычно", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(text("/whitelist on"));
    await bot.handleUpdate(text("/my", 7));
    expect(texts(calls, 7)[0]).toContain("Твой id в Telegram: <code>7</code>");
    await bot.handleUpdate(text("/my", 8, "tester"));
    await bot.handleUpdate(text("/whitelist add 7"));
    await bot.handleUpdate(text("/whitelist add @tester"));
    expect(techList(repo)).toEqual([7, 8]);
    calls.length = 0;
    await bot.handleUpdate(text("/help", 7));
    expect(texts(calls, 7).length).toBeGreaterThan(0);
    await bot.handleUpdate(text("/whitelist"));
    expect(texts(calls, ADMIN).at(-1)).toContain("В списке (2)");
    await bot.handleUpdate(text("/whitelist del 7"));
    expect(techList(repo)).toEqual([8]);
    calls.length = 0;
    await bot.handleUpdate(text("/help", 7));
    expect(texts(calls, 7)).toEqual([]);
  });

  it("чужой не может включить, выключить или пополнить список", async () => {
    const { repo, bot } = setup();
    await bot.handleUpdate(text("/whitelist on", 7));
    expect(techOn(repo)).toBe(false);
    await bot.handleUpdate(text("/whitelist on"));
    await bot.handleUpdate(text("/whitelist add 7", 7));
    await bot.handleUpdate(press("wl:off", 7));
    expect(techList(repo)).toEqual([]);
    expect(techOn(repo)).toBe(true);
  });
});

describe("белый список: переход с техработ и новое", () => {
  it("старые /techtime и кнопка tt: работают; включённые техработы и список переходят как есть", async () => {
    const { repo, bot, calls } = setup();
    repo.setMeta("techtime:on", "1");
    repo.setMeta("techtime:list", "[7]");
    expect(techOn(repo)).toBe(true);
    expect(techList(repo)).toEqual([7]);
    await bot.handleUpdate(text("/techtime add 8"));
    expect(techList(repo)).toEqual([7, 8]);
    await bot.handleUpdate(press("tt:off"));
    expect(techOn(repo)).toBe(false);
    await bot.handleUpdate(text("/techtime"));
    expect(texts(calls, ADMIN).at(-1)).toContain("Белый список: выключен");
  });

  it("список не даёт прав админа", async () => {
    const { repo, bot } = setup();
    await bot.handleUpdate(text("/whitelist on"));
    await bot.handleUpdate(text("/whitelist add 7"));
    await bot.handleUpdate(text("/whitelist add 9", 7));
    await bot.handleUpdate(text("/whitelist off", 7));
    expect(techList(repo)).toEqual([7]);
    expect(techOn(repo)).toBe(true);
  });

  it("добавляет и убирает нескольких сразу, про неизвестных говорит", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(text("/my", 8, "tester"));
    await bot.handleUpdate(text("/whitelist add 7 @tester @nobody 11"));
    expect(techList(repo)).toEqual([7, 8, 11]);
    expect(texts(calls, ADMIN).at(-1)).toContain("@nobody — не узнал");
    await bot.handleUpdate(text("/whitelist del 7 11"));
    expect(techList(repo)).toEqual([8]);
  });

  it("inline-запрос чужого — пустой ответ, своего — как обычно", async () => {
    const { bot, calls } = setup();
    await bot.handleUpdate(text("/whitelist on"));
    calls.length = 0;
    await bot.handleUpdate({ update_id: uid++, inline_query: { id: "q", from: from(7), query: "12-23", offset: "" } });
    const ans = calls.filter((c) => c.method === "answerInlineQuery");
    expect(ans).toHaveLength(1);
    expect(ans[0]!.payload.results).toEqual([]);
  });
});

describe("белый список: исходящие", () => {
  function outbox() {
    const repo = new Repo(openDatabase(":memory:"));
    const sent: Array<[string, unknown]> = [];
    const t = whitelistOutbox(repo, { ADMIN_IDS: [ADMIN], MAX_ADMIN_IDS: undefined });
    const prev = (async (method: string, payload: { chat_id?: unknown }) => {
      sent.push([method, payload.chat_id]);
      return { ok: true, result: { message_id: 5 } };
    }) as never;
    const call = (method: string, chat_id: number) => t(prev, method as never, { chat_id, text: "x" } as never);
    return { repo, sent, call };
  }

  it("выключен — уходит всем", async () => {
    const { sent, call } = outbox();
    await call("sendMessage", 7);
    expect(sent).toEqual([["sendMessage", 7]]);
  });

  it("одноразовый пропуск (решение 186): ровно одно sendMessage этому человеку, только пока идёт отправка", async () => {
    const { repo, sent, call } = outbox();
    repo.setMeta("techtime:on", "1");
    await sendPastWhitelist(7, async () => {
      await call("sendPhoto", 7);
      await call("sendMessage", 9);
      await call("sendMessage", 7);
      await call("sendMessage", 7);
    });
    expect(sent).toEqual([["sendMessage", 7]]);
    // Пропуск закончился вместе с отправкой.
    await call("sendMessage", 7);
    expect(sent).toEqual([["sendMessage", 7]]);
  });

  it("включён — чужим ничего, без ошибки; админу, списку и группам — как обычно", async () => {
    const { repo, sent, call } = outbox();
    repo.setMeta("techtime:on", "1");
    repo.setMeta("techtime:list", "[8]");
    const res = (await call("sendMessage", 7)) as { ok: boolean; result: { message_id: number } };
    expect(res.ok).toBe(true);
    expect(res.result.message_id).toBe(0);
    expect(((await call("sendMediaGroup", 7)) as { result: unknown }).result).toEqual([]);
    await call("copyMessage", 7);
    await call("editMessageText", 7);
    expect(sent).toEqual([]);
    await call("sendMessage", 8);
    await call("sendPhoto", ADMIN);
    await call("sendMessage", -100123);
    await call("getChat", 7);
    expect(sent).toEqual([["sendMessage", 8], ["sendPhoto", ADMIN], ["sendMessage", -100123], ["getChat", 7]]);
  });
});

describe("белый список в МАКС", () => {
  function maxSetup() {
    const repo = new Repo(openDatabase(":memory:"));
    const posts: string[] = [];
    const fakeFetch = (async (input: URL | string, init?: { method?: string; body?: unknown }) => {
      const url = new URL(String(input));
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
      if (url.pathname === "/me") return json({ user_id: 900, username: "id2130000000_bot" });
      if (url.pathname === "/messages" && init?.method === "POST") {
        posts.push(`${url.searchParams.get("user_id")}:${String((JSON.parse(String(init.body)) as { text?: string }).text)}`);
        return json({ message: { recipient: { chat_id: 1, chat_type: "dialog", user_id: 5 }, timestamp: 0, body: { mid: `mid.${posts.length}`, text: null } } });
      }
      return json({ success: true });
    }) as never;
    const config = loadConfig({ BOT_TOKEN: `123456:${"x".repeat(30)}`, ADMIN_IDS: "42", MAX_ADMIN_IDS: "5" } as NodeJS.ProcessEnv);
    const max = new MaxBridge({ token: "max-token", repo, botToken: config.BOT_TOKEN, newsChatIds: [], menuFor, fetch: fakeFetch });
    const deps = { config, repo, service: { group: () => null, groups: () => [], materialize: () => [], intakes: () => [], stream: () => [] }, renderer: null, ask: null, teachers: null, webinars: null, students: null, known: null, news: null, http: null, inline: false, botUsername: "vish_bot", pending: new Map(), startedAt: new Date(), max } as unknown as Deps;
    const bot = createBot(deps);
    bot.botInfo = ME;
    return { repo, max, bot, posts };
  }
  const fromMax = (t: string, user = 5): MaxUpdate =>
    ({ update_type: "message_created", timestamp: Date.now(), message: { sender: { user_id: user, first_name: "Аня" }, recipient: { chat_id: 1, chat_type: "dialog", user_id: 900 }, timestamp: Date.now(), body: { mid: `in.${user}.${t}.${uid++}`, text: t } } }) as MaxUpdate;
  const started = (user: number): MaxUpdate => ({ update_type: "bot_started", timestamp: 0, chat_id: 99, user: { user_id: user, first_name: "Боря" } }) as MaxUpdate;

  it("админ МАКС включает, добавляет по id МАКС; на «Начать» чужому — тишина", async () => {
    const { repo, max, bot, posts } = maxSetup();
    await max.handle(bot, fromMax("/whitelist on"));
    expect(techOn(repo)).toBe(true);
    await max.handle(bot, started(77));
    expect(posts.filter((p) => p.startsWith("77:"))).toEqual([]);
    await max.handle(bot, fromMax("/whitelist add 77 макс"));
    expect(techList(repo)).toEqual([max.uid(77)]);
    await max.handle(bot, fromMax("/whitelist add 88 макс"));
    expect(posts.at(-1)).toContain("ещё не писали боту в МАКС");
    posts.length = 0;
    await max.handle(bot, fromMax("/help", 77));
    expect(posts.some((p) => p.startsWith("77:"))).toBe(true);
  });
  it("МАКС: чужому /my отвечает, рассылку не шлёт; из списка — шлёт; админу — шлёт", async () => {
    const { max, bot, posts } = maxSetup();
    await max.handle(bot, fromMax("/whitelist on"));
    posts.length = 0;
    await max.handle(bot, fromMax("/my", 77));
    expect(posts.some((p) => p.startsWith("77:"))).toBe(true);
    posts.length = 0;
    await bot.api.sendMessage(max.uid(77), "Изменение в расписании");
    expect(posts).toEqual([]);
    await bot.api.sendMessage(max.uid(5), "Админу");
    expect(posts).toEqual(["5:Админу"]);
    await max.handle(bot, fromMax("/whitelist add 77 макс"));
    posts.length = 0;
    await bot.api.sendMessage(max.uid(77), "Изменение в расписании");
    expect(posts).toEqual(["77:Изменение в расписании"]);
  });
});
