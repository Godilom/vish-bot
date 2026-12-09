/**
 * Файлы ВИШБанка (решение 174): подтверждение к заявке (п. 3.5 — «фото- и
 * видеоматериалы, скриншоты») и фото выдачи приза (раздел 4: «любая выдача
 * приза… сопровождается фото- или видеофиксацией»).
 *
 * Прокси хостинга режет тело запроса больше 1 МБ, поэтому страница шлёт файл
 * кусками по 512 КиБ (как записывалка слайды): start → part × N → done.
 * Куски лежат на диске во временной папке, готовый файл — в dir/<ключ>.<расш>.
 * Тип узнаём по первым байтам, а не по имени: «фото.jpg» с HTML внутри не пройдёт.
 * Смотреть файл — по ссылке с подписью и сроком (/vb/f/<ключ>?e=…&s=…), её выдаёт
 * только сервер тому, кому файл можно видеть. В логах — только размеры.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Не больше 10 МБ на файл. */
export const VB_FILE_MAX = 10 * 1024 * 1024;
/** Кусок загрузки: 512 КиБ сырых байт — в base64 около 700 КБ, под лимитом прокси в 1 МБ. */
export const VB_PART_MAX = 512 * 1024;
/** Сколько загрузок может идти разом у одного человека. */
const OPEN_PER_USER = 3;
/** Недокачанное старше часа удаляется. */
const STALE_MS = 60 * 60 * 1000;
/** Ссылка на файл живёт 15 минут. */
const URL_TTL_MS = 15 * 60 * 1000;

export type VbFileKind = "image" | "pdf" | "video";
export interface VbFileType {
  kind: VbFileKind;
  mime: string;
  ext: string;
}

/** Тип по первым байтам. null — не картинка, не PDF и не видео. */
export function sniffType(b: Buffer): VbFileType | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: "image", mime: "image/jpeg", ext: "jpg" };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: "image", mime: "image/png", ext: "png" };
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return { kind: "image", mime: "image/webp", ext: "webp" };
  if (b.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf", mime: "application/pdf", ext: "pdf" };
  if (b.subarray(4, 8).toString("latin1") === "ftyp") {
    const brand = b.subarray(8, 12).toString("latin1");
    if (/^(heic|heix|heim|heis|mif1|msf1|heif)$/.test(brand)) return { kind: "image", mime: "image/heic", ext: "heic" };
    if (brand === "qt  ") return { kind: "video", mime: "video/quicktime", ext: "mov" };
    return { kind: "video", mime: "video/mp4", ext: "mp4" };
  }
  return null;
}

interface UploadMeta {
  uid: number;
  name: string;
  size: number;
  at: number;
}

export interface FinishedFile {
  key: string;
  name: string;
  type: VbFileType;
  size: number;
}

export class VbFileError extends Error {}

export class VbFiles {
  private readonly tmp: string;

  constructor(
    private readonly dir: string,
    private readonly secret: string,
  ) {
    this.tmp = path.join(dir, "tmp");
    mkdirSync(this.tmp, { recursive: true });
  }

  private upDir(id: string): string {
    if (!/^[a-f0-9]{24}$/.test(id)) throw new VbFileError("Загрузка не найдена — выбери файл ещё раз.");
    return path.join(this.tmp, id);
  }

  private meta(id: string, uid: number): UploadMeta {
    const d = this.upDir(id);
    const file = path.join(d, "meta.json");
    if (!existsSync(file)) throw new VbFileError("Загрузка не найдена — выбери файл ещё раз.");
    const m = JSON.parse(readFileSync(file, "utf8")) as UploadMeta;
    if (m.uid !== uid) throw new VbFileError("Загрузка не найдена — выбери файл ещё раз.");
    return m;
  }

  /** Убрать недокачанное старше часа. */
  sweep(now = Date.now()): void {
    for (const id of readdirSync(this.tmp)) {
      const d = path.join(this.tmp, id);
      try {
        if (now - statSync(d).mtimeMs > STALE_MS) rmSync(d, { recursive: true, force: true });
      } catch {
        /* уже удалили */
      }
    }
  }

  start(uid: number, nameRaw: unknown, sizeRaw: unknown, now = Date.now()): { upload: string; part: number; parts: number } {
    const size = Number(sizeRaw);
    if (!Number.isInteger(size) || size < 1) throw new VbFileError("Файл пустой.");
    if (size > VB_FILE_MAX) throw new VbFileError("Файл больше 10 МБ. Сожми фото или пришли ссылку.");
    this.sweep(now);
    const mine = readdirSync(this.tmp).filter((id) => {
      try {
        return (JSON.parse(readFileSync(path.join(this.tmp, id, "meta.json"), "utf8")) as UploadMeta).uid === uid;
      } catch {
        return false;
      }
    });
    if (mine.length >= OPEN_PER_USER) throw new VbFileError("Уже идут другие загрузки — подожди минуту.");
    // Имя — только для показа: без слешей и управляющих символов.
    const name = [...String(nameRaw ?? "файл")].map((c) => (c === "/" || c === "\\" || c.charCodeAt(0) < 32 ? " " : c)).join("").trim().slice(0, 80) || "файл";
    const id = randomBytes(12).toString("hex");
    mkdirSync(path.join(this.tmp, id));
    writeFileSync(path.join(this.tmp, id, "meta.json"), JSON.stringify({ uid, name, size, at: now } satisfies UploadMeta));
    return { upload: id, part: VB_PART_MAX, parts: Math.ceil(size / VB_PART_MAX) };
  }

  part(uid: number, id: string, indexRaw: unknown, data: unknown): { got: number } {
    const m = this.meta(id, uid);
    const index = Number(indexRaw);
    const parts = Math.ceil(m.size / VB_PART_MAX);
    if (!Number.isInteger(index) || index < 0 || index >= parts) throw new VbFileError("Кусок файла не тот — выбери файл ещё раз.");
    const buf = Buffer.from(String(data ?? ""), "base64");
    const want = index === parts - 1 ? m.size - index * VB_PART_MAX : VB_PART_MAX;
    if (buf.length !== want) throw new VbFileError("Кусок файла дошёл не целиком — попробуй ещё раз.");
    writeFileSync(path.join(this.upDir(id), `${index}.part`), buf);
    return { got: index + 1 };
  }

  /** Собрать куски, проверить размер и тип; готовый файл — под случайным ключом. */
  finish(uid: number, id: string, allow: readonly VbFileKind[]): FinishedFile {
    const m = this.meta(id, uid);
    const d = this.upDir(id);
    const parts = Math.ceil(m.size / VB_PART_MAX);
    const chunks: Buffer[] = [];
    for (let i = 0; i < parts; i++) {
      const p = path.join(d, `${i}.part`);
      if (!existsSync(p)) throw new VbFileError("Файл дошёл не целиком — попробуй ещё раз.");
      chunks.push(readFileSync(p));
    }
    const body = Buffer.concat(chunks);
    rmSync(d, { recursive: true, force: true });
    if (body.length !== m.size) throw new VbFileError("Файл дошёл не целиком — попробуй ещё раз.");
    const type = sniffType(body);
    if (!type || !allow.includes(type.kind)) throw new VbFileError(allow.includes("pdf") ? "Подойдёт фото (JPG, PNG, HEIC), PDF или видео до 10 МБ." : "Подойдёт фото (JPG, PNG, HEIC) или видео до 10 МБ.");
    const key = `${randomBytes(16).toString("hex")}.${type.ext}`;
    writeFileSync(path.join(this.dir, key), body);
    return { key, name: m.name, type, size: body.length };
  }

  /** Ссылка на файл с подписью и сроком. */
  url(key: string, now = Date.now()): string {
    const e = Math.floor((now + URL_TTL_MS) / 1000);
    return `/vb/f/${key}?e=${e}&s=${this.sig(key, e)}`;
  }

  private sig(key: string, e: number): string {
    return createHmac("sha256", this.secret).update(`${key}:${e}`).digest("base64url").slice(0, 32);
  }

  /** Файл по ссылке: null — ключ, подпись или срок не те. */
  read(key: string, e: string | null, s: string | null, now = Date.now()): { body: Buffer; mime: string } | null {
    if (!/^[a-f0-9]{32}\.(jpg|png|webp|heic|pdf|mp4|mov)$/.test(key) || !e || !s || !/^\d{1,12}$/.test(e)) return null;
    if (Number(e) * 1000 < now) return null;
    const want = Buffer.from(this.sig(key, Number(e)));
    const got = Buffer.from(s);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    const file = path.join(this.dir, key);
    if (!existsSync(file)) return null;
    const body = readFileSync(file);
    const type = sniffType(body);
    return type ? { body, mime: type.mime } : null;
  }
}
