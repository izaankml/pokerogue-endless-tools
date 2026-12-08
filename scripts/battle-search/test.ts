// Runs the battle search's tests in `game/tests/` inside the local PokeRogue repo's test harness, then removes the
// copy it placed there. See README.md in this folder.

import path from "node:path";
import { parseArgs } from "node:util";
import { defaultGameRoot } from "../session-export.ts";
import { exitCodeOf, spawnVitest, withGameCopy } from "./game-copy.ts";

const { values: commandLineOptions, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    /** PokeRogue checkout whose test harness runs the tests. */
    game: { type: "string", default: defaultGameRoot },
  },
});

const gameRoot = path.resolve(commandLineOptions.game);
// Test files to run, such as `units`; every one in `game/tests/` by default.
const testNames = positionals.length > 0 ? positionals : [""];

const exitCode = await withGameCopy(gameRoot, "battle-search-tests", copy =>
  exitCodeOf(
    spawnVitest(
      gameRoot,
      testNames.map(name => path.join(copy, "tests", name ? `${name}.test.ts` : "")),
      { BATTLE_SEARCH_RUNNER: path.join(import.meta.dirname, "run.ts"), GAME_ROOT: gameRoot },
    ),
  ),
);
process.exit(exitCode);
