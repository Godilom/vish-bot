/**
 * Отдельный бот «Тайный Санта» (решение 157): вторая точка входа в ту же
 * Санта-систему. Одна база, один id человека в обоих ботах; писать — через
 * бота, через которого человек записался.
 */
import { describe, expect, it } from "vitest";
import type { Bot } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createBot } from "../src/bot/index.js";
import { createSantaBot } from "../src/bot/santaBot.js";
import { SantaStore } from "../src/santa/store.js";
import { whitelistOutbox } from "../src/bot/whitelist.js";
import type { BotContext, Deps, PendingState } from "../src/bot/context.js";

const me = (id: number, username: string): UserFromGetMe => ({ id, is_bot: true, first_name: username, username, can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false });
const ADMIN = 900;
type Call = { bot: "vish" | "santa"; method: string; payload: Record<string, unknown> };

function setup() {
  const blocked = { santa: [] as number[], vish: [] as number[] };
  const repo = new Repo(openDatabase(":memory:"));
  repo.touchUser(ADMIN, "admin", "A");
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
  const calls: Call[] = [];
  let next = 5000;
  const wire = (bot: Bot<BotContext>, name: Call["bot"]) => {
    bot.api.config.use(async (_prev, method, payload) => {
      const p = payload as Record<string, unknown>;
      if (method === "sendMessage" && blocked[name].includes(Number(p.chat_id))) return { ok: false, error_code: 403, description: "Forbidden: bot can't initiate conversation with a user" } as never;
      calls.push({ bot: name, method, payload: p });
      return { ok: true, result: (method === "sendMessage" ? { message_id: next++, date: 0, chat: { id: p.chat_id, type: "private" } } : true) as never };
    });
  };
  const vish = createBot(deps);
  vish.botInfo = me(1, "vish_bot");
  wire(vish, "vish");
  const santa = createSantaBot(deps, "456:FAKE-SANTA-TOKEN-FOR-TESTS");
  santa.botInfo = me(2, "santa_bot");
  wire(santa, "santa");
  deps.mainApi = vish.api;
  deps.santaApi = santa.api;
  return { repo, deps, vish, santa, calls, blocked, store: new SantaStore(repo.db) };
}

let uid = 100;
const from = (id: number) => ({ id, is_bot: false, first_name: "U" });
const chat = (id: number) => ({ id, type: "private" as const, first_name: "U" });
const text = (t: string, id: number): Update => ({
  update_id: uid,
  message: { message_id: uid++, date: 0, chat: chat(id), from: from(id), text: t, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(/\s/)[0]!.length }] } : {}) },
});
const press = (data: string, id: number): Update => ({ update_id: uid++, callback_query: { id: "cb", from: from(id), chat_instance: "1", data, message: { message_id: 3, date: 0, chat: chat(id), text: "x" } as never } });

type Env = ReturnType<typeof setup>;
async function register(bot: Bot<BotContext>, id: number, name: string): Promise<void> {
  await bot.handleUpdate(text("/santa", id));
  await bot.handleUpdate(press("sa:join", id));
  await bot.handleUpdate(text(name, id));
  await bot.handleUpdate(press("sa:name:ok", id));
  await bot.handleUpdate(text("сюрприз", id));
  await bot.handleUpdate(press("sa:w:ok", id));
}
const sentBy = (s: Env, bot: Call["bot"], id: number): string[] => s.calls.filter((c) => c.bot === bot && c.method === "sendMessage" && c.payload.chat_id === id).map((c) => String(c.payload.text));
const lastSanta = (s: Env): string => String(s.calls.filter((c) => c.bot === "santa" && (c.method === "sendMessage" || c.method === "editMessageText")).pop()?.payload.text ?? "");

describe("отдельный Санта-бот", () => {
  it("/start — главный экран Санты; регистрация там же; человек не становится пользователем ВИШ бота", async () => {
    const s = setup();
    await s.santa.handleUpdate(text("/start", 21));
    expect(lastSanta(s)).toContain("Тайный Санта в ВИШ");
    // Меню ВИШ бота здесь нет: ни новой клавиатуры, ни «Убрать из меню».
    expect(JSON.stringify(s.calls)).not.toContain("sa:unmenu");
    expect(JSON.stringify(s.calls)).not.toContain('"keyboard"');
    await register(s.santa, 21, "Аня Морозова");
    expect(s.store.player(21)).toMatchObject({ name: "Аня Морозова", done: true, via: "santa" });
    expect(s.repo.getUser(21)).toBeNull();
    // Любой другой текст — главный экран, а не поиск ВИШ бота.
    await s.santa.handleUpdate(text("привет", 21));
    expect(lastSanta(s)).toContain("Ты в игре как");
  });

  it("одна Санта-система: записался в Санта-боте — ВИШ бот видит ту же запись, и наоборот", async () => {
    const s = setup();
    await register(s.santa, 21, "Аня");
    s.repo.touchUser(21, null, "U");
    await s.vish.handleUpdate(text("/santa", 21));
    const shown = s.calls.filter((c) => c.bot === "vish" && c.method === "sendMessage").map((c) => String(c.payload.text));
    expect(shown.some((t) => t.includes("Ты в игре как <b>Аня</b>"))).toBe(true);
  });

  it("жеребьёвка: каждому — через его бота; админ запускает из любого", async () => {
    const s = setup();
    await register(s.santa, 21, "Аня");
    await register(s.santa, 22, "Боря");
    s.repo.touchUser(23, null, "U");
    await register(s.vish, 23, "Вера");
    s.calls.length = 0;
    await s.santa.handleUpdate(press("sa:draw:go", ADMIN));
    for (const id of [21, 22]) {
      expect(sentBy(s, "santa", id).join("\n")).toContain("Твой подопечный:");
      expect(sentBy(s, "vish", id)).toHaveLength(0);
    }
    expect(sentBy(s, "vish", 23).join("\n")).toContain("Твой подопечный:");
    expect(sentBy(s, "santa", 23)).toHaveLength(0);
    // В статистике видно, кто пришёл через Санта-бота.
    await s.vish.handleUpdate(text("/stata_santa", ADMIN));
    const stats = s.calls.filter((c) => c.bot === "vish" && c.method === "sendMessage").pop()!.payload.text as string;
    expect(stats).toContain("Аня</b> · через Санта-бота");
    expect(stats).not.toContain("Вера</b> · через");
  });

  it("свой бот не может написать (заблокировал, не запускал) — пишет другой", async () => {
    const s = setup();
    await register(s.santa, 21, "Аня");
    // Потом заблокировал Санта-бота.
    s.blocked.santa.push(21);
    s.repo.touchUser(22, null, "U");
    await register(s.vish, 22, "Боря");
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    expect(sentBy(s, "vish", 21).join("\n")).toContain("Твой подопечный:");
  });

  it("белый список ВИШ бота: итог тем, кто записался через ВИШ бота, — по одноразовому пропуску, остальное им по-прежнему не уходит", async () => {
    const s = setup();
    // Настоящий шлюз исходящих — снаружи записи вызовов: что он глотает, в calls не попадёт.
    s.vish.api.config.use(whitelistOutbox(s.repo, s.deps.config));
    for (const id of [21, 22, 23]) s.repo.touchUser(id, null, "U");
    await register(s.vish, 21, "Аня");
    await register(s.vish, 22, "Боря");
    await register(s.santa, 23, "Вера");
    s.repo.setMeta("techtime:on", "1");
    s.repo.setMeta("techtime:list", JSON.stringify([22]));
    // Жеребьёвка уже прошла при включённом списке: Аня итога не получила.
    s.store.setRecipients(new Map([[21, 22], [22, 23], [23, 21]]));
    s.calls.length = 0;
    await s.vish.handleUpdate(text("/stata_santa", ADMIN));
    const stats = sentBy(s, "vish", ADMIN).pop()!;
    expect(stats).toContain("Аня</b> · 🔒 итог не дошёл");
    expect(stats).not.toContain("Боря</b> · 🔒");
    expect(stats).not.toContain("Вера</b> · 🔒");
    const kb = JSON.stringify(s.calls.filter((c) => c.bot === "vish" && c.payload.chat_id === ADMIN).pop()!.payload.reply_markup);
    expect(kb).toContain("sa:pass");
    // Подтверждение ничего не шлёт.
    await s.vish.handleUpdate(press("sa:pass", ADMIN));
    expect(sentBy(s, "vish", ADMIN).pop()).toContain("• Аня");
    expect(sentBy(s, "vish", 21)).toHaveLength(0);
    await s.vish.handleUpdate(press("sa:pass:go", ADMIN));
    expect(sentBy(s, "vish", 21)).toHaveLength(1);
    expect(sentBy(s, "vish", 21)[0]).toContain("Твой подопечный: <b>Боря</b>");
    expect(sentBy(s, "vish", ADMIN).pop()).toContain("Итог ушёл 1 из 1");
    // Второй раз — уже нечего: пропуск разовый.
    await s.vish.handleUpdate(press("sa:pass:go", ADMIN));
    expect(sentBy(s, "vish", 21)).toHaveLength(1);
    // Остальное Ане от ВИШ бота по-прежнему не уходит, и на сообщения он ей не отвечает.
    await s.deps.mainApi!.sendMessage(21, "рассылка");
    await s.vish.handleUpdate(text("/santa", 21));
    expect(sentBy(s, "vish", 21)).toHaveLength(1);
  });

  it("белый список ВИШ бота: новая жеребьёвка сама шлёт итог по пропуску тем, кого он режет", async () => {
    const s = setup();
    s.vish.api.config.use(whitelistOutbox(s.repo, s.deps.config));
    for (const id of [21, 22]) s.repo.touchUser(id, null, "U");
    await register(s.vish, 21, "Аня");
    await register(s.vish, 22, "Боря");
    s.repo.setMeta("techtime:on", "1");
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    expect(sentBy(s, "vish", 21).join("\n")).toContain("Твой подопечный: <b>Боря</b>");
    expect(sentBy(s, "vish", 22).join("\n")).toContain("Твой подопечный: <b>Аня</b>");
    expect(sentBy(s, "vish", ADMIN).pop()).toContain("сообщений доставлено 2");
  });

  it("/santa_menu (меню ВИШ бота) в Санта-боте не работает; /money — работает и видна в обоих", async () => {
    const s = setup();
    await s.santa.handleUpdate(text("/santa_menu", ADMIN));
    expect(lastSanta(s)).not.toContain("Добавить");
    await s.santa.handleUpdate(text("/money 700", ADMIN));
    expect(s.store.money()).toBe(700);
    // Не админ — команда не срабатывает.
    await s.santa.handleUpdate(text("/money 1", 21));
    expect(s.store.money()).toBe(700);
  });

  it("команда посреди ввода ФИО — ожидание снимается, текст после неё не становится именем", async () => {
    const s = setup();
    await s.santa.handleUpdate(press("sa:join", 21));
    await s.santa.handleUpdate(text("/start", 21));
    await s.santa.handleUpdate(text("Пукин", 21));
    expect(s.store.player(21)).toBeNull();
  });
});
