import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import ts from "typescript";

// The workspace build only type-checks local-runtime (--noEmit).
const runtime = new URL("../../packages/local-runtime/", import.meta.url);
const source = await readFile(new URL("src/http-node.ts", runtime), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
await mkdir(new URL("dist/", runtime), { recursive: true });
await writeFile(new URL("dist/http-node.js", runtime), outputText);
const { startHttpServer } = await import("../../packages/local-runtime/dist/http-node.js");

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

async function checkRejectedUpload(t, origin, headers, upload) {
  // A reset can lose the race with a local read. Also check that sending FIN
  // leaves the server's read side alive even after all finish listeners run.
  const finished = channel("http.server.response.finish");
  const halfClosed = Promise.withResolvers();
  const observe = ({ socket }) => {
    if (socket.localPort !== Number(new URL(origin).port)) return;
    socket.once("finish", () => {
      queueMicrotask(() => halfClosed.resolve(!socket.destroyed));
    });
  };
  finished.subscribe(observe);
  t.after(() => finished.unsubscribe(observe));

  const client = httpRequest(origin, { method: "POST", headers });
  t.after(() => client.destroy());
  const received = once(client, "response").then(async ([response]) => {
    assert.equal(response.statusCode, 400);
    assert.equal(response.headers.connection, "close");
    let text = "";
    for await (const chunk of response) text += chunk;
    assert.equal(response.complete, true);
    assert.deepEqual(JSON.parse(text), error);
  });
  // Keep listening for client errors (including ECONNRESET) after the headers.
  const closed = once(client, "close");
  const started = performance.now();
  const stop = upload(client);
  try {
    await Promise.all([received, closed]);
    const elapsed = performance.now() - started;
    assert.equal(await halfClosed.promise, true, "socket destroyed while sending FIN");
    return elapsed;
  } finally {
    stop?.();
  }
}

test("a continuous sub-8 MiB upload receives the full 400 JSON past the drain timeout", { timeout: 5000 }, async (t) => {
  const origin = await serve(t, async () => {
    // Start the upload before the drain clock so writes span a full second.
    await delay(100);
    return rejectBody();
  });
  let lastWrite = 0;
  const elapsed = await checkRejectedUpload(t, origin, { "content-length": "1000001" }, (client) => {
    const chunk = Buffer.alloc(1024);
    const start = performance.now();
    client.write(chunk);
    const timer = setInterval(() => {
      if (!client.destroyed) {
        client.write(chunk);
        lastWrite = performance.now() - start;
      }
    }, 20);
    return () => clearInterval(timer);
  });
  assert.ok(lastWrite > 1000, "upload stopped before the drain timeout");
  assert.ok(elapsed < 2500, "connection did not close promptly");
});

test("Connection: close preserves the full 400 JSON at the drain byte limit", { timeout: 5000 }, async (t) => {
  const origin = await serve(t, rejectBody);
  const headers = { connection: "close", "content-length": String(9 * 1024 * 1024) };
  const elapsed = await checkRejectedUpload(t, origin, headers, (client) => {
    // Wait until the drain is active so the Web stream cannot buffer a prefix.
    client.once("response", () => client.write(Buffer.alloc(8 * 1024 * 1024 + 1024)));
    client.flushHeaders();
  });
  assert.ok(elapsed < 1000, "byte limit should close the connection before the drain timeout");
});
