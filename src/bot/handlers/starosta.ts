/**
 * Старосты групп (решение 160). Реестр — таблица starosty в базе на сервере;
 * меняет только админ:
 *   /starosta                                   — список
 *   /starosta 12-24 Иванов Иван Иванович @ivan макс: Иван Иванов — записать
 *   /starosta_del 12-24                         — убрать
 *   /starosta_scope all | own | admin           — кому показывать
 * Видят — по умолчанию все студенты ВИШ, у кого в боте выбрана группа (решение
 * владельца 2026-12-02); админы — всегда. Показ — строкой под вопросом «показать
 * группу или сделать своей» и ответом на «кто староста 12-24» (без ИИ и без
 * лимита). В логах — только ключ группы, без ФИО и ников.
 */
import { Composer } from "grammy";
import type { BotContext } from "../context.js";
import type { Repo, Starosta } from "../../db/repo.js";
import { esc } from "../../schedule/format.js";
import { findGroup, type LogicalGroup } from "../../schedule/groups.js";
import { needGroup } from "../views.js";
import { logger } from "../../logger.js";

export const starostaHandlers = new Composer<BotContext>();

export type StarostaScope = "all" | "own" | "admin";
export const STAROSTA_SCOPE_KEY = "starosta:scope";

export function starostaScope(repo: Repo): StarostaScope {
  const v = repo.getMeta(STAROSTA_SCOPE_KEY);
  return v === "own" || v === "admin" ? v : "all";
}

/** Можно ли этому человеку видеть старосту этой группы. */
export function canSeeStarosta(ctx: BotContext, groupKey: string): boolean {
  if (ctx.isAdmin) return true;
  if (!ctx.user.groupKey) return false;
  const scope = starostaScope(ctx.deps.repo);
  return scope === "all" || (scope === "own" && ctx.user.groupKey === groupKey);
}

/** «@ivan» — ссылкой; имя в МАКС — как есть. */
function tgLink(tg: string): string {
  const nick = tg.replace(/^@/, "");
  return /^[A-Za-z0-9_]{4,32}$/.test(nick) ? `@${nick}` : esc(tg);
}

/**
 * Блок старосты, как на макете:
 *   👤 Староста: <b>Иванов Иван Иванович</b>
 *   Телеграмм: @ivan · МАКС: Иван Иванов
 * withGroup — в ответе на «кто староста»: там группа не названа выше.
 */
export function starostaBlock(s: Starosta, opts: { groupTitle?: string } = {}): string {
  const contacts = [s.tg ? `Телеграмм: ${tgLink(s.tg)}` : "", s.max ? `МАКС: ${esc(s.max)}` : ""].filter(Boolean).join(" · ");
  return `👤 Староста${opts.groupTitle ? ` ${esc(opts.groupTitle)}` : ""}: <b>${esc(s.fio)}</b>${contacts ? `\n${contacts}` : ""}`;
}

/** Строка под вопросом о группе — если староста известен и его можно показать. */
export function starostaLine(ctx: BotContext, group: LogicalGroup): string {
  if (!canSeeStarosta(ctx, group.key)) return "";
  const s = ctx.deps.repo.starosta(group.key);
  return s ? `\n\n${starostaBlock(s)}` : "";
}

/**
 * «кто староста», «староста 12-24», «староста группы 14-24?» — группа из
 * текста, иначе своя. Не про старосту — null.
 */
export function parseStarostaQuery(text: string): { rest: string } | null {
  const t = text.toLowerCase().replace(/ё/g, "е").replace(/[?!.,]+/g, " ").replace(/\s+/g, " ").trim();
  const m = /^(?:(?:а|кто|какой|какая|наш|наша|мой|моя|у нас|кто у нас|подскажи|покажи)\s+){0,3}(?:староста|старосту|старосты|старостой)(?:\s+(?:в|у|для|из)?\s*(?:группы|группе|группа)?\s*(.*))?$/u.exec(t);
  if (!m) return null;
  const rest = (m[1] ?? "").trim();
  if (rest && !/\d/.test(rest)) return null;
  return { rest };
}

/** Ответ на «кто староста …»: true — ответили (дальше не ищем). */
export async function tryStarostaQuery(ctx: BotContext, text: string): Promise<boolean> {
  const q = parseStarostaQuery(text);
  if (!q) return false;
  let group: LogicalGroup | null = null;
  if (q.rest) {
    const found = findGroup(ctx.deps.service.groups(), q.rest);
    if (found.length !== 1) return false;
    group = found[0]!;
  } else group = needGroup(ctx);
  if (!group) {
    await ctx.reply("Чей староста? Напиши с номером группы: <code>кто староста 12-24</code>.", { parse_mode: "HTML" });
    return true;
  }
  if (!canSeeStarosta(ctx, group.key)) {
    await ctx.reply(ctx.user.groupKey ? "Старосту другой группы бот не показывает — спроси у ребят из неё." : "Старост бот показывает студентам ВИШ: сначала выбери свою группу — /group.");
    return true;
  }
  const s = ctx.deps.repo.starosta(group.key);
  await ctx.reply(s ? starostaBlock(s, { groupTitle: group.title }) : `Старосту ${esc(group.title)} бот пока не знает.`, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  return true;
}

/**
 * Разбор «12-24 Иванов Иван Иванович @ivan макс: Иван Иванов»: группа — первое
 * слово (или два: «виш 12-24»), ник Телеграмма — слово с @, МАКС — после «макс:».
 */
export function parseStarostaArgs(args: string): { group: string; fio: string; tg: string | null; max: string | null } | null {
  const m = /^\s*((?:оз)?\s*(?:виш)?[\s-]*\d{1,2}[\s-]+\d{2})\s+(.+)$/iu.exec(args);
  if (!m) return null;
  let rest = m[2]!;
  let max: string | null = null;
  const mx = /(?:^|\s)(?:макс|max)\s*:\s*(.+)$/iu.exec(rest);
  if (mx) {
    max = mx[1]!.trim() || null;
    rest = rest.slice(0, mx.index);
  }
  let tg: string | null = null;
  const t = /(?:^|\s)(@[A-Za-z0-9_]{4,32})(?=\s|$)/.exec(rest);
  if (t) {
    tg = t[1]!;
    rest = (rest.slice(0, t.index) + rest.slice(t.index + t[0].length)).trim();
  }
  const fio = rest.replace(/\s+/g, " ").trim();
  if (!fio) return null;
  return { group: m[1]!, fio, tg, max };
}

const adminOnly = starostaHandlers.filter((ctx) => ctx.isAdmin);

const HELP = [
  "👤 <b>Старосты</b>",
  "<code>/starosta 12-24 Иванов Иван Иванович @ivan макс: Иван Иванов</code> — записать (ник и МАКС — по желанию)",
  "<code>/starosta_del 12-24</code> — убрать",
  "<code>/starosta_scope all</code> — видят все студенты ВИШ; <code>own</code> — только своя группа; <code>admin</code> — только админы",
].join("\n");

adminOnly.command("starosta", async (ctx) => {
  const args = String(ctx.match ?? "").trim();
  if (!args) {
    const list = ctx.deps.repo.starosty();
    const title = (k: string): string => ctx.deps.service.group(k)?.title ?? k;
    const lines = list.map((s) => `• <b>${esc(title(s.groupKey))}</b>: ${esc(s.fio)}${s.tg ? ` · ${tgLink(s.tg)}` : ""}${s.max ? ` · МАКС: ${esc(s.max)}` : ""}`);
    const scope = { all: "все студенты ВИШ", own: "только своя группа", admin: "только админы" }[starostaScope(ctx.deps.repo)];
    await ctx.reply(`${HELP}\n\nВидят: ${scope}.\n\n${lines.length ? lines.join("\n") : "Пока никого."}`, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    return;
  }
  const p = parseStarostaArgs(args);
  if (!p) return void (await ctx.reply(`Не понял. ${HELP}`, { parse_mode: "HTML" }));
  const found = findGroup(ctx.deps.service.groups(), p.group);
  if (found.length !== 1) return void (await ctx.reply(found.length ? `«${esc(p.group)}» — несколько групп, напиши точнее: ${found.map((g) => esc(g.title)).join(", ")}` : `Группу «${esc(p.group)}» не нашёл.`, { parse_mode: "HTML" }));
  const group = found[0]!;
  const s: Starosta = { groupKey: group.key, fio: p.fio, tg: p.tg, max: p.max };
  ctx.deps.repo.setStarosta(s);
  logger.info({ group: group.key }, "староста записан");
  await ctx.reply(`Записал. Так увидят студенты:\n\n${starostaBlock(s, { groupTitle: group.title })}`, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
});

adminOnly.command("starosta_del", async (ctx) => {
  const args = String(ctx.match ?? "").trim();
  const found = args ? findGroup(ctx.deps.service.groups(), args) : [];
  if (found.length !== 1) return void (await ctx.reply("Какую группу? <code>/starosta_del 12-24</code>", { parse_mode: "HTML" }));
  const ok = ctx.deps.repo.deleteStarosta(found[0]!.key);
  if (ok) logger.info({ group: found[0]!.key }, "староста убран");
  await ctx.reply(ok ? `Старосту ${esc(found[0]!.title)} убрал.` : `У ${esc(found[0]!.title)} старосты и не было.`, { parse_mode: "HTML" });
});

adminOnly.command("starosta_scope", async (ctx) => {
  const v = String(ctx.match ?? "").trim().toLowerCase();
  if (v !== "all" && v !== "own" && v !== "admin") return void (await ctx.reply(HELP, { parse_mode: "HTML" }));
  ctx.deps.repo.setMeta(STAROSTA_SCOPE_KEY, v);
  await ctx.reply({ all: "Старост видят все студенты ВИШ.", own: "Старосту видит только его группа (админы — всех).", admin: "Старост видят только админы." }[v]);
});
