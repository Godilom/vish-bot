/**
 * Экзамены и зачёты (решение 159):
 *  - напоминание вечером накануне и за 3 дня до сдачи — с аудиторией,
 *    преподавателем и консультацией; под ним «🔕 Не напоминать об экзаменах»;
 *  - весть группе, когда портал выложил расписание сессии или поменял в нём
 *    экзамен или зачёт (дату, время, аудиторию).
 * Обе — тем, у кого включено «📝 Об экзаменах и зачётах» (по умолчанию вкл),
 * своей группе, не преподавателям. Портал не трогаем: всё из базы.
 * В логах — только числа.
 */
import { InlineKeyboard } from "grammy";
import type { Repo, User } from "../db/repo.js";
import type { ScheduleService } from "../schedule/service.js";
import { esc, plural, teacherLabel } from "../schedule/format.js";
import { occTypeLabel, type Occurrence } from "../schedule/model.js";
import { SESSION_HORIZON_DAYS, sessionCategory, sessionEntries, type SessionEntry } from "../schedule/session.js";
import { subjectKey } from "../schedule/subjects.js";
import { NOTIFY_HORIZON_DAYS } from "../schedule/service.js";
import { sessionSummary } from "../bot/sessionView.js";
import { addDays, fmtDDMM, fmtHHMM, weekdayShort, wallClock, type LocalDate, type WallClock } from "../time.js";
import { logger } from "../logger.js";
import type { PpaSender } from "./ppa.js";

/** Напоминания — с 18:00 до 21:00 по Москве, понемногу за минуту. */
const REMIND_FROM = 18 * 60;
const REMIND_TO = 21 * 60;
const REMIND_PER_TICK = 25;
/** За сколько дней напоминать: накануне и за три дня. */
export const EXAM_REMIND_DAYS = [1, 3] as const;
/** Весть о расписании сессии — днём. */
const DIGEST_FROM = 10 * 60;
const DIGEST_TO = 21 * 60;

export const EXAMS_OFF_CB = "exn:off";
export const EXAMS_ON_CB = "exn:on";

export function examRemindKb(): InlineKeyboard {
  return new InlineKeyboard().text("📝 Все экзамены и зачёты", "more:session").row().text("🔕 Не напоминать об экзаменах", EXAMS_OFF_CB);
}

const kindWord = (o: Occurrence): string => ({ exam: "экзамен", course: "курсовая" } as Record<string, string>)[sessionCategory(o.type) ?? ""] ?? "зачёт";

function place(o: Occurrence): string {
  return o.isDistance ? "дистанционно" : o.room ? `ауд. ${esc(o.room)}` : "";
}

function when(o: Occurrence): string {
  return `${weekdayShort(o.date)} ${fmtDDMM(o.date)}${o.start != null ? ` ${fmtHHMM(o.start)}` : ""}`;
}

/** Одна сдача: «Матан — экзамен», время, место, преподаватель, консультация. */
function entryLines(e: SessionEntry): string[] {
  const o = e.item;
  const meta = [o.start != null ? `${fmtHHMM(o.start)}${o.end != null ? `–${fmtHHMM(o.end)}` : ""}` : "", place(o), o.subgroup ? `${o.subgroup} подгр.` : "", teacherLabel(o.teacher, "plain")].filter(Boolean).join(" · ");
  const out = [`<b>${esc(o.subject)}</b> — ${occTypeLabel(o)}`];
  if (meta) out.push(meta);
  if (e.consult) out.push(`💬 консультация: ${when(e.consult)}${place(e.consult) ? `, ${place(e.consult)}` : ""}`);
  return out;
}

/** Текст напоминания: «⏰ Завтра экзамен» / «⏰ Через 3 дня — зачёт и экзамен». */
export function examReminderText(entries: SessionEntry[], daysLeft: number): string {
  const words = [...new Set(entries.map((e) => kindWord(e.item)))];
  const many: Record<string, string> = { экзамен: "экзамены", зачёт: "зачёты", курсовая: "курсовые" };
  const what = entries.length > 1 && words.length === 1 ? many[words[0]!]! : words.join(" и ");
  const head = daysLeft === 1 ? `⏰ <b>Завтра ${what}</b>` : `⏰ <b>Через ${daysLeft} ${plural(daysLeft, "день", "дня", "дней")} — ${what}</b>, ${weekdayShort(entries[0]!.item.date)} ${fmtDDMM(entries[0]!.item.date)}`;
  return [head, ...entries.flatMap((e) => ["", ...entryLines(e)])].join("\n");
}

/**
 * Напоминания об экзаменах и зачётах. Ключ отметки — дата, предмет и форма:
 * перенос на другой день — новое напоминание, повторный тик — нет.
 */
export async function tickExamReminders(sender: PpaSender, repo: Repo, service: ScheduleService, now: WallClock = wallClock()): Promise<number> {
  if (now.minutes < REMIND_FROM || now.minutes >= REMIND_TO) return 0;
  const today = now.date;
  const horizon = addDays(today, Math.max(...EXAM_REMIND_DAYS));
  const lessonsOf = new Map<string, Occurrence[]>();
  let sent = 0;
  for (const user of repo.listUsers({ onlyActive: true })) {
    if (sent >= REMIND_PER_TICK) break;
    if (!user.groupKey || user.teacherMode || user.blocked || !user.notifyExams) continue;
    const group = service.group(user.groupKey);
    if (!group) continue;
    let lessons = lessonsOf.get(group.key);
    if (!lessons) lessonsOf.set(group.key, (lessons = service.materialize(group, today, horizon)));
    // Отмеченные долги (ППА) — тоже сдача, и только свои.
    const debts = repo.ppaDebts(user.id, group.key);
    const mine = debts.length ? [...lessons, ...service.ppaLessons(group, debts, today, horizon)] : lessons;
    const all = sessionEntries(mine, "graded", today, user.subgroup);
    for (const days of EXAM_REMIND_DAYS) {
      const date = addDays(today, days);
      const due = all.filter((e) => e.item.date === date && !repo.reminderSent(user.id, "exam", examRef(e.item)));
      if (!due.length) continue;
      if (await sender.send(user, examReminderText(due, days), { kind: "exam", silent: sender.inQuietHours(user, now), replyMarkup: examRemindKb() })) {
        sent++;
        for (const e of due) repo.markReminderSent(user.id, "exam", examRef(e.item));
      }
    }
  }
  if (sent) logger.info({ sent }, "напоминания об экзаменах разосланы");
  return sent;
}

function examRef(o: Occurrence): string {
  return `${o.date}|${subjectKey(o.subject)}|${o.type.toLowerCase()}|${o.subgroup ?? ""}`;
}

// ---------- весть о расписании сессии ----------

/** Что помним о сдаче, чтобы сказать, что с ней стало. */
export interface SeenItem {
  k: string;
  date: LocalDate;
  start: number | null;
  subject: string;
  type: string;
  room: string | null;
  isDistance: boolean;
  subgroup: number | null;
}

function seenOf(o: Occurrence): SeenItem {
  return {
    k: [o.date, o.start ?? "", subjectKey(o.subject), o.type.toLowerCase(), o.room ?? "", o.isDistance ? 1 : 0, o.subgroup ?? ""].join("|"),
    date: o.date,
    start: o.start,
    subject: o.subject,
    type: o.type,
    room: o.room,
    isDistance: o.isDistance,
    subgroup: o.subgroup,
  };
}

export interface SessionChange {
  kind: "added" | "removed" | "moved";
  before?: SeenItem;
  after?: SeenItem;
}

/** Что изменилось в сдачах группы: перенос — та же пара «предмет + форма» убрана и добавлена. */
export function diffSession(prev: SeenItem[], next: SeenItem[], today: LocalDate): SessionChange[] {
  const prevKeys = new Set(prev.map((i) => i.k));
  const nextKeys = new Set(next.map((i) => i.k));
  const added = next.filter((i) => !prevKeys.has(i.k));
  // Прошедшие сдачи уходят из списка сами — это не «отменили».
  const removed = prev.filter((i) => !nextKeys.has(i.k) && i.date >= today);
  const out: SessionChange[] = [];
  const same = (a: SeenItem, b: SeenItem): boolean => subjectKey(a.subject) === subjectKey(b.subject) && a.type.toLowerCase() === b.type.toLowerCase() && (a.subgroup ?? 0) === (b.subgroup ?? 0);
  for (const a of added) {
    const i = removed.findIndex((r) => same(r, a));
    if (i >= 0) out.push({ kind: "moved", before: removed.splice(i, 1)[0]!, after: a });
    else out.push({ kind: "added", after: a });
  }
  for (const r of removed) out.push({ kind: "removed", before: r });
  return out.sort((x, y) => (x.after ?? x.before)!.date.localeCompare((y.after ?? y.before)!.date));
}

function seenText(i: SeenItem): string {
  const where = i.isDistance ? "дистанционно" : i.room ? esc(i.room) : "";
  return `${weekdayShort(i.date)} ${fmtDDMM(i.date)}${i.start != null ? ` ${fmtHHMM(i.start)}` : ""}${where ? `, ${where}` : ""}`;
}

function changeLine(c: SessionChange): string {
  const i = (c.after ?? c.before)!;
  const what = `<b>${esc(i.subject)}</b> (${occTypeLabel(i)}${i.subgroup ? `, ${i.subgroup} подгр.` : ""})`;
  if (c.kind === "moved") return `🔁 ${what}: ${seenText(c.before!)} → <b>${seenText(c.after!)}</b>`;
  if (c.kind === "added") return `➕ ${what}: ${seenText(c.after!)}`;
  return `➖ ${what}: ${seenText(c.before!)} — пропал из расписания, уточни у преподавателя`;
}

/**
 * Проверка расписания сессии всех групп: портал выложил сессию — «вышло
 * расписание сессии»; поменял сдачу — что именно. Первый проход после запуска
 * — тихий: только запоминаем (иначе деплой разослал бы весть всем разом).
 * Список вдруг опустел целиком — не верим (страница не забралась), ждём.
 */
export async function tickSessionDigest(sender: PpaSender, repo: Repo, service: ScheduleService, now: WallClock = wallClock()): Promise<number> {
  if (now.minutes < DIGEST_FROM || now.minutes >= DIGEST_TO) return 0;
  const today = now.date;
  let sent = 0;
  let users: User[] | null = null;
  for (const group of service.groups()) {
    const entries = sessionEntries(service.materialize(group, today, addDays(today, SESSION_HORIZON_DAYS)), "graded", today);
    const next = entries.map((e) => seenOf(e.item));
    const metaKey = `session:seen:${group.key}`;
    const raw = repo.getMeta(metaKey);
    if (raw === null) {
      repo.setMeta(metaKey, JSON.stringify(next));
      continue;
    }
    const prev = (JSON.parse(raw) as SeenItem[]).filter((i) => i.date >= today);
    if (!next.length && prev.length) continue;
    const changes = diffSession(prev, next, today);
    const json = JSON.stringify(next);
    if (raw !== json) repo.setMeta(metaKey, json);
    if (!changes.length) continue;
    users ??= repo.listUsers({ onlyActive: true });
    const published = !prev.length;
    for (const user of users) {
      if (user.groupKey !== group.key || user.teacherMode || user.blocked || !user.notifyExams) continue;
      let text: string;
      if (published) {
        const mineEntries = entries.filter((e) => !e.item.subgroup || !user.subgroup || e.item.subgroup === user.subgroup);
        if (!mineEntries.length) continue;
        const first = mineEntries[0]!.item.date;
        const last = mineEntries.at(-1)!.item.date;
        text = `📝 <b>Вышло расписание сессии ${esc(group.title)}</b>: ${sessionSummary(mineEntries)}, ${first === last ? fmtDDMM(first) : `с ${fmtDDMM(first)} по ${fmtDDMM(last)}`}.\n\nВесь список с датами, аудиториями и консультациями — кнопкой ниже. Накануне и за 3 дня напомню.`;
      } else {
        // Подписанным на изменения сессии ближние две недели уже пришли подробно — не дублируем.
        const lines = changes
          .filter((c) => {
            const i = (c.after ?? c.before)!;
            return !i.subgroup || !user.subgroup || i.subgroup === user.subgroup;
          })
          .filter((c) => !(user.notifySession && (c.after ?? c.before)!.date <= addDays(today, NOTIFY_HORIZON_DAYS)))
          .map(changeLine);
        if (!lines.length) continue;
        text = `📝 <b>Изменилось расписание сессии ${esc(group.title)}</b>\n\n${lines.join("\n")}`;
      }
      if (await sender.send(user, text, { kind: "session-digest", silent: sender.inQuietHours(user, now), replyMarkup: examRemindKb() })) sent++;
    }
    logger.info({ group: group.key, changes: changes.length, published }, "весть о расписании сессии");
  }
  return sent;
}
