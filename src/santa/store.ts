/**
 * Данные Тайного Санты: участники, кто кому дарит, список «у кого ключ от
 * И-105», бюджет и место вручения. Отдельный класс поверх той же базы, чтобы
 * не раздувать Repo (см. docs/TECH_DEBT.md).
 */
import type { Db } from "../db/index.js";
import { MAX_UID_BASE } from "../max/store.js";

export interface SantaPlayer {
  userId: number;
  name: string;
  wishes: string | null;
  /** Регистрация закончена: в жеребьёвке участвуют только такие. */
  done: boolean;
  /** Кому дарит (id человека в боте); null — пока никому. */
  recipientId: number | null;
  /** Когда закончил регистрацию (или начал, если ещё не закончил), ISO. */
  registeredAt: string;
  /** Через какого бота записывался в последний раз: туда ему и пишем (решение 157). */
  via: SantaVia;
  /**
   * Чей итог жеребьёвки уже дошёл до человека через Санта-бота (решение 185):
   * id подопечного из того сообщения. Не равен recipientId — итог ещё не
   * пришёл (не запускал Санта-бота) или подопечный поменялся.
   */
  toldRecipientId: number | null;
}

/** Что бот ждёт от человека текстом. */
export type SantaInput = "name" | "wishes";

/** ВИШ бот (и МАКС через его мост) или отдельный бот «Тайный Санта». */
export type SantaVia = "vish" | "santa";

export interface SantaKeyHolder {
  id: number;
  name: string;
  username: string | null;
}

interface PlayerRow {
  user_id: number;
  name: string;
  wishes: string | null;
  done: number;
  recipient_id: number | null;
  registered_at: string;
  via: string;
  told_recipient: number | null;
}

const toPlayer = (r: PlayerRow): SantaPlayer => ({ userId: r.user_id, name: r.name, wishes: r.wishes, done: !!r.done, recipientId: r.recipient_id, registeredAt: r.registered_at, via: r.via === "santa" ? "santa" : "vish", toldRecipientId: r.told_recipient ?? null });

/** Пара есть, а итог про неё до человека ещё не дошёл (решение 185). */
export const resultPending = (p: SantaPlayer): boolean => p.done && p.recipientId != null && p.toldRecipientId !== p.recipientId;

const META_MONEY = "santa_money";
const META_PLACE = "santa_place";

export class SantaStore {
  constructor(private readonly db: Db) {}

  player(userId: number): SantaPlayer | null {
    const r = this.db.prepare("SELECT * FROM santa_players WHERE user_id = ?").get(userId) as PlayerRow | undefined;
    return r ? toPlayer(r) : null;
  }

  /** Все, кто начал регистрацию: сначала закончившие, по времени записи. */
  players(): SantaPlayer[] {
    return (this.db.prepare("SELECT * FROM santa_players ORDER BY done DESC, registered_at, user_id").all() as PlayerRow[]).map(toPlayer);
  }

  /** Кто дарит этому человеку. */
  santaOf(userId: number): SantaPlayer | null {
    const r = this.db.prepare("SELECT * FROM santa_players WHERE recipient_id = ?").get(userId) as PlayerRow | undefined;
    return r ? toPlayer(r) : null;
  }

  setName(userId: number, name: string, via: SantaVia = "vish"): void {
    this.db
      .prepare("INSERT INTO santa_players (user_id, name, registered_at, via) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, via = excluded.via")
      .run(userId, name, new Date().toISOString(), via);
  }

  setWishes(userId: number, wishes: string, via: SantaVia = "vish"): void {
    this.db.prepare("UPDATE santa_players SET wishes = ?, via = ? WHERE user_id = ?").run(wishes, via, userId);
  }

  /** Регистрация закончена; время записи — сейчас (первый раз). */
  finish(userId: number): boolean {
    return this.db.prepare("UPDATE santa_players SET done = 1, registered_at = ? WHERE user_id = ? AND done = 0").run(new Date().toISOString(), userId).changes > 0;
  }

  /** Убрать человека из игры. Кто ему дарил — остаётся без подопечного (ответ — его id). */
  remove(userId: number): { santaId: number | null } {
    let santaId: number | null = null;
    this.db.transaction(() => {
      santaId = this.santaOf(userId)?.userId ?? null;
      this.db.prepare("UPDATE santa_players SET recipient_id = NULL WHERE recipient_id = ?").run(userId);
      this.db.prepare("DELETE FROM santa_players WHERE user_id = ?").run(userId);
      this.db.prepare("DELETE FROM santa_input WHERE user_id = ?").run(userId);
    })();
    return { santaId };
  }

  assigned(): Map<number, number> {
    const rows = this.db.prepare("SELECT user_id, recipient_id FROM santa_players WHERE done = 1 AND recipient_id IS NOT NULL").all() as Array<{ user_id: number; recipient_id: number }>;
    return new Map(rows.map((r) => [r.user_id, r.recipient_id]));
  }

  setRecipients(pairs: ReadonlyMap<number, number>): void {
    const st = this.db.prepare("UPDATE santa_players SET recipient_id = ? WHERE user_id = ?");
    this.db.transaction(() => {
      for (const [giver, to] of pairs) st.run(to, giver);
    })();
  }

  /** Итог про этого подопечного дошёл до человека (решение 185). */
  markTold(userId: number, recipientId: number): void {
    this.db.prepare("UPDATE santa_players SET told_recipient = ? WHERE user_id = ?").run(recipientId, userId);
  }

  /** Кому итог жеребьёвки ещё не дошёл: пара есть, а сообщение про неё — нет. */
  pendingResults(): SantaPlayer[] {
    return this.players().filter(resultPending);
  }

  /** Человек из МАКС (uid моста): Санта-бот в Telegram ему не напишет. */
  isMax(userId: number): boolean {
    if (userId > MAX_UID_BASE) return true;
    return !!this.db.prepare("SELECT 1 FROM max_users WHERE uid = ?").get(userId);
  }

  // ---------- что бот ждёт от человека (решение 158) ----------
  /** Ждём ФИО или пожелания до until (переживает перезапуск бота). */
  setAwaiting(userId: number, kind: SantaInput, ttlMs: number): void {
    const until = new Date(Date.now() + ttlMs).toISOString();
    this.db.prepare("INSERT INTO santa_input (user_id, kind, until) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET kind = excluded.kind, until = excluded.until, draft = NULL").run(userId, kind, until);
  }

  /** Что ждём сейчас; срок вышел — null (запись остаётся для подстраховки в поиске). */
  awaiting(userId: number): SantaInput | null {
    const r = this.inputRow(userId);
    return r && r.until > new Date().toISOString() ? r.kind : null;
  }

  /** Что ждали последним, даже если срок вышел или ожидание сняли кнопкой меню. */
  lastAsked(userId: number): SantaInput | null {
    return this.inputRow(userId)?.kind ?? null;
  }

  /** Перестать ждать: человек ушёл в другой раздел. Что спрашивали — помним для подстраховки. */
  stopAwaiting(userId: number): void {
    this.db.prepare("UPDATE santa_input SET until = '' WHERE user_id = ?").run(userId);
  }

  /** Регистрация закончена — подстраховка больше не нужна. */
  forgetInput(userId: number): void {
    this.db.prepare("DELETE FROM santa_input WHERE user_id = ?").run(userId);
  }

  setDraft(userId: number, text: string): void {
    this.db.prepare("UPDATE santa_input SET draft = ? WHERE user_id = ?").run(text, userId);
  }

  draft(userId: number): string | null {
    return (this.db.prepare("SELECT draft FROM santa_input WHERE user_id = ?").get(userId) as { draft: string | null } | undefined)?.draft ?? null;
  }

  private inputRow(userId: number): { kind: SantaInput; until: string } | null {
    const r = this.db.prepare("SELECT kind, until FROM santa_input WHERE user_id = ?").get(userId) as { kind: string; until: string } | undefined;
    if (!r || (r.kind !== "name" && r.kind !== "wishes")) return null;
    return { kind: r.kind, until: r.until };
  }

  // ---------- бюджет и место ----------
  money(): number | null {
    const v = this.getMeta(META_MONEY);
    return v ? Number(v) : null;
  }

  setMoney(rub: number): void {
    this.setMeta(META_MONEY, String(rub));
  }

  place(): string | null {
    return this.getMeta(META_PLACE);
  }

  setPlace(text: string): void {
    this.setMeta(META_PLACE, text);
  }

  private getMeta(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---------- у кого ключ от И-105 ----------
  keyHolders(): SantaKeyHolder[] {
    return this.db.prepare("SELECT id, name, username FROM santa_keys ORDER BY id").all() as SantaKeyHolder[];
  }

  addKeyHolder(name: string, username: string | null): number {
    return this.db.prepare("INSERT INTO santa_keys (name, username, created_at) VALUES (?, ?, ?)").run(name, username, new Date().toISOString()).lastInsertRowid;
  }

  removeKeyHolder(id: number): boolean {
    return this.db.prepare("DELETE FROM santa_keys WHERE id = ?").run(id).changes > 0;
  }
}
