import test from 'node:test';
import assert from 'node:assert/strict';
import { DENIED, POSTED, boot, one, postNormally, sleep } from './helpers/fake-chrome.mjs';

test('antrean: posting ke semua grup tepat satu kali', async () => {
  const env = await boot({ onPage: postNormally });
  await env.start(one(['AAA', 'BBB']));
  await env.finished();
  assert.deepEqual(env.posts.map((p) => p.page), ['AAA', 'BBB']);
  assert.equal(env.statuses(), 'AAA=posted BBB=posted');
  assert.equal(env.store.postHistory.length, 2);
  assert.equal(env.notices.length, 1);
});

test('Hentikan saat halaman masih dimuat: tidak ada yang terkirim', async () => {
  const env = await boot({ onPage: postNormally, navMs: 3000 });
  await env.start(one(['AAA']));
  await sleep(1500);
  await env.send({ type: 'STOP_JOB' });
  await sleep(12000);
  assert.deepEqual(env.posts, []);
  assert.equal(env.job().status, 'stopped');
  assert.equal(env.statuses(), 'AAA=skipped');
});

test('Hentikan saat form sedang diisi: tombol Posting tidak jadi diklik', async () => {
  const env = await boot({ onPage: async (ctx) => { await sleep(3000); return postNormally(ctx); } });
  await env.start(one(['AAA', 'BBB']));
  await env.until(() => env.runs === 1);
  await env.send({ type: 'STOP_JOB' });
  await sleep(10000);
  assert.deepEqual(env.posts, []);
  assert.equal(env.job().status, 'stopped');
});

test('Hentikan setelah Posting diklik: hasil sebenarnya tetap tercatat', async () => {
  const env = await boot({ onPage: async (ctx) => { await ctx.submit(); await sleep(3000); return POSTED; } });
  await env.start(one(['AAA', 'BBB']));
  await env.until(() => env.posts.length === 1);
  await env.send({ type: 'STOP_JOB' });
  await sleep(6000);
  assert.equal(env.job().status, 'stopped');
  assert.equal(env.statuses(), 'AAA=posted BBB=skipped');
  assert.equal(env.posts.length, 1);
});

test('Lewati: hasil tidak pernah tercatat ke grup berikutnya', async () => {
  // Skipped before the click: AAA is not posted, BBB is
  let env = await boot({ onPage: async (ctx) => { await sleep(2000); return postNormally(ctx); } });
  await env.start(one(['AAA', 'BBB']));
  await env.until(() => env.runs === 1);
  await env.send({ type: 'SKIP_CURRENT' });
  await env.finished();
  assert.deepEqual(env.posts.map((p) => p.page), ['BBB']);
  assert.equal(env.statuses(), 'AAA=skipped BBB=posted');

  // Skipped after the click: both were really posted
  env = await boot({ onPage: async (ctx) => { await ctx.submit(); await sleep(2000); return POSTED; } });
  await env.start(one(['AAA', 'BBB']));
  await env.until(() => env.posts.length === 1);
  await env.send({ type: 'SKIP_CURRENT' });
  await env.finished();
  assert.deepEqual(env.posts.map((p) => p.page), ['AAA', 'BBB']);
  assert.equal(env.statuses(), 'AAA=posted BBB=posted');
});

test('Lewati saat jeda tidak memotong jeda aman', async () => {
  const env = await boot({ onPage: postNormally });
  await env.start(one(['AAA', 'BBB', 'CCC']), { minDelaySec: 60, maxDelaySec: 60 });
  await env.until(() => env.job().status === 'waiting_delay');
  const { nextRunAt } = env.job();
  await env.send({ type: 'SKIP_CURRENT' });
  assert.equal(env.job().status, 'waiting_delay');
  assert.equal(env.job().nextRunAt, nextRunAt);
  await env.send({ type: 'PAUSE_JOB' });
  await env.send({ type: 'RESUME_JOB' });
  assert.equal(env.job().nextRunAt, nextRunAt);
  await env.finished();
  assert.equal(env.statuses(), 'AAA=posted BBB=skipped CCC=posted');
});

test('Hentikan lalu mulai baru: hasil lama tidak masuk ke antrean baru', async () => {
  const env = await boot({ onPage: async (ctx) => { const ok = await ctx.submit(); await sleep(4000); return ok ? POSTED : DENIED; } });
  await env.start(one(['AAA'], 'LAMA'));
  await env.until(() => env.posts.length === 1);
  await env.send({ type: 'STOP_JOB' });
  assert.equal((await env.start(one(['BBB'], 'BARU'))).ok, true);
  await env.finished();
  assert.deepEqual(env.posts.map((p) => `${p.page}:${p.text}`), ['AAA:LAMA', 'BBB:BARU']);
  assert.equal(env.statuses(), 'BBB=posted');
  assert.equal(env.store.groups[0].lastStatus, 'posted');
});

test('antrean baru ditolak selama antrean lain masih aktif', async () => {
  const env = await boot({ onPage: postNormally });
  await env.start(one(['AAA', 'BBB']));
  assert.equal((await env.start(one(['CCC']))).ok, false);
  await env.finished();
  assert.equal(env.posts.length, 2);
});
