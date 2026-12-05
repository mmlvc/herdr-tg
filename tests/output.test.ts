import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { stripAnsi } from "../src/hc.ts";
import { collectNewAgentOsArtifacts, computeScreenDelta, extractPiAssistantDelta, splitTelegramText } from "../src/output.ts";
import type { HcClient } from "../src/types.ts";

const temps: string[] = [];
const tmpDir = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); temps.push(d); return d; };
afterEach(() => { while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true }); });

describe("output: Pi JSONL delta, ANSI screen delta, chunking, and agent-os artifacts", () => {
  it("extracts ONLY assistant text blocks across incremental cursors (skipping user, toolResult, thinking, toolCall)", () => {
    const lines = [
      JSON.stringify({ type: "session", id: "s1" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "Manual Herdr prompt" }] } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret chain of thought" },
            { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
          ],
        },
      }),
      JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "file contents" }] } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Проблема найдена в a.ts:42." }],
        },
      }),
    ].join("\n") + "\n";

    const first = extractPiAssistantDelta(lines, 0);
    assert.deepEqual(first.replies, ["Проблема найдена в a.ts:42."]);
    assert.equal(first.nextOffset, 5);

    // Append manual user turn + incomplete trailing JSON line (must hold cursor before broken line)
    const partial = lines +
      JSON.stringify({ type: "message", message: { role: "user", content: "Second manual Herdr input" } }) + "\n" +
      '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"half';

    const mid = extractPiAssistantDelta(partial, first.nextOffset);
    assert.deepEqual(mid.replies, []);
    assert.equal(mid.nextOffset, 6);

    const complete = lines +
      JSON.stringify({ type: "message", message: { role: "user", content: "Second manual Herdr input" } }) + "\n" +
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Готово, поправил." }] } }) + "\n";

    const second = extractPiAssistantDelta(complete, mid.nextOffset);
    assert.deepEqual(second.replies, ["Готово, поправил."]);
    assert.equal(second.nextOffset, 7);
  });

  it("strips ANSI escapes, computes screen delta, and splits long Telegram messages cleanly", () => {
    const clean = stripAnsi("\x1b[32mHello\x1b[0m\x1b]7501;state=idle\x07 world\r\n");
    assert.equal(clean, "Hello world\n");

    const delta = computeScreenDelta("line1\nline2\n", "line1\nline2\nline3\nline4\n");
    assert.equal(delta, "line3\nline4");

    const big = Array.from({ length: 120 }, (_, i) => `Line ${i}: ${"x".repeat(45)}`).join("\n");
    const chunks = splitTelegramText(big, 3900);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) assert.ok(c.length <= 3900);
    assert.equal(chunks.join("\n"), big);
  });

  it("collects screenshots and PR URL from new completed agent-os runs only once", async () => {
    const cwd = tmpDir("herdr-tg-arts-");
    const artDir = path.join(cwd, ".agent", "runs", "run-101", "artifacts");
    const shotsDir = path.join(artDir, "screenshots");
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(path.join(cwd, ".agent", "runs", "latest.json"), JSON.stringify({
      id: "run-101",
      status: "done",
      artifacts_dir: artDir,
      pr_url: "https://github.com/org/repo/pull/7",
    }));
    fs.writeFileSync(path.join(shotsDir, "case-01.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(shotsDir, "ignore.txt"), "not a png");

    const fakeHc = {
      readFileText: async (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null),
      readFileBytes: async (p: string) => (fs.existsSync(p) ? fs.readFileSync(p) : null),
      listDirFiles: async (d: string) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []),
    } as unknown as HcClient;

    const found = await collectNewAgentOsArtifacts(fakeHc, cwd, undefined, undefined);
    assert.equal(found.runId, "run-101");
    assert.equal(found.prUrl, "https://github.com/org/repo/pull/7");
    assert.equal(found.screenshots.length, 1);
    assert.equal(found.screenshots[0].name, "case-01.png");

    // Already processed runId -> returns empty
    const dup = await collectNewAgentOsArtifacts(fakeHc, cwd, undefined, "run-101");
    assert.equal(dup.runId, undefined);
    assert.equal(dup.screenshots.length, 0);
  });
});
