import type { BattlerIndex } from "#enums/battler-index";
import type { MoveId } from "#enums/move-id";
import type { SpeciesId } from "#enums/species-id";

/** A command for one Pokemon on the field; `tera` Terastallizes it as the move is chosen. */
export type PlayerAction =
  | { kind: "move"; move: MoveId; target?: BattlerIndex; tera?: boolean }
  | { kind: "switch"; species: SpeciesId };

/** One turn of commands, keyed by the species in each field slot. */
export type TurnCommands = Partial<Record<SpeciesId, PlayerAction>>;

/** Who to send in for the left and the right field slot at the switch prompts before turn 1, or `null` to keep. */
export type PreSwitches = [left: SpeciesId | null, right: SpeciesId | null];

/** A turn's commands, and the Pokemon sent in for any of yours that faint during it, in prompt order. */
export interface TurnPlan {
  commands: TurnCommands;
  replacements: SpeciesId[];
  /** Given on the first turn only, when the line switches at the prompts before turn 1. */
  preSwitches?: PreSwitches;
}

/** A Pokemon on the field before a turn, as the live game shows it while the turn's commands are chosen. */
export interface FieldMember {
  species: SpeciesId;
  hp: number;
  /** Boss shields left; 0 for a Pokemon that is not a boss. */
  shields: number;
}

/**
 * A line as the search writes it, for `--replay` and for following it in the live game with Rogue Lens: the battle
 * it is for, and each turn with the field expected before it, from the replay from the save.
 */
export interface LineFile {
  /** The game version of the checkout that played the line. */
  gameVersion: string;
  waveIndex: number;
  /** The enemy party's species, left first. */
  enemies: SpeciesId[];
  /** Enemy party index of the Pokemon to catch. */
  catchSlot: number;
  turns: (TurnPlan & { fieldBefore: FieldMember[] })[];
}

export interface PokemonState {
  species: SpeciesId;
  name: string;
  hp: number;
  maxHp: number;
  fainted: boolean;
  onField: boolean;
  shields: number;
  status: string;
  tags: string[];
  /** Whether its ability is suppressed, as by Gastro Acid. */
  abilitySuppressed: boolean;
  lastMove: MoveId | undefined;
  turnsOnField: number;
  /** The moves it could be given from the field, from its moveset in the save; empty off the field and for enemies. */
  moveOptions: PlayerAction[];
  /** Berries held, by `BerryType` name, with how many of each. */
  berries: Partial<Record<string, number>>;
}

export interface BattleState {
  turnsPlayed: number;
  gameOver: boolean;
  player: PokemonState[];
  field: SpeciesId[];
  /** The enemy that must faint or flee. */
  foe: PokemonState;
  /** The enemy to catch. */
  catchTarget: PokemonState;
  messages: string[];
}
