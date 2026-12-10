# PokeRogue Endless Tools

Tools for PokeRogue Endless runs that work from an export of the run's session.

## Setup

```sh
pnpm install
```

The tools also need a PokeRogue checkout at `../pokerogue/beta` (or `--game <path>`) with its dependencies installed, on the same game version as the live game. They read the save key and game data from it, and the battle search runs in its test harness.

Export the session from the game's Manage Data menu and put the `.prsv` file at the root of this project. Each tool uses the newest `*sessionData*.prsv` here unless you pass `--save <path>`. Exports, decrypted sessions and search output are gitignored.

## Tools

- `pnpm decrypt-session` writes the decrypted session to `session.json` and prints the wave, the battle type, both parties and whether the save's game version matches the checkout. It reads the newest export at the root of this repo; `--save <path>` names a file, or a folder to read the newest export in. `--out <path>` writes it elsewhere.
- `pnpm battle-search --catch <species>` finds commands that faint one enemy of a double battle, or make it flee, and leave the other alive to catch, such as a shiny next to a dangerous partner. It tries the moves your team has in the save. A personal build of [Rogue Lens](https://github.com/izaankml/rogue-lens) follows a found line in the game turn by turn. See [scripts/battle-search/README.md](scripts/battle-search/README.md).
- `pnpm typecheck` checks the scripts. The battle search's `game/` folder compiles only inside the game repo, so it is left out.
