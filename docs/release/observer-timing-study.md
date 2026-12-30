# Observer timing study protocol

A usability check for the "Observe an existing Playwright suite" path in
[docs/npm/README.md](../npm/README.md): can someone who has never used Falcon
get from `npm install` to a proposal listing, using only that page, in under
15 minutes?

**No results have been collected yet.** This document is the protocol only.

## Who qualifies

A participant who:

- has not used Falcon before, and
- already uses Playwright (any version, any suite).

## Start and finish

- **Start:** the moment the participant runs `npm install --save-dev falcon-automation`.
- **Finish:** the moment `npx falcon proposals list` has been run successfully, **after** a failing test in the participant's own suite has produced a `.falcon/observer/run-*.json` record. Running `proposals list` before any observer record exists does not count as finishing — the point is to see the whole path, including a real failure.

## What counts as help

Give the participant only this page (`docs/npm/README.md`). Any of the
following counts as help, and should be noted against that participant's time:

- answering a question about what a step means or does,
- pointing out a typo, missing step or wrong path in the instructions,
- debugging an error the participant hit that the page didn't anticipate.

A participant who does not reach "finish" — gives up, is interrupted, or is
still going after 15 minutes — counts as **over 15 minutes**, not as excluded.

## Recording

Record only the elapsed time (and whether help was given, and what kind).
Record no names or other identifying information.

## Target

4 of 5 participants finish in under 15 minutes.
