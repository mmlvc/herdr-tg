import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { RealHcClient } from "../src/hc.ts";
import type { HcTerminal } from "../src/types.ts";

const LIVE = process.env.HERDR_LIVE_TEST === "1";

async function waitUntil(
  cond: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  stepMs = 150,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("live hc integration", { skip: !LIVE }, () => {
  it("spawns real Herdr terminal, receives hc events, puts file, sends input, reads reply, and cleans up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-tg-live-"));
    const nonce = `${process.pid}-${Date.now().toString(36)}`;
    const labelKey = "herdr_tg_live_test";
    const hc = new RealHcClient("hc");
    const abort = new AbortController();
    let addr: string | undefined;

    try {
      const agentScript = path.join(dir, "echo-agent.mjs");
      fs.writeFileSync(
        agentScript,
        `import readline from "node:readline";
process.stdout.write("\\x1b]7501;state=working\\x07");
console.log("BOOT_OK");
process.stdout.write("\\x1b]7501;state=idle\\x07");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  process.stdout.write("\\x1b]7501;state=working\\x07");
  console.log("REPLY:" + line);
  process.stdout.write("\\x1b]7501;state=idle\\x07");
});
`,
      );

      const sampleFile = path.join(dir, "payload.txt");
      fs.writeFileSync(sampleFile, `hello-${nonce}\n`);

      const seenEvents: Array<{ addr: string; turn?: number; state?: string }> = [];
      hc.subscribeEvents(
        `${labelKey}=${nonce}`,
        (evAddr, term) => {
          seenEvents.push({ addr: evAddr, turn: term?.turn, state: term?.status?.state ?? term?.state });
        },
        abort.signal,
      );

      const term: HcTerminal = await hc.runBg({
        name: `tg-live-${nonce}`,
        cwd: dir,
        labels: { [labelKey]: nonce },
        argv: [process.execPath, agentScript],
      });
      addr = term.address;
      assert.ok(addr);

      // 1. Wait for boot turn >= 1 and event delivery
      await waitUntil(async () => {
        const cur = await hc.get(addr!);
        return Boolean(cur && (cur.turn ?? 0) >= 1 && seenEvents.some((e) => e.addr === addr));
      });

      // 2. Test hc.put beside terminal
      const landedPath = await hc.put(addr, sampleFile);
      assert.ok(landedPath.endsWith("payload.txt"), `Expected payload.txt path, got ${landedPath}`);
      assert.equal(fs.readFileSync(landedPath, "utf8"), `hello-${nonce}\n`);

      // 3. Test hc.send -> triggers working -> idle (turn >= 2) -> hc.read captures reply
      await hc.send(addr, "ping-from-telegram");
      await waitUntil(async () => {
        const cur = await hc.get(addr!);
        return Boolean(cur && (cur.turn ?? 0) >= 2 && cur.status?.state === "idle");
      });

      const screen = await hc.read(addr, 40);
      assert.match(screen, /BOOT_OK/);
      assert.match(screen, /REPLY:(?:<hc [^>]+>)?ping-from-telegram/);
    } finally {
      abort.abort();
      if (addr) {
        await hc.kill(addr).catch(() => {});
        try {
          execFileSync("hc", ["rm", addr], { stdio: "ignore" });
        } catch {}
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
