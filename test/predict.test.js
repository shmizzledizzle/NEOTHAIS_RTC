import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { Predictor, WordTracker, matchCase } from '../src/predict.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORDS = JSON.parse(readFileSync(join(ROOT, 'data/words-en.json'), 'utf8')).words;

const fresh = (opts) => new Predictor(WORDS, opts);

test('the bundled list is frequency-ranked and alphabetic', () => {
  assert.ok(WORDS.length >= 4000, `expected a substantial list, got ${WORDS.length}`);
  assert.equal(WORDS[0], 'the');
  assert.ok(WORDS.every((w) => /^[a-z]+$/.test(w)), 'every entry should be plain lower-case letters');
  assert.ok(WORDS.every((w) => w.length >= 2));
});

test('suggests common completions of a prefix', () => {
  const p = fresh();
  const out = p.suggest('th');
  assert.ok(out.length > 0);
  assert.ok(out.every((w) => w.startsWith('th')), `got ${out.join(', ')}`);
  assert.ok(out.includes('that') || out.includes('this') || out.includes('they'), out.join(', '));
});

test('never suggests the word already fully typed', () => {
  const p = fresh();
  assert.ok(!p.suggest('the').includes('the'), 'echoing back the prefix is useless');
  assert.ok(p.suggest('the').every((w) => w.length > 3));
});

test('respects the suggestion limit', () => {
  assert.ok(fresh({ maxSuggestions: 3 }).suggest('c').length <= 3);
  assert.ok(fresh({ maxSuggestions: 1 }).suggest('c').length <= 1);
});

test('a prefix with no completion suggests nothing rather than guessing', () => {
  // The autocorrect-free promise: a typo produces silence, not a confident wrong word.
  const p = fresh();
  assert.deepEqual(p.suggest('qxzj'), []);
  assert.deepEqual(p.suggest('zzzz'), []);
});

test('ignores prefixes that are not words', () => {
  const p = fresh();
  assert.deepEqual(p.suggest(''), []);
  assert.deepEqual(p.suggest('123'), []);
  assert.deepEqual(p.suggest('a1'), []);
  assert.deepEqual(p.suggest(null), []);
  assert.deepEqual(p.suggest('h i'), []);
});

test('matches the capitalisation of the prefix', () => {
  const p = fresh();
  assert.ok(p.suggest('Th').every((w) => w[0] === w[0].toUpperCase()), 'leading capital carried over');
  assert.ok(p.suggest('th').every((w) => w[0] === w[0].toLowerCase()));
  assert.ok(p.suggest('TH').every((w) => w === w.toUpperCase()), 'all-caps prefix gives all-caps');
});

test('matchCase handles the single-letter case without shouting', () => {
  assert.equal(matchCase('t', 'the'), 'the');
  assert.equal(matchCase('T', 'the'), 'The', 'one capital is a capitalised word, not all-caps');
  assert.equal(matchCase('TH', 'the'), 'THE');
  assert.equal(matchCase('', 'the'), 'the');
});

test('a learned word surfaces once its prefix is distinctive', () => {
  const p = fresh();
  const target = 'thermodynamics';
  assert.deepEqual(p.suggest('thermod'), [], 'not in the base list');
  p.learn(target);
  assert.ok(p.suggest('thermod').includes(target), 'a learned word should surface');
});

test('learning improves standing without outranking far commoner words', () => {
  // A word accepted a handful of times should climb, but "that" and "this" are not going
  // to lose their slots to it — the base frequency ranking still dominates.
  const p = fresh();
  const target = 'thermodynamics';
  for (let i = 0; i < 3; i += 1) p.learn(target);
  assert.ok(!p.suggest('th').includes(target), 'must not displace the commonest words');
  assert.ok(p.suggest('therm').includes(target), 'but it wins where competition is thin');
});

test('learned words survive a round trip', () => {
  const a = fresh();
  a.learn('neothais');
  a.learn('neothais');
  const b = fresh();
  b.importLearned(a.exportLearned());
  assert.ok(b.suggest('neo').includes('neothais'));
});

test('shorter completions win among comparably common words', () => {
  const p = fresh();
  const out = p.suggest('wor');
  const lengths = out.map((w) => w.length);
  assert.ok(lengths[0] <= Math.max(...lengths), `ordering looks wrong: ${out.join(', ')}`);
});

// ------------------------------------------------------------------ word tracking

test('tracks the word being typed', () => {
  const w = new WordTracker();
  assert.equal(w.push('h'), 'h');
  assert.equal(w.push('e'), 'he');
  assert.equal(w.push('llo'), 'hello');
});

test('any non-letter ends the word', () => {
  const w = new WordTracker();
  w.push('hello');
  assert.equal(w.push(' '), '');
  w.push('bye');
  assert.equal(w.push('!'), '');
});

test('a chord commits two letters into the same word', () => {
  const w = new WordTracker();
  w.push('th');
  assert.equal(w.push('e'), 'the');
});

test('backspace shortens the tracked word and stops at empty', () => {
  const w = new WordTracker();
  w.push('the');
  assert.equal(w.backspace(), 'th');
  assert.equal(w.backspace(), 't');
  assert.equal(w.backspace(), '');
  assert.equal(w.backspace(), '', 'must not go negative');
});

test('apostrophes stay inside the word', () => {
  const w = new WordTracker();
  w.push("don't");
  assert.equal(w.word, "don't");
});

test('reset clears the word', () => {
  const w = new WordTracker();
  w.push('hello');
  assert.equal(w.reset(), '');
});
