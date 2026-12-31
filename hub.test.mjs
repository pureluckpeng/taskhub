import test from "node:test";
import assert from "node:assert/strict";
import { inlineMd, renderMarkdown, dialogHtml, escapeHtml } from "./hub.mjs";

test("inline code with underscores is preserved without <em>/<strong> corruption", () => {
  const input = "只配 `CODEMAKER_AIGW_APP_ID` / `CODEMAKER_AIGW_APP_KEY` 和 `07_平台_基建/`";
  const out = inlineMd(input);
  assert.equal(
    out,
    "只配 <code>CODEMAKER_AIGW_APP_ID</code> / <code>CODEMAKER_AIGW_APP_KEY</code> 和 <code>07_平台_基建/</code>",
  );
  assert.ok(!out.includes("<em>"), "must not emit <em> inside or across inline code");
  assert.ok(!out.includes("<strong>"), "must not emit <strong> inside inline code");
});

test("intraword underscores outside backticks (snake_case, __init__, CJK_path) stay literal", () => {
  const input = "检查 feature_branch、snake_case、__init__、CODEMAKER_HUB_MANAGE_CLI_CONFIG=0、07_平台_基建";
  const out = inlineMd(input);
  assert.equal(out, input);
  assert.ok(!out.includes("<em>"));
  assert.ok(!out.includes("<strong>"));
});

test("legitimate Markdown emphasis, strikethrough, and escapes still work", () => {
  assert.equal(
    inlineMd("这是 _斜体_ 和 __粗体__ 以及 *italic* **bold** ~~del~~"),
    "这是 <em>斜体</em> 和 <strong>粗体</strong> 以及 <em>italic</em> <strong>bold</strong> <del>del</del>",
  );
  assert.equal(inlineMd("\\_literal\\_ and \\*star\\*"), "_literal_ and *star*");
});

test("raw HTML in non-code text is escaped safely", () => {
  const out = inlineMd("类型 Array<string> 且 a < b && c > d <script>x</script>");
  assert.equal(out, "类型 Array&lt;string&gt; 且 a &lt; b &amp;&amp; c &gt; d &lt;script&gt;x&lt;/script&gt;");
});

test("links with underscores in URLs are not corrupted by emphasis", () => {
  const url = ["https:", "", "github.com", "foo_bar_baz", "a_b"].join("/");
  const out = inlineMd(`查看 [api_doc](${url}) 和 [bad](javascript:alert(1))`);
  assert.ok(out.includes(`href="${url}"`), `unexpected link href: ${out}`);
  assert.ok(out.includes(">api_doc</a>"), `unexpected link label: ${out}`);
  assert.ok(out.includes('href="#"'), `unsafe scheme must be neutralized: ${out}`);
  assert.ok(!out.includes("<em>"));
});

test("double-backtick inline code containing single backtick works", () => {
  assert.equal(inlineMd("用 ``a ` b_c`` 表示"), "用 <code>a ` b_c</code> 表示");
});

test("renderMarkdown handles tables with inline code pipes, indented lists, and fenced code", () => {
  const md = [
    "| 字段 | 说明 |",
    "| --- | --- |",
    "| `foo_bar` | 支持 `a | b` 和 c_d |",
    "",
    "- 第一项 `snake_case`",
    "  - 缩进子项 feature_branch",
    "",
    "```js",
    "const my_var = a < b ? 1 : 2;",
    "```",
  ].join("\n");
  const html = renderMarkdown(md);
  assert.ok(html.includes("<td><code>foo_bar</code></td>"));
  assert.ok(html.includes("<td>支持 <code>a | b</code> 和 c_d</td>"));
  assert.ok(html.includes("<li>缩进子项 feature_branch</li>"));
  assert.ok(html.includes("<pre><code>const my_var = a &lt; b ? 1 : 2;</code></pre>"));
  assert.ok(!html.includes("<em>"));
});

test("dialogHtml readOnly mode has dark-mode CSS and direct close without blocking /reply", () => {
  const html = dialogHtml({
    id: "test-id",
    title: "DeepSeek Harness 等你判断",
    message: "变量 `CODEMAKER_AIGW_APP_ID` 和 feature_branch",
    defaultText: "",
    readOnly: true,
    readOnlyHint: "回到 DSH 继续",
  });
  assert.ok(html.includes("<code>CODEMAKER_AIGW_APP_ID</code>"));
  assert.ok(html.includes("feature_branch"));
  assert.ok(!html.includes("<em>"));
  assert.ok(html.includes("@media (prefers-color-scheme: dark)"));
  assert.ok(!html.includes("/reply?id="), "readOnly dialog should not depend on /reply callback");
});

test("escapeHtml escapes quotes and angle brackets", () => {
  assert.equal(escapeHtml('<a href="x">&</a>'), "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
});
