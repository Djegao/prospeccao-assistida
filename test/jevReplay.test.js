import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDataset,
  buildRequest,
  computeMetrics,
  describeSearch,
  readAnswer,
  suggestThreshold,
} from '../experiments/jev-replay/lib.js';
import { systemOne } from '../experiments/jev-replay/jev.js';

const cand = (url, status, extra = {}) => ({
  url,
  name: 'Fulano de Tal',
  title: 'Head of Product',
  company: 'Acme',
  searchDefinitionId: 'Q01',
  searchVersion: 1,
  status,
  tags: ['TAG_DA_TRIAGEM'],
  analysis: { nota: 'parece bom' },
  ...extra,
});

test('buildDataset() rotula abordado como encaixa e rejeitado como não encaixa', () => {
  const storage = {
    candidates: {
      a: cand('a', 'prospected'),
      b: cand('b', 'rejected', { rejection: { kind: 'query', code: 'WRONG_ROLE', text: null } }),
    },
  };
  const { items } = buildDataset(storage);
  assert.deepEqual(items.map((i) => [i.url, i.human, i.humanReason]), [
    ['a', true, 'FITS'],
    ['b', false, 'WRONG_ROLE'],
  ]);
});

test('buildDataset() exclui pendentes, duplicados e rejeições que o Jev não vê', () => {
  const storage = {
    candidates: {
      p: cand('p', 'pending'),
      d: cand('d', 'duplicate'),
      l: cand('l', 'rejected', { rejection: { code: 'LOCATION' } }),
      r: cand('r', 'rejected', { rejection: { code: 'EXISTING_RELATIONSHIP' } }),
      x: cand('x', 'prospected', { searchDefinitionId: 'Q99' }),
    },
  };
  const { items, excluded } = buildDataset(storage);
  assert.equal(items.length, 0);
  assert.deepEqual(excluded, { pending: 1, duplicate: 1, unobservable: 2, noSearch: 1, notGroundTruth: 0 });
});

test('buildRequest() não envia nome, tags nem análise (vazariam a decisão humana)', () => {
  const { items } = buildDataset({ candidates: { a: cand('a', 'prospected') } });
  const body = JSON.stringify(buildRequest(items[0], 'jev-1.13.0'));
  assert.ok(!body.includes('Fulano'));
  assert.ok(!body.includes('TAG_DA_TRIAGEM'));
  assert.ok(!body.includes('parece bom'));
  assert.ok(body.includes('Head of Product'));
});

test('buildRequest() não oferece ao Jev motivos que ele não tem como ver', () => {
  const { items } = buildDataset({ candidates: { a: cand('a', 'prospected') } });
  const { questions } = buildRequest(items[0], 'jev-1.13.0');
  assert.equal(questions.fit.type, 'noul');
  assert.ok('FITS' in questions.reason.criteria);
  assert.ok(!('LOCATION' in questions.reason.criteria));
  assert.ok(!('EXISTING_RELATIONSHIP' in questions.reason.criteria));
});

test('describeSearch() usa a versão gravada no storage e cai no SEED quando não há', () => {
  const stored = {
    Q05: {
      id: 'Q05',
      name: 'Líder de negócio em Produto',
      versions: [{ version: 1, hypothesis: { icp: 'ICP-05', problem: 'P', trigger: 'T', offer: 'O' }, filters: { title: { include: ['Diretor Comercial'] } } }],
    },
  };
  assert.match(describeSearch(stored, 'Q05', 1), /Diretor Comercial/);
  assert.match(describeSearch({}, 'Q01', 1), /Chief Product Officer/);
  assert.equal(describeSearch({}, 'Q99', 1), null);
});

test('readAnswer() converte p do Noul em decisão e confiança', () => {
  const a = readAnswer({
    answers: { fit: { type: 'noul', noul: 0.9 }, reason: { type: 'choice', choice: 'FITS', confidence: 0.7 } },
    usage: { input_tokens: 400 },
  });
  assert.equal(a.jev, true);
  assert.ok(Math.abs(a.confidence - 0.8) < 1e-9);
  assert.equal(a.reason, 'FITS');
  assert.equal(a.inputTokens, 400);
});

const r = (human, p, extra = {}) => ({
  searchDefinitionId: 'Q01',
  human,
  humanReason: human ? 'FITS' : 'WRONG_ROLE',
  latencyMs: 200,
  answer: { p, jev: p >= 0.5, confidence: Math.abs(2 * p - 1), reason: p >= 0.5 ? 'FITS' : 'WRONG_ROLE', inputTokens: 1000 },
  ...extra,
});

test('computeMetrics() calcula concordância, linha de base e curva por limiar', () => {
  const results = [r(true, 0.95), r(true, 0.4), r(false, 0.05), r(false, 0.55), { human: true, error: 'x' }];
  const m = computeMetrics(results);
  assert.equal(m.n, 4);
  assert.equal(m.errors, 1);
  assert.equal(m.accuracy, 0.5);
  assert.equal(m.majorityBaseline, 0.5);
  assert.deepEqual(m.confusion, { tp: 1, fp: 1, tn: 1, fn: 1 });
  const at08 = m.curve.find((c) => c.threshold === 0.8);
  assert.equal(at08.covered, 2);
  assert.equal(at08.agreement, 1);
  assert.equal(m.reason.agreement, 0.5);
  assert.equal(m.tokens, 4000);
});

test('suggestThreshold() exige concordância e cobertura mínimas', () => {
  const curve = [
    { threshold: 0, coverage: 1, agreement: 0.6 },
    { threshold: 0.6, coverage: 0.5, agreement: 0.82 },
    { threshold: 0.9, coverage: 0.1, agreement: 1 },
  ];
  assert.equal(suggestThreshold(curve).threshold, 0.6);
  assert.equal(suggestThreshold(curve, 0.9), null);
});

test('systemOne() tenta de novo em 429 e desiste em 401', async () => {
  const replies = [{ status: 429 }, { status: 200, body: { answers: {} } }];
  const fetchImpl = async () => {
    const x = replies.shift();
    return { ok: x.status === 200, status: x.status, json: async () => x.body, text: async () => '' };
  };
  const out = await systemOne({}, { apiKey: 'k', fetchImpl, sleep: async () => {} });
  assert.deepEqual(out, { answers: {} });

  const unauthorized = async () => ({ ok: false, status: 401, text: async () => 'bad key' });
  await assert.rejects(systemOne({}, { apiKey: 'k', fetchImpl: unauthorized, sleep: async () => {} }), /401/);
});

test('buildDataset() tira do gabarito as decisões marcadas em labels.exclude', () => {
  const storage = { candidates: { a: cand('a', 'prospected'), b: cand('b', 'prospected') } };
  const { items, excluded } = buildDataset(storage, { exclude: { a: 'teste' } });
  assert.deepEqual(items.map((i) => i.url), ['b']);
  assert.equal(excluded.notGroundTruth, 1);
});

test('buildRequest() inclui as regras gerais de outbound quando configuradas', () => {
  const { items } = buildDataset({ candidates: { a: cand('a', 'prospected') } });
  const { state } = buildRequest(items[0], 'jev-1.13.0', { noMultinationals: true, formerEmployers: ['Edenred'] });
  assert.equal(state.regras_gerais_de_outbound.length, 2);
  assert.match(state.regras_gerais_de_outbound[1], /Edenred/);
  assert.equal(buildRequest(items[0], 'jev-1.13.0').state.regras_gerais_de_outbound, undefined);
});
