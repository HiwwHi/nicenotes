/**
 * syntax.ts 的单元测试。
 *
 * 这是「代码笔记看起来像不像代码」的那一层。切错不会崩，只会让一段 log
 * 的某个词莫名变色 —— 而且规则是逐位置试的，错一位后面全歪。
 *
 * 需要钉住的不只是「切对了」，还有两条不变量：
 *   1. 所有 token 拼起来 === 原文（一个字都不能丢、不能重）
 *   2. 不抛错（任何输入，包括未闭合的引号）
 *
 * node --import tsx --test scripts/check-syntax.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { highlightCode } from '../web/src/lib/syntax.ts';

const kinds = (tokens) => tokens.map((t) => t.kind);

test('token 拼起来必须等于原文', () => {
  const samples = [
    ['# 注释\nls -la\n', 'shell'],
    ['int main(void) { return 0; } // x', 'c'],
    ['{"a": 1, "b": [2, 3]}', 'json'],
    ['/** dts */ status = "okay";', 'dts'],
    ['print("hi")  # python', 'python'],
    ['all:\n\tmake -j4', 'make'],
    ['随便一段没有语言标记的文本', ''],
    ['', 'shell'],
  ];
  for (const [code, lang] of samples) {
    const out = highlightCode(code, lang);
    assert.equal(out.map((t) => t.text).join(''), code, `拼回去和原文不一致（${lang || '无语言'}）`);
  }
});

test('空代码得到空 token 列表', () => {
  assert.deepEqual(highlightCode('', 'shell'), []);
});

test('shell 注释被认出来', () => {
  const out = highlightCode('# 这是注释', 'shell');
  assert.deepEqual(kinds(out), ['comment']);
  assert.equal(out[0].text, '# 这是注释');
});

test('字符串里的井号不当注释', () => {
  // 注释规则排在字符串前面，但字符串本身先被识别时，里面的 # 不该被切走
  const out = highlightCode('echo "a # b"', 'shell');
  const stringToken = out.find((t) => t.kind === 'string');
  assert.ok(stringToken, '没认出字符串');
  assert.equal(stringToken.text, '"a # b"');
});

test('数字被认出来', () => {
  const out = highlightCode('size = 4096', 'c');
  assert.ok(out.some((t) => t.kind === 'number' && t.text === '4096'));
});

test('未闭合的引号不抛错，剩下的原样保留', () => {
  assert.doesNotThrow(() => highlightCode('echo "没闭合', 'shell'));
  const out = highlightCode('echo "没闭合', 'shell');
  assert.equal(out.map((t) => t.text).join(''), 'echo "没闭合');
});

test('未知语言退回通用规则，不抛错', () => {
  assert.doesNotThrow(() => highlightCode('x = 1 # note', 'klingon'));
  const out = highlightCode('x = 1 # note', 'klingon');
  assert.equal(out.map((t) => t.text).join(''), 'x = 1 # note');
});

test('json 里的键和值都能切出来', () => {
  const out = highlightCode('{"key": "value", "n": 42}', 'json');
  const join = out.map((t) => t.text).join('');
  assert.equal(join, '{"key": "value", "n": 42}');
  assert.ok(out.some((t) => t.kind === 'string'));
  assert.ok(out.some((t) => t.kind === 'number'));
});

test('纯空白不会产出 token（或者只产出 plain）', () => {
  const out = highlightCode('   \n\t\n', 'shell');
  assert.ok(out.every((t) => t.kind === 'plain'));
});

test('中文注释里的字不被当成关键字', () => {
  const out = highlightCode('// 这里的 if 不是关键字', 'c');
  assert.deepEqual(kinds(out), ['comment']);
});

test('C 风格块注释里的关键字不单独着色', () => {
  const out = highlightCode('/* if return */ int x;', 'c');
  const comment = out.find((t) => t.kind === 'comment');
  assert.ok(comment, '没认出块注释');
  assert.ok(comment.text.includes('if return'));
});

test('python 的井号注释', () => {
  const out = highlightCode('print(1)  # 注释', 'python');
  assert.ok(out.some((t) => t.kind === 'comment' && t.text.includes('注释')));
});

test('dts 里的字符串整体着色', () => {
  const out = highlightCode('status = "okay";', 'dts');
  assert.ok(out.some((t) => t.kind === 'string' && t.text === '"okay"'));
});

test('长代码块不抛错，且拼回去等于原文', () => {
  const code = 'int main() {\n' + '  printf("x = %d\\n", 1); // 注释\n'.repeat(50) + '  return 0;\n}';
  const out = highlightCode(code, 'c');
  assert.equal(out.map((t) => t.text).join(''), code);
});
