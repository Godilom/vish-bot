/**
 * Экран «📝 Экзамены и зачёты»: что сдавать впереди одним списком, по датам,
 * со счётчиком «через N дн.». Три вида — всё вместе (сессия), только экзамены,
 * только зачёты; переключаются кнопками под списком, а текстом — словами
 * «экзамены», «зачёты», «сессия». Источник — то же расписание, что у дня и
 * недели (страницы сессии и семестра с портала), так что ничего нового бот
 * не забирает. Консультация перед экзаменом едет строкой под ним.
 */
import { InlineKeyboard } from "grammy";
import { esc, plural, teacherLabel, type TeacherView } from "../schedule/format.js";
import { occTypeLabel, type Occurrence } from "../schedule/model.js";
import { sessionCategory, type SessionCategory, type SessionEntry, type SessionKind, type SessionTab } from "../schedule/session.js";
import { diffDays, fmtDDMM, fmtHHMM, weekdayShort, type LocalDate } from "../time.js";

export { isConsultType, isCourseType, isCreditType, isExamType, SESSION_HORIZON_DAYS, SESSION_TABS, sessionCategory, sessionEntries, type SessionEntry, type SessionKind, type SessionTab } from "../schedule/session.js";

export const SESSION_TITLES: Record<SessionKind, string> = { all: "Экзамены и зачёты", exam: "Экзамены", credit: "Зачёты", course: "Курсовые", consult: "Консультации", graded: "Экзамены и зачёты" };

/** Значок строки по виду: экзамен — красный, зачёт — зелёный, курсовая — фиолетовый, консультация — 💬. */
export const SESSION_ICONS: Record<SessionCategory, string> = { exam: "🔴", credit: "🟢", course: "🟣", consult: "💬" };

const COUNT_WORDS: Record<SessionCategory, [string, string, string]> = {
  exam: ["экзамен", "экзамена", "экзаменов"],
  credit: ["зачёт", "зачёта", "зачётов"],
  course: ["курсовая", "курсовые", "курсовых"],
  consult: ["консультация", "консультации", "консультаций"],
};
const EMPTY_WORDS: Record<SessionKind, string> = { all: "экзаменов, зачётов и консультаций", graded: "экзаменов и зачётов", exam: "экзаменов", credit: "зачётов", course: "курсовых", consult: "консультаций" };

/** «сегодня», «завтра», «через 5 дн.». */
export function countdown(date: LocalDate, today: LocalDate): string {
  const n = diffDays(date, today);
  if (n <= 0) return "сегодня";
  if (n === 1) return "завтра";
  if (n === 2) return "послезавтра";
  return `через ${n} ${plural(n, "день", "дня", "дней")}`;
}

function time(o: Pick<Occurrence, "start" | "end">): string {
  return o.start != null ? `${fmtHHMM(o.start)}${o.end != null ? `–${fmtHHMM(o.end)}` : ""}` : "";
}

function place(o: Pick<Occurrence, "isDistance" | "room">): string {
  return o.isDistance ? "дистанционно" : o.room ? `ауд. ${esc(o.room)}` : "";
}

/** «2 экзамена, 3 зачёта и 1 курсовая». */
export function sessionSummary(entries: SessionEntry[]): string {
  const parts: string[] = [];
  for (const c of ["exam", "credit", "course", "consult"] as const) {
    const n = entries.filter((e) => sessionCategory(e.item.type) === c).length;
    if (n) parts.push(`${n} ${plural(n, ...COUNT_WORDS[c])}`);
  }
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} и ${parts.at(-1)}` : (parts[0] ?? "");
}

export interface SessionTextOpts {
  /** Чьё расписание: «ВИШ-12-24» или ФИО преподавателя. */
  owner: string;
  kind: SessionKind;
  today: LocalDate;
  teacherView?: TeacherView;
  /** У преподавателя вместо фамилии — группы. */
  showGroups?: boolean;
  /** Почему пусто, если пусто: «портал ещё не выложил сессию» и т. п. */
  emptyNote?: string;
}

/**
 * Текст списка. Дата — заголовком строки (с «через N дней»), ниже — что, во
 * сколько, где и кто; консультация — строкой под экзаменом.
 */
export function sessionText(entries: SessionEntry[], opts: SessionTextOpts): string {
  const head = `📝 <b>${SESSION_TITLES[opts.kind]} · ${esc(opts.owner)}</b>`;
  if (!entries.length) {
    return `${head}\n\nВпереди ${EMPTY_WORDS[opts.kind]} нет.${opts.emptyNote ? ` ${opts.emptyNote}` : ""}`;
  }
  const first = entries[0]!.item.date;
  const last = entries.at(-1)!.item.date;
  const lines = [head, `${sessionSummary(entries)}, ${first === last ? fmtDDMM(first) : `с ${fmtDDMM(first)} по ${fmtDDMM(last)}`}.`];
  for (const { item: o, consult } of entries) {
    const who = opts.showGroups ? (o.groups?.length ? esc(o.groups.join(", ")) : "") : teacherLabel(o.teacher, opts.teacherView);
    const meta = [time(o), place(o), o.subgroup ? `${o.subgroup} подгр.` : "", who].filter(Boolean).join(" · ");
    lines.push("");
    lines.push(`${SESSION_ICONS[sessionCategory(o.type) ?? "credit"]} <b>${weekdayShort(o.date)} ${fmtDDMM(o.date)}</b> · ${countdown(o.date, opts.today)}`);
    lines.push(`<b>${esc(o.subject)}</b> — ${occTypeLabel(o)}`);
    if (meta) lines.push(meta);
    if (consult) lines.push(`💬 консультация: ${weekdayShort(consult.date)} ${fmtDDMM(consult.date)}${consult.start != null ? ` ${fmtHHMM(consult.start)}` : ""}${place(consult) ? `, ${place(consult)}` : ""}`);
  }
  return lines.join("\n");
}

/**
 * Под списком: переключатель видов (текущий — с точками), «📆 В календарь» и
 * «🖼 Картинкой». У чужой группы ключ едет в кнопке: иначе переключатель
 * показал бы свою.
 */
export function sessionKeyboard(kind: SessionTab, opts: { image?: boolean; calendar?: boolean; groupKey?: string } = {}): InlineKeyboard {
  const tail = opts.groupKey ? `:${opts.groupKey}` : "";
  const tab = (k: SessionTab, label: string): string => (k === kind ? `• ${label} •` : label);
  // Пять вкладок в один ряд на телефоне не помещаются: 3 + 2.
  const kb = new InlineKeyboard()
    .text(tab("all", "Всё"), `ses:all${tail}`)
    .text(tab("exam", "Экзамены"), `ses:exam${tail}`)
    .text(tab("credit", "Зачёты"), `ses:credit${tail}`)
    .row()
    .text(tab("course", "Курсовые"), `ses:course${tail}`)
    .text(tab("consult", "Консультации"), `ses:consult${tail}`);
  if (opts.calendar || opts.image) kb.row();
  if (opts.calendar) kb.text("📆 В календарь", `ses:ics:${kind}${tail}`);
  if (opts.image) kb.text("🖼 Картинкой", `ses:img:${kind}${tail}`);
  return kb;
}

/**
 * Текст — про сессию: «экзамены», «экзамен», «зачёты», «зачет», «сессия»,
 * в том числе «мои экзамены», «когда экзамены?», «расписание сессии»,
 * «экзамены 12-24». Возвращает вид и хвост (номер группы, если есть).
 * Предметы с этими словами не перехватываем: «зачёт по физре» — поиск.
 */
export function parseSessionQuery(text: string): { kind: SessionTab; rest: string } | null {
  const t = text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[?!.,]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const m = /^(?:(?:мои|мое|моя|наши|наша|когда|где|список|расписание|покажи|все)\s+){0,2}(экзамены и зачеты|зачеты и экзамены|экзамены|экзамен|экзаменов|экзамена|экзы|экз|зачеты|зачет|зачетов|зачета|сессия|сессии|сессию|курсовые работы|курсовые|курсовая|курсовых|курсачи|курсач|консультации|консультация|консультаций|консы)(?:\s+(.*))?$/u.exec(t);
  if (!m) return null;
  const word = m[1]!;
  const rest = (m[2] ?? "").replace(/^(у|для|группы|группа)\s+/u, "").trim();
  // Хвост — только номер группы: «экзамен по матану» — это поиск предмета.
  if (rest && !/^[а-яa-z]{0,6}-?\s?\d{1,2}[-\s]?\d{0,2}(\s*\(.*\))?$/u.test(rest)) return null;
  const kind: SessionTab = word.includes(" и ") || word.startsWith("сесси") ? "all" : word.startsWith("экз") ? "exam" : word.startsWith("курс") ? "course" : word.startsWith("конс") ? "consult" : "credit";
  return { kind, rest };
}
