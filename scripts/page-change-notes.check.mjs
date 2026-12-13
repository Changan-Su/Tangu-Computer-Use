#!/usr/bin/env node
/**
 * 12-13 反馈的两条模型提示(读 dist/foregroundNote.js,先 `node scripts/build.mjs`):
 *  1) 像素模式点完画面相似、但无障碍树变了(pageChanged)→ 说「多半已生效,画面可能滞后」,不说「看起来一样」;
 *     仍相似时不暗示没生效,先 semantic 观察再按同一个控件。
 *  2) 这次结果没附图、但这个状态有自己的图尺寸 → 明说旧截图的 x / y 不适用。没附图时 imageNote 仍返回空串。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../tangu-plugins/computer-use/dist/foregroundNote.js');
const { executionNote, imageNote, staleCoordinatesNote } = await import(pathToFileURL(dist).href);

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`); }
}
const step = { outcome: 'unknown', delivery: 'pid', policy: 'background', grounding: 'coordinates', verification: 'pixels' };
const pixels = (execution) => ({ pixelsOnly: true, config: { headless: false }, execution });

check('page changed behind a similar picture reads as most likely took effect', () => {
  const note = executionNote(pixels({ outcome: 'unknown', frameChange: 'changed', pageChanged: true, steps: [step] }));
  assert.match(note, /"pageChanged":true/);
  assert.match(note, /page content changed after this input/);
  assert.match(note, /picture may lag/);
  assert.doesNotMatch(note, /look similar/);
});

check('a similar picture without a page change does not imply the input failed', () => {
  const note = executionNote(pixels({ outcome: 'unknown', frameChange: 'similar', steps: [step] }));
  assert.match(note, /look similar/);
  assert.match(note, /does not prove the input had no effect/);
  assert.match(note, /observe_ui in semantic mode/);
  assert.doesNotMatch(note, /pageChanged/);
});

check('a changed picture keeps its existing wording', () => {
  const note = executionNote(pixels({ outcome: 'unknown', frameChange: 'changed', steps: [step] }));
  assert.match(note, /The window image changed\./);
  assert.doesNotMatch(note, /pageChanged|picture may lag/);
});

check('an unattached result with its own image size says earlier coordinates do not apply', () => {
  const details = { capture: { width: 900, height: 623 } };
  assert.equal(imageNote(details, false), '');
  assert.match(staleCoordinatesNote(details, false), /x \/ y read from any earlier screenshot do not apply/);
});

check('an attached screenshot gets the size sentence and no stale-coordinate line', () => {
  const details = { capture: { width: 900, height: 623 } };
  assert.match(imageNote(details, true), /900x623 px/);
  assert.equal(staleCoordinatesNote(details, true), '');
});

check('outline-only and pixels-only results get no stale-coordinate line', () => {
  assert.equal(staleCoordinatesNote({ capture: { width: 0, height: 0 } }, false), '');
  assert.equal(staleCoordinatesNote({ pixelsOnly: true, capture: { width: 900, height: 623 } }, false), '');
});

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
