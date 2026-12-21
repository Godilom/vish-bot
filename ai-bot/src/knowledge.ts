/**
 * Знания ВИШбота в ВИШ AI (решение 192): преподаватели и база «вопрос → ответ»
 * болталки. ВИШбот отдаёт их по закрытому адресу (AI_KNOWLEDGE_URL с ключом
 * AI_KNOWLEDGE_KEY), бот забирает раз в AI_KNOWLEDGE_EVERY_MIN минут и кладёт
 * в системный промпт. Расписания там нет и не будет.
 *
 * Последняя удачная копия лежит в файле рядом с ботом: если ВИШбот
 * перезапускается или лежит, ВИШ AI отвечает по ней, а не без знаний.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface KnowledgeTeacher {
  name: string;
  position: string | null;
  degree: string | null;
}

export interface KnowledgeQa {
  questions: string[];
  answer: string;
  hint: string | null;
}

export interface KnowledgeData {
  updatedAt: string;
  teachers: KnowledgeTeacher[];
  qa: KnowledgeQa[];
}

/** Сколько текста каждой части класть в промпт: остальное отрезается. */
export const TEACHERS_PROMPT_CHARS = 12_000;
export const QA_PROMPT_CHARS = 24_000;

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/** Проверка ответа ВИШбота: лишнее отбрасывается, кривое — тоже. */
export function parseKnowledge(raw: unknown): KnowledgeData | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.teachers) || !Array.isArray(r.qa)) return null;
  const teachers: KnowledgeTeacher[] = [];
  for (const t of r.teachers as unknown[]) {
    const o = (t ?? {}) as Record<string, unknown>;
    const name = str(o.name, 120);
    if (name) teachers.push({ name, position: str(o.position, 120), degree: str(o.degree, 120) });
  }
  const qa: KnowledgeQa[] = [];
  for (const e of r.qa as unknown[]) {
    const o = (e ?? {}) as Record<string, unknown>;
    const questions = Array.isArray(o.questions) ? (o.questions as unknown[]).map((q) => str(q, 300)).filter((q): q is string => Boolean(q)) : [];
    const answer = str(o.answer, 2000);
    if (questions.length && answer) qa.push({ questions, answer, hint: str(o.hint, 300) });
  }
  return { updatedAt: str(r.updatedAt, 40) ?? "", teachers, qa };
}

/** Знания → блок системного промпта; null — знаний нет. */
export function knowledgeBlock(k: KnowledgeData | null): string | null {
  if (!k || (!k.teachers.length && !k.qa.length)) return null;
  const parts = [
    "Справка ВИШ. Пользуйся ею, когда вопрос по теме; не пересказывай её целиком. Кто что ведёт, у каких групп и когда, ты не знаешь — это расписание.",
  ];
  if (k.teachers.length) {
    const lines: string[] = [];
    let size = 0;
    for (const t of k.teachers) {
      const line = [t.name, t.position, t.degree].filter(Boolean).join(", ");
      if (size + line.length > TEACHERS_PROMPT_CHARS) break;
      lines.push(line);
      size += line.length + 1;
    }
    parts.push(`Преподаватели (ФИО, должность, степень):\n${lines.join("\n")}`);
  }
  if (k.qa.length) {
    const items: string[] = [];
    let size = 0;
    for (const e of k.qa) {
      const item = `В: ${e.questions.join(" | ")}\nО: ${e.answer}${e.hint ? `\n(как отвечать: ${e.hint})` : ""}`;
      if (size + item.length > QA_PROMPT_CHARS) break;
      items.push(item);
      size += item.length + 2;
    }
    parts.push(
      "Заготовленные ответы админа (В — вопрос и его варианты, О — ответ). Если вопрос про то же самое, даже другими словами, отвечай заготовкой: дословно, если так велит подсказка, иначе близко к тексту.\n\n" +
        items.join("\n\n"),
    );
  }
  return parts.join("\n\n");
}

export interface KnowledgeOptions {
  url: string;
  key: string;
  file: string;
  everyMs: number;
  fetchImpl?: typeof fetch;
  log?: (event: string, data?: Record<string, number | string | boolean>) => void;
}

export class Knowledge {
  private data: KnowledgeData | null = null;
  private block: string | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: KnowledgeOptions) {
    // Копия с прошлого запуска: знания есть сразу, ещё до первого запроса.
    try {
      if (existsSync(opts.file)) this.set(parseKnowledge(JSON.parse(readFileSync(opts.file, "utf8"))));
    } catch {
      // Битый файл — просто ждём свежих знаний.
    }
  }

  /** Блок для промпта; null — знаний нет. */
  text(): string | null {
    return this.block;
  }

  stats(): { teachers: number; qa: number; updatedAt: string | null } {
    return { teachers: this.data?.teachers.length ?? 0, qa: this.data?.qa.length ?? 0, updatedAt: this.data?.updatedAt || null };
  }

  private set(k: KnowledgeData | null): void {
    if (!k) return;
    this.data = k;
    this.block = knowledgeBlock(k);
  }

  /** Один запрос к ВИШботу. Неудача не стирает прошлые знания. В лог — только код и числа. */
  async refresh(): Promise<boolean> {
    const log = this.opts.log ?? (() => {});
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(this.opts.url, {
        headers: { Authorization: `Bearer ${this.opts.key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        log("knowledge_error", { status: res.status });
        return false;
      }
      const k = parseKnowledge(await res.json());
      if (!k) {
        log("knowledge_error", { status: 0, bad: true });
        return false;
      }
      this.set(k);
      try {
        writeFileSync(`${this.opts.file}.tmp`, JSON.stringify(k));
        renameSync(`${this.opts.file}.tmp`, this.opts.file);
      } catch {
        log("knowledge_save_error");
      }
      log("knowledge", { teachers: k.teachers.length, qa: k.qa.length });
      return true;
    } catch {
      log("knowledge_error", { status: 0 });
      return false;
    }
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.opts.everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
