/** Свой адрес ВИШБанка (решение 177): VB_URL, кнопки и главная этого имени. */
import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { request } from "node:http";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import type { ScheduleService } from "../src/schedule/service.js";
import { VbStore } from "../src/vishbank/store.js";
import { VishBank } from "../src/vishbank/service.js";
import { createHttpServer, requestHost } from "../src/http/server.js";
import { vbAppUrl, vbHostOf } from "../src/http/publicUrl.js";
import { loadConfig } from "../src/config.js";
import { vbOpenKeyboard } from "../src/bot/handlers/vishbank.js";

describe("адрес мини-приложения", () => {
  it("VB_URL важнее PUBLIC_URL, путь /vb остаётся", () => {
    expect(vbAppUrl({ config: { PUBLIC_URL: "https://calendar.example", VB_URL: "https://vishbank.example" } })).toBe("https://vishbank.example/vb");
    expect(vbAppUrl({ config: { PUBLIC_URL: "https://calendar.example" } })).toBe("https://calendar.example/vb");
    expect(vbAppUrl({ config: { PUBLIC_URL: "http://calendar.example" } })).toBeUndefined();
  });

  it("кнопка под уведомлением ведёт на свой адрес", () => {
    const kb = vbOpenKeyboard({ config: { PUBLIC_URL: "https://calendar.example", VB_URL: "https://vishbank.example" } });
    expect(JSON.stringify(kb)).toContain("https://vishbank.example/vb");
  });

  it("VB_URL только HTTPS, без хвостового слэша", () => {
    const base = { BOT_TOKEN: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ", ADMIN_IDS: "7" };
    expect(loadConfig({ ...base, VB_URL: "https://vishbank.example/" } as NodeJS.ProcessEnv).VB_URL).toBe("https://vishbank.example");
    expect(loadConfig({ ...base, VB_URL: "http://vishbank.example" } as NodeJS.ProcessEnv).VB_URL).toBeUndefined();
    expect(loadConfig({ ...base } as NodeJS.ProcessEnv).VB_URL).toBeUndefined();
  });

  it("имя хоста и имя запроса", () => {
    expect(vbHostOf("https://VishBank.example")).toBe("vishbank.example");
    expect(vbHostOf(undefined)).toBeUndefined();
    expect(requestHost({ headers: { "x-forwarded-host": "VishBank.example", host: "slides.example" } })).toBe("vishbank.example");
    expect(requestHost({ headers: { host: "vishbank.example:443" } })).toBe("vishbank.example");
    expect(requestHost({ headers: {} })).toBeUndefined();
  });
});

describe("главная по имени ВИШБанка", () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  const get = (port: number, path: string, headers: Record<string, string>) =>
    new Promise<{ status: number; location?: string }>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path, headers }, (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, location: res.headers.location });
      });
      r.on("error", reject);
      r.end();
    });

  it("своё имя → 302 на /vb, имя календаря → главная календаря", async () => {
    const db = openDatabase(":memory:");
    const repo = new Repo(db);
    const service = { groups: () => [] } as unknown as ScheduleService;
    const bank = new VishBank({ store: new VbStore(db), groups: () => [], userGroup: () => null, isAdmin: () => false, admins: () => [], transfers: false, transferMonthLimit: 10 });
    server = createHttpServer({ repo, service, port: 0, host: "127.0.0.1", botToken: "1:x", vishbank: bank, vbHost: "vishbank.example" });
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    expect(await get(port, "/?x=1", { host: "slides.example", "x-forwarded-host": "vishbank.example" })).toEqual({ status: 302, location: "/vb?x=1" });
    expect(await get(port, "/", { host: "vishbank.example" })).toEqual({ status: 302, location: "/vb" });
    expect((await get(port, "/", { host: "calendar.example" })).status).toBe(200);
    expect((await get(port, "/vb", { host: "vishbank.example" })).status).toBe(200);
  });
});
