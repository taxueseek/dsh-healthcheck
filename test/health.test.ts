// dsh-healthcheck 体检核心逻辑测试：指标收集、趋势对比、分级报告。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classify, loadPrevious, saveSnapshot } from '../src/index.ts'
import type { HealthResult } from '../src/index.ts'

function fakeResult(overrides: Partial<HealthResult> = {}): HealthResult {
  return {
    summary: { critical: 0, warning: 0, info: 1, overall: 'HEALTHY' },
    disk: { path: '/', total: 1e12, free: 5e11, used: 5e11, usedPct: 50 },
    memory: { pressurePct: 30, freeMb: 4096 },
    latency: 20,
    dshDirs: [],
    plugins: [],
    env: { platform: 'darwin' },
    previous: null,
    ...overrides
  }
}

test('classify 返回分级与文本', () => {
  const c = classify('warning', '磁盘 85%')
  assert.equal(c.severity, 'warning')
  assert.equal(c.text, '磁盘 85%')
})

test('saveSnapshot 追加并裁剪历史', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-health-'))
  const m = { timestamp: '2026-01-01T00:00:00', disk: { used: 10 } }
  await saveSnapshot(dir, m, 5)
  await saveSnapshot(dir, { timestamp: '2026-01-02T00:00:00', disk: { used: 20 } }, 5)
  const raw = await readFile(join(dir, 'history.jsonl'), 'utf8')
  const lines = raw.trim().split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[1], /2026-01-02/)
})

test('saveSnapshot 裁剪超过上限', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-health-'))
  for (let i = 0; i < 8; i++) {
    await saveSnapshot(dir, { timestamp: `2026-01-0${i + 1}T00:00:00`, disk: { used: i } }, 3)
  }
  const raw = await readFile(join(dir, 'history.jsonl'), 'utf8')
  assert.equal(raw.trim().split('\n').length, 3)
})

test('loadPrevious 返回最后一条', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-health-'))
  await saveSnapshot(dir, { timestamp: 'a', disk: { used: 1 } }, 5)
  await saveSnapshot(dir, { timestamp: 'b', disk: { used: 2 } }, 5)
  const prev = await loadPrevious(dir)
  assert.equal(prev?.timestamp, 'b')
})

test('loadPrevious 无文件返回 null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-health-'))
  assert.equal(await loadPrevious(dir), null)
})

test('loadPrevious 容忍损坏行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-health-'))
  await writeFile(join(dir, 'history.jsonl'), 'NOT JSON\n{"timestamp":"ok","disk":{"used":3}}\n', 'utf8')
  const prev = await loadPrevious(dir)
  assert.equal(prev?.timestamp, 'ok')
})
