// M17 测试：slug 派生必须与宿主等价（不允许「用我们自己的函数自证」）
//
// 期望值只有两个合法来源，本文件全部标注：
//   ① 现网真实目录名：`fs.readdir` 宿主目录 → 从会话正文里反解 cwd → 断言 slugFor*(cwd) === 目录名；
//   ② 宿主原文（本机安装包内实际代码，坐标写在每条 oracle 上）：
//      - claude  `@anthropic-ai/claude-code/bin/claude.exe` 内 `x0(e)`：
//                `e.replace(/[^a-zA-Z0-9]/g,"-")`，长度 >200 时 `slice(0,200)+"-"+Math.abs(srt(e)).toString(36)`
//                （`srt` = Java 风格 hashCode：`t=(t<<5)-t+c|0`；常量 `ixt=200`）
//      - pi      `@earendil-works/pi-coding-agent/dist/core/session-manager.js:293`：
//                `` `--${resolvedCwd.replace(/^[/\\]/,"").replace(/[/\\:]/g,"-")}--` ``
//      - dsh     本机实测 `~/.dsh/sessions/--D-00-demo-app--`（同一 cwd 在 pi 下是 `--D--00-demo-app--`）
//                → 冒号被**丢弃**，`/ \` 变 `-`。dsh 安装包内未能取到原文，故其余字符按实测保守处理。
//      - workbuddy 5.12.3 `resources/app.asar` 内 `main/node.js` (`compressWorkspacePathName`)：
//                `[/\\:]` → `-`、去首尾 `-`、折叠 `-+`；超出 255 UTF-8 字节按码点截到 180 字节 + `-` + `djb2Base36(base)`
//                （保留原始大小写；Windows NTFS 上历史 c- 与新版 C- 可落入同一物理目录，现网等值校验按 win32 不区分大小写）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { slugForClaude, slugForPi, slugForWorkbuddy } from '../src/writers/base.mjs';
import { slugForDsh } from '../src/writers/dsh.mjs';

const home = os.homedir();

// ---- 宿主原文 oracle（逐字转写，不是我们的实现）----

function hostJavaHash(s) {
  let t = 0;
  for (let i = 0; i < s.length; i++) t = (t << 5) - t + s.charCodeAt(i) | 0;
  return t;
}
function claudeOracle(cwd) {
  const t = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  return t.length <= 200 ? t : `${t.slice(0, 200)}-${Math.abs(hostJavaHash(cwd)).toString(36)}`;
}
function piOracle(cwd) {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

function djb2Base36(s) {
  const buf = Buffer.from(s, 'utf8');
  let h = 5381;
  for (let i = 0; i < buf.length; i++) h = (h * 33 ^ buf[i]) | 0;
  return (h >>> 0).toString(36);
}
function workbuddyOracle(cwd) {
  const base = cwd.replace(/[/\\:]/g, '-').replace(/^-+/, '').replace(/-+$/, '').replace(/-+/g, '-');
  if (Buffer.byteLength(base, 'utf8') <= 255) return base;
  let used = 0;
  let head = '';
  for (const ch of base) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (used + n > 180) break;
    used += n;
    head += ch;
  }
  return `${head}-${djb2Base36(base)}`;
}

// ---- 现网真实目录名反推 ----

function firstCwdFromJsonl(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const o = JSON.parse(s);
      if (o && typeof o.cwd === 'string' && o.cwd) return o.cwd;
    } catch {
      /* 坏行跳过 */
    }
  }
  return null;
}

function dshCwdFromSessionFile(file) {
  const buf = fs.readFileSync(file);
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  if (buf.indexOf(MAGIC) !== 0) return null;
  for (let end = buf.length; end > MAGIC.length; end = Math.max(MAGIC.length + 1, end - 4096)) {
    let text = null;
    try {
      text = zlib.zstdDecompressSync(buf.subarray(0, end)).toString('utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const o = JSON.parse(s);
        const cwd = o?.cwd ?? o?.data?.cwd;
        if (typeof cwd === 'string' && cwd) return cwd;
      } catch {
        /* 坏行跳过 */
      }
    }
    break;
  }
  return null;
}

/**
 * 通用：某宿主根下每个目录名 = slugFor*(该目录内会话的 cwd)
 * @param root    宿主根
 * @param slug    我们的实现
 * @param findCwd (dir) => cwd|null（取不到正文的目录跳过）
 */
function assertDirNamesMatch(t, root, slug, findCwd, { depth = 1 } = {}) {
  if (!fs.existsSync(root)) {
    t.skip(`${root} 不存在（本机未装该宿主），现网等值断言跳过`);
    return 0;
  }
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  assert.ok(dirs.length > 0, `${root} 下没有任何目录，无从取证`);
  // Windows NTFS 目录名保持首次创建时的大小写：跨版本/跨端在同一物理目录混写时，
  // 只在这里按 NTFS 语义忽略大小写，非盘符大小写与精确字符替换由下方各家纯函数 Oracle 严格 === 把关。
  const sameDir = process.platform === 'win32'
    ? (a, b) => a.toLowerCase() === b.toLowerCase()
    : (a, b) => a === b;
  let checked = 0;
  const unmatched = [];
  for (const d of dirs) {
    const full = path.join(root, d);
    if (fs.readdirSync(full).some((n) => n.endsWith('.session-sync.json'))) continue;
    const raw = findCwd(full, depth);
    const cwds = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const cwd of cwds) {
      checked++;
      const got = slug(cwd);
      if (!got || !sameDir(got, d)) unmatched.push(`${d}  <=  ${cwd}  我们得到 ${got}`);
    }
  }
  assert.deepEqual(unmatched, [], `现网目录名与派生结果不等的样本（共取证 ${checked} 个）`);
  assert.ok(checked > 0, `${root} 有 ${dirs.length} 个目录却一条 cwd 都没取到 —— 取证空跑`);
  return checked;
}

function jsonlCwdsInDir(dir) {
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
  const seen = new Set();
  for (const f of files) {
    const c = firstCwdFromJsonl(path.join(dir, f));
    if (c) seen.add(c);
  }
  return [...seen];
}

function walkForFile(dir, maxDepth, match) {
  const stack = [{ dir, depth: 0 }];
  while (stack.length) {
    const { dir: d, depth } = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && depth < maxDepth) stack.push({ dir: f, depth: depth + 1 });
      else if (e.isFile() && match(e.name)) return f;
    }
  }
  return null;
}

test('claude：现网 ~/.claude/projects 目录名逐条反推相等', (t) => {
  assertDirNamesMatch(t, path.join(home, '.claude', 'projects'), slugForClaude, jsonlCwdsInDir);
});

test('claude：>200 截断 + Java hashCode(原 cwd) 的 base36 后缀（宿主原文 x0）', () => {
  const long = `D:\\00-work\\code-active\\demo-app\\src\\main\\java\\com\\example\\deep\\nested\\module\\${'x'.repeat(120)}\\中文目录`;
  assert.ok(long.replace(/[^a-zA-Z0-9]/g, '-').length > 200, `样本必须超过 200 才测得到截断分支，实际 ${long.replace(/[^a-zA-Z0-9]/g, '-').length}`);
  const got = slugForClaude(long);
  assert.equal(got, claudeOracle(long));
  assert.equal(got.slice(0, 200), long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200), '前缀是截断后的 200 字符');
  assert.equal(got, `${long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)}-${Math.abs(hostJavaHash(long)).toString(36)}`);
});

test('claude：中文/空格/点号一律变成单字符 - 且不折叠、不转小写（现网形态）', () => {
  // 现网真实样本：C:\Users\you → C--Users-you（冒号+反斜杠各成一个 -，原有 - 保留）
  assert.equal(slugForClaude('C:\\Users\\you'), 'C--Users-you');
  assert.equal(slugForClaude('D:\\01-github\\Gpt-Agreement-Payment'), 'D--01-github-Gpt-Agreement-Payment');
  // 宿主按「每个非字母数字字符一个 -」，不折叠、不转小写：':' '\' 工 作 ' ' 项 目 '\' '.' '_' 各占一位
  assert.equal(slugForClaude('D:\\工作 项目\\a.b_c'), 'D--------a-b-c');
  assert.equal(slugForClaude('D:\\工作 项目\\a.b_c'), claudeOracle('D:\\工作 项目\\a.b_c'));
});

test('pi：现网 ~/.pi/agent/sessions 目录名逐条反推相等', (t) => {
  assertDirNamesMatch(t, path.join(home, '.pi', 'agent', 'sessions'), slugForPi, jsonlCwdsInDir);
});

test('pi：宿主只替换 / \\ : 三个字符（session-manager.js:293），点/下划线/空格/中文原样保留', () => {
  assert.equal(slugForPi('D:\\00-demo-app'), piOracle('D:\\00-demo-app'));
  assert.equal(slugForPi('D:\\00-demo-app'), '--D--00-demo-app--');
  assert.equal(slugForPi('C:\\Users\\you\\Documents\\Codex\\2026-08-07\\gei'), '--C--Users-you-Documents-Codex-2026-08-07-gei--');
  // 与 claude 的分界线：反斜杠仍变 '-'，但点/下划线/空格/中文原样保留（claude 会全部吃掉）
  assert.equal(slugForPi('D:\\a.b_c\\d e\\中文'), '--D--a.b_c-d e-中文--');
  assert.notEqual(slugForPi('D:\\a.b_c\\d e\\中文'), `--${slugForClaude('D:\\a.b_c\\d e\\中文')}--`);
  // 宿主会先去掉一个开头的 / 或 \（POSIX 根 /home/x → home-x）
  assert.equal(slugForPi('/home/you/proj'), '--home-you-proj--');
});

test('dsh：现网 ~/.dsh/sessions 目录名逐条反推相等', (t) => {
  const root = path.join(home, '.dsh', 'sessions');
  assertDirNamesMatch(t, root, slugForDsh, (dir) => {
    const f = walkForFile(dir, 2, (n) => n.startsWith('session.') && n.endsWith('.jsonl.zstd'));
    return f ? dshCwdFromSessionFile(f) : null;
  });
});

test('dsh：冒号被丢弃（与 pi 不等价），同一 cwd 两家目录名必须不同', () => {
  const cwd = 'D:\\00-demo-app';
  assert.equal(slugForDsh(cwd), '--D-00-demo-app--', '宿主真实目录名（本机存在）');
  assert.equal(slugForDsh('d:\\00-demo-app'), '--D-00-demo-app--', '小写盘符必须规范成大写');
  assert.equal(slugForPi(cwd), '--D--00-demo-app--');
  assert.notEqual(slugForDsh(cwd), slugForPi(cwd));
  assert.equal(slugForDsh('C:\\Users\\you\\Documents\\deepseek-harness\\default-workspace'), '--C-Users-you-Documents-deepseek-harness-default-workspace--');
});

test('workbuddy：现网 ~/.workbuddy/projects 与 .workbuddy-ai/projects 目录名反推等价', (t) => {
  assertDirNamesMatch(t, path.join(home, '.workbuddy', 'projects'), slugForWorkbuddy, jsonlCwdsInDir);
  const intl = path.join(home, '.workbuddy-ai', 'projects');
  if (fs.existsSync(intl)) assertDirNamesMatch(t, intl, slugForWorkbuddy, jsonlCwdsInDir);
});

test('workbuddy：与宿主 5.12.3 compressWorkspacePathName 原文等价（含大小写保留与 >255B UTF-8 截断）', () => {
  for (const sample of [
    'C:\\Users\\you\\WorkBuddy\\2026-12-06-17-07-17',
    'c:\\Users\\you\\WorkBuddy\\2026-12-04-16-58-03',
    'd:\\work\\a.b_c\\d e\\中文',
    '/Users/you/proj/',
    `D:\\工作目录\\${'a'.repeat(150)}\\${'测'.repeat(50)}`,
  ]) {
    assert.equal(slugForWorkbuddy(sample), workbuddyOracle(sample), sample);
  }
  assert.equal(slugForWorkbuddy('C:\\Users\\you\\WorkBuddy\\x'), 'C-Users-you-WorkBuddy-x');
  assert.equal(slugForWorkbuddy('c:\\Users\\you\\WorkBuddy\\x'), 'c-Users-you-WorkBuddy-x');
  assert.equal(slugForWorkbuddy('d:\\a.b_c\\d e\\中文'), 'd-a.b_c-d e-中文');
  assert.equal(slugForWorkbuddy('/Users/you/proj/'), 'Users-you-proj');
  assert.notEqual(slugForWorkbuddy('d:\\a.b_c\\d e\\中文'), slugForClaude('d:\\a.b_c\\d e\\中文'));
});

test('空 cwd 不得产出宿主不认的 default 目录（改走 requires-cwd）', () => {
  assert.equal(slugForClaude(''), null);
  assert.equal(slugForClaude('   '), null);
  assert.equal(slugForPi(''), null);
  assert.equal(slugForDsh(''), null);
  assert.equal(slugForWorkbuddy(''), null);
});
