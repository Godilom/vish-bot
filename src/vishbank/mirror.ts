/**
 * Два входа в ВИШБанк (решение 184). Основной (VB_URL) идёт через московский
 * VPS и открывается без VPN; второй (VB_URL_ALT) — прямо на хостинг бота и
 * открывается с VPN. Бот и база одни: оба адреса ведут в тот же процесс.
 *
 * Какой вход у человека сработал, видно по первому запросу страницы (op
 * "state"): страница присылает своё имя хоста. Бот запоминает его, и дальше
 * главная кнопка у этого человека ведёт туда, а вторая — на другой вход.
 * Так человеку с VPN запасную кнопку нужно нажать только один раз.
 *
 * МАКС: кнопка /vb там становится open_app с адресом из кабинета партнёра,
 * один на всех, поэтому второй кнопки в МАКС нет.
 */
import { isMaxChat } from "../max/store.js";
import { vbAltUrl, vbAppUrl, vbHostOf, type VbUrlDeps } from "../http/publicUrl.js";

export type VbMirror = "main" | "alt";

export const VB_ALT_LABEL = { alt: "🌍 Вход с VPN", main: "🇷🇺 Вход без VPN" } as const;

const key = (uid: number): string => `vb:mirror:${uid}`;

type MetaRepo = { getMeta(key: string): string | null; setMeta(key: string, value: string): void };

/** Какой вход у человека сработал последним; по умолчанию — основной. */
export function vbMirrorOf(repo: Pick<MetaRepo, "getMeta"> | undefined, uid: number | undefined): VbMirror {
  if (!repo || uid === undefined) return "main";
  return repo.getMeta(key(uid)) === "alt" ? "alt" : "main";
}

/**
 * Запомнить вход по имени хоста, с которого открылась страница. Пишет в базу
 * только при смене: страницу открывают часто, а вход меняется редко.
 * Возвращает, какой вход записан (undefined — второго входа нет, писать нечего).
 */
export function vbNoteHost(repo: MetaRepo, deps: VbUrlDeps, uid: number, host: string): VbMirror | undefined {
  const altHost = vbHostOf(deps.config.VB_URL_ALT);
  if (!altHost || !vbAltUrl(deps)) return undefined;
  const mirror: VbMirror = host.trim().toLowerCase() === altHost ? "alt" : "main";
  if (repo.getMeta(key(uid)) !== mirror) repo.setMeta(key(uid), mirror);
  return mirror;
}

export interface VbLinks {
  /** Главная кнопка: вход, который у человека сработал последним. */
  url: string;
  /** Вторая кнопка — другой вход; нет второго входа или это МАКС — undefined. */
  other?: { text: string; url: string };
}

/** Адреса кнопок ВИШБанка для человека. undefined — нет HTTPS-адреса, кнопки не будет. */
export function vbLinks(deps: VbUrlDeps & { repo?: Pick<MetaRepo, "getMeta"> }, uid?: number): VbLinks | undefined {
  const main = vbAppUrl(deps);
  if (!main) return undefined;
  const alt = vbAltUrl(deps);
  if (!alt || (uid !== undefined && isMaxChat(uid))) return { url: main };
  return vbMirrorOf(deps.repo, uid) === "alt"
    ? { url: alt, other: { text: VB_ALT_LABEL.main, url: main } }
    : { url: main, other: { text: VB_ALT_LABEL.alt, url: alt } };
}
