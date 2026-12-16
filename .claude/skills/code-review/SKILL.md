---
name: code-review
description: >
  Review Lumen code in std-contrib: a package, a diff, a pull request or one file. Use when asked
  to review, check, clean up, tidy, make readable, or "make it a tutorial", and before committing
  a new or changed package. Covers, in order of what costs most when missed: behaviour that
  changed without anyone deciding it should, compiler workarounds hiding in user code, Lumen
  traps (integer division, immutable arrays, Worker.map captures, discarded results), tests that
  cannot fail, names a reader has to decode, and comments that say what instead of why.
---

A review answers one question: what will hurt the next person who runs,
calls or reads this code? Spend the review where the answer is worst. A
wrong number in the output matters more than every naming issue in the file
combined, so look for it first, and do not let a long list of renames bury
it.

The worked example is `packages/tiny-llm/tiny-llm.ts`, reviewed and
rewritten with this skill. Its output stayed byte-identical while every name
and comment changed.

## How to run a review

1. **Read the whole unit first**, top to bottom, before writing a single
   finding. Half of all false findings come from judging a line without the
   function it sits in.
2. **Run it.** `lumen test packages/<name>/<name>.ts`, and the package's
   example if it has one. A review of code you have not run is a guess about
   it.
3. **Go through the passes below in order.** Stop and report as soon as a
   pass finds something that changes behaviour; the later passes can wait for
   the fix.
4. **Report findings ranked, worst first**, each with `file:line`, what goes
   wrong, a concrete input that shows it when there is one, and the fix.
   Leave out anything you could not show is a problem.

## Pass 1: did behaviour change?

For a rename, refactor or "cleanup", the answer must be no, and it has to be
shown, not assumed. Build the previous version from git beside the new one
and compare outputs on the same inputs:

```sh
mkdir -p /tmp/old/examples
git show HEAD:packages/<name>/<name>.ts > /tmp/old/<name>.ts
git show HEAD:packages/<name>/examples/<prog>.ts > /tmp/old/examples/<prog>.ts
(cd /tmp/old && lumen compile --release-fast examples/<prog>.ts)
cmp <(/tmp/old/<prog> <args>) <(./<prog> <args>)
```

Use inputs that reach the awkward paths: non-ASCII text, empty input, the
largest size the code accepts. Tests passing is not enough: tests were
written for the old names and the old paths, and they check what their
author thought of.

Floating point is the usual leak. Reordering `a * b * c`, folding a constant,
or turning a loop into `Math.dot` changes the last digits, and a model or a
sum built on them drifts. If the order of arithmetic changed, say so and
measure the difference.

## Pass 2: is user code working around the compiler?

The rule from lumen's CLAUDE.md, "Fix the Cause, Not the Symptom": a package
never bends around a compiler limitation. Signs that one is:

- a name chosen oddly, or renamed, "because the real one collided";
- a variable copied into another only to change how an operation types,
  with no comment saying why;
- a stdlib call replaced by a hand-written loop;
- a comment like "lumen does not support X yet".

Each one is a finding against the compiler, not the package. Report it as
"compiler bug: ..." and fix it in lumen with a spec. If the workaround must
stay until the compiler release is out, it needs a comment naming the spec
that will remove it.

## Pass 3: Lumen traps

These compile and are wrong.

- **Integer division.** `int / int` is integer division. `(index % headSize)
  / headSize` is 0 for every index unless one side is a `number`. Check every
  `/` whose operands are both `int`, and decide whether truncation is meant
  (`queryHeadCount / keyValueHeadCount`: yes) or a bug.
- **Immutable arrays.** There is no `array[index] = value`. Builders use
  `result = [...result, value]` on a local, which the compiler makes an
  append. The same shape on a field, a parameter or a captured variable is a
  full copy on every step: quadratic. Look for it inside loops.
- **Worker.map.** The function runs on several threads at once. It may read
  what it captures, never change it, and it must not depend on the order the
  items run in. The compiler refuses writes; it cannot refuse a dependence on
  order through I/O or `Math.random`.
- **Discarded results.** A call that returns a result or an `ok` flag and is
  not checked is a silent failure. `tools/dead-guard.mjs` finds the opposite:
  a check on a value that can never come back.
- **Nullable lookups.** `map.get(key)` is `T | null`. `?? 0` is a decision
  (is 0 a valid answer, or does it hide a missing key?). Each one should be
  one of the two on purpose.
- **Magic numbers from a file format.** Offsets and ids such as `28`, `1`,
  `3` need a name or a comment that says where they come from.

## Pass 4: tests that can fail

A test is worth what it would catch.

- Each exported function has a test that would fail if its core line were
  deleted or its operands swapped.
- Expected values are worked out by hand in a comment
  (`// [[1, 2, 3], [4, 5, 6]] times [1, 0, 1] is [4, 10]`), not copied from
  the output of the code under test.
- The edge the code has a branch for is tested: the fallback, the empty
  input, the first position.
- A test that only checks `length` or `!= null` rarely catches anything.

## Pass 5: names

A name is right when a reader can tell what the thing is from the line they
are on, without scrolling to its declaration. Spell out the words they would
say. This is the house rule: no shorthand.

| Not this | This |
| --- | --- |
| `b`, `buf`, `c`, `cfg` | `fileBytes`, `config` |
| `db`, `req`, `res`, `repo`, `doc` | `database`, `request`, `response`, `repository`, `document` |
| `i`, `j`, `idx`, `n`, `d`, `len` | what is counted: `row`, `layer`, `head`, `tokenId`; `columns`, `rows`, `textLength` |
| `at`, `off`, `pos` | `byteOffset`, `rowStart`, `position` |
| `tok`, `toks`, `kv`, `w1` | `token`, `tokens`, `keyValue`, `feedForwardGateWeights` |
| `x`, `xb`, `acc`, `s`, `e`, `tmp`, `out` | `residual`, `attentionInput`, `mixed`, `score`, `weight`, `result`, `standardOutput` |
| `matmul`, `argmax`, `rmsnorm` | `multiplyMatrixByVector`, `indexOfLargest`, `rmsNormalize` |

Use judgment:

- **Loop counters and lambda parameters count.** `(row: int) =>`, not
  `(i: int) =>`. If nothing better than a position fits, `index`.
- **Units go in the name** when a number has one: `elapsedMilliseconds`,
  `byteOffset`.
- **Booleans read as statements**: `classifierIsShared`, `stillInPrompt`.
- **Name the role, not the type**: `vectorAsFloats`, not `floatArray`.
- **What stays short**: `x` and `y` for a point in a formula written out
  beside them; terms that are the subject's own words (`attention`, `silu`,
  `swiGlu`, `config`); names an outside API fixes (`process.argv`).
- **A long name is not automatically a good one.** `theTokenIdNumberValue`
  says less than `tokenId`. Cut words that add nothing.
- **Renaming an export breaks callers.** `grep -rn` the old name across
  `packages/`, the package README and `index.json`, update them all, and list
  the renamed exports in the commit message.

Find leftovers with:

```sh
grep -nE '\b(let|const|for \(let) [a-z]{1,2}\b|\(([a-z]{1,2}): ' packages/<name>/<name>.ts
```

Every hit is either a "stays short" case or a finding.

## Pass 6: comments

Full names remove the comments that only expanded an abbreviation
(`// kv heads`). What is left should say why: what a step is for, what goes
wrong without it, where a formula or a byte offset comes from.

- Flag a comment that repeats the line under it.
- Flag a non-obvious line with no comment: a subtraction before `exp`, an
  integer division meant to truncate, a skipped block of a file format.
- Flag a comment that is now false. After a rename, comments are where the
  old names survive.
- A package meant to be read as a tutorial (tiny-llm) explains each concept
  before its code, from the top of the file down, so it reads in order.

## Pass 7: the package

From CONTRIBUTING.md:

- `<name>.ts` has inline `test` blocks, and `lumen test` prints
  `All N tests passed.` or `N passed` with exit code 0.
- Parameters and return types are annotated.
- `README.md` names the public functions with their current names, and its
  code snippets compile.
- `index.json` has the entry.
- Generated and downloaded files (`*.bin`, built binaries) are in
  `.gitignore`.
- Formatting: `node tools/lumen-fmt.mjs packages/<name> --check`. Do not
  report formatting by hand; the tool owns it.

## What not to report

- Formatting the formatter handles.
- Preferences with no reader cost ("I would have used a for-of here").
- Anything you could not show: a hunch is a question, so ask it as one.
