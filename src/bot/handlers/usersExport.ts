/**
 * /users — все люди, которых бот знает, файлом CSV (решение 182). Источник —
 * таблица users: туда попадает каждый, кто хоть раз писал боту в личку, в
 * Telegram или в МАКС. Ник и имя — какими были в последний раз, когда человек
 * писал боту. Список всех подписчиков бота Telegram не отдаёт, поэтому
 * тех, кто не писал, тут нет и быть не может.
 *
 * Файл открывается в Excel двойным щелчком (UTF-8 с BOM, разделитель «;»,
 * как у русской Excel) и в Google Таблицах (Файл → Импорт).
 */
import type { User } from "../../db/repo.js";
import { isMaxChat } from "../../max/store.js";
import { fmtHHMM, wallClock } from "../../time.js";

export interface UsersCsvInput {
  users: User[];
  /** id в МАКС по uid моста; null — пара потерялась. */
  maxIdOf: (uid: number) => number | null;
  /** Подпись группы по ключу. */
  groupTitle: (key: string) => string;
  /** Админ ли человек (по его uid). */
  isAdmin: (uid: number) => boolean;
  /** uid из белого списка. */
  whitelist: number[];
}

export const USERS_CSV_HEADER = ["площадка", "id", "ник (без @)", "имя", "группа", "белый список", "заблокировал бота", "первый раз", "последний раз"];

/** «2026-12-10T09:40:41.000Z» → «10.12.2026 12:40» по Москве; мусор — как есть. */
export function mskStamp(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const w = wallClock(at);
  const [y, m, d] = w.date.split("-");
  return `${d}.${m}.${y} ${fmtHHMM(w.minutes)}`;
}

/**
 * Одна ячейка CSV. Кавычки — когда внутри разделитель, кавычка или перенос.
 * Имя из Telegram пишет сам человек: «=…», «+…», «-…», «@…» Excel принял бы
 * за формулу (CSV injection, OWASP), поэтому перед ними ставим апостроф.
 */
export function csvCell(value: string): string {
  let v = value;
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[";\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function usersCsv(input: UsersCsvInput): string {
  const wl = new Set(input.whitelist);
  const rows = [...input.users]
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .map((u) => {
      const max = isMaxChat(u.id);
      const id = max ? (input.maxIdOf(u.id)?.toString() ?? "?") : String(u.id);
      const group = u.teacherMode ? `преподаватель${u.teacherName ? ` (${u.teacherName})` : ""}` : u.groupKey ? input.groupTitle(u.groupKey) : "";
      const listed = input.isAdmin(u.id) ? "админ" : wl.has(u.id) ? "да" : "нет";
      // Ник без «@»: ячейку с «@» в начале Excel считает формулой.
      return [max ? "МАКС" : "Telegram", id, u.username ?? "", u.firstName ?? "", group, listed, u.blocked ? "да" : "нет", mskStamp(u.createdAt), mskStamp(u.lastSeenAt)];
    });
  // BOM — чтобы Excel понял UTF-8 и не показал кириллицу кракозябрами.
  return "﻿" + [USERS_CSV_HEADER, ...rows].map((r) => r.map(csvCell).join(";")).join("\r\n") + "\r\n";
}

/** Сводка под файлом. */
export function usersCaption(users: User[], whitelist: number[], wlEnabled: boolean): string {
  const max = users.filter((u) => isMaxChat(u.id)).length;
  const blocked = users.filter((u) => u.blocked).length;
  const wl = new Set(whitelist);
  const listed = users.filter((u) => wl.has(u.id)).length;
  return [
    `👥 Все, кто писал боту: ${users.length}`,
    `Telegram ${users.length - max} · МАКС ${max}`,
    `Заблокировали бота: ${blocked}`,
    `В белом списке: ${listed}${wlEnabled ? " (список включён)" : " (список выключен)"}`,
    "",
    "Ник и имя — какими были, когда человек писал боту последний раз. Время московское.",
  ].join("\n");
}
