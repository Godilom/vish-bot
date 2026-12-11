/**
 * Рассылки в групповые чаты — из лички админа (решение 183): `/chatsubs` или
 * кнопка «📎 Рассылки в группы» на экране болталки (/chats).
 *
 * Сам бот пишет в группы без просьбы только одно: слайды вебинаров по
 * подпискам, которые сделали в самих чатах («@бот сюда слайды по физике»).
 * Здесь видно все такие подписки, по чатам и темам, и у каждого чата есть
 * переключатель «🔕 Выключить» ⇄ «🔔 Включить». Выключение тихое: в чат бот
 * ничего не пишет, подписки остаются, рассылка их просто пропускает, а новые
 * подписки в этом чате не оформляются. «🔔 Включить» возвращает как было.
 */
import { Composer, InlineKeyboard } from "grammy";
import type { BotContext, Deps } from "../context.js";
import type { SlideSub } from "../../db/repo.js";
import { clampHtml, esc } from "../../schedule/format.js";

export const chatSubsHandlers = new Composer<BotContext>();
const adminOnly = chatSubsHandlers.filter((ctx) => ctx.isAdmin);

/** Больше чатов на одном экране не показываем: кнопок станет слишком много. */
const MAX_CHATS = 20;

interface ChatSubs {
  chatId: number;
  title: string;
  muted: boolean;
  /** Подписки по темам: null — весь чат (не форум или общая тема). */
  topics: Map<number | null, SlideSub[]>;
}

/** Подписки, сгруппированные по чатам; выключенные — в конце. */
export function chatSubsList(deps: Deps): ChatSubs[] {
  const byChat = new Map<number, ChatSubs>();
  for (const s of deps.repo.slideSubs()) {
    let c = byChat.get(s.chatId);
    if (!c) {
      c = { chatId: s.chatId, title: deps.repo.chatGroup(s.chatId)?.title ?? String(s.chatId), muted: deps.repo.slidesMuted(s.chatId), topics: new Map() };
      byChat.set(s.chatId, c);
    }
    const list = c.topics.get(s.threadId) ?? [];
    list.push(s);
    c.topics.set(s.threadId, list);
  }
  return [...byChat.values()].sort((a, b) => Number(a.muted) - Number(b.muted) || a.title.localeCompare(b.title, "ru"));
}

const subLabel = (s: SlideSub): string => `«${esc(s.subject)}»${s.groupTitle ? ` (${esc(s.groupTitle)})` : ""}`;

export function chatSubsScreen(deps: Deps): { text: string; kb: InlineKeyboard } {
  const chats = chatSubsList(deps);
  const kb = new InlineKeyboard();
  if (!chats.length) {
    kb.text("🔄 Обновить", "csa:show");
    return {
      text: "<b>📎 Рассылки в группы</b>\n\nСейчас бот ни в один групповой чат сам ничего не присылает. Подписать чат на слайды можно только в самом чате: «@бот сюда слайды по физике».",
      kb,
    };
  }
  const shown = chats.slice(0, MAX_CHATS);
  const blocks = shown.map((c) => {
    const head = `${c.muted ? "🔕" : "✅"} <b>${esc(c.title)}</b>${c.muted ? " · выключено" : ""}`;
    const topics = [...c.topics.entries()].map(([thread, subs]) => `  • ${thread == null ? "весь чат" : `тема №${thread}`}: ${subs.map(subLabel).join(", ")}`);
    return [head, ...topics].join("\n");
  });
  for (const c of shown) kb.text(`${c.muted ? "🔔 Включить" : "🔕 Выключить"}: ${c.title.slice(0, 36)}`, `csa:t:${c.chatId}`).row();
  kb.text("🔄 Обновить", "csa:show").text("◀️ Болталка", "chl:show");
  const text = [
    "<b>📎 Рассылки в группы</b>",
    "Сам, без просьбы, бот пишет в группы только слайды вебинаров — по подпискам, которые сделали в этих чатах.",
    "",
    blocks.join("\n\n"),
    chats.length > shown.length ? `\n…и ещё ${chats.length - shown.length} чатов.` : "",
    "",
    "<i>«🔕 Выключить» — тихо: в чат бот ничего не пишет, подписки остаются, новые там не оформляются. «🔔 Включить» вернёт как было.</i>",
  ]
    .filter((x, i, a) => !(x === "" && a[i - 1] === ""))
    .join("\n");
  return { text: clampHtml(text), kb };
}

async function showSubs(ctx: BotContext, edit: boolean): Promise<void> {
  const { text, kb } = chatSubsScreen(ctx.deps);
  if (edit) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch (err) {
      if (String(err).includes("message is not modified")) return;
    }
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}

adminOnly.command("chatsubs", async (ctx) => showSubs(ctx, false));

adminOnly.callbackQuery("csa:show", async (ctx) => {
  await ctx.answerCallbackQuery();
  await showSubs(ctx, true);
});

adminOnly.callbackQuery(/^csa:t:(-?\d{1,20})$/, async (ctx) => {
  const chatId = Number(ctx.match[1]);
  const muted = !ctx.deps.repo.slidesMuted(chatId);
  ctx.deps.repo.setSlidesMuted(chatId, muted);
  await ctx.answerCallbackQuery({ text: muted ? "Выключил: в этот чат больше ничего не шлю" : "Включил: рассылка как раньше" });
  await showSubs(ctx, true);
});
