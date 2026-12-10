import { BattlerIndex } from "#enums/battler-index";
import { MoveId } from "#enums/move-id";
import { SpeciesId } from "#enums/species-id";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  candidateTurns,
  compareSafety,
  isGoal,
  keepBest,
  replacementOrders,
  screeningTurns,
  seededRandom,
} from "../beam.ts";
import { CHEAP_FAINT_COST, score, segmentsLeft } from "../encounter.ts";
import type { Job, JobResult } from "../executor.ts";
import type { BattleState, PokemonState } from "../types.ts";
import { type JobRunner, serveQueue, WorkQueue, workForQueue } from "../work-queue.ts";

// The parts of the search that need no game: the score, the turns tried, the lines kept and the work queue.

function pokemon(fields: Partial<PokemonState> = {}): PokemonState {
  return {
    species: SpeciesId.BULBASAUR,
    name: "Bulbasaur",
    hp: 100,
    maxHp: 100,
    fainted: false,
    onField: false,
    shields: 0,
    status: "-",
    tags: [],
    abilitySuppressed: false,
    lastMove: undefined,
    turnsOnField: 0,
    moveOptions: [],
    berries: {},
    ...fields,
  };
}

/** An enemy, on the field unless it fainted, as the simulator reports one that has not fled. */
function enemy(fields: Partial<PokemonState> = {}): PokemonState {
  return pokemon({ onField: !fields.fainted, ...fields });
}

function battle(fields: Partial<BattleState> = {}): BattleState {
  return {
    turnsPlayed: 0,
    gameOver: false,
    player: [pokemon({ species: SpeciesId.SNORLAX, onField: true })],
    field: [SpeciesId.SNORLAX],
    foe: enemy({ species: SpeciesId.MAGIKARP }),
    catchTarget: enemy({ species: SpeciesId.FEEBAS }),
    messages: [],
    ...fields,
  };
}

/** A boss of 11 segments of 100 HP each, with all 10 shields, as before turn 1. */
const boss = enemy({ hp: 1100, maxHp: 1100, shields: 10 });

describe("segmentsLeft", () => {
  it("counts every segment of a boss with all its shields", () => {
    expect(segmentsLeft(boss, boss)).toBe(11);
  });

  it("counts a broken shield after a heal has refilled the HP", () => {
    expect(segmentsLeft({ ...boss, shields: 9 }, boss)).toBe(10);
  });

  it("counts the HP above the next shield as one segment at most", () => {
    expect(segmentsLeft({ ...boss, hp: 1100, shields: 8 }, boss)).toBe(9);
    expect(segmentsLeft({ ...boss, hp: 950, shields: 9 }, boss)).toBe(9.5);
  });

  it("counts all the HP once no shield is left", () => {
    expect(segmentsLeft({ ...boss, hp: 1100, shields: 0 }, boss)).toBe(11);
    expect(segmentsLeft({ ...boss, hp: 250, shields: 0 }, boss)).toBe(2.5);
  });

  it("measures a Pokemon that is not a boss in its whole HP", () => {
    const wild = pokemon({ hp: 40 });
    expect(segmentsLeft(wild, pokemon())).toBe(0.4);
  });

  it("counts a Sitrus Berry as a quarter of the HP still to lose", () => {
    expect(segmentsLeft(pokemon({ berries: { SITRUS: 1 } }), pokemon())).toBe(1.25);
  });
});

describe("score", () => {
  const initial = battle({ foe: boss });

  it("drops a line where the catch target faints or flees, or the run ends", () => {
    expect(score(battle({ foe: boss, catchTarget: enemy({ fainted: true, hp: 0 }) }), initial)).toBe(
      Number.NEGATIVE_INFINITY,
    );
    expect(score(battle({ foe: boss, catchTarget: enemy({ onField: false }) }), initial)).toBe(
      Number.NEGATIVE_INFINITY,
    );
    expect(score(battle({ foe: boss, gameOver: true }), initial)).toBe(Number.NEGATIVE_INFINITY);
  });

  it("ranks a broken shield above none, though a heal refilled the HP", () => {
    expect(score(battle({ foe: { ...boss, shields: 9 } }), initial)).toBeGreaterThan(score(initial, initial));
  });

  it("ranks lasting effects on the foe above none", () => {
    expect(score(battle({ foe: { ...boss, tags: ["SALT_CURED"] } }), initial)).toBeGreaterThan(score(initial, initial));
    expect(score(battle({ foe: { ...boss, abilitySuppressed: true } }), initial)).toBeGreaterThan(
      score(initial, initial),
    );
  });

  it("ranks a fainted Pokemon of yours below none", () => {
    const fainted = battle({ foe: boss, player: [pokemon({ species: SpeciesId.SNORLAX, fainted: true, hp: 0 })] });
    expect(score(fainted, initial)).toBeLessThan(score(initial, initial));
  });

  it("with cheap faints, ranks a faint that breaks a shield above no faint and no progress", () => {
    const sacrifice = battle({
      foe: { ...boss, shields: 9 },
      player: [pokemon({ species: SpeciesId.SNORLAX, fainted: true, hp: 0 })],
    });
    expect(score(sacrifice, initial)).toBeLessThan(score(initial, initial));
    expect(score(sacrifice, initial, CHEAP_FAINT_COST)).toBeGreaterThan(score(initial, initial, CHEAP_FAINT_COST));
  });

  it("counts the catch target's lost segments a little against a line, but not effects on it", () => {
    const damaged = battle({ foe: boss, catchTarget: enemy({ hp: 50 }) });
    expect(score(damaged, initial)).toBeLessThan(score(initial, initial));
    // Breaking a shield on the foe outweighs losing a segment of the catch target.
    expect(score(battle({ foe: { ...boss, shields: 9 }, catchTarget: enemy({ hp: 1 }) }), initial)).toBeGreaterThan(
      score(initial, initial),
    );
    expect(score(battle({ foe: boss, catchTarget: enemy({ tags: ["SEEDED"], status: "TOXIC" }) }), initial)).toBe(
      score(initial, initial),
    );
  });
});

describe("candidateTurns", () => {
  const tackle = { kind: "move" as const, move: MoveId.TACKLE, target: BattlerIndex.ENEMY };
  const growl = { kind: "move" as const, move: MoveId.GROWL };
  const state = battle({
    player: [
      pokemon({ species: SpeciesId.SNORLAX, onField: true, moveOptions: [tackle, { ...tackle, tera: true }] }),
      pokemon({ species: SpeciesId.CHANSEY, onField: true, moveOptions: [growl, { ...growl, tera: true }] }),
      pokemon({ species: SpeciesId.EEVEE }),
      pokemon({ species: SpeciesId.PIKACHU, fainted: true, hp: 0 }),
    ],
    field: [SpeciesId.SNORLAX, SpeciesId.CHANSEY],
  });
  const turns = candidateTurns(state);

  it("pairs every command of one Pokemon with every command of the other", () => {
    // Three commands each, less two switches to the same Pokemon and two teras.
    expect(turns).toHaveLength(7);
  });

  it("never switches both to the same Pokemon, teras twice, or sends in a fainted Pokemon", () => {
    for (const turn of turns) {
      const actions = Object.values(turn);
      expect(actions.filter(action => action?.kind === "switch")).not.toHaveLength(2);
      expect(actions.filter(action => action?.kind === "move" && action.tera)).not.toHaveLength(2);
      expect(actions).not.toContainEqual({ kind: "switch", species: SpeciesId.PIKACHU });
    }
  });

  it("samples every command of each Pokemon at least once when screening, the same way for the same seed", () => {
    const sample = screeningTurns(state, seededRandom(1));
    for (const species of state.field) {
      const commands = new Set(turns.map(turn => JSON.stringify(turn[species])));
      expect(new Set(sample.map(turn => JSON.stringify(turn[species])))).toEqual(commands);
    }
    expect(screeningTurns(state, seededRandom(1))).toEqual(sample);
  });
});

describe("choosing lines", () => {
  it("keeps the best lines in order, the earliest first among equals", () => {
    const kept: { score: number; name: string }[] = [];
    for (const [name, value] of [["a", 1], ["b", 5], ["c", 3], ["d", 5], ["e", 4]] as const) {
      keepBest(kept, { score: value, name }, 3);
    }
    expect(kept.map(node => node.name)).toEqual(["b", "d", "e"]);
  });

  it("prefers fewer faints, then more HP left", () => {
    const healthy = battle({ player: [pokemon({ hp: 50 })] });
    const healthier = battle({ player: [pokemon({ hp: 90 })] });
    const fainted = battle({ player: [pokemon({ hp: 100 }), pokemon({ fainted: true, hp: 0 })] });
    const ordered = [fainted, healthy, healthier].sort(compareSafety);
    expect(ordered).toEqual([healthier, healthy, fainted]);
  });

  it("counts a line as a goal only when the foe faints or flees and the catch target and the run go on", () => {
    expect(isGoal(battle({ foe: enemy({ fainted: true }) }))).toBe(true);
    expect(isGoal(battle({ foe: enemy({ onField: false }) }))).toBe(true);
    expect(isGoal(battle())).toBe(false);
    expect(isGoal(battle({ foe: enemy({ fainted: true }), catchTarget: enemy({ fainted: true }) }))).toBe(false);
    expect(isGoal(battle({ foe: enemy({ fainted: true }), catchTarget: enemy({ onField: false }) }))).toBe(false);
    expect(isGoal(battle({ foe: enemy({ fainted: true }), gameOver: true }))).toBe(false);
  });

  it("answers replacement prompts in every order", () => {
    const bench = [SpeciesId.EEVEE, SpeciesId.PIKACHU, SpeciesId.MEW];
    expect(replacementOrders(bench, 0)).toEqual([[]]);
    expect(replacementOrders(bench, 1)).toEqual([[SpeciesId.EEVEE], [SpeciesId.PIKACHU], [SpeciesId.MEW]]);
    const pairs = replacementOrders(bench, 2);
    expect(pairs).toHaveLength(6);
    expect(new Set(pairs.map(pair => pair.join(","))).size).toBe(6);
    for (const [first, second] of pairs) {
      expect(first).not.toBe(second);
    }
  });

  it("draws the same numbers from the same seed", () => {
    const first = seededRandom(42);
    const second = seededRandom(42);
    const draws = Array.from({ length: 5 }, () => first());
    expect(Array.from({ length: 5 }, () => second())).toEqual(draws);
    expect(draws.every(draw => draw >= 0 && draw < 1)).toBe(true);
  });
});

describe("WorkQueue", () => {
  const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));
  const socketPath = (name: string) => path.join(os.tmpdir(), `battle-search-test-${process.pid}-${name}.sock`);

  function makeJobs(count: number, firstId = 0): Job[] {
    return Array.from({ length: count }, (_, index) => ({
      id: firstId + index,
      from: { preSwitches: null, start: "start", line: [], fingerprints: [] },
      commands: [{}],
      allReplacements: false,
    }));
  }

  /** Plays a job by echoing its id, noting who played it. */
  function runner(name: string, playedBy: [id: number, name: string][], delay = 0): JobRunner {
    return {
      run: async job => {
        await sleep(delay);
        playedBy.push([job.id, name]);
        return { id: job.id, turns: [[]], turnsPlayed: 1, rebuildTurns: 0 } satisfies JobResult;
      },
    };
  }

  it("plays every job and returns the results in the jobs' order", async () => {
    const queue = new WorkQueue();
    const playedBy: [number, string][] = [];
    const seen: number[] = [];
    const results = await queue.runAll(makeJobs(5), runner("local", playedBy), result => seen.push(result.id));
    queue.close();
    expect(results.map(result => result.id)).toEqual([0, 1, 2, 3, 4]);
    expect(seen.sort()).toEqual([0, 1, 2, 3, 4]);
    expect(playedBy).toHaveLength(5);
  });

  it("shares the jobs with processes at the socket, each job played once", async () => {
    const queue = new WorkQueue();
    const socket = socketPath("share");
    const joined: number[] = [];
    const server = await serveQueue(queue, socket, worker => joined.push(worker));
    const playedBy: [number, string][] = [];
    const workers = [1, 2].map(worker => workForQueue(socket, worker, runner(`worker ${worker}`, playedBy, 5)));
    await sleep(50);
    const reportedBy = new Map<number, number>();
    const results = await queue.runAll(makeJobs(40), runner("worker 0", playedBy, 5), (result, worker) =>
      reportedBy.set(result.id, worker),
    );
    queue.close();
    await Promise.all(workers);
    server.close();

    expect(results.map(result => result.id)).toEqual(makeJobs(40).map(job => job.id));
    expect(playedBy.map(([id]) => id).sort((left, right) => left - right)).toEqual(makeJobs(40).map(job => job.id));
    expect(new Set(playedBy.map(([, name]) => name))).toEqual(new Set(["worker 0", "worker 1", "worker 2"]));
    for (const [id, name] of playedBy) {
      expect(`worker ${reportedBy.get(id)}`).toBe(name);
    }
    expect(joined.sort()).toEqual([1, 2]);
  });

  it("runs batch after batch with the same processes", async () => {
    const queue = new WorkQueue();
    const socket = socketPath("batches");
    const server = await serveQueue(queue, socket, () => {});
    const playedBy: [number, string][] = [];
    const worker = workForQueue(socket, 1, runner("worker", playedBy, 2));
    for (const batch of [0, 1, 2]) {
      const results = await queue.runAll(makeJobs(10, batch * 10), runner("local", playedBy, 2), () => {});
      expect(results.map(result => result.id)).toEqual(makeJobs(10, batch * 10).map(job => job.id));
    }
    queue.close();
    await worker;
    server.close();
    expect(playedBy).toHaveLength(30);
  });

  it("hands a job out again when its result does not come back in time, and ignores the late result", async () => {
    const queue = new WorkQueue(200);
    // A process that takes the first job and never answers.
    const taken = queue.take();
    const playedBy: [number, string][] = [];
    const seen: number[] = [];
    const results = await queue.runAll(makeJobs(2), runner("local", playedBy), result => seen.push(result.id));
    expect(await taken).toMatchObject({ id: 0 });
    expect(results.map(result => result.id)).toEqual([0, 1]);
    expect(playedBy.map(([id]) => id).sort()).toEqual([0, 1]);
    queue.complete({ id: 0, turns: [], turnsPlayed: 1, rebuildTurns: 0 }, 1);
    expect(seen.sort()).toEqual([0, 1]);
    queue.close();
  });

  it("fails the batch with the error a process reports", async () => {
    const queue = new WorkQueue();
    const socket = socketPath("failure");
    const server = await serveQueue(queue, socket, () => {});
    const failing: JobRunner = {
      run: async () => {
        throw new Error("the line could not be reached");
      },
    };
    const worker = workForQueue(socket, 7, failing).catch((error: Error) => error);
    await sleep(50);
    const playedBy: [number, string][] = [];
    await expect(queue.runAll(makeJobs(20), runner("local", playedBy, 20), () => {})).rejects.toThrow(
      "Process 7: the line could not be reached",
    );
    queue.close();
    expect(await worker).toBeInstanceOf(Error);
    server.close();
  });

  it("lets a process wait for the socket while the search starts, and stop when the search ends", async () => {
    const queue = new WorkQueue();
    const socket = socketPath("late");
    const playedBy: [number, string][] = [];
    const worker = workForQueue(socket, 3, runner("worker", playedBy));
    await sleep(700);
    const joined: number[] = [];
    const server = await serveQueue(queue, socket, id => joined.push(id));
    await sleep(700);
    expect(joined).toEqual([3]);
    queue.close();
    await expect(worker).resolves.toBeUndefined();
    server.close();
  });
});
