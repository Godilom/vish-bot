/** Два входа в ВИШБанк (решение 184): VB_URL_ALT, кнопки и запоминание рабочего входа. */
import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import type { ScheduleService } from "../src/schedule/service.js";
import { VbStore } from "../src/vishbank/store.js";
import { VishBank } from "../src/vishbank/service.js";
import { createHttpServer } from "../src/http/server.js";
import { vbAltUrl } from "../src/http/publicUrl.js";
import { loadConfig } from "../src/config.js";
import { vbOpenKeyboard } from "../src/bot/handlers/vishbank.js";
import { VB_ALT_LABEL, vbLinks, vbMirrorOf, vbNoteHost } from "../src/vishbank/mirror.js";
import { MAX_UID_BASE } from "../src/max/store.js";

const TG = "123456:VB_TEST_TOKEN_abcdefghij";
const cfg = { PUBLIC_URL: "https://calendar.example", VB_URL: "https://vishbank.example", VB_URL_ALT: "https://bank-eu.example" };

function meta() {
  const m = new Map<string, string>();
  let writes = 0;
  return {
    getMeta: (k: string) => m.get(k) ?? null,
    setMeta: (k: string, v: string) => {
      writes++;
      m.set(k, v);
    },
    writes: () => writes,
  };
}

function sign(userId: number): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: "q1", user: JSON.stringify({ id: userId, first_name: "S" }) };
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort();
  const secret = createHmac("sha256", "WebAppData").update(TG).digest();
  return new URLSearchParams({ ...fields, hash: createHmac("sha256", secret).update(pairs.join("\n")).digest("hex") }).toString();
}

describe("второй вход ВИШБанка", () => {
  it("VB_URL_ALT: только HTTPS, без хвостового слэша; совпадает с основным — второго входа нет", () => {
    const base = { BOT_TOKEN: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ", ADMIN_IDS: "7" };
    expect(loadConfig({ ...base, VB_URL_ALT: "https://bank-eu.example/" } as NodeJS.ProcessEnv).VB_URL_ALT).toBe("https://bank-eu.example");
    expect(loadConfig({ ...base, VB_URL_ALT: "http://bank-eu.example" } as NodeJS.ProcessEnv).VB_URL_ALT).toBeUndefined();
    expect(vbAltUrl({ config: cfg })).toBe("https://bank-eu.example/vb");
    expect(vbAltUrl({ config: { ...cfg, VB_URL_ALT: cfg.VB_URL } })).toBeUndefined();
    expect(vbAltUrl({ config: { PUBLIC_URL: "https://calendar.example" } })).toBeUndefined();
  });

  it("без VB_URL_ALT — одна кнопка, как раньше", () => {
    expect(vbLinks({ config: { VB_URL: "https://vishbank.example" } }, 42)).toEqual({ url: "https://vishbank.example/vb" });
    const kb = JSON.stringify(vbOpenKeyboard({ config: { VB_URL: "https://vishbank.example" } }, 42));
    expect(kb).not.toContain(VB_ALT_LABEL.alt);
  });

  it("по умолчанию главная — основной вход, рядом «Вход с VPN»", () => {
    const repo = meta();
    expect(vbLinks({ config: cfg, repo }, 42)).toEqual({ url: "https://vishbank.example/vb", other: { text: VB_ALT_LABEL.alt, url: "https://bank-eu.example/vb" } });
    const kb = JSON.stringify(vbOpenKeyboard({ config: cfg, repo }, 42));
    expect(kb).toContain("https://vishbank.example/vb");
    expect(kb).toContain("https://bank-eu.example/vb");
  });

  it("открылся второй вход — он становится главным; вернулся на основной — обратно", () => {
    const repo = meta();
    expect(vbNoteHost(repo, { config: cfg }, 42, "Bank-EU.example")).toBe("alt");
    expect(vbMirrorOf(repo, 42)).toBe("alt");
    expect(vbLinks({ config: cfg, repo }, 42)).toEqual({ url: "https://bank-eu.example/vb", other: { text: VB_ALT_LABEL.main, url: "https://vishbank.example/vb" } });
    // Другим людям ничего не меняется.
    expect(vbLinks({ config: cfg, repo }, 43)?.url).toBe("https://vishbank.example/vb");
    // Повторное открытие тем же входом в базу не пишет.
    const before = repo.writes();
    vbNoteHost(repo, { config: cfg }, 42, "bank-eu.example");
    expect(repo.writes()).toBe(before);
    expect(vbNoteHost(repo, { config: cfg }, 42, "vishbank.example")).toBe("main");
    expect(vbLinks({ config: cfg, repo }, 42)?.url).toBe("https://vishbank.example/vb");
  });

  it("без второго входа ничего не пишет", () => {
    const repo = meta();
    expect(vbNoteHost(repo, { config: { VB_URL: "https://vishbank.example" } }, 42, "vishbank.example")).toBeUndefined();
    expect(repo.writes()).toBe(0);
  });

  it("МАКС: адрес мини-приложения один на всех — без второй кнопки", () => {
    const repo = meta();
    const uid = MAX_UID_BASE + 5;
    vbNoteHost(repo, { config: cfg }, uid, "bank-eu.example");
    expect(vbLinks({ config: cfg, repo }, uid)).toEqual({ url: "https://vishbank.example/vb" });
  });
});

describe("страница сообщает, с какого входа открылась", () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  it("op state с host → vbSeenHost(uid, host); другие запросы и ошибки — нет", async () => {
    const db = openDatabase(":memory:");
    const repo = new Repo(db);
    repo.touchUser(42, null, "S");
    const service = { groups: () => [] } as unknown as ScheduleService;
    const bank = new VishBank({ store: new VbStore(db), groups: () => [], userGroup: () => null, isAdmin: (uid) => uid === 42, admins: () => [42], transfers: false, transferMonthLimit: 10 });
    const seen: Array<[number, string]> = [];
    server = createHttpServer({ repo, service, port: 0, host: "127.0.0.1", botToken: TG, vishbank: bank, vbSeenHost: (uid, host) => seen.push([uid, host]) });
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (body: Record<string, unknown>) => fetch(`${base}/vb/api`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await call({ initData: sign(42), platform: "tg", op: "state", host: "bank-eu.example" })).status).toBe(200);
    expect(seen).toEqual([[42, "bank-eu.example"]]);
    await call({ initData: sign(42), platform: "tg", op: "seen", host: "vishbank.example" });
    expect((await call({ initData: "hash=" + "0".repeat(64), op: "state", host: "vishbank.example" })).status).toBe(401);
    expect(seen).toHaveLength(1);
  });

  it("страница шлёт своё имя хоста в op state", async () => {
    const { vbAsset } = await import("../src/vishbank/assets.js");
    expect(vbAsset("index.html")?.body.toString("utf8")).toContain('op === "state" ? { host: location.hostname }');
  });
});
