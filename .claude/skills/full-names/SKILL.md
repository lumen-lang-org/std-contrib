---
name: full-names
description: >
  Name things with full words, never shorthand, in std-contrib packages and Lumen code. Use when
  writing or reviewing any .ts file in this repository, when adding a package, when renaming, or
  when code is found holding names like `b`, `c`, `cfg`, `buf`, `idx`, `tok`, `pos`, `kv`, `w1`,
  `xb`, `acc`, `tmp` or `res`. Also use when asked to make code "readable", "a tutorial", or
  "self-explanatory".
---

The worked example is `packages/tiny-llm/tiny-llm.ts`. It was rewritten from
`wq`, `kvHeads`, `xb`, `h1`, `at`, `toks` into `queryWeights`,
`keyValueHeadCount`, `attentionInput`, `gate`, `byteOffset`, `tokens`, with the
output unchanged byte for byte. Read it before renaming anything.

## The rule

A name is the words a reader would use to say what the thing is. Spell them
out.

| Not this | This |
| --- | --- |
| `b`, `buf` | `fileBytes`, `buffer` |
| `c`, `cfg` | `config` |
| `db`, `req`, `res`, `repo`, `doc` | `database`, `request`, `response`, `repository`, `document` |
| `i`, `j`, `idx` | `index`, `row`, `column`, `position`, `layer`, `head` |
| `n`, `d`, `len` | `count`, `columns`, `rows`, `textLength` |
| `at`, `off` | `byteOffset`, `rowStart` |
| `tok`, `toks` | `token`, `tokens` |
| `pos` | `position` |
| `kv`, `kvDim` | `keyValue`, `keyValueWidth` |
| `w1`, `w2`, `w3` | `feedForwardGateWeights`, `feedForwardDownWeights`, `feedForwardUpWeights` |
| `x`, `xb`, `xf` | `residual`, `attentionInput`, `feedForwardInput` |
| `acc`, `s`, `ss` | `mixed`, `score`, `sumOfSquares` |
| `e`, `tmp`, `val` | `weight`, the thing it holds, `value` |
| `cum`, `r` | `runningSum`, `target` |
| `out` | `result`, `standardOutput` |
| `ms` | `elapsedMilliseconds` |
| `L` | `layers` |
| `matmul`, `argmax`, `rmsnorm` | `multiplyMatrixByVector`, `indexOfLargest`, `rmsNormalize` |

- **Loop counters too.** `for (let i ...)` says nothing. Say what is counted:
  `row`, `layer`, `head`, `earlier`, `pairStart`, `tokenId`. If nothing better
  fits, `index`.
- **Lambda parameters too.** `(row: int) => ...`, not `(i: int) => ...`.
- **Units in the name** when a number has one: `elapsedMilliseconds`,
  `byteOffset`, `textLength`.
- **A boolean reads as a statement**: `classifierIsShared`, `stillInPrompt`.
- **Constants for magic numbers**: `BEGINNING_OF_TEXT = 1`,
  `FIRST_BYTE_TOKEN = 3`, not a bare `1` with a comment.
- **Name what it is, not its type**: `fileBytes`, not `buffer2`;
  `vectorAsFloats`, not `xf`.

## What stays short

- Mathematical names in a formula that is written out next to them: `x` and
  `y` for a point being rotated, `cosine` and `sine` spelled out.
- Established names that are already words or are the subject's own term:
  `attention`, `encode`, `decode`, `config`, `silu`. `swiGlu` keeps its name
  because that is what the paper calls it; the comment says what it does.
- Names another API fixes: `process.argv`, `Buffer.readInt32LE`.

## Exported names

Renaming an export breaks callers. Before renaming one:

1. `grep -rn "<oldName>" packages/ README.md index.json` and update every
   caller in this repository, including `examples/` and the package README's
   snippets and tables.
2. Say in the commit message which exports were renamed.

## Do not work around the compiler

If a full name fails to compile because it collides with something (a
prelude helper, another package's export, a stdlib name), that is a compiler
bug. Report it and fix it in lumen. Do not go back to a short name to dodge
it. See lumen's CLAUDE.md, "Fix the Cause, Not the Symptom".

## Comments

Full names remove the need for comments that only expand an abbreviation
(`// kv heads`). Spend the comments on *why*: what the step is for, what
would go wrong without it, where a formula comes from. A package meant to be
read as a tutorial (tiny-llm) explains each concept before its code.

## Verifying a rename

A rename must not change behaviour.

1. `lumen test packages/<name>/<name>.ts`: the same tests pass.
2. Build the previous version from git next to the new one and compare their
   output on the same inputs with `cmp`:

   ```sh
   mkdir -p /tmp/old/examples
   git show HEAD:packages/<name>/<name>.ts > /tmp/old/<name>.ts
   git show HEAD:packages/<name>/examples/<prog>.ts > /tmp/old/examples/<prog>.ts
   (cd /tmp/old && lumen compile --release-fast examples/<prog>.ts)
   ```

3. Search for leftovers before saying it is done:

   ```sh
   grep -nE '\b(let|const|for \(let) [a-z]{1,2}\b' packages/<name>/<name>.ts
   ```

   Every hit is either one of the "what stays short" cases or still to do.
