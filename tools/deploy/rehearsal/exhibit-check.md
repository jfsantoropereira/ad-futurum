# Founder machines over a simulated sol

From 2026-11-27T00:00:00.000Z, 24.66 h, both sites, stepped 10 s at a time (tools/machines/check.mjs).

## jezero

23645 plans, 52880 legs (2342.2 km) and 2862 dig, 952 dump, 880 grade, 42 pave bites checked; 16770 more legs were a digger's own moves in and beside its cut, which are not held to the bank rule.

Energy, by hour. The banks receive the full offer of generation and store up to 90% of what they absorb.

| hour | local solar time | solar kW | reactors kW | generated kWh | charged from generation kWh | charged from storage kWh | in the banks at the hour kWh | spent by machines kWh | machines waiting for power |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 10.2 | 7311 | 400 | 7711 | 0 | 655 | 9828 | 706 | 0.1 |
| 1 | 11.2 | 7958 | 400 | 8358 | 0 | 778 | 9828 | 856 | 0.0 |
| 2 | 12.2 | 8124 | 400 | 8524 | 0 | 734 | 9828 | 789 | 0.0 |
| 3 | 13.1 | 7799 | 400 | 8199 | 0 | 1008 | 9828 | 654 | 0.0 |
| 4 | 14.1 | 7003 | 400 | 7403 | 0 | 705 | 9826 | 781 | 0.0 |
| 5 | 15.1 | 5789 | 400 | 6189 | 0 | 661 | 9828 | 783 | 0.0 |
| 6 | 16.1 | 4234 | 400 | 4634 | 0 | 949 | 9828 | 768 | 0.0 |
| 7 | 17.0 | 2440 | 400 | 2840 | 0 | 734 | 9777 | 770 | 0.0 |
| 8 | 18.0 | 573 | 400 | 973 | 0 | 761 | 9652 | 630 | 0.0 |
| 9 | 19.0 | 0 | 400 | 400 | 0 | 701 | 9191 | 770 | 0.0 |
| 10 | 19.9 | 0 | 400 | 400 | 0 | 681 | 8599 | 768 | 0.0 |
| 11 | 20.9 | 0 | 400 | 400 | 0 | 751 | 8043 | 767 | 0.0 |
| 12 | 21.9 | 0 | 400 | 400 | 0 | 921 | 7411 | 766 | 0.0 |
| 13 | 22.9 | 0 | 400 | 400 | 0 | 500 | 6631 | 492 | 0.0 |
| 14 | 23.8 | 0 | 400 | 400 | 0 | 182 | 6323 | 90 | 0.0 |
| 15 | 0.8 | 0 | 400 | 400 | 0 | 472 | 6252 | 222 | 0.0 |
| 16 | 1.8 | 0 | 400 | 400 | 0 | 411 | 6066 | 226 | 0.0 |
| 17 | 2.8 | 0 | 400 | 400 | 0 | 116 | 5900 | 92 | 0.0 |
| 18 | 3.7 | 0 | 400 | 400 | 0 | 244 | 6074 | 353 | 0.0 |
| 19 | 4.7 | 0 | 400 | 400 | 0 | 251 | 6121 | 85 | 0.0 |
| 20 | 5.7 | 190 | 400 | 590 | 0 | 172 | 6161 | 225 | 0.0 |
| 21 | 6.7 | 1823 | 400 | 2223 | 0 | 475 | 6421 | 490 | 0.0 |
| 22 | 7.6 | 3671 | 400 | 4071 | 0 | 756 | 6710 | 765 | 0.0 |
| 23 | 8.6 | 5316 | 400 | 5716 | 0 | 731 | 7134 | 772 | 0.0 |
| 24 | 9.6 | 6652 | 400 | 7052 | 0 | 479 | 8089 | 469 | 0.0 |

Soil, m3.

| cut from the ground | placed on the ground | in hoppers | in feed bins | used by the plants | slab settlement | unaccounted |
|---|---|---|---|---|---|---|
| 2489.74 | 2413.44 | 37.41 | 33.10 | 4.23 | 1.57 | -0.0000 |

What each machine did (share of the sol), its longest stretch without driving or working, its longest single engine wait, its longest wait for power, and how it ended.

| machine | activity | longest idle | longest wait | longest wait for power | at the end |
|---|---|---|---|---|---|
| cable-layer-1 | no orders |  |  |  | stands |
| cable-layer-2 | no orders |  |  |  | stands |
| carrier-1 | drive 72%, wait 27%, charge 1% | 5 min | 0 min | 0 min | running, 83% battery |
| carrier-2 | drive 74%, wait 26% | 15 min | 0 min | 0 min | running, 27% battery |
| carrier-3 | drive 76%, wait 24% | 25 min | 0 min | 0 min | running, 41% battery |
| carrier-4 | drive 71%, wait 29% | 35 min | 0 min | 0 min | running, 58% battery |
| excavator-1 | drive 47%, waiting:receiver 43%, dig 5%, transfer 3%, charge 1% | 28 min | 30 min | 0 min | running, 72% battery |
| excavator-2 | drive 55%, waiting:receiver 37%, dig 5%, transfer 3%, wait 0% | 30 min | 30 min | 0 min | waiting, 30% battery |
| excavator-3 | stopped:at_grade 93%, grade 5%, drive 2% | 0 min | 0 min | 0 min | stopped: at_grade |
| excavator-4 | stopped:at_grade 93%, grade 4%, drive 2%, dig 1% | 0 min | 0 min | 0 min | stopped: at_grade |
| excavator-5 | waiting:receiver 88%, drive 7%, dig 3%, transfer 2%, waiting:reserved 0% | 30 min | 30 min | 0 min | waiting, 66% battery |
| excavator-6 | waiting:receiver 89%, drive 6%, dig 3%, transfer 2%, wait 0% | 30 min | 30 min | 0 min | waiting, 46% battery |
| grader-1 | stopped:at_grade 92%, drive 4%, grade 3% | 0 min | 0 min | 0 min | stopped: at_grade |
| grader-2 | stopped:at_grade 76%, drive 16%, grade 7% | 0 min | 0 min | 0 min | stopped: at_grade |
| grader-3 | stopped:at_grade 92%, grade 4%, drive 4% | 0 min | 0 min | 0 min | stopped: at_grade |
| grader-4 | no orders |  |  |  | stands |
| grader-5 | no orders |  |  |  | stands |
| handler-1 | no orders |  |  |  | stands |
| handler-2 | no orders |  |  |  | stands |
| handler-3 | no orders |  |  |  | stands |
| handler-4 | wait 94%, drive 6% | 4 min | 0 min | 0 min | running, 54% battery |
| hauler-1 | load 56%, drive 39%, dump 3%, charge 1%, waiting:receiver 0% | 60 min | 1 min | 0 min | running, 64% battery |
| hauler-2 | load 63%, drive 33%, dump 3%, charge 1%, waiting:reserved 0% | 60 min | 1 min | 0 min | running, 57% battery |
| hauler-3 | load 57%, drive 42%, dump 1%, charge 1% | 46 min | 0 min | 0 min | running, 61% battery |
| hauler-4 | load 55%, drive 43%, charge 1%, dump 1% | 46 min | 0 min | 0 min | running, 79% battery |
| hauler-5 | load 56%, drive 43%, dump 1%, charge 1% | 60 min | 0 min | 0 min | running, 64% battery |
| hauler-6 | load 54%, drive 44%, charge 1%, dump 1% | 60 min | 0 min | 0 min | running, 75% battery |
| pathfinder-rover-1 | no orders |  |  |  | stands |
| pathfinder-rover-2 | drive 92%, wait 8% | 1 min | 0 min | 0 min | running, 53% battery |
| paver-1 | charge 49%, drive 31%, sinter 20% | 0 min | 0 min | 0 min | running, 50% battery |
| paver-10 | no orders |  |  |  | stands |
| paver-2 | charge 49%, drive 31%, sinter 20%, waiting:charger_queue 1%, wait 0% | 0 min | 0 min | 2 min | running, 10% battery |
| paver-3 | charge 49%, drive 31%, sinter 20%, wait 0% | 0 min | 0 min | 0 min | running, 31% battery |
| paver-4 | charge 50%, drive 31%, sinter 19%, waiting:charger_queue 1%, wait 0% | 0 min | 0 min | 2 min | running, 100% battery |
| paver-5 | no orders |  |  |  | stands |
| paver-6 | no orders |  |  |  | stands |
| paver-7 | no orders |  |  |  | stands |
| paver-8 | no orders |  |  |  | stands |
| paver-9 | no orders |  |  |  | stands |
| scout-1 | drive 69%, wait 31% | 1 min | 0 min | 0 min | running, 44% battery |
| scout-2 | drive 70%, wait 30% | 1 min | 0 min | 0 min | running, 44% battery |

## korolev

12729 plans, 69274 legs (2415.5 km) and 1642 dig, 428 dump, 1228 grade, 19 pave bites checked; 9006 more legs were a digger's own moves in and beside its cut, which are not held to the bank rule.

Energy, by hour. The banks receive the full offer of generation and store up to 90% of what they absorb.

| hour | local solar time | solar kW | reactors kW | generated kWh | charged from generation kWh | charged from storage kWh | in the banks at the hour kWh | spent by machines kWh | machines waiting for power |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 16.1 | 1658 | 800 | 2458 | 0 | 471 | 9828 | 305 | 0.1 |
| 1 | 17.0 | 1311 | 800 | 2111 | 0 | 185 | 9784 | 464 | 0.1 |
| 2 | 18.0 | 940 | 800 | 1740 | 0 | 310 | 9817 | 327 | 0.1 |
| 3 | 19.0 | 569 | 800 | 1369 | 0 | 197 | 9763 | 450 | 0.1 |
| 4 | 20.0 | 223 | 800 | 1023 | 0 | 439 | 9767 | 300 | 0.1 |
| 5 | 20.9 | 7 | 800 | 807 | 0 | 225 | 9569 | 431 | 0.1 |
| 6 | 21.9 | 0 | 800 | 800 | 0 | 271 | 9545 | 253 | 0.1 |
| 7 | 22.9 | 0 | 800 | 800 | 0 | 424 | 9415 | 396 | 0.1 |
| 8 | 23.9 | 0 | 800 | 800 | 0 | 270 | 9133 | 254 | 0.1 |
| 9 | 0.8 | 0 | 800 | 800 | 0 | 282 | 9135 | 387 | 0.1 |
| 10 | 1.8 | 0 | 800 | 800 | 0 | 620 | 9027 | 248 | 0.1 |
| 11 | 2.8 | 0 | 800 | 800 | 0 | 305 | 8731 | 371 | 0.1 |
| 12 | 3.8 | 136 | 800 | 936 | 0 | 189 | 8681 | 351 | 0.1 |
| 13 | 4.7 | 472 | 800 | 1272 | 0 | 323 | 8737 | 250 | 0.1 |
| 14 | 5.7 | 839 | 800 | 1639 | 0 | 239 | 8614 | 366 | 0.1 |
| 15 | 6.7 | 1213 | 800 | 2013 | 0 | 553 | 8604 | 230 | 0.1 |
| 16 | 7.6 | 1571 | 800 | 2371 | 0 | 192 | 8679 | 369 | 0.1 |
| 17 | 8.6 | 1889 | 800 | 2689 | 0 | 441 | 8838 | 230 | 0.1 |
| 18 | 9.6 | 2147 | 800 | 2947 | 0 | 424 | 8948 | 379 | 0.1 |
| 19 | 10.6 | 2327 | 800 | 3127 | 0 | 269 | 9163 | 234 | 0.1 |
| 20 | 11.5 | 2420 | 800 | 3220 | 0 | 505 | 9365 | 367 | 0.1 |
| 21 | 12.5 | 2417 | 800 | 3217 | 0 | 270 | 9594 | 248 | 0.1 |
| 22 | 13.5 | 2321 | 800 | 3121 | 0 | 415 | 9828 | 359 | 0.1 |
| 23 | 14.5 | 2136 | 800 | 2936 | 0 | 510 | 9795 | 233 | 0.1 |
| 24 | 15.4 | 1876 | 800 | 2676 | 0 | 164 | 9806 | 296 | 0.1 |

Soil, m3.

| cut from the ground | placed on the ground | in hoppers | in feed bins | used by the plants | slab settlement | unaccounted |
|---|---|---|---|---|---|---|
| 2186.92 | 2125.47 | 36.10 | 16.55 | 8.09 | 0.71 | -0.0000 |

What each machine did (share of the sol), its longest stretch without driving or working, its longest single engine wait, its longest wait for power, and how it ended.

| machine | activity | longest idle | longest wait | longest wait for power | at the end |
|---|---|---|---|---|---|
| cable-layer-1 | no orders |  |  |  | stands |
| cable-layer-2 | no orders |  |  |  | stands |
| carrier-1 | drive 83%, wait 16%, charge 1% | 5 min | 0 min | 0 min | running, 78% battery |
| carrier-2 | drive 83%, wait 16%, charge 1% | 15 min | 0 min | 0 min | running, 93% battery |
| carrier-3 | wait 57%, drive 43% | 25 min | 0 min | 0 min | running, 56% battery |
| carrier-4 | drive 82%, wait 18% | 35 min | 0 min | 0 min | running, 53% battery |
| excavator-1 | drive 56%, waiting:receiver 31%, dig 9%, transfer 3%, charge 1% | 26 min | 30 min | 0 min | running, 53% battery |
| excavator-2 | drive 58%, waiting:receiver 29%, dig 9%, transfer 3%, charge 1% | 26 min | 30 min | 0 min | running, 82% battery |
| excavator-3 | wait 76%, drive 17%, grade 7% | 1117 min | 0 min | 0 min | running, 59% battery |
| excavator-4 | wait 81%, drive 9%, stopped:done 6%, grade 4% | 1200 min | 0 min | 0 min | stopped: done |
| excavator-5 | no orders |  |  |  | stands |
| excavator-6 | waiting:receiver 95%, drive 2%, dig 2%, transfer 1%, wait 0% | 60 min | 30 min | 0 min | waiting, 52% battery |
| grader-1 | stopped:no_charge 54%, drive 32%, grade 14% | 0 min | 0 min | 0 min | stopped: no_charge |
| grader-2 | wait 81%, drive 15%, grade 4%, stopped:done 0% | 1198 min | 0 min | 0 min | stopped: done |
| grader-3 | stopped:at_grade 76%, drive 19%, grade 5% | 0 min | 0 min | 0 min | stopped: at_grade |
| grader-4 | no orders |  |  |  | stands |
| grader-5 | no orders |  |  |  | stands |
| handler-1 | no orders |  |  |  | stands |
| handler-2 | no orders |  |  |  | stands |
| handler-3 | no orders |  |  |  | stands |
| handler-4 | wait 95%, drive 5% | 4 min | 0 min | 0 min | running, 58% battery |
| hauler-1 | load 69%, drive 27%, dump 3%, charge 1%, waiting:receiver 0% | 37 min | 1 min | 0 min | running, 81% battery |
| hauler-2 | load 71%, drive 25%, dump 3%, charge 1%, waiting:receiver 0% | 43 min | 1 min | 0 min | running, 60% battery |
| hauler-3 | no orders |  |  |  | stands |
| hauler-4 | no orders |  |  |  | stands |
| hauler-5 | drive 54%, load 44%, charge 1%, dump 1% | 60 min | 0 min | 0 min | running, 88% battery |
| hauler-6 | drive 53%, load 45%, charge 2%, dump 1% | 60 min | 0 min | 0 min | running, 67% battery |
| pathfinder-rover-1 | no orders |  |  |  | stands |
| pathfinder-rover-2 | no orders |  |  |  | stands |
| paver-1 | drive 90%, waiting:charger_queue 8%, charge 2%, wait 0% | 0 min | 0 min | 4 min | running, 100% battery |
| paver-2 | drive 98%, charge 2% | 0 min | 0 min | 0 min | running, 100% battery |
| paver-3 | drive 96%, charge 3%, waiting:charger_queue 0% | 0 min | 0 min | 3 min | running, 100% battery |
| paver-4 | charge 39%, sinter 35%, drive 26% | 0 min | 0 min | 0 min | running, 22% battery |
| paver-5 | no orders |  |  |  | stands |
| paver-6 | no orders |  |  |  | stands |
| paver-7 | no orders |  |  |  | stands |
| paver-8 | no orders |  |  |  | stands |
| scout-1 | drive 72%, wait 28% | 1 min | 0 min | 0 min | running, 43% battery |
| scout-2 | wait 77%, drive 23% | 1 min | 0 min | 0 min | running, 54% battery |

## Limits checked

The ground under an axle steeper than the design climbs empty on graded ground, over two metres along a drive; 61.666666666666664 min without driving or working; a single engine wait of 30.166666666666668 min; 15 h waiting for power.

## The engine's own cost for this sol

| scheduler CPU | share of a core | turns | longest turn | longest step | events | event bytes | database growth | stored tiles |
|---|---|---|---|---|---|---|---|---|
| 173.7 s | 0.196% | 228136 | 459.7 ms | 12.9 ms | 50614 | 56.7 MB | 16.6 MB | jezero 372, korolev 250 |

## FAILED: 4

- wait: korolev excavator-3: 1117 min without driving or working
- wait: korolev excavator-4: 1200 min without driving or working
- stop: korolev grader-1: stopped, no_charge at hour 11.32
- wait: korolev grader-2: 1198 min without driving or working
