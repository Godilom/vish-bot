/**
 * Экзамены и зачёты впереди (решение 159): что считать сдачей и как собрать
 * список. Чистые функции без бота — ими пользуются и экран, и ИИ (get_exams).
 */
import { filterSubgroup } from "./format.js";
import type { Occurrence } from "./model.js";
import { subjectKey } from "./subjects.js";
import { addDays, type LocalDate } from "../time.js";

/**
 * Вкладки списка: всё, экзамены, зачёты, курсовые, консультации. «graded» —
 * не вкладка: всё, что сдают (без консультаций), — для напоминаний, вести о
 * сессии и ИИ.
 */
export type SessionKind = "all" | "exam" | "credit" | "course" | "consult" | "graded";
export const SESSION_TABS = ["all", "exam", "credit", "course", "consult"] as const;
export type SessionTab = (typeof SESSION_TABS)[number];

/** Сколько дней вперёд смотреть: зимняя сессия идёт до конца января, летняя — до середины июля. */
export const SESSION_HORIZON_DAYS = 75;

const normType = (t: string): string => t.replace(/\.$/, "").toLowerCase();
const EXAM_TYPES = new Set(["экз"]);
/** Зачёт и зачёт с оценкой. */
const CREDIT_TYPES = new Set(["зач", "зачо"]);
/** Курсовой проект и курсовая работа — отдельной вкладкой (решение 161). */
const COURSE_TYPES = new Set(["кп", "кр", "крп"]);

export function isExamType(type: string): boolean {
  return EXAM_TYPES.has(normType(type));
}

export function isCreditType(type: string): boolean {
  return CREDIT_TYPES.has(normType(type));
}

export function isCourseType(type: string): boolean {
  return COURSE_TYPES.has(normType(type));
}

export function isConsultType(type: string): boolean {
  return normType(type) === "конс";
}

/** К какой вкладке относится строка; не сессия — null. */
export type SessionCategory = "exam" | "credit" | "course" | "consult";
export function sessionCategory(type: string): SessionCategory | null {
  return isExamType(type) ? "exam" : isCreditType(type) ? "credit" : isCourseType(type) ? "course" : isConsultType(type) ? "consult" : null;
}

function fits(o: Pick<Occurrence, "type" | "status">, kind: SessionKind): boolean {
  if (o.status !== "scheduled") return false;
  const c = sessionCategory(o.type);
  if (!c) return false;
  if (kind === "all") return true;
  if (kind === "graded") return c !== "consult";
  return c === kind;
}

export interface SessionEntry {
  item: Occurrence;
  /**
   * Консультация по тому же предмету в последние 5 дней перед экзаменом — во
   * вкладке экзаменов и в напоминаниях; во «Всём» консультации идут своими строками.
   */
  consult: Occurrence | null;
}

/**
 * Сессия с today по датам: экзамены, зачёты, курсовые, консультации — по виду. Подгруппа — своя: у
 * зачёта по лабораторным бывают разные дни у подгрупп.
 */
export function sessionEntries(lessons: Occurrence[], kind: SessionKind, today: LocalDate, subgroup: number | null = null): SessionEntry[] {
  const list = filterSubgroup(lessons, subgroup).filter((o) => o.date >= today);
  const consults = list.filter((o) => isConsultType(o.type) && o.status === "scheduled");
  const seen = new Set<string>();
  const out: SessionEntry[] = [];
  for (const o of list) {
    if (!fits(o, kind)) continue;
    // Один и тот же экзамен у слитых групп и в двух подгруппах — одной строкой.
    const key = [o.date, o.start ?? "", subjectKey(o.subject), normType(o.type), o.subgroup ?? ""].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    const consult = isExamType(o.type) && (kind === "exam" || kind === "graded")
      ? (consults.filter((c) => subjectKey(c.subject) === subjectKey(o.subject) && c.date <= o.date && c.date >= addDays(o.date, -5) && (c.date < o.date || (c.start ?? 0) < (o.start ?? 0))).at(-1) ?? null)
      : null;
    out.push({ item: o, consult });
  }
  return out.sort((a, b) => a.item.date.localeCompare(b.item.date) || (a.item.start ?? 0) - (b.item.start ?? 0));
}
