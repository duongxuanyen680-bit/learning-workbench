import assert from "node:assert/strict";

export const USER_A = "usr_test_a";
export const USER_B = "usr_test_b";
export const USER_HEADER = "x-workbench-test-user";

/** 让服务按给定毫秒数当作现在的请求头。 */
export function clock(ms) {
  return { "x-workbench-test-now": String(ms) };
}

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let made = 0;

/** 本文件内不重复的内容块 id。 */
export function nextId(prefix) {
  made += 1;
  return `${prefix}${made}`;
}

/** 第 index 个同级内容块的排序键，长度固定，按字符顺序递增。 */
export function sortKey(index) {
  return `b${DIGITS[Math.floor(index / 62)]}${DIGITS[index % 62]}`;
}

/** 一个待写入的内容块，未给的字段按新建空段落填。 */
export function block(fields) {
  return { parentBlockId: null, sortKey: "a0", type: "paragraph", props: {}, content: "", baseVersion: null, ...fields };
}

/** 编辑器保存出来的一段纯文字。 */
export function paragraph(id, sortKey, text, baseVersion = null) {
  return block({ id, sortKey, content: [{ type: "text", text, styles: {} }], baseVersion });
}

export function optionId(property, name) {
  const option = property.options.find((item) => item.name === name);
  assert.ok(option, name);
  return option.id;
}

/** 读完一个响应。text 是原文，body 是解析后的 JSON，不是 JSON 时为 null。 */
export async function readResponse(response) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // 导出文件和页面不是 JSON
  }
  return { status: response.status, headers: response.headers, bytes, text, body };
}

/** 用接口建测试数据，写入不成功就断言失败。send(user, pathname, options) 决定请求发到哪里。 */
export function recordMakers(send) {
  async function write(status, user, method, pathname, payload, headers) {
    const result = await send(user, pathname, { method, headers, body: JSON.stringify(payload) });
    assert.equal(result.status, status, result.text);
    return result.body;
  }

  async function read(user, pathname) {
    const result = await send(user, pathname);
    assert.equal(result.status, 200, result.text);
    return result.body;
  }

  /** 逐页读完列表。 */
  async function readAll(user, pathname, key) {
    const items = [];
    let cursor = null;
    do {
      const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const page = await read(user, pathname + query);
      items.push(...page[key]);
      assert.ok(cursor === null || page.nextCursor !== cursor, `${pathname} 重复返回同一页`);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return items;
  }

  /** 写内容块，返回原始响应，用来检查被拒绝的写入。 */
  function sendBlocks(user, pageId, upserts, deletes = [], headers) {
    return send(user, `/api/pages/${pageId}/blocks`, { method: "PUT", headers, body: JSON.stringify({ upserts, deletes }) });
  }

  return {
    sendBlocks,
    createPage: (user, fields = {}, headers) => write(201, user, "POST", "/api/pages", { title: "页", ...fields }, headers),
    createDatabase: (user, pageId, placement = "page") => write(201, user, "POST", "/api/databases", { pageId, placement }),
    addProperty: (user, databaseId, fields, headers) => write(201, user, "POST", `/api/databases/${databaseId}/properties`, fields, headers),
    addRow: (user, databaseId, title, headers) => write(201, user, "POST", `/api/databases/${databaseId}/rows`, { title }, headers),
    writeCell: (user, databaseId, rowId, propertyId, value, headers) =>
      write(200, user, "PUT", `/api/databases/${databaseId}/rows/${rowId}/cells`, { propertyId, value }, headers),
    listPages: (user) => readAll(user, "/api/pages", "pages"),
    databaseOf: (user, databaseId) => read(user, `/api/databases/${databaseId}`),
    allRows: (user, databaseId) => readAll(user, `/api/databases/${databaseId}/rows`, "rows"),
    getBlocks: (user, pageId) => readAll(user, `/api/pages/${pageId}/blocks`, "blocks"),
    async putBlocks(user, pageId, upserts, deletes, headers) {
      const result = await sendBlocks(user, pageId, upserts, deletes, headers);
      assert.equal(result.status, 200, result.text);
      return result.body.blocks;
    },
    /** 预留并传完一个文件，返回文件信息。 */
    async uploadFile(user, { bytes = new TextEncoder().encode("笔记"), ...fields }, headers) {
      const slot = await write(201, user, "POST", "/api/files", { contentType: "text/plain", ...fields, byteCount: bytes.length }, headers);
      const put = await send(user, slot.uploadPath, { method: "PUT", headers, body: bytes });
      assert.equal(put.status, 200, put.text);
      return put.body;
    },
  };
}

/** 固定以 user 的身份建数据。 */
export function recordsFor(user, send) {
  return Object.fromEntries(Object.entries(recordMakers(send)).map(([name, make]) => [name, (...args) => make(user, ...args)]));
}
