/**
 * Правила ВИШБанка по Положению о премии «ВИШенка» (Старостат ВИШ, 2025).
 * Только чистые функции: годы, баллы, подписи. Без базы и сети.
 *
 * - Период — учебный год, 1 сентября — 31 августа (п. 3.1).
 * - Рейтинг = заработано − штрафы (п. 3.3); обмен и переводы его не трогают (п. 3.7).
 * - Баланс для обмена = заработано − штрафы − обмены ± переводы; 31 августа обнуляется (п. 3.9).
 * - Баллы по уровню: ЧувГУ 2, город 3, регион 4, Россия 5, мир 6 (Приложение № 1).
 * - Документы — старосте курса не позже 14 дней (п. 3.5).
 */

/** Москва: UTC+3 круглый год. */
const MSK_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const LEVELS = [
  { id: "chuvsu", title: "ЧувГУ", points: 2 },
  { id: "city", title: "город", points: 3 },
  { id: "region", title: "регион", points: 4 },
  { id: "russia", title: "Россия", points: 5 },
  { id: "world", title: "мир", points: 6 },
] as const;
export type LevelId = (typeof LEVELS)[number]["id"];

export const CATEGORIES = [
  { id: "study", title: "Учебная" },
  { id: "science", title: "Научная" },
  { id: "social", title: "Общественная" },
  { id: "sport", title: "Спорт" },
  { id: "vish", title: "Мероприятие ВИШ" },
] as const;
export type CategoryId = (typeof CATEGORIES)[number]["id"];

export const levelOf = (id: string): (typeof LEVELS)[number] | undefined => LEVELS.find((l) => l.id === id);
export const categoryOf = (id: string): (typeof CATEGORIES)[number] | undefined => CATEGORIES.find((c) => c.id === id);

/** Срок подачи документов после события (п. 3.5). */
export const CLAIM_DAYS = 14;
/** Сколько заявок может ждать старосту одновременно у одного человека. */
export const PENDING_CLAIMS_LIMIT = 5;
/** Сколько ВИШенок можно перевести за календарный месяц (по умолчанию). */
export const TRANSFER_MONTH_LIMIT = 10;
/** Номинации премии (раздел 4 Положения). */
export const NOMINATIONS = [
  { title: "ВИШенка года", about: "больше всех ВИШенок" },
  { title: "Доброволец года", about: "общественная работа в ВИШ" },
  { title: "Лучший медийщик", about: "только медиакоманда ВИШ" },
  { title: "Интеллект года", about: "научная деятельность" },
  { title: "Академический лидер", about: "без троек за 2 года" },
] as const;

/** Дата по Москве: { y, m (1..12), d }. */
export function mskDate(now: number): { y: number; m: number; d: number } {
  const t = new Date(now + MSK_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Учебный год, к которому относится момент: 2026 — это 1.09.2026–31.08.2027. */
export function academicYear(now: number): number {
  const { y, m } = mskDate(now);
  return m >= 9 ? y : y - 1;
}

/** Последний день учебного года (31 августа) в виде YYYY-MM-DD. */
export function yearEndIso(year: number): string {
  return `${year + 1}-08-31`;
}

/** Сколько дней осталось до сгорания баланса (31 августа включительно). */
export function daysToBurn(now: number): number {
  const year = academicYear(now);
  const { y, m, d } = mskDate(now);
  const today = Date.UTC(y, m - 1, d);
  return Math.round((Date.UTC(year + 1, 7, 31) - today) / DAY_MS);
}

/** Месяц для лимита переводов: «2026-12». */
export function monthKey(now: number): string {
  const { y, m } = mskDate(now);
  return `${y}-${String(m).padStart(2, "0")}`;
}

/** Сегодня по Москве, YYYY-MM-DD. */
export function todayIso(now: number): string {
  const { y, m, d } = mskDate(now);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Разница в днях между двумя датами YYYY-MM-DD (b − a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** Проверка даты события для заявки: не в будущем и не старше 14 дней. */
export function claimDateProblem(eventDate: string, now: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || Number.isNaN(Date.parse(`${eventDate}T00:00:00Z`))) return "Укажи дату события.";
  const age = daysBetween(eventDate, todayIso(now));
  if (age < 0) return "Событие ещё не прошло — заявку можно подать после него.";
  if (age > CLAIM_DAYS) return `Срок подачи — ${CLAIM_DAYS} дней после события (п. 3.5 Положения). Если опоздал по уважительной причине — подойди к старосте курса.`;
  return null;
}

const norm = (s: string): string => s.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
export { norm as normName };

/** «Иванов Иван Иванович» → «Иван И.» — как в рейтинге на макете. */
export function shortName(fio: string): string {
  const [last, first] = fio.trim().split(/\s+/);
  if (!first) return last ?? "";
  return `${first} ${last ? `${last[0]}.` : ""}`.trim();
}

/** «Иванов Иван Иванович» → «Иванов И. И.» — для списков старосты. */
export function initials(fio: string): string {
  const [last, ...rest] = fio.trim().split(/\s+/);
  return [last, ...rest.map((p) => `${p[0]}.`)].join(" ");
}

/** «12345678» → «1234 5678». */
export const cardPretty = (no: string): string => `${no.slice(0, 4)} ${no.slice(4)}`;

/** Слово «ВИШенка» в нужной форме: 1 ВИШенка, 2 ВИШенки, 5 ВИШенок. */
export function vishenok(n: number): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return "ВИШенок";
  if (b === 1) return "ВИШенка";
  if (b >= 2 && b <= 4) return "ВИШенки";
  return "ВИШенок";
}

/** ФИО из ввода: 2–4 слова из букв и дефисов, каждое с заглавной. */
export function cleanFio(raw: string): string | null {
  const words = raw.replace(/[^\p{L}\s-]/gu, " ").split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 4 || words.some((w) => w.length > 40)) return null;
  return words.map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}
