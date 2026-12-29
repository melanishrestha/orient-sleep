import { test } from 'node:test';
import assert from 'node:assert/strict';
import { question, result, discount, LABELS, PRICE } from '../public/quiz.js';

const options = [0, 1, 2, 3];

test('six steps each have four choices, and Q2 branches into four distinct questions', () => {
  assert.equal(LABELS.length, 6);
  for (let i = 0; i < 6; i++) {
    const keys = new Set();
    for (const first of options) {
      const step = question(i, [first]);
      assert.ok(step.title.endsWith('?'));
      assert.equal(step.options.length, 4);
      assert.equal(new Set(step.options).size, 4);
      keys.add(step.key);
    }
    assert.equal(keys.size, i === 1 ? 4 : 1);
  }
  assert.throws(() => question(6, []), RangeError);
  assert.throws(() => result([]), RangeError);
});

test('all 4,096 paths keep commercial preferences separate from sleep information', () => {
  assert.equal(PRICE, 25);
  const titles = new Set();
  const expectedDiscount = [[6,6,6,6], [2,2,4,4], [2,2,4,4], [2,2,4,4]];
  for (const first of options) for (const second of options)
  for (const frequency of options) for (const tried of options) {
    const sleep = [first, second, frequency, tried];
    const report = result(sleep);
    titles.add(report.title);
    for (const key of ['title', 'tip', 'advisor', 'summary']) assert.ok(report[key].trim());
    assert.ok(report.advisor.endsWith('?'));
    for (const barrier of options) for (const timing of options) {
      const full = [...sleep, barrier, timing];
      assert.deepEqual(result(full), report);
      assert.equal(discount(full), expectedDiscount[barrier][timing]);
    }
  }
  assert.equal(titles.size, 16);
});
