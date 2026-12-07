// M94：Antigravity 标题注解/FTS/projectId/repair/relocate + Codex/ZCode 项目自动建行 + Freebuff relocate
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeCtx } from '../src/hosts.mjs';
import { makeSession, messageItem } from '../src/ir.mjs';
import { antigravityWriter } from '../src/writers/antigravity.mjs';
import { antigravityReader } from '../src/readers/antigravity.mjs';
import { encodeWorkspaceBlob, pbDecode, pbBytes, fieldStr, fieldBuf, patchProtoFields, patchSummaryProtoTitle } from '../src/readers/antigravity-proto.mjs';
import { codexWriter } from '../src/writers/codex.mjs';
import { codexReader } from '../src/readers/codex.mjs';
import { zcodeWriter } from '../src/writers/zcode.mjs';
import { zcodeReader } from '../src/readers/zcode.mjs';
import { freebuffWriter } from '../src/writers/freebuff.mjs';
import { mkZcodeDb } from './db-fixtures.mjs';

function cleanupTmp(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch { /* Windows SQLite handle release race on tmp cleanup */ }
}

function tmpRoot(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ss-m94-${name}-`));
}

function seedAntigravityHub(root) {
  const hub = path.join(root, '.gemini', 'antigravity');
  const conv = path.join(hub, 'conversations');
  const ann = path.join(hub, 'annotations');
  fs.mkdirSync(conv, { recursive: true });
  fs.mkdirSync(ann, { recursive: true });
  const sum = path.join(hub, 'conversation_summaries.db');
  const db = new DatabaseSync(sum);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT "", preview TEXT NOT NULL DEFAULT "",
    step_count INTEGER NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT "", source TEXT NOT NULL DEFAULT "", project_id TEXT NOT NULL DEFAULT "",
    agent_name TEXT NOT NULL DEFAULT "", parent_conversation_id TEXT NOT NULL DEFAULT "", nesting_depth INTEGER NOT NULL DEFAULT 0,
    battle_id TEXT NOT NULL DEFAULT "", winning_conversation_id TEXT NOT NULL DEFAULT "", not_fully_idle numeric NOT NULL DEFAULT false,
    killed numeric NOT NULL DEFAULT false, last_user_input_time datetime NOT NULL, last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
    app_data_dir TEXT NOT NULL DEFAULT "", raw_summary blob, group_id TEXT NOT NULL DEFAULT "")`);
  db.exec(`CREATE VIRTUAL TABLE conversations_fts USING fts5(
    conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED,
    last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED,
    user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED,
    title, workspace, project, user_body, agent_body, tokenize = 'unicode61 remove_diacritics 2')`);
  db.close();
  return { hub, conv, ann, sum };
}

test('antigravity：write 生成 annotations/*.pbtxt 与两层 FTS；syncTitle 同步三处且保留 last_user_view_time', () => {
  const root = tmpRoot('ag-ann');
  try {
    const { ann, sum } = seedAntigravityHub(root);
    const ctx = makeCtx({ home: root, platform: 'win32', appData: path.join(root, 'AppData', 'Roaming'), env: {} });
    const id = '11111111-1111-4111-8111-111111111111';
    const t0 = Date.parse('2026-12-01T02:00:00Z');
    const session = makeSession({
      id: 'wb-1',
      variant: 'workbuddy-cn',
      title: '原始导入标题',
      cwd: 'D:\\work\\demo',
      createdAt: t0,
      updatedAt: t0 + 5000,
      turns: [
        { index: 0, role: 'user', startedAt: t0, items: [messageItem('user', '你好', t0)] },
        { index: 1, role: 'assistant', startedAt: t0 + 1000, items: [messageItem('assistant', '回复', t0 + 1000)] },
      ],
    });
    const wr = antigravityWriter.write(ctx, { session, targetId: id, mode: 'create', provenance: { origin: { variant: 'workbuddy-cn', sessionId: 'wb-1' } } });
    assert.equal(wr.ok, true, wr.error);

    const annFile = path.join(ann, `${id}.pbtxt`);
    assert.equal(fs.existsSync(annFile), true);
    assert.match(fs.readFileSync(annFile, 'utf8'), /title:"原始导入标题"/);

    // 模拟宿主补写了 last_user_view_time
    fs.writeFileSync(annFile, 'title:"原始导入标题"  last_user_view_time:{seconds:1796293492  nanos:736000000}', 'utf8');
    const sr = antigravityWriter.syncTitle(ctx, { targetId: id, title: '同步后的新标题' });
    assert.equal(sr.changed, true);
    const annAfter = fs.readFileSync(annFile, 'utf8');
    assert.match(annAfter, /title:"同步后的新标题"/);
    assert.match(annAfter, /last_user_view_time:\{seconds:1796293492\s+nanos:736000000\}/);

    const sdb = new DatabaseSync(sum, { readOnly: true, readBigInts: true });
    const ftsMeta = sdb.prepare('SELECT * FROM conversations_fts WHERE conversation_id = ? AND chunk_index = -1').get(id);
    const ftsBody = sdb.prepare('SELECT * FROM conversations_fts WHERE conversation_id = ? AND chunk_index = 0').get(id);
    const srow = sdb.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(id);
    sdb.close();
    assert.equal(srow.title, '同步后的新标题');
    assert.equal(ftsMeta.title, '同步后的新标题');
    assert.equal(ftsMeta.workspace, 'demo');
    assert.equal(ftsMeta.project, 'demo');
    assert.equal(ftsMeta.last_modified_time, BigInt(t0 + 5000) * 1000000n);
    assert.equal(ftsBody.title, '');
    assert.match(ftsBody.user_body, /你好/);
  } finally {
    cleanupTmp(root);
  }
});

test('antigravity：projectIdFor 精确路径匹配（防前缀串库）且优先主桌面 project_id', () => {
  const root = tmpRoot('ag-proj');
  try {
    const { sum } = seedAntigravityHub(root);
    const ctx = makeCtx({ home: root, platform: 'win32', appData: path.join(root, 'AppData', 'Roaming'), env: {} });
    const sdb = new DatabaseSync(sum);
    const ts = '2026-12-01 00:00:00.0000000+00:00';
    // 前缀相似的另一个工作区（不能误命中 D:\00-lk-agent）
    sdb.prepare('INSERT INTO conversation_summaries (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,source,project_id,last_user_input_time) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('00000000-0000-4000-8000-000000000001', '其他仓', 'p', 1, ts, '["file:///d%3A/00-lk-agent-other"]', 'CASCADE_RUN_STATUS_IDLE', '', 'proj-other', ts);
    // CLI 历史同路径只有 1 条
    sdb.prepare('INSERT INTO conversation_summaries (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,source,project_id,last_user_input_time) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('00000000-0000-4000-8000-000000000002', 'CLI旧', 'p', 1, ts, '["file:///D:/00-lk-agent"]', 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'proj-cli-old', ts);
    // 桌面端同路径（应当胜出）
    sdb.prepare('INSERT INTO conversation_summaries (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,source,project_id,last_user_input_time) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('00000000-0000-4000-8000-000000000003', '桌面主', 'p', 1, ts, '["file:///d%3A/00-lk-agent"]', 'CASCADE_RUN_STATUS_IDLE', '', 'proj-desktop-main', ts);
    sdb.close();

    const id = '22222222-2222-4222-8222-222222222222';
    const wr = antigravityWriter.write(ctx, {
      session: makeSession({
        id: 'src',
        variant: 'workbuddy-cn',
        title: '精确归属测试',
        cwd: 'D:\\00-lk-agent',
        turns: [{ index: 0, role: 'user', items: [messageItem('user', 'hi')] }],
      }),
      targetId: id,
      mode: 'create',
    });
    assert.equal(wr.ok, true, wr.error);
    const rdb = new DatabaseSync(sum, { readOnly: true });
    const row = rdb.prepare('SELECT project_id FROM conversation_summaries WHERE conversation_id = ?').get(id);
    rdb.close();
    assert.equal(row.project_id, 'proj-desktop-main');
  } finally {
    cleanupTmp(root);
  }
});

test('antigravity：repair 恢复被清空标题与注解、迁移旧 FTS 并清理孤儿 sidecar，relocate 同步工作区', () => {
  const root = tmpRoot('ag-repair');
  try {
    const { conv, ann, sum } = seedAntigravityHub(root);
    const ctx = makeCtx({ home: root, platform: 'win32', appData: path.join(root, 'AppData', 'Roaming'), env: {} });
    const id = '33333333-3333-4333-8333-333333333333';
    const orphanId = '44444444-4444-4444-8444-444444444444';
    const nativeId = '55555555-5555-4555-8555-555555555555';

    // 正常写入后模拟 reconcile 清空 title 与 f15.f1、去掉 annotations 中的 title、退化成旧 FTS 单行
    const wr = antigravityWriter.write(ctx, {
      session: makeSession({
        id: 's1',
        variant: 'workbuddy-cn',
        title: '重要设计会话',
        cwd: 'D:\\work\\a',
        turns: [{ index: 0, role: 'user', items: [messageItem('user', '首问')] }],
      }),
      targetId: id,
      mode: 'create',
      provenance: { origin: { variant: 'workbuddy-cn', sessionId: 's1' } },
    });
    assert.equal(wr.ok, true);

    const annFile = path.join(ann, `${id}.pbtxt`);
    fs.writeFileSync(annFile, 'last_user_view_time:{seconds:1796293492  nanos:736000000}', 'utf8');
    const sdb = new DatabaseSync(sum);
    const cur = sdb.prepare('SELECT raw_summary FROM conversation_summaries WHERE conversation_id = ?').get(id);
    const curF15 = fieldBuf(pbDecode(cur.raw_summary), 15);
    const wipedF15 = patchProtoFields(curF15, { 1: null });
    const wipedRaw = patchProtoFields(cur.raw_summary, { 15: pbBytes(15, wipedF15) });
    // 清掉 title 列与 raw_summary 里的 f15.f1，并建一个旧单行 FTS
    sdb.prepare("UPDATE conversation_summaries SET title = '', raw_summary = ? WHERE conversation_id = ?").run(wipedRaw, id);
    sdb.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?').run(id);
    sdb.prepare(`INSERT INTO conversations_fts (conversation_id,chunk_index,chunk_first_step,chunk_last_step,last_modified_time,step_count,last_step_created_at,archived,user_step_byte_offsets,agent_step_byte_offsets,title,workspace,project,user_body,agent_body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 0, 0, 0, '2026-12-01 00:00:00.0000000+00:00', 1, '2026-12-01 00:00:00.0000000+00:00', 0, '', '', '重要设计会话', 'D:\\work\\a', 'p-old', '首问', '');

    // 原生会话故意保持 title='' 且无 title annotation：repair 不许触碰！
    sdb.prepare('INSERT INTO conversation_summaries (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,project_id,last_user_input_time) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(nativeId, '', '原生会话preview', 1, '2026-12-01 00:00:00.0000000+00:00', '["file:///d:/work/a"]', 'CASCADE_RUN_STATUS_IDLE', 'p-old', '2026-12-01 00:00:00.0000000+00:00');
    sdb.close();

    // 造一个双失孤儿 sidecar
    fs.writeFileSync(path.join(conv, `${orphanId}.db.session-sync.json`), '{"origin":{"variant":"workbuddy-cn","sessionId":"old"}}', 'utf8');

    const rep = antigravityWriter.repair(ctx);
    assert.equal(rep.ok, true, rep.error);
    assert.equal(rep.orphansRemoved, 1);
    assert.equal(fs.existsSync(path.join(conv, `${orphanId}.db.session-sync.json`)), false);
    assert.equal(rep.repaired, 1);

    const annFixed = fs.readFileSync(annFile, 'utf8');
    assert.match(annFixed, /title:"重要设计会话"/);
    assert.match(annFixed, /last_user_view_time:\{seconds:1796293492\s+nanos:736000000\}/);

    const rdb = new DatabaseSync(sum, { readOnly: true, readBigInts: true });
    const fixedRow = rdb.prepare('SELECT title, raw_summary FROM conversation_summaries WHERE conversation_id = ?').get(id);
    const nativeRow = rdb.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(nativeId);
    const ftsMeta = rdb.prepare('SELECT title, workspace, project FROM conversations_fts WHERE conversation_id = ? AND chunk_index = -1').get(id);
    rdb.close();
    assert.equal(fixedRow.title, '重要设计会话');
    assert.equal(fieldStr(pbDecode(fieldBuf(pbDecode(fixedRow.raw_summary), 15)), 1), '重要设计会话');
    assert.equal(nativeRow.title, '');
    assert.equal(ftsMeta.workspace, 'a');

    // patchSummaryProtoTitle 不丢未知字段
    const patched = patchSummaryProtoTitle(fixedRow.raw_summary, '新名字');
    assert.equal(fieldStr(pbDecode(patched), 1), '新名字');

    // relocate 同步 workspace_uris / FTS / trajectory_metadata_blob
    const rel = antigravityWriter.relocate(ctx, { targetId: id, directory: 'D:\\work\\b' });
    assert.equal(rel.ok, true);
    const back = antigravityReader.read(ctx, id);
    assert.equal(back.cwd, 'D:\\work\\b');
    const cdb = new DatabaseSync(path.join(conv, `${id}.db`), { readOnly: true });
    const blob = cdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get().data;
    cdb.close();
    assert.equal(fieldStr(pbDecode(blob), 18), rel.projectId);
    assert.equal(encodeWorkspaceBlob({ uris: ['file:///d:/work/b'], cascadeId: id }).length > 0, true);
  } finally {
    cleanupTmp(root);
  }
});

test('codex：state_5.sqlite projects + project_roots 自动建行并被读侧识别', () => {
  const root = tmpRoot('codex-projects');
  try {
    const codexDir = path.join(root, '.codex');
    fs.mkdirSync(path.join(codexDir, 'sessions'), { recursive: true });
    const repoExist = path.join(root, 'existing-repo');
    const repoNew = path.join(root, 'brand-new-repo');
    fs.mkdirSync(path.join(repoExist, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoNew, '.git'), { recursive: true });
    const dbPath = path.join(codexDir, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'vscode', model_provider TEXT NOT NULL DEFAULT 'custom', cwd TEXT NOT NULL, title TEXT NOT NULL, sandbox_policy TEXT NOT NULL DEFAULT '{}', approval_mode TEXT NOT NULL DEFAULT 'on-request', tokens_used INTEGER NOT NULL DEFAULT 0, has_user_event INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, cli_version TEXT NOT NULL DEFAULT '', first_user_message TEXT NOT NULL DEFAULT '', created_at_ms INTEGER, updated_at_ms INTEGER, preview TEXT NOT NULL DEFAULT '', recency_at INTEGER NOT NULL DEFAULT 0, recency_at_ms INTEGER NOT NULL DEFAULT 0, history_mode TEXT NOT NULL DEFAULT 'extended', name TEXT, project_id TEXT, originator TEXT, creator_user_id TEXT, creator_account_id TEXT)`);
    db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', position INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL, PRIMARY KEY (project_id, position))`);
    db.prepare('INSERT INTO projects (id, name, position, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?)').run('proj-exist', '自定义项目名', 0, 1, 1);
    db.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?,?,?)').run('proj-exist', 0, repoExist);
    db.close();

    const ctx = makeCtx({ home: root, platform: 'win32', appData: path.join(root, 'AppData', 'Roaming'), env: { CODEX_HOME: codexDir } });
    // 1. 已有 state_5.sqlite 项目 → 复用，不重复新建
    const wr1 = codexWriter.write(ctx, {
      session: makeSession({ id: 'src-1', variant: 'claude', title: '已有项目会话', cwd: repoExist, hasGit: true, turns: [{ index: 0, role: 'user', items: [messageItem('user', 'hi')] }] }),
      targetId: '019f0000-0000-7000-8000-000000000001',
      mode: 'create',
      scope: 'project',
    });
    assert.equal(wr1.ok, true, wr1.error);

    // 2. 新项目目录 → 自动新建 projects + project_roots
    const wr2 = codexWriter.write(ctx, {
      session: makeSession({ id: 'src-2', variant: 'claude', title: '新项目会话', cwd: repoNew, hasGit: true, turns: [{ index: 0, role: 'user', items: [messageItem('user', 'hello')] }] }),
      targetId: '019f0000-0000-7000-8000-000000000002',
      mode: 'create',
      scope: 'project',
    });
    assert.equal(wr2.ok, true, wr2.error);

    const cdb = new DatabaseSync(dbPath, { readOnly: true });
    const projs = cdb.prepare('SELECT id, name FROM projects ORDER BY position').all();
    const roots = cdb.prepare('SELECT project_id, path FROM project_roots').all();
    cdb.close();
    assert.equal(projs.length, 2);
    assert.equal(projs[0].id, 'proj-exist');
    assert.equal(projs[1].name, 'brand-new-repo');
    assert.ok(roots.some((r) => r.path === repoNew));

    // 删掉 local-projects 验证读侧仅靠 state_5.sqlite 也能解析 projectName
    const gsPath = path.join(codexDir, '.codex-global-state.json');
    const gs = JSON.parse(fs.readFileSync(gsPath, 'utf8'));
    delete gs['local-projects'];
    delete gs['thread-project-assignments'];
    fs.writeFileSync(gsPath, JSON.stringify(gs), 'utf8');
    const listed = codexReader.list(ctx, {});
    assert.equal(listed.find((x) => x.id === '019f0000-0000-7000-8000-000000000001')?.projectName, '自定义项目名');
    assert.equal(listed.find((x) => x.id === '019f0000-0000-7000-8000-000000000002')?.projectName, 'brand-new-repo');
  } finally {
    cleanupTmp(root);
  }
});

test('zcode：写 tasks-index.sqlite 时自动匹配/新建 projects + project_roots 并回填 tasks.project_id', () => {
  const root = tmpRoot('zcode-proj');
  try {
    const zhome = path.join(root, '.zcode');
    const cliFile = path.join(zhome, 'cli', 'db', 'db.sqlite');
    const idxFile = path.join(zhome, 'v2', 'tasks-index.sqlite');
    mkZcodeDb(cliFile, idxFile);
    const idb = new DatabaseSync(idxFile);
    idb.exec(`CREATE TABLE IF NOT EXISTS hosts (host_id TEXT PRIMARY KEY, kind TEXT NOT NULL, position INTEGER NOT NULL)`);
    idb.prepare('INSERT INTO hosts VALUES (?,?,?)').run('local', 'local', 0);
    idb.prepare('INSERT INTO projects (project_id, host_id, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)')
      .run('zproj-existing', 'local', '已有Z项目', 0, 1, 1);
    idb.prepare('INSERT INTO project_roots (project_id, root_path, position, is_primary) VALUES (?,?,?,?)')
      .run('zproj-existing', path.join(root, 'existing-ws'), 0, 1);
    idb.close();

    const ctx = makeCtx({ home: root, platform: 'win32', appData: path.join(root, 'AppData', 'Roaming'), env: { ZCODE_HOME: zhome } });
    const dirA = path.join(root, 'existing-ws');
    const dirB = path.join(root, 'new-ws');
    fs.mkdirSync(dirA, { recursive: true });

    const r1 = zcodeWriter.write(ctx, {
      session: makeSession({ id: 'c1', variant: 'claude', title: '现有项目', cwd: dirA, turns: [{ index: 0, role: 'user', items: [messageItem('user', 'q1')] }] }),
      targetId: 'sess_11111111-1111-4111-8111-111111111111',
      mode: 'create',
    });
    assert.equal(r1.ok, true, r1.error);

    const r2 = zcodeWriter.write(ctx, {
      session: makeSession({ id: 'c2', variant: 'claude', title: '新项目', cwd: dirB, turns: [{ index: 0, role: 'user', items: [messageItem('user', 'q2')] }] }),
      targetId: 'sess_22222222-2222-4222-8222-222222222222',
      mode: 'create',
    });
    assert.equal(r2.ok, true, r2.error);
    assert.ok(r2.warnings.some((w) => /project-created:/.test(w)));

    const cdb = new DatabaseSync(idxFile, { readOnly: true });
    const t1 = cdb.prepare('SELECT project_id, workspace_path FROM tasks WHERE task_id = ?').get('sess_11111111-1111-4111-8111-111111111111');
    const t2 = cdb.prepare('SELECT project_id, workspace_path FROM tasks WHERE task_id = ?').get('sess_22222222-2222-4222-8222-222222222222');
    const p2 = cdb.prepare('SELECT name FROM projects WHERE project_id = ?').get(t2.project_id);
    const pr2 = cdb.prepare('SELECT root_path FROM project_roots WHERE project_id = ?').get(t2.project_id);
    cdb.close();
    assert.equal(t1.project_id, 'zproj-existing');
    assert.ok(t2.project_id);
    assert.equal(p2.name, 'new-ws');
    assert.equal(pr2.root_path, dirB);
    assert.equal(zcodeReader.list(ctx, {}).find((x) => x.id === 'sess_11111111-1111-4111-8111-111111111111')?.projectName, '已有Z项目');
  } finally {
    cleanupTmp(root);
  }
});

test('freebuff：relocate 同步更新 run-state.json 与 recent-projects.json', () => {
  const root = tmpRoot('freebuff-rel');
  try {
    const mc = path.join(root, '.config', 'manicode');
    const dirA = path.join(root, 'repo-a');
    const dirB = path.join(root, 'repo-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const ctx = makeCtx({ home: root, platform: 'win32', appData: path.join(root, 'AppData', 'Roaming'), env: { FREEBUFF_CONFIG_DIR: mc } });
    const tid = 'sync-1111222233334444';
    const wr = freebuffWriter.write(ctx, {
      session: makeSession({ id: 'fb1', variant: 'claude', title: 'move test', cwd: dirA, turns: [{ index: 0, role: 'user', items: [messageItem('user', 'hi')] }] }),
      targetId: tid,
      mode: 'create',
    });
    assert.equal(wr.ok, true, wr.error);

    const rel = freebuffWriter.relocate(ctx, { targetId: tid, directory: dirB });
    assert.equal(rel.ok, true);
    assert.equal(rel.moved, true);
    const rs = JSON.parse(fs.readFileSync(path.join(rel.path, 'run-state.json'), 'utf8'));
    assert.equal(rs.sessionState.fileContext.projectRoot, dirB);
    assert.equal(rs.sessionState.fileContext.cwd, dirB);
    const rp = JSON.parse(fs.readFileSync(path.join(mc, 'recent-projects.json'), 'utf8'));
    assert.equal(rp[0].path, path.resolve(dirB));
  } finally {
    cleanupTmp(root);
  }
});
