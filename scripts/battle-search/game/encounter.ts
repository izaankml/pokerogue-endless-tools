import type { MoveId } from "#enums/move-id";
import type { BattleState, PlayerAction, PokemonState } from "./types.ts";

// What the search tries and how it ranks lines. The commands come from the moves in the save, so a new wave needs no
// edits here; leave out moves with SKIP_MOVES to make the search faster, or change the weights to steer it.

/** Moves never tried, such as stat boosts the line has no use for. Every move left out makes each turn cheaper. */
export const SKIP_MOVES: readonly MoveId[] = [];

/**
 * The commands worth trying for one Pokemon on the field: each move it can use, at every target it can affect, and a
 * switch to each healthy Pokemon on the bench.
 */
export function candidateActions(pokemon: PokemonState, state: BattleState): PlayerAction[] {
  const moves = pokemon.moveOptions.filter(action => action.kind !== "move" || !SKIP_MOVES.includes(action.move));
  const switches = state.player
    .filter(member => !member.fainted && !member.onField)
    .map((member): PlayerAction => ({ kind: "switch", species: member.species }));
  return [...moves, ...switches];
}

/** Lasting effects that wear a Pokemon down or keep it from recovering, by battler tag or status. */
const WEARING_TAGS: Partial<Record<string, number>> = { SALT_CURED: 1500, HEAL_BLOCK: 1500, SEEDED: 800, CURSED: 800 };
const WEARING_STATUSES: Partial<Record<string, number>> = { TOXIC: 600, POISON: 400, BURN: 400 };

/** The weight of the lasting effects on a Pokemon; a suppressed ability counts as well, since it may block moves. */
function wearingEffects(pokemon: PokemonState): number {
  const tagWeight = pokemon.tags.reduce((sum, tag) => sum + (WEARING_TAGS[tag] ?? 0), 0);
  return tagWeight + (WEARING_STATUSES[pokemon.status] ?? 0) + (pokemon.abilitySuppressed ? 500 : 0);
}

/**
 * The HP a Pokemon has yet to lose: its HP, plus a quarter of its maximum for each Sitrus Berry, which it eats on
 * dropping below half.
 */
function hpToLose(pokemon: PokemonState): number {
  return pokemon.hp + ((pokemon.berries.SITRUS ?? 0) * pokemon.maxHp) / 4;
}

/**
 * The HP a Pokemon has yet to lose, in boss segments, with `initial` its state before turn 1. While a shield is left,
 * the HP above it counts as one segment at most: a heal refills that HP but not a broken shield, and a hit that
 * reaches the shield takes all of it.
 */
export function segmentsLeft(pokemon: PokemonState, initial: PokemonState): number {
  const segmentHp = pokemon.maxHp / (initial.shields + 1);
  const segments = hpToLose(pokemon) / segmentHp;
  return pokemon.shields > 0 ? pokemon.shields + Math.min(1, segments - pokemon.shields) : segments;
}

/**
 * Whether an enemy is out of the battle: fainted, or fled, as a wild Pokemon does when Roar hits it or it uses
 * Teleport. Either way, a ball can be thrown at the enemy left.
 */
export function hasLeftBattle(enemy: PokemonState): boolean {
  return enemy.fainted || !enemy.onField;
}

/** What each fainted Pokemon of yours costs a line. */
export const FAINT_COST = 2500;
/**
 * The cost with `--cheap-faints`, for a wave that ends in 0, where the party heal after the wave revives the fainted.
 * Lines that give up a Pokemon to save turns then rank among the rest.
 */
export const CHEAP_FAINT_COST = 200;

/**
 * How promising a state is: higher is better, and negative infinity drops the line. `initial` is the state before
 * turn 1. Only the order of the scores matters.
 *
 * Only a line where the catch target faints or flees is dropped, since a Master Ball catches it at any HP. Each
 * segment it loses still counts a little against a line, so that the lines kept do not all spend its HP early and
 * then lose it.
 */
export function score(state: BattleState, initial: BattleState, faintCost = FAINT_COST): number {
  if (hasLeftBattle(state.catchTarget) || state.gameOver) {
    return Number.NEGATIVE_INFINITY;
  }
  const faints = state.player.filter(member => member.fainted).length;
  const segmentsLost = (pokemon: PokemonState, initialPokemon: PokemonState) =>
    segmentsLeft(initialPokemon, initialPokemon) - segmentsLeft(pokemon, initialPokemon);
  const foeProgress = segmentsLost(state.foe, initial.foe);
  const catchTargetLost = segmentsLost(state.catchTarget, initial.catchTarget);
  return foeProgress * 1000 + wearingEffects(state.foe) - faints * faintCost - catchTargetLost * 300;
}
