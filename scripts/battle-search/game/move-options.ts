import { MoveCategory } from "#enums/move-category";
import { MoveTarget } from "#enums/move-target";
import type { PlayerPokemon, Pokemon } from "#field/pokemon";
import { FirstMoveCondition } from "#moves/move-condition";
import { getMoveTargets } from "#moves/move-utils";
import { canTerastallize } from "#utils/pokemon-utils";
import type { PlayerAction } from "./types.ts";

/**
 * Whether the search tries Terastallizing this Pokemon with its moves. Only a tera that changes its types is tried,
 * such as one that makes Curse the Ghost-type move, since a tera with every move would double the commands to try.
 */
function triesTera(pokemon: Pokemon): boolean {
  return (
    pokemon.isPlayer()
    && !pokemon.isTerastallized
    && canTerastallize(pokemon as PlayerPokemon)
    && !pokemon.getTypes().includes(pokemon.teraType)
  );
}

/**
 * The moves a Pokemon of yours on the field could be given, read from its moveset in the battle: each move it can
 * select, aimed at every enemy it can affect when the move needs a target. A damaging move is aimed at the catch
 * target only if it can make it flinch, since any other hit there does nothing toward fainting the foe. A move that
 * forces its target out, such as Roar, is never aimed at the catch target, which would flee.
 * Nothing here may draw from the battle's random numbers, which would change the rolls that the live game sees.
 */
export function moveOptions(pokemon: Pokemon, catchTarget: Pokemon): PlayerAction[] {
  if (!pokemon.isActive(true)) {
    return [];
  }
  const ignoresAbilities = pokemon.hasAbilityWithAttr("MoveAbilityBypassAbAttr");
  const options: Extract<PlayerAction, { kind: "move" }>[] = [];
  for (const pokemonMove of pokemon.getMoveset()) {
    const move = pokemonMove.getMove();
    const [selectable] = pokemonMove.isUsable(pokemon, false, true);
    const firstTurnOnly = move.hasCondition(condition => condition instanceof FirstMoveCondition);
    if (!selectable || (firstTurnOnly && pokemon.summonData.waveTurnCount > 1)) {
      continue;
    }
    // The game draws a random target for these, so there is none to choose, and resolving it here would use a roll.
    if (move.moveTarget === MoveTarget.RANDOM_NEAR_ENEMY) {
      options.push({ kind: "move", move: move.id });
      continue;
    }
    const { targets, multiple } = getMoveTargets(pokemon, move.id);
    if (multiple || targets.length <= 1) {
      options.push({ kind: "move", move: move.id });
      continue;
    }
    const forcesTargetOut = move.getAttrs("ForceSwitchOutAttr").some(attr => !attr["selfSwitch"]);
    for (const opponent of pokemon.getOpponents()) {
      const targetIndex = opponent.getBattlerIndex();
      const hitsCatchTarget = opponent === catchTarget && move.category !== MoveCategory.STATUS;
      if (
        !targets.includes(targetIndex)
        || (opponent === catchTarget && forcesTargetOut)
        || (hitsCatchTarget && !move.hasAttr("FlinchAttr"))
        || opponent.getMoveEffectiveness(pokemon, move, ignoresAbilities) === 0
      ) {
        continue;
      }
      options.push({ kind: "move", move: move.id, target: targetIndex });
    }
  }
  if (!triesTera(pokemon)) {
    return options;
  }
  return options.flatMap((option): PlayerAction[] => [option, { ...option, tera: true }]);
}
