// dsh-healthcheck — DeepSeek Harness 环境体检插件。
//
// 融入了 sys-doctor / pc-guardian 的体检思想（二次开发）：
//   1. 指标快照 + 历史基线对比（磁盘增量、内存压力、延迟），回答「7 天涨了多少」
//   2. 大目录/缓存 top 排行，定位真正的大头
//   3. 环境事实（工具链可用性）探测
//   4. 分级报告：CRITICAL / WARNING / INFO
//
// dsh 特有体检项（sys-doctor 没有的部分）：
//   - ~/.dsh 目录膨胀：clipboard 图片、sessions、profiles、storages
//   - 插件版本落后检测：对比 npm registry 最新版
//   - 插件完整性：profile 里声明的 bundle 是否都真实安装
//
// 只读设计：本插件只体检和报告，绝不自动删除任何东西。
// 清理动作交给模型根据报告决定（或用户手动执行）。
import { execFile, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
/** Cordis 插件名 — 必须与 cordis.patch.yml 里的 row id 一致。 */
export const name = 'dsh-healthcheck';
export const inject = ['tools', 'systemPrompt'];
export const Config = z.object({
    stateDir: z.string().default(join(homedir(), '.dsh', 'health')),
    historyLimit: z.number().default(200),
    diskWarnPct: z.number().default(80),
    diskCriticalPct: z.number().default(90),
    memoryWarnPct: z.number().default(80),
    latencyWarnMs: z.number().default(150),
    scanTimeoutMs: z.number().default(30_000)
});
function run(cmd, args, timeoutMs) {
    return new Promise((resolve) => {
        execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
            if (err === null)
                resolve({ code: 0, stdout: stdout.toString(), stderr: stderr.toString() });
            else
                resolve({ code: err.code === 'ETIMEDOUT' ? -1 : 1, stdout: stdout?.toString() ?? '', stderr: stderr?.toString() ?? '' });
        });
    });
}
/** 跨平台命令存在性探测：直接执行命令本身，不依赖 shell 内建（Windows 无 command -v）。 */
function commandExists(name) {
    try {
        const probe = spawnSync(name, ['--version'], { stdio: 'ignore', timeout: 5000 });
        if (probe.status === 0)
            return true;
        // --version 可能退出非 0（如部分命令仅接受子命令），此时 fallback 到 -h。
        return spawnSync(name, ['-h'], { stdio: 'ignore', timeout: 5000 }).status === 0;
    }
    catch {
        return false;
    }
}
function humanSize(n) {
    for (const unit of ['B', 'KB', 'MB', 'GB', 'TB']) {
        if (Math.abs(n) < 1024)
            return `${n.toFixed(1)} ${unit}`;
        n /= 1024;
    }
    return `${n.toFixed(1)} PB`;
}
/** 目录字节数（走 du，单目录一次调用，超时安全）。 */
async function dirBytes(dir, timeoutMs) {
    const r = await run('du', ['-sk', dir], timeoutMs);
    if (r.code !== 0)
        return 0;
    const kb = Number(r.stdout.trim().split(/\s+/)[0]);
    return Number.isFinite(kb) ? kb * 1024 : 0;
}
/** macOS 用 /System/Volumes/Data（APFS 系统卷 df 数字误导），其他平台用 /。 */
async function diskInfo() {
    const path = process.platform === 'darwin' ? '/System/Volumes/Data' : '/';
    try {
        const r = await run('df', ['-k', path], 10_000);
        if (r.code !== 0)
            return { path, total: 0, free: 0, used: 0, usedPct: null, error: r.stderr.trim() };
        const line = r.stdout.trim().split('\n').pop() ?? '';
        const parts = line.split(/\s+/);
        const kb = (i) => Number(parts[i]) * 1024;
        const total = kb(1);
        const used = kb(2);
        const free = kb(3);
        const usedPct = total > 0 ? Math.round((used / total) * 1000) / 10 : null;
        return { path, total, free, used, usedPct };
    }
    catch (e) {
        return { path, total: 0, free: 0, used: 0, usedPct: null, error: String(e.message) };
    }
}
/** macOS 内存压力（vm_stat 页统计换算），非 macOS 返回 null。 */
async function memoryPressure() {
    if (process.platform !== 'darwin')
        return { pressurePct: null, freeMb: null };
    const r = await run('vm_stat', [], 10_000);
    if (r.code !== 0)
        return { pressurePct: null, freeMb: null };
    let pageSize = 4096;
    const vals = {};
    for (const line of r.stdout.split('\n')) {
        if (line.includes('page size of')) {
            try {
                pageSize = Number(line.split('of')[1].trim().replace('.', '')) * 1024;
            }
            catch { /* keep default */ }
        }
        if (line.includes(':')) {
            const [k, v] = line.split(':', 1);
            const raw = line.slice(line.indexOf(':') + 1);
            const n = Number(raw.trim().replace('.', '').replace(',', ''));
            if (Number.isFinite(n))
                vals[k.trim()] = n;
        }
    }
    const freePages = vals['Pages free'] ?? 0;
    const active = vals['Pages active'] ?? 0;
    const wired = vals['Pages wired'] ?? 0;
    const speculative = vals['Pages speculative'] ?? 0;
    const compressed = vals['Pages occupied by compressor'] ?? 0;
    const totalUsed = active + wired + speculative + compressed;
    const freeMb = Math.round((freePages * pageSize) / 1024 / 1024);
    // 压力 ≈ (活跃 + 压缩 + 线缆) / 全部非空闲页；粗略但能反映趋势
    const totalPages = freePages + totalUsed + (vals['Pages purgeable'] ?? 0) + (vals['Pages stored in compressor'] ?? 0);
    const pressurePct = totalPages > 0 ? Math.min(100, Math.round((totalUsed / totalPages) * 1000) / 10) : null;
    return { pressurePct, freeMb };
}
/** 网络延迟（ping 8.8.8.8 三次取均值），失败返回 null。 */
async function latencyMs() {
    const args = process.platform === 'darwin'
        ? ['-c', '3', '-i', '0.3', '8.8.8.8']
        : ['-c', '3', '-i', '0.3', '8.8.8.8'];
    const r = await run('ping', args, 15_000);
    if (r.code !== 0)
        return null;
    const m = r.stdout.match(/=\s*([\d.]+)\s*\//);
    if (m === null)
        return null;
    const v = Number(m[1]);
    return Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
}
/** 环境事实：工具链可用性 + 平台信息。 */
async function envFacts() {
    const tools = ['brew', 'npm', 'pnpm', 'node', 'python3', 'git', 'gh', 'zstd'];
    const out = { platform: process.platform, arch: process.arch };
    const toolResults = {};
    for (const t of tools) {
        // 跨平台探测：Node 直接跑命令，不依赖 sh / command -v（Windows 无 sh 与 command 内建）。
        toolResults[t] = commandExists(t);
    }
    out.tools = toolResults;
    return out;
}
/** dsh 数据目录膨胀扫描（~/.dsh 下各子目录）。 */
async function dshDirs(home) {
    const candidates = [
        'clipboard', 'sessions', 'profiles', 'storages', 'health'
    ];
    const out = [];
    for (const c of candidates) {
        const p = join(home, '.dsh', c);
        try {
            const s = await stat(p);
            if (!s.isDirectory())
                continue;
        }
        catch {
            continue;
        }
        out.push({ path: `~/.dsh/${c}`, size: await dirBytes(p, 30_000) });
    }
    return out.sort((a, b) => b.size - a.size);
}
/** 插件版本对比：读 profile package.json 的 bundles，npm 查最新版。 */
async function pluginVersions(profilePkgPath) {
    const out = [];
    try {
        const { readFile } = await import('node:fs/promises');
        const pkg = JSON.parse(await readFile(profilePkgPath, 'utf8'));
        const deps = pkg.dependencies ?? {};
        const bundles = pkg.dsh?.profile?.bundles ?? [];
        const installed = [];
        for (const name of bundles) {
            // bundle 名可能带 scope（@taxueseek/argo-dsh），依赖表里对应名字
            const depName = Object.keys(deps).find((d) => d === name || d.endsWith(`/${name.split('/').pop()}`));
            if (depName === undefined)
                continue;
            const v = String(deps[depName]);
            // file:/github: 链接的本地产物没有 npm 版本，跳过
            if (v.startsWith('file:') || v.startsWith('github:'))
                continue;
            installed.push({ name: depName, version: v });
        }
        for (const { name, version } of installed) {
            const r = await run('npm', ['view', name, 'version', '--json'], 20_000);
            let latest = '';
            if (r.code === 0) {
                try {
                    const parsed = JSON.parse(r.stdout.trim());
                    latest = typeof parsed === 'string' ? parsed : String(parsed);
                }
                catch { /* ignore */ }
            }
            out.push({
                name,
                installed: version,
                latest: latest || null,
                outdated: latest !== '' && latest !== version
            });
        }
    }
    catch (e) {
        out.push({ name: 'profile', error: String(e.message) });
    }
    return out;
}
/** 读取上次快照做趋势对比。 */
async function loadPrevious(stateDir) {
    try {
        const { readFile } = await import('node:fs/promises');
        const raw = await readFile(join(stateDir, 'history.jsonl'), 'utf8');
        const lines = raw.trim().split('\n').filter(Boolean);
        if (lines.length === 0)
            return null;
        const last = JSON.parse(lines[lines.length - 1]);
        return typeof last === 'object' ? last : null;
    }
    catch {
        return null;
    }
}
/** 追加本次快照并裁剪历史。 */
async function saveSnapshot(stateDir, metrics, limit) {
    const { mkdir, readFile, writeFile, rename } = await import('node:fs/promises');
    await mkdir(stateDir, { recursive: true });
    const file = join(stateDir, 'history.jsonl');
    let lines = [];
    try {
        const raw = await readFile(file, 'utf8');
        lines = raw.trim().split('\n').filter(Boolean);
    }
    catch { /* first run */ }
    lines.push(JSON.stringify(metrics));
    lines = lines.slice(-limit);
    const tmp = `${file}.tmp`;
    await writeFile(tmp, lines.join('\n') + '\n', 'utf8');
    await rename(tmp, file);
}
export { saveSnapshot, loadPrevious };
export function classify(severity, text) {
    return { severity, text };
}
export function defineHealthTool(collect, save) {
    return defineTool({
        name: 'health_check',
        description: '对 DeepSeek Harness 运行环境做一次体检：磁盘（APFS 数据卷）、内存压力、网络延迟、' +
            '~/.dsh 各数据目录膨胀、插件版本落后、工具链可用性。' +
            '只读，不删除任何东西。结果分级 CRITICAL/WARNING/INFO，并对比上次体检的趋势。',
        parameters: {},
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    summary: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            critical: { type: 'integer', required: true },
                            warning: { type: 'integer', required: true },
                            info: { type: 'integer', required: true },
                            overall: { type: 'string', required: true }
                        },
                        required: true
                    },
                    findings: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                severity: { type: 'string', required: true },
                                text: { type: 'string', required: true }
                            }
                        }
                    },
                    disk: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            path: { type: 'string', required: true },
                            used_pct: { type: 'number' },
                            free_gb: { type: 'number' },
                            total_gb: { type: 'number' },
                            trend_used_delta_gb: { type: 'number' }
                        },
                        required: true
                    },
                    memory: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            pressure_pct: { type: 'number' },
                            free_mb: { type: 'number' }
                        },
                        required: true
                    },
                    latency_ms: { type: 'number' },
                    dsh_dirs: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                path: { type: 'string', required: true },
                                size_gb: { type: 'number', required: true }
                            }
                        }
                    },
                    plugins: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                name: { type: 'string', required: true },
                                installed: { type: 'string', required: true },
                                latest: { type: 'string' },
                                outdated: { type: 'boolean' }
                            }
                        }
                    },
                    env: {
                        type: 'object',
                        additionalProperties: true,
                        properties: {}
                    }
                }
            },
            render: (_args, value) => {
                const v = value;
                const lines = [];
                lines.push(`# 环境体检报告（${new Date().toISOString().slice(0, 19)}）`);
                lines.push(`总体: ${v.summary.overall} | CRITICAL ${v.summary.critical} / WARNING ${v.summary.warning} / INFO ${v.summary.info}`);
                for (const f of v.findings)
                    lines.push(`- [${f.severity.toUpperCase()}] ${f.text}`);
                if (v.dsh_dirs.length > 0) {
                    lines.push('~/.dsh 数据目录:');
                    for (const d of v.dsh_dirs)
                        lines.push(`  ${d.size_gb.toFixed(1)} GB  ${d.path}`);
                }
                if (v.plugins.length > 0) {
                    lines.push('插件版本:');
                    for (const p of v.plugins) {
                        const latest = typeof p.latest === 'string' ? p.latest : '?';
                        lines.push(`  ${p.name}: ${p.installed}${p.outdated === true ? ` → ${latest}（可升级）` : ''}`);
                    }
                }
                return [{ type: 'text', text: lines.join('\n') }];
            }
        },
        isConcurrencySafe: () => true,
        async execute() {
            const result = await collect();
            await save(result);
            // 转成 schema 期望的 snake_case 视图（strict lossless 校验：未定义的键直接省略）
            return {
                summary: result.summary,
                findings: result.findings,
                disk: {
                    path: result.disk.path,
                    ...(result.disk.usedPct !== null ? { used_pct: result.disk.usedPct } : {}),
                    ...(result.disk.free !== undefined ? { free_gb: Math.round((result.disk.free / 1024 ** 3) * 100) / 100 } : {}),
                    ...(result.disk.total !== undefined ? { total_gb: Math.round((result.disk.total / 1024 ** 3) * 100) / 100 } : {}),
                    ...(result.disk.trendUsedDeltaGb !== null && result.disk.trendUsedDeltaGb !== undefined
                        ? { trend_used_delta_gb: result.disk.trendUsedDeltaGb }
                        : {})
                },
                memory: {
                    ...(result.memory.pressurePct !== null ? { pressure_pct: result.memory.pressurePct } : {}),
                    ...(result.memory.freeMb !== null ? { free_mb: result.memory.freeMb } : {})
                },
                ...(result.latency !== null ? { latency_ms: result.latency } : {}),
                dsh_dirs: result.dshDirs.map((d) => ({
                    path: d.path,
                    size_gb: Math.round((d.size / 1024 ** 3) * 100) / 100
                })),
                plugins: result.plugins.map((p) => ({
                    name: String(p.name),
                    installed: String(p.installed),
                    ...(typeof p.latest === 'string' ? { latest: p.latest } : {}),
                    ...(typeof p.outdated === 'boolean' ? { outdated: p.outdated } : {})
                })),
                env: result.env
            };
        }
    });
}
/** Expand ~/… so cordis patch literals never become cwd-relative `~/`. */
function expandHome(raw) {
    const t = raw.trim();
    if (t === '~')
        return homedir();
    if (t.startsWith('~/') || t.startsWith('~\\'))
        return join(homedir(), t.slice(2));
    return t;
}
function resolvePath(raw) {
    const t = expandHome(raw);
    return isAbsolute(t) ? t : resolve(t);
}
export function apply(ctx, config) {
    const home = homedir();
    const stateDir = resolvePath(config.stateDir);
    const profilePkgPath = join(process.cwd(), 'package.json');
    const collect = async () => {
        const [disk, memory, latency, dirs, plugins, env] = await Promise.all([
            diskInfo(),
            memoryPressure(),
            latencyMs(),
            dshDirs(home),
            pluginVersions(profilePkgPath),
            envFacts()
        ]);
        const prev = await loadPrevious(stateDir);
        // 趋势：磁盘已用增量（GB），对比上次快照
        const prevDisk = (prev?.disk ?? {});
        const trendUsedDeltaGb = disk.used !== undefined && typeof prevDisk.used === 'number'
            ? Math.round(((disk.used - prevDisk.used) / 1024 ** 3) * 10) / 10
            : null;
        const findings = [];
        if (disk.usedPct !== null && disk.usedPct >= config.diskCriticalPct) {
            findings.push(classify('critical', `磁盘使用率 ${disk.usedPct}%（≥${config.diskCriticalPct}%），可用 ${humanSize(disk.free)}`));
        }
        else if (disk.usedPct !== null && disk.usedPct >= config.diskWarnPct) {
            findings.push(classify('warning', `磁盘使用率 ${disk.usedPct}%（≥${config.diskWarnPct}%），可用 ${humanSize(disk.free)}`));
        }
        else if (disk.usedPct !== null) {
            findings.push(classify('info', `磁盘使用率 ${disk.usedPct}%，可用 ${humanSize(disk.free)}`));
        }
        if (trendUsedDeltaGb !== null && trendUsedDeltaGb > 5) {
            findings.push(classify('warning', `磁盘已用较上次体检增加 ${trendUsedDeltaGb} GB，建议检查大目录来源`));
        }
        if (memory.pressurePct !== null && memory.pressurePct >= config.memoryWarnPct) {
            findings.push(classify('warning', `内存压力 ${memory.pressurePct}%（≥${config.memoryWarnPct}%）`));
        }
        else if (memory.pressurePct !== null) {
            findings.push(classify('info', `内存压力 ${memory.pressurePct}%`));
        }
        if (latency !== null && latency >= config.latencyWarnMs) {
            findings.push(classify('warning', `网络延迟 ${latency} ms（≥${config.latencyWarnMs} ms）`));
        }
        else if (latency !== null) {
            findings.push(classify('info', `网络延迟 ${latency} ms`));
        }
        else {
            findings.push(classify('info', '网络延迟不可测（ping 失败或超时）'));
        }
        for (const d of dirs) {
            const gb = Math.round((d.size / 1024 ** 3) * 100) / 100;
            if (gb >= 1)
                findings.push(classify('warning', `~/.dsh/${d.path.split('/').pop()} 已达 ${gb} GB，可考虑清理`));
            else if (gb >= 0.1)
                findings.push(classify('info', `~/.dsh/${d.path.split('/').pop()} ${gb} GB`));
        }
        for (const p of plugins) {
            if (p.outdated === true) {
                findings.push(classify('info', `插件 ${p.name} 可升级：${p.installed} → ${p.latest}`));
            }
        }
        const criticalCount = findings.filter((f) => f.severity === 'critical').length;
        const warningCount = findings.filter((f) => f.severity === 'warning').length;
        const infoCount = findings.filter((f) => f.severity === 'info').length;
        const overall = criticalCount > 0 ? 'CRITICAL' : warningCount > 0 ? 'DEGRADED' : 'HEALTHY';
        return {
            summary: { critical: criticalCount, warning: warningCount, info: infoCount, overall },
            findings,
            disk: { ...disk, trendUsedDeltaGb },
            memory,
            latency,
            dshDirs: dirs,
            plugins,
            env,
            previous: prev
        };
    };
    const save = async (r) => {
        await saveSnapshot(stateDir, {
            timestamp: new Date().toISOString(),
            disk: { used: r.disk.used },
            memory: { pressurePct: r.memory.pressurePct },
            latency: r.latency
        }, config.historyLimit);
    };
    ctx.systemPrompt.section({
        name: 'tool:healthcheck',
        order: 110,
        text: 'The dsh-healthcheck plugin performs read-only environment health checks (disk, memory, latency, ~/.dsh growth, plugin versions). ' +
            'Use health_check when the user asks about disk space, slow performance, or environment problems. It never deletes anything.'
    });
    ctx.tools.register(defineHealthTool(collect, save));
}
