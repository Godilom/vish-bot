/**
 * Тишина в выключенных чатах и для чужих (решение 190): посторонний не должен
 * понять, что бот жив. В группе, где болталка выключена, бот не отвечает ни на
 * упоминание, ни на ответ на его сообщение, ни на команду, ни на кнопку —
 * кроме своих админов. При белом списке чужому не отвечает и /my, в том числе
 * в боте Санты.
 */
import { describe, expect, it } from "vitest";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createBot } from "../src/bot/index.js";
import { createSantaBot } from "../src/bot/santaBot.js";
import type { Deps, PendingState } from "../src/bot/context.js";

const ADMIN = 900;
const GROUP = -100500;
const NEWS = -100777;
const config = { ADMIN_IDS: [ADMIN], MAX_ADMIN_IDS: [], SUPPORT_CONTACT: "@support", POISK: false, BOT_TOKEN: "123456:SILENT_TEST_TOKEN_abcdef", NEWS_CHANNEL_IDS: [NEWS], MEDIA_CHAT_IDS: [], CHAT_GROUP_IDS: [] };
const me = (id: number, username: string): UserFromGetMe => ({ id, is_bot: true, first_name: username, username, can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false });

function setup() {
  const repo = new Repo(openDatabase(":memory:"));
  const deps = {
    repo,
    config,
    service: { group: () => null, groups: () => [], materialize: () => [], intakes: () => [], stream: () => [] },
    renderer: null,
    ask: null,
    chat: null,
    teachers: null,
    students: null,
    known: null,
    http: null,
    inline: true,
    botUsername: "vish_bot",
    pending: new Map<number, PendingState>(),
    startedAt: new Date(),
  } as unknown as Deps;
  const bot = createBot(deps);
  bot.botInfo = me(1, "vish_bot");
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: GROUP, type: "supergroup" } } as never };
  });
  return { repo, deps, bot, calls };
}

let uid = 100;
const from = (id: number) => ({ id, is_bot: false, first_name: "U" });
const group = (id = GROUP) => ({ id, type: "supergroup" as const, title: "ВИШ-12-23" });
const groupCmd = (t: string, user = 7, chat = GROUP): Update => ({
  update_id: uid,
  message: { message_id: uid++, date: 0, chat: group(chat), from: from(user), text: t, entities: [{ type: "bot_command", offset: 0, length: t.split(/\s/)[0]!.length }] },
});
const groupPress = (data: string, user = 7): Update => ({
  update_id: uid++,
  callback_query: { id: "cb", from: from(user), chat_instance: "1", data, message: { message_id: 3, date: 0, chat: group(), from: { id: 1, is_bot: true, first_name: "vish" }, text: "x" } as never },
});

describe("выключенный чат: полная тишина", () => {
  it("команда боту в выключенном чате — без ответа; во включённом — подсказка как раньше", async () => {
    const { repo, bot, calls } = setup();
    await bot.handleUpdate(groupCmd("/today@vish_bot"));
    expect(calls).toEqual([]);
    repo.upsertChatGroup(GROUP, { title: "ВИШ-12-23", enabled: true });
    await bot.handleUpdate(groupCmd("/today@vish_bot"));
    expect(calls.map((c) => c.method)).toEqual(["sendMessage"]);
    expect(String(calls[0]!.payload.text)).toContain("Я работаю в личных сообщениях");
  });

  it("админ бота и в выключенном чате получает подсказку", async () => {
    const { bot, calls } = setup();
    await bot.handleUpdate(groupCmd("/today@vish_bot", ADMIN));
    expect(calls.map((c) => c.method)).toEqual(["sendMessage"]);
  });

  it("кнопка под старым сообщением бота в выключенном чате — даже без ответа на нажатие", async () => {
    const { bot, calls } = setup();
    await bot.handleUpdate(groupPress("css:abcdef12:0"));
    await bot.handleUpdate(groupPress("d:2026-10-21"));
    expect(calls).toEqual([]);
  });
});

describe("белый список: /my больше не открыт", () => {
  it("бот Санты чужому на /my не показывает ничего", async () => {
    const { deps } = setup();
    deps.repo.setMeta("techtime:on", "1");
    deps.repo.setMeta("techtime:list", "[]");
    const santa = createSantaBot(deps, "456:FAKE-SANTA-TOKEN-FOR-TESTS");
    santa.botInfo = me(2, "santa_bot");
    const calls: string[] = [];
    santa.api.config.use(async (_prev, method) => {
      calls.push(method);
      return { ok: true, result: { message_id: 1, date: 0, chat: { id: 7, type: "private" } } as never };
    });
    await santa.handleUpdate({ update_id: uid, message: { message_id: uid++, date: 0, chat: { id: 7, type: "private", first_name: "U" }, from: from(7), text: "/my", entities: [{ type: "bot_command", offset: 0, length: 3 }] } });
    expect(calls).toEqual([]);
  });
});
