import { type ChildProcess, execFile, spawn } from "node:child_process";
import path from "node:path";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

export interface Program {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string> | undefined;
}

/**
 * A back end is often started through a wrapper script, so stopping the direct child leaves the real server running.
 * Both transports stop everything the program started.
 */
export function programTransport(program: Program): Transport {
  return process.platform === "win32" ? new TreeTransport(program) : new GroupTransport(program);
}

/** Windows: the SDK's transport, which knows how to start .cmd wrappers. */
class TreeTransport extends StdioClientTransport {
  private closing: Promise<void> | undefined;

  constructor({ command, args, cwd, env }: Program) {
    super({ command, args, cwd, stderr: "ignore", ...(env ? { env } : {}) });
  }

  override close(): Promise<void> {
    this.closing ??= (async () => {
      const child = (this as unknown as { _process?: ChildProcess })._process;
      // The tree is found through its parent, so this has to happen while the parent is still there. Once it has
      // ended, its number may belong to another program.
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
        const { pid } = child;
        await new Promise<void>((done) => execFile(taskkill, ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: 10_000 }, () => done()));
      }
      // A server that outlives its wrapper holds the other end, which would keep this process from ending.
      child?.stdout?.destroy();
      await super.close();
    })();
    return this.closing;
  }
}

/** Elsewhere the program leads its own process group, which the SDK's transport cannot ask for. */
class GroupTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly program: Program;
  private readonly buffer = new ReadBuffer();
  private child: ChildProcess | undefined;
  private closing: Promise<void> | undefined;

  constructor(program: Program) {
    this.program = program;
  }

  start(): Promise<void> {
    const { command, args, cwd, env } = this.program;
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd, env: { ...getDefaultEnvironment(), ...env }, stdio: ["pipe", "pipe", "ignore"], detached: true });
      this.child = child;
      child.once("spawn", resolve);
      child.on("error", (error) => {
        reject(error);
        this.onerror?.(error);
      });
      child.on("close", () => this.onclose?.());
      child.stdin?.on("error", (error) => this.onerror?.(error));
      child.stdout?.on("data", (chunk: Buffer) => this.receive(chunk));
    });
  }

  private receive(chunk: Buffer): void {
    try {
      this.buffer.append(chunk);
    } catch (error) {
      this.onerror?.(error as Error);
      void this.close();
      return;
    }
    for (;;) {
      try {
        const message = this.buffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error as Error);
      }
    }
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (!stdin) return reject(new Error("Not connected"));
      stdin.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      const child = this.child;
      if (child?.pid === undefined) return;
      child.stdin?.end();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, 2000);
          child.once("exit", () => {
            clearTimeout(timer);
            done();
          });
        });
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Nothing is left in the group.
      }
      child.stdout?.destroy();
    })();
    return this.closing;
  }
}
