import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase } from "../src/db/index.js";

describe("Db.transaction: вложенные вызовы", () => {
  const db = openDatabase(path.join(mkdtempSync(path.join(tmpdir(), "vish-tx-")), "t.db"));
  db.exec("CREATE TABLE t (v INTEGER)");
  const count = (): number => (db.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;

  it("транзакция внутри транзакции не падает и фиксируется вместе с внешней", () => {
    db.transaction(() => {
      db.prepare("INSERT INTO t (v) VALUES (1)").run();
      db.transaction(() => db.prepare("INSERT INTO t (v) VALUES (2)").run())();
    })();
    expect(count()).toBe(2);
  });

  it("ошибка во вложенной откатывает только её, внешняя продолжается", () => {
    db.transaction(() => {
      db.prepare("INSERT INTO t (v) VALUES (3)").run();
      expect(() =>
        db.transaction(() => {
          db.prepare("INSERT INTO t (v) VALUES (4)").run();
          throw new Error("boom");
        })(),
      ).toThrow("boom");
    })();
    expect((db.prepare("SELECT group_concat(v) AS s FROM (SELECT v FROM t ORDER BY v)").get() as { s: string }).s).toBe("1,2,3");
  });

  it("ошибка во внешней откатывает и вложенную", () => {
    expect(() =>
      db.transaction(() => {
        db.transaction(() => db.prepare("INSERT INTO t (v) VALUES (5)").run())();
        throw new Error("outer");
      })(),
    ).toThrow("outer");
    expect(count()).toBe(3);
  });
});
