import { describe, expect, it } from "vitest";
import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PortalHttp, PortalUnavailableError, describePortalError, isNetworkError } from "../src/portal/http.js";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { markNamesakes, peopleLine, hitLabel, type PersonHit } from "../src/people/search.js";
import { failedText } from "../src/people/profile.js";

/** Порт, на котором точно никто не слушает: соединение отклоняется сразу. */
async function deadPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

describe("портал лежит по сети", () => {
  it("после неудачи следующие запросы отвечают сразу, не вставая в очередь", async () => {
    const port = await deadPort();
    const http = new PortalHttp({ minGapMs: 0, timeoutMs: 2000 });
    const url = `http://127.0.0.1:${port}/`;
    const first = await http.get(url).catch((e: unknown) => e);
    expect(isNetworkError(first)).toBe(true);
    expect(http.downSince).not.toBeNull();
    const before = http.requestCount;
    const t0 = Date.now();
    const second = await http.get(url).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(PortalUnavailableError);
    expect(Date.now() - t0).toBeLessThan(50);
    // Запрос даже не ушёл в сеть.
    expect(http.requestCount).toBe(before);
    expect(describePortalError(second)).toMatch(/недоступен по сети/);
  }, 20_000);

  it("сбой чужого хоста (фото на CDN) не объявляет портал лежащим", async () => {
    const port = await deadPort();
    const http = new PortalHttp({ minGapMs: 0, timeoutMs: 2000 });
    // Хост фото — не портал: запрос анонимный, его сбой — только его.
    const res = await http.getBytesFollow(`http://127.0.0.1:${port}/photo.jpg`, 1000, "tt.chuvsu.ru").catch((e: unknown) => e);
    expect(isNetworkError(res)).toBe(true);
    expect(http.downSince).toBeNull();
    expect(http.unavailable()).toBeNull();
  }, 20_000);

  it("сетевую ошибку админ видит как недоступность портала, а не как TypeError", () => {
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    expect(describePortalError(err)).toBe("портал недоступен по сети (ECONNREFUSED): это не ошибка бота, опрос повторится сам");
  });

  it("карточка преподавателя честно говорит, что лежит сайт", () => {
    expect(failedText({ down: true })).toMatch(/Сайт расписания ЧувГУ сейчас не отвечает/);
    expect(failedText({})).toMatch(/портал не ответил/);
  });
});

describe("тёзки в поиске", () => {
  const repo = new Repo(openDatabase(path.join(mkdtempSync(path.join(tmpdir(), "vish-")), "t.db")));
  const row = { vish: true, subjects: [], degree: null, photoUrl: null, photoFileId: null, source: "portal" as const, checkedAt: new Date().toISOString() };
  repo.upsertTeacherMap({ ...row, key: "t1", teacherId: 1, name: "Петров Кирилл Алексеевич", groups: ["ВИШ-12-24"], department: null });
  repo.upsertTeacherMap({ ...row, key: "t2", teacherId: 2, name: "Петров Кирилл Алексеевич", groups: [], department: "Кафедра Промышленной электроники" });
  const t = (id: number, name: string): PersonHit => ({ ref: { kind: "teacher", id }, role: "teacher", name, fuzzy: false, score: 8, vish: true });

  it("у полных тёзок кнопки различаются группами или кафедрой", () => {
    const hits = markNamesakes({ repo }, [t(1, "Петров Кирилл Алексеевич"), t(2, "Петров Кирилл Алексеевич"), t(3, "Петров Виктор Николаевич")]);
    expect(hits.map((h) => hitLabel(h))).toEqual(["👨‍🏫 Петров Кирилл Алексеевич (ВИШ) · 12-24", "👨‍🏫 Петров Кирилл Алексеевич (ВИШ) · каф. ПЭ", "👨‍🏫 Петров Виктор Николаевич (ВИШ)"]);
  });

  it("одинаковые инициалы разных людей в строке «Люди» — полным именем", () => {
    expect(peopleLine([t(3, "Петров Виктор Николаевич"), t(4, "Петров Виталий Николаевич"), t(5, "Петров Владимир Сергеевич")])).toBe(
      "Петров Виктор Николаевич (ВИШ); Петров Виталий Николаевич (ВИШ); Петров В. С. (ВИШ)",
    );
  });
});

describe("вход при лежащем портале", () => {
  it("сетевая ошибка не сажает бота гостем на полчаса", async () => {
    const { PortalClient } = await import("../src/portal/client.js");
    const portal = new PortalClient({ minGapMs: 0, credentials: { login: "x", password: "y" } });
    (portal.http as unknown as { post: () => Promise<never> }).post = () => Promise.reject(new TypeError("fetch failed"));
    await expect(portal.login()).rejects.toThrow("fetch failed");
    expect(portal.mode().mode).toBe("account");
  });
});
