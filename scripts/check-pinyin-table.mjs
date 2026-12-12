/**
 * 拼音表本身的检查。
 *
 * 这张表是从 pinyin-pro 一次性生成的快照。生成脚本出问题的话，症状会很
 * 隐蔽：某个字被分到错误的组，打首字母就搜不到它 —— 而人会以为是自己
 * 打错了。
 *
 * node --import tsx --test scripts/check-pinyin-table.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { PINYIN_GROUPS } from '../web/src/lib/pinyin-table.ts';
import { initialsOf } from '../web/src/lib/pinyin.ts';

test('每个组的 key 是单个小写字母', () => {
  for (const key of Object.keys(PINYIN_GROUPS)) {
    assert.match(key, /^[a-z]$/, `组名「${key}」不是单个小写字母`);
  }
});

test('每个组的 value 是非空字符串，且全是汉字', () => {
  for (const [key, chars] of Object.entries(PINYIN_GROUPS)) {
    assert.ok(chars.length > 0, `${key} 组是空的`);
    assert.match(chars, /^[\u4e00-\u9fff]+$/, `${key} 组里混进了非汉字`);
  }
});

test('没有汉字被分到两个组（否则后写的会覆盖前面）', () => {
  const seen = new Map();
  const dupes = [];
  for (const [key, chars] of Object.entries(PINYIN_GROUPS)) {
    for (const ch of chars) {
      if (seen.has(ch)) dupes.push(`${ch}（${seen.get(ch)} 和 ${key}）`);
      else seen.set(ch, key);
    }
  }
  assert.deepEqual(dupes.slice(0, 8), [], `有重复：${dupes.slice(0, 8).join('、')}`);
});

test('覆盖率：至少 3000 个不同的汉字', () => {
  const count = new Set(Object.values(PINYIN_GROUPS).join('')).size;
  assert.ok(count >= 3000, `只有 ${count} 个不同的汉字`);
});

test('常见技术词的首字母都能算出来', () => {
  const cases = {
    以太网: 'ytw',
    寄存器: 'jcq',
    中断: 'zd',
    时钟: 'sz',
    电源: 'dy',
    复位: 'fw',
    // 「调」是多音字，表里存的是 tiáo（调试读 tiáo shì），取 diào 的写法
    // 会搜不到；这是这张表只存一个读音的已知取舍
    调试: 'ts',
    启动: 'qd',
  };
  for (const [word, expected] of Object.entries(cases)) {
    assert.equal(initialsOf(word), expected, `「${word}」的首字母不对`);
  }
});

test('常用字抽查：每个声母都有代表字', () => {
  const samples = {
    啊: 'a', 八: 'b', 擦: 'c', 大: 'd', 二: 'e', 发: 'f', 个: 'g',
    哈: 'h', 及: 'j', 卡: 'k', 了: 'l', 吗: 'm', 你: 'n', 哦: 'o',
    怕: 'p', 去: 'q', 人: 'r', 三: 's', 他: 't', 无: 'w', 小: 'x',
    一: 'y', 在: 'z',
  };
  for (const [ch, letter] of Object.entries(samples)) {
    assert.equal(initialsOf(ch), letter, `「${ch}」应该是 ${letter}`);
  }
});
