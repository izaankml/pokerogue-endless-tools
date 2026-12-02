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
 * How promising a state is: higher is better, and negative infinity drops the line. `initial` is the state before
 * turn 1. Only the order of the scores matters.
 */
export function score(state: BattleState, initial: BattleState): number {
  if (state.catchTarget.fainted || state.gameOver) {
    return Number.NEGATIVE_INFINITY;
  }
  const faints = state.player.filter(member => member.fainted).length;
  // Measured in boss segments of HP. Shields get no weight of their own: a hit stops at the next shield,
  // so the HP left already accounts for them.
  const segmentsOf = (pokemon: PokemonState, initialPokemon: PokemonState) =>
    ((hpToLose(initialPokemon) - hpToLose(pokemon)) / pokemon.maxHp) * (initialPokemon.shields + 1);
  const foeProgress = segmentsOf(state.foe, initial.foe);
  const catchTargetRisk = segmentsOf(state.catchTarget, initial.catchTarget);
  // Heal Block on the catch target does no harm, but damage over time there could faint it.
  const catchTargetWear = wearingEffects(state.catchTarget) - (state.catchTarget.tags.includes("HEAL_BLOCK") ? 1500 : 0);
  return (
    foeProgress * 1000
    + wearingEffects(state.foe)
    - faints * 2500
    - catchTargetRisk * 300
    - catchTargetWear
  );
}
