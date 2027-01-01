# A closed-off Linux for tests

`tooling/agents-linux/` makes one more Linux system under Windows (WSL 2), named
`agents`, and runs full tests in it. It takes ideas from T3OS and none of its code.

## Commands

```powershell
node tooling/agents-linux/agents-linux.js on
node tooling/agents-linux/agents-linux.js status
node tooling/agents-linux/agents-linux.js off
node tooling/agents-linux/agents-linux.js remove --yes
```

`create` makes it, or sets an existing one up again. `remove` lists work that exists only
inside and then also wants `--lose-work`. `test <repo> [ref]` runs `npm ci` and `npm run gate` at a
commit and ends with the commit, its tree, the seconds and the exit code. That code is 0 only
when the job itself ended with 0 on the commit that was asked for.
`run <test|thread|browser> <repo> <ref> -- <command>` runs anything else. A `thread` job
keeps its folder when it holds edits or new commits, and prints where. The folder of a `test` or
`browser` job is always deleted.

## Measured

LateMix, 1,446 files, 56,000 installed files, `[measured 2027-01-01]` on one loaded
PC. Linux and Windows were taken in turn. Two values are two rounds.

| Work | Windows | Linux |
|---|---|---|
| ten worktrees | 32.7 and 21.9 s | 3.4 and 3.9 s |
| `git status`, median | 0.17 and 0.11 s | 0.01 s |
| install, warm cache | 175 and 88 s | 47 and 39 s |
| install as hard links | 72 and 44 s | 3.0 and 1.7 s |
| delete one install | 45 and 39 s | 3.0 and 2.7 s |

The full test at one commit, one run each, not at the same time:

| Part | Windows | Linux |
|---|---|---|
| install | 562 s | 46 s |
| lint, types, tests, build | 552 s | about 290 s |
| together | 1,114 s | 341 s |
| result | 333 files, 4,255 passed, 1 skipped | the same |

Memory ran short on the PC during the Windows run, so its install time is high. The
fairer number for the test itself is the second row: about half the time.

## What it may do

| Limit | How |
|---|---|
| disk | one file, at most 24 GB. `on` refuses when C has under 36 GB free, a run when it has under 38 |
| memory | 14 GB for all jobs together, 10 GB for a test, 4 GB for a thread, 2 GB for a browser job |
| processor | 12 of 16 threads, and it gives way to the other Linux systems |
| Windows drives | not mounted |
| Windows programs | cannot be started |
| rights | jobs run as a plain user without a password or `sudo` |
| time | a test ends after 60 minutes of work, a browser job after 15 |
| leftovers | when a job's command ends, everything it started ends too |

Code goes in as a git bundle and text comes out. Only commits are sent, so
no loose file and no ignored `.env`. A secret that was ever committed goes along. The network is not closed: a job reaches the internet and, as all Linux
systems here share the PC's network, programs that listen on this PC.

It is a fence against accidents, not a wall against hostile code. All Linux systems here share one
kernel, and `root` inside could open more.

## When it pauses

A hidden watcher looks every five seconds. It freezes all jobs when `PC-QUIET.md`
exists, when a program runs from a game folder or a game named in
`pc-balance.json`, when it cannot see the running programs, and when it has
itself been silent for 30 seconds. They continue where they stood. Memory stays
taken during a pause. `off` gives it back.

A test that failed after a pause exits 75, "no result": its own time limits may
have run out while it stood still. A job stopped at its time limit exits 124.

## What went wrong while building it

- **The other Linux systems lost the use of Windows programs for some minutes.** All
  of them share one kernel and its list of program formats. systemd clears that
  list when a system stops, and a package install reloads it. `setup.sh` hides the
  list before it installs anything. A restart of `agents` then left the others alone.
- **The first full test paused eight times.** Asking Windows for each program's main
  module took over 30 seconds at full load. `look.ps1` uses a lighter call.
