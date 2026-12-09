/**
 * /sent — кому бот сам что-то прислал за день (решение 181). Источник —
 * notifications_log: личные уведомления (изменения, напоминания, экзамены,
 * ППА, объявления портала, слайды), новости, рассылки /broadcast и слайды в
 * групповые чаты. Ответы на сообщения, ВИШБанк, Санта и поддержка — не
 * уведомления, их тут нет.
 */
import type { SentLogRow } from "../../db/repo.js";
import { esc, plural } from "../../schedule/format.js";
import { addDays, diffDays, fmtDayMonth, isLocalDate, localToMs, parseDayWord, parseRuDate, todayMsk, type LocalDate } from "../../time.js";

/** Сколько дней журнал живёт (pruneNotificationsLog). */
export const SENT_LOG_DAYS = 30;

export const SENT_KIND_LABELS: Record<string, string> = {
  changes: "изменения",
  "changes-backlog": "изменения (догоняющие)",
  notice: "объявление портала",
  "remind-first": "первая пара",
  "remind-each": "напоминание о паре",
  "remind-evening": "расписание на завтра",
  "remind-distance": "дистант",
  "teacher-first": "препод: первая пара",
  "teacher-evening": "препод: завтра",
  slides: "слайды",
  "slides-chat": "слайды в чат",
  exam: "экзамен",
  "session-digest": "сессия",
  ppa: "пересдача",
  "ppa-ask": "вопрос о долгах",
  news: "новость",
  broadcast: "рассылка",
  "broadcast-poll": "опрос",
};

const kindLabel = (kind: string): string => SENT_KIND_LABELS[kind] ?? kind;

/** «/sent», «/sent вчера», «/sent 08.12» → день по Москве; null — не понял. */
export function parseSentDay(arg: string, today: LocalDate = todayMsk()): LocalDate | null {
  const a = arg.trim();
  if (!a) return today;
  const shift = parseDayWord(a);
  if (shift !== null) return addDays(today, shift);
  if (isLocalDate(a)) return a;
  return parseRuDate(a, today);
}

/** Границы московских суток в ISO UTC — как пишет nowIso(). */
export function mskDayRange(day: LocalDate): { from: string; to: string } {
  return { from: new Date(localToMs(day, 0)).toISOString(), to: new Date(localToMs(addDays(day, 1), 0)).toISOString() };
}

interface Recipient {
  id: number;
  name: string;
  groupKey: string | null;
  kinds: Array<[string, number]>;
  failed: number;
}

/** Текст отчёта строками (режется на сообщения снаружи). */
export function sentReportLines(rows: SentLogRow[], day: LocalDate, groupTitle: (key: string) => string, today: LocalDate = todayMsk()): string[] {
  const dayText = `${fmtDayMonth(day)}${day === today ? " (сегодня)" : ""}`;
  if (!rows.length) {
    const old = diffDays(day, today) < -SENT_LOG_DAYS + 1;
    return [old ? `За ${dayText} журнала уже нет: он хранится ${SENT_LOG_DAYS} дней.` : `За ${dayText} бот никому ничего сам не присылал.`];
  }
  const people = new Map<number, Recipient>();
  const chats = new Map<number, Recipient>();
  const totals = new Map<string, number>();
  let messages = 0;
  let failed = 0;
  for (const r of rows) {
    const isChat = r.id < 0;
    const map = isChat ? chats : people;
    let rec = map.get(r.id);
    if (!rec) {
      const name = isChat
        ? `${esc(r.chatTitle ?? "Чат")} <code>${r.id}</code>`
        : `${r.firstName ? esc(r.firstName) : "без имени"}${r.username ? ` @${esc(r.username)}` : ` <code>${r.id}</code>`}`;
      rec = { id: r.id, name, groupKey: r.groupKey, kinds: [], failed: 0 };
      map.set(r.id, rec);
    }
    if (r.ok) rec.kinds.push([r.kind, r.ok]);
    rec.failed += r.failed;
    totals.set(r.kind, (totals.get(r.kind) ?? 0) + r.ok);
    messages += r.ok;
    failed += r.failed;
  }
  const line = (rec: Recipient): string => {
    const got = rec.kinds.map(([k, n]) => (n > 1 ? `${kindLabel(k)} ×${n}` : kindLabel(k))).join(", ");
    const bad = rec.failed ? ` ⚠️ не дошло ${rec.failed}` : "";
    return `• ${rec.name}${got ? ` — ${got}` : ""}${bad}`;
  };
  const byKind = [...totals].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${kindLabel(k)} ${n}`);
  const out = [
    `<b>📬 Уведомления за ${dayText}, по Москве</b>`,
    `Получили ${people.size} чел.${chats.size ? ` и ${chats.size} ${plural(chats.size, "чат", "чата", "чатов")}` : ""} · сообщений ${messages}${failed ? ` · не дошло ${failed}` : ""}`,
  ];
  if (byKind.length) out.push(`По видам: ${byKind.join(" · ")}`);
  if (chats.size) {
    out.push("", "<b>Групповые чаты</b>", ...[...chats.values()].map(line));
  }
  const groups = new Map<string, Array<Recipient>>();
  for (const p of people.values()) {
    const key = p.groupKey ?? "";
    const list = groups.get(key) ?? [];
    list.push(p);
    groups.set(key, list);
  }
  const titled = [...groups].map(([key, list]) => ({ title: key ? groupTitle(key) : "Без группы", list, last: !key }));
  titled.sort((a, b) => Number(a.last) - Number(b.last) || a.title.localeCompare(b.title, "ru"));
  for (const g of titled) {
    g.list.sort((a, b) => a.name.localeCompare(b.name, "ru"));
    out.push("", `<b>${esc(g.title)}</b> · ${g.list.length} чел.`, ...g.list.map(line));
  }
  return out;
}
