/**
 * «📝 Экзамены и зачёты» (решение 159): что сдавать впереди, одним списком.
 * Входы — кнопка в «🗂 Ещё» рядом с пересдачами, кнопка внизу (⚙️ → 🧩 Кнопки
 * внизу), /exams, и просто текст: «экзамены», «зачёты», «сессия»
 * («экзамены 12-24» — у другой группы). Вид — по настройке «Формат», как у дня
 * и недели: текст, картинка или картинка с текстом подписью.
 * У преподавателя в режиме преподавателя — его экзамены и зачёты по всем
 * группам, вместе с пересдачами (ППА).
 */
import { Composer, InlineKeyboard, InputFile } from "grammy";
import type { BotContext } from "../context.js";
import { BTN } from "../keyboards.js";
import { groupLessons, groupRequiredText, myPpa, needGroup, posterPlan, sendPoster } from "../views.js";
import { ownTeacherRef } from "../teacherMode.js";
import { parseSessionQuery, SESSION_HORIZON_DAYS, SESSION_TITLES, sessionEntries, sessionKeyboard, sessionSummary, sessionText, type SessionEntry, type SessionTab as SessionKind } from "../sessionView.js";
import { clampHtml } from "../../schedule/format.js";
import { buildIcs, icsFileName } from "../../schedule/ics.js";
import { findGroup, type LogicalGroup } from "../../schedule/groups.js";
import { loadProfile, profileLessons } from "../../people/profile.js";
import { addDays, todayMsk } from "../../time.js";
import { logger } from "../../logger.js";
import { platformOf } from "../../max/store.js";
import { EXAMS_OFF_CB, EXAMS_ON_CB, examRemindKb } from "../../notify/exams.js";

export const sessionHandlers = new Composer<BotContext>();

interface SessionData {
  owner: string;
  entries: SessionEntry[];
  showGroups: boolean;
  emptyNote?: string;
  fileName: string;
}

async function teacherData(ctx: BotContext, kind: SessionKind): Promise<SessionData | null> {
  const ref = ownTeacherRef(ctx.user);
  if (!ref) return null;
  const today = todayMsk();
  const p = await loadProfile(ctx.deps, ref, ctx.user.id);
  if (!p) return null;
  const got = await profileLessons(ctx.deps, p, today, addDays(today, SESSION_HORIZON_DAYS));
  return {
    owner: got.fullName ?? p.name,
    entries: sessionEntries(got.lessons, kind, today),
    showGroups: true,
    emptyNote: got.failed ? "Портал сейчас не ответил — попробуй чуть позже." : undefined,
    fileName: `session-${ref.kind}.png`,
  };
}

function groupData(ctx: BotContext, group: LogicalGroup, kind: SessionKind): SessionData {
  const today = todayMsk();
  const to = addDays(today, SESSION_HORIZON_DAYS);
  const own = group.key === ctx.user.groupKey;
  // Своя группа — со своей подгруппой и отмеченными долгами (ППА): их тоже сдавать.
  const lessons = [...groupLessons(ctx.deps, group, today, to), ...(own ? myPpa(ctx.deps, ctx.user, group, today, to) : [])];
  return {
    owner: group.title,
    entries: sessionEntries(lessons, kind, today, own ? ctx.user.subgroup : null),
    showGroups: false,
    emptyNote: "Портал ещё не выложил расписание сессии или в нём нет таких строк — как появится, список заполнится сам.",
    fileName: `${group.title}-session.png`,
  };
}

/** Список: чужая группа, иначе преподаватель в режиме преподавателя, иначе своя группа. */
async function loadSession(ctx: BotContext, kind: SessionKind, group?: LogicalGroup): Promise<SessionData | null> {
  if (!group) {
    const teacher = await teacherData(ctx, kind);
    if (teacher) return teacher;
  }
  const g = group ?? needGroup(ctx);
  return g ? groupData(ctx, g, kind) : null;
}

/**
 * Показать список. group — чужая группа (из текста «экзамены 12-24»); без неё —
 * своя или, в режиме преподавателя, свои экзамены. forceImage — «🖼 Картинкой».
 */
export async function showSession(ctx: BotContext, kind: SessionKind, opts: { group?: LogicalGroup; edit?: boolean; forceImage?: boolean } = {}): Promise<void> {
  const data = await loadSession(ctx, kind, opts.group);
  if (!data) return void (await ctx.reply(groupRequiredText()));
  ctx.deps.repo.bumpCounter(todayMsk(), `session:${kind}`, platformOf(ctx.chat?.id));
  const today = todayMsk();
  const groupKey = opts.group && opts.group.key !== ctx.user.groupKey ? opts.group.key : undefined;
  const text = sessionText(data.entries, { owner: data.owner, kind, today, teacherView: ctx.user.teacherView, showGroups: data.showGroups, emptyNote: data.emptyNote });
  const hasImages = !!ctx.deps.renderer;
  const calendar = data.entries.length > 0;
  const plan = posterPlan(ctx, { edit: opts.edit, forceImage: opts.forceImage }, data.entries.length > 0);
  const renderer = ctx.deps.renderer;
  if (plan.image && renderer?.renderSession && data.entries.length) {
    let png: Buffer | null = null;
    try {
      png = await renderer.renderSession({ theme: ctx.user.posterTheme ?? undefined, teacherView: ctx.user.teacherView, title: SESSION_TITLES[kind], owner: data.owner, subtitle: sessionSummary(data.entries), entries: data.entries, today, showGroups: data.showGroups });
    } catch (err) {
      logger.warn({ err: String(err) }, "session image render failed, falling back to text");
    }
    if (png && (await sendPoster(ctx, png, data.fileName, plan.text ? text : null, sessionKeyboard(kind, { calendar, groupKey }), plan))) return;
  }
  const kb = sessionKeyboard(kind, { image: hasImages && data.entries.length > 0, calendar, groupKey });
  if (plan.editingText) {
    try {
      await ctx.editMessageText(clampHtml(text), { parse_mode: "HTML", reply_markup: kb });
      return;
    } catch (err) {
      if (String(err).includes("message is not modified")) return;
    }
  }
  await ctx.reply(clampHtml(text), { parse_mode: "HTML", reply_markup: kb });
}

/**
 * «📆 В календарь»: файл .ics только со сдачами этого вида и консультациями
 * перед экзаменами; телефон напомнит за сутки до каждой. Подписка на всё
 * расписание («📆 Календарь телефона») сессию и так содержит — это для тех,
 * кому нужны только экзамены.
 */
async function sendSessionIcs(ctx: BotContext, kind: SessionKind, group?: LogicalGroup): Promise<void> {
  const data = await loadSession(ctx, kind, group);
  if (!data) return void (await ctx.reply(groupRequiredText()));
  if (!data.entries.length) return void (await ctx.reply("Впереди сдач нет — в календарь добавлять нечего."));
  const lessons = data.entries.flatMap((e) => (e.consult ? [e.consult, e.item] : [e.item]));
  const ics = buildIcs({ name: `${SESSION_TITLES[kind]} — ${data.owner}`, lessons, alarmMinutes: SESSION_ICS_ALARM_MIN });
  ctx.deps.repo.bumpCounter(todayMsk(), "session:ics", platformOf(ctx.chat?.id));
  await ctx.replyWithDocument(new InputFile(Buffer.from(ics, "utf8"), icsFileName(`${data.owner}_сессия`, todayMsk())), {
    caption: `📆 ${sessionSummary(data.entries)}${data.entries.some((e) => e.consult) ? " и консультации" : ""}. Открой файл — телефон добавит их в календарь и напомнит за сутки до каждой.`,
  });
}

/** Напоминание в файле календаря — за сутки. */
export const SESSION_ICS_ALARM_MIN = 24 * 60;

/**
 * Текст «экзамены», «зачёты», «сессия» (и «экзамены 12-24»): true — показали
 * список, дальше искать не надо. Группа в хвосте не нашлась — пусть ищет поиск.
 */
export async function trySessionQuery(ctx: BotContext, text: string): Promise<boolean> {
  const q = parseSessionQuery(text);
  if (!q) return false;
  if (q.rest) {
    const found = findGroup(ctx.deps.service.groups(), q.rest);
    if (found.length !== 1) return false;
    await showSession(ctx, q.kind, { group: found[0]! });
    return true;
  }
  if (!needGroup(ctx) && !ownTeacherRef(ctx.user)) return false;
  await showSession(ctx, q.kind);
  return true;
}

sessionHandlers.command(["exams", "session"], (ctx) => showSession(ctx, "all"));
sessionHandlers.hears(BTN.session, (ctx) => showSession(ctx, "all"));
sessionHandlers.callbackQuery("more:session", async (ctx) => {
  await ctx.answerCallbackQuery();
  await showSession(ctx, "all");
});
/** Группа из хвоста кнопки (чужая группа); нет хвоста — своя. Пропала — тоже своя. */
const tailGroup = (ctx: BotContext, key: string | undefined): LogicalGroup | undefined => (key ? (ctx.deps.service.group(key) ?? undefined) : undefined);

// Переключатель под списком. У постера — картинка меняется на месте, у текста — правка на месте.
sessionHandlers.callbackQuery(/^ses:(all|exam|credit|course|consult)(?::(.+))?$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await showSession(ctx, ctx.match[1] as SessionKind, { edit: true, group: tailGroup(ctx, ctx.match[2]) });
});
sessionHandlers.callbackQuery(/^ses:img:(all|exam|credit|course|consult)(?::(.+))?$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await showSession(ctx, ctx.match[1] as SessionKind, { forceImage: true, group: tailGroup(ctx, ctx.match[2]) });
});
sessionHandlers.callbackQuery(/^ses:ics:(all|exam|credit|course|consult)(?::(.+))?$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await sendSessionIcs(ctx, ctx.match[1] as SessionKind, tailGroup(ctx, ctx.match[2]));
});

// «🔕 Не напоминать об экзаменах» под напоминанием и вестью о сессии — и
// «🔔 Вернуть» на том же месте (обратимость). То же — ⚙️ → ⏰ Напоминания.
sessionHandlers.callbackQuery([EXAMS_OFF_CB, EXAMS_ON_CB], async (ctx) => {
  const on = ctx.callbackQuery.data === EXAMS_ON_CB;
  ctx.deps.repo.updateUser(ctx.user.id, { notifyExams: on });
  ctx.user.notifyExams = on;
  await ctx.answerCallbackQuery({ text: on ? "Снова напомню об экзаменах и зачётах накануне и за 3 дня" : "Больше не напоминаю об экзаменах. Вернуть — кнопкой здесь или в ⚙️ Настройки → ⏰ Напоминания" });
  const kb = on ? examRemindKb() : new InlineKeyboard().text("📝 Все экзамены и зачёты", "more:session").row().text("🔔 Вернуть напоминания", EXAMS_ON_CB);
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: kb });
  } catch (err) {
    logger.debug({ err: String(err) }, "exam reminder markup not edited");
  }
});
