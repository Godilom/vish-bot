/** Выбор сервиса ИИ по AI_API: Claude (по умолчанию) или OpenAI-совместимый. */
import { Claude, type AiClient } from "./claude.js";
import type { Config } from "./config.js";
import { OpenAICompat } from "./openai.js";

export function createAi(cfg: Config): AiClient {
  return cfg.api === "openai" ? new OpenAICompat(cfg) : new Claude(cfg);
}
