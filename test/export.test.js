import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXPORT_FORMAT, buildExport, exportFileName } from '../extension/lib/export.js';

const all = {
  candidates: { a: { url: 'a' }, b: { url: 'b' } },
  contacts: { a: { url: 'a' } },
  searchDefinitions: { Q01: { id: 'Q01' } },
  rapportSessions: {},
  settings: { anthropicKey: 'sk-segredo', clickupToken: 'pk_segredo' },
  counter: { date: '2026-10-08', count: 3 },
  pendingClickUp: [{ url: 'a' }],
};

test('buildExport() leva os dados de trabalho e nunca as credenciais', () => {
  const out = buildExport(all, Date.UTC(2026, 9, 8, 18, 30));
  assert.equal(out.format, EXPORT_FORMAT);
  assert.equal(out.exportedAt, '2026-10-08T18:30:00.000Z');
  assert.deepEqual(out.counts, { candidates: 2, contacts: 1, searchDefinitions: 1, rapportSessions: 0 });
  assert.equal(out.settings, undefined);
  assert.equal(out.counter, undefined);
  assert.equal(out.pendingClickUp, undefined);
  assert.ok(!JSON.stringify(out).includes('segredo'));
});

test('buildExport() aceita chaves ausentes no storage', () => {
  assert.deepEqual(buildExport({}, 0).counts, { candidates: 0, contacts: 0, searchDefinitions: 0, rapportSessions: 0 });
});

test('exportFileName() usa data e hora locais', () => {
  assert.equal(exportFileName(new Date(2026, 9, 8, 9, 5).getTime()), 'workshopee-export-2026-10-08-0905.json');
});
