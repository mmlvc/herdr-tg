import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface TranscribeOptions {
  cmd?: string;
  apiKey?: string;
  apiUrl?: string;
  model?: string;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export async function transcribeAudioFile(filePath: string, opts: TranscribeOptions): Promise<string | null> {
  if (!fs.existsSync(filePath)) return null;

  if (opts.cmd?.trim()) {
    const command = opts.cmd.includes("{FILE}")
      ? opts.cmd.replace(/\{FILE\}/g, shellQuote(filePath))
      : `${opts.cmd} ${shellQuote(filePath)}`;
    const out = await new Promise<string | null>((resolve) => {
      execFile("bash", ["-lc", command], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve(null);
        const txt = (stdout ?? "").trim();
        resolve(txt || null);
      });
    });
    return out;
  }

  const apiKey = opts.apiKey?.trim();
  if (!apiKey) return null;

  const bytes = fs.readFileSync(filePath);
  const fileName = path.basename(filePath) || "voice.ogg";
  const form = new FormData();
  form.append("file", new Blob([bytes]), fileName);
  form.append("model", opts.model?.trim() || "whisper-1");

  const url = opts.apiUrl?.trim() || "https://api.openai.com/v1/audio/transcriptions";
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) return null;
    const raw = await res.text();
    try {
      const parsed = JSON.parse(raw) as { text?: string };
      const txt = typeof parsed.text === "string" ? parsed.text.trim() : "";
      return txt || null;
    } catch {
      return raw.trim() || null;
    }
  } catch {
    return null;
  }
}
