import type { SpeciesId } from "#enums/species-id";
import type { BattleSnapshot } from "./battle-snapshot.ts";
import { replacementOrders } from "./beam.ts";
import type { Simulator } from "./simulator.ts";
import type { BattleState, PreSwitches, TurnCommands, TurnPlan } from "./types.ts";

/** A line of turns from a starting field, with the fingerprint of the boundary after each turn that has one. */
export interface BattleLine {
  /** The switches before turn 1, or `null` for the field as saved. */
  preSwitches: PreSwitches | null;
  /** The fingerprint of the boundary before turn 1, after those switches. */
  start: string;
  line: TurnPlan[];
  fingerprints: string[];
}

/** Commands to play from the end of a line. */
export interface Job {
  id: number;
  from: BattleLine;
  commands: TurnCommands[];
  /** Whether to also play every other way to answer the replacement prompts when Pokemon of yours faint. */
  allReplacements: boolean;
}

/** A turn played from the end of a line. */
export interface PlayedTurn {
  plan: TurnPlan;
  state: BattleState;
  /** The fingerprint of the boundary after the turn; absent once the battle cannot go on. */
  fingerprint?: string | undefined;
}

export interface JobResult {
  id: number;
  /** For each of the job's commands, the turn with the default replacements, then with each other choice. */
  turns: PlayedTurn[][];
  turnsPlayed: number;
  /** Turns played to reach the job's line, which a process that has not played its last turn needs. */
  rebuildTurns: number;
}

/**
 * Plays jobs in one game process from snapshots. It keeps a snapshot of each line it reaches, so a line one turn longer
 * than one it played at the previous depth takes one turn to reach.
 */
export class Executor {
  /** Snapshots before turn 1, by the switches that reach them. */
  private readonly starts = new Map<string, BattleSnapshot>();
  /** Snapshots of the boundaries reached, by fingerprint, with the turns played to reach each. */
  private readonly boundaries = new Map<string, { snapshot: BattleSnapshot; turns: number }>();

  constructor(
    private readonly simulator: Simulator,
    private readonly root: BattleSnapshot,
  ) {}

  /** The snapshot before turn 1 after the given switches. */
  public async startSnapshot(preSwitches: PreSwitches | null): Promise<BattleSnapshot> {
    if (preSwitches === null) {
      return this.root;
    }
    const key = JSON.stringify(preSwitches);
    let snapshot = this.starts.get(key);
    if (!snapshot) {
      this.simulator.restore(this.root);
      await this.simulator.preSwitchFromBoundary(preSwitches);
      snapshot = this.simulator.capture();
      this.starts.set(key, snapshot);
    }
    return snapshot;
  }

  /** The state before turn 1 after the given switches. */
  public async describeStart(preSwitches: PreSwitches | null): Promise<{ fingerprint: string; state: BattleState }> {
    const snapshot = await this.startSnapshot(preSwitches);
    this.simulator.restore(snapshot);
    return { fingerprint: snapshot.fingerprint, state: this.simulator.describe(0, false, []) };
  }

  /** Play a job's commands from the end of its line. */
  public async run(job: Job): Promise<JobResult> {
    const depth = job.from.line.length;
    // Lines at this depth extend those of the previous one; older boundaries are no longer needed.
    for (const [fingerprint, boundary] of this.boundaries) {
      if (boundary.turns < depth - 1) {
        this.boundaries.delete(fingerprint);
      }
    }
    const { snapshot, rebuildTurns } = await this.reach(job.from);
    const turns: PlayedTurn[][] = [];
    let turnsPlayed = 0;
    for (const commands of job.commands) {
      const first = await this.play(snapshot, depth, { commands, replacements: [] });
      const variants = [first.turn];
      if (job.allReplacements) {
        for (const replacements of first.otherReplacements) {
          variants.push((await this.play(snapshot, depth, { commands, replacements })).turn);
        }
      }
      turnsPlayed += variants.length;
      turns.push(variants);
    }
    return { id: job.id, turns, turnsPlayed, rebuildTurns };
  }

  /**
   * Play one turn from a boundary `depth` turns into a line. Also returns the snapshot after it, with its fields as
   * text on request, and every other way to answer the replacement prompts, one Pokemon for each, in prompt order.
   */
  public async play(
    from: BattleSnapshot,
    depth: number,
    plan: TurnPlan,
    keepFields = false,
  ): Promise<{ turn: PlayedTurn; snapshot: BattleSnapshot | undefined; otherReplacements: SpeciesId[][] }> {
    this.simulator.restore(from);
    const outcome = await this.simulator.playTurn(plan);
    const state = this.simulator.describe(depth + 1, outcome.gameOver, outcome.messages);
    const snapshot = outcome.terminal ? undefined : this.simulator.capture(keepFields);
    const defaultOrder = outcome.replacements.join(",");
    const otherReplacements = replacementOrders(outcome.replacementChoices, outcome.replacements.length).filter(
      order => order.join(",") !== defaultOrder,
    );
    return {
      turn: { plan: { commands: plan.commands, replacements: outcome.replacements }, state, fingerprint: snapshot?.fingerprint },
      snapshot,
      otherReplacements,
    };
  }

  /** The snapshot at the end of a line, played from the last boundary on it that has one. */
  private async reach(from: BattleLine): Promise<{ snapshot: BattleSnapshot; rebuildTurns: number }> {
    let turnIndex = from.line.length;
    while (turnIndex > 0 && !this.boundaries.has(from.fingerprints[turnIndex - 1])) {
      turnIndex--;
    }
    let snapshot = turnIndex > 0
      ? this.boundaries.get(from.fingerprints[turnIndex - 1])!.snapshot
      : await this.startSnapshot(from.preSwitches);
    if (turnIndex === 0 && snapshot.fingerprint !== from.start) {
      throw new Error("This process reached another state before turn 1 than the search did; run --check to find out why");
    }
    const rebuildTurns = from.line.length - turnIndex;
    for (; turnIndex < from.line.length; turnIndex++) {
      const played = await this.play(snapshot, turnIndex, from.line[turnIndex]);
      if (played.snapshot?.fingerprint !== from.fingerprints[turnIndex]) {
        throw new Error(
          `Playing a line again reached another state after turn ${turnIndex + 1} than the search did; run --check to `
            + "find out why",
        );
      }
      snapshot = played.snapshot;
      this.boundaries.set(snapshot.fingerprint, { snapshot, turns: turnIndex + 1 });
    }
    return { snapshot, rebuildTurns };
  }
}
