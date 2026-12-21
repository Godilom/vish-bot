/**
 * Ошибки сервиса ИИ — для лога и для человека (решение 195).
 *
 * В лог идут только код и короткие машинные метки из ответа сервиса
 * (тип ошибки, её код, сколько ждать): по ним видно, лимит частоты это или
 * кончились деньги. Сам текст ошибки в лог не попадает — правило репозитория
 * «в логах только id и цифры» (метки — латиница из словаря сервиса, не текст).
 */

/** Только машинная метка: латиница, цифры, «_ . -», до 60 знаков. Иначе — ничего. */
function tag(v: unknown): string | undefined {
  return typeof v === "string" && /^[A-Za-z0-9_.-]{1,60}$/.test(v) ? v : undefined;
}

export interface ErrorInfo {
  status: number;
  /** Тип ошибки: rate_limit_error, overloaded_error, insufficient_quota… */
  type?: string;
  /** Уточнение: enforced_spend_limit_reached и т. п. */
  code?: string;
  /** Через сколько секунд сервис просит повторить. */
  retryAfter?: number;
}

/** Тело ошибки в формате Anthropic ({error:{type,details:{error_code}}}) или OpenAI ({error:{type,code}}). */
export function bodyTags(body: unknown): Pick<ErrorInfo, "type" | "code"> {
  const e = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (!e || typeof e !== "object") return {};
  const o = e as { type?: unknown; code?: unknown; details?: { error_code?: unknown } };
  const type = tag(o.type);
  const code = tag(o.details?.error_code) ?? tag(o.code);
  return { ...(type ? { type } : {}), ...(code ? { code } : {}) };
}

export function errorInfo(err: unknown): ErrorInfo {
  const e = (err ?? {}) as { status?: unknown; error?: unknown; type?: unknown; code?: unknown; headers?: { get?: (k: string) => string | null }; retryAfter?: unknown };
  const status = typeof e.status === "number" ? e.status : 0;
  const tags = bodyTags(e.error);
  const type = tags.type ?? tag(e.type);
  const code = tags.code ?? tag(e.code);
  let retryAfter: number | undefined;
  const raw = typeof e.retryAfter === "number" ? String(e.retryAfter) : e.headers?.get?.("retry-after");
  if (raw && /^\d{1,6}$/.test(raw.trim())) retryAfter = Number(raw.trim());
  return { status, ...(type ? { type } : {}), ...(code ? { code } : {}), ...(retryAfter !== undefined ? { retryAfter } : {}) };
}

export const ERROR_TEXT = "Сейчас не получается ответить. Попробуй чуть позже.";
export const BUSY_TEXT = "Сейчас к ИИ слишком много запросов. Попробуй через минуту.";

/** Что сказать человеку: на 429 — что дело в загрузке, а не в нём. */
export function userErrorText(info: ErrorInfo): string {
  return info.status === 429 || info.status === 529 || info.type === "overloaded_error" ? BUSY_TEXT : ERROR_TEXT;
}
