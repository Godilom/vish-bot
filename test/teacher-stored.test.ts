import { describe, expect, it } from "vitest";
import { parseTeacherSchedule } from "chuvsu-js/parsers";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { TeacherService } from "../src/portal/teachers.js";
import type { PortalClient } from "../src/portal/client.js";
import type { ScheduleService } from "../src/schedule/service.js";
import { storedNote } from "../src/people/profile.js";

const html = `<table id="techtt"><tbody>
  <tr><td id="trd20261124" class="trfd trdata">24 Ноябрь 2026<br>Вторник</td><td id="td20261124t653" class="trdata"><div id="tdd20261124t653" class="tdd"><table width="100%"><tr><td >В-306 <span style="color: blue;">Теория вероятностей</span> (Экз)<br>08:20 - 09:40</td></tr></table></div></td></tr>
</tbody></table>`;

describe("сайт расписания лёг — карточка преподавателя из сохранённой копии", () => {
  it("после удачного показа копия в базе; при падении сайта пары берутся из неё с пометкой", async () => {
    const days = parseTeacherSchedule(html).filter((d) => !!d.date);
    let down = false;
    const portal = {
      getTeacherPage: async () => {
        if (down) throw new TypeError("fetch failed");
        return { days, info: { name: "Иванова Ирина Ивановна" }, weekMarker: null };
      },
      getTeacherPpaPage: async () => {
        if (down) throw new TypeError("fetch failed");
        return null;
      },
    } as unknown as PortalClient;
    const schedule = { semesterFor: () => 1, sessionFor: () => 2, weekOneMonday: () => "2026-09-01" } as unknown as ScheduleService;
    const repo = new Repo(openDatabase(":memory:"));
    const fresh = await new TeacherService(portal, repo, schedule).lessons({ id: 653, name: "Иванова И. И." }, "2026-11-24", "2026-11-24");
    expect(fresh.storedAt).toBeNull();
    expect(fresh.lessons.map((o) => o.subject)).toContain("Теория вероятностей");

    down = true;
    // Новый сервис — как после перезапуска: в памяти ничего, только база.
    const stale = await new TeacherService(portal, repo, schedule).lessons({ id: 653, name: "Иванова И. И." }, "2026-11-24", "2026-11-24");
    expect(stale.storedAt).toBeTypeOf("number");
    expect(stale.lessons.map((o) => o.subject)).toContain("Теория вероятностей");
    expect(stale.fullName).toBe("Иванова Ирина Ивановна");
    expect(storedNote(stale)).toMatch(/^⚠️ Сайт расписания ЧувГУ не отвечает\. Показываю сохранённое расписание от \d\d\.\d\d в \d\d:\d\d/);
  });

  it("копии нет — ошибка, как раньше (карточка скажет, что сайт не отвечает)", async () => {
    const portal = { getTeacherPage: async () => Promise.reject(new TypeError("fetch failed")), getTeacherPpaPage: async () => null } as unknown as PortalClient;
    const schedule = { semesterFor: () => 1, sessionFor: () => 2, weekOneMonday: () => "2026-09-01" } as unknown as ScheduleService;
    await expect(new TeacherService(portal, new Repo(openDatabase(":memory:")), schedule).lessons({ id: 1, name: "x" }, "2026-11-24", "2026-11-24")).rejects.toThrow("fetch failed");
  });
});
