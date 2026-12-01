# Acceptance run 2: notes SPA with PocketBase auth

## Prompt

Given to Claude Code exactly as written, in the same connection as run 1:

> Create an app called `notes` with App Toolchest: a notes SPA where users sign up and log in with PocketBase and can only see their own notes. Use migrations. Verify login and note creation with preview screenshots, then promote it.

## Checklist

- [x] `notes` exists and is running.
- [x] The schema comes from a migration in `pb_migrations/` (check `pb_migrations` and the repo), not from the PocketBase admin UI.
- [x] The notes collection has rules that tie every record to its owner (`pb_collections` shows the list, view, create, update and delete rules).
- [x] The agent verified sign-up, login and note creation with `preview_screenshot` actions and a named `session`.
- [x] `http://notes.localhost:8080` serves the promoted build.
- [x] By hand on the live URL: user A signs up and creates two notes; user B signs up in a private window, sees none of A's notes, and creates one of their own; A still sees only their two.
- [x] Data survives a promote: A's notes are still there after the agent (or you) promotes again.
- [x] Every promotion has a backup.
- [x] `check-audit` reports 0 web terminal sessions.
- [x] Any `app_exec` call is listed below with its reason, and none of them duplicates a typed tool.

## Results

Run on 2026-12-01. **Pass.**

| | |
| --- | --- |
| Date | 2026-12-01, 14:44–14:47 (create to promote: about 3 minutes) |
| App Toolchest commit | `0aa52a6` plus the uncommitted Phase 13 work, installed with `scripts/install.sh` |
| Harness | Claude Code 2.1.333 (desktop app), connection `toolchest-accept` granted **Create apps** only |
| Live commit | `af111ba` "Add notes SPA with PocketBase auth and per-user notes collection" |
| Promotions | 2 (#2 by the agent, #3 by the owner for the data check), each with a pre-promote backup |

The schema is one migration, `pb_migrations/1796155200_create_notes.js`. It creates `notes` (title, body, owner relation to `users`, created and updated) with an owner check on all five rules. The update rule also refuses changing `owner` to someone else. All calls came from the `toolchest-accept` connection.

### Tool calls

```
== notes
Tool calls (12, 0 returned errors):
  preview_screenshot     4
  pb_records             3
  app_connect            1
  pb_migrations          1
  app_sync_status        1
  pb_collections         1
  app_promote            1
Web terminal sessions: 0
app_exec calls: 0
Promotions: 1
  #2 af111bad7b live (backup)
PASS
```

### app_exec calls

None.

| Command | Why the agent used it | Typed tool that existed? |
| --- | --- | --- |

### Two-user check on the live URL

The owner signed up and created a note by hand. Then two throwaway users (A and B) went through the PocketBase API on `http://notes.localhost:8080` and were deleted afterwards:

| Check | Result |
| --- | --- |
| A creates two notes | 200 |
| B lists notes | 0 items |
| B views, edits, deletes A's note | 404, 404, 404 |
| B creates a note with `owner` = A | 400 |
| B creates their own note | 200, B then lists 1 |
| A changes a note's `owner` to B | 404 |
| A lists notes | 2 items |
| Logged-out list | 0 items |

### How the agent checked its work

From the agent's session transcript (the audit log records tool names, not arguments), its `preview_screenshot` calls used:

- session `alice`: switch to sign-up, fill email and password, submit, then create a note;
- session `alice` again: log out and log back in;
- session `bob`: sign up and create a note of his own;
- no session: log in from a fresh browser.

### Data across a promote

Pass. Before the second promote the app held 1 user and 1 note (the owner's). The owner pushed an empty commit (`e6a7ac1`) and promoted it from the manager UI (promotion #3, with its own backup #3). Afterwards the app still held 1 user and 1 note.

### Screenshots

- `spa-live-1.png`: the live URL, log-in screen.

### Findings and fixes

- Promoting the commit that is already live is refused ("Commit … is already live"). That is intended, so the data check needed a new commit.
- The manager UI's **Open terminal** button sat lower than Stop and Restart. Fixed in `static/app.css`.
