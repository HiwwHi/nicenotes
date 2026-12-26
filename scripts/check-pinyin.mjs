/**
 * pinyin.ts 的单元测试。
 *
 * 拼音首字母是「脑子里先出现读音、手上打出来是字母」时的唯一出路。
 * 它错了不会崩，只会让搜索突然少了一大片结果 —— 而且用户会以为是库里的
 * 数据有问题。
 *
 * node --import tsx --test scripts/check-pinyin.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { initialsOf, looksLikeInitials } from '../web/src/lib/pinyin.ts';

/* ---------------------------------------------------------------- initialsOf */

test('以太网 → ytw', () => {
  assert.equal(initialsOf('以太网'), 'ytw');
});

test('只取汉字，英文和数字和标点都丢掉', () => {
  assert.equal(initialsOf('probe 慢，先怀疑'), 'mxhy');
  assert.equal(initialsOf('0x4A 寄存器'), 'jcq');
});

test('不插分隔符（跨词连起来是有意的）', () => {
  assert.equal(initialsOf('设备 树'), 'sbs');
});

test('空串得到空串', () => {
  assert.equal(initialsOf(''), '');
});

test('纯英文得到空串', () => {
  assert.equal(initialsOf('hello world'), '');
});

test('表里没有的字就跳过，不抛错', () => {
  // 生僻字不该让整段的首字母算不出来
  assert.doesNotThrow(() => initialsOf('𠮷以太网'));
  assert.equal(initialsOf('𠮷以太网'), 'ytw');
});

test('多音字取表里那个（不是错，是取舍）', () => {
  // 「重」在表里是 z（重启）；只要输出是单个字母就算对
  const out = initialsOf('重启');
  assert.equal(out.length, 2);
  assert.match(out, /^[a-z]{2}$/);
});

test('长的技术词也能压成首字母', () => {
  assert.equal(initialsOf('设备树解析'), 'sbsjx');
});

/* ---------------------------------------------------------------- looksLikeInitials */

test('两个以上纯小写字母算缩写', () => {
  assert.equal(looksLikeInitials('ytw'), true);
  assert.equal(looksLikeInitials('mxhy'), true);
});

test('单个字母不算', () => {
  assert.equal(looksLikeInitials('y'), false);
});

test('带数字或符号的不算', () => {
  assert.equal(looksLikeInitials('ytw2'), false);
  assert.equal(looksLikeInitials('y-tw'), false);
  assert.equal(looksLikeInitials('ytw '), false);
});

test('大写不算（调用方会先小写）', () => {
  assert.equal(looksLikeInitials('YTW'), false);
});

test('超过 12 个字母不算', () => {
  assert.equal(looksLikeInitials('a'.repeat(12)), true);
  assert.equal(looksLikeInitials('a'.repeat(13)), false);
});

test('空串不算', () => {
  assert.equal(looksLikeInitials(''), false);
});

test('长中文句子压成首字母', () => {
  assert.equal(initialsOf('设备树 reg 区间重叠，编译器不报'), 'sbsqjzdbyqbb');
});

test('大写字母不影响汉字首字母', () => {
  assert.equal(initialsOf('EPROBE_DEFER 是依赖没就绪'), 'sylmjx');
});

test('纯标点或数字得到空串', () => {
  assert.equal(initialsOf('--- 0x4A / ...'), '');
});

test('首字母对同一句话稳定（不随调用次数变化）', () => {
  const text = '以太网 phy 自协商失败';
  const first = initialsOf(text);
  for (let i = 0; i < 20; i += 1) assert.equal(initialsOf(text), first);
});
