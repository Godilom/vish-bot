/**
 * Один вход для страницы ВИШБанка: POST /vb/api { initData, platform, op, … }.
 * Подпись проверяет auth.ts, здесь — выбор действия и ответ «как есть».
 */
import { logger } from "../logger.js";
import { authVb, type VbAuthDeps } from "./auth.js";
import { VbError, type VishBank } from "./service.js";

export interface VbApiResult {
  status: number;
  json: Record<string, unknown>;
}

export function vbApi(bank: VishBank, auth: VbAuthDeps, body: Record<string, unknown>, now = Date.now()): VbApiResult & { uid?: number } {
  const a = authVb(auth, String(body.initData ?? ""), String(body.platform ?? "tg"), now);
  if (!a.ok) return { status: a.status, json: { error: a.error } };
  if (!bank.canUse(a.uid)) return { status: 403, json: { error: "ВИШБанк скоро откроется — бот пришлёт весточку." } };
  const v = { uid: a.uid, fio: a.fio };
  const id = Number(body.id);
  try {
    const json = ((): Record<string, unknown> => {
      switch (String(body.op ?? "state")) {
        case "state":
          return bank.state(v);
        case "seen":
          return bank.seen(v);
        case "find":
          return bank.find(v, String(body.q ?? ""));
        case "link":
          return bank.link(v, id);
        case "linkNew":
          return bank.linkNew(v, String(body.fio ?? ""));
        case "claim":
          return bank.claim(v, body);
        case "order":
          return bank.order(v, id);
        case "cancelOrder":
          return bank.cancelOrder(v, id);
        case "recipients":
          return bank.recipients(v, String(body.q ?? ""));
        case "transfer":
          return bank.transfer(v, body);
        case "staff":
          return bank.staffState(v);
        case "approve":
          return bank.approveClaim(v, id, body.points);
        case "reject":
          return bank.rejectClaim(v, id, body.reason);
        case "confirmLink":
          return bank.confirmLink(v, id, body.yes !== false);
        case "issue":
          return bank.issue(v, body.code);
        case "staffCancel":
          return bank.staffCancel(v, id);
        case "staffFind":
          return bank.staffFind(v, String(body.q ?? ""));
        case "award":
          return bank.award(v, body);
        case "awardGroup":
          return bank.awardGroup(v, body);
        case "audit":
          return bank.audit(v);
        case "auditSend":
          return bank.auditSend(v);
        default:
          throw new VbError("Неизвестное действие.");
      }
    })();
    return { status: 200, json, uid: a.uid };
  } catch (err) {
    if (err instanceof VbError) return { status: 400, json: { error: err.message }, uid: a.uid };
    logger.warn({ err: (err as Error).name, op: String(body.op ?? "").slice(0, 20) }, "вишбанк споткнулся");
    return { status: 500, json: { error: "Что-то пошло не так, попробуй ещё раз." }, uid: a.uid };
  }
}
