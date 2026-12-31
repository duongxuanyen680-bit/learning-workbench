import assert from "node:assert/strict";
import { after } from "node:test";
import { queryLocalSql } from "../../scripts/local-sql.mjs";
import { startLocalWorker } from "../../scripts/local-worker.mjs";
import { readResponse, recordMakers, USER_HEADER } from "./records.mjs";

/** 接口的错误响应只含 code 和 message，不带调用栈和数据库原文。 */
export function assertError(result, status, code, message) {
  assert.equal(result.status, status, result.text);
  assert.equal(result.body.error.code, code);
  if (message === undefined) assert.equal(typeof result.body.error.message, "string");
  else assert.equal(result.body.error.message, message);
  assert.deepEqual(Object.keys(result.body.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(result.body, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
}

/**
 * 为一个测试文件启动服务和空数据库，文件里的用例都结束后关闭并删除。
 * send 以某个用户的身份发请求，user 为 null 时是默认用户。
 */
export async function openApi() {
  const worker = await startLocalWorker();
  after(() => worker.stop());

  async function send(user, pathname, options = {}) {
    const headers = new Headers(options.headers);
    if (user) headers.set(USER_HEADER, user);
    return readResponse(await fetch(worker.origin + pathname, { ...options, headers }));
  }

  return {
    worker,
    send,
    /** 直接读写数据库。 */
    sql: (text) => queryLocalSql(worker.persistDir, text),
    ...recordMakers(send),
  };
}
