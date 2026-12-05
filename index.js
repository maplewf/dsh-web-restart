/**
 * dsh-web-restart — restart the local dsh web service from the Harness Web UI.
 *
 * Host half: owns the exact Fetch route `/api/dsh-web-restart` and, unless
 * disabled, the `restart_dsh_web` agent tool. Both call the same
 * `scheduleRestart()` implementation; the browser half is a thin client.
 *
 * A runtime override (target unit / delay seconds / systemd scope / elevation)
 * can be set through the `configure` action and applies to the next restart
 * (button or tool) until reset. It is persisted to a small JSON state file
 * under the DSH home (`storages/dsh-web-restart/config.json`) and reloaded at
 * startup, so the configured values survive the very restart this plugin
 * triggers instead of silently reverting to the row defaults. The scope
 * selects the systemd manager: `user` (default, --user) or `system` (system
 * units). System scope usually needs privileges: `elevate` (auto/none/sudo)
 * controls it — `auto` (default) prefixes the commands with `sudo -n` when the
 * process is not root, so a non-root `dsh web` can still restart system units
 * on machines with passwordless sudo.
 *
 * Why a transient systemd timer: the dsh web process runs *inside* the unit it
 * restarts. The unit's default `KillMode=control-group` kills every process in
 * its cgroup, so a detached child, a `setsid` helper, or a plain delayed
 * `systemctl` from inside the process would be killed with it. A transient
 * `systemd-run --user` unit lives outside that cgroup and survives the stop,
 * then restarts the unit after the delay.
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

const DEFAULT_UNIT = "deepseek-harness-web.service";
const DEFAULT_DELAY_SECONDS = 2;
const MAX_DELAY_SECONDS = 120;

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
 * @returns {{ unit: string, delaySeconds: number, scope: string, elevate: string, tool: boolean }} settings.
 */
function resolveSettings(config) {
  const source = config !== null && typeof config === "object" ? config : {};
  const unit = typeof source.unit === "string" && source.unit.trim() !== ""
    ? source.unit.trim()
    : DEFAULT_UNIT;
  const delay = source.delaySeconds;
  const delaySeconds = Number.isInteger(delay) && delay >= 0 && delay <= MAX_DELAY_SECONDS
    ? delay
    : DEFAULT_DELAY_SECONDS;
  const scope = source.scope === "system" ? "system" : "user";
  const elevate = source.elevate === "none" || source.elevate === "sudo" ? source.elevate : "auto";
  return { unit, delaySeconds, scope, elevate, tool: source.tool !== false };
}

/**
 * systemd unit names may contain ASCII letters, digits and `._@:-`; anything
 * else (path separators, whitespace, globs, shell metacharacters) is rejected
 * before a user-supplied value reaches systemd. spawn() never invokes a shell,
 * so this is defense in depth rather than the only guard.
 */
const UNIT_NAME_RE = /^[A-Za-z0-9._@:-]+$/;

/**
 * Validate a user-supplied unit name.
 * @param {unknown} unit - candidate unit name.
 * @returns {boolean} true when safe to pass to systemctl.
 */
function isValidUnit(unit) {
  return typeof unit === "string"
    && unit.length > 0
    && unit.length <= 255
    && UNIT_NAME_RE.test(unit);
}

/**
 * Effective settings = configured defaults overridden by a runtime override.
 * @param {{unit: string, delaySeconds: number, scope: string, elevate: string}} settings - resolved row settings.
 * @param {{unit?: string, delaySeconds?: number, scope?: string, elevate?: string} | null} override - runtime override or null.
 * @returns {{unit: string, delaySeconds: number, scope: string, elevate: string}} effective settings.
 */
function effectiveSettings(settings, override) {
  return {
    unit: override?.unit ?? settings.unit,
    delaySeconds: override?.delaySeconds ?? settings.delaySeconds,
    scope: override?.scope ?? settings.scope,
    elevate: override?.elevate ?? settings.elevate,
  };
}

/**
 * Status payload slice describing where settings come from.
 * @param {{unit: string, delaySeconds: number, scope: string, elevate: string}} settings - resolved row settings.
 * @param {{unit?: string, delaySeconds?: number, scope?: string, elevate?: string} | null} override - runtime override or null.
 * @returns {{config: object, override: object|null, effective: object}} settings snapshot.
 */
function configPayload(settings, override) {
  return {
    config: {
      unit: settings.unit,
      delaySeconds: settings.delaySeconds,
      scope: settings.scope,
      elevate: settings.elevate,
    },
    override: override === null ? null : { ...override },
    effective: effectiveSettings(settings, override),
  };
}

/**
 * State file that persists the runtime override across restarts, stored under
 * the DSH home (`storages/` category, same convention as `dshPath("storages",
 * ...)` in @deepseek-ai/dsh-home-paths) so the configured unit/delay/scope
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
 * @returns {{unit?: string, delaySeconds?: number, scope?: string, elevate?: string} | null}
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
  if (typeof parsed.unit === "string" && isValidUnit(parsed.unit)) override.unit = parsed.unit;
  if (Number.isInteger(parsed.delaySeconds)
      && parsed.delaySeconds >= 0 && parsed.delaySeconds <= MAX_DELAY_SECONDS) {
    override.delaySeconds = parsed.delaySeconds;
  }
  if (parsed.scope === "user" || parsed.scope === "system") override.scope = parsed.scope;
  if (parsed.elevate === "auto" || parsed.elevate === "none" || parsed.elevate === "sudo") {
    override.elevate = parsed.elevate;
  }
  return Object.keys(override).length > 0 ? override : null;
}

/**
 * Write the override to the state file (a JSON `null` clears it). Throws when
 * the DSH home is not writable, which the configure action reports as a 500.
 * @param {{unit?: string, delaySeconds?: number, scope?: string, elevate?: string} | null} override - override to persist.
 */
function persistOverride(override) {
  const file = stateFilePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(override, null, 2)}\n`, "utf8");
}

/**
 * `--user` flips the commands onto the user systemd manager; the system manager
 * is used when the scope is "system".
 * @param {{scope: string}} settings - resolved or effective settings.
 * @returns {string[]} scope flags, empty for system scope.
 */
function scopeUserArgs(settings) {
  return settings.scope === "system" ? [] : ["--user"];
}

/**
 * Elevation prefix for system-scope commands. `auto` (default) uses `sudo -n`
 * when the process is not root — this lets a non-root `dsh web` restart system
 * units on machines with passwordless sudo; `sudo` forces it, `none` disables
 * it (e.g. when polkit grants the access). User-scope commands never elevate.
 * @param {{scope: string, elevate: string}} settings - resolved or effective settings.
 * @returns {string[]} argv prefix, empty when no elevation is needed.
 */
function privilegePrefix(settings) {
  if (settings.scope !== "system") return [];
  if (settings.elevate === "none") return [];
  if (settings.elevate === "sudo") return ["sudo", "-n"];
  return typeof process.getuid === "function" && process.getuid() === 0 ? [] : ["sudo", "-n"];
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
 * Build the argv of the transient timer that restarts the dsh web unit.
 * Kept separate from execution so a dry-run response can echo the exact command.
 * @param {{ unit: string, scope: string, elevate: string }} settings - resolved or effective settings.
 * @param {number} delaySeconds - delay before the restart.
 * @param {string} timerUnit - transient timer unit name.
 * @returns {string[]} argv for `systemd-run`.
 */
function restartCommand(settings, delaySeconds, timerUnit) {
  const prefix = privilegePrefix(settings);
  const user = scopeUserArgs(settings);
  return [
    ...prefix,
    ...user,
    "--collect",
    "--quiet",
    `--unit=${timerUnit}`,
    `--on-active=${delaySeconds}`,
    "--timer-property=AccuracySec=100ms",
    "systemctl",
    ...user,
    "restart",
    settings.unit,
  ];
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
 * Human label of the systemd manager a scope targets.
 * @param {{ scope: string }} settings - resolved or effective settings.
 * @returns {string} "系统单元" for system scope, "用户单元" otherwise.
 */
function scopeUnitLabel(settings) {
  return settings.scope === "system" ? "系统单元" : "用户单元";
}

/**
 * Probe the OTHER systemd manager read-only (no elevation, harmless) to see
 * whether the unit exists there; used to turn a scope mismatch into an
 * actionable hint instead of a raw failure.
 * @param {{ unit: string, scope: string }} settings - resolved or effective settings.
 * @returns {Promise<{ ok: false, status: number, error: string } | null>}
 *   an actionable failure when the unit lives in the other manager, else null.
 */
async function otherScopeHint(settings) {
  const otherScope = settings.scope === "system" ? "user" : "system";
  const probe = await runCapture("systemctl", [
    ...(otherScope === "system" ? [] : ["--user"]),
    "show", "-p", "LoadState", "--value", settings.unit,
  ]);
  if (!probe.ok) return null;
  const state = probe.stdout.trim();
  if (state === "not-found" || state === "") return null;
  const label = otherScope === "system" ? "系统级" : "用户级";
  return failure(
    `检测到 ${settings.unit} 是${label}单元；请在配置对话框把「systemd 层级」改为「${label}」后重试`,
    400,
  );
}

/**
 * Confirm that the configured unit is a live unit before scheduling a
 * timer that would otherwise fail silently in the background. When the
 * unit is missing from the configured manager, probe the other manager
 * and return an actionable scope hint (e.g. the unit is a system-level
 * service while the plugin defaults to user scope).
 * @param {{ unit: string, scope: string, elevate: string }} settings - resolved or effective settings.
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string }>} check result.
 */
async function checkUnit(settings) {
  const probe = await runCapture("systemctl", [
    ...privilegePrefix(settings),
    ...scopeUserArgs(settings),
    "show", "-p", "LoadState", "--value", settings.unit,
  ]);
  const missing = !probe.ok
    || probe.stdout.trim() === "not-found"
    || probe.stdout.trim() === "";
  if (missing) {
    const hint = await otherScopeHint(settings);
    if (hint !== null) return hint;
  }
  if (!probe.ok) {
    const detail = probe.stderr.trim() || probe.error || "unknown error";
    return failure(`无法查询 systemd ${scopeUnitLabel(settings)} ${settings.unit}：${detail}`, 503);
  }
  const state = probe.stdout.trim();
  if (state === "not-found" || state === "") {
    return failure(`systemd ${scopeUnitLabel(settings)}不存在：${settings.unit}`, 404);
  }
  return { ok: true };
}

/**
 * Schedule one restart of the configured unit through a transient timer.
 * @param {{ unit: string, delaySeconds: number, scope: string, elevate: string }} settings - resolved or effective settings.
 * @param {number | undefined} requestedDelay - per-call delay override.
 * @param {{ dryRun?: boolean }} [options] - dry run resolves the command only.
 * @returns {Promise<object>} JSON-ready payload.
 */
async function scheduleRestart(settings, requestedDelay, options = {}) {
  const delaySeconds = Number.isInteger(requestedDelay)
    ? Math.min(MAX_DELAY_SECONDS, Math.max(0, requestedDelay))
    : settings.delaySeconds;
  const timerUnit = timerUnitName();
  const command = restartCommand(settings, delaySeconds, timerUnit);
  const runAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
  const identity = {
    instanceId: INSTANCE_ID,
    pid: process.pid,
    unit: settings.unit,
    delaySeconds,
    scope: settings.scope,
    elevate: settings.elevate,
    runAt,
    timerUnit,
  };

  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      ...identity,
      command: ["systemd-run", ...command],
    };
  }

  const check = await checkUnit(settings);
  if (check.ok !== true) return check;

  const scheduled = await runCapture("systemd-run", command);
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
 * @param {{ timerUnit?: string } | null} pending - last scheduled restart.
 * @param {{scope: string, elevate: string}} settings - resolved or effective settings.
 * @returns {Promise<{ ok: boolean, cancelled: boolean, detail?: string }>} cancel result.
 */
async function cancelRestart(pending, settings) {
  if (pending?.timerUnit === undefined) {
    return { ok: true, cancelled: false, detail: "没有待执行的重启" };
  }
  const prefix = privilegePrefix(settings);
  const user = scopeUserArgs(settings);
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
        unit: effectiveSettings(settings, override).unit,
        delaySeconds: effectiveSettings(settings, override).delaySeconds,
        pending: pending === null ? null : {
          timerUnit: pending.timerUnit,
          runAt: pending.runAt,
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
      const rawUnit = url.searchParams.get("unit");
      let unit; // undefined = keep, null = reset to default, string = set
      if (rawUnit === null) unit = undefined;
      else if (rawUnit.trim() === "") unit = null;
      else unit = rawUnit.trim();
      const rawDelay = url.searchParams.get("delaySeconds");
      let delay; // undefined = keep, null = reset to default, number = set
      if (rawDelay === null) delay = undefined;
      else if (rawDelay.trim() === "") delay = null;
      else delay = Number(rawDelay);
      const rawScope = url.searchParams.get("scope");
      let scope; // undefined = keep, null = reset to default, "user"|"system" = set
      if (rawScope === null) scope = undefined;
      else if (rawScope.trim() === "") scope = null;
      else scope = rawScope.trim();
      const rawElevate = url.searchParams.get("elevate");
      let elevate; // undefined = keep, null = reset, "auto"|"none"|"sudo" = set
      if (rawElevate === null) elevate = undefined;
      else if (rawElevate.trim() === "") elevate = null;
      else elevate = rawElevate.trim();
      if (unit !== undefined && unit !== null && !isValidUnit(unit)) {
        return jsonResponse(failure(`无效单元名：${unit}`, 400), 400);
      }
      if (delay !== undefined && delay !== null
          && (!Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_SECONDS)) {
        return jsonResponse(failure(`无效延迟：${rawDelay}（需为 0-${MAX_DELAY_SECONDS} 的整数秒）`, 400), 400);
      }
      if (scope !== undefined && scope !== null && scope !== "user" && scope !== "system") {
        return jsonResponse(failure(`无效的 systemd 层级：${scope}`, 400), 400);
      }
      if (elevate !== undefined && elevate !== null
          && elevate !== "auto" && elevate !== "none" && elevate !== "sudo") {
        return jsonResponse(failure(`无效的提权方式：${elevate}`, 400), 400);
      }
      if (unit === undefined && delay === undefined && scope === undefined && elevate === undefined) {
        return jsonResponse({ ok: true, ...configPayload(settings, override) });
      }
      const next = { ...(override ?? {}) };
      if (unit === null) delete next.unit;
      else if (unit !== undefined) next.unit = unit;
      if (delay === null) delete next.delaySeconds;
      else if (delay !== undefined) next.delaySeconds = delay;
      if (scope === null) delete next.scope;
      else if (scope !== undefined) next.scope = scope;
      if (elevate === null) delete next.elevate;
      else if (elevate !== undefined) next.elevate = elevate;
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
      const cancelled = await cancelRestart(pending, effectiveSettings(settings, override));
      if (cancelled.cancelled) pending = null;
      return jsonResponse(cancelled, cancelled.ok ? 200 : 500);
    }

    if (action === "schedule") {
      /* Optional per-call overrides (not persisted; `configure` persists). */
      const rawUnit = url.searchParams.get("unit");
      const perCallUnit = rawUnit === null || rawUnit.trim() === "" ? null : rawUnit.trim();
      if (perCallUnit !== null && !isValidUnit(perCallUnit)) {
        return jsonResponse(failure(`无效单元名：${perCallUnit}`, 400), 400);
      }
      const rawScope = url.searchParams.get("scope");
      const perCallScope = rawScope === null || rawScope.trim() === "" ? null : rawScope.trim();
      if (perCallScope !== null && perCallScope !== "user" && perCallScope !== "system") {
        return jsonResponse(failure(`无效的 systemd 层级：${perCallScope}`, 400), 400);
      }
      const rawElevate = url.searchParams.get("elevate");
      const perCallElevate = rawElevate === null || rawElevate.trim() === "" ? null : rawElevate.trim();
      if (perCallElevate !== null
          && perCallElevate !== "auto" && perCallElevate !== "none" && perCallElevate !== "sudo") {
        return jsonResponse(failure(`无效的提权方式：${perCallElevate}`, 400), 400);
      }
      const base = effectiveSettings(settings, override);
      const callSettings = perCallUnit === null && perCallScope === null && perCallElevate === null
        ? base
        : {
            ...base,
            unit: perCallUnit ?? base.unit,
            scope: perCallScope ?? base.scope,
            elevate: perCallElevate ?? base.elevate,
          };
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
        pending = { timerUnit: result.timerUnit, runAt: result.runAt };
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
            unit: { type: "string" },
            scope: { type: "string" },
            delaySeconds: { type: "integer" },
            runAt: { type: "string" },
          },
          required: ["scheduled", "unit", "scope", "delaySeconds", "runAt"],
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: "text",
          text: value.scheduled
            ? `Restart of ${value.unit} (${value.scope} scope) scheduled in ${value.delaySeconds}s (${value.runAt}); the page reconnects and reloads when the server is back.`
            : `Restart of ${value.unit} was not scheduled.`,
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
            unit: result.unit,
            scope: result.scope,
            delaySeconds: result.delaySeconds,
            runAt: result.runAt,
          };
        }
        return {
          scheduled: false,
          unit: settings.unit,
          scope: settings.scope,
          delaySeconds: settings.delaySeconds,
          runAt: "",
        };
      },
    });
  } catch (error) {
    logger?.warn?.(`[dsh-web-restart] restart_dsh_web tool not registered: ${error?.message ?? error}`);
  }
}
