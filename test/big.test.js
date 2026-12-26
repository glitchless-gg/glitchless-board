import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boardStatus, scanProject, loadConfig } from '../src/index.js';
import { cleanUp, scratch, serve } from './helpers.js';

after(cleanUp);

const put = (...parts) => {
  const file = path.join(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
};
const configure = (dir, config) => fs.writeFileSync(path.join(dir, 'glitchless.board.json'), JSON.stringify({ sections: [{ title: 'Art', kind: 'pictures', folder: 'art' }], ...config }));
const ids = (state) => state.sections.flatMap((s) => s.items.map((it) => it.id));
const post = (board, args) =>
  board.call('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_post', arguments: args } }) }).then((r) => {
    const { result } = r.json();
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  });

test('a run of frames is one item, an ignored folder is left out, and both are counted', async () => {
  const dir = scratch('big');
  for (let i = 1; i <= 30; i++) put(dir, 'art/shot', `frame_${String(i).padStart(4, '0')}.png`);
  for (let i = 0; i < 30; i++) put(dir, 'art/captures', `at-${1700000000 + i * i * 7}.png`); // times, not frames
  for (const n of [1, 2, 10]) put(dir, 'art', `knight_take${n}.png`);
  for (let i = 0; i < 4; i++) put(dir, 'art/tmp/deep', `wip_${i}.png`);
  put(dir, 'art/node_modules/pkg/logo.png');
  configure(dir, { frames: 24, ignore: ['tmp'] });
  const { sections } = scanProject(loadConfig(dir));
  const [art] = sections;
  assert.deepEqual(art.left, { frames: 30, runs: 1, ignored: 4, over: 0 });
  assert.equal(art.items.length, 34);
  const run = art.items.find((it) => it.frames);
  assert.equal(run.id, 'Art/shot/frame_####.png');
  assert.equal(run.name, 'shot/frame_0001 to 0030 (30 frames)');
  assert.deepEqual(art.items.filter((it) => /knight/.test(it.id)).map((it) => it.name), ['knight_take1', 'knight_take2', 'knight_take10']);
});

test('what was marked or posted stays on the board under the same id, whatever would leave it out', async () => {
  const dir = scratch('big');
  for (let i = 1; i <= 30; i++) put(dir, 'art/shot', `frame_${i}.png`);
  put(dir, 'art/tmp/idea.png');
  put(dir, 'art/tmp/other.png');
  configure(dir, { frames: false });
  const board = await serve(dir);
  try {
    assert.equal((await board.call('/api/state')).json().sections[0].items.length, 32);
    await board.verdict({ item: 'Art/shot/frame_7.png', v: 'redo', note: 'the hand is wrong' });
    await board.verdict({ item: 'Art/tmp/idea.png', v: null, note: 'warmer' });

    // The settings change while the board runs: the next look uses them.
    configure(dir, { frames: 24, ignore: ['tmp'] });
    const state = (await board.call('/api/state')).json();
    assert.deepEqual(ids(state).sort(), ['Art/shot/frame_####.png', 'Art/shot/frame_7.png', 'Art/tmp/idea.png']);
    assert.equal(state.marks['Art/shot/frame_7.png'].note, 'the hand is wrong');
    assert.deepEqual(state.left, [{ section: 'Art', frames: 30, runs: 1, ignored: 1, over: 0 }]);

    // A frame that was grouped keeps the id it always had when it is posted, and its file is take 1.
    const posted = await post(board, { title: 'Best frame', files: ['art/shot/frame_9.png'], by: 'codex' });
    assert.deepEqual([posted.posted, posted.take], ['Art/shot/frame_9.png', 2]);
    const redone = await post(board, { title: 'New hand', files: ['art/tmp/other.png'], by: 'codex', item: 'Art/shot/frame_7.png' });
    assert.equal(redone.take, 2);
    // A file made a moment ago is known at once.
    put(dir, 'art/new.png');
    assert.equal((await post(board, { title: 'New', files: ['art/new.png'], by: 'codex' })).posted, 'Art/new.png');

    // A half-written file changes nothing but says so.
    fs.writeFileSync(path.join(dir, 'glitchless.board.json'), '{ "sections": [');
    const broken = (await board.call('/api/state')).json();
    assert.equal(broken.sections.length, state.sections.length + 1);
    assert.match(broken.problems[0], /last good settings/);
  } finally {
    await board.close();
  }
  // Started again, it reads the same record and holds the same items.
  const again = await serve(dir).catch((err) => err);
  assert.match(String(again), /not valid JSON/);
  configure(dir, { frames: 24, ignore: ['tmp'] });
  const next = await serve(dir);
  try {
    const list = ids((await next.call('/api/state')).json());
    for (const id of ['Art/shot/frame_7.png', 'Art/shot/frame_9.png', 'Art/tmp/idea.png', 'Art/new.png']) assert.ok(list.includes(id), id);
  } finally {
    await next.close();
  }
});

test('a long section comes with its newest items, and the rest is counted and can be asked for', async () => {
  const dir = scratch('big');
  const name = (i) => `${'abcdefghijklmnopqrstuvwxyz'[i % 26]}${'abcdefghij'[Math.floor(i / 26)]}_prop.png`;
  for (let i = 0; i < 130; i++) {
    put(dir, 'art', name(i));
    fs.utimesSync(path.join(dir, 'art', name(i)), i, i);
  }
  configure(dir);
  const board = await serve(dir);
  try {
    const [art] = (await board.call('/api/state')).json().sections;
    assert.equal(art.items.length, 100);
    assert.deepEqual(art.rest, { waiting: 30, keep: 0, redo: 0 });
    assert.ok(art.items.some((it) => it.id === `Art/${name(129)}`));
    assert.equal(art.items.some((it) => it.id === `Art/${name(0)}`), false);
    await board.verdict({ item: `Art/${name(0)}`, v: 'keep' }); // not sent to the page, and still there
    const more = (await board.call(`/api/state?show=${encodeURIComponent('{"Art":200}')}`)).json().sections[0];
    assert.equal(more.items.length, 130);
    const status = await boardStatus(board.port);
    assert.deepEqual([status.items, status.waiting, status.keep], [130, 129, 1]);
    assert.equal((await board.call('/api/state?show={')).status, 400);
  } finally {
    await board.close();
  }
});
