# Changelog

## 0.2.1（2026-10-25）

奥卡姆剃刀 / 第一性原理 / MECE 三原则优化：修真 bug、全面并行化、检查项补全。

### 修复

- **内存压力公式重复计入**：分母把不存在的 `Pages stored in compressor` 键与 `Pages occupied by compressor` 重复相加；修正为按真实页类求和（分母含 inactive/speculative 等易回收页）
- **vm_stat 数值解析健壮化**：数值以句点结尾、部分系统带千分位逗号（如 `Pages free:  1,234,567.`），旧实现 `.replace('.', '').replace(',', '')` 只去首个分隔符，含千分位的行会 NaN 落 0 兜底；抽出 `parseVmStat` 纯函数全局去除（附两种形态回归测试）
- **`scanTimeoutMs` 配置从未生效**：du 与 npm 查询各自写死超时，配置项形同虚设；现已穿透到所有扫描
- **du 失败静默当 0**：目录扫描超时/失败会被当成「0 字节」混进报告；现在失败显式报「无法测量」，且不进 `dsh_dirs` 输出

### 对抗性审查修复

- 删除 `prepare: pnpm run build` 脚本回归：33251d4 曾以「pnpm>=10 阻断未 allowlist 的 prepare」为由删除，lib 已 vendor 进仓，保留它只会在 pnpm 安装路径上炸
- df 失败不再把 `used: 0` 写进趋势快照（否则下次体检误报「磁盘已用激增」）；失败时显式报「磁盘不可测」，`free_gb/total_gb` 不再以 0 输出
- `~/.dsh` 全扫跟随符号链接子目录（`isDirectory()` 是 lstat 语义，软链 sessions 到外置盘的场景原先会漏检）
- ping 延迟改取 avg（原正则捕获的是 min，与「取均值」注释不符）
- 工具链探测拒绝 PATH 上与命令同名的目录（目录 x 位是搜索权限，原先会误报可用）
- 插件清单不可读时显式报 finding，输出面不再出现 `"undefined"`

### 性能

- 插件版本查询与 `~/.dsh` 目录扫描全并行（原为串行，N 个插件最坏 N×20s）
- 工具链探测从逐个 `spawnSync`（8 项最坏 80s 且阻塞事件循环）改为纯 fs PATH 扫描，毫秒级
- 真机实测端到端体检 1.1s（27 个目录 du + npm 查询 + ping 全并行）

### MECE

- `~/.dsh` 膨胀扫描从硬编码 5 个候选目录改为 readdir 全量枚举一级子目录（实测枚举出 27 个，`dsh-browser` 等原名单外目录不再漏检）
- 内存压力补 CRITICAL 档（`memoryCriticalPct`，默认 95），与磁盘 80/90 双档对齐

### 减法

- 删除与实现完全相同的平台假分支（ping 参数）、恒真的死条件、死 import（`hostname`）、误导性 `split(limit)` 解构、纯转发函数 `classify`、无人消费的 `HealthResult.previous` 字段、`src/*.bak` 残留

## 0.2.0（2026-10-25）

适配 DSH 0.2.1 线（宿主 0.2.1-rc.2/rc.3），并借鉴 [louisyeaaah/dsh-doctor](https://github.com/louisyeaaah/dsh-doctor) 新增宿主自身体检。

### 新增

- **DSH 宿主自身体检**（借鉴 dsh-doctor，只读）：
  - 插件行状态统计：经 `ctx.get('loader')` 遍历 `loader.entries()`，报告运行中 / 已禁用 / 未运行行数；有 entry 但没有活动 fiber 的行会列出名称（通常意味着模块 import 或插件 apply 失败），WARNING
  - patch 重复 id 扫描：读 `profileContext.patchPath` 检测重复行 id（重复 id 仅首行生效），WARNING
  - 缺失 bundle 检测：profile 声明且已启动的 bundle 在 `profile/node_modules` 下找不到即报 CRITICAL（`@deepseek-ai/*` 随宿主发行，自动跳过）
  - 宿主运行时版本：node / electron / loader API 版本随报告输出
- 历史快照新增 `host.notRunning` 字段，未运行行数也可看趋势

### 改进

- **配置全面兜底**：patch 里漏配任何 config 字段（如 `stateDir`）不再导致插件行加载失败，自动落到内置默认值
- **peer 窗口区间化**：`@deepseek-ai/dsh-tools` 改为 `>=0.1.0-rc.6 <0.3.0-0`、`@deepseek-ai/schemastery` 改为 `>=3.18.1 <4.0.0-0`，兼容 0.1.x / 0.2.x 全部 prerelease 宿主线（原 `^0.2.0-rc.1` 按 semver prerelease 规则匹配不到 0.2.1-rc.x 宿主）
- package.json 增加 `dsh.manifestVersion: 1` 与 `engines.node >=22`

### 验证

- 单元测试 13 项全绿（新增宿主检查 7 项）
- plugin-fast-adapt 内存冒烟通过（8ms，注册 `health_check`）
- plugin-fast-adapt 四维审计 100/100（此前弹性维度 70，两项 HIGH 均为 peer 窗口问题，已修复）

## 0.1.1
- 增加历史基线趋势对比：磁盘 / 内存 / 延迟 / ~/.dsh 膨胀 / 插件版本落后。

## 0.1.0
- 首版：`health_check` 只读体检 dsh 环境，产出 CRITICAL / WARNING / INFO 分级报告。
