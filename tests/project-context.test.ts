import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { buildProjectCatalog, classifyWithHttp } from "../src/project-context.ts";

const temps: string[] = [];
const tmpDir = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("project-context: buildProjectCatalog & classifyWithHttp", () => {
  it("builds catalog with descriptions, auto-extracted summaries, and skips missing local cwds", () => {
    const root = tmpDir("herdr-tg-ctx-");
    const projectsRoot = path.join(root, "Projects");
    const pricehubDir = path.join(projectsRoot, "pricehub");
    const extraPkgDir = path.join(projectsRoot, "extra-pkg");
    const extraReadmeDir = path.join(projectsRoot, "extra-readme");
    fs.mkdirSync(pricehubDir, { recursive: true });
    fs.mkdirSync(extraPkgDir, { recursive: true });
    fs.mkdirSync(path.join(extraReadmeDir, ".git"), { recursive: true });

    fs.writeFileSync(path.join(extraPkgDir, "package.json"), JSON.stringify({ name: "extra-pkg", description: "Fast catalog indexer" }));
    fs.writeFileSync(path.join(extraReadmeDir, "README.md"), "# README\n\nTelegram bridge for Herdr terminals.\n");

    const catalog = buildProjectCatalog(
      {
        pricehub: { cwd: pricehubDir, description: "Main PriceHub app", keywords: ["прайс"] },
        missing: { cwd: path.join(root, "does-not-exist"), description: "Should be skipped" },
        remote: { cwd: "/srv/remote-app", machine: "gpu-box", description: "Remote GPU worker" },
      },
      { home: root, scanRoots: [projectsRoot] },
    );

    assert.equal(catalog.some((c) => c.alias === "missing"), false);
    assert.equal(catalog.find((c) => c.alias === "pricehub")?.summary, "Main PriceHub app");
    assert.equal(catalog.find((c) => c.alias === "remote")?.summary, "Remote GPU worker");
    assert.equal(catalog.find((c) => c.alias === "extra-pkg")?.summary, "Fast catalog indexer");
    assert.equal(catalog.find((c) => c.alias === "extra-readme")?.summary, "Telegram bridge for Herdr terminals.");
  });

  it("classifies via openai-completions, fails over to openai-responses SSE, and handles 0", async () => {
    const root = tmpDir("herdr-tg-http-");
    const modelsPath = path.join(root, "models.json");
    fs.writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          routercheap: {
            baseUrl: "https://router.cheap/v1",
            api: "openai-responses",
            apiKey: "$TEST_RC_KEY",
            models: [{ id: "gpt-6.2-sol" }],
          },
          mockcompletions: {
            baseUrl: "https://mock-completions.example/v1",
            api: "openai-completions",
            apiKey: "$TEST_COMPLETIONS_KEY",
            models: [{ id: "gpt-6.2-sol" }],
          },
        },
      }),
    );

    const env = { TEST_RC_KEY: "rc-key", TEST_COMPLETIONS_KEY: "completions-key" };

    // 1. Primary completions succeeds first
    const calls1: string[] = [];
    const ans1 = await classifyWithHttp("pick project", {
      modelsPath,
      env,
      fetchImpl: async (url) => {
        calls1.push(String(url));
        return new Response(JSON.stringify({ choices: [{ message: { content: "2" } }] }), { status: 200 });
      },
    });
    assert.equal(ans1, "2");
    assert.deepEqual(calls1, ["https://mock-completions.example/v1/chat/completions"]);

    // 2. Completions returns error JSON -> fails over to responses SSE (without reasoning param)
    const calls2: Array<{ url: string; body: Record<string, unknown> }> = [];
    const ans2 = await classifyWithHttp("pick project", {
      modelsPath,
      env,
      fetchImpl: async (url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls2.push({ url: String(url), body });
        if (String(url).includes("mock-completions.example")) {
          return new Response(JSON.stringify({ error: { message: "recovering" } }), { status: 200 });
        }
        const sse = [
          'data: {"type":"response.output_text.delta","delta":"3"}',
          'data: {"type":"response.output_text.done","text":"3"}',
          "",
        ].join("\n");
        return new Response(sse, { status: 200 });
      },
    });
    assert.equal(ans2, "3");
    assert.equal(calls2.length, 2);
    assert.equal(calls2[1].url, "https://router.cheap/v1/responses");
    assert.equal("reasoning" in calls2[1].body, false);
    assert.equal(calls2[1].body.stream, true);

    // 3. Returns "0" cleanly when uncertain
    const ans3 = await classifyWithHttp("pick project", {
      modelsPath,
      env,
      fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: "0" } }] }), { status: 200 }),
    });
    assert.equal(ans3, "0");
  });
});
