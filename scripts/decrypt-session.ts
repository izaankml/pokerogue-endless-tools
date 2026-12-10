// Decrypts a PokeRogue session export to JSON, with the save key and crypto-js of the local game checkout, and prints
// the wave and both parties.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  defaultGameRoot,
  projectRoot,
  readSession,
  resolveSessionExport,
  type SessionPokemon,
} from "./session-export.ts";

const { values: commandLineOptions } = parseArgs({
  options: {
    /** Session export to decrypt, or a folder to take the newest from; defaults to the newest at the project root. */
    save: { type: "string" },
    /** PokeRogue checkout that provides the save key and crypto-js. */
    game: { type: "string", default: defaultGameRoot },
    /** Where the decrypted session is written. */
    out: { type: "string", default: path.join(projectRoot, "session.json") },
  },
});

const BATTLE_TYPE_NAMES = ["wild", "trainer", "clear", "mystery encounter"];

/** Names by value from a TypeScript enum source file, whose members count up from the last explicit value. */
function readEnumNames(filePath: string): Map<number, string> {
  const names = new Map<number, string>();
  let nextValue = 0;
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    const member = /^\s+([A-Z0-9_]+)(?: = (\d+))?,?$/.exec(line);
    if (member?.[1]) {
      const value = member[2] === undefined ? nextValue : Number(member[2]);
      names.set(value, member[1]);
      nextValue = value + 1;
    }
  }
  return names;
}

const gameRoot = path.resolve(commandLineOptions.game);
const savePath = resolveSessionExport(commandLineOptions.save);
const outPath = path.resolve(commandLineOptions.out);

const session = readSession(savePath, gameRoot);
fs.writeFileSync(outPath, JSON.stringify(session, null, 2));

const speciesNames = readEnumNames(path.join(gameRoot, "src/enums/species-id.ts"));
const describePokemon = (pokemon: SessionPokemon) =>
  `${speciesNames.get(pokemon.species) ?? pokemon.species} Lv.${pokemon.level}`
  + (pokemon.shiny ? " shiny" : "")
  + (pokemon.boss ? " boss" : "");

const checkoutVersion = (JSON.parse(fs.readFileSync(path.join(gameRoot, "package.json"), "utf8")) as { version: string })
  .version;
const battleKind = `${BATTLE_TYPE_NAMES[session.battleType] ?? `type ${session.battleType}`} `
  + `${session.enemyParty.length === 2 ? "double" : "single"} battle`;

console.log(`${savePath}\n  -> ${outPath}`);
console.log(`wave ${session.waveIndex}, ${battleKind}, saved ${new Date(session.timestamp).toISOString()}`);
console.log(
  `game version ${session.gameVersion}`
    + (session.gameVersion === checkoutVersion
      ? ", the same as the checkout"
      : `, but the checkout is ${checkoutVersion}; the battle search stops on a version mismatch`),
);
console.log(`party: ${session.party.map(describePokemon).join(", ")}`);
console.log(`enemies: ${session.enemyParty.map(describePokemon).join(", ")}`);
