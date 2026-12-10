import { SpeciesId } from "#enums/species-id";
import type net from "node:net";
import { type BattleSnapshot, firstDifference } from "./battle-snapshot.ts";
import { candidateTurns, compareSafety, isGoal, keepBest, screeningTurns, seededRandom } from "./beam.ts";
import { CHEAP_FAINT_COST, FAINT_COST, score } from "./encounter.ts";
import { type BattleLine, Executor, type Job, type JobResult, type PlayedTurn } from "./executor.ts";
import { describeState, formatPreSwitches, formatTurn, type Simulator } from "./simulator.ts";
import type { BattleState, LineFile, PreSwitches, TurnCommands, TurnPlan } from "./types.ts";
import { serveQueue, WorkQueue, workForQueue } from "./work-queue.ts";

/** Commands per job, few enough to spread a depth evenly over the processes. */
const JOB_SIZE = 16;

export type Log = (line: string) => void;

export interface SearchOptions {
  /** Lines kept at each depth. */
  beamWidth: number;
  /** Turns to search before giving up; 0 only logs the party and the enemies. */
  maxDepth: number;
  /** Fields to also start from by switching before turn 1: `auto`, `all`, `none`, or pairs such as `a+b,c+d`. */
  preSwitch: string;
  /** How many fields `auto` keeps. */
  preSwitchKeep: number;
  /** Seeds the screening's random picks, as it does the battle's rolls. */
  seedShift: number;
  /**
   * Ranks lines that give up a Pokemon among the rest. Unset, it does so when the party heal after the wave revives
   * the fainted.
   */
  cheapFaints?: boolean | undefined;
  /** Where other processes ask for jobs; without it, this process plays every turn. */
  socketPath?: string | undefined;
  /** How many processes play turns, this one included, for the log. */
  workers: number;
}

export interface SearchResult {
  outcome: "found" | "no viable lines" | "depth limit";
  /** The safest of the shortest lines found. */
  line?: TurnPlan[];
  /** The line with its battle and the field before each turn, as the replay from the save played it. */
  lineFile?: LineFile;
  /** How many lines faint the foe or make it flee at that depth. */
  linesFound: number;
  /** Whether the line, replayed from the save, ends with the catch target caught. */
  caught: boolean;
  /** Whether the replay from the save reached another state than the search did. */
  replayDiffers: boolean;
  turnsPlayed: number;
}

interface SearchNode extends BattleLine {
  state: BattleState;
  score: number;
  /** Whether the battle cannot go on after the line: the foe or the catch target fainted or fled, or the run ended. */
  ended: boolean;
}

function failWith(log: Log, message: string): never {
  log(message);
  throw new Error(message);
}

/**
 * The answers to the switch prompts before turn 1 that `--pre-switch` asks for: every answer for `all` and `auto`,
 * none for `none`, or for each pair such as `gourgeist+kyogre`, the answers that bring that pair out, keeping whoever
 * of it is already out.
 */
export function preSwitchChoices(request: string, state: BattleState, log: Log): PreSwitches[] {
  if (!request || request.toLowerCase() === "none") {
    return [];
  }
  const [left, right] = state.field;
  const bench = state.player.filter(member => !member.fainted && !member.onField).map(member => member.species);
  if (request.toLowerCase() === "all" || request.toLowerCase() === "auto") {
    return [null, ...bench].flatMap(leftChoice => {
      const benchAfterLeft = leftChoice === null ? bench : [...bench.filter(species => species !== leftChoice), left];
      return [null, ...benchAfterLeft]
        .filter(rightChoice => leftChoice !== null || rightChoice !== null)
        .map((rightChoice): PreSwitches => [leftChoice, rightChoice]);
    });
  }
  const healthy = state.player.filter(member => !member.fainted).map(member => member.species);
  return request.split(",").map((pairText): PreSwitches => {
    const pair = pairText.split("+").map(name => {
      const species = SpeciesId[name.trim().toUpperCase().replace(/[\s-]+/g, "_") as keyof typeof SpeciesId];
      return healthy.includes(species)
        ? species
        : failWith(log, `--pre-switch: ${name.trim()} is not a healthy party member`);
    });
    if (pair.length !== 2 || pair[0] === pair[1]) {
      failWith(log, `--pre-switch: ${pairText} is not a pair of two Pokemon`);
    }
    const missing = pair.filter(species => !state.field.includes(species));
    return [pair.includes(left) ? null : (missing.shift() ?? null), pair.includes(right) ? null : (missing.shift() ?? null)];
  });
}

class Search {
  public turnsPlayed = 0;
  public rebuildTurns = 0;
  private nextJobId = 0;
  private readonly startedAt = Date.now();
  /** Turns played by each process, by its number; 0 is this one. */
  private readonly turnsByProcess = new Map<number, number>();

  constructor(
    private readonly executor: Executor,
    private readonly queue: WorkQueue,
    private readonly initial: BattleState,
    private readonly log: Log,
    private readonly workers: number,
    private readonly faintCost: number,
  ) {}

  public elapsedSeconds(): number {
    return Math.round((Date.now() - this.startedAt) / 1000);
  }

  /** How many turns each process played, which shows whether the others took part; nothing for one process. */
  public describeProcesses(): string | undefined {
    if (this.workers <= 1) {
      return undefined;
    }
    const counts = Array.from({ length: this.workers }, (_, worker) => {
      const name = worker === 0 ? "process 0 (the search)" : `process ${worker}`;
      return `${name}: ${this.turnsByProcess.get(worker) ?? 0}`;
    });
    return `turns played: ${counts.join(", ")}`;
  }

  /** The node before turn 1 after the given switches, or as saved for `null`. */
  public async startNode(preSwitches: PreSwitches | null): Promise<SearchNode> {
    const { fingerprint, state } = await this.executor.describeStart(preSwitches);
    return {
      preSwitches,
      start: fingerprint,
      line: [],
      fingerprints: [],
      state,
      score: score(state, this.initial, this.faintCost),
      ended: false,
    };
  }

  /** The node as saved, then every other starting point that answering the prompts before turn 1 as given reaches. */
  public async startNodes(choices: readonly PreSwitches[]): Promise<SearchNode[]> {
    const nodes = [await this.startNode(null)];
    const seenStarts = new Set([nodes[0].start]);
    for (const preSwitches of choices) {
      const node = await this.startNode(preSwitches);
      if (!seenStarts.has(node.start)) {
        seenStarts.add(node.start);
        nodes.push(node);
      }
    }
    return nodes;
  }

  /**
   * Play each request's commands from the end of its node's line, spread over the processes as jobs. Returns the
   * children of each request in order: for each command, the turn with the default replacements, then the others.
   */
  public async playAll(
    requests: readonly { node: SearchNode; commands: readonly TurnCommands[] }[],
    allReplacements: boolean,
  ): Promise<SearchNode[][]> {
    const jobs: { job: Job; requestIndex: number }[] = [];
    requests.forEach(({ node, commands }, requestIndex) => {
      const from: BattleLine = {
        preSwitches: node.preSwitches,
        start: node.start,
        line: node.line,
        fingerprints: node.fingerprints,
      };
      for (let offset = 0; offset < commands.length; offset += JOB_SIZE) {
        const job = { id: this.nextJobId++, from, commands: commands.slice(offset, offset + JOB_SIZE), allReplacements };
        jobs.push({ job, requestIndex });
      }
    });
    const results = await this.queue.runAll(
      jobs.map(({ job }) => job),
      this.executor,
      (result, worker) => this.count(result, worker),
    );
    const children: SearchNode[][] = requests.map(() => []);
    results.forEach((result, jobIndex) => {
      const { requestIndex } = jobs[jobIndex];
      for (const turn of result.turns.flat()) {
        children[requestIndex].push(this.child(requests[requestIndex].node, turn));
      }
    });
    return children;
  }

  /**
   * The `keep` most promising of the given starting points, by the best score of a sample of turn 1 from each, a
   * line that faints the foe or makes it flee ranking first. The ranking is logged.
   */
  public async screenStarts(candidates: readonly SearchNode[], keep: number, seedShift: number): Promise<SearchNode[]> {
    const random = seededRandom(seedShift + 1);
    const requests = candidates.map(node => ({ node, commands: screeningTurns(node.state, random) }));
    const children = await this.playAll(requests, false);
    const ranked = requests.map(({ node, commands }, index) => ({
      node,
      best: Math.max(
        Number.NEGATIVE_INFINITY,
        ...children[index].map(child => (isGoal(child.state) ? Number.POSITIVE_INFINITY : child.score)),
      ),
      turns: commands.length,
    }));
    ranked.sort((left, right) => right.best - left.best);
    ranked.forEach(({ node, best, turns }, index) => {
      const field = node.state.field.map(species => SpeciesId[species]).join(" + ");
      const result =
        best === Number.POSITIVE_INFINITY ? "faints the foe or makes it flee" : `best score ${Math.round(best)}`;
      this.log(`   ${index < keep ? "kept" : "    "} ${field}: ${result} in ${turns} turns tried`);
    });
    return ranked.slice(0, keep).map(({ node }) => node);
  }

  private child(parent: SearchNode, turn: PlayedTurn): SearchNode {
    const firstTurnOfSwitchedStart = parent.line.length === 0 && parent.preSwitches;
    const plan = firstTurnOfSwitchedStart ? { ...turn.plan, preSwitches: parent.preSwitches! } : turn.plan;
    const ended = turn.fingerprint === undefined;
    return {
      preSwitches: parent.preSwitches,
      start: parent.start,
      line: [...parent.line, plan],
      fingerprints: ended ? parent.fingerprints : [...parent.fingerprints, turn.fingerprint!],
      state: turn.state,
      score: score(turn.state, this.initial, this.faintCost),
      ended,
    };
  }

  private count(result: JobResult, worker: number): void {
    const before = this.turnsPlayed;
    this.turnsPlayed += result.turnsPlayed;
    this.rebuildTurns += result.rebuildTurns;
    this.turnsByProcess.set(worker, (this.turnsByProcess.get(worker) ?? 0) + result.turnsPlayed);
    if (Math.floor(this.turnsPlayed / 500) > Math.floor(before / 500)) {
      this.log(`   ${this.turnsPlayed} turns played after ${this.elapsedSeconds()}s`);
    }
  }
}

/** Load the save at the boundary before turn 1, log the battle, and snapshot it. */
async function startBattle(
  simulator: Simulator,
  log: Log,
): Promise<{ executor: Executor; initial: BattleState; root: BattleSnapshot }> {
  await simulator.load();
  const initial = simulator.describe(0, false, []);
  log(`start: foe=${describeState(initial.foe)} catchTarget=${describeState(initial.catchTarget)}`);
  for (const line of simulator.describeParty()) {
    log(`   ${line}`);
  }
  const root = simulator.capture(true);
  log(`   a snapshot records ${root.fields!.length} fields`);
  return { executor: new Executor(simulator, root), initial, root };
}

/**
 * Search for the shortest line that faints the foe or makes it flee and leaves the catch target to catch, and replay
 * the safest such line from the save as the live game would play it.
 */
export async function runSearch(simulator: Simulator, options: SearchOptions, log: Log): Promise<SearchResult> {
  const queue = new WorkQueue();
  const serverStartedAt = Date.now();
  let server: net.Server | undefined;
  if (options.socketPath) {
    server = await serveQueue(queue, options.socketPath, worker => {
      log(`   process ${worker} joined after ${Math.round((Date.now() - serverStartedAt) / 1000)}s`);
    });
  }
  try {
    const { executor, initial } = await startBattle(simulator, log);
    const notFound = { linesFound: 0, caught: false, replayDiffers: false, turnsPlayed: 0 };
    if (options.maxDepth === 0) {
      return { outcome: "depth limit", ...notFound };
    }
    if (options.workers > 1) {
      log(`playing turns in ${options.workers} processes; the others join once they have loaded the save`);
    }
    const cheapFaints = options.cheapFaints ?? simulator.partyHealsAfterWave();
    if (cheapFaints) {
      const reason = options.cheapFaints
        ? "--cheap-faints"
        : `the party heal after wave ${simulator.waveIndex} revives the fainted (--no-cheap-faints to turn this off)`;
      log(`each fainted Pokemon costs a line ${CHEAP_FAINT_COST} in place of ${FAINT_COST}: ${reason}`);
    }
    const faintCost = cheapFaints ? CHEAP_FAINT_COST : FAINT_COST;
    const search = new Search(executor, queue, initial, log, options.workers, faintCost);
    const choices = preSwitchChoices(options.preSwitch, initial, log).filter(choice =>
      choice.some(species => species !== null),
    );
    const [savedField, ...switchedFields] = await search.startNodes(choices);
    let beam = [savedField];
    if (choices.length > 0) {
      if (options.preSwitch.toLowerCase() === "auto") {
        log(`screening the ${switchedFields.length} fields that switching before turn 1 gives:`);
        beam.push(...(await search.screenStarts(switchedFields, options.preSwitchKeep, options.seedShift)));
      } else {
        beam.push(...switchedFields);
      }
      for (const node of beam.slice(1)) {
        const field = node.state.field.map(species => SpeciesId[species]).join(" + ");
        log(`   start: ${field} (${formatPreSwitches(node.preSwitches!)})`);
      }
      log(`switching before turn 1 gives ${beam.length - 1} more starting points; turn 1 is played from all of them`);
    }

    for (let depth = 1; depth <= options.maxDepth; depth++) {
      const requests = beam.map(node => ({ node, commands: candidateTurns(node.state) }));
      const children: SearchNode[] = [];
      const goals: SearchNode[] = [];
      const seenStates = new Set<string>();
      let viable = 0;
      let duplicates = 0;
      for (const child of (await search.playAll(requests, true)).flat()) {
        if (isGoal(child.state)) {
          goals.push(child);
        } else if (child.ended || !Number.isFinite(child.score)) {
          continue;
        } else if (seenStates.has(child.fingerprints.at(-1)!)) {
          duplicates++;
        } else {
          seenStates.add(child.fingerprints.at(-1)!);
          viable++;
          keepBest(children, child, options.beamWidth);
        }
      }

      if (goals.length > 0) {
        queue.close();
        return await finishWithGoal(simulator, search, goals, depth, log);
      }
      beam = children;
      const best = beam[0];
      log(
        `depth ${depth} (${search.elapsedSeconds()}s, ${search.turnsPlayed} turns played, `
          + `heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB): ${viable} viable, `
          + `${duplicates} duplicate; best score=${Math.round(best?.score ?? 0)} `
          + (best
            ? `foe=${describeState(best.state.foe)} catchTarget=${describeState(best.state.catchTarget)} `
              + `faints=${best.state.player.filter(member => member.fainted).map(member => member.name).join(",")} `
              + `last=${formatTurn(best.line.at(-1)!)}`
            : ""),
      );
      if (beam.length === 0) {
        log("RESULT no viable lines");
        return { outcome: "no viable lines", ...notFound, turnsPlayed: search.turnsPlayed };
      }
    }
    log("RESULT depth limit reached");
    return { outcome: "depth limit", ...notFound, turnsPlayed: search.turnsPlayed };
  } finally {
    // Closing the queue answers the processes still waiting for a job, which lets the server close.
    queue.close();
    server?.close();
  }
}

/** Keep the safest of the shortest lines, and replay it from the save as the live game would play it. */
async function finishWithGoal(
  simulator: Simulator,
  search: Search,
  goals: SearchNode[],
  depth: number,
  log: Log,
): Promise<SearchResult> {
  goals.sort((left, right) => compareSafety(left.state, right.state));
  const chosen = goals[0];
  log(
    `FOUND ${goals.length} line(s) at depth ${depth} after ${search.elapsedSeconds()}s and ${search.turnsPlayed} `
      + `turns, plus ${search.rebuildTurns} to reach kept lines again; replaying the safest from the save`,
  );
  const processes = search.describeProcesses();
  if (processes) {
    log(`   ${processes}`);
  }
  const replay = await simulator.replayFromSave(chosen.line, { log: true });
  const differingTurn = chosen.fingerprints.findIndex(
    (fingerprint, index) => replay.boundaries[index]?.fingerprint !== fingerprint,
  );
  if (differingTurn !== -1) {
    log(`WARNING the replay differs from the search after turn ${differingTurn + 1}; run --check to find out why`);
  }
  log(`RESULT caught=${replay.caught}`);
  return {
    outcome: "found",
    line: chosen.line,
    lineFile: replay.lineFile,
    linesFound: goals.length,
    caught: replay.caught,
    replayDiffers: differingTurn !== -1,
    turnsPlayed: search.turnsPlayed,
  };
}

/**
 * Play random lines through snapshots, playing a different turn before each one so that every restore has
 * something to undo, then replay each line from the save and compare the state at every turn boundary. Returns how
 * many lines match.
 */
export async function runCheck(
  simulator: Simulator,
  options: { trials: number; turns: number; seedShift: number },
  log: Log,
): Promise<{ matching: number; trials: number }> {
  const { executor, initial, root } = await startBattle(simulator, log);
  const random = seededRandom(options.seedShift + 1);
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  const trials: { line: TurnPlan[]; boundaries: BattleSnapshot[]; final: BattleState }[] = [];
  for (let trialIndex = 0; trialIndex < options.trials; trialIndex++) {
    let snapshot: BattleSnapshot | undefined = root;
    let state = initial;
    const line: TurnPlan[] = [];
    const boundaries: BattleSnapshot[] = [];
    for (let turnIndex = 0; turnIndex < options.turns && snapshot; turnIndex++) {
      const turnOptions = candidateTurns(state);
      await executor.play(snapshot, turnIndex, { commands: pick(turnOptions), replacements: [] });
      const commands = pick(turnOptions);
      let played = await executor.play(snapshot, turnIndex, { commands, replacements: [] }, true);
      if (played.otherReplacements.length > 0 && random() < 0.5) {
        const replacements = pick(played.otherReplacements);
        played = await executor.play(snapshot, turnIndex, { commands, replacements }, true);
      }
      line.push(played.turn.plan);
      state = played.turn.state;
      snapshot = played.snapshot;
      if (snapshot) {
        boundaries.push(snapshot);
      }
    }
    trials.push({ line, boundaries, final: state });
  }

  let matching = 0;
  for (const [trialIndex, trial] of trials.entries()) {
    const replay = await simulator.replayFromSave(trial.line, { keepFields: true });
    const differingTurn = trial.boundaries.findIndex(
      (boundary, index) => replay.boundaries[index]?.fingerprint !== boundary.fingerprint,
    );
    const withoutMessages = (state: BattleState) => JSON.stringify({ ...state, messages: [] });
    const finalMatches = withoutMessages(replay.state) === withoutMessages(trial.final);
    const label = `check ${trialIndex + 1}: ${trial.line.length} turns`;
    if (differingTurn !== -1) {
      const replayed = replay.boundaries[differingTurn];
      const difference = replayed ? firstDifference(replayed, trial.boundaries[differingTurn]) : "no boundary";
      log(`${label}, differs after turn ${differingTurn + 1}: ${difference}`);
    } else if (!finalMatches && !isGoal(trial.final)) {
      log(`${label}, final state differs`);
    } else {
      matching++;
      log(`${label}, matches`);
    }
  }
  log(`RESULT ${matching}/${trials.length} lines match a replay from the save`);
  return { matching, trials: trials.length };
}

/** Load the save and play the search's jobs from the socket until the search is over. */
export async function runWorker(simulator: Simulator, socketPath: string, worker: number): Promise<void> {
  await simulator.load();
  await workForQueue(socketPath, worker, new Executor(simulator, simulator.capture()));
}
