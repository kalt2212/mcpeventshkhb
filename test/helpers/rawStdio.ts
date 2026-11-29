import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { until } from './homebridge.js';

/** Speaks newline-delimited JSON-RPC to the CLI the way a 2025-era client such as Claude Code does. */
export class RawStdio {
  readonly messages: any[] = [];
  private child: ChildProcess;
  private nextId = 1;

  constructor(cli: string, args: string[], env: Record<string, string>) {
    this.child = spawn('node', [cli, ...args], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      if (line.trim()) this.messages.push(JSON.parse(line));
    });
  }

  notify(method: string, params?: unknown) {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
  }

  async request(method: string, params?: unknown): Promise<any> {
    const id = this.nextId++;
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    await until(() => this.messages.some((m) => m.id === id), 10_000, `the reply to ${method}`);
    return this.messages.find((m) => m.id === id);
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
    const reply = await this.request('tools/call', { name, arguments: args });
    return { text: reply.result.content[0].text, isError: Boolean(reply.result.isError) };
  }

  channelEvents() {
    return this.messages.filter((m) => m.method === 'notifications/claude/channel').map((m) => m.params);
  }

  /** Closes stdin and reports the exit code, the way a client ends a stdio session. */
  async close(): Promise<number | null> {
    const exited = new Promise<number | null>((resolve) => this.child.once('exit', resolve));
    this.child.stdin!.end();
    const code = await Promise.race([exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 5000))]);
    if (code === 'timeout') {
      this.child.kill('SIGKILL');
      throw new Error('the server did not exit after stdin closed');
    }
    return code;
  }
}
