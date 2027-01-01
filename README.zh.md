# dsh-plugin-selfcheck

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的**终端优先**自检插件。

每次启动，它会在**你启动 dsh 的那个控制台窗口里**打出整棵插件树的每一行——已挂载 / 已禁用 / **失败并附异常内容**——然后跑六项安装级检查，然后闭嘴。

0.2 起，插件树不再是全部真相：`peerDependencies` 不接受当前宿主的插件会在**挂载之前**就被拒，于是它一行都不出现——**掉了一个插件和一切正常长得一模一样**。`deps.peer-gate` 检查从各插件的 manifest 重新推演同一条规则，把这个盲区补上。

> 插件自身的版本与宿主版本无关：这里的 `0.2.0` 指"本插件的第二个功能版本"，不是"面向 dsh 0.2"。

[English](README.md) | 中文

## 0.2.2 更新

适配 DSH 0.4.0-rc.1。依赖检查按加载器实际解析的包判断，避免 profile 残留的旧副本造成误报。源码对比跳过 `_bak-*` 备份目录，工具枚举兼容新旧接口。

## 为什么需要它

cordis 本来就有这个功能：`Loader.showLog()` 会在每次挂载时打 `apply plugin <名字>`。但有两点把它废掉了：

1. **默认关着。** 它被 `entry.parent.tree.enableLogs` 挡着，而 `dsh web --help` 里**没有任何对应参数**。
2. **它的输出通道是看不见的。** 它写的是 `ctx.root.logger`，而在 dsh CLI 下，cordis logger **既到不了控制台窗口，也不进 `dsh-run.log`**（那个窗口重定向的目标文件）。

所以打开开关也只是把沉默换个地方。要让人真看到，只能从宿主进程里用 `console` 打——这就是本插件的全部工作。

## 输出长什么样

```
[selfcheck] plugin self-check
[selfcheck]  ok   <plugin-a>                                  include:a
[selfcheck]  skip <plugin-b>                      <hash>      (disabled)
[selfcheck]  ok   <plugin-c>                                  include:c
[selfcheck]  ---- plugins: <N> mounted, <M> disabled, 0 failed
[selfcheck]  ---- install checks:
[selfcheck]  ok   deps.version-drift    all <K> plugins declaring dsh.engines.dsh accept <host-version>
[selfcheck]  ok   deps.peer-gate        no plugin rejects <host-version> (<C> candidate(s) scanned, 0 incompatible)
[selfcheck]  ok   config.files          <profile-dir> (<F> files checked)
[selfcheck]  ok   plugins.source-drift  disabled (no local source root configured)
[selfcheck]  ok   http.port             http://127.0.0.1:<port>/ answered 200 in <ms>ms
[selfcheck]  ok   tools.registered      <T> model-facing tools registered
[selfcheck]  ---- selfcheck OK - <N> mounted, 0 failed, checks 6 ok / 0 warn / 0 fail (<ms>ms)
```

被宿主拒绝的插件长这样——注意**插件树里一行都没有它，但这里点名了**：

```
[selfcheck]  fail deps.peer-gate        1 plugin(s) dsh 0.2.0-rc.2 refuses to mount - they are absent from the roster, not healthy
[selfcheck]                               ! some-plugin@0.1.2-rc.1 (declared bundle) rejects @deepseek-ai/dsh-tools
[selfcheck]                               -> remove them, upgrade them, or grant the exemption per plugin: dsh plugin --profile <profile> allow-version <pkg>@<version> --dsh-version 0.2.0-rc.2 --accept-risk
```

行状态只有三种，**`skip` 不是故障**——你主动禁用的行就是该这样：

| 状态 | 含义 |
| --- | --- |
| `ok` | 已挂载 |
| `skip` | 被禁用（行尾带 `(disabled)`） |
| `FAIL` | 没挂上（走 stderr） |

行数远多于你的 bundle 数，因为**递归枚举**：单个 bundle 包就可能展开成二十多行。

### 出错时

```
[selfcheck]  ---- problems:
[selfcheck]  FAIL <failed-plugin>  include:<failed-plugin>
[selfcheck]  ---- error details:
[selfcheck]  ! loader fibers failed
[selfcheck]    failed to apply loader entry include:<failed-plugin> (<failed-plugin>): Cannot find module 'x'
```

嵌套错误会**一路拆到底**（`AggregateError` → `cause` 链），你看到的是最内层的根因，不是最外层那句没用的废话。

## 六项安装级检查

| 检查 | 回答什么问题 | 怎么做到 |
| --- | --- | --- |
| `deps.version-drift` | 我装的插件还**声称**认这个 dsh 版本吗？ | 读每行 `package.json` 的 `dsh.engines.dsh`，和已安装的 `@deepseek-ai/dsh` 版本比对。区间求值支持 `>=` `>` `<=` `<` `=` `^` `~` `\|\|` 和预发布版本。**解析不了的区间报告为"无法判定"，绝不当通过。** `dsh.engines.dsh` 是**声明，不是门槛**（宿主根本不读它），所以只有当宿主的 peer 门槛也会拒绝该插件时才判 **fail**，否则只给 warn。 |
| `deps.peer-gate` | 哪些插件是 dsh **拒收**的？ | 从每个候选 manifest 重新推演宿主自己的规则：只算 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*`；`workspace:^`/`~`/`*` 表示"当前运行时"；区间按 `includePrerelease` 求值，所以预发布宿主仍满足开放下界。候选来自 profile 声明的 bundles **以及**插件树的行——因为被拒的 bundle 根本进不了插件树。被 `compatibility.json` 精确版本豁免覆盖的，单独报告为**你主动放行**。 |
| `config.files` | 我的 profile 配置文件合法吗？ | 解析 `cordis.yml` / `cordis.patch.yml` / `package.json`，并断言 loader 要求的形状（顶层数组、`dsh.profile.bundles` 存在）。拿不到 YAML 库时降级为结构检查。 |
| `plugins.source-drift` | 本地开发的插件还和源码一致吗？ | 公开版默认关闭，不写死任何机器特定的源码路径。调用方显式提供本地源码根时，才检查每个插件的安装副本是指向源码的 junction 还是逐字节一致的副本。 |
| `http.port` | 宿主真的在提供服务吗？ | 对 `webServer` 报告的端口做 loopback `GET /`。端口被占但拒绝连接 = 有陈旧进程攥着 socket。 |
| `tools.registered` | 哪些工具已注册？ | 通过 `ctx.tools.getAll()` 统计工具、列出名称并检查重名，旧版宿主使用 `schemas()`。 |

## 一切都是运行时推导的

没有任何东西写死成作者那台机器：

- 插件行来自 `ctx.loader.entries()`，所以它报告的是**你自己装了什么**；
- profile 目录来自 loader context 的 `baseUrl`，不是猜 `~/.dsh/profiles/<name>`；
- 包清单靠从运行进程入口向上走找，dsh 装在别处也能用。

**装一个插件、重启，它就出现在列表里。** 不需要配置、不需要白名单、不需要注册。

## 安装

```sh
dsh plugin --profile web add dsh-plugin-selfcheck
```

本地源码：

```sh
dsh plugin --profile web add link:/path/to/dsh-plugin-selfcheck
```

> **跨盘注意**：profile 在 `C:`、源码在别的盘时，pnpm 建不了符号链接，会装出空目录并报 `declares no dsh.bundle`。手动补 junction 再 reconcile：
>
> ```sh
> node -e "require('fs').symlinkSync('<源码绝对路径>','<profile>/node_modules/dsh-plugin-selfcheck','junction')"
> dsh plugin --profile web install
> ```

**装完必须重启 dsh**——bundle 行在启动时加载。

## 输出落在哪

| 位置 | 内容 |
| --- | --- |
| 控制台窗口 | 启动时实时 |
| `$DSH_HOME/dsh-plugin-selfcheck.log` | 同一份报告的文本版（默认 `~/.dsh`） |
| `$DSH_HOME/dsh-plugin-selfcheck.json` | 同一份报告的 JSON 版 |
| 工具 `selfcheck_status` | 模型可以自己问，并解释哪里坏了 |

## 权限披露、依赖与失败边界

下面的披露方便商店审阅者（以及谨慎的用户）对照源码核查：

| 信号 | 是否出现 | 代码实际做什么 |
| --- | --- | --- |
| `files` | 是 | 读取 profile 的 `cordis.yml` / `cordis.patch.yml` / `package.json` / `compatibility.json`、profile 与宿主 `node_modules` 下的插件 `package.json`；把最近一次报告写到 `$DSH_HOME/dsh-plugin-selfcheck.log` 和 `.json`。可选的源码漂移检查默认关闭，仅在调用方提供本地源码根时启用。 |
| `network` | 是 | 每次启动向宿主自己报告的 `webServer` 端口发一个 loopback `GET /`（3 秒超时，`redirect: 'manual'`）。不访问其他主机、不做 DNS、不接外部服务。 |
| `commands` | 否 | 不启动任何子进程。 |
| `credentials` | 否 | 只读 `DSH_HOME`（缺省退回 `~/.dsh`）。不读 token、密钥、密码、环境变量转储或配置里的秘密。 |
| 动态加载 | 否 | 没有 `eval`、`Function` 或变量版 `import()`/`require()`。可选的 YAML 解析器按字面包名加载，缺了就降级为结构检查。 |

- **运行依赖：** 无（`dependencies` / `optionalDependencies` 为空）。可选的只有 profile 里本来就有的 `yaml` / `js-yaml`。
- **生命周期脚本：** 无（`preinstall` / `install` / `postinstall` / `prepare` 都没有）。
- **外部服务：** 无。唯一的网络请求是访问本机 DSH web 服务。

| 失败场景 | 行为 |
| --- | --- |
| 没有 loader 服务 | roster 报出原因，其余检查照跑，不落盘任何文件。 |
| 拿不到 `baseUrl` 指向的 profile 目录 | `config.files` 给 warn，源码漂移检查保持关闭，其余照跑。 |
| 没有可用的 YAML 解析器 | `config.files` 降级为结构检查并注明。 |
| `webServer` 缺失或端口关闭 | `http.port` 报 warn 并给出原因，不抛错。 |
| 没有 `tools` 服务或注册被拒 | 报告照常打印，只是没有 `selfcheck_status`。 |
| 报告路径不可写 | 吞掉写入失败，不影响控制台输出。 |
| 宿主在 peer gate 就拒绝挂载 | 插件根本没挂上，无法自报；需换一个可用安装来检查。 |

## 设计铁律

这些是承重的，不是风格偏好。

- **`inject` 是空的。** 一个"因为服务缺失就拒绝挂载"的诊断工具，无法报告"服务缺失"。
- **自检自己绝不抛错。** 每个探针独立守卫；失败记成 `warn`，绝不传播。
- **失败不中断挂载。** 大声记日志 + 进报告，插件保持可用。
- **绝不对 loader 调 `await()`。** `EntryTree.await()` 会等**每一个** entry **包括调用者自己**，从插件内部调会死锁。改成轮询 `entries()` 数量直到稳定，错误探测放到之后并加 4 秒超时——所以卡住最多只损失错误详情，绝不影响报告。
- **console 优先，logger 其次。** 见上文"为什么需要它"。
- **没有真 loader 就不写文件。** 裸进程（测试）没有树，让它覆盖真实报告就是污染。

## 测试

```sh
npm test
```

五个文件：`smoke`（挂载与容错、报告形状、落盘与护栏）、`roster`（三种状态、组过滤、嵌套异常展开、超时护栏）、`checks`（逐条 semver 区间、配置文件好坏、漂移的"陈旧声明"与"真会拦"两种判定、peer 门槛的干净与拒收两种情况、工具、端口、恶意 context 下六项全存活）、`compat`（对固定宿主版本逐条验证宿主兼容模型：peer 名过滤、`workspace:` 写法、**自带区间求值器与真 `semver` 的 `includePrerelease` 对拍**、manifest 求值、豁免文件解析含损坏与畸形记录、bundle 发现）、`host-resolution`（用 stub `tools` 服务挂载并运行工具；能找到已安装 dsh 时再用**真实 `defineTool`** 对照参数/输出 schema）。

无 dsh 安装时 `host-resolution.mjs` 会干净跳过；`compat` 里依赖 semver 的断言也会跳过并明说。

## 与 `@linxin666/dsh-doctor` 的关系

那个插件已经在插件健康领域做得很深，本插件**刻意不与它竞争**：没有 supervisor、没有救援舱、没有回滚、没有 Web 控制台、没有客户端半边。差异点是**终端优先**——浏览器还没打开，你就能在已经在看的那个窗口里看到整个安装的状态，而且没有任何需要常驻的服务。

两者可以并存。

## 许可证

MIT
