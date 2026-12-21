# homebridge-pvpc-cost

Homebridge dynamic platform plugin that exposes Spain PVPC electricity pricing to Apple Home using HomeKit-compatible proxy accessories.

## Features

- Fetches official PVPC hourly prices from ESIOS/REE.
- Uses the Homebridge dynamic platform model.
- Caches the last valid price set locally and keeps running through API failures.
- Moves to each hour's price as soon as the hour starts.
- Refreshes at startup, every configured interval, and again after `20:30` in `Europe/Madrid` to capture tomorrow's prices.
- Computes:
  - `currentPrice`
  - `currentBand`
  - `isCheapNow`
  - `isExpensiveNow`
  - `nextCheapStart`
- Exposes automation-friendly HomeKit accessories.
- Supports deterministic offline testing through a mock-data file.

## Installation

In the Homebridge UI, open **Plugins**, search for `homebridge-pvpc-cost` and install it. This also works with the official `homebridge/homebridge` Docker image, where the plugin is kept in the `/homebridge` volume.

For a Homebridge installed globally with npm and run without the UI:

```bash
npm install -g homebridge-pvpc-cost
```

Then add the platform to Homebridge.

### Installing an unpublished build in a remote container

To try local changes in a remote Homebridge container before publishing them, build the package with Podman:

```bash
npm run pack:podman
```

This creates `artifacts/homebridge-pvpc-cost.tgz`. Then install it:

```bash
./scripts/install-remote-homebridge.sh <user@server> <homebridge-container-name> [docker|podman]
```

The script copies the package to the server and into the container's `/homebridge` volume, installs it there and restarts the container. The install survives recreating the container. To go back to the published version, install it from the Homebridge UI.

## Homebridge Config Example

```json
{
  "platforms": [
    {
      "platform": "PVPCCost",
      "name": "PVPC Cost",
      "zone": "PCB",
      "updateIntervalMinutes": 15,
      "cheapThresholdEurKwh": 0.10,
      "expensiveThresholdEurKwh": 0.15,
      "exposeMode": "both"
    }
  ]
}
```

## Price Bands

Every hour is classified as `cheap`, `normal` or `expensive`. Two modes are available through `bandMode`:

- `absolute` (default): compares each price with `cheapThresholdEurKwh` and `expensiveThresholdEurKwh`.
- `relative`: ranks every hour against the other hours of the same day (`Europe/Madrid`). The `cheapHoursPerDay` cheapest hours are `cheap` and the `expensiveHoursPerDay` most expensive hours are `expensive`, whatever the price level. Both default to `6` and accept `0`-`24`. Hours tied with the last price in a band share that band, and `cheap` wins if the two bands overlap. The EUR/kWh thresholds are ignored in this mode.

Fixed thresholds stop working when the whole market moves: in a winter week every hour can sit above `0.15 EUR/kWh`, so `Cheap Now` never closes and `Expensive Now` stays closed almost all day. Relative mode keeps a few cheap and expensive hours every day.

```json
{
  "platform": "PVPCCost",
  "name": "PVPC Cost",
  "bandMode": "relative",
  "cheapHoursPerDay": 6,
  "expensiveHoursPerDay": 6
}
```

Tomorrow's hours are only ranked once tomorrow's prices are published (after `20:30`), so `nextCheapStart` looks at today's ranking until then.

## Zone Options

- `PCB`: public Peninsula/Balearic/Canary tariff feed.
- `CYM`: public Ceuta/Melilla tariff feed.
- `PENINSULA`
- `CANARIAS`
- `BALEARES`
- `CEUTA`
- `MELILLA`

Exact geographic zones require an ESIOS token. Without a token, the plugin falls back to the nearest public tariff feed:

- `PENINSULA`, `CANARIAS`, `BALEARES` -> `PCB`
- `CEUTA`, `MELILLA` -> `CYM`

Hourly scheduling follows the official REE/PVPC publication clock in `Europe/Madrid`, which is how the public feed is published.

## ESIOS Token

Optional. You can provide it in config or via environment variable:

```bash
export ESIOS_API_TOKEN="your-token"
```

Config value wins if both are set.

## Mock Data Mode

For deterministic testing or offline development, set `PVPC_MOCK_DATA_FILE` to a JSON file containing UTC hourly keys and normalized `EUR/kWh` values.

Example:

```bash
export PVPC_MOCK_DATA_FILE="$(pwd)/test/fixtures/mock-pvpc-data.json"
```

Shape:

```json
{
  "source": "mock",
  "resolvedZoneLabel": "PCB",
  "fetchedAt": "2026-06-22T08:00:00.000Z",
  "hourlyPrices": {
    "2026-06-22T08:00:00.000Z": 0.18,
    "2026-06-22T09:00:00.000Z": 0.16
  }
}
```

This mode bypasses live ESIOS requests and is primarily intended for integration tests and local validation.

## HomeKit Mapping Limitations

Apple Home does not support a generic electricity price sensor. This plugin uses HomeKit-supported proxies instead:

- `PVPC Current Price`: `LightSensor`
  - value is mapped as `lux = c€/kWh`
  - example: `12.34 lux` means `12.34 c€/kWh`
- `PVPC Cheap Now`: `ContactSensor`
- `PVPC Expensive Now`: `ContactSensor`
- `PVPC Data Stale`: `ContactSensor`
- Optional band indicators:
  - `PVPC Cheap`
  - `PVPC Normal`
  - `PVPC Expensive`
  - exposed as status `Switch` accessories

The light sensor mapping is a workaround so the Home app can display a numeric value.

## Accessory Behavior

- `Cheap Now`: closed means the current hour is cheap.
- `Expensive Now`: closed means the current hour is expensive.
- `Data Stale`: closed means the cached data is stale or the current hour is missing.
- `Cheap`, `Normal`, `Expensive` switches mirror the active price band; manual changes are reverted right away.

The boolean accessories use a contact sensor because Apple Home exposes contact changes as automation triggers more reliably than arbitrary stateful metadata.

## Sample Apple Home Automations

### Run something when power is cheap

- Trigger: `PVPC Cheap Now` changes to closed.
- Action: turn on a smart plug.

### Stop something when power is expensive

- Trigger: `PVPC Expensive Now` changes to closed.
- Action: turn off a smart plug.

Avoid this pattern for appliances that run a fixed cycle, such as a dishwasher or washing machine: cutting the plug when the band changes stops the cycle halfway. Let the price decide when they start, not when they stop.

## Scripts

- `npm run build`
- `npm run lint`
- `npm run test`
- `npm run smoke`
- `npm run pack:podman`
- `npm run pack:dryrun`

## Publishing to npm

Requires Node.js 22+ on the host (`node -v`). On the Debian dev machine it comes from the NodeSource `node_22.x` apt repository, so `apt upgrade` keeps it current.

One-time login (stores a token in `~/.npmrc`, outside the repo):

```bash
npm login
npm whoami
```

Release:

```bash
git switch main && git pull
npm ci
npm version patch   # or minor / major: bumps package.json, commits and tags
npm publish         # prepublishOnly runs lint, build, test, smoke and a pack dry run first
git push --follow-tags
```

If the account has 2FA for writes, `npm publish` asks for a one-time code (or pass `--otp <code>`). To check everything without uploading, run `npm publish --dry-run`.

## Error Handling

- Retries failed requests up to 3 times with backoff.
- Keeps last valid data in local cache.
- Marks `PVPC Data Stale` closed when data ages out or the current hour is missing.
- Logs important failures and stale transitions without repeating the same warning every poll.

## Notes

- Internal price normalization is always `EUR/kWh`.
- Public ESIOS data works without a token for `PCB` and `CYM`.
- Tomorrow prices are fetched after `20:30` Madrid time when available from ESIOS.
- Internally, hourly prices are stored using UTC hour keys so DST transition days keep all official hours without collisions.
- The package includes `exports`, `types`, a `LICENSE`, dry-run pack validation, and a Homebridge startup smoke test for better publish readiness.
