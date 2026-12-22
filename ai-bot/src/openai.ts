/**
 * ВИШ AI через OpenAI-совместимый сервис (AI_API=openai): OpenAI, OpenRouter,
 * прокси и свои серверы с POST {AI_BASE_URL}/chat/completions. Без SDK — на fetch,
 * чтобы не тянуть ещё одну зависимость. Интерфейс тот же, что у Claude: бот и
 * мини-приложение не знают, какой сервис отвечает.
 *
 * Чего здесь нет по сравнению с Claude: effort и AI_THINKING (у сервисов
 * разные параметры, лишний параметр часть из них отвергает). Файлы уходят как
 * картинки data: URL, PDF — частью type "file" (её понимают не все модели),
 * текстовый файл — обычным текстом.
 */
import { REFUSAL_TEXT, SYSTEM, webSystem, type AiClient, type KnowledgeText, type Reply } from "./claude.js";
import type { Config } from "./config.js";
import type { FileBlock } from "./files.js";
import type { Turn } from "./memory.js";

export const OPENAI_DEFAULT_URL = "https://api.openai.com/v1";
const TIMEOUT_MS = 180_000;

type Part =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { filename: string; file_data: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | Part[];
}

/** Блок файла в формате Claude → часть сообщения Chat Completions. */
export function fileToPart(block: FileBlock): Part {
  if (block.type === "image") {
    const src = block.source;
    if (src.type === "base64") return { type: "image_url", image_url: { url: `data:${src.media_type};base64,${src.data}` } };
    if (src.type === "url") return { type: "image_url", image_url: { url: src.url } };
    return { type: "text", text: "[картинка]" };
  }
  const src = block.source;
  if (src.type === "text") {
    const title = block.title ? `Файл «${block.title}»` : "Файл";
    return { type: "text", text: `${title}:\n${src.data}` };
  }
  if (src.type === "base64") return { type: "file", file: { filename: "file.pdf", file_data: `data:${src.media_type};base64,${src.data}` } };
  return { type: "text", text: "[файл]" };
}

export function buildChatMessages(system: string, history: Turn[], question: string, files: FileBlock[] = []): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: system }];
  for (const t of history) out.push({ role: "user", content: t.user }, { role: "assistant", content: t.assistant });
  out.push({ role: "user", content: files.length ? [...files.map(fileToPart), { type: "text", text: question }] : question });
  return out;
}

export function buildChatRequest(cfg: Config, system: string, history: Turn[], question: string, files: FileBlock[], stream: boolean): Record<string, unknown> {
  return {
    model: cfg.model,
    max_tokens: cfg.maxTokens,
    messages: buildChatMessages(system, history, question, files),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
}

function withKnowledge(system: string, knowledge: string | null): string {
  return knowledge ? `${system}\n\n${knowledge}` : system;
}

/** Ошибка сервиса с HTTP-кодом и телом ошибки: в лог попадают только код и метки (errors.ts). */
export class ApiStatusError extends Error {
  constructor(
    readonly status: number,
    readonly error?: unknown,
    readonly retryAfter?: number,
  ) {
    super(`AI API: HTTP ${status}`);
  }
}

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

function finish(text: string, reason: string | null | undefined, usage: Usage | undefined): Reply {
  const inputTokens = usage?.prompt_tokens ?? 0;
  const outputTokens = usage?.completion_tokens ?? 0;
  if (reason === "content_filter") return { text: REFUSAL_TEXT, inputTokens, outputTokens, cut: false, refused: true };
  return { text: text.trim(), inputTokens, outputTokens, cut: reason === "length", refused: false };
}

/** Текст из content ответа: строка или массив частей. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("");
  return "";
}

export class OpenAICompat implements AiClient {
  private readonly url: string;

  constructor(
    private readonly cfg: Config,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly knowledge: KnowledgeText = () => null,
  ) {
    this.url = `${cfg.baseUrl || OPENAI_DEFAULT_URL}/chat/completions`;
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      // Тело ошибки — короткий JSON: в нём тип (лимит частоты или деньги кончились).
      const body = await res.json().catch(() => undefined);
      const ra = res.headers.get("retry-after");
      throw new ApiStatusError(res.status, body, ra && /^\d{1,6}$/.test(ra) ? Number(ra) : undefined);
    }
    return res;
  }

  async reply(history: Turn[], question: string, files: FileBlock[] = []): Promise<Reply> {
    const res = await this.post(buildChatRequest(this.cfg, withKnowledge(SYSTEM, this.knowledge()), history, question, files, false));
    const data = (await res.json()) as { choices?: { message?: { content?: unknown }; finish_reason?: string | null }[]; usage?: Usage };
    const choice = data.choices?.[0];
    return finish(contentText(choice?.message?.content), choice?.finish_reason, data.usage);
  }

  async stream(history: Turn[], question: string, files: FileBlock[], onText: (delta: string) => void, signal?: AbortSignal): Promise<Reply> {
    let text = "";
    let reason: string | null | undefined;
    let usage: Usage | undefined;
    try {
      const res = await this.post(buildChatRequest(this.cfg, withKnowledge(webSystem(this.cfg.api), this.knowledge()), history, question, files, true), signal);
      if (!res.body) throw new ApiStatusError(0);
      const decoder = new TextDecoder();
      let buf = "";
      let done = false;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while (!done && (nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue; // комментарии и пустые строки SSE
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            done = true;
            break;
          }
          let ev: { choices?: { delta?: { content?: unknown }; finish_reason?: string | null }[]; usage?: Usage; error?: { code?: unknown } };
          try {
            ev = JSON.parse(payload);
          } catch {
            continue;
          }
          // Часть сервисов (OpenRouter) шлёт ошибку внутрь уже открытого потока.
          if (ev.error) throw new ApiStatusError(typeof ev.error.code === "number" ? ev.error.code : 0, { error: ev.error });
          if (ev.usage) usage = ev.usage;
          const choice = ev.choices?.[0];
          const delta = contentText(choice?.delta?.content);
          if (delta) {
            text += delta;
            onText(delta);
          }
          if (choice?.finish_reason) reason = choice.finish_reason;
        }
        if (done) break;
      }
    } catch (err) {
      if (signal?.aborted) return { text: text.trim(), inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0, cut: false, refused: false, aborted: true };
      throw err;
    }
    return finish(text, reason, usage);
  }
}
