// M95 测试：便携文件夹（Bundle）读写、身份派生、增量导出状态机、标题同步与安全防呆
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeCtx } from '../src/hosts.mjs';
import {
  makeSession,
  makeTurn,
  messageItem,
  reasoningItem,
  toolCallItem,
  toolResultItem,
  attachmentItem,
  metaItem,
  noteItem,
  sessionFingerprints,
  sessionCoreFingerprints,
} from '../src/ir.mjs';
import { targetSessionId, forkSessionId, forkBranchKey } from '../src/identity.mjs';
import { planImport, executePlan } from '../src/import.mjs';
import {
  validateExportDir,
  listFolderSessions,
  readFolderSession,
  createFolderSource,
  createFolderTarget,
} from '../src/bundle.mjs';
import { writeFileAtomic } from '../src/util.mjs';

process.env.SESSION_SYNC_LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-m95-locks-'));

function tmpHome(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ss-m95-${name}-`));
}

function ctxFor(root) {
  return makeCtx({
    home: root,
    platform: 'win32',
    appData: path.join(root, 'AppData', 'Roaming'),
    localAppData: path.join(root, 'AppData', 'Local'),
    documents: path.join(root, 'Documents'),
    env: {},
  });
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function makeClaude(home, id, turnsSpec, { title = '', cwd = 'D:/work/demo-app' } = {}) {
  const file = path.join(home, '.claude', 'projects', 'D--work-demo-app', `${id}.jsonl`);
  const rows = [];
  let parent = null;
  if (title) {
    rows.push({ parentUuid: null, isSidechain: false, type: 'ai-title', aiTitle: title, uuid: 't0', timestamp: '2026-01-01T00:00:00.000Z', sessionId: id, cwd });
    parent = 't0';
  }
  turnsSpec.forEach((t, i) => {
    const uid = `u${i}`;
    const aid = `a${i}`;
    const uTs = `2026-01-01T00:0${i}:01.000Z`;
    const aTs = `2026-01-01T00:0${i}:02.000Z`;
    rows.push({
      parentUuid: parent,
      isSidechain: false,
      type: 'user',
      ...(t.compact ? { isCompactSummary: true } : {}),
      message: { role: 'user', content: [{ type: 'text', text: t.u }] },
      uuid: uid,
      timestamp: uTs,
      sessionId: id,
      cwd,
    });
    const content = [];
    if (t.thinking) content.push({ type: 'thinking', thinking: t.thinking });
    if (t.tool) content.push({ type: 'tool_use', id: `call_${i}`, name: t.tool.name, input: t.tool.input });
    if (t.a) content.push({ type: 'text', text: t.a });
    rows.push({
      parentUuid: uid,
      isSidechain: false,
      type: 'assistant',
      message: { role: 'assistant', model: 'claude-sonnet-4', content },
      uuid: aid,
      timestamp: aTs,
      sessionId: id,
      cwd,
    });
    parent = aid;
    if (t.toolResult != null) {
      const trId = `tr${i}`;
      rows.push({
        parentUuid: aid,
        isSidechain: false,
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call_${i}`, content: t.toolResult }] },
        uuid: trId,
        timestamp: aTs,
        sessionId: id,
        cwd,
      });
      parent = trId;
    }
  });
  writeJsonl(file, rows);
  return file;
}

test('identity：folder 的 bundleId 与 forkId 确定性、路径安全、非 UUID_FAMILY', () => {
  const s = makeSession({ id: 'abc/def:123?*', variant: 'codex', createdAt: 1700000000000 });
  const id1 = targetSessionId('folder', s);
  const id2 = targetSessionId('folder', s);
  assert.equal(id1, id2);
  assert.match(id1, /^codex--abc-def-123--[0-9a-f]{8}$/);
  assert.ok(!/[\\/:*?"<>|]/.test(id1), '文件名不能含非法字符');

  const f1 = forkSessionId('folder', s, forkBranchKey(id1, 1, makeTurn('user', [messageItem('user', 'hi')])));
  const f2 = forkSessionId('folder', s, forkBranchKey(id1, 1, makeTurn('user', [messageItem('user', 'hi')])));
  assert.equal(f1, f2);
  assert.match(f1, /^codex--abc-def-123--fork-[0-9a-f]{8}$/);
  assert.notEqual(f1, id1);
});

test('export dry-run 零写盘；--apply 无损保存 7 类 IR Item 并剥离账号与本机路径', () => {
  const home = tmpHome('lossless');
  try {
    const ctx = ctxFor(home);
    const outDir = path.join(home, 'exports', 'b1');
    const srcIr = makeSession({
      id: 'S1',
      variant: 'codex',
      title: '全能会话',
      cwd: 'D:/work/my-repo',
      createdAt: 1700000000000,
      updatedAt: 1700000010000,
      model: 'gpt-5-codex',
      scope: 'project',
      account: { variant: 'codex', id: 'user-secret-123', name: 'Alice' },
      placed: { directory: 'D:/work/my-repo', scope: 'project', from: 'D:/old-repo' },
      turns: [
        makeTurn('user', [
          messageItem('user', '摘要正文', 1700000001000, true),
          attachmentItem('img.png', 'image', 1700000001000),
          reasoningItem('先思考', 1700000002000),
          toolCallItem('c1', 'Read', { path: 'a.js' }, 1700000003000),
          toolResultItem('c1', 'Read', 'ok', 'file-content', 1700000004000),
          messageItem('assistant', '已读完', 1700000005000),
          metaItem('usage', { total_tokens: 42 }, 1700000006000),
          noteItem('补充说明', 1700000007000),
        ], 1700000001000),
      ],
      meta: {
        sourcePath: 'C:\\secret\\local\\rollout.jsonl',
        messagesPath: 'C:\\secret\\msg.json',
        historyRoot: 'C:\\secret\\hist',
        hasGit: true,
        git: { branch: 'main', commit_hash: 'abc', repository_url: 'https://example.com/repo.git' },
        agent: 'build',
      },
    });
    srcIr.projectName = 'my-repo-display';
    srcIr.scopeReason = 'project-dir';

    const sourceAdapter = {
      variant: 'codex',
      list: () => ({
        ok: true,
        available: true,
        sessions: [{
          id: srcIr.id,
          variant: 'codex',
          title: srcIr.title,
          cwd: srcIr.cwd,
          projectName: srcIr.projectName,
          scope: srcIr.scope,
          scopeReason: srcIr.scopeReason,
          account: srcIr.account,
          placed: srcIr.placed,
          createdAt: srcIr.createdAt,
          updatedAt: srcIr.updatedAt,
          turns: srcIr.turns.length,
          turnsApprox: false,
          model: srcIr.model,
          provenance: null,
        }],
        conflicts: [],
      }),
      read: () => ({ ok: true, session: srcIr }),
    };

    const targetAdapter = createFolderTarget(outDir, { markdown: true });
    const plan = planImport(ctx, { sourceAdapter, targetAdapter });

    // dry-run：不得建目录
    const dry = executePlan(ctx, plan, { apply: false });
    assert.equal(dry.length, 1);
    assert.equal(dry[0].action, 'create');
    assert.equal(fs.existsSync(outDir), false, 'dry-run 不能创建导出目录');

    // apply：写盘并回读校验
    const res = executePlan(ctx, plan, { apply: true });
    assert.equal(res.length, 1);
    assert.equal(res[0].ok, true, JSON.stringify(res[0]));
    assert.equal(res[0].verify.ok, true, JSON.stringify(res[0].verify));

    const jsonFile = res[0].path;
    const mdFile = jsonFile.replace(/\.session\.json$/, '.md');
    const manifestFile = path.join(outDir, 'session-sync-bundle.json');
    assert.ok(fs.existsSync(jsonFile));
    assert.ok(fs.existsSync(mdFile));
    assert.ok(fs.existsSync(manifestFile));

    const raw = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    assert.equal(raw.session.account, undefined, '不得包含源账号信息');
    assert.equal(raw.source.account, undefined, 'source 也不得包含源账号信息');
    assert.equal(raw.session.meta.sourcePath, undefined, '不得包含本机 sourcePath');
    assert.equal(raw.session.meta.messagesPath, undefined);
    assert.equal(raw.session.meta.historyRoot, undefined);
    assert.equal(raw.session.projectName, 'my-repo-display');
    assert.equal(raw.session.meta.hasGit, true);
    assert.equal(raw.session.meta.agent, 'build');
    assert.equal(raw.session.turns[0].items[0].compact, true, 'compact 语义位必须保真');

    const md = fs.readFileSync(mdFile, 'utf8');
    assert.match(md, /# 全能会话/);
    assert.match(md, /\[上下文压缩摘要\]/);
    assert.match(md, /<summary>Reasoning<\/summary>/);

    const readBack = readFolderSession(outDir, ctx, raw.bundleId);
    assert.equal(readBack.ok, true);
    assert.equal(readBack.session.variant, 'folder');
    assert.deepEqual(readBack.session.origin, { variant: 'codex', sessionId: 'S1' });
    assert.deepEqual(sessionFingerprints(readBack.session), sessionFingerprints(srcIr), '全量指纹必须无损一致');
    assert.deepEqual(sessionCoreFingerprints(readBack.session), sessionCoreFingerprints(srcIr));
    assert.equal(readBack.session.turns[0].items[0].compact, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('增量导出五态：identical skip / 标题同步 / append 增量与富信息保留 / target-ahead / --force / fork', () => {
  const home = tmpHome('incremental');
  try {
    const ctx = ctxFor(home);
    const outDir = path.join(home, 'exports', 'b2');
    const cid = '11111111-1111-1111-1111-111111111111';
    makeClaude(home, cid, [{ u: '第一问', thinking: '思考1', a: '第一答' }], { title: '旧标题' });

    const runExport = ({ apply = true, force = false, markdown = true } = {}) => {
      const targetAdapter = createFolderTarget(outDir, { markdown });
      const plan = planImport(ctx, { from: ['claude'], targetAdapter });
      return executePlan(ctx, plan, { apply, force });
    };

    // 1. 首次导出 create
    const r1 = runExport();
    assert.equal(r1[0].action, 'create');
    assert.equal(r1[0].ok, true);
    const bundlePath = r1[0].path;
    const bundleId = r1[0].targetId;
    const mtime1 = fs.statSync(bundlePath).mtimeMs;

    // 2. 无变化重跑 → skip(identical)，文件不重写
    const r2 = runExport();
    assert.equal(r2[0].action, 'skip');
    assert.equal(r2[0].reason, 'identical');
    assert.equal(fs.statSync(bundlePath).mtimeMs, mtime1, 'identical 时不重写文件');

    // 3. 源改标题 → syncTitle 更新标题、md 和 manifest
    makeClaude(home, cid, [{ u: '第一问', thinking: '思考1', a: '第一答' }], { title: '新标题' });
    const r3 = runExport();
    assert.equal(r3[0].action, 'skip');
    assert.equal(r3[0].titleSynced, true);
    assert.equal(readFolderSession(outDir, ctx, bundleId).session.title, '新标题');
    assert.match(fs.readFileSync(bundlePath.replace(/\.session\.json$/, '.md'), 'utf8'), /^# 新标题/m);
    const mf = JSON.parse(fs.readFileSync(path.join(outDir, 'session-sync-bundle.json'), 'utf8'));
    assert.equal(mf.sessions[0].title, '新标题');

    // 4. 源新增一轮且首轮去掉 thinking（模拟低保真源）→ append 保留旧文件首轮 thinking 并追加第 2 轮
    makeClaude(home, cid, [
      { u: '第一问', a: '第一答' },
      { u: '第二问', compact: true, a: '第二答' },
    ], { title: '新标题' });
    const r4 = runExport();
    assert.equal(r4[0].action, 'append');
    assert.equal(r4[0].ok, true);
    const afterAppend = readFolderSession(outDir, ctx, bundleId).session;
    assert.equal(afterAppend.turns.length, 2);
    assert.ok(afterAppend.turns[0].items.some((i) => i.kind === 'reasoning' && i.text === '思考1'), 'append 保留前段已有 reasoning');
    assert.equal(afterAppend.turns[1].items[0].compact, true);

    // 5. 源回退成 1 轮（比文件夹短）→ skip(target-ahead) 保护不截断
    makeClaude(home, cid, [{ u: '第一问', a: '第一答' }], { title: '新标题' });
    const r5 = runExport();
    assert.equal(r5[0].action, 'skip');
    assert.equal(r5[0].reason, 'target-ahead');
    assert.equal(readFolderSession(outDir, ctx, bundleId).session.turns.length, 2);

    // 6. --force 强制刷新 target-ahead，且备份在 ~/.session-sync/backups/folder/
    const r6 = runExport({ force: true });
    assert.equal(r6[0].ok, true);
    assert.ok(r6[0].backup && r6[0].backup.includes(path.join('.session-sync', 'backups', 'folder')), `备份应在 .session-sync/backups/folder: ${r6[0].backup}`);
    assert.equal(readFolderSession(outDir, ctx, bundleId).session.turns.length, 1);

    // 7. 分叉 → 创建独立 fork 文件；分叉追加再导出 → append 到该 fork；再导 → fork-converged:identical
    makeClaude(home, cid, [{ u: '第一问', a: '另一条回答' }], { title: '新标题' });
    const r7 = runExport();
    assert.equal(r7[0].action, 'fork');
    assert.equal(r7[0].ok, true);
    const forkId = r7[0].targetId;
    assert.match(forkId, /--fork-[0-9a-f]{8}$/);
    assert.equal(listFolderSessions(outDir, ctx).sessions.length, 2);

    makeClaude(home, cid, [{ u: '第一问', a: '另一条回答' }, { u: '分支追问', a: '分支再答' }], { title: '新标题' });
    const r8 = runExport();
    assert.equal(r8[0].action, 'append');
    assert.equal(r8[0].targetId, forkId);
    assert.equal(readFolderSession(outDir, ctx, forkId).session.turns.length, 2);

    const r9 = runExport();
    assert.equal(r9[0].action, 'skip');
    assert.equal(r9[0].reason, 'fork-converged:identical');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('安全防呆：拒绝导出至主目录或宿主目录；零登记表平铺读回；坏文件不中断整批', () => {
  const home = tmpHome('safety');
  try {
    const ctx = ctxFor(home);
    assert.equal(validateExportDir(home, ctx).ok, false, '拒绝主目录');
    assert.equal(validateExportDir(path.join(home, '.claude'), ctx).ok, false, '拒绝 claude 配置根');
    assert.equal(validateExportDir(path.join(home, '.claude', 'projects', 'sub'), ctx).ok, false, '拒绝宿主子目录');
    assert.equal(validateExportDir(path.join(home, 'Documents', 'Codex'), ctx).ok, false, '拒绝 codex 非项目桶');
    assert.equal(validateExportDir(path.join(home, 'Desktop', 'my-backup'), ctx).ok, true, '允许桌面备份目录（不受 opencode home 共享桶误伤）');

    // 平铺目录（无 manifest、无 sessions/ 子目录）+ 坏文件 + 路径穿越 bundleId
    const adhoc = path.join(home, 'adhoc');
    fs.mkdirSync(adhoc, { recursive: true });
    writeFileAtomic(path.join(adhoc, 'bad.session.json'), '{not-json');
    writeFileAtomic(path.join(adhoc, 'evil.session.json'), JSON.stringify({
      schema: 'session-sync/bundle-session',
      v: 1,
      bundleId: '../escape',
      provenance: { origin: { variant: 'codex', sessionId: '1' }, chain: [], tool: 'session-sync', v: 1 },
      session: { turns: [] },
    }));
    writeFileAtomic(path.join(adhoc, 'good.session.json'), JSON.stringify({
      schema: 'session-sync/bundle-session',
      v: 1,
      bundleId: 'codex--ok1--12345678',
      source: { variant: 'codex', sessionId: 'ok1' },
      provenance: { origin: { variant: 'codex', sessionId: 'ok1' }, chain: [{ variant: 'codex', sessionId: 'ok1', at: 1 }], tool: 'session-sync', v: 1 },
      session: {
        title: '平铺恢复',
        cwd: 'D:/repo',
        scope: 'project',
        createdAt: 1000,
        updatedAt: 2000,
        turns: [makeTurn('user', [messageItem('user', 'hello', 1000)], 1000)],
      },
    }));

    const list = listFolderSessions(adhoc, ctx);
    assert.equal(list.ok, true);
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0].id, 'codex--ok1--12345678');
    assert.equal(list.errors.length, 2, '两个坏文件应进入 errors 而不崩溃');

    const src = createFolderSource(adhoc);
    const read = src.read(ctx, 'codex--ok1--12345678');
    assert.equal(read.ok, true);
    assert.equal(read.session.title, '平铺恢复');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('归档会话：默认跳过，includeArchived:true 时导出', () => {
  const home = tmpHome('archived');
  try {
    const ctx = ctxFor(home);
    const outDir = path.join(home, 'exports', 'arch');
    const aid = '22222222-2222-2222-2222-222222222222';
    writeJsonl(path.join(home, '.codex', 'archived_sessions', `rollout-2026-10-08T00-00-00-${aid}.jsonl`), [
      { timestamp: '2026-10-08T00:00:00.000Z', type: 'session_meta', payload: { id: aid, session_id: aid, cwd: 'D:/work/demo', git: { branch: 'main' } } },
      { timestamp: '2026-10-08T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '已归档提问' }] } },
    ]);

    const p1 = planImport(ctx, { from: ['codex'], targetAdapter: createFolderTarget(outDir) });
    assert.equal(p1.archivedSkipped, 1);
    assert.equal(p1.pairs.length, 0);

    const p2 = planImport(ctx, { from: ['codex'], includeArchived: true, targetAdapter: createFolderTarget(outDir) });
    assert.equal(p2.archivedSkipped, 0);
    assert.equal(p2.pairs.length, 1);
    const r2 = executePlan(ctx, p2, { apply: true });
    assert.equal(r2[0].ok, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
