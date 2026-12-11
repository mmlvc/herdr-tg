import assert from "node:assert/strict";
import { it } from "node:test";
import { formatTelegram, splitFormattedTelegram } from "../src/telegram-format.ts";

it("renders Markdown as Telegram entities with UTF-16 offsets", () => {
  const result = formatTelegram("🚀 **Готово** / `a_b`\n\n- [PR](https://example.org/pr)\n\n```ts\nconst x = a < b;\n```");
  assert.equal(result.text, "🚀 Готово / a_b\n\n• PR\n\nconst x = a < b;");
  assert.deepEqual(result.entities.map((e) => [e.type, result.text.slice(e.offset, e.offset + e.length)]), [
    ["bold", "Готово"], ["code", "a_b"], ["text_link", "PR"], ["pre", "const x = a < b;"],
  ]);
});

it("keeps code formatting across message limits and keeps emoji intact", () => {
  const parts = splitFormattedTelegram(`\`\`\`js\n${"a".repeat(3899)}🚀tail\n\`\`\``);
  assert.equal(parts.length, 2);
  assert.equal(parts[1].text, "🚀tail");
  for (const part of parts) {
    assert.deepEqual(part.entities, [{ type: "pre", language: "js", offset: 0, length: part.text.length }]);
  }
});
