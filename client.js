window.__ModuleLoader__.load({
  id: "dsh-web-restart",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    /** Optional portal host: keeps the fixed dialog outside the sidebar subtree. */
    let createPortal = null;
    try {
      createPortal = require("react-dom").createPortal;
    } catch (error) {
      createPortal = null;
    }

    /** Text namespace owned by this plugin. */
    const NS = "dsh-web-restart";
    /** Same-origin Host route; the browser cookie authenticates the owner peer. */
    const ROUTE = "api/dsh-web-restart";
    /** Status poll cadence while a restart is in flight. */
    const POLL_INTERVAL_MS = 1000;
    /** Give up (and let the user retry) when the server never answers. */
    const POLL_TIMEOUT_MS = 120000;
    /** How long the "restarted" state stays visible before the page reloads. */
    const RELOAD_DELAY_MS = 1000;
    /** Title element id shared by the dialog's aria-labelledby. */
    const TITLE_ID = "dswrsDialogTitle";

    const dictionaries = {
      zh: {
        "action.label": "重启 Web 服务",
        "action.pending": "正在重启…",
        "action.done": "已重启，正在刷新…",
        "action.error": "重启失败，点击重试",
        "dialog.title": "重启 Web 服务",
        "dialog.description": "将重启本机 dsh web 服务。页面会短暂断开，服务恢复后自动重新连接并刷新页面。",
        "dialog.cancel": "取消",
        "dialog.confirm": "确认重启",
        "dialog.close": "关闭",
        "config.title": "配置重启命令",
        "config.commandLabel": "自定义重启命令",
        "config.commandHint": "留空使用默认命令（systemctl --user restart deepseek-harness-web.service）；填写的命令会在延迟后执行，支持任意 shell 语法（如 sudo systemctl restart dsh-web.service）",
        "config.delayLabel": "重启延迟（秒）",
        "config.delayHint": "0-120；留空保持默认",
        "config.preview": "预览命令",
        "config.previewLabel": "将执行的命令",
        "config.reset": "恢复默认",
        "config.save": "保存",
        "config.error.command": "命令过长（最多 2000 字符）",
        "config.error.delay": "延迟需为 0-120 的整数秒",
        "config.error.preview": "未返回命令",
        "config.persistHint": "保存后写入本机配置文件，重启 dsh web 后依然生效",
      },
      en: {
        "action.label": "Restart web service",
        "action.pending": "Restarting…",
        "action.done": "Restarted, reloading…",
        "action.error": "Restart failed, click to retry",
        "dialog.title": "Restart web service",
        "dialog.description": "This restarts the local dsh web service. The page disconnects briefly, then reconnects and reloads automatically once the service is back.",
        "dialog.cancel": "Cancel",
        "dialog.confirm": "Restart",
        "dialog.close": "Close",
        "config.title": "Configure restart command",
        "config.commandLabel": "Custom restart command",
        "config.commandHint": "Leave empty to use the default (systemctl --user restart deepseek-harness-web.service); the command runs after the delay and accepts any shell syntax (e.g. sudo systemctl restart dsh-web.service)",
        "config.delayLabel": "Restart delay (seconds)",
        "config.delayHint": "0-120; leave empty to keep the default",
        "config.preview": "Preview command",
        "config.previewLabel": "Command that will run",
        "config.reset": "Reset to defaults",
        "config.save": "Save",
        "config.error.command": "Command is too long (max 2000 characters)",
        "config.error.delay": "Delay must be an integer between 0 and 120",
        "config.error.preview": "No command returned",
        "config.persistHint": "Saved settings are written to a local file and survive dsh web restarts",
      },
    };

    /** Button copy per phase; unknown phases fall back to the idle label. */
    const LABEL_KEYS = {
      idle: "action.label",
      pending: "action.pending",
      done: "action.done",
      error: "action.error",
    };

    const styleSheet = [
      /* Footer action — icon + text row in the wide sidebar, icon-only in the rail. */
      ".dswrsAction{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;gap:8px;",
      "border:0;padding:6px;background:transparent;color:var(--dsw-alias-label-secondary);",
      "border-radius:var(--dsw-radius-sm);cursor:pointer;line-height:1;font:inherit;font-size:13px;",
      "min-width:0;text-align:left}",
      ".dswrsAction[data-wide=true]{width:100%;height:32px;padding:0 8px;justify-content:flex-start;margin-bottom:2px}",
      ".dswrsAction[data-wide=false]{width:36px;height:36px;border-radius:var(--dsw-radius-md)}",
      ".dswrsLabel{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".dswrsFailure{box-sizing:border-box;width:100%;max-width:220px;padding:2px 0 4px;overflow-wrap:anywhere;",
      "font-size:11px;line-height:14px;color:var(--dsw-alias-state-error-primary)}",
      ".dswrsAction:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
      ".dswrsAction:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
      ".dswrsAction:disabled{cursor:progress;opacity:.6}",
      ".dswrsAction[data-phase=error]{color:var(--dsw-alias-state-error-primary)}",
      ".dswrsGlyph{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px}",
      ".dswrsAction[data-phase=pending] .dswrsGlyph{animation:dswrsSpin 1s linear infinite}",
      "@keyframes dswrsSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}",
      "@media (prefers-reduced-motion:reduce){.dswrsAction[data-phase=pending] .dswrsGlyph{animation:none}}",
      /* Modal — markup and metrics copied from the shipped Modal primitive. */
      ".dswrsRoot{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;",
      "padding:24px;pointer-events:auto}",
      ".dswrsMask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,var(--dsw-alias-bg-layer-2));",
      "backdrop-filter:var(--dsw-mask-blur);animation:dswrsFade var(--ds-transition-duration) var(--ds-ease-in-out)}",
      ".dswrsDialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;",
      "width:min(380px,100%);padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel);",
      "background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent);",
      "animation:dswrsFade var(--ds-transition-duration) var(--ds-ease-in-out)}",
      ".dswrsDialog:focus{outline:none}",
      ".dswrsContent{display:flex;flex-direction:column;width:100%}",
      ".dswrsHeader{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 14px 12px 24px}",
      ".dswrsTitle{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}",
      ".dswrsClose{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;",
      "border:none;border-radius:var(--dsw-radius-sm);background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary)}",
      ".dswrsClose:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".dswrsClose:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
      ".dswrsDescription{margin:0;padding:0 24px;font-size:14px;line-height:22px;font-weight:400;",
      "color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}",
      ".dswrsFooter{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 24px}",
      ".dswrsButton{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;",
      "border:none;border-radius:var(--dsw-radius-md);cursor:pointer;font:inherit;font-size:14px;line-height:22px;",
      "height:36px;padding:0 14px;color:var(--dsw-alias-label-primary);background:transparent}",
      ".dswrsButton:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
      ".dswrsButtonSecondary{border:.5px solid transparent;",
      "box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsh-button-outline-color,var(--dsw-alias-border-l3))}",
      ".dswrsButtonSecondary:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".dswrsButtonPrimary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}",
      ".dswrsButtonPrimary:hover{background:var(--dsw-alias-button-primary-hover)}",
      "@keyframes dswrsFade{from{opacity:0}to{opacity:1}}",
      "@media (prefers-reduced-motion:reduce){.dswrsRoot .dswrsMask,.dswrsRoot .dswrsDialog{animation:none}}",
      /* Config entry — a gear that appears beside the action on hover/focus. */
      ".dswrsWrap{position:relative;display:flex;align-items:center;width:100%}",
      ".dswrsWrap[data-wide=false]{width:auto}",
      ".dswrsConfig{position:absolute;right:4px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:center;",
      "width:20px;height:20px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;",
      "color:var(--dsw-alias-label-secondary);cursor:pointer;opacity:0;pointer-events:none}",
      ".dswrsWrap:hover .dswrsConfig,.dswrsWrap:focus-within .dswrsConfig{opacity:1;pointer-events:auto}",
      ".dswrsConfig:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".dswrsConfig:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}",
      ".dswrsWrap[data-wide=false] .dswrsConfig{right:1px;bottom:1px;top:auto;transform:none;width:15px;height:15px;border-radius:50%}",
      /* Config dialog — form fields and the command preview. */
      ".dswrsForm{display:flex;flex-direction:column;gap:14px;padding:0 24px}",
      ".dswrsField{display:flex;flex-direction:column;gap:5px}",
      ".dswrsFieldLabel{font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
      ".dswrsInput{box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l3);",
      "border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}",
      ".dswrsInput:focus{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}",
      ".dswrsHint{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}",
      ".dswrsError{font-size:12px;line-height:16px;color:var(--dsw-alias-state-error-primary)}",
      ".dswrsPersistHint{margin-top:2px;opacity:.85}",
      ".dswrsPreview{margin-top:2px}.dswrsPreview .dswrsButton{align-self:flex-start}",
      ".dswrsCode{box-sizing:border-box;margin:8px 0 0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3);",
      "border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);",
      "font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px;",
      "overflow-wrap:anywhere;max-height:120px;overflow:auto}",
      ".dswrsFooterGap{height:4px}",
    ].join("");

    /**
     * Restart glyph: a circular arrow with a leading gap.
     * @returns {object} React element.
     */
    function Glyph() {
      return h(
        "span",
        { className: "dswrsGlyph", "aria-hidden": true },
        h(
          "svg",
          {
            viewBox: "0 0 24 24",
            width: 16,
            height: 16,
            fill: "none",
            stroke: "currentColor",
            strokeWidth: 2,
            strokeLinecap: "round",
            strokeLinejoin: "round",
            style: { display: "block" },
          },
          h("path", { d: "M20.5 12a8.5 8.5 0 1 1-2.6-6.1" }),
          h("polyline", { points: "20.5 3.5 20.5 9 15 9" }),
        ),
      );
    }

    /**
     * Close glyph for the dialog header.
     * @returns {object} React element.
     */
    function CloseGlyph() {
      return h(
        "svg",
        {
          viewBox: "0 0 16 16",
          width: 14,
          height: 14,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.6,
          strokeLinecap: "round",
          "aria-hidden": true,
        },
        h("path", { d: "M3.5 3.5l9 9M12.5 3.5l-9 9" }),
      );
    }

    /**
     * Settings glyph (feather "settings"): a cog with a centre dot.
     * @returns {object} React element.
     */
    function CogGlyph() {
      return h(
        "span",
        { className: "dswrsCogGlyph", "aria-hidden": true },
        h(
          "svg",
          {
            viewBox: "0 0 24 24",
            width: 14,
            height: 14,
            fill: "none",
            stroke: "currentColor",
            strokeWidth: 2,
            strokeLinecap: "round",
            strokeLinejoin: "round",
          },
          h("circle", { cx: 12, cy: 12, r: 3 }),
          h("path", {
            d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
          }),
        ),
      );
    }

    /**
     * Request one action from the Host route.
     * @param {Record<string, string>} query - search parameters.
     * @returns {Promise<object>} parsed JSON payload; rejects on non-2xx.
     */
    async function request(query) {
      const url = new URL(ROUTE, document.baseURI);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const response = await fetch(url.href, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload?.error ?? `HTTP ${response.status}`);
      }
      return payload;
    }

    /**
     * Confirmation dialog, mirroring the shipped Modal primitive: fixed overlay,
     * centred panel, initial focus on the safe action, Escape and mask dismissal,
     * and a two-stop Tab cycle.
     * @param {{ t: Function, onCancel: Function, onConfirm: Function }} props - dialog inputs.
     * @returns {object|null} React element.
     */
    function RestartDialog(props) {
      const t = props.t;
      const dialogRef = React.useRef(null);
      const cancelRef = React.useRef(null);

      React.useEffect(() => {
        if (cancelRef.current !== null) cancelRef.current.focus();
      }, []);

      const onKeyDown = (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          props.onCancel();
          return;
        }
        if (event.key !== "Tab") return;
        const root = dialogRef.current;
        if (root === null) return;
        const focusable = root.querySelectorAll("button:not([disabled])");
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !root.contains(active)) {
            event.preventDefault();
            last.focus();
          }
          return;
        }
        if (active === last || !root.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      };

      const overlay = h(
        "div",
        {
          className: "dswrsRoot",
          onKeyDown,
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) props.onCancel();
          },
        },
        h("div", {
          className: "dswrsMask",
          "aria-hidden": true,
          onMouseDown: props.onCancel,
        }),
        h(
          "div",
          {
            ref: dialogRef,
            className: "dswrsDialog",
            role: "dialog",
            "aria-modal": "true",
            "aria-labelledby": TITLE_ID,
            tabIndex: -1,
          },
          h(
            "div",
            { className: "dswrsContent" },
            h(
              "div",
              { className: "dswrsHeader" },
              h("h2", { className: "dswrsTitle", id: TITLE_ID }, t("dialog.title")),
              h(
                "button",
                {
                  type: "button",
                  className: "dswrsClose",
                  "aria-label": t("dialog.close"),
                  onClick: props.onCancel,
                },
                h(CloseGlyph),
              ),
            ),
            h(
              "p",
              { className: "dswrsDescription" },
              t("dialog.description"),
            ),
          ),
          h(
            "div",
            { className: "dswrsFooter" },
            h(
              "button",
              {
                ref: cancelRef,
                type: "button",
                className: "dswrsButton dswrsButtonSecondary",
                onClick: props.onCancel,
              },
              t("dialog.cancel"),
            ),
            h(
              "button",
              {
                type: "button",
                className: "dswrsButton dswrsButtonPrimary",
                onClick: props.onConfirm,
              },
              t("dialog.confirm"),
            ),
          ),
        ),
      );

      return createPortal === null ? overlay : createPortal(overlay, document.body);
    }

    /**
     * Full page reload after the restarted server has answered: the reconnect
     * itself only restores the transport, a reload also refreshes the client
     * bundles and in-page state that the restart made stale.
     * @returns {void}
     */
    function reloadPage() {
      window.location.reload();
    }

    /** Host process that currently serves this page; null until the first answer. */
    let servedBy = null;
    /** True once this page has scheduled the reload that follows a restart. */
    let reloadScheduled = false;

    /**
     * Align the page with the Host process that answers it: remember the first
     * answering process and reload once when a later one differs. A transport
     * reconnect alone keeps the instance id, so mere network blips never reload.
     * The comparison runs at startup and on every established connection
     * generation, which makes the reload independent of how the restart was
     * triggered — the sidebar dialog, the restart_dsh_web tool, or a manual
     * `systemctl --user restart`.
     * @returns {Promise<void>} resolves after the comparison.
     */
    async function reconcileInstance() {
      try {
        const status = await request({ action: "status" });
        const current = status?.instanceId;
        if (typeof current !== "string" || current.length === 0) return;
        if (servedBy === null) {
          servedBy = current;
          return;
        }
        if (servedBy === current || reloadScheduled) return;
        /* A new process answered: this page's bundles and in-page caches belong
           to the previous one, so refresh it once. The timer is deliberately
           not tied to a component lifetime, and repeated generations in flight
           stay harmless because the flag only lets one reload through. */
        servedBy = current;
        reloadScheduled = true;
        setTimeout(reloadPage, RELOAD_DELAY_MS);
      } catch (error) {
        /* The unit is still down or rebooting; the next generation retries. */
      }
    }

    /** Max length of a user-supplied restart command (mirrors index.js). */
    const MAX_COMMAND_LENGTH = 2000;
    const MAX_DELAY_SECONDS = 120;
    const DEFAULT_DELAY_SECONDS = 2;
    /** Title element id shared by the config dialog's aria-labelledby. */
    const CONFIG_TITLE_ID = "dswrsConfigTitle";

    /**
     * Configuration dialog for the restart command: a free-form command and a
     * delay, plus a read-only preview of the exact systemd-run invocation a
     * restart would run. Values are written to the Host as a runtime override
     * (applies to the next restart until reset); an empty command falls back to
     * the configured default, an empty delay keeps the default.
     * @param {{ t: Function, defaults: {command: string, delaySeconds: number}|null, onClose: Function }} props - dialog inputs.
     * @returns {object|null} React element.
     */
    function ConfigDialog(props) {
      const t = props.t;
      const dialogRef = React.useRef(null);
      const commandRef = React.useRef(null);
      const [command, setCommand] = React.useState(props.defaults?.command ?? "");
      const [delay, setDelay] = React.useState(String(props.defaults?.delaySeconds ?? DEFAULT_DELAY_SECONDS));
      const [preview, setPreview] = React.useState(null);
      const [previewError, setPreviewError] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [saving, setSaving] = React.useState(false);

      React.useEffect(() => {
        if (commandRef.current !== null) commandRef.current.focus();
      }, []);

      if (props.defaults === null) return null;

      const delayNumber = delay.trim() === "" ? NaN : Number(delay.trim());
      const delayValid = delay.trim() !== "" && Number.isInteger(delayNumber)
        && delayNumber >= 0 && delayNumber <= MAX_DELAY_SECONDS;

      const clearPreview = () => {
        setPreview(null);
        setPreviewError(null);
        setError(null);
      };

      const onKeyDown = (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          props.onClose();
          return;
        }
        if (event.key !== "Tab") return;
        const root = dialogRef.current;
        if (root === null) return;
        const focusable = root.querySelectorAll("button:not([disabled]),input:not([disabled])");
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !root.contains(active)) {
            event.preventDefault();
            last.focus();
          }
          return;
        }
        if (active === last || !root.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      };

      /** Request a dry-run preview of the command with the entered values. */
      const onPreview = async () => {
        setPreview(null);
        setPreviewError(null);
        const params = { action: "schedule", dryRun: "1" };
        const trimmedCommand = command.trim();
        if (trimmedCommand !== "") params.command = trimmedCommand;
        if (delayValid) params.delaySeconds = String(delayNumber);
        try {
          const result = await request(params);
          const previewCommand = result?.command;
          if (typeof previewCommand === "string") setPreview(previewCommand);
          else if (Array.isArray(previewCommand)) setPreview(previewCommand.join(" "));
          else setPreviewError(t("config.error.preview"));
        } catch (err) {
          setPreviewError(err?.message ?? String(err));
        }
      };

      /** Persist the entered values as a runtime override, then close. */
      const onSave = async () => {
        const trimmedCommand = command.trim();
        if (trimmedCommand.length > MAX_COMMAND_LENGTH) {
          setError(t("config.error.command"));
          return;
        }
        if (delay.trim() !== "" && !delayValid) {
          setError(t("config.error.delay"));
          return;
        }
        setSaving(true);
        setError(null);
        try {
          await request({
            action: "configure",
            command: trimmedCommand,
            delaySeconds: delay.trim() === "" ? "" : String(delayNumber),
          });
          props.onClose();
        } catch (err) {
          setError(err?.message ?? String(err));
          setSaving(false);
        }
      };

      /** Clear the runtime override entirely, then close. */
      const onReset = async () => {
        setSaving(true);
        setError(null);
        try {
          await request({ action: "configure", clear: "1" });
          props.onClose();
        } catch (err) {
          setError(err?.message ?? String(err));
          setSaving(false);
        }
      };

      const overlay = h(
        "div",
        {
          className: "dswrsRoot",
          onKeyDown,
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) props.onClose();
          },
        },
        h("div", {
          className: "dswrsMask",
          "aria-hidden": true,
          onMouseDown: props.onClose,
        }),
        h(
          "div",
          {
            ref: dialogRef,
            className: "dswrsDialog",
            role: "dialog",
            "aria-modal": "true",
            "aria-labelledby": CONFIG_TITLE_ID,
            tabIndex: -1,
          },
          h(
            "div",
            { className: "dswrsContent" },
            h(
              "div",
              { className: "dswrsHeader" },
              h("h2", { className: "dswrsTitle", id: CONFIG_TITLE_ID }, t("config.title")),
              h(
                "button",
                {
                  type: "button",
                  className: "dswrsClose",
                  "aria-label": t("dialog.close"),
                  onClick: props.onClose,
                },
                h(CloseGlyph),
              ),
            ),
            h(
              "div",
              { className: "dswrsForm" },
              h(
                "div",
                { className: "dswrsField" },
                h("label", { className: "dswrsFieldLabel", htmlFor: "dswrsCommand" }, t("config.commandLabel")),
                h("input", {
                  id: "dswrsCommand",
                  ref: commandRef,
                  type: "text",
                  className: "dswrsInput",
                  value: command,
                  spellCheck: false,
                  onChange: (event) => {
                    setCommand(event.target.value);
                    clearPreview();
                  },
                }),
                h("span", { className: "dswrsHint" }, t("config.commandHint")),
              ),
              h(
                "div",
                { className: "dswrsField" },
                h("label", { className: "dswrsFieldLabel", htmlFor: "dswrsDelay" }, t("config.delayLabel")),
                h("input", {
                  id: "dswrsDelay",
                  type: "number",
                  min: 0,
                  max: MAX_DELAY_SECONDS,
                  step: 1,
                  className: "dswrsInput",
                  value: delay,
                  onChange: (event) => {
                    setDelay(event.target.value);
                    clearPreview();
                  },
                }),
                h("span", { className: "dswrsHint" }, t("config.delayHint")),
              ),
              h(
                "div",
                { className: "dswrsField dswrsPreview" },
                h(
                  "button",
                  { type: "button", className: "dswrsButton dswrsButtonSecondary", onClick: onPreview },
                  t("config.preview"),
                ),
                preview !== null
                  ? h(
                      "div",
                      null,
                      h("span", { className: "dswrsFieldLabel" }, t("config.previewLabel")),
                      h("pre", { className: "dswrsCode" }, preview),
                    )
                  : null,
                previewError !== null ? h("span", { className: "dswrsError" }, previewError) : null,
              ),
              error !== null ? h("span", { className: "dswrsError" }, error) : null,
              h("span", { className: "dswrsHint dswrsPersistHint" }, t("config.persistHint")),
            ),
            h(
              "div",
              { className: "dswrsFooter" },
              h(
                "button",
                { type: "button", className: "dswrsButton dswrsButtonSecondary", disabled: saving, onClick: onReset },
                t("config.reset"),
              ),
              h(
                "button",
                { type: "button", className: "dswrsButton dswrsButtonSecondary", onClick: props.onClose },
                t("dialog.cancel"),
              ),
              h(
                "button",
                { type: "button", className: "dswrsButton dswrsButtonPrimary", disabled: saving, onClick: onSave },
                t("config.save"),
              ),
            ),
          ),
        ),
      );

      return createPortal === null ? overlay : createPortal(overlay, document.body);
    }

    /**
     * Sidebar footer action: a labelled button (icon-only in the collapsed
     * rail) that opens a confirmation dialog; confirming schedules the restart
     * and polls the Host route until the process identity changes. Once the new
     * process answers, the page reloads so the client picks up fresh bundles.
     * @param {{ wide?: boolean, t: (key: string) => string }} props - slot props and bound translator.
     * @returns {object} React element.
     */
    function RestartAction(props) {
      const t = props.t;
      const wide = props.wide !== false;
      const [phase, setPhase] = React.useState("idle");
      const [open, setOpen] = React.useState(false);
      const [configOpen, setConfigOpen] = React.useState(false);
      /** Effective command/delay read from the Host when the config dialog opens. */
      const [configDefaults, setConfigDefaults] = React.useState(null);
      /** Real failure reason from the Host route, shown under the action. */
      const [failure, setFailure] = React.useState(null);
      const pollTimer = React.useRef(null);
      const triggerRef = React.useRef(null);
      /** Instance id of the process that accepted the schedule request. */
      const baseline = React.useRef(null);

      const clearPolling = () => {
        if (pollTimer.current !== null) {
          clearTimeout(pollTimer.current);
          pollTimer.current = null;
        }
      };

      React.useEffect(() => clearPolling, []);

      const closeDialog = () => {
        setOpen(false);
        if (triggerRef.current !== null) triggerRef.current.focus();
      };

      /** Open the config dialog, prefilling it with the effective settings. */
      const openConfig = async () => {
        let defaults = { command: "", delaySeconds: DEFAULT_DELAY_SECONDS };
        try {
          const status = await request({ action: "status" });
          const effective = status?.effective ?? {};
          defaults = {
            command: effective.command ?? status?.config?.command ?? "",
            delaySeconds: effective.delaySeconds ?? status?.config?.delaySeconds ?? DEFAULT_DELAY_SECONDS,
          };
        } catch {
          /* Host unreachable: open with the plugin defaults. */
        }
        setConfigDefaults(defaults);
        setConfigOpen(true);
      };

      const closeConfig = () => {
        setConfigOpen(false);
        if (triggerRef.current !== null) triggerRef.current.focus();
      };

      /**
       * Poll until the answering process is a different generation, then show
       * the "restarted" state briefly and reload the page; a fetch failure
       * simply means the server is still down.
       * @returns {void}
       */
      const startPolling = () => {
        const deadline = Date.now() + POLL_TIMEOUT_MS;
        const tick = async () => {
          pollTimer.current = null;
          try {
            const status = await request({ action: "status" });
            const current = status?.instanceId;
            if (typeof current === "string" && baseline.current !== null && current !== baseline.current) {
              setPhase("done");
              /* Deliberately not tied to this component: the reload must also
                 happen when the sidebar remounts while the connection recovers. */
              setTimeout(reloadPage, RELOAD_DELAY_MS);
              return;
            }
            if (typeof current === "string" && baseline.current === null) baseline.current = current;
          } catch (error) {
            /* The unit is down or the listener is not back yet; keep polling. */
          }
          if (Date.now() > deadline) {
            setPhase("error");
            return;
          }
          pollTimer.current = setTimeout(tick, POLL_INTERVAL_MS);
        };
        void tick();
      };

      /**
       * Schedule the restart and remember which process accepted it.
       * @returns {Promise<void>} resolves after the poll loop starts.
       */
      const scheduleRestart = async () => {
        setFailure(null);
        setPhase("pending");
        try {
          const result = await request({ action: "schedule" });
          if (typeof result?.instanceId === "string") baseline.current = result.instanceId;
          startPolling();
        } catch (error) {
          clearPolling();
          setPhase("error");
          setFailure(error?.message ?? String(error));
        }
      };

      const onConfirm = () => {
        setOpen(false);
        void scheduleRestart();
      };

      const onTrigger = () => {
        if (phase === "pending") return;
        setOpen(true);
      };

      const label = t(LABEL_KEYS[phase] ?? "action.label");
      const spinning = phase === "pending";

      return h(
        React.Fragment,
        null,
        h("style", null, styleSheet),
        h(
          "div",
          { className: "dswrsWrap", "data-wide": wide ? "true" : "false" },
          h(
            "button",
            {
              ref: triggerRef,
              type: "button",
              className: "dswrsAction",
              "data-phase": phase,
              "data-wide": wide ? "true" : "false",
              title: label,
              "aria-label": wide ? undefined : label,
              "aria-haspopup": "dialog",
              "aria-live": phase === "error" ? "polite" : undefined,
              disabled: spinning,
              onClick: onTrigger,
            },
            h(Glyph),
            wide ? h("span", { className: "dswrsLabel" }, label) : null,
          ),
          h(
            "button",
            {
              type: "button",
              className: "dswrsConfig",
              title: t("config.title"),
              "aria-label": t("config.title"),
              onClick: (event) => {
                event.stopPropagation();
                openConfig();
              },
            },
            h(CogGlyph),
          ),
        ),
        phase === "error" && failure !== null
          ? h(
              "div",
              {
                className: "dswrsFailure",
                role: "alert",
                title: failure,
              },
              failure,
            )
          : null,
        open
          ? h(RestartDialog, {
              t,
              onCancel: closeDialog,
              onConfirm,
            })
          : null,
        configOpen
          ? h(ConfigDialog, { t, defaults: configDefaults, onClose: closeConfig })
          : null,
      );
    }

    return {
      inject: ["slots", "locale"],
      /**
       * Register the locale dictionaries and the footer action.
       * @param {object} ctx - client plugin context.
       * @returns {void}
       */
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        ctx.effect(
          () => ctx.locale.register(NS, dictionaries),
          "dsh-web-restart: locale dictionaries",
        );
        ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register(
          {
            name: "sidebar.footer.action",
            id: "dsh-web-restart",
            order: 20,
            label: () => t("action.label"),
          },
          (slotProps) => h(RestartAction, { ...slotProps, t }),
        ));
        /* Every established generation is a chance to notice that the page is
           now served by a restarted Host; the startup call records the process
           identity even when the first generation predates this listener. */
        ctx.on("connection/reset", () => {
          void reconcileInstance();
        });
        void reconcileInstance();
      },
    };
  },
});
