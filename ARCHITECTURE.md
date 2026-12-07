# How Squawk works

This is the "how does it actually work" doc — the current, accurate
behavior of the running system, with diagrams. `DESIGN.md` is the original
design rationale (why it looks the way it looks); `PLAN.md` is build
history. This file wins if the two ever disagree on a technical detail.

---

## 1. The end-to-end path

Your phone never talks to cmux directly. It talks to a small Node server
on the laptop, which is the only thing that talks to cmux.

```
   PHONE                         TAILSCALE TUNNEL                     LAPTOP
┌───────────┐     WireGuard-encrypted, routed over            ┌─────────────────────┐
│  Browser  │     the internet — direct when possible,         │ Squawk server        │
│           │     relayed through a Tailscale DERP relay       │ (node server.js)     │
│ 100.106.x │     when a direct path can't be established      │ :4287                │
└─────┬─────┘ ◀──────────────────────────────────────────────▶ └──────────┬───────────┘
      │  HTTP requests over the tunnel                                     │
      │  (GET /api/sessions, POST /api/sessions/:ref/send, …)              │ execFile('cmux', [...])
      ▼                                                                     ▼
 (same phone,                                                     ┌──────────────────┐
  any network:                                                    │   cmux CLI        │
  wifi / hotspot /                                                └─────────┬─────────┘
  mobile data —                                                             │ Unix domain socket
  doesn't matter)                                                           │ (password-authenticated)
                                                                              ▼
                                                                   ┌──────────────────┐
                                                                   │   cmux app (GUI)  │
                                                                   │  workspaces/panes/│
                                                                   │  terminal surfaces│
                                                                   └─────────┬─────────┘
                                                                              │
                                                                              ▼
                                                                   AI coding agent
                                                                   sessions running
                                                                   inside terminals
```

Why Tailscale sits in the middle: the laptop blocks inbound connections on
its normal Wi-Fi/Ethernet interface (confirmed by a self-curl test — see
git history/commit messages around the Tailscale setup). Tailscale creates
a separate virtual network interface that isn't subject to that block, and
gives the phone a stable address to reach it at regardless of which network
either device is on.

---

## 2. Files and what each one owns

```
squawk/
├── server.js             HTTP server: routing, passcode auth, cookies,
│                         static file serving. No framework — just
│                         node:http.
├── cmuxClient.js          Everything that knows about cmux: runs the CLI,
│                         parses its output, classifies scrollback text
│                         into typed lines.
├── cmuxClient.test.js     17 unit tests for the parsing/classification
│                         logic above (node's built-in test runner).
├── public/
│   ├── index.html        Page skeleton: login view / session-list view /
│   │                     session-detail view (one is shown at a time).
│   ├── app.js             Polling loop, rendering, send/stop actions,
│   │                     login flow — all client-side, no build step.
│   └── style.css          Visual theme ("flight strip board").
├── config.json            { "passcode": "..." }  — gitignored, real secret
├── config.example.json    Safe placeholder checked into git instead
└── launchd/…plist         Auto-start definition — see §6, currently broken
```

---

## 3. What happens when you unlock the app

```
 Phone                                   Squawk server
   │                                           │
   │  POST /api/login  { passcode }            │
   │ ─────────────────────────────────────────▶│
   │                                           │  submitted === config.json's
   │                                           │  passcode ?
   │                                           │
   │        ┌───────────────── yes ──────────────────┐
   │        │ 200 { ok:true }                          │
   │        │ Set-Cookie: squawk_session=<random hex>  │
   │        │   HttpOnly, 90-day Max-Age               │
   │◀───────┘                                          │
   │                                                    │
   │        ┌───────────────── no ───────────────────┐ │
   │        │ 401 { error: "Wrong passcode" }          │ │
   │◀───────┘                                          │
```

Every `/api/*` route after this checks that cookie against an in-memory
`Set` of valid session tokens (`validSessions` in `server.js`) — there's no
database, so **restarting the server logs every device out**. Any request
without a valid cookie gets `401`, which the frontend turns into the login
screen reappearing.

---

## 4. The two polling loops

The frontend has no push/websocket mechanism — it just polls, at two
different rates depending on what's on screen:

```
 Session list screen open
   every 5s ──▶ GET /api/sessions
                   │
                   ├─▶ cmux workspace list --json --id-format uuids
                   └─▶ cmux list-status --workspace <ref>   (once per session)

 One session open (detail screen)
   every 3s ──▶ GET /api/sessions/:ref/screen?lines=200
                   │
                   ├─▶ cmux tree --all --json --id-format uuids
                   │      (finds which terminal tab is focused)
                   └─▶ cmux read-screen --workspace <ref> --surface <ref>
                          --scrollback --lines 200
```

The frontend diffs what it gets against what it last rendered
(`lastScrollbackLines` in `app.js`): if the new text is just the old text
plus more lines at the end, it appends only the new `<div>`s (cheap, no
flicker). Otherwise it does a full re-render (e.g. you switched tabs).

---

## 5. Sending a message (and why it now feels instant)

```
 You tap "TX"
   │
   │  ① append your message bubble to the screen   ◀── happens synchronously,
   │  ② clear the text box                             before any network call
   │
   ▼
   POST /api/sessions/:ref/send  { text, surfaceId }
   │
   │  (this hop crosses the Tailscale tunnel — typically 60-500ms
   │   right now, since it's relayed through a DERP server in London
   │   rather than a direct peer-to-peer link)
   ▼
 Squawk server:
   cmux tree --all --json              (resolve the target terminal surface)
   cmux send --workspace <ref> --surface <ref> -- "<text>\n"
   │
   ├── success ──▶ server replies 200 ──▶ phone re-polls the screen,
   │                                      confirming the message landed
   │
   └── failure ──▶ server replies 4xx/5xx ──▶ bubble turns red /
                                               "— not delivered"
```

Before this was optimistic, the bubble only appeared *after* step 3-4
completed — so every send visibly waited out the network round-trip. Now
step ① happens before the request is even sent, so perceived speed no
longer depends on tunnel latency.

---

## 6. How cmux's own data is shaped (and why "surface" matters)

Inside cmux, one thing you'd casually call a "session" is actually a tree:

```
 workspace                 (one cmux "session" — e.g. "Talos")
   └── pane (the active one)
         └── surfaces                (tabs inside that pane)
               ├── terminal   "Talos run PLATO-13121"   ◀ usually the
               │                                          focused one
               ├── terminal   "archon-cad-trial-setup"
               └── markdown   ".../atlas-direct-u..."   (shown as a tab
                                                           name only —
                                                           its content is
                                                           never fetched)
```

`listTerminalSurfaces()` in `cmuxClient.js` walks this tree for a given
workspace, filters down to just the `terminal`-type surfaces (ignoring
markdown/diff/browser tabs), and figures out which one is focused.
`resolveSurfaceId()` then decides *which* terminal a request should
actually target: the one the phone explicitly asked for (if it's still a
valid tab), otherwise whichever one cmux itself has focused. This is why
switching tabs on the phone (`detailTabs` row) reliably follows what you
tapped instead of snapping back to whatever's focused on the laptop.

---

## 7. Turning raw terminal text into something readable

`read-screen` returns one long blob of plain text — exactly what you'd see
if you looked at the laptop's screen. `cmuxClient.js` turns that into
structured, typed lines before it ever reaches the phone:

```
 raw text, split on "\n"
        │
        ▼  classifyLine() on every single line
 ┌──────────────┬─────────────────────────────────────────────┐
 │ type          │ what triggers it                             │
 ├──────────────┼─────────────────────────────────────────────┤
 │ blank         │ empty line                                    │
 │ rule          │ a line that's mostly "─"/"━" characters       │
 │ prompt        │ starts with "❯"                                │
 │ prompt-empty  │ just "❯" with nothing typed — hidden entirely  │
 │ action        │ starts with "⏺" or "●" (a tool call)           │
 │ status        │ starts with a spinner glyph (✀–➿ range)       │
 │ recap         │ starts with "※"                                │
 │ statusfooter  │ "ctx:42%", "auto mode on", or a "a | b | c" bar│
 │ text          │ everything else                                │
 └──────────────┴─────────────────────────────────────────────┘
        │
        ▼  formatScrollback()
   cuts everything from the second-to-last "rule" line onward — that's
   always [rule][live input box][rule][footer chrome], which is only
   meaningful on the laptop's own screen, not over the phone
        │
        ▼  app.js, on render
   inserts a visual gap (`.line-gap`, extra top margin) every time the
   type changes from the line before it
        ▼
   what you see: distinct blocks — a paragraph, then a status line, then
   a highlighted recap card — instead of one flat wall of monospace text
```

---

## 8. Process lifecycle — what's supposed to happen vs. what actually does

```
 INTENDED:
   you log in  ──▶  launchd starts `node server.js`  ──▶  auto-restarts
                                                           it if it crashes

 ACTUAL (as of this doc, unresolved):
   launchd job exits with code 78, zero log output, run count climbing
   fast  ──▶  macOS's own firewall is confirmed OFF, so something lower-
             level (suspected: JamfProtect / the macOS 27.2.1 upgrade)
             is interfering with launchd-spawned processes specifically

 WORKAROUND IN PLACE:
   the server is started by hand:  nohup node server.js &
   - survives the Mac sleeping/waking
   - does NOT survive a reboot or logout — must be restarted manually
     after either
```

---

## Known limitations, in one place

- **No real-time push.** Everything is polling (3s/5s). Fine for
  occasional check-ins, not instant.
- **Tailscale is usually relayed, not direct**, between this phone and
  this laptop (confirmed via `tailscale ping`) — expect ~60-500ms added
  latency per request, though the optimistic send masks most of it.
- **Session cookie lives in memory only** — restarting the server logs
  every device out.
- **Auto-start is broken** — see §8. The server must be restarted by hand
  after a reboot/logout.
- **Plain HTTP inside the tunnel** (Tailscale itself is encrypted, but the
  app doesn't add its own TLS on top) — acceptable because only devices on
  your own personal tailnet can reach it at all.
- **Non-terminal tabs (markdown/diff/browser) are name-only** — listed for
  context, never rendered.
