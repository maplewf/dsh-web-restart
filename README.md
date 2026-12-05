# dsh-web-restart

> 🌐 **中文** | [English](README.en.md)

在 DeepSeek Harness Web 侧边栏底部添加一个「重启 Web 服务」按钮，用于重启本机正在运行的
`dsh web` 服务（默认命令为 `systemctl --user restart deepseek-harness-web.service`）。

## 行为

- 侧边栏底部是「图标 + 文字」按钮（宽栏一整行、高 32px，显示「重启 Web 服务」；
  收起栏为 36×36 纯图标），点击弹出确认对话框
  （标题、说明、取消/确认；Esc、遮罩、关闭按钮均可取消；默认聚焦「取消」）。
- 确认后向 Host 路由 `GET /api/dsh-web-restart?action=schedule` 发起请求，Host 用一条
  `systemd-run --collect --on-active=<delay> sh -c <command>` 瞬时计时器调度重启，
  随后按钮进入「正在重启…」（图标旋转）。命令通过 `sh -c` 执行，支持任意 shell 语法。
- 客户端每秒轮询 `?action=status`，比较 Host 进程实例 ID；实例 ID 变化说明新进程已接管，
  按钮短暂显示「已重启，正在刷新…」，约 1 秒后执行 `location.reload()` 刷新整个页面，
  以刷新客户端插件 bundle 与页面内状态。**注意**：重启前未提交的页面内输入会随刷新丢失。
- 页面在启动时以及每次连接建立（`connection/reset`）时都会比对一次 Host 进程实例 ID：
  只要页面被一个新进程接管，就自动刷新一次。因此用 `restart_dsh_web` 工具或手动
  `systemctl restart` 触发的重启同样会刷新页面；单纯断网重连（实例 ID 不变）不会刷新。
- 重启由 systemd 在 `dsh web` 进程所在 cgroup 之外调度，因此不会被 `KillMode=control-group`
  一起杀掉；延迟（默认 2 秒）保证 JSON 响应先送达浏览器。
- 鼠标移到重启按钮上时，按钮右上角浮现一个「配置」图标（收起栏则出现在左下角）；
  点击可在对话框中指定**自定义重启命令**（如 `sudo systemctl restart dsh-web.service`）、
  延迟秒数，并可预览将执行的完整 `systemd-run` 命令。保存后写入 **运行时覆盖**，并持久化
  到 DSH home 下的 `storages/dsh-web-restart/config.json`，重启 dsh web 后依然生效；
  点击「恢复默认」或调用 `action=configure&clear=1` 可立即清除。
- 命令为空时使用默认命令 `systemctl --user restart deepseek-harness-web.service`。
  计时器运行在哪个 systemd 管理器（用户级 `--user` 或系统级）由插件自动探测：先探测
  `systemctl --user` 是否可用，不可用时改用系统管理器并在进程非 root 时自动以
  `sudo -n` 前缀调度（需本机已配置免密 sudo；测试 `sudo -n true` 通过即可）。
- 重启失败时，按钮下方会显示失败的真实原因，便于排查。

## 配置（cordis.patch.yml 行 config）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `command` | `""` | 自定义重启命令；留空使用默认命令 |
| `delaySeconds` | `2` | 调度延迟（0-120 秒） |
| `tool` | `true` | 是否注册 `restart_dsh_web` 智能体工具 |

## 路由

`/api/dsh-web-restart`（GET，查询参数）

- `action=status`：返回 `instanceId`、`pid`、`config`/`override`/`effective`（配置默认值、
  运行时覆盖、生效值）、`command`、待执行的重启。
- `action=schedule[&delaySeconds=N][&command=CMD][&dryRun=1]`：
  调度一次重启（按生效配置；`command` 为本次调用临时覆盖，不持久化）；
  `dryRun=1` 只回显将要执行的命令。
- `action=configure[&command=CMD|&delaySeconds=N|&clear=1]`：
  设置运行时覆盖并持久化到 `storages/dsh-web-restart/config.json`（下次启动自动加载）。
  字段缺省=保持当前值，空串=该字段重置为配置默认值，非法值返回 400；
  `clear=1` 清除整个覆盖。保存失败（如 DSH home 不可写）返回 500。
- `action=cancel`：取消尚未触发的计时器。

## 说明

该操作会中断所有正在运行的会话（包括当前页面）；服务恢复后页面会自动重连，并随后自动刷新一次。
