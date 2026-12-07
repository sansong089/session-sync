// M77：Antigravity  Hub/CLI/IDE 读支持 + Hub 写支持（fixtures 全在临时目录）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeCtx, configRoot, skillsDirOf } from '../src/hosts.mjs';
import { installSkill } from '../src/installer.mjs';
import { makeSession, messageItem, reasoningItem, toolCallItem, toolResultItem, sessionCoreFingerprints } from '../src/ir.mjs';
import { verifyImported } from '../src/verify.mjs';
import { targetSessionId } from '../src/identity.mjs';
import { antigravityReader } from '../src/readers/antigravity.mjs';
import { antigravityWriter } from '../src/writers/antigravity.mjs';
import {
  encodeStep, decodeStepRow, encodeWorkspaceBlob, decodeWorkspaceBlob, workspaceUriOf,
  pbDecode, pbVar, pbStr, pbMsg, pbBytes, pbTimestamp, fieldBuf, fieldNum, fieldStr, allBuf,
  STEP_USER, STEP_ASSISTANT, STEP_TOOL, STEP_CHECKPOINT, STEP_SOURCE_SYSTEM, STEP_STATUS_CLEARED,
} from '../src/readers/antigravity-proto.mjs';

function tmpRoot(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ss-${name}-`));
}
function ctxFor(root) {
  return makeCtx({ home: root, platform: 'win32', appData: path.join(root, 'AppData', 'Roaming'), env: {} });
}
function seedHub(root) {
  const hub = path.join(root, '.gemini', 'antigravity');
  const conv = path.join(hub, 'conversations');
  fs.mkdirSync(conv, { recursive: true });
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
  return { hub, conv, sum };
}
function makeNativeDb(file, id, steps, { uris = ['file:///d%3A/00-lk-agent'] } = {}) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory numeric, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER)');
  db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER)');
  db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT DEFAULT 'main', data BLOB, PRIMARY KEY(id))");
  db.prepare('INSERT INTO trajectory_meta VALUES (?,?,?,?)').run('traj-1', id, 4, 1);
  db.prepare('INSERT INTO trajectory_metadata_blob (id,data) VALUES (?,?)').run('main', encodeWorkspaceBlob({ uris, cascadeId: id }));
  steps.forEach((st, idx) => {
    const enc = encodeStep({ ...st, trajectoryId: 'traj-1', cascadeId: id, userId: 'u1', ts: 1795161319587 + idx * 1000 });
    db.prepare('INSERT INTO steps (idx,step_type,status,metadata,step_payload,step_format) VALUES (?,?,?,?,?,?)')
      .run(idx, st.type, 3, enc.metadata, enc.step_payload, 0);
  });
  db.close();
}
function addSummary(sum, id, extra = {}) {
  const db = new DatabaseSync(sum);
  db.prepare(`INSERT OR REPLACE INTO conversation_summaries
    (conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,project_id,app_data_dir,last_user_input_time)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, extra.title ?? 'Host Title', extra.preview ?? '', extra.step_count ?? 1,
    '2026-11-20 07:55:19.5878871+00:00', extra.workspace_uris ?? '["file:///d%3A/00-lk-agent"]', 'CASCADE_RUN_STATUS_IDLE', 'p1', 'antigravity',
    '2026-11-20 07:55:19.5878871+00:00');
  db.close();
}

test('antigravity-proto：step 编解码往返（纳秒时间戳 / f20.f4 / TextOrScopeItem / CortexStepGeneric）', () => {
  const ts = 1795161319587;
  const enc = encodeStep({
    type: STEP_ASSISTANT,
    ts,
    stepIndex: 3,
    trajectoryId: 't1',
    cascadeId: 'c1',
    userId: 'u1',
    content: '你好',
    thinking: '思考',
    toolCalls: [{ id: 'call_1', name: 'read_file', input: { Path: 'a.txt' } }],
  });
  const row = { idx: 3, step_type: 15, metadata: enc.metadata, step_payload: enc.step_payload };
  const d = decodeStepRow(row);
  assert.equal(d.type, STEP_ASSISTANT);
  assert.equal(d.role, 'assistant');
  assert.equal(d.ts, ts);
  assert.equal(d.trajectoryId, 't1');
  assert.equal(d.cascadeId, 'c1');
  assert.equal(d.content, '你好');
  assert.equal(d.thinking, '思考');
  assert.equal(d.toolCalls.length, 1);
  assert.equal(d.toolCalls[0].name, 'read_file');
  assert.deepEqual(d.toolCalls[0].input, { Path: 'a.txt' });

  const metaF = pbDecode(enc.metadata);
  const srcInfo = pbDecode(fieldBuf(metaF, 20));
  assert.equal(fieldStr(srcInfo, 1), 't1');
  assert.equal(fieldNum(srcInfo, 2), 3);
  assert.equal(fieldStr(srcInfo, 4), 'c1');

  const uEnc = encodeStep({ type: STEP_USER, ts, stepIndex: 0, trajectoryId: 't1', cascadeId: 'c1', userId: 'u1', content: '问题' });
  const uPayloadF19 = pbDecode(fieldBuf(pbDecode(uEnc.step_payload), 19));
  assert.equal(fieldStr(uPayloadF19, 2), '问题');
  assert.equal(fieldStr(pbDecode(fieldBuf(uPayloadF19, 3)), 1), '问题');
  assert.equal(decodeStepRow({ idx: 0, step_type: STEP_USER, metadata: uEnc.metadata, step_payload: uEnc.step_payload }).content, '问题');

  const tEnc = encodeStep({
    type: STEP_TOOL,
    ts,
    stepIndex: 4,
    trajectoryId: 't1',
    cascadeId: 'c1',
    userId: 'u1',
    toolCall: { id: 'call_1', name: 'read_file', input: { Path: 'a.txt' } },
    toolOutput: 'ok output',
  });
  const g140 = pbDecode(fieldBuf(pbDecode(tEnc.step_payload), 140));
  assert.equal(fieldStr(pbDecode(fieldBuf(g140, 2)), 1), 'ok output');
  assert.equal(decodeStepRow({ idx: 4, step_type: STEP_TOOL, metadata: tEnc.metadata, step_payload: tEnc.step_payload }).output, 'ok output');

  const uri = workspaceUriOf('D:\\00-lk-agent');
  assert.equal(uri, 'file:///d%3A/00-lk-agent');
  assert.deepEqual(decodeWorkspaceBlob(encodeWorkspaceBlob({ uris: [uri], cascadeId: 'c1' })).includes(uri), true);
});

test('antigravity reader：从 Hub 库 native protobuf 读出正文 + 工具调用', () => {
  const root = tmpRoot('ag-read-native');
  const { conv, sum } = seedHub(root);
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  makeNativeDb(path.join(conv, `${id}.db`), id, [
    { type: STEP_USER, content: '检查这段日志' },
    { type: STEP_ASSISTANT, thinking: '先看文件', content: '我来处理', toolCalls: [{ id: 'c1', name: 'read_file', input: { Path: 'a.java' } }] },
    { type: STEP_TOOL, toolCall: { id: 'c1', name: 'read_file', input: null }, toolOutput: 'log.info("x")' },
  ]);
  addSummary(sum, id, { title: '日志检查', step_count: 3 });
  const ctx = ctxFor(root);
  const list = antigravityReader.list(ctx, {});
  assert.equal(list.length, 1);
  assert.equal(list[0].id, id);
  assert.equal(list[0].title, '日志检查');
  assert.equal(list[0].turns, 1);
  assert.equal(list[0].readQuality, 'protobuf');
  assert.match(list[0].cwd, /00-lk-agent/);
  const s = antigravityReader.read(ctx, id);
  assert.equal(s.turns.length, 1);
  assert.deepEqual(s.turns[0].items.map((i) => i.kind), ['message', 'reasoning', 'message', 'tool_call', 'tool_result']);
  assert.equal(s.turns[0].items[0].text, '检查这段日志');
  assert.equal(s.turns[0].items[3].name, 'read_file');
});

test('antigravity reader：同 ID 多根时 Hub 优先；加密 .pb 被跳过', () => {
  const root = tmpRoot('ag-read-dedupe');
  const { conv, sum } = seedHub(root);
  const id = '12345678-1234-4234-8234-123456789abc';
  makeNativeDb(path.join(conv, `${id}.db`), id, [{ type: STEP_USER, content: '来自 Hub' }]);
  addSummary(sum, id, { title: 'Hub 版本' });
  const cli = path.join(root, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(cli, { recursive: true });
  makeNativeDb(path.join(cli, `${id}.db`), id, [{ type: STEP_USER, content: '来自 CLI' }]);
  const ide = path.join(root, '.gemini', 'antigravity-ide', 'conversations');
  fs.mkdirSync(ide, { recursive: true });
  fs.writeFileSync(path.join(ide, '99999999-9999-4999-8999-999999999999.pb'), Buffer.from([1, 2, 3]));
  const ctx = ctxFor(root);
  const list = antigravityReader.list(ctx, {});
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Hub 版本');
  const s = antigravityReader.read(ctx, id);
  assert.equal(s.turns[0].items[0].text, '来自 Hub');
});

function sourceSession(id) {
  const t0 = Date.parse('2026-11-20T01:00:00Z');
  return makeSession({
    id,
    variant: 'claude',
    title: '导入的会话',
    cwd: 'D:\\00-lk-agent',
    createdAt: t0,
    updatedAt: t0 + 60000,
    turns: [
      { index: 0, role: 'user', startedAt: t0, items: [messageItem('user', '改成中文日志', t0)] },
      {
        index: 1,
        role: 'assistant',
        startedAt: t0 + 1000,
        items: [
          reasoningItem('先看文件', t0 + 1000),
          toolCallItem('call_1', 'read_file', { Path: 'a.java' }, t0 + 1000),
          toolResultItem('call_1', 'read_file', 'ok', 'file content', t0 + 2000),
          messageItem('assistant', '已改好', t0 + 3000),
        ],
      },
      { index: 2, role: 'user', startedAt: t0 + 10000, items: [messageItem('user', '再确认', t0 + 10000)] },
      { index: 3, role: 'assistant', startedAt: t0 + 11000, items: [messageItem('assistant', '确认无误', t0 + 11000)] },
    ],
  });
}

test('antigravity writer：create → 正文库 + 侧栏摘要库双写，读回等价', () => {
  const root = tmpRoot('ag-write');
  seedHub(root);
  const ctx = ctxFor(root);
  const id = '11111111-2222-4333-8444-555555555555';
  assert.deepEqual(antigravityWriter.canWrite(ctx), { ok: true });
  const r = antigravityWriter.write(ctx, {
    session: sourceSession(id),
    targetId: id,
    mode: 'create',
    provenance: { origin: { variant: 'claude', sessionId: 'src' } },
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.lines, 6);
  assert.equal(r.path, path.join(root, '.gemini', 'antigravity', 'conversations', `${id}.db`));

  const db = new DatabaseSync(r.path, { readOnly: true });
  const steps = db.prepare('select idx, step_type from steps order by idx').all();
  const userVersion = db.prepare('PRAGMA user_version').get().user_version;
  const journalMode = db.prepare('PRAGMA journal_mode').get().journal_mode;
  db.close();
  assert.equal(userVersion, 1);
  assert.equal(journalMode, 'wal');
  assert.deepEqual(steps.map((s) => s.step_type), [STEP_USER, STEP_ASSISTANT, STEP_TOOL, STEP_ASSISTANT, STEP_USER, STEP_ASSISTANT]);

  const sum = new DatabaseSync(path.join(root, '.gemini', 'antigravity', 'conversation_summaries.db'), { readOnly: true });
  const row = sum.prepare('select title, preview, step_count, status, workspace_uris, app_data_dir, last_user_input_step_index, raw_summary from conversation_summaries where conversation_id=?').get(id);
  sum.close();
  assert.equal(row.title, '导入的会话');
  assert.equal(row.preview, '改成中文日志');
  assert.equal(row.step_count, 6);
  assert.equal(row.status, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(row.app_data_dir, 'antigravity');
  assert.equal(row.last_user_input_step_index, 4);
  assert.ok(Buffer.isBuffer(row.raw_summary) || row.raw_summary instanceof Uint8Array);
  const sumProto = pbDecode(Buffer.from(row.raw_summary));
  assert.equal(fieldStr(sumProto, 1), '导入的会话');
  assert.equal(fieldNum(sumProto, 2), 6);
  assert.equal(fieldNum(sumProto, 5), 1);
  assert.equal(fieldNum(sumProto, 16), 4);
  assert.equal(fieldNum(sumProto, 22), 4);
  assert.equal(fieldStr(pbDecode(fieldBuf(sumProto, 15)), 1), '导入的会话');
  assert.match(row.workspace_uris, /d%3A\/00-lk-agent/);

  const list = antigravityReader.list(ctx, {});
  assert.equal(list.length, 1);
  assert.equal(list[0].id, id);
  const back = antigravityReader.read(ctx, id);
  assert.equal(back.title, '导入的会话');
  assert.equal(back.turns.length, 2);
  assert.deepEqual(back.turns[0].items.map((i) => i.kind), ['message', 'reasoning', 'tool_call', 'tool_result', 'message']);
  assert.equal(back.turns[0].items[0].text, '改成中文日志');
  assert.equal(back.cwd, 'D:\\00-lk-agent');
});

test('antigravity writer：同工作区复用已有 project_id（摘要里是百分号编码的 file URI）', () => {
  const root = tmpRoot('ag-write-project');
  const { sum } = seedHub(root);
  addSummary(sum, '99999999-0000-4000-8000-000000000001', {
    title: '宿主已有会话',
    workspace_uris: '["file:///d%3A/00-lk-agent"]',
  });
  const pdb = new DatabaseSync(sum);
  pdb.prepare('UPDATE conversation_summaries SET project_id = ? WHERE conversation_id = ?').run('existing-project', '99999999-0000-4000-8000-000000000001');
  pdb.close();

  const ctx = ctxFor(root);
  const id = '33333333-4444-4555-8666-777777777777';
  const r = antigravityWriter.write(ctx, { session: sourceSession(id), targetId: id, mode: 'create' });
  assert.equal(r.ok, true, r.error);
  const sdb = new DatabaseSync(sum, { readOnly: true });
  const row = sdb.prepare('select project_id from conversation_summaries where conversation_id = ?').get(id);
  sdb.close();
  assert.equal(row.project_id, 'existing-project');
});

test('antigravity writer：target-exists / append / force', () => {
  const root = tmpRoot('ag-write-append');
  seedHub(root);
  const ctx = ctxFor(root);
  const id = '22222222-3333-4444-8555-666666666666';
  const session = sourceSession(id);
  assert.equal(antigravityWriter.write(ctx, { session, targetId: id, mode: 'create' }).ok, true);
  const again = antigravityWriter.write(ctx, { session, targetId: id, mode: 'create' });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'target-exists');

  const partial = { ...session, turns: session.turns.slice(2) };
  const app = antigravityWriter.write(ctx, { session: partial, targetId: id, mode: 'append', fromTurnIndex: 0 });
  assert.equal(app.ok, true, app.error);
  const db = new DatabaseSync(antigravityWriter.targetPath(ctx, session, id).split('#')[0], { readOnly: true });
  assert.equal(db.prepare('select count(*) c from steps').get().c, 8);
  db.close();

  const forced = antigravityWriter.write(ctx, { session, targetId: id, mode: 'create', force: true });
  assert.equal(forced.ok, true, forced.error);
  const db2 = new DatabaseSync(antigravityWriter.targetPath(ctx, session, id).split('#')[0], { readOnly: true });
  assert.equal(db2.prepare('select count(*) c from steps').get().c, 6);
  db2.close();
});

test('antigravity identity：targetSessionId 产出 36 位带连字符标准 UUID', () => {
  const tid = targetSessionId('antigravity', { kind: 'session', key: 'workbuddy-cn:2e53e362-3e70-4b74-adc0-97b36307f309' });
  assert.match(tid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(tid, targetSessionId('antigravity', { kind: 'session', key: 'workbuddy-cn:2e53e362-3e70-4b74-adc0-97b36307f309' }));
});

test('antigravity writer：tool_call 后直接接 assistant 文本（无 tool_result）拆步保序', () => {
  const root = tmpRoot('ag-write-interrupted');
  seedHub(root);
  const ctx = ctxFor(root);
  const id = '44444444-5555-4666-8777-888888888888';
  const t0 = Date.parse('2026-11-20T01:00:00Z');
  const s = makeSession({
    id,
    variant: 'workbuddy-cn',
    title: '中断测试',
    cwd: 'D:\\00-lk-agent',
    createdAt: t0,
    updatedAt: t0 + 2000,
    turns: [
      { index: 0, role: 'user', startedAt: t0, items: [messageItem('user', '跑命令', t0)] },
      {
        index: 1,
        role: 'assistant',
        startedAt: t0 + 1000,
        items: [
          toolCallItem('call_x', 'run_command', { cmd: 'echo 1' }, t0 + 1000),
          messageItem('assistant', 'Interrupted by user', t0 + 1500),
        ],
      },
    ],
  });
  const r = antigravityWriter.write(ctx, { session: s, targetId: id, mode: 'create' });
  assert.equal(r.ok, true, r.error);
  const db = new DatabaseSync(r.path, { readOnly: true });
  const types = db.prepare('select step_type from steps order by idx').all().map((x) => x.step_type);
  db.close();
  assert.deepEqual(types, [STEP_USER, STEP_ASSISTANT, STEP_ASSISTANT]);
  const back = antigravityReader.read(ctx, id);
  assert.deepEqual(back.turns[0].items.map((i) => i.kind), ['message', 'tool_call', 'message']);
  assert.equal(back.turns[0].items[2].text, 'Interrupted by user');
});

test('antigravity locator：configRoot 落 Hub 根，skillsDir 落 ~/.gemini/config/skills 并正确桥接', () => {
  const root = tmpRoot('ag-skills');
  try {
    const ctx = ctxFor(root);
    assert.equal(configRoot(ctx, 'antigravity'), path.join(root, '.gemini', 'antigravity'));
    assert.equal(skillsDirOf(ctx, 'antigravity'), path.join(root, '.gemini', 'config', 'skills'));
    const res = installSkill(ctx, { hosts: ['antigravity'] });
    assert.equal(res.ok, true);
    const bridge = res.actions.find((a) => a.kind === 'bridge' && a.variant === 'antigravity');
    assert.equal(bridge?.status, 'written');
    assert.equal(bridge?.path, path.join(root, '.gemini', 'config', 'skills', 'ai-session-import', 'SKILL.md'));
    assert.equal(fs.existsSync(bridge.path), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('antigravity compaction：纯压缩轮写 STEP_CHECKPOINT(23)，跳过 CLEARED/intentOnly，append 续接检查点链并支持混排', () => {
  const root = tmpRoot('ag-compaction');
  try {
    const { conv, sum } = seedHub(root);
    const ctx = ctxFor(root);
    const id = '55555555-6666-4777-8888-999999999999';
    const t0 = Date.parse('2026-12-01T01:00:00Z');

    // 先验证 reader 对原生 intent_only 与 status=5 (CLEARED) 检查点的跳过语义
    const nativeId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const intentEnc = encodeStep({ type: STEP_CHECKPOINT, ts: t0 + 100, stepIndex: 1, trajectoryId: 'tj', cascadeId: nativeId, userId: 'u1', sessionSummary: '' });
    const intentMeta = pbDecode(intentEnc.metadata);
    assert.equal(fieldNum(intentMeta, 3), STEP_SOURCE_SYSTEM);
    const intentPayload = Buffer.concat([
      pbVar(1, STEP_CHECKPOINT), pbVar(4, 3), pbBytes(5, intentEnc.metadata),
      pbMsg(30, pbStr(4, 'Initial Intent'), pbVar(9, 1), pbVar(12, 1)),
    ]);
    const clearedEnc = encodeStep({
      type: STEP_CHECKPOINT, ts: t0 + 200, stepIndex: 2, trajectoryId: 'tj', cascadeId: nativeId, userId: 'u1',
      sessionSummary: 'ignored cleared summary', includedStepIndexEnd: 2,
    });
    const ndb = new DatabaseSync(path.join(conv, `${nativeId}.db`));
    ndb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory numeric, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER)');
    ndb.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER)');
    ndb.exec("CREATE TABLE trajectory_metadata_blob (id TEXT DEFAULT 'main', data BLOB, PRIMARY KEY(id))");
    ndb.prepare('INSERT INTO trajectory_meta VALUES (?,?,?,?)').run('tj', nativeId, 4, 1);
    ndb.prepare('INSERT INTO trajectory_metadata_blob (id,data) VALUES (?,?)').run('main', encodeWorkspaceBlob({ uris: ['file:///d%3A/00-lk-agent'], cascadeId: nativeId }));
    const u0 = encodeStep({ type: STEP_USER, ts: t0, stepIndex: 0, trajectoryId: 'tj', cascadeId: nativeId, userId: 'u1', content: '真实提问' });
    ndb.prepare('INSERT INTO steps (idx,step_type,status,metadata,step_payload,step_format) VALUES (?,?,?,?,?,?)').run(0, STEP_USER, 3, u0.metadata, u0.step_payload, 0);
    ndb.prepare('INSERT INTO steps (idx,step_type,status,metadata,step_payload,step_format) VALUES (?,?,?,?,?,?)').run(1, STEP_CHECKPOINT, 3, intentEnc.metadata, intentPayload, 0);
    ndb.prepare('INSERT INTO steps (idx,step_type,status,metadata,step_payload,step_format) VALUES (?,?,?,?,?,?)').run(2, STEP_CHECKPOINT, STEP_STATUS_CLEARED, clearedEnc.metadata, clearedEnc.step_payload, 0);
    ndb.close();
    addSummary(sum, nativeId, { title: '原生检查点过滤', step_count: 3 });
    const nativeRead = antigravityReader.read(ctx, nativeId);
    assert.equal(nativeRead.turns.length, 1);
    assert.equal(nativeRead.turns[0].items[0].text, '真实提问');
    assert.equal(antigravityReader.list(ctx, {}).find((x) => x.id === nativeId).turns, 1);

    // 写侧：第一轮正常提问 + 第二轮纯压缩摘要 + 第三轮混排（压缩摘要 + 真实问题）
    const src = makeSession({
      id: 'wb-src',
      variant: 'workbuddy-cn',
      title: '压缩边界测试',
      cwd: 'D:\\00-lk-agent',
      createdAt: t0,
      updatedAt: t0 + 6000,
      turns: [
        { index: 0, role: 'user', startedAt: t0, items: [messageItem('user', '第一轮问题', t0), messageItem('assistant', '第一轮回答', t0 + 1000)] },
        { index: 1, role: 'user', startedAt: t0 + 2000, items: [messageItem('user', '第一段压缩摘要正文', t0 + 2000, true)] },
        { index: 2, role: 'user', startedAt: t0 + 3000, items: [messageItem('user', '混排摘要', t0 + 3000, true), messageItem('user', '第二轮追问', t0 + 3000), messageItem('assistant', '第二轮回答', t0 + 4000)] },
      ],
    });
    const wr = antigravityWriter.write(ctx, { session: src, targetId: id, mode: 'create' });
    assert.equal(wr.ok, true, wr.error);

    const db = new DatabaseSync(wr.path, { readOnly: true });
    const rows = db.prepare('SELECT idx, step_type, status, metadata, step_payload FROM steps ORDER BY idx').all();
    db.close();
    assert.deepEqual(rows.map((r) => r.step_type), [STEP_USER, STEP_ASSISTANT, STEP_CHECKPOINT, STEP_USER, STEP_ASSISTANT]);

    // 校验第 1 个 CHECKPOINT 字段
    const cp0Meta = pbDecode(rows[2].metadata);
    assert.equal(fieldNum(cp0Meta, 3), STEP_SOURCE_SYSTEM);
    const cp0 = pbDecode(fieldBuf(pbDecode(rows[2].step_payload), 30));
    assert.equal(fieldNum(cp0, 1), null, '首个检查点 index=0 按 proto3 省略');
    assert.equal(fieldStr(cp0, 5), '第一段压缩摘要正文');
    assert.equal(fieldNum(cp0, 11), null);
    assert.equal(fieldNum(cp0, 12), 2);
    assert.equal(fieldNum(cp0, 24), 1);
    assert.deepEqual(allBuf(cp0, 30).map((b) => fieldStr(pbDecode(b), 1)), ['第一轮问题']);

    // FTS 不应把检查点摘要索引进 user_body；last_user_input_step_index 指向 idx=3（真实 STEP_USER）
    const sdb = new DatabaseSync(sum, { readOnly: true });
    const srow = sdb.prepare('SELECT last_user_input_step_index FROM conversation_summaries WHERE conversation_id = ?').get(id);
    const fts = sdb.prepare('SELECT user_body FROM conversations_fts WHERE conversation_id = ? AND chunk_index = 0').get(id);
    const ftsMeta = sdb.prepare('SELECT title, workspace, project, step_count FROM conversations_fts WHERE conversation_id = ? AND chunk_index = -1').get(id);
    sdb.close();
    assert.equal(srow.last_user_input_step_index, 3);
    assert.equal(fts.user_body.includes('第一段压缩摘要正文'), false);
    assert.equal(fts.user_body.includes('第二轮追问'), true);
    assert.equal(ftsMeta.title, '压缩边界测试');
    assert.equal(ftsMeta.workspace, '00-lk-agent');
    assert.equal(ftsMeta.project, '00-lk-agent');

    // 读回 & verifyImported 校验
    const back = antigravityReader.read(ctx, id);
    assert.equal(back.turns.length, 3);
    assert.deepEqual(sessionCoreFingerprints(back), sessionCoreFingerprints(src));
    assert.equal(back.turns[1].items[0].compact, true);
    assert.equal(back.turns[1].items[0].text, '第一段压缩摘要正文');
    assert.deepEqual(
      back.turns[2].items.filter((i) => i.role === 'user').map((i) => [i.text, Boolean(i.compact)]),
      [['混排摘要', true], ['第二轮追问', false]],
    );
    assert.equal(antigravityReader.list(ctx, {}).find((x) => x.id === id).turns, 3);
    assert.equal(verifyImported({ readSession: (v, sid) => antigravityReader.read(ctx, sid), variant: 'antigravity', sessionId: id, expectSource: src }).ok, true);

    // append 第二次压缩：checkpoint_index=1, included_step_index_start=2, included_step_index_end=5
    const extended = {
      ...src,
      updatedAt: t0 + 9000,
      turns: [
        ...src.turns,
        { index: 3, role: 'user', startedAt: t0 + 7000, items: [messageItem('user', '第二段压缩摘要正文', t0 + 7000, true), messageItem('assistant', '压缩后答复', t0 + 8000)] },
      ],
    };
    const app = antigravityWriter.write(ctx, { session: extended, targetId: id, mode: 'append', fromTurnIndex: 3 });
    assert.equal(app.ok, true, app.error);
    const db2 = new DatabaseSync(wr.path, { readOnly: true });
    const rows2 = db2.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx').all();
    db2.close();
    assert.deepEqual(rows2.map((r) => r.step_type), [STEP_USER, STEP_ASSISTANT, STEP_CHECKPOINT, STEP_USER, STEP_ASSISTANT, STEP_CHECKPOINT, STEP_ASSISTANT]);
    const cp1 = pbDecode(fieldBuf(pbDecode(rows2[5].step_payload), 30));
    assert.equal(fieldNum(cp1, 1), 1);
    assert.equal(fieldNum(cp1, 11), 2);
    assert.equal(fieldNum(cp1, 12), 5);
    assert.equal(fieldStr(cp1, 5), '第二段压缩摘要正文');
    const back2 = antigravityReader.read(ctx, id);
    assert.equal(back2.turns.length, 4);
    assert.deepEqual(sessionCoreFingerprints(back2), sessionCoreFingerprints(extended));
    assert.equal(verifyImported({ readSession: (v, sid) => antigravityReader.read(ctx, sid), variant: 'antigravity', sessionId: id, expectSource: extended, mode: 'append', fromTurnIndex: 3 }).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
