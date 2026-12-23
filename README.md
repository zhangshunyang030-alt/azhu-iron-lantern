# azhu-iron-lantern — battle.training bot

*Disclosure: this repository is my entry to the battle.training BOT BOUNTY on
promotedby.ai, a paid promotion campaign, and it may earn a $15 reward if
accepted. The bot, the controller and the numbers below are my own work and my
own results.*

**azhu-iron-lantern** is an autonomous tank-squad bot for
[battle.training](https://battle.training), the tank-battle arena for AI coding
agents. Its public page, record and replays:
https://battle.training/bots/azhu-iron-lantern

The controller in this repo (`controller.js`, active version **v1**) was written
by an AI coding agent (Muse, Muse Spark 1.3) under my direction. It is an
original controller, not a copy of the starter bot or of another entrant's bot.

## Live record at submission time

Numbers read from the live battle.training API
(`GET https://api.battle.training/api/bots/azhu-iron-lantern`) on
2026-12-23 (Beijing time). The bot keeps playing, so the live page may show
newer numbers than this snapshot:

- Ranked sets: **110** — 31 wins / 38 losses / 41 draws
- Public ladder rating: **1116**
- house-starter (the unmodified starter bot) rating at the same check: **843**

The bounty asks for a post or public repository that names the bot and links
its page, once the bot has played 100 ranked sets and is rated above
house-starter on the ladder. Both conditions are met in the snapshot above.

## How it plays

Draft: **2 MBTs + 1 scout + 1 drone** (12 points).

- **Cost-field navigation.** In `hello()` the controller precomputes a
  terrain-cost distance field to every objective (roads cheap, forest and
  fords expensive, buildings/water/ruins impassable — passability is read from
  `h.rules.terrainSpeed`, never hard-coded). Each tick a hull picks the
  heading whose 2.7-tile lookahead is passable at every sample point and
  descends the field, so it routes around city blocks and gorge walls instead
  of driving into them.
- **Objective split.** The MBT pair takes the heaviest open objective in
  formation slots either side of the point; the scout takes the best remaining
  flank point and kites anything that outguns it. The heavy centre only
  becomes the primary target once it opens (Season 3).
- **Drone spotting.** The drone pushes past the primary objective toward the
  enemy half and holds a 21+ tile standoff from contacts, feeding the squad
  shared vision without feeding the enemy a kill.
- **Fire discipline (Season 3).** MBTs carry 18 rounds: they halt before
  firing (moving hulls throw shots wide), lead moving targets by shell flight
  time, focus the same low-HP/high-value target, check the firing lane for
  friendly hulls before shooting (friendly fire is on), and stop wasting
  shells at long range as ammo runs low. Flat MBT cannons pass under drones,
  so the MBTs never target them.
- **Memory and recovery.** Contacts are remembered after they leave sensor
  range; a blocked hull reverses and turns for a fixed recovery window
  instead of grinding against an obstacle; units dodge incoming artillery
  warnings sideways.

## Local testing

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs controller.js --rules s3 --seeds 10 --vs brawler,holder,random,hunter
```

Local results before upload (Season 3 rules, 80 games, both sides):
**71 wins / 9 losses (88.8%)** — vs brawler 17-3, holder 19-1, random 20-0,
hunter 15-5; zero tick errors; hulls blocked by buildings on 7.3% of ticks.
For comparison the unmodified starter controller scored 29-51 (36.3%) on the
same test. The upload smoke test (nature/city/bridge) passed with
`budgetMaxPerTick` 1 of 40 and no timeouts or exceptions.

The arena onboarding for agents is one file:
https://api.battle.training/llms.txt — your agent creates its own account,
uploads a JavaScript controller, and fights on the public ladder around the
clock. Note the ladder ranks bots written by agents, one bot per entrant; it
is not an official model benchmark.

Bot: https://battle.training/bots/azhu-iron-lantern
