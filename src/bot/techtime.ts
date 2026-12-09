import { Composer, InlineKeyboard } from "grammy";
import type { BotContext } from "./context.js";
import type { Repo } from "../db/repo.js";
import { esc } from "../schedule/format.js";
import { isMaxChat } from "../max/store.js";
import { logger } from "../logger.js";

/**
 * Режим техработ (/techtime, решение 173). Пока он включён, в личке бот
 * отвечает только админам и людям из списка техработ — в Telegram и в МАКС
 * (МАКС приходит через тот же мост, см. src/max/bridge.ts). Остальным на
 * любое сообщение, команду (и /start) или кнопку — одна короткая строка о
 * техработах, не чаще раза в TECH_NOTICE_MS: человек видит, что бот жив,
 * а не «молчит», и не получает ответ на каждое нажатие.
 *
 * Группы, каналы-источники новостей, inline и плановые уведомления режим не
 * трогает. /my работает у всех: по нему человек узнаёт id для списка.
 *
 * Хранится в meta (переживает перезапуск): techtime:on = "1", techtime:list —
 * JSON внутренних uid (у людей из МАКС — uid моста).
 */
const ON_KEY = "techtime:on";
const LIST_KEY = "techtime:list";
export const TECH_NOTICE_MS = 10 * 60_000;
export const TECH_TEXT = "🛠 Бот на техработах, скоро вернётся. Попробуй чуть позже.";
/** Команды, которые работают у всех и в техработы. */
const OPEN_COMMANDS = new Set(["/my", "/myid"]);

export function techOn(repo: Repo): boolean {
  return repo.getMeta(ON_KEY) === "1";
}

export function setTechOn(repo: Repo, on: boolean): void {
  repo.setMeta(ON_KEY, on ? "1" : "0");
}

export function techList(repo: Repo): number[] {
  try {
    const v = JSON.parse(repo.getMeta(LIST_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is number => Number.isSafeInteger(x)) : [];
  } catch {
    return [];
  }
}

function saveList(repo: Repo, ids: number[]): void {
  repo.setMeta(LIST_KEY, JSON.stringify([...new Set(ids)]));
}

/** Кому в личке уже сказали про техработы и когда (в памяти: после перезапуска скажем ещё раз). */
const noticed = new Map<number, number>();

/** Пропустить ли этот апдейт при включённых техработах. */
function allowed(ctx: BotContext): boolean {
  if (ctx.isAdmin) return true;
  const from = ctx.from;
  if (!from) return true;
  if (techList(ctx.deps.repo).includes(from.id)) return true;
  const cmd = ctx.msg?.text?.startsWith("/") ? ctx.msg.text.split(/[\s@]/)[0]!.toLowerCase() : null;
  return !!cmd && OPEN_COMMANDS.has(cmd);
}

export const techtimeGate = new Composer<BotContext>();

techtimeGate.use(async (ctx, next) => {
  // Только личка: группы и каналы живут как раньше; inline-запрос чата не имеет.
  const privateChat = ctx.chat?.type === "private";
  if (!privateChat || !(ctx.message || ctx.editedMessage || ctx.callbackQuery) || !techOn(ctx.deps.repo) || allowed(ctx)) return next();
  const uid = ctx.from!.id;
  if (ctx.callbackQuery) {
    // Нажатие кнопки ждёт ответа (иначе крутится), поэтому всплывашка — каждый раз.
    await ctx.answerCallbackQuery({ text: TECH_TEXT, show_alert: true });
    return;
  }
  const now = Date.now();
  if (now - (noticed.get(uid) ?? 0) < TECH_NOTICE_MS) return;
  noticed.set(uid, now);
  await ctx.reply(TECH_TEXT);
});

export const techtimeHandlers = new Composer<BotContext>();
const adminOnly = techtimeHandlers.filter((ctx) => ctx.isAdmin);

const MAX_WORD = /^(?:max|макс)$/i;

/** Кто в списке — для админа: площадка, id там, ник или имя. */
function describe(repo: Repo, uid: number): string {
  const u = repo.getUser(uid);
  const name = u?.username ? `@${esc(u.username)}` : u?.firstName ? esc(u.firstName) : "ещё не писал боту";
  return isMaxChat(uid) ? `МАКС <code>${repo.maxIdOf(uid) ?? "?"}</code> — ${name}` : `Telegram <code>${uid}</code> — ${name}`;
}

function statusText(repo: Repo): string {
  const on = techOn(repo);
  const list = techList(repo);
  return [
    `<b>Техработы: ${on ? "включены 🛠" : "выключены"}</b>`,
    on ? "В личке бот отвечает только админам и людям из списка. Остальным — «бот на техработах» (не чаще раза в 10 минут)." : "Бот отвечает всем как обычно.",
    "",
    list.length ? `<b>Список техработ (${list.length}):</b>\n${list.map((u) => `• ${describe(repo, u)}`).join("\n")}` : "Список техработ пуст: пускаю только админов.",
    "",
    "<code>/techtime add 123456789</code> — добавить по id в Telegram (или <code>@ник</code>)",
    "<code>/techtime add 123456789 макс</code> — по id в МАКС",
    "<code>/techtime del 123456789 [макс]</code> — убрать",
    "Свой id человек узнаёт командой /my (она работает и в техработы).",
  ].join("\n");
}

function statusKeyboard(repo: Repo): InlineKeyboard {
  return techOn(repo) ? new InlineKeyboard().text("✅ Выключить техработы", "tt:off") : new InlineKeyboard().text("🛠 Включить техработы", "tt:on");
}

/** uid по id или @нику; null — такого человека бот не знает (для МАКС — ещё не писал). */
function resolve(repo: Repo, who: string, max: boolean): number | null {
  if (who.startsWith("@")) return max ? null : (repo.userByUsername(who)?.id ?? null);
  const id = Number(who);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return max ? repo.knownMaxUid(id) : id;
}

function toggle(repo: Repo, on: boolean): void {
  setTechOn(repo, on);
  noticed.clear();
  logger.info({ on, list: techList(repo).length }, "техработы");
}

adminOnly.command("techtime", async (ctx) => {
  const repo = ctx.deps.repo;
  const [action = "", who = "", extra = ""] = String(ctx.match ?? "").trim().split(/\s+/);
  const act = action.toLowerCase();
  if (["on", "вкл", "включить"].includes(act) || ["off", "выкл", "выключить"].includes(act)) {
    toggle(repo, ["on", "вкл", "включить"].includes(act));
  } else if (["add", "добавить", "del", "убрать", "удалить"].includes(act)) {
    const max = MAX_WORD.test(extra);
    if (!who || (extra && !max)) return void (await ctx.reply(statusText(repo), { parse_mode: "HTML" }));
    const uid = resolve(repo, who, max);
    if (uid == null)
      return void (await ctx.reply(max ? "Этот человек ещё не писал боту в МАКС. Пусть напишет /my, потом повтори." : who.startsWith("@") ? "Не знаю такого ника: человек ещё не писал боту. Добавь по id из /my." : "Нужен id числом: его показывает /my."));
    const list = techList(repo);
    if (act === "add" || act === "добавить") {
      saveList(repo, [...list, uid]);
      await ctx.reply(`Добавил в список техработ: ${describe(repo, uid)}.`, { parse_mode: "HTML" });
    } else {
      if (!list.includes(uid)) return void (await ctx.reply("Такого в списке техработ нет."));
      saveList(repo, list.filter((x) => x !== uid));
      await ctx.reply(`Убрал из списка техработ: ${describe(repo, uid)}.`, { parse_mode: "HTML" });
    }
    return;
  }
  await ctx.reply(statusText(repo), { parse_mode: "HTML", reply_markup: statusKeyboard(repo) });
});

adminOnly.callbackQuery(/^tt:(on|off)$/, async (ctx) => {
  const repo = ctx.deps.repo;
  toggle(repo, ctx.match[1] === "on");
  await ctx.answerCallbackQuery({ text: techOn(repo) ? "Техработы включены" : "Техработы выключены" });
  try {
    await ctx.editMessageText(statusText(repo), { parse_mode: "HTML", reply_markup: statusKeyboard(repo) });
  } catch {
    // Текст не поменялся (двойное нажатие) — не страшно.
  }
});
