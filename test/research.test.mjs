import test from "node:test";
import assert from "node:assert/strict";
import { search } from "../src/search.mjs";

const config = { search: ["keenable"], width: 1, maxChars: 6000 };
const render = (query, snippet) =>
  search({ query }, config, null, null, async () => [{ url: "https://example.org/", title: "Report", snippet }]);

test("continuous Chinese text: a two-character keyword and its condition survive a long preamble", async () => {
  const snippet =
    "活动安排已公布。".repeat(95) + "线上申请免票，现场购买不免票。" + "详情请咨询服务台。".repeat(30);
  const result = await render("儿童如何申请免票", snippet);
  assert.match(result, /线上申请免票，现场购买不免票。/);
  assert.match(result, /…/);
});

test("when ranking pricing rows keep the original plan names and both amounts", async () => {
  const snippet = [
    "Account details, account settings and billing details. ".repeat(14),
    "| Metric | Basic | Business |",
    "|---|---|---|",
    "| Storage | 50GB | 500GB |",
    "| Transfers | $3.10 / GB | $1.50 / GB |",
    "Other account and billing information. ".repeat(25),
  ].join("\n");
  const result = await render("account billing transfers", snippet);
  assert.match(result, /Metric \| Basic \| Business.*Transfers \| \$3\.10 \/ GB \| \$1\.50 \/ GB/);
  assert.doesNotMatch(result, /---/);
});

test("a short clause following a policy stays with the subject, not an unrelated date", async () => {
  const text = [
    "园区通知，元旦放假安排如下。".repeat(20),
    "**甲馆：**春节闭馆三天。2月6日恢复开放。",
    "**乙馆：**另行安排。2月9日恢复开放。",
  ].join("\n");
  const result = await render("甲馆春节闭馆安排", text);
  assert.match(result, /甲馆.*春节闭馆三天。2月6日恢复开放。/);
});

test("CJK snippets without spaces retain evidence near the end in a single query", async () => {
  const text = "办事指南中还有以下注意事项。".repeat(80) + "旅行证件有效期为五年。";
  const result = await render("旅行证件有效期多久", text);
  assert.match(result, /旅行证件有效期为五年。/);
  assert.ok(result.length < 400);
});
