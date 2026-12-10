import { GameManager } from "#test/framework/game-manager";
import fs from "node:fs";
import Phaser from "phaser";
import { beforeAll, beforeEach, describe, it } from "vitest";
import { prepareHarness } from "./harness.ts";
import { runCheck, runSearch, runWorker } from "./search.ts";
import { readLine, Simulator } from "./simulator.ts";

/**
 * Searches for commands that faint one enemy of a double battle, or make it flee, and leave the other to catch,
 * playing an exported Endless session in the game's test harness. `run.ts` copies this folder into the game repo and
 * runs this file in one process that searches and in any others that play turns for it.
 */

const SAVE_PATH = process.env.SAVE_PATH ?? "";
const LOG_PATH = process.env.LOG_PATH ?? "";
const LINE_PATH = process.env.LINE_PATH ?? "";
const SEED_SHIFT = Number(process.env.SEED_SHIFT ?? 0);
const CATCH = process.env.CATCH ?? "";
const ALLOW_VERSION_MISMATCH = process.env.ALLOW_VERSION_MISMATCH === "1";
const MAX_DEPTH = Number(process.env.MAX_DEPTH ?? 30);
const BEAM_WIDTH = Number(process.env.BEAM_WIDTH ?? 10);
const REPLAY = process.env.REPLAY ?? "";
const CHECK_TRIALS = Number(process.env.CHECK_TRIALS ?? 0);
const CHECK_TURNS = Number(process.env.CHECK_TURNS ?? 10);
const PRE_SWITCH = (process.env.PRE_SWITCH ?? "").trim();
const PRE_SWITCH_KEEP = Number(process.env.PRE_SWITCH_KEEP ?? 3);
/** Forced on or off, or unset to follow the wave. */
const CHEAP_FAINTS = process.env.CHEAP_FAINTS === "1" ? true : process.env.CHEAP_FAINTS === "0" ? false : undefined;
/** 0 for the process that searches, or a positive number for one that only plays turns for it. */
const WORKER_INDEX = Number(process.env.WORKER_INDEX ?? 0);
const WORKERS = Number(process.env.WORKERS ?? 1);
const SOCKET_PATH = process.env.SOCKET_PATH ?? "";

function writeLog(line: string): void {
  fs.appendFileSync(LOG_PATH, `${line}\n`);
}

describe("Battle search", () => {
  let phaserGame: Phaser.Game;
  let game: GameManager;

  beforeAll(() => {
    phaserGame = new Phaser.Game({ type: Phaser.HEADLESS });
  });

  beforeEach(() => {
    game = new GameManager(phaserGame);
  });

  it("searches for a winning line", async () => {
    const simulator = new Simulator(
      game,
      { savePath: SAVE_PATH, seedShift: SEED_SHIFT, catchRequest: CATCH, allowVersionMismatch: ALLOW_VERSION_MISMATCH },
      writeLog,
    );
    prepareHarness(simulator);
    await game.runToTitle();

    if (WORKER_INDEX > 0) {
      await runWorker(simulator, SOCKET_PATH, WORKER_INDEX);
    } else if (REPLAY) {
      const line = readLine(REPLAY);
      // Play twice: the first load goes through the title screen, the second through a reload.
      for (const pass of ["first load", "reload"]) {
        writeLog(`=== replay (${pass}) seedShift=${SEED_SHIFT}`);
        const replay = await simulator.replayFromSave(line, { log: true });
        const foe = replay.state.foe;
        const foeOutcome = foe.fainted ? "fainted" : foe.onField ? "on the field" : "fled";
        writeLog(`RESULT caught=${replay.caught} foe=${foeOutcome}`);
        // Rewrites the line with the fields this save gives, which a line from an older search lacks.
        if (pass === "first load" && SEED_SHIFT === 0) {
          fs.writeFileSync(LINE_PATH, JSON.stringify(replay.lineFile));
        }
      }
    } else if (CHECK_TRIALS > 0) {
      await runCheck(simulator, { trials: CHECK_TRIALS, turns: CHECK_TURNS, seedShift: SEED_SHIFT }, writeLog);
    } else {
      const result = await runSearch(
        simulator,
        {
          beamWidth: BEAM_WIDTH,
          maxDepth: MAX_DEPTH,
          preSwitch: PRE_SWITCH,
          preSwitchKeep: PRE_SWITCH_KEEP,
          seedShift: SEED_SHIFT,
          cheapFaints: CHEAP_FAINTS,
          socketPath: SOCKET_PATH || undefined,
          workers: WORKERS,
        },
        writeLog,
      );
      if (result.lineFile) {
        fs.writeFileSync(LINE_PATH, JSON.stringify(result.lineFile));
      }
    }
  }, 7_200_000);
});
