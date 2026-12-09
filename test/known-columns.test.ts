import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnownPeople, parseKnownLine } from "../src/students/known.js";

const fileWith = (text: string): string => {
  const f = join(mkdtempSync(join(tmpdir(), "known5-")), "known.csv");
  writeFileSync(f, text, "utf8");
  return f;
};

describe("общая база людей: пять колонок (решение 179)", () => {
  const five = [
    "ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС",
    "Иванов Иван Иванович;@ivanov;;123456789;",
    "Петров Пётр Петрович;;max.ru/petrov;;987654321",
    "Сидорова Анна Сергеевна;;;555666777;",
    "Кузнецова Мария Олеговна;;;;444555666",
    "Без Связи Никакой;;;;",
  ].join("\n");

  it("любая колонка, кроме ФИО, может быть пустой", () => {
    const k = new KnownPeople(fileWith(five));
    expect(k.count()).toBe(4);
    expect(k.byTelegram(123456789, null)).toMatchObject({ person: { firstName: "Иван" }, byId: true });
    expect(k.byTelegram(1, "ivanov")).toMatchObject({ person: { firstName: "Иван" }, byId: false });
    expect(k.byTelegram(555666777, null)?.person.name).toBe("Сидорова Анна Сергеевна");
    expect(k.byMaxWho(987654321, null)).toMatchObject({ person: { firstName: "Пётр" }, byId: true });
    expect(k.byMaxWho(1, "petrov")).toMatchObject({ person: { firstName: "Пётр" }, byId: false });
    expect(k.byMaxWho(444555666, null)?.person.firstName).toBe("Мария");
    expect(k.byTelegram(444555666, null)).toBeNull();
  });

  it("id важнее ника: ник сменили и его занял другой — по id всё равно узнаём своего", () => {
    const k = new KnownPeople(fileWith("ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС\nИванов Иван Иванович;old_nick;;123456789;\n"));
    expect(k.byTelegram(123456789, "new_nick")).toMatchObject({ person: { firstName: "Иван" }, byId: true });
  });

  it("старый вид «ФИО;телеграм;макс» читается как раньше", () => {
    const k = new KnownPeople(fileWith("ФИО;Телеграм;МАКС\nИванов Иван Иванович;123456789;987654321\nПетров Пётр Петрович;petrov_tg;max.ru/petrov\n"));
    expect(k.byTelegram(123456789, null)?.byId).toBe(true);
    expect(k.byMaxWho(987654321, null)?.byId).toBe(true);
    expect(k.byUsername("petrov_tg")?.firstName).toBe("Пётр");
    expect(k.byMax(null, "petrov")?.firstName).toBe("Пётр");
  });

  it("перепутанные колонки не теряют человека: id в колонке ника и наоборот", () => {
    expect(parseKnownLine("Иванов Иван Иванович;123456789;;ivanov;")).toEqual({ name: "Иванов Иван Иванович", tg: ["id:123456789", "ivanov"], max: [] });
  });

  it("ник и id одного человека — это один человек: /whois не пишет «тёзки»", () => {
    const k = new KnownPeople(fileWith("ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС\nИванов Иван Иванович;ivanov;;123456789;\n"));
    expect(k.status("Иванов Иван Иванович", new Set(["ivanov"]))).toBe("uses");
    expect(k.status("Иванов Иван Иванович", new Set())).toBe("not-seen");
    expect(k.nameTakenByOther("Иванов Иван Иванович", "ivanov")).toBe(false);
    expect(k.nameTakenByOther("Иванов Иван Иванович", "someone_else")).toBe(true);
  });

  it("один id на двоих не узнаётся, а остальные ключи этих людей работают", () => {
    const k = new KnownPeople(fileWith("ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС\nИванов Иван Иванович;ivanov;;123456789;\nПетров Пётр Петрович;petrov;;123456789;\n"));
    expect(k.byTelegram(123456789, null)).toBeNull();
    expect(k.byUsername("ivanov")?.firstName).toBe("Иван");
    expect(k.byUsername("petrov")?.firstName).toBe("Пётр");
  });
});
