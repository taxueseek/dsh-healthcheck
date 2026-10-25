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
import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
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
    memoryCriticalPct: z.number().default(95),
    latencyWarnMs: z.number().default(150),
    scanTimeoutMs: z.number().default(30_000)
});
function run(cmd, args, timeoutMs) {
    return new Promise((resolve) => {
        execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
            if (err === null)
                resolve({ code: 0, stdout: stdout.toString(), stderr: stderr.toString() });
            else
                resolve({ code: 1, stdout: stdout?.toString() ?? '', stderr: stderr?.toString() ?? '' });
        });
    });
}
/** 跨平台命令存在性：直接扫 PATH 找可执行文件。本质就是「PATH 上有没有这个文件」，
 *  不 spawn 进程、毫秒级、不阻塞事件循环（旧实现串行 spawnSync 最坏 8×10s）。 */
function commandExists(name) {
    const pathEnv = process.env.PATH ?? '';
    const exts = process.platform === 'win32'
        ? (process.env.PATHEXT ?? '.exe;.cmd;.bat;.com').split(';')
        : [''];
    for (const dir of pathEnv.split(delimiter)) {
        if (dir === '')
            continue;
        for (const ext of exts) {
            const full = join(dir, name + ext);
            try {
                // PATH 上与工具同名的目录会过 X_OK（目录 x 位是搜索权限），先确认是文件
                if (!statSync(full).isFile())
                    continue;
                accessSync(full, constants.X_OK);
                return true;
            }
            catch { /* 下一个候选 */ }
        }
    }
    return false;
}
function humanSize(n) {
    for (const unit of ['B', 'KB', 'MB', 'GB', 'TB']) {
        if (Math.abs(n) < 1024)
            return `${n.toFixed(1)} ${unit}`;
        n /= 1024;
    }
    return `${n.toFixed(1)} PB`;
}
/** 目录字节数（走 du，单目录一次调用，超时安全）。失败返回 null，不静默当 0。 */
async function dirBytes(dir, timeoutMs) {
    const r = await run('du', ['-sk', dir], timeoutMs);
    if (r.code !== 0)
        return null;
    const kb = Number(r.stdout.trim().split(/\s+/)[0]);
    return Number.isFinite(kb) ? kb * 1024 : null;
}
/** macOS 用 /System/Volumes/Data（APFS 系统卷 df 数字误导），其他平台用 /。失败返回 null，不写 0 污染趋势快照。 */
async function diskInfo() {
    const path = process.platform === 'darwin' ? '/System/Volumes/Data' : '/';
    try {
        const r = await run('df', ['-k', path], 10_000);
        if (r.code !== 0)
            return { path, total: null, free: null, used: null, usedPct: null, error: r.stderr.trim() || 'df 失败' };
        const line = r.stdout.trim().split('\n').pop() ?? '';
        const parts = line.split(/\s+/);
        const kb = (i) => Number(parts[i]) * 1024;
        const total = kb(1);
        const used = kb(2);
        const free = kb(3);
        if (!Number.isFinite(total) || !Number.isFinite(used) || !Number.isFinite(free)) {
            return { path, total: null, free: null, used: null, usedPct: null, error: 'df 输出无法解析' };
        }
        const usedPct = total > 0 ? Math.round((used / total) * 1000) / 10 : null;
        return { path, total, free, used, usedPct };
    }
    catch (e) {
        return { path, total: null, free: null, used: null, usedPct: null, error: String(e.message) };
    }
}
/** 解析 vm_stat 输出。macOS 数值带千分位逗号且以句点结尾（如 "Pages free:  1,234,567."），须全局去除。 */
export function parseVmStat(text) {
    let pageSize = 4096;
    const vals = {};
    for (const line of text.split('\n')) {
        if (line.includes('page size of')) {
            const sizeMatch = line.match(/page size of\s+(\d+)/);
            if (sizeMatch !== null) {
                const parsed = Number(sizeMatch[1]);
                if (Number.isFinite(parsed) && parsed > 0)
                    pageSize = parsed;
            }
            continue;
        }
        const idx = line.indexOf(':');
        if (idx === -1)
            continue;
        const k = line.slice(0, idx).trim();
        const n = Number(line.slice(idx + 1).trim().replace(/[.,]/g, ''));
        if (k !== '' && Number.isFinite(n))
            vals[k] = n;
    }
    return { pageSize, vals };
}
/** macOS 内存压力（vm_stat 页统计换算），非 macOS 返回 null。 */
async function memoryPressure() {
    if (process.platform !== 'darwin')
        return { pressurePct: null, freeMb: null };
    const r = await run('vm_stat', [], 10_000);
    if (r.code !== 0)
        return { pressurePct: null, freeMb: null };
    const { pageSize, vals } = parseVmStat(r.stdout);
    const freePages = vals['Pages free'] ?? 0;
    const active = vals['Pages active'] ?? 0;
    const inactive = vals['Pages inactive'] ?? 0;
    const wired = vals['Pages wired down'] ?? vals['Pages wired'] ?? 0;
    const speculative = vals['Pages speculative'] ?? 0;
    const compressed = vals['Pages occupied by compressor'] ?? 0;
    const used = active + wired + compressed;
    const freeMbRaw = Math.round((freePages * pageSize) / 1024 / 1024);
    const freeMb = Number.isFinite(freeMbRaw) ? freeMbRaw : null;
    // 压力 ≈ (活跃 + 线缆 + 压缩) / 可编址页总和；分母含 inactive/speculative 等易回收页，粗略但能反映趋势
    const totalPages = freePages + active + inactive + speculative + wired + compressed;
    const pressurePct = totalPages > 0 ? Math.min(100, Math.round((used / totalPages) * 1000) / 10) : null;
    return { pressurePct, freeMb };
}
/** 网络延迟（ping 8.8.8.8 三次取均值，macOS/Linux 输出第二段是 avg），失败返回 null。 */
async function latencyMs() {
    const r = await run('ping', ['-c', '3', '-i', '0.3', '8.8.8.8'], 15_000);
    if (r.code !== 0)
        return null;
    const m = r.stdout.match(/=\s*[\d.]+\/([\d.]+)\//);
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
/** dsh 数据目录膨胀扫描：readdir 全量枚举 ~/.dsh 一级子目录（不预设名单，完全穷尽；软链目录 stat 跟随），并行 du。 */
async function dshDirs(home, timeoutMs) {
    const root = join(home, '.dsh');
    const { readdir } = await import('node:fs/promises');
    let names;
    try {
        const dirEntries = await readdir(root, { withFileTypes: true });
        names = [];
        for (const e of dirEntries) {
            if (e.isDirectory()) {
                names.push(e.name);
                continue;
            }
            // isDirectory() 是 lstat 语义，软链到外置盘的子目录（膨胀高危场景）要 stat 跟随确认
            if (e.isSymbolicLink()) {
                try {
                    if ((await stat(join(root, e.name))).isDirectory())
                        names.push(e.name);
                }
                catch { /* 断链跳过 */ }
            }
        }
    }
    catch {
        return [];
    }
    const out = await Promise.all(names.map(async (c) => ({ path: `~/.dsh/${c}`, size: await dirBytes(join(root, c), timeoutMs) })));
    return out.sort((a, b) => (b.size ?? -1) - (a.size ?? -1));
}
/** 插件版本对比：读 profile package.json 的 bundles，并行 npm 查最新版（旧实现串行，N 包最坏 N×20s）。 */
async function pluginVersions(profilePkgPath, timeoutMs) {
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
        return await Promise.all(installed.map(async ({ name, version }) => {
            const r = await run('npm', ['view', name, 'version', '--json'], timeoutMs);
            let latest = '';
            if (r.code === 0) {
                try {
                    const parsed = JSON.parse(r.stdout.trim());
                    latest = typeof parsed === 'string' ? parsed : String(parsed);
                }
                catch { /* ignore */ }
            }
            return {
                name,
                installed: version,
                latest: latest || null,
                outdated: latest !== '' && latest !== version
            };
        }));
    }
    catch (e) {
        return [{ name: 'profile', error: String(e.message) }];
    }
}
/** 插件行清单：有 entry 但没有活动 fiber 的行就是「没跑起来」的嫌疑行。 */
export function collectEntries(ctx) {
    try {
        const loader = ctx?.get?.('loader');
        if (loader === undefined || typeof loader?.entries !== 'function')
            return null;
        const rows = [];
        for (const entry of loader.entries()) {
            const name = entry?.options?.name;
            if (typeof name !== 'string' || name === '' || name.startsWith('cordis:'))
                continue;
            let id;
            try {
                id = String(entry.id);
            }
            catch {
                id = String(entry?.options?.id ?? '?');
            }
            let hasFiber = false;
            try {
                hasFiber = Boolean(entry?.fiber?.uid);
            }
            catch {
                hasFiber = false;
            }
            let disabled = false;
            try {
                disabled = Boolean(entry?.disabled);
            }
            catch {
                disabled = false;
            }
            rows.push({ id, name, state: disabled ? 'disabled' : hasFiber ? 'running' : 'not-running' });
        }
        rows.sort((a, b) => a.id.localeCompare(b.id));
        return {
            rows,
            total: rows.length,
            active: rows.filter((r) => r.state === 'running').length,
            disabled: rows.filter((r) => r.state === 'disabled').length,
            notRunning: rows.filter((r) => r.state === 'not-running').length
        };
    }
    catch {
        return null;
    }
}
/** patch 文本里的重复行 id（重复 id 只有首行生效，后续被静默忽略）。 */
export function scanPatchText(text) {
    const idCount = new Map();
    for (const rawLine of text.split('\n')) {
        const m = /^-\s*id:\s*['"]?([^'"\s]+)['"]?/.exec(rawLine.trim());
        if (m !== null)
            idCount.set(m[1], (idCount.get(m[1]) ?? 0) + 1);
    }
    return [...idCount.entries()].filter(([, c]) => c > 1).map(([id, count]) => ({ id, count }));
}
/** 宿主事实采集：插件行 + patch 扫描 + 运行时版本。任何一段拿不到都不炸。 */
export async function collectHostFacts(ctx) {
    const runtime = {
        node: process.versions.node,
        electron: process.versions.electron,
        loaderApi: undefined
    };
    try {
        const internal = ctx?.get?.('loader')?.internal;
        if (internal?.version !== undefined)
            runtime.loaderApi = String(internal.version);
    }
    catch { /* loader 不可用时无 loaderApi */ }
    const rawEntries = collectEntries(ctx);
    const entries = rawEntries === null
        ? null
        : {
            total: rawEntries.total,
            active: rawEntries.active,
            disabled: rawEntries.disabled,
            notRunning: rawEntries.notRunning,
            notRunningRows: rawEntries.rows.filter((r) => r.state === 'not-running')
        };
    let patch = null;
    try {
        const profile = ctx?.get?.('profileContext');
        const patchPath = profile?.patchPath;
        if (typeof patchPath === 'string') {
            const { readFile } = await import('node:fs/promises');
            let text = '';
            try {
                text = await readFile(patchPath, 'utf8');
            }
            catch { /* patch 文件读不到按无重复处理 */ }
            const duplicateIds = text === '' ? [] : scanPatchText(text);
            const missingBundles = [];
            const bundles = Array.isArray(profile?.startedBundles) ? profile.startedBundles : [];
            const { existsSync } = await import('node:fs');
            for (const b of bundles) {
                // @deepseek-ai/* 随宿主发行，不在 profile/node_modules 里，查它全是误报
                if (typeof b !== 'string' || b.startsWith('@deepseek-ai/'))
                    continue;
                if (typeof profile?.dir === 'string' && !existsSync(join(profile.dir, 'node_modules', b))) {
                    missingBundles.push(b);
                }
            }
            patch = { path: patchPath, duplicateIds, missingBundles };
        }
    }
    catch {
        patch = null;
    }
    return { available: entries !== null || patch !== null, entries, patch, runtime };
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
export function defineHealthTool(collect, save) {
    return defineTool({
        name: 'health_check',
        description: '对 DeepSeek Harness 运行环境做一次体检：磁盘（APFS 数据卷）、内存压力、网络延迟、' +
            '~/.dsh 各数据目录膨胀、插件版本落后、工具链可用性，以及 DSH 宿主自身（插件行运行状态、patch 重复 id、缺失 bundle）。' +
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
                    },
                    host: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            available: { type: 'boolean', required: true },
                            entries_total: { type: 'integer' },
                            entries_active: { type: 'integer' },
                            entries_disabled: { type: 'integer' },
                            entries_not_running: { type: 'integer' },
                            entries_not_running_rows: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    additionalProperties: false,
                                    properties: {
                                        id: { type: 'string', required: true },
                                        name: { type: 'string', required: true },
                                        state: { type: 'string', required: true }
                                    }
                                }
                            },
                            patch_path: { type: 'string' },
                            patch_duplicate_ids: { type: 'array', items: { type: 'string' } },
                            patch_missing_bundles: { type: 'array', items: { type: 'string' } },
                            runtime: {
                                type: 'object',
                                additionalProperties: false,
                                properties: {
                                    node: { type: 'string', required: true },
                                    electron: { type: 'string' },
                                    loader_api: { type: 'string' }
                                },
                                required: true
                            }
                        },
                        required: true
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
                const host = v.host;
                if (host?.available === true) {
                    lines.push('DSH 宿主:');
                    const e = host.entries;
                    if (e !== null && e !== undefined) {
                        let line = `  插件行: ${e.active}/${e.total} 运行中`;
                        if (e.disabled > 0)
                            line += `，${e.disabled} 已禁用`;
                        if (e.notRunning > 0)
                            line += `，${e.notRunning} 未运行`;
                        lines.push(line);
                        for (const r of (host.entries_not_running_rows ?? []).slice(0, 5)) {
                            lines.push(`    [未运行] ${r.name} (${r.id})`);
                        }
                    }
                    if (host.patch !== null && host.patch !== undefined) {
                        for (const id of host.patch_duplicate_ids ?? [])
                            lines.push(`    [patch 重复 id] ${id}`);
                        for (const b of host.patch_missing_bundles ?? [])
                            lines.push(`    [bundle 缺失] ${b}`);
                    }
                    const rt = host.runtime;
                    if (rt !== null && rt !== undefined) {
                        lines.push(`  运行时: node ${rt.node}` +
                            (rt.electron !== undefined ? ` / electron ${rt.electron}` : '') +
                            (rt.loader_api !== undefined ? ` / loader ${rt.loader_api}` : ''));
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
                    ...(typeof result.disk.free === 'number'
                        ? { free_gb: Math.round((result.disk.free / 1024 ** 3) * 100) / 100 }
                        : {}),
                    ...(typeof result.disk.total === 'number'
                        ? { total_gb: Math.round((result.disk.total / 1024 ** 3) * 100) / 100 }
                        : {}),
                    ...(result.disk.trendUsedDeltaGb !== null && result.disk.trendUsedDeltaGb !== undefined
                        ? { trend_used_delta_gb: result.disk.trendUsedDeltaGb }
                        : {})
                },
                memory: {
                    ...(result.memory.pressurePct !== null ? { pressure_pct: result.memory.pressurePct } : {}),
                    ...(result.memory.freeMb !== null ? { free_mb: result.memory.freeMb } : {})
                },
                ...(result.latency !== null ? { latency_ms: result.latency } : {}),
                dsh_dirs: result.dshDirs
                    .filter((d) => d.size !== null)
                    .map((d) => ({
                    path: d.path,
                    size_gb: Math.round((d.size / 1024 ** 3) * 100) / 100
                })),
                plugins: result.plugins
                    .filter((p) => p.outdated !== undefined)
                    .map((p) => ({
                    name: String(p.name),
                    installed: String(p.installed),
                    ...(typeof p.latest === 'string' ? { latest: p.latest } : {}),
                    ...(typeof p.outdated === 'boolean' ? { outdated: p.outdated } : {})
                })),
                env: result.env,
                host: {
                    available: result.host.available,
                    ...(result.host.entries !== null
                        ? {
                            entries_total: result.host.entries.total,
                            entries_active: result.host.entries.active,
                            entries_disabled: result.host.entries.disabled,
                            entries_not_running: result.host.entries.notRunning,
                            ...(result.host.entries.notRunning > 0
                                ? {
                                    entries_not_running_rows: result.host.entries.notRunningRows
                                        .slice(0, 5)
                                        .map((r) => ({ id: r.id, name: r.name, state: r.state }))
                                }
                                : {})
                        }
                        : {}),
                    ...(result.host.patch !== null
                        ? {
                            patch_path: result.host.patch.path ?? undefined,
                            patch_duplicate_ids: result.host.patch.duplicateIds.map((d) => d.id),
                            patch_missing_bundles: [...result.host.patch.missingBundles]
                        }
                        : {}),
                    runtime: {
                        node: result.host.runtime.node,
                        ...(result.host.runtime.electron !== undefined ? { electron: result.host.runtime.electron } : {}),
                        ...(result.host.runtime.loaderApi !== undefined ? { loader_api: result.host.runtime.loaderApi } : {})
                    }
                }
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
export function apply(ctx, partialConfig = {}) {
    // patch 里漏配任何一项都不该炸整行：全部兜底到 Config 声明的默认值
    const config = {
        stateDir: partialConfig.stateDir ?? join(homedir(), '.dsh', 'health'),
        historyLimit: partialConfig.historyLimit ?? 200,
        diskWarnPct: partialConfig.diskWarnPct ?? 80,
        diskCriticalPct: partialConfig.diskCriticalPct ?? 90,
        memoryWarnPct: partialConfig.memoryWarnPct ?? 80,
        memoryCriticalPct: partialConfig.memoryCriticalPct ?? 95,
        latencyWarnMs: partialConfig.latencyWarnMs ?? 150,
        scanTimeoutMs: partialConfig.scanTimeoutMs ?? 30_000
    };
    const home = homedir();
    const stateDir = resolvePath(config.stateDir);
    const profilePkgPath = join(process.cwd(), 'package.json');
    const collect = async () => {
        const [disk, memory, latency, dirs, plugins, env, host] = await Promise.all([
            diskInfo(),
            memoryPressure(),
            latencyMs(),
            dshDirs(home, config.scanTimeoutMs),
            pluginVersions(profilePkgPath, config.scanTimeoutMs),
            envFacts(),
            collectHostFacts(ctx)
        ]);
        const prev = await loadPrevious(stateDir);
        // 趋势：磁盘已用增量（GB），对比上次快照（df 失败的 null 快照会被 typeof 检查跳过）
        const prevDisk = (prev?.disk ?? {});
        const trendUsedDeltaGb = typeof disk.used === 'number' && typeof prevDisk.used === 'number'
            ? Math.round(((disk.used - prevDisk.used) / 1024 ** 3) * 10) / 10
            : null;
        const findings = [];
        if (disk.usedPct === null) {
            findings.push({ severity: 'warning', text: `磁盘使用率不可测（${disk.error ?? 'df 失败'}）` });
        }
        else if (disk.usedPct >= config.diskCriticalPct) {
            findings.push({ severity: 'critical', text: `磁盘使用率 ${disk.usedPct}%（≥${config.diskCriticalPct}%），可用 ${humanSize(disk.free ?? 0)}` });
        }
        else if (disk.usedPct >= config.diskWarnPct) {
            findings.push({ severity: 'warning', text: `磁盘使用率 ${disk.usedPct}%（≥${config.diskWarnPct}%），可用 ${humanSize(disk.free ?? 0)}` });
        }
        else {
            findings.push({ severity: 'info', text: `磁盘使用率 ${disk.usedPct}%，可用 ${humanSize(disk.free ?? 0)}` });
        }
        if (trendUsedDeltaGb !== null && trendUsedDeltaGb > 5) {
            findings.push({ severity: 'warning', text: `磁盘已用较上次体检增加 ${trendUsedDeltaGb} GB，建议检查大目录来源` });
        }
        if (memory.pressurePct !== null && memory.pressurePct >= config.memoryCriticalPct) {
            findings.push({ severity: 'critical', text: `内存压力 ${memory.pressurePct}%（≥${config.memoryCriticalPct}%）` });
        }
        else if (memory.pressurePct !== null && memory.pressurePct >= config.memoryWarnPct) {
            findings.push({ severity: 'warning', text: `内存压力 ${memory.pressurePct}%（≥${config.memoryWarnPct}%）` });
        }
        else if (memory.pressurePct !== null) {
            findings.push({ severity: 'info', text: `内存压力 ${memory.pressurePct}%` });
        }
        if (latency !== null && latency >= config.latencyWarnMs) {
            findings.push({ severity: 'warning', text: `网络延迟 ${latency} ms（≥${config.latencyWarnMs} ms）` });
        }
        else if (latency !== null) {
            findings.push({ severity: 'info', text: `网络延迟 ${latency} ms` });
        }
        else {
            findings.push({ severity: 'info', text: '网络延迟不可测（ping 失败或超时）' });
        }
        for (const d of dirs) {
            const label = `~/.dsh/${d.path.split('/').pop()}`;
            if (d.size === null) {
                findings.push({ severity: 'info', text: `${label} 无法测量（du 超时或权限不足）` });
                continue;
            }
            const gb = Math.round((d.size / 1024 ** 3) * 100) / 100;
            if (gb >= 1)
                findings.push({ severity: 'warning', text: `${label} 已达 ${gb} GB，可考虑清理` });
            else if (gb >= 0.1)
                findings.push({ severity: 'info', text: `${label} ${gb} GB` });
        }
        for (const p of plugins) {
            if (typeof p.error === 'string') {
                findings.push({ severity: 'info', text: `插件清单不可读（${p.error}），未做版本对比` });
                continue;
            }
            if (p.outdated === true) {
                findings.push({ severity: 'info', text: `插件 ${p.name} 可升级：${p.installed} → ${p.latest}` });
            }
        }
        if (host.entries !== null) {
            const e = host.entries;
            if (e.notRunning > 0) {
                const names = e.notRunningRows.slice(0, 3).map((r) => r.name).join(', ');
                findings.push({
                    severity: 'warning',
                    text: `宿主插件行 ${e.notRunning}/${e.total} 未运行（可能 import 或 apply 失败）：${names}${e.notRunning > 3 ? ' 等' : ''}`
                });
            }
            else {
                findings.push({ severity: 'info', text: `宿主插件行 ${e.active}/${e.total} 运行中` });
            }
        }
        if (host.patch !== null) {
            for (const d of host.patch.duplicateIds) {
                findings.push({ severity: 'warning', text: `patch 存在重复 id「${d.id}」（出现 ${d.count} 次，仅首行生效）` });
            }
            if (host.patch.missingBundles.length > 0) {
                findings.push({ severity: 'critical', text: `profile 声明的 bundle 未安装：${host.patch.missingBundles.join(', ')}` });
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
            host
        };
    };
    const save = async (r) => {
        await saveSnapshot(stateDir, {
            timestamp: new Date().toISOString(),
            disk: { used: r.disk.used },
            memory: { pressurePct: r.memory.pressurePct },
            latency: r.latency,
            host: { notRunning: r.host.entries?.notRunning ?? null }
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
