import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDirSymlink, tryCreateFileSymlink } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")).href, import.meta.url);
const { createFsObjectStore, createAssetsFetcher, openLocalRuntime } = await import("@workbench/local-runtime");
const { createTestHandler } = await import("@workbench/local-runtime/testing");

let dir;
let blobs;
let store;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "workbench-fs-store-"));
  blobs = path.join(dir, "blobs");
  store = createFsObjectStore(blobs);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function bytesOf(stored) {
  return new Uint8Array(await new Response(stored.body).arrayBuffer());
}

async function listFiles(folder) {
  const out = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFiles(full)));
    } else {
      out.push(full);
    }
  }
  return out;
}

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

test("put 后 get 读回相同字节与 byteCount（Uint8Array / ArrayBuffer / ReadableStream）", async () => {
  const data = new Uint8Array([0, 1, 2, 250, 255, 10]);
  await store.put("u1/f-uint8", data);
  await store.put("u1/f-buffer", data.slice().buffer);
  await store.put("u1/f-stream", streamOf([data.subarray(0, 2), new Uint8Array(0), data.subarray(2)]));
  for (const key of ["u1/f-uint8", "u1/f-buffer", "u1/f-stream"]) {
    const stored = await store.get(key);
    assert.ok(stored, key);
    assert.equal(stored.byteCount, data.byteLength, key);
    assert.deepEqual(await bytesOf(stored), data, key);
  }
  assert.deepEqual(new Uint8Array(await readFile(path.join(blobs, "u1", "f-uint8"))), data);
});

test("put 空对象：byteCount 为 0", async () => {
  await store.put("u1/empty", new Uint8Array(0));
  const stored = await store.get("u1/empty");
  assert.equal(stored.byteCount, 0);
  assert.equal((await bytesOf(stored)).byteLength, 0);
});

test("put 覆盖同一 key 后读到新内容", async () => {
  await store.put("u1/overwrite", new TextEncoder().encode("old-and-longer"));
  await store.put("u1/overwrite", new TextEncoder().encode("new"));
  assert.equal(new TextDecoder().decode(await bytesOf(await store.get("u1/overwrite"))), "new");
});

test("get 不存在的 key 返回 null", async () => {
  assert.equal(await store.get("u1/missing"), null);
  assert.equal(await store.get("nobody/nothing"), null);
});

test("delete 后 get 返回 null，删除不存在的 key 幂等", async () => {
  await store.put("u1/to-delete", new Uint8Array([7]));
  await store.delete("u1/to-delete");
  assert.equal(await store.get("u1/to-delete"), null);
  await store.delete("u1/to-delete");
  await store.delete("u1/never-existed");
  await store.delete("no-such-user/never-existed");
});

test("路径穿越与非法 key 被拒绝，且不会在 blobs 外写入", async () => {
  const outside = path.join(dir, "outside.txt");
  await writeFile(outside, "keep");
  const bad = [
    "../outside.txt",
    "u1/../../outside.txt",
    "..",
    "/etc/passwd",
    path.join(dir, "outside.txt"),
    "C:/outside.txt",
    "u1\\..\\outside.txt",
    "..\\outside.txt",
    "u1/a\0b",
    "%2e%2e/outside.txt",
    "u1/%2e%2e/%2e%2e/outside.txt",
    "%2E%2E%2Foutside.txt",
    "u1%2f..%2foutside.txt",
    "%2fetc%2fpasswd",
    "u1/%zz",
    "",
    ".",
    "u1/./f",
    "u1//f",
    "u1/",
  ];
  for (const key of bad) {
    await assert.rejects(store.put(key, new Uint8Array([1])), /Invalid object key/, `put ${JSON.stringify(key)}`);
    await assert.rejects(store.get(key), /Invalid object key/, `get ${JSON.stringify(key)}`);
    await assert.rejects(store.delete(key), /Invalid object key/, `delete ${JSON.stringify(key)}`);
  }
  assert.equal(await readFile(outside, "utf8"), "keep");
  assert.deepEqual((await readdir(dir)).filter((name) => name !== "blobs" && name !== "outside.txt"), []);
});

test("符号链接不能把读写带出 blobs 目录", async () => {
  const outsideDir = path.join(dir, "outside-dir");
  await mkdir(outsideDir, { recursive: true });
  await writeFile(path.join(outsideDir, "secret"), "secret");
  await mkdir(blobs, { recursive: true });
  await createDirSymlink(outsideDir, path.join(blobs, "linked"));
  await assert.rejects(store.get("linked/secret"), /Invalid object key/);
  await assert.rejects(store.put("linked/new", new Uint8Array([1])), /Invalid object key/);
  await assert.rejects(store.delete("linked/secret"), /Invalid object key/);
  assert.equal(await readFile(path.join(outsideDir, "secret"), "utf8"), "secret");
});

test("原子写：完成后没有残留临时文件，失败的流不改动已有对象", async () => {
  await store.put("u2/atomic", new TextEncoder().encode("stable"));
  const broken = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("partial"));
    },
    pull(controller) {
      controller.error(new Error("stream broke"));
    },
  });
  await assert.rejects(store.put("u2/atomic", broken), /stream broke/);
  assert.equal(new TextDecoder().decode(await bytesOf(await store.get("u2/atomic"))), "stable");
  const brokenFresh = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("partial"));
    },
    pull(controller) {
      controller.error(new Error("stream broke"));
    },
  });
  await assert.rejects(store.put("u2/fresh", brokenFresh), /stream broke/);
  assert.equal(await store.get("u2/fresh"), null);
  const leftovers = (await listFiles(blobs)).filter((file) => path.basename(file).startsWith(".tmp-"));
  assert.deepEqual(leftovers, []);
});

test("并发覆盖同一 key 时读到的始终是某一次完整写入", async () => {
  const a = new Uint8Array(200000).fill(1);
  const b = new Uint8Array(200000).fill(2);
  await store.put("u2/race", a);
  const writes = Promise.all([store.put("u2/race", b), store.put("u2/race", a), store.put("u2/race", b)]);
  for (let i = 0; i < 20; i += 1) {
    const seen = await bytesOf(await store.get("u2/race"));
    assert.equal(seen.byteLength, 200000);
    assert.ok(seen.every((byte) => byte === seen[0]), "读到混合内容");
  }
  await writes;
});

async function makeAssets() {
  const assetsDir = path.join(dir, "dist");
  await mkdir(path.join(assetsDir, "assets"), { recursive: true });
  await mkdir(path.join(assetsDir, "pdfjs", "cmaps"), { recursive: true });
  await mkdir(path.join(assetsDir, "pdfjs", "wasm"), { recursive: true });
  await writeFile(path.join(assetsDir, "index.html"), "<div id=\"root\"></div>");
  await writeFile(path.join(assetsDir, "assets", "app.js"), "console.log(1)");
  await writeFile(path.join(assetsDir, "assets", "app.css"), "body{}");
  await writeFile(path.join(assetsDir, "assets", "font.woff2"), new Uint8Array([1, 2]));
  await writeFile(path.join(assetsDir, "pdfjs", "cmaps", "UniGB.bcmap"), new Uint8Array([3]));
  await writeFile(path.join(assetsDir, "pdfjs", "wasm", "jbig2.wasm"), new Uint8Array([4]));
  await writeFile(path.join(dir, "secret.txt"), "secret");
  return { assetsDir, fetcher: createAssetsFetcher(assetsDir) };
}

test("assets：GET / 返回 index.html，静态文件带正确 MIME", async () => {
  const { fetcher } = await makeAssets();
  const index = await fetcher.fetch("http://127.0.0.1/");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /^text\/html/);
  assert.match(await index.text(), /id="root"/);

  const cases = [
    ["/assets/app.js", /^text\/javascript/, "console.log(1)"],
    ["/assets/app.css", /^text\/css/, "body{}"],
    ["/index.html", /^text\/html/, "<div id=\"root\"></div>"],
  ];
  for (const [pathname, mime, text] of cases) {
    const response = await fetcher.fetch(new Request(`http://127.0.0.1${pathname}`));
    assert.equal(response.status, 200, pathname);
    assert.match(response.headers.get("content-type"), mime, pathname);
    assert.equal(await response.text(), text, pathname);
  }
  const font = await fetcher.fetch("http://127.0.0.1/assets/font.woff2");
  assert.equal(font.headers.get("content-type"), "font/woff2");
  assert.equal(font.headers.get("content-length"), "2");
  const cmap = await fetcher.fetch("http://127.0.0.1/pdfjs/cmaps/UniGB.bcmap");
  assert.equal(cmap.status, 200);
  assert.equal(cmap.headers.get("content-type"), "application/octet-stream");
  const wasm = await fetcher.fetch("http://127.0.0.1/pdfjs/wasm/jbig2.wasm");
  assert.equal(wasm.headers.get("content-type"), "application/wasm");

  const head = await fetcher.fetch("http://127.0.0.1/assets/app.js", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const post = await fetcher.fetch("http://127.0.0.1/assets/app.js", { method: "POST" });
  assert.equal(post.status, 405);
});

test("assets：找不到的文件返回 404，不做 SPA 回退（与 not_found_handling: none 一致）", async () => {
  const { fetcher } = await makeAssets();
  for (const pathname of ["/missing.js", "/assets/none.js", "/some/client/route", "/assets", "/pdfjs/cmaps"]) {
    const response = await fetcher.fetch(`http://127.0.0.1${pathname}`);
    assert.equal(response.status, 404, pathname);
    assert.equal((await response.text()).includes("root"), false, pathname);
  }
});

test("assets：路径穿越被拒绝", async (t) => {
  const { assetsDir, fetcher } = await makeAssets();
  const outsideDir = path.join(dir, "assets-outside");
  await mkdir(outsideDir, { recursive: true });
  await writeFile(path.join(outsideDir, "leak.txt"), "leak");
  await createDirSymlink(outsideDir, path.join(assetsDir, "leak-dir"));
  async function assertBlocked(pathname) {
    const response = await fetcher.fetch(`http://127.0.0.1${pathname}`);
    assert.equal(response.status, 404, pathname);
    const text = await response.text();
    assert.equal(text.includes("secret") || text.includes("leak"), false, pathname);
  }
  for (const pathname of [
    "/../secret.txt",
    "/assets/../../secret.txt",
    "/%2e%2e/secret.txt",
    "/assets/%2E%2E/%2e%2e/secret.txt",
    "/..%2fsecret.txt",
    "/%2fetc%2fpasswd",
    "/assets%5c..%5csecret.txt",
    "/assets/app%00.js",
    "/%zz",
    "/leak-dir/leak.txt",
  ]) {
    await assertBlocked(pathname);
  }
  const link = await tryCreateFileSymlink(path.join(outsideDir, "leak.txt"), path.join(assetsDir, "leak-link.txt"));
  if (link.created) await assertBlocked("/leak-link.txt");
  else t.diagnostic(link.reason);
});

test("assets：对真实 apps/web/dist 提供 / 与构建产物", async (t) => {
  const dist = path.join(root, "apps", "web", "dist");
  let indexHtml;
  try {
    indexHtml = await readFile(path.join(dist, "index.html"), "utf8");
  } catch {
    t.skip("apps/web/dist 未构建");
    return;
  }
  const fetcher = createAssetsFetcher(dist);
  const index = await fetcher.fetch("http://127.0.0.1/");
  assert.equal(index.status, 200);
  assert.equal(await index.text(), indexHtml);
  const src = indexHtml.match(/src="([^"]+\.js)"/);
  assert.ok(src);
  const script = await fetcher.fetch(`http://127.0.0.1${src[1]}`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /^text\/javascript/);
  const cmap = (await readdir(path.join(dist, "pdfjs", "cmaps"))).find((name) => name.endsWith(".bcmap"));
  assert.equal((await fetcher.fetch(`http://127.0.0.1/pdfjs/cmaps/${cmap}`)).status, 200);
});

test("storeUpload：复用同一 Uint8Array 缓冲区的流不会被后续分片覆盖", async () => {
  const runtimeDir = await mkdtemp(path.join(tmpdir(), "workbench-upload-reuse-"));
  const assetsDir = path.join(runtimeDir, "assets");
  await mkdir(assetsDir, { recursive: true });
  const runtime = await openLocalRuntime({
    dataDir: runtimeDir,
    assetsDir,
    migrationsDir: path.join(root, "worker", "migrations"),
    testHandler: createTestHandler,
  });
  try {
    const reserveRes = await runtime.fetch(
      new Request("http://127.0.0.1/api/files", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-workbench-test-user": "usr_test_a",
        },
        body: JSON.stringify({
          contentType: "text/plain",
          byteCount: 12,
          name: "reuse.txt",
        }),
      }),
    );
    assert.equal(reserveRes.status, 201, await reserveRes.clone().text());
    const reserved = await reserveRes.json();

    const shared = new Uint8Array(4);
    const parts = [
      new TextEncoder().encode("AAAA"),
      new TextEncoder().encode("BBBB"),
      new TextEncoder().encode("CCCC"),
    ];
    let index = 0;
    const reusedStream = new ReadableStream({
      pull(controller) {
        if (index >= parts.length) {
          controller.close();
          return;
        }
        shared.set(parts[index]);
        index += 1;
        controller.enqueue(shared);
      },
    }, { highWaterMark: 0 });

    const uploadRes = await runtime.fetch(
      new Request(`http://127.0.0.1${reserved.uploadPath}`, {
        method: "PUT",
        headers: { "x-workbench-test-user": "usr_test_a" },
        body: reusedStream,
        duplex: "half",
      }),
    );
    assert.equal(uploadRes.status, 200, await uploadRes.clone().text());

    const downloadRes = await runtime.fetch(
      new Request(`http://127.0.0.1/api/files/${reserved.id}/content`, {
        headers: { "x-workbench-test-user": "usr_test_a" },
      }),
    );
    assert.equal(downloadRes.status, 200);
    assert.equal(await downloadRes.text(), "AAAABBBBCCCC");
  } finally {
    await runtime.close();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("04 同一附件的失败上传不能删除另一笔已确认的内容，退出等已接收的写入完成", async () => {
  const dataDir = path.join(dir, "overlap-runtime");
  const runtime = await openLocalRuntime({
    dataDir, assetsDir: path.join(root, "apps/web/dist"), migrationsDir: path.join(root, "worker/migrations"), testHandler: createTestHandler,
  });
  const request = (url, method, body) => runtime.fetch(new Request("http://localhost" + url, {
    method, body, headers: { "x-workbench-test-user": "usr_test_a", "Content-Type": "application/json" }, duplex: "half",
  }));
  const release = Promise.withResolvers();
  try {
    const response = await request("/api/files", "POST", JSON.stringify({
      name: "target.txt", byteCount: 4, contentType: "text/plain",
    }));
    assert.equal(response.status, 201);
    const { uploadPath, id } = await response.json();
    const received = Promise.withResolvers();
    const first = request(uploadPath, "PUT", new ReadableStream({
      async pull(controller) {
        received.resolve();
        await release.promise;
        controller.enqueue(new TextEncoder().encode("safe"));
        controller.close();
      },
    }, { highWaterMark: 0 }));
    await received.promise;
    const second = request(uploadPath, "PUT", "x");
    const closing = runtime.close();
    assert.equal((await request("/api/files", "GET")).status, 503);
    release.resolve();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 400);
    await closing;
    const reopened = await openLocalRuntime({
      dataDir, assetsDir: path.join(root, "apps/web/dist"), migrationsDir: path.join(root, "worker/migrations"), testHandler: createTestHandler,
    });
    try {
      const saved = await reopened.fetch(new Request("http://localhost/api/files/" + id + "/content", {
        headers: { "x-workbench-test-user": "usr_test_a" },
      }));
      assert.equal(saved.status, 200);
      assert.equal(await saved.text(), "safe");
    } finally {
      await reopened.close();
    }
  } finally {
    release.resolve();
    await runtime.close();
  }
});
