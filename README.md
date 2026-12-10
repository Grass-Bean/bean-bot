# bean-bot

Successor of goon-bot

honestly only good for media playing

`/autoplay` continues playback from the most recently played YouTube track's mix when the queue is empty. It takes the first YouTube recommendation that is outside the last 50 plays. Both manually requested and autoplay tracks count toward that window; repeats count as separate plays. Other media leaves the YouTube seed in place. Without a YouTube seed or an eligible recommendation, the session plays silence until the inactivity timeout or another track is queued.

## Local setup

Use Node.js 22.12 or later in the 22.x line, or Node 24.x (used in CI and the container), and npm. Install a maintained `ffmpeg` and [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) on your PATH for media playback. The platform-independent yt-dlp executable also needs a compatible Python interpreter; standalone builds include their own. The bot explicitly enables its running Node executable for YouTube challenges; a third-party yt-dlp package must also provide the matching EJS solver scripts as described in [yt-dlp's EJS guide](https://github.com/yt-dlp/yt-dlp/wiki/EJS). Confirm `node --version`, `npm --version`, `ffmpeg -version`, and `yt-dlp --version` before running the bot.

From a clean checkout:

```sh
npm ci
npm run build
npm test
node scripts/release-smoke.mjs
```

These checks need no Discord credentials. The smoke test loads the compiled command list and encodes silent fallback audio; it does not contact a media provider. Create a local `.env` for actual startup, using your own Discord application values:

```dotenv
DISCORD_TOKEN=your_bot_token
CLIENT_ID=your_application_id
GUILD_ONLY=true
GUILD_ID=your_numeric_guild_id
FLARESOLVERR_URL=http://127.0.0.1:8191/v1
# Optional numeric Discord emoji IDs for /flip:
# GOON_COIN_HEADS=123456789012345678
# GOON_COIN_TAILS=987654321098765432
```

Set `GUILD_ONLY=false` for global commands; in that mode `GUILD_ID` is optional. `npm start` runs the compiled bot; `npm run dev` runs the TypeScript watcher and restarts on source changes. Both register slash commands with Discord and connect using the supplied token. For `/lewd` locally, start FlareSolverr with `docker compose up -d flaresolverr`; Compose exposes its port only on `127.0.0.1:8191`. The bot container overrides the local URL with its internal `http://flaresolverr:8191/v1` service address. Without FlareSolverr, other commands work but `/lewd` returns its fallback. `LEWD_COMMAND_PLACEHOLDER` optionally customizes that fallback.

The worker requests only the Guilds and GuildVoiceStates Gateway intents. It does not require the privileged Message Content intent. Before release, verify an authorized staging application without that entitlement reaches Ready and supports slash commands and voice playback.

## Updating slash commands

Rebuild and restart the bot to deploy an updated command list. For a local install, run `npm ci`, `npm run build`, then `npm start`. Set `GUILD_ONLY` to exactly `true` or `false`. When `true`, also set `GUILD_ID` to the intended numeric Discord guild ID; commands are registered there and interactions from all other guilds and DMs are rejected. When `false`, commands are registered globally and `GUILD_ID` is optional. Startup replaces commands in the selected scope only.

Each worker reconciles the selected scope with its own command definitions before logging in. If Discord rejects or cannot complete registration, startup fails and the supervisor retries; the worker does not become ready with an unconfirmed schema. Run one application version per scope during a rollout: concurrently starting different versions can overwrite each other's commands. To roll back, stop the newer workers and start the previous release with the same scope and credentials; its startup restores its command definitions before it accepts interactions. Global propagation can lag, so stale or removed command invocations receive an ephemeral refresh message. A failed rollback registration leaves the worker offline until Discord registration succeeds.

When migrating from global to guild mode, deploy guild mode first and verify it, then remove the old global registrations using Discord's bulk overwrite global application commands endpoint with an empty array. This removes **all** global commands for that application, so coordinate with any other application deployments first. The guild-mode dispatch guard rejects stale global interactions while Discord propagates the removal. Switching back to global mode does not remove old guild-specific registrations; remove those separately if they are no longer wanted.

The `/lewd` command is available only in guild text or announcement channels marked age-restricted, and in threads whose text, announcement, forum, or media parent is marked age-restricted. Direct messages, unresolved channels and other channel types are rejected.

For `/flip`, `GOON_COIN_HEADS` and `GOON_COIN_TAILS` are optional numeric Discord emoji IDs. If either ID is missing or invalid, that side still works without a thumbnail.

The scraper admits at most two concurrent requests, rejects additional requests as busy, limits decompressed responses to 2 MiB and aborts requests after 15 seconds. FlareSolverr receives a 13-second upstream timeout. The bot cannot guarantee cleanup inside a separate FlareSolverr process if that service ignores cancellation or its own timeout; monitor and supervise the service separately.

The lockfile overrides Cheerio's transitive `css-what` dependency to 8.1.0 to address selector parser advisories. This is outside its parent packages' declared major-version range; run the scraper tests and minimum-Node compatibility checks when updating Cheerio or removing the override.

## Media capacity

The container uses Debian's FFmpeg package pinned to `7:7.1.6-0+deb13u1`; its build checks which executable prism-media selects and decodes a local fixture. Review and update this pin when Debian publishes security fixes. Local installations must supply a maintained `ffmpeg` on PATH. Do not install `ffmpeg-static` alongside the bot: prism-media prefers it over the system executable.

The container pins the Node and FlareSolverr image digests and verifies the SHA-256 of the [yt-dlp 2026.12.06 release](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.06) against its published `SHA2-256SUMS` file. Update and verify these pins when releasing security updates. The bot runs as the non-root `node` user with Linux capabilities dropped under Compose. Extractor subprocesses receive only path, OS, temporary-directory, locale, home-directory and certificate-location settings; credentials and proxy settings are not inherited. Deployments needing a proxy must configure an explicit supported approach rather than relying on inherited proxy variables.

The image installs Python explicitly for the pinned yt-dlp zipapp, which includes matching EJS scripts. CI checks the executable checksum, interpreter, bundled scripts, and selected Node challenge provider in a network-disabled container. Before a release, also use an authorized staging Discord application and test video to check `/play` by URL and search, audio playback, and `/autoplay` recommendations; record the tested image, extractor version and results. Offline checks cannot prove live provider compatibility.

Media providers use changing CDN hosts, so Compose does not enforce an outbound allowlist. Apply deployment-specific egress controls outside Compose, limiting destinations and blocking access to local and private networks where possible; validate provider playback when updating those rules. The current image does not itself enforce this network boundary.

The bot runs at most 12 yt-dlp processes at once. Metadata lookups and speculative preloads may occupy at most eight of those slots, leaving four available for playback. Metadata requests beyond capacity receive a busy response rather than waiting in an unbounded queue; a preload is skipped when capacity is unavailable. A stopped process retains its slot until it closes; if it does not close after termination and forced termination, the bot exits so its supervisor can restart it. Docker Compose is configured to restart the bot.

The worker tracks readiness after Discord connects and clears it on shard disconnect or shutdown. On SIGTERM or SIGINT it closes audio sessions, disconnects Discord, and stops media children; cleanup has an eight-second deadline. An uncaught exception, unhandled rejection, startup failure, or shutdown timeout exits nonzero. A supervisor should restart failed workers; the supplied Compose configuration does this. Readiness is internal and is not exposed as a network health endpoint.

## Release checks

The quality workflow runs a clean install, build, coverage thresholds, an assembled startup and registration test with a mocked Discord boundary, and a release-image build. The image checks its FFmpeg decoder and, with networking disabled, loads the packaged commands, verifies queue exhaustion produces and releases fallback audio with a simulated voice transport, and verifies that missing credentials cause a nonzero startup exit. These checks do not prove live Discord or media-provider compatibility.

Voice recovery relies on networking behavior in `@discordjs/voice`. Keep its lockfile version under review and run the real-library adapter contract tests when upgrading it; the tests stub the voice transport and cover retries, stale networking instances, and external disconnects.

## Logging

Logs go to the existing console output and are available through `docker compose logs -f bean-bot`. No log files or external collector are required.

Logs can contain Discord user, guild, channel and interaction IDs, track IDs and titles, timestamps, and sanitized error details. Treat them as operational data: access should be limited to the host administrators and explicitly authorized bot operators who need it. Restrict Docker daemon/socket and host log-file access accordingly; anyone with Docker control can read container logs. Do not share logs publicly without removing identifiers and reviewing their contents.

The supplied Compose configuration uses Docker's `json-file` driver and rotates at 10 MB, retaining at most three files per container for both the bot and FlareSolverr. This is approximately 30 MB per container; individual records can exceed the rotation threshold. Older entries are discarded as files rotate; this is a size limit, not a time limit, so low-volume logs can remain indefinitely. Container recreation removes the old container's local logs. If a fixed maximum age is required, configure and verify it in the host's log collection and deletion policy. External collectors, backups, other deployment methods, and existing containers have their own retention and access controls; recreate containers to apply these settings and verify them with `docker inspect`.

Set these optional values in `.env`, then recreate the container to apply them:

```dotenv
LOG_LEVEL=info
LOG_FORMAT=pretty
```

`LOG_LEVEL` accepts `debug`, `info`, `warn`, or `error`; `LOG_FORMAT` accepts `pretty` or `json`. Defaults are `info` and `pretty`. Invalid values produce a warning and fall back to the default for that setting. Debug/info records go to stdout; warn/error records go to stderr. Every record occupies one physical line and uses a UTC timestamp. Stacks use escaped newlines, and `npm start` enables TypeScript source maps.

Readable output:

```text
2026-10-01T05:00:00.000Z INFO command.completed Command finished. {"component":"commands","interactionId":"123","command":"play","guildId":"456","userId":"789","outcome":"completed","elapsedMs":850}
```

JSON output has the same fields and can be filtered by `event`, `guildId`, `interactionId`, or `trackId`:

```json
{"component":"audio","guildId":"456","trackId":"track-a","title":"Example song","timestamp":"2026-10-01T05:00:01.000Z","level":"error","event":"audio.source_failed","message":"Audio resource failed.","error":{"name":"Error","message":"yt-dlp closed with code 1","cause":{"name":"YtDlpProcessError","code":"PROCESS_FAILURE","exitCode":1,"httpStatus":403,"diagnostic":"HTTP Error 403: Forbidden"}}}
```

Useful events:

| Event | Meaning |
| --- | --- |
| `bot.starting`, `commands.loaded`, `commands.deploy_completed`, `bot.ready` | Startup and Discord readiness |
| `command.completed` | One terminal command record with `completed`, `rejected`, `rate-limited`, or `failed` outcome and elapsed time |
| `audio.track_queued`, `audio.track_submitted` | Track accepted and handed to the player; audio may still be buffering |
| `audio.track_started`, `audio.track_ended` | Playback began, or the track ended with a reason and playback duration |
| `audio.source_failed`, `audio.player_failed` | Primary resource failure; a wrapped source failure is reported once per resource, including preloads |
| `audio.watchdog_stopped` | Startup timeout, stalled playback, or excessive playback duration |
| `voice.recovery_*`, `voice.websocket_closed`, `voice.cooldown_started` | Recovery progress/results, close codes, and temporary voice cooldowns |
| `audio.session_closed` | Session cleared, with the closure reason |
| `command.response_failed`, `command.error_response_failed`, `pagination.*`, `audio.notification_failed` | Failure delivering or cleaning up Discord messages; `committed` distinguishes an accepted playback operation from a rejected one |
| `process.unhandled_rejection`, `process.uncaught_exception` | Fatal global failure; the worker exits for supervisor restart |

Use `LOG_LEVEL=debug` for command starts, buffering/state changes, autoplay cache/selection details, preloads, and cooldown housekeeping. Info includes normal commands, queue/playback activity, and lifecycle. Warnings describe recoverable disruptions; errors describe failed operations. An accepted `/play` command can finish successfully before playback later fails; correlate those records using the queued track ID.

Errors include selected codes/status, bounded causes, and sanitized subprocess diagnostics, without dumping Discord audio resources or HTTP request/response objects. Credential environment values, URL credentials/query strings, and search queries are excluded or redacted. Track titles and IDs remain available for diagnosis. Playback, retry, and recovery policies are unchanged; this logging change does not resolve upstream HTTP 403 errors.
