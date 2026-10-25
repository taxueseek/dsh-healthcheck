# dsh-healthcheck v0.2.1 发布说明

**版本**：0.2.1（上一发布版 0.1.1）
**定位**：DeepSeek Harness 体检插件——环境体检（磁盘/内存/延迟/缓存膨胀/插件版本/工具链）+ DSH 宿主自身体检（插件行/patch/缺包），一次体检出分级报告，只读不删。

---

## 相对上一版改进（通俗版）

**适配最新宿主**：以前插件声明的兼容窗口收不到 0.2.1 线宿主（semver 预发布匹配规则），在 dsh 0.2.1-rc.2/rc.3 上有兼容风险；现在 peer 窗口改为区间写法，0.1.x / 0.2.x 全部预发布宿主线都收。

**配置漏配不再炸行**：以前 cordis.patch.yml 里漏写任何一个配置项（比如 stateDir），插件行直接加载失败；现在全部字段自动落到内置默认值，patch 里一个配置都不写也能跑。

**内存压力终于可信**：旧实现对 vm_stat 输出的解析有缺陷（数值以句点结尾、部分系统带千分位逗号，只处理了首个分隔符），大数值会解析失败落 0 兜底，压力值失真；现在解析器对各种形态都健壮，且修正了压力公式重复计入压缩页的问题。

**体检提速**：以前插件版本查询、目录扫描、工具链探测全是串行（最坏要等好几分钟，探测还阻塞事件循环）；现在全部并行，工具链探测改走 PATH 文件扫描不再 spawn 进程。真机实测端到端约 1 秒。

**失败不再装好人**：以前 df 或 du 失败会静默按「0 字节」出报告，df 失败还会把 0 写进历史基线，下次体检误报「磁盘已用激增几十 GB」；现在失败显式报「不可测」，不再污染趋势。

**修了一堆小毛病**：ping 取的其实是最小值不是均值（现在取 avg）；`scanTimeoutMs` 配置项以前从未生效（现已穿透到所有扫描）；工具链探测不会把 PATH 上同名的目录误报成命令可用。

## 新增能力

**DSH 宿主自身体检**（借鉴 louisyeaaah/dsh-doctor，只读）：

- **插件行状态**：哪些插件行没跑起来（有加载记录但没有活动实例，通常是 import 或 apply 失败）直接点名，WARNING
- **patch 重复 id**：重复 id 只有首行生效、后续被静默忽略，现在会报出来
- **缺失 bundle**：profile 声明并启动的 bundle 在 node_modules 里找不到即报 CRITICAL（`@deepseek-ai/*` 随宿主发行自动跳过）
- **宿主运行时**：node / electron / loader 版本随报告输出

**~/.dsh 膨胀全扫描**：以前只查硬编码的 5 个候选目录（clipboard/sessions/profiles/storages/health），现在 readdir 全量枚举一级子目录（实测 27 个），软链到外置盘的目录也会跟随统计，≥1GB 照常 WARNING。

**内存 CRITICAL 档**：以前内存只有 WARNING 档，现在 ≥95% 报 CRITICAL（`memoryCriticalPct` 可调），与磁盘双档对齐。

## 打开方式

- 无新增开关，升级后默认全部生效；patch 里已有配置原样兼容
- 新增可选配置 `memoryCriticalPct`（默认 95），不写就用默认值
- 历史基线文件 `~/.dsh/health/history.jsonl` 原样沿用，快照新增 `host.notRunning` 字段，旧记录无需迁移

## 安全

- 只读设计不变：只体检和报告，绝不自动删除任何东西
- 宿主体检全程 `ctx.get()` 容错获取，宿主服务拿不到就降级跳过，不影响环境体检
- 历史基线只存关键指标，不存对话内容

## 安装

```sh
dsh plugin --profile web add "github:taxueseek/dsh-healthcheck#main&path:."
```

重启 dsh web 生效。已装旧版的直接 `dsh plugin update` 或重新 add 后重启即可。

## 依赖

- DeepSeek Harness（dsh）：`>=0.1.0-rc.6 <0.3.0-0`（0.1.x / 0.2.x 全线，含 0.2.1-rc.3）
- Node.js：`>=22`
- macOS 体验最全（APFS 磁盘路径、vm_stat 内存）；非 macOS 自动降级为可测项

## 相关

- 宿主诊断思路借鉴：[louisyeaaah/dsh-doctor](https://github.com/louisyeaaah/dsh-doctor)
- 体检方法论借鉴：sys-doctor / pc-guardian 的「快照 + 基线 + 趋势」
- 适配与审计工具：plugin-fast-adapt（code-scan 零命中、四维审计 100/100 后才发版）
