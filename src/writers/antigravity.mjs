// writers/antigravity.mjs — 写 Antigravity 桌面 Hub
//
// 落点（与 VARIANTS.antigravity.readPaths 的 role 对应）：
//   hub/conversations/<id>.db          一会话一个 SQLite 库（正文）
//   hub/conversation_summaries.db      侧栏列表源 —— 只写正文库不会出现在 Antigravity 侧栏
//
// 正文不是明文 JSON：steps.step_payload 是按 step_type 分流的 protobuf。这里用
// readers/antigravity-proto.mjs 的编码器生成新库（与读侧共用同一份 schema 取证），
// 并按宿主真机形态补齐 trajectory_meta / trajectory_metadata_blob / 摘要行 / FTS 行。
//
// 只写 Hub（~/.gemini/antigravity）：IDE / backup 下是旧加密 .pb，CLI 库不会被 Hub 侧栏列出。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { roleRoots } from '../roots.mjs';
import { ensureDir, isDir, isFile, uuidv7, cmpPath, nowMs } from '../util.mjs';
import { tableExists } from '../readers/base.mjs';
import { insertRowFiltered } from './base.mjs';
import { makeTitleSyncer, readPbtxtField, upsertPbtxtField } from './title-slots.mjs';
import { fitTitleFor, TITLE_MAX } from '../titles.mjs';
import { writeSidecarProvenance } from '../provenance.mjs';
import { compactionInjectionKind, compactionSummaryText } from '../text.mjs';
import {
  STEP_USER, STEP_ASSISTANT, STEP_TOOL, STEP_CHECKPOINT, decodeStepRow, encodeStep, encodeWorkspaceBlob, encodeSummaryProto,
  workspaceUriOf, uriToPath as agUriToPath, pbDecode as agPbDecode, fieldStr as agFieldStr, fieldBuf as agFieldBuf,
  patchSummaryProtoTitle, patchSummaryProtoLocation, patchWorkspaceBlobLocation,
} from '../readers/antigravity-proto.mjs';

const CONV_TABLES = [
  'CREATE TABLE IF NOT EXISTS `battle_mode_infos` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))',
  'CREATE TABLE IF NOT EXISTS `executor_metadata` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))',
  'CREATE TABLE IF NOT EXISTS `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))',
  'CREATE TABLE IF NOT EXISTS `parent_references` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))',
  `CREATE TABLE IF NOT EXISTS \`steps\` (\`idx\` integer,\`step_type\` integer NOT NULL DEFAULT 0,\`status\` integer NOT NULL DEFAULT 0,
     \`has_subtrajectory\` numeric NOT NULL DEFAULT false,\`metadata\` blob,\`error_details\` blob,\`permissions\` blob,
     \`task_details\` blob,\`render_info\` blob,\`step_payload\` blob,\`step_format\` integer NOT NULL DEFAULT 0,PRIMARY KEY (\`idx\`))`,
  'CREATE TABLE IF NOT EXISTS `trajectory_meta` (`trajectory_id` text,`cascade_id` text,`trajectory_type` integer,`source` integer,PRIMARY KEY (`trajectory_id`))',
  `CREATE TABLE IF NOT EXISTS \`trajectory_metadata_blob\` (\`id\` text DEFAULT "main",\`data\` blob,PRIMARY KEY (\`id\`))`,
];

function hubDir(ctx) {
  return roleRoots('antigravity', ctx, 'hub').find((r) => r.kind === 'dir')?.path ?? null;
}
function summaryDb(ctx) {
  return roleRoots('antigravity', ctx, 'aux').find((r) => r.kind === 'file')?.path ?? null;
}
const convFile = (ctx, id) => {
  const d = hubDir(ctx);
  return d ? path.join(d, `${id}.db`) : null;
};

/** 宿主时间串：2026-11-20 08:02:29.0478589+00:00（7 位小数，.NET tick 精度） */
function hostTime(ms) {
  const t = Number(ms) || Date.now();
  return new Date(t).toISOString().replace('T', ' ').replace(/\.(\d{3})Z$/, (_, m) => `.${m}0000+00:00`);
}

function safeId(id) {
  const s = String(id ?? '');
  return /^[A-Za-z0-9_.-]{1,128}$/.test(s) && !s.includes('..') ? s : null;
}

function outputTextOf(item) {
  const o = item?.output;
  if (typeof o === 'string') return o;
  if (o && typeof o === 'object') return JSON.stringify(o);
  return '';
}

/**
 * 一个 turn 的 items → 宿主步骤序列。
 * 顺序：user 消息各一步；助手段按 reasoning/message/tool_call 聚合，遇 tool_result
 * 先落一条助手步再落一条 type=132 的工具回执步（与真机 14→15→132→15 的节奏一致）。
 */
function turnSteps(turn, ids) {
  const steps = [];
  const tsOf = (it, fallback) => Number(it?.ts) || fallback;
  // 一轮里多条 user 消息合成一步：宿主一步 = 一轮的用户输入，拆成多步会被读侧
  // 当成多轮（m53：同一轮的第二段文本导致 list/read 从 8 轮变 9 轮）。
  // 纯压缩摘要轮落成宿主原生 STEP_CHECKPOINT (step_type=23)，混排/含附件则在 STEP_USER 内带标签兜底。
  const userMsgs = (turn?.items ?? []).filter((it) => it?.kind === 'message' && it.role === 'user' && String(it.text ?? '').trim());
  const isCompactSegment = (it) => it?.compact === true || compactionInjectionKind(it?.text) !== null;
  const allCompaction = userMsgs.length > 0 && userMsgs.every(isCompactSegment);
  const hasAttachment = (turn?.items ?? []).some((it) => it?.kind === 'attachment');
  const summaryText = userMsgs.map((it) => compactionSummaryText(it.text)).join('\n\n');
  if (userMsgs.length) {
    const userTs = tsOf(userMsgs[0], ids.ts) || ids.ts;
    if (allCompaction && !hasAttachment && summaryText.trim()) {
      steps.push({ type: STEP_CHECKPOINT, ts: userTs, sessionSummary: summaryText });
    } else {
      const text = userMsgs.map((item) => {
        if (!isCompactSegment(item)) return String(item.text);
        const summary = compactionSummaryText(item.text);
        return summary.trim() ? `<cb_summary>${summary}</cb_summary>` : String(item.text);
      }).join('\n\n');
      steps.push({ type: STEP_USER, ts: userTs, content: text });
    }
  }
  let pending = null;
  const flush = () => {
    if (pending && (pending.content || pending.thinking || pending.toolCalls.length)) steps.push(pending);
    pending = null;
  };
  for (const it of turn?.items ?? []) {
    const ts = tsOf(it, ids.ts);
    if (it?.kind === 'reasoning') {
      if (pending?.toolCalls.length) flush();
      pending ??= { type: STEP_ASSISTANT, ts, content: '', thinking: '', toolCalls: [] };
      pending.thinking += (pending.thinking ? '\n' : '') + String(it.text ?? '');
    } else if (it?.kind === 'message' && it.role === 'assistant') {
      if (pending?.toolCalls.length) flush();
      pending ??= { type: STEP_ASSISTANT, ts, content: '', thinking: '', toolCalls: [] };
      pending.content += (pending.content ? '\n\n' : '') + String(it.text ?? '');
    } else if (it?.kind === 'tool_call') {
      pending ??= { type: STEP_ASSISTANT, ts, content: '', thinking: '', toolCalls: [] };
      let input = it.input;
      if (input && typeof input === 'object' && Object.keys(input).length === 1 && Object.hasOwn(input, 'value')) input = input.value;
      pending.toolCalls.push({ id: it.callId || `call_${uuidv7()}`, name: it.name || 'tool', input: input ?? null });
    } else if (it?.kind === 'tool_result') {
      flush();
      const tc = { id: it.callId || null, name: it.name || 'tool', input: null };
      steps.push({ type: STEP_TOOL, ts, toolCall: tc, toolOutput: outputTextOf(it) });
    }
  }
  flush();
  return steps;
}

function annotationDir(ctx) {
  const dir = hubDir(ctx);
  return dir ? path.join(path.dirname(dir), 'annotations') : null;
}

function annotationFile(ctx, targetId) {
  const dir = annotationDir(ctx);
  const id = safeId(targetId);
  return dir && id ? path.join(dir, `${id}.pbtxt`) : null;
}

function parseWorkspaceUris(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  try {
    const arr = JSON.parse(s);
    if (Array.isArray(arr)) return arr.map((x) => String(x ?? '').trim()).filter(Boolean);
  } catch { /* fallback below */ }
  return s.startsWith('file://') ? [s] : [];
}

function workspaceLabelOf(directory) {
  return directory ? path.basename(String(directory).replace(/[\\/]+$/, '')) : '';
}

function writeFtsRows(sd, { id, totalSteps, createdAt, updatedAt, displayTitle, directory, userBody, agentBody }) {
  if (!tableExists(sd, 'conversations_fts')) return;
  const label = workspaceLabelOf(directory);
  const modNs = BigInt(Math.round(Number(updatedAt) || nowMs())) * 1000000n;
  const crtNs = BigInt(Math.round(Number(createdAt) || Number(updatedAt) || nowMs())) * 1000000n;
  sd.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?').run(id);
  insertRowFiltered(sd, 'conversations_fts', {
    conversation_id: id,
    chunk_index: -1,
    chunk_first_step: 0,
    chunk_last_step: 0,
    last_modified_time: modNs,
    step_count: totalSteps,
    last_step_created_at: crtNs,
    archived: 0,
    user_step_byte_offsets: '',
    agent_step_byte_offsets: '',
    title: displayTitle,
    workspace: label,
    project: label,
    user_body: '',
    agent_body: '',
  });
  insertRowFiltered(sd, 'conversations_fts', {
    conversation_id: id,
    chunk_index: 0,
    chunk_first_step: 0,
    chunk_last_step: Math.max(0, totalSteps - 1),
    last_modified_time: 0,
    step_count: 0,
    last_step_created_at: 0,
    archived: 0,
    user_step_byte_offsets: '',
    agent_step_byte_offsets: '',
    title: '',
    workspace: '',
    project: '',
    user_body: userBody,
    agent_body: agentBody,
  });
}

function extractTitleFromRawSummary(rawSummary) {
  if (!(Buffer.isBuffer(rawSummary) || rawSummary instanceof Uint8Array) || rawSummary.length === 0) return '';
  try {
    const f = agPbDecode(Buffer.from(rawSummary));
    const f15b = agFieldBuf(f, 15);
    const annT = f15b ? String(agFieldStr(agPbDecode(f15b), 1) ?? '').trim() : '';
    return annT || String(agFieldStr(f, 1) ?? '').trim();
  } catch {
    return '';
  }
}

/** 从库里已有摘要挑一个 project_id（按标准化工作区路径精确匹配，优先桌面非 CLI 的主项目，否则新建 UUID） */
function projectIdFor(ctx, cwd, summariesFile) {
  const wantKey = cmpPath(cwd);
  if (wantKey && isFile(summariesFile)) {
    try {
      const db = new DatabaseSync(summariesFile, { readOnly: true });
      try {
        if (tableExists(db, 'conversation_summaries')) {
          const stats = new Map();
          const hasSource = tableExists(db, 'conversation_summaries');
          const rows = hasSource
            ? db.prepare("SELECT workspace_uris, project_id, source, last_modified_time FROM conversation_summaries WHERE project_id <> '' AND project_id <> 'outside-of-project'").all()
            : [];
          for (const r of rows) {
            const matched = parseWorkspaceUris(r.workspace_uris).some((u) => cmpPath(agUriToPath(u)) === wantKey);
            if (!matched) continue;
            const pid = String(r.project_id);
            const cur = stats.get(pid) ?? { id: pid, desktopCount: 0, totalCount: 0, latest: '' };
            cur.totalCount += 1;
            if (String(r.source ?? '') !== 'CORTEX_TRAJECTORY_SOURCE_CLI') cur.desktopCount += 1;
            const lmt = String(r.last_modified_time ?? '');
            if (lmt > cur.latest) cur.latest = lmt;
            stats.set(pid, cur);
          }
          if (stats.size > 0) {
            const ranked = [...stats.values()].sort((a, b) =>
              (b.desktopCount > 0) - (a.desktopCount > 0) ||
              b.desktopCount - a.desktopCount ||
              b.totalCount - a.totalCount ||
              b.latest.localeCompare(a.latest),
            );
            return ranked[0].id;
          }
        }
      } finally {
        db.close();
      }
    } catch { /* ignore */ }
  }
  return uuidv7();
}

export const antigravityWriter = {
  variant: 'antigravity',
  label: 'Antigravity',

  canWrite(ctx) {
    const d = hubDir(ctx);
    const s = summaryDb(ctx);
    if (!d || !isDir(d) || !s || !isFile(s)) {
      return { ok: false, reason: 'hub-store-absent: 需要 ~/.gemini/antigravity/conversations 与 conversation_summaries.db' };
    }
    return { ok: true };
  },

  targetPath(ctx, session, targetId) {
    const f = convFile(ctx, targetId);
    return f ? `${f}#${targetId}` : null;
  },

  syncTitle: makeTitleSyncer((ctx) => [
    { kind: 'db-column', db: (c) => summaryDb(c), table: 'conversation_summaries', idCol: 'conversation_id', col: 'title', maxLen: TITLE_MAX.antigravity },
    { kind: 'db-column', db: (c) => summaryDb(c), table: 'conversations_fts', idCol: ['conversation_id', 'chunk_index'], idVals: (_c, id) => [String(id), -1], col: 'title', maxLen: TITLE_MAX.antigravity },
    { kind: 'pbtxt-field', file: (c, id) => annotationFile(c, id), field: 'title', maxLen: TITLE_MAX.antigravity },
  ], 'antigravity'),

  write(ctx, { session, targetId, mode = 'create', fromTurnIndex = 0, provenance, force = false } = {}) {
    const warnings = [];
    const id = safeId(targetId);
    if (!id) return { ok: false, error: 'invalid-target-id' };
    const dir = hubDir(ctx);
    const sums = summaryDb(ctx);
    if (!dir || !sums || !isDir(dir) || !isFile(sums)) return { ok: false, error: 'hub-store-absent' };
    const file = convFile(ctx, id);
    const exists = isFile(file);
    if (exists && mode !== 'append' && !force) return { ok: false, error: 'target-exists', targetId: id };

    const turns = mode === 'append' ? (session.turns ?? []).slice(fromTurnIndex) : (session.turns ?? []);
    const now = Date.now();
    const createdAt = Number(session.createdAt) || now;
    const updatedAt = Number(session.updatedAt) || createdAt;
    const title = fitTitleFor('antigravity', session.title).value || 'imported session';
    const cwd = String(session.cwd ?? '');
    const directory = cwd || path.join(path.dirname(dir), 'antigravity-imports');
    try {
      ensureDir(directory);
    } catch (err) {
      warnings.push(`mkdir-failed: ${String(err?.message ?? err)}`);
    }
    const baseTime = mode === 'append' ? updatedAt : createdAt;
    const ids = { ts: baseTime };
    const steps = [];
    for (const turn of turns) {
      for (const st of turnSteps(turn, ids)) steps.push({ ...st, ts: st.ts || baseTime });
    }
    if (!steps.length) return { ok: false, error: 'no-content', targetId: id };

    const userId = uuidv7();
    const projectId = projectIdFor(ctx, directory, sums);
    let trajectoryId = uuidv7();

    let db;
    try {
      db = new DatabaseSync(file);
      db.exec('PRAGMA busy_timeout = 8000');
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA user_version = 1');
      db.exec('BEGIN IMMEDIATE');
      for (const sql of CONV_TABLES) db.exec(sql);

      if (exists && mode !== 'append') {
        db.exec('DELETE FROM steps');
        db.exec('DELETE FROM trajectory_meta');
        db.exec('DELETE FROM trajectory_metadata_blob');
      }
      if (mode === 'append' && tableExists(db, 'trajectory_meta')) {
        const prev = db.prepare('SELECT trajectory_id FROM trajectory_meta LIMIT 1').get();
        if (prev?.trajectory_id) trajectoryId = String(prev.trajectory_id);
      }
      if (!tableExists(db, 'trajectory_meta')) {
        // 理论上不会发生（CONV_TABLES 已建），留一道兜底防止老库结构不同
        db.exec('CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))');
      }
      db.prepare('DELETE FROM trajectory_meta WHERE trajectory_id = ?').run(trajectoryId);
      db.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?,?,?,?)')
        .run(trajectoryId, id, 4, 1);

      let idx = 0;
      let nextCheckpointIndex = 0;
      let prevCheckpointStepIdx = 0;
      const recentUserRequests = [];
      if (mode === 'append' && tableExists(db, 'steps')) {
        const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM steps').get();
        idx = Number(row?.m ?? -1) + 1;
        const prevRows = db.prepare('SELECT idx, step_type, status, metadata, step_payload FROM steps WHERE step_type IN (?, ?) ORDER BY idx')
          .all(STEP_USER, STEP_CHECKPOINT);
        for (const pr of prevRows) {
          const d = decodeStepRow(pr);
          if (!d) continue;
          if (d.type === STEP_USER && String(d.content ?? '').trim()) {
            recentUserRequests.push(String(d.content));
            if (recentUserRequests.length > 10) recentUserRequests.shift();
          } else if (d.type === STEP_CHECKPOINT && d.role === 'checkpoint') {
            prevCheckpointStepIdx = Number(pr.idx) || 0;
            nextCheckpointIndex = (d.checkpoint?.checkpointIndex ?? 0) + 1;
          }
        }
      } else {
        db.exec('DELETE FROM steps');
      }
      for (const st of steps) {
        const isCheckpoint = st.type === STEP_CHECKPOINT;
        const enc = encodeStep({
          type: st.type,
          ts: st.ts,
          stepIndex: idx,
          trajectoryId,
          cascadeId: id,
          userId,
          content: st.content,
          thinking: st.thinking,
          toolCalls: st.toolCalls,
          toolCall: st.toolCall,
          toolOutput: st.toolOutput,
          ...(isCheckpoint ? {
            checkpointIndex: nextCheckpointIndex,
            includedStepIndexStart: prevCheckpointStepIdx,
            includedStepIndexEnd: idx,
            sessionSummary: st.sessionSummary,
            capturedUserRequests: recentUserRequests,
          } : {}),
        });
        const r = insertRowFiltered(db, 'steps', {
          idx,
          step_type: st.type,
          status: 3,
          has_subtrajectory: 0,
          metadata: enc.metadata,
          step_payload: enc.step_payload,
          step_format: 0,
        });
        if (!r.ok) throw new Error(r.error);
        if (st.type === STEP_USER && String(st.content ?? '').trim()) {
          recentUserRequests.push(String(st.content));
          if (recentUserRequests.length > 10) recentUserRequests.shift();
        } else if (isCheckpoint) {
          prevCheckpointStepIdx = idx;
          nextCheckpointIndex++;
        }
        idx++;
      }

      const blob = encodeWorkspaceBlob({
        uris: [workspaceUriOf(directory)],
        cascadeId: id,
        projectId,
        userId,
        ts: updatedAt,
      });
      db.prepare('DELETE FROM trajectory_metadata_blob WHERE id = ?').run('main');
      db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', blob);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db?.exec('ROLLBACK');
      } catch { /* ignore */ }
      try {
        db?.close();
      } catch { /* ignore */ }
      return { ok: false, error: `write-failed: ${String(err?.message ?? err)}`, targetId: id, warnings };
    } finally {
      try {
        db?.close();
      } catch { /* ignore */ }
    }

    // 侧栏列表源：写在正文库之后，失败要让调用方看见（正文在、侧栏看不见最难排查）
    const sd = new DatabaseSync(sums);
    let displayTitle = title;
    try {
      sd.exec('PRAGMA busy_timeout = 8000');
      sd.exec('BEGIN IMMEDIATE');
      const userItems = (session.turns ?? []).filter((t) => t.role === 'user').flatMap((t) => t.items ?? [])
        .filter((i) => i?.kind === 'message' && i.role === 'user' && String(i.text ?? '').trim());
      const firstReal = userItems.find((i) => i.compact !== true && compactionInjectionKind(i.text) === null);
      const preview = String(firstReal?.text ?? userItems[0]?.text ?? title)
        .replace(/\s+/g, ' ')
        .slice(0, 120);
      const uris = JSON.stringify([workspaceUriOf(directory)]);
      const prev = tableExists(sd, 'conversation_summaries')
        ? sd.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(id)
        : null;
      const annBefore = readPbtxtField(annotationFile(ctx, id), 'title');
      const existingTitle = String(annBefore.value ?? '').trim() || String(prev?.title ?? '').trim();
      displayTitle = mode === 'append' && existingTitle ? existingTitle : title;
      const stats = isFile(file)
        ? (() => {
            try {
              const c = new DatabaseSync(file, { readOnly: true });
              try {
                const countRow = c.prepare('SELECT COUNT(*) c FROM steps').get();
                const userRow = c.prepare('SELECT idx FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT 1').get(STEP_USER);
                return {
                  totalSteps: Number(countRow?.c) || steps.length,
                  lastUserStepIdx: userRow != null ? Number(userRow.idx) : -1,
                };
              } finally {
                c.close();
              }
            } catch {
              return { totalSteps: steps.length, lastUserStepIdx: -1 };
            }
          })()
        : { totalSteps: steps.length, lastUserStepIdx: -1 };
      const totalSteps = stats.totalSteps;
      const lastUserStepIdx = stats.lastUserStepIdx;
      let lastUserInputMs = updatedAt;
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i].type === STEP_USER && Number(steps[i].ts) > 0) {
          lastUserInputMs = Number(steps[i].ts);
          break;
        }
      }
      const uriList = [workspaceUriOf(directory)];
      const rawSummary = encodeSummaryProto({
        title: displayTitle,
        stepCount: totalSteps,
        createdAt,
        updatedAt,
        lastUserInputTime: lastUserInputMs,
        lastUserInputStepIndex: lastUserStepIdx,
        trajectoryId,
        cascadeId: id,
        projectId,
        userId,
        uris: uriList,
        status: 1,
      });
      const srow = {
        conversation_id: id,
        title: displayTitle,
        preview,
        step_count: totalSteps,
        last_modified_time: hostTime(updatedAt),
        workspace_uris: uris,
        status: 'CASCADE_RUN_STATUS_IDLE',
        source: '',
        project_id: projectId,
        agent_name: '',
        parent_conversation_id: '',
        nesting_depth: 0,
        battle_id: '',
        winning_conversation_id: '',
        not_fully_idle: 0,
        killed: 0,
        last_user_input_time: hostTime(lastUserInputMs),
        last_user_input_step_index: lastUserStepIdx,
        app_data_dir: 'antigravity',
        raw_summary: rawSummary,
        group_id: '',
      };
      const ins = insertRowFiltered(sd, 'conversation_summaries', srow, {
        onConflict: {
          conflictCols: ['conversation_id'],
          updateCols: Object.keys(srow).filter((k) => k !== 'conversation_id' && !(mode === 'append' && String(prev?.title ?? '').trim() && k === 'title')),
        },
      });
      if (!ins.ok || !ins.inserted) throw new Error(ins.error || 'summary-insert-skipped');

      if (tableExists(sd, 'conversations_fts')) {
        const deltaUser = turns.flatMap((t) => (t.items ?? [])
          .filter((i) => i?.kind === 'message' && i.role === 'user' && i.compact !== true && compactionInjectionKind(i.text) === null)
          .map((i) => String(i.text ?? ''))).join('\n');
        const deltaAgent = turns.flatMap((t) => (t.items ?? []).filter((i) => i?.kind === 'message' && i.role === 'assistant').map((i) => String(i.text ?? ''))).join('\n');
        let userBody = deltaUser;
        let agentBody = deltaAgent;
        if (mode === 'append') {
          const prevFts = sd.prepare('SELECT user_body, agent_body FROM conversations_fts WHERE conversation_id = ? AND chunk_index = 0').get(id);
          if (prevFts) {
            userBody = [prevFts.user_body, deltaUser].filter(Boolean).join('\n');
            agentBody = [prevFts.agent_body, deltaAgent].filter(Boolean).join('\n');
          }
        }
        writeFtsRows(sd, { id, totalSteps, createdAt, updatedAt, displayTitle, directory, userBody, agentBody });
      }
      sd.exec('COMMIT');
    } catch (err) {
      try {
        sd.exec('ROLLBACK');
      } catch { /* ignore */ }
      return { ok: false, error: `summary-write-failed: ${String(err?.message ?? err)}`, targetId: id, warnings };
    } finally {
      try {
        sd.close();
      } catch { /* ignore */ }
    }

    const annRes = upsertPbtxtField(annotationFile(ctx, id), 'title', displayTitle, {
      ctx,
      variant: 'antigravity',
      createIfMissing: true,
      onlyIfMissing: mode === 'append',
    });
    if (annRes.reason && annRes.reason !== 'already-equal' && annRes.reason !== 'already-set') {
      warnings.push(`annotation-write-failed: ${annRes.reason}`);
    }

    if (provenance) {
      try {
        writeSidecarProvenance(file, provenance);
      } catch (err) {
        warnings.push(`provenance-sidecar-failed: ${String(err?.message ?? err)}`);
      }
    }

    return { ok: true, targetId: id, path: file, lines: steps.length, mode, warnings, directory };
  },

  ensureIndex(ctx, { targetId, title = '', cwd = '', createdAt, updatedAt } = {}) {
    const id = safeId(targetId);
    const sums = summaryDb(ctx);
    if (!id || !isFile(sums)) return { ok: false, changed: false, warnings: [] };
    const warnings = [];
    const sd = new DatabaseSync(sums, { readBigInts: true });
    let changed = false;
    try {
      sd.exec('PRAGMA busy_timeout = 8000');
      sd.exec('BEGIN IMMEDIATE');
      const r = healSummaryRow(ctx, sd, sums, id, { fallbackTitle: title, fallbackCwd: cwd, createdAt, updatedAt });
      changed = r.changed;
      warnings.push(...r.warnings);
      sd.exec('COMMIT');
    } catch {
      try { sd.exec('ROLLBACK'); } catch { /* ignore */ }
      return { ok: false, changed: false, warnings };
    } finally {
      try { sd.close(); } catch { /* ignore */ }
    }
    return { ok: true, changed, warnings };
  },

  relocate(ctx, { targetId, directory }) {
    const id = safeId(targetId);
    const dir = hubDir(ctx);
    const sums = summaryDb(ctx);
    if (!id || !directory || !dir) return { ok: false, warnings: ['antigravity-relocate-invalid'] };
    const rawUri = `file:///${String(directory).replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const pctUri = workspaceUriOf(directory);
    const uris = JSON.stringify([pctUri]);
    const newProjectId = projectIdFor(ctx, directory, sums);
    const label = workspaceLabelOf(directory);
    const warnings = [];

    const convFile = path.join(dir, `${id}.db`);
    if (isFile(convFile)) {
      const cdb = new DatabaseSync(convFile);
      try {
        cdb.exec('PRAGMA busy_timeout = 8000');
        if (tableExists(cdb, 'trajectory_metadata_blob')) {
          const cur = cdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
          const nextBlob = cur?.data
            ? patchWorkspaceBlobLocation(cur.data, { rawUri, pctUri, projectId: newProjectId })
            : encodeWorkspaceBlob({ uris: [pctUri], cascadeId: id, projectId: newProjectId });
          if (nextBlob) cdb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(nextBlob);
        }
      } finally {
        try { cdb.close(); } catch { /* ignore */ }
      }
    }

    if (isFile(sums)) {
      const sd = new DatabaseSync(sums, { readBigInts: true });
      try {
        sd.exec('PRAGMA busy_timeout = 8000');
        sd.exec('BEGIN IMMEDIATE');
        if (tableExists(sd, 'conversation_summaries')) {
          const row = sd.prepare('SELECT raw_summary FROM conversation_summaries WHERE conversation_id = ?').get(id);
          if (row) {
            const nextRaw = row.raw_summary
              ? patchSummaryProtoLocation(row.raw_summary, { rawUri, pctUri, projectId: newProjectId })
              : null;
            if (nextRaw) {
              sd.prepare('UPDATE conversation_summaries SET workspace_uris = ?, project_id = ?, raw_summary = ? WHERE conversation_id = ?')
                .run(uris, newProjectId, nextRaw, id);
            } else {
              sd.prepare('UPDATE conversation_summaries SET workspace_uris = ?, project_id = ? WHERE conversation_id = ?')
                .run(uris, newProjectId, id);
            }
          }
        }
        if (tableExists(sd, 'conversations_fts')) {
          sd.prepare('UPDATE conversations_fts SET workspace = ?, project = ? WHERE conversation_id = ? AND chunk_index = -1')
            .run(label, label, id);
        }
        sd.exec('COMMIT');
      } catch (err) {
        try { sd.exec('ROLLBACK'); } catch { /* ignore */ }
        return { ok: false, warnings: [`relocate-summary-failed: ${String(err?.message ?? err)}`] };
      } finally {
        try { sd.close(); } catch { /* ignore */ }
      }
    }
    return { ok: true, projectId: newProjectId, directory, warnings };
  },

  repair(ctx) {
    const dir = hubDir(ctx);
    const sums = summaryDb(ctx);
    if (!dir || !isDir(dir)) return { ok: true, repaired: 0, orphansRemoved: 0, warnings: [] };
    const warnings = [];
    let repaired = 0;
    let orphansRemoved = 0;
    const sidecars = fs.readdirSync(dir).filter((n) => n.endsWith('.db.session-sync.json'));
    if (!sidecars.length) return { ok: true, repaired: 0, orphansRemoved: 0, warnings };

    const sd = isFile(sums) ? new DatabaseSync(sums, { readBigInts: true }) : null;
    try {
      if (sd) {
        sd.exec('PRAGMA busy_timeout = 8000');
        sd.exec('BEGIN IMMEDIATE');
      }
      const hasSum = sd && tableExists(sd, 'conversation_summaries');
      for (const sc of sidecars) {
        const id = safeId(sc.slice(0, -'.db.session-sync.json'.length));
        if (!id) continue;
        const convDb = path.join(dir, `${id}.db`);
        const rowExists = hasSum ? Boolean(sd.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ?').get(id)) : false;
        if (!isFile(convDb) && !rowExists) {
          try {
            fs.rmSync(path.join(dir, sc), { force: true });
            orphansRemoved += 1;
            warnings.push(`orphan-sidecar-removed: ${sc}`);
          } catch (err) {
            warnings.push(`orphan-sidecar-remove-failed: ${sc} (${String(err?.message ?? err)})`);
          }
          continue;
        }
        if (hasSum && rowExists) {
          const r = healSummaryRow(ctx, sd, sums, id, {});
          if (r.changed) repaired += 1;
          warnings.push(...r.warnings);
        }
      }
      if (sd) sd.exec('COMMIT');
    } catch (err) {
      if (sd) { try { sd.exec('ROLLBACK'); } catch { /* ignore */ } }
      return { ok: false, error: `repair-failed: ${String(err?.message ?? err)}`, repaired, orphansRemoved, warnings };
    } finally {
      if (sd) { try { sd.close(); } catch { /* ignore */ } }
    }
    return { ok: true, repaired, orphansRemoved, warnings };
  },
};

function healSummaryRow(ctx, sd, sumsFile, id, { fallbackTitle = '', fallbackCwd = '', createdAt, updatedAt } = {}) {
  const warnings = [];
  if (!tableExists(sd, 'conversation_summaries')) return { changed: false, warnings };
  const row = sd.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(id);
  if (!row) return { changed: false, warnings };
  let changed = false;

  const annFile = annotationFile(ctx, id);
  const ann = annFile ? readPbtxtField(annFile, 'title') : { ok: true, found: false, value: null };
  const ftsMeta = tableExists(sd, 'conversations_fts')
    ? sd.prepare('SELECT title, workspace, project, step_count FROM conversations_fts WHERE conversation_id = ? AND chunk_index = -1').get(id)
    : null;
  const ftsChunk0 = tableExists(sd, 'conversations_fts')
    ? sd.prepare('SELECT title, workspace, step_count, user_body, agent_body FROM conversations_fts WHERE conversation_id = ? AND chunk_index = 0').get(id)
    : null;

  const rawTitle = extractTitleFromRawSummary(row.raw_summary);
  const candidateTitle =
    String(ann.value ?? '').trim() ||
    String(row.title ?? '').trim() ||
    rawTitle ||
    String(ftsMeta?.title ?? '').trim() ||
    String(fallbackTitle ?? '').trim() ||
    String(row.preview ?? '').trim();
  const displayTitle = candidateTitle ? fitTitleFor('antigravity', candidateTitle).value : '';

  const firstUri = parseWorkspaceUris(row.workspace_uris)[0] ?? '';
  const dirFromUri = firstUri ? agUriToPath(firstUri) : '';
  const dir = dirFromUri || String(fallbackCwd ?? '').trim();
  let projectId = String(row.project_id ?? '').trim();
  if (!projectId && dir) {
    projectId = projectIdFor(ctx, dir, sumsFile);
    sd.prepare('UPDATE conversation_summaries SET project_id = ? WHERE conversation_id = ?').run(projectId, id);
    changed = true;
  }

  if (displayTitle) {
    if (!ann.found || !String(ann.value ?? '').trim()) {
      const ar = upsertPbtxtField(annFile, 'title', displayTitle, {
        ctx,
        variant: 'antigravity',
        createIfMissing: true,
        onlyIfMissing: true,
      });
      if (ar.changed) {
        changed = true;
        warnings.push(`annotation-title-restored: ${id}`);
      }
    }
    const needSqlTitle = !String(row.title ?? '').trim();
    const curF15Title = (() => {
      try {
        const dec = row.raw_summary ? agPbDecode(Buffer.from(row.raw_summary)) : [];
        const f15 = agFieldBuf(dec, 15);
        return f15 ? String(agFieldStr(agPbDecode(f15), 1) ?? '').trim() : '';
      } catch {
        return '';
      }
    })();
    if (needSqlTitle || !curF15Title) {
      const nextRaw = row.raw_summary ? patchSummaryProtoTitle(row.raw_summary, displayTitle, { overwriteF1: false }) : null;
      if (nextRaw) {
        sd.prepare('UPDATE conversation_summaries SET title = COALESCE(NULLIF(title, \'\'), ?), raw_summary = ? WHERE conversation_id = ?')
          .run(displayTitle, nextRaw, id);
      } else {
        sd.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run(displayTitle, id);
      }
      changed = true;
    }
  }

  if (tableExists(sd, 'conversations_fts')) {
    if (!ftsMeta && ftsChunk0) {
      const label = workspaceLabelOf(dir || String(ftsChunk0.workspace ?? ''));
      const totalSteps = Number(row.step_count) || Number(ftsChunk0.step_count) || 0;
      const modMs = Number(updatedAt) || Date.parse(String(row.last_modified_time ?? '').replace(' ', 'T')) || nowMs();
      const crtMs = Number(createdAt) || modMs;
      writeFtsRows(sd, {
        id,
        totalSteps,
        createdAt: crtMs,
        updatedAt: modMs,
        displayTitle: displayTitle || String(ftsChunk0.title ?? ''),
        directory: dir || label,
        userBody: String(ftsChunk0.user_body ?? ''),
        agentBody: String(ftsChunk0.agent_body ?? ''),
      });
      changed = true;
    } else if (ftsMeta && !String(ftsMeta.title ?? '').trim() && displayTitle) {
      sd.prepare('UPDATE conversations_fts SET title = ? WHERE conversation_id = ? AND chunk_index = -1').run(displayTitle, id);
      changed = true;
    }
  }
  return { changed, warnings };
}
