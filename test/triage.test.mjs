import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createApp } from "../server.mjs";

let server, base;
before(async () => {
  server = createApp();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => server.close(resolve)));

for (const raw of ["{", "null", "{}", '{"text":null}', '{"text":42}',
  '{"text":[]}', '{"text":{}}', '{"text":""}', '{"text":"  \\n\\t"}']) {
  test(`invalid input: ${raw}`, async () => {
    const response = await fetch(`${base}/api/triage`, { method: "POST", body: raw });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  });
}

for (const [text, topic] of [["Где доставка?", "delivery"],
  ["Какая стоимость?", "pricing"], ["Добрый день", "other"]]) {
  test(`valid result: ${topic}`, async () => {
    const response = await fetch(`${base}/api/triage`, {
      method: "POST", body: JSON.stringify({ text }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки.",
    });
  });
}

for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`model failure: ${marker}`, async () => {
    const start = performance.now();
    const response = await fetch(`${base}/api/triage`, {
      method: "POST", body: JSON.stringify({ text: marker }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
    // Generous CI margin; the original timeout path takes 1200 ms.
    if (marker === "[timeout]") assert.ok(performance.now() - start < 900);
  });
}

async function page() {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  let submit;
  const result = { textContent: "старый черновик" };
  const message = { value: "Заявка" };
  const pending = [];
  runInNewContext(script, {
    document: { querySelector(selector) {
      if (selector === "#result") return result;
      if (selector === "#message") return message;
      return { addEventListener(_, callback) { submit = callback; } };
    } },
    fetch: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });
  return { result, message, pending, submit: () => submit({ preventDefault() {} }) };
}
const response = data => ({ ok: true, status: 200, json: async () => data });
test("UI: manual review clears old draft and retains input", async () => {
  const ui = await page();
  const running = ui.submit();
  assert.equal(ui.result.textContent, "Разбираю заявку…");
  ui.pending[0].resolve(response({ status: "manual_review", topic: null, draft: null }));
  await running;
  assert.match(ui.result.textContent, /вручную/);
  assert.doesNotMatch(ui.result.textContent, /старый черновик/);
  assert.equal(ui.message.value, "Заявка");
});
test("UI: network failure clears old draft", async () => {
  const ui = await page();
  const running = ui.submit();
  ui.pending[0].reject(new Error("offline"));
  await running;
  assert.match(ui.result.textContent, /Нет связи/);
  assert.doesNotMatch(ui.result.textContent, /старый черновик/);
});
test("UI: late response cannot overwrite a newer result", async () => {
  const ui = await page();
  const first = ui.submit();
  const second = ui.submit();
  ui.pending[1].resolve(response({ status: "ready", topic: "delivery", draft: "Свежий ответ" }));
  await second;
  ui.pending[0].resolve(response({ status: "ready", topic: "other", draft: "Устаревший ответ" }));
  await first;
  assert.match(ui.result.textContent, /Свежий ответ/);
  assert.doesNotMatch(ui.result.textContent, /Устаревший ответ/);
});
