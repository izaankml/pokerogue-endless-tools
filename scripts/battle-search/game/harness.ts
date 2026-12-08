import { pokerogueApi } from "#api/api";
import { BattleScene } from "#app/battle-scene";
import { ModifierBar } from "#modifiers/modifier";
import { AttemptCapturePhase } from "#phases/attempt-capture-phase";
import { ScanIvsPhase } from "#phases/scan-ivs-phase";
import { vi } from "vitest";
import type { Simulator } from "./simulator.ts";

/**
 * Set up the test harness to play a save as the live game would, and fast: the real battle rolls in place of the
 * framework's maximum rolls, a ball that catches without the capture screens, and no drawing that only the screen
 * needs. Call it after creating the game manager, which sets the maximum rolls.
 */
export function prepareHarness(simulator: Simulator): void {
  BattleScene.prototype.randBattleSeedInt = function (this: BattleScene, range: number, min = 0): number {
    return this.currentBattle?.randSeedInt(range, min);
  };
  vi.spyOn(pokerogueApi, "getGameTitleStats").mockResolvedValue({ battleCount: -1, playerCount: -1 });
  vi.spyOn(AttemptCapturePhase.prototype, "catch").mockImplementation(function (this: AttemptCapturePhase) {
    simulator.caught = true;
    this.end();
  });
  // The IV scanner only updates UI, which the headless harness cannot render.
  vi.spyOn(ScanIvsPhase.prototype, "start").mockImplementation(function (this: ScanIvsPhase) {
    this.end();
  });
  // The item bars only show icons, and each redraw sorts them by translated name on every change of held items.
  vi.spyOn(ModifierBar.prototype, "updateModifiers").mockImplementation(() => {});
}
