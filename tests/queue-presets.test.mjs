import test from 'node:test';
import assert from 'node:assert/strict';
import { PAGE, boot, groupUrl, one, postNormally } from './helpers/fake-chrome.mjs';

test('preset beruntun: tiap preset memakai teks, komentar, foto, dan grupnya sendiri', async () => {
  const comments = [];
  const env = await boot({
    draft: [{ name: 'draf.png' }],
    campaignMedia: { c2: [{ name: 'dua.png' }] },
    onPage: (ctx) => { comments.push(ctx.payload.firstComment); return postNormally(ctx); },
  });
  await env.start([
    { name: 'Satu', templateText: 'SATU', groupIds: ['AAA', 'BBB'] },
    { name: 'Dua', campaignId: 'c2', templateText: 'DUA', firstCommentText: 'WA', groupIds: ['BBB', 'CCC'] },
  ]);
  await env.finished();
  assert.deepEqual(env.posts, [
    { page: 'AAA', text: 'SATU', img: 'draf.png' },
    { page: 'BBB', text: 'SATU', img: 'draf.png' },
    { page: 'BBB', text: 'DUA', img: 'dua.png' },
    { page: 'CCC', text: 'DUA', img: 'dua.png' },
  ]);
  assert.deepEqual(comments, ['', '', 'WA', 'WA']);
});

test('tombol Preset Berikutnya melompati sisa grup preset sekarang', async () => {
  const env = await boot({ onPage: postNormally });
  await env.start([
    { name: 'Satu', templateText: 'SATU', groupIds: ['AAA', 'BBB', 'CCC'] },
    { name: 'Dua', campaignId: 'c2', templateText: 'DUA', groupIds: ['AAA'] },
  ], { minDelaySec: 20, maxDelaySec: 20 });
  await env.until(() => env.job().status === 'waiting_delay');
  await env.send({ type: 'SKIP_PRESET' });
  await env.finished();
  assert.deepEqual(env.posts.map((p) => p.text), ['SATU', 'DUA']);
  assert.equal(env.statuses(), 'AAA=posted BBB=skipped CCC=skipped AAA=posted');
});

test('batas harian menjeda antrean; uji coba tidak dihitung', async () => {
  let env = await boot({ onPage: postNormally });
  env.store.settings = { settingsVersion: 2, dailyLimit: 1 };
  await env.start(one(['AAA', 'BBB']));
  await env.until(() => env.job().status === 'paused');
  assert.equal(env.posts.length, 1);
  assert.match(env.job().pauseReason, /Batas harian 1/);
  env.store.settings.dailyLimit = 5;
  await env.send({ type: 'RESUME_JOB' });
  await env.finished();
  assert.equal(env.posts.length, 2);

  env = await boot({ onPage: async () => ({ ok: true, status: 'dry_run', message: 'ok' }) });
  env.store.settings = { settingsVersion: 2, dailyLimit: 1 };
  await env.start(one(['AAA', 'BBB']), { dryRun: true });
  await env.finished();
  assert.equal(env.statuses(), 'AAA=dry_run BBB=dry_run');
  assert.equal(env.store.postHistory, undefined);
});

test('halaman web hanya boleh meminta izin kirim', async () => {
  const env = await boot({ onPage: postNormally });
  assert.equal((await env.send({ type: 'START_JOB', presets: one(['AAA']) }, PAGE)).ok, false);
  assert.equal((await env.send({ type: 'CONFIRM_SUBMIT', jobId: 'x', index: 0, runId: 'x' }, PAGE)).allow, false);
  assert.equal(env.job(), undefined);
});

test('batas harian dimatikan: antrean tidak pernah dijeda karena jumlah postingan', async () => {
  const env = await boot({ onPage: postNormally });
  env.store.settings = { settingsVersion: 2, dailyLimit: 0 };
  env.store.postHistory = Array.from({ length: 50 }, () => ({ t: Date.now(), groupId: 'x' }));
  await env.start(one(['AAA', 'BBB']));
  await env.finished();
  assert.equal(env.statuses(), 'AAA=posted BBB=posted');
});

test('preset berikutnya tetap terkirim ke grup yang sama walau link grup dialihkan Facebook', async () => {
  const env = await boot({ onPage: postNormally });
  env.redirects = { [groupUrl('AAA')]: groupUrl('nama-a') };
  await env.start([...one(['AAA'], 'SATU'), ...one(['AAA'], 'DUA'), ...one(['BBB', 'AAA'], 'TIGA')]);
  await env.finished();
  assert.deepEqual(env.posts.map((p) => `${p.page}:${p.text}`), ['nama-a:SATU', 'nama-a:DUA', 'BBB:TIGA', 'nama-a:TIGA']);
});

test('Chrome mematikan ekstensi saat jeda antar preset: preset berikutnya tetap jalan', async () => {
  const before = await boot({ onPage: postNormally });
  await before.start([...one(['AAA'], 'SATU'), ...one(['BBB'], 'DUA')], { minDelaySec: 60, maxDelaySec: 60 });
  await before.until(() => before.job().status === 'waiting_delay');
  const store = structuredClone(before.store);
  await before.send({ type: 'STOP_JOB' });

  store.job.nextRunAt = Date.now() - 1;
  const after = await boot({ onPage: postNormally, store, savedMedia: before.savedMedia });
  await after.finished();
  assert.deepEqual(after.posts.map((p) => p.text), ['DUA']);
});

test('preset yang fotonya hilang tidak diposting tanpa foto', async () => {
  const env = await boot({ onPage: postNormally });
  const res = await env.start([
    ...one(['AAA']),
    { name: 'Dua', campaignId: 'hilang', imageCount: 2, templateText: 'DUA', groupIds: ['BBB'] },
  ]);
  assert.equal(res.ok, false);
  assert.match(res.message, /Foto pada preset "Dua"/);
});
