# Season 0 manifest

Forty cargo Starships, twenty to Jezero and twenty to Korolev, landed about 120 sols before the game opened on
26 November 2026 (landing date: 2026-07-25, set in `tools/base/config.mjs`). They carried a robotic
precursor base: no crew, no habitats. Every item is a design in this folder (format `adf/0`), every number below comes
from `computeDesign()`, and every load was packed by `shared/packer.js`, the code that packs players' ships.

Written by `node tools/content/fleet.mjs`. Do not edit by hand.

## Rules used

- A ship lands 100 t. Every founder ship flew in pallet mode: six 8 m pallets, each with 2.72 m of load height and 15.41 t of cargo on a 1.26 t deck, at most 50 pieces.
- No full-bay load was needed. The old plants and tanks were re-cut into pallet modules; anything taller than a pallet folds (its `stowed` state).
- Masses are the packer's: the whole design. A few designs carry blocks of sintered regolith (ballast, counterweights, footings) that were cast on Mars; the manifest still counts them, so the loads are conservative. Tanks ship empty.
- Pallets are dealt to ships by kind, round-robin, so each ship carries a slice of every system.

## Designs

| design | file | mass, t | packs as, m | per pallet | one line |
|---|---|--:|---|--:|---|
| Badger | `excavator.json` | 5.41 | 6.50 x 2.50 x 3.25 | 1 | Badger: six-wheel digger with a 2.5 m bucket and a 3.5 m3 hopper; sensor mast folds to ship. |
| Battery bank | `battery-bank.json` | 15.24 | 7.20 x 2.54 x 1.90 | 1 | LFP bank, 1.64 MWh, with switchgear; roof fins fold flat to ship. |
| Beacon | `beacon.json` | 0.14 | 0.80 x 6.22 x 0.52 | 27 | Landing-zone beacon: marker light, lidar target ball, radio, a 0.8 m2 panel and a 10 kWh battery on a tripod mast; runs off-grid through the programme at both sites. |
| Cable layer | `cable-layer.json` | 3.70 | 6.64 x 2.70 x 3.15 | 1 | Cable plough: opens a 0.6 m slot and lays power cable from its drum in one pass. The plough lifts to ship. |
| Cable reel | `cable-reel.json` | 7.66 | 5.26 x 1.64 x 2.56 | 2 | Two drums of insulated aluminium power cable on a stand; ships with the drums laid flat. Conductor mass matches the cable runs. |
| Carrier | `carrier.json` | 5.43 | 7.17 x 2.03 x 3.10 | 1 | Low flatbed: carries one 8 m pallet (up to 16.7 t with its deck) or a heavy module from the ships to the cargo yard. |
| Data centre | `data-centre.json` | 6.37 | 2.70 x 3.38 x 5.41 | 1 | Six racks, 56 kW of compute, under a 21 m radiator sail (87 m2, 335 K) that rejects their heat by day; the sail stacks on the roof to ship. |
| Feed bin | `feed-bin.json` | 5.85 | 5.91 x 2.48 x 3.65 | 1 | Receiving bin at ground level with a conveyor up to the regolith intake: haulers tip into it from the side. Holds about 16 m3. |
| Fold array | `fold-array.json` | 0.27 | 5.68 x 0.24 x 2.79 | 22 | Solar row: six triple-junction panels, 34 m long at 22 degrees, on 14 posts. Folds to a 0.24 m slab; 22 ride one pallet. |
| Grader | `grader.json` | 9.70 (3.25 cast on Mars) | 6.30 x 2.14 x 3.50 | 1 | Six-wheel grader-dozer: grades roads, pads and district floors and pushes berms. 4 m blade; the wings swing back to ship. |
| Handler | `handler.json` | 8.08 (3.45 cast on Mars) | 5.39 x 2.52 x 3.40 | 1 | Crane rover: unloads pallets from carriers, unfolds arrays, sets modules on their pads. Boom and stick from structural parts (no arm part yet); folds flat to ship. |
| Lamp post | `lamp-post.json` | 0.29 (0.21 cast on Mars) | 0.64 x 6.37 x 0.64 | 28 | Street lamp, 60 W, on the avenue lighting circuit with a one-night backup battery; arm and head fold along the pole to ship. |
| Methane tank module | `tank-ch4.json` | 4.31 | 7.22 x 2.71 x 2.92 | 1 | Liquid-methane tank, same shell as the oxygen module (20.3 m3), with a 3.5 kW cryocooler. Ships empty on one pallet. |
| Mole 1 | `pathfinder-rover.json` | 0.74 | 3.35 x 1.70 x 2.02 | 5 | Mole 1: small survey rover with a 1.2 m blade. |
| Mule | `hauler.json` | 3.95 | 5.40 x 2.64 x 3.10 | 1 | Mule: six-wheel hauler with a 9.7 m3 bin. |
| Oxygen tank module | `tank-lox.json` | 4.31 | 7.22 x 2.71 x 2.92 | 1 | Liquid-oxygen tank, 20.3 m3 inside 14 cm of foam, 2.4 x 6.8 m on saddles, with a 5 kW cryocooler and its radiator. Ships empty on one pallet; modules stand in a row on a shared manifold. |
| Power hub | `power-hub.json` | 4.11 | 5.20 x 2.69 x 2.42 | 2 | Hub module: a +-10 kV DC switchboard and a 2.0 MW converter to the 1 kV bus (98.5%), with 31 m2 of gull-wing radiator for its 30 kW of heat. A hub is a row of them. |
| Propellant plant: electrolyser | `prop-electrolyser.json` | 4.51 | 6.40 x 2.72 x 2.80 | 1 | Propellant plant, module 1 of 3: splits water into hydrogen and oxygen, 1.2 kg H2 an hour. Its 60 kW stack load rides on a motor part (no electrolyser part); a radiator canopy takes its 13 kW of heat. |
| Propellant plant: liquefier | `prop-liquefier.json` | 2.05 | 6.40 x 2.00 x 2.85 | 1 | Propellant plant, module 3 of 3: cryocooler, buffer sphere and radiator that liquefy oxygen and methane for the tank farm. |
| Propellant plant: Sabatier | `prop-sabatier.json` | 4.07 | 6.40 x 2.72 x 2.80 | 1 | Propellant plant, module 2 of 3: CO2 capture beds, a 3 kW compressor and the Sabatier reactor (CO2 + 4 H2 to methane and water), 2.4 kg CH4 an hour. Column lies down to ship. |
| Reactor unit | `reactor-unit.json` | 7.91 | 6.29 x 2.60 x 5.50 | 1 | A 40 kWe fission unit on a skid: reactor and radiator (from the reactor part), berm collar, switchgear, cable stub, link mast. Stands in a 1.8 m pit; spoil is heaped against the collar. |
| Regolith plant: condenser | `regolith-condenser.json` | 3.66 | 6.40 x 1.82 x 3.60 | 1 | Regolith plant, module 3 of 3: condenses the kiln vapour into water at about 1.3 bar; column and its 15 m2 radiator fold down to ship. |
| Regolith plant: intake | `regolith-intake.json` | 4.00 | 6.42 x 2.17 x 2.85 | 1 | Regolith plant, module 1 of 3: intake hopper and screen; takes feed from the feed bin and passes fines to the kiln. |
| Regolith plant: kiln | `regolith-kiln.json` | 12.39 | 6.40 x 2.71 x 2.80 | 1 | Regolith plant, module 2 of 3: rotary kiln that bakes the water out of the feed. 60 kW for drive and heat on one motor part (no heater part yet). |
| Sinter paver | `paver.json` | 4.61 | 5.97 x 2.68 x 3.35 | 1 | Sinter paver: bakes a 4 m strip of graded regolith into a 14 cm slab. Heats at up to 600 kW from its 150 kWh pack (a quarter of an hour), recharged at the landing zone's charging point; the head folds to 3.2 m to ship. |
| Swift | `scout.json` | 0.13 | 1.80 x 1.66 x 1.20 | 14 | Swift: light scout rover. |
| Vehicle depot | `depot.json` | 6.10 | 6.40 x 2.56 x 4.40 | 1 | Charging shelter: four 100 kW-class bays under a 26 x 12 m frame and fabric dust roof. Ships as a one-pallet kit; the floor is sintered on site. |

## Jezero

20 ships, 120 pallets, 800.9 t of cargo (951.7 t with decks, of 2000 t possible), cargo cost 785 TJ.

| item | count |
|---|--:|
| Reactor unit | 10 |
| Fold array | 660 |
| Battery bank | 6 |
| Power hub | 12 (1 spare) |
| Cable reel | 3 (1 spare) |
| Regolith plant: intake | 2 |
| Regolith plant: kiln | 2 |
| Regolith plant: condenser | 2 |
| Propellant plant: electrolyser | 2 |
| Propellant plant: Sabatier | 2 |
| Propellant plant: liquefier | 2 |
| Feed bin | 2 |
| Oxygen tank module | 3 |
| Methane tank module | 2 |
| Data centre | 8 |
| Badger | 6 |
| Mule | 6 |
| Grader | 5 |
| Sinter paver | 10 |
| Cable layer | 2 |
| Carrier | 4 |
| Handler | 4 |
| Vehicle depot | 2 |
| Mole 1 | 2 |
| Swift | 2 |
| Beacon | 28 |
| Lamp post | 24 |

Spares, flown and kept in the storage row, not installed: 1 power hub, 1 cable reel.

| ship | pallets, bottom to top | cargo t |
|--:|---|--:|
| 1 | Battery bank + Swift / 2 Power hub + 4 Lamp post / 22 Fold array / Propellant plant: electrolyser / Mule / 27 Beacon | 42.8 |
| 2 | Battery bank / 2 Power hub + 4 Lamp post / Handler / 22 Fold array / Propellant plant: Sabatier / Mule | 46.6 |
| 3 | Battery bank / 2 Power hub + 4 Lamp post / Handler / 22 Fold array / Propellant plant: Sabatier / Mule | 46.6 |
| 4 | Battery bank / 2 Power hub + 4 Lamp post / Handler / 22 Fold array / Mule / Propellant plant: liquefier | 44.6 |
| 5 | 2 Power hub + 4 Lamp post / Handler / Data centre / 22 Fold array / Mule / Propellant plant: liquefier | 35.7 |
| 6 | 2 Power hub + 4 Lamp post / Data centre / 22 Fold array / Carrier / Oxygen tank module / Mule | 35.3 |
| 7 | 2 Cable reel / Data centre / 22 Fold array / Carrier / Oxygen tank module / Cable layer | 41.0 |
| 8 | Regolith plant: intake + Cable reel / Data centre / 22 Fold array / Carrier / Oxygen tank module / Cable layer | 37.3 |
| 9 | Reactor unit / Data centre / 22 Fold array / Carrier / Sinter paver / Methane tank module | 34.5 |
| 10 | Grader / Reactor unit / Data centre / 22 Fold array / Sinter paver / Methane tank module | 38.8 |
| 11 | Grader / Reactor unit / Data centre / 22 Fold array / 22 Fold array / Sinter paver | 40.3 |
| 12 | Grader / Reactor unit / Data centre / 22 Fold array / 22 Fold array / Sinter paver | 40.3 |
| 13 | Grader / Reactor unit / 22 Fold array / 22 Fold array / Regolith plant: intake + 2 Mole 1 / Sinter paver | 39.4 |
| 14 | Regolith plant: kiln / Grader / Reactor unit / 22 Fold array / 22 Fold array / Sinter paver | 46.3 |
| 15 | Regolith plant: kiln / Reactor unit / 22 Fold array / 22 Fold array / Badger / Sinter paver | 42.0 |
| 16 | Reactor unit / 22 Fold array / 22 Fold array / Badger / Sinter paver / Regolith plant: condenser | 33.3 |
| 17 | Reactor unit / 22 Fold array / 22 Fold array / Badger / Sinter paver / Regolith plant: condenser | 33.3 |
| 18 | Reactor unit / Feed bin / 22 Fold array / 22 Fold array / Badger / Sinter paver | 35.5 |
| 19 | Battery bank + Beacon / Vehicle depot / Feed bin / 22 Fold array / 22 Fold array / Badger | 44.4 |
| 20 | Battery bank + Swift / Vehicle depot / 22 Fold array / 22 Fold array / Badger / Propellant plant: electrolyser | 43.1 |

## Korolev

20 ships, 119 pallets, 803.9 t of cargo (953.5 t with decks, of 2000 t possible), cargo cost 517 TJ.

| item | count |
|---|--:|
| Reactor unit | 20 |
| Fold array | 400 |
| Battery bank | 6 |
| Power hub | 11 (2 spare) |
| Cable reel | 3 |
| Regolith plant: intake | 1 |
| Regolith plant: kiln | 1 |
| Regolith plant: condenser | 1 |
| Propellant plant: electrolyser | 3 |
| Propellant plant: Sabatier | 3 |
| Propellant plant: liquefier | 3 |
| Feed bin | 1 |
| Oxygen tank module | 6 |
| Methane tank module | 4 |
| Data centre | 8 |
| Badger | 6 |
| Mule | 6 |
| Grader | 5 |
| Sinter paver | 8 |
| Cable layer | 2 |
| Carrier | 4 |
| Handler | 4 |
| Vehicle depot | 2 |
| Mole 1 | 2 |
| Swift | 2 |
| Beacon | 28 |
| Lamp post | 24 |

Spares, flown and kept in the storage row, not installed: 2 power hubs.

| ship | pallets, bottom to top | cargo t |
|--:|---|--:|
| 1 | 2 Power hub + 4 Lamp post + Fold array / Reactor unit / Methane tank module / Mule / 27 Beacon / Regolith plant: condenser | 33.2 |
| 2 | 2 Power hub + 4 Lamp post + Fold array / Handler / Reactor unit / Feed bin / 22 Fold array / Mule | 41.3 |
| 3 | 2 Power hub + 4 Lamp post / Propellant plant: electrolyser + Power hub / Handler / Reactor unit / 22 Fold array / Mule | 43.8 |
| 4 | 2 Cable reel / Handler / Reactor unit / 22 Fold array / Propellant plant: electrolyser / Mule | 45.6 |
| 5 | Regolith plant: intake + Cable reel + 4 Lamp post / Handler / Reactor unit / 22 Fold array / Propellant plant: electrolyser / Mule | 43.1 |
| 6 | Battery bank + Beacon / Reactor unit / 22 Fold array / Carrier / Propellant plant: Sabatier / Mule | 42.6 |
| 7 | Battery bank + Swift / Reactor unit / 22 Fold array / Carrier / Propellant plant: Sabatier / Cable layer | 42.3 |
| 8 | Battery bank + Swift / Reactor unit / 22 Fold array / Carrier / Propellant plant: Sabatier / Cable layer | 42.3 |
| 9 | Battery bank / Reactor unit / 22 Fold array / Carrier / Sinter paver / Propellant plant: liquefier | 41.1 |
| 10 | Battery bank / Grader / Reactor unit / 22 Fold array / Sinter paver / Propellant plant: liquefier | 45.4 |
| 11 | Battery bank / Grader / Reactor unit / 22 Fold array / Sinter paver / Propellant plant: liquefier | 45.4 |
| 12 | Grader / Reactor unit / Data centre / 22 Fold array / Sinter paver / Oxygen tank module | 38.8 |
| 13 | Grader / Reactor unit / Data centre / 22 Fold array / Sinter paver / Oxygen tank module | 38.8 |
| 14 | Grader / Reactor unit / Data centre / 22 Fold array / Sinter paver / Oxygen tank module | 38.8 |
| 15 | Reactor unit / Data centre / 22 Fold array / Badger / Sinter paver / Oxygen tank module | 34.5 |
| 16 | Reactor unit / Data centre / 22 Fold array / Badger / Sinter paver / Oxygen tank module | 34.5 |
| 17 | Reactor unit / Data centre / Vehicle depot / 22 Fold array / Badger / Oxygen tank module | 35.9 |
| 18 | Reactor unit / Data centre / Vehicle depot / 22 Fold array / Badger / Methane tank module | 35.9 |
| 19 | 2 Power hub + 4 Lamp post + Fold array / Reactor unit / Data centre / 22 Fold array / Badger / Methane tank module | 39.5 |
| 20 | Regolith plant: kiln + 2 Mole 1 / 2 Power hub + 4 Lamp post + Fold array / Reactor unit / Badger / Methane tank module | 41.2 |

