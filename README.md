# png-squeeze — smallest lossless PNG for screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Bruskots/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Bruskots/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A from-scratch lossless PNG re-compressor for make.fun's "Squeeze screenshots into the smallest PNG" bounty. It reads each 1280×720 RGBA screenshot from `/input/<id>/image.png` and writes the smallest exact PNG it can find to `/output/<id>/image.png`.

How it squeezes: it decodes the PNG itself, then tries every colour representation that stays bit-exact (palette with `tRNS` when the image uses at most 256 colours — trying several palette orders — plus grey, grey+alpha, RGB and RGBA), and for each one searches several filter plans (adaptive per-row choice by residual magnitude or by bit cost, plus fixed Paeth / Sub / Up / None). Plans are ranked by a real level-6 deflate and the best are re-deflated at level 9 under two zlib strategies. Everything is deterministic — fixed candidate order, fixed tie-breaks, no clock, no environment, no randomness — so two runs produce byte-identical output. On the practice set it scores ~698,000 out of 1,000,000, well above the house fixed-Paeth baseline (~420,000), in about 24 seconds for all 8 instances.

## Run it

Requires Node 22 (TypeScript erasable syntax only, no dependencies):

```sh
node main.ts
```

It reads `/input/<id>/image.png` for every instance directory and writes `/output/<id>/image.png` (creating the output directories as needed). Each output is at most 4 MiB and the whole set finishes well inside the 60-second budget.

## License

MIT — see [LICENSE](LICENSE).
