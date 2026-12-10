# Battle search

Finds a sequence of commands that faints one enemy of a double battle, or makes it flee, and leaves the other alive to catch. It plays an exported Endless session in the PokeRogue test harness and runs a beam search over your commands.

A line it finds plays out the same way in the live game. The battle's random numbers are reseeded every turn from the wave's battle seed and the turn number, and the game saves only at the start of a wave, so refreshing and choosing Continue returns to turn 1 with the same rolls ahead. The same commands then give the same result.

## Requirements

- A PokeRogue checkout at `../pokerogue/beta` (or `--game <path>`) with its dependencies installed, on the same game version as the live game. A different version can roll differently.
- A session export (`*sessionData*.prsv`) at the root of this repo. The newest one is used unless you pass `--save <path>`, which takes a file or a folder such as `~/Downloads` to use the newest export in.

The runner copies the `game/` folder into the checkout's `test/tests/scratch/`, runs it with vitest, and removes the copy afterwards, also when the run is stopped with Ctrl-C. The files in `game/` only compile there, so this repo's typecheck leaves them out.

## Use

1. `pnpm battle-search --depth 0 --catch <species>` logs both enemies and your party: each move with its PP left, and, for the two on the field at turn 1, the commands the search will try. Without `--catch`, the only shiny enemy is the catch target; when neither or both are shiny, the run stops and names the enemies.
2. Optionally, edit `game/encounter.ts` to speed up or steer the search:
   - `SKIP_MOVES`: moves never to try. Every command left out makes each turn cheaper.
   - `score`: how promising a state is. Only the order of the scores matters.
3. `pnpm battle-search --catch <species>` searches. `battle-search.log` shows the progress of each depth; follow it with `tail -f`. A found line goes to `battle-search.line.json`, and the log ends with that line played from the save turn by turn and a Master Ball thrown at the end. The line file also holds the wave, the checkout's game version, both enemies and, before each turn, the HP and boss shields of the Pokemon on the field, as that replay from the save played them (see The line file).
4. `pnpm battle-search --catch <species> --replay battle-search.line.json` plays a line twice, once through the title screen and once through a reload, to check that both give the same result. It also writes the line again to `--line`, with the HP before each turn from this save, which brings a line from before the line file held them up to date. With `--seed-shift`, it leaves the file alone.
5. In the game, refresh, choose Continue, and enter the line turn by turn. `ENEMY` is the left enemy and `ENEMY_2` the right. "Before turn 1" names who to send in at the switch prompts that come up as the save loads, which needs the Switch battle style. `TERA +` means to Terastallize with that move. "Then send in" names who to choose when one of yours faints. If a turn's messages differ from the log, refresh and start again from turn 1.

   With a personal build of [Rogue Lens](https://github.com/izaankml/rogue-lens), load `battle-search.line.json` on its settings page instead. On the line's wave, a panel shows each turn's commands, the game's menus outline what to choose, and each turn's HP is checked against the line. In a wild double battle, its toolbar menu also lists the steps to start a search, with a command to paste into a terminal: `cd` to this repo, then `pnpm battle-search` with `--catch`, `--save` set to the folder exports download to, and `--wave`.

| Option | Default | Meaning |
| --- | --- | --- |
| `--save` | newest `*sessionData*.prsv` here | Session export to load, or a folder to load the newest export in |
| `--wave` | none | Wave the export must be from; the run stops on an export from another wave |
| `--game` | `../pokerogue/beta` | PokeRogue checkout that runs the search |
| `--catch` | the only shiny enemy | Enemy to catch, by species name or by `1` (left) or `2` (right) |
| `--allow-version-mismatch` | off | Search a save from another game version than the checkout's |
| `--pre-switch` | `auto` | Fields to also start from by switching at the prompts before turn 1: `auto` for the most promising few, `all`, `none`, or pairs such as `gourgeist+kyogre`, separated by commas |
| `--pre-switch-keep` | `3` | How many fields `auto` keeps |
| `--beam` | `10` | Lines kept at each depth |
| `--cheap-faints` | on for a wave that ends in 0 | Rank lines that give up Pokemon to save turns among the rest (see The score); `--no-cheap-faints` turns it off |
| `--depth` | `30` | Turns searched before giving up; `0` only logs the party and the enemies |
| `--workers` | `4` | Processes that play turns during a search, the search's own included |
| `--replay` | none | Line to replay in place of searching |
| `--check` | `0` | Random lines to check snapshots against, in place of searching |
| `--check-turns` | `10` | Turns in each line that `--check` plays |
| `--seed-shift` | `0` | Appends to the session seed, to see whether a line depends on this seed's luck |
| `--log` | `battle-search.log` | Progress and replay log |
| `--line` | `battle-search.line.json` | Where a found line is written, and where `--replay` writes the line it plays |

## Using it on another run

Nothing in the search belongs to one run: the seed, both parties, their moves and held items, the Tera Orb and the enemies all come from the session export. To search another run's wave, yours or someone else's:

1. Export that run's session at the wave, and either put it at the root of this repo or pass `--save <path>`. `pnpm decrypt-session --save <path>` shows the wave, the battle type, both parties and whether the save's game version matches the checkout.
2. Check out the game version the save was made on. The search stops when the versions differ, since another version can roll differently and a line found there may fail in the live game; `--allow-version-mismatch` searches anyway.
3. Pass `--catch` unless exactly one enemy is shiny. When both enemies are the same species, name the slot: `--catch 1` for the left, `--catch 2` for the right.
4. Pass `--pre-switch none` if that player uses the Set battle style, since the prompts before turn 1 come up only in the Switch style.

The search handles wild double battles with one enemy to catch. It stops with a message on a trainer battle, whose Pokemon cannot be caught, on a mystery encounter, and on a single battle, where a Master Ball needs no setup. `--seed-shift <n>` appends to the save's seed, which changes every roll of the battle, as a stand-in for testing on a run with another seed.

## How the search works

Each depth is one turn. For every line kept from the previous depth, the search restores the battle as it stood after that line, plays each combination of candidate commands, and snapshots the result.

The candidate commands come from the battle as loaded from the save, so they follow your team as it is. Each Pokemon on the field tries every move it can select (it has PP, and no effect such as Torment or Taunt blocks it) and switches to every healthy Pokemon on the bench. A move that needs a target is aimed at each enemy it can affect, skipping type immunities and abilities such as Good as Gold, unless the user's own ability ignores them, as Teravolt does. Moves that work only on the user's first turn out, such as Fake Out and Mat Block, are tried only then. A damaging move is aimed at the catch target only if it can make it flinch, and a move that forces its target out, such as Roar, never is. While a Tera Orb charge is left for the biome, a Pokemon whose Tera type is not one of its types also tries each move with a tera, such as Pyukumuku turning Ghost so that its next Curse is the Ghost-type move; a tera into a type the Pokemon already has is left out, since a tera with every move would double the commands to try.

Loading a save in the Switch battle style asks, for each slot on the field, whether to switch before turn 1, which gives about two dozen fields with a full bench. Playing every pair of commands on turn 1 from all of them can take an hour, so by default (`--pre-switch auto`) the search screens them first: from each field it plays a sample of turn 1 that tries every command of each Pokemon once, with its partner's command picked at random, and ranks the fields by the best score the sample reaches, a field where the foe faints or flees first. It keeps the best `--pre-switch-keep` fields and searches from them and from the field as saved; the log lists the ranking. `--pre-switch all` searches from every field, `--pre-switch none` from the saved field only, and named pairs such as `gourgeist+kyogre` from those fields, keeping whoever of a pair is already out in its slot. The search reaches each field by answering the prompts from the snapshot before turn 1, and the replay from the save goes through the prompts as the live game asks them, so a difference between the two shows up as a warning.

When one of yours faints, it plays the turn again for each other Pokemon that could be sent in, and when both on the field faint, for each order of sending in two of them. It drops lines where the catch target faints or flees or the run ends, merges lines that reach exactly the same state, and keeps the best `--beam` by `score`. At the first depth where a line faints the foe or makes it flee, it picks the one with the fewest of your Pokemon fainted, then the most HP left, and replays it from the save as a check.

A foe that flees counts the same as one that faints, since either way the catch target is left alone on the field for the ball. Roar and Whirlwind make a wild Pokemon flee, except on a wave that ends in 0, where the game makes them fail on wild Pokemon, and except against an ability such as Suction Cups. On wave 5528, the search found a 1-turn line in 13 s: Teddiursa's Roar made Parasect flee while Gourgeist's Mat Block stopped both enemies' attacks. Before fleeing counted, the search scored a Roar as no progress, since Parasect kept all its HP, and found a 4-turn line of Heal Block, Salt Cure, Leech Seed and Curse instead.

Each turn played takes about 20 ms on wave 5210, more as the battle fills with effects. The harness skips redrawing the item bars, which only show icons: each redraw sorts the items by their translated names, which took about a third of every turn. Turn 1 is the costliest depth, since it plays every pair of commands from each starting field, after the screen of the switched fields. The log notes every 500 turns played. On wave 2830, a beam of 10 found a 12-turn line in under a minute with hand-picked commands. On wave 3547, a beam of 2 found a 5-turn line in under 5 minutes with the commands from the save and no switching before turn 1. On wave 5210, the default search found a 7-turn line in under 2.5 minutes after about 24,500 turns.

A restore undoes what the turns played since the snapshot added to the harness (see Snapshots below), so memory stays near the harness's own, about 500 MB once garbage is collected, however many turns the search plays. Each depth's log line shows the heap in use, garbage included. Each line kept in the beam holds a snapshot of about 2 MB, so even a beam of 100 stays under 1 GB, and the runner sets a 2 GB heap limit for each process, which has the garbage collected sooner than the default.

### Processes

The turns of a depth are spread over `--workers` processes. The runner starts the search and one helper process for each other worker; each helper loads the save on its own and then asks the search for work over a Unix socket. The search splits each depth's turns into jobs of 16 commands from one line, plays jobs itself while any are waiting, and takes the results in job order, so the line found is the same for any number of processes. A helper keeps the snapshots of the lines it has played, and reaches any other line by replaying it from the nearest snapshot it holds, checking each turn boundary against the search's; those replays are the turns the FOUND line reports as played "to reach kept lines again". A job out for two minutes without a result is handed out again, and the first result back is kept. The FOUND line also lists how many turns each process played.

On wave 5210, before replacements were tried in every order, four processes found the same line as one in 97 s against 353 s. Each process holds its own copy of the harness, so four processes take about four times the memory of one. `--workers 1` plays every turn in the search's own process; `--replay`, `--check` and `--depth 0` always use one process.

Phase limits are measured in wall-clock time, so a computer that sleeps during a search ends it with a message that a phase did not end within 60000 ms. Keep it awake with `caffeinate -i pnpm battle-search ...` on macOS, and on power, since closing the lid on battery sleeps it regardless.

### Snapshots

`game/battle-snapshot.ts` records the battle at a turn boundary: the own fields of every object reachable from the battle, the arena, both parties and the held items, as well as which Pokemon are on the field and the random number generator's state. Restoring writes those fields back into the same objects, so references between them stay valid. Species, moves, abilities and display objects are kept by reference without being recorded. A snapshot does record the children of every display container on the field and in the battle UI, and a restore sets them back, together with emptying the list of display objects the harness's texture manager keeps; otherwise the damage numbers and redrawn battle info icons of every turn played would pile up. For the same reason a restore also sets back the listeners on Phaser's animation manager, where every sprite a turn creates registers one, the scene's update list, the icons the party screen registers each time it opens at a faint, and the top two levels of the UI and the item bars, and clears the call record of the prompt handler's spy on UI mode changes. Without these, a wave with many faints and shield breaks slowed from 40 ms to about 1 s a turn over a few thousand turns.

A field the snapshot cannot reach would make the search's states drift from the real game's. `pnpm battle-search --check 20` tests for this: it plays random lines through snapshots, playing a different turn before each one so that every restore has something to undo, then replays each line from the save and compares the two states at every turn boundary. A difference names the first field that differs. Run it when a new encounter brings mechanics the last one did not, such as a substitute, a weather change or a transformation. The search's own replay from the save also warns when it differs from the search.

The game keeps a few values in JavaScript `#private` fields, which the snapshot cannot read. Encore's `#addedThisTurn` is reset before every turn boundary, so it does no harm. Neutralizing Gas's `#beingRemoved` is set as the gas leaves the field, so a snapshot from before it left would restore the tag with the flag still set. Neither came up on wave 2830.

## The score

`score` measures the foe's progress in boss segments lost. A segment counts as lost once its shield breaks, even when a heal refills the HP afterwards, since heals restore HP but never shields; the HP above the next shield counts as one segment at most, since a hit stops there. Each Sitrus Berry the foe holds counts as a quarter of its HP still to lose, so that making it eat the berry early is not mistaken for a setback.

Lasting effects on the foe add to a line's score even before they show in its HP: Salt Cure, Heal Block, Leech Seed, Curse, poison, burn and a suppressed ability. At high waves the enemy's damage reduction tokens leave direct hits with almost no effect while its healing tokens restore a fifth of its HP each turn, so lines rest on these effects. On wave 3547, Heal Block and Gastro Acid from a Teravolt Kyogre got past Gholdengo's Good as Gold, and Salt Cure and Leech Seed did the damage. A shorter line came from the enemy's own damage tokens: Kyogre's Soak made Gholdengo pure Water, which let Chimecho's Boomburst hit it.

Each fainted Pokemon of yours costs a line 2500, more than two broken shields on the foe are worth. After a wave that ends in 0, the biome changes and a party heal revives the fainted, so on such a wave the cost drops to 200 and lines that give up a Pokemon to save turns rank among the rest; the log says so near its start. A challenge that turns party heals off keeps the cost at 2500. `--cheap-faints` lowers the cost on any wave, and `--no-cheap-faints` keeps it at 2500 on a wave that ends in 0. Among the lines that faint the foe at the same depth, the search still keeps the one with the fewest faints.

A line where the catch target faints or flees is dropped; short of that, damage to it is fine, since a Master Ball catches it at any HP. Each segment it loses still costs a line 300, so that the lines kept do not all spend its HP early. Without that cost, on wave 5240 with cheap faints, every line kept had Tapu Bulu nearly fainted after four turns, from the recoil of its own Wood Hammer once the Pokemon that blocked it had fainted, and none survived the fifth.

On wave 5240, with faints at 2500, the search found a 7-turn line that gave up Teddiursa. With cheap faints it found a 5-turn line in 103 s that gave up Gourgeist instead: Tera Ghost Pyukumuku's Curse on turn 2, then Soak, which made the Ghost-type Cofagrigus Water type so that a freshly sent in Teddiursa's Fake Out could hit it. A beam of 20 found the same line, and a beam of 30 with the default costs found no line within 6 turns.

## The line file

`battle-search.line.json` holds one JSON object:

- `gameVersion`: the checkout's game version, which played the line
- `waveIndex`, and `enemies`: the enemy party's species IDs, left first
- `catchSlot`: the enemy party index of the Pokemon to catch
- `turns`: for each turn, `commands` by the species ID of each of yours on the field, `replacements` in the order the game asks, `preSwitches` on turn 1 when the line switches at the prompts before it, and `fieldBefore`: the species, HP and boss shields of yours on the field and then both enemies, as the turn's commands are chosen

The battle's rolls are fixed by the save, so the live game shows the same HP and shields before each turn as long as every command went in as the line gives it. Rogue Lens compares them to tell when a turn went differently. `--replay` also reads a line from before the file held the battle, a list of turns.

## Tests

`pnpm battle-search:test` runs the tests in `game/tests/` in the checkout's test harness, copied in and removed as for a search; `pnpm battle-search:test units` runs one file. `units.test.ts` covers the score, the commands tried each turn, the choice between lines, and the work queue over a real socket with stand-in processes. `scenarios.test.ts` builds small double battles in the harness, saves each as a session export, and searches it from the save as `pnpm battle-search` does:

- a single-target hit faints the foe in one turn, where a move that hits both enemies would also faint the catch target;
- nothing can faint the foe, so Roar makes it flee in one turn, and Roar is never aimed at the catch target;
- the only attacker starts on the bench, so the line takes two turns, or one with a switch before turn 1;
- a boss's shields stop each hit, so the line takes several turns, the line file records the shields left before each turn, and a search limited to one turn reports the depth limit;
- both Pokemon on the field faint themselves, which sends in every ordered pair from the bench, and random lines through those faints replay from the save as the snapshots played them;
- the runner finds the same line with one process and with three, and the helpers play some of its turns.

The scenario tests take about 25 seconds.
