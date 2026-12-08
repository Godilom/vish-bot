/**
 * Короткая память разговора — в оперативной памяти процесса: после перезапуска
 * она обнуляется, хранить переписку на диске не нужно.
 * Суточные счётчики (на человека и общий) сохраняются в маленький JSON-файл:
 * иначе каждый рестарт или деплой выдавал бы всем новый лимит.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface Turn {
  user: string;
  assistant: string;
}

interface Dialog {
  turns: Turn[];
  lastAt: number;
}

export class History {
  private readonly dialogs = new Map<number, Dialog>();

  constructor(
    private readonly maxTurns: number,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Последние пары «вопрос — ответ» этого чата; устаревший разговор забывается. */
  get(chatId: number): Turn[] {
    const d = this.dialogs.get(chatId);
    if (!d) return [];
    if (this.now() - d.lastAt > this.ttlMs) {
      this.dialogs.delete(chatId);
      return [];
    }
    return d.turns;
  }

  add(chatId: number, turn: Turn): void {
    if (this.maxTurns === 0) return;
    const turns = [...this.get(chatId), turn].slice(-this.maxTurns);
    this.dialogs.set(chatId, { turns, lastAt: this.now() });
  }

  reset(chatId: number): void {
    this.dialogs.delete(chatId);
  }

  /** Убирает старые разговоры, чтобы память процесса не росла. */
  sweep(): void {
    const t = this.now();
    for (const [id, d] of this.dialogs) if (t - d.lastAt > this.ttlMs) this.dialogs.delete(id);
  }
}

/** Дата по Москве: лимит обновляется в полночь по Москве. */
export function moscowDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(new Date(ms));
}

export interface DayUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageOptions {
  /** Сколько файлов в сутки одному человеку. */
  dailyFileLimit?: number;
  /** Сколько ответов в сутки всем вместе (без админов). 0 — без общего потолка. */
  dailyGlobalLimit?: number;
  /** Куда сохранять счётчики дня; пусто — только в памяти (тесты). */
  file?: string;
}

interface UsageSnapshot {
  day: string;
  perUser: Array<[number, number]>;
  perUserFiles: Array<[number, number]>;
  total: DayUsage;
  /** Ответы не-админам: по ним считается общий потолок. */
  publicRequests?: number;
}

export class Usage {
  private day = "";
  private readonly perUser = new Map<number, number>();
  private readonly perUserFiles = new Map<number, number>();
  private total: DayUsage = { requests: 0, inputTokens: 0, outputTokens: 0 };
  private publicRequests = 0;
  private readonly dailyFileLimit: number;
  private readonly dailyGlobalLimit: number;
  private readonly file: string;

  constructor(
    private readonly dailyLimit: number,
    private readonly now: () => number = Date.now,
    opts: UsageOptions | number = {},
  ) {
    const o = typeof opts === "number" ? { dailyFileLimit: opts } : opts;
    this.dailyFileLimit = o.dailyFileLimit ?? 0;
    this.dailyGlobalLimit = o.dailyGlobalLimit ?? 0;
    this.file = o.file ?? "";
    this.load();
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8")) as UsageSnapshot;
      if (s.day !== moscowDay(this.now())) return;
      this.day = s.day;
      for (const [k, v] of s.perUser ?? []) this.perUser.set(Number(k), Number(v) || 0);
      for (const [k, v] of s.perUserFiles ?? []) this.perUserFiles.set(Number(k), Number(v) || 0);
      this.total = { requests: Number(s.total?.requests) || 0, inputTokens: Number(s.total?.inputTokens) || 0, outputTokens: Number(s.total?.outputTokens) || 0 };
      this.publicRequests = Number(s.publicRequests ?? s.total?.requests) || 0;
    } catch {
      /* битый файл — начинаем день с нуля */
    }
  }

  private save(): void {
    if (!this.file) return;
    const snap: UsageSnapshot = { day: this.day, perUser: [...this.perUser], perUserFiles: [...this.perUserFiles], total: this.total, publicRequests: this.publicRequests };
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(snap));
      renameSync(tmp, this.file);
    } catch {
      /* диск недоступен — счётчики живут в памяти, бот работает */
    }
  }

  private roll(): void {
    const d = moscowDay(this.now());
    if (d !== this.day) {
      this.day = d;
      this.perUser.clear();
      this.perUserFiles.clear();
      this.total = { requests: 0, inputTokens: 0, outputTokens: 0 };
      this.publicRequests = 0;
    }
  }

  /** Сколько сообщений человеку осталось сегодня (Infinity — без лимита). */
  left(userId: number, unlimited = false): number {
    this.roll();
    if (unlimited || this.dailyLimit === 0) return Infinity;
    return Math.max(0, this.dailyLimit - (this.perUser.get(userId) ?? 0));
  }

  /** Сколько ответов осталось сегодня всем вместе (Infinity — без общего потолка). Админам не мешает. */
  globalLeft(unlimited = false): number {
    this.roll();
    if (unlimited || this.dailyGlobalLimit === 0) return Infinity;
    return Math.max(0, this.dailyGlobalLimit - this.publicRequests);
  }

  /** Сколько файлов человеку осталось сегодня (Infinity — без лимита). */
  filesLeft(userId: number, unlimited = false): number {
    this.roll();
    if (unlimited) return Infinity;
    return Math.max(0, this.dailyFileLimit - (this.perUserFiles.get(userId) ?? 0));
  }

  record(userId: number, inputTokens: number, outputTokens: number, file = false, admin = false): void {
    this.roll();
    this.perUser.set(userId, (this.perUser.get(userId) ?? 0) + 1);
    if (file) this.perUserFiles.set(userId, (this.perUserFiles.get(userId) ?? 0) + 1);
    this.total.requests += 1;
    this.total.inputTokens += inputTokens;
    this.total.outputTokens += outputTokens;
    if (!admin) this.publicRequests += 1;
    this.save();
  }

  today(): DayUsage & { day: string; users: number; globalLimit: number } {
    this.roll();
    return { ...this.total, day: this.day, users: this.perUser.size, globalLimit: this.dailyGlobalLimit };
  }
}
