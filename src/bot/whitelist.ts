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
 * Остальным бот не отвечает ничем и выглядит выключенным (решение 190): ни на
 * сообщение, ни на команду (и /start, и /my), ни на inline-запрос, ни на
 * нажатие кнопки — у человека всё крутится и гаснет само, как у бота, который
 * не работает. Пустой ответ на inline или кнопку приходит мгновенно и выдаёт,
 * что бот жив, поэтому не отвечаем совсем. И сам ничего не присылает:
 * рассылки, изменения и напоминания к ним не уходят (whitelistOutbox).
 * Добавить человека админ может по @нику или по id из /users: бот запоминает
 * каждого, кто ему написал, даже если не ответил.
 *
 * Группы и каналы-источники новостей список не трогает. Мини-приложение
 * ВИШБанка открывается всем (решение 197), но сообщения о нём в личку чужим
 * по-прежнему не уходят: они видны в самом ВИШБанке, в уведомлениях.
 *
 * Хранится в meta (переживает перезапуск). Ключи остались от техработ, чтобы
 * включённый режим и собранный список перешли как есть, без миграции:
 * techtime:on = "1", techtime:list — JSON внутренних uid (у людей из МАКС — uid моста).
 *
 * Люди из списка могут попросить добавить ещё кого-то: скрытая /add_user @ник
 * (решение 196). Решает админ кнопкой. Кого бот ещё не видел, того по @нику
 * найти нельзя (Bot API не отдаёт id человека), поэтому одобренный ник ждёт в
 * whitelist:nicks и меняется на id, когда этот человек напишет. Заявки без
 * решения — whitelist:requests.
 */
const ON_KEY = "techtime:on";
const LIST_KEY = "techtime:list";
const NICKS_KEY = "whitelist:nicks";
const REQUESTS_KEY = "whitelist:requests";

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

/** Одобренные ники (без @, в нижнем регистре), чьих id бот ещё не знает. */
export function wlNicks(repo: Repo): string[] {
  try {
    const v = JSON.parse(repo.getMeta(NICKS_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveNicks(repo: Repo, nicks: string[]): void {
  repo.setMeta(NICKS_KEY, JSON.stringify([...new Set(nicks)]));
}

/** Одобренный по нику человек написал: дальше он в списке по id, ник больше ничего не открывает. */
function claimNick(repo: Repo, uid: number, username: string | undefined): void {
  // В МАКС ники свои: тот же ник там — другой человек.
  if (!username || isMaxChat(uid)) return;
  const nick = username.toLowerCase();
  const nicks = wlNicks(repo);
  if (!nicks.includes(nick)) return;
  saveList(repo, [...wlList(repo), uid]);
  saveNicks(repo, nicks.filter((n) => n !== nick));
  logger.info({ uid }, "белый список: одобренный по нику написал боту");
}

/** Админ ли этот uid (у людей из МАКС — по id в МАКС, MAX_ADMIN_IDS). */
export function adminUid(repo: Repo, config: Pick<Config, "ADMIN_IDS" | "MAX_ADMIN_IDS">, uid: number): boolean {
  return isMaxChat(uid) ? (config.MAX_ADMIN_IDS?.includes(repo.maxIdOf(uid) ?? -1) ?? false) : config.ADMIN_IDS.includes(uid);
}

/**
 * Пускать ли этого человека (uid; у людей из МАКС — uid моста) хоть куда-то:
 * список выключен, он админ или в списке. Этим же проверяют входы мимо
 * Telegram — форму записи, ленту календаря, запись в Google/Яндекс. ВИШБанк
 * открыт всем, его здесь не проверяют (решение 197).
 */
export function wlAllows(repo: Repo, config: Pick<Config, "ADMIN_IDS" | "MAX_ADMIN_IDS">, uid: number): boolean {
  return !wlOn(repo) || adminUid(repo, config, uid) || wlList(repo).includes(uid);
}

/** Пропустить ли этот апдейт при включённом списке. */
function allowed(ctx: BotContext): boolean {
  if (ctx.isAdmin) return true;
  const from = ctx.from;
  if (!from) return true;
  return wlList(ctx.deps.repo).includes(from.id);
}

export const whitelistGate = new Composer<BotContext>();

whitelistGate.use(async (ctx, next) => {
  // Личка, inline-запросы и кнопки под inline-сообщениями (у них нет чата);
  // группы живут по своим правилам (groupChat.ts: в выключенном чате бот молчит).
  const privateChat = ctx.chat?.type === "private";
  const personal = (privateChat && !!(ctx.message || ctx.editedMessage || ctx.callbackQuery)) || !!ctx.inlineQuery || (!!ctx.callbackQuery && !ctx.chat);
  if (personal && ctx.from) claimNick(ctx.deps.repo, ctx.from.id, ctx.from.username);
  if (!personal || !wlOn(ctx.deps.repo) || allowed(ctx)) return next();
  // Тишина, как у выключенного бота: ни ответа на кнопку, ни пустого списка на inline.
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
    if (typeof chatId !== "number" || chatId <= 0 || !DELIVERY.test(method) || !wlOn(repo)) return prev(method, payload, signal);
    if (wlAllows(repo, config, chatId)) return prev(method, payload, signal);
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
  const nicks = wlNicks(repo);
  return [
    `<b>Белый список: ${on ? "включён 🔒" : "выключен"}</b>`,
    on ? "Бот работает только для админов и людей из списка. Остальным он не отвечает и ничего не присылает. ВИШБанк открывается у всех." : "Бот работает для всех как обычно.",
    "",
    list.length ? `<b>В списке (${list.length}):</b>\n${list.map((u) => `• ${describe(repo, u)}`).join("\n")}` : "Список пуст: пускаю только админов.",
    ...(nicks.length ? [`<b>Одобрены, ещё не писали боту (${nicks.length}):</b> ${nicks.map((n) => `@${esc(n)}`).join(", ")}`] : []),
    "",
    "<code>/whitelist add 123456789</code> — добавить по id в Telegram (или <code>@ник</code>), можно несколько через пробел",
    "<code>/whitelist add 123456789 макс</code> — по id в МАКС",
    "<code>/whitelist del 123456789 [макс]</code> — убрать",
    "Чужим бот не отвечает ничем, даже на /my. id того, кто уже писал боту, — в /users.",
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
    if (DEL_WORDS.includes(act) && !max) {
      // Одобренный ник без id тоже можно убрать.
      const named = new Set(whos.filter((w) => w.startsWith("@")).map((w) => w.slice(1).toLowerCase()));
      const waiting = wlNicks(repo);
      const dropped = waiting.filter((n) => named.has(n));
      if (dropped.length) {
        saveNicks(repo, waiting.filter((n) => !named.has(n)));
        lines.push(`Убрал из белого списка: ${dropped.map((n) => `@${esc(n)}`).join(", ")}`);
        for (const n of dropped) {
          const at = missing.findIndex((m) => m.toLowerCase() === `@${n}`);
          if (at >= 0) missing.splice(at, 1);
        }
      }
    }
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
      const why = max ? "ещё не писали боту в МАКС: пусть напишут боту что угодно, потом повтори (id в МАКС — в /users)" : "не узнал: нужен id числом (у тех, кто писал боту, он есть в /users) или @ник того, кто уже писал боту";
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

/** Кого просят добавить: id, если бот его знает, иначе ник (без @, в нижнем регистре). */
type Target = { uid: number } | { nick: string };
interface AddRequest {
  id: number;
  /** Кто попросил (uid). */
  by: number;
  /** Как назвал: «@ник» или id. */
  label: string;
  target: Target;
  /** Когда спросили админа (мс). */
  at: number;
}

/** Повторную просьбу о том же человеке админу не шлём раньше, чем через сутки. */
const REASK_MS = 24 * 3600_000;

function requests(repo: Repo): AddRequest[] {
  try {
    const v = JSON.parse(repo.getMeta(REQUESTS_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as AddRequest[]) : [];
  } catch {
    return [];
  }
}

function saveRequests(repo: Repo, list: AddRequest[]): void {
  repo.setMeta(REQUESTS_KEY, JSON.stringify(list));
}

/** «@ник», «ник», «(@ник)», ссылка t.me/ник или id; null — не разобрать. */
function parseTarget(repo: Repo, raw: string): { label: string; target: Target } | null {
  const who = raw.replace(/^\(|\)$/g, "").replace(/^(?:https?:\/\/)?t\.me\//i, "").replace(/^@/, "");
  if (/^\d+$/.test(who)) {
    const uid = Number(who);
    return Number.isSafeInteger(uid) && uid > 0 && !isMaxChat(uid) ? { label: who, target: { uid } } : null;
  }
  if (!/^[a-z]\w{3,31}$/i.test(who)) return null;
  const known = repo.telegramUserByUsername(who);
  return { label: `@${who}`, target: known ? { uid: known.id } : { nick: who.toLowerCase() } };
}

/** Нашёлся ли человек с тех пор, как его назвали по нику. */
function settle(repo: Repo, target: Target): Target {
  if ("uid" in target) return target;
  const known = repo.telegramUserByUsername(target.nick);
  return known ? { uid: known.id } : target;
}

function sameTarget(a: Target, b: Target): boolean {
  return "uid" in a ? "uid" in b && a.uid === b.uid : "nick" in b && a.nick === b.nick;
}

function addTarget(repo: Repo, target: Target): void {
  if ("uid" in target) saveList(repo, [...wlList(repo), target.uid]);
  else saveNicks(repo, [...wlNicks(repo), target.nick]);
}

function describeTarget(repo: Repo, label: string, target: Target): string {
  return "uid" in target ? describe(repo, target.uid) : `${esc(label)} (ещё не писал боту)`;
}

function requestText(repo: Repo, r: AddRequest): string {
  return `<b>Просят добавить в белый список</b>\n\nКто просит: ${describe(repo, r.by)}\nКого: ${describeTarget(repo, r.label, r.target)}`;
}

/** Спросить админов; false — ни до одного не дошло. */
async function askAdmins(ctx: BotContext, r: AddRequest): Promise<boolean> {
  const { repo, config } = ctx.deps;
  const reply_markup = new InlineKeyboard().text("✅ Да", `wa:y:${r.id}`).text("❌ Нет", `wa:n:${r.id}`);
  let sent = false;
  for (const adminId of config.ADMIN_IDS) {
    try {
      await ctx.api.sendMessage(adminId, requestText(repo, r), { parse_mode: "HTML", reply_markup });
      sent = true;
    } catch (err) {
      logger.warn({ err: String(err), adminId }, "белый список: заявка не дошла до админа");
    }
  }
  return sent;
}

// Скрытая команда: ни в меню команд, ни в /help её нет. Не из списка (когда
// список выключен и бот открыт всем) — как любая незнакомая команда.
whitelistHandlers.command("add_user", async (ctx, next) => {
  const repo = ctx.deps.repo;
  if (!ctx.isAdmin && !wlList(repo).includes(ctx.from!.id)) return next();
  const args = String(ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
  const parsed = args.length === 1 ? parseTarget(repo, args[0]!) : null;
  if (!parsed) return void (await ctx.reply("Напиши так: <code>/add_user @ник</code>, по одному человеку за раз.", { parse_mode: "HTML" }));
  const { label, target } = parsed;
  if (ctx.isAdmin) {
    addTarget(repo, target);
    saveRequests(repo, requests(repo).filter((r) => !sameTarget(settle(repo, r.target), target)));
    return void (await ctx.reply(`${esc(label)} добавлен в белый список, пользоваться можно сразу.`));
  }
  // Просившему ответ всегда один: решение админа он не узнаёт (так решил владелец).
  const already = "uid" in target ? isListed(ctx, target.uid) : wlNicks(repo).includes(target.nick);
  if (!already) {
    const open = requests(repo);
    const now = Date.now();
    const same = open.find((r) => sameTarget(settle(repo, r.target), target));
    if (!same || now - same.at >= REASK_MS) {
      const id = same?.id ?? Number(repo.getMeta(`${REQUESTS_KEY}:last`) ?? "0") + 1;
      const request: AddRequest = { id, by: ctx.from!.id, label, target, at: now };
      // Сначала записать, потом спросить: иначе быстрое «Да» не найдёт заявку.
      repo.setMeta(`${REQUESTS_KEY}:last`, String(Math.max(id, Number(repo.getMeta(`${REQUESTS_KEY}:last`) ?? "0"))));
      saveRequests(repo, [...open.filter((r) => r.id !== id), request]);
      logger.info({ request: id, by: request.by }, "белый список: просят добавить");
      if (!(await askAdmins(ctx, request))) {
        saveRequests(repo, requests(repo).filter((r) => r.id !== id));
        return void (await ctx.reply("Не получилось, попробуй ещё раз чуть позже."));
      }
    }
  }
  await ctx.reply(`${label} добавлен! Через 5 минут он сможет пользоваться ботом.`);
});

/** Уже пущен: админ или в списке (включён ли сам список — неважно). */
function isListed(ctx: BotContext, uid: number): boolean {
  return adminUid(ctx.deps.repo, ctx.deps.config, uid) || wlList(ctx.deps.repo).includes(uid);
}

adminOnly.callbackQuery(/^wa:([yn]):(\d+)$/, async (ctx) => {
  const repo = ctx.deps.repo;
  const yes = ctx.match[1] === "y";
  const open = requests(repo);
  const request = open.find((r) => r.id === Number(ctx.match[2]));
  if (!request) {
    await ctx.answerCallbackQuery({ text: "По этой заявке уже решили" });
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    return;
  }
  request.target = settle(repo, request.target);
  if (yes) addTarget(repo, request.target);
  saveRequests(repo, open.filter((r) => r !== request));
  logger.info({ request: request.id, yes }, "белый список: заявка решена");
  await ctx.answerCallbackQuery({ text: yes ? "Добавлен" : "Не добавлен" });
  const verdict = yes ? `✅ Добавлен. Убрать: <code>/whitelist del ${"uid" in request.target ? request.target.uid : `@${request.target.nick}`}</code>` : "❌ Не добавлен";
  await ctx.editMessageText(`${requestText(repo, request)}\n\n${verdict}`, { parse_mode: "HTML" }).catch(() => undefined);
});
