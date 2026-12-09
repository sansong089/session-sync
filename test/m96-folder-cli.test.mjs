// M96 测试：CLI 端到端闭环（export / list|show|status|import --from-dir / verify --expect-dir / 跨机收敛）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxEnv } from './matrix-home.mjs';

const BIN = path.join(import.meta.dirname, '..', 'bin', 'ai-session-import.mjs');

function tmpRoot(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ss-m96-${name}-`));
}

function cli(home, args, lockDir) {
  const env = sandboxEnv(home, { SESSION_SYNC_LOCK_DIR: lockDir });
  const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8' });
  return { code: r.status, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
}

function cliJson(home, args, lockDir) {
  const r = cli(home, args, lockDir);
  let json = null;
  try {
    json = JSON.parse(r.out);
  } catch {
    /* 留给调用方断言 */
  }
  return { ...r, json };
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function seedCodexSession(home, id, cwd, turns, { projectName = '' } = {}) {
  const file = path.join(home, '.codex', 'sessions', '2026', '10', '08', `rollout-2026-10-08T00-00-00-${id}.jsonl`);
  const rows = [
    { timestamp: '2026-10-08T00:00:00.000Z', type: 'session_meta', payload: { id, session_id: id, timestamp: '2026-10-08T00:00:00.000Z', cwd, git: { branch: 'main' } } },
  ];
  turns.forEach((t, i) => {
    rows.push({
      timestamp: `2026-10-08T00:0${i}:01.000Z`,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: t.u }] },
    });
    rows.push({
      timestamp: `2026-10-08T00:0${i}:02.000Z`,
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t.a }] },
    });
  });
  writeJsonl(file, rows);
  if (projectName) {
    fs.writeFileSync(
      path.join(home, '.codex', '.codex-global-state.json'),
      JSON.stringify({ 'local-projects': { p1: { name: projectName, rootPaths: [cwd] } } }, null, 2),
      'utf8',
    );
  }
  return file;
}

test('端到端跨机往返收敛：codex → export → 另机 claude 续写 → 回导文件夹 → 原机 codex 原地 append', () => {
  const root = tmpRoot('roundtrip');
  const homeA = path.join(root, 'machine-a');
  const homeB = path.join(root, 'machine-b');
  const bundleDir = path.join(root, 'shared-bundle');
  const lockDir = path.join(root, 'locks');
  fs.mkdirSync(path.join(homeA, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeB, '.claude', 'projects'), { recursive: true });

  try {
    const cid = '019f0000-0000-7000-8000-000000000001';
    const projCwd = path.join(root, 'workspace', 'demo-app');
    fs.mkdirSync(projCwd, { recursive: true });
    seedCodexSession(homeA, cid, projCwd, [
      { u: '第一问：分析设计', a: '第一答：已完成分析' },
      { u: '第二问：确认接口', a: '第二答：接口已确认' },
    ], { projectName: 'MyDemoProj' });

    // 1. Machine A: dry-run 预览不创建目录，--apply 落盘
    const dryExp = cliJson(homeA, ['export', '--from', 'codex', '--to', bundleDir, '--json'], lockDir);
    assert.equal(dryExp.code, 0, dryExp.out + dryExp.err);
    assert.equal(dryExp.json.apply, false);
    assert.equal(fs.existsSync(bundleDir), false);

    const exp = cliJson(homeA, ['export', '--from', 'codex', '--to', bundleDir, '--markdown', '--apply', '--json'], lockDir);
    assert.equal(exp.code, 0, exp.out + exp.err);
    assert.equal(exp.json.command, 'export');
    assert.equal(exp.json.summary['written:create'], 1);
    const bundleId = exp.json.results[0].targetId;

    // 2. Machine B: list / show / status / import --from-dir / verify --expect-dir
    const listB = cliJson(homeB, ['list', '--from-dir', bundleDir, '--json'], lockDir);
    assert.equal(listB.code, 0, listB.out + listB.err);
    assert.equal(listB.json.sessions.length, 1);
    assert.equal(listB.json.sessions[0].projectName, 'MyDemoProj', '保留原宿主的显示项目名');
    assert.equal(listB.json.sessions[0].account, null);

    // 支持 bundleId 与原始 sessionId 查询 show
    const showByOrig = cliJson(homeB, ['show', '--from-dir', bundleDir, cid, '--json'], lockDir);
    assert.equal(showByOrig.code, 0, showByOrig.out + showByOrig.err);
    assert.equal(showByOrig.json.variant, 'folder');
    assert.deepEqual(showByOrig.json.origin, { variant: 'codex', sessionId: cid });

    const stB = cliJson(homeB, ['status', '--from-dir', bundleDir, '--into', 'claude', '--json'], lockDir);
    assert.equal(stB.code, 0, stB.out + stB.err);
    assert.equal(stB.json.summary.create, 1);

    const impB = cliJson(homeB, ['import', '--from-dir', bundleDir, '--into', 'claude', '--apply', '--json'], lockDir);
    assert.equal(impB.code, 0, impB.out + impB.err);
    assert.equal(impB.json.summary['written:create'], 1);
    assert.equal(impB.json.results[0].verify.ok, true);
    const claudeId = impB.json.results[0].targetId;
    const claudeFile = impB.json.results[0].path;

    const verB = cliJson(homeB, ['verify', '--into', 'claude', claudeId, '--expect-dir', `${bundleDir}:${bundleId}`, '--json'], lockDir);
    assert.equal(verB.code, 0, verB.out + verB.err);
    assert.equal(verB.json.ok, true);

    // 3. Machine B 在 claude 会话中继续聊第 3 轮，然后回导同一文件夹 → append 更新同一 bundleId
    const claudeRows = fs.readFileSync(claudeFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const provIdx = claudeRows.findIndex((r) => r.type === 'session-sync-provenance');
    const provRow = provIdx >= 0 ? claudeRows.splice(provIdx, 1)[0] : null;
    const lastUuid = claudeRows[claudeRows.length - 1].uuid;
    claudeRows.push(
      { parentUuid: lastUuid, isSidechain: false, type: 'user', uuid: 'u3', timestamp: '2026-10-08T00:05:01.000Z', sessionId: claudeId, cwd: projCwd, message: { role: 'user', content: [{ type: 'text', text: '第三问：另机续聊' }] } },
      { parentUuid: 'u3', isSidechain: false, type: 'assistant', uuid: 'a3', timestamp: '2026-10-08T00:05:02.000Z', sessionId: claudeId, cwd: projCwd, message: { role: 'assistant', model: 'claude', content: [{ type: 'text', text: '第三答：续聊完成' }] } },
    );
    if (provRow) claudeRows.push(provRow);
    writeJsonl(claudeFile, claudeRows);

    const reExp = cliJson(homeB, ['export', '--from', 'claude', '--to', bundleDir, '--apply', '--json'], lockDir);
    assert.equal(reExp.code, 0, reExp.out + reExp.err);
    assert.equal(reExp.json.summary['written:append'], 1, `回导同一文件夹应命中 append: ${JSON.stringify(reExp.json)}`);
    assert.equal(reExp.json.results[0].targetId, bundleId);

    // 4. 回到 Machine A：从文件夹导入回原生 codex → 必须原地 append 到 codex:C1，不能判 round-trip-self 跳过
    const backA = cliJson(homeA, ['import', '--from-dir', bundleDir, '--into', 'codex', '--apply', '--json'], lockDir);
    assert.equal(backA.code, 0, backA.out + backA.err);
    assert.equal(backA.json.summary['written:append'], 1, `回导原宿主必须原地 append: ${JSON.stringify(backA.json)}`);
    assert.equal(backA.json.results[0].targetId, cid);
    assert.equal(backA.json.results[0].verify.ok, true);

    const codexList = cliJson(homeA, ['list', '--from', 'codex', '--json'], lockDir);
    assert.equal(codexList.json.sessions.length, 1, '不能产生重复会话');
    assert.equal(codexList.json.sessions[0].turns, 3);
    assert.equal(codexList.json.sessions[0].imported, false, '原生会话 append 后必须保持原生（无 provenance）');

    // 5. 再次导入 → 幂等跳过，返回 NOOP(3)
    const noopA = cliJson(homeA, ['import', '--from-dir', bundleDir, '--into', 'codex', '--apply', '--json'], lockDir);
    assert.equal(noopA.code, 3, noopA.out + noopA.err);
    assert.equal(noopA.json.summary.skip, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('跨机器非项目 scope:none 保真，不会因用户名/桶根不同被当成幽灵项目', () => {
  const root = tmpRoot('scope-none');
  const homeA = path.join(root, 'alice');
  const homeB = path.join(root, 'bob');
  const bundleDir = path.join(root, 'bundle');
  const lockDir = path.join(root, 'locks');
  fs.mkdirSync(path.join(homeA, '.workbuddy'), { recursive: true });
  fs.mkdirSync(path.join(homeB, '.codex', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(homeB, 'Documents', 'Codex'), { recursive: true });
  fs.mkdirSync(path.join(homeB, '.claude', 'projects'), { recursive: true });

  try {
    const wid = '019f1111-1111-7000-8000-111111111111';
    const bucketCwdA = path.join(homeA, 'WorkBuddy', '2026-10-08-18-38-21');
    writeJsonl(path.join(homeA, '.workbuddy', 'projects', 'bucket-slug', `${wid}.jsonl`), [
      { type: 'session-meta', sessionId: wid, title: '随便聊聊', cwd: bucketCwdA, timestamp: '2026-10-08T18:38:21.000Z' },
      { type: 'message', role: 'user', cwd: bucketCwdA, timestamp: '2026-10-08T18:38:21.000Z', content: [{ type: 'text', text: '非项目提问' }] },
      { type: 'message', role: 'assistant', cwd: bucketCwdA, timestamp: '2026-10-08T18:38:22.000Z', content: [{ type: 'text', text: '非项目回答' }] },
    ]);

    const exp = cliJson(homeA, ['export', '--from', 'workbuddy-cn', '--to', bundleDir, '--apply', '--json'], lockDir);
    assert.equal(exp.code, 0, exp.out + exp.err);

    // 传到 Machine B 导入到 codex（有桶）→ 仍判为 scope:none 并落入 Bob 的桶，而非 Alice 的目录
    const impCodex = cliJson(homeB, ['import', '--from-dir', bundleDir, '--into', 'codex', '--apply', '--json'], lockDir);
    assert.equal(impCodex.code, 0, impCodex.out + impCodex.err);
    assert.equal(impCodex.json.results[0].placement.scope, 'none');
    assert.ok(impCodex.json.results[0].placement.directory.startsWith(path.join(homeB, 'Documents', 'Codex')));

    // 导入到 claude（无桶宿主）→ 标为 skipped:requires-cwd
    const impClaude = cliJson(homeB, ['import', '--from-dir', bundleDir, '--into', 'claude', '--apply', '--json'], lockDir);
    assert.equal(impClaude.code, 3);
    assert.equal(impClaude.json.summary['skipped:requires-cwd'], 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('参数校验：--from 与 --from-dir 互斥、--origin 过滤与歧义 ID、路径误传给 --from 提示', () => {
  const root = tmpRoot('flags');
  const home = path.join(root, 'h');
  const bundleDir = path.join(root, 'bundle');
  const lockDir = path.join(root, 'locks');
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });

  try {
    const id1 = '33333333-3333-3333-3333-333333333333';
    const id2 = '44444444-4444-4444-4444-444444444444';
    seedCodexSession(home, id1, 'D:/repo1', [{ u: 'codex问', a: 'codex答' }]);
    writeJsonl(path.join(home, '.claude', 'projects', 'D--repo2', `${id2}.jsonl`), [
      { parentUuid: null, type: 'user', sessionId: id2, cwd: 'D:/repo2', uuid: 'u1', timestamp: '2026-10-08T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'claude问' }] } },
      { parentUuid: 'u1', type: 'assistant', sessionId: id2, cwd: 'D:/repo2', uuid: 'a1', timestamp: '2026-10-08T01:00:02.000Z', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'claude答' }] } },
    ]);

    const exp = cliJson(home, ['export', '--from', 'codex,claude', '--to', bundleDir, '--apply', '--json'], lockDir);
    assert.equal(exp.code, 0, exp.out + exp.err);

    // --origin 过滤
    const filtered = cliJson(home, ['list', '--from-dir', bundleDir, '--origin', 'codex', '--json'], lockDir);
    assert.equal(filtered.code, 0);
    assert.equal(filtered.json.sessions.length, 1);
    assert.equal(filtered.json.sessions[0].origin.variant, 'codex');

    // --from 与 --from-dir 互斥
    const mutex = cliJson(home, ['import', '--from', 'codex', '--from-dir', bundleDir, '--into', 'claude', '--json'], lockDir);
    assert.equal(mutex.code, 1);
    assert.match(mutex.json.error, /不能同时使用/);

    // --origin 单独使用报错
    const orphanOrigin = cliJson(home, ['list', '--origin', 'codex', '--json'], lockDir);
    assert.equal(orphanOrigin.code, 1);

    // 路径误传给 --from 应给出 --from-dir 提示
    const wrongFlag = cliJson(home, ['import', '--from', bundleDir, '--into', 'claude', '--json'], lockDir);
    assert.equal(wrongFlag.code, 1);
    assert.match(wrongFlag.json.error, /--from-dir/);

    // export --to 指向宿主目录应报错
    const badExport = cliJson(home, ['export', '--to', path.join(home, '.claude'), '--json'], lockDir);
    assert.equal(badExport.code, 1);
    assert.equal(badExport.json.error !== undefined, true);

    // 若包内存在同源 base + fork，按原 id 调 show 报歧义并列出 bundleId
    writeJsonl(path.join(home, '.claude', 'projects', 'D--repo2', `${id2}.jsonl`), [
      { parentUuid: null, type: 'user', sessionId: id2, cwd: 'D:/repo2', uuid: 'u1', timestamp: '2026-10-08T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'claude问' }] } },
      { parentUuid: 'u1', type: 'assistant', sessionId: id2, cwd: 'D:/repo2', uuid: 'a1', timestamp: '2026-10-08T01:00:02.000Z', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'claude答（分叉）' }] } },
    ]);
    const expFork = cliJson(home, ['export', '--from', 'claude', '--to', bundleDir, '--apply', '--json'], lockDir);
    assert.equal(expFork.code, 0);
    const ambig = cliJson(home, ['show', '--from-dir', bundleDir, id2, '--json'], lockDir);
    assert.equal(ambig.code, 1);
    assert.match(ambig.json.error, /ambiguous-bundle-id/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
