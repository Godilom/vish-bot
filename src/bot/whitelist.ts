import { Composer, InlineKeyboard, type Transformer } from "grammy";
import type { BotContext } from "./context.js";
import type { Repo } from "../db/repo.js";
import type { Config } from "../config.js";
import { esc } from "../schedule/format.js";
import { isMaxChat } from "../max/store.js";
import { logger } from "../logger.js";

/**
 * Белый список (/whitelist, решение 180; вырос из техработ /techtime, решение 173).
 * Пока он включён, бот работает только для админов и людей из списка — в
 * Telegram и в МАКС (МАКС приходит через тот же мост, см. src/max/bridge.ts).
 * Люди из списка — обычные пользователи, прав админа список не даёт.
 *
 * Остальным бот не отвечает ничем: ни на сообщение, ни на команду (и /start),
 * ни на inline-запрос (пустой ответ), ни на накопленное за время простоя.
 * Нажатие кнопки гасим пустым ответом, без всплывашки, — иначе у человека
 * крутится кнопка. И сам ничего не присылает: рассылки, изменения и
 * напоминания к ним не уходят (whitelistOutbox). /my работает у всех: по нему
 * человек узнаёт id для списка.
 *
 * Группы и каналы-источники новостей список не трогает.
 *
 * Хранится в meta (переживает перезапуск). Ключи остались от техработ, чтобы
 * включённый режим и собранный список перешли как есть, без миграции:
 * techtime:on = "1", techtime:list — JSON внутренних uid (у людей из МАКС — uid моста).
 */
const ON_KEY = "techtime:on";
const LIST_KEY = "techtime:list";
/** Команды, которые работают у всех и при включённом списке. */
const OPEN_COMMANDS = new Set(["/my", "/myid"]);

export function wlOn(repo: Repo): boolean {
  return repo.getMeta(ON_KEY) === "1";
}

export function setWlOn(repo: Repo, on: boolean): void {
  repo.setMeta(ON_KEY, on ? "1" : "0");
}

export function wlList(repo: Repo): number[] {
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

/** Админ ли этот uid (у людей из МАКС — по id в МАКС, MAX_ADMIN_IDS). */
export function adminUid(repo: Repo, config: Pick<Config, "ADMIN_IDS" | "MAX_ADMIN_IDS">, uid: number): boolean {
  return isMaxChat(uid) ? (config.MAX_ADMIN_IDS?.includes(repo.maxIdOf(uid) ?? -1) ?? false) : config.ADMIN_IDS.includes(uid);
}

/**
 * Чатам, которым сейчас отвечаем на /my, хотя их нет в списке: ответ должен
 * пройти мимо whitelistOutbox. Живёт ровно на время обработки апдейта.
 */
const answering = new Map<number, number>();

/**
 * Одноразовый пропуск (решение 186): ровно одно sendMessage этому чату мимо
 * списка, пока выполняется send. Первое же такое сообщение пропуск съедает;
 * всё остальное человеку по-прежнему не уходит. Нужен Тайному Санте: итог
 * жеребьёвки тем, кто записался через ВИШ бота и не в списке.
 */
const oneShot = new Set<number>();

export async function sendPastWhitelist<T>(chatId: number, send: () => Promise<T>): Promise<T> {
  oneShot.add(chatId);
  try {
    return await send();
  } finally {
    oneShot.delete(chatId);
  }
}

/** Пропустить ли этот апдейт при включённом списке. */
function allowed(ctx: BotContext): "yes" | "open" | "no" {
  if (ctx.isAdmin) return "yes";
  const from = ctx.from;
  if (!from) return "yes";
  if (wlList(ctx.deps.repo).includes(from.id)) return "yes";
  const cmd = ctx.msg?.text?.startsWith("/") ? ctx.msg.text.split(/[\s@]/)[0]!.toLowerCase() : null;
  return cmd && OPEN_COMMANDS.has(cmd) ? "open" : "no";
}

export const whitelistGate = new Composer<BotContext>();

whitelistGate.use(async (ctx, next) => {
  // Личка и inline-запросы; группы и каналы живут как раньше.
  const privateChat = ctx.chat?.type === "private";
  const personal = (privateChat && !!(ctx.message || ctx.editedMessage || ctx.callbackQuery)) || !!ctx.inlineQuery;
  if (!personal || !wlOn(ctx.deps.repo)) return next();
  const verdict = allowed(ctx);
  if (verdict === "yes") return next();
  if (verdict === "open") {
    const chatId = ctx.chat!.id;
    answering.set(chatId, (answering.get(chatId) ?? 0) + 1);
    try {
      return await next();
    } finally {
      const n = (answering.get(chatId) ?? 1) - 1;
      if (n > 0) answering.set(chatId, n);
      else answering.delete(chatId);
    }
  }
  // Тишина. На кнопку — пустой ответ (без текста), чтобы она не крутилась; старое нажатие Telegram не примет — не страшно.
  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => undefined);
  // На inline — пустой список, иначе у человека висит «загрузка».
  if (ctx.inlineQuery) await ctx.answerInlineQuery([], { cache_time: 0, is_personal: true }).catch(() => undefined);
});

/** Вызовы API, которые что-то показывают человеку в его чате. */
const DELIVERY = /^(?:send|copy|forward|edit|pin)/;
/** Эти методы возвращают массив, остальные отправки — сообщение. */
const ARRAY_RESULT = new Set(["sendMediaGroup", "copyMessages", "forwardMessages"]);

/**
 * Исходящие при включённом списке: в личку тем, кого нет в списке, ничего не
 * уходит (рассылки, изменения, напоминания, ВИШБанк). Ставить последним, то
 * есть снаружи всех: МАКС-мост внутри, поэтому uid людей из МАКС видны здесь
 * так же, как в списке. Ошибку не бросаем — иначе рассылка сочтёт человека
 * заблокировавшим бота и отпишет его; отвечаем «отправлено», ничего не отправив.
 */
export function whitelistOutbox(repo: Repo, config: Pick<Config, "ADMIN_IDS" | "MAX_ADMIN_IDS">): Transformer {
  return async (prev, method, payload, signal) => {
    const chatId = (payload as { chat_id?: unknown } | undefined)?.chat_id;
    if (typeof chatId !== "number" || chatId <= 0 || !DELIVERY.test(method) || answering.has(chatId) || !wlOn(repo)) return prev(method, payload, signal);
    if (adminUid(repo, config, chatId) || wlList(repo).includes(chatId)) return prev(method, payload, signal);
    if (method === "sendMessage" && oneShot.delete(chatId)) return prev(method, payload, signal);
    logger.debug({ method }, "белый список: не отправлено");
    const result = ARRAY_RESULT.has(method) ? [] : method.startsWith("send") || method === "forwardMessage" ? { message_id: 0, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: "private" } } : method === "copyMessage" ? { message_id: 0 } : true;
    return { ok: true, result } as never;
  };
}

export const whitelistHandlers = new Composer<BotContext>();
const adminOnly = whitelistHandlers.filter((ctx) => ctx.isAdmin);

const MAX_WORD = /^(?:max|макс)$/i;

/** Кто в списке — для админа: площадка, id там, ник или имя. */
function describe(repo: Repo, uid: number): string {
  const u = repo.getUser(uid);
  const name = u?.username ? `@${esc(u.username)}` : u?.firstName ? esc(u.firstName) : "ещё не писал боту";
  return isMaxChat(uid) ? `МАКС <code>${repo.maxIdOf(uid) ?? "?"}</code> — ${name}` : `Telegram <code>${uid}</code> — ${name}`;
}

function statusText(repo: Repo): string {
  const on = wlOn(repo);
  const list = wlList(repo);
  return [
    `<b>Белый список: ${on ? "включён 🔒" : "выключен"}</b>`,
    on ? "Бот работает только для админов и людей из списка. Остальным он не отвечает и ничего не присылает." : "Бот работает для всех как обычно.",
    "",
    list.length ? `<b>В списке (${list.length}):</b>\n${list.map((u) => `• ${describe(repo, u)}`).join("\n")}` : "Список пуст: пускаю только админов.",
    "",
    "<code>/whitelist add 123456789</code> — добавить по id в Telegram (или <code>@ник</code>), можно несколько через пробел",
    "<code>/whitelist add 123456789 макс</code> — по id в МАКС",
    "<code>/whitelist del 123456789 [макс]</code> — убрать",
    "Свой id человек узнаёт командой /my (она работает у всех).",
  ].join("\n");
}

function statusKeyboard(repo: Repo): InlineKeyboard {
  return wlOn(repo) ? new InlineKeyboard().text("🔓 Выключить: пускать всех", "wl:off") : new InlineKeyboard().text("🔒 Включить белый список", "wl:on");
}

/** uid по id или @нику; null — такого человека бот не знает (для МАКС — ещё не писал). */
function resolve(repo: Repo, who: string, max: boolean): number | null {
  if (who.startsWith("@")) return max ? null : (repo.userByUsername(who)?.id ?? null);
  const id = Number(who);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return max ? repo.knownMaxUid(id) : id;
}

function toggle(repo: Repo, on: boolean): void {
  setWlOn(repo, on);
  logger.info({ on, list: wlList(repo).length }, "белый список");
}

const ON_WORDS = ["on", "вкл", "включить"];
const OFF_WORDS = ["off", "выкл", "выключить"];
const ADD_WORDS = ["add", "добавить"];
const DEL_WORDS = ["del", "убрать", "удалить"];

// /techtime — прежнее имя команды, оставлено, чтобы не переучиваться.
adminOnly.command(["whitelist", "techtime"], async (ctx) => {
  const repo = ctx.deps.repo;
  const [action = "", ...rest] = String(ctx.match ?? "").trim().split(/\s+/);
  const act = action.toLowerCase();
  if (ON_WORDS.includes(act) || OFF_WORDS.includes(act)) {
    toggle(repo, ON_WORDS.includes(act));
  } else if (ADD_WORDS.includes(act) || DEL_WORDS.includes(act)) {
    const max = rest.length > 1 && MAX_WORD.test(rest.at(-1)!);
    const whos = (max ? rest.slice(0, -1) : rest).filter(Boolean);
    if (!whos.length || whos.some((w) => MAX_WORD.test(w))) return void (await ctx.reply(statusText(repo), { parse_mode: "HTML" }));
    const found: number[] = [];
    const missing: string[] = [];
    for (const who of whos) {
      const uid = resolve(repo, who, max);
      if (uid == null) missing.push(who);
      else found.push(uid);
    }
    const list = wlList(repo);
    const lines: string[] = [];
    if (ADD_WORDS.includes(act)) {
      if (found.length) {
        saveList(repo, [...list, ...found]);
        lines.push(`Добавил в белый список:\n${found.map((u) => `• ${describe(repo, u)}`).join("\n")}`);
      }
    } else {
      const gone = found.filter((u) => list.includes(u));
      if (gone.length) {
        saveList(repo, list.filter((x) => !gone.includes(x)));
        lines.push(`Убрал из белого списка:\n${gone.map((u) => `• ${describe(repo, u)}`).join("\n")}`);
      }
      if (gone.length < found.length) lines.push("Кого-то из названных в списке и не было.");
    }
    if (missing.length) {
      const why = max ? "ещё не писали боту в МАКС: пусть напишут /my, потом повтори" : "не узнал: нужен id числом из /my или @ник того, кто уже писал боту";
      lines.push(`${missing.map((m) => esc(m)).join(", ")} — ${why}.`);
    }
    return void (await ctx.reply(lines.join("\n\n"), { parse_mode: "HTML" }));
  }
  await ctx.reply(statusText(repo), { parse_mode: "HTML", reply_markup: statusKeyboard(repo) });
});

// tt: — кнопки под старыми сообщениями /techtime.
adminOnly.callbackQuery(/^(?:wl|tt):(on|off)$/, async (ctx) => {
  const repo = ctx.deps.repo;
  toggle(repo, ctx.match[1] === "on");
  await ctx.answerCallbackQuery({ text: wlOn(repo) ? "Белый список включён" : "Белый список выключен: бот для всех" });
  try {
    await ctx.editMessageText(statusText(repo), { parse_mode: "HTML", reply_markup: statusKeyboard(repo) });
  } catch {
    // Текст не поменялся (двойное нажатие) — не страшно.
  }
});
