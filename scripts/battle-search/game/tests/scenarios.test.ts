import { saveKey } from "#app/constants";
import { BattleType } from "#enums/battle-type";
import { BattlerIndex } from "#enums/battler-index";
import { MoveId } from "#enums/move-id";
import { PokeballType } from "#enums/pokeball";
import { SpeciesId } from "#enums/species-id";
import { PokemonMove } from "#moves/pokemon-move";
import { GameManager } from "#test/framework/game-manager";
import { AES } from "crypto-js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Phaser from "phaser";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Executor } from "../executor.ts";
import { prepareHarness } from "../harness.ts";
import { runCheck, runSearch, type SearchOptions, type SearchResult } from "../search.ts";
import { Simulator } from "../simulator.ts";
import type { LineFile, TurnPlan } from "../types.ts";

// Small double battles built in the test harness and saved as session exports, each with a line known in advance,
// searched from the save as `pnpm battle-search` would. The right-hand enemy is the one to catch.

/** `run.ts`, which the test runner names, for the test that searches with several processes. */
const RUNNER = process.env.BATTLE_SEARCH_RUNNER ?? "";
const GAME_ROOT = process.env.GAME_ROOT ?? "";
const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "battle-search-scenarios-"));

interface Scenario {
  /** Your party, the first two on the field, with the moves of each. */
  party: { species: SpeciesId; moves: MoveId[] }[];
  playerLevel: number;
  enemyLevel: number;
  /** Health segments of both enemies; 1 for no shields. */
  enemySegments: number;
  /** The wave of the battle; after one that ends in 0, the party heal revives the fainted. */
  wave: number;
}

/** Options for searching a scenario; a shallow depth keeps the tests quick. */
const searchOptions: SearchOptions = {
  beamWidth: 10,
  maxDepth: 6,
  preSwitch: "none",
  preSwitchKeep: 3,
  seedShift: 0,
  workers: 1,
};

const scenarios = {
  /** A single hit faints the foe, while a move that hits both enemies would faint the catch target too. */
  oneHit: {
    party: [
      { species: SpeciesId.SNORLAX, moves: [MoveId.HYPER_VOICE, MoveId.TACKLE] },
      { species: SpeciesId.CHANSEY, moves: [MoveId.SPLASH] },
      { species: SpeciesId.BLISSEY, moves: [MoveId.SPLASH] },
    ],
    playerLevel: 100,
    enemyLevel: 5,
    enemySegments: 1,
    wave: 20,
  },
  /** Nothing can faint the foe, but Roar makes it flee, which leaves the catch target alone on the field. */
  roar: {
    party: [
      { species: SpeciesId.CHANSEY, moves: [MoveId.ROAR] },
      { species: SpeciesId.BLISSEY, moves: [MoveId.SPLASH] },
    ],
    playerLevel: 100,
    enemyLevel: 5,
    enemySegments: 1,
    wave: 15,
  },
  /** Only a Pokemon on the bench can attack. */
  attackerOnBench: {
    party: [
      { species: SpeciesId.CHANSEY, moves: [MoveId.SPLASH] },
      { species: SpeciesId.BLISSEY, moves: [MoveId.SPLASH] },
      { species: SpeciesId.SNORLAX, moves: [MoveId.TACKLE] },
    ],
    playerLevel: 100,
    enemyLevel: 5,
    enemySegments: 1,
    wave: 15,
  },
  /** The foe is a boss whose shields each stop a hit, so fainting it takes more than one turn. */
  shields: {
    party: [
      { species: SpeciesId.SNORLAX, moves: [MoveId.TACKLE] },
      { species: SpeciesId.CHANSEY, moves: [MoveId.SPLASH] },
    ],
    playerLevel: 50,
    enemyLevel: 50,
    enemySegments: 4,
    wave: 15,
  },
  /** Both Pokemon on the field can faint themselves, which brings up two replacement prompts. */
  faints: {
    party: [
      { species: SpeciesId.CHANSEY, moves: [MoveId.MEMENTO] },
      { species: SpeciesId.BLISSEY, moves: [MoveId.MEMENTO] },
      { species: SpeciesId.SNORLAX, moves: [MoveId.TACKLE] },
      { species: SpeciesId.MUNCHLAX, moves: [MoveId.SPLASH] },
      { species: SpeciesId.EEVEE, moves: [MoveId.SPLASH] },
    ],
    playerLevel: 100,
    enemyLevel: 5,
    enemySegments: 1,
    wave: 15,
  },
} satisfies Record<string, Scenario>;

type ScenarioName = keyof typeof scenarios;

const savePath = (name: ScenarioName) => path.join(workDirectory, `${name}.prsv`);
const logPath = (name: string) => path.join(workDirectory, `${name}.log`);

/** Build the scenario's battle at turn 1 and write it as a session export. */
async function buildSave(game: GameManager, name: ScenarioName): Promise<void> {
  const scenario: Scenario = scenarios[name];
  game.override
    .battleStyle("double")
    .battleType(BattleType.WILD)
    .startingWave(scenario.wave)
    .startingLevel(scenario.playerLevel)
    .enemySpecies(SpeciesId.MAGIKARP)
    .enemyLevel(scenario.enemyLevel)
    .enemyHealthSegments(scenario.enemySegments);
  const species = scenario.party.map(member => member.species);
  await game.classicMode.startBattle(...(species as Parameters<typeof game.classicMode.startBattle>));
  game.scene.getPlayerParty().forEach((pokemon, index) => {
    pokemon.moveset = scenario.party[index].moves.map(move => new PokemonMove(move));
  });
  for (const enemy of game.scene.getEnemyParty()) {
    enemy.moveset = [new PokemonMove(MoveId.SPLASH)];
  }
  game.scene.pokeballCounts[PokeballType.MASTER_BALL] = 1;
  const sessionData = game.scene.gameData.getSessionSaveData();
  fs.writeFileSync(savePath(name), AES.encrypt(JSON.stringify(sessionData), saveKey).toString());
}

/** A simulator for the scenario's save, set up as the search sets it up, at the title screen. */
async function openSave(game: GameManager, name: ScenarioName, log: string): Promise<Simulator> {
  fs.writeFileSync(logPath(log), "");
  const simulator = new Simulator(
    game,
    { savePath: savePath(name), seedShift: 0, catchRequest: "2", allowVersionMismatch: false },
    line => fs.appendFileSync(logPath(log), `${line}\n`),
  );
  prepareHarness(simulator);
  await game.runToTitle();
  return simulator;
}

/** Search the scenario's save, returning the result together with the search's log. */
async function search(
  game: GameManager,
  name: ScenarioName,
  options: Partial<SearchOptions> = {},
): Promise<SearchResult & { log: string }> {
  const { preSwitch, maxDepth, cheapFaints } = { ...searchOptions, ...options };
  const log = `${name}-search-${preSwitch}-depth-${maxDepth}-faints-${cheapFaints ?? "by-wave"}`;
  const simulator = await openSave(game, name, log);
  const result = await runSearch(simulator, { ...searchOptions, ...options }, line =>
    fs.appendFileSync(logPath(log), `${line}\n`),
  );
  return { ...result, log: fs.readFileSync(logPath(log), "utf8") };
}

/** The log line of a search that makes faints cheap. */
const CHEAP_FAINTS_LOG = /each fainted Pokemon costs a line 200 in place of 2500/;

/** The command the line gives the Pokemon in its turn, if any. */
function commandOf(turn: TurnPlan, species: SpeciesId) {
  return turn.commands[species];
}

describe("Battle search scenarios", () => {
  let phaserGame: Phaser.Game;
  let game: GameManager;

  beforeAll(() => {
    phaserGame = new Phaser.Game({ type: Phaser.HEADLESS });
  });

  beforeEach(() => {
    game = new GameManager(phaserGame);
  });

  // Each save is built in a test of its own, since the overrides that build it end with the test.
  for (const name of Object.keys(scenarios) as ScenarioName[]) {
    it(`builds the ${name} save`, async () => {
      await buildSave(game, name);
      expect(fs.existsSync(savePath(name))).toBe(true);
    }, 60_000);
  }

  it("faints the foe in one turn with a single-target hit, not a move that would also faint the catch target", async () => {
    const result = await search(game, "oneHit");
    expect(result).toMatchObject({ outcome: "found", caught: true, replayDiffers: false });
    expect(result.line).toHaveLength(1);
    expect(commandOf(result.line![0], SpeciesId.SNORLAX)).toEqual({
      kind: "move",
      move: MoveId.TACKLE,
      target: BattlerIndex.ENEMY,
    });
    // Wave 20 ends in 0, so the party heal after it revives the fainted.
    expect(result.log).toMatch(CHEAP_FAINTS_LOG);
    expect(result.log).toMatch(/the party heal after wave 20 revives the fainted/);
  }, 120_000);

  it("keeps faints costly on a wave that ends in 0 when told to", async () => {
    const result = await search(game, "oneHit", { cheapFaints: false });
    expect(result).toMatchObject({ outcome: "found", caught: true });
    expect(result.log).not.toMatch(CHEAP_FAINTS_LOG);
  }, 120_000);

  it("makes the foe flee with Roar, which it never aims at the catch target", async () => {
    const result = await search(game, "roar");
    expect(result).toMatchObject({ outcome: "found", caught: true, replayDiffers: false });
    expect(result.line).toHaveLength(1);
    expect(commandOf(result.line![0], SpeciesId.CHANSEY)).toEqual({
      kind: "move",
      move: MoveId.ROAR,
      target: BattlerIndex.ENEMY,
    });
    expect(result.log).toMatch(/CHANSEY: .* tries=ROAR -> ENEMY$/m);
  }, 120_000);

  it("switches the attacker in during turn 1 when the prompts before turn 1 are not used", async () => {
    const result = await search(game, "attackerOnBench");
    expect(result).toMatchObject({ outcome: "found", caught: true, replayDiffers: false });
    // Wave 15 brings no party heal, so faints stay costly.
    expect(result.log).not.toMatch(CHEAP_FAINTS_LOG);
    expect(result.line).toHaveLength(2);
    expect(Object.values(result.line![0].commands)).toContainEqual({ kind: "switch", species: SpeciesId.SNORLAX });
    expect(result.line![0].preSwitches).toBeUndefined();
  }, 120_000);

  it("sends the attacker in at the prompts before turn 1, which saves a turn", async () => {
    const result = await search(game, "attackerOnBench", { preSwitch: "auto" });
    expect(result).toMatchObject({ outcome: "found", caught: true, replayDiffers: false });
    expect(result.line).toHaveLength(1);
    expect(result.line![0].preSwitches).toContain(SpeciesId.SNORLAX);
    expect(commandOf(result.line![0], SpeciesId.SNORLAX)).toMatchObject({ kind: "move", move: MoveId.TACKLE });
  }, 180_000);

  it("breaks a boss's shields over several turns", async () => {
    const result = await search(game, "shields");
    expect(result).toMatchObject({ outcome: "found", caught: true, replayDiffers: false });
    expect(result.line!.length).toBeGreaterThan(1);

    // The line file carries the battle and, before each turn, your two on the field and both enemies.
    const lineFile = result.lineFile!;
    expect(lineFile).toMatchObject({ waveIndex: 15, catchSlot: 1, enemies: [SpeciesId.MAGIKARP, SpeciesId.MAGIKARP] });
    expect(lineFile.gameVersion).toBe(game.scene.game.config.gameVersion);
    expect(lineFile.turns.map(({ fieldBefore: _, ...plan }) => plan)).toEqual(result.line);
    for (const turn of lineFile.turns) {
      expect(turn.fieldBefore.map(member => member.species)).toEqual([
        SpeciesId.SNORLAX,
        SpeciesId.CHANSEY,
        SpeciesId.MAGIKARP,
        SpeciesId.MAGIKARP,
      ]);
    }
    const foeShields = lineFile.turns.map(turn => turn.fieldBefore[2].shields);
    expect(foeShields[0]).toBe(3);
    expect(foeShields.at(-1)).toBeLessThan(foeShields[0]);
  }, 180_000);

  it("reports a depth limit when the foe cannot faint in the turns allowed", async () => {
    const result = await search(game, "shields", { maxDepth: 1 });
    expect(result.outcome).toBe("depth limit");
    expect(result.line).toBeUndefined();
  }, 120_000);

  it("tries every order of sending in Pokemon when both on the field faint", async () => {
    const simulator = await openSave(game, "faints", "faints-orders");
    await simulator.load();
    const executor = new Executor(simulator, simulator.capture());
    const root = await executor.startSnapshot(null);
    const commands = {
      [SpeciesId.CHANSEY]: { kind: "move" as const, move: MoveId.MEMENTO, target: BattlerIndex.ENEMY },
      [SpeciesId.BLISSEY]: { kind: "move" as const, move: MoveId.MEMENTO, target: BattlerIndex.ENEMY },
    };
    const first = await executor.play(root, 0, { commands, replacements: [] });
    const bench = [SpeciesId.SNORLAX, SpeciesId.MUNCHLAX, SpeciesId.EEVEE];
    expect(first.turn.plan.replacements).toHaveLength(2);
    // Every ordered pair from the bench but the one the first play sent in.
    expect(first.otherReplacements).toHaveLength(5);
    const fields = new Set([first.turn.state.field.join(",")]);
    for (const order of first.otherReplacements) {
      expect(order.every(species => bench.includes(species))).toBe(true);
      const played = await executor.play(root, 0, { commands, replacements: order });
      expect(played.turn.plan.replacements).toEqual(order);
      expect([...played.turn.state.field].sort()).toEqual([...order].sort());
      fields.add(played.turn.state.field.join(","));
    }
    expect(fields.size).toBe(6);
  }, 120_000);

  it("replays random lines through faints from the save as the snapshots played them", async () => {
    const simulator = await openSave(game, "faints", "faints-check");
    const log = (line: string) => fs.appendFileSync(logPath("faints-check"), `${line}\n`);
    const check = await runCheck(simulator, { trials: 12, turns: 3, seedShift: 0 }, log);
    expect(check.matching).toBe(check.trials);
  }, 300_000);

  it.skipIf(!RUNNER)("finds the same line with one process and with three", async () => {
    const runSearchProcess = (workers: number) =>
      new Promise<LineFile>((resolve, reject) => {
        const linePath = path.join(workDirectory, `shields-${workers}.line.json`);
        // A clean environment, since the runner starts vitest of its own.
        const environment = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && key !== "NODE_OPTIONS"),
        );
        const child = spawn(
          process.execPath,
          [
            RUNNER,
            ...["--save", savePath("shields"), "--game", GAME_ROOT, "--catch", "2", "--pre-switch", "none"],
            ...["--depth", "6", "--workers", String(workers), "--line", linePath],
            ...["--log", logPath(`shields-${workers}-processes`)],
          ],
          { env: environment, stdio: ["ignore", "ignore", "pipe"] },
        );
        const errorOutput: Buffer[] = [];
        child.stderr?.on("data", (chunk: Buffer) => errorOutput.push(chunk));
        child.on("error", reject);
        child.on("exit", code =>
          code === 0
            ? resolve(JSON.parse(fs.readFileSync(linePath, "utf8")) as LineFile)
            : reject(
                new Error(
                  `the search with ${workers} processes exited with code ${code}: `
                    + Buffer.concat(errorOutput).toString().slice(-2000),
                ),
              ),
        );
      });
    const oneProcess = await runSearchProcess(1);
    const threeProcesses = await runSearchProcess(3);
    expect(oneProcess.turns.length).toBeGreaterThan(1);
    expect(threeProcesses).toEqual(oneProcess);
    const turnsPlayed = /^ +turns played: (.*)$/m.exec(fs.readFileSync(logPath("shields-3-processes"), "utf8"));
    const helperTurns = [...(turnsPlayed?.[1] ?? "").matchAll(/process [12]: (\d+)/g)].map(match => Number(match[1]));
    expect(helperTurns).toHaveLength(2);
    expect(helperTurns.reduce((sum, turns) => sum + turns, 0)).toBeGreaterThan(0);
  }, 300_000);
});
