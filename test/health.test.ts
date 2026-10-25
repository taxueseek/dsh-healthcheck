// dsh-healthcheck 体检核心逻辑测试：指标收集、趋势对比、分级报告。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectEntries, collectHostFacts, loadPrevious, parseVmStat, saveSnapshot, scanPatchText } from '../src/index.ts'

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

// —— 宿主自身体检（借鉴 dsh-doctor 的部分）——

test('parseVmStat 解析千分位逗号与句点结尾的 vm_stat 行', () => {
  // vm_stat 数值以句点结尾；部分系统带千分位逗号——两种形态都必须正确（旧实现只去首个分隔符）
  const out = parseVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  1,234,567.\nPages active:  2,000.\nBad: x\n')
  assert.equal(out.pageSize, 16384)
  assert.equal(out.vals['Pages free'], 1234567)
  assert.equal(out.vals['Pages active'], 2000)
  assert.equal(out.vals['Bad'], undefined)
  // 无千分位的真实形态（大数值）
  const plain = parseVmStat('Pages free:  4446.\n"Translation faults":  61050021.')
  assert.equal(plain.vals['Pages free'], 4446)
  assert.equal(plain.vals['"Translation faults"'], 61050021)
})

test('parseVmStat 非正数页大小回落默认，坏值不写入', () => {
  const out = parseVmStat('Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages free: 100.\n')
  assert.equal(out.pageSize, 4096)
  assert.equal(out.vals['Pages free'], 100)
})

test('scanPatchText 找出重复 id', () => {
  const text = ['- insert:', '    - id: a', '    - id: b', '    - id: a', '- replace:', '    - id: c'].join('\n')
  assert.deepEqual(scanPatchText(text), [{ id: 'a', count: 2 }])
})

test('scanPatchText 无重复与空文本返回空', () => {
  assert.deepEqual(scanPatchText('- id: a\n- id: b'), [])
  assert.deepEqual(scanPatchText(''), [])
})

test('collectEntries 统计插件行状态并跳过 cordis 内部行', () => {
  const ctx = {
    get: (name: string) =>
      name === 'loader'
        ? {
            entries: () => [
              { options: { name: 'a-plugin' }, fiber: { uid: 1 } },
              { options: { name: 'b-plugin' } },
              { options: { name: 'c-plugin' }, disabled: true },
              { options: { name: 'cordis:internal' }, fiber: { uid: 2 } }
            ]
          }
        : undefined
  }
  const e = collectEntries(ctx)
  assert.equal(e?.total, 3)
  assert.equal(e?.active, 1)
  assert.equal(e?.disabled, 1)
  assert.equal(e?.notRunning, 1)
})

test('collectEntries 无 loader 返回 null 不炸', () => {
  assert.equal(collectEntries({ get: () => undefined }), null)
  assert.equal(collectEntries(undefined), null)
})

test('collectHostFacts 汇总插件行与 patch 扫描', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-'))
  const patchPath = join(dir, 'cordis.patch.yml')
  await writeFile(patchPath, '- id: x\n- id: x\n- id: y\n', 'utf8')
  const ctx = {
    get: (name: string) => {
      if (name === 'loader') return { entries: () => [{ options: { name: 'p' }, fiber: { uid: 1 } }] }
      if (name === 'profileContext')
        return { dir, patchPath, startedBundles: ['@deepseek-ai/dsh-web', 'ghost-bundle'] }
      return undefined
    }
  }
  const facts = await collectHostFacts(ctx)
  assert.equal(facts.available, true)
  assert.equal(facts.entries?.total, 1)
  assert.deepEqual(facts.patch?.duplicateIds, [{ id: 'x', count: 2 }])
  // @deepseek-ai/* 随宿主发行不算缺失
  assert.deepEqual(facts.patch?.missingBundles, ['ghost-bundle'])
})

test('collectHostFacts 无任何服务时 available false 且不炸', async () => {
  const facts = await collectHostFacts(undefined)
  assert.equal(facts.available, false)
  assert.equal(facts.entries, null)
  assert.equal(facts.patch, null)
  assert.equal(facts.runtime.node, process.versions.node)
})

test('collectHostFacts patch 文件读不到时不炸', async () => {
  const ctx = {
    get: (name: string) =>
      name === 'profileContext' ? { dir: tmpdir(), patchPath: join(tmpdir(), 'no-such-patch.yml'), startedBundles: [] } : undefined
  }
  const facts = await collectHostFacts(ctx)
  assert.equal(facts.available, true)
  assert.deepEqual(facts.patch?.duplicateIds, [])
  assert.deepEqual(facts.patch?.missingBundles, [])
})
