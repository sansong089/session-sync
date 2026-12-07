import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { makeCtx } from '../src/hosts.mjs';
import { describeAccounts } from '../src/accounts.mjs';
import { makeSession, makeTurn, messageItem } from '../src/ir.mjs';
import { listSessions } from '../src/readers/index.mjs';
import { planSwitch, executeSwitch } from '../src/switch.mjs';
import { getWriter } from '../src/writers/index.mjs';
import { slugForWorkbuddy } from '../src/writers/base.mjs';
import { sandboxEnv } from './matrix-home.mjs';

const CLI = path.resolve('bin/ai-session-import.mjs');
const UID_A = '11111111-1111-4444-8888-aaaaaaaaaaaa';
const UID_B = '22222222-2222-4444-8888-bbbbbbbbbbbb';
const DEV_ID = '33333333-3333-4333-8333-cccccccccccc';

function mkRichWorkbuddyEnv(t, variant = 'workbuddy-cn') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-m93-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const rootName = variant === 'workbuddy-intl' ? '.workbuddy-ai' : '.workbuddy';
  const root = path.join(home, rootName);
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(root, 'storage', 'skeleton'), { recursive: true });
  fs.writeFileSync(path.join(root, 'device-id'), `${DEV_ID}\n`, 'utf8');
  fs.writeFileSync(
    path.join(root, 'storage', 'skeleton', 'account-snapshot.json'),
    JSON.stringify({ primary: { uid: UID_B, nickname: 'NewAccount' } }),
    'utf8',
  );

  const dbPath = path.join(root, 'workbuddy.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT,
      custom_title TEXT,
      status TEXT NOT NULL DEFAULT 'Completed',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_activity_at INTEGER,
      deleted_at INTEGER,
      is_playground INTEGER NOT NULL DEFAULT 0,
      project_id TEXT,
      space_id TEXT,
      transport TEXT NOT NULL DEFAULT 'local',
      unread INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      mode TEXT,
      source_mode TEXT,
      thought_level TEXT
    );
    CREATE TABLE spaces (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      primary_folder_path TEXT,
      create_folder_path TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      transport TEXT NOT NULL DEFAULT 'local',
      conversation_origin TEXT,
      deleted_at INTEGER NOT NULL DEFAULT -1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source_kind TEXT,
      last_activity_at INTEGER
    );
    CREATE TABLE space_folders (
      space_id TEXT NOT NULL,
      path TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (space_id, path)
    );
  `);
  db.close();

  const ctx = makeCtx({ home, platform: 'win32', env: sandboxEnv(home) });
  return { home, root, dbPath, ctx, variant };
}

function seedSession(root, dbPath, {
  id,
  userId,
  cwd,
  spaceId = null,
  isPlayground = 0,
  title = '测试会话',
  createdAt = 1790000000000,
  updatedAt = 1790000005000,
  lastActivityAt = 1790000005000,
  imported = false,
}) {
  const dir = path.join(root, 'projects', slugForWorkbuddy(cwd || root));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    ...(imported ? [{ type: 'session-meta', timestamp: createdAt, meta: { 'session-sync': { originKey: `test:${id}` } } }] : []),
    { type: 'message', role: 'user', timestamp: createdAt, id: `${id}-u1`, parentUuid: null, content: [{ type: 'input_text', text: title }] },
    { type: 'message', role: 'assistant', timestamp: updatedAt, id: `${id}-a1`, parentUuid: `${id}-u1`, content: [{ type: 'output_text', text: '收到。' }] },
  ];
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  const db = new DatabaseSync(dbPath);
  db.prepare(`
    INSERT INTO sessions (id, cwd, user_id, title, status, created_at, updated_at, last_activity_at, deleted_at, is_playground, space_id, transport)
    VALUES (?, ?, ?, ?, 'Completed', ?, ?, ?, NULL, ?, ?, 'local')
  `).run(id, cwd, userId, title, createdAt, updatedAt, lastActivityAt, isPlayground, spaceId);
  db.close();
}

function seedSpace(dbPath, {
  id,
  userId,
  deviceId = DEV_ID,
  name,
  primaryFolderPath,
  createFolderPath = primaryFolderPath,
  sortOrder = 0,
  status = 'active',
  deletedAt = -1,
  lastActivityAt = 1780000000000,
  folders = [primaryFolderPath],
}) {
  const db = new DatabaseSync(dbPath);
  db.prepare(`
    INSERT INTO spaces (id, user_id, device_id, name, primary_folder_path, create_folder_path, pinned, sort_order, status, transport, deleted_at, created_at, updated_at, source_kind, last_activity_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'local', ?, 1780000000000, 1780000000000, 'user', ?)
  `).run(id, userId, deviceId, name, primaryFolderPath, createFolderPath, sortOrder, status, deletedAt, lastActivityAt);
  for (let i = 0; i < (folders ?? []).length; i++) {
    if (!folders[i]) continue;
    db.prepare('INSERT INTO space_folders (space_id, path, sort_order) VALUES (?, ?, ?)').run(id, folders[i], i);
  }
  db.close();
}

test('describeAccounts：workbuddy-cn 与 workbuddy-intl 均标记 projectScoped=true 并列出 space 相关字段', (t) => {
  const { ctx } = mkRichWorkbuddyEnv(t, 'workbuddy-cn');
  const desc = describeAccounts('workbuddy-cn', ctx, { listSessions, getWriter });
  assert.equal(desc.projectScoped, true);
  assert.ok(desc.fields.includes('sessions.space_id'));
  assert.ok(desc.fields.includes('spaces.user_id'));

  const envIntl = mkRichWorkbuddyEnv(t, 'workbuddy-intl');
  const descIntl = describeAccounts('workbuddy-intl', envIntl.ctx, { listSessions, getWriter });
  assert.equal(descIntl.projectScoped, true);
});

test('WorkBuddy 切账号：目标账号缺少该项目空间时 dry-run 预告并实际新建 spaces + space_folders，再重跑幂等', (t) => {
  const { root, dbPath, ctx } = mkRichWorkbuddyEnv(t, 'workbuddy-cn');
  const projCwd = 'd:\\02-mywork\\session-sync';
  const spaceA = 'space-a-0001';
  seedSpace(dbPath, { id: spaceA, userId: UID_A, name: 'session-sync', primaryFolderPath: 'D:\\02-mywork\\session-sync' });
  // 用 workspace-display-names.json 覆盖显示名，校验新 space 沿用自定义显示名
  fs.writeFileSync(
    path.join(root, 'workspace-display-names.json'),
    JSON.stringify({ version: 1, workspaces: { 'd:/02-mywork/session-sync': { id: 'd:/02-mywork/session-sync', path: 'D:\\02-mywork\\session-sync', displayName: 'Session Sync', updatedAt: 1790000000000 } } }),
    'utf8',
  );
  seedSession(root, dbPath, { id: 'sess-proj-1', userId: UID_A, cwd: projCwd, spaceId: spaceA, lastActivityAt: 1791234567890 });

  // 1) dry-run：预告 [会补 project]，绝不写库
  const plan = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-proj-1'], account: UID_B });
  assert.equal(plan.projectScoped, true);
  const dry = executeSwitch(ctx, plan, { apply: false });
  assert.equal(dry[0].dryRun, true);
  assert.equal(dry[0].action, 'switch');
  assert.equal(dry[0].projectCreated, true);
  {
    const db = new DatabaseSync(dbPath);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM spaces').get().n, 1);
    const s = db.prepare('SELECT user_id, space_id FROM sessions WHERE id = ?').get('sess-proj-1');
    assert.equal(s.user_id, UID_A);
    assert.equal(s.space_id, spaceA);
    db.close();
  }

  // 2) apply：新建目标账号的 spaces + space_folders 并重绑 space_id
  const applied = executeSwitch(ctx, plan, { apply: true });
  assert.equal(applied[0].ok, true);
  assert.equal(applied[0].action, 'retagged');
  assert.equal(applied[0].projectCreated, true);
  assert.equal(applied[0].verify.ok, true);
  assert.equal(applied[0].verify.readBack, UID_B);
  assert.ok(applied[0].spaceId && applied[0].spaceId !== spaceA);
  assert.equal(applied[0].verify.spaceId, applied[0].spaceId);
  assert.ok(applied[0].warnings.some((w) => w.startsWith('project-created:')));

  {
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT user_id, space_id FROM sessions WHERE id = ?').get('sess-proj-1');
    assert.equal(row.user_id, UID_B);
    assert.equal(row.space_id, applied[0].spaceId);

    assert.equal(db.prepare('SELECT COUNT(*) n FROM spaces').get().n, 2);
    const oldSpace = db.prepare('SELECT * FROM spaces WHERE id = ?').get(spaceA);
    assert.equal(oldSpace.user_id, UID_A);

    const newSpace = db.prepare('SELECT * FROM spaces WHERE id = ?').get(applied[0].spaceId);
    assert.equal(newSpace.user_id, UID_B);
    assert.equal(newSpace.device_id, DEV_ID);
    assert.equal(newSpace.name, 'Session Sync');
    assert.equal(newSpace.primary_folder_path, 'd:\\02-mywork\\session-sync');
    assert.equal(newSpace.create_folder_path, 'd:\\02-mywork\\session-sync');
    assert.equal(newSpace.status, 'active');
    assert.equal(newSpace.transport, 'local');
    assert.equal(newSpace.deleted_at, -1);
    assert.equal(newSpace.source_kind, 'seed');
    assert.equal(newSpace.last_activity_at, 1791234567890);

    const sf = db.prepare('SELECT * FROM space_folders WHERE space_id = ?').all(applied[0].spaceId);
    assert.equal(sf.length, 1);
    assert.equal(sf[0].path, 'd:\\02-mywork\\session-sync');
    assert.equal(sf[0].sort_order, 0);
    db.close();
  }

  // 3) 重跑幂等：user_id 与 space_id 都已到位 -> already，不再建新 space
  const plan2 = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-proj-1'], account: UID_B });
  assert.equal(plan2.items[0].action, 'already');
  const rerun = executeSwitch(ctx, plan2, { apply: true });
  assert.equal(rerun[0].ok, true);
  assert.equal(rerun[0].executed, false);
  assert.equal(rerun[0].action, 'already');
  assert.ok(rerun[0].warnings.some((w) => /already-target-account/.test(w)));
  {
    const db = new DatabaseSync(dbPath);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM spaces').get().n, 2);
    db.close();
  }
});

test('WorkBuddy 切账号：目标账号已有该项目 space（含多目录 space_folders）直接复用且更新活跃时间', (t) => {
  const { root, dbPath, ctx } = mkRichWorkbuddyEnv(t, 'workbuddy-cn');
  const spaceA = 'space-a-shared';
  const spaceB = 'space-b-existing';
  seedSpace(dbPath, { id: spaceA, userId: UID_A, name: 'lk-agent', primaryFolderPath: 'D:\\00-lk-agent' });
  // 目标账号在 space_folders 里挂着 D:\00-lk-agent（主目录是另一个目录）
  seedSpace(dbPath, {
    id: spaceB,
    userId: UID_B,
    name: 'agent-workspace',
    primaryFolderPath: 'D:\\work\\main',
    createFolderPath: 'D:\\work\\main',
    lastActivityAt: 1780000000000,
    folders: ['D:\\work\\main', 'D:\\00-lk-agent'],
  });
  seedSession(root, dbPath, { id: 'sess-existing-space', userId: UID_A, cwd: 'd:\\00-lk-agent\\', spaceId: spaceA, lastActivityAt: 1795555555555 });

  const plan = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-existing-space'], account: UID_B });
  assert.equal(plan.items[0].action, 'switch');
  assert.equal(plan.items[0].projectCreated, false);

  const res = executeSwitch(ctx, plan, { apply: true });
  assert.equal(res[0].ok, true);
  assert.equal(res[0].projectCreated, false);
  assert.equal(res[0].spaceId, spaceB);
  assert.equal(res[0].verify.ok, true);

  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM spaces').get().n, 2);
  assert.equal(db.prepare('SELECT space_id FROM sessions WHERE id = ?').get('sess-existing-space').space_id, spaceB);
  assert.equal(db.prepare('SELECT last_activity_at FROM spaces WHERE id = ?').get(spaceB).last_activity_at, 1795555555555);
  db.close();
});

test('WorkBuddy 切账号：目标账号已有同名不同路径的 active 空间时自动加序号后缀', (t) => {
  const { root, dbPath, ctx } = mkRichWorkbuddyEnv(t, 'workbuddy-cn');
  seedSpace(dbPath, { id: 'space-b-demo', userId: UID_B, name: 'demo', primaryFolderPath: 'D:\\first\\demo' });
  seedSession(root, dbPath, { id: 'sess-dup-name', userId: UID_A, cwd: 'D:\\second\\demo', spaceId: 'space-a-other' });

  const plan = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-dup-name'], account: UID_B });
  const res = executeSwitch(ctx, plan, { apply: true });
  assert.equal(res[0].ok, true);
  assert.equal(res[0].projectCreated, true);

  const db = new DatabaseSync(dbPath);
  const created = db.prepare('SELECT * FROM spaces WHERE id = ?').get(res[0].spaceId);
  assert.equal(created.name, 'demo (2)');
  assert.equal(created.primary_folder_path, 'D:\\second\\demo');
  db.close();
});

test('WorkBuddy 切账号恢复：已被旧版改过 user_id 但仍留着旧账号 space_id 或 NULL 的项目会话可被修复', (t) => {
  const { root, dbPath, ctx } = mkRichWorkbuddyEnv(t, 'workbuddy-cn');
  const spaceA = 'space-a-stale';
  seedSpace(dbPath, { id: spaceA, userId: UID_A, name: 'proj-x', primaryFolderPath: 'D:\\proj-x' });
  // 场景 A：user_id 已是 UID_B，但 space_id 还是 A 的 spaceA
  seedSession(root, dbPath, { id: 'sess-half-1', userId: UID_B, cwd: 'D:\\proj-x', spaceId: spaceA });
  // 场景 B：user_id 已是 UID_B，但 space_id 为 NULL
  seedSession(root, dbPath, { id: 'sess-half-2', userId: UID_B, cwd: 'D:\\proj-y', spaceId: null });

  const plan = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-half-1', 'sess-half-2'], account: UID_B });
  assert.equal(plan.items[0].action, 'switch');
  assert.equal(plan.items[0].projectCreated, true);
  assert.ok(plan.items[0].warnings.some((w) => w.startsWith('space-repair:')));
  assert.equal(plan.items[1].action, 'switch');
  assert.equal(plan.items[1].projectCreated, true);

  const res = executeSwitch(ctx, plan, { apply: true });
  assert.equal(res[0].ok, true);
  assert.equal(res[1].ok, true);
  assert.equal(res[0].verify.ok, true);
  assert.equal(res[1].verify.ok, true);

  const db = new DatabaseSync(dbPath);
  const s1 = db.prepare('SELECT user_id, space_id FROM sessions WHERE id = ?').get('sess-half-1');
  const s2 = db.prepare('SELECT user_id, space_id FROM sessions WHERE id = ?').get('sess-half-2');
  assert.equal(s1.user_id, UID_B);
  assert.notEqual(s1.space_id, spaceA);
  assert.equal(db.prepare('SELECT user_id FROM spaces WHERE id = ?').get(s1.space_id).user_id, UID_B);
  assert.equal(s2.user_id, UID_B);
  assert.ok(s2.space_id);
  assert.equal(db.prepare('SELECT user_id FROM spaces WHERE id = ?').get(s2.space_id).user_id, UID_B);
  db.close();

  // 修复后再跑一次应是 already
  const plan2 = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-half-1', 'sess-half-2'], account: UID_B });
  assert.equal(plan2.items[0].action, 'already');
  assert.equal(plan2.items[1].action, 'already');
});

test('WorkBuddy 切账号：非项目/playground 会话绝不补建 space，错挂他人空间时清空', (t) => {
  const { home, root, dbPath, ctx } = mkRichWorkbuddyEnv(t, 'workbuddy-cn');
  const foreignSpace = 'space-a-foreign';
  seedSpace(dbPath, { id: foreignSpace, userId: UID_A, name: 'work', primaryFolderPath: 'D:\\work' });
  const bucketCwd = path.join(home, 'WorkBuddy', '20260401120000');
  seedSession(root, dbPath, { id: 'sess-play-clean', userId: UID_A, cwd: bucketCwd, isPlayground: 1, spaceId: null });
  seedSession(root, dbPath, { id: 'sess-play-dirty', userId: UID_A, cwd: bucketCwd, isPlayground: 1, spaceId: foreignSpace });

  const plan = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-play-clean', 'sess-play-dirty'], account: UID_B });
  assert.equal(plan.items[0].projectCreated, false);
  assert.equal(plan.items[1].projectCreated, false);

  const res = executeSwitch(ctx, plan, { apply: true });
  assert.equal(res[0].ok, true);
  assert.equal(res[0].projectCreated, false);
  assert.equal(res[1].ok, true);
  assert.equal(res[1].projectCreated, false);
  assert.ok(res[1].warnings.some((w) => w.startsWith('space-cleared:')));

  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM spaces').get().n, 1);
  assert.equal(db.prepare('SELECT space_id FROM sessions WHERE id = ?').get('sess-play-clean').space_id, null);
  assert.equal(db.prepare('SELECT space_id FROM sessions WHERE id = ?').get('sess-play-dirty').space_id, null);
  db.close();

  const plan2 = planSwitch(ctx, { variants: ['workbuddy-cn'], ids: ['sess-play-clean', 'sess-play-dirty'], account: UID_B });
  assert.equal(plan2.items[0].action, 'already');
  assert.equal(plan2.items[1].action, 'already');
});

test('WorkBuddy 导入/自愈隔离：matchSpaceId 只认当前目标账号的 space，绝不串绑旧账号空间', (t) => {
  const { root, dbPath, ctx } = mkRichWorkbuddyEnv(t, 'workbuddy-cn');
  const spaceA = 'space-a-only';
  seedSpace(dbPath, { id: spaceA, userId: UID_A, name: 'iso', primaryFolderPath: 'D:\\iso-proj' });

  const writer = getWriter('workbuddy-cn');
  const session = makeSession({
    id: 'src-iso',
    variant: 'claude',
    title: 'Isolation test',
    cwd: 'D:\\iso-proj',
    createdAt: 1790000000000,
    updatedAt: 1790000001000,
    turns: [makeTurn('user', [messageItem('user', 'hi', 1790000000000)], 1790000000000)],
  });

  // 导入到 UID_B（UID_B 在 spaces 里没有 D:\iso-proj）→ 不能误绑 UID_A 的 spaceA
  const wres = writer.write(ctx, { session, targetId: 'imp-iso-b', mode: 'create', account: { variant: 'workbuddy-cn', id: UID_B }, scope: 'project', provenance: { originKey: 'claude:src-iso' } });
  assert.equal(wres.ok, true);
  {
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT user_id, space_id FROM sessions WHERE id = ?').get('imp-iso-b');
    assert.equal(row.user_id, UID_B);
    assert.equal(row.space_id, null);
    db.close();
  }

  // 再建一个导入行错标成 UID_A 且 space_id=NULL，repair 切到当前登录 UID_B 时也绝不绑 UID_A 的 spaceA
  seedSession(root, dbPath, { id: 'imp-repair-1', userId: UID_A, cwd: 'D:\\iso-proj', spaceId: null, imported: true });
  const rep = writer.repair(ctx);
  assert.equal(rep.ok, true);
  assert.equal(rep.retagged, 1);
  assert.equal(rep.spaceFixed, 0);
  {
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT user_id, space_id FROM sessions WHERE id = ?').get('imp-repair-1');
    assert.equal(row.user_id, UID_B);
    assert.equal(row.space_id, null);
    db.close();
  }
});

test('WorkBuddy CLI switch-account：dry-run 显示 [会补 project]，--apply --json 落盘并回读一致', (t) => {
  const { home, root, dbPath } = mkRichWorkbuddyEnv(t, 'workbuddy-intl');
  seedSpace(dbPath, { id: 'space-a-intl', userId: UID_A, name: 'intl-proj', primaryFolderPath: 'D:\\intl-proj' });
  seedSession(root, dbPath, { id: 'sess-cli-intl', userId: UID_A, cwd: 'D:\\intl-proj', spaceId: 'space-a-intl' });

  const env = sandboxEnv(home);
  const dryText = execFileSync(
    process.execPath,
    [CLI, 'switch-account', '--into', 'workbuddy-intl', '--id', 'sess-cli-intl', '--account', UID_B],
    { env, encoding: 'utf8' },
  );
  assert.match(dryText, /项目也按账号分区/);
  assert.match(dryText, /\[会补 project\]/);

  const jsonOut = JSON.parse(
    execFileSync(
      process.execPath,
      [CLI, 'switch-account', '--into', 'workbuddy-intl', '--id', 'sess-cli-intl', '--account', UID_B, '--apply', '--json'],
      { env, encoding: 'utf8' },
    ),
  );
  assert.equal(jsonOut.ok, true);
  assert.equal(jsonOut.plans[0].projectScoped, true);
  assert.equal(jsonOut.results[0].ok, true);
  assert.equal(jsonOut.results[0].projectCreated, true);
  assert.equal(jsonOut.results[0].verify.ok, true);
  assert.equal(jsonOut.results[0].verify.readBack, UID_B);
  assert.ok(jsonOut.results[0].verify.spaceId);
});
