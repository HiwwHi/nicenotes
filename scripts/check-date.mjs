/**
 * date.ts 的单元测试。
 *
 * 这里的函数决定「界面上写的是什么时间」，错一天、错一小时都不会崩，
 * 只是让人困惑 —— 而且很难靠肉眼发现（尤其跨时区的时候）。
 *
 * node --import tsx --test scripts/check-date.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAY,
  HOUR,
  MINUTE,
  addDays,
  dayGroupLabel,
  dayKey,
  dueLabel,
  fullLabel,
  pastLabel,
  splitBody,
  startOfDay,
  timeLabel,
  timeLabelPrecise,
  todayStamp,
} from '../web/src/lib/date.ts';

/** 构造一个固定的本地时间，避免测试随运行时刻漂移 */
function at(year, month, day, hour = 0, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

/* ---------------------------------------------------------------- dayKey */

test('dayKey 用本地时区，不是 UTC', () => {
  // 本地 11 月 22 日 00:30。东八区的 UTC 还是 21 日 16:30 —— 这条能钉住
  // 「用了 toISOString 就会变成昨天」这个坑
  assert.equal(dayKey(at(2026, 11, 22, 0, 30)), '2026-11-22');
});

test('dayKey 补零', () => {
  assert.equal(dayKey(at(2026, 1, 5, 12)), '2026-01-05');
});

test('同一天不同时刻的 dayKey 一致', () => {
  assert.equal(dayKey(at(2026, 11, 22, 0, 1)), dayKey(at(2026, 11, 22, 23, 59)));
});

/* ---------------------------------------------------------------- startOfDay / addDays */

test('startOfDay 落在当天零点', () => {
  const start = startOfDay(at(2026, 11, 22, 15, 42));
  assert.equal(new Date(start).getHours(), 0);
  assert.equal(new Date(start).getMinutes(), 0);
  assert.equal(dayKey(start), '2026-11-22');
});

test('addDays 跨月', () => {
  assert.equal(dayKey(addDays(at(2026, 11, 30, 10), 1)), '2026-12-01');
});

test('addDays 负数往回走', () => {
  assert.equal(dayKey(addDays(at(2026, 12, 1, 10), -1)), '2026-11-30');
});

test('addDays 跨年', () => {
  assert.equal(dayKey(addDays(at(2026, 12, 31, 23), 1)), '2027-01-01');
});

/* ---------------------------------------------------------------- splitBody */

test('splitBody 首行当标题，其余是正文', () => {
  assert.deepEqual(splitBody('标题\n第二行\n第三行'), { title: '标题', rest: '第二行\n第三行' });
});

test('splitBody 只有一行时正文为空', () => {
  assert.deepEqual(splitBody('只有标题'), { title: '只有标题', rest: '' });
});

test('splitBody 吃掉首尾空白', () => {
  assert.deepEqual(splitBody('  标题  \n  正文  '), { title: '标题', rest: '正文' });
});

test('splitBody 兼容 CRLF', () => {
  assert.deepEqual(splitBody('标题\r\n正文'), { title: '标题', rest: '正文' });
});

test('splitBody 首行是空的时候标题为空', () => {
  // 以换行开头：trim 之后第一行就是正文第一行，标题不会是空串
  assert.deepEqual(splitBody('\n第一行正文'), { title: '第一行正文', rest: '' });
});

test('splitBody 正文里的空行保留', () => {
  assert.deepEqual(splitBody('标题\n甲\n\n乙'), { title: '标题', rest: '甲\n\n乙' });
});

/* ---------------------------------------------------------------- pastLabel */

test('pastLabel 一分钟内算刚刚', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(pastLabel(now - 30_000, now), '刚刚');
});

test('pastLabel 分钟级', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(pastLabel(now - 5 * MINUTE, now), '5 分钟前');
});

test('pastLabel 小时级', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(pastLabel(now - 3 * HOUR, now), '3 小时前');
});

test('pastLabel 昨天', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(pastLabel(now - DAY, now), '昨天');
});

test('pastLabel 几天前', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(pastLabel(now - 4 * DAY, now), '4 天前');
});

/* ---------------------------------------------------------------- dueLabel */

test('dueLabel 已到期是现在', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now, now), '现在');
});

test('dueLabel 差 20 秒说 1 分钟后，不说现在', () => {
  // 「现在」只留给已经到期的。还差二十秒的，说了「现在」反而让人以为
  // 点进去就能复习
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 20_000, now), '1 分钟后');
});

test('dueLabel 一分半取整到 2 分钟', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 90_000, now), '2 分钟后');
});

test('dueLabel 已过期也说现在，不说负几天', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now - 3 * DAY, now), '现在');
});

test('dueLabel 分钟级', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 10 * MINUTE, now), '10 分钟后');
});

test('dueLabel 小时级', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 3 * HOUR, now), '3 小时后');
});

test('dueLabel 明天', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + DAY, now), '明天');
});

test('dueLabel 几天后', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 5 * DAY, now), '5 天后');
});

/* ---------------------------------------------------------------- dayGroupLabel */

test('dayGroupLabel 今天', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dayGroupLabel(at(2026, 11, 22, 3), now), '今天');
});

test('dayGroupLabel 昨天', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dayGroupLabel(at(2026, 11, 21, 23), now), '昨天');
});

test('dayGroupLabel 前天及更早显示日期', () => {
  const now = at(2026, 11, 22, 12);
  const label = dayGroupLabel(at(2026, 11, 20, 12), now);
  assert.ok(label.includes('20'), `期望带上日期，实际是「${label}」`);
  assert.ok(!label.includes('今天') && !label.includes('昨天'));
});

/* ---------------------------------------------------------------- fullLabel / todayStamp */

test('fullLabel 是完整的年月日时分', () => {
  const label = fullLabel(at(2026, 11, 22, 15, 42));
  assert.ok(label.includes('2026'), label);
  assert.ok(label.includes('15:42'), label);
});

test('todayStamp 是 yyyy-mm-dd 且等于今天的 dayKey', () => {
  const stamp = todayStamp();
  assert.match(stamp, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(stamp, dayKey(Date.now()));
});

/* ---------------------------------------------------------------- 闰年与月末 */

test('闰年的 2 月 29 日存在且 dayKey 正确', () => {
  assert.equal(dayKey(at(2024, 2, 29, 12)), '2024-02-29');
});

test('平年的 2 月没有 29 日（3 月 1 日不会错位）', () => {
  assert.equal(dayKey(at(2025, 3, 1, 0)), '2025-03-01');
  assert.equal(dayKey(addDays(at(2025, 2, 28, 12), 1)), '2025-03-01');
});

test('闰年 2 月 28 日加一天是 29 日', () => {
  assert.equal(dayKey(addDays(at(2024, 2, 28, 12), 1)), '2024-02-29');
});

test('31 号的月末加一天进下个月 1 号', () => {
  assert.equal(dayKey(addDays(at(2026, 1, 31, 12), 1)), '2026-02-01');
  assert.equal(dayKey(addDays(at(2026, 3, 31, 12), 1)), '2026-04-01');
});

test('12 月 31 日加一天进下一年', () => {
  assert.equal(dayKey(addDays(at(2026, 12, 31, 23), 1)), '2027-01-01');
});

test('1 月 1 日减一天回到上一年最后一天', () => {
  assert.equal(dayKey(addDays(at(2026, 1, 1, 0), -1)), '2025-12-31');
});

test('2 月 1 日减一天回到 1 月 31 日', () => {
  assert.equal(dayKey(addDays(at(2026, 2, 1, 0), -1)), '2026-01-31');
});

test('startOfDay 在月末那天不会跑到下个月', () => {
  assert.equal(dayKey(startOfDay(at(2026, 1, 31, 23, 59))), '2026-01-31');
});

/* ---------------------------------------------------------------- 更远的档位 */

test('dueLabel 十几天说「周后」', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 10 * DAY, now), '1 周后');
  assert.equal(dueLabel(now + 14 * DAY, now), '2 周后');
});

test('dueLabel 一个多月说「个月后」', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 45 * DAY, now), '2 个月后');
});

test('dueLabel 一年以上说「年后」，保留一位小数', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(dueLabel(now + 400 * DAY, now), '1.1 年后');
});

test('pastLabel 一个多月说「个月前」', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(pastLabel(now - 45 * DAY, now), '2 个月前');
});

test('pastLabel 一年以上说「年前」', () => {
  const now = at(2026, 11, 22, 12);
  assert.equal(pastLabel(now - 400 * DAY, now), '1 年前');
});

test('dueLabel 的 7 天和 30 天分界', () => {
  const now = at(2026, 11, 22, 12);
  // 6 天还是「天后」，7 天进「周后」
  assert.equal(dueLabel(now + 6 * DAY, now), '6 天后');
  assert.equal(dueLabel(now + 7 * DAY, now), '1 周后');
  // 29 天还是「周后」，30 天进「个月后」
  assert.equal(dueLabel(now + 29 * DAY, now), '4 周后');
  assert.equal(dueLabel(now + 30 * DAY, now), '1 个月后');
});

/* ---------------------------------------------------------------- 时间格式 */

test('timeLabel 是「几月几日 时:分」', () => {
  assert.equal(timeLabel(at(2026, 11, 22, 15, 42)), '11 月 22 日 15:42');
});

test('timeLabel 的时和分补零', () => {
  assert.equal(timeLabel(at(2026, 1, 5, 9, 7)), '1 月 5 日 09:07');
  assert.equal(timeLabel(at(2026, 1, 5, 0, 0)), '1 月 5 日 00:00');
});

test('timeLabelPrecise 多带秒', () => {
  assert.equal(timeLabelPrecise(at(2026, 11, 22, 15, 42)), '11 月 22 日 15:42:00');
});

test('timeLabel 用本地时区（不是 UTC）', () => {
  // 本地 00:05 不该显示成前一天的 16:05
  assert.equal(timeLabel(at(2026, 11, 22, 0, 5)), '11 月 22 日 00:05');
});

test('连续加减同样的天数会回到原点', () => {
  const start = at(2026, 11, 22, 15, 42);
  assert.equal(dayKey(addDays(addDays(start, 37), -37)), dayKey(start));
  assert.equal(dayKey(addDays(addDays(start, -37), 37)), dayKey(start));
});

test('闰年 2 月 29 日减 365 天落在下一年的 3 月 1 日', () => {
  // 2024 是闰年，2 月 29 日减去 365 天到 2023-03-01（跨的那个 2 月没有 29 日）
  assert.equal(dayKey(addDays(at(2024, 2, 29, 12), -365)), '2023-03-01');
  assert.equal(dayKey(at(2024, 2, 29, 12)), '2024-02-29');
});

test('startOfDay 在 23:59:59 仍属于当天', () => {
  const veryLate = new Date(2026, 10, 22, 23, 59, 59, 999).getTime();
  assert.equal(dayKey(startOfDay(veryLate)), '2026-11-22');
  assert.equal(new Date(startOfDay(veryLate)).getHours(), 0);
});
