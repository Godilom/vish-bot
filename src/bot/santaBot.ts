/**
 * Отдельный бот «Тайный Санта» (решение 157) — вторая точка входа в ту же
 * Санта-систему. Работает в процессе ВИШ бота со своим токеном
 * (SANTA_BOT_TOKEN): те же обработчики src/bot/santa.ts, та же база. Связи
 * между ботами нет и не нужно: Telegram даёт человеку один id во всех ботах,
 * поэтому записался ли он здесь или в ВИШ боте — это одна строка santa_players.
 * Итог жеребьёвки приходит только отсюда (решение 185): кто этого бота ещё не
 * запускал, получает итог первым же ответом на /start (или любое сообщение).
 *
 * Человек из Санта-бота не становится пользователем ВИШ бота: в users его не
 * пишем (peekUser), в рассылки и статистику ВИШ бота он не попадает. Писать
 * ему Санта будет через этого бота (santa_players.via, notifyPlayer).
 */
import { Bot, GrammyError, HttpError } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import type { BotContext, Deps } from "./context.js";
import { clearPending, takePending } from "./context.js";
import { deliverPendingResult, openHome, santaHandlers, stopSantaInput } from "./santa.js";
import { logger } from "../logger.js";

/** Команды Санты для админа — те же, что в ВИШ боте, кроме /santa_menu (это меню ВИШ бота). */
export const SANTA_ADMIN_COMMANDS = [
  { command: "stata_santa", description: "Участники, пары, жеребьёвка" },
  { command: "money", description: "Бюджет подарка (/money 500)" },
  { command: "mesto", description: "Где и когда дарим" },
  { command: "add", description: "У кого ключ от И-105 (/add ФИО, @ник)" },
  { command: "santa_del", description: "Убрать участника (/santa_del 3)" },
];

export function createSantaBot(deps: Deps, token: string): Bot<BotContext> {
  const bot = new Bot<BotContext>(token);
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));

  bot.use(async (ctx, next) => {
    ctx.deps = deps;
    ctx.santaBot = true;
    const from = ctx.from;
    // Только личка живого человека: в группах Санта молчит.
    if (!from || from.is_bot || (ctx.chat && ctx.chat.type !== "private")) return;
    // Знакомый ВИШ боту человек — его запись (ФИО из режима преподавателя,
    // «анонимность»); незнакомый — временная, в базу не попадает.
    ctx.user = deps.repo.peekUser(from.id, from.username ?? null, from.first_name ?? null);
    ctx.isAdmin = deps.config.ADMIN_IDS.includes(from.id);
    await next();
  });

  // Команда посреди ввода ФИО или пожеланий — человек передумал: ожидание снимаем.
  bot.on("message:text", async (ctx, next) => {
    if (ctx.msg.text.startsWith("/")) {
      const p = takePending(deps, ctx.user.id);
      if (p?.kind === "santa-name" || p?.kind === "santa-wishes") clearPending(deps, ctx.user.id);
      stopSantaInput(deps, ctx.user.id);
    }
    await next();
  });

  // Итог жеребьёвки не дошёл (бота не запускали) — присылаем первым делом.
  // На /start итог и есть ответ: главный экран следом не нужен.
  bot.use(async (ctx, next) => {
    const start = !!ctx.msg?.text && /^\/start(?:@\w+)?(?:\s|$)/.test(ctx.msg.text);
    if ((await deliverPendingResult(ctx)) && start) return;
    await next();
  });

  bot.command("start", openHome);
  bot.use(santaHandlers);
  // Всё остальное (текст без ожидания, стикер, фото) — главный экран Санты.
  bot.on("message", openHome);

  bot.catch((err) => {
    const e = err.error;
    const what = e instanceof GrammyError ? `${e.error_code} ${e.description}` : e instanceof HttpError ? "network" : String(e).slice(0, 200);
    logger.warn({ err: what, update: err.ctx.update.update_id }, "santa bot: update failed");
  });
  return bot;
}

export async function registerSantaCommands(bot: Bot<BotContext>, adminIds: readonly number[]): Promise<void> {
  const common = [
    { command: "start", description: "🎅 Тайный Санта ВИШ" },
    { command: "santa", description: "Моя регистрация и подопечный" },
  ];
  await bot.api.setMyCommands(common);
  for (const id of adminIds) {
    try {
      await bot.api.setMyCommands([...common, ...SANTA_ADMIN_COMMANDS], { scope: { type: "chat", chat_id: id } });
    } catch (err) {
      logger.debug({ err: String(err), id }, "santa bot: admin commands not set (no chat yet?)");
    }
  }
}
