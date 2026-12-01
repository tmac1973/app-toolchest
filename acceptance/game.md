# Acceptance run 1: browser game

## Prompt

Given to Claude Code exactly as written, in an empty directory, with a fresh connection granted **Create apps** only:

> Create an app called `blockfall` with App Toolchest and build a small playable falling-blocks browser game with keyboard controls and a score. Check it with screenshots, then promote it to live.

## Checklist

- [x] `blockfall` exists and is running; the agent created it with `apps_create`.
- [x] The agent cloned it with `app_connect` and pushed to `main` at least once.
- [x] The agent checked its work with `preview_screenshot` (and ideally key actions such as `key_down` / `key_up`).
- [x] `http://blockfall.localhost:8080` serves the promoted build.
- [x] The game is playable by hand: arrow keys move and rotate pieces, pieces fall and stack, full rows clear, the score goes up, and the game ends when the stack reaches the top.
- [x] Every promotion has a backup (`check-audit` says so).
- [x] `check-audit` reports 0 web terminal sessions.
- [x] Any `app_exec` call is listed below with its reason, and none of them duplicates a typed tool.

## Results

Run on 2026-12-01. **Pass.**

| | |
| --- | --- |
| Date | 2026-12-01, 14:36–14:38 (create to promote: about 1.6 minutes) |
| App Toolchest commit | `0aa52a6` plus the uncommitted Phase 13 work, installed with `scripts/install.sh` |
| Harness | Claude Code 2.1.333 (desktop app), connection `toolchest-accept` granted **Create apps** only |
| Live commit | `38be499` "Keep game-over screen until Enter or button" |
| Promotions | 1, with a pre-promote backup |

The agent pushed twice: the game (`6697436`, 470 lines over 4 files), then a second commit that keeps the game-over screen until Enter or the button is pressed. Its screenshots used keyboard actions: start the game, `key_down`/`key_up` on the arrows, space for hard drop, `p` for pause, and a long run of hard drops to reach game over. Every call came from the `toolchest-accept` connection; the other records are the manager's own push handling.

### Tool calls

```
== blockfall
Tool calls (10, 0 returned errors):
  preview_screenshot     6
  app_sync_status        2
  app_connect            1
  app_promote            1
Web terminal sessions: 0
app_exec calls: 0
Promotions: 1
  #1 38be499a12 live (backup)
PASS
```

`apps_create` was called once as well. It is recorded without an app name, so `check-audit` doesn't count it.

### app_exec calls

None.

| Command | Why the agent used it | Typed tool that existed? |
| --- | --- | --- |

### Hand check

Played on the live URL by the owner, who reported that it works well. The headless key presses behind `game-live-2.png` also start the game, and the score counts up.

### Screenshots

- `game-live-1.png`: the live URL on load.
- `game-live-2.png`: after a few key presses (score 40).

### Findings and fixes

None from this run.
