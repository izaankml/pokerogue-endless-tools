import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** The root of this project, where session exports go. */
export const projectRoot = path.resolve(import.meta.dirname, "..");

/** The local PokeRogue checkout, whose source and test harness the tools use. */
export const defaultGameRoot = path.resolve(projectRoot, "../pokerogue/beta");

export interface SessionPokemon {
  species: number;
  level: number;
  shiny: boolean;
  boss: boolean;
}

export interface Session {
  waveIndex: number;
  timestamp: number;
  gameVersion: string;
  /** A `BattleType`: wild, trainer, clear or mystery encounter, in that order. */
  battleType: number;
  party: SessionPokemon[];
  enemyParty: SessionPokemon[];
}

interface CryptoJs {
  AES: { decrypt(ciphertext: string, key: string): { toString(encoding: unknown): string } };
  enc: { Utf8: unknown };
}

/** The newest `*sessionData*.prsv` export in `folder`. */
export function newestSessionExport(folder = projectRoot): string {
  const exports = fs
    .readdirSync(folder)
    .filter(fileName => fileName.endsWith(".prsv") && fileName.includes("sessionData"))
    .map(fileName => path.join(folder, fileName))
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
  if (!exports[0]) {
    throw new Error(`No *sessionData*.prsv export in ${folder}; pass --save`);
  }
  return exports[0];
}

/** The export `--save` names: a file, the newest export in a folder, or by default the newest at the project root. */
export function resolveSessionExport(save: string | undefined): string {
  if (save === undefined) {
    return newestSessionExport();
  }
  const savePath = path.resolve(save);
  return fs.statSync(savePath).isDirectory() ? newestSessionExport(savePath) : savePath;
}

/** The session in an export, decrypted with the save key and crypto-js of the game checkout. */
export function readSession(savePath: string, gameRoot: string): Session {
  const constantsSource = fs.readFileSync(path.join(gameRoot, "src/constants.ts"), "utf8");
  const saveKey = /export const saveKey = "([^"]+)"/.exec(constantsSource)?.[1];
  if (!saveKey) {
    throw new Error(`No saveKey in ${path.join(gameRoot, "src/constants.ts")}`);
  }
  const cryptoJs = createRequire(path.join(gameRoot, "package.json"))("crypto-js") as CryptoJs;
  const sessionJson = cryptoJs.AES.decrypt(fs.readFileSync(savePath, "utf8"), saveKey).toString(cryptoJs.enc.Utf8);
  return JSON.parse(sessionJson) as Session;
}
