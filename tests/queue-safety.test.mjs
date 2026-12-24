import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, one, postNormally, groupUrl } from "./helpers/fake-chrome.mjs";

test('halaman macet: grup sebelumnya tidak diposting dua kali', async () => {
  const env = await boot({ onPage: async (ctx) => { env.stuck = true; return postNormally(ctx); } });
  await env.start(one(['AAA', 'BBB']));
  await env.finished();
  assert.deepEqual(env.posts.map((p) => p.page), ['AAA']);
  assert.equal(env.statuses(), 'AAA=posted BBB=failed');
});

test('redirect ID grup ke slug tetap diterima, halaman beranda ditolak', async () => {
  const env = await boot({ onPage: postNormally });
  env.redirects = {
    [groupUrl('AAA')]: groupUrl('nama-a'),
    [groupUrl('BBB')]: groupUrl('nama-b'),
    [groupUrl('CCC')]: 'https://www.facebook.com/',
  };
  await env.start(one(['AAA', 'BBB', 'CCC']));
  await env.finished();
  assert.deepEqual(env.posts.map((p) => p.page), ['nama-a', 'nama-b']);
  assert.equal(env.statuses(), 'AAA=posted BBB=posted CCC=failed');
});

test('halaman reload: diulang hanya jika Posting belum diklik', async () => {
  const lost = () => { throw new Error('Frame with ID 0 was removed.'); };
  let env = await boot({ onPage: async (ctx) => { await ctx.submit(); lost(); } });
  await env.start(one(['AAA']));
  await env.finished();
  assert.equal(env.posts.length, 1);
  assert.equal(env.statuses(), 'AAA=unconfirmed');

  env = await boot({ onPage: async (ctx) => (ctx.run === 1 ? lost() : postNormally(ctx)) });
  await env.start(one(['AAA']));
  await env.finished();
  assert.equal(env.runs, 2);
  assert.equal(env.posts.length, 1);
  assert.equal(env.statuses(), 'AAA=posted');
});

test('foto dikunci saat antrean dimulai', async () => {
  const env = await boot({
    draft: [{ name: 'a.png' }],
    onPage: (ctx) => { env.draft = [{ name: 'b.png' }]; return postNormally(ctx); },
  });
  await env.start(one(['AAA', 'BBB']));
  await env.finished();
  assert.deepEqual(env.posts.map((p) => p.img), ['a.png', 'a.png']);
});

test('checkpoint sebelum kirim bisa dilanjutkan, sesudah kirim tidak diulang', async () => {
  const blocked = { ok: false, code: 'RATE_LIMITED', message: 'dibatasi' };
  let env = await boot({ onPage: async (ctx) => (ctx.run === 1 ? blocked : postNormally(ctx)) });
  await env.start(one(['AAA']));
  await env.until(() => env.job().status === 'paused');
  assert.equal(env.statuses(), 'AAA=pending');
  await env.send({ type: 'RESUME_JOB' });
  await env.finished();
  assert.equal(env.posts.length, 1);

  env = await boot({ onPage: async (ctx) => { await ctx.submit(); return blocked; } });
  await env.start(one(['AAA']));
  await env.until(() => env.job().status === 'paused');
  assert.equal(env.statuses(), 'AAA=unconfirmed');
  await env.send({ type: 'RESUME_JOB' });
  await env.finished();
  assert.equal(env.posts.length, 1);
});
