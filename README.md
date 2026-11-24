# Squawk

Mobile remote control for cmux sessions. See `DESIGN.md` for the design
rationale and `PLAN.md` for how it was built.

## Running

Auto-starts at login via launchd (`~/Library/LaunchAgents/com.utkarshsi.cmux-remote.plist`).

- Check it's running: `launchctl list | grep cmux-remote`
- Restart it: `launchctl kickstart -k gui/$(id -u)/com.utkarshsi.cmux-remote`
- Stop it permanently: `launchctl bootout gui/$(id -u)/com.utkarshsi.cmux-remote`
- Logs: `cmux-remote/logs/out.log` and `cmux-remote/logs/err.log`
- Manual run (e.g. while iterating on code): `node server.js` from this folder.

## Using it from your phone

1. Connect your phone to the same wifi/hotspot as this laptop.
2. On the phone, open `http://Utkarshs-MacBook-Pro.local:4287/` and enter
   the passcode (set in `config.json`, see below). It's remembered on that
   device for 90 days via a cookie.

That `.local` address is this Mac's Bonjour/mDNS hostname — it resolves to
whatever IP the Mac currently has on the network you're both on, so you
don't need to look up a fresh IP every time it changes (which it will, on
hotspots and most wifi). It only works when both devices are actually on
the *same* network; switching networks (e.g. office wifi to a phone
hotspot) still requires both devices to freshly join that same network —
this doesn't make the app reachable across different networks at once.
If `.local` resolution ever fails on the phone (some Android browsers are
inconsistent with mDNS), fall back to `ipconfig getifaddr en0` for the
raw IP.

The connection is still plain HTTP, not HTTPS — the passcode stops a casual
onlooker on the same network from opening the page, but it isn't encryption.
Only use this on a personal hotspot you trust, not shared/public wifi.

## Changing the passcode

Edit `config.json` (`{"passcode": "..."}`), then restart the server:
`launchctl kickstart -k gui/$(id -u)/com.utkarshsi.cmux-remote`. Changing it
invalidates every device's existing session — they'll need to re-enter it.

## Keeping it working while traveling

macOS sleeps on lid-close unless in clamshell mode with an external display
connected. Keep the lid cracked open (or on a stand) instead of fully closing
it, or both the server and cmux itself will go to sleep with it.

## Why there's a socket password (`automation.socketControlMode`)

cmux's CLI defaults to `socketControlMode: "cmuxOnly"` — it only accepts
control-socket connections from processes it recognizes as its own
(terminals it spawned). A launchd-managed background process doesn't
qualify, so `cmux` calls from it failed with
`Failed to write to socket (Broken pipe)` until this was changed.

Fix applied: `~/.config/cmux/cmux.json` now has

```json
"automation": {
  "socketControlMode": "password",
  "socketPassword": "<a generated secret>"
}
```

(a timestamped backup of the previous file was made alongside it), and the
launchd plist passes that same value via the `CMUX_SOCKET_PASSWORD`
environment variable — never as a `--password` CLI argument, so it never
appears in `ps` output or shell history. If you ever rotate that password in
cmux's own Settings UI, update both places (`cmux.json` and the plist's
`EnvironmentVariables`) and run `cmux reload-config`, then
`launchctl kickstart -k gui/$(id -u)/com.utkarshsi.cmux-remote`.

## Troubleshooting

"Lost signal to cmux — retrying…" banner means the server can't reach the
`cmux` CLI — either cmux quit, the Mac went to sleep, or the socket password
above got out of sync. Check `cmux-remote/logs/err.log` for the underlying
error. The phone page recovers on its own once the server can reach cmux
again.
