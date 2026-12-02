/**
 * Экзамены и зачёты впереди (решение 159): что считать сдачей и как собрать
 * список. Чистые функции без бота — ими пользуются и экран, и ИИ (get_exams).
 */
import { filterSubgroup } from "./format.js";
import type { Occurrence } from "./model.js";
import { subjectKey } from "./subjects.js";
import { addDays, type LocalDate } from "../time.js";

export type SessionKind = "all" | "exam" | "credit";

/** Сколько дней вперёд смотреть: зимняя сессия идёт до конца января, летняя — до середины июля. */
export const SESSION_HORIZON_DAYS = 75;

const normType = (t: string): string => t.replace(/\.$/, "").toLowerCase();
const EXAM_TYPES = new Set(["экз"]);
/** Зачёт, зачёт с оценкой и курсовые: их сдают так же — к дате, а не к паре. */
const CREDIT_TYPES = new Set(["зач", "зачо", "кп", "кр", "крп"]);

export function isExamType(type: string): boolean {
  return EXAM_TYPES.has(normType(type));
}

export function isCreditType(type: string): boolean {
  return CREDIT_TYPES.has(normType(type));
}

export function isConsultType(type: string): boolean {
  return normType(type) === "конс";
}

function fits(o: Pick<Occurrence, "type" | "status">, kind: SessionKind): boolean {
  if (o.status !== "scheduled") return false;
  if (kind === "exam") return isExamType(o.type);
  if (kind === "credit") return isCreditType(o.type);
  return isExamType(o.type) || isCreditType(o.type);
}

export interface SessionEntry {
  item: Occurrence;
  /** Консультация по тому же предмету в последние 5 дней перед экзаменом. */
  consult: Occurrence | null;
}

/**
 * Что сдавать с today: экзамены и/или зачёты по датам. Подгруппа — своя: у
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
    const consult = isExamType(o.type)
      ? (consults.filter((c) => subjectKey(c.subject) === subjectKey(o.subject) && c.date <= o.date && c.date >= addDays(o.date, -5) && (c.date < o.date || (c.start ?? 0) < (o.start ?? 0))).at(-1) ?? null)
      : null;
    out.push({ item: o, consult });
  }
  return out.sort((a, b) => a.item.date.localeCompare(b.item.date) || (a.item.start ?? 0) - (b.item.start ?? 0));
}
