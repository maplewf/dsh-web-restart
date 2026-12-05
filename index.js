/**
 * dsh-web-restart — restart the local dsh web service from the Harness Web UI.
 *
 * Host half: owns the exact Fetch route `/api/dsh-web-restart` and, unless
 * disabled, the `restart_dsh_web` agent tool. Both call the same
 * `scheduleRestart()` implementation; the browser half is a thin client.
 *
 * The restart is driven by a single free-form `command` (e.g. `systemctl
 * restart dsh-web.service`); there is no unit/scope/elevation configuration.
 * The command runs through a transient systemd timer so it survives the
 * restart; the manager (user vs system) is auto-detected by probing
 * `systemctl --user`, and system scope gets a `sudo -n` prefix when the
 * process is not root.
 *
 * A runtime override (command / delay) can be set through the `configure`
 * action and applies to the next restart (button or tool) until reset. It is
 * persisted to a small JSON state file under the DSH home
 * (`storages/dsh-web-restart/config.json`) and reloaded at startup, so the
 * configured values survive the very restart this plugin triggers instead of
 * silently reverting to the row defaults.
 *
 * Why a transient systemd timer: the dsh web process runs *inside* the unit it
 * restarts. The unit's default `KillMode=control-group` kills every process in
 * its cgroup, so a detached child, a `setsid` helper, or a plain delayed
 * `systemctl` from inside the process would be killed with it. A transient
 * `systemd-run` unit lives outside that cgroup and survives the stop, then
 * runs the command after the delay.
 *
 * The delay also lets the JSON response reach the browser and lets the page
 * switch to its "restarting" state before the connection drops.
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const name = "dsh-web-restart";

/** `connection` provides the exact Fetch route registry; `tools` the agent tool. */
export const inject = ["connection", "tools"];

/** Absolute path below `/api`; the shared channel authenticates the owner peer. */
const ROUTE_PATH = "/api/dsh-web-restart";

/** Built-in restart command used when `command` is left empty. */
const DEFAULT_COMMAND = "systemctl --user restart deepseek-harness-web.service";
const DEFAULT_DELAY_SECONDS = 2;
const MAX_DELAY_SECONDS = 120;
const MAX_COMMAND_LENGTH = 2000;

/**
 * Process identity that stays stable while this process lives (including across
 * a plugin-module reload) and always changes after a restart. The browser
 * half polls it to learn that the server it talks to is the new generation.
 */
const STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const INSTANCE_ID = `${process.pid}-${STARTED_AT}`;

/**
 * Resolve the row config without a Config schema: this package imports no
 * runtime dependency, so a missing/invalid field falls back to a safe default
 * instead of failing activation.
 * @param {unknown} config - row config from the bundle patch.
 * @returns {{ command: string, delaySeconds: number, tool: boolean }} settings.
 */
function resolveSettings(config) {
  const source = config !== null && typeof config === "object" ? config : {};
  const command = typeof source.command === "string" ? source.command.trim() : "";
  const delay = source.delaySeconds;
  const delaySeconds = Number.isInteger(delay) && delay >= 0 && delay <= MAX_DELAY_SECONDS
    ? delay
    : DEFAULT_DELAY_SECONDS;
  return { command, delaySeconds, tool: source.tool !== false };
}

/**
 * Validate a user-supplied restart command. It is passed to `sh -c` inside a
 * transient timer, so it may contain any shell syntax the user needs; only the
 * length is bounded (and NUL bytes are impossible in argv).
 * @param {unknown} command - candidate command.
 * @returns {boolean} true when safe to run.
 */
function isValidCommand(command) {
  return typeof command === "string"
    && command.length > 0
    && command.length <= MAX_COMMAND_LENGTH
    && !command.includes("\u0000");
}

/**
 * Effective settings = configured defaults overridden by a runtime override.
 * @param {{ command: string, delaySeconds: number }} settings - resolved row settings.
 * @param {{ command?: string, delaySeconds?: number } | null} override - runtime override or null.
 * @returns {{ command: string, delaySeconds: number }} effective settings.
 */
function effectiveSettings(settings, override) {
  return {
    command: override?.command ?? settings.command,
    delaySeconds: override?.delaySeconds ?? settings.delaySeconds,
  };
}

/**
 * Status payload slice describing where settings come from.
 * @param {{ command: string, delaySeconds: number }} settings - resolved row settings.
 * @param {{ command?: string, delaySeconds?: number } | null} override - runtime override or null.
 * @returns {{ config: object, override: object|null, effective: object }} settings snapshot.
 */
function configPayload(settings, override) {
  return {
    config: {
      command: settings.command,
      delaySeconds: settings.delaySeconds,
    },
    override: override === null ? null : { ...override },
    effective: effectiveSettings(settings, override),
  };
}

/**
 * State file that persists the runtime override across restarts, stored under
 * the DSH home (`storages/` category, same convention as `dshPath("storages",
 * ...)` in @deepseek-ai/dsh-home-paths) so the configured command/delay
 * survive the very restart this plugin schedules. Kept dependency-free.
 * @returns {string} absolute path of the state file.
 */
function stateFilePath() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(home, "storages", "dsh-web-restart", "config.json");
}

/**
 * Read the persisted override at startup. Missing or corrupt files yield no
 * override (the row defaults apply); individual invalid fields are skipped.
 * @returns {{ command?: string, delaySeconds?: number } | null}
 */
function loadPersistedOverride() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(stateFilePath(), "utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const override = {};
  if (typeof parsed.command === "string" && isValidCommand(parsed.command)) {
    override.command = parsed.command;
  }
  if (Number.isInteger(parsed.delaySeconds)
      && parsed.delaySeconds >= 0 && parsed.delaySeconds <= MAX_DELAY_SECONDS) {
    override.delaySeconds = parsed.delaySeconds;
  }
  return Object.keys(override).length > 0 ? override : null;
}

/**
 * Write the override to the state file (a JSON `null` clears it). Throws when
 * the DSH home is not writable, which the configure action reports as a 500.
 * @param {{ command?: string, delaySeconds?: number } | null} override - override to persist.
 */
function persistOverride(override) {
  const file = stateFilePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(override, null, 2)}\n`, "utf8");
}

/**
 * Child processes need the user systemd manager socket; a service started with
 * a non-default HOME can miss `XDG_RUNTIME_DIR`, so derive it from the uid.
 * @returns {NodeJS.ProcessEnv} environment for `systemctl`/`systemd-run`.
 */
function userEnvironment() {
  const environment = { ...process.env };
  if (environment.XDG_RUNTIME_DIR === undefined && typeof process.getuid === "function") {
    environment.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
  return environment;
}

/**
 * Spawn one short-lived helper and capture a bounded amount of its output.
 * @param {string} command - absolute or PATH-resolved executable.
 * @param {string[]} args - arguments.
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, error?: string }>} outcome.
 */
function runCapture(command, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        env: userEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      resolve({ ok: false, stdout: "", stderr: "", error: String(error?.message ?? error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    const keep = (current, chunk) => (current.length >= 2048 ? current : current + chunk.toString());
    child.stdout?.on("data", (chunk) => { stdout = keep(stdout, chunk); });
    child.stderr?.on("data", (chunk) => { stderr = keep(stderr, chunk); });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once("error", (error) => finish({
      ok: false,
      stdout,
      stderr,
      error: `${error?.code ?? "spawn-error"}: ${error?.message ?? String(error)}`,
    }));
    child.once("exit", (code, signal) => finish({
      ok: code === 0,
      stdout,
      stderr: signal === null ? stderr : `${stderr}signal ${signal}`,
    }));
    /* No child.unref(): every caller awaits this promise, and unref would let
       the event loop drain — and the process exit — before the child's exit
       event fires, leaving the promise unsettled. */
  });
}

/**
 * Unique transient timer unit name for one scheduled restart.
 * @returns {string} a unit name accepted by systemd.
 */
function timerUnitName() {
  const stamp = Date.now().toString(36);
  const salt = Math.random().toString(36).slice(2, 6);
  return `dsh-web-restart-${stamp}-${salt}`;
}

/**
 * Is the user systemd manager reachable? Used to decide which manager runs the
 * transient timer: `--user` when available, otherwise the system manager
 * (with `sudo -n` when the process is not root).
 * @returns {Promise<boolean>} true when `systemctl --user` works.
 */
async function userManagerAvailable() {
  const probe = await runCapture("systemctl", ["--user", "show-environment"]);
  return probe.ok;
}

/**
 * Build the argv of the transient timer that runs the restart command. The
 * command is `sh -c`'d inside the timer so arbitrary shell syntax (pipes,
 * `&&`, `sudo ...`) works as the user typed it.
 * @param {{ command: string }} settings - resolved or effective settings.
 * @param {number} delaySeconds - delay before the restart.
 * @param {string} timerUnit - transient timer unit name.
 * @returns {Promise<{ manager: "user"|"system", command: string, argv: string[] }>}
 *   the resolved command and full argv for `systemd-run`.
 */
async function buildRestartCommand(settings, delaySeconds, timerUnit) {
  const command = settings.command.trim() !== "" ? settings.command.trim() : DEFAULT_COMMAND;
  const useUser = await userManagerAvailable();
  const elevate = typeof process.getuid === "function" && process.getuid() === 0
    ? []
    : ["sudo", "-n"];
  const flags = [
    "--collect",
    "--quiet",
    `--unit=${timerUnit}`,
    `--on-active=${delaySeconds}`,
    "--timer-property=AccuracySec=100ms",
    "sh", "-c", command,
  ];
  return {
    manager: useUser ? "user" : "system",
    command,
    argv: useUser ? ["systemd-run", "--user", ...flags] : [...elevate, "systemd-run", ...flags],
  };
}

/**
 * Chinese-first copy for operator-facing failures; the UI shows its own
 * localized text and only logs the detail.
 * @param {string} message - failure text.
 * @param {number} status - HTTP status for the route response.
 * @returns {{ ok: false, status: number, error: string }} failure payload.
 */
function failure(message, status) {
  return { ok: false, status, error: message };
}

/**
 * Schedule one restart through a transient timer.
 * @param {{ command: string, delaySeconds: number }} settings - resolved or effective settings.
 * @param {number | undefined} requestedDelay - per-call delay override.
 * @param {{ dryRun?: boolean }} [options] - dry run resolves the command only.
 * @returns {Promise<object>} JSON-ready payload.
 */
async function scheduleRestart(settings, requestedDelay, options = {}) {
  const delaySeconds = Number.isInteger(requestedDelay)
    ? Math.min(MAX_DELAY_SECONDS, Math.max(0, requestedDelay))
    : settings.delaySeconds;
  const timerUnit = timerUnitName();
  const built = await buildRestartCommand(settings, delaySeconds, timerUnit);
  const runAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
  const identity = {
    instanceId: INSTANCE_ID,
    pid: process.pid,
    command: built.command,
    manager: built.manager,
    delaySeconds,
    runAt,
    timerUnit,
  };

  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      ...identity,
      argv: built.argv,
    };
  }

  const scheduled = await runCapture(built.argv[0], built.argv.slice(1));
  if (!scheduled.ok) {
    const detail = scheduled.stderr.trim() || scheduled.error || "unknown error";
    return failure(`systemd-run 调度重启失败：${detail}`, 500);
  }

  return {
    ok: true,
    mode: "systemd-timer",
    ...identity,
  };
}

/**
 * Cancel a restart that has not fired yet by stopping its transient timer.
 * @param {{ timerUnit?: string, manager?: "user"|"system" } | null} pending - last scheduled restart.
 * @returns {Promise<{ ok: boolean, cancelled: boolean, detail?: string }>} cancel result.
 */
async function cancelRestart(pending) {
  if (pending?.timerUnit === undefined) {
    return { ok: true, cancelled: false, detail: "没有待执行的重启" };
  }
  const elevate = typeof process.getuid === "function" && process.getuid() === 0
    ? []
    : ["sudo", "-n"];
  const user = pending.manager === "user" ? ["--user"] : [];
  const prefix = pending.manager === "user" ? [] : elevate;
  const timer = await runCapture("systemctl", [...prefix, ...user, "stop", `${pending.timerUnit}.timer`]);
  await runCapture("systemctl", [...prefix, ...user, "stop", `${pending.timerUnit}.service`]);
  if (!timer.ok) {
    return {
      ok: false,
      cancelled: false,
      detail: timer.stderr.trim() || timer.error || "unknown error",
    };
  }
  return { ok: true, cancelled: true, detail: `已取消计时器 ${pending.timerUnit}.timer` };
}

/**
 * JSON response with no-store so a browser never serves a cached status.
 * @param {object} body - payload.
 * @param {number} [status] - HTTP status.
 * @returns {Response} Fetch response.
 */
function jsonResponse(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/**
 * Host plugin body: mount the route and the agent tool.
 * @param {object} ctx - host plugin context.
 * @param {unknown} config - bundle row config.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config);
  const logger = ctx.logger;
  /** Last scheduled restart in this process; only used by the cancel action. */
  let pending = null;
  /** Runtime override set through `configure`, persisted across restarts. */
  let override = loadPersistedOverride();
  if (override !== null) {
    logger?.info?.("[dsh-web-restart] loaded persisted override "
      + JSON.stringify(override));
  }

  /**
   * Handle one exact-route request.
   * @param {Request} request - authenticated same-origin Fetch request.
   * @returns {Promise<Response>} JSON response.
   */
  async function handleFetch(request) {
    const url = new URL(request.url);
    const action = url.searchParams.get("action")
      ?? (request.method === "GET" ? "status" : "schedule");

    if (action === "status") {
      return jsonResponse({
        ok: true,
        instanceId: INSTANCE_ID,
        pid: process.pid,
        ...configPayload(settings, override),
        command: effectiveSettings(settings, override).command,
        delaySeconds: effectiveSettings(settings, override).delaySeconds,
        pending: pending === null ? null : {
          timerUnit: pending.timerUnit,
          runAt: pending.runAt,
          manager: pending.manager,
        },
      });
    }

    if (action === "configure") {
      const clear = url.searchParams.get("clear") === "1"
        || url.searchParams.get("clear") === "true";
      if (clear) {
        try {
          persistOverride(null);
        } catch (error) {
          return jsonResponse(failure(`配置保存失败：${error.message}`, 500), 500);
        }
        override = null;
        return jsonResponse({ ok: true, ...configPayload(settings, override) });
      }
      /* Per field: absent = keep the current value; empty = reset that field to
         the configured default; a value = set it (validated). */
      const rawCommand = url.searchParams.get("command");
      let command; // undefined = keep, null/"" = reset to default, string = set
      if (rawCommand === null) command = undefined;
      else command = rawCommand.trim();
      const rawDelay = url.searchParams.get("delaySeconds");
      let delay; // undefined = keep, null = reset to default, number = set
      if (rawDelay === null) delay = undefined;
      else if (rawDelay.trim() === "") delay = null;
      else delay = Number(rawDelay);
      if (command !== undefined && command !== "" && !isValidCommand(command)) {
        return jsonResponse(failure(`无效的自定义命令：${command}`, 400), 400);
      }
      if (delay !== undefined && delay !== null
          && (!Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_SECONDS)) {
        return jsonResponse(failure(`无效延迟：${rawDelay}（需为 0-${MAX_DELAY_SECONDS} 的整数秒）`, 400), 400);
      }
      if (command === undefined && delay === undefined) {
        return jsonResponse({ ok: true, ...configPayload(settings, override) });
      }
      const next = { ...(override ?? {}) };
      if (command === "") delete next.command;
      else if (command !== undefined) next.command = command;
      if (delay === null) delete next.delaySeconds;
      else if (delay !== undefined) next.delaySeconds = delay;
      const nextOverride = Object.keys(next).length === 0 ? null : next;
      try {
        persistOverride(nextOverride);
      } catch (error) {
        return jsonResponse(failure(`配置保存失败：${error.message}`, 500), 500);
      }
      override = nextOverride;
      return jsonResponse({ ok: true, ...configPayload(settings, override) });
    }

    if (action === "cancel") {
      const cancelled = await cancelRestart(pending);
      if (cancelled.cancelled) pending = null;
      return jsonResponse(cancelled, cancelled.ok ? 200 : 500);
    }

    if (action === "schedule") {
      /* Optional per-call overrides (not persisted; `configure` persists). */
      const rawCommand = url.searchParams.get("command");
      const perCallCommand = rawCommand === null || rawCommand.trim() === "" ? null : rawCommand.trim();
      if (perCallCommand !== null && !isValidCommand(perCallCommand)) {
        return jsonResponse(failure(`无效的自定义命令：${perCallCommand}`, 400), 400);
      }
      const base = effectiveSettings(settings, override);
      const callSettings = perCallCommand === null
        ? base
        : { ...base, command: perCallCommand };
      const rawDelay = url.searchParams.get("delaySeconds");
      const delay = rawDelay === null ? undefined : Number(rawDelay);
      const dryRun = url.searchParams.get("dryRun") === "1"
        || url.searchParams.get("dryRun") === "true";
      const result = await scheduleRestart(
        callSettings,
        Number.isFinite(delay) ? Math.trunc(delay) : undefined,
        { dryRun },
      );
      if (result.ok === true && result.dryRun !== true) {
        pending = { timerUnit: result.timerUnit, runAt: result.runAt, manager: result.manager };
      }
      return jsonResponse(result, result.ok === true ? 200 : result.status ?? 500);
    }

    return jsonResponse({ ok: false, error: `未知操作：${action}` }, 400);
  }

  ctx.effect(() => {
    const connection = Reflect.get(ctx, "connection");
    const register = connection?.fetch?.register;
    if (typeof register !== "function") {
      logger?.warn?.("[dsh-web-restart] connection fetch registry unavailable; restart route not mounted");
      return () => {};
    }
    return register({
      path: ROUTE_PATH,
      methods: ["GET", "POST"],
      requestBody: "buffered",
      fetch: handleFetch,
    });
  }, "dsh-web-restart: /api/dsh-web-restart route");

  if (settings.tool !== true) return;

  try {
    ctx.tools.register({
      name: "restart_dsh_web",
      description: "Restart the local dsh web service that hosts this Harness Web session. The restart is scheduled a few seconds ahead so this call returns first; every running session briefly disconnects, and the open page reconnects and then reloads after the server is back. Call only when the user explicitly asks to restart the dsh web service.",
      parameters: {
        type: "object",
        properties: {
          delaySeconds: {
            type: "integer",
            description: "Seconds to wait before restarting (0-120); omit for the configured default.",
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: "object",
          properties: {
            scheduled: { type: "boolean" },
            command: { type: "string" },
            delaySeconds: { type: "integer" },
            runAt: { type: "string" },
          },
          required: ["scheduled", "command", "delaySeconds", "runAt"],
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: "text",
          text: value.scheduled
            ? `Restart scheduled in ${value.delaySeconds}s (${value.runAt}); the page reconnects and reloads when the server is back.`
            : "Restart was not scheduled.",
        }],
      },
      execute: async (args) => {
        const requested = args !== null && typeof args === "object" ? args.delaySeconds : undefined;
        const result = await scheduleRestart(
          effectiveSettings(settings, override),
          Number.isInteger(requested) ? requested : undefined,
        );
        if (result.ok === true) {
          return {
            scheduled: true,
            command: result.command,
            delaySeconds: result.delaySeconds,
            runAt: result.runAt,
          };
        }
        return {
          scheduled: false,
          command: settings.command || DEFAULT_COMMAND,
          delaySeconds: settings.delaySeconds,
          runAt: "",
        };
      },
    });
  } catch (error) {
    logger?.warn?.(`[dsh-web-restart] restart_dsh_web tool not registered: ${error?.message ?? error}`);
  }
}
