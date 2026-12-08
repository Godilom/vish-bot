#!/usr/bin/env node
/**
 * Собирает файл «кого бот узнаёт в лицо»: ФИО + телеграм-ник + МАКС из
 * выгрузки старост. Нужен для приветствия по имени на /start и для входа в
 * ВИШБанк без поиска себя (решение 165).
 *
 *   node scripts/known-from-xlsx.mjs data/known.csv data/students.csv реестр-телеграм.xlsx
 *
 * Правила жёсткие и намеренные:
 *  • берутся ТОЛЬКО те люди, которые уже есть в реестре поиска (students.csv);
 *  • ник берётся, только если он в книге есть — ничего не додумывается;
 *  • ник в поиск студентов не попадает: это отдельный файл, и справочник
 *    поиска его не читает (см. src/students/known.ts);
 *  • ни одного имени и ника в консоль не печатается, только счётчики.
 *
 * Готовый CSV в git не кладётся (data/ в .gitignore) — он едет на сервер.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { norm, sharedStrings, sheetPaths, sheetRows, titleCase, unzip } from "./xlsx.mjs";

const NAME_RE = /^[А-ЯЁ][А-Яа-яЁё-]*[А-Яа-яЁё](\s+[А-ЯЁ][А-Яа-яЁё-]*[А-Яа-яЁё]?){1,3}$/u;
const TG_HEADERS = ["telegram", "телеграм", "телеграмм", "тг", "tg", "ник", "username"];
// Третья колонка (решение 165): МАКС — числовой id или ник/ссылка max.ru/….
const MAX_HEADERS = ["max", "макс", "max id", "id max", "id макс", "макс id", "мессенджер макс"];

/** «https://max.ru/ivanov», «ivanov», «123456789» → как в known.csv. Мусор → null. */
export function maxHandle(raw) {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  if (/^\d{3,20}$/.test(v)) return v;
  const m = /^(?:https?:\/\/)?(?:max\.ru\/(?:u\/)?)?@?([A-Za-z0-9_.-]{3,64})\/?$/.exec(v);
  return m ? m[1].toLowerCase() : null;
}

/** «https://t.me/@wakkki», «@wakkki», «wakkki» → «wakkki». Мусор → null. */
export function telegramHandle(raw) {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  const m = /^(?:https?:\/\/)?(?:t(?:elegram)?\.me\/)?@?([A-Za-z0-9_]{4,32})\/?$/.exec(v);
  return m ? m[1].toLowerCase() : null;
}

/** Колонки «ФИО» и «Telegram» по строке-заголовку листа. */
function headerColumns(row) {
  let name = null;
  let tg = null;
  let max = null;
  for (const [col, value] of Object.entries(row)) {
    const v = norm(value).replace(/:$/, "");
    if (!tg && TG_HEADERS.includes(v)) tg = col;
    if (!max && MAX_HEADERS.includes(v)) max = col;
    // Заголовком колонки с людьми обычно стоит название группы («ВИШ-12-23»).
    if (!name && (v === "фио" || v.startsWith("фамилия") || v === "студент" || /^(оз)?виш/.test(v))) name = col;
  }
  return name && (tg || max) ? { name, tg, max } : null;
}

function registry(file) {
  const out = new Set();
  // Пересохранённый в русском Excel CSV — в CP1251: тогда UTF-8 даёт «�».
  const buf = readFileSync(file);
  let text = new TextDecoder("utf-8").decode(buf).replace(/^\uFEFF/, "");
  if (text.includes("\uFFFD")) text = new TextDecoder("windows-1251").decode(buf);
  for (const line of text.split(/\r?\n/).slice(1)) {
    const fio = line.split(";")[0]?.trim();
    if (fio) out.add(norm(fio));
  }
  return out;
}

function main() {
  const [out, students, ...files] = process.argv.slice(2);
  if (!out || !students || !files.length) {
    console.error("Использование: node scripts/known-from-xlsx.mjs <known.csv> <students.csv> <file1.xlsx …>");
    process.exit(2);
  }
  const known = registry(students);
  const people = new Map(); // ключ: нормализованное ФИО
  let outside = 0;
  let noHandle = 0;
  let broken = 0;
  for (const file of files) {
    const zip = unzip(file);
    const strings = sharedStrings(zip);
    for (const sheet of sheetPaths(zip)) {
      const rows = sheetRows(zip, sheet.path, strings);
      let cols = null;
      let taken = 0;
      for (const row of rows) {
        if (!cols) {
          cols = headerColumns(row);
          continue;
        }
        const raw = row[cols.name] ?? "";
        if (!NAME_RE.test(raw)) continue;
        const name = titleCase(raw);
        const key = norm(name);
        // Человека нет в реестре поиска — значит, и узнавать его не нужно.
        if (!known.has(key)) {
          outside++;
          continue;
        }
        const cell = cols.tg ? (row[cols.tg] ?? "") : "";
        const maxCell = cols.max ? (row[cols.max] ?? "") : "";
        if (!cell && !maxCell) {
          noHandle++;
          continue;
        }
        const handle = cell ? telegramHandle(cell) : null;
        const max = maxCell ? maxHandle(maxCell) : null;
        if (!handle && !max) {
          broken++;
          continue;
        }
        const prev = people.get(key);
        if (!people.has(key)) taken++;
        // Ник ТГ и МАКС могут лежать в разных книгах — склеиваем по ФИО.
        people.set(key, { name, handle: handle ?? prev?.handle ?? null, max: max ?? prev?.max ?? null });
      }
      if (cols) console.log(`  ${file} → «${sheet.name}»: ${taken} записей`);
    }
  }
  // Один ник — один человек: если ник встретился дважды, узнавать по нему
  // некого, и обе записи выбрасываются, чтобы бот не назвал чужим именем.
  const count = (field) => {
    const m = new Map();
    for (const p of people.values()) if (p[field]) m.set(p[field], (m.get(p[field]) ?? 0) + 1);
    return m;
  };
  const byHandle = count("handle");
  const byMax = count("max");
  let dropped = 0;
  for (const p of people.values()) {
    if (p.handle && byHandle.get(p.handle) !== 1) (p.handle = null), dropped++;
    if (p.max && byMax.get(p.max) !== 1) (p.max = null), dropped++;
  }
  const list = [...people.values()].filter((p) => p.handle || p.max).sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const withMax = list.filter((p) => p.max).length;
  writeFileSync(out, ["ФИО;Телеграм;МАКС", ...list.map((p) => `${p.name};${p.handle ?? ""};${p.max ?? ""}`)].join("\n") + "\n", "utf8");
  console.log(`\n${list.length} человек (с МАКС — ${withMax}). Пропущено: нет в реестре поиска — ${outside}, без ника — ${noHandle}, ник не разобрался — ${broken}, ник на двоих — ${dropped}.`);
  console.log(`Готово: ${out}. В git не кладём — файл едет на сервер (KNOWN_DB).`);
}

main();
