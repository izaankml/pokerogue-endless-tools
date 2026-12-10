import { saveKey } from "#app/constants";
import type { Phase } from "#app/phase";
import { BattleStyle } from "#enums/battle-style";
import { BattleType } from "#enums/battle-type";
import { BattlerIndex } from "#enums/battler-index";
import { BerryType } from "#enums/berry-type";
import { BattlerTagType } from "#enums/battler-tag-type";
import { Button } from "#enums/buttons";
import { ChallengeType } from "#enums/challenge-type";
import { MoveId } from "#enums/move-id";
import { PokeballType } from "#enums/pokeball";
import { SpeciesId } from "#enums/species-id";
import { StatusEffect } from "#enums/status-effect";
import { UiMode } from "#enums/ui-mode";
import type { EnemyPokemon, PlayerPokemon, Pokemon } from "#field/pokemon";
import { BerryModifier } from "#modifiers/modifier";
import type { TitlePhase } from "#phases/title-phase";
import type { GameManager } from "#test/framework/game-manager";
import type { SessionSaveData } from "#types/save-data";
import type { PartyUiHandler } from "#ui/party-ui-handler";
import { applyChallenges } from "#utils/challenge-utils";
import { BooleanHolder } from "#utils/common";
import { AES, enc } from "crypto-js";
import fs from "node:fs";
import { vi } from "vitest";
import { type BattleSnapshot, captureBattle } from "./battle-snapshot.ts";
import { hasLeftBattle } from "./encounter.ts";
import { moveOptions } from "./move-options.ts";
import type {
  BattleState,
  FieldMember,
  LineFile,
  PlayerAction,
  PokemonState,
  PreSwitches,
  TurnCommands,
  TurnPlan,
} from "./types.ts";

const PHASE_TIMEOUT = 60_000;

/** The test harness's phase runner, whose members are private to it. */
interface Interceptor {
  state: "running" | "interrupted" | "idling";
  run(phase: Phase): Promise<void>;
}

export interface SimulatorOptions {
  savePath: string;
  /** A nonzero value appends to the session seed, to try a line against other rolls. */
  seedShift: number;
  /** The Pokemon to catch, by species or by `1` or `2`; empty picks the only shiny enemy. */
  catchRequest: string;
  /** Load a save from another game version than the checkout's in place of stopping. */
  allowVersionMismatch: boolean;
}

/** How a turn ended. */
export interface TurnOutcome {
  /** No next turn follows: the foe or the catch target fainted or fled, the run ended or the battle was won. */
  terminal: boolean;
  gameOver: boolean;
  messages: string[];
  /** The Pokemon sent in for those that fainted, in prompt order. */
  replacements: SpeciesId[];
  /** The Pokemon that could have been sent in at the first prompt, if any of yours fainted. */
  replacementChoices: SpeciesId[];
}

export function describeState(state: PokemonState): string {
  const shields = state.shields ? ` shields=${state.shields}` : "";
  const tags = state.abilitySuppressed ? [...state.tags, "ABILITY_SUPPRESSED"] : state.tags;
  return `${state.name} ${state.hp}/${state.maxHp}${shields} ${state.status} [${tags.join("/")}]`;
}

function formatAction(action: PlayerAction): string {
  if (action.kind === "switch") {
    return `switch to ${SpeciesId[action.species]}`;
  }
  const target = action.target === undefined ? "" : ` -> ${BattlerIndex[action.target]}`;
  return `${action.tera ? "TERA + " : ""}${MoveId[action.move]}${target}`;
}

export function formatPreSwitches([left, right]: PreSwitches): string {
  const describeSlot = (side: string, species: SpeciesId | null) =>
    species === null ? `${side} keeps` : `${side} switches to ${SpeciesId[species]}`;
  return `before turn 1: ${describeSlot("left", left)}, ${describeSlot("right", right)}`;
}

export function formatTurn(plan: TurnPlan): string {
  const commands = Object.entries(plan.commands)
    .map(([species, action]) => `${SpeciesId[Number(species)]}: ${formatAction(action!)}`)
    .join("; ");
  const replacements = plan.replacements.map(species => SpeciesId[species]).join(", ");
  const turn = replacements ? `${commands}; then send in ${replacements}` : commands;
  return plan.preSwitches ? `${formatPreSwitches(plan.preSwitches)}; ${turn}` : turn;
}

/**
 * Read a line written by the search, with or without the battle and the fields it expects; a line without
 * replacements uses the default order.
 */
export function readLine(path: string): TurnPlan[] {
  const contents = JSON.parse(fs.readFileSync(path, "utf8")) as LineFile | (TurnPlan | TurnCommands)[];
  if (!Array.isArray(contents)) {
    return contents.turns.map(({ fieldBefore: _, ...plan }) => plan);
  }
  return contents.map(entry =>
    "commands" in entry && "replacements" in entry
      ? (entry as TurnPlan)
      : { commands: entry as TurnCommands, replacements: [] },
  );
}

/** A Pokemon's state; with the catch target given, a Pokemon of yours on the field also lists its move options. */
function snapshotPokemon(pokemon: Pokemon, catchTarget?: Pokemon): PokemonState {
  return {
    species: pokemon.species.speciesId,
    name: pokemon.name,
    hp: pokemon.hp,
    maxHp: pokemon.getMaxHp(),
    fainted: pokemon.isFainted(),
    onField: pokemon.isOnField() && !pokemon.isFainted(),
    shields: pokemon.isBoss() ? (pokemon as EnemyPokemon).bossSegmentIndex : 0,
    status: pokemon.status ? StatusEffect[pokemon.status.effect] : "-",
    tags: pokemon.summonData.tags.map(tag => BattlerTagType[tag.tagType]),
    abilitySuppressed: pokemon.summonData.abilitySuppressed,
    lastMove: pokemon.getLastXMoves(1)[0]?.move,
    turnsOnField: pokemon.summonData.waveTurnCount,
    moveOptions: catchTarget && pokemon.isPlayer() ? moveOptions(pokemon, catchTarget) : [],
    berries: Object.fromEntries(
      pokemon
        .getHeldItems()
        .filter(item => item instanceof BerryModifier)
        .map(berry => [BerryType[berry.berryType], berry.stackCount]),
    ),
  };
}

/**
 * Plays an exported session in the test harness. Turns run either from a fresh load of the save, which matches the
 * live game, or from a snapshot taken at a turn boundary of the same load.
 */
export class Simulator {
  public caught = false;
  private loadedFromTitle = false;
  private readonly interceptor: Interceptor;
  /** Enemy party index of the Pokemon to catch; the other enemy is the foe. */
  private catchSlot = -1;

  constructor(
    private readonly game: GameManager,
    private readonly options: SimulatorOptions,
    private readonly writeLog: (line: string) => void,
  ) {
    this.interceptor = game.phaseInterceptor as unknown as Interceptor;
    this.speedUpPhases();
  }

  /**
   * Run each phase with the harness clock advanced on every turn of the event loop, in place of waiting for the
   * clock's own one-millisecond tick and the interceptor's polling interval.
   */
  private speedUpPhases(): void {
    const interceptor = this.interceptor;
    interceptor.run = async (phase: Phase) => {
      interceptor.state = "running";
      phase.start();
      const deadline = Date.now() + PHASE_TIMEOUT;
      while (interceptor.state === "running") {
        if (Date.now() > deadline) {
          throw new Error(`${phase.phaseName} did not end within ${PHASE_TIMEOUT} ms; ${this.describeUi()}`);
        }
        await this.tick();
      }
    };
  }

  /** The UI mode and the queued prompts, for an error when a phase waits on input that never comes. */
  private describeUi(): string {
    const prompts = this.game.promptHandler["prompts"].map(
      prompt => `${prompt.phaseTarget}/${UiMode[prompt.mode]}`,
    );
    return `ui mode ${UiMode[this.game.scene.ui.mode]}, prompts [${prompts.join(", ")}]`;
  }

  /** Advance the harness clock by one step and let timers and prompts run. */
  private async tick(): Promise<void> {
    const clock = this.game.scene.time as unknown as {
      now: number;
      preUpdate(time: number, delta: number): void;
      update(time: number, delta: number): void;
    };
    clock.preUpdate(clock.now, 1);
    clock.update(clock.now, 1);
    await new Promise<void>(resolve => setImmediate(resolve));
  }

  private readSession(): SessionSaveData {
    const encryptedSave = fs.readFileSync(this.options.savePath, "utf8");
    const sessionJson = AES.decrypt(encryptedSave, saveKey).toString(enc.Utf8);
    const sessionData = this.game.scene.gameData.parseSessionData(sessionJson);
    if (this.options.seedShift) {
      sessionData.seed = `${sessionData.seed}${this.options.seedShift}`;
    }
    return sessionData;
  }

  /** Drive phases until one of the stop conditions matches, returning its label. The matching phase is not run. */
  private async runUntil(stops: Record<string, (phase: Phase) => boolean>): Promise<string> {
    const deadline = Date.now() + PHASE_TIMEOUT;
    while (true) {
      if (Date.now() > deadline) {
        throw new Error(`No phase among ${Object.keys(stops).join(", ")} within ${PHASE_TIMEOUT} ms`);
      }
      if (this.interceptor.state === "interrupted") {
        await this.tick();
        continue;
      }
      const phase = this.game.scene.phaseManager.getCurrentPhase();
      for (const [label, isStop] of Object.entries(stops)) {
        if (isStop(phase)) {
          return label;
        }
      }
      await this.interceptor.run(phase);
    }
  }

  /**
   * Load the save. The first load goes through the title screen and stops at the boundary before turn 1, where
   * {@linkcode capture} works. Later loads go through the harness's reload and stop at turn 1's command.
   */
  public async load(preSwitches?: PreSwitches): Promise<void> {
    const sessionData = this.readSession();
    await this.withPreSwitches(preSwitches, async () => {
      if (!this.loadedFromTitle) {
        this.checkVersion(sessionData);
        vi.spyOn(this.game.scene.gameData, "getSession").mockResolvedValue(sessionData);
        const titlePhase = this.game.scene.phaseManager.getCurrentPhase() as TitlePhase;
        await titlePhase["loadSaveSlot"](0);
        await this.runUntil({ turnInit: phase => phase.is("TurnInitPhase") });
        this.loadedFromTitle = true;
        this.catchSlot = this.resolveCatchSlot();
        return;
      }
      // The reload helper clears player items only, so enemy items would otherwise stack on every reload.
      this.game.scene["enemyModifiers"] = [];
      this.game.reload["sessionData"] = sessionData;
      await this.game.reload.reloadSession();
    });
  }

  /**
   * From the boundary before turn 1, answer the switch prompts that loading the save asks in the Switch battle style,
   * as the live game does, and stop at the boundary again.
   */
  public async preSwitchFromBoundary(preSwitches: PreSwitches): Promise<void> {
    const phaseManager = this.game.scene.phaseManager;
    phaseManager.clearAllPhases();
    phaseManager["currentPhase"] = phaseManager.create("CheckSwitchPhase", 0, true);
    phaseManager.pushNew("CheckSwitchPhase", 1, true);
    phaseManager.pushNew("TurnInitPhase");
    await this.withPreSwitches(preSwitches, () => this.runUntil({ turnInit: phase => phase.is("TurnInitPhase") }));
  }

  /**
   * Run a load with the switch prompts before turn 1 answered: in the Switch battle style, with the given Pokemon
   * sent in, or in the Set style, which skips the prompts, when there are none to send in.
   */
  private async withPreSwitches(preSwitches: PreSwitches | undefined, run: () => Promise<unknown>): Promise<void> {
    if (!preSwitches?.some(species => species !== null)) {
      await run();
      return;
    }
    const game = this.game;
    const promptsDone = () => game.isCurrentPhase("CommandPhase") || game.isCurrentPhase("TurnInitPhase");
    preSwitches.forEach(species => {
      game.onNextPrompt(
        "CheckSwitchPhase",
        UiMode.CONFIRM,
        () => {
          const confirmHandler = game.scene.ui.getHandler();
          confirmHandler.setCursor(species === null ? 1 : 0);
          confirmHandler.processInput(Button.ACTION);
        },
        promptsDone,
      );
      if (species !== null) {
        game.onNextPrompt(
          "SwitchPhase",
          UiMode.PARTY,
          () => {
            const partyHandler = game.scene.ui.getHandler() as PartyUiHandler;
            partyHandler.setCursor(game.scene.getPlayerParty().findIndex(member => member.species.speciesId === species));
            partyHandler.processInput(Button.ACTION);
            partyHandler.processInput(Button.ACTION);
          },
          promptsDone,
        );
      }
    });
    game.settings.battleStyle(BattleStyle.SWITCH);
    try {
      await run();
    } finally {
      game.settings.battleStyle(BattleStyle.SET);
      game.promptHandler["prompts"].length = 0;
    }
  }

  /** Snapshot the battle; valid only at a turn boundary, until the next load. */
  public capture(keepFields = false): BattleSnapshot {
    if (!this.game.scene.phaseManager.getCurrentPhase().is("TurnInitPhase")) {
      throw new Error("A snapshot needs a turn boundary");
    }
    return captureBattle(this.game.scene, keepFields);
  }

  /** Put the battle back to a snapshot and start its turn afresh. */
  public restore(snapshot: BattleSnapshot): void {
    const phaseManager = this.game.scene.phaseManager;
    snapshot.restore();
    phaseManager.clearAllPhases();
    phaseManager.dynamicQueueManager.clearLastTurnOrder();
    phaseManager["currentPhase"] = phaseManager.create("TurnInitPhase");
    this.interceptor.state = "idling";
    this.game.promptHandler["prompts"].length = 0;
    // The harness's texture manager keeps every display object it creates, which would otherwise pile up.
    const createdDisplayObjects = (this.game.scene.textures as unknown as { list?: unknown[] }).list;
    if (createdDisplayObjects) {
      createdDisplayObjects.length = 0;
    }
    // The prompt handler's spy on UI mode changes records every call; clearing the record keeps the spy in place.
    vi.mocked(this.game.scene.ui["setModeInternal"]).mockClear();
  }

  /** The enemy party index named by the catch request, or else that of the only shiny enemy. */
  private fail(message: string): never {
    this.writeLog(message);
    throw new Error(message);
  }

  /** Stop before loading a save from another game version, whose battles can roll differently in this checkout. */
  private checkVersion(sessionData: SessionSaveData): void {
    const checkoutVersion = this.game.scene.game.config.gameVersion;
    if (sessionData.gameVersion === checkoutVersion || this.options.allowVersionMismatch) {
      return;
    }
    this.fail(
      `The save is from game version ${sessionData.gameVersion} and the checkout is ${checkoutVersion}; a line found `
        + "here may play out differently in the live game. Check out the live game's version, or pass "
        + "--allow-version-mismatch to search anyway.",
    );
  }

  /**
   * The enemy party index of the Pokemon to catch, named by the catch request or else the only shiny enemy, once the
   * wave is known to be a wild double battle.
   */
  private resolveCatchSlot(): number {
    const battle = this.game.scene.currentBattle;
    const enemyParty = this.game.scene.getEnemyParty();
    const names = enemyParty.map(pokemon => SpeciesId[pokemon.species.speciesId]);
    const enemies = `the enemies are ${names.map((name, slot) => `${name} (${slot + 1})`).join(" and ")}`;
    if (battle.battleType === BattleType.TRAINER) {
      this.fail(`Wave ${battle.waveIndex} is a trainer battle, whose Pokemon cannot be caught`);
    }
    if (battle.battleType === BattleType.MYSTERY_ENCOUNTER) {
      this.fail(`Wave ${battle.waveIndex} is a mystery encounter, which the search does not play`);
    }
    if (!battle.double || enemyParty.length !== 2) {
      this.fail(`Wave ${battle.waveIndex} is a single battle; the search is for double battles, and a Master Ball needs no setup`);
    }
    const request = this.options.catchRequest.trim().toUpperCase().replace(/[\s-]+/g, "_");
    if (request === "1" || request === "2") {
      return Number(request) - 1;
    }
    if (request) {
      const slots = names.flatMap((name, slot) => (name === request ? [slot] : []));
      if (slots.length === 2) {
        this.fail(`--catch ${this.options.catchRequest} names both enemies; pass --catch 1 or 2, as ${enemies}`);
      }
      return slots[0] ?? this.fail(`--catch ${this.options.catchRequest} names no enemy; ${enemies}`);
    }
    const shinySlots = enemyParty.flatMap((pokemon, slot) => (pokemon.isShiny() ? [slot] : []));
    return shinySlots.length === 1
      ? shinySlots[0]
      : this.fail(`Name the Pokemon to catch with --catch, by species or by 1 or 2; ${enemies}`);
  }

  private getEnemies(): { foe: Pokemon; catchTarget: Pokemon } {
    const enemyParty = this.game.scene.getEnemyParty();
    return { foe: enemyParty[1 - this.catchSlot], catchTarget: enemyParty[this.catchSlot] };
  }

  public describe(turnsPlayed: number, gameOver: boolean, messages: string[]): BattleState {
    const { foe, catchTarget } = this.getEnemies();
    return {
      turnsPlayed,
      gameOver,
      player: this.game.scene.getPlayerParty().map(member => snapshotPokemon(member, catchTarget)),
      field: this.game.scene
        .getPlayerField()
        .filter(pokemon => pokemon.isActive(true))
        .map(pokemon => pokemon.species.speciesId),
      foe: snapshotPokemon(foe),
      catchTarget: snapshotPokemon(catchTarget),
      messages,
    };
  }

  /** Your Pokemon on the field and then the enemies, with the HP and shields the live game shows for each. */
  public describeField(): FieldMember[] {
    const scene = this.game.scene;
    return [...scene.getPlayerField().filter(pokemon => pokemon.isActive(true)), ...scene.getEnemyParty()].map(
      pokemon => ({
        species: pokemon.species.speciesId,
        hp: pokemon.hp,
        shields: pokemon.isBoss() ? (pokemon as EnemyPokemon).bossSegmentIndex : 0,
      }),
    );
  }

  public get waveIndex(): number {
    return this.game.scene.currentBattle.waveIndex;
  }

  /**
   * Whether the party heal after this wave revives the fainted: it comes with the biome change after a wave that ends
   * in 0, unless a challenge turns party heals off.
   */
  public partyHealsAfterWave(): boolean {
    if ((this.waveIndex + 1) % 10 !== 1) {
      return false;
    }
    const healStatus = new BooleanHolder(true);
    applyChallenges(ChallengeType.PARTY_HEAL, healStatus);
    return healStatus.value;
  }

  /** Your party with each move's PP left, and the commands the search tries for those on the field at turn 1. */
  public describeParty(): string[] {
    const { catchTarget } = this.getEnemies();
    return this.game.scene.getPlayerParty().map(pokemon => {
      const moves = pokemon
        .getMoveset()
        .map(move => `${MoveId[move.moveId]}(${move.getMovePp() - move.ppUsed}/${move.getMovePp()})`);
      const state = snapshotPokemon(pokemon, catchTarget);
      const options = state.moveOptions.length > 0 ? ` tries=${state.moveOptions.map(formatAction).join(",")}` : "";
      return `${SpeciesId[pokemon.species.speciesId]}: ${describeState(state)} moves=${moves.join(",")}${options}`;
    });
  }

  /** The Pokemon that can be sent in, in party order. */
  private getReserves(): PlayerPokemon[] {
    return this.game.scene.getPlayerParty().filter(member => !member.isFainted() && !member.isOnField());
  }

  /**
   * Play one turn from a turn boundary or from turn 1's command. With `continueAfterGoal`, a turn that faints the
   * foe or makes it flee runs on to the next boundary, so that a ball can be thrown.
   */
  public async playTurn(
    plan: TurnPlan,
    options: { log?: boolean | undefined; turnNumber?: number; continueAfterGoal?: boolean } = {},
  ): Promise<TurnOutcome> {
    const game = this.game;
    const field = game.scene.getPlayerField();
    if (options.log) {
      this.writeLog(`-- turn ${options.turnNumber}`);
      for (const pokemon of [...field.filter(member => member.isActive(true)), ...game.scene.getEnemyParty()]) {
        this.writeLog(`   ${describeState(snapshotPokemon(pokemon))}`);
      }
      this.writeLog(`   you: ${formatTurn(plan)}`);
    }
    game.textInterceptor.clearLogs();
    field.forEach((pokemon, fieldIndex) => {
      const action = plan.commands[pokemon.species.speciesId];
      if (!pokemon.isActive(true) || !action) {
        return;
      }
      if (action.kind === "switch") {
        const partyIndex = game.scene
          .getPlayerParty()
          .findIndex(member => member.species.speciesId === action.species);
        game.doSwitchPokemon(partyIndex);
      } else if (action.tera) {
        // The helper also clears the tera of the party member at the field index, which is a no-op here, since a
        // tera is only tried while no Pokemon has used one.
        game.move.selectWithTera(action.move, fieldIndex as BattlerIndex.PLAYER | BattlerIndex.PLAYER_2, action.target);
      } else {
        game.move.select(action.move, fieldIndex as BattlerIndex.PLAYER | BattlerIndex.PLAYER_2, action.target);
      }
    });

    const reached = await this.runUntil({
      turnEnd: phase => phase.is("TurnEndPhase"),
      gameOver: phase => phase.is("GameOverPhase"),
    });
    // A command or target prompt left over once the turn ends was never needed, such as a target for a Pokemon
    // whose command was skipped; left in the queue, it would hold up the replacement prompts behind it.
    game.promptHandler["prompts"].length = 0;
    if (reached === "turnEnd") {
      await this.interceptor.run(game.scene.phaseManager.getCurrentPhase());
    }
    const readMessages = () => game.textInterceptor.logs.map(message => message.replace(/\n/g, " "));
    const outcome: TurnOutcome = {
      terminal: true,
      gameOver: reached === "gameOver",
      messages: readMessages(),
      replacements: [],
      replacementChoices: [],
    };
    const { foe, catchTarget } = this.getEnemies();
    // Fainted or fled, as hasLeftBattle decides from a Pokemon's state.
    const hasLeft = (enemy: Pokemon) => enemy.isFainted() || !enemy.isOnField();
    if (outcome.gameOver || hasLeft(catchTarget) || (hasLeft(foe) && !options.continueAfterGoal)) {
      this.logMessages(options.log, outcome.messages);
      return outcome;
    }

    const party = game.scene.getPlayerParty();
    const reserves = this.getReserves();
    const faintedCount = game.scene.getPlayerField().filter(pokemon => pokemon.isFainted()).length;
    if (faintedCount > 0) {
      outcome.replacementChoices = reserves.map(pokemon => pokemon.species.speciesId);
    }
    for (let promptIndex = 0; promptIndex < faintedCount && reserves.length > 0; promptIndex++) {
      const requested = plan.replacements[promptIndex];
      const requestedIndex = reserves.findIndex(pokemon => pokemon.species.speciesId === requested);
      const [replacement] = reserves.splice(Math.max(requestedIndex, 0), 1);
      outcome.replacements.push(replacement.species.speciesId);
      game.doSelectPartyPokemon(party.indexOf(replacement));
    }

    const next = await this.runUntil({
      turnInit: phase => phase.is("TurnInitPhase"),
      gameOver: phase => phase.is("GameOverPhase"),
      battleEnd: phase => phase.is("BattleEndPhase"),
    });
    outcome.messages = readMessages();
    outcome.gameOver = next === "gameOver";
    outcome.terminal = next !== "turnInit";
    this.logMessages(options.log, outcome.messages);
    return outcome;
  }

  private logMessages(log: boolean | undefined, messages: string[]): void {
    if (log) {
      this.writeLog(`   messages: ${messages.join(" | ")}`);
    }
  }

  /** From the boundary after the foe faints or flees, throw a Master Ball at the catch target. */
  public async throwMasterBall(log: boolean): Promise<boolean> {
    this.caught = false;
    this.game.textInterceptor.clearLogs();
    this.game.doThrowPokeball(PokeballType.MASTER_BALL);
    await this.game.phaseInterceptor.to("AttemptCapturePhase");
    if (log) {
      this.writeLog(`-- Master Ball -> caught=${this.caught}`);
      this.logMessages(log, this.game.textInterceptor.logs.map(message => message.replace(/\n/g, " ")));
    }
    return this.caught;
  }

  /**
   * Load the save and play a line turn by turn, as the live game would, then throw a Master Ball if the foe fainted
   * or fled.
   * Returns the final state, the fingerprint at each turn boundary reached, and the line with the field before each
   * turn played.
   */
  public async replayFromSave(
    line: TurnPlan[],
    options: { log?: boolean; keepFields?: boolean } = {},
  ): Promise<{ state: BattleState; boundaries: BattleSnapshot[]; caught: boolean; lineFile: LineFile }> {
    await this.load(line[0]?.preSwitches);
    const lineFile: LineFile = {
      gameVersion: this.game.scene.game.config.gameVersion,
      waveIndex: this.waveIndex,
      enemies: this.game.scene.getEnemyParty().map(pokemon => pokemon.species.speciesId),
      catchSlot: this.catchSlot,
      turns: [],
    };
    const boundaries: BattleSnapshot[] = [];
    let outcome: TurnOutcome | undefined;
    for (let turnIndex = 0; turnIndex < line.length; turnIndex++) {
      lineFile.turns.push({ ...line[turnIndex], fieldBefore: this.describeField() });
      outcome = await this.playTurn(line[turnIndex], {
        log: options.log,
        turnNumber: turnIndex + 1,
        continueAfterGoal: turnIndex === line.length - 1,
      });
      if (!outcome.terminal) {
        boundaries.push(this.capture(options.keepFields));
      }
      const state = this.describe(turnIndex + 1, outcome.gameOver, outcome.messages);
      const lastTurn = turnIndex === line.length - 1;
      if (outcome.terminal || (lastTurn && !hasLeftBattle(state.foe))) {
        return { state, boundaries, caught: false, lineFile };
      }
    }
    const caught = line.length > 0 && (await this.throwMasterBall(options.log ?? false));
    return { state: this.describe(line.length, false, outcome?.messages ?? []), boundaries, caught, lineFile };
  }
}
