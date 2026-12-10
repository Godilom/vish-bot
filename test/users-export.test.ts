/**
 * /users — все, кто писал боту, файлом CSV (решение 182).
 */
import { describe, expect, it } from "vitest";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createBot } from "../src/bot/index.js";
import { MAX_UID_BASE } from "../src/max/store.js";
import { csvCell, mskStamp, USERS_CSV_HEADER } from "../src/bot/handlers/usersExport.js";
import type { Deps, PendingState } from "../src/bot/context.js";

const ME: UserFromGetMe = { id: 1, is_bot: true, first_name: "vish", username: "vish_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false };
const ADMIN = 900;

function setup() {
  const repo = new Repo(openDatabase(":memory:"));
  const deps = {
    repo,
    config: { ADMIN_IDS: [ADMIN], MAX_ADMIN_IDS: [], SUPPORT_CONTACT: "@support", POISK: false, BOT_TOKEN: "123:FAKE-TOKEN-FOR-TESTS-ONLY", NEWS_CHANNEL_IDS: [], MEDIA_CHAT_IDS: [] },
    service: { group: () => null, groups: () => [{ key: "g12-24", title: "12-24" }], materialize: () => [], intakes: () => [], stream: () => [] },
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
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as Record<string, unknown>;
    calls.push({ method, payload: p });
    return { ok: true, result: { message_id: 1, date: 0, chat: { id: p.chat_id, type: "private" } } as never };
  });
  return { repo, bot, calls };
}

let n = 1;
const cmd = (t: string, id: number): Update => ({
  update_id: n,
  message: { message_id: n++, date: 0, chat: { id, type: "private", first_name: "U" }, from: { id, is_bot: false, first_name: "U" }, text: t, entities: [{ type: "bot_command", offset: 0, length: t.split(" ")[0]!.length }] },
});

/** Содержимое InputFile из вызова sendDocument. */
async function fileText(doc: unknown): Promise<{ name: string; text: string }> {
  const f = doc as { filename?: string; toRaw: () => Promise<Uint8Array> };
  return { name: f.filename ?? "", text: Buffer.from(await f.toRaw()).toString("utf8") };
}

describe("/users", () => {
  it("ячейки CSV: кавычки, разделитель, защита от формул", () => {
    expect(csvCell("Иван")).toBe("Иван");
    expect(csvCell('a;b')).toBe('"a;b"');
    expect(csvCell('Он "Ваня"')).toBe('"Он ""Ваня"""');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-1")).toBe("'-1");
    expect(mskStamp("2026-12-10T09:40:41.000Z")).toBe("10.12.2026 12:40");
  });

  it("админ получает CSV со всеми: Telegram и МАКС, белый список, блок", async () => {
    const { repo, bot, calls } = setup();
    repo.touchUser(ADMIN, "boss", "Админ");
    repo.touchUser(111, "ivan", "Иван");
    repo.updateUser(111, { groupKey: "g12-24" });
    repo.touchUser(222, null, "=Петя; \"П\"");
    repo.updateUser(222, { blocked: true });
    const maxUid = repo.maxUid(555777, MAX_UID_BASE);
    repo.touchUser(maxUid, null, "Мария");
    repo.setMeta("techtime:list", JSON.stringify([111]));

    await bot.handleUpdate(cmd("/users", ADMIN));
    const sent = calls.find((c) => c.method === "sendDocument");
    expect(sent?.payload.chat_id).toBe(ADMIN);
    const { name, text } = await fileText(sent!.payload.document);
    expect(name).toMatch(/^users-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(text.startsWith("﻿")).toBe(true);
    const lines = text.slice(1).trimEnd().split("\r\n");
    expect(lines[0]).toBe(USERS_CSV_HEADER.join(";"));
    expect(lines).toHaveLength(5);
    const row = (id: string) => lines.find((l) => l.split(";")[1] === id)!.split(";");
    expect(row("111")).toEqual(expect.arrayContaining(["Telegram", "ivan", "Иван", "12-24", "да", "нет"]));
    expect(row(String(ADMIN))[5]).toBe("админ");
    expect(row("555777").slice(0, 4)).toEqual(["МАКС", "555777", "", "Мария"]);
    // Имя с «;» и кавычками — одной ячейкой, «=» обезврежен; блок отмечен.
    expect(lines.find((l) => l.includes(";222;"))).toContain(`"'=Петя; ""П"""`);
    expect(lines.find((l) => l.includes(";222;"))).toMatch(/;нет;да;/);
    expect(String(sent!.payload.caption)).toContain("Все, кто писал боту: 4");
    expect(String(sent!.payload.caption)).toContain("Telegram 3 · МАКС 1");
  });

  it("не админу команда ничего не выдаёт", async () => {
    const { repo, bot, calls } = setup();
    repo.touchUser(111, "ivan", "Иван");
    await bot.handleUpdate(cmd("/users", 111));
    expect(calls.some((c) => c.method === "sendDocument")).toBe(false);
  });
});
