// antigravity-proto.mjs — Antigravity 会话库的 protobuf 编解码（读写共用）
//
// 取证（2026-11-20，Antigravity 2.33.0 桌面 Hub / CLI 1.x）：steps.step_payload 是一段
// protobuf，外面套一层「step 通用壳」，正文按 step_type 落在不同子消息里：
//
//   step_payload
//     f1  step_type        varint   14=用户 / 15=助手 / 23=检查点(压缩边界) / 21,132=工具回执
//     f4  status           varint   3=DONE / 5=CLEARED
//     f5  metadata         msg      时间戳、trajectory/cascade id（与 steps.metadata 列同字节）
//     f19 user_payload     msg      f2=user_response / f3=TextOrScopeItem{f1:text}
//     f20 assistant_payload msg     f1=正文 / f3=thinking / f7=tool_call(id,name,args_json)
//     f21 tool_payload     msg      f4=tool_call（CLI 老形态）
//     f30 checkpoint       msg      CortexStepCheckpoint（f1=checkpoint_index, f5=session_summary, f9=intent_only, f11=included_step_index_start, f12=included_step_index_end, f24=render_latest_checkpoint, f30=captured_user_requests）
//     f140 render_info     msg      CortexStepGeneric{f1:args{f1:k,f2:v}, f2:GenericStepResult{f1:result}}
//
// metadata
//     f1  created_at       msg      f1=秒 / f2=纳秒 (0..999_999_999，google.protobuf.Timestamp)
//     f3  kind             varint   2=MODEL / 4=USER_EXPLICIT / 5=SYSTEM
//     f4  tool_call        msg      （step_type=132 时；id/name/args_json）
//     f12 user_id          string   36 字节 UUID
//     f20 ids              msg      f1=trajectory_id / f2=step_index / f3=metadata_index / f4=cascade_id
//
// trajectory_metadata_blob（每会话一行，id='main'；亦作为 CascadeTrajectorySummary.f17）
//     f1  workspace        msg      f1/f2=file:// URI
//     f2  created_at       msg      时间戳
//     f3  user_id          string
//     f6  cascade_id       string
//     f7  workspace_uri    string   百分号编码形式
//     f18 project_id       string
//
// 这里只实现「本程序用到的字段」。未知字段一律原样保留在 decode 结果里，但重新编码时
// 会丢弃 —— 所以写侧只用本文件生成新库，不做存量库的原地改写（避免丢宿主私有字段）。
import path from 'node:path';

// ---------------------------------------------------------------------------
// 基础 varint / field 编解码
// ---------------------------------------------------------------------------

export function readVarint(buf, i = 0) {
  let v = 0n;
  let shift = 0n;
  let b;
  do {
    if (i >= buf.length) throw new Error('pb-varint-truncated');
    b = buf[i++];
    v |= BigInt(b & 0x7f) << shift;
    shift += 7n;
  } while (b & 0x80);
  return [v, i];
}

export function pbDecode(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let key;
    try {
      [key, i] = readVarint(buf, i);
    } catch {
      break;
    }
    const f = Number(key >> 3n);
    const w = Number(key & 7n);
    if (!f) break;
    if (w === 0) {
      let v;
      try {
        [v, i] = readVarint(buf, i);
      } catch {
        break;
      }
      out.push({ f, w, v });
    } else if (w === 2) {
      let n;
      try {
        [n, i] = readVarint(buf, i);
      } catch {
        break;
      }
      n = Number(n);
      if (n < 0 || i + n > buf.length) break;
      out.push({ f, w, b: buf.subarray(i, i + n) });
      i += n;
    } else if (w === 5) {
      if (i + 4 > buf.length) break;
      out.push({ f, w, b: buf.subarray(i, i + 4) });
      i += 4;
    } else if (w === 1) {
      if (i + 8 > buf.length) break;
      out.push({ f, w, b: buf.subarray(i, i + 8) });
      i += 8;
    } else {
      break;
    }
  }
  return out;
}

export function varintBytes(value) {
  let v = BigInt(value ?? 0);
  if (v < 0n) v += 1n << 64n;
  const out = [];
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

export const pbVar = (f, v) => Buffer.concat([varintBytes((f << 3) | 0), varintBytes(v)]);
export function pbBytes(f, b) {
  const body = Buffer.isBuffer(b) ? b : Buffer.from(String(b ?? ''), 'utf8');
  return Buffer.concat([varintBytes((f << 3) | 2), varintBytes(body.length), body]);
}
export const pbStr = (f, s) => pbBytes(f, String(s ?? ''));
export function pbMsg(f, ...parts) {
  return pbBytes(f, Buffer.concat(parts.filter(Boolean)));
}

function encodeRawField(entry) {
  if (entry.w === 0) return pbVar(entry.f, entry.v);
  if (entry.w === 2) return pbBytes(entry.f, entry.b);
  if (entry.w === 5 || entry.w === 1) return Buffer.concat([varintBytes((entry.f << 3) | entry.w), entry.b]);
  return Buffer.alloc(0);
}

/**
 * 无损原地补丁 protobuf 字段（未指定的未知字段原样保留原字节），避免重新编码丢失宿主私有字段。
 */
export function patchProtoFields(buf, ops) {
  const decoded = Buffer.isBuffer(buf) || buf instanceof Uint8Array ? pbDecode(Buffer.from(buf)) : [];
  const out = [];
  const seen = new Set();
  for (const entry of decoded) {
    if (Object.prototype.hasOwnProperty.call(ops, entry.f)) {
      if (!seen.has(entry.f)) {
        seen.add(entry.f);
        const rep = ops[entry.f];
        if (rep != null) {
          if (Array.isArray(rep)) out.push(...rep.filter(Boolean));
          else out.push(rep);
        }
      }
      continue;
    }
    out.push(encodeRawField(entry));
  }
  for (const [k, rep] of Object.entries(ops)) {
    const f = Number(k);
    if (seen.has(f) || rep == null) continue;
    if (Array.isArray(rep)) out.push(...rep.filter(Boolean));
    else out.push(rep);
  }
  return Buffer.concat(out);
}

export function patchSummaryProtoTitle(rawBuf, title, { overwriteF1 = true } = {}) {
  if (!(Buffer.isBuffer(rawBuf) || rawBuf instanceof Uint8Array) || rawBuf.length === 0) return null;
  const decoded = pbDecode(Buffer.from(rawBuf));
  const curF15 = decoded.find((x) => x.f === 15 && x.w === 2)?.b ?? null;
  const nextF15 = patchProtoFields(curF15, { 1: pbStr(1, title) });
  const ops = { 15: pbBytes(15, nextF15) };
  const hasF1 = decoded.some((x) => x.f === 1 && x.w === 2 && x.b.length > 0);
  if (overwriteF1 || !hasF1) ops[1] = pbStr(1, title);
  return patchProtoFields(rawBuf, ops);
}

export function patchSummaryProtoLocation(rawBuf, { rawUri = '', pctUri = '', projectId = '' } = {}) {
  if (!(Buffer.isBuffer(rawBuf) || rawBuf instanceof Uint8Array) || rawBuf.length === 0) return null;
  const decoded = pbDecode(Buffer.from(rawBuf));
  const curF17 = decoded.find((x) => x.f === 17 && x.w === 2)?.b ?? null;
  const nextF17 = patchWorkspaceBlobLocation(curF17, { rawUri, pctUri, projectId });
  const ops = {
    9: rawUri ? pbMsg(9, pbStr(1, rawUri), pbStr(2, rawUri)) : null,
    ...(nextF17 ? { 17: pbBytes(17, nextF17) } : {}),
  };
  return patchProtoFields(rawBuf, ops);
}

export function patchWorkspaceBlobLocation(blobBuf, { rawUri = '', pctUri = '', projectId = '' } = {}) {
  if (!(Buffer.isBuffer(blobBuf) || blobBuf instanceof Uint8Array) || blobBuf.length === 0) return null;
  return patchProtoFields(blobBuf, {
    1: rawUri ? pbMsg(1, pbStr(1, rawUri), pbStr(2, rawUri)) : null,
    7: pctUri ? pbStr(7, pctUri) : null,
    18: projectId ? pbStr(18, projectId) : null,
  });
}

export const fieldBuf = (fields, f) => {
  const hit = fields.find((x) => x.f === f && x.b);
  return hit ? Buffer.from(hit.b) : null;
};
export const fieldStr = (fields, f) => {
  const b = fieldBuf(fields, f);
  return b ? b.toString('utf8') : '';
};
export const fieldNum = (fields, f) => {
  const hit = fields.find((x) => x.f === f && x.w === 0);
  return hit ? Number(hit.v) : null;
};
export const allBuf = (fields, f) => fields.filter((x) => x.f === f && x.b).map((x) => Buffer.from(x.b));

// f1=秒 + f2=纳秒 (0..999_999_999，标准 google.protobuf.Timestamp)
export function pbTimeMs(buf) {
  if (!buf) return 0;
  const f = pbDecode(buf);
  const sec = fieldNum(f, 1);
  if (sec == null) return 0;
  const nanos = fieldNum(f, 2) ?? 0;
  return sec * 1000 + Math.floor(nanos / 1000000);
}
/** 时间戳**消息体**（不含外层 field tag）：{f1: 秒, f2: 纳秒} */
export function pbTimestamp(ms) {
  const t = Math.floor(Number(ms) || Date.now());
  const sec = Math.floor(t / 1000);
  const nanos = (t - sec * 1000) * 1000000;
  return Buffer.concat([pbVar(1, sec), pbVar(2, nanos)]);
}

export function toBuf(v) {
  if (v == null) return null;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === 'string') return Buffer.from(v, 'binary');
  if (typeof v === 'object') {
    const keys = Object.keys(v)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0)
      .sort((a, b) => a - b);
    if (!keys.length) return null;
    const b = Buffer.alloc(keys[keys.length - 1] + 1);
    for (const k of keys) b[k] = Number(v[k]) & 0xff;
    return b;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 读：step → 内容
// ---------------------------------------------------------------------------

export const STEP_USER = 14;
export const STEP_ASSISTANT = 15;
export const STEP_TOOL = 132;
export const STEP_TOOL_LEGACY = 21;
export const STEP_CHECKPOINT = 23;
export const STEP_SOURCE_SYSTEM = 5;
export const STEP_STATUS_DONE = 3;
export const STEP_STATUS_CLEARED = 5;

function decodeToolCall(buf) {
  if (!buf) return null;
  const f = pbDecode(buf);
  const id = fieldStr(f, 1);
  const name = fieldStr(f, 2);
  let args = fieldStr(f, 3);
  if (!args) return null;
  try {
    args = JSON.parse(args);
  } catch {
    /* 保留原样字符串 */
  }
  return { id: id || null, name: name || 'tool', input: args };
}

function isCompleteProtobuf(buf) {
  let i = 0;
  let count = 0;
  while (i < buf.length) {
    let key;
    try {
      [key, i] = readVarint(buf, i);
    } catch {
      return false;
    }
    const f = Number(key >> 3n);
    const w = Number(key & 7n);
    if (!f) return false;
    if (w === 0) {
      try {
        [, i] = readVarint(buf, i);
      } catch {
        return false;
      }
    } else if (w === 2) {
      let n;
      try {
        [n, i] = readVarint(buf, i);
      } catch {
        return false;
      }
      n = Number(n);
      if (n < 0 || i + n > buf.length) return false;
      i += n;
    } else if (w === 5) {
      if (i + 4 > buf.length) return false;
      i += 4;
    } else if (w === 1) {
      if (i + 8 > buf.length) return false;
      i += 8;
    } else {
      return false;
    }
    count++;
  }
  return count > 0;
}

function decodeGenericOutput(buf) {
  if (isCompleteProtobuf(buf)) {
    const f = pbDecode(buf);
    const resBuf = fieldBuf(f, 2);
    if (resBuf && isCompleteProtobuf(resBuf)) {
      const text = fieldStr(pbDecode(resBuf), 1);
      if (text) return text.replace(/\0/g, '').trim();
    }
    if (resBuf || fieldBuf(f, 1)) return '';
  }
  return buf.toString('utf8').replace(/\0/g, '').trim();
}

function rawWorkspaceUri(uri) {
  return String(uri || '').replace(/^(file:\/\/\/[a-z])%3A/i, '$1:');
}

/** 把一行 steps 解成 {type, ts, role, content, thinking, toolCalls, output}（读侧用） */
export function decodeStepRow(row) {
  const payload = toBuf(row.step_payload ?? row.metadata);
  if (!payload) return null;
  const fs = pbDecode(payload);
  const type = fieldNum(fs, 1) ?? Number(row.step_type) ?? 0;
  const rowStatus = row.status != null ? Number(row.status) : null;
  const payloadStatus = fieldNum(fs, 4);
  const status = rowStatus != null && rowStatus !== 0 ? rowStatus : (payloadStatus ?? 0);
  const metaBuf = fieldBuf(fs, 5) ?? toBuf(row.metadata);
  const meta = metaBuf ? pbDecode(metaBuf) : [];
  const ts = pbTimeMs(fieldBuf(meta, 1));
  const out = { idx: Number(row.idx) || 0, type, ts, role: null, content: '', thinking: '', toolCalls: [], output: '' };

  const ids = fieldBuf(meta, 20);
  if (ids) {
    const fi = pbDecode(ids);
    out.trajectoryId = fieldStr(fi, 1);
    out.cascadeId = fieldStr(fi, 4) || fieldStr(fi, 2);
  }

  if (type === STEP_USER) {
    const u = pbDecode(fieldBuf(fs, 19) ?? Buffer.alloc(0));
    out.role = 'user';
    let txt = fieldStr(u, 2);
    if (!txt) {
      const itemBuf = fieldBuf(u, 3);
      if (itemBuf) {
        if (isCompleteProtobuf(itemBuf)) txt = fieldStr(pbDecode(itemBuf), 1) || itemBuf.toString('utf8');
        else txt = itemBuf.toString('utf8');
      }
    }
    out.content = txt;
  } else if (type === STEP_ASSISTANT) {
    const a = pbDecode(fieldBuf(fs, 20) ?? Buffer.alloc(0));
    out.role = 'assistant';
    out.content = fieldStr(a, 1);
    out.thinking = fieldStr(a, 3);
    for (const b of allBuf(a, 7)) {
      const tc = decodeToolCall(b);
      if (tc) out.toolCalls.push(tc);
    }
  } else if (type === STEP_TOOL || type === STEP_TOOL_LEGACY) {
    const tc = decodeToolCall(fieldBuf(meta, 4) ?? fieldBuf(fs, 21) ?? fieldBuf(fs, 4));
    if (tc) out.toolCalls.push(tc);
    const render = fieldBuf(fs, 140);
    if (render) out.output = decodeGenericOutput(render);
  } else if (type === STEP_CHECKPOINT) {
    const cpBuf = fieldBuf(fs, 30);
    if (cpBuf) {
      const cp = pbDecode(cpBuf);
      const checkpointIndex = fieldNum(cp, 1) ?? 0;
      const intentOnly = Boolean(fieldNum(cp, 9));
      const includedStepIndexStart = fieldNum(cp, 11) ?? 0;
      const includedStepIndexEnd = fieldNum(cp, 12) ?? 0;
      const sessionSummary = fieldStr(cp, 5);
      out.checkpoint = {
        status,
        checkpointIndex,
        intentOnly,
        includedStepIndexStart,
        includedStepIndexEnd,
        sessionSummary,
      };
      if (status !== STEP_STATUS_CLEARED && payloadStatus !== STEP_STATUS_CLEARED && !intentOnly && sessionSummary.trim()) {
        out.role = 'checkpoint';
        out.content = sessionSummary;
      }
    }
  }
  return out;
}

/** trajectory_metadata_blob → 工作区 URI 列表（读侧用） */
export function decodeWorkspaceBlob(buf) {
  const b = toBuf(buf);
  if (!b) return [];
  const fs = pbDecode(b);
  const wmsg = fieldBuf(fs, 1);
  const uris = wmsg ? allBuf(pbDecode(wmsg), 1).map((x) => x.toString('utf8')) : [];
  const extra = fieldStr(fs, 7);
  if (extra && !uris.some((u) => u.includes(extra))) uris.push(extra);
  return uris;
}

/** URI → 本地路径：file:///d%3A/00-lk-agent → d:/00-lk-agent */
export function uriToPath(uri) {
  try {
    const u = new URL(String(uri));
    let p = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    if (/^[a-z]:/i.test(p)) p = p[0].toUpperCase() + p.slice(1);
    return p.replace(/\//g, path.sep === '\\' ? '\\' : '/');
  } catch {
    return '';
  }
}
// ---------------------------------------------------------------------------
// 写：内容 → step
// ---------------------------------------------------------------------------

/**
 * 造一行 step 的 payload / metadata。
 * @param {object} o
 * @param {number} o.type 14 | 15 | 132
 * @param {number} o.ts 毫秒时间戳
 * @param {string} o.trajectoryId
 * @param {string} o.cascadeId
 * @param {string} o.userId
 * @param {string} [o.content]
 * @param {string} [o.thinking]
 * @param {Array<{id,name,input}>} [o.toolCalls]
 * @param {string} [o.toolOutput]
 */
export function encodeStep(o) {
  const ts = Number(o.ts) || Date.now();
  const srcInfo = [pbStr(1, o.trajectoryId || '')];
  if (Number(o.stepIndex) > 0) srcInfo.push(pbVar(2, Number(o.stepIndex)));
  srcInfo.push(pbStr(4, o.cascadeId || ''));
  const source = o.type === STEP_USER ? 4 : o.type === STEP_CHECKPOINT ? STEP_SOURCE_SYSTEM : 2;
  const metaParts = [
    pbMsg(1, pbTimestamp(ts)),
    pbVar(3, source),
    pbStr(12, o.userId || 'session-sync-user'),
    pbMsg(20, ...srcInfo),
  ];
  if (o.type === STEP_TOOL && o.toolCall) {
    const tc = o.toolCall;
    metaParts.push(pbMsg(4, pbStr(1, tc.id || ''), pbStr(2, tc.name || 'tool'), pbStr(3, JSON.stringify(tc.input ?? null))));
  }
  const metadata = Buffer.concat(metaParts);
  const parts = [pbVar(1, o.type), pbVar(4, STEP_STATUS_DONE), pbBytes(5, metadata)];

  if (o.type === STEP_USER) {
    const text = String(o.content ?? '');
    parts.push(pbMsg(19, pbStr(2, text), pbMsg(3, pbStr(1, text))));
  } else if (o.type === STEP_ASSISTANT) {
    const a = [];
    if (o.content) a.push(pbStr(1, String(o.content)));
    if (o.thinking) a.push(pbStr(3, String(o.thinking)));
    for (const tc of o.toolCalls ?? []) {
      a.push(pbMsg(7, pbStr(1, tc.id || ''), pbStr(2, tc.name || 'tool'), pbStr(3, JSON.stringify(tc.input ?? null))));
    }
    parts.push(pbMsg(20, ...a));
  } else if (o.type === STEP_TOOL) {
    const genParts = [];
    const input = o.toolCall?.input;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      for (const [k, v] of Object.entries(input)) {
        if (v == null) continue;
        genParts.push(pbMsg(1, pbStr(1, k), pbStr(2, typeof v === 'string' ? v : JSON.stringify(v))));
      }
    }
    if (o.toolOutput) genParts.push(pbMsg(2, pbStr(1, String(o.toolOutput))));
    if (genParts.length) parts.push(pbMsg(140, ...genParts));
  } else if (o.type === STEP_CHECKPOINT) {
    const cpParts = [];
    if (Number(o.checkpointIndex) > 0) cpParts.push(pbVar(1, Number(o.checkpointIndex)));
    const summary = String(o.sessionSummary ?? o.content ?? '');
    if (summary) cpParts.push(pbStr(5, summary));
    if (Number(o.includedStepIndexStart) > 0) cpParts.push(pbVar(11, Number(o.includedStepIndexStart)));
    if (Number(o.includedStepIndexEnd) > 0) cpParts.push(pbVar(12, Number(o.includedStepIndexEnd)));
    cpParts.push(pbVar(24, 1));
    for (const req of (o.capturedUserRequests ?? []).slice(-10)) {
      const t = String(req ?? '');
      if (t.trim()) cpParts.push(pbMsg(30, pbStr(1, t)));
    }
    parts.push(pbMsg(30, ...cpParts));
  }
  return { metadata, step_payload: Buffer.concat(parts) };
}

/** 造 trajectory_metadata_blob 的 'main' 行（兼用作 CascadeTrajectorySummary.f17） */
export function encodeWorkspaceBlob({ uris = [], cascadeId = '', projectId = '', userId = '', ts = Date.now() } = {}) {
  const list = (uris || []).filter(Boolean);
  const primary = list[0] || '';
  const folderUri = rawWorkspaceUri(primary);
  const wmsg = pbMsg(1, pbStr(1, folderUri), pbStr(2, folderUri));
  const parts = [wmsg, pbMsg(2, pbTimestamp(ts))];
  if (userId) parts.push(pbStr(3, userId));
  if (cascadeId) parts.push(pbStr(6, cascadeId));
  if (primary) parts.push(pbStr(7, primary));
  if (projectId) parts.push(pbStr(18, projectId));
  return Buffer.concat(parts);
}

/** 造 conversation_summaries.raw_summary 的 CascadeTrajectorySummary protobuf */
export function encodeSummaryProto({
  title = '',
  stepCount = 0,
  createdAt = Date.now(),
  updatedAt = Date.now(),
  lastUserInputTime = updatedAt,
  lastUserInputStepIndex = -1,
  trajectoryId = '',
  cascadeId = '',
  projectId = '',
  userId = '',
  uris = [],
  status = 1,
} = {}) {
  const list = (uris || []).filter(Boolean);
  const primary = list[0] || '';
  const folderUri = rawWorkspaceUri(primary);
  const trajMeta = encodeWorkspaceBlob({ uris: list, cascadeId, projectId, userId, ts: createdAt });
  const parts = [];
  if (title) parts.push(pbStr(1, title));
  if (Number(stepCount) > 0) parts.push(pbVar(2, Number(stepCount)));
  parts.push(pbMsg(3, pbTimestamp(updatedAt)));
  if (trajectoryId) parts.push(pbStr(4, trajectoryId));
  parts.push(pbVar(5, Number(status) || 1));
  parts.push(pbMsg(7, pbTimestamp(createdAt)));
  if (folderUri) parts.push(pbMsg(9, pbStr(1, folderUri), pbStr(2, folderUri)));
  parts.push(pbMsg(10, pbTimestamp(lastUserInputTime)));
  parts.push(pbMsg(15, ...(title ? [pbStr(1, title)] : []), pbMsg(7, pbTimestamp(updatedAt))));
  if (Number(lastUserInputStepIndex) >= 0) parts.push(pbVar(16, Number(lastUserInputStepIndex)));
  parts.push(pbBytes(17, trajMeta));
  parts.push(pbVar(22, 4));
  return Buffer.concat(parts);
}

export function workspaceUriOf(dir) {
  const d = String(dir || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!d) return '';
  if (/^[a-z]:/i.test(d)) return `file:///${d[0].toLowerCase()}%3A/${d.slice(2).replace(/^\/+/, '')}`;
  return `file:///${d}`;
}
