// Runs the battle search in `game/` inside the local PokeRogue repo's test harness against an exported session, then
// removes the copy it placed there. See README.md in this folder.

import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { defaultGameRoot, projectRoot, readSession, resolveSessionExport } from "../session-export.ts";
import { exitCodeOf, spawnVitest, withGameCopy } from "./game-copy.ts";

/** How long the processes that play turns get to end on their own once the search has ended. */
const HELPER_GRACE = 30_000;

const { values: commandLineOptions } = parseArgs({
  allowNegative: true,
  options: {
    /** Session export to load, or a folder to take the newest from; defaults to the newest at the project root. */
    save: { type: "string" },
    /** The wave the export must be from, which stops the run on an export made at another wave. */
    wave: { type: "string" },
    /** PokeRogue checkout whose test harness runs the search. */
    game: { type: "string", default: defaultGameRoot },
    /** The enemy to catch, by species name or by 1 (left) or 2 (right); defaults to the only shiny enemy. */
    catch: { type: "string", default: "" },
    /** Search a save from another game version than the checkout's, whose battles may roll differently. */
    "allow-version-mismatch": { type: "boolean", default: false },
    /**
     * Fields to also start from by switching at the prompts before turn 1, which the Switch battle style asks: `auto`
     * for the most promising few by a quick look at turn 1, `all` for every field the prompts can give, `none`, or
     * pairs such as `gourgeist+kyogre`, separated by commas.
     */
    "pre-switch": { type: "string", default: "auto" },
    /** How many fields `--pre-switch auto` keeps. */
    "pre-switch-keep": { type: "string", default: "3" },
    /** A line found earlier, to replay twice and finish with a Master Ball in place of searching. */
    replay: { type: "string" },
    /** Random lines to play through snapshots and compare with a replay from the save, in place of searching. */
    check: { type: "string", default: "0" },
    /** Turns in each line that `--check` plays. */
    "check-turns": { type: "string", default: "10" },
    /** Lines kept at each depth. */
    beam: { type: "string", default: "10" },
    /**
     * Let lines that give up Pokemon to save turns rank among the rest. On by default when the party heal after the
     * wave revives the fainted, as after a wave that ends in 0; `--no-cheap-faints` turns it off.
     */
    "cheap-faints": { type: "boolean" },
    /** Turns to search before giving up; 0 only logs the party and the enemies. */
    depth: { type: "string", default: "30" },
    /** Processes that play the search's turns, each with its own copy of the game. */
    workers: { type: "string", default: "4" },
    /** A nonzero value appends to the session seed, to test a line's luck against other seeds. */
    "seed-shift": { type: "string", default: "0" },
    log: { type: "string", default: path.join(projectRoot, "battle-search.log") },
    /** Where a found line is written, for `--replay`. */
    line: { type: "string", default: path.join(projectRoot, "battle-search.line.json") },
  },
});

const savePath = resolveSessionExport(commandLineOptions.save);
const gameRoot = path.resolve(commandLineOptions.game);
if (commandLineOptions.wave !== undefined) {
  const { waveIndex } = readSession(savePath, gameRoot);
  if (waveIndex !== Number(commandLineOptions.wave)) {
    console.log(
      `${savePath} is from wave ${waveIndex}, not wave ${commandLineOptions.wave}. `
        + `Export the session again at wave ${commandLineOptions.wave}.`,
    );
    process.exit(1);
  }
}
const logPath = path.resolve(commandLineOptions.log);
const linePath = path.resolve(commandLineOptions.line);
const replayPath = commandLineOptions.replay === undefined ? "" : path.resolve(commandLineOptions.replay);
const searching = replayPath === "" && commandLineOptions.check === "0" && commandLineOptions.depth !== "0";
const workerCount = searching ? Math.max(1, Math.floor(Number(commandLineOptions.workers)) || 1) : 1;
const socketPath = workerCount > 1 ? path.join(os.tmpdir(), `battle-search-${process.pid}.sock`) : "";
// Unset follows the wave: on when the party heal after it revives the fainted.
const cheapFaints = commandLineOptions["cheap-faints"];

fs.writeFileSync(logPath, "");
console.log(`save: ${savePath}`);
console.log(`progress: tail -f ${logPath}`);

const environment = {
  SAVE_PATH: savePath,
  LOG_PATH: logPath,
  LINE_PATH: linePath,
  REPLAY: replayPath,
  CHECK_TRIALS: commandLineOptions.check,
  CHECK_TURNS: commandLineOptions["check-turns"],
  BEAM_WIDTH: commandLineOptions.beam,
  MAX_DEPTH: commandLineOptions.depth,
  SEED_SHIFT: commandLineOptions["seed-shift"],
  CATCH: commandLineOptions.catch,
  ALLOW_VERSION_MISMATCH: commandLineOptions["allow-version-mismatch"] ? "1" : "0",
  PRE_SWITCH: commandLineOptions["pre-switch"],
  PRE_SWITCH_KEEP: commandLineOptions["pre-switch-keep"],
  CHEAP_FAINTS: cheapFaints === undefined ? "" : cheapFaints ? "1" : "0",
  WORKERS: String(workerCount),
  SOCKET_PATH: socketPath,
};

/** A process that plays turns for the search; its output is shown only if it fails. */
function startHelper(testFile: string, workerIndex: number): { child: ChildProcess; output: Buffer[] } {
  const child = spawnVitest(gameRoot, [testFile], { ...environment, WORKER_INDEX: String(workerIndex) }, [
    "ignore",
    "pipe",
    "pipe",
  ]);
  const output: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
  return { child, output };
}

/** Wait for the helpers to end on their own, stop those that do not, and show the output of any that failed. */
async function stopHelpers(helpers: readonly { child: ChildProcess; output: Buffer[] }[]): Promise<void> {
  const timer = setTimeout(() => {
    for (const { child } of helpers) {
      child.kill("SIGTERM");
    }
  }, HELPER_GRACE);
  const exitCodes = await Promise.all(helpers.map(({ child }) => exitCodeOf(child)));
  clearTimeout(timer);
  helpers.forEach(({ child, output }, index) => {
    if (exitCodes[index] !== 0 && child.signalCode === null) {
      console.log(`process ${index + 1} exited with code ${exitCodes[index]}:\n${Buffer.concat(output).toString()}`);
    }
  });
}

const exitCode = await withGameCopy(gameRoot, "battle-search", async copy => {
  const testFile = path.join(copy, "search.test.ts");
  const helpers = Array.from({ length: workerCount - 1 }, (_, index) => startHelper(testFile, index + 1));
  try {
    return await exitCodeOf(spawnVitest(gameRoot, [testFile], { ...environment, WORKER_INDEX: "0" }));
  } finally {
    await stopHelpers(helpers);
    if (socketPath) {
      fs.rmSync(socketPath, { force: true });
    }
  }
});

console.log(fs.readFileSync(logPath, "utf8"));
process.exit(exitCode);
