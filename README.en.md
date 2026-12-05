# dsh-web-restart

> 🌐 [中文](README.md) | **English**

Adds a **Restart Web Service** button at the bottom of the DeepSeek Harness Web sidebar to
restart the locally running `dsh web` systemd user service (default
`deepseek-harness-web.service`).

## Behavior

- The sidebar bottom shows an "icon + label" button (full row, 32px tall, labeled
  **Restart Web Service**; collapsed rail shows a 36×36 icon-only button). Clicking it opens a
  confirmation dialog (title, description, cancel/confirm; Esc, overlay and close button all
  cancel; focus starts on "Cancel").
- On confirm, a request goes to the Host route `GET /api/dsh-web-restart?action=schedule`;
  the Host schedules the restart through a transient
  `systemd-run --user --collect --on-active=<delay> systemctl --user restart <unit>` timer,
  and the button enters "Restarting…" (spinning icon).
- The client polls `?action=status` every second and compares the Host process instance ID;
  once the ID changes (new process has taken over), the button briefly shows "Restarted,
  refreshing…" and after about 1 second runs `location.reload()` to refresh the whole page
  (client plugin bundle and in-page state). **Note**: unsaved in-page input is lost on refresh.
- The page also compares the instance ID at startup and on every connection
  (`connection/reset`): any take-over by a new process triggers one refresh. So restarts
  triggered via the `restart_dsh_web` tool or a manual `systemctl --user restart` also refresh
  the page; a mere network reconnect (unchanged instance ID) does not.
- The restart is scheduled by systemd outside the `dsh web` process cgroup, so it survives
  `KillMode=control-group`; the delay (default 2s) lets the JSON response reach the browser
  first.
- Hovering the restart button reveals a **Config** icon at its top-right corner (bottom-left
  in the collapsed rail). Clicking it opens a dialog to specify the restart command: systemd
  scope (**user/system**), target unit, delay in seconds, and a live preview of the full
  `systemd-run` command that will run. Saving writes a **runtime override** persisted to
  `storages/dsh-web-restart/config.json` under the DSH home, so it survives the very restart
  this plugin schedules; click **Reset to default** or call `action=configure&clear=1` to clear
  it. When the confirm dialog opens, the target unit shows the currently effective value
  (configured default or runtime override).
- When a restart fails, the real reason (e.g. missing unit, insufficient privileges) is shown
  under the button to help debugging. If the unit is not found in the configured scope but
  exists in the other one (e.g. a system-level service while the plugin is set to user scope),
  the plugin detects it and tells you to switch the scope before retrying.
- The scope selects which systemd manager the commands use: `user` (default, adds `--user`,
  operates on your user services) or `system` (no `--user`, operates on system services).
  System scope usually needs privileges: with `elevate` set to `auto` (default) the commands
  are prefixed with `sudo -n` when the process is not root (requires passwordless sudo on the
  machine; `sudo -n true` must succeed). Set `elevate=none` when polkit already grants the
  access, or `elevate=sudo` to force it. Unit existence checks and "cancel restart" follow
  the same scope and elevation.

## Configuration (cordis.patch.yml row config)

| Field | Default | Description |
| --- | --- | --- |
| `unit` | `deepseek-harness-web.service` | systemd unit to restart |
| `delaySeconds` | `2` | scheduling delay (0-120 s) |
| `scope` | `user` | systemd scope: `user` (--user) or `system` |
| `elevate` | `auto` | elevation for system scope: `auto` (`sudo -n` when not root), `none`, `sudo` |
| `tool` | `true` | whether to register the `restart_dsh_web` agent tool |

## Route

`/api/dsh-web-restart` (GET, query params)

- `action=status`: returns `instanceId`, `pid`, `config`/`override`/`effective` (configured
  defaults, runtime override, effective values, incl. `scope`/`elevate`), `unit`, and the
  pending restart.
- `action=schedule[&delaySeconds=N][&unit=NAME][&scope=user|system][&elevate=auto|none|sudo][&dryRun=1]`:
  schedules one restart (per effective config; `unit`/`scope`/`elevate` are per-call
  overrides, not persisted); `dryRun=1` only echoes the command that would run.
- `action=configure[&unit=NAME|&delaySeconds=N|&scope=user|system|&elevate=auto|none|sudo|&clear=1]`:
  sets a runtime override and persists it to `storages/dsh-web-restart/config.json` (reloaded
  on the next start). Absent field = keep current value, empty string = reset that field
  to its configured default, invalid values return 400; `clear=1` removes the whole override.
  A failed write (e.g. unwritable DSH home) returns 500.
- `action=cancel`: cancels the timer if it has not fired yet.

## Notes

This operation interrupts every running session (including this page); once the service is
back, the page reconnects automatically and then refreshes once.
