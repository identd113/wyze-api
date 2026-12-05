# Getting Started

## Install

```bash
npm install wyze-api
```

Node.js 22 or newer is required (`engines.node` is `>=22`; the WebRTC library `werift` needs it). All deps install via `npm` — no system packages required.

## Minimum viable example

```js
const Wyze = require("wyze-api");

const wyze = new Wyze({
  username: process.env.WYZE_USERNAME,
  password: process.env.WYZE_PASSWORD,
  keyId: process.env.WYZE_KEY_ID,
  apiKey: process.env.WYZE_API_KEY,
  // persistPath: "/path/for/saved-tokens", // optional; defaults to ~/.wyze-api
});

(async () => {
  const devices = await wyze.getDeviceList();
  console.log(`${devices.length} devices`);
})();
```

`username` / `password` are your Wyze account credentials. `keyId` / `apiKey` come from <https://developer-api-console.wyze.com/> — Wyze requires both for new logins. See [Authentication](Authentication) for the full picture.

## Constructor options

| Option | Default | Notes |
|---|---|---|
| `username` | — | Wyze email |
| `password` | — | Wyze password |
| `keyId` | — | Developer key id |
| `apiKey` | — | Developer api key |
| `totpSecret` | — | Base32 key from the authenticator-app QR setup (**recommended** for 2FA accounts): a fresh code is generated on every login. Wins over `mfaCode` if both are set. |
| `mfaCode` | — | The current 6-digit authenticator code, for 2FA accounts without `totpSecret`. Expires after 30 seconds, so it only works for a login that happens right away. |
| `persistPath` | `$WYZE_API_PERSIST_PATH`, else `~/.wyze-api` | Directory for cached auth tokens, so a restart reuses the login instead of making a new one. Keep it outside any project folder, and do not use the working directory. The folder and the token file are owner-only. |
| `logLevel` | `"info"` | Verbosity for the built-in `WyzeLogger`. One of `"error"` / `"warn"` / `"info"` / `"debug"`. Set to `"debug"` to log every request/response (replaces the legacy `apiLogEnabled` toggle). |
| `apiLogEnabled` | `false` | Legacy boolean — `true` is now mapped to `logLevel: "debug"` for back-compat. |
| `logPrefix` | `"Wyze"` | Bracket tag at the front of every log line so output blends in with the host application's logs. |
| `refreshTokenTimerEnabled` | `false` | When `true`, runs `refreshToken()` every 48h on a `setInterval`. |
| `lowBatteryPercentage` | `30` | Threshold used by the `checkLowBattery(value)` helper. |
| `authBaseUrl` | `https://auth-prod.api.wyze.com` | Override only for testing. |
| `apiBaseUrl` | `https://api.wyzecam.com` | Override only for testing. |
| `userAgent` | `unofficial-wyze-api/<pkg-version>` | Sent on every request. |
| `phoneId`, `appName`, `appVer`, `appVersion`, `sc`, `sv`, `authApiKey` | constants | App-emulation values. Defaults match a Wyze Android client; only override if you know exactly what you're doing. |
| `fordAppKey`, `fordAppSecret` | constants | Required for V1 lock control. |
| `oliveSigningSecret`, `oliveAppId`, `appInfo` | constants | Required for thermostat / irrigation / IoT3. |

## Running with environment variables

The convention used in [example/](https://github.com/wyze-smart-home/wyze-api/tree/2.0.0/example) is to keep credentials in a `.env` file at the repo root:

```env
WYZE_USERNAME=you@example.com
WYZE_PASSWORD=...
WYZE_KEY_ID=...
WYZE_API_KEY=...
TOTP_SECRET=...   # only if your account has 2FA
PERSIST_PATH=./
LOG_LEVEL=info
API_LOG_ENABLED=false
```

Run with [dotenv](https://www.npmjs.com/package/dotenv):

```js
require("dotenv").config();
const wyze = new Wyze({
  username: process.env.WYZE_USERNAME,
  password: process.env.WYZE_PASSWORD,
  keyId: process.env.WYZE_KEY_ID,
  apiKey: process.env.WYZE_API_KEY,
  persistPath: process.env.PERSIST_PATH,
});
```

## What's next

- **[Authentication](Authentication)** — token caching, MFA flow, debug a stuck login.
- **[Device Lookup](Device-Lookup)** — find devices, inspect state, branch by type.
- Pick a device family from the [Home](Home) page.
