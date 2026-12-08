import { Agent, ProxyAgent, type Dispatcher, fetch as undiciFetch } from "undici";
import { PORTAL_CA_CERTS } from "./certs.js";
import { sleep } from "../time.js";
import { logger } from "../logger.js";

export interface PortalHttpOptions {
  /** Skip TLS verification (development behind an intercepting proxy only). */
  insecureTls?: boolean;
  /** Honour HTTPS_PROXY (development sandboxes). */
  proxyUrl?: string;
  /** Minimum gap between two requests, to be polite to the portal. */
  minGapMs?: number;
  timeoutMs?: number;
  userAgent?: string;
}

export interface HttpResponse {
  status: number;
  body: string;
  /** Тело как байты — только для запросов с binary: true (фото). */
  bytes?: Buffer;
  contentType?: string;
  location?: string;
  url: string;
}

export class PortalHttpError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PortalHttpError";
  }
}

/**
 * Портал недоступен по сети (не отвечает, рвёт соединение, DNS), и бот это уже
 * знает: запрос не ушёл, ответ — сразу. Иначе каждая кнопка ждала бы в общей
 * очереди по три попытки с таймаутами, пока бот «молчит» минутами.
 */
export class PortalUnavailableError extends Error {
  constructor(
    message: string,
    /** До какого времени (мс) бот не ходит на портал. */
    readonly until: number,
  ) {
    super(message);
    this.name = "PortalUnavailableError";
  }
}

/** Ошибка сети, а не ответ портала: fetch failed, таймаут, обрыв. */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof PortalUnavailableError) return true;
  if (err instanceof PortalHttpError) return false;
  const name = (err as { name?: string } | null)?.name;
  return err instanceof TypeError || name === "TimeoutError" || name === "AbortError" || name === "ConnectTimeoutError" || name === "SocketError";
}

/** Код причины из undici (ECONNREFUSED, ETIMEDOUT, ENOTFOUND, UND_ERR_CONNECT_TIMEOUT…), если есть. */
export function networkCause(err: unknown): string | null {
  let e: unknown = err;
  for (let i = 0; i < 4 && e; i++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code) return code;
    const name = (e as { name?: unknown }).name;
    if (i > 0 && typeof name === "string" && name !== "Error" && name !== "TypeError") return name;
    e = (e as { cause?: unknown }).cause;
  }
  if ((err as { name?: string } | null)?.name === "TimeoutError") return "таймаут";
  return null;
}

/**
 * Ошибка портала человеческими словами — для админа (опрос, /health): по ней
 * видно, лёг ли портал (сеть) или он ответил, а сломалось у нас.
 */
export function describePortalError(err: unknown): string {
  if (err instanceof PortalUnavailableError) return `портал недоступен по сети, бот не ходит туда до ${new Date(err.until).toLocaleTimeString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" })} МСК (${err.message})`;
  if (isNetworkError(err)) {
    const cause = networkCause(err);
    return `портал недоступен по сети${cause ? ` (${cause})` : ""}: это не ошибка бота, опрос повторится сам`;
  }
  if (err instanceof PortalHttpError && err.status) return `портал ответил ошибкой HTTP ${err.status}`;
  return String(err);
}

/** Пауза после первой сетевой неудачи; каждая следующая подряд — вдвое дольше, до 10 минут. */
const OUTAGE_BASE_MS = 60_000;
const OUTAGE_MAX_MS = 10 * 60_000;

/**
 * Small cookie-aware HTTP client: sequential, rate-limited, with retries.
 * Redirects are not followed automatically so the caller can observe 302s
 * (the portal signals login success with a redirect).
 */
export class PortalHttp {
  private readonly cookies = new Map<string, string>();
  private readonly dispatcher: Dispatcher;
  /** Чужие хосты (фото на CDN после редиректа): обычные корневые сертификаты, не приколотые к порталу. */
  private readonly foreignDispatcher: Dispatcher;
  private readonly minGapMs: number;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private lastRequestAt = 0;
  private queue: Promise<unknown> = Promise.resolve();
  requestCount = 0;
  /** Портал лежит по сети: до этого времени запросы не уходят (см. PortalUnavailableError). */
  private downUntil = 0;
  private downStreak = 0;
  private downReason = "";
  /** С какого времени портал не отвечает (для /health); null — отвечает. */
  downSince: number | null = null;

  constructor(opts: PortalHttpOptions = {}) {
    const tls = opts.insecureTls ? { rejectUnauthorized: false } : { ca: PORTAL_CA_CERTS };
    this.dispatcher = opts.proxyUrl
      ? new ProxyAgent({ uri: opts.proxyUrl, requestTls: tls, connectTimeout: 15_000 })
      : new Agent({ connect: { ...tls, timeout: 15_000 } });
    this.foreignDispatcher = opts.proxyUrl ? new ProxyAgent({ uri: opts.proxyUrl, connectTimeout: 15_000 }) : new Agent({ connect: { timeout: 15_000 } });
    this.minGapMs = opts.minGapMs ?? 900;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.userAgent = opts.userAgent ?? "vish-bot/0.1 (+telegram schedule bot; contact via bot admin)";
    if (opts.insecureTls) logger.warn("portal TLS verification is DISABLED (PORTAL_TLS_INSECURE)");
  }

  clearCookies(): void {
    this.cookies.clear();
  }

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private storeCookies(headers: Headers): void {
    const raw = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    for (const c of raw) {
      const m = /^([^=]+)=([^;]*)/.exec(c);
      if (m) this.cookies.set(m[1]!.trim(), m[2]!);
    }
  }

  get(url: string): Promise<HttpResponse> {
    return this.request(url, { method: "GET" });
  }

  /** GET, который возвращает байты (фото преподавателя), а не текст. */
  /**
   * Бинарный GET, который идёт за редиректами. Портал на фото преподавателя
   * отвечает 302 (на картинку или на страницу входа), а сам fetch у нас с
   * redirect: "manual" — без этого фото просто не приходило.
   */
  async getBytesFollow(url: string, maxBytes = 5 * 1024 * 1024, homeHost = new URL(url).host): Promise<{ status: number; bytes: Buffer; contentType: string } | null> {
    let current = url;
    const home = homeHost;
    // Кука сессии портала уходит с каждым запросом. Редирект может увести на
    // чужой хост (CDN или открытый редирект) — туда идём уже без куки, и
    // Set-Cookie оттуда в банку не кладём. Хост сравниваем с порталом, а не с
    // первым адресом: фото может сразу лежать на чужом хосте.
    let anonymous = new URL(url).host !== home;
    for (let i = 0; i < 4; i++) {
      const res = await this.request(current, { method: "GET", binary: true, maxBytes, anonymous });
      if (res.status >= 300 && res.status < 400 && res.location) {
        current = new URL(res.location, current).toString();
        anonymous = anonymous || new URL(current).host !== home;
        continue;
      }
      if (res.status !== 200 || !res.bytes) return null;
      return { status: res.status, bytes: res.bytes, contentType: res.contentType ?? "application/octet-stream" };
    }
    return null;
  }

  post(url: string, form: Record<string, string>): Promise<HttpResponse> {
    return this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
  }

  /** GET that follows same-origin redirects (max 5). */
  async getFollow(url: string): Promise<HttpResponse> {
    let current = url;
    const origin = new URL(url).origin;
    for (let i = 0; i < 5; i++) {
      const res = await this.get(current);
      if (res.status >= 300 && res.status < 400 && res.location) {
        current = new URL(res.location, current).toString();
        // Кука сессии (под учёткой) не должна уйти на чужой хост или по http.
        if (new URL(current).origin !== origin) throw new PortalHttpError(`Redirect off the portal: ${new URL(current).origin}`);
        continue;
      }
      return res;
    }
    throw new PortalHttpError(`Too many redirects for ${url}`);
  }

  /** POST that follows a redirect with GET (portal pattern: POST form -> 302 -> page). */
  async postFollow(url: string, form: Record<string, string>): Promise<HttpResponse> {
    const res = await this.post(url, form);
    if (res.status >= 300 && res.status < 400 && res.location) {
      return this.getFollow(new URL(res.location, url).toString());
    }
    return res;
  }

  /** Портал сейчас считается лежащим: запросы отвечают сразу, без сети. */
  unavailable(now = Date.now()): PortalUnavailableError | null {
    return now < this.downUntil ? new PortalUnavailableError(this.downReason || "нет ответа", this.downUntil) : null;
  }

  private markDown(err: unknown): void {
    const now = Date.now();
    this.downStreak++;
    this.downSince ??= now;
    this.downReason = networkCause(err) ?? String(err).slice(0, 80);
    this.downUntil = now + Math.min(OUTAGE_BASE_MS * 2 ** (this.downStreak - 1), OUTAGE_MAX_MS);
    logger.warn({ streak: this.downStreak, pauseS: Math.round((this.downUntil - now) / 1000), cause: this.downReason }, "portal unreachable: pausing requests");
  }

  private markUp(): void {
    if (this.downSince != null) logger.info({ downS: Math.round((Date.now() - this.downSince) / 1000) }, "portal reachable again");
    this.downStreak = 0;
    this.downUntil = 0;
    this.downSince = null;
    this.downReason = "";
  }

  private request(url: string, init: { method: string; headers?: Record<string, string>; body?: string; binary?: boolean; maxBytes?: number; anonymous?: boolean }): Promise<HttpResponse> {
    // Портал уже признан лежащим — не встаём в очередь (её держат такие же
    // безнадёжные запросы опроса), а отвечаем сразу.
    const down = this.unavailable();
    if (down) return Promise.reject(down);
    const run = async (): Promise<HttpResponse> => {
      // Пока ждали своей очереди, портал могли признать лежащим.
      const downNow = this.unavailable();
      if (downNow) throw downNow;
      const wait = this.lastRequestAt + this.minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      // После паузы проверяем портал одной попыткой: лежит — пауза длиннее.
      const attempts = this.downStreak > 0 ? 1 : 3;
      let lastError: unknown;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        this.lastRequestAt = Date.now();
        this.requestCount++;
        try {
          const res = await undiciFetch(url, {
            method: init.method,
            headers: {
              ...(init.headers ?? {}),
              ...(init.anonymous ? {} : { Cookie: this.cookieHeader() }),
              "User-Agent": this.userAgent,
              "Accept-Language": "ru,en;q=0.5",
            },
            body: init.body,
            redirect: "manual",
            dispatcher: init.anonymous ? this.foreignDispatcher : this.dispatcher,
            signal: AbortSignal.timeout(this.timeoutMs),
          });
          if (!init.anonymous) this.storeCookies(res.headers);
          if (res.status >= 500 || res.status === 403 || res.status === 429) {
            throw new PortalHttpError(`HTTP ${res.status} from ${url}`, res.status);
          }
          if (init.binary) {
            const limit = init.maxBytes ?? 5 * 1024 * 1024;
            // Больше предела — не качаем целиком и не отдаём обрезок: обрезанный
            // JPEG ушёл бы в Telegram битой картинкой.
            const declared = Number(res.headers.get("content-length") ?? 0);
            if (declared > limit) {
              await res.body?.cancel().catch(() => undefined);
              return { status: res.status, body: "", bytes: undefined, contentType: res.headers.get("content-type") ?? undefined, location: res.headers.get("location") ?? undefined, url };
            }
            const buf = Buffer.from(await res.arrayBuffer());
            this.markUp();
            return {
              status: res.status,
              body: "",
              bytes: buf.length > limit ? undefined : buf,
              contentType: res.headers.get("content-type") ?? undefined,
              location: res.headers.get("location") ?? undefined,
              url,
            };
          }
          const body = await res.text();
          this.markUp();
          return { status: res.status, body, location: res.headers.get("location") ?? undefined, url };
        } catch (err) {
          lastError = err;
          const status = err instanceof PortalHttpError ? err.status : undefined;
          logger.warn({ err: String(err), url, attempt }, "portal request failed");
          // 403/429 look like burst limiting on the portal: back off for longer.
          if (attempt < attempts) await sleep(status === 403 || status === 429 ? 20_000 * attempt : 1000 * attempt * attempt);
        }
      }
      // Все попытки упали по сети — портал лежит: следующие запросы ответят сразу.
      // Только сам портал: сбой чужого хоста (фото на CDN) — не повод
      // объявлять лежащим всё расписание.
      if (isNetworkError(lastError) && !init.anonymous) this.markDown(lastError);
      throw lastError instanceof Error ? lastError : new PortalHttpError(String(lastError));
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
