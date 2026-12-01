/**
 * Жеребьёвка Тайного Санты — чистая функция, без базы и Telegram.
 *
 * Назначения — рёбра «кто дарит → кому». После первой жеребьёвки они образуют
 * один большой круг. Потом круг рвётся: админ убрал человека (рёбра к нему и от
 * него пропадают), кто-то записался позже (у него рёбер нет). Тогда граф —
 * несколько уцелевших кругов и «цепочки»: путь от того, кому никто не дарит
 * (голова), до того, кто никому не дарит (хвост). Новичок — цепочка из одного.
 *
 * Дораспределение не трогает готовые пары: цепочки перемешиваются и сцепляются
 * в один круг (хвост одной дарит голове следующей). Каждый «оставшийся без
 * пары» получает пару, а уже получившие подопечного его сохраняют. Первая
 * жеребьёвка — тот же случай, где все цепочки из одного человека: выходит
 * случайный круг на всех (алгоритм Саттоло), без пар «дарим друг другу», пока
 * участников больше двух.
 *
 * Единственный случай, где без перестановки не обойтись: свободен ровно один
 * человек и ему некому дарить, кроме себя. Тогда он встраивается в случайное
 * готовое ребро A → B: A → он → B. У A меняется подопечный — его в ответе
 * отмечаем отдельно, чтобы бот предупредил.
 */
import { randomInt } from "node:crypto";

export interface DrawInput {
  /** Участники с законченной регистрацией. */
  players: readonly number[];
  /** Уже назначенные пары: кто → кому (лишние, к выбывшим, отбрасываются). */
  assigned: ReadonlyMap<number, number>;
}

export interface DrawResult {
  /** Новые пары (кто → кому). Старые, что не менялись, сюда не входят. */
  added: Map<number, number>;
  /** Кто уже знал своего подопечного, а теперь он другой. */
  reassigned: number[];
}

export type DrawError = "too-few" | "nothing-to-do";

/** Случайное целое [0, n): криптостойкий генератор, чтобы итоги нельзя было предсказать. */
export type Rand = (n: number) => number;
const cryptoRand: Rand = (n) => randomInt(n);

function shuffle<T>(items: T[], rand: Rand): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

/** Действующие пары: только между участниками и без «сам себе». */
export function cleanAssigned(players: readonly number[], assigned: ReadonlyMap<number, number>): Map<number, number> {
  const set = new Set(players);
  const out = new Map<number, number>();
  const taken = new Set<number>();
  for (const [giver, to] of assigned) {
    if (!set.has(giver) || !set.has(to) || giver === to || taken.has(to)) continue;
    out.set(giver, to);
    taken.add(to);
  }
  return out;
}

/** Цепочки «голова … хвост»: участники, у которых нет пары хотя бы с одной стороны. */
export function freeChains(players: readonly number[], assigned: ReadonlyMap<number, number>): number[][] {
  const next = cleanAssigned(players, assigned);
  const hasSanta = new Set(next.values());
  const chains: number[][] = [];
  for (const p of players) {
    if (hasSanta.has(p)) continue;
    const chain = [p];
    let cur = p;
    while (next.has(cur)) {
      cur = next.get(cur)!;
      chain.push(cur);
    }
    chains.push(chain);
  }
  return chains;
}

/** Сколько участников ждут пару: никому не дарят или им никто не дарит. */
export function unpairedCount(players: readonly number[], assigned: ReadonlyMap<number, number>): number {
  const next = cleanAssigned(players, assigned);
  const hasSanta = new Set(next.values());
  return players.filter((p) => !next.has(p) || !hasSanta.has(p)).length;
}

export function planDraw(input: DrawInput, rand: Rand = cryptoRand): DrawResult | DrawError {
  if (input.players.length < 2) return "too-few";
  const current = cleanAssigned(input.players, input.assigned);
  const chains = freeChains(input.players, current);
  if (!chains.length) return "nothing-to-do";
  const added = new Map<number, number>();
  const reassigned: number[] = [];
  if (chains.length === 1 && chains[0]!.length === 1) {
    // Один свободный человек: встраиваем его в готовую пару A → B.
    const lone = chains[0]![0]!;
    const edges = [...current.entries()];
    if (!edges.length) return "too-few";
    const [a, b] = edges[rand(edges.length)]!;
    added.set(a, lone);
    added.set(lone, b);
    reassigned.push(a);
    return { added, reassigned };
  }
  shuffle(chains, rand);
  for (let i = 0; i < chains.length; i++) {
    const tail = chains[i]!.at(-1)!;
    const head = chains[(i + 1) % chains.length]![0]!;
    added.set(tail, head);
  }
  return { added, reassigned };
}
