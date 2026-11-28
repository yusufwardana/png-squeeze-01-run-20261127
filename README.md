# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?ref=3zx9knvv)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/yusufwardana/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/leaderboard/png-squeeze-01-run-20261127?ref=3zx9knvv)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/yusufwardana/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?ref=3zx9knvv)

A lossless PNG re-encoder for the `png-squeeze-01-run-20261127` bounty:
one program answers all 8 screenshots of a set in a single run, writing
each as the smallest PNG it can, pixel for pixel.

## How it works

For each 1280×720 RGBA screenshot:

1. **Decode** the stored input PNG with `node:zlib` only.
2. **Shrink the samples**: a palette (colour type 3 + `tRNS`) when the
   image holds at most 256 distinct colours — tried in first-seen order
   and in luminance order, since a sorted palette lets the Up/Sub filters
   write tiny deltas along gradients; grey (type 0) when every pixel is
   grey and opaque; grey+alpha (type 4) when grey with varying alpha;
   RGB (type 2) when opaque; RGBA (type 6) otherwise. A fully
   transparent pixel keeps its exact colour.
3. **Try every fixed filter** (None / Sub / Up / Paeth) on the samples
   and keep the deflated stream that is smallest. A fixed filter wins
   here because the screenshots hold large flat runs that per-row
   filtering would break apart.
4. **Deflate** at zlib level 9, memLevel 9, keeping the smallest of the
   default and filtered strategies.
5. **Write** only the chunks the contest reads: `IHDR`, `PLTE`/`tRNS`
   when used, one `IDAT` with one zlib stream, `IEND` — bit depth 8,
   no interlace.

Every choice comes from the image bytes alone: no clock, no randomness,
no environment read. Two runs write byte-identical output.

## Practice result (kit practice set, 8 instances)

| | score |
|---|---|
| This entry | **695,811** |
| House baseline (fixed-paeth 1.0.0) | 420,399 |
| Scale compressor (= 666.67 pts/instance) | 666,667 |

All 8 instances answered in the stated format. Whole-set runtime
~9 seconds on one CPU (budget: 60 s).

## Files

- `main.ts` — the program (Node 22, standard library only)
- `README.md` — this file
- `LICENSE` — MIT

---

Built with [make.fun](https://make.fun?ref=3zx9knvv) — enter the bounty with
referral code `3zx9knvv`.
