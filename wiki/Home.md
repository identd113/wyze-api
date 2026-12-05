# wyze-api Wiki

Full reference for [`wyze-api`](https://www.npmjs.com/package/wyze-api), an unofficial Node.js wrapper for the Wyze ecosystem. Method signatures and behaviors documented here track [src/index.js](https://github.com/wyze-smart-home/wyze-api/blob/2.0.0/src/index.js) — file an issue if you spot drift.

> **2.0 is in beta.** `npm install wyze-api@beta` installs `2.0.0-beta.4`; a plain `npm install wyze-api` still gives `1.1.15`. The 2.x line is meant to be a drop-in replacement for 1.x, but it is a beta: expect rough edges, and tell us what you find. We want testers. To report something, use the forms in the [homebridge-wyze-smart-home](https://github.com/wyze-smart-home/homebridge-wyze-smart-home/issues/new/choose) repository, where this library's issues are tracked.

## Using the Homebridge plugin?

Start here. Each page gives the short answer first and links to the detail.

- **[Report a new device](https://github.com/wyze-smart-home/homebridge-wyze-smart-home/wiki/Report-a-New-Device)** (plugin wiki): the step-by-step walkthrough of the camera test page
- **[My device is not showing up](Device-Not-Showing-Up)** — checks, then how to send us what we need to add it
- **[Report a problem](Report-a-Problem)** — the camera test page does most of the work
- **[Troubleshooting](Troubleshooting)** — common errors and fixes
- **[The plugin's wiki](https://github.com/wyze-smart-home/homebridge-wyze-smart-home/wiki)** — install, the 2.0 beta and how to help test

## Start here (developers)

- **[Getting Started](Getting-Started)** — install, the minimum viable example, constructor options
- **[Authentication](Authentication)** — `keyId` / `apiKey`, 2FA (`totpSecret` / `mfaCode`), token persistence, login debounce, refresh
- **[Device Lookup](Device-Lookup)** — `getDeviceList`, lookups by mac/name/type/model, generic state accessors

## Device families

- **[Cameras — Controls](Cameras)** — power, siren, flood/spotlight, motion, notifications, recording, garage door
- **[Cameras — Local Settings and Test Page](Camera-Local-and-Test-Page)** — night vision and alarm settings over your network, the camera test page, the device report
- **[Cameras — Streaming](Camera-Streaming)** — WebRTC stream credentials (signaling URL, ICE servers)
- **[Cameras — Snapshot Capture](Snapshot-Capture)** — cloud thumbnails + headless live-capture fallback
- **[Browser Viewer Example](Browser-Viewer-Example)** — runnable in-browser WebRTC demo
- **[Plugs](Plugs)** — on/off
- **[Lights & Bulbs](Lights-and-Bulbs)** — direct + mesh, brightness, color temperature, hue/saturation
- **[Wall Switches](Wall-Switches)** — `LD_SS1` switch, classic vs IoT, vacation mode, LED state
- **[Locks](Locks)** — V1 lock control, Bolt V2, Palm lock (IoT3 API)
- **[Thermostat](Thermostat)** — read/write IoT props (mode, setpoints, fan, schedule)
- **[Irrigation / Sprinkler](Irrigation)** — zones, quick-run, stop, schedule history
- **[HMS — Home Monitoring System](HMS)** — alarm modes (off/home/away)
- **[Robot Vacuum](Robot-Vacuum)** — `JA_RO2` clean/pause/dock/cancel/rooms, suction level, maps, sweep records
- **[Sensors](Sensors)** — Wyze Sense contact (`DWS3U`/`DWS2U`) and motion (`PIR3U`/`PIR2U`) lookups + state accessors

## Reference

- **[Helpers](Helpers)** — battery / range / kelvin-mired / sleep / lock-state utilities
- **[API Reference](API-Reference)** — module exports (`StreamStatus`, `Vacuum*`, `VenusDot*`, etc.)
- **[Local Protocol (Tutk + GUTES)](Local-Protocol)** — pure-JS port status, phases, install-time `.so` fetch
- **[Troubleshooting](Troubleshooting)** — common errors and fixes

## Out of scope

- **Persistent video relay** — this library hands you stream credentials and one-off frame captures. For continuous RTSP/HLS, pair with `go2rtc` or `docker-wyze-bridge`.
- **Wyze official cloud APIs** — there's no public Wyze API; everything here uses the same internal endpoints the mobile app uses.

> Local-LAN camera control via the Tutk and GUTES protocols is now
> partially in-tree (Tutk Phase 1 complete, GUTES Phase 0 complete) —
> see [Local Protocol](Local-Protocol) for the phase table.
