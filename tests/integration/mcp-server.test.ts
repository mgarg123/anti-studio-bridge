import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('MCP stdio server smoke test', () => {
  it('starts over stdio, handles initialize, lists anti_studio_* tools, and runs anti_studio_prepare_task', async () => {
    const serverEntry = path.resolve(process.cwd(), 'packages/mcp-server/dist/index.js');
    expect(fs.existsSync(serverEntry)).toBe(true);

    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-mcp-test-'));

    const child = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        ANTI_STUDIO_BRIDGE_HOME: process.cwd(),
        ANTI_STUDIO_DATA_DIR: tmpDataDir,
        ANTI_STUDIO_LOG_LEVEL: 'error',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    let buffer = '';

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          responses.push(JSON.parse(trimmed) as Record<string, unknown>);
        }
      }
    });

    const send = (msg: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    try {
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'vitest-client', version: '1.0.0' },
        },
      });

      await waitFor(() => responses.some((r) => r['id'] === 1));
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      await waitFor(() => responses.some((r) => r['id'] === 2));

      const toolsResp = responses.find((r) => r['id'] === 2) as {
        result?: { tools?: Array<{ name: string }> };
      };
      const toolNames = (toolsResp.result?.tools ?? []).map((t) => t.name);
      expect(toolNames).toHaveLength(10);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'anti_studio_status',
          'anti_studio_config',
          'anti_studio_prepare_task',
          'anti_studio_inspect_context',
          'anti_studio_submit_task',
          'anti_studio_await_task',
          'anti_studio_get_result',
          'anti_studio_tasks',
          'anti_studio_patch',
          'anti_studio_delegate',
        ]),
      );
      expect(toolNames).not.toContain('anti_studio_list_models');
      expect(toolNames).not.toContain('anti_studio_preview_patch');
      expect(toolNames).not.toContain('anti_studio_route_task');

      // Test anti_studio_config (manage_profiles create + get_settings)
      send({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'anti_studio_config',
          arguments: {
            action: 'manage_profiles',
            operation: 'create',
            id: 'custom-qa',
            name: 'QA Engineer',
            description: 'Test focus',
            instructions: 'Write thorough Vitest assertions.',
          },
        },
      });
      await waitFor(() => responses.some((r) => r['id'] === 21));
      const profResp = responses.find((r) => r['id'] === 21) as {
        result?: { isError?: boolean };
      };
      expect(profResp.result?.isError).not.toBe(true);

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'anti_studio_prepare_task',
          arguments: {
            task_description: 'Review shared path traversal and redaction helpers',
            task_type: 'security_review',
            repository_root: process.cwd(),
            context_budget: 6000,
          },
        },
      });
      await waitFor(() => responses.some((r) => r['id'] === 3));

      const callResp = responses.find((r) => r['id'] === 3) as {
        result?: { content?: Array<{ text?: string }>; isError?: boolean };
      };
      expect(callResp.result?.isError).not.toBe(true);
      const body = JSON.parse(callResp.result?.content?.[0]?.text ?? '{}') as {
        task_id?: string;
        status?: string;
        selectedFiles?: Array<{ path: string }>;
      };
      expect(body.task_id).toMatch(/^task_/);
      expect(body.status).toBe('READY');
      expect((body.selectedFiles ?? []).length).toBeGreaterThan(0);

      // Inspect context before submission
      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'anti_studio_inspect_context',
          arguments: {
            task_id: body.task_id,
            include_prompt_preview: true,
          },
        },
      });
      await waitFor(() => responses.some((r) => r['id'] === 4));
      const inspectResp = responses.find((r) => r['id'] === 4) as {
        result?: { content?: Array<{ text?: string }>; isError?: boolean };
      };
      expect(inspectResp.result?.isError).not.toBe(true);
      const inspectBody = JSON.parse(inspectResp.result?.content?.[0]?.text ?? '{}') as {
        promptPreview?: string;
      };
      expect(inspectBody.promptPreview).toContain('Selected Repository Context');

      // Cancel the READY task cleanly via anti_studio_tasks(action="cancel")
      send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'anti_studio_tasks',
          arguments: {
            action: 'cancel',
            task_id: body.task_id,
          },
        },
      });
      await waitFor(() => responses.some((r) => r['id'] === 5));
      const cancelResp = responses.find((r) => r['id'] === 5) as {
        result?: { content?: Array<{ text?: string }>; isError?: boolean };
      };
      expect(cancelResp.result?.isError).not.toBe(true);
      const cancelBody = JSON.parse(cancelResp.result?.content?.[0]?.text ?? '{}') as {
        cancelled?: boolean;
        status?: string;
      };
      expect(cancelBody.cancelled).toBe(true);
      expect(cancelBody.status).toBe('CANCELLED');

      // Test anti_studio_tasks(action="route")
      send({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'anti_studio_tasks',
          arguments: {
            action: 'route',
            task_description: 'Audit security boundaries',
            task_type: 'security_review',
          },
        },
      });
      await waitFor(() => responses.some((r) => r['id'] === 6));
      const routeResp = responses.find((r) => r['id'] === 6) as {
        result?: { content?: Array<{ text?: string }>; isError?: boolean };
      };
      expect(routeResp.result?.isError).not.toBe(true);
      const routeBody = JSON.parse(routeResp.result?.content?.[0]?.text ?? '{}') as {
        recommendedPreset?: string;
        recommendedThinkingLevel?: string;
      };
      expect(routeBody.recommendedPreset).toBe('Best Quality');
      expect(routeBody.recommendedThinkingLevel).toBe('High');

      // Test MCP resources/list + resources/read
      send({ jsonrpc: '2.0', id: 7, method: 'resources/list', params: {} });
      await waitFor(() => responses.some((r) => r['id'] === 7));
      const resList = responses.find((r) => r['id'] === 7) as {
        result?: { resources?: Array<{ uri: string }> };
      };
      const resourceUris = (resList.result?.resources ?? []).map((r) => r.uri);
      expect(resourceUris).toContain('anti-studio://analytics/summary');
      expect(resourceUris).toContain('anti-studio://config/active');

      send({
        jsonrpc: '2.0',
        id: 8,
        method: 'resources/read',
        params: { uri: 'anti-studio://analytics/summary' },
      });
      await waitFor(() => responses.some((r) => r['id'] === 8));
      const resRead = responses.find((r) => r['id'] === 8) as {
        result?: { contents?: Array<{ text?: string }> };
      };
      const analyticsJson = JSON.parse(resRead.result?.contents?.[0]?.text ?? '{}') as {
        totalTasks?: number;
      };
      expect(analyticsJson.totalTasks).toBeGreaterThanOrEqual(1);

      send({
        jsonrpc: '2.0',
        id: 81,
        method: 'resources/read',
        params: { uri: 'anti-studio://config/active' },
      });
      await waitFor(() => responses.some((r) => r['id'] === 81));
      const configRead = responses.find((r) => r['id'] === 81) as {
        result?: { contents?: Array<{ text?: string }> };
      };
      const activeConfigJson = JSON.parse(configRead.result?.contents?.[0]?.text ?? '{}') as {
        currentSettings?: { selectedModel?: string | null };
        systemInstructionProfiles?: Array<{ id: string }>;
      };
      expect(activeConfigJson.currentSettings).toBeDefined();
      expect((activeConfigJson.systemInstructionProfiles ?? []).some((p) => p.id === 'custom-qa')).toBe(true);

      // Test MCP prompts/list + prompts/get
      send({ jsonrpc: '2.0', id: 9, method: 'prompts/list', params: {} });
      await waitFor(() => responses.some((r) => r['id'] === 9));
      const promptsList = responses.find((r) => r['id'] === 9) as {
        result?: { prompts?: Array<{ name: string }> };
      };
      expect((promptsList.result?.prompts ?? []).map((p) => p.name)).toContain('delegate-review');
    } finally {
      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
        }, 3000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(exitCode).toBe(0);
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  }, 15_000);
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for MCP server response');
}
