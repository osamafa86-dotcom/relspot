# Phase 3: First Deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The bot runs on the owner's server as isolated containers, installed and updated by one script that the owner's run channel calls, and the owner tries a real picture request.

**Architecture:** One image runs two services: `bot` (the conversation, the only service with internet) and `renderer` (an HTTP service on an internal network with no route out). A third, optional service is Telegram's local Bot API server, built from its source. `deploy/relspot.sh` builds, checks, backs up, switches, verifies and rolls back; every private path and every secret reaches it from the environment at run time. A stack smoke runs the real images against stand-ins for Telegram and Claude, here and in CI.

**Tech Stack:** Docker Engine with Compose v2, Ubuntu 24.04 base image, Node 22 running the TypeScript sources directly, Playwright Chromium, ffmpeg, libheif, better-sqlite3 online backup, AWS SDK v3 for S3-compatible storage, bash, vitest.

**Spec:** `docs/superpowers/specs/2026-12-30-relspot-bot-design.md` (sections 3, 6, 10, 11, 12, 13, 16).

## Global Constraints

- **The repository is public.** No secret, no private path and no detail of the owner's infrastructure in any file or commit message. The kit takes paths and secrets from the environment at run time.
- **Nothing in this plan runs on a server.** Linking the machine, adding the secrets and the first install each need the owner's permission at that time (spec section 12).
- **`renderer` has no internet,** has CPU and memory limits that are settings, and sees only the data folder and its own image. It is given no secret.
- **An independent Docker stack with its own networks.** It publishes no port and touches no other stack and not the front server.
- **Secrets live in the server's settings file only,** and no command of the kit prints a value from it.
- **No ceilings in code:** every operational limit is a setting; a default that depends on the machine is derived from it, inside a container from the container's own limits.
- **Language:** identifiers, comments and commit messages in English. What an editor reads is Arabic and lives in `messages.ts`. The owner's runbook is Arabic.
- **External tools are invoked with argument arrays.**
- Every task ends with `npm run check && npm test` passing.

## Not in this plan

- Video (phase 4), the designer step and saved templates (phase 5). Saved templates join the daily backup when they exist.
- Any push to the owner's infrastructure repository. The text of the channel task is in the runbook; it is pushed only on the owner's request.
- The owner's open decisions (two albums together, an admin cancelling a colleague's job, wording, repository privacy).

## Review Focus

1. **The renderer goes away:** it is not up when the bot starts, or it restarts during a render. The start must fail with exit code 1 so that it is repeated; the job must end in a failure card with [إعادة المحاولة], never hang. (Tasks 1, 2)
2. **A deploy that fails half-way:** the previous version must be serving again, the exit code and the output must say which state the stack is in, and nothing printed may hold a value from the settings file. (Task 8)
3. **Container limits:** with a CPU or memory limit on the container, concurrency and picture limits must follow the limit and not the host. (Task 3)
4. **An iPhone picture sent as a file (tiled HEIC):** the whole picture must arrive, not one tile of it. (Task 4)
5. **Going back after a schema change:** older code must refuse a newer database by name, and the deploy must restore the backup it made before the switch. (Tasks 5, 8)

---

### Task 1: The renderer as a service

**Files:**
- Create: `packages/core/src/version.ts`, `packages/renderer/src/port.ts`, `packages/renderer/src/server.ts`, `packages/renderer/src/remote.ts`, `packages/renderer/src/serve.ts`
- Modify: `packages/core/src/index.ts`, `packages/renderer/src/index.ts`, `packages/bot/src/renderer-port.ts` (becomes a re-export of `@relspot/renderer`'s port)
- Test: `packages/renderer/tests/service.test.ts`, `packages/core/tests/version.test.ts`

**Interfaces:**
- Consumes: `createRenderDeps`, `renderJob`, `inspectImage`, `JobCancelledError`, `JobError` (existing).
- Produces:

```ts
// @relspot/core
/** "0.1.0", or "0.1.0+<RELSPOT_BUILD>" when the image was built from a commit. */
export function buildVersion(base: string, env: Record<string, string | undefined>): string;

// @relspot/renderer  (TemplateInfo, Inspection, RenderOptions, RendererPort move here unchanged)
export type RendererService = RendererPort & { problems: TemplateProblem[]; concurrency: number };
export function createLocalRenderer(config: RendererConfig, opts?: { snapshotEdge?: number }): Promise<RendererService>;

export interface RendererServer { url: string; close(): Promise<void> }
export function startRendererServer(opts: {
  service: RendererService; dataDir: string; version: string;
  host?: string; port?: number; keepAliveMs?: number;
}): Promise<RendererServer>;

export class RendererUnreachableError extends Error {}
export class RendererVersionError extends Error {}
export function connectRenderer(opts: {
  url: string; version: string; snapshotEdge?: number; fetch?: typeof fetch;
}): Promise<RendererService>;
```

Wire format (JSON over HTTP/1.1, no authentication: the network is the boundary):

| Route | Body | Answer |
|---|---|---|
| `GET /healthz` | | `{"ok":true}` |
| `GET /v1/info` | | `{version, concurrency, imageScale, brandDir, templates, problems}` |
| `POST /v1/inspect` | `{jobDir, media, snapshotEdge?}` | `{inspections}` |
| `POST /v1/render` | `{jobDir, quality}` | `application/x-ndjson`: `{"progress":{done,total}}` lines, an empty object every `keepAliveMs` (15 s), then one `{"result":JobResult}` or `{"error":{name,message}}` |

`jobDir` must resolve, after `realpath`, to a folder directly under `<dataDir>/jobs`; anything else is answered 400 and nothing is read. A client that closes the connection during a render aborts that render. `serve.ts` reads `RELSPOT_DATA_DIR`, `RELSPOT_RENDERER_HOST` (default `0.0.0.0`), `RELSPOT_RENDERER_PORT` (default `8080`), stops on SIGTERM after the renders in hand, and with `--check` asks its own `/healthz` and exits 0 or 1.

- [ ] **Step 1: Write the failing tests** in `service.test.ts`. A fake `RendererService` stands behind the server unless the test says "real".

```ts
it("lists the same templates as the service behind it");
it("real: renders a job folder over HTTP with the outputs the local renderer gives, and reports progress", async () => {
  // sample job copied under <dataDir>/jobs/1; expect(remote.outputs).toEqual(local.outputs); progress ends at done === total
});
it("stops the render on the server when the signal is aborted, and rejects with JobCancelledError");
it("refuses a job folder outside the data folder", async () => {
  await expect(remote.render(os.tmpdir(), "preview")).rejects.toThrow(/outside the data folder/);
  expect(fake.renders).toEqual([]);
});
it("refuses a job folder that is a link out of the data folder");
it("rejects with JobError when the folder holds no job");
it("returns facts and named failures from inspect, as the local renderer does");
it("rejects with RendererUnreachableError when nothing listens");
it("rejects with RendererVersionError when the service runs another version");
it("rejects with RendererUnreachableError when the service goes away during a render");
it("ignores the keep-alive lines of a long render");
```

`version.test.ts`: `buildVersion("0.1.0", {})` is `"0.1.0"`; with `RELSPOT_BUILD: "abc1234"` it is `"0.1.0+abc1234"`; a blank build is ignored.

- [ ] **Step 2: Run them and watch them fail.** `timeout 170 npx vitest run packages/renderer/tests/service.test.ts packages/core/tests/version.test.ts` — Expected: FAIL, the modules do not exist.
- [ ] **Step 3: Implement** the five files and the exports. The moved port keeps its behaviour: `packages/bot/tests/renderer-port.test.ts` must pass unchanged.
- [ ] **Step 4: Run** the two files, then `npm run check && timeout 550 npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `Run the renderer as a service of its own`.

### Task 2: The bot uses a renderer service when one is named

**Files:**
- Modify: `packages/bot/src/config.ts`, `packages/bot/src/main.ts`, `packages/bot/src/app.ts` (version from `buildVersion`)
- Test: `packages/bot/tests/config.test.ts`, `packages/bot/tests/main.test.ts`

**Interfaces:**
- Consumes: `connectRenderer`, `RendererService`, `buildVersion` (Task 1).
- Produces: `BotConfig.rendererUrl?: string` from `RELSPOT_RENDERER_URL` (an http or https address; unset means the renderer inside this process). `run()` order: settings are validated, then the renderer is connected or created, then the queue slots default to its `concurrency`. No browser is started in a process that uses a service.

- [ ] **Step 1: Write the failing tests.**

```ts
// config.test.ts
it("takes the renderer service's address, and refuses one that is not http");
// main.test.ts
it("starts with a renderer service: the queue takes its slots from the service", async () => {
  // a stub service answers /v1/info with concurrency 7; the bot's log line "the bot is listening" carries queueSlots: 7
});
it("ends with a failure when the renderer service is not there, and says which address");
it("ends with a failure when the renderer service runs another version");
```

- [ ] **Step 2: Run** `timeout 170 npx vitest run packages/bot/tests/config.test.ts packages/bot/tests/main.test.ts` — Expected: FAIL on the four new tests.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files, then the whole suite and the check — Expected: PASS.
- [ ] **Step 5: Commit** `Let the bot render through a renderer service`.

### Task 3: Running in a container: limits, build id, heartbeat

**Files:**
- Create: `packages/renderer/src/machine.ts`, `packages/bot/src/heartbeat.ts`, `packages/bot/src/health.ts`
- Modify: `packages/renderer/src/config.ts`, `packages/renderer/src/index.ts`, `packages/bot/src/config.ts`, `packages/bot/src/app.ts`
- Test: `packages/renderer/tests/machine.test.ts`, `packages/bot/tests/heartbeat.test.ts`

**Interfaces:**
- Produces:

```ts
// @relspot/renderer
/** What this process may use: the container's limits where they are lower than the machine's. */
export function limitsFrom(seen: {
  parallelism: number; cpuMax?: string; totalMemory: number; constrainedMemory: number;
}): { cores: number; memoryBytes: number };
export function machineLimits(): { cores: number; memoryBytes: number }; // reads os, /sys/fs/cgroup/cpu.max, process.constrainedMemory()

// @relspot/bot
export function startHeartbeat(opts: { file: string; clock: Clock; everyMs?: number }): () => void; // 15 s; written whole or not at all
export function heartbeatAge(file: string, now: number): number | undefined;
```

`loadRendererConfig` uses `machineLimits()` when no machine is given. `BotConfig.heartbeatFile?: string` from `RELSPOT_HEARTBEAT_FILE`; the heartbeat starts when polling starts and ends at `stop()`. `health.ts` as a command exits 0 when the heartbeat is at most `RELSPOT_HEALTH_MAX_AGE_S` (default 60) old, otherwise prints one line and exits 1; `--version` prints the bot's version and exits 0.

- [ ] **Step 1: Write the failing tests.**

```ts
// machine.test.ts
it.each([
  ["200000 100000", 16, 2],
  ["150000 100000", 16, 1],
  ["max 100000", 16, 16],
  [undefined, 8, 8],
  ["50000 100000", 4, 1],
])("cpu.max %s on %i processors gives %i cores", …);
it("takes the container's memory when it is lower than the machine's", …); // 4 GiB under 64 GiB → 4 GiB
it("takes the machine's memory when the container has no limit", …);       // constrainedMemory 0, or larger than total
it("derives the render concurrency from the container's limits");          // loadRendererConfig with a 2-core, 4 GiB machine → 1

// heartbeat.test.ts
it("writes the time at once and again every fifteen seconds, until stopped");
it("health: 0 for a fresh heartbeat, 1 for a stale one, 1 for none", …);   // spawns health.ts
it("the bot writes its heartbeat while it listens and stops at stop()");
```

- [ ] **Step 2: Run** the two files — Expected: FAIL, the modules do not exist.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files, the suite and the check — Expected: PASS.
- [ ] **Step 5: Commit** `Take the container's limits, and say that the bot is alive`.

### Task 4: iPhone pictures (HEIC) through libheif

**Files:**
- Modify: `packages/renderer/src/media.ts`, `.github/workflows/ci.yml` (install `libheif-examples`)
- Create: `packages/renderer/tests/fixtures/tiled.heic` (512×512, four coloured quarters, cut into 256-pixel tiles; made in a container from a picture generated for it, the command recorded beside it)
- Test: `packages/renderer/tests/media.test.ts`

**Interfaces:**
- Produces: a file that is HEIF by its `ftyp` brand (`heic`, `heix`, `hevc`, `hevx`, `mif1`, `msf1`) is converted by `heif-dec`, or by `heif-convert` where that is the tool's name, with an argument array and the media timeout. With neither tool present the failure is a `MediaError` whose message names the missing tool. Other formats keep their path.

- [ ] **Step 1: Make the fixture and write the failing test.**

```ts
it.skipIf(!heifTool)("reads a tiled HEIC whole", async () => {
  const info = await prepareImage(item("tiled.heic"), jobDir, limits);
  expect([info.width, info.height]).toEqual([512, 512]);
  // one pixel from the middle of each quarter has that quarter's colour (±12 per channel)
});
it("names the missing tool when no HEIF decoder is installed", …); // PATH without the tools
```

- [ ] **Step 2: Run** `timeout 120 npx vitest run packages/renderer/tests/media.test.ts` with `libheif-examples` installed — Expected: FAIL: a 256×256 picture, or an ffmpeg error.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file, the suite and the check — Expected: PASS, and the tiled test ran (not skipped).
- [ ] **Step 5: Commit** `Read iPhone pictures whole`.

### Task 5: Schema versions and daily backups

**Files:**
- Create: `packages/bot/src/backups.ts`, `packages/bot/src/backup-now.ts`
- Modify: `packages/bot/src/store/store.ts`, `packages/bot/src/store/schema.ts`, `packages/bot/src/config.ts`, `packages/bot/src/app.ts`
- Test: `packages/bot/tests/store.test.ts`, `packages/bot/tests/backups.test.ts`

**Interfaces:**
- Produces:

```ts
export class StoreVersionError extends Error {}           // "the database is at version 9; this version reads up to 1"
// Store: a database newer than SCHEMA_VERSION is refused at open; an older one is brought up by MIGRATIONS, in one transaction.
export const MIGRATIONS: Record<number, string>;           // from version n to n + 1; empty for now
class Store { backup(file: string): Promise<void> }        // SQLite's online backup; safe beside a running bot

export function verifyBackup(file: string): void;          // opens read-only, PRAGMA integrity_check; throws by name
export class Backups {
  constructor(deps: { store: Store; clock: Clock; dir: string; keepDays: number; timeZone: string; log: Logger });
  /** Makes today's backup when there is none, verifies it, and drops its own files older than keepDays. */
  run(): Promise<{ made?: string; dropped: string[] }>;
}
```

Files are `<dataDir>/backups/relspot-YYYY-MM-DD.db`, the date in the team's time zone. `BotConfig.backupKeepDays` from `RELSPOT_BACKUP_KEEP_DAYS` (default 7, at least 1). The app runs `Backups.run()` at start and with the hourly sweep. `backup-now.ts <file>` backs up the database of `RELSPOT_DATA_DIR` to `<file>`, verifies it and exits 0, or names the failure and exits 1.

- [ ] **Step 1: Write the failing tests.**

```ts
// store.test.ts
it("refuses a database written by a newer version, and names both versions");
it("brings an older database up through the migrations, with its rows intact"); // migrations injected for the test
// backups.test.ts
it("makes one backup a day, named by the team's date");
it("a backup holds what was written before it and passes the integrity check");
it("drops its own files older than seven days and leaves other files alone");
it("leaves no partial file when the backup fails, and makes it at the next run");
it("backup-now writes a verified copy beside a running store");
```

- [ ] **Step 2: Run** the two files — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files, the suite and the check — Expected: PASS.
- [ ] **Step 5: Commit** `Refuse a newer database, and back the database up every day`.

### Task 6: The doctor

**Files:**
- Create: `packages/bot/src/doctor.ts`
- Modify: `packages/bot/src/claude/client.ts` (a `check()` that asks for each configured model), `package.json` (`"doctor": "tsx packages/bot/src/doctor.ts"`)
- Test: `packages/bot/tests/doctor.test.ts`

**Interfaces:**
- Consumes: `loadRendererConfig`, `loadBotConfig`, `connectRenderer`, `createLocalRenderer`.
- Produces:

```ts
export interface Check { name: string; status: "ok" | "warn" | "fail"; detail: string }
export function diagnose(env: NodeJS.ProcessEnv, opts?: {
  live?: boolean; fetch?: typeof fetch; anthropic?: Anthropic; run?: (file: string, args: string[]) => Promise<void>;
}): Promise<Check[]>;
```

Checks, in order, each one line of output (`ok   telegram   @name`): `settings` (the wrong setting is named), `data` (the folder is writable; free space above the guard), `telegram` (`getMe`; a refused token is a fail), `claude` (`models.retrieve` for each distinct model: 401 or 403 is "the key was refused", 404 names the model, no answer is "could not be reached"), `renderer` (a service: reachable and the same version; in process: the templates load), `tools` (`ffmpeg`, and `heif-dec` or `heif-convert`), `time zone` (a warning when `RELSPOT_TIME_ZONE` is unset). With `--live`: one real request to Claude through the bot's own client, and a message to the admins. As a command it exits 1 when any check fails. It reads and asks only: it never polls for updates and never writes to the database. No output holds the token or a key.

- [ ] **Step 1: Write the failing tests** with a stub Bot API, a stub Claude and a stub renderer service.

```ts
it("passes when everything answers");
it.each(["settings", "data", "telegram", "claude", "renderer", "tools"])("fails %s by name and exits 1", …);
it("tells a refused key from a model the key may not use and from no answer");
it("warns when the time zone is not set");
it("never shows the token or the key, also when a call fails with them in its address");
it("live: asks Claude once and tells the admins");
```

- [ ] **Step 2: Run** `timeout 170 npx vitest run packages/bot/tests/doctor.test.ts` — Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file, the suite and the check — Expected: PASS.
- [ ] **Step 5: Commit** `Check a machine before the bot runs on it`.

### Task 7: The image, the stack and the settings file

**Files:**
- Create: `deploy/Dockerfile`, `.dockerignore`, `deploy/compose.yml`, `deploy/compose.local-telegram.yml`, `deploy/env.example`, `deploy/tg-api/Dockerfile`
- Modify: `vitest.config.ts` (include `deploy/tests/**/*.test.ts`), `package.json` (dev dependency `yaml`)
- Test: `deploy/tests/stack-files.test.ts`

**Interfaces:**
- Produces:
  - **Image** (`deploy/Dockerfile`): `ARG BASE_IMAGE=ubuntu:24.04`, `ARG NODE_VERSION=22.24.0` (downloaded from nodejs.org and verified against its `SHASUMS256.txt`), `ARG RELSPOT_BUILD` → `ENV RELSPOT_BUILD`. Packages: `ffmpeg`, `libheif-examples`, Chromium's own dependencies. `npm ci --omit=dev`. Chromium comes from a stage named `browsers` (`COPY --from=browsers / /ms-playwright`, `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`), so a build context of that name can replace the download. User `relspot`, uid and gid 10001, `WORKDIR /app`, default command `node packages/bot/src/main.ts`.
  - **Stack** (`deploy/compose.yml`, project `relspot`): services `renderer` and `bot` from `relspot:${RELSPOT_BUILD}`; both `read_only`, `cap_drop: [ALL]`, `no-new-privileges`, `init`, `/tmp` as tmpfs, logs rotated; data at `${RELSPOT_HOST_DATA}:/data`. `renderer`: network `internal` only (`internal: true`), command `node packages/renderer/src/serve.ts`, health `serve.ts --check`, `cpus: ${RELSPOT_RENDERER_CPUS:-0}`, `mem_limit: ${RELSPOT_RENDERER_MEMORY:-0}`, `shm_size`, and an `environment` that lists the renderer's own settings by name and nothing else. `bot`: networks `internal` and `egress`, `env_file: ${RELSPOT_ENV_FILE}`, fixed `RELSPOT_DATA_DIR=/data`, `RELSPOT_RENDERER_URL=http://renderer:8080`, `RELSPOT_HEARTBEAT_FILE=/tmp/relspot-bot.heartbeat`, health `health.ts`, `depends_on` the renderer being healthy, `stop_grace_period: ${RELSPOT_STOP_GRACE:-15m}`, limits `${RELSPOT_BOT_CPUS:-0}` and `${RELSPOT_BOT_MEMORY:-0}`. No `ports` anywhere.
  - **Local Bot API server** (`deploy/compose.local-telegram.yml`, added when `RELSPOT_TELEGRAM_SERVER=local`): service `tg-api` built from `deploy/tg-api/Dockerfile` (the official source at a pinned commit, `ARG TG_API_REF`), run with `--local`, same uid, `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from the settings file, its files under `${RELSPOT_HOST_DATA}/tg-api`; the bot gets `RELSPOT_TG_API_ROOT=http://tg-api:8081`, `RELSPOT_TG_FILES_DIR` and the same folder read-only at the same path.
  - **Settings** (`deploy/env.example`): every setting the bot and the renderer read, grouped, with its default and one line of meaning; the secrets are named and empty.

- [ ] **Step 1: Write the failing tests** in `stack-files.test.ts` (the compose files are parsed with `yaml`).

```ts
it("the renderer is on the internal network only, and that network has no way out");
it("the renderer is given every setting loadRendererConfig reads, and no secret", …);
// every RELSPOT_* name read in packages/renderer/src/config.ts is in its environment;
// none of RELSPOT_BOT_TOKEN, ANTHROPIC_*, TELEGRAM_API_*, RELSPOT_S3_* is, and it has no env_file
it("no service publishes a port");
it("both services run as a user that is not root, read-only, without capabilities");
it("the example settings name every setting the code reads, and hold no value for a secret", …);
// every RELSPOT_* / ANTHROPIC_API_KEY name read in packages/*/src is in env.example, except those the stack fixes
it("the settings the stack fixes are not offered in the example");
```

- [ ] **Step 2: Run** `timeout 120 npx vitest run deploy/tests/stack-files.test.ts` — Expected: FAIL, the files do not exist.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run** the test file — Expected: PASS. Then build: `docker build -f deploy/Dockerfile --build-arg RELSPOT_BUILD=dev -t relspot:dev .` — Expected: the image exists, and `docker run --rm relspot:dev node packages/bot/src/health.ts --version` prints `0.1.0+dev`. `docker compose -f deploy/compose.yml config -q` with the three variables set — Expected: exit 0. `docker build deploy/tg-api` — Expected: the image exists and `telegram-bot-api --version` runs in it.
- [ ] **Step 5: Run** the suite and the check, then commit `Add the image, the stack and the settings file`.

### Task 8: `deploy/relspot.sh`

**Files:**
- Create: `deploy/relspot.sh`, `packages/bot/src/logout.ts`, `deploy/tests/helpers/fake-bin.ts` (a `docker` and a `git` that record their calls and fail on request)
- Modify: `.github/workflows/ci.yml` (`shellcheck deploy/relspot.sh`)
- Test: `deploy/tests/relspot.test.ts`

**Interfaces:**
- Consumes: the image and the compose files (Task 7), `doctor.ts`, `backup-now.ts`, `health.ts --version`.
- Produces: `deploy/relspot.sh <command>`, reading from its own environment `RELSPOT_ENV_FILE` (the settings file; refused when group or others can read it) and `RELSPOT_DATA_DIR` (absolute), and optionally `RELSPOT_COMPOSE_OVERRIDE` (one more compose file) and `RELSPOT_DOCKER_BUILD_FLAGS`. The whole script is one function called on its last line. One run at a time (`flock`).

| Command | What it does |
|---|---|
| `install` | Checks Docker and Compose, makes the data folders owned by uid 10001, then does what `deploy` does for the checked-out commit. |
| `deploy [ref]` | Fetches and checks out `ref` (default `origin/main`); builds `relspot:<commit>`; runs the doctor in the new image; backs the database up to `backups/pre-deploy-<commit>.db`; `compose up -d --wait`; checks that the running bot reports `<commit>`; records `current` and `previous` under `<data>/deploy/`. If the switch or the check fails: brings `previous` back; if that does not come up healthy, restores the pre-deploy backup and tries once more. |
| `rollback` | Brings `previous` back, by the same steps. |
| `status` | The recorded versions, `compose ps`, the bot's version and heartbeat age, the disk. |
| `doctor [--live]` | Runs the doctor in the current image. |
| `backup` / `restore <file>` | A verified backup now; or stop, put `<file>` in place (the old database kept beside it), start. |
| `start` / `stop` / `logs [service]` | As named. |
| `telegram-logout` | Runs `logout.ts`: Telegram's `logOut` on the cloud Bot API, needed once before the local server is used. |

Exit codes: 0 done; 1 failed and the previous version is serving; 2 failed and nothing is serving. The last line printed says which. Before and after a switch it prints `compose ps`. It never prints the settings file, a value from it, or `compose config`.

- [ ] **Step 1: Write the failing tests.** The settings file in every test holds a marker value as its token.

```ts
it("names the two paths it needs when one is missing");
it("refuses a settings file that others can read, and says how to close it");
it("deploy builds, checks, backs up, switches and records the version, in that order");
it("a doctor that fails stops the deploy before anything running is touched");            // no `up` in the calls; exit 1
it("a switch that does not come up brings the previous version back and exits 1");
it("restores the backup made before the switch when the previous version does not come up");
it("says that nothing is serving and exits 2 when the previous version cannot be brought back");
it("a reported version other than the built commit counts as a failed switch");
it("uses the local Telegram server's file when the settings say local");
it("never prints a value from the settings file, in any command");
it("refuses a second run while one is under way");
```

- [ ] **Step 2: Run** `timeout 170 npx vitest run deploy/tests/relspot.test.ts` — Expected: FAIL, the script does not exist.
- [ ] **Step 3: Implement.** `shellcheck deploy/relspot.sh` — Expected: no finding.
- [ ] **Step 4: Run** the file, the suite and the check — Expected: PASS.
- [ ] **Step 5: Commit** `Install, update and roll back with one script`.

### Task 9: The whole stack against stand-ins

**Files:**
- Create: `deploy/smoke/standins.ts` (a Bot API and a Claude Messages API in one HTTP server: updates can be pushed, sends and uploads are recorded, files are served), `scripts/stack-smoke.ts`, `deploy/smoke/compose.smoke.yml` (`extra_hosts` for the bot only)
- Modify: `package.json` (`"stack-smoke": "tsx scripts/stack-smoke.ts"`), `.github/workflows/ci.yml` (job `stack`), `.github/workflows/tg-api-image.yml` (new: builds `deploy/tg-api` when it changes)
- Test: the smoke itself; `deploy/tests/standins.test.ts` for the stand-ins

**Interfaces:**
- Consumes: `deploy/relspot.sh`, the images.
- Produces: `npm run stack-smoke` exits 0 when all of this held, with the real images and real Docker networks:
  1. `relspot.sh install` ends with exit 0, and the admin was told the bot started with the build id.
  2. A picture with a caption from the admin becomes a proposal, a preview and, after [اعتماد], final files sent as documents with the sizes asked for.
  3. A tiled HEIC sent as a file is previewed whole.
  4. From inside `renderer`, neither the stand-in nor a public address can be reached; from inside `bot`, the stand-in can.
  5. `relspot.sh deploy` with a setting that the doctor refuses exits 1 and the bot that was running still answers.
  6. `relspot.sh backup` leaves a verified file; `relspot.sh status` prints the build id; `relspot.sh stop` ends both containers within the grace period.

- [ ] **Step 1: Write the stand-ins' tests and the smoke** (the smoke is the failing test of this task).
- [ ] **Step 2: Run** `npm run stack-smoke` — Expected: FAIL at its first step that the kit does not yet satisfy; fix the kit, not the smoke, until it passes.
- [ ] **Step 3: Add the CI jobs.** `stack` builds the image with a layer cache and runs the smoke, with a 30-minute limit, and uploads the containers' logs when it fails. No secret is used.
- [ ] **Step 4: Run** the smoke, the suite and the check — Expected: PASS; CI green on the pushed branch.
- [ ] **Step 5: Commit** `Run the whole stack against stand-ins, here and in CI`.

### Task 10: The permanent archive (S3-compatible)

**Files:**
- Create: `packages/bot/src/archive.ts`, `packages/bot/tests/helpers/fake-archive.ts`
- Modify: `packages/bot/src/config.ts`, `packages/bot/src/store/schema.ts` and `store.ts` (version 2: `jobs.archived_at`), `packages/bot/src/storage.ts`, `packages/bot/src/engine.ts`, `packages/bot/src/app.ts`, `packages/bot/src/backups.ts`, `packages/bot/src/messages.ts`, `packages/bot/src/doctor.ts`, `packages/bot/src/main.ts`, `deploy/env.example`, `packages/bot/package.json` (`@aws-sdk/client-s3`, `@aws-sdk/lib-storage`)
- Test: `packages/bot/tests/archive.test.ts`, `packages/bot/tests/archive-s3.test.ts` (runs when `RELSPOT_TEST_S3_ENDPOINT` is set; CI starts MinIO for it), additions to `storage.test.ts`, `store.test.ts`, `backups.test.ts`, `doctor.test.ts`

**Interfaces:**
- Produces:

```ts
export interface Archive {
  put(key: string, file: string): Promise<void>;
  get(key: string, dest: string): Promise<void>;   // the whole file at dest, or nothing
  list(prefix: string): Promise<{ key: string; bytes: number }[]>;
}
export class ArchiveError extends Error {}
export function createS3Archive(settings: NonNullable<BotConfig["archive"]>): Archive;
// BotConfig.archive?: { endpoint?: string; region: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey: string; pathStyle: boolean }
```

Settings: `RELSPOT_S3_BUCKET` turns the archive on; with it `RELSPOT_S3_ACCESS_KEY_ID` and `RELSPOT_S3_SECRET_ACCESS_KEY` are required (both masked in logs), `RELSPOT_S3_ENDPOINT`, `RELSPOT_S3_REGION` (default `auto`), `RELSPOT_S3_PREFIX` (default empty), `RELSPOT_S3_PATH_STYLE` (default: on when an endpoint is set).

Behaviour:
- After a delivery, the job's `input/` files go to `jobs/<id>/input/…` and its finals to `jobs/<id>/final/round-<n>/…`, then `archived_at` is set. A failure is logged and repeated with the hourly sweep.
- Retention does not delete the media of a job that is not yet archived. The budget and the disk guard still do, with a warning.
- [إعادة فتح] on a job whose media is gone and that is archived: the editor is told that its files are being fetched, the inputs come back into the job folder if the budget admits them, and the round goes on as usual. When the fetch fails, the editor gets an Arabic failure with [إعادة فتح].
- The daily backup is also put under `backups/`.
- The doctor writes, reads and removes one small object, and fails the `archive` check by name otherwise.
- Nothing is ever deleted from the bucket.

- [ ] **Step 1: Write the failing tests** (names in `archive.test.ts`, with the fake archive and the fake Telegram):

```ts
it("archives a delivered job's inputs and finals, each round's finals under its own name");
it("repeats a failed archive at the next sweep, and then marks the job");
it("keeps the media of a job that is not archived past its retention");
it("still makes room under disk pressure, and says that the job was not archived");
it("opens an archived job again after its media is gone: the files come back and a preview follows");
it("tells the editor when the files cannot be fetched, and can be asked again");
it("refuses to fetch when the budget has no room, and says so");
it("puts the daily backup in the archive");
it("version 1 databases gain archived_at with their rows intact");
// archive-s3.test.ts
it("puts, lists and gets a file larger than one part, byte for byte");
it("names the bucket when the keys are refused");
```

- [ ] **Step 2: Run** the files — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files (the S3 file against MinIO in Docker), the suite, the check and the stack smoke — Expected: PASS.
- [ ] **Step 5: Commit** `Keep delivered work in a permanent archive`.

### Task 11: The runbook and the owner's list

**Files:**
- Create: `deploy/README.md` (Arabic)
- Modify: `README.md` (deployment section, the new settings, the link)

**Interfaces:**
- Consumes: every command of `relspot.sh`, `deploy/env.example`.
- Produces: a runbook the owner can follow without asking: what to arrange (the machine and its recommended size, the three permissions of spec section 12, the token, the Claude key and its spending limit, the admins' ids, the time zone; optionally `api_id` and `api_hash`, and a bucket); where the settings file goes and how it is closed to others; the first install; **the trial checklist** (a picture with text, an album, an iPhone picture sent as a file in portrait, an edit, an approval, `/status`, `/cancel`, a restart during a render); updating; going back; backups and restoring; moving to the local Bot API server (with `telegram-logout` and the ten-minute rule); a first trial on a shared machine with limits; and the text of the channel task with placeholders for the paths.

- [ ] **Step 1:** Write both documents. Every command in them is copied from a run of this session, not from memory.
- [ ] **Step 2:** `npm run check` — Expected: PASS.
- [ ] **Step 3: Commit** `Write the deployment runbook`.

### Task 12: Gemini as a second provider, by setting

Added on the owner's request during execution ("a Gemini key for now, to try on it"), and done before Task 6 so that the doctor checks whichever provider is set. Claude stays the default and the provider the instructions were written for.

**Files:**
- Create: `packages/bot/src/gemini/client.ts`
- Modify: `packages/bot/src/config.ts`, `packages/bot/src/main.ts`, `packages/bot/src/messages.ts`, `packages/bot/src/engine.ts`, `.github/workflows/ci.yml`
- Test: `packages/bot/tests/gemini-client.test.ts`, `packages/bot/tests/gemini-live.test.ts`, `packages/bot/tests/config.test.ts`, `packages/bot/tests/main.test.ts`

**Interfaces:**
- Consumes: `ClaudePort`, `ClaudeError`, `StepResult`, the three step requests and their schemas, unchanged.
- Produces:

```ts
// config.ts
BotConfig.ai: "claude" | "gemini";                 // RELSPOT_AI_PROVIDER, default "claude"
BotConfig.aiName: "Claude" | "Gemini";             // the name editors and admins are told
BotConfig.gemini: { model: string; timeoutMs: number; baseUrl: string };
// RELSPOT_GEMINI_MODEL (default "gemini-flash-latest"), RELSPOT_GEMINI_TIMEOUT_MS (120000),
// RELSPOT_GEMINI_BASE_URL (default "https://generativelanguage.googleapis.com").
// With provider gemini, GEMINI_API_KEY must be set: a BotConfigError names it otherwise.

// gemini/client.ts
export function createGemini(opts: {
  apiKey: string;
  settings: BotConfig["gemini"];
  fetch?: typeof fetch;
}): ClaudePort;
```

The client speaks the REST API directly (`POST <baseUrl>/v1beta/models/<model>:generateContent`, the key in the `x-goog-api-key` header, never in the address): one endpoint does not justify the official SDK's weight in the image. The step's instructions go in `systemInstruction`, its pictures and text in one user turn in their order, and the answer is asked for as JSON by the step's schema (`generationConfig.responseMimeType` and `responseJsonSchema`), then parsed with the same zod schema as Claude's. Failures map onto `ClaudeError`'s codes: a blocked prompt or a safety stop is `refused`; a refused key is `auth`; a rate limit, a server error, no connection and a timeout are `unavailable`; a reply that is not the shape, twice, is `bad_output`. The messages that name Claude name the provider in use.

- [ ] **Step 1: Write the failing tests** (a recording `fetch`; the live file skipped without `GEMINI_API_KEY`).

```ts
it("asks for the step's shape: instructions, pictures and text in order, JSON by schema, the key in a header");
it("returns the parsed draft and what the request used");
it("leaves the model's thoughts out of the answer");
it("a blocked prompt and a safety stop are refusals");
it("asks once more when the reply is not the shape asked for, then gives up as bad_output");
it("a refused key is auth; a rate limit, a server error, no connection and a timeout are unavailable");
it("passes another refusal of the request on with Google's reason, and without the key");
it("reads the provider from the settings, and refuses gemini without its key");   // config.test.ts
it("starts with Gemini when the settings say so");                                  // main.test.ts
it("names the provider in use to the editor");                                      // engine
```

- [ ] **Step 2: Run** the files — Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files, the suite and the check — Expected: PASS; the live file skipped here.
- [ ] **Step 5: Commit** `Let the bot work with Gemini by a setting`.

## Acceptance

- [ ] `npm run check` and `timeout 550 npm test` pass.
- [ ] `npm run stack-smoke` passes here with the real images.
- [ ] CI is green on the pushed branch: `Check and test`, `stack`, and the `tg-api` image build.
- [ ] `grep -rn` over the tree finds no private path, host name or secret of the owner's.
