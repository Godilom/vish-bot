/**
 * Картинки ВИШБанка: фото мерча (лист «Фото мерча» таблицы оргкомитета) и знак
 * ВИШ для карты. Лежат в assets/vishbank рядом с dist (deploy.yml копирует
 * папку в релиз); читаются один раз и держатся в памяти — их меньше 300 КБ.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../assets/vishbank");
const NAME = /^[a-z0-9-]{1,40}\.(jpg|svg|html)$/;
const cache = new Map<string, Buffer | null>();

/** Фото, которые можно назначить товару командой /vb_item. */
export const VB_PHOTOS = ["notebook", "pen", "flash", "socks", "folder", "mug", "bottle"] as const;

export function vbAsset(name: string): { body: Buffer; type: string } | null {
  if (!NAME.test(name)) return null;
  if (!cache.has(name)) {
    try {
      cache.set(name, readFileSync(path.join(DIR, name)));
    } catch {
      cache.set(name, null);
    }
  }
  const body = cache.get(name);
  return body ? { body, type: name.endsWith(".svg") ? "image/svg+xml" : name.endsWith(".html") ? "text/html; charset=utf-8" : "image/jpeg" } : null;
}
