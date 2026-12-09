/**
 * /sent — кому бот сам что-то прислал за день (решение 181): журнал отправок,
 * границы московских суток, отчёт по группам и чатам, рассылка пишет в журнал.
 */
import { describe, expect, it, vi } from "vitest";
import { Api, Composer, Context } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { adminHandlers } from "../src/bot/handlers/admin.js";
import { mskDayRange, parseSentDay, sentReportLines } from "../src/bot/handlers/sentReport.js";
import type { BotContext, Deps, PendingState } from "../src/bot/context.js";
import type { LocalDate } from "../src/time.js";
import { setWlOn } from "../src/bot/whitelist.js";

const ME: UserFromGetMe = { id: 1, is_bot: true, first_name: "vish", username: "vish_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false };
const ADMIN = 900;
type Call = { method: string; payload: Record<string, unknown> };
const D = (s: string) => s as LocalDate;

function makeDeps(): Deps {
  const repo = new Repo(openDatabase(":memory:"));
  repo.touchUser(ADMIN, "admin_u", "Админ");
  repo.touchUser(11, "ivan", "Иван");
  repo.updateUser(11, { groupKey: "g1" });
  repo.touchUser(12, null, "Анна");
  repo.updateUser(12, { groupKey: "g1" });
  repo.touchUser(13, "petr", "Пётр");
  return {
    repo,
    config: { ADMIN_IDS: [ADMIN] },
    service: { groups: () => [{ key: "g1", title: "ВИШ-11-23 (ЭиЭА)" }] },
    pending: new Map<number, PendingState>(),
  } as unknown as Deps;
}

let uid = 1;
const command = (text: string): Update => ({
  update_id: uid++,
  message: { message_id: uid, date: 0, chat: { id: ADMIN, type: "private", first_name: "A" }, from: { id: ADMIN, is_bot: false, first_name: "A" }, text, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] },
});
const press = (data: string): Update => ({
  update_id: uid++,
  callback_query: { id: "1", from: { id: ADMIN, is_bot: false, first_name: "A" }, chat_instance: "1", data, message: { message_id: 3, date: 0, chat: { id: ADMIN, type: "private", first_name: "A" }, text: "x" } as never },
});

async function run(deps: Deps, update: Update, fail: Set<number> = new Set()): Promise<Call[]> {
  const calls: Call[] = [];
  const api = new Api("123:FAKE");
  api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    const chat = (payload as { chat_id?: number }).chat_id;
    if (chat !== undefined && fail.has(chat)) return { ok: false, error_code: 400, description: "Bad Request: chat not found" } as never;
    return { ok: true, result: { message_id: 600, date: 0, chat: { id: ADMIN, type: "private" } } as never };
  });
  const ctx = new Context(update, api, ME) as BotContext;
  ctx.deps = deps;
  ctx.user = deps.repo.getUser(ADMIN)!;
  ctx.isAdmin = true;
  const all = new Composer<BotContext>();
  all.use(adminHandlers);
  await all.middleware()(ctx, async () => undefined);
  return calls;
}

describe("/sent: день и границы", () => {
  it("понимает пусто, «вчера», 08.12 и ISO-дату", () => {
    const today = D("2026-12-10");
    expect(parseSentDay("", today)).toBe("2026-12-10");
    expect(parseSentDay("вчера", today)).toBe("2026-12-09");
    expect(parseSentDay("08.12", today)).toBe("2026-12-08");
    expect(parseSentDay("2026-12-01", today)).toBe("2026-12-01");
    expect(parseSentDay("ерунда", today)).toBeNull();
  });

  it("сутки по Москве: с 21:00 UTC предыдущего дня", () => {
    expect(mskDayRange(D("2026-12-09"))).toEqual({ from: "2026-12-08T21:00:00.000Z", to: "2026-12-09T21:00:00.000Z" });
  });
});

describe("/sent: отчёт", () => {
  it("группирует людей по группам, чаты отдельно, считает недошедшие", () => {
    const rows = [
      { id: 11, kind: "remind-first", ok: 2, failed: 0, username: "ivan", firstName: "Иван", groupKey: "g1", chatTitle: null },
      { id: 11, kind: "changes", ok: 1, failed: 0, username: "ivan", firstName: "Иван", groupKey: "g1", chatTitle: null },
      { id: 12, kind: "news", ok: 0, failed: 1, username: null, firstName: "Анна", groupKey: "g1", chatTitle: null },
      { id: 13, kind: "broadcast", ok: 1, failed: 0, username: "petr", firstName: "Пётр", groupKey: null, chatTitle: null },
      { id: -100500, kind: "slides-chat", ok: 1, failed: 0, username: null, firstName: null, groupKey: null, chatTitle: "Чат 11-23" },
    ];
    const text = sentReportLines(rows, D("2026-12-09"), () => "ВИШ-11-23 (ЭиЭА)", D("2026-12-09")).join("\n");
    expect(text).toContain("Получили 3 чел. и 1 чат · сообщений 5 · не дошло 1");
    expect(text).toContain("• Иван @ivan — первая пара ×2, изменения");
    expect(text).toContain("• Анна <code>12</code> ⚠️ не дошло 1");
    expect(text).toContain("<b>Групповые чаты</b>\n• Чат 11-23 <code>-100500</code> — слайды в чат");
    // Без группы — в конце.
    expect(text.indexOf("ВИШ-11-23")).toBeLessThan(text.indexOf("Без группы"));
  });

  it("пустой день и день старше срока хранения — разные ответы", () => {
    expect(sentReportLines([], D("2026-12-09"), String, D("2026-12-09"))[0]).toContain("никому ничего сам не присылал");
    expect(sentReportLines([], D("2026-10-01"), String, D("2026-12-09"))[0]).toContain("журнала уже нет");
  });

  it("sentLog берёт только записи своего промежутка", () => {
    const repo = new Repo(openDatabase(":memory:"));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-08T20:59:59.000Z"));
      repo.logNotification(11, "changes", true);
      vi.setSystemTime(new Date("2026-12-08T21:00:00.000Z"));
      repo.logNotification(11, "changes", true);
      repo.logNotification(11, "changes", false, "x");
      vi.setSystemTime(new Date("2026-12-09T21:00:00.000Z"));
      repo.logNotification(11, "changes", true);
    } finally {
      vi.useRealTimers();
    }
    const { from, to } = mskDayRange(D("2026-12-09"));
    expect(repo.sentLog(from, to).map((r) => [r.id, r.kind, r.ok, r.failed])).toEqual([[11, "changes", 1, 1]]);
  });
});

describe("/sent: команда и журнал рассылки", () => {
  it("рассылка пишет каждого получателя в журнал, /sent это показывает", async () => {
    const deps = makeDeps();
    deps.pending.set(ADMIN, { kind: "broadcast-confirm", chatId: ADMIN, messageId: 5, target: "all", text: "Пары завтра дистанционно", expiresAt: Date.now() + 60_000 });
    await run(deps, press("bc:go:5"), new Set([13]));
    const log = deps.repo.sentLog("2000-01-01", "9999-01-01");
    expect(log.filter((r) => r.kind === "broadcast").map((r) => [r.id, r.ok, r.failed])).toEqual([
      [11, 1, 0],
      [12, 1, 0],
      [13, 0, 1],
      [ADMIN, 1, 0],
    ].sort((a, b) => a[0]! - b[0]!));

    const calls = await run(deps, command("/sent"));
    const text = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text)).join("\n");
    expect(text).toContain("📬 Уведомления за");
    expect(text).toContain("<b>ВИШ-11-23 (ЭиЭА)</b> · 2 чел.");
    expect(text).toContain("• Пётр @petr ⚠️ не дошло 1");
  });

  it("при включённом белом списке отчёт предупреждает, что заглушенное записано как отправленное", async () => {
    const deps = makeDeps();
    deps.repo.logNotification(11, "changes", true);
    const plain = (await run(deps, command("/sent"))).map((c) => String(c.payload.text)).join("\n");
    expect(plain).not.toContain("белый список");
    setWlOn(deps.repo, true);
    const text = (await run(deps, command("/sent"))).map((c) => String(c.payload.text)).join("\n");
    expect(text).toContain("Сейчас включён белый список");
  });

  it("непонятный день — подсказка", async () => {
    const calls = await run(makeDeps(), command("/sent абв"));
    expect(String(calls.find((c) => c.method === "sendMessage")?.payload.text)).toContain("/sent вчера");
  });
});
