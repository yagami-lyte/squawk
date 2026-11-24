# Squawk — remote mobile control for cmux sessions

Personal tool. Not part of the Plato product; lives in this repo only because
that's where it was asked to go. Excluded from git via `.gitignore`.

## Problem

cmux (the desktop terminal app running Claude Code sessions) has no mobile or
remote view. The goal: check session status and send follow-up prompts from a
phone, over the same wifi/hotspot as the laptop, without the laptop's screen
open.

## How it talks to cmux

cmux ships a CLI (`cmux`) that controls the running app over a local Unix
socket. No new integration surface needed — the Node server only shells out to
this CLI (via `execFile`, argument arrays, never a shell string) and reshapes
the output for a phone.

Commands used:
- `cmux workspace list --json` — session list: title, last message, timestamp.
- `cmux list-status --workspace <ref>` — status pill text (`Needs input` /
  `Running` / no entries → idle).
- `cmux tree --all --json` — resolves each workspace's focused terminal
  surface (for read/send targeting) and the titles of sibling tabs
  (markdown/diff/browser panes) open alongside it, for display only.
- `cmux read-screen --workspace <ref> --surface <ref> --scrollback --lines N`
  — recent terminal output as plain text.
- `cmux send --workspace <ref> --surface <ref> "<text>\n"` — types text into
  that session's terminal and submits it, identical to typing it locally.

## Constraints (explicit tradeoffs, decided with the user)

- **No auth.** Anyone on the same hotspot/wifi as the laptop can view and send
  to every session. Acceptable because the network itself (a personal
  hotspot) is the trust boundary. Revisit if this is ever used on shared/public
  wifi instead of a personal hotspot.
- **Laptop must not sleep.** macOS sleeps on lid-close unless in clamshell
  mode with an external display. User will keep the lid cracked open / on a
  stand rather than fully closing it. This is an operating constraint on the
  user, not something the app can work around.
- **Tabs are name-only.** Non-terminal tabs (markdown, diff, browser) open
  alongside a session are listed by title for context. Their content is not
  fetched or rendered — only the focused terminal surface's content is.
- **Auto-start.** A per-user `launchd` agent starts the server at login and
  restarts it if it crashes.

## Architecture

```
public/            static mobile frontend (no build step)
  index.html
  app.js
  style.css
server.js           Express app: routes + static file serving
cmuxClient.js        exec wrappers around the cmux CLI
```

### API

- `GET /api/sessions` → `[{ ref, title, status, preview, updatedAt }]`
- `GET /api/sessions/:ref/screen?lines=200` → `{ text, tabs: [string] }`
- `POST /api/sessions/:ref/send` `{ text }` → `{ ok: true }`

`:ref` is the workspace ref (e.g. `workspace:4`). Every route resolves the
workspace's focused terminal surface via `tree --all --json` before reading or
sending, so it always targets the same terminal the user would see in cmux.

`status` is one of `needs-input` | `running` | `idle`, parsed from
`list-status`'s `claude_code=<value>` line (`No status entries` → `idle`).

Any cmux CLI failure (binary missing, socket unreachable — e.g. cmux quit or
the Mac actually slept) surfaces as HTTP 503 with a short message; the
frontend shows a "Lost signal to cmux — retrying…" banner and keeps polling.

### Frontend — "Squawk"

Visual direction: flight-strip board / glass-cockpit instrument colors, not a
generic dark-mode chat app — grounded in the brief (checking on a fleet of
agents working unattended while traveling).

- Palette: `#0B1220` bg, `#121B2E` panel, `#E8EEF5` text, `#7C8AA3` dim text,
  `#33D17A` running, `#FF9F1C` needs input, `#FF4757` lost connection,
  `#A78BFA` your own actions (send button, selection — kept distinct from
  status colors).
- Type: JetBrains Mono for callsigns/status/timestamps/tab names, Inter for
  message/scrollback body text.
- List view: one "flight strip" per session, colored left-edge bar = status,
  ordered needs-input-first, then running, then idle. Strips fade in
  top-to-bottom staggered ~40ms on load/manual refresh only (not on every
  background poll, to avoid flicker). List polls every 5s.
- Detail view ("tuned in" to one session): header = callsign + status pill,
  dim strip of sibling tab names underneath, monospace scrollback panel
  (auto-scrolls to bottom, new lines fade in), text box + circular **TX**
  button pinned at the bottom (press-down + brief accent glow on send).
  Polls every 3s while open.
- Motion: amber "needs input" status dot pulses gently (reduced-motion:
  static instead). No animation on routine polling beyond content fade.

## Out of scope (this pass)

- Auth / passcode.
- Rendering non-terminal tab content (markdown/diff/browser).
- Push notifications.
- Real-time push via `cmux events` (polling is enough for occasional
  check-ins; noted as a future upgrade if polling ever feels laggy).
