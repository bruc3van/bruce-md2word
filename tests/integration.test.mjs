import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, writeFile, mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import sharp from 'sharp';
import SessionStore from '@deepseek-ai/dsh-session-store';
import WorkingDirectory from '@deepseek-ai/dsh-working-directory';
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy';
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local';
import LocalPwsh from '@deepseek-ai/dsh-pwsh-local';
import LocalBash from '@deepseek-ai/dsh-bash-local';
import { resolveConfig } from '../lib/config.js';
import { runCli } from '../lib/runtime/cli-client.js';
import { harness } from './harness.mjs';
const source = text => ({ source: { kind: 'markdown', text } });
const code = result => result.error?.info?.code;
test('real DSH registry exports a retrievable DOCX and disposes registrations', async () => {
  const h = await harness();
  try {
    const result = await h.call(source('# 中文标题\n\n**重点**，正文与 [链接](https://example.com)\n\n1. first\n2. second'));
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.value.fileName, 'document.docx');
    assert.equal(result.content[1].type, 'file');
    const bytes = await h.bytes(result.value.attachment);
    assert.equal(bytes.length, result.value.sizeBytes);
    const zip = await JSZip.loadAsync(bytes);
    assert.match(await zip.file('word/document.xml').async('string'), /中文标题/);
    const saved = JSON.parse(JSON.stringify(result.content[1].attachment));
    assert.deepEqual(await h.bytes(saved), bytes);
    await h.fiber.dispose();
    assert.equal(h.ctx.tools.get('word_export'), undefined);
  } finally { await h.close(); }
});
test('file mode reads BOM UTF-8 and embeds relative images from tables and lists', async () => {
  const h = await harness();
  try {
    const png = await sharp({ create: { width: 20, height: 10, channels: 4, background: '#ff0000' } }).png().toBuffer();
    await writeFile(path.join(h.root, 'image.png'), png);
    await writeFile(path.join(h.root, '报告.md'), '\uFEFF# 报告\n\n| 图片 | 内容 |\n|---|---|\n| ![表格图片](image.png) | 表格 |\n\n- ![列表图片](image.png)');
    const result = await h.call({ source: { kind: 'file', path: '报告.md' } });
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.value.fileName, '报告.docx');
    assert.deepEqual(result.value.warnings, []);
    const zip = await JSZip.loadAsync(await h.bytes(result.value.attachment));
    assert.ok(Object.keys(zip.files).some(name => name.startsWith('word/media/') && !zip.files[name].dir));
    assert.match(await zip.file('word/document.xml').async('string'), /w:tbl/);
  } finally { await h.close(); }
});
test('missing images and unsupported Mermaid are visible degradations; strict saves no attachment', async () => {
  const h = await harness();
  try {
    const args = source('![missing](missing.png)\n\n~~~mermaid\npie\n"A": 1\n~~~');
    const result = await h.call(args);
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.deepEqual(new Set(result.value.warnings.map(w => w.code)), new Set(['IMAGE_UNAVAILABLE', 'MERMAID_NOT_RENDERED']));
    let saved = false;
    h.ctx.attachments.saveFile = async () => { saved = true; throw new Error('unexpected save'); };
    const strict = await h.call({ ...args, strict: true });
    assert.equal(strict.isError, true);
    assert.equal(code(strict), 'CONTENT_INCOMPLETE', JSON.stringify(strict));
    assert.equal(saved, false);
    assert.match(JSON.stringify(strict.content), /IMAGE_UNAVAILABLE/);
    assert.match(JSON.stringify(strict.content), /MERMAID_NOT_RENDERED/);
    assert.match(JSON.stringify(strict.content), /line 3/);
  } finally { await h.close(); }
});
test('schema rejects mutually incompatible sources and errors retain codes', async () => {
  const h = await harness();
  try {
    for (const args of [{ source: { kind: 'file', path: 'x.md', text: 'x' } }, { source: { kind: 'markdown' } }, { source: { kind: 'other' } }]) assert.equal((await h.call(args)).isError, true);
    for (const [args, expected] of [[source('  '), 'EMPTY_INPUT'], [{ ...source('x'), fileName: '../x.docx' }, 'INVALID_INPUT'], [{ source: { kind: 'file', path: 'missing.md' } }, 'FS_NOT_FOUND']]) {
      const result = await h.call(args);
      assert.equal(result.isError, true);
      assert.equal(code(result), expected, JSON.stringify(result));
    }
  } finally { await h.close(); }
});
test('traversal and symlink images never read outside the image base', async () => {
  const h = await harness();
  try {
    await mkdir(path.join(h.root, 'docs'));
    await writeFile(path.join(h.root, 'secret.png'), Buffer.from('secret'));
    await symlink(h.root, path.join(h.root, 'docs', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await h.call({ source: { kind: 'markdown', assetBaseDir: 'docs', text: '![a](../secret.png) ![b](linked/secret.png) ![c](https://example.com/a.png) ![d](file:///secret.png)' } });
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.value.warnings.length, 4);
    assert.ok(result.value.warnings.every(w => w.code === 'IMAGE_UNAVAILABLE'));
    const outside = await h.call({ source: { kind: 'file', path: '../outside.md' } });
    assert.equal(code(outside), 'FS_SANDBOX_DENIED');
  } finally { await h.close(); }
});

async function createSessionAgent(ctx, id, cwd) {
  await ctx.plugin(SessionStore);
  const data = await ctx.sessionData.create(id, { cwd });
  const session = ctx.sessions.prepare(data, { mode: 'create' });
  ctx.sessions.enter(session);
  ctx.sessions.announce(session);
  const agentCtx = ctx.extend();
  return { id, session, ctx: agentCtx, inject() {} };
}

test('workingDirectory moves take priority over session.header.cwd in attachment and project delivery', async () => {
  const h = await harness();
  try {
    const rootReal = await realpath(h.root);
    const moved = path.join(rootReal, 'moved');
    await mkdir(moved);
    const png = await sharp({ create: { width: 12, height: 12, channels: 4, background: '#00aa00' } }).png().toBuffer();
    await writeFile(path.join(rootReal, 'note.md'), '# Original root');
    await writeFile(path.join(moved, 'pic.png'), png);
    await writeFile(path.join(moved, 'note.md'), '# Moved directory\n\n![pic](pic.png)');
    await h.ctx.plugin(WorkingDirectory, { defaultDirectory: rootReal });
    const agent = await createSessionAgent(h.ctx, 'wd-attachment', rootReal);
    assert.equal(await h.ctx.workingDirectory.set(agent, moved), moved);
    assert.equal(agent.session.header.cwd, rootReal);
    const attached = await h.call({ source: { kind: 'file', path: 'note.md' }, strict: true }, new AbortController().signal, agent);
    assert.equal(attached.isError, false, JSON.stringify(attached));
    const zip = await JSZip.loadAsync(await h.bytes(attached.value.attachment));
    assert.match(await zip.file('word/document.xml').async('string'), /Moved directory/);
    assert.ok(Object.keys(zip.files).some(name => name.startsWith('word/media/') && !zip.files[name].dir));
  } finally { await h.close(); }

  const p = await harness({ delivery: 'project' }, undefined, { attachments: false });
  try {
    const rootReal = await realpath(p.root);
    const moved = path.join(rootReal, 'moved-project');
    await mkdir(moved);
    await p.ctx.plugin(WorkingDirectory, { defaultDirectory: rootReal });
    await p.ctx.plugin(LocalSubprocess);
    await p.ctx.plugin(process.platform === 'win32' ? LocalPwsh : LocalBash, { cwd: rootReal });
    const agent = await createSessionAgent(p.ctx, 'wd-project', rootReal);
    assert.equal(await p.ctx.workingDirectory.set(agent, moved), moved);
    const exported = await p.call({ source: { kind: 'markdown', text: '# Moved project export' }, strict: true }, new AbortController().signal, agent);
    assert.equal(exported.isError, false, JSON.stringify(exported));
    assert.equal(path.dirname(exported.value.path), path.join(moved, 'output'));
    const zip = await JSZip.loadAsync(await readFile(exported.value.path));
    assert.match(await zip.file('word/document.xml').async('string'), /Moved project export/);
  } finally { await p.close(); }
});

test('project CLI forwards parent execution token to real SandboxPolicyService with moved workingDirectory', async () => {
  const h = await harness({ delivery: 'project' }, undefined, { attachments: false });
  try {
    const rootReal = await realpath(h.root);
    const moved = path.join(rootReal, 'escalated');
    await mkdir(moved);
    await h.ctx.plugin(WorkingDirectory, { defaultDirectory: rootReal });
    await h.ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: rootReal });
    await h.ctx.plugin(LocalSubprocess);
    await h.ctx.plugin(process.platform === 'win32' ? LocalPwsh : LocalBash, { cwd: rootReal });
    const agent = await createSessionAgent(h.ctx, 'wd-sandbox', rootReal);
    assert.equal(await h.ctx.workingDirectory.set(agent, moved), moved);
    const parentToken = Symbol('ptc-parent');
    const release = h.ctx.sandboxPolicy.registerExecutionMode(parentToken, 'danger-full-access');
    let observedSpec;
    const resolve = h.ctx.shell.resolve.bind(h.ctx.shell);
    h.ctx.shell.resolve = request => {
      observedSpec = resolve(request);
      return observedSpec;
    };
    try {
      const result = await runCli(
        h.ctx,
        { source: { kind: 'markdown', text: '# Parent escalation' }, strict: true },
        { agent, parent: { token: parentToken, host: undefined } },
        resolveConfig({ workspaceRoot: rootReal }),
        new AbortController().signal,
      );
      assert.equal(path.dirname(result.path), path.join(moved, 'output'));
      assert.equal(observedSpec.workdir, moved);
      assert.equal(observedSpec.sandboxPolicy?.mode, 'danger-full-access');
      assert.equal(observedSpec.sandboxPolicy?.workspaceRoot, moved);
    } finally { release(); }
  } finally { await h.close(); }
});

test('package manifest declares DSH 0.4.0-rc.1 engines.dsh and matching peer ranges', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.engines.dsh, '>=0.4.0-rc.1 <0.5.0');
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '~4.3.0');
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(range, '>=0.4.0-rc.1 <0.5.0', name);
  }
  assert.equal(manifest.peerDependenciesMeta['@deepseek-ai/dsh-working-directory']?.optional, true);
});
