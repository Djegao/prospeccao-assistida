// Replay da triagem no Jev: funções puras (dataset, pedido, métricas, relatório).
// I/O e chamadas HTTP ficam em replay.js e jev.js.

import { QUERY_REASONS } from '../../extension/lib/rejection.js';
import { SEED } from '../../extension/lib/searchDefinitions.js';

export const DECISION_VERSION = 'triage_fit@v2';
export const PRICE_PER_MTOK_INPUT = 0.042; // US$, jev-1.13; saída não é cobrada
export const THRESHOLDS = [0, 0.2, 0.4, 0.6, 0.7, 0.8, 0.9];

// Motivos que o Jev não tem como ver no estado (só cargo e empresa): ficam fora
// da métrica de encaixe e aparecem à parte no relatório.
const UNOBSERVABLE = new Set(['LOCATION', 'EXISTING_RELATIONSHIP']);
const OBSERVABLE_REASONS = Object.fromEntries(
  Object.entries(QUERY_REASONS).filter(([code]) => !UNOBSERVABLE.has(code))
);

// Rótulo humano: abordado (1ª ação registrada) = encaixa; rejeitado na
// triagem = não encaixa. Pendentes e duplicados não têm decisão.
// labels.exclude: { url: motivo } — decisões que não valem como gabarito
// (ex.: abordagens feitas só para testar o canal).
export function buildDataset(storage, labels = {}) {
  const candidates = Object.values(storage.candidates ?? {});
  const items = [];
  const excluded = { pending: 0, duplicate: 0, unobservable: 0, noSearch: 0, notGroundTruth: 0 };
  for (const c of candidates) {
    if (labels.exclude?.[c.url]) { excluded.notGroundTruth++; continue; }
    if (c.status === 'pending') { excluded.pending++; continue; }
    if (c.status === 'duplicate') { excluded.duplicate++; continue; }
    if (c.status !== 'prospected' && c.status !== 'rejected') continue;
    if (c.status === 'rejected' && UNOBSERVABLE.has(c.rejection?.code)) { excluded.unobservable++; continue; }
    const search = describeSearch(storage.searchDefinitions ?? {}, c.searchDefinitionId, c.searchVersion);
    if (!search) { excluded.noSearch++; continue; }
    items.push({
      url: c.url,
      searchDefinitionId: c.searchDefinitionId,
      capturedAt: c.capturedAt ?? null,
      title: c.title || '',
      company: c.company || '',
      search,
      human: c.status === 'prospected',
      humanReason: c.status === 'rejected' ? c.rejection?.code ?? null : 'FITS',
    });
  }
  return { items, excluded };
}

// Texto legível da hipótese da busca. Prefere a versão gravada no storage
// (inclui Q05 e edições); cai no SEED do código se não houver.
export function describeSearch(searchDefinitions, id, versionNumber) {
  const def = searchDefinitions[id];
  let name, hypothesis, filters;
  if (def) {
    const v = def.versions.find((x) => x.version === versionNumber) ?? def.versions[def.versions.length - 1];
    ({ hypothesis, filters } = v);
    name = def.name;
  } else {
    const seed = SEED.find((s) => s.id === id);
    if (!seed) return null;
    ({ name, hypothesis, filters } = seed);
  }
  const parts = [`Busca ${id} (${name}).`];
  if (hypothesis) {
    parts.push(`ICP ${hypothesis.icp}; problema ${hypothesis.problem}; gatilho ${hypothesis.trigger}; oferta ${hypothesis.offer}.`);
  }
  const list = (a) => (a && a.length ? a.join(', ') : null);
  const f = filters ?? {};
  if (list(f.title?.include)) parts.push(`Cargos-alvo: ${list(f.title.include)}.`);
  if (list(f.function)) parts.push(`Função: ${list(f.function)}.`);
  if (list(f.seniority)) parts.push(`Senioridade: ${list(f.seniority)}.`);
  if (f.company_headcount) parts.push(`Porte da empresa: ${f.company_headcount.min ?? '?'}–${f.company_headcount.max ?? '?'} pessoas.`);
  if (f.years_in_current_position?.max != null) parts.push(`No cargo atual há no máximo ${f.years_in_current_position.max} ano(s).`);
  if (list(f.keywords)) parts.push(`Palavras-chave: ${list(f.keywords)}.`);
  return parts.join(' ');
}

// Estado sem nome, tags nem análise: tags e análise são feitas pelo humano na
// triagem e vazariam a resposta; o nome não ajuda a decidir.
// criteria: regras gerais de outbound de Diego, que valem para toda busca.
export function buildRequest(item, model, criteria = {}) {
  const regras = [];
  if (criteria.noMultinationals) regras.push('Multinacionais não entram: não contratam por prospecção fria; devem chegar por inbound.');
  if (criteria.formerEmployers?.length) regras.push(`Ex-empregadores de Diego não entram: ${criteria.formerEmployers.join(', ')}.`);
  return {
    model,
    state: {
      busca: item.search,
      ...(regras.length ? { regras_gerais_de_outbound: regras } : {}),
      pessoa: { cargo: item.title || '(não lido)', empresa: item.company || '(não lida)' },
    },
    questions: {
      fit: {
        type: 'noul',
        instructions:
          'Considerando só o cargo e a empresa, esta pessoa corresponde ao perfil-alvo descrito na busca a ponto de valer uma abordagem de prospecção para a oferta dessa busca?',
        criteria: {
          true: 'Corresponde: cargo, função e empresa são compatíveis com a hipótese da busca, e a pessoa tem autoridade sobre a decisão; vale abordar.',
          false: 'Não corresponde: cargo ou função fora do perfil, sem autoridade para contratar, empresa fora do perfil (inclusive pelas regras gerais de outbound), ou é consultor/concorrente.',
        },
      },
      reason: {
        type: 'choice',
        instructions: 'Qual é a principal razão para esta pessoa estar dentro ou fora do perfil-alvo da busca?',
        criteria: { FITS: 'Está dentro do perfil-alvo; nenhum motivo para descartar.', ...OBSERVABLE_REASONS },
      },
    },
  };
}

export function readAnswer(response) {
  const p = response.answers.fit.noul;
  return {
    p,
    jev: p >= 0.5,
    confidence: Math.abs(2 * p - 1),
    reason: response.answers.reason.choice,
    reasonConfidence: response.answers.reason.confidence,
    inputTokens: response.usage?.input_tokens ?? 0,
  };
}

const pct = (a, b) => (b ? a / b : null);
const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

// results: itens do dataset com { answer, latencyMs } ou { error }.
export function computeMetrics(results) {
  const ok = results.filter((r) => r.answer);
  const n = ok.length;
  const positives = ok.filter((r) => r.human).length;
  const cm = { tp: 0, fp: 0, tn: 0, fn: 0 };
  for (const r of ok) {
    const k = r.answer.jev ? (r.human ? 'tp' : 'fp') : r.human ? 'fn' : 'tn';
    cm[k]++;
  }
  const curve = THRESHOLDS.map((t) => {
    const covered = ok.filter((r) => r.answer.confidence >= t);
    const agree = covered.filter((r) => r.answer.jev === r.human).length;
    return { threshold: t, covered: covered.length, coverage: pct(covered.length, n), agreement: pct(agree, covered.length) };
  });
  const withReason = ok.filter((r) => !r.human && r.humanReason);
  const reasonAgree = withReason.filter((r) => r.answer.reason === r.humanReason).length;
  const bySearch = {};
  for (const r of ok) {
    const s = (bySearch[r.searchDefinitionId] ??= { n: 0, positives: 0, agree: 0 });
    s.n++;
    if (r.human) s.positives++;
    if (r.answer.jev === r.human) s.agree++;
  }
  const tokens = ok.reduce((a, r) => a + r.answer.inputTokens, 0);
  const latencies = ok.map((r) => r.latencyMs);
  return {
    n,
    errors: results.length - n,
    positives,
    negatives: n - positives,
    majorityBaseline: pct(Math.max(positives, n - positives), n),
    accuracy: pct(cm.tp + cm.tn, n),
    confusion: cm,
    curve,
    reason: { n: withReason.length, agreement: pct(reasonAgree, withReason.length) },
    bySearch,
    tokens,
    costUsd: (tokens / 1e6) * PRICE_PER_MTOK_INPUT,
    latency: { median: quantile(latencies, 0.5), p90: quantile(latencies, 0.9) },
  };
}

// Menor limiar em que a concordância atinge a meta com cobertura mínima.
export function suggestThreshold(curve, target = 0.8, minCoverage = 0.3) {
  return curve.find((c) => c.agreement != null && c.agreement >= target && c.coverage >= minCoverage) ?? null;
}

const fmt = (x) => (x == null ? '—' : `${(x * 100).toFixed(0)}%`);

export function renderReport(metrics, results, meta) {
  const m = metrics;
  const suggestion = suggestThreshold(m.curve);
  const lines = [
    `# Replay da triagem no Jev — ${meta.date}`,
    '',
    `Decisão \`${DECISION_VERSION}\` · modelo \`${meta.model}\` · ${m.n} perfis avaliados${m.errors ? ` (${m.errors} com erro de API)` : ''}.`,
    '',
    '## Resultado',
    '',
    `- **Critério da visão:** ≥ 80% de concordância nos casos de confiança alta (cobrindo ao menos 30% dos perfis).`,
    suggestion
      ? `- **Atingido** a partir de confiança ≥ ${suggestion.threshold}: concordância ${fmt(suggestion.agreement)} em ${fmt(suggestion.coverage)} dos perfis.`
      : `- **Não atingido** em nenhum limiar testado.`,
    `- Concordância geral (p ≥ 0,5): **${fmt(m.accuracy)}**. Linha de base "sempre a classe majoritária": ${fmt(m.majorityBaseline)}. O Jev só agrega se ficar acima dela.`,
    `- Rótulos humanos: ${m.positives} abordados, ${m.negatives} rejeitados.`,
    '',
    '## Concordância por limiar de confiança',
    '',
    'Confiança = |2p − 1|, onde p é a probabilidade de "encaixa" dada pelo Jev.',
    '',
    '| Confiança ≥ | Perfis cobertos | Cobertura | Concordância |',
    '| --- | --- | --- | --- |',
    ...m.curve.map((c) => `| ${c.threshold} | ${c.covered} | ${fmt(c.coverage)} | ${fmt(c.agreement)} |`),
    '',
    '## Matriz de confusão (p ≥ 0,5)',
    '',
    '| | Jev: encaixa | Jev: não encaixa |',
    '| --- | --- | --- |',
    `| Humano: abordou | ${m.confusion.tp} | ${m.confusion.fn} |`,
    `| Humano: rejeitou | ${m.confusion.fp} | ${m.confusion.tn} |`,
    '',
    '## Por Search Definition',
    '',
    '| Busca | Perfis | Abordados | Concordância |',
    '| --- | --- | --- | --- |',
    ...Object.entries(m.bySearch)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, s]) => `| ${id} | ${s.n} | ${s.positives} | ${fmt(pct(s.agree, s.n))} |`),
    '',
    '## Motivo de rejeição',
    '',
    `Entre os ${m.reason.n} rejeitados com motivo registrado, o Jev apontou o mesmo motivo em ${fmt(m.reason.agreement)}.`,
    '',
    '## Custo e latência',
    '',
    `- ${m.tokens.toLocaleString('pt-BR')} tokens de entrada → US$${m.costUsd.toFixed(5)}.`,
    `- Latência por perfil (2 perguntas na mesma chamada): mediana ${m.latency.median ?? '—'} ms, p90 ${m.latency.p90 ?? '—'} ms.`,
    '',
    '## Excluídos do replay',
    '',
    `- Pendentes (sem decisão): ${meta.excluded.pending}. Duplicados: ${meta.excluded.duplicate}.`,
    `- Rejeitados por motivo que o Jev não vê (localização, relação prévia): ${meta.excluded.unobservable}.`,
    `- Sem Search Definition encontrada: ${meta.excluded.noSearch}.`,
    `- Decisões que não valem como gabarito (ex.: abordagens de teste): ${meta.excluded.notGroundTruth ?? 0}.`,
    '',
    '## Maiores divergências',
    '',
    'As 15 discordâncias em que o Jev estava mais confiante. São as primeiras a revisar: ou a pergunta está mal escrita, ou a triagem humana foi inconsistente.',
    '',
    '| Busca | Cargo | Empresa | Humano | Jev (p encaixa) | Motivo do Jev |',
    '| --- | --- | --- | --- | --- | --- |',
    ...results
      .filter((r) => r.answer && r.answer.jev !== r.human)
      .sort((a, b) => b.answer.confidence - a.answer.confidence)
      .slice(0, 15)
      .map(
        (r) =>
          `| ${r.searchDefinitionId} | ${cell(r.title)} | ${cell(r.company)} | ${r.human ? 'abordou' : `rejeitou (${r.humanReason ?? 'sem motivo'})`} | ${r.answer.p.toFixed(2)} | ${r.answer.reason} |`
      ),
    '',
  ];
  return lines.join('\n');
}

const cell = (s) => (s || '—').replace(/\|/g, '/').slice(0, 80);
