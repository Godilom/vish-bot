/**
 * Отдельный бот «Тайный Санта» (решение 157): вторая точка входа в ту же
 * Санта-систему. Одна база, один id человека в обоих ботах; писать — через
 * бота, через которого человек записался. Итог жеребьёвки — только через
 * Санта-бота (решение 185).
 */
import { describe, expect, it } from "vitest";
import type { Bot } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createBot } from "../src/bot/index.js";
import { createSantaBot } from "../src/bot/santaBot.js";
import { SantaStore } from "../src/santa/store.js";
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
  deps.santaBotUsername = "santa_bot";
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

  it("жеребьёвка: итог всем — только через Санта-бота, даже записавшимся в ВИШ боте; админ запускает из любого", async () => {
    const s = setup();
    await register(s.santa, 21, "Аня");
    await register(s.santa, 22, "Боря");
    s.repo.touchUser(23, null, "U");
    await register(s.vish, 23, "Вера");
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    for (const id of [21, 22, 23]) {
      expect(sentBy(s, "santa", id).join("\n")).toContain("Твой подопечный:");
      expect(sentBy(s, "vish", id)).toHaveLength(0);
    }
    expect(s.store.pendingResults()).toHaveLength(0);
    // В статистике видно, кто пришёл через какого бота, и что итог дошёл до всех.
    await s.vish.handleUpdate(text("/stata_santa", ADMIN));
    const stats = s.calls.filter((c) => c.bot === "vish" && c.method === "sendMessage").pop()!.payload.text as string;
    expect(stats).toContain("Аня</b> · через Санта-бота");
    expect(stats).not.toContain("Вера</b> · через");
    expect(stats).toContain("Через ВИШ бота 1, через Санта-бота 2.");
    expect(stats).toContain("Итог в Санта-боте получили все 3.");
  });

  it("Санта-бота не запускал — ВИШ бот итог не дублирует; итог приходит ответом на /start в Санта-боте", async () => {
    const s = setup();
    await register(s.santa, 21, "Аня");
    s.repo.touchUser(22, null, "U");
    await register(s.vish, 22, "Боря");
    // Боря Санта-бота не запускал: Telegram не даёт боту написать первым.
    s.blocked.santa.push(22);
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    expect(sentBy(s, "vish", 22)).toHaveLength(0);
    expect(sentBy(s, "santa", 21).join("\n")).toContain("Твой подопечный: <b>Боря</b>");
    const report = sentBy(s, "vish", ADMIN).pop()!;
    expect(report).toContain("итог через Санта-бота доставлен 1");
    expect(report).toContain("Не дошёл 1");
    // В статистике — кто ждёт итога.
    await s.vish.handleUpdate(text("/stata_santa", ADMIN));
    const stats = s.calls.filter((c) => c.bot === "vish" && c.method === "sendMessage").pop()!;
    expect(String(stats.payload.text)).toMatch(/Боря<\/b>.*⏳ итог не дошёл/);
    expect(String(stats.payload.text)).toContain("не дошёл 1");
    expect(JSON.stringify(stats.payload.reply_markup)).toContain("sa:resend");
    // Боря открыл Санта-бота: итог — первым ответом, без главного экрана.
    s.blocked.santa.length = 0;
    s.calls.length = 0;
    await s.santa.handleUpdate(text("/start", 22));
    const got = sentBy(s, "santa", 22);
    expect(got).toHaveLength(1);
    expect(got[0]).toContain("Жеребьёвка Тайного Санты прошла!");
    expect(got[0]).toContain("Твой подопечный: <b>Аня</b>");
    expect(s.store.pendingResults()).toHaveLength(0);
    // Второй /start — уже обычный главный экран, итог не повторяется.
    await s.santa.handleUpdate(text("/start", 22));
    expect(lastSanta(s)).toContain("Ты в игре как");
    expect(sentBy(s, "santa", 22).filter((t) => t.includes("Жеребьёвка Тайного Санты прошла!"))).toHaveLength(1);
  });

  it("заблокировал Санта-бота — итог через ВИШ бота не уходит", async () => {
    const s = setup();
    await register(s.santa, 21, "Аня");
    s.blocked.santa.push(21);
    s.repo.touchUser(22, null, "U");
    await register(s.vish, 22, "Боря");
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    expect(sentBy(s, "vish", 21)).toHaveLength(0);
    expect(s.store.pendingResults().map((p) => p.userId)).toEqual([21]);
  });

  it("жеребьёвка прошла раньше через ВИШ бота — «📨 Дослать итог» шлёт его через Санта-бота по подтверждению", async () => {
    const s = setup();
    s.repo.touchUser(21, null, "U");
    s.repo.touchUser(22, null, "U");
    s.repo.touchUser(23, null, "U");
    await register(s.vish, 21, "Аня");
    await register(s.vish, 22, "Боря");
    await register(s.vish, 23, "Вера");
    // Пары, разосланные до решения 185: в Санта-боте итога ещё никто не видел.
    s.store.setRecipients(new Map([[21, 22], [22, 23], [23, 21]]));
    s.blocked.santa.push(23);
    expect(s.store.pendingResults()).toHaveLength(3);
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:resend", ADMIN));
    expect(sentBy(s, "santa", 21)).toHaveLength(0);
    expect(sentBy(s, "vish", ADMIN).pop()).toContain("Дослать итог жеребьёвки через Санта-бота 3 чел.?");
    await s.vish.handleUpdate(press("sa:resend:go", ADMIN));
    expect(sentBy(s, "santa", 21).join("\n")).toContain("Твой подопечный: <b>Боря</b>");
    expect(sentBy(s, "santa", 22).join("\n")).toContain("Твой подопечный: <b>Вера</b>");
    expect(sentBy(s, "vish", 21)).toHaveLength(0);
    expect(sentBy(s, "vish", ADMIN).pop()).toContain("Дослал через Санта-бота: 2 из 3");
    expect(s.store.pendingResults().map((p) => p.userId)).toEqual([23]);
  });

  it("«📣 Напомнить про /start» — только по кнопке админа, через ВИШ бота и без имени подопечного", async () => {
    const s = setup();
    s.repo.touchUser(21, null, "U");
    s.repo.touchUser(22, null, "U");
    await register(s.vish, 21, "Аня");
    await register(s.vish, 22, "Боря");
    s.blocked.santa.push(22);
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    // Сама жеребьёвка напоминаний не шлёт.
    expect(sentBy(s, "vish", 22)).toHaveLength(0);
    await s.vish.handleUpdate(press("sa:nudge", ADMIN));
    expect(sentBy(s, "vish", 22)).toHaveLength(0);
    await s.santa.handleUpdate(press("sa:nudge:go", ADMIN));
    const nudge = sentBy(s, "vish", 22);
    expect(nudge).toHaveLength(1);
    expect(nudge[0]).toContain("@santa_bot");
    expect(nudge[0]).not.toContain("Аня");
    // Ане итог уже пришёл в Санта-боте: ей не напоминаем.
    expect(sentBy(s, "vish", 21)).toHaveLength(0);
  });

  it("белый список ВИШ бота включён: итог через Санта-бота и на /start проходит; напоминание через ВИШ бота — только тем, кто в списке", async () => {
    const s = setup();
    for (const id of [21, 22, 23]) s.repo.touchUser(id, null, "U");
    await register(s.vish, 21, "Аня");
    await register(s.vish, 22, "Боря");
    await register(s.vish, 23, "Вера");
    s.repo.setMeta("techtime:on", "1");
    s.repo.setMeta("techtime:list", JSON.stringify([23]));
    s.blocked.santa.push(22, 23);
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    // Ани нет в списке, а итог через Санта-бота ей всё равно пришёл.
    expect(sentBy(s, "santa", 21).join("\n")).toContain("Твой подопечный:");
    await s.vish.handleUpdate(press("sa:nudge", ADMIN));
    expect(sentBy(s, "vish", ADMIN).pop()).toContain("Написать через ВИШ бота 1 чел.");
    await s.vish.handleUpdate(press("sa:nudge:go", ADMIN));
    expect(sentBy(s, "vish", 23)).toHaveLength(1);
    expect(sentBy(s, "vish", 22)).toHaveLength(0);
    expect(sentBy(s, "vish", ADMIN).pop()).toContain("Ещё 1 чел. нет в белом списке");
    // Боря открыл Санта-бота: белый список ВИШ бота этому не мешает.
    s.blocked.santa.length = 0;
    await s.santa.handleUpdate(text("/start", 22));
    expect(sentBy(s, "santa", 22).join("\n")).toContain("Твой подопечный:");
  });

  it("новый подопечный после итога — итог снова «не дошёл», приходит с пометкой «новый подопечный»; человеку из МАКС пишет ВИШ бот", async () => {
    const s = setup();
    await register(s.santa, 21, "Аня");
    await register(s.santa, 22, "Боря");
    await s.vish.handleUpdate(press("sa:draw:go", ADMIN));
    expect(s.store.pendingResults()).toHaveLength(0);
    // Человек из МАКС: uid моста, Санта-бот в Telegram ему не напишет.
    const maxUid = 2 ** 52 + 7;
    s.store.setName(maxUid, "Гоша", "vish");
    s.store.setWishes(maxUid, "чай", "vish");
    s.store.finish(maxUid);
    s.store.setRecipients(new Map([[21, maxUid], [maxUid, 22]]));
    expect(s.store.pendingResults().map((p) => p.userId).sort()).toEqual([21, maxUid].sort());
    s.calls.length = 0;
    await s.vish.handleUpdate(press("sa:resend:go", ADMIN));
    expect(sentBy(s, "santa", 21).join("\n")).toContain("у тебя новый подопечный");
    expect(sentBy(s, "vish", maxUid).join("\n")).toContain("Твой подопечный: <b>Боря</b>");
    expect(sentBy(s, "santa", maxUid)).toHaveLength(0);
    expect(s.store.pendingResults()).toHaveLength(0);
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
