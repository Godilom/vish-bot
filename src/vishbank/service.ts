/**
 * ВИШБанк (решение 164): вся логика мини-приложения без HTTP. Страница шлёт
 * { op, ... } от имени человека, чью подпись уже проверил сервер (auth.ts);
 * здесь — права, правила Положения и записи в журнал. Уведомления — через
 * переданную функцию (в боте это сообщение с кнопкой «🍒 Открыть ВИШБанк»).
 * В логах — только id и числа.
 */
import type { LogicalGroup } from "../schedule/groups.js";
import { logger } from "../logger.js";
import { esc } from "../schedule/format.js";
import {
  academicYear,
  CATEGORIES,
  categoryOf,
  claimDateProblem,
  cleanFio,
  daysToBurn,
  initials,
  levelOf,
  LEVELS,
  monthKey,
  NOMINATIONS,
  normName,
  PENALTY_MONTH_SHARE,
  PENDING_CLAIMS_LIMIT,
  pointsLabel,
  semesterStartIso,
  shortName,
  todayIso,
  vishenok,
  yearEndIso,
} from "./rules.js";
import type { Claim, Item, Member, Op, Order, VbStore } from "./store.js";
import { auditLedger, ledgerCsv, totalsCsv, type AuditResult } from "./audit.js";

export class VbError extends Error {}

export interface VbDeps {
  store: VbStore;
  groups: () => LogicalGroup[];
  /** Группа человека из настроек бота (users.group_key). */
  userGroup: (userId: number) => string | null;
  isAdmin: (userId: number) => boolean;
  /** Переводы между вишевцами (VB_TRANSFERS): Положение их не предусматривает, включаются решением Старостата. */
  transfers: boolean;
  transferMonthLimit: number;
  /** Открыт ли ВИШБанк студентам (/vb_open); закрытый видят только админы и оргкомитет. */
  isOpen?: () => boolean;
  /** Кому писать о заявках, если на курс никого из оргкомитета не назначили. */
  admins?: () => number[];
  /** Сообщение человеку от бота (HTML) с кнопкой «Открыть ВИШБанк». */
  notify?: (userId: number, html: string) => void;
  /** Группа по ФИО из списка студентов (POISK_DB), если в боте человек группу не выбрал. */
  groupOfFio?: (fio: string) => string | null;
  /** Файлы человеку в бот (аудит: журнал и итоги в CSV). */
  sendFiles?: (userId: number, files: Array<{ name: string; body: string }>, caption: string) => void;
  now?: () => number;
}

export interface Viewer {
  uid: number;
  /** ФИО из общей базы людей (KNOWN_DB), если человек там есть. */
  fio?: string | null;
}

type Json = Record<string, unknown>;

const OP_TITLES: Record<string, string> = {
  import: "Перенос из таблицы премии",
  earn: "Начисление",
  penalty: "Штраф",
  spend: "Обмен на мерч",
  refund: "Обмен отменён",
  transfer_out: "Перевод",
  transfer_in: "Перевод от вишевца",
};

export class VishBank {
  constructor(private readonly d: VbDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private year(): number {
    return academicYear(this.now());
  }

  private group(key: string): LogicalGroup | undefined {
    return this.d.groups().find((g) => g.key === key);
  }

  private courseOf(m: Member): number {
    return this.group(m.groupKey)?.course ?? 0;
  }

  private groupTitle(key: string): string {
    return this.group(key)?.title ?? key;
  }

  /** Пустить ли человека в приложение: открыт для всех или он из оргкомитета. */
  canUse(uid: number): boolean {
    return (this.d.isOpen?.() ?? true) || this.staffScope(uid) !== null;
  }

  /** Курс, за который человек отвечает в оргкомитете: 0 — все; null — не оргкомитет. */
  staffScope(uid: number): number | null {
    if (this.d.isAdmin(uid)) return 0;
    return this.d.store.staffCourse(uid);
  }

  /**
   * Член оргкомитета премии (список /vb_staff) в ней не участвует (п. 1.5.1):
   * ему не начисляют и его нет в рейтинге. Админы бота сюда не входят —
   * они не обязательно в оргкомитете.
   */
  private organizer(m: Member): boolean {
    return m.userId !== null && this.d.store.staffCourse(m.userId) !== null;
  }

  private inScope(scope: number | null, m: Member): boolean {
    return scope !== null && (scope === 0 || this.courseOf(m) === scope);
  }

  private say(userId: number | null, html: string): void {
    if (userId == null || !this.d.notify) return;
    try {
      this.d.notify(userId, html);
    } catch (err) {
      logger.warn({ err: String(err).slice(0, 120) }, "вишбанк: уведомление не ушло");
    }
  }

  /** Оргкомитету курса (или админам, если на курс никого не назначили). */
  private sayStaff(course: number, html: string): void {
    const staff = this.d.store.staff().filter((s) => s.course === 0 || s.course === course).map((s) => s.userId);
    for (const id of staff.length ? staff : (this.d.admins?.() ?? [])) this.say(id, html);
  }

  // ---------- чтение ----------

  /** Всё для экранов студента одним ответом. */
  state(v: Viewer): Json {
    let m = this.d.store.memberByUser(v.uid) ?? this.autoLink(v);
    // Нашёл себя сам и ждёт оргкомитет, а в базе людей то же ФИО — подтверждать нечего.
    if (m && m.linkState === "pending" && v.fio && normName(v.fio) === normName(m.fio)) {
      this.d.store.setLink(m.id, v.uid, "confirmed");
      m = this.d.store.member(m.id);
    }
    const common = {
      levels: LEVELS.map((l) => ({ ...l, label: pointsLabel(l) })),
      categories: CATEGORIES.filter((c) => !c.staff),
      nominations: NOMINATIONS,
      staff: this.staffScope(v.uid) !== null,
      transfers: { enabled: this.d.transfers, limit: this.d.transferMonthLimit },
      yearEnd: yearEndIso(this.year()),
      burnDays: daysToBurn(this.now()),
      today: todayIso(this.now()),
      shop: this.d.store.items().map((i) => ({ id: i.id, title: i.title, price: i.price, stock: i.stock, photo: i.photo })),
    };
    if (!m) {
      const g = this.d.userGroup(v.uid);
      return { ...common, me: null, onboarding: { groupKey: g, groupTitle: g ? this.groupTitle(g) : null } };
    }
    const year = this.year();
    const { balance, rating } = this.d.store.totals(m.id, year);
    const course = this.courseOf(m);
    const ratings = this.d.store.ratings(year);
    const organizer = this.organizer(m);
    const board = (filter: (x: Member) => boolean) => {
      const rows = this.d.store
        .allMembers()
        .filter((x) => filter(x) && (x.id === m.id || !this.organizer(x)))
        .map((x) => ({ m: x, r: ratings.get(x.id) ?? 0 }))
        .filter((x) => x.r > 0 || x.m.id === m.id)
        .sort((a, b) => b.r - a.r || a.m.fio.localeCompare(b.m.fio));
      const place = 1 + rows.filter((x) => x.r > rating).length;
      const above = rows.filter((x) => x.r > rating).map((x) => x.r);
      const gap = above.length ? Math.min(...above) - rating : 0;
      const top = rows.slice(0, 10).map((x) => ({ place: 1 + rows.filter((y) => y.r > x.r).length, name: x.m.id === m.id ? "Ты" : shortName(x.m.fio), group: this.groupTitle(x.m.groupKey), rating: x.r, me: x.m.id === m.id }));
      if (!top.some((x) => x.me)) top.push({ place, name: "Ты", group: this.groupTitle(m.groupKey), rating, me: true });
      return { place, size: rows.length, gap, top };
    };
    const ops = this.d.store.ops(m.id, year);
    const claims = this.d.store.claimsOf(m.id).filter((c) => c.state !== "approved");
    const orders = this.d.store.ordersOf(m.id);
    const items = new Map(this.d.store.items(true).map((i) => [i.id, i]));
    const breakdown: Record<string, number> = {};
    let spent = 0;
    for (const o of ops) {
      if (o.rating > 0) breakdown[o.category ?? "other"] = (breakdown[o.category ?? "other"] ?? 0) + o.rating;
      if (o.kind === "spend") spent -= o.balance;
      if (o.kind === "refund") spent -= o.balance;
    }
    const monthStart = this.monthStartIso();
    const notices = this.notices(v, ops, this.d.store.claimsOf(m.id), orders, items);
    const seenAt = this.d.store.seenAt(m.id) ?? "";
    return {
      ...common,
      me: {
        id: m.id,
        name: shortName(m.fio),
        fio: m.fio,
        group: this.groupTitle(m.groupKey),
        course,
        cardNo: m.cardNo,
        linkState: m.linkState,
        balance,
        rating,
        organizer,
      },
      rating: { course: board((x) => this.courseOf(x) === course), all: board(() => true) },
      // Ждущие заявки — сверху, дальше всё по времени.
      history: [...claims.map((c) => claimView(c)), ...ops.map((o) => ({ ...opView(o), ...this.orderOf(o, items) }))].sort((a, b) => Number(b.state === "pending") - Number(a.state === "pending") || String(b.at).localeCompare(String(a.at))),
      breakdown,
      spent,
      orders: orders.map((o) => ({ id: o.id, title: items.get(o.itemId)?.title ?? "Мерч", price: o.price, code: o.state === "booked" ? o.code : null, state: o.state, at: o.createdAt })),
      transferLeft: Math.max(0, this.d.transferMonthLimit - this.d.store.transferredSince(m.id, monthStart)),
      notices,
      unseen: notices.filter((n) => String(n.at) > seenAt).length,
    };
  }

  /**
   * Колокольчик: что случилось с картой не по твоему нажатию — начислили,
   * оштрафовали, перевели, отклонили заявку, выдали или сняли бронь.
   * Свои действия (заявка, обмен) сюда не попадают: их видно в истории.
   */
  private notices(v: Viewer, ops: Op[], claims: Claim[], orders: Order[], items: Map<number, Item>): Json[] {
    const out: Json[] = [];
    for (const o of ops) {
      if (o.kind === "earn" && o.actorId !== v.uid) out.push({ at: o.createdAt, kind: "earn", category: o.category, title: `+${o.rating} ${vishenok(o.rating)}`, text: o.title ?? "Начисление" });
      else if (o.kind === "import") out.push({ at: o.createdAt, kind: "earn", category: null, title: `+${o.rating} ${vishenok(o.rating)}`, text: "Перенесено из таблицы премии" });
      else if (o.kind === "penalty") out.push({ at: o.createdAt, kind: "penalty", category: null, title: `Штраф ${o.rating}`, text: o.title ?? "" });
      else if (o.kind === "transfer_in") out.push({ at: o.createdAt, kind: "transfer", category: null, title: `+${o.balance} от ${o.title ?? "вишевца"}`, text: o.category ?? "перевод" });
    }
    for (const c of claims) if (c.state === "rejected" && c.decidedAt) out.push({ at: c.decidedAt, kind: "rejected", category: c.category, title: "Заявка не одобрена", text: `${c.title}${c.reason ? ` — ${c.reason}` : ""}` });
    for (const o of orders) {
      if (!o.closedAt) continue;
      const title = items.get(o.itemId)?.title ?? "Мерч";
      if (o.state === "issued") out.push({ at: o.closedAt, kind: "issued", category: null, title: "Выдано", text: title });
      else if (o.state === "cancelled" && o.closedBy !== v.uid) out.push({ at: o.closedAt, kind: "cancelled", category: null, title: `Бронь снята, +${o.price} вернулись`, text: title });
    }
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 30);
  }

  /** Колокольчик открыт: всё, что было до этого, прочитано. */
  seen(v: Viewer): Json {
    const m = this.mine(v, false);
    const newest = String((this.state(v).notices as Json[] | undefined)?.[0]?.at ?? "");
    const now = new Date(this.now()).toISOString();
    this.d.store.setSeen(m.id, newest > now ? newest : now);
    return { ok: true };
  }

  /** Для обмена в истории: фото мерча и выдан ли он. */
  private orderOf(o: Op, items: Map<number, Item>): Json {
    if (o.kind !== "spend" || !o.ref?.startsWith("order:")) return {};
    const ord = this.d.store.order(Number(o.ref.slice(6)));
    if (!ord) return {};
    return { photo: items.get(ord.itemId)?.photo ?? null, orderState: ord.state };
  }

  /** Начало текущего месяца по Москве в ISO UTC. */
  private monthStartIso(): string {
    const [y, mo] = monthKey(this.now()).split("-").map(Number) as [number, number];
    return new Date(Date.UTC(y, mo - 1, 1) - 3 * 60 * 60 * 1000).toISOString();
  }

  // ---------- первый вход ----------

  /**
   * Счёт сам, без поиска и подтверждения (решение 165): ФИО берём из общей
   * базы «ФИО = телеграм = макс», которая лежит только на сервере. Строка из
   * таблицы премии с тем же ФИО — её; нет — новый счёт с нулём. Группа — из
   * настроек бота, иначе из списка студентов; строку с тем же ФИО в другой
   * группе берём, только если она одна. Чужую строку не забираем.
   */
  private autoLink(v: Viewer): Member | null {
    const fio = v.fio ? cleanFio(v.fio) : null;
    if (!fio) return null;
    const key = normName(fio);
    const g = this.d.userGroup(v.uid) ?? this.d.groupOfFio?.(fio) ?? null;
    // Своя группа — первой; иначе единственный тёзка в любой группе (таблицу могли
    // перенести со старой группой). Двое с тем же ФИО — не угадываем.
    let m: Member | null = g ? this.d.store.findMember(fio, g) : null;
    if (!m) {
      const same = this.d.store.allMembers().filter((x) => normName(x.fio) === key);
      if (same.length === 1) m = same[0]!;
      else if (same.length > 1) return null;
    }
    if (m && m.userId !== null && m.userId !== v.uid) return null;
    if (!m) {
      if (!g || !this.group(g)) return null;
      m = this.d.store.addMember(fio, g);
    }
    this.d.store.setLink(m.id, v.uid, "confirmed");
    logger.info({ member: m.id }, "вишбанк: счёт привязан по базе людей");
    return this.d.store.member(m.id);
  }

  /** Поиск себя в списке премии своей группы по началу фамилии. */
  find(v: Viewer, surname: string): Json {
    const g = this.d.userGroup(v.uid);
    if (!g) throw new VbError("Сначала выбери группу в боте: /group.");
    const q = normName(surname);
    if (q.length < 2) throw new VbError("Напиши фамилию.");
    const found = this.d.store
      .membersOfGroup(g)
      .filter((m) => normName(m.fio).startsWith(q))
      .slice(0, 5)
      .map((m) => ({ id: m.id, name: initials(m.fio), taken: m.userId !== null && m.userId !== v.uid }));
    return { found, groupTitle: this.groupTitle(g) };
  }

  /** «Это я»: привязка ждёт оргкомитет; баланс уже виден. */
  link(v: Viewer, memberId: number): Json {
    if (this.d.store.memberByUser(v.uid)) throw new VbError("Карта уже привязана.");
    const m = this.d.store.member(memberId);
    const g = this.d.userGroup(v.uid);
    if (!m || m.groupKey !== g) throw new VbError("Такой строки в списке твоей группы нет.");
    if (m.userId !== null) throw new VbError("Эту строку уже привязали. Если это ошибка — напиши старосте курса.");
    this.d.store.setLink(m.id, v.uid, "pending");
    logger.info({ member: m.id }, "вишбанк: привязка ждёт подтверждения");
    this.sayStaff(this.courseOf(m), `🍒 Новая привязка в ВИШБанке: ${esc(initials(m.fio))}, ${esc(this.groupTitle(m.groupKey))}. Подтверди в «Оргкомитет».`);
    return { ok: true };
  }

  /** «Меня нет в списке»: новый счёт с нулём, тоже ждёт оргкомитет. */
  linkNew(v: Viewer, fioRaw: string): Json {
    if (this.d.store.memberByUser(v.uid)) throw new VbError("Карта уже привязана.");
    const g = this.d.userGroup(v.uid);
    if (!g) throw new VbError("Сначала выбери группу в боте: /group.");
    const fio = cleanFio(fioRaw);
    if (!fio) throw new VbError("Напиши фамилию, имя и отчество полностью.");
    if (this.d.store.findMember(fio, g)) throw new VbError("Ты уже есть в списке — найди себя по фамилии.");
    const m = this.d.store.addMember(fio, g);
    this.d.store.setLink(m.id, v.uid, "pending");
    logger.info({ member: m.id }, "вишбанк: новый счёт ждёт подтверждения");
    this.sayStaff(this.courseOf(m), `🍒 Новый участник ВИШБанка: ${esc(initials(fio))}, ${esc(this.groupTitle(g))} (не было в списке). Подтверди в «Оргкомитет».`);
    return { ok: true };
  }

  private mine(v: Viewer, confirmed: boolean): Member {
    const m = this.d.store.memberByUser(v.uid);
    if (!m) throw new VbError("Сначала найди себя в списке премии.");
    if (confirmed && m.linkState !== "confirmed") throw new VbError("Обмен и переводы откроются, когда оргкомитет подтвердит, что это ты.");
    return m;
  }

  // ---------- заявка ----------

  claim(v: Viewer, body: { title?: unknown; date?: unknown; category?: unknown; level?: unknown; proof?: unknown }): Json {
    const m = this.mine(v, false);
    if (this.organizer(m)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1 Положения).");
    const title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (title.length < 3) throw new VbError("Напиши, что было: «Олимпиада по физике».");
    const date = String(body.date ?? "");
    const problem = claimDateProblem(date, this.now());
    if (problem) throw new VbError(problem);
    const cat = categoryOf(String(body.category ?? ""));
    const lvl = levelOf(String(body.level ?? ""));
    if (!cat || cat.staff || !lvl || !lvl.claim) throw new VbError("Выбери направление и за что баллы.");
    const proof = String(body.proof ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (proof.length < 5) throw new VbError("Добавь подтверждение: ссылку на пост или фото, или кто из организаторов подтвердит.");
    if (this.d.store.claimsOf(m.id, 50).filter((c) => c.state === "pending").length >= PENDING_CLAIMS_LIMIT) throw new VbError(`У тебя уже ${PENDING_CLAIMS_LIMIT} заявок ждут старосту — дождись решения.`);
    const id = this.d.store.addClaim({ memberId: m.id, title, eventDate: date, category: cat.id, level: lvl.id, points: lvl.points, proof });
    logger.info({ claim: id, member: m.id, points: lvl.points }, "вишбанк: заявка");
    this.sayStaff(this.courseOf(m), `🍒 Заявка на ВИШенки: ${esc(initials(m.fio))}, ${esc(this.groupTitle(m.groupKey))} · ${pointsLabel(lvl)}. Проверь в «Оргкомитет».`);
    return { ok: true, id, points: lvl.points, max: lvl.max };
  }

  // ---------- магазин ----------

  order(v: Viewer, itemId: number): Json {
    const m = this.mine(v, true);
    const year = this.year();
    return this.d.store.tx(() => {
      const item = this.d.store.item(itemId);
      if (!item || !item.active) throw new VbError("Такого мерча нет.");
      const { balance } = this.d.store.totals(m.id, year);
      if (balance < item.price) throw new VbError(`Не хватает ${item.price - balance} ${vishenok(item.price - balance)}.`);
      if (!this.d.store.takeStock(item.id)) throw new VbError("Этот мерч закончился.");
      const order = this.d.store.addOrder(m.id, item.id, item.price);
      this.d.store.addOp({ memberId: m.id, year, kind: "spend", balance: -item.price, rating: 0, title: item.title, ref: `order:${order.id}`, actorId: v.uid });
      logger.info({ order: order.id, member: m.id, price: item.price }, "вишбанк: обмен");
      return { ok: true, order: { id: order.id, code: order.code, title: item.title, price: item.price }, balance: balance - item.price };
    });
  }

  cancelOrder(v: Viewer, orderId: number): Json {
    const m = this.mine(v, false);
    const o = this.d.store.order(orderId);
    if (!o || o.memberId !== m.id) throw new VbError("Заказ не найден.");
    return this.refund(o, v.uid, "Обмен отменён");
  }

  private refund(o: Order, by: number, title: string): Json {
    return this.d.store.tx(() => {
      if (!this.d.store.closeOrder(o.id, "cancelled", by)) throw new VbError("Заказ уже выдан или отменён.");
      this.d.store.returnStock(o.itemId);
      // Баллы возвращаются в тот год, в котором были списаны, — после 31 августа они бы всё равно сгорели.
      this.d.store.addOp({ memberId: o.memberId, year: academicYear(Date.parse(o.createdAt)), kind: "refund", balance: o.price, rating: 0, title: `${title}: ${this.d.store.item(o.itemId)?.title ?? "мерч"}`, ref: `order:${o.id}`, actorId: by });
      logger.info({ order: o.id }, "вишбанк: обмен отменён");
      return { ok: true };
    });
  }

  // ---------- переводы ----------

  /** Получатель по номеру карты или фамилии (только подтверждённые). */
  recipients(v: Viewer, q: string): Json {
    if (!this.d.transfers) throw new VbError("Переводы пока выключены.");
    const me = this.mine(v, true);
    const digits = q.replace(/\D/g, "");
    let list: Member[];
    if (digits.length === 8) list = [this.d.store.memberByCard(digits)].filter((x): x is Member => !!x);
    else {
      const n = normName(q);
      if (n.length < 2) return { found: [] };
      list = this.d.store.allMembers().filter((x) => normName(x.fio).startsWith(n));
    }
    const found = list
      .filter((x) => x.id !== me.id && x.linkState === "confirmed")
      .slice(0, 8)
      .map((x) => ({ id: x.id, name: initials(x.fio), group: this.groupTitle(x.groupKey), mine: x.groupKey === me.groupKey }));
    return { found };
  }

  transfer(v: Viewer, body: { to?: unknown; amount?: unknown; message?: unknown }): Json {
    if (!this.d.transfers) throw new VbError("Переводы пока выключены.");
    const me = this.mine(v, true);
    const to = this.d.store.member(Number(body.to));
    if (!to || to.id === me.id || to.linkState !== "confirmed") throw new VbError("Получатель не найден.");
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 1) throw new VbError("Сколько перевести?");
    const message = String(body.message ?? "").replace(/\s+/g, " ").trim().slice(0, 100) || null;
    const year = this.year();
    const res = this.d.store.tx(() => {
      const left = this.d.transferMonthLimit - this.d.store.transferredSince(me.id, this.monthStartIso());
      if (amount > left) throw new VbError(left > 0 ? `В этом месяце можно перевести ещё ${left} ${vishenok(left)}.` : "Лимит переводов на этот месяц исчерпан.");
      const { balance } = this.d.store.totals(me.id, year);
      if (amount > balance) throw new VbError(`Для обмена доступно ${balance} ${vishenok(balance)}.`);
      const ref = `transfer:${me.id}:${to.id}`;
      this.d.store.addOp({ memberId: me.id, year, kind: "transfer_out", balance: -amount, rating: 0, title: initials(to.fio), category: message, ref, actorId: v.uid });
      this.d.store.addOp({ memberId: to.id, year, kind: "transfer_in", balance: amount, rating: 0, title: shortName(me.fio), category: message, ref, actorId: v.uid });
      return { ok: true, amount, to: { name: initials(to.fio), group: this.groupTitle(to.groupKey) }, balance: balance - amount, message };
    });
    logger.info({ from: me.id, to: to.id, amount }, "вишбанк: перевод");
    this.say(to.userId, `🍒 <b>+${amount} ${vishenok(amount)}</b> от ${esc(shortName(me.fio))}${message ? `\n«${esc(message)}»` : ""}\nРейтинг не меняется, это баллы для обмена.`);
    return res;
  }

  // ---------- оргкомитет ----------

  private scopeOrThrow(v: Viewer): number {
    const s = this.staffScope(v.uid);
    if (s === null) throw new VbError("Это экран оргкомитета премии.");
    return s;
  }

  staffState(v: Viewer): Json {
    const scope = this.scopeOrThrow(v);
    const members = new Map(this.d.store.allMembers().map((m) => [m.id, m]));
    const inScope = (id: number): Member | null => {
      const m = members.get(id);
      return m && this.inScope(scope, m) ? m : null;
    };
    const claims = this.d.store
      .pendingClaims()
      .map((c) => ({ c, m: inScope(c.memberId) }))
      .filter((x): x is { c: Claim; m: Member } => !!x.m)
      .map(({ c, m }) => ({ id: c.id, who: initials(m.fio), group: this.groupTitle(m.groupKey), title: c.title, date: c.eventDate, category: categoryOf(c.category)?.title ?? c.category, level: levelOf(c.level)?.title ?? c.level, points: c.points, max: Math.max(c.points, levelOf(c.level)?.max ?? c.points), proof: c.proof, organizer: this.organizer(m), at: c.createdAt }));
    const links = this.d.store
      .pendingLinks()
      .filter((m) => this.inScope(scope, m))
      .map((m) => ({ id: m.id, who: m.fio, group: this.groupTitle(m.groupKey) }));
    const items = new Map(this.d.store.items(true).map((i) => [i.id, i]));
    const orders = this.d.store
      .bookedOrders()
      .map((o) => ({ o, m: inScope(o.memberId) }))
      .filter((x): x is { o: Order; m: Member } => !!x.m)
      .map(({ o, m }) => ({ id: o.id, who: initials(m.fio), group: this.groupTitle(m.groupKey), title: items.get(o.itemId)?.title ?? "мерч", price: o.price }));
    const groups = this.d
      .groups()
      .filter((g) => scope === 0 || g.course === scope)
      .map((g) => ({ key: g.key, title: g.title, course: g.course }));
    return { scope, claims, links, orders, groups, levels: LEVELS.map((l) => ({ ...l, label: pointsLabel(l) })), categories: CATEGORIES, penalty: { share: PENALTY_MONTH_SHARE } };
  }

  /** Одобрить заявку. points — для видов деятельности с вилкой (1–2): число в её пределах; без него — минимум. */
  approveClaim(v: Viewer, id: number, pointsRaw?: unknown): Json {
    const scope = this.scopeOrThrow(v);
    const c = this.d.store.claim(id);
    const m = c ? this.d.store.member(c.memberId) : null;
    if (!c || !m || !this.inScope(scope, m)) throw new VbError("Заявка не найдена.");
    if (this.organizer(m)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1). Отклони заявку.");
    const lvl = levelOf(c.level);
    const max = Math.max(c.points, lvl?.max ?? c.points);
    const points = pointsRaw === undefined || pointsRaw === null || pointsRaw === "" ? c.points : Number(pointsRaw);
    if (!Number.isInteger(points) || points < c.points || points > max) throw new VbError(`Можно начислить от ${c.points} до ${max}.`);
    const year = this.year();
    this.d.store.tx(() => {
      if (!this.d.store.decideClaim(id, "approved", v.uid, null, points)) throw new VbError("По заявке уже решили.");
      this.d.store.addOp({ memberId: m.id, year, kind: "earn", balance: points, rating: points, category: c.category, title: `${c.title}, ${lvl?.title ?? ""}`.replace(/, $/, ""), ref: `claim:${id}`, actorId: v.uid });
    });
    logger.info({ claim: id, member: m.id, points }, "вишбанк: заявка одобрена");
    const t = this.d.store.totals(m.id, year);
    this.say(m.userId, `🍒 <b>+${points} ${vishenok(points)}</b>\nОргкомитет одобрил заявку: ${esc(c.title)}.\nНа карте ${t.balance} · рейтинг ${t.rating}.`);
    return { ok: true, points };
  }

  rejectClaim(v: Viewer, id: number, reasonRaw: unknown): Json {
    const scope = this.scopeOrThrow(v);
    const c = this.d.store.claim(id);
    const m = c ? this.d.store.member(c.memberId) : null;
    if (!c || !m || !this.inScope(scope, m)) throw new VbError("Заявка не найдена.");
    const reason = String(reasonRaw ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || null;
    if (!this.d.store.decideClaim(id, "rejected", v.uid, reason)) throw new VbError("По заявке уже решили.");
    logger.info({ claim: id }, "вишбанк: заявка отклонена");
    this.say(m.userId, `🍒 Заявку «${esc(c.title)}» не одобрили.${reason ? `\nПричина: ${esc(reason)}` : ""}`);
    return { ok: true };
  }

  confirmLink(v: Viewer, memberId: number, yes: boolean): Json {
    const scope = this.scopeOrThrow(v);
    const m = this.d.store.member(memberId);
    if (!m || !this.inScope(scope, m) || m.linkState !== "pending") throw new VbError("Привязка не найдена.");
    const uid = m.userId;
    this.d.store.setLink(m.id, yes ? uid : null, yes ? "confirmed" : "none");
    logger.info({ member: m.id, yes }, "вишбанк: привязка решена");
    this.say(uid, yes ? "🍒 Оргкомитет подтвердил твою ВИШ-карту: обмен на мерч открыт." : "🍒 Оргкомитет не подтвердил привязку карты. Проверь, что выбрал себя, или напиши старосте курса.");
    return { ok: true };
  }

  /** Выдача мерча по коду, который назвал студент. */
  issue(v: Viewer, codeRaw: unknown): Json {
    const scope = this.scopeOrThrow(v);
    const code = String(codeRaw ?? "").replace(/\D/g, "");
    const o = code.length === 4 ? this.d.store.orderByCode(code) : null;
    const m = o ? this.d.store.member(o.memberId) : null;
    if (!o || !m || !this.inScope(scope, m)) throw new VbError("Такого кода нет среди ждущих выдачи.");
    if (!this.d.store.closeOrder(o.id, "issued", v.uid)) throw new VbError("Заказ уже выдан или отменён.");
    const title = this.d.store.item(o.itemId)?.title ?? "мерч";
    logger.info({ order: o.id }, "вишбанк: выдано");
    this.say(m.userId, `🍒 Выдано: ${esc(title)}. Спасибо, что участвуешь!`);
    // п. 4.7: выдача — с фото или видео и постом в соцсетях ВИШ под #вишенка_виш.
    return { ok: true, who: initials(m.fio), title, reminder: "Сфотографируй выдачу для соцсетей ВИШ: #вишенка_виш" };
  }

  /** Отменить бронь за студента (кончился мерч, не пришёл): баллы возвращаются. */
  staffCancel(v: Viewer, orderId: number): Json {
    const scope = this.scopeOrThrow(v);
    const o = this.d.store.order(orderId);
    const m = o ? this.d.store.member(o.memberId) : null;
    if (!o || !m || !this.inScope(scope, m)) throw new VbError("Заказ не найден.");
    const r = this.refund(o, v.uid, "Бронь снята оргкомитетом");
    this.say(m.userId, `🍒 Бронь на мерч снята, ${o.price} ${vishenok(o.price)} вернулись на карту.`);
    return r;
  }

  /** Поиск счёта для ручного начисления (список события, конкурс канала). */
  staffFind(v: Viewer, q: string): Json {
    const scope = this.scopeOrThrow(v);
    const n = normName(q);
    if (n.length < 2) return { found: [] };
    const found = this.d.store
      .allMembers()
      .filter((m) => this.inScope(scope, m) && normName(m.fio).startsWith(n))
      .slice(0, 10)
      .map((m) => ({ id: m.id, who: m.fio, group: this.groupTitle(m.groupKey) }));
    return { found };
  }

  /** Начисление или штраф без заявки. points > 0 — начисление, < 0 — штраф (п. 3.11, предел — п. 3.12). */
  award(v: Viewer, body: { member?: unknown; points?: unknown; category?: unknown; title?: unknown }): Json {
    const scope = this.scopeOrThrow(v);
    const m = this.d.store.member(Number(body.member));
    if (!m || !this.inScope(scope, m)) throw new VbError("Студент не найден.");
    const points = Number(body.points);
    if (!Number.isInteger(points) || points === 0 || Math.abs(points) > 50) throw new VbError("Сколько ВИШенок? От −50 до 50, не 0.");
    const title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (title.length < 3) throw new VbError(points > 0 ? "За что начисляем?" : "Причина штрафа?");
    if (points > 0 && this.organizer(m)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1 Положения).");
    const cat = points > 0 ? (categoryOf(String(body.category ?? ""))?.id ?? "other") : null;
    const year = this.year();
    let delta = points;
    this.d.store.tx(() => {
      if (points < 0) {
        delta = -this.penaltyRoom(m, year, -points);
        const t = this.d.store.totals(m.id, year);
        // Вычтенное «возвращается в банк» (п. 3.13); баланс ниже нуля не уходит.
        this.d.store.addOp({ memberId: m.id, year, kind: "penalty", balance: -Math.min(-delta, Math.max(0, t.balance)), rating: delta, title, actorId: v.uid });
      } else this.d.store.addOp({ memberId: m.id, year, kind: "earn", balance: points, rating: points, category: cat, title, actorId: v.uid });
    });
    logger.info({ member: m.id, points: delta }, "вишбанк: ручное начисление");
    this.say(m.userId, delta > 0 ? `🍒 <b>+${delta} ${vishenok(delta)}</b>: ${esc(title)}.` : `🍒 Штраф ${delta} ${vishenok(delta)}: ${esc(title)}.`);
    return { ok: true, points: delta };
  }

  /**
   * Сколько можно снять штрафом (п. 3.12): не больше половины баллов, набранных
   * в текущем месяце, не чаще раза в семестр, и рейтинг целиком не обнуляется.
   * Просили больше — снимаем, сколько можно; нельзя совсем — объясняем почему.
   */
  private penaltyRoom(m: Member, year: number, asked: number): number {
    const sem = semesterStartIso(this.now());
    const semStart = new Date(Date.parse(`${sem}T00:00:00Z`) - 3 * 60 * 60 * 1000).toISOString();
    if (this.d.store.penaltySince(m.id, semStart)) throw new VbError("В этом семестре штраф уже был: по п. 3.12 — не чаще раза в семестр.");
    const month = this.d.store.earnedSince(m.id, this.monthStartIso());
    const cap = Math.floor(month * PENALTY_MONTH_SHARE);
    if (cap < 1) throw new VbError(`В этом месяце студенту начислено ${month} ${vishenok(month)}: штраф — не больше половины баллов за текущий месяц (п. 3.12).`);
    const { rating } = this.d.store.totals(m.id, year);
    const room = Math.min(asked, cap, rating - 1);
    if (room < 1) throw new VbError("Полностью обнулять рейтинг нельзя (п. 3.12).");
    return room;
  }

  /**
   * Командное достижение (Приложение № 1): +1 каждому из группы по представлению
   * старосты. Кроме членов оргкомитета (п. 1.5.1). Возвращает, скольким начислили.
   */
  awardGroup(v: Viewer, body: { group?: unknown; title?: unknown; category?: unknown }): Json {
    const scope = this.scopeOrThrow(v);
    const g = this.group(String(body.group ?? ""));
    if (!g || (scope !== 0 && g.course !== scope)) throw new VbError("Группа не найдена.");
    const title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (title.length < 3) throw new VbError("За что начисляем группе?");
    const cat = categoryOf(String(body.category ?? ""))?.id ?? "social";
    const points = levelOf("team")!.points;
    const year = this.year();
    const members = this.d.store.membersOfGroup(g.key).filter((m) => !this.organizer(m));
    if (!members.length) throw new VbError("В списке премии этой группы никого нет.");
    this.d.store.tx(() => {
      for (const m of members) this.d.store.addOp({ memberId: m.id, year, kind: "earn", balance: points, rating: points, category: cat, title: `${title}, командное`, ref: `team:${g.key}`, actorId: v.uid });
    });
    logger.info({ count: members.length, points }, "вишбанк: командное начисление");
    for (const m of members) this.say(m.userId, `🍒 <b>+${points} ${vishenok(points)}</b> всей группе: ${esc(title)}.`);
    return { ok: true, count: members.length, points, group: g.title };
  }

  // ---------- аудит (решение 168) ----------

  /** Сверка журнала с заявками, заказами и переводами; только оргкомитет всех курсов и админы. */
  auditReport(): AuditResult & { year: number } {
    const r = auditLedger({
      members: this.d.store.allMembers(),
      ops: this.d.store.allOps(),
      claims: this.d.store.allClaims(),
      orders: this.d.store.allOrders(),
      canAward: (uid) => this.staffScope(uid) !== null,
      sequence: this.d.store.opsSequence(),
    });
    return { ...r, year: this.year() };
  }

  /** Журнал целиком и итоги по картам за текущий год — два CSV. */
  auditFiles(): Array<{ name: string; body: string }> {
    const ops = this.d.store.allOps();
    const members = this.d.store.allMembers();
    const year = this.year();
    const day = todayIso(this.now());
    return [
      { name: `vishbank-journal-${day}.csv`, body: ledgerCsv(ops, members, (k) => this.groupTitle(k)) },
      { name: `vishbank-totals-${year}-${day}.csv`, body: totalsCsv(ops, members, year, (k) => this.groupTitle(k)) },
    ];
  }

  private auditScope(v: Viewer): void {
    if (this.scopeOrThrow(v) !== 0) throw new VbError("Аудит — для оргкомитета всех курсов и админов.");
  }

  audit(v: Viewer): Json {
    this.auditScope(v);
    const r = this.auditReport();
    logger.info({ ok: r.ok, problems: r.problems.length, ops: r.stats.ops }, "вишбанк: аудит");
    return { ...r };
  }

  /** Прислать журнал и итоги файлами в бот (из мини-приложения скачать файл нельзя везде одинаково). */
  auditSend(v: Viewer): Json {
    this.auditScope(v);
    if (!this.d.sendFiles) throw new VbError("Отправка файлов недоступна — попроси админа: /vb_audit в боте.");
    const r = this.auditReport();
    this.d.sendFiles(v.uid, this.auditFiles(), auditCaption(r));
    return { ok: true };
  }

  // ---------- для бота ----------

  /** Баланс для строки в «🗂 Ещё»; null — карты нет. */
  balanceOf(uid: number): number | null {
    const m = this.d.store.memberByUser(uid);
    return m ? this.d.store.totals(m.id, this.year()).balance : null;
  }

  adminSummary(): { members: number; linked: number; pendingLinks: number; pendingClaims: number; booked: number; items: number; staff: Array<{ userId: number; course: number }> } {
    const all = this.d.store.allMembers();
    return {
      members: all.length,
      linked: all.filter((m) => m.linkState === "confirmed").length,
      pendingLinks: all.filter((m) => m.linkState === "pending").length,
      pendingClaims: this.d.store.pendingClaims().length,
      booked: this.d.store.bookedOrders().length,
      items: this.d.store.items().length,
      staff: this.d.store.staff(),
    };
  }

  setStaff(userId: number, course: number): void {
    this.d.store.setStaff(userId, course);
  }

  delStaff(userId: number): boolean {
    return this.d.store.delStaff(userId);
  }

  itemsAll(): Item[] {
    return this.d.store.items(true);
  }

  upsertItem(title: string, price: number, stock: number, photo: string | null): Item {
    return this.d.store.upsertItem(title, price, stock, photo);
  }

  hideItem(id: number): boolean {
    return this.d.store.hideItem(id);
  }

  // ---------- импорт таблицы оргкомитета ----------

  /**
   * Строки «ФИО;группа;рейтинг[;баланс]». Новые люди — новые счета; у уже
   * перенесённых в этом году остаток не дублируется (повторный импорт той же
   * таблицы безопасен). Возвращает числа для отчёта админу — без имён.
   */
  importRows(text: string, actorId: number, findGroup: (q: string) => LogicalGroup[]): { added: number; updated: number; skipped: number; bad: number[] } {
    const year = this.year();
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const bad: number[] = [];
    const lines = text.split(/\r?\n/);
    this.d.store.tx(() => {
      lines.forEach((line, i) => {
        if (!line.trim() || /^\s*(фио|№)/i.test(line)) return;
        const parts = line.split(/[;\t]/).map((x) => x.trim());
        const fio = cleanFio(parts[0] ?? "");
        const groups = parts[1] ? findGroup(parts[1]) : [];
        const rating = Number(parts[2] ?? 0);
        const balance = parts[3] !== undefined && parts[3] !== "" ? Number(parts[3]) : rating;
        if (!fio || groups.length !== 1 || !Number.isInteger(rating) || !Number.isInteger(balance) || rating < 0 || balance < 0) return void bad.push(i + 1);
        const g = groups[0]!;
        let m = this.d.store.findMember(fio, g.key);
        if (!m) {
          m = this.d.store.addMember(fio, g.key);
          added++;
        } else if (this.d.store.hasImport(m.id, year)) return void skipped++;
        else updated++;
        if (rating || balance) this.d.store.addOp({ memberId: m.id, year, kind: "import", balance, rating, category: "import", title: OP_TITLES.import, actorId });
      });
    });
    return { added, updated, skipped, bad };
  }
}

function opView(o: Op): Json {
  const base = { at: o.createdAt, balance: o.balance, rating: o.rating, kind: o.kind, category: o.category };
  switch (o.kind) {
    case "earn":
      return { ...base, title: o.title ?? OP_TITLES.earn, sub: categoryOf(o.category ?? "")?.title ?? "начисление", type: "earn" };
    case "import":
      return { ...base, title: OP_TITLES.import, sub: "заработано до ВИШБанка", type: "earn" };
    case "penalty":
      return { ...base, title: OP_TITLES.penalty, sub: o.title ?? "", type: "penalty" };
    case "spend":
      return { ...base, title: o.title ?? OP_TITLES.spend, sub: "обмен на мерч", type: "spend" };
    case "refund":
      return { ...base, title: o.title ?? OP_TITLES.refund, sub: "возврат на карту", type: "spend" };
    case "transfer_out":
      return { ...base, title: `Перевод: ${o.title ?? ""}`.trim(), sub: o.category ?? "перевод вишевцу", type: "transfer" };
    case "transfer_in":
      return { ...base, title: `От: ${o.title ?? ""}`.trim(), sub: o.category ?? "перевод", type: "transfer" };
  }
}

function claimView(c: Claim): Json {
  return {
    at: c.createdAt,
    category: c.category,
    balance: c.points,
    rating: c.points,
    kind: "claim",
    type: "claim",
    state: c.state,
    title: `${c.title}, ${levelOf(c.level)?.title ?? ""}`.replace(/, $/, ""),
    sub: c.state === "pending" ? "заявка · ждёт оргкомитет" : `не одобрено${c.reason ? `: ${c.reason}` : ""}`,
  };
}

/** Подпись к файлам аудита: итог сверки одной строкой и цифры. */
export function auditCaption(r: AuditResult): string {
  const errors = r.problems.filter((p) => p.level === "error").length;
  const warns = r.problems.length - errors;
  const head = r.ok ? "✅ Аудит ВИШБанка: всё сходится." : `❗ Аудит ВИШБанка: расхождений ${errors}.`;
  const s = r.stats;
  return [
    head + (warns ? ` Замечаний: ${warns}.` : ""),
    `Строк журнала: ${s.ops}, счетов: ${s.members}.`,
    `Начислено ${s.earned}, штрафов ${s.penalties}, обменов ${s.spent}, возвратов ${s.refunded}, переводов ${s.transferred}.`,
    r.seal ? `Пломба: строка ${r.seal.id}, отпечаток ${r.seal.hash.slice(0, 16)}. Сохрани это сообщение: в следующем аудите строка ${r.seal.id} должна иметь тот же отпечаток.` : "",
    "Журнал — все операции; итоги — баланс и рейтинг каждой карты за этот учебный год (сумма её строк журнала).",
  ]
    .filter(Boolean)
    .join("\n");
}
