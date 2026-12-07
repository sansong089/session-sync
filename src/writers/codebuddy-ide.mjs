// writers/codebuddy-ide.mjs — 写 CodeBuddy IDE / VS Code 插件的本地历史
//
// 产出：<history>/<md5(workspace)>/index.json（新增 conversation 条目）
//       <history>/<md5>/<conversationId>/index.json（messages + requests）
//       <history>/<md5>/<conversationId>/messages/<messageId>.json
// 行/块形状按真实扩展缓存（2026-10-29 取证）：
//   message.content[]：text / reasoning / tool-call{toolCallId,toolName,args}
//                     / tool-result{toolCallId,toolName,result,isError}
// provenance：conversation 目录下的 index.json.session-sync.json（宿主只读自己的文件）
import fs from 'node:fs';
import path from 'node:path';
import { codebuddyExtensionDataRoot } from '../hosts.mjs';
import { writeRootOf } from '../roots.mjs';

// 扩展数据根按 role 取（声明层已登记 CODEBUDDY_EXTENSION_DATA）：根被 --data-root / env 搬走时写侧跟着走
function codebuddyIdeDataRoot(ctx) {
  return writeRootOf('codebuddy-ide', ctx, 'data')?.path ?? codebuddyExtensionDataRoot(ctx);
}
import { ensureDir } from '../util.mjs';
import { accountIdOf } from '../placement.mjs';
import { readJsonFileSafe, writeJsonFilePretty, backupIfExists, backupPathFor, newNodeId } from './base.mjs';
import { makeTitleSyncer } from './title-slots.mjs';
import { readSidecarProvenance, writeSidecarProvenance } from '../provenance.mjs';
import {
  codebuddyConversationMap,
  codebuddyPickBest,
  codebuddyExtensionHistoryDirs,
  codebuddyWorkspaceKey,
  resolveCodebuddyWorkspaceKey,
  codebuddyAccountOf,
  codebuddyRootCoords,
} from '../readers/codebuddy-ide.mjs';
import { fitTitleFor, TITLE_MAX } from '../titles.mjs';

const newId = () => newNodeId().replace(/-/g, '');

// 宿主在账号目录内还按同一个 <md5(cwd)>/<convId> 坐标存这三样：
// 只搬 history 会把这条会话的检查点 / 文件树 / 计划任务留在旧账号里。
const COMPANION_DIRS = ['check-point', 'file-tree', 'plan-task'];

// 同一 ctx 的一次导入里反复按 targetId 找会话：扫一遍 conv 索引即可，不必每条都全盘重扫
const conversationCache = new WeakMap();

function conversationMapFor(ctx) {
  let map = conversationCache.get(ctx);
  if (!map) {
    map = codebuddyConversationMap(ctx);
    conversationCache.set(ctx, map);
  }
  return map;
}

function invalidateConversations(ctx) {
  conversationCache.delete(ctx);
}

function findConversation(ctx, targetId) {
  const best = codebuddyPickBest(conversationMapFor(ctx).get(String(targetId)));
  if (best) return { history: best.dir, ws: best.ws, conv: best.convDir };
  // 索引坏了（或工作区 index 读不出）但会话目录还在：仍按 id 找回，
  // 否则 create/append 会在新落点再起一份，旧目录变孤儿
  for (const dir of codebuddyExtensionHistoryDirs(ctx)) {
    for (const ws of safeReaddir(dir)) {
      const conv = path.join(dir, ws, String(targetId));
      if (fs.existsSync(conv)) return { history: dir, ws, conv };
    }
  }
  return null;
}

// 目标 history 根：测试/沙箱用 CODEBUDDY_EXTENSION_HISTORY；
// 否则按**账号/IDE 坐标**选（见 resolveHistoryRoot 的取舍说明）。
// 给了 --account 时：只在**该账号本机已有 history** 时按它走；
// 账号目录本来不存在却为导入凭空造一棵，等于替用户决定「这个账号在这台机器上开过什么」，
// 那是 switch-account 的活（它会明确告警 target-root-derived）。

/**
 * 目标 history 根的坐标解析。返回 `{ dir, why }`，dir 为 null 时 why 说明该补什么。
 *
 * 旧实现取「index.json 最近被改动的那份」。那是拿**活动度**做落点决策：
 * 多账号并存时写进「最近在用」的那个账号，很久没打开的账号会被当成不存在 ——
 * 用户以为导进了 B，实际进了 A，而且没有任何告警。活动度只能解释「哪个在用」，
 * 解释不了「该写到哪儿」。
 *
 * 现在的口径：
 *   1. 钉住（`CODEBUDDY_EXTENSION_HISTORY`）最高优先；
 *   2. `--account` 指定且本机有该账号 → 用它；
 *   3. 本机只有一个账号坐标 → 用它（指定了别的账号时写侧会告警 account-root-unmatched，
 *      「不擅自改道」的语义保留：宁可写进唯一那份 + 明确告警，也不凭空造目录）；
 *   4. 多个账号坐标并存且没有 `--account` → 不猜，报 account-ambiguous 让用户点名；
 *   5. 一个坐标都没有（本机从没开过这个 IDE）→ 按 user/ide 坐标派生（首次启动时就该长这样）。
 */
function resolveHistoryRoot(ctx, account = null) {
  const pinned = String(ctx.env.CODEBUDDY_EXTENSION_HISTORY || '').trim();
  if (pinned) return { dir: pinned, why: null };
  const uid = accountIdOf(account);
  const roots = accountHistoryRoots(ctx).filter((r) => r.canonical);
  if (uid) {
    const hit = roots.filter((r) => (String(uid).toLowerCase() === 'default' ? r.uid === null : r.uid === uid));
    if (hit.length) return { dir: hit[0].dir, why: null };
  }
  if (roots.length === 1) return { dir: roots[0].dir, why: null };
  if (roots.length > 1) return { dir: null, why: uid ? 'account-not-found' : 'account-ambiguous' };
  return { dir: derivedHistoryRoot(ctx), why: null };
}

/**
 * 账号坐标 → history 目录（宿主两处同名：`Data/<uid>/<ide>/<uid>/history`；default 账号没有 uid 层）。
 * 派生坐标只有这一处：「本机还没有这一层」与「本机从没开过这个 IDE」拼的是同一种形状，
 * 各拼一遍就会出现「switch 造的位置和 import 造的不一样」。
 */
function historyDirFor(data, { user = 'default', ide = null, uid = null } = {}) {
  const ideName = String(ide || 'CodeBuddyIDE').trim() || 'CodeBuddyIDE';
  const want = String(uid ?? '').trim();
  if (!want || want.toLowerCase() === 'default') return path.join(data, String(user || 'default'), ideName, 'history');
  return path.join(data, want, ideName, want, 'history');
}

/** 本机还没生成过任何账号目录时的派生坐标（首次启动就是这个形状） */
function derivedHistoryRoot(ctx) {
  const ide = String(ctx.env.CODEBUDDY_EXTENSION_IDE || 'CodeBuddyIDE').trim() || 'CodeBuddyIDE';
  const user = String(ctx.env.CODEBUDDY_EXTENSION_USER || 'default').trim() || 'default';
  const data = codebuddyIdeDataRoot(ctx);
  // 非 default 的 user 层被宿主当成 uid 用（两处同名），所以这里把 user 当 uid 传
  return historyDirFor(data, { ide, uid: user === 'default' ? null : user });
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

function backupConversation(ctx, conv) {
  const dest = backupPathFor(ctx, 'codebuddy-ide', conv);
  ensureDir(path.dirname(dest));
  fs.cpSync(conv, dest, { recursive: true });
  return dest;
}

function resultValue(output) {
  return output == null ? '' : output;
}

// 一轮 → 消息文件 + 该轮的 request
function buildTurnMessages(turn, session) {
  const messages = [];
  const requestId = newId();
  let assistant = null;
  let tools = null;
  const flushAssistant = () => {
    if (assistant?.blocks.length) messages.push({ role: 'assistant', blocks: assistant.blocks, requestId });
    assistant = null;
  };
  const flushTools = () => {
    if (tools?.blocks.length) messages.push({ role: 'tool', blocks: tools.blocks, requestId });
    tools = null;
  };
  let user = null;
  const flushUser = () => {
    if (user?.blocks.length) messages.push({ role: 'user', blocks: user.blocks, requestId });
    user = null;
  };
  const pushUser = (b) => {
    if (!user) user = { blocks: [] };
    user.blocks.push(b);
  };
  const pushAssistant = (b) => {
    if (!assistant) assistant = { blocks: [] };
    assistant.blocks.push(b);
  };
  const pushTool = (b) => {
    if (!tools) tools = { blocks: [] };
    tools.blocks.push(b);
  };

  for (const it of turn.items ?? []) {
    const isUserText = it.kind === 'message' && it.role === 'user';
    if (isUserText) {
      flushAssistant();
      flushTools();
      if (it.text) pushUser({ type: 'text', text: it.text });
      continue;
    }
    if (it.kind !== 'tool_result') flushUser();
    switch (it.kind) {
      case 'message':
        if (it.text) pushAssistant({ type: 'text', text: it.text });
        break;
      case 'reasoning':
        if (it.text) pushAssistant({ type: 'reasoning', text: it.text });
        break;
      case 'tool_call':
        flushTools();
        pushAssistant({ type: 'tool-call', toolCallId: it.callId || newId(), toolName: it.name || 'tool', args: it.input ?? {} });
        break;
      case 'tool_result':
        flushAssistant();
        pushTool({ type: 'tool-result', toolCallId: it.callId || null, toolName: it.name || 'tool', result: resultValue(it.output), isError: it.status === 'error' });
        break;
      case 'attachment':
        if (it.ref) pushAssistant({ type: 'text', text: `[attachment] ${it.ref}` });
        break;
      default:
        break;
    }
  }
  flushUser();
  flushAssistant();
  flushTools();

  return messages.map((m) => {
    const id = newId();
    return {
      id,
      role: m.role,
      file: {
        role: m.role,
        message: JSON.stringify({ role: m.role, content: m.blocks }),
        id,
        extra: JSON.stringify({ requestId, modelId: session.model || 'session-sync', modelName: session.model || 'session-sync', isHelperMessage: false }),
      },
    };
  });
}

// injectCwd 只给会话首条 user 消息用：append 进已有会话时首条消息早已带过 user_info，
// 再注入会用「本次落点/源目录」覆盖宿主里的既有归属，读回 cwd 也就跟着漂移
function buildConversation(session, turns, { injectCwd = true } = {}) {
  const indexMessages = [];
  const requests = [];
  const files = [];
  let injectedCwd = !injectCwd;
  for (const turn of turns) {
    const msgs = buildTurnMessages(turn, session);
    if (!injectedCwd) {
      // 宿主自己的首条 user 消息带 <user_info> Workspace Folder: …；写侧照抄，
      // 读侧才能从缓存本身恢复 cwd（workspace 目录名是 md5，不可逆）
      for (const m of msgs) {
        if (m.role !== 'user') continue;
        const parsed = JSON.parse(m.file.message);
        const textBlock = (parsed.content ?? []).find((b) => b.type === 'text');
        if (textBlock) {
          textBlock.text = `<user_info>\nWorkspace Folder: ${session.cwd}\n</user_info>\n\n${textBlock.text}`;
          m.file.message = JSON.stringify(parsed);
          injectedCwd = true;
        }
        break;
      }
    }
    const ids = msgs.map((m) => m.id);
    requests.push({ id: newId(), type: 'craft', messages: ids, state: 'complete', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, lastTokens: 0 } });
    for (const m of msgs) {
      indexMessages.push({ id: m.id, type: 'text', role: m.role, isComplete: true });
      files.push(m);
    }
  }
  return { messages: indexMessages, requests, files };
}

function rewriteConversationCwd(conv, cwd) {
  const indexFile = path.join(conv, 'index.json');
  const index = readJsonFileSafe(indexFile, null);
  if (!index || !Array.isArray(index.messages)) return;
  for (const m of index.messages) {
    if (m.role !== 'user') continue;
    const file = path.join(conv, 'messages', `${m.id}.json`);
    const raw = readJsonFileSafe(file, null);
    if (!raw) continue;
    let payload;
    try {
      payload = JSON.parse(raw.message);
    } catch {
      return;
    }
    const block = (Array.isArray(payload.content) ? payload.content : []).find((b) => b.type === 'text');
    if (!block || typeof block.text !== 'string') return;
    block.text = block.text.replace(/Workspace Folder:\s*[^\r\n<]+/i, `Workspace Folder: ${cwd}`);
    raw.message = JSON.stringify(payload);
    writeJsonFilePretty(file, raw);
    return;
  }
}

// 目录搬迁：先备份会话目录（宿主扫描根之外），再 move，并同步新旧工作区索引。
// 只给 import / relocate 用（落点变了要顺带把正文里的 Workspace Folder 改过来）。
// **切账号不走这里**：挂载变化只搬坐标，一个字节都不许改会话历史正文 —— 见 mountConversation。
function moveConversation(ctx, found, directory, targetId) {
  const key = resolveCodebuddyWorkspaceKey(ctx, found.history, directory) ?? codebuddyWorkspaceKey(directory);
  const samePlace = key === found.ws;
  if (samePlace) return { moved: false, history: found.history, ws: found.ws, conv: found.conv, backup: null, warning: null };
  const backup = backupConversation(ctx, found.conv);
  const destDir = path.join(found.history, key);
  ensureDir(destDir);
  const dest = path.join(destDir, String(targetId));
  try {
    fs.renameSync(found.conv, dest);
  } catch {
    fs.cpSync(found.conv, dest, { recursive: true });
    fs.rmSync(found.conv, { recursive: true, force: true });
  }
  rewriteConversationCwd(dest, directory);
  const companionWarnings = moveCompanions(found.history, found.history, key, targetId);
  const indexWarnings = reindexConversation(ctx, found.history, found.ws, destDir, targetId);
  return { moved: true, history: found.history, ws: key, conv: dest, backup, warning: `relocated: ${found.conv} → ${dest}`, companionWarnings: [...companionWarnings, ...indexWarnings] };
}

/**
 * 挂载搬迁（切账号唯一出口）：把会话目录从源账号坐标**搬到**目标账号坐标。
 *
 * 三条硬不变量，缺一条就不叫「换挂载」：
 *   1. 只 move，绝不 copy —— 搬完源坐标必须不存在（搬完还剩一份就是造出第二份会话）；
 *   2. 一个字节都不改会话历史正文 —— 不调 rewriteConversationCwd，不重写 messages/*.json；
 *   3. 项目坐标（`<md5(cwd)>`）沿用**源副本那个键**，不按 cwd 重算 —— 重算会把同一条会话
 *      挂到另一个项目目录下，那是「换项目」不是「换账号」。
 * 只动两类宿主自管文件：工作区 `index.json`（登记/摘除条目）与四个平行目录的坐标。
 */
function mountConversation(ctx, src, destHistory, targetId) {
  const destDir = path.join(destHistory, src.ws);
  const dest = path.join(destDir, String(targetId));
  if (path.resolve(src.conv) === path.resolve(dest)) {
    return { moved: false, conv: dest, backup: null, warnings: [], error: null };
  }
  if (fs.existsSync(dest)) {
    return { moved: false, conv: dest, backup: null, warnings: [], error: `target-occupied: 目标账号的 ${dest} 已存在同名会话目录，挂载会撞车；不复制、不覆盖、不删除任何一方` };
  }
  const backup = backupConversation(ctx, src.conv);
  ensureDir(destDir);
  const warnings = [];
  const moved = movePathStrict(src.conv, dest);
  if (!moved.ok) {
    return { moved: false, conv: dest, backup, warnings, error: `mount-move-failed: ${moved.error}` };
  }
  if (moved.via === 'copy+remove') warnings.push(`mount-moved-via-copy: rename 失败（${moved.why}），已复制后删除源；源坐标已清空，仍只有一份`);
  // 平行目录（check-point / file-tree / plan-task）同坐标一起搬，源侧同样必须清空
  warnings.push(...moveCompanions(src.history, destHistory, src.ws, targetId));
  // 工作区索引：源摘除、目标登记（目标账号没这个项目时按导入同一条路径补 index.json）
  warnings.push(...reindexConversation(ctx, src.history, src.ws, destDir, targetId));
  // 源侧零残留校验：还在就是「造出了第二份」，必须报失败而不是当成功
  const leftovers = [src.conv, ...COMPANION_DIRS.map((n) => path.join(accountRootOf(src.history), n, src.ws, String(targetId)))].filter((p) => fs.existsSync(p));
  if (leftovers.length) {
    return { moved: false, conv: dest, backup, warnings, error: `source-residue: 源账号仍残留 ${leftovers.join(' / ')}（会出现两份会话），本次挂载判失败` };
  }
  return { moved: true, conv: dest, backup, warnings, error: null, warning: `mounted: ${src.conv} → ${dest}` };
}

/**
 * 严格 move：rename 优先；失败退「复制 + 删源」，但**删源失败就整体回滚**
 * （把刚复制出来的目标删掉）—— 宁可这条不切，也不能留下两份。
 */
function movePathStrict(from, to) {
  try {
    fs.renameSync(from, to);
    return { ok: true, via: 'rename' };
  } catch (err) {
    const why = String(err?.message ?? err);
    try {
      fs.cpSync(from, to, { recursive: true });
    } catch (e2) {
      return { ok: false, error: `rename 失败（${why}）后复制也失败：${String(e2?.message ?? e2)}` };
    }
    try {
      fs.rmSync(from, { recursive: true, force: true });
    } catch (e3) {
      try {
        fs.rmSync(to, { recursive: true, force: true });
      } catch {
        /* 回滚也失败就只能如实报出来 */
      }
      return { ok: false, error: `rename 失败（${why}）后复制成功但删源失败（${String(e3?.message ?? e3)}），已回滚目标，未留下两份` };
    }
    return { ok: true, via: 'copy+remove', why };
  }
}

/** 工作区索引同步：源 `index.json` 摘掉这条、目标 `index.json` 登记这条（不存在就按宿主形状建） */
function reindexConversation(ctx, srcHistory, srcWs, destDir, targetId) {
  const warnings = [];
  const oldIndexFile = path.join(srcHistory, srcWs, 'index.json');
  const oldIndex = readJsonFileSafe(oldIndexFile, { conversations: [], current: '' }) ?? { conversations: [], current: '' };
  const entry = (oldIndex.conversations ?? []).find((c) => String(c.id) === String(targetId));
  oldIndex.conversations = (oldIndex.conversations ?? []).filter((c) => String(c.id) !== String(targetId));
  if (String(oldIndex.current) === String(targetId)) oldIndex.current = oldIndex.conversations[0]?.id ?? '';
  backupIfExists(oldIndexFile, ctx, 'codebuddy-ide');
  writeJsonFilePretty(oldIndexFile, oldIndex);
  const newIndexFile = path.join(destDir, 'index.json');
  const newIndex = readJsonFileSafe(newIndexFile, { conversations: [], current: '' }) ?? { conversations: [], current: '' };
  const kept = (newIndex.conversations ?? []).filter((c) => String(c.id) !== String(targetId));
  kept.push(entry ?? { id: String(targetId), type: 'craft', name: String(targetId), createdAt: new Date().toISOString(), lastMessageAt: new Date().toISOString() });
  backupIfExists(newIndexFile, ctx, 'codebuddy-ide');
  writeJsonFilePretty(newIndexFile, { ...newIndex, conversations: kept, current: String(targetId) });
  return warnings;
}

// history 的上一级就是账号目录，那级邻居目录与 history 用同一个 <md5>/<convId> 坐标
function accountRootOf(historyDir) {
  return path.dirname(String(historyDir));
}

function moveCompanions(srcHistory, destHistory, key, targetId) {
  const out = [];
  const srcRoot = accountRootOf(srcHistory);
  const dstRoot = accountRootOf(destHistory);
  for (const name of COMPANION_DIRS) {
    const src = path.join(srcRoot, name, key, String(targetId));
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dstRoot, name, key, String(targetId));
    if (path.resolve(src) === path.resolve(dst)) continue;
    if (fs.existsSync(dst)) {
      out.push(`companion-occupied: ${name} 目标坐标已存在同名目录，未搬也未删（避免覆盖目标账号已有的检查点/文件树）`);
      continue;
    }
    ensureDir(path.dirname(dst));
    const r = movePathStrict(src, dst);
    out.push(r.ok ? `companion-moved: ${name}` : `companion-move-failed: ${name}（${r.error}）`);
  }
  return out;
}

/** 本机现存的「账号目录 → history 根」坐标表（default 账号层没有 uid 段；别名/base64 层 canonical=false） */
function accountHistoryRoots(ctx) {
  const data = codebuddyIdeDataRoot(ctx);
  const out = [];
  for (const dir of codebuddyExtensionHistoryDirs(ctx)) {
    const c = codebuddyRootCoords(dir, data);
    if (c) out.push({ dir, ...c });
  }
  return out;
}

/**
 * 解析目标账号的 history 根。三种情况：
 *   1) 该账号本机已有 history → 直接用（给了 --ide 就按 ide 收窄）
 *   2) 该账号本机没有、但它从没开过这个 IDE → 按源副本的 <user>/<ide> 段派生路径（不存在则由 moveConversation 建）
 *   3) `default` = 没有 uid 层的账号目录（实测宿主就有这一层）
 * pinned（CODEBUDDY_EXTENSION_HISTORY）仍最高优先，但落在目标账号之外时明确告警，不悄悄改道。
 * 只认 canonical 层：`Data/default/<ide>/<base64(工作区)>/history` 那种别名层里也有会话，
 * 但它不是账号坐标，当目标会把正文写进宿主不扫的位置。
 */
function resolveAccountHistoryRoot(ctx, uid, { ide = null, sourceCopy = null } = {}) {
  const data = codebuddyIdeDataRoot(ctx);
  const pinned = String(ctx.env.CODEBUDDY_EXTENSION_HISTORY || '').trim();
  const roots = accountHistoryRoots(ctx).filter((r) => r.canonical);
  const wantsDefault = String(uid).toLowerCase() === 'default';
  const matches = roots.filter((r) => (wantsDefault ? r.uid === null : r.uid === uid)).filter((r) => (ide ? r.ide === ide : true));
  const chosen = matches[0] ?? null;
  if (pinned && !chosen) {
    const warn = !path.resolve(pinned).toLowerCase().includes(wantsDefault ? 'default' : String(uid).toLowerCase());
    return { dir: pinned, exists: fs.existsSync(pinned), derived: true, pinned: true, warnPin: warn ? 'history-pin-conflict: 指定的 history 根不在目标账号目录下' : null, user: null, ide: null, uid: wantsDefault ? null : uid };
  }
  if (chosen) {
    return { ...chosen, exists: true, derived: false, pinned: false, warnPin: pinned && path.resolve(pinned) !== path.resolve(chosen.dir) ? 'history-pin-conflict: 忽略了 CODEBUDDY_EXTENSION_HISTORY，按目标账号的真实目录走' : null };
  }
  // 派生：优先用源副本坐标（同一 <user>/<ide> 换 uid），其次用 env 里的 ide/user
  const srcCoords = sourceCopy ? codebuddyRootCoords(sourceCopy.dir, data) : null;
  const like = srcCoords?.canonical ? srcCoords : null;
  // 派生：外层 <user> 段就用目标 uid 本身（实测宿主两处同名：Data/<uid>/<ide>/<uid>/history），
  // 只有 ide 沿用源副本那一层 —— 用源副本的 user 会把 B 账号的目录挂到 A 底下
  const useIde = String(ide || like?.ide || ctx.env.CODEBUDDY_EXTENSION_IDE || 'CodeBuddyIDE').trim() || 'CodeBuddyIDE';
  if (wantsDefault) return { dir: historyDirFor(data, { ide: useIde }), exists: false, derived: true, pinned: false, user: 'default', ide: useIde, uid: null, warnPin: null };
  const useUser = String(uid);
  return { dir: historyDirFor(data, { ide: useIde, uid: useUser }), exists: false, derived: true, pinned: false, user: useUser, ide: useIde, uid: useUser, warnPin: null };
}

/** map 里的副本用的是 reader 字段名（dir/convDir/convIndexFile），写侧统一成 {history, conv, ws} 后再交给 moveConversation */
function asFound(c) {
  return { ...c, history: c.dir, conv: c.convDir };
}

/**
 * 解析「这条会话从哪个账号挂到哪个账号」。dry-run 与实际写入共用它，两边口径不会分叉；这一步一个字节都不写。
 *
 * 语义（切账号 = 纯挂载变化）：
 *   - 源副本与目标账号必须在**同一个 app（同一 IDE 层）**内。CodeBuddyIDE ↔ VSCode 是两个 app，
 *     跨过去是 `import` 的活，这里一律拒绝（cross-app-refused），不猜、不派生。
 *   - 项目坐标沿用源副本的 `<md5(cwd)>` 键，不按 cwd 重算、不改写正文里的 Workspace Folder ——
 *     换项目不是换账号。
 *   - 目标账号已有同 id 会话 = 撞车：拒绝，不复制、不覆盖、不删任何一方（target-occupied）。
 */
function resolveSwitch(ctx, { targetId, account, ide = null, onlyImported = false } = {}) {
  const warnings = [];
  const uid = accountIdOf(account);
  if (!uid) return { error: `account-unusable: 目标账户里没有可用的 id（${JSON.stringify(account ?? null).slice(0, 80)}）；用 --account <uid>（uid 从 accounts 命令取）`, warnings };
  invalidateConversations(ctx);
  const data = codebuddyIdeDataRoot(ctx);
  const copies = (codebuddyConversationMap(ctx).get(String(targetId)) ?? []).map(asFound);
  if (!copies.length) return { error: `conversation-not-found: ${targetId} 不在任何账号的 history 里`, action: 'not-found', warnings };

  const wantsDefault = String(uid).toLowerCase() === 'default';
  const accountOfCopy = (c) => codebuddyAccountOf(c.dir) ?? 'default';
  const inTarget = (c) => (wantsDefault ? codebuddyAccountOf(c.dir) === null : String(accountOfCopy(c)) === String(uid));
  const ideOf = (c) => codebuddyRootCoords(c.dir, data)?.ide ?? null;

  let sources = copies.filter((c) => !inTarget(c));
  const targets = copies.filter(inTarget);
  if (!sources.length) {
    return { error: null, action: 'already', dest: null, warnings: [...warnings, 'already-in-target-account: 这条只存在于目标账号，没有要搬的东西'], public: { sourceAccount: uid, targetAccount: uid, projectCreated: false, workspaceKey: null } };
  }
  if (targets.length) {
    return {
      error: `target-occupied: 目标账号 ${uid} 里已经有同 id 会话（${targets.map((c) => c.conv).join(' / ')}）。切账号只搬挂载、不复制也不覆盖 —— 先决定保留哪一份，删掉另一份再切`,
      warnings,
    };
  }

  // 同 app 约束：--ide 只用来在「源副本跨了多个 IDE 层」时收窄，不允许把会话挂到另一个 IDE
  if (ide) {
    const hit = sources.filter((c) => ideOf(c) === ide);
    if (!hit.length) {
      return { error: `cross-app-refused: --ide ${ide} 与这条会话所在的 IDE 层（${[...new Set(sources.map(ideOf).filter(Boolean))].join(' / ') || '未知'}）不是同一个 app；跨 app 搬运是 import 的活`, warnings };
    }
    sources = hit;
  }
  const srcIdes = [...new Set(sources.map(ideOf).filter(Boolean))];
  if (srcIdes.length > 1) {
    return { error: `ide-ambiguous: 这条会话在多个 IDE 层都有副本（${srcIdes.join(' / ')}），用 --ide <${srcIdes.join('|')}> 点名要搬哪一层`, warnings };
  }
  const src = codebuddyPickBest(sources);
  const srcIde = ideOf(src);
  const dest = resolveAccountHistoryRoot(ctx, uid, { ide: srcIde, sourceCopy: src });
  if (!dest) return { error: 'target-root-unresolved: 拼不出目标账号的 history 根', warnings };
  if (dest.ide && srcIde && dest.ide !== srcIde) {
    return { error: `cross-app-refused: 目标账号的 history 落在 ${dest.ide} 层，与源副本的 ${srcIde} 不是同一个 app`, warnings };
  }
  if (dest.warnPin) warnings.push(dest.warnPin);
  if (dest.derived) warnings.push(`target-root-derived: 本机没有该账号的 history 目录，按现有形态取 ${dest.dir}`);

  const sourceAccount = accountOfCopy(src);
  if (onlyImported && !readSidecarProvenance(src.convIndexFile)) {
    return { error: 'not-imported-row: 该副本没有 session-sync 标记，--only-imported 下不动宿主原生会话', warnings, public: { sourceAccount, targetAccount: uid } };
  }
  if (!readSidecarProvenance(src.convIndexFile)) warnings.push(`foreign-switch-authorized: 这条是宿主原生会话（无 session-sync 标记），按点名授权搬 ${sourceAccount} → ${uid}`);

  // 项目坐标 = 源副本那个键（md5 不可逆，重算就可能落到另一个项目目录）
  const key = src.ws;
  const projectCreated = !fs.existsSync(path.join(dest.dir, key));
  if (projectCreated) warnings.push(`project-created: 目标账号没有这个项目，按导入同一条路径补 ${path.join(dest.dir, key, 'index.json')}`);

  return {
    src,
    dest,
    uid,
    warnings,
    public: { sourceAccount, targetAccount: uid, projectCreated, workspaceKey: key, ide: srcIde },
  };
}

export const codebuddyIdeWriter = {
  variant: 'codebuddy-ide',
  label: 'CodeBuddy IDE / 插件',

  canWrite(ctx) {
    return fs.existsSync(codebuddyIdeDataRoot(ctx)) ? { ok: true } : { ok: false, reason: 'extension-data-absent' };
  },

  /**
   * 元数据漂移：源侧只改了标题时，改工作区索引 conversations[].name。
   *
   * 取舍（必须写明，因为它违反了别家的 guard 惯例）：ide 的 name 没有「用户已定名」信号 ——
   * 宿主里改名就是直接改这个字段，我们无法区分「用户改的」和「宿主生成的」。
   * 所以接槽 = 源侧改名会覆盖用户在 IDE 改的名。不声明 guard 是诚实，
   * 声明一个永远为假的 guard 才是假保护。
   */
  syncTitle: makeTitleSyncer((ctx) => [
    {
      kind: 'json-file',
      file: (c, targetId) => {
        const found = findConversation(c, targetId);
        return found ? path.join(found.history, found.ws, 'index.json') : null;
      },
      field: ['conversations', { by: 'id', eq: '$targetId' }, 'name'],
      maxLen: TITLE_MAX['codebuddy-ide'],
    },
  ], 'codebuddy-ide'),

  targetPath(ctx, session, targetId) {
    const found = findConversation(ctx, targetId);
    if (found) return found.conv;
    if (!session.cwd) return null;
    const root = resolveHistoryRoot(ctx).dir;
    return root ? path.join(root, codebuddyWorkspaceKey(session.cwd), String(targetId)) : null;
  },

  relocate(ctx, { targetId, directory }) {
    const found = findConversation(ctx, targetId);
    if (!found) return { ok: true, moved: false, path: null, warnings: [] };
    if (!directory) return { ok: false, error: 'cwd-required', moved: false, path: found.conv, warnings: [] };
    const mv = moveConversation(ctx, found, directory, targetId);
    if (mv.moved) invalidateConversations(ctx);
    return { ok: true, moved: mv.moved, path: mv.conv, backup: mv.backup, warnings: mv.warning ? [mv.warning] : [] };
  },

  /**
   * 账号清单 = 本机实际存在的账号目录层（uid + ide + 工作区 key + 会话数）。
   * 「当前登录哪个账号」这一家没有可信落点（扩展自己的登录态未取证，
   * Data/Public/auth/*.info 实测只有 workbuddy-desktop 的 uid），所以一律报 current:null 并说明原因，
   * 不拿「哪个目录最新」当登录态 —— 那只说明谁被写过。
   */
  listAccounts(ctx) {
    const warnings = [];
    const data = codebuddyIdeDataRoot(ctx);
    if (!fs.existsSync(data)) return { ok: false, error: 'extension-data-absent' };
    const map = codebuddyConversationMap(ctx);
    const total = [...map.values()].reduce((n, copies) => n + (codebuddyPickBest(copies) ? 1 : 0), 0);
    const accounts = [];
    let odd = 0;
    for (const r of accountHistoryRoots(ctx)) {
      if (!r.canonical) {
        odd++;
        continue;
      }
      let wss = [];
      try {
        wss = fs.readdirSync(r.dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
      } catch {
        /* 空账号 */
      }
      const inRoot = [...map.values()].flat().filter((c) => path.resolve(c.dir).toLowerCase() === path.resolve(r.dir).toLowerCase()).length;
      accounts.push({
        id: r.uid ?? `default/${r.ide}`,
        name: null,
        isCurrent: false,
        uid: r.uid,
        user: r.user,
        ide: r.ide,
        source: 'Data/<user>/<ide>/<uid>/history',
        historyRoot: r.dir,
        workspaceKeys: wss,
        conversations: inRoot,
      });
    }
    if (odd) warnings.push(`non-account-layers: 还有 ${odd} 个 history 层不是账号坐标（宿主的工作区别名/base64 层），只列在这里、不作为切换目标`);
    warnings.push(`current-account-unmeasured: 这一家的「当前登录 uid」本机没有可信落点，切到哪个账号必须由 --account 点名（本机共 ${total} 条会话）`);
    return { ok: true, current: null, accounts, warnings };
  },

  /**
   * dry-run 用的解析：只读，返回「会挂到哪个账号目录、要不要补 project、动哪份副本」。
   * 与 switchAccount 共用同一条解析路径，预告和真写才不会两套口径。
   */
  switchPreview(ctx, args = {}) {
    const r = resolveSwitch(ctx, args);
    if (r.error) return { ok: false, action: r.action ?? 'refused', error: r.error, warnings: r.warnings ?? [] };
    return { ok: true, action: r.action ?? 'moved', ...(r.public ?? {}), warnings: r.warnings };
  },

  /**
   * 切账号（= 换挂载）。这一家的账号分区是**目录**，所以：
   *   - 归属不在列里，而在路径里 → 把会话目录**搬**过去（正文 + 三个平行目录），只 move 不 copy
   *   - 目标账号可能从没打开过这个项目 → history/<md5>/index.json 按导入同一条路径补出来（补的是索引，不是正文）
   *   - 目标账号已有同 id → 拒绝（target-occupied）：不复制、不覆盖、不删任何一方
   *   - 会话历史正文一个字节都不改：项目坐标沿用源副本那个 md5 键，不重算、不改写 Workspace Folder
   */
  switchAccount(ctx, { targetId, account, ide = null, onlyImported = false } = {}) {
    const r = resolveSwitch(ctx, { targetId, account, ide, onlyImported });
    const warnings = [...r.warnings];
    if (r.error) return { ok: false, action: r.action ?? 'refused', error: r.error, sourceAccount: r.public?.sourceAccount ?? null, targetAccount: r.public?.targetAccount ?? null, warnings };
    if (r.action === 'already') return { ok: true, action: 'already', path: null, ...r.public, warnings };

    const mv = mountConversation(ctx, r.src, r.dest.dir, String(targetId));
    invalidateConversations(ctx);
    for (const w of mv.warnings ?? []) warnings.push(w);
    if (mv.warning) warnings.push(mv.warning);
    if (mv.error) return { ok: false, action: 'refused', error: mv.error, backup: mv.backup ?? null, ...r.public, warnings };
    warnings.push('host-restart-needed: 外部改扩展缓存不会推给宿主 UI；扩展日志出现「Loaded N conversations from HistoryStorage」或重启 IDE 才算生效');
    return { ok: true, action: 'moved', path: mv.conv, backup: mv.backup, ...r.public, warnings };
  },

  write(ctx, { session, targetId, mode, fromTurnIndex = 0, provenance, force = false, account = null }) {
    const warnings = [];
    if (!session.cwd) return { ok: false, error: 'cwd-required', targetId, warnings };
    // 按 targetId 全局找回既有会话：create/append 用同一落点，避免换目录后留下两份
    let found = findConversation(ctx, targetId);
    // 导入目标 append 的语义是「落点变化时先搬迁再追加」；原生 append 的 cwd 由编排层钉成目标 cwd，
    // workspace key 相等，不会触发搬迁
    if (found && codebuddyWorkspaceKey(session.cwd) !== found.ws) {
      const mv = moveConversation(ctx, found, session.cwd, targetId);
      if (mv.moved) {
        warnings.push(mv.warning);
        invalidateConversations(ctx);
        found = findConversation(ctx, targetId);
      }
    }
    const picked = found ? { dir: found.history, why: null } : resolveHistoryRoot(ctx, account);
    if (!picked.dir) {
      return {
        ok: false,
        error: picked.why === 'account-ambiguous' ? 'account-ambiguous' : `account-not-found: ${accountIdOf(account)}`,
        targetId,
        warnings: [...warnings, 'target-root-unresolved: 本机有多个账号目录，写侧不替你选账号；用 --account <uid> 点名，或 switch-account 显式迁移'],
      };
    }
    const history = picked.dir;
    const wantUid = accountIdOf(account);
    if (!found && wantUid) {
      const landed = codebuddyAccountOf(history);
      if (landed && landed !== wantUid) {
        warnings.push(`account-root-unmatched: --account ${wantUid} 在本机没有 history 目录，这条仍写进 ${landed} 账号；要把已有会话换过去用 switch-account --account ${wantUid} --apply`);
      }
    }
    // 工作区键 = md5(cwd)：优先认领宿主自己那个目录键（源侧盘符大小写与宿主不一致时，
    // 现算 md5 会落到另一个 history 目录 = 侧栏两个同名项目）
    const key = found?.ws ?? (resolveCodebuddyWorkspaceKey(ctx, history, session.cwd) ?? codebuddyWorkspaceKey(session.cwd));
    const wsDir = path.join(history, key);
    const conv = found?.conv ?? path.join(wsDir, String(targetId));
    const convIndexFile = path.join(conv, 'index.json');
    const existing = fs.existsSync(convIndexFile);
    if (mode === 'append' && !existing) return { ok: false, error: `target-missing: ${convIndexFile}`, targetId, warnings };
    const turns = mode === 'append' ? (session.turns ?? []).slice(fromTurnIndex) : (session.turns ?? []);
    let backup = null;

    if (existing && mode !== 'append') {
      if (!force) return { ok: false, error: 'target-exists', targetId, warnings };
      backup = backupConversation(ctx, conv);
      fs.rmSync(conv, { recursive: true, force: true });
    }

    const built = buildConversation(session, turns, { injectCwd: mode !== 'append' });
    ensureDir(path.join(conv, 'messages'));

    if (mode === 'append' && existing) {
      const old = readJsonFileSafe(convIndexFile, null);
      if (!old || !Array.isArray(old.messages)) return { ok: false, error: `unreadable-target: ${convIndexFile}`, targetId, warnings };
      for (const m of built.files) writeJsonFilePretty(path.join(conv, 'messages', `${m.id}.json`), m.file);
      backupIfExists(convIndexFile, ctx, 'codebuddy-ide');
      writeJsonFilePretty(convIndexFile, {
        ...old,
        messages: [...old.messages, ...built.messages],
        requests: [...(old.requests ?? []), ...built.requests],
      });
    } else {
      for (const m of built.files) writeJsonFilePretty(path.join(conv, 'messages', `${m.id}.json`), m.file);
      writeJsonFilePretty(convIndexFile, { messages: built.messages, requests: built.requests });
    }

    // 最后更新工作区索引：先写消息再登记，宿主在中间时刻看不到半截会话
    const wsIndexFile = path.join(wsDir, 'index.json');
    const wsIndex = readJsonFileSafe(wsIndexFile, { conversations: [], current: '' }) ?? { conversations: [], current: '' };
    const nowIso = new Date().toISOString();
    const prevEntry = (wsIndex.conversations ?? []).find((c) => String(c.id) === String(targetId));
    const entry = mode === 'append' && prevEntry
      ? { ...prevEntry, lastMessageAt: nowIso }
      : {
          id: String(targetId),
          type: 'craft',
          // 与 syncTitle 的 maxLen 同一个数：写侧不截、同步侧截 200 会让首次导入就漂移
          name: fitTitleFor('codebuddy-ide', session.title).value || 'imported session',
          createdAt: new Date(session.createdAt || Date.now()).toISOString(),
          lastMessageAt: nowIso,
        };
    const conversations = (wsIndex.conversations ?? []).filter((c) => String(c.id) !== String(targetId));
    conversations.push(entry);
    backupIfExists(wsIndexFile, ctx, 'codebuddy-ide');
    writeJsonFilePretty(wsIndexFile, { ...wsIndex, conversations, current: String(targetId) });
    if (provenance) writeSidecarProvenance(convIndexFile, provenance);
    invalidateConversations(ctx);

    return { ok: true, targetId, path: conv, lines: built.messages.length, mode, backup, warnings };
  },
};
