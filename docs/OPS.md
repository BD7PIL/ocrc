# Operations Guide

> ocrc 运维手册：**这个仓库只做远程 openchamber 实例**——把整套 openchamber 装到远程 Linux
> 机器、起它、配对进桌面 app、同步配置与凭据。驾驶舱那一代（Telegram/Web 通道、工作流、日程、
> 技能、引擎级远程主机）已从仓库删除，会作为独立的 openchamber 扩展在别的项目里做。
> 架构见 [ARCHITECTURE.md](ARCHITECTURE.md)，产品边界见 [PRODUCT.md](PRODUCT.md)。

## 安装（控制端 CLI）

```bash
# 2.0 线目前是 alpha，发布在 next 通道；`latest` 仍是旧的 0.26.x 驾驶舱版，
# 0.27.0 起稳定线由统一发布流水线交付（见下面「统一发布」；生产当前关闭，冒烟车道已开供隔离演练）
npm i -g @bd7pil/ocrc@next   # 只用 Node 内建模块，零运行时依赖
ocrc remote list             # 看已登记的远程实例
ocrc remote add --host 192.0.2.10 --user user --ssh-auth key
```

要求：Node 20+。**控制端**是装了 openchamber 桌面 app 的那台机器（Win/Mac），**被控端**是
Linux x86_64（EL7 / glibc 2.17 是支持下限）。面板扩展的安装与升级见下面「装扩展」一节。
从源码跑：`npm install && npm run build`，CLI 入口 `node dist/cli/index.js`。

## 远程 openchamber 实例（2.0.0-alpha.13，「远程机器能力」）

在被控端跑一个 openchamber 实例，控制端只建转发并打开它——Add project 列的、中栏连的就是远程机器。
契约见 [PRODUCT 第零点十条](PRODUCT.md)，设计/证据见
[handoff/remote-instance-dev-and-test-plan.md](handoff/remote-instance-dev-and-test-plan.md)。

```bash
# 登记一台（生成 UI 密码，只落 ~/.ocrc/remote-instances.json 0600）
ocrc remote add --host 192.0.2.10 --user user

# 只读检查：连接/环境/引擎版本/安装步骤（不写远程机器）
ocrc remote plan user@192.0.2.10

# 装机：推运行时(node24-glibc217) + 引擎(opencode v2 锁定版本) + 应用(@openchamber/web)
# 控制端备件 → ssh stdin 推送 → 远程机器原子落位；远程机器**零联网命令**
ocrc remote apply user@192.0.2.10

# 起实例 + 转发 + 出网中继，然后打开 http://127.0.0.1:4610
# （缺备件会先自动推送：非交互要 --yes；--no-provision 只启动不备货）
ocrc remote up user@192.0.2.10 --open
```

| 操作 | 命令 | 说明 |
|---|---|---|
| 状态 | `ocrc remote status [id]` | 远程机器引擎**路径与版本**、隧道 pid/重连次数、中继端口，以及**联网方式**（`直连` / `经本机转发` + 策略与原因）。冷进程里 status 会先探一次——出口是"决定"，不是内存里的开关 |
| 出口策略 | `ocrc remote add … --egress auto\|relay\|direct` | `auto`（默认）探测远程机器：能自己出网就直连、不通才经控制端；`relay`/`direct` 强制。**有外网的远程机器不该被无脑拉进控制端**（2026-10-17 起为默认行为） |
| 访问范围 | `ocrc remote add … --bind loopback\|lan`、`ocrc remote set <id> --bind …`（0.11.1） | `loopback`（默认）实例只听远程机器 127.0.0.1——一切访问走 ssh 隧道/官方 relay，不对外暴露；`lan` 实例听 0.0.0.0，远程机器局域网可直连 `http://<远程机器IP>:<实例端口>`。**lan = 显式 opt-in 的暴露面：单因子 UI 密码、无 TLS**，只在可信内网用；plan 会连远程机器地址把暴露面一次说清。改动下次 up 生效 |
| LAN 直连链接 + 防火墙 | `ocrc remote laninfo <id>`、`ocrc remote pairlink <id> --lan <地址>`、面板配对卡每地址按钮（0.11.2） | 远程机器有多少个地址（`hostname -I` 全量）配对卡就列多少行（逐地址控制端实测徽章）；**选哪个地址永远是用户的按钮/参数，不自动挑**（0.11.1 的"第一段"猜测已废弃）。`--lan` 生成前先实测并放行 `地址:实例端口`：闭集探测 firewalld/ufw/none/unknown（polkit 拒绝记 unknown 不猜），只放行实例端口这一条规则；缺 sudo 回 `needsSudo`，面板收一次密码（`sudo -S` 走 ssh stdin，不进 argv/不落盘/不记住）、CLI 终端补一次不回显密码或 stdin 喂一行；修不动就不出链接。放行后的端口保持开放；不碰 ssh/22 |
| 官方 relay（配对远程访问） | 自动（无开关） | 实例是否担任 relay host 由 openchamber 自己管：`OPENCHAMBER_RELAY_HOST=off`（不被动 hosting）**只在「探测确认远程机器出不了网且没有出网代理」时注入**（0.11.1 条件化；此前无条件注入导致在线远程机器每次重拉 relay 全断——2026-10-24 事故，见 decisions）。面板「创建配对链接」/ app 里 enable relay 是显式动作，任何时候都能 force-claim |
| 装机方式 | `ocrc remote add … --provision push\|reuse` | `push`（默认）推控制端备件；`reuse` **一个字节都不推**，只检查运行时/应用/引擎并把引擎锁定到已装的那版，缺件就明确失败 |
| 认证档 | `ocrc remote add … --ssh-auth key\|password` | `key`（默认）用本机 `~/.ssh` 与 agent；`password` 经 askpass 喂密码并**禁用公钥**（否则带口令的私钥会先被试，报的错与密码无关）。密码只落 0600 档案、接口不回显；省略 `--ssh-password` 时从终端（不回显）或 stdin 读 |
| 日志 | `ocrc remote logs <id>` | 本端隧道/重连日志尾（受监督时同屏） |
| 凭据 | 实例卡「同步凭据」/ `bootstrap` 串的 sync-auth | **双写**（0.10.3）：① auth.json 整体写到远程机器 0600（服务全新库的首次迁移）；② 控制端 type=api 凭据经引擎 `POST /api/credential` 推入 **opencode v2 的真实存储（`~/.local/share/opencode/opencode.db` 的 credential 表）**——v2 只在全新 DB 初始化时读一次 auth.json，对已迁移的库只写 auth.json 无效（EL7 实证）。**热生效**：引擎运行时推送后立即生效，无需重启；引擎未运行则如实提示启动后再同步。远程机器自建凭据不删只报备。漂移可见：检查/同步自证时比对引擎真实凭据（远程机器就地指纹化，明文不出远程机器），不一致亮「凭据不一致」徽章；`ocrc remote status` 打「凭据」行 |
| 开关 | `ocrc remote switches <id> [--reconnect on\|off] [--restore on\|off] [--replay on\|off]` | 三个连接开关；**改完立刻对运行中的监督生效** |
| 启用/停用 | `ocrc remote set <id> --enabled true\|false`（终审R4#6） | `--enabled false` 即落盘生效（`set` 只接受闭集字段）；停用后 status 返回 `disabled`、不自动探测/恢复，probe 短路，面板主按钮变「已停用」，CLI/服务端 `plan`/`apply`/`upgrade`/`up` 拒绝并提示先 `set --enabled true`；重跑 `add` 不会撤销停用 |
| 出网 | `ocrc remote proxy <id> on\|off` / `relay-status <id>` / `proxy-log <file>` | 中继日志 `~/.ocrc/remote-relay.log` 记每次 CONNECT |
| 白名单 | `ocrc remote proxy <id> allow api.deepseek.com,openai.com` / `allow-clear` | 点边界后缀匹配；**空 = 只拒回环**。收紧后必须同时放行模型 provider 与引擎基础设施域名（`models.opencode.ai` 等），否则引擎能起不能用；改完要 `down`/`up` 重启中继 |
| 升级 | `ocrc remote upgrade <id> [--to <ver>]` | 目标 = **渠道最新已发布的 pack**（`ocrc-openchamber-pack-<semver>` 七资产齐全的最新 release；裁决见 decisions/2026-10-24）。`--to` 钉死指定版；渠道查不到/目标没包/已是目标都**不写任何东西**并说明原因。**引擎跟随渠道（裁决之二）**：升级同时把 OpenCode 升到 max(已装, npm `@opencode/cli-<target>` 最新)，只升不降；app 已最新但引擎落后时**只补引擎**并重启（不重装应用）；普通 apply 延续已装锁定版本不换版本。升级前在线的实例升级后自动重启装载新版。**旧版不保留（用户指令 2026-12-24）**：升级成功（apply 过 / 重启装载健康检查过）后**自动执行 prune** 清掉旧版本槽位（`--keep-old` 显式保留）；健康检查（重启后的 waitHealthy）通过之前没有任何步骤删旧版——检查不过时升级报失败并点名 `rollback`（旧槽位在，回退路仍在）。镜像/代理：`OCRC_PACK_API_BASE`（API）、`OCRC_PACK_BASE`（下载）、`OCRC_NPM_REGISTRY`（引擎 npm 源） |
| 回滚 | `ocrc remote rollback <id>`（计划 §2.4） | 升级健康检查不过时的回退路：远程机器 `openchamber/` 保留的旧版本目录里挑**严格低于当前锁定版本的最高版**、验证那棵树能自报版本，把锁定版本翻回去；升级前在线的实例自动重启装载并做健康检查。没有可回的旧版（或旧版本目录不完整/探测不到 CLI）时**明确报错、不动任何东西**（锁定版本与远程机器文件都不改）。注意：只回滚 app 版本目录；引擎保持升级后的锁定版本（引擎替换前的二进制按惯例留 `engine/opencode.ocrc-bak`，单份） |
| 清旧版本目录 | `ocrc remote prune <id> [--dry-run]`（计划 §2.4） | 升级后自动清尾的手动补刀（`--keep-old` 升级、或多版并存时回收磁盘）：删 `openchamber/` 里**版本形状**的旧版本目录，**在跑版本本身与其同版修复备份（`<版本>.ocrc-bak`）永远不动**，认不出的名字一律不碰。`--dry-run` 只报会删什么、什么都不删。运行时/引擎/`.staging` 不在此命令范围内（`.staging` 由装机成功路径自动扫） |
| 一键 external | `ocrc remote connect <id> [--json] [--open]` | 桌面版 Remote Instances 要的地址/密码/端口一次给出；`--open` 直接开浏览器那档。桌面版 external 模式已实测可用（2.4.0 连自装 2.3.3）；列表由桌面外壳独占，**不自动写**（人工合并见下） |
| 停机 | `ocrc remote down <id>` | 停实例 + 撤转发（保留档案） |
| 删档 | `ocrc remote remove <id>` | 只删档案；远程机器 `~/.ocrc/remote` 不动（要清跑验收脚本 `--teardown --purge`） |
| 离线证明 | `ocrc remote offline-proof` / `trace-check <file>` | 结构性零联网断言 / strace 判读 |
| 预热备件 | `ocrc remote prepare [--app-version V]` | 只在控制端取件+打包（离线部署前预热缓存） |
| 一键接管 | `ocrc remote bootstrap <id> [--with-components] [--dry-run] [--yes]` | 把 记录 → plan → apply → sync-auth → sync-config → up → pairlink 串成一条。**只覆盖显式给出的字段**（`uiPassword`/端口/引擎锁定版本/既有密码保留）；`plan`/`apply`/`up` 失败即停（退出 1），`sync-auth`/`sync-config`/`pairlink` 失败只告警（退出 0）；非 TTY 必须显式 `--yes`，否则退出 2 |
| 监督 | `ocrc remote supervise` | 前台跑连接监督（无面板机器用）；面板宿主 `ocrc start` 里是同一份实现 |

> EL7 终端修复：`bash scripts/remote-node-pty-glibc217.sh <ssh-target> [--verify\|--rollback]`
> —— 按宿主 glibc 重建 node-pty（见「排障」最后一条）。

**HTTP 面**（面板/自动化）：`GET/POST /api/remote-instance`、`PATCH /api/remote-instance/:id`、
`:id/plan|apply|up|down|status|logs|url|delete`。`apply`/`upgrade` 要确认（`apply` 是
`confirm:true`，否则 409 + dryRun；`upgrade` 在面板走二次确认块，CLI 显式命令即确认）。
`op:job` 轮询带 `logTail`（操作台的日志流）。密码不回显（`hasUiPassword`）。

**面板 0.10.3 速览**：「检查更新」= plan 只读检查 + 升级入口（徽章「可升级 X」+「OpenCode 可升级 X」
→ 写盘确认，确认文案含「OpenCode 将跟随渠道到 X（只升不降）」→ 升级 job）；**凭据不一致亮 warning
徽章**（OpenCode 真实凭据比对结论；hint 说修法与「OpenCode 运行时立即生效」）；长操作运行时卡片内自动
展开**操作台**（阶段轨道 + 实时日志，失败自动展开、成功 3 秒收起成结果 chip）；版本行显示
`实测版（锁定版本 X）`——实测来自实例自报（`store.observed`，service 重启后仍可见）；「日志」打开
期间 5 秒自动轮询。视觉全部走宿主令牌（令牌表与规则见
[design/panel-tokens-2026-10-24.md](design/panel-tokens-2026-10-24.md)）。

**一条命令接管（bootstrap）**

```bash
# 新机器：一条命令登记 + 装机 + 同步 + 起实例 + 出配对链接
ocrc remote bootstrap --target user@192.0.2.10 --with-components --yes

# 已有档案：只补组件/重跑（记录里没被显式覆盖的字段全部保留）
ocrc remote bootstrap user@192.0.2.10 --with-components --dry-run   # 先看
ocrc remote bootstrap user@192.0.2.10 --with-components --yes       # 再做
```

- 顺序固定：`record → plan → apply → sync-auth → sync-config → up → pairlink`。
- 致命步骤：`plan`（不可达/引擎版本）、`apply`、`up`；失败即停，退出 1。
- 告警步骤：`sync-auth`（本机没有 `auth.json`）、`sync-config`（合并冲突）、`pairlink`（链接没生成）；
  打印 `WARN` 后继续，终态仍为 0。
- `--dry-run` 只做本地记录合并 + `plan`，不写远程机器；`--yes` 之外的非交互调用会被拒绝（退出 2）。
- 不碰远程机器已 adopt 的引擎：实例、运行时、引擎都在 `~/.ocrc` 下，v1 `:4096` 原样不动。
- 组件来源（§2.1）：`--component <dir|tgz|npm-spec>` 显式源，或 `--with-components`——读**控制端**
  `opencode.json(c)` 的 `plugins` 数组，逐条分类：带 `provision.json` 的带包安装（远程机器写**目录条目**）；
  npm 串不带则只同步条目、由远程机器引擎自装（远程机器不通网且不经中继时该插件不会出现）；本地路径不写入远程机器；
  git/URL 原样同步。取件失败对 `apply`/`prepare`/`bootstrap` 致命（点名条目序号与原文，兜底
  `--component <目录>` 不带旗标）；对 `config-diff`/`sync-config`/面板只提示、该条目原样不动。
  同包判定按 `nameOf`（npm 串去版本、scope 保留；目录条目取 `.ocrc/components/<n>`）——
  组件的 npm 串不再随配置同步到远程机器（目录条目替代），`reeve-tools`/`@other/reeve` 这类不同包不匹配、不删。
- **存活规则（§2.3）**：一个组件在远程机器只留**一条** `plugins` 条目，且是目录条目。前提是远程机器有该组件目录、
  或本次会安装它；成立时同包的其它形态（本地 npm 串、`{package, options}` 对象、本次生成的目录条目）都
  不单独成条，options 深合并进那条目录条目（远程机器独有的键保留、新来的同名键赢），远程机器那条原位存活；
  不成立（远程机器没有该目录）时本地 npm 串原样同步。**裸 sync**（不带 `--with-components`/`--component`）
  的组件名从远程机器 `plugins` 里的目录条目反推——只有目录条目才算"远程机器有该组件目录"。裸 sync 手里没有
  manifest，带 scope 的 npm 名按"去 scope 同名"判同包（只影响本地条目是否单独成条，远程机器条目一条不删；
  同名的 scoped 名不止一个时判不出，都原样同步并在提示里说明）；要精确判定带 `--with-components`。
  每次 plan 的提示里会点名折并了哪些条目。本地路径形态的条目永远不写给远程机器（远程机器解析不了）。

**接进 openchamber 桌面版（多机聚合，2026-10-17 真机实测）**

1. 装官方桌面版（2.4.0+；Windows 安装包 `OpenChamber-<v>-win-x64.exe`，per-user 安装，不需要管理员）。
2. 桌面版 → Settings → Remote Instances → 新增：
   - **SSH command**：`ssh user@192.0.2.10`（key 或密码都行，见下方凭据政策）
   - **Mode**：**必须选 `external`**。`managed` 会在远程机器装**第二套** openchamber 并起它自己的服务
     （走远程机器的 bun/npm + 公网 registry），与我们推的实例争端口与引擎所有权——同机不得混用。
   - **Remote port**：`2610`；**Bind**：`127.0.0.1`
   - **UI password**：按需填写；**勾"不保存"**（`store: "never"`），或用完删掉
3. 连接后桌面壳自己建 `ssh -L 127.0.0.1:<local>:127.0.0.1:2610`。验证：
   `curl -s http://127.0.0.1:<local>/api/system/info` 返回远程机器 `openchamberVersion` 与 pid；
   带登录 cookie 请求 `http://127.0.0.1:<local>/api/fs/list?path=%2Fhome%2Fdemo` 列的是远程机器目录；
   Add project 的目录浏览器就是它，会话跑在远程机器引擎。
4. **版本不必相等**：external 模式只要求 major=2 且能力 `api.runtime-url.v1`（2.3.3 有）；版本不等提示
   update-recommended，仍可连。
5. **推荐路径：`ocrc remote pairlink <id>`（面板上是「创建配对链接」→「复制链接」）**——把链接**粘贴**到 app 的服务器列表 →「导入链接」并确认，
   身份由上游发（一次性链接 → 每设备、可撤销、无过期的 token），机器出现在「其他 OpenChamber 服务器」。
   **我们不写桌面版的 `settings.json`**（2026-10-17 收敛：那是桌面壳自己拥有的面，写它属于「不做」清单；
   `--desktop-add` 与 `src/core/desktop-settings.ts` 已删除）。手工往 `desktopSshInstances` 里合并请自己
   备份 `.ocrc-bak`、只 upsert 并设 `desktopDefaultHostId`、**不要写 clientToken**。

**SSH 凭据政策（2026-10-17 修订：允许明文密码）**

- **允许**在桌面壳里存 SSH 密码（原生 UI 的 `auth.sshPassword`，`store: "settings"`，**明文落在
  `~/.config/openchamber/settings.json`**）。原生壳实现方式是生成 `SSH_ASKPASS` helper 并把密码经
  `OPENCHAMBER_SSH_ASKPASS_VALUE` 传给它（`SSH_ASKPASS_REQUIRE=force`），**不需要 sshpass**，Windows 可用。
  好处：全新机器不再需要人工把公钥放进 `authorized_keys`。
- **我们自己的路径（`plan/apply/up/probe`）仍只走 key**：推送与探测不需要交互式密码，也不引入
  askpass helper；远程机器的 `authorized_keys` 已就位。
- **远程机器 openchamber 的 UI 密码**（`auth.openchamberPassword`）**保持 `store: "never"`**——它是另一个密钥
  （登录远程机器 UI 用），代价只是首开手输一次。别把两者混为一谈。
- **保密纪律**：`settings.json` 及其 `.ocrc-bak` 现在可能含明文密码；`~/.ocrc` 的记录保持 0600。
  任何备份/截图/贴日志前先确认里面没有 `sshPassword.value`；**永不进仓库**（2026-10-17 曾有一次文档里
  写入口令字面量、提交前拦下）。

> **出网中继归谁（2026-10-17 实测）**：控制端的**中继监听**（`ocrc remote proxy-serve`，端口 4711）与
> 远程机器的 `-R 127.0.0.1:2711` 两条腿合起来才是出网通道。历史形态是桌面壳的 `portForwards` 里带 `-R`
> （那条路随 `--desktop-add` 一起删了）；现在是**谁起实例谁带腿**：面板 service 在 `up` 时起
> 控制端监听 + 自己的 `-R`，CLI `up` 的隧道自带 `-L`+`-R`。已有一条 `-R` 在听时**复用而不是抢**。
> 因此 service 的 `status` 在 external 模式下**不拿配置里的 localPort 当"连上了"的判据**，
> 而是实测远端实例健康 + `-R` 是否在听；CLI 的 `status` 同样会在本地转发不属于自己时如实说明。
> service 本身由 openchamber **懒启动**（第一次打开「OCRC Remote」面板/触发 service 请求），此后每 20s
> 自检远端、实例掉了会自动重拉——它管的是"远程机器实例还在不在"，不是"隧道在不在"。
> **已知缺口（D7）**：桌面壳持有 `-L` 时，CLI 的 `up` 会因本地端口被占而失败（`ExitOnForwardFailure`），
> 所以"重建出网中继"目前只有面板 service 能做；`ocrc remote proxy-serve` 可以单独把控制端监听起成
> detached 进程补上这一半。

> **内嵌结论（2026-10-17）**：扩展页面不能 iframe 远程机器——guest CSP `frame-src 'self' data: blob:` 与远程机器
> `frame-ancestors` 双重阻断；guest sandbox 也没有 `allow-popups`，`window.open` 同样被拦。扩展页面的
> 「打开」必须用 SDK 的 `host.openUrl`（系统浏览器）。证据见
> [research/embedding-experiment.md](research/embedding-experiment.md)。

> **web 版不能做这件事**：`openchamber --port 3000` 的 Settings 里也有 Remote Instances 页，但 SSH 隧道由
> Electron 主进程的 `desktop_ssh_*` IPC 提供，浏览器里没有这个桥。`desktopSshInstances` 在 settings registry 里
> 标注 `scope=instance, owner=desktop-shell, surfaces=[desktop]`，这是“必须走桌面壳”，不是“不能用”——
> 桌面版 external 模式接受我们自装的实例，不需要它来安装。

**CI 兼容包（Linux x64 两档，2026-10-17 真机验证）**

> **命名规则（2026-10-17 收敛）**：名字从**机器标识**派生，不从显示名派生；第二段是件类。
> 版本放在哪一侧，由"这个件怎么被寻址"决定——**平铺目录寻址的带版本，tag 寻址的靠 tag**。

| 件 | 资产名 | 版本轴 |
|---|---|---|
| 远程机器 openchamber 应用包 | `ocrc-openchamber-pack-<ver>-linux-x64-<tier>.tar.gz` | tag `ocrc-openchamber-pack-<ver>`，同时也在文件名里 |
| 控制端扩展 | `ocrc.zip`（`ocrc-omo-view.zip` 已随 omo-view 扩展删除停发） | 新固定 zip 附同名 `vX.Y.Z` Release（与 npm 同版本）；`ocrc-latest`（通道）；历史 `ocrc-<ver>` 钉保留不动 |

应用包文件名**必须**带版本：`OCRC_PACK_DIR` 是平铺目录，离线镜像会把多个版本放在一起，
tag 不是唯一的版本轴。扩展相反——它只有一个入口 URL，所以文件名恒定、版本全交给 tag。
`ocrc` 从此只指扩展，不再兼任应用包前缀（`ocrc-openchamber-pack-*` 才是）。

- **产物**：`ocrc-openchamber-pack-<ver>-linux-x64-modern.tar.gz` 与 `...legacy-glibc217.tar.gz`，各带
  `.sha512`（base64）、一份 tier manifest 与一份 `.lock.json`（构建时冻结的依赖图）；
  发布在 GitHub Release `ocrc-openchamber-pack-<ver>`。
- **档位规则**：远程机器 glibc **< 2.31 → legacy**（node-pty 按 2.17 重建 + glibc-217 Node）；
  **≥ 2.31 → modern**。`ocrc remote apply` 自动探测，不需要手工选。
- **两档 vs 单档（如实，别按直觉猜）**：
  - **node-pty（终端能不能用）= 两档**：modern 用官方 prebuild；legacy 用 CI 里 `centos:7` 重建的那份。
    远程机器装好之后还可以用 `scripts/remote-node-pty-glibc217.sh <ssh-target>` 在**远程机器**按宿主 glibc 重建
    （换 openchamber 版本后要重跑）。
  - **Node 运行时 = 单档**：只有 `24.22.0` 的 **glibc-217 非官方构建**一份（24.x 线里没有别的 glibc-217 产物）。
    所以 modern 档的远程机器**也**跑这份 glibc-217 Node——"modern/legacy" 只区分 pty 来源，不区分 Node。
    上游没有 glibc-217 官方产物，这一档只能我们自己供。
- **控制端取件**：默认从 release manifest 下载并按 sha512 校验后缓存；离线/内网用
  `OCRC_PACK_DIR=<目录>` 指向本地包目录；两处都没有时回退控制端跨装（`npm install --os=linux`）。
- **引擎（opencode v2）取件（B2）**：默认 npm registry → sha512 校验 → 缓存；离线/内网用
  **`OCRC_BUNDLE_DIR=<目录>`** 指向 `engine-pin.yml` 的 `bundle` 产物（`cli-<target>-<ver>.tgz` +
  `manifest.json`，内含每个 target 的 sha512/sha256/字节数）。取件顺序是 **缓存 → bundle → registry**：
  bundle 命中且摘要对得上就不走网络；**manifest 里没有摘要的 bundle 文件会被忽略**（不装没校验过的字节），
  摘要不符则**报错**而不是悄悄回退下载。
- **预热三件（B1）**：`ocrc remote prepare` 现在把**运行时 + 应用 + 引擎**都备好（此前漏了引擎，
  离线 `apply` 会装到一半才缺件）。加 `--engine-version` 可指定引擎版本，`--force` 重新取件。
- **构建**：`node scripts/build-app-pack.mjs --version <ver> --tier modern --out pack`；
  legacy 在 CI 的 centos:7 容器里跑（`scripts/build-pty-legacy-local.sh` 重建 pty，
  `objdump` 断言 GLIBC ≤ 2.17、GLIBCXX/CXXABI 引用 0）。工作流：
  [`.github/workflows/app-pack.yml`](../.github/workflows/app-pack.yml)（每日 + 手动）。
- **一个版本只构建一次（2026-10-17 修正，octg 式闸门）**：`detect` 把 Release tag 当构建身份——
  `ocrc-openchamber-pack-<ver>` 已带齐 7 件核心资产就**整条链跳过**，所以每日 cron 在上游没发版的日子
  只花几秒，且**已发布的包永不被静默替换**。Release 存在但缺资产 = 不完整 → 门放行、补建，
  那是唯一会 `--clobber` 的路径。要强制重建已发布的版本，先
  `gh release delete ocrc-openchamber-pack-<ver> -R BD7PIL/ocrc --yes`（或删掉其中一个资产）再 dispatch。
  门的判定是"资产名齐不齐"，不校验内容——内容由控制端取件时的 sha512 兜底。
- **可复现（2026-10-17 修完）**：安装改成 `npm install --package-lock-only` + `npm ci`（不再裸装），
  打包用确定性 tar。三处都是踩过才知道的：① 依赖图必须冻结，否则"同版本"每天解析出不同传递依赖；
  ② 不能用 tar 的 `-z`——centos:7 的 tar 1.26 会把当前时间写进 gzip 头，于是内容完全相同的包每次
  字节都不同，改用 `gzip -n`；③ mtime 用 **1980-01-01**（`--mtime=@315532800`）而不是 epoch 0——
  tar < 1.28 对 1980 以前的时间戳每个文件都警告一次，epoch 0 会在 EL7 部署日志里刷出两万行。
  排序后的文件表代替 `--sort`（tar 1.26 没有这个选项）。`.lock.json` 随包发布：同版本同字节可审计，
  被清理的版本也能原样重建。**注意 npm ci 的树是提升布局**（`lib/node_modules/node-pty`），
  与旧的 `-g` 嵌套布局不同；`build-pty-legacy-local.sh` 与 `remote-node-pty-glibc217.sh` 两种都探测。
- **保留策略**：中间 artifact 3 天（够重跑一次失败的 publish）；本工作流的 run 只留最近 30 次；
  pack Release 超过 90 天清理，但**永不清理 `DEFAULT_APP_VERSION` 钉住的版本**（清掉也能 dispatch 重建，
  且字节一致）。
- **证据**：`tests/unit/remote-app-pack.test.ts`；RHEL7 真机 `apply` 后远端 `pty.node`
  GLIBC 上限 2.14、终端 `/api/terminal/create` → `running`，fs/sessions/providers 均正常。
  2026-10-17 追加：同一版本连跑两次 CI，modern（`0PBpyTNFD3Nwdupd…`）与 legacy
  （`YWHHK4OllFJhsilj…`）两次 sha512 各自完全一致；新包在 EL7 上解包 0 警告、
  `cli --version` → 2.4.0、`node-pty` 在 glibc 2.17 上 spawn 成功（`PTY_OK | /dev/pts/0`）。
- **旧 tag 兼容（已退役）**：`ocrc-remote-pack-2.3.3` 曾是给 **2026-10-17 之前构建的扩展**
  （其内嵌的是旧包名）留的兜底；字节与新 tag 下的一致（历史验证结论保留）。该 release+tag
  已于 2026-12-26 远端清理删除。确需钉版/离线分发时，用 `app-pack.yml` 按 lock 文件重建
  （字节一致）；修剪任务只匹配新前缀。

**装扩展（控制端，粘 URL）**

面板 Settings → Extensions 直接粘 URL 即可，**不要** clone 仓库走 folder 安装。两种装法，按要不要自更新选：

```
# ① 自更新（推荐日常用）：git 装法 —— app 能自己发现并应用更新
https://github.com/BD7PIL/ocrc#ocrc

# ② 钉版本 / 离线分发：zip 通道（永不变），没有自更新
https://github.com/BD7PIL/ocrc/releases/download/ocrc-latest/ocrc.zip

# ②' 复现"这台机器装的是哪一版"：钉版本的 zip（不可变；固定 zip 钉在
#    同名 vX.Y.Z Release / `ocrc-latest` 通道；历史 ocrc-<ver> 锚点保留）
https://github.com/BD7PIL/ocrc/releases/download/ocrc-0.13.0/ocrc.zip
https://github.com/BD7PIL/ocrc/releases/download/v0.27.0/ocrc.zip
```

`ocrc` 是**扩展自己的分支**（统一发布线 `release.yml` 的 mirror 作业每次发布用
`git subtree split` 把 `extensions/ocrc` 推到该分支，force-push）。为什么要有这个分支：
`parseGitInstallUrl` 认 `url#ref`，但 `cloneGitRepository` 跑的是 `git clone --depth 1 --branch <ref>`
并把**克隆根**当 guest 根，所以 monorepo 的子目录当不了 guest；subtree 分支的根就是扩展本身
（根目录有 `package.json`），两个条件同时满足。

**自更新到底是怎么成立的（源码级 + 本机实测）**：

- 装的时候把 `origin`（url + ref）记进安装记录；`checkGuestUpdate`
  （`server/lib/guests/updates.js`）在**已装的克隆里**跑 `git fetch --depth 1 -- origin <ref>`
  → `git show FETCH_HEAD:package.json` → 和本地版本比 semver。
- 本机用 openchamber 自己的安装代码实测（`parseGitInstallUrl` + `cloneGitRepository` +
  `checkGuestUpdate`，装到临时目录，不碰已装的扩展）：
  `#ocrc` → 解析出 `ref`；克隆根有 `package.json`（`ocrc 0.9.4`）与
  `panel/index.html`、`service/main.js`、`status/*`；同版本 → `available:false`；
  装作旧版本 → `available:true, version 0.9.4, requested:["sessions","service"]`。
- 所以**扩展的版本号就是更新信号**：`extensions/<name>/package.json` 的 `version` 不提，
  git 装的副本就看不到更新（与"钉 tag 会被跳过"是同一条规矩）。
- zip 装法**没有**自更新，而且面板连"有新版本"都发现不了：`checkGuestUpdate` 的第一道判断是
  `if (!origin?.url) return { available: false, error: 'not-git' }`（`updates.js:85`）——zip 装的
  guest 没有 git origin，所以"检查更新"对它返回 **not-git**，不是"已是最新"。
  zip 装的升级方式 = **把同一个通道 URL 再粘一次**（弹冲突确认，确认后带 `replace:true` 覆盖安装；
  能力审批与启用状态都会保留）。
- **URL 是活的**：`-latest` 那个 tag 每次统一发布都用 `gh release upload --clobber` 覆盖
  （`.github/workflows/release.yml` 的 channel-latest 作业，且在镜像分支读回通过之后才推），
  所以同一个 zip URL 永远指向最新那份。实测：同一 URL 从
  0.7.0（253,525 B）变成 0.8.0（273,291 B），sha256 也变了。

- 装完会有**一次 service 能力审批**（扩展要在宿主上跑 `ssh`）——批准；git 装法在应用更新后
  会**再问一次**（`requested` 里带着能力清单），这是上游行为，不是回归。
- 升级后想确认装的是哪一版：看面板的扩展卡片，或 Release 资产的 label（现在是 `ocrc 0.13.0`）。

**统一发布（npm 与扩展一个稳定版、一次流水线）**

契约：一个 OCRC 稳定版 = 同一份通过主干 CI 的源码（**S**）+ 同一枚 `vX.Y.Z` 标签 + 同一次
`release` 流水线同时交付 npm `@bd7pil/ocrc` 与 OpenChamber 扩展 `ocrc`——两者同版本、
一起发布，无每版手动 dispatch。两份清单与两份锁的六个版本点必须全等（`package.json` /
`package-lock.json` / `extensions/ocrc/package.json` / `extensions/ocrc/package-lock.json`，
各自的顶层与 `packages[""].version`；`tests/release/ocrc-release.test.mjs` 有仓内自检）。
npm `next` 通道不受影响（继续指向 2.0.0-alpha.26）；发布只打 `latest`。

```bash
# 发一个稳定版（生产打开之后；当前默认关闭，见下面"未打开前的前置"）
# 单一用户动作 = 推标签：推稳定 vX.Y.Z 标签即启动只读入口，之后全自动
git tag vX.Y.Z <已验证的 main 头> && git push origin vX.Y.Z
# 冒烟推独立命名空间的标签：ocrc-guard-smoke-<后缀>（与冒烟分支 ocrc-guard-smoke 不同名）
git push origin refs/tags/ocrc-guard-smoke-<后缀>
```

- **入口**（`release-request.yml`，唯一 `name: release-request`）：只由 **push 标签**
  触发（`on.push.tags` = `v[0-9]+.[0-9]+.[0-9]+` / `ocrc-guard-smoke-*`）；**没有
  workflow_dispatch、没有手动回退**。粗筛（完整标签名 + ref 类型必须是 tag + 稳定版无前导零/
  无 prerelease + 冒烟后缀受约束且与冒烟分支不同名）→ 只读严格校验（精确 tag 存在、同名
  branch 歧义两种模式都拒绝、解引用 commit 绑定本次 run head_sha——annotated tag 的
  Actions sha 是不可变 tag 对象本身，绑定等价成立、标签树两份清单版本一致）；无 checkout、
  凭据、工件、远端写入。**404 才算不存在**：权限/网络/限流等 API 错误原样失败、绝不冒充
  404；头 ref 数据不足即拒绝并逐项点名未知。真实的 push → workflow_run → 写入全链路接续
  **尚待隔离实测**（见下面"未打开前的前置"）。
- **门禁**（`release.yml` 的 gate）：只读，用 GitHub 服务端元数据核对——入口工作流 ID 与
  完整路径、本仓与头仓一致、原始 actor 数字 ID、入口 run 必须是 **push 事件**（手动事件一律
  拒绝）与成功终态；精确 tag、同名 ref 无歧义、解引用至唯一完整 S 且 S == 入口 head_sha
  （annotated tag 对象绑定等价成立）；production 另验 S 可从受保护 main 达到、在接管基线
  之后、**同一实际 main-push `ci.yml` run**（精确 workflow id/path、event=push、main、同 S、
  completed/success）**及其当前已完成 attempt**：经 `actions/runs/<id>/jobs?filter=latest` 的
  `test (20)` / `test (24)` job 各自的 `check_run_url` 取回 check-run 对账（head_sha=S、
  `app.id=15368`、completed/success、同一 check_suite），再取 suite 详情核实
  （head_branch=main、head_sha=S）——真实响应里 `check_suite` 只有 `{id}`、check-run 的
  `head_branch` 为 null，两处幻影字段一律不读；其它工作流的同名检查、错 suite/attempt 一律
  不算。**D = 下游 release run 触发时固化的 GITHUB_SHA**（以该 run 的服务端 head_sha
  对账，实时 main tip 绝不顶替；main 触发后移动不影响 D）。拒绝一切不明事实；
  **404 才算不存在**，权限/网络/限流错误原样点名。
- **镜像预检与读回（子树根 = 安装根）**：`#ocrc` 分支的**根** `package.json` 就是安装清单
  （真实 88a148e…：ocrc 0.13.0 / panel.id ocrc；嵌套 `extensions/ocrc/…` 是 404）——不降级
  预检与公开读回都只读根清单。语义：分支本体 404 = 确凿未发布；分支存在但根清单 404 /
  坏 JSON / 无版本 / **name 不是扩展 id（比如误推整仓的 CLI 清单）** = **broken，绝不当作
  "未发布"或有效发布**；其它 API 错误 = unknown 拒绝。镜像读回另验**树恒等**（镜像头根树 ==
  `S:extensions/ocrc`）与 SDK 认的 ID/版号/三入口。
- **策略**：`.github/ocrc-release-policy.json`（严格 schema）——`production` / `smoke` 两个
  开关，`allowed_actor_ids` 与 `takeover_commit`（接管基线）任一未配置都保持关闭；
  **上游输入打不开它**，只有主干上的受审提交能改。
- **同源工件**：构建作业无发布凭据，从显式 S 重建（禁裸 checkout）、一次 npm pack（核验
  `dist/index.js`、`dist/index.d.ts`、`dist/cli/index.js`、`NOTICE`），扩展 zip 按安装形状
  打包（唯一顶层 `ocrc/`）并用 OpenChamber SDK 验根清单（`panel.id=ocrc`、版号、
  panel/status/service 三入口）；npm 作业只发核验过的 .tgz（`npm publish <verified.tgz>
  --ignore-scripts --provenance --access public --tag latest`，全流水线唯一 `id-token: write`），
  不在源码目录二次构建。
- **镜像凭据**：默认令牌只读（`contents: read`，检出/查询），镜像 push 只用**专用发布 App**
  换来的短期令牌——门禁通过、目标 ref 与模式核验之后，才在 main 限定的发布环境
  `ocrc-release` 里由固定完整 SHA 的官方 `actions/create-github-app-token`（v3.5.0，
  `acaece7d8da19e4b5d04e168913c70a76932682e`）换取仅本仓 Contents 写的 installation token
  （job 结束自动撤销）。凭据助手用 env 传值，token 不进 URL、不打印；**默认令牌没有写入
  兜底**。专用发布 App 已安装到本仓，App client-id / 私钥已按 `ocrc-release` 环境作用域
  配置（`vars.OCRC_RELEASE_APP_CLIENT_ID` + `secrets.OCRC_RELEASE_APP_PRIVATE_KEY`）。
- **幂等与不覆盖（公共写前对账 + 续跑）**：**公共写前对账**（`reconcile` 作业，只读）先行——
  npm-publish、release-fixed、mirror 三个正式写作业都依赖其成功结论；它用同次 run 已验候选
  与实际公开状态分别对账：npm registry、候选 tag 来源（**解引用必须等于核准 S**，已存在
  Release 对不上标签/S、标签消失或 API 异常即拒）、固定 ZIP 与侧车、**正式 `#ocrc` 镜像状态**
  （同版异树/坏树/更新版/不明都是公共失败；同版同树才跳过镜像写）；**任何同版异字节、
  未知或无法对账的公开产物 → 本作业红 → 全部正式写入不放行**（npm 冲突不定向放行其它
  目标）。npm / 固定 ZIP / 侧车**分别对账、分别补缺**——已存在则**实际下载**校验同 S 同
  字节（侧车还须点名裸 `ocrc.zip` 且 hash 等于已验候选）才准跳过；缺哪半补哪半
  （repair-zip / repair-sidecar），任意已存在的固定资产冲突即停、绝不覆盖；等版（候选 ==
  已发布版）且字节/来源对得上 = 已完成项跳过；严格更低或状态未知才拒。不移动标签、
  不重造官方版本；写前再验（策略仍允许 + 可信检出 == 固化 D + tag 仍钉 S + 不降级 +
  **现行受保护默认分支策略仍允许相同身份与模式**——关开关、移除授权、策略不可读即停；
  D 仍是可信代码与 provenance 基准，不改成 live main SHA）；镜像推后**先读回根树**（含
  **树恒等**：镜像头根树必须等于 `S:extensions/ocrc` 子树树对象）再推进 `ocrc-latest`；
  `ocrc-latest`（移动通道）等 npm、固定 ZIP 与验证过的镜像三个结果齐全才推进；最终公开
  读回 npm tarball、固定与 latest ZIP（**含 `ocrc.zip.sha256` 侧车**）、镜像根清单、
  **镜像树恒等**、旧版发现（基线=**携带扩展资产 `ocrc.zip` 的已发布 Release** 中严格低于
  候选的最高版——CLI-only、草稿、pack、通道指针、候选本身一律不算；无可靠旧扩展证据或
  读失败则该项如实失败），各项出状态；**部分完成时读回照跑**（`always() && !cancelled()`，
  reconcile/gate/build 须成功），作业结果与渠道结果分别上报，缺的渠道记 FAIL、绝不报全绿。
  生产与冒烟共用镜像实现，严格映射到字面 `refs/heads/ocrc` / `refs/heads/ocrc-guard-smoke`；
  隔离路径结构性挡在真实 OIDC / Release / npm / #ocrc 之外。
- **冒烟版本透传**：冒烟标签不带版本号（`ocrc-guard-smoke-<后缀>`），候选版本从已验 S
  清单的六点一致 versionSync 取——使 SDK 验包、构建与镜像读回在冒烟车道也有具体候选版本
  可校验；清单不一致即拒绝。冒烟公共对账只核 tag/S 绑定与隔离目标状态，生产 npm/固定
  Release/#ocrc/latest 状态不是冒烟放行条件；隔离目标上 absent/broken/异树异版 → push
  （两个已核子树证真实非快进更新），同树 → skip（重跑只读复验），unknown → 拒。
- **最小只读权限**：gate 声明 `contents: read` + `actions: read`（run/workflow/job 列表与
  详情）+ `checks: read`（check-run/check-suite）；build 声明 `contents: read` +
  `actions: read`（工件列表查询）。不扩大到 workflow 级，不引入写权限。部分公开资源
  无认证可读，但权限声明按 scope 最小化；真实 GITHUB_TOKEN 响应留隔离演练验证。
- **放行凭据绑定本次 attempt**：reconcile 留存 attempt/run/tag/S/D/候选摘要，四个写入口
  （npm、固定 Release、正式镜像、latest）公开操作前逐项核对——旧 attempt 的凭据（re-run
  failed jobs 留存）在写入口被拒，最小支持路径是 **Re-run all jobs**（reconcile 随之重跑出
  本 attempt 新凭据）。镜像作业**不运行候选生命周期脚本**（npm ci/SDK 核验都在无发布权限
  的 build），只做树恒等绑定（split 后、App 签发前核 `split^{tree}` == `S:extensions/ocrc`）
  与发布后真实读回。
- **续跑（同一可信 run/tag/S/D，只复用原工件）**：GitHub 的 **Re-run all jobs 会清空该 run
  的全部 artifacts**（actions/upload-artifact#323）——所以首笔候选在 upload 的同时**原样
  存进 actions/cache**（键 `ocrc-candidate-<run_id>-<tag>`，含 run_id 跨 run 不可冒充；
  Re-run all jobs 不清缓存）：attempt≥2 命中缓存 → 跳过工件决策（此时工件已被清空，决策
  必红）→ 从缓存恢复原候选 → 新鲜 reverify（同 run/原 attempt/tag/版本/S/D/字节/侧车，
  摘要缺失即失败，**绝不重新 npm pack**）→ **补传为本次 attempt 的 artifact** 供下游按 ID
  下载（`artifact_id` 三路回退：首笔 upload → 缓存续跑补传 → 决策已验原 ID）。缓存被逐出
  而工件仍在的续跑由**可执行决策**兜底（attempt × 工件矩阵，`artifacts.mjs
  artifact-decision`：attempt=1 且无工件才构建一次；attempt≥2 必须恰有一份**未过期**原工件
  才复用（下载原工件 → 新鲜 reverify，通过才继续）；无工件/重复/全过期/API 不明 → 在构建
  与任何写入前失败；upload-artifact v4 本身不可覆盖，是第二道保险）。① **Re-run failed
  jobs**：原候选工件按 run 内唯一名字留存（verify-summary 含 run ID、原 attempt、
  tag/版本/S/D、包与 ZIP 摘要、侧车），写前 reverify 逐项核对；但 reconcile 未随重跑时其
  放行凭据属旧 attempt，会在写入口被拒——**请用 ② Re-run all jobs**（build 从缓存续跑，
  reconcile 随之重跑出本 attempt 新凭据，并用原包做新鲜只读对账）。不同 run 有不同
  run ID，无法冒充同 run 续跑；**跨 run 重建不是续跑**——npm pack 保留 mtime、字节非
  确定，同版异字节一律公共对账失败、全部正式写入停止（部分失败只补缺项 = 同 run 原工件
  在 + 公共 plan 判 skip/repair）。
- **退役**：`publish.yml`（ID 368725350，tag push 发 npm）与 `ocrc-extension.yml`
  （ID 388363732，手动 dispatch 发扩展 zip）已从仓库移除；合并前由 lead 核实无在途 run、
  按 ID 停用并读回 `disabled_manually`，历史运行保留（官方无 DELETE workflow 路线，不重启旧 ID）。
  `ocrc-pack.yml` 与 `ocrc-follow.yml` 原样未动——两者已于 2026-12-26 更名
  `app-pack.yml` / `engine-pin.yml`。
- **未打开前的前置（此 PR 不代做）**：隔离车道实测——**含真实的"推标签 → workflow_run →
  写入"全链路演练**（入口已改为 push 触发，真实事件接续未经平台实测，不可凭推断放行）。
  前置已就位：发布 App 已建好并装到本仓、`ocrc-release` 环境已建（main-only 部署保护）、
  `OCRC_RELEASE_APP_CLIENT_ID` / `OCRC_RELEASE_APP_PRIVATE_KEY` 已按环境作用域配置、
  冒烟分支守卫规则集已激活——**冒烟车道已随策略打开**（`smoke: true`，`allowed_actor_ids`
  与 `takeover_commit` 已配置，只写隔离镜像 `refs/heads/ocrc-guard-smoke`）专供该演练。
  npm Trusted Publisher 迁移、精确 `#ocrc` 保护读回、关闭冒烟与发布标签创建放行——全部完成
  并由 lead 把策略改为 `production: true`（身份/基线已按现策略配置）之前，这条流水线
  不会产生任何公开写入。

**面板与状态区（0.8.2 收缩：一个功能、一条动线）**

面板只剩一件事：**把 openchamber 装到远程机器上，然后把 app 连过去**。动线 =
添加服务器 → 检查并安装 → 启动 → 创建配对链接（在桌面 app 里确认后，机器出现在
「其他 OpenChamber 服务器」）。卡片按**固定字段顺序**画，缺的写「未知」：

1. `名称 · 状态`（在线 / 已停止 / 未检查 / 出错 …）
2. `用户@主机:端口 · 登录方式`
3. `OpenChamber <版本> · OpenCode <版本> · 直连/经本机转发`

主动作**随状态推进**（未安装 → 检查并安装；已停止 → 启动；在线 → 打开界面），
停止 / 升级到 X / 检查更新 收在「···」菜单（与配置差异等低频项分列），「详情 ▾」独立
展示端口/路径/转发/探测/最近一次结果；移除服务器要二次确认。**每条事实只出现一次**——地址不再既进标题又进第二行，
网络也不再同时进徽标、摘要与详情。

**右侧状态区只读**：每台一行 `名称 · 状态` + `OpenChamber <版本> · 直连/经本机转发`。
不注册控件（宿主那一栏只有一行宽，下拉+按钮会被挤成两行、落下一个没有主人的按钮，
而且与面板里的同一组按钮重复）、不挂 rail 徽标、不自写标题（manifest 的 title 已经有一行）。

**上一代三块已删除**（0.9.2 起，面板与服务端一起）：

| 块 | 它做的事 | 为什么删 |
| --- | --- | --- |
| 连接 | 控制端的 openchamber 用 `ssh -L` 去连远程机器上裸跑的 OpenCode | 前提是"远程机器没有自己的界面"；现在远程机器自己跑 openchamber、app 用配对链接连它 |
| 远程工作区 | 从控制端浏览/编辑远程机器的文件、跑 git | 每个请求要过档案的 `allowedRoots`，而面板的添加表单**从不发这个字段** → 403；打开远程 openchamber 自己的 Files/Git 得到的是真那一份 |
| 配置同步 | 把控制端面板写的 agents/MCP/providers 写进远程机器**项目目录**的 `opencode.jsonc`（外加 omo 编排面板） | 它要求"隧道已建立"（上一代通道）→ 永远停在空态；实例卡的「配置差异 → 同步配置/同步凭据」写的是用户级 `~/.config/opencode` + `auth.json` |

**服务端也一起删了**：`extensions/ocrc/src/service/` 只剩 `main.ts`（两条路由：`/health`、
`/remote-instance`）与 `remote-instance-ops.ts`；`tunnel/tunnels/remote-fs/config-bridge/
config-project/provision/runtime/capabilities/auth-sync/detect/artifact/install/omo-config/
omo-schema/ocrc-host` 及其测试、`shared/protocol.ts`、`shared/provision.ts`、两个验收脚本
（`accept-provision.sh` / `accept-workspace.sh`）全部删除——它们的端点面板早已不再调用，
留着就是第二个产品面。`/ocrc-host`、`/ocrc-plan` 两个斜杠命令与 omo 编排面板同时撤下
（远程机器的 `oh-my-opencode-slim.json` 仍由实例卡的配置同步整体带过去，只是不能结构化编辑）。
manifest 里也不再申请 `sessions` 能力：面板不调会话类 API，装扩展时少一次审批。

**词表（上游 zh-CN）**：远程服务器 / 远程机器 / 配对链接 / 界面密码 / 端口转发 /
服务器名称 / 服务器地址。我们不再用：对端（→ 远程机器）、引擎（→ OpenCode）、
中继与出口（→ 经本机转发 / 直连 / 联网方式）、档案（→ 服务器）、预演（→ 检查 / 试运行）、
装机（→ 安装）、档位（→ 兼容档）、UI 密码（→ 界面密码）、停机（→ 停止）。
理由：上游自己的中文界面就是这套词，借用它的「中继」反而会撞它自己的 E2E relay 语义。

**自己先看再交（面板/状态区的视觉验收）**

```bash
node extensions/ocrc/scripts/preview.mjs        # 起本地预览，打印两个 URL
# 面板   http://127.0.0.1:5199/panel.html?scenario=mixed&theme=light
# 状态区 http://127.0.0.1:5199/status.html?scenario=two&theme=light
```

预览挂的是**真面板**（真 kit、真 `guest.css`），只把 `connectHost` 换成假宿主
（`preview/sdk-shim.ts`），场景见 `preview/scenarios.ts`（empty / one / two / mixed / fresh /
slow / error / upfail / pw）。CI 绿不等于能用：第一轮就是靠它看出 `guest.css` 没被
esbuild 注入（样式全丢）与 `.oc-row-between` 这个从批次 2 起就被用着、却一直没定义的类。

**逐组件评审（57 项，可重复）**

```bash
node extensions/ocrc/scripts/audit.mjs            # 全套截图 → preview/audit/
node extensions/ocrc/scripts/audit.mjs --only 15  # 只跑某一项
```

清单是 `preview/audit/README.md` 里那张**组件 × 状态**表（面板 52 项 + 状态区 5 项），
每项一张图；README 同时记着每轮的结论、本批记录与「已知的 P3（处置去向：
修掉或移入规范「永久决策」，见 plans/panel-style-spec-2026-12-25.md §四）」。截图本身不入库
（`audit/*.png` 已 gitignore，Chrome profile 放系统临时目录），需要时重跑即可。
每张图看七件事：层次 / 对齐 / 折行 / 裁切 / 对比度 / 术语 / 动线。

**提交前自检**

```bash
npm run preflight   # 磁盘/lint/文档链接 → 重建扩展 → 三处 typecheck → CLI+发布门禁+扩展测试与覆盖率 → guest 不变式/样式令牌门禁 → 产物暂存
```

扩展的安装产物是提交进仓库的（`panel/ status/ service/ shared/`），改了 `src/` 忘了重建
会被 CI 的 dist 一致性拦下——这条已经栽过两次（第二次是共享层同步进 ocrc-omo-view 时），
所以把它固化成一条命令。

- 发布走 ~~`.github/workflows/ocrc-extension.yml`（只有手动 dispatch）~~ —— **已退役
  （2026-12-26）**，由统一发布线 `release-request.yml` → `release.yml` 接手
  （npm 与扩展同版本、一次发布；固定 zip 附同名 `vX.Y.Z` Release，不再另发扩展标签）。
  升级前先提 `extensions/<name>/package.json` 的 `version`，否则 git 装的副本看不到更新
  （与"钉 tag 会被跳过"是同一条规矩）。
- 一个 zip 只装一个扩展：安装器的 `unwrapGuestRoot` 只在"恰好一个顶层目录且里面有
  `package.json`"时 unwrap，所以旧的 `ocrc-extensions-*.tar.gz`（顶层两个目录）**装不上**。
  两个扩展要分别粘两个 URL。
- 证据：用远程机器 openchamber 2.3.3 的**真实安装器**（`server/lib/guests/install.js` 的
  `installGuestFromUrl`）对上面两个 URL 各跑一次，均 `ok=true`，识别出 `ocrc-remote 0.7.0`，
  拷贝出 `package.json panel service status`，能力请求为 `sessions`+`service`（待审批）。
  omo-view 同理（只有 panel，能力请求 `conversation`）。

**omo（oh-my-opencode-slim）边界（D9）**

> **已过时（2026-10-29）**：`ocrc-omo-view` 扩展已随 omo 引擎侧退役整体删除（见 AGENTS.md
> 「已删除」），本节只作当年边界取证的历史记录保留，不再是现行运维事实；发布资产里也
> 不再有 `ocrc-omo-view.zip`。

- `ocrc-omo-view` 只是**只读视图**：它读面板宿主上 omo 的编排配置（per-agent 链、fallback），
  自己不做任何安装或改写。**面板宿主没装 omo 时它显示空**——这是如实，不是 bug。
- 远程机器的 omo 由**同步**带过去：`oh-my-opencode-slim.json` 在配置同步白名单里（C1）。
  **面板上的 omo 编排区块已随「配置同步」撤下**（0.8.2）：那个区块只活在上一代通道里，
  服务端 `/omo/config` 保留但面板不再有入口——要结构化改它，先在远程机器把文件改好再同步。
- **远程机器 omo 生效的前提**是远程机器引擎真的加载了那个插件（`plugin` 键）——而 `plugin` 属于远程机器
  openchamber 自己的 managed 层，**我们的配置同步会丢弃它**（C2）。所以：装了 omo 的远程机器，
  它的 `plugin` 由远程机器自己的 openchamber/面板管，我们不越权；`ocrc-omo-view` 显示的是**面板宿主**的链，
  与远程机器当前生效的链可能不同——两者都如实标注，不合并成一个数。
- PRODUCT 的边界没变：**omo-slim 默认不装**（它是可选项，不是我们的 provisioning 义务）。

**出网判定（2.0.0-alpha.8 起）**

判据是 **models.dev**（`https://models.dev/api.json`）——openchamber 自己取 provider/模型目录的地址，
取不到它 = 面板没 provider = 从面板看就是"没网"。**不是** npm registry：能上 npm 但取不到目录的远程机器会被
（有意的）判为需要中继。

方法是一条**地址族感知**的链，因为"一个地址族不等于远程机器"：

1. `curl -4`（默认吃远程机器自己的 `http_proxy/HTTPS_PROXY`，所以"远程机器自己有代理"会被正确判成有网）；
2. 失败才试 `curl -6`；
3. 没有 curl 就用 `wget`（同样吃代理 env）；
4. 都没有才退回我们推过去的 Node（只能测 DNS+TCP，**看不到代理**，最弱的一档）。

每个尝试都套 `timeout 5`：curl 自己的 `--max-time` **打断不了阻塞的 `getaddrinfo`**，实测断网机上
一个卡住的解析器能让 curl 忙满 glibc 的重试周期（每个地址族约 10s）。被 cap 杀掉不算判定——它会落到
Node 兜底（自己给解析器设上限），所以"没有路由"和"没有解析器"还能分开。

判定词与动作：`direct` → 直连；`dns-only` / `none` → 经中继；`unknown` → 经中继（保守，且如实说"没测出来"，
**绝不谎报"没有出网"**）。退出码映射是纯函数 + 单测，其中两条**不猜**：代理错误(5)与 TLS(35) 一律 `unknown`。

代价：能出网的远程机器约 3-4s；出不了网的要两个族都失败才敢下结论，约 9-13s；结果按实例缓存 5 分钟。
**出口策略翻面后，实例要重启才会带上新 env**——`up` 会检测这个不一致并自动重启（实测：Ubuntu 从
"经我们中继"翻成"直连"后，`up` 重启实例，引擎 env 变回它自己的代理）。


**配置与凭据从本地同步（C1–C6，2.0.0-alpha.8）**

远程机器的引擎读的是**远程机器自己**的 `~/.config/opencode`——面板宿主的配置不会自己飞过去，而且上游的 provider UI
**没有删除入口**（只有新增/编辑/停用），所以同步是唯一能表达"远程机器该和我一样"的路径。

| 层 | 谁拥有 | 我们的同步碰不碰 |
|---|---|---|
| `~/.config/openchamber/opencode.managed.json` | 远程机器自己的 openchamber（源码：`server/lib/opencode/managed-config-file.js`，**只装 `plugins`**） | **不碰**；`plugin`/`plugins` 键在合并结果里被丢弃并写明原因 |
| `~/.config/opencode/opencode.json` / `.jsonc` | 用户（`.jsonc` 里常带注释当文档） | 深合并：只覆盖我们提供的叶子，**远程机器独有的键一律保留**；旧件留 `.ocrc-bak` |
| `~/.local/share/opencode/auth.json` | 用户凭据（provider 的 key） | C3：整份经 ssh stdin 写到远程机器 **0600**，不回显、不进日志 |

```bash
ocrc remote config-diff <id>        # 只读：两个方向的差异（树状五桶 + 忽略表）+ 一次同步会做什么
ocrc remote sync-config <id>        # 推差异（opencode.json 深合并；只写差异文件）
ocrc remote sync-config <id> --only skills/command --only AGENTS.md      # 只推点名的（面板树勾选的终端形态；目录=前缀覆盖）
ocrc remote sync-config <id> --delete-key provider:acc,mcp.servers:acc   # 显式删远程机器独有的配置项
ocrc remote sync-config <id> --delete agent/old.md                       # 显式删远程机器独有的文件
ocrc remote config-pull <id> command/tokenscope.md --dry-run             # 拉回预览（大小 + 上限检查）
ocrc remote config-pull <id> skills/big/ command/tokenscope.md           # 拉回（peerOnly 零冲突；「两边不同」覆盖前先快照）
ocrc remote sync-auth <id>          # provider 凭据 → 远程机器 0600
```

三条必须知道的语义（都实测过，别按直觉猜）：

- **`.jsonc` 比 `.json` 优先**（源码：`shared.js` 的 `userPaths=[opencode.json, opencode.jsonc]` + `readConfigLayers` 让 jsonc 覆盖 json）。
  所以合并目标是**远程机器赢的那一层**；若那层带注释，我们**不重写它**（注释是用户的文档），改写到 `opencode.json`
  并列出"会被压住的键"。要让值真正生效：更新/删掉远程机器那个 jsonc，或加 `--prefer-commented-target` 明确接受丢注释。
- **删除永远是显式的**：远程机器独有的文件与配置项只在 `config-diff` 里**列出**，勾选/`--delete-key` 才删，且都留 `.ocrc-bak`。
- **密钥不落配置文件**：MCP `environment` 里的字面量密钥会写成 `{env:VAR}`（值本身不写）；provider 的 key 走 `auth.json`。
  `{env:VAR}` 的值由**远程机器自己的环境**提供——我们不替你发明它。

**双向（0.11，扩展 0.11.0）**
- **拉回**：`config-pull`（面板 = 差异卡树上勾「拉回」）。范围只有两桶：「只在远程机器」（拉回=本机新建，零冲突）
  与「两边不同」里方向切成「拉」的（**覆盖本机，覆盖前整树快照到 `~/.ocrc/pull-backup-<时间戳>/<id>/`**——
  git 能救回已 commit 的，救不回没 commit 的，快照兜底）。配置文档（opencode.json/jsonc）不参与拉取。
  传输是远程机器 `tar czf -` 经 ssh stdout 流式回来，本机手写 tar 头解析（零依赖，校验和不符即整体拒收）；
  未压缩总量 512MB 封顶。落点就是本机配置目录（软链生效时即 git 工作树）——**commit 之后才是正式声明**。
- **忽略表**：每实例 `ignorePaths`（种子 `**/__pycache__/`）。diff/推送/拉取/CLI **同一口径**过滤——
  树上「忽略此目录」后两侧都不再列出，也进不了任何传输。面板差异卡里可见可移除。
- **差异卡树状化**：三区（会推/两边不同/只在远程）目录树 + 目录级勾选级联 + <50 文件默认展开一层；
  「两边不同」行内「推/拉」方向切换（目录级联）；动作按钮按方向分流成推送/拉回两批。
- **冷状态识别**：service（重）启动对 enabled 实例 fire-and-forget 实测探测（5 分钟冷却）——
  卡片不再停在「未检查」；提示「下一步：启动」在实测过在线时改说「此前在线——启动会复用不重启」。

- **`.jsonc` 比 `.json` 优先**（源码：`shared.js` 的 `userPaths=[opencode.json, opencode.jsonc]` + `readConfigLayers` 让 jsonc 覆盖 json）。
  所以合并目标是**远程机器赢的那一层**；若那层带注释，我们**不重写它**（注释是用户的文档），改写到 `opencode.json`
  并列出"会被压住的键"。要让值真正生效：更新/删掉远程机器那个 jsonc，或加 `--prefer-commented-target` 明确接受丢注释。
- **删除永远是显式的**：远程机器独有的文件与配置项只在 `config-diff` 里**列出**，勾选/`--delete-key` 才删，且都留 `.ocrc-bak`。
- **密钥不落配置文件**：MCP `environment` 里的字面量密钥会写成 `{env:VAR}`（值本身不写）；provider 的 key 走 `auth.json`。
  `{env:VAR}` 的值由**远程机器自己的环境**提供——我们不替你发明它。

**变更与回滚**
- 换版本：`ocrc remote apply <id> --app-version 2.4.0 --engine-version 2.1.0`（旧树自动留 `<prefix>.ocrc-bak`）。
- 只换引擎：同上带 `--engine-version`；或先在远程机器放好再 `--engine-path <绝对路径>`（锁定版本会被校验，版本不符合要求（需要 v2）直接拒）。
- 关出网中继：`ocrc remote proxy <id> off` + `ocrc remote down/up`（serve 行的 env 只在下一次启动时摘掉）。
- 全撤：`ocrc remote down <id>` → `ssh <host> 'rm -rf ~/.ocrc/remote'` → `ocrc remote remove <id>` →
  删 `~/.ocrc/remote-instances.json` 记录与 `~/.ocrc/remote-relay.log`。远程机器既有 opencode 全程不动。

**排障**
- `plan` 说"版本不符合要求（需要 v2）"：远程机器只有 v1（或没有）——`apply` 会推我们锁定版本的 v2 到 `~/.ocrc/remote/engine/opencode`。
- `up` 说"本地 <端口> 已被占用，但它没有 -R 出网中继"：多半是旧命令留下的隧道（没有 `-R`），先停掉它再 `up`。
- 终端不可用（EL7 常见）：实例的 `node-pty` prebuild 要 `GLIBC_2.28`（宿主 glibc 2.17）——**换 libstdc++ 解决不了**。
  `ocrc remote plan` 的检查结果里会如实标注。真修走 `scripts/remote-node-pty-glibc217.sh <ssh-target>`：
  在远程机器用 devtoolset 按宿主 glibc 重建 node-pty（`-static-libstdc++`），替换 prebuild 并留
  `.official-glibc228.bak`；`--verify` 断言符号上限并 spawn 真 PTY，`--rollback` 还原。
  思路与现成工具见 `BD7PIL/zcode-legacy-glibc`（ZCode 桌面版 remote 的同款问题）。**换 openchamber 版本后需重跑。**
- **听写**：EL7 的本地 sherpa 不可用（GLIBC 2.32，不重建）。在实例的 openchamber 设置里把 dictation
  provider 设为 `openai-compatible`（指向一个 OpenAI 兼容 STT 接口）；选了它就不会加载 sherpa。
- 远程机器引擎没出网：`relay-status <id>` 看端口与日志。`-R` 与 `-L` 是**同一条 ssh**，所以隧道掉 = 中继一起掉，
  受监督时（面板/`supervise`）会自动重连；CLI 的 `up` 起的是 detached 隧道，机器重启后不会自己回来（要 `up` 或跑 `supervise`）。
- 手机看不到：控制端要监听手机可达的地址（见「公网访问」段），注意手机上的 `127.0.0.1` 是手机自己。

## 企业内网场景（air-gapped / 中转）

三件事，两件配置一件免费：

**A. LLM 请求经企业代理出网**（向导「企业代理」字段组，存 remotes.json 0600）：
- `HTTP_PROXY` / `HTTPS_PROXY`：注入远端 serve 进程（大小写双份）。
- `NO_PROXY`：留空自动设为 `127.0.0.1,localhost`；自定义时也会**强制追加**
  这两项——隧道与 ocrc→serve 的回环流量绝不能被企业代理劫持。
- `CA 证书路径（远端）`：远端信任企业网关的 MITM 证书（`NODE_EXTRA_CA_CERTS`）。
- 模型网关：opencode provider 支持 `options.baseURL` 覆盖——把被控端
  `opencode.json` 的 provider 指向企业 LLM 网关，随 **同步配置** 推过去即可。

**B. 控制通道走跳板**：零开发。`~/.ssh/config` 配 ProxyJump，ocrc 用系统 ssh
自动继承：

```
Host airgapped-01
    HostName 198.51.100.11
    ProxyJump bastion.corp
```

**C. 离线安装**：远端无外网时 provision 自动回退为 **scp 本地二进制**
（同一官方 artifact、平台匹配、锁定本机版本；跨架构会被拒绝）。向量导的
「连接中」日志里看 `falling back to scp` 字样。

凭据同步（`sync-auth`）与配置同步（`sync-config`）都走 ssh 通道，不依赖
公网；代理 URL 含凭据时面板脱敏显示。

**凭据纪律（D8，贴日志/备份前自查）**

| 文件 | 里面可能有什么 | 权限 |
|---|---|---|
| `~/.ocrc/remote-instances.json` | **SSH 密码（明文，密码档）**、实例 UI 密码、provider 无关 | 0600（POSIX 生效；**Windows 上由 ACL 决定，不是 0600**） |
| `~/.ocrc/remote-instances.json` 的 `.tmp` | 同上（写盘中间态） | 0600 |
| `~/.config/openchamber/settings.json`（**桌面壳自己的**，我们不写） | 桌面壳存的 `auth.sshPassword`（明文） | 由桌面壳决定 |
| 远程机器 `~/.local/share/opencode/auth.json` | provider API key（我们同步过去的那份） | 我们写成 0600（同步前远程机器自己那份实测是 0777） |
| 远程机器 `~/.config/opencode/opencode.json(.jsonc)` | 配置；**MCP 的 `environment` 字面量会被写成 `{env:VAR}`**，值不落文件 | 远程机器自己的权限 |

- `ocrc remote list --json`、面板接口、`config-diff` 输出都**不回显**任何密码（只有 `hasSshPassword`/`hasUiPassword` 布尔）。
- `ocrc remote connect <id>` 与面板「查看 UI 密码」会**明文打印实例 UI 密码**——那是控制端本地的读出，别把输出贴进工单/截图。
- 密码档的密码只经环境变量喂给 ssh helper（`OPENCHAMBER_SSH_ASKPASS_VALUE`），**helper 脚本里没有秘密**；但 `ps` 能看到 ssh 子进程的环境（同用户可读），所以别在共享机器上用密码档。
- 备份 `~/.ocrc` 之前先确认目标位置同样是私有的；**永不进仓库**（2026-10-17 有过一次文档里写入口令字面量、提交前拦下）。

## 环境变量

| 变量 | 默认 | 说明 |
|------|------|------|
| `OCRC_HOME` | `~/.ocrc` | 状态目录（实例记录、工件缓存、转发标记、日志） |
| `OCRC_PACK_DIR` | — | 平铺镜像目录：离线部署时从这里取 `ocrc-openchamber-pack-*` 而不是去 registry |
| `OCRC_REGISTRY` / `OCRC_CACHE_DIR` | — | 验收脚本用的 fixture registry / 缓存目录（产品路径不设） |
| `OCRC_V2_PIN` | —（未设则动态跟随） | 运行时线引擎锁定版本覆盖（优先级：`<OCRC_HOME>/bin-cache/manifest.json` > 这个变量 > 动态跟随）。GitHub Actions 里的同名 repo 变量只作用于 CI 线（`engine-pin.yml`），与本变量不相通 |
| `OPENCODE_SERVER_PASSWORD` | — | 被控端引擎开了 Basic 认证时，转发/探活带它 |
| `LOG_LEVEL` | `warn` | `debug` 更细；只写文件，stdout 会污染 TUI |

面板 service 由 openchamber 拉起，只读它给的两个变量（`OPENCHAMBER_SERVICE_PORT` /
`OPENCHAMBER_SERVICE_TOKEN`）——不要手工设。

## 诊断速查

```bash
ocrc remote status <id>                    # 状态 + 出口决定 + 转发持有者
ocrc remote peerlog <id>                   # 被控端两份日志（我们的 instance.log + 远程机器 openchamber）
ocrc remote proxy-log ~/.ocrc/remote-relay.log   # 判读远程机器是否真的走了我们的中继
ocrc remote plan <id>                      # 只读检查：连接/环境/引擎版本/安装步骤
```

面板里等价：卡片「详情」看端口/路径/转发/探测/最近一次结果，「日志」看三处。
服务不可达时面板横幅说「连不上 OCRC 的后台服务」并在正文给出重启桌面端的下一步；状态区也说「连不上 OCRC 的后台服务——重启 OpenChamber 桌面端可拉起」——**不会**假装成空列表。

## 构建与测试（源码开发）

```bash
npm install && npm run build      # CLI（tsc）；零运行时依赖
npm test                          # 763 项（实例线；1 项运行时条件跳过）
npm run typecheck && npm run typecheck:tests
npm run preflight                 # 提交前必跑（lint/文档链接 + 重建 ocrc 扩展 + 三处 typecheck + CLI/扩展两套测试 + 覆盖率门槛 + guest/样式门禁 + 产物暂存）

npm --prefix extensions/ocrc test          # 扩展测试（166 项）
node extensions/ocrc/scripts/audit.mjs     # 逐组件截图（57 张清单见 preview/audit/README.md）
bash scripts/accept-remote-instance.sh --target user@host   # 真机端到端验收
```

CI（`.github/workflows/ci.yml`）跑：typecheck（CLI + 测试树）、CLI 测试、两个扩展的
typecheck/test/build、扩展产物一致性、guest bundle 不变量。本地 `preflight` 是同一套。

