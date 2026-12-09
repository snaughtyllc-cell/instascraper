const { test } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

async function withScheduler(stubs, run) {
  const original = Module._load;
  const schedulerPath = require.resolve('./scheduler');
  Module._load = function (request, parent, isMain) {
    if (Object.hasOwn(stubs, request)) return stubs[request];
    return original.apply(this, arguments);
  };
  delete require.cache[schedulerPath];
  try { await run(require('./scheduler')); }
  finally {
    Module._load = original;
    delete require.cache[schedulerPath];
  }
}

for (const failBackfill of [false, true]) {
  test(`video sweep runs compatibility backfill before sorting${failBackfill ? ' and isolates backfill failure' : ''}`, async t => {
    const calls = [];
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    await withScheduler({
      './db': { query: async () => ({ rows: [] }) },
      './videos': { sweepVideos: async opts => {
        assert.deepStrictEqual(opts, { batchLimit: 100 });
        calls.push('sweep');
        return { cached: 1, expired: 2, skipped: 3, errored: 4 };
      } },
      './video-backfill': { backfillPlayableVideos: async opts => {
        assert.deepStrictEqual(opts, { limit: 25 });
        calls.push('backfill');
        if (failBackfill) throw new Error('conversion failed');
      } },
      './sort-runner': { runAutoSort: async () => {
        calls.push('sort');
        return {};
      } },
    }, async scheduler => {
      await scheduler.runVideoSweep();
      assert.deepStrictEqual(calls, ['sweep', 'backfill', 'sort']);
      assert.strictEqual(scheduler.getSchedulerStatus().videoSweep.status, 'idle');
      assert.strictEqual(scheduler.getSchedulerStatus().videoSweep.message,
        'Swept: 1 cached, 2 expired, 3 skipped, 4 errored');
    });
    assert.deepStrictEqual(errors, failBackfill
      ? [['[video-compat] backfill_failed:', 'conversion failed']] : []);
  });
}
