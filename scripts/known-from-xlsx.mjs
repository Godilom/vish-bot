#!/usr/bin/env node
/**
 * Собирает файл «кого бот узнаёт в лицо» из выгрузки старост:
 * «ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС» (решение 179; любая колонка, кроме ФИО,
 * может быть пустой). Нужен для приветствия по имени на /start и для входа в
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
// Заголовки колонок (регистр, «ё» и «_» не важны: «Юзер_ТГ» = «юзер тг»).
const TG_WORDS = ["telegram", "телеграм", "телеграмм", "тг", "tg"];
const MAX_WORDS = ["max", "макс"];
const ID_WORDS = ["id", "ид", "айди"];
const NICK_WORDS = ["ник", "юзер", "username", "логин"];
const both = (a, b) => a.flatMap((x) => b.flatMap((y) => [`${x} ${y}`, `${y} ${x}`]));
const TG_HEADERS = [...TG_WORDS, "ник", "username", ...both(NICK_WORDS, TG_WORDS)];
const TG_ID_HEADERS = both(ID_WORDS, TG_WORDS);
const MAX_HEADERS = [...MAX_WORDS, "мессенджер макс", ...both(NICK_WORDS, MAX_WORDS)];
const MAX_ID_HEADERS = both(ID_WORDS, MAX_WORDS);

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

/** Колонки ФИО, ника и id Telegram и МАКС по строке-заголовку листа. */
function headerColumns(row) {
  const cols = { name: null, tg: null, tgId: null, max: null, maxId: null };
  for (const [col, value] of Object.entries(row)) {
    const v = norm(value).replace(/:$/, "").replace(/_+/g, " ").trim();
    if (!cols.tgId && TG_ID_HEADERS.includes(v)) cols.tgId = col;
    else if (!cols.maxId && MAX_ID_HEADERS.includes(v)) cols.maxId = col;
    else if (!cols.tg && TG_HEADERS.includes(v)) cols.tg = col;
    else if (!cols.max && MAX_HEADERS.includes(v)) cols.max = col;
    // Заголовком колонки с людьми обычно стоит название группы («ВИШ-12-23»).
    else if (!cols.name && (v === "фио" || v.startsWith("фамилия") || v === "студент" || /^(оз)?виш/.test(v))) cols.name = col;
  }
  return cols.name && (cols.tg || cols.tgId || cols.max || cols.maxId) ? cols : null;
}

/** Ячейка Telegram: «123456789» → id, «@nick» → ник. Ник из одних цифр в Telegram не бывает. */
function tgCell(raw) {
  const v = String(raw ?? "").trim();
  if (/^\d{5,15}$/.test(v)) return { id: v };
  const nick = telegramHandle(v);
  return nick ? { nick } : null;
}

/** Ячейка МАКС: число → id, иначе ник. */
function maxCell(raw) {
  const v = maxHandle(raw);
  if (!v) return null;
  return /^\d+$/.test(v) ? { id: v } : { nick: v };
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
        const cell = (c) => (c ? String(row[c] ?? "").trim() : "");
        const cells = [cell(cols.tg), cell(cols.tgId), cell(cols.max), cell(cols.maxId)];
        if (cells.every((x) => !x)) {
          noHandle++;
          continue;
        }
        // Ник и id могут стоять и в «своей», и в соседней колонке: разбираем по виду.
        const got = { tg: null, tgId: null, max: null, maxId: null };
        for (const t of [tgCell(cells[0]), tgCell(cells[1])]) {
          if (t?.id) got.tgId ??= t.id;
          if (t?.nick) got.tg ??= t.nick;
        }
        for (const m of [maxCell(cells[2]), maxCell(cells[3])]) {
          if (m?.id) got.maxId ??= m.id;
          if (m?.nick) got.max ??= m.nick;
        }
        if (!got.tg && !got.tgId && !got.max && !got.maxId) {
          broken++;
          continue;
        }
        const prev = people.get(key);
        if (!people.has(key)) taken++;
        // Ник ТГ и МАКС могут лежать в разных книгах — склеиваем по ФИО.
        people.set(key, {
          name,
          tg: got.tg ?? prev?.tg ?? null,
          max: got.max ?? prev?.max ?? null,
          tgId: got.tgId ?? prev?.tgId ?? null,
          maxId: got.maxId ?? prev?.maxId ?? null,
        });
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
  const fields = ["tg", "max", "tgId", "maxId"];
  const counts = Object.fromEntries(fields.map((f) => [f, count(f)]));
  let dropped = 0;
  for (const p of people.values()) {
    for (const f of fields) if (p[f] && counts[f].get(p[f]) !== 1) (p[f] = null), dropped++;
  }
  const list = [...people.values()].filter((p) => fields.some((f) => p[f])).sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const withMax = list.filter((p) => p.max || p.maxId).length;
  writeFileSync(out, ["ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС", ...list.map((p) => [p.name, p.tg, p.max, p.tgId, p.maxId].map((x) => x ?? "").join(";"))].join("\n") + "\n", "utf8");
  console.log(`\n${list.length} человек (с МАКС — ${withMax}). Пропущено: нет в реестре поиска — ${outside}, без ника — ${noHandle}, ник не разобрался — ${broken}, ник на двоих — ${dropped}.`);
  console.log(`Готово: ${out}. В git не кладём — файл едет на сервер (KNOWN_DB).`);
}

main();
