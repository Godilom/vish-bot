/**
 * «📝 Экзамены и зачёты» (решение 159): список сессии, слова «экзамены»,
 * «зачёты», «сессия», формат из настроек, кнопка рядом с ППА — и пересдачи
 * (ППА) в расписании преподавателя.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Api, Composer, Context } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { hubHandlers } from "../src/bot/handlers/hub.js";
import { freeTextSearch, miscHandlers } from "../src/bot/handlers/misc.js";
import { sessionHandlers } from "../src/bot/handlers/session.js";
import type { BotContext, Deps, PendingState } from "../src/bot/context.js";
import { countdown, parseSessionQuery, sessionEntries, sessionText } from "../src/bot/sessionView.js";
import type { LogicalGroup } from "../src/schedule/groups.js";
import type { Occurrence } from "../src/schedule/model.js";
import { TeacherService } from "../src/portal/teachers.js";
import type { PortalClient } from "../src/portal/client.js";
import type { ScheduleService } from "../src/schedule/service.js";
import { addDays, todayMsk, type LocalDate } from "../src/time.js";
import { parseTeacherSchedule } from "chuvsu-js/parsers";
import { isPpaPage, parsePpaPage } from "../src/portal/ppa.js";

const ME: UserFromGetMe = { id: 1, is_bot: true, first_name: "vish", username: "vish_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false };
const USER = 7;

const G: LogicalGroup = { key: "виш-12-24", title: "ВИШ-12-24", prefix: "ВИШ", number: 12, intake: 24, course: 2, portalIds: [1], portalNames: ["ВИШ-12-24"] };
const G2: LogicalGroup = { key: "виш-14-24", title: "ВИШ-14-24", prefix: "ВИШ", number: 14, intake: 24, course: 2, portalIds: [2], portalNames: ["ВИШ-14-24"] };

const occ = (date: LocalDate, subject: string, type: string, extra: Partial<Occurrence> = {}): Occurrence => ({
  groupKey: G.key,
  period: 2,
  date,
  slot: null,
  start: 9 * 60 + 50,
  end: 11 * 60 + 10,
  subject,
  type,
  room: "В-306",
  teacher: "Ярдухина Светлана Александровна",
  subgroup: null,
  isDistance: false,
  status: "scheduled",
  sources: [G.title],
  ...extra,
});

const T = todayMsk();
const LESSONS: Occurrence[] = [
  occ(addDays(T, -2), "Прошлый экзамен", "экз"),
  occ(addDays(T, 1), "Физическая культура", "зач"),
  occ(addDays(T, 3), "Теория вероятностей и математическая статистика", "конс", { start: 13 * 60 + 30 }),
  occ(addDays(T, 4), "Теория вероятностей и математическая статистика", "экз"),
  occ(addDays(T, 6), "Базы данных", "кп"),
  occ(addDays(T, 9), "Математический анализ", "экз", { subgroup: 2 }),
  occ(addDays(T, 5), "Алгебра", "лб"),
];

function makeDeps(opts: { renderer?: boolean } = {}) {
  const repo = new Repo(openDatabase(":memory:"));
  repo.touchUser(USER, "student_u", "Студент");
  repo.updateUser(USER, { groupKey: G.key });
  const renders: unknown[] = [];
  const deps = {
    repo,
    config: { ADMIN_IDS: [], SUPPORT_CONTACT: "@x", POISK: false, POSTER_THEME: "midnight" },
    service: {
      group: (k: string) => (k === G.key ? G : k === G2.key ? G2 : null),
      groups: () => [G, G2],
      materialize: (g: LogicalGroup, from: LocalDate, to: LocalDate) => (g.key === G.key ? LESSONS.filter((o) => o.date >= from && o.date <= to) : []),
      ppaUpcoming: () => [],
      ppaItems: () => [],
    },
    renderer: opts.renderer
      ? {
          renderSession: async (input: unknown) => {
            renders.push(input);
            return Buffer.from("png");
          },
        }
      : null,
    ask: null,
    teachers: null,
    students: null,
    known: null,
    pending: new Map<number, PendingState>(),
  } as unknown as Deps;
  return { deps, renders };
}

type Call = { method: string; payload: Record<string, unknown> };

async function run(deps: Deps, update: Update): Promise<Call[]> {
  const calls: Call[] = [];
  const api = new Api("123:FAKE");
  api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: 50, date: 0, chat: { id: USER, type: "private" } } as never };
  });
  const ctx = new Context(update, api, ME) as BotContext;
  ctx.deps = deps;
  ctx.user = deps.repo.getUser(USER)!;
  ctx.isAdmin = false;
  const chain = new Composer<BotContext>();
  chain.use(hubHandlers);
  chain.use(sessionHandlers);
  chain.use(miscHandlers);
  chain.on("message:text", (c) => freeTextSearch(c, c.msg.text));
  await chain.middleware()(ctx, async () => undefined);
  return calls;
}

let mid = 100;
const text = (t: string): Update => ({ update_id: mid, message: { message_id: mid++, date: 0, chat: { id: USER, type: "private", first_name: "U" }, from: { id: USER, is_bot: false, first_name: "U", username: "student_u" }, text: t } });
const press = (data: string): Update => ({ update_id: mid++, callback_query: { id: "1", from: { id: USER, is_bot: false, first_name: "U" }, chat_instance: "1", data, message: { message_id: 3, date: 0, chat: { id: USER, type: "private", first_name: "U" }, text: "x" } as never } });
const sent = (calls: Call[]): string => String(calls.find((c) => c.method === "sendMessage")?.payload.text ?? "");

describe("слова «экзамены», «зачёты», «сессия»", () => {
  it("понимает формы слова, вопрос и номер группы; предмет после слова — это поиск", () => {
    expect(parseSessionQuery("экзамены")).toEqual({ kind: "exam", rest: "" });
    expect(parseSessionQuery("Экзамен")).toEqual({ kind: "exam", rest: "" });
    expect(parseSessionQuery("когда экзамены?")).toEqual({ kind: "exam", rest: "" });
    expect(parseSessionQuery("мои зачёты")).toEqual({ kind: "credit", rest: "" });
    expect(parseSessionQuery("зачет")).toEqual({ kind: "credit", rest: "" });
    expect(parseSessionQuery("Сессия")).toEqual({ kind: "all", rest: "" });
    expect(parseSessionQuery("расписание сессии")).toEqual({ kind: "all", rest: "" });
    expect(parseSessionQuery("экзамены и зачёты")).toEqual({ kind: "all", rest: "" });
    expect(parseSessionQuery("экзамены 14-24")).toEqual({ kind: "exam", rest: "14-24" });
    expect(parseSessionQuery("зачёты у ВИШ-14-24")).toEqual({ kind: "credit", rest: "виш-14-24" });
    expect(parseSessionQuery("курсовые")).toEqual({ kind: "course", rest: "" });
    expect(parseSessionQuery("когда консультации?")).toEqual({ kind: "consult", rest: "" });
    expect(parseSessionQuery("курсовая по базам данных")).toBeNull();
    expect(parseSessionQuery("экзамен по матану")).toBeNull();
    expect(parseSessionQuery("зачёт по физре")).toBeNull();
    expect(parseSessionQuery("матан")).toBeNull();
    expect(parseSessionQuery("экзаменационный билет")).toBeNull();
  });
});

describe("список сессии", () => {
  it("только впереди, по видам (экзамены, зачёты, курсовые, консультации); консультация под экзаменом — во вкладке экзаменов; своя подгруппа", () => {
    const all = sessionEntries(LESSONS, "all", T);
    expect(all.map((e) => e.item.type)).toEqual(["зач", "конс", "экз", "кп", "экз"]);
    expect(all.every((e) => e.consult === null)).toBe(true);
    expect(sessionEntries(LESSONS, "exam", T).map((e) => e.item.subject)).toEqual(["Теория вероятностей и математическая статистика", "Математический анализ"]);
    expect(sessionEntries(LESSONS, "exam", T)[0]!.consult?.date).toBe(addDays(T, 3));
    expect(sessionEntries(LESSONS, "credit", T).map((e) => e.item.type)).toEqual(["зач"]);
    expect(sessionEntries(LESSONS, "course", T).map((e) => e.item.type)).toEqual(["кп"]);
    expect(sessionEntries(LESSONS, "consult", T).map((e) => e.item.type)).toEqual(["конс"]);
    expect(sessionEntries(LESSONS, "graded", T).map((e) => e.item.type)).toEqual(["зач", "экз", "кп", "экз"]);
    expect(sessionEntries(LESSONS, "exam", T, 1).map((e) => e.item.subject)).toEqual(["Теория вероятностей и математическая статистика"]);
  });

  it("текст: сводка, даты с «через N дней», тип, аудитория, преподаватель, консультация", () => {
    const t = sessionText(sessionEntries(LESSONS, "all", T), { owner: "ВИШ-12-24", kind: "all", today: T });
    expect(t).toContain("Экзамены и зачёты · ВИШ-12-24");
    expect(t).toContain("2 экзамена, 1 зачёт, 1 курсовая и 1 консультация");
    expect(t).toContain("🟣");
    expect(t).toContain("завтра");
    expect(t).toContain("через 4 дня");
    expect(t).toContain("— экзамен");
    expect(t).toContain("курсовой проект");
    expect(t).toContain("ауд. В-306");
    expect(t).toContain("Ярдухина");
    expect(t).toContain("💬");
    expect(t).toContain("— консультация");
    expect(sessionText(sessionEntries(LESSONS, "exam", T), { owner: "ВИШ-12-24", kind: "exam", today: T })).toContain("💬 консультация:");
    expect(sessionText([], { owner: "ВИШ-12-24", kind: "exam", today: T, emptyNote: "Портал ещё не выложил." })).toContain("Впереди экзаменов нет. Портал ещё не выложил.");
    expect(countdown(addDays(T, 21), T)).toBe("через 21 день");
  });
});

describe("экран в боте", () => {
  it("«экзамены» текстом — список экзаменов, а не «Не нашёл»; формат «текст» — без картинки", async () => {
    const { deps, renders } = makeDeps({ renderer: true });
    deps.repo.updateUser(USER, { format: "text" });
    const calls = await run(deps, text("экзамены"));
    expect(sent(calls)).toContain("📝 <b>Экзамены · ВИШ-12-24</b>");
    expect(sent(calls)).not.toContain("Не нашёл");
    expect(sent(calls)).not.toContain("Физическая культура");
    expect(calls.some((c) => c.method === "sendPhoto")).toBe(false);
    expect(renders).toHaveLength(0);
    expect(JSON.stringify(calls.find((c) => c.method === "sendMessage")?.payload.reply_markup)).toContain("ses:img:exam");
  });

  it("формат «картинка» — только постер; «картинка + текст» — постер с текстом подписью", async () => {
    const { deps, renders } = makeDeps({ renderer: true });
    deps.repo.updateUser(USER, { format: "image" });
    let calls = await run(deps, text("зачёты"));
    let photo = calls.find((c) => c.method === "sendPhoto");
    expect(photo).toBeTruthy();
    expect(photo!.payload.caption).toBeUndefined();
    expect(calls.some((c) => c.method === "sendMessage")).toBe(false);
    expect((renders[0] as { title: string }).title).toBe("Зачёты");
    deps.repo.updateUser(USER, { format: "both" });
    calls = await run(deps, text("сессия"));
    photo = calls.find((c) => c.method === "sendPhoto");
    expect(String(photo!.payload.caption)).toContain("Экзамены и зачёты · ВИШ-12-24");
  });

  it("«экзамены 14-24» — у другой группы; кнопки под списком переключают вид на месте", async () => {
    const { deps } = makeDeps();
    expect(sent(await run(deps, text("экзамены 14-24")))).toContain("Экзамены · ВИШ-14-24");
    const calls = await run(deps, press("ses:credit"));
    const edit = calls.find((c) => c.method === "editMessageText");
    expect(String(edit?.payload.text)).toContain("Зачёты · ВИШ-12-24");
  });

  it("«🗂 Ещё»: «Экзамены и зачёты» — в одном ряду с пересдачами", async () => {
    const { deps } = makeDeps();
    (deps.service as unknown as { ppaUpcoming: () => unknown[] }).ppaUpcoming = () => [{}];
    const calls = await run(deps, text("🗂 Ещё"));
    const kb = (calls.find((c) => c.method === "sendMessage")!.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> }).inline_keyboard;
    const row = kb.find((r) => r.some((b) => b.callback_data === "more:ppa"))!;
    expect(row.map((b) => b.callback_data)).toEqual(["more:ppa", "more:session"]);
    expect(kb.every((r) => r.length > 0)).toBe(true);
    // Пересдач нет — кнопка сессии своим рядом, пустых рядов нет.
    (deps.service as unknown as { ppaUpcoming: () => unknown[] }).ppaUpcoming = () => [];
    const kb2 = (((await run(deps, text("🗂 Ещё"))).find((c) => c.method === "sendMessage")!.payload.reply_markup) as { inline_keyboard: Array<Array<{ callback_data?: string }>> }).inline_keyboard;
    expect(kb2.some((r) => r.length === 1 && r[0]!.callback_data === "more:session")).toBe(true);
    expect(kb2.every((r) => r.length > 0)).toBe(true);
  });
});

describe("пересдачи (ППА) в расписании преподавателя", () => {
  const teacherPpaHtml = `<script>$("#pertype-"+"11").attr('checked','checked');</script><table id="techtt"><tbody>
    <tr><td id="trd20261124" class="trfd trdata">24 Ноябрь 2026<br>Вторник</td><td id="td20261124t653" class="trdata"><div id="tdd20261124t653" class="tdd"><table width="100%"><tr><td >В-306 <span style="color: blue;">Теория вероятностей и математическая статистика</span> (Экз) - <span class="red">2 ППА</span><br>08:20 - 09:40</td></tr><tr><td >Б-307 <span style="color: blue;">Математический анализ</span> (Экз) - <span class="red">2 ППА</span><br>15:00 - 16:20</td></tr></table></div></td></tr>
  </tbody></table>`;

  function service(ppa: { days: unknown[]; items: unknown[] } | null) {
    const portal = {
      getTeacherPage: async () => ({ days: [], info: { name: "Ярдухина Светлана Александровна" }, weekMarker: null }),
      getTeacherPpaPage: async () => ppa,
    } as unknown as PortalClient;
    const schedule = { semesterFor: () => 1, sessionFor: () => 2, weekOneMonday: () => "2026-09-01" } as unknown as ScheduleService;
    return new TeacherService(portal, new Repo(openDatabase(":memory:")), schedule);
  }

  it("экзамены‑пересдачи встают в его день с пометкой ППА и номером попытки", async () => {
    expect(isPpaPage(teacherPpaHtml)).toBe(true);
    const days = parseTeacherSchedule(teacherPpaHtml).filter((d) => !!d.date);
    const items = parsePpaPage(teacherPpaHtml);
    expect(items.map((i) => i.attempt)).toEqual([2, 2]);
    const { lessons } = await service({ days, items }).lessons({ id: 653, name: "Ярдухина С. А." }, "2026-11-24", "2026-11-24");
    expect(lessons.map((o) => [o.subject, o.type.toLowerCase(), o.ppa, o.room])).toEqual([
      ["Теория вероятностей и математическая статистика", "экз", 2, "В-306"],
      ["Математический анализ", "экз", 2, "Б-307"],
    ]);
    // Вне дня — ничего.
    expect((await service({ days, items }).lessons({ id: 653, name: "x" }, "2026-11-25", "2026-11-26")).lessons).toEqual([]);
  });

  it("портал вернул не страницу ППА или упал — расписание без пересдач, без ошибки", async () => {
    expect((await service(null).lessons({ id: 653, name: "x" }, "2026-11-24", "2026-11-24")).lessons).toEqual([]);
    const broken = new TeacherService(
      { getTeacherPage: async () => ({ days: [], info: null, weekMarker: null }), getTeacherPpaPage: async () => Promise.reject(new Error("down")) } as unknown as PortalClient,
      new Repo(openDatabase(":memory:")),
      { semesterFor: () => 1, sessionFor: () => 2, weekOneMonday: () => "2026-09-01" } as unknown as ScheduleService,
    );
    expect((await broken.lessons({ id: 653, name: "x" }, "2026-11-24", "2026-11-24")).lessons).toEqual([]);
  });
});

describe("напоминания и весть о сессии", () => {
  const D = "2026-12-21";
  const at = (minutes: number) => ({ date: D, minutes }) as unknown as import("../src/time.js").WallClock;
  const at2 = (date: string, minutes: number) => ({ date, minutes }) as unknown as import("../src/time.js").WallClock;

  function setup(lessons: () => Occurrence[]) {
    const repo = new Repo(openDatabase(":memory:"));
    repo.touchUser(USER, "student_u", "Студент");
    repo.updateUser(USER, { groupKey: G.key, subgroup: 1 });
    repo.touchUser(8, "t", "Препод");
    repo.updateUser(8, { groupKey: G.key, teacherMode: true });
    const service = {
      group: (k: string) => (k === G.key ? G : null),
      groups: () => [G],
      materialize: (_g: LogicalGroup, from: LocalDate, to: LocalDate) => lessons().filter((o) => o.date >= from && o.date <= to),
      ppaLessons: () => [],
    } as unknown as ScheduleService;
    const sent: Array<{ id: number; html: string; kb: unknown }> = [];
    const sender = {
      send: async (u: { id: number }, html: string, o: { replyMarkup?: unknown }) => {
        sent.push({ id: u.id, html, kb: o.replyMarkup });
        return true;
      },
      inQuietHours: () => false,
    };
    return { repo, service, sent, sender };
  }

  it("накануне и за 3 дня, вечером, один раз; чужая подгруппа и преподаватель — нет; «🔕» выключает", async () => {
    const { tickExamReminders } = await import("../src/notify/exams.js");
    const L = [
      occ("2026-12-22", "Теория вероятностей", "экз"),
      occ("2026-12-21", "Теория вероятностей", "конс", { start: 13 * 60 }),
      occ("2026-12-24", "Физическая культура", "зач"),
      occ("2026-12-22", "Матанализ", "экз", { subgroup: 2 }),
    ];
    const { repo, service, sent, sender } = setup(() => L);
    expect(await tickExamReminders(sender, repo, service, at(12 * 60))).toBe(0);
    expect(await tickExamReminders(sender, repo, service, at(18 * 60))).toBe(2);
    expect(sent.map((s) => s.id)).toEqual([USER, USER]);
    expect(sent[0]!.html).toContain("Завтра экзамен");
    expect(sent[0]!.html).toContain("Теория вероятностей");
    expect(sent[0]!.html).toContain("консультация");
    expect(sent[0]!.html).not.toContain("Матанализ");
    expect(sent[1]!.html).toContain("Через 3 дня — зачёт");
    expect(JSON.stringify(sent[0]!.kb)).toContain("exn:off");
    expect(await tickExamReminders(sender, repo, service, at(18 * 60 + 1))).toBe(0);
    repo.updateUser(USER, { notifyExams: false });
    const again = setup(() => L);
    again.repo.updateUser(USER, { notifyExams: false });
    expect(await tickExamReminders(again.sender, again.repo, again.service, at(18 * 60))).toBe(0);
  });

  it("весть: первый проход тихий; вышло расписание; перенос и новая сдача; пустой список — не верим", async () => {
    const { tickSessionDigest } = await import("../src/notify/exams.js");
    let L: Occurrence[] = [];
    const { repo, service, sent, sender } = setup(() => L);
    expect(await tickSessionDigest(sender, repo, service, at2("2026-12-02", 11 * 60))).toBe(0);
    L = [occ("2026-12-22", "Теория вероятностей", "экз"), occ("2026-12-24", "Физическая культура", "зач")];
    expect(await tickSessionDigest(sender, repo, service, at2("2026-12-02", 11 * 60 + 10))).toBe(1);
    expect(sent[0]!.html).toContain("Вышло расписание сессии ВИШ-12-24");
    expect(sent[0]!.html).toContain("1 экзамен и 1 зачёт");
    expect(await tickSessionDigest(sender, repo, service, at2("2026-12-02", 11 * 60 + 20))).toBe(0);
    L = [occ("2026-12-23", "Теория вероятностей", "экз", { room: "Б-307" }), occ("2026-12-24", "Физическая культура", "зач"), occ("2026-12-26", "Базы данных", "кп")];
    expect(await tickSessionDigest(sender, repo, service, at2("2026-12-02", 11 * 60 + 30))).toBe(1);
    expect(sent[1]!.html).toContain("Изменилось расписание сессии");
    expect(sent[1]!.html).toContain("🔁 <b>Теория вероятностей</b>");
    expect(sent[1]!.html).toContain("Б-307");
    expect(sent[1]!.html).toContain("➕ <b>Базы данных</b>");
    L = [];
    expect(await tickSessionDigest(sender, repo, service, at2("2026-12-02", 11 * 60 + 40))).toBe(0);
    // Ночью — молчит.
    expect(await tickSessionDigest(sender, repo, service, at2("2026-12-02", 23 * 60))).toBe(0);
  });

  it("кнопка «🔕 Не напоминать» выключает и меняется на «🔔 Вернуть»", async () => {
    const { deps } = makeDeps();
    const calls = await run(deps, press("exn:off"));
    expect(deps.repo.getUser(USER)!.notifyExams).toBe(false);
    expect(JSON.stringify(calls.find((c) => c.method === "editMessageReplyMarkup")?.payload)).toContain("exn:on");
    await run(deps, press("exn:on"));
    expect(deps.repo.getUser(USER)!.notifyExams).toBe(true);
  });
});

describe("экран: календарь и чужая группа", () => {
  it("«📆 В календарь» присылает .ics только со сдачами и консультацией, с напоминанием за сутки", async () => {
    const { deps } = makeDeps();
    const calls = await run(deps, press("ses:ics:exam"));
    const doc = calls.find((c) => c.method === "sendDocument");
    expect(doc).toBeTruthy();
    expect(String(doc!.payload.caption)).toContain("2 экзамена и консультации");
  });

  it("у чужой группы переключатель помнит группу", async () => {
    const { deps } = makeDeps();
    const calls = await run(deps, text("экзамены 14-24"));
    expect(JSON.stringify(calls.find((c) => c.method === "sendMessage")?.payload.reply_markup)).toContain("ses:credit:виш-14-24");
    const edit = (await run(deps, press("ses:credit:виш-14-24"))).find((c) => c.method === "editMessageText");
    expect(String(edit?.payload.text)).toContain("Зачёты · ВИШ-14-24");
  });
});

describe("старосты (решение 160)", () => {
  it("разбор запроса и команды админа", async () => {
    const { parseStarostaQuery, parseStarostaArgs } = await import("../src/bot/handlers/starosta.js");
    expect(parseStarostaQuery("кто староста?")).toEqual({ rest: "" });
    expect(parseStarostaQuery("Кто староста 12-24")).toEqual({ rest: "12-24" });
    expect(parseStarostaQuery("староста группы 14-24")).toEqual({ rest: "14-24" });
    expect(parseStarostaQuery("староста сказал, что пары не будет")).toBeNull();
    expect(parseStarostaArgs("12-24 Иванов Иван Иванович @ivan_example макс: Иван Иванов")).toEqual({ group: "12-24", fio: "Иванов Иван Иванович", tg: "@ivan_example", max: "Иван Иванов" });
    expect(parseStarostaArgs("виш-12-24 Петрова Анна")).toEqual({ group: "виш-12-24", fio: "Петрова Анна", tg: null, max: null });
    expect(parseStarostaArgs("12-24")).toBeNull();
  });

  it("админ записывает; студент видит блок на «кто староста 12-24» и под вопросом о группе; без группы — нет", async () => {
    const { starostaHandlers } = await import("../src/bot/handlers/starosta.js");
    const { scheduleHandlers } = await import("../src/bot/handlers/schedule.js");
    const { deps } = makeDeps();
    const runAs = async (u: Update, admin: boolean): Promise<Call[]> => {
      const calls: Call[] = [];
      const api = new Api("123:FAKE");
      api.config.use(async (_p, method, payload) => {
        calls.push({ method, payload: payload as Record<string, unknown> });
        return { ok: true, result: { message_id: 50, date: 0, chat: { id: USER, type: "private" } } as never };
      });
      const ctx = new Context(u, api, ME) as BotContext;
      ctx.deps = deps;
      ctx.user = deps.repo.getUser(USER)!;
      ctx.isAdmin = admin;
      const chain = new Composer<BotContext>();
      chain.use(starostaHandlers);
      chain.use(scheduleHandlers);
      chain.use(miscHandlers);
      chain.on("message:text", (c) => freeTextSearch(c, c.msg.text));
      await chain.middleware()(ctx, async () => undefined);
      return calls;
    };
    const cmd = (t: string): Update => {
      const u = text(t);
      u.message!.entities = [{ type: "bot_command", offset: 0, length: t.split(" ")[0]!.length }];
      return u;
    };
    // Не админ — команда не работает.
    await runAs(cmd("/starosta 12-24 Иванов Иван Иванович @ivan_example макс: Иван Иванов"), false);
    expect(deps.repo.starosta(G.key)).toBeNull();
    const added = await runAs(cmd("/starosta 12-24 Иванов Иван Иванович @ivan_example макс: Иван Иванов"), true);
    expect(sent(added)).toContain("Записал");
    expect(deps.repo.starosta(G.key)).toEqual({ groupKey: G.key, fio: "Иванов Иван Иванович", tg: "@ivan_example", max: "Иван Иванов" });
    const asked = sent(await runAs(text("кто староста 12-24?"), false));
    expect(asked).toContain("👤 Староста ВИШ-12-24: <b>Иванов Иван Иванович</b>");
    expect(asked).toContain("Телеграмм: @ivan_example · МАКС: Иван Иванов");
    expect(sent(await runAs(text("кто староста"), false))).toContain("Иванов");
    expect(sent(await runAs(text("кто староста 14-24"), false))).toContain("Старосту ВИШ-14-24 бот пока не знает");
    expect(sent(await runAs(text("12-24"), false))).toContain("👤 Староста: <b>Иванов Иван Иванович</b>");
    // «Только своя группа» — у чужой строки нет.
    deps.repo.updateUser(USER, { groupKey: G2.key });
    await runAs(cmd("/starosta_scope own"), true);
    expect(sent(await runAs(text("12-24"), false))).not.toContain("Староста");
    deps.repo.updateUser(USER, { groupKey: null });
    await runAs(cmd("/starosta_scope all"), true);
    expect(sent(await runAs(text("кто староста 12-24"), false))).toContain("сначала выбери свою группу");
    await runAs(cmd("/starosta_del 12-24"), true);
    expect(deps.repo.starosta(G.key)).toBeNull();
  });
});

describe("вкладки списка (решение 161)", () => {
  it("пять вкладок: 3 + 2, текущая с точками", async () => {
    const { sessionKeyboard } = await import("../src/bot/sessionView.js");
    const rows = sessionKeyboard("course").inline_keyboard.map((r) => r.map((b) => ("callback_data" in b ? b.callback_data : "")));
    expect(rows[0]).toEqual(["ses:all", "ses:exam", "ses:credit"]);
    expect(rows[1]).toEqual(["ses:course", "ses:consult"]);
    expect(sessionKeyboard("course").inline_keyboard[1]![0]!.text).toBe("• Курсовые •");
  });

  it("кнопка «Курсовые» показывает курсовые", async () => {
    const { deps } = makeDeps();
    const edit = (await run(deps, press("ses:course"))).find((c) => c.method === "editMessageText");
    expect(String(edit?.payload.text)).toContain("Курсовые · ВИШ-12-24");
    expect(String(edit?.payload.text)).toContain("Базы данных");
    expect(String(edit?.payload.text)).not.toContain("Физическая культура");
  });
});
