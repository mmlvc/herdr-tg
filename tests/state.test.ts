import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { StateStore } from "../src/state.ts";

const temps: string[] = [];
const tmpDir = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); temps.push(d); return d; };
afterEach(() => { while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true }); });

describe("StateStore", () => {
  it("persists thread mappings and pending project picks atomically", () => {
    const dir = tmpDir("herdr-tg-state-");
    const store1 = new StateStore(dir);

    store1.setPending({
      thread_id: 501,
      channel_msg_id: 11,
      text: "Check prices",
      attachments: [],
      prompt_msg_id: 502,
      created_at: "2026-12-05T09:00:00Z",
    });
    assert.equal(store1.getPending(501)?.text, "Check prices");

    store1.deletePending(501);
    assert.equal(store1.getPending(501), undefined);

    store1.upsertThread({
      thread_id: 501,
      terminal_addr: "t42",
      terminal_name: "check-prices-501",
      project: "marketplace",
      cwd: "/home/maksim/Projects/marketplace-sync",
      engine: "pi",
      session_file: "/tmp/tg-501.jsonl",
      last_turn: 0,
      last_jsonl_offset: 0,
      created_at: "2026-12-05T09:00:00Z",
      updated_at: "2026-12-05T09:00:00Z",
    });

    const store2 = new StateStore(dir);
    assert.equal(store2.getThread(501)?.terminal_addr, "t42");
    assert.equal(store2.findByAddress("t42")?.thread_id, 501);
    assert.equal(store2.allThreads().length, 1);
  });
});
