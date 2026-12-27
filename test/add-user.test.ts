/**
 * /add_user @ник (решение 196): человек из белого списка просит добавить
 * другого, решает админ кнопкой, просивший и добавленный о решении не узнают.
 */
import { describe, expect, it } from "vitest";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createBot, registerCommands } from "../src/bot/index.js";
import { MAX_UID_BASE } from "../src/max/store.js";
import { setWlOn, wlList, wlNicks } from "../src/bot/whitelist.js";
import type { Deps, PendingState } from "../src/bot/context.js";

const ME: UserFromGetMe = { id: 1, is_bot: true, first_name: "vish", username: "vish_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false };
const ADMIN = 900;
const MEMBER = 7;
type Call = { method: string; payload: Record<string, unknown> };

function setup(on = true, admins = [ADMIN]) {
  const repo = new Repo(openDatabase(":memory:"));
  repo.setMeta("techtime:list", JSON.stringify([MEMBER]));
  setWlOn(repo, on);
  const deps = {
    repo,
    config: { ADMIN_IDS: admins, SUPPORT_CONTACT: "@support", POISK: false, BOT_TOKEN: "123:FAKE-TOKEN-FOR-TESTS-ONLY", NEWS_CHANNEL_IDS: [], MEDIA_CHAT_IDS: [] },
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
  return { repo, bot, calls, deps };
}

let n = 100;
const from = (id: number, username?: string) => ({ id, is_bot: false, first_name: "U", ...(username ? { username } : {}) });
const chat = (id: number) => ({ id, type: "private" as const, first_name: "U" });
const text = (t: string, id: number, username?: string): Update => ({ update_id: n, message: { message_id: n++, date: 0, chat: chat(id), from: from(id, username), text: t, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(" ")[0]!.length }] } : {}) } });
const press = (data: string, id = ADMIN): Update => ({ update_id: n++, callback_query: { id: "cb", from: from(id), chat_instance: "1", data, message: { message_id: 3, date: 0, chat: chat(id), text: "x" } as never } });
const to = (calls: Call[], id: number) => calls.filter((c) => c.payload.chat_id === id);
const buttons = (c: Call) => (c.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard.flat();

describe("/add_user", () => {
  it("просьба → «Да»: незнакомый ник ждёт, при первом сообщении человек пущен по id", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(text("/add_user @New_Guy", MEMBER, "member"));
    expect(to(calls, MEMBER).map((c) => c.payload.text)).toEqual(["@New_Guy добавлен! Через 5 минут он сможет пользоваться ботом."]);
    const ask = to(calls, ADMIN);
    expect(ask).toHaveLength(1);
    expect(ask[0]!.payload.text).toContain("@member");
    expect(ask[0]!.payload.text).toContain("@New_Guy");
    expect(buttons(ask[0]!).map((b) => b.text)).toEqual(["✅ Да", "❌ Нет"]);
    // До решения — тишина.
    calls.length = 0;
    await bot.handleUpdate(text("/help", 50, "someone"));
    expect(calls).toEqual([]);

    await bot.handleUpdate(press(buttons(ask[0]!)[0]!.callback_data));
    expect(wlNicks(repo)).toEqual(["new_guy"]);
    expect(to(calls, MEMBER)).toEqual([]);
    await bot.handleUpdate(text("/help", 51, "New_guy"));
    expect(to(calls, 51).length).toBeGreaterThan(0);
    expect(wlList(repo)).toEqual([MEMBER, 51]);
    expect(wlNicks(repo)).toEqual([]);
    // Ник больше ничего не открывает.
    calls.length = 0;
    await bot.handleUpdate(text("/help", 52, "new_guy"));
    expect(calls).toEqual([]);
  });

  it("«Да» для того, кто писал боту раньше: сразу по id, ему и просившему ничего не приходит", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(text("/start", 60, "old_guy"));
    await bot.handleUpdate(text("/add_user (@old_guy)", MEMBER));
    const [yes] = buttons(to(calls, ADMIN)[0]!);
    calls.length = 0;
    await bot.handleUpdate(press(yes!.callback_data));
    expect(wlList(repo)).toEqual([MEMBER, 60]);
    expect(to(calls, MEMBER)).toEqual([]);
    expect(to(calls, 60)).toEqual([]);
    expect(String(calls.find((c) => c.method === "editMessageText")?.payload.text)).toContain("✅ Добавлен");
  });

  it("«Нет»: не добавлен, повторное нажатие «Да» уже ничего не меняет", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(text("/add_user @new_guy", MEMBER));
    const [yes, no] = buttons(to(calls, ADMIN)[0]!);
    calls.length = 0;
    await bot.handleUpdate(press(no!.callback_data));
    await bot.handleUpdate(press(yes!.callback_data));
    expect(wlList(repo)).toEqual([MEMBER]);
    expect(wlNicks(repo)).toEqual([]);
    expect(to(calls, MEMBER)).toEqual([]);
    await bot.handleUpdate(text("/help", 51, "new_guy"));
    expect(to(calls, 51)).toEqual([]);
  });

  it("чужой: при включённом списке тишина, при выключенном — как незнакомая команда; решать не может", async () => {
    const closed = setup();
    await closed.bot.handleUpdate(text("/add_user @new_guy", 8));
    expect(closed.calls).toEqual([]);
    await closed.bot.handleUpdate(text("/add_user @new_guy", MEMBER));
    await closed.bot.handleUpdate(press("wa:y:1", MEMBER));
    expect(wlNicks(closed.repo)).toEqual([]);

    const opened = setup(false);
    await opened.bot.handleUpdate(text("/add_user @new_guy", 8));
    expect(to(opened.calls, ADMIN)).toEqual([]);
    expect(to(opened.calls, 8)[0]!.payload.text).toContain("Не знаю такой команды");
  });

  it("повтор и уже добавленный админа не беспокоят, ответ просившему тот же", async () => {
    const { bot, calls } = setup();
    await bot.handleUpdate(text("/add_user @new_guy", MEMBER));
    await bot.handleUpdate(text("/add_user @New_Guy", MEMBER));
    await bot.handleUpdate(text(`/add_user ${MEMBER}`, MEMBER));
    expect(to(calls, ADMIN)).toHaveLength(1);
    expect(to(calls, MEMBER)).toHaveLength(3);
    expect(to(calls, MEMBER).every((c) => String(c.payload.text).includes("добавлен! Через 5 минут"))).toBe(true);
  });

  it("два админа: решение одного окончательное", async () => {
    const { repo, bot, calls } = setup(true, [ADMIN, 901]);
    await bot.handleUpdate(text("/add_user @new_guy", MEMBER));
    expect(to(calls, 901)).toHaveLength(1);
    await bot.handleUpdate(press("wa:n:1", 901));
    await bot.handleUpdate(press("wa:y:1", ADMIN));
    expect(wlNicks(repo)).toEqual([]);
    expect(calls.some((c) => c.method === "answerCallbackQuery" && c.payload.text === "По этой заявке уже решили")).toBe(true);
  });

  it("без ника и с мусором — подсказка, админу ничего", async () => {
    const { bot, calls } = setup();
    for (const t of ["/add_user", "/add_user Вася", "/add_user @one_guy @two_guy"]) await bot.handleUpdate(text(t, MEMBER));
    expect(to(calls, ADMIN)).toEqual([]);
    expect(to(calls, MEMBER).every((c) => String(c.payload.text).startsWith("Напиши так"))).toBe(true);
  });

  it("тот же ник в МАКС — другой человек", async () => {
    const { repo, bot } = setup();
    const max = MAX_UID_BASE + 5;
    repo.touchUser(max, "new_guy", "M");
    await bot.handleUpdate(text("/add_user @new_guy", MEMBER));
    await bot.handleUpdate(press("wa:y:1"));
    await bot.handleUpdate(text("/help", max, "new_guy"));
    expect(wlList(repo)).toEqual([MEMBER]);
    expect(wlNicks(repo)).toEqual(["new_guy"]);
  });

  it("админ добавляет сразу; ждущий ник виден в /whitelist и убирается", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(text("/add_user @new_guy", ADMIN));
    expect(wlNicks(repo)).toEqual(["new_guy"]);
    await bot.handleUpdate(text("/whitelist", ADMIN));
    expect(String(to(calls, ADMIN).at(-1)!.payload.text)).toContain("@new_guy");
    await bot.handleUpdate(text("/whitelist del @new_guy", ADMIN));
    expect(wlNicks(repo)).toEqual([]);
    expect(String(to(calls, ADMIN).at(-1)!.payload.text)).not.toContain("не узнал");
  });

  it("команды нет ни в меню команд, ни в /help", async () => {
    const { bot, calls, deps } = setup();
    await registerCommands(bot, deps);
    await bot.handleUpdate(text("/help", MEMBER));
    await bot.handleUpdate(text("/features", MEMBER));
    expect(JSON.stringify(calls)).not.toContain("add_user");
  });
});
