import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { transcribeAudioFile } from "../src/voice.ts";

const temps: string[] = [];
const tmpDir = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); temps.push(d); return d; };
afterEach(() => { while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true }); });

describe("voice transcription", () => {
  it("returns null gracefully when neither cmd nor apiKey is configured", async () => {
    const dir = tmpDir("voice-none-");
    const audio = path.join(dir, "voice.ogg");
    fs.writeFileSync(audio, Buffer.from("OggS-dummy"));
    const res = await transcribeAudioFile(audio, {});
    assert.equal(res, null);
  });

  it("runs local transcription_cmd with {FILE} substitution", async () => {
    const dir = tmpDir("voice-cmd-");
    const audio = path.join(dir, "clip 1.ogg");
    fs.writeFileSync(audio, Buffer.from("dummy"));
    const res = await transcribeAudioFile(audio, {
      cmd: `node -e 'const fs=require("fs"); console.log("ok:" + fs.statSync(process.argv[1]).size)' {FILE}`,
    });
    assert.equal(res, "ok:5");
  });

  it("uploads multipart audio to Whisper-compatible HTTP endpoint with Bearer token", async () => {
    const dir = tmpDir("voice-http-");
    const audio = path.join(dir, "note.ogg");
    fs.writeFileSync(audio, Buffer.from("OggS-audio-bytes"));

    let sawAuth = "";
    let sawBody = "";
    const srv = http.createServer((req, res) => {
      sawAuth = String(req.headers.authorization || "");
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        sawBody = Buffer.concat(chunks).toString("utf8");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ text: "Проверь цены у Ани" }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));

    try {
      const addr = srv.address() as { port: number };
      const res = await transcribeAudioFile(audio, {
        apiKey: "sk-test-123",
        apiUrl: `http://127.0.0.1:${addr.port}/v1/audio/transcriptions`,
        model: "whisper-1",
      });
      assert.equal(res, "Проверь цены у Ани");
      assert.equal(sawAuth, "Bearer sk-test-123");
      assert.match(sawBody, /note\.ogg/);
      assert.match(sawBody, /whisper-1/);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
