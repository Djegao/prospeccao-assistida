import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addVersion,
  buildSearchUrl,
  create,
  currentVersion,
  seed,
  setStatus,
  SEED,
} from '../extension/lib/searchDefinitions.js';

const hypothesis = { icp: 'ICP-01', problem: 'PRODUCT_LEADERSHIP', trigger: 'NEW_ROLE', offer: 'PRODUCT_LEADERSHIP_SPRINT' };
const filters = { title: { include: ['Head of Product', 'VP Product'] }, keywords: [] };

test('create() cria a versão 1 em status draft', () => {
  const defs = create({}, 'Q01', 'New Product Leader', hypothesis, filters, 1000);
  const def = defs.Q01;
  assert.equal(def.versions.length, 1);
  assert.equal(currentVersion(def).version, 1);
  assert.equal(currentVersion(def).status, 'draft');
});

test('create() recusa id duplicado', () => {
  const defs = create({}, 'Q01', 'x', hypothesis, filters, 1000);
  assert.throws(() => create(defs, 'Q01', 'y', hypothesis, filters, 2000));
});

test('addVersion() acrescenta sem sobrescrever a anterior', () => {
  let defs = create({}, 'Q01', 'New Product Leader', hypothesis, filters, 1000);
  const filtersV2 = { ...filters, keywords: ['transformação digital'] };
  defs = addVersion(defs, 'Q01', hypothesis, filtersV2, 2000);
  assert.equal(defs.Q01.versions.length, 2);
  assert.deepEqual(defs.Q01.versions[0].filters, filters);
  assert.equal(currentVersion(defs.Q01).version, 2);
  assert.deepEqual(currentVersion(defs.Q01).filters, filtersV2);
});

test('setStatus() atualiza só a versão indicada', () => {
  let defs = create({}, 'Q01', 'New Product Leader', hypothesis, filters, 1000);
  defs = addVersion(defs, 'Q01', hypothesis, filters, 2000);
  defs = setStatus(defs, 'Q01', 1, 'paused', 3000);
  assert.equal(defs.Q01.versions[0].status, 'paused');
  assert.equal(defs.Q01.versions[1].status, 'draft');
});

test('setStatus() recusa status desconhecido', () => {
  const defs = create({}, 'Q01', 'x', hypothesis, filters, 1000);
  assert.throws(() => setStatus(defs, 'Q01', 1, 'validado_de_verdade', 2000));
});

test('buildSearchUrl() combina títulos e keywords em keywords= OR-separado', () => {
  const url = buildSearchUrl({ title: { include: ['Head of Product', 'VP Product'] }, keywords: ['IA'] });
  assert.match(url, /^https:\/\/www\.linkedin\.com\/search\/results\/people\/\?/);
  const params = new URL(url).searchParams;
  assert.equal(params.get('keywords'), 'Head of Product OR VP Product OR IA');
});

test('seed() cria Q01–Q04 e é idempotente', () => {
  let defs = seed({}, 1000);
  assert.deepEqual(Object.keys(defs).sort(), SEED.map((s) => s.id).sort());
  defs = seed(defs, 2000); // rodar de novo não duplica nem quebra
  assert.equal(Object.keys(defs).length, SEED.length);
  assert.equal(defs.Q01.versions.length, 1);
});
