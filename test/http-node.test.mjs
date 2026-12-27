import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import ts from "typescript";

// The workspace build only type-checks local-runtime (--noEmit).
const runtime = new URL("../packages/local-runtime/", import.meta.url);
const source = await readFile(new URL("src/http-node.ts", runtime), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
await mkdir(new URL("dist/", runtime), { recursive: true });
await writeFile(new URL("dist/http-node.js", runtime), outputText);
const { startHttpServer } = await import("../packages/local-runtime/dist/http-node.js");

const error = { error: "Request too large" };
const rejectBody = async () => Response.json(error, { status: 400 });

async function serve(t, handler) {
  const server = await startHttpServer({ fetch: handler });
  t.after(() => server.close());
  return server.origin;
}

for (const mib of [1.5, 9]) {
  test(`returns 400 JSON without reading a ${mib} MiB POST`, { timeout: 5000 }, async (t) => {
    const origin = await serve(t, rejectBody);
    const response = await fetch(origin, { method: "POST", body: Buffer.alloc(mib * 1024 * 1024) });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), error);
  });
}

test("returns 400 JSON after reading 1,000,000 of 1,000,001 bytes", { timeout: 5000 }, async (t) => {
  const prefixRead = Promise.withResolvers();
  const origin = await serve(t, async (request) => {
    const reader = request.body.getReader();
    let bytes = 0;
    while (bytes < 1_000_000) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
    }
    prefixRead.resolve(bytes);
    return rejectBody();
  });
  // Keep the last byte out of the reader's last chunk regardless of TCP segmentation.
  async function* upload() {
    yield Buffer.alloc(1_000_000);
    await prefixRead.promise;
    yield Buffer.alloc(1);
  }
  const response = await fetch(origin, {
    method: "POST",
    headers: { "content-length": "1000001" },
    body: upload(),
    duplex: "half",
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), error);
  assert.equal(await prefixRead.promise, 1_000_000);
});

test("a handler can still read a small POST in full", { timeout: 5000 }, async (t) => {
  const origin = await serve(t, async (request) => new Response(await request.text()));
  const body = "小请求 hello";
  const response = await fetch(origin, { method: "POST", body });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), body);
});

test("a stalled upload cannot hold the response or server open indefinitely", { timeout: 5000 }, async (t) => {
  const origin = await serve(t, rejectBody);
  const client = httpRequest(origin, { method: "POST", headers: { "content-length": "1000001" } });
  t.after(() => client.destroy());
  const pending = once(client, "response");
  client.write("x");
  const [response] = await pending;
  assert.equal(response.statusCode, 400);
  assert.equal(response.headers.connection, "close");
  let text = "";
  for await (const chunk of response) text += chunk;
  assert.deepEqual(JSON.parse(text), error);
});
