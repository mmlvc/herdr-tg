import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { HcClient, HcRunOptions, HcTerminal } from "./types.ts";

export function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

function execHc(bin: string, args: string[], timeoutMs = 30_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as NodeJS.ErrnoException).code === "number"
        ? Number((err as NodeJS.ErrnoException).code)
        : err ? 1 : 0;
      resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export class RealHcClient implements HcClient {
  private readonly bin: string;

  constructor(bin = "hc") {
    this.bin = bin;
  }

  async runBg(opts: HcRunOptions): Promise<HcTerminal> {
    const args: string[] = [
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--keep",
      "--no-notify",
      "--name",
      opts.name,
      "--cwd",
      opts.cwd,
    ];
    if (opts.machine) args.push("--on", opts.machine);
    for (const [k, v] of Object.entries(opts.labels)) {
      args.push("--label", `${k}=${v}`);
    }
    args.push("--", ...opts.argv);

    const res = await execHc(this.bin, args, 45_000);
    if (res.code !== 0) {
      throw new Error(`hc run failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop() || "{}") as HcTerminal;
    if (!parsed.address) {
      throw new Error(`hc run returned invalid JSON: ${res.stdout}`);
    }
    return parsed;
  }

  async get(address: string): Promise<HcTerminal | null> {
    const res = await execHc(this.bin, ["get", "--json", address], 15_000);
    if (res.code !== 0) return null;
    try {
      const parsed = JSON.parse(res.stdout.trim()) as HcTerminal;
      return parsed && parsed.address ? parsed : null;
    } catch {
      return null;
    }
  }

  async send(address: string, text: string, force = false): Promise<void> {
    const args = ["send", ...(force ? ["--force"] : []), "--json", address, text];
    const res = await execHc(this.bin, args, 20_000);
    if (res.code !== 0) {
      throw new Error(`hc send ${address} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async interrupt(address: string): Promise<void> {
    const res = await execHc(this.bin, ["interrupt", "--json", address], 15_000);
    if (res.code !== 0) {
      throw new Error(`hc interrupt ${address} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async kill(address: string): Promise<void> {
    const res = await execHc(this.bin, ["kill", "--json", address], 15_000);
    if (res.code !== 0) {
      throw new Error(`hc kill ${address} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async rm(address: string): Promise<void> {
    const res = await execHc(this.bin, ["rm", "--json", address], 15_000);
    if (res.code !== 0) {
      throw new Error(`hc rm ${address} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async read(address: string, lines = 80): Promise<string> {
    const res = await execHc(this.bin, ["read", "--json", "--lines", String(lines), address], 15_000);
    if (res.code !== 0) {
      throw new Error(`hc read ${address} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    try {
      const parsed = JSON.parse(res.stdout.trim()) as { text?: string };
      return stripAnsi(parsed.text ?? "");
    } catch {
      return stripAnsi(res.stdout);
    }
  }

  async put(address: string, localPath: string): Promise<string> {
    const res = await execHc(this.bin, ["put", "--json", address, localPath], 30_000);
    if (res.code !== 0) {
      throw new Error(`hc put ${address} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    try {
      const parsed = JSON.parse(res.stdout.trim()) as { path?: string };
      if (parsed.path) return parsed.path;
    } catch {}
    return res.stdout.trim();
  }

  async ensureDir(dirPath: string, machine?: string): Promise<void> {
    if (!machine) {
      fs.mkdirSync(dirPath, { recursive: true });
      return;
    }
    const res = await execHc(this.bin, ["exec", "--on", machine, `mkdir -p ${shellQuote(dirPath)}`], 15_000);
    if (res.code !== 0) {
      throw new Error(`hc exec mkdir on ${machine} failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async readFileText(filePath: string, machine?: string): Promise<string | null> {
    if (!machine) {
      if (!fs.existsSync(filePath)) return null;
      return fs.readFileSync(filePath, "utf8");
    }
    const res = await execHc(this.bin, ["file", "read", "--on", machine, filePath], 15_000);
    return res.code === 0 ? res.stdout : null;
  }

  async readFileBytes(filePath: string, machine?: string): Promise<Buffer | null> {
    if (!machine) {
      if (!fs.existsSync(filePath)) return null;
      return fs.readFileSync(filePath);
    }
    const res = await execHc(
      this.bin,
      ["exec", "--on", machine, `base64 < ${shellQuote(filePath)} | tr -d '\\r\\n'`],
      20_000,
    );
    if (res.code !== 0 || !res.stdout.trim()) return null;
    return Buffer.from(res.stdout.trim(), "base64");
  }

  async listDirFiles(dirPath: string, machine?: string): Promise<string[]> {
    if (!machine) {
      if (!fs.existsSync(dirPath)) return [];
      return fs.readdirSync(dirPath).filter((f) => fs.statSync(path.join(dirPath, f)).isFile()).sort();
    }
    const res = await execHc(
      this.bin,
      ["exec", "--on", machine, `ls -1A ${shellQuote(dirPath)} 2>/dev/null || true`],
      15_000,
    );
    if (res.code !== 0) return [];
    return res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort();
  }

  subscribeEvents(
    label: string,
    onAddressChange: (addr: string, terminal?: HcTerminal) => void,
    signal?: AbortSignal,
  ): void {
    let backoffMs = 1000;

    const connect = () => {
      if (signal?.aborted) return;
      const child = spawn(this.bin, ["events", "--json", "--label", label], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const startedAt = Date.now();
      let buf = "";

      const onAbort = () => child.kill("SIGTERM");
      signal?.addEventListener("abort", onAbort, { once: true });

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (Array.isArray(msg.terminals)) {
          for (const t of msg.terminals as HcTerminal[]) {
            if (t?.address) onAddressChange(t.address, t);
          }
          return;
        }
        const params = (msg.params && typeof msg.params === "object" ? msg.params : msg) as Record<string, unknown>;
        const termObj = (params.terminal && typeof params.terminal === "object" ? params.terminal : undefined) as HcTerminal | undefined;
        const createdTerm = params.type === "created" && params.data && typeof params.data === "object"
          ? (params.data as HcTerminal)
          : undefined;
        const term = termObj ?? createdTerm;
        const addr =
          (typeof params.terminal === "string" ? params.terminal : undefined) ??
          term?.address ??
          (typeof params.address === "string" ? params.address : undefined);
        if (addr) onAddressChange(addr, term);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
          handleLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
      });

      child.on("close", () => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) return;
        if (Date.now() - startedAt > 15_000) backoffMs = 1000;
        const wait = backoffMs;
        backoffMs = Math.min(backoffMs * 2, 15_000);
        setTimeout(connect, wait).unref();
      });
    };

    connect();
  }
}
