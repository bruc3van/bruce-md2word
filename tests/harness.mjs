import { Context } from '@deepseek-ai/cordis';
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native';
import LocalFileSystem from '@deepseek-ai/dsh-fs-local';
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local';
import Skills from '@deepseek-ai/dsh-skill';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as plugin from '../lib/index.js';
export async function harness(config = {}, module = plugin, services = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bruce-md2word-'));
  const ctx = new Context();
  await ctx.plugin(PersistedSessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(NativeToolRegistry);
  const fsFiber = services.fs === false ? undefined : ctx.plugin(LocalFileSystem, { cwd: root });
  await fsFiber;
  const attachmentFiber = services.attachments === false ? undefined : ctx.plugin(LocalAttachmentStore, { dshHome: path.join(root, 'home') });
  await attachmentFiber;
  await ctx.plugin(Skills);
  const fiber = ctx.plugin(module, { workspaceRoot: root, delivery: 'attachment', ...config });
  await fiber;
  let calls = 0;
  return {
    ctx, root, fiber, fsFiber, attachmentFiber,
    async call(args, signal = new AbortController().signal, agent) {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: ToolCallId(`export-${++calls}`),
          name: 'word_export',
          arguments: JSON.stringify(args),
        }],
        signal,
        ...(agent ? { agent } : {}),
      });
      return batch.results[0].result;
    },
    async bytes(ref) { const chunks = []; for await (const chunk of ctx.attachments.readFileStream(ref)) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks); },
    async close() { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); },
  };
}
