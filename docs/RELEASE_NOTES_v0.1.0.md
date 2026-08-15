# dsh-healthcheck v0.1.0 发布说明

**版本**：0.1.0
**定位**：DeepSeek Harness 环境体检——磁盘/内存/延迟/缓存膨胀/插件版本落后，一次体检出分级报告，只读不删。

---

## 这次有什么（通俗版）

**以前**：dsh 环境出问题（磁盘快满、插件版本落后、~/.dsh 越积越大），没人提醒，全靠自己发现。想体检得手动跑一堆命令拼报告。

**现在**：一个 `health_check` 工具：

- **磁盘**：按 APFS 数据卷（`/System/Volumes/Data`）算真实可用空间，≥90% 标 CRITICAL、≥80% 标 WARNING
- **趋势**：对比上次体检，磁盘增量 >5GB 直接提示「查一下大目录来源」（借鉴 pc-guardian 的历史基线思路）
- **内存**：vm_stat 换算内存压力，≥80% 标 WARNING
- **网络**：ping 8.8.8.8 平均延迟，≥150ms 标 WARNING
- **~/.dsh 膨胀**：clipboard 图片、sessions、profiles、storages 逐个目录量大小，≥1GB 提示清理
- **插件版本**：自动对比 npm registry，发现落后直接列出（你现在的 `dsh-context` 0.5.0 → 0.7.3 就会被抓到）
- **工具链**：brew/npm/pnpm/node/python3/git/gh/zstd 可用性

**怎么用**：跟模型说「体检一下」或「看看磁盘」即可，返回分级报告。

## 安全

- 只读：只体检和报告，绝不自动删除任何东西
- 清理动作由模型根据报告建议、你确认后执行
- 历史基线只存关键指标（磁盘已用、内存压力、延迟），不存对话内容

## 安装

```bash
dsh plugin --profile web add "github:taxueseek/dsh-healthcheck#main&path:."
```

重启 `dsh web` 生效。

## 依赖

- DeepSeek Harness（dsh）web profile
- macOS（磁盘 APFS 路径与 vm_stat 内存指标；非 macOS 自动降级为可测项）

## 相关

- 方法论借鉴：sys-doctor / pc-guardian 的「快照 + 基线 + 趋势」体检法
