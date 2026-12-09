// bundle.mjs — 便携文件夹交换介质（Folder Bundle）：读写原语与类变体适配器
//
// 职责：
//   - 把导出文件夹实现为与宿主同构的 Reader/Writer Adapter（folderReader / folderWriter），
//     接入 import.mjs 同一套去重、分叉、收敛、标题同步与回读校验流水线；
//   - 不把 'folder' 纳入 ALL_VARIANTS（21 个真实宿主），不污染 detect/accounts/install/agent-storage；
//   - 剥离源账号与本机绝对存储路径，保留可移植 IR、compact 语义位与项目归类信号。
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, isDir, isFile, cmpPath, writeFileAtomic, nowMs } from './util.mjs';
import {
  ItemKind,
  makeSession,
  finalizeSession,
  previewText,
  turnCoreFingerprint,
} from './ir.mjs';
import { provenanceFromObject, applyProvenanceToIR } from './provenance.mjs';
import { normalizeTitle } from './titles.mjs';
import { inTimeRange, withClassification } from './readers/base.mjs';
import { backupIfExists, readJsonStrict, preflightOverwrite, outputText } from './writers/base.mjs';
import { makeTitleSyncer } from './writers/title-slots.mjs';
import { hostRootOverlap } from './roots.mjs';

export const BUNDLE_SCHEMA = 'session-sync/bundle';
export const SESSION_SCHEMA = 'session-sync/bundle-session';
export const BUNDLE_VERSION = 1;
export const FOLDER_VARIANT = 'folder';
export const BUNDLE_MANIFEST_NAME = 'session-sync-bundle.json';
const TOOL_VERSION = '0.1.0';
const SAFE_BUNDLE_ID_RE = /^[A-Za-z0-9._-]+$/;
const LOCAL_META_KEYS = new Set(['sourcePath', 'messagesPath', 'historyRoot', 'historyError', 'fileIncomplete']);

function isSafeBundleId(id) {
  return typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && !id.includes('..') && SAFE_BUNDLE_ID_RE.test(id);
}

function sessionsDirOf(dir) {
  return path.join(path.resolve(String(dir)), 'sessions');
}

function bundleSessionPath(dir, bundleId) {
  if (!isSafeBundleId(bundleId)) throw new Error(`unsafe-bundle-id: 非法 bundleId "${bundleId}"`);
  return path.join(sessionsDirOf(dir), `${bundleId}.session.json`);
}

function bundleMarkdownPath(dir, bundleId) {
  if (!isSafeBundleId(bundleId)) throw new Error(`unsafe-bundle-id: 非法 bundleId "${bundleId}"`);
  return path.join(sessionsDirOf(dir), `${bundleId}.md`);
}

function manifestPathOf(dir) {
  return path.join(path.resolve(String(dir)), BUNDLE_MANIFEST_NAME);
}

/**
 * 校验导出目标目录合法性：不得为已存在的普通文件，不得落在用户主目录或任一宿主数据根内。
 */
export function validateExportDir(outDir, ctx) {
  const raw = String(outDir ?? '').trim();
  if (!raw) return { ok: false, error: 'export-dir-required', reason: '必须用 --to <目录> 指定导出路径' };
  const abs = path.resolve(raw);
  if (fs.existsSync(abs) && !isDir(abs)) {
    return { ok: false, error: 'export-target-not-dir', reason: `导出目标已存在且不是目录: ${abs}`, path: abs };
  }
  const hit = hostRootOverlap(abs, ctx);
  if (hit.overlap) {
    return { ok: false, error: 'export-inside-host-root', reason: hit.reason, variant: hit.variant, root: hit.root, path: abs };
  }
  return { ok: true, dir: abs };
}

/**
 * 扫描导出目录内的 `.session.json` 文件（同时支持 `<dir>/sessions/*.session.json` 与平铺 `<dir>/*.session.json`）。
 * 读侧不依赖 `session-sync-bundle.json` 清单，手动拷贝拼装或删减会话文件同样直接生效。
 */
function discoverBundleFiles(dir) {
  const abs = path.resolve(String(dir));
  if (!isDir(abs)) return { ok: false, error: 'dir-not-found', files: [] };
  const seen = new Set();
  const files = [];
  for (const scanDir of [sessionsDirOf(abs), abs]) {
    if (!isDir(scanDir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(scanDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.session.json')) continue;
      const full = path.join(scanDir, e.name);
      const key = cmpPath(full);
      if (seen.has(key)) continue;
      seen.add(key);
      files.push(full);
    }
  }
  files.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  return { ok: true, files };
}

function parseBundleSessionFile(file) {
  const r = readJsonStrict(file);
  if (!r.ok) return { ok: false, error: `bundle-parse-failed: ${file} (${r.reason})`, file };
  const obj = r.value;
  if (!obj || typeof obj !== 'object') return { ok: false, error: `bundle-invalid: ${file} 不是 JSON 对象`, file };
  if (obj.schema !== SESSION_SCHEMA || obj.v !== BUNDLE_VERSION) {
    return { ok: false, error: `bundle-schema-mismatch: ${file}`, file };
  }
  if (!isSafeBundleId(obj.bundleId)) {
    return { ok: false, error: `bundle-invalid-id: ${file} 含非法 bundleId`, file };
  }
  const prov = provenanceFromObject(obj.provenance);
  if (!prov) {
    return { ok: false, error: `bundle-invalid-provenance: ${file}`, file };
  }
  if (!obj.session || !Array.isArray(obj.session.turns)) {
    return { ok: false, error: `bundle-invalid-turns: ${file}`, file };
  }
  return { ok: true, bundle: { ...obj, provenance: prov }, file };
}

function findSessionFile(dir, bundleId) {
  if (!isSafeBundleId(bundleId)) return null;
  const preferred = bundleSessionPath(dir, bundleId);
  if (isFile(preferred)) return preferred;
  const disc = discoverBundleFiles(dir);
  if (!disc.ok) return null;
  for (const f of disc.files) {
    const parsed = parseBundleSessionFile(f);
    if (parsed.ok && parsed.bundle.bundleId === bundleId) return f;
  }
  return null;
}

function sanitizePortableMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (LOCAL_META_KEYS.has(k) || k === 'account' || v === undefined) continue;
    out[k] = JSON.parse(JSON.stringify(v));
  }
  return out;
}

function clonePortableTurns(turns) {
  return (turns ?? []).map((t, idx) => ({
    index: idx,
    role: t?.role === 'user' ? 'user' : t?.role === 'assistant' ? 'assistant' : 'system',
    startedAt: Number(t?.startedAt) || 0,
    items: (t?.items ?? []).map((it) => JSON.parse(JSON.stringify(it))),
  }));
}

function bundleToSummary(bundle, file, ctx) {
  const s = bundle.session;
  const projectName = String(s.projectName ?? bundle.source?.projectName ?? '').trim();
  const row = {
    id: bundle.bundleId,
    variant: FOLDER_VARIANT,
    sourceVariant: bundle.source?.variant ?? bundle.provenance.origin.variant,
    sourceId: bundle.source?.sessionId != null ? String(bundle.source.sessionId) : null,
    title: normalizeTitle(s.title) || previewText({ turns: s.turns, title: s.title }) || 'untitled',
    preview: previewText({ turns: s.turns, title: s.title }),
    cwd: String(s.cwd ?? ''),
    projectName,
    scope: s.scope === 'project' || s.scope === 'none' ? s.scope : null,
    scopeReason: s.scopeReason ?? null,
    placed: s.placed ?? bundle.provenance.placed ?? null,
    account: null,
    createdAt: Number(s.createdAt) || 0,
    updatedAt: Number(s.updatedAt) || 0,
    turns: s.turns.length,
    turnsApprox: false,
    model: s.model ?? null,
    provenance: bundle.provenance,
    sourcePath: file,
    fork: bundle.fork ?? null,
  };
  const savedReason = row.scopeReason;
  withClassification(row, ctx);
  if ((s.scope === 'project' || s.scope === 'none') && savedReason) row.scopeReason = savedReason;
  return row;
}

function bundleToIR(bundle, file, ctx) {
  const s = bundle.session;
  const placed = s.placed ?? bundle.provenance.placed ?? null;
  const meta = {
    ...sanitizePortableMeta(s.meta),
    sourcePath: file,
    exportedFrom: bundle.source ?? null,
    ...(bundle.fork ? { fork: bundle.fork } : {}),
  };
  const session = makeSession({
    id: bundle.bundleId,
    variant: FOLDER_VARIANT,
    title: normalizeTitle(s.title) || '',
    cwd: String(s.cwd ?? ''),
    createdAt: Number(s.createdAt) || 0,
    updatedAt: Number(s.updatedAt) || 0,
    model: s.model ?? null,
    origin: bundle.provenance.origin,
    scope: s.scope === 'project' || s.scope === 'none' ? s.scope : null,
    account: null,
    placed,
    chain: bundle.provenance.chain,
    turns: clonePortableTurns(s.turns),
    meta,
  });
  applyProvenanceToIR(session, bundle.provenance);
  const origUpdated = Number(s.updatedAt) || 0;
  finalizeSession(session);
  if (origUpdated > session.updatedAt) session.updatedAt = origUpdated;
  session.projectName = String(s.projectName ?? bundle.source?.projectName ?? '').trim();
  const savedReason = s.scopeReason ?? null;
  withClassification(session, ctx);
  if ((s.scope === 'project' || s.scope === 'none') && savedReason) session.scopeReason = savedReason;
  return session;
}

/**
 * 列出导出文件夹中的全量会话摘要。
 */
export function listFolderSessions(dir, ctx, opts = {}) {
  const disc = discoverBundleFiles(dir);
  if (!disc.ok) {
    return { ok: false, variant: FOLDER_VARIANT, available: false, error: disc.error, sessions: [], conflicts: [], errors: [] };
  }
  const sessions = [];
  const errors = [];
  for (const file of disc.files) {
    const parsed = parseBundleSessionFile(file);
    if (!parsed.ok) {
      errors.push({ file, error: parsed.error });
      continue;
    }
    sessions.push(bundleToSummary(parsed.bundle, file, ctx));
  }
  const filtered = sessions.filter((s) => inTimeRange(s, opts));
  return { ok: true, variant: FOLDER_VARIANT, available: true, sessions: filtered, conflicts: [], errors };
}

/**
 * 从导出文件夹按 bundleId（或唯一匹配的 sourceId/originId）读取完整 IR 会话。
 */
export function readFolderSession(dir, ctx, id) {
  const disc = discoverBundleFiles(dir);
  if (!disc.ok) return { ok: false, error: disc.error, variant: FOLDER_VARIANT, session: null };
  const want = String(id ?? '');
  const valid = [];
  const parseErrors = [];
  for (const file of disc.files) {
    const parsed = parseBundleSessionFile(file);
    if (parsed.ok) valid.push(parsed);
    else parseErrors.push(parsed);
  }
  const exact = valid.find((x) => x.bundle.bundleId === want);
  if (exact) {
    return { ok: true, variant: FOLDER_VARIANT, session: bundleToIR(exact.bundle, exact.file, ctx), bundle: exact.bundle };
  }
  const bySource = valid.filter(
    (x) => String(x.bundle.source?.sessionId ?? '') === want || String(x.bundle.provenance?.origin?.sessionId ?? '') === want,
  );
  if (bySource.length === 1) {
    return { ok: true, variant: FOLDER_VARIANT, session: bundleToIR(bySource[0].bundle, bySource[0].file, ctx), bundle: bySource[0].bundle };
  }
  if (bySource.length > 1) {
    return {
      ok: false,
      error: `ambiguous-bundle-id: 多个导出文件匹配 ${want}，请改用 bundleId（${bySource.map((x) => x.bundle.bundleId).join(', ')}）`,
      variant: FOLDER_VARIANT,
      session: null,
    };
  }
  // 目标 id 对应文件损坏时不能当成「不存在」
  const brokenExact = parseErrors.find((x) => path.basename(x.file, '.session.json') === want);
  if (brokenExact) {
    return { ok: false, error: brokenExact.error, variant: FOLDER_VARIANT, session: null };
  }
  return { ok: true, variant: FOLDER_VARIANT, session: null };
}

/**
 * 将单条会话导出渲染为人类可读的 Markdown 文本。
 */
export function renderSessionMarkdown(bundle) {
  const s = bundle.session;
  const prov = bundle.provenance;
  const lines = [];
  lines.push(`# ${normalizeTitle(s.title) || bundle.bundleId}`);
  lines.push('');
  lines.push('| 属性 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| bundleId | \`${bundle.bundleId}\` |`);
  lines.push(`| 来源 | \`${bundle.source?.variant ?? '-'}:${bundle.source?.sessionId ?? '-'}\` |`);
  lines.push(`| 原始出处 (origin) | \`${prov.origin.variant}:${prov.origin.sessionId}\` |`);
  if (s.projectName) lines.push(`| 项目 | ${s.projectName} |`);
  if (s.cwd) lines.push(`| 工作目录 | \`${s.cwd}\` |`);
  lines.push(`| 分类 (scope) | \`${s.scope ?? 'unknown'}\` |`);
  if (s.model) lines.push(`| 模型 | \`${s.model}\` |`);
  lines.push(`| 轮次 | ${s.turns.length} |`);
  if (s.createdAt) lines.push(`| 创建时间 | ${new Date(s.createdAt).toISOString()} |`);
  if (s.updatedAt) lines.push(`| 更新时间 | ${new Date(s.updatedAt).toISOString()} |`);
  lines.push('');

  for (const turn of s.turns) {
    lines.push(`## Turn ${Number(turn.index ?? 0) + 1} · ${turn.role || 'assistant'}`);
    lines.push('');
    for (const item of turn.items ?? []) {
      switch (item.kind) {
        case ItemKind.Message:
          if (item.compact) {
            lines.push('> **[上下文压缩摘要]**');
            lines.push('>');
            for (const l of String(item.text ?? '').split(/\r?\n/)) lines.push(`> ${l}`);
            lines.push('');
          } else {
            lines.push(String(item.text ?? ''));
            lines.push('');
          }
          break;
        case ItemKind.Reasoning:
          lines.push('<details>');
          lines.push('<summary>Reasoning</summary>');
          lines.push('');
          lines.push(String(item.text ?? ''));
          lines.push('');
          lines.push('</details>');
          lines.push('');
          break;
        case ItemKind.ToolCall: {
          lines.push(`**Tool Call**: \`${item.name || 'tool'}\`${item.callId ? ` (\`${item.callId}\`)` : ''}`);
          lines.push('');
          lines.push('```json');
          lines.push(JSON.stringify(item.input ?? null, null, 2));
          lines.push('```');
          lines.push('');
          break;
        }
        case ItemKind.ToolResult: {
          const out = outputText(item.output) ?? '';
          lines.push(`**Tool Result**: \`${item.name || 'tool'}\` [${item.status || 'ok'}]`);
          lines.push('');
          lines.push('```text');
          lines.push(out);
          lines.push('```');
          lines.push('');
          break;
        }
        case ItemKind.Attachment:
          lines.push(`- **Attachment**: \`${item.ref || ''}\`${item.note ? ` (${item.note})` : ''}`);
          lines.push('');
          break;
        case ItemKind.Meta:
          lines.push(`- **Meta**: \`${item.key || ''}\` = \`${JSON.stringify(item.value ?? null)}\``);
          lines.push('');
          break;
        case ItemKind.Note:
          lines.push(`> ${String(item.text ?? '')}`);
          lines.push('');
          break;
        default:
          break;
      }
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function mergeCompactFlagsIntoTurn(existingTurn, incomingTurn) {
  if (!existingTurn || !incomingTurn) return existingTurn;
  if (turnCoreFingerprint(existingTurn) !== turnCoreFingerprint(incomingTurn)) return existingTurn;
  const inUsers = (incomingTurn.items ?? []).filter((it) => it?.kind === ItemKind.Message && it.role === 'user');
  let uIdx = 0;
  let changed = false;
  const items = (existingTurn.items ?? []).map((it) => {
    if (it?.kind !== ItemKind.Message || it.role !== 'user') return it;
    const match = inUsers[uIdx++];
    if (match?.compact && !it.compact) {
      changed = true;
      return { ...it, compact: true };
    }
    return it;
  });
  return changed ? { ...existingTurn, items } : existingTurn;
}

function buildBundlePayload({ session, bundleId, provenance, turns, forkMeta = null, exportedAt = nowMs(), existing = null }) {
  const origFrom = session.variant === FOLDER_VARIANT ? session.meta?.exportedFrom : null;
  const sourceVariant = origFrom?.variant ?? session.variant;
  const sourceSessionId = String(origFrom?.sessionId ?? session.id);
  const projectName = String(session.projectName ?? existing?.session?.projectName ?? '').trim();
  const title = normalizeTitle(session.title) || normalizeTitle(existing?.session?.title) || '';
  const createdAt = Number(session.createdAt) || Number(existing?.session?.createdAt) || 0;
  const updatedAt = Math.max(Number(session.updatedAt) || 0, Number(existing?.session?.updatedAt) || 0, createdAt);
  const portableTurns = clonePortableTurns(turns);

  return {
    schema: SESSION_SCHEMA,
    v: BUNDLE_VERSION,
    bundleId,
    exportedAt,
    exportedBy: {
      tool: provenance.tool,
      version: TOOL_VERSION,
      platform: process.platform,
    },
    source: {
      variant: sourceVariant,
      sessionId: sourceSessionId,
      ...(projectName ? { projectName } : {}),
    },
    provenance,
    fork: forkMeta ?? existing?.fork ?? null,
    session: {
      title,
      cwd: String(session.cwd ?? existing?.session?.cwd ?? ''),
      projectName,
      scope: session.scope === 'project' || session.scope === 'none' ? session.scope : (existing?.session?.scope ?? null),
      scopeReason: session.scopeReason ?? existing?.session?.scopeReason ?? null,
      placed: session.placed ?? provenance?.placed ?? existing?.session?.placed ?? null,
      createdAt,
      updatedAt,
      model: session.model ?? existing?.session?.model ?? null,
      turns: portableTurns,
      meta: sanitizePortableMeta(session.meta),
    },
  };
}

function writeBundleManifest(dir, { markdown = false } = {}) {
  const abs = path.resolve(String(dir));
  const disc = discoverBundleFiles(abs);
  if (!disc.ok) return null;
  const items = [];
  for (const file of disc.files) {
    const parsed = parseBundleSessionFile(file);
    if (!parsed.ok) continue;
    const b = parsed.bundle;
    const s = b.session;
    const relJson = path.relative(abs, file).replace(/\\/g, '/');
    const mdFile = bundleMarkdownPath(abs, b.bundleId);
    const relMd = (markdown || isFile(mdFile)) && isFile(mdFile) ? path.relative(abs, mdFile).replace(/\\/g, '/') : null;
    items.push({
      bundleId: b.bundleId,
      file: relJson,
      ...(relMd ? { markdownFile: relMd } : {}),
      sourceVariant: b.source?.variant ?? b.provenance.origin.variant,
      sourceId: b.source?.sessionId ?? null,
      origin: b.provenance.origin,
      ...(b.fork ? { fork: b.fork } : {}),
      title: s.title || '',
      cwd: s.cwd || '',
      projectName: s.projectName || '',
      scope: s.scope ?? null,
      createdAt: s.createdAt || 0,
      updatedAt: s.updatedAt || 0,
      turns: s.turns.length,
    });
  }
  const mf = manifestPathOf(abs);
  let prevCreatedAt = 0;
  const prev = readJsonStrict(mf);
  if (prev.ok && prev.value?.createdAt) prevCreatedAt = Number(prev.value.createdAt) || 0;
  const now = nowMs();
  const manifest = {
    schema: BUNDLE_SCHEMA,
    v: BUNDLE_VERSION,
    tool: 'session-sync',
    version: TOOL_VERSION,
    createdAt: prevCreatedAt || now,
    updatedAt: now,
    sessionCount: items.length,
    sessions: items,
  };
  writeFileAtomic(mf, `${JSON.stringify(manifest, null, 2)}\n`);
  return mf;
}

/** 供 list / show / status / import (--from-dir) 使用的源适配器 */
export function createFolderSource(dir) {
  const abs = path.resolve(String(dir));
  return {
    variant: FOLDER_VARIANT,
    label: 'Folder Bundle',
    dir: abs,
    list: (ctx, opts = {}) => listFolderSessions(abs, ctx, opts),
    read: (ctx, id) => readFolderSession(abs, ctx, id),
  };
}

/** 供 export (--to) 使用的目标适配器 */
export function createFolderTarget(dir, { markdown = false } = {}) {
  const abs = path.resolve(String(dir));
  const syncTitle = makeTitleSyncer(() => [
    {
      kind: 'json-file',
      file: (c, targetId) => findSessionFile(abs, String(targetId)),
      field: 'session.title',
    },
  ], FOLDER_VARIANT);

  const writer = {
    variant: FOLDER_VARIANT,
    label: 'Folder Bundle',
    canWrite: (ctx) => validateExportDir(abs, ctx),
    targetPath: (ctx, session, targetId) => bundleSessionPath(abs, String(targetId)),
    syncTitle,
    write(ctx, { session, targetId, mode = 'create', fromTurnIndex = 0, provenance, force = false, forkMeta = null }) {
      const gate = validateExportDir(abs, ctx);
      if (!gate.ok) return { ok: false, error: gate.reason || gate.error, targetId, warnings: [] };
      const bundleId = String(targetId);
      if (!isSafeBundleId(bundleId)) return { ok: false, error: `unsafe-bundle-id: ${bundleId}`, targetId, warnings: [] };
      const file = findSessionFile(abs, bundleId) ?? bundleSessionPath(abs, bundleId);
      const warnings = [];
      let backup = null;
      let payload;

      if (mode === 'append') {
        const existingRes = readJsonStrict(file);
        if (!existingRes.ok) {
          return { ok: false, error: `unreadable-target: ${file} (${existingRes.reason})`, path: file, targetId, warnings };
        }
        const existing = existingRes.value;
        if (!existing || existing.schema !== SESSION_SCHEMA || existing.v !== BUNDLE_VERSION || !Array.isArray(existing.session?.turns)) {
          return { ok: false, error: `unreadable-target: ${file} 不是合法的 session-sync bundle 会话文件`, path: file, targetId, warnings };
        }
        const prefix = existing.session.turns.slice(0, fromTurnIndex).map((t, idx) => mergeCompactFlagsIntoTurn(t, session.turns?.[idx]));
        const appended = (session.turns ?? []).slice(fromTurnIndex);
        const mergedTurns = [...prefix, ...appended];
        backup = backupIfExists(file, ctx, FOLDER_VARIANT);
        payload = buildBundlePayload({ session, bundleId, provenance, turns: mergedTurns, existing });
      } else {
        const pre = preflightOverwrite(file, {
          force,
          read: (f) => {
            const jr = readJsonStrict(f);
            if (!jr.ok) return { ok: false, reason: jr.reason };
            return { ok: true, lines: jr.value ? [jr.value] : [] };
          },
        });
        if (pre) return { ok: false, ...pre, path: file, targetId, warnings };
        backup = backupIfExists(file, ctx, FOLDER_VARIANT);
        payload = buildBundlePayload({ session, bundleId, provenance, turns: session.turns ?? [], forkMeta });
      }

      ensureDir(path.dirname(file));
      writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
      if (markdown) {
        const mdFile = bundleMarkdownPath(abs, bundleId);
        writeFileAtomic(mdFile, renderSessionMarkdown(payload));
      }
      return {
        ok: true,
        targetId: bundleId,
        path: file,
        lines: payload.session.turns.length,
        mode,
        backup,
        warnings,
      };
    },
  };

  return {
    variant: FOLDER_VARIANT,
    label: 'Folder Bundle',
    dir: abs,
    isBundle: true,
    skipHostGates: true,
    lockKey: `dir:${abs}`,
    list: (ctx, opts = {}) => (
      !fs.existsSync(abs)
        ? { ok: true, variant: FOLDER_VARIANT, available: true, sessions: [], conflicts: [], errors: [] }
        : listFolderSessions(abs, ctx, opts)
    ),
    read: (ctx, id) => readFolderSession(abs, ctx, id),
    writer,
    onBatchComplete(ctx, plan, results) {
      const changedTitles = results.filter((r) => r.titleSynced && r.targetId);
      if (markdown && changedTitles.length > 0) {
        for (const r of changedTitles) {
          const sf = findSessionFile(abs, String(r.targetId));
          if (!sf) continue;
          const parsed = parseBundleSessionFile(sf);
          if (parsed.ok) writeFileAtomic(bundleMarkdownPath(abs, parsed.bundle.bundleId), renderSessionMarkdown(parsed.bundle));
        }
      }
      const wroteAny = results.some((r) => (r.executed && r.ok) || r.titleSynced);
      if (wroteAny || (isDir(sessionsDirOf(abs)) && !isFile(manifestPathOf(abs)))) {
        writeBundleManifest(abs, { markdown });
      }
    },
  };
}
