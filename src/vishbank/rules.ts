/**
 * Правила ВИШБанка по Положению о премии «ВИШенка» (Старостат ВИШ, редакция 2026, решение 167).
 * Только чистые функции: годы, баллы, подписи. Без базы и сети.
 *
 * - Период — учебный год, 1 сентября — 31 августа (п. 3.1).
 * - Рейтинг = заработано − штрафы (п. 3.3); обмен и переводы его не трогают (п. 3.7).
 * - Баланс для обмена = заработано − штрафы − обмены ± переводы; 31 августа обнуляется (п. 3.9).
 * - Баллы по уровню награды: университетский 2 … международный 6; виды деятельности —
 *   по вилке, точное число выбирает оргкомитет (Приложение № 1).
 * - Подтверждение в электронном виде не позже 30 дней после события (п. 3.5).
 * - Штраф — не больше половины баллов, набранных в текущем месяце, не чаще раза в семестр,
 *   до нуля не обнуляет (п. 3.12).
 * - Члены оргкомитета в премии не участвуют (п. 1.5.1).
 * - Системная работа — не больше 5 в месяц одному человеку (Приложение № 1).
 * - Отчисленный выпадает из рейтинга, обмен закрыт (п. 3.14).
 */

/** Москва: UTC+3 круглый год. */
const MSK_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * За что начисляют (Приложение № 1). Две части таблицы: уровень полученной награды
 * (баллы фиксированы) и вид деятельности (вилка — точное число ставит оргкомитет при
 * одобрении). points — минимум, max — максимум. claim: false — заявку не подать,
 * начисляет только оргкомитет (системная работа — раз в месяц, командные — всей группе).
 * Старые id уровней (chuvsu, city, …) сохранены: они уже лежат в заявках.
 */
export const LEVELS = [
  { id: "chuvsu", short: "Университетский", kind: "award", title: "Университетский", points: 2, max: 2, claim: true },
  { id: "city", short: "Городской", kind: "award", title: "Городской", points: 3, max: 3, claim: true },
  { id: "region", short: "Региональный", kind: "award", title: "Региональный", points: 4, max: 4, claim: true },
  { id: "russia", short: "Федеральный", kind: "award", title: "Федеральный", points: 5, max: 5, claim: true },
  { id: "world", short: "Международный", kind: "award", title: "Международный", points: 6, max: 6, claim: true },
  { id: "creative", short: "Креатив", kind: "activity", title: "Креативная активность: контент, идеи, дизайн для ВИШ", points: 1, max: 2, claim: true },
  { id: "helper", short: "Хелперство", kind: "activity", title: "Хелперство: оформление, помощь в организации, поручения дирекции", points: 1, max: 2, claim: true },
  { id: "quota", short: "Внеучеба", kind: "activity", title: "Внеучеба: квотное мероприятие (лекция, форум, встреча, концерт)", points: 1, max: 2, claim: true },
  { id: "system", short: "Системная", kind: "activity", title: "Системная работа: староста, наставник, куратор, организатор", points: 2, max: 5, claim: false },
  { id: "team", short: "Командное", kind: "activity", title: "Командное: группа выполнила показатель", points: 1, max: 1, claim: false },
] as const;
export type LevelId = (typeof LEVELS)[number]["id"];

/**
 * Направления деятельности (п. 1.4) и особые категории. special — только в
 * спецформе председателя оргкомитета (решение 170): «Мероприятие ВИШ», «Достижение»,
 * «Розыгрыш» — без заявки и без вилки Приложения № 1. Розыгрыш идёт только
 * в баланс для обмена, не в рейтинг: рейтинг — сумма заработанного (п. 3.3, решение 174).
 */
export const CATEGORIES = [
  { id: "study", title: "Учебная", special: false },
  { id: "science", title: "Научная", special: false },
  { id: "social", title: "Общественная", special: false },
  { id: "sport", title: "Спортивная", special: false },
  { id: "creative", title: "Творческая", special: false },
  { id: "vish", title: "Мероприятие ВИШ", special: true },
  { id: "achievement", title: "Достижение", special: true },
  { id: "prize", title: "Розыгрыш", special: true },
] as const;
export type CategoryId = (typeof CATEGORIES)[number]["id"];

/**
 * В форме заявки 8 направлений (решение 178): пять из п. 1.4 и три дела в ВИШ —
 * «Креатив», «Хелперство», «Внеучеба». Для дел в ВИШ направление ставит сервер, чтобы
 * рейтинг по направлениям и номинации считались по п. 1.4: креатив (контент, дизайн) —
 * творческая («Творческая личность года»), хелперство и внеучеба — общественная
 * («Доброволец года»).
 */
export const ACTIVITY_CATEGORY: Partial<Record<string, CategoryId>> = { creative: "creative", helper: "social", quota: "social" };

export const levelOf = (id: string): (typeof LEVELS)[number] | undefined => LEVELS.find((l) => l.id === id);
export const categoryOf = (id: string): (typeof CATEGORIES)[number] | undefined => CATEGORIES.find((c) => c.id === id);

/** «+2» или «+1–2» — как в Приложении № 1. */
export const pointsLabel = (l: { points: number; max: number }): string => (l.max > l.points ? `+${l.points}–${l.max}` : `+${l.points}`);

/** Спецформа председателя: сколько Вишенок можно начислить одной строкой (защита от опечатки «500» вместо «5»). */
export const HEAD_AWARD_MAX = 100;

/** Срок подачи подтверждения после события (п. 3.5). */
export const CLAIM_DAYS = 30;
/** Штраф: доля баллов, набранных в текущем месяце (п. 3.12). */
export const PENALTY_MONTH_SHARE = 0.5;
/** Сколько заявок может ждать старосту одновременно у одного человека. */
export const PENDING_CLAIMS_LIMIT = 5;
/** Системная работа: не больше стольких ВИШенок одному человеку за календарный месяц (Приложение № 1). */
export const SYSTEM_MONTH_MAX = 5;
/** Сколько ВИШенок можно перевести за календарный месяц (по умолчанию). */
export const TRANSFER_MONTH_LIMIT = 10;
/** Номинации премии (раздел 4 Положения). */
export const NOMINATIONS = [
  { title: "ВИШенка года", about: "больше всех ВИШенок за год" },
  { title: "Доброволец года", about: "общественная работа, которую организует ВИШ" },
  { title: "Лучший медийщик", about: "только медиакоманда ВИШ: публикации, видео, каналы ВКонтакте и Telegram" },
  { title: "Интеллект года", about: "развитие и продвижение науки в ВИШ" },
  { title: "Академический лидер", about: "без долгов, только «хорошо» и «отлично» за 2 года, олимпиады или конференции и отзыв преподавателя, наставника или оргкомитета" },
  { title: "Спортсмен года", about: "соревнования за ВИШ и подтверждённые спортивные достижения" },
  { title: "Творческая личность года", about: "творческие конкурсы и контент для ВИШ" },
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

/**
 * Начало семестра, к которому относится момент, YYYY-MM-DD по Москве:
 * осенний — с 1 сентября, весенний — с 1 февраля (для штрафа «раз в семестр», п. 3.12).
 */
export function semesterStartIso(now: number): string {
  const { y, m } = mskDate(now);
  if (m >= 9) return `${y}-09-01`;
  if (m === 1) return `${y - 1}-09-01`;
  return `${y}-02-01`;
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

/** Проверка даты события для заявки: не в будущем и не старше 30 дней. */
export function claimDateProblem(eventDate: string, now: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || Number.isNaN(Date.parse(`${eventDate}T00:00:00Z`))) return "Укажи дату события.";
  const age = daysBetween(eventDate, todayIso(now));
  if (age < 0) return "Событие ещё не прошло — заявку можно подать после него.";
  if (age > CLAIM_DAYS) return `Срок подачи — ${CLAIM_DAYS} дней после события (п. 3.5 Положения). Если опоздал по уважительной причине, напиши старосте курса.`;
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
  // Дефис — только внутри слова («Петров-Водкин»), слово без букв («-») не слово.
  const words = raw
    .replace(/[^\p{L}\s-]/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-"))
    .filter((w) => /\p{L}/u.test(w));
  if (words.length < 2 || words.length > 4 || words.some((w) => w.length > 40)) return null;
  const cap = (part: string) => part[0]!.toUpperCase() + part.slice(1).toLowerCase();
  return words.map((w) => w.split("-").map(cap).join("-")).join(" ");
}
