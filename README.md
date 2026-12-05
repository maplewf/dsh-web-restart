# dsh-web-restart

> 🌐 **中文** | [English](README.en.md)

在 DeepSeek Harness Web 侧边栏底部添加一个「重启 Web 服务」按钮，用于重启本机正在运行的
`dsh web` systemd 用户服务（默认 `deepseek-harness-web.service`）。

## 行为

- 侧边栏底部是「图标 + 文字」按钮（宽栏一整行、高 32px，显示「重启 Web 服务」；
  收起栏为 36×36 纯图标），点击弹出确认对话框
  （标题、说明、取消/确认；Esc、遮罩、关闭按钮均可取消；默认聚焦「取消」）。
- 确认后向 Host 路由 `GET /api/dsh-web-restart?action=schedule` 发起请求，Host 用一条
  `systemd-run --user --collect --on-active=<delay> systemctl --user restart <unit>`
  瞬时计时器调度重启，随后按钮进入「正在重启…」（图标旋转）。
- 客户端每秒轮询 `?action=status`，比较 Host 进程实例 ID；实例 ID 变化说明新进程已接管，
  按钮短暂显示「已重启，正在刷新…」，约 1 秒后执行 `location.reload()` 刷新整个页面，
  以刷新客户端插件 bundle 与页面内状态。**注意**：重启前未提交的页面内输入会随刷新丢失。
- 页面在启动时以及每次连接建立（`connection/reset`）时都会比对一次 Host 进程实例 ID：
  只要页面被一个新进程接管，就自动刷新一次。因此用 `restart_dsh_web` 工具或手动
  `systemctl --user restart` 触发的重启同样会刷新页面；单纯断网重连（实例 ID 不变）不会刷新。
- 重启由 systemd 在 `dsh web` 进程所在 cgroup 之外调度，因此不会被 `KillMode=control-group`
  一起杀掉；延迟（默认 2 秒）保证 JSON 响应先送达浏览器。
- 鼠标移到重启按钮上时，按钮右上角浮现一个「配置」图标（收起栏则出现在左下角）；
  点击可在对话框中指定重启命令：**systemd 层级（用户级/系统级）**、目标 systemd 单元、
  延迟秒数，并可预览将执行的完整 `systemd-run` 命令。保存后写入 **运行时覆盖**，并持久化
  到 DSH home 下的 `storages/dsh-web-restart/config.json`，重启 dsh web 后依然生效；
  点击「恢复默认」或调用 `action=configure&clear=1` 可立即清除。打开确认对话框时，目标
  单元会显示当前生效值（配置默认值或运行时覆盖）。
- 重启失败时，按钮下方会显示失败的真实原因（如单元不存在、权限不足），便于排查。
  若目标单元在配置的层级下找不到、但在另一层级存在（例如服务实际是系统级而配置为
  用户级），会提示把「systemd 层级」改为对应的层级后再重试。
- systemd 层级决定命令使用哪个 systemd 管理器：`user`（默认，加 `--user`，操作本用户的
  服务）或 `system`（不加 `--user`，操作系统级服务）。系统级通常需要权限：`elevate` 为
  `auto`（默认）时，若进程不是 root，命令会自动以 `sudo -n` 提权（需本机已配置免密
  sudo；测试 `sudo -n true` 通过即可）；若使用 polkit 已授权则设 `elevate=none`，需要
  强制 sudo 则设 `elevate=sudo`。单元存在性检查与「取消重启」也跟随同一层级与提权方式。

## 配置（cordis.patch.yml 行 config）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `unit` | `deepseek-harness-web.service` | 要重启的 systemd 单元 |
| `delaySeconds` | `2` | 调度延迟（0-120 秒） |
| `scope` | `user` | systemd 层级：`user`（--user）或 `system`（系统级） |
| `elevate` | `auto` | 系统级命令的提权方式：`auto`（非 root 时自动 `sudo -n`）、`none`、`sudo` |
| `tool` | `true` | 是否注册 `restart_dsh_web` 智能体工具 |

## 路由

`/api/dsh-web-restart`（GET，查询参数）

- `action=status`：返回 `instanceId`、`pid`、`config`/`override`/`effective`（配置默认值、
  运行时覆盖、生效值，含 `scope`/`elevate`）、`unit`、待执行的重启。
- `action=schedule[&delaySeconds=N][&unit=NAME][&scope=user|system][&elevate=auto|none|sudo][&dryRun=1]`：
  调度一次重启（按生效配置；`unit`/`scope`/`elevate` 为本次调用临时覆盖，不持久化）；
  `dryRun=1` 只回显将要执行的命令。
- `action=configure[&unit=NAME|&delaySeconds=N|&scope=user|system|&elevate=auto|none|sudo|&clear=1]`：
  设置运行时覆盖并持久化到 `storages/dsh-web-restart/config.json`（下次启动自动加载）。
  字段缺省=保持当前值，空串=该字段重置为配置默认值，非法值返回 400；
  `clear=1` 清除整个覆盖。保存失败（如 DSH home 不可写）返回 500。
- `action=cancel`：取消尚未触发的计时器。

## 说明

该操作会中断所有正在运行的会话（包括当前页面）；服务恢复后页面会自动重连，并随后自动刷新一次。
