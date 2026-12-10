import type { SpeciesId } from "#enums/species-id";
import { candidateActions, hasLeftBattle } from "./encounter.ts";
import type { BattleState, TurnCommands } from "./types.ts";

// The search's choices that need no game: which turns to try, which lines to keep and which goal to pick.

/** Whether the foe has fainted or fled, leaving the catch target alone on the field to catch. */
export function isGoal(state: BattleState): boolean {
  return hasLeftBattle(state.foe) && !hasLeftBattle(state.catchTarget) && !state.gameOver;
}

/**
 * Every combination of candidate actions for the Pokemon on the field, leaving out two switches to the same Pokemon
 * and two teras, of which the game allows one.
 */
export function candidateTurns(state: BattleState): TurnCommands[] {
  const fieldMembers = state.field.map(species => state.player.find(member => member.species === species)!);
  let turnOptions: TurnCommands[] = [{}];
  for (const member of fieldMembers) {
    const extendedOptions: TurnCommands[] = [];
    for (const partialTurn of turnOptions) {
      for (const action of candidateActions(member, state)) {
        const clashes = Object.values(partialTurn).some(other =>
          action.kind === "switch"
            ? other?.kind === "switch" && other.species === action.species
            : action.tera && other?.kind === "move" && other.tera,
        );
        if (!clashes) {
          extendedOptions.push({ ...partialTurn, [member.species]: action });
        }
      }
    }
    turnOptions = extendedOptions;
  }
  return turnOptions;
}

/**
 * A sample of turn 1 that tries every command of each Pokemon on the field at least once, with its partner's command
 * picked at random, to rank starting points without playing every pair of commands.
 */
export function screeningTurns(state: BattleState, random: () => number): TurnCommands[] {
  const turns = candidateTurns(state);
  const picked = new Set<TurnCommands>();
  for (const species of state.field) {
    const turnsByAction = new Map<string, TurnCommands[]>();
    for (const turn of turns) {
      const key = JSON.stringify(turn[species]);
      turnsByAction.set(key, [...(turnsByAction.get(key) ?? []), turn]);
    }
    for (const turnsWithAction of turnsByAction.values()) {
      picked.add(turnsWithAction[Math.floor(random() * turnsWithAction.length)]);
    }
  }
  return [...picked];
}

/** Orders lines by fewer of your Pokemon fainted, then by more of your team's HP left. */
export function compareSafety(left: BattleState, right: BattleState): number {
  const faints = (state: BattleState) => state.player.filter(member => member.fainted).length;
  const healthLeft = (state: BattleState) => state.player.reduce((sum, member) => sum + member.hp / member.maxHp, 0);
  return faints(left) - faints(right) || healthLeft(right) - healthLeft(left);
}

/** mulberry32, so that the same seed picks the same turns on every run. */
export function seededRandom(seed: number): () => number {
  let randomState = seed;
  return () => {
    randomState = (randomState + 0x6d2b79f5) | 0;
    let mixed = Math.imul(randomState ^ (randomState >>> 15), 1 | randomState);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Insert a node into a list kept in order of score, best first and earliest first among equals, and cut it to
 * `limit`, so that lines that cannot make the beam are dropped as the depth goes on.
 */
export function keepBest<T extends { score: number }>(nodes: T[], node: T, limit: number): void {
  if (nodes.length >= limit && node.score <= nodes[nodes.length - 1].score) {
    return;
  }
  const index = nodes.findIndex(other => other.score < node.score);
  nodes.splice(index === -1 ? nodes.length : index, 0, node);
  if (nodes.length > limit) {
    nodes.pop();
  }
}

/** Every way to answer the given number of replacement prompts from the Pokemon that can be sent in, in prompt order. */
export function replacementOrders(choices: readonly SpeciesId[], prompts: number): SpeciesId[][] {
  if (prompts === 0) {
    return [[]];
  }
  return choices.flatMap(species =>
    replacementOrders(
      choices.filter(other => other !== species),
      prompts - 1,
    ).map(rest => [species, ...rest]),
  );
}
