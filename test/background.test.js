import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { taskDescription } from '../extension/lib/clickup.js';

// Simula o ambiente do service worker: chrome.storage.local em memória, onMessage e fetch.
let storage;
let listener;
let onInstalled;
let accessLevel;
let panelBehavior;
let fetchCalls;
let fetchImpl;

globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => Object.fromEntries(keys.filter((k) => k in storage).map((k) => [k, structuredClone(storage[k])])),
      set: async (values) => {
        for (const [k, v] of Object.entries(values)) storage[k] = structuredClone(v);
      },
      setAccessLevel: async (o) => {
        accessLevel = o.accessLevel;
      },
    },
  },
  runtime: {
    onMessage: { addListener: (fn) => (listener = fn) },
    onInstalled: { addListener: (fn) => (onInstalled = fn) },
  },
  sidePanel: {
    setPanelBehavior: async (o) => {
      panelBehavior = o;
    },
  },
};
globalThis.fetch = async (url, opts) => {
  fetchCalls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null });
  return fetchImpl(url, opts);
};

await import('../extension/background.js');

const call = (msg) => new Promise((resolve) => listener(msg, {}, resolve));
const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
const perfil = (slug) => ({ url: `https://www.linkedin.com/in/${slug}`, name: slug, title: 'CEO', company: 'Acme' });
const urlOf = (slug) => `https://www.linkedin.com/in/${slug}`;

beforeEach(() => {
  storage = { settings: { clickupToken: 'pk_test', anthropicKey: 'sk-test', clickupListId: '900000000001' } };
  fetchCalls = [];
  fetchImpl = async (url) => {
    if (url.includes('api.clickup.com') && url.endsWith('/task')) return json(200, { id: 'task1' });
    if (url.includes('api.clickup.com')) return json(200, {});
    if (url.includes('api.anthropic.com')) return json(200, { content: [{ type: 'text', text: '  Olá, Maria!  ' }] });
    return json(404, {});
  };
});

test('content script não lê o storage: acesso restrito a contextos confiáveis', () => {
  assert.equal(accessLevel, 'TRUSTED_CONTEXTS');
});

test('clicar no ícone da extensão abre o painel lateral', () => {
  assert.deepEqual(panelBehavior, { openPanelOnActionClick: true });
});

test('adiciona à fila com source "tool" e devolve o próximo da fila', async () => {
  const add = await call({ type: 'contact:add', profile: perfil('ana') });
  assert.equal(add.created, true);
  assert.equal(storage.contacts[urlOf('ana')].source, 'tool');
  assert.deepEqual(await call({ type: 'queue:next' }), { ok: true, url: urlOf('ana') });
});

test('captura duplicada não cria segundo registro', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  const again = await call({ type: 'contact:add', profile: perfil('ana') });
  assert.equal(again.created, false);
  assert.equal(Object.keys(storage.contacts).length, 1);
});

test('não há mais teto diário: o 16º convite do dia é aceito e o contador segue subindo', async () => {
  for (let i = 0; i < 16; i++) await call({ type: 'contact:add', profile: perfil(`p${i}`) });
  for (let i = 0; i < 16; i++) {
    const r = await call({ type: 'event:log', url: urlOf(`p${i}`), eventType: 'convite_enviado' });
    assert.equal(r.ok, true, `convite ${i + 1}`);
  }
  assert.equal(storage.counter.count, 16);
  // nada fica "recusado" por causa do volume — só o espaçamento entre ações pausa o próximo
  const s = await call({ type: 'summary' });
  assert.equal(s.used, 16);
  assert.equal(s.reference, 15);
});

test('espaçamento de 30–90s bloqueia o próximo item logo após uma ação', async () => {
  await call({ type: 'contact:add', profile: perfil('a') });
  await call({ type: 'contact:add', profile: perfil('b') });
  await call({ type: 'event:log', url: urlOf('a'), eventType: 'convite_enviado' });
  assert.ok(storage.nextGapMs >= 30_000 && storage.nextGapMs <= 90_000);
  const next = await call({ type: 'queue:next' });
  assert.equal(next.code, 'wait');
  assert.ok(next.waitMs > 0);
  // o painel lateral usa o mesmo valor para a contagem regressiva
  const s = await call({ type: 'summary' });
  assert.ok(s.waitMs > 0 && s.waitMs <= 90_000);
  assert.equal(s.queue.length, 1);
});

test('respondeu cria task no ClickUp com nome, empresa e perfil', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  await call({ type: 'event:log', url: urlOf('ana'), eventType: 'mensagem_enviada' });
  const r = await call({ type: 'event:log', url: urlOf('ana'), eventType: 'mensagem_recebida' });
  assert.equal(r.estado, 'respondeu');
  assert.equal(r.clickup, 'ok');
  const c = fetchCalls.find((f) => f.url.includes('clickup'));
  assert.equal(c.url, 'https://api.clickup.com/api/v2/list/900000000001/task');
  assert.equal(c.opts.headers.Authorization, 'pk_test');
  assert.equal(c.body.name, 'ana');
  assert.match(c.body.markdown_content, /Empresa:\*\* Acme/);
  assert.match(c.body.markdown_content, /linkedin\.com\/in\/ana/);
  assert.equal(storage.contacts[urlOf('ana')].clickupTaskId, 'task1');
});

test('reunião marcada atualiza o status da task existente', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  await call({ type: 'event:log', url: urlOf('ana'), eventType: 'mensagem_recebida' });
  fetchCalls = [];
  const r = await call({ type: 'event:log', url: urlOf('ana'), eventType: 'reuniao_marcada' });
  assert.equal(r.clickup, 'ok');
  assert.equal(fetchCalls.length, 1); // não recria a task
  assert.equal(fetchCalls[0].url, 'https://api.clickup.com/api/v2/task/task1');
  assert.equal(fetchCalls[0].opts.method, 'PUT');
  assert.deepEqual(fetchCalls[0].body, {
    markdown_content: taskDescription(perfil('ana'), 'reuniao_marcada'),
    status: 'Reunião marcada',
  });
});

test('token do ClickUp inválido: ação fica pendente e o alerta aparece', async () => {
  fetchImpl = async () => json(401, { err: 'Token invalid' });
  await call({ type: 'contact:add', profile: perfil('ana') });
  const r = await call({ type: 'event:log', url: urlOf('ana'), eventType: 'mensagem_recebida' });
  assert.equal(r.clickup, 'pending');
  assert.equal(storage.pendingClickUp.length, 1);
  assert.equal(storage.alerts.clickup, 'ClickUp não autenticado — verifique o token nas opções');
  assert.equal((await call({ type: 'summary' })).pending, 1);
});

test('sem token configurado também vira pendência, e o reenvio limpa quando o token é corrigido', async () => {
  storage.settings = {};
  await call({ type: 'contact:add', profile: perfil('ana') });
  const r = await call({ type: 'event:log', url: urlOf('ana'), eventType: 'mensagem_recebida' });
  assert.equal(r.clickup, 'pending');

  storage.settings = { clickupToken: 'pk_ok' };
  const flush = await call({ type: 'clickup:flush' });
  assert.equal(flush.remaining, 0);
  assert.equal(storage.pendingClickUp.length, 0);
  assert.equal(storage.alerts.clickup, undefined);
});

test('gerar mensagem chama o Haiku 4.5 e devolve o rascunho sem enviar nada', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  const r = await call({ type: 'draft:generate', url: urlOf('ana'), goal: 'primeiro_contato' });
  assert.deepEqual(r, { ok: true, text: 'Olá, Maria!' });
  const c = fetchCalls[0];
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(c.body.model, 'claude-haiku-4-5-20251001');
  assert.equal(c.opts.headers['x-api-key'], 'sk-test');
  assert.match(c.body.messages[0].content, /Contato: ana/);
  assert.equal(fetchCalls.length, 1); // nada foi enviado ao LinkedIn/ClickUp
});

test('falha da API Anthropic devolve a mensagem do spec', async () => {
  fetchImpl = async () => json(529, { error: 'overloaded' });
  await call({ type: 'contact:add', profile: perfil('ana') });
  const r = await call({ type: 'draft:generate', url: urlOf('ana'), goal: 'follow_up' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Não foi possível gerar sugestão agora — escreva manualmente ou tente novamente');
});

test('sem chave da Anthropic, a mensagem do spec vem com dica de configuração', async () => {
  storage.settings = {};
  await call({ type: 'contact:add', profile: perfil('ana') });
  const r = await call({ type: 'draft:generate', url: urlOf('ana'), goal: 'primeiro_contato' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /opções/);
  assert.equal(fetchCalls.length, 0);
});

test('evento para contato inexistente é recusado', async () => {
  const r = await call({ type: 'event:log', url: urlOf('ninguem'), eventType: 'fechado' });
  assert.equal(r.ok, false);
});

// ---- Query Engine + Candidate Queue ---------------------------------------

test('search:list semeia Q01–Q04 na primeira leitura e não duplica depois', async () => {
  const r = await call({ type: 'search:list' });
  assert.deepEqual(Object.keys(r.searchDefinitions).sort(), ['Q01', 'Q02', 'Q03', 'Q04']);
  const r2 = await call({ type: 'search:list' });
  assert.equal(Object.keys(r2.searchDefinitions).length, 4);
});

test('search:open gera a URL a partir dos filtros da versão atual', async () => {
  await call({ type: 'search:list' });
  const r = await call({ type: 'search:open', id: 'Q01' });
  assert.equal(r.ok, true);
  assert.equal(r.version, 1);
  assert.match(r.url, /^https:\/\/www\.linkedin\.com\/search\/results\/people\/\?/);
  assert.match(new URL(r.url).searchParams.get('keywords'), /Head of Product/);
});

test('candidate:capture cria candidatos pendentes e não duplica captura repetida', async () => {
  await call({ type: 'search:list' });
  const profiles = [perfil('joao'), perfil('maria')];
  const r = await call({ type: 'candidate:capture', defId: 'Q01', profiles });
  assert.equal(r.ok, true);
  assert.equal(r.captured, 2);
  assert.equal(Object.keys(storage.candidates).length, 2);

  const r2 = await call({ type: 'candidate:capture', defId: 'Q01', profiles });
  assert.equal(r2.captured, 0); // já existiam

  const fila = await call({ type: 'candidate:queue', defId: 'Q01' });
  assert.equal(fila.queue.length, 2);
});

test('candidate:capture preserva a ordem de aparição na página, não a ordem alfabética', async () => {
  await call({ type: 'search:list' });
  // "zeca" antes de "ana" na página: se a fila saísse alfabética, a ordem inverteria.
  const profiles = [perfil('zeca'), perfil('ana')];
  await call({ type: 'candidate:capture', defId: 'Q01', profiles });
  const fila = await call({ type: 'candidate:queue', defId: 'Q01' });
  assert.deepEqual(fila.queue.map((c) => c.url), [urlOf('zeca'), urlOf('ana')]);
});

test('candidate:capture registra a página de resultados de origem em cada candidato', async () => {
  await call({ type: 'search:list' });
  const searchUrl = 'https://www.linkedin.com/search/results/people/?keywords=CPO&page=2';
  await call({ type: 'candidate:capture', defId: 'Q01', profiles: [perfil('joao')], searchUrl });
  assert.equal(storage.candidates[urlOf('joao')].searchUrl, searchUrl);
});

test('candidate:capture pré-preenche as tags com a busca de origem, o ICP e o trigger da hipótese', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q01', profiles: [perfil('joao')] });
  assert.deepEqual(storage.candidates[urlOf('joao')].tags, ['Q01', 'ICP-01', 'NEW_ROLE']);
});

test('registrar o convite de um candidato o põe no funil, com tags e análise da triagem', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q01', profiles: [perfil('joao')] });
  await call({ type: 'candidate:tag', url: urlOf('joao'), tags: ['ICP-01', 'NEW_ROLE'] });
  await call({ type: 'candidate:analysis', url: urlOf('joao'), analysis: { confidence: 'high' } });

  const r = await call({ type: 'event:log', url: urlOf('joao'), eventType: 'convite_enviado' });
  assert.equal(r.ok, true);
  assert.equal(r.promoted, true);
  const c = storage.contacts[urlOf('joao')];
  assert.equal(c.searchDefinitionId, 'Q01');
  assert.deepEqual(c.tags, ['ICP-01', 'NEW_ROLE']);
  assert.equal(c.analysis.confidence, 'high');
  assert.equal(c.events.at(-1).type, 'convite_enviado');
  assert.equal(storage.candidates[urlOf('joao')].status, 'prospected');
  assert.equal(storage.counter.count, 1); // o convite conta no ritmo do dia
  assert.equal((await call({ type: 'candidate:queue', defId: 'Q01' })).queue.length, 0);
});

test('candidato entra no funil por qualquer etapa registrada (etapas adiante podem ser puladas)', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q01', profiles: [perfil('joao')] });
  const r = await call({ type: 'event:log', url: urlOf('joao'), eventType: 'reuniao_marcada' });
  assert.equal(r.ok, true);
  assert.equal(r.promoted, true);
  assert.equal(r.estado, 'reuniao_marcada');
});

test('visita ao perfil e "arquivado" não põem candidato no funil por event:log', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q01', profiles: [perfil('joao')] });
  assert.equal((await call({ type: 'event:log', url: urlOf('joao'), eventType: 'visita_perfil' })).ok, false);
  assert.equal((await call({ type: 'event:log', url: urlOf('joao'), eventType: 'arquivado' })).ok, false);
  assert.equal(storage.contacts?.[urlOf('joao')], undefined);
});

test('contact:update edita tags e mescla a análise do contato', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  await call({ type: 'contact:update', url: urlOf('ana'), analysis: { confidence: 'high' } });
  const r = await call({ type: 'contact:update', url: urlOf('ana'), tags: ['ICP-01'], analysis: { notes: 'CPO novo' } });
  assert.equal(r.ok, true);
  assert.deepEqual(storage.contacts[urlOf('ana')].tags, ['ICP-01']);
  assert.deepEqual(storage.contacts[urlOf('ana')].analysis, { confidence: 'high', notes: 'CPO novo' });
});

test('prospect:reject na triagem rejeita o candidato sem tocar no ClickUp', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q01', profiles: [perfil('joao')] });
  const r = await call({ type: 'prospect:reject', url: urlOf('joao'), code: 'NO_AUTHORITY', text: 'reporta ao CEO' });
  assert.equal(r.ok, true);
  assert.equal(r.archived, false);
  assert.equal(r.clickup, 'skipped');
  assert.deepEqual(storage.candidates[urlOf('joao')].rejection, { kind: 'query', code: 'NO_AUTHORITY', text: 'reporta ao CEO' });
  assert.equal((await call({ type: 'candidate:queue', defId: 'Q01' })).queue.length, 0);
  assert.equal(fetchCalls.length, 0);
});

test('prospect:reject de contato sem task arquiva só localmente — não cria task para arquivar', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  await call({ type: 'event:log', url: urlOf('ana'), eventType: 'convite_enviado' });
  const r = await call({ type: 'prospect:reject', url: urlOf('ana'), code: 'NO_RESPONSE' });
  assert.equal(r.ok, true);
  assert.equal(r.archived, true);
  assert.equal(r.clickup, 'skipped');
  assert.equal(storage.contacts[urlOf('ana')].archived.kind, 'pitch');
  assert.equal(fetchCalls.length, 0);
});

test('prospect:reject de contato com task move a task para o status de arquivo', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  await call({ type: 'event:log', url: urlOf('ana'), eventType: 'mensagem_recebida' }); // cria a task
  fetchCalls = [];
  const r = await call({ type: 'prospect:reject', url: urlOf('ana'), code: 'NO_BUDGET', text: 'orçamento só em 2027' });
  assert.equal(r.clickup, 'ok');
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://api.clickup.com/api/v2/task/task1');
  assert.deepEqual(fetchCalls[0].body, {
    markdown_content: taskDescription(perfil('ana'), 'arquivado'),
    status: 'Arquivado',
  });
  assert.equal(storage.contacts[urlOf('ana')].archived.code, 'NO_BUDGET');
});

test('prospect:reopen devolve o candidato rejeitado à triagem, com a rejeição no histórico', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q01', profiles: [perfil('joao')] });
  await call({ type: 'prospect:reject', url: urlOf('joao'), code: 'WRONG_ROLE' });
  const r = await call({ type: 'prospect:reopen', url: urlOf('joao') });
  assert.equal(r.ok, true);
  assert.equal(r.reopened, 'candidate');
  const c = storage.candidates[urlOf('joao')];
  assert.equal(c.status, 'pending');
  assert.equal(c.rejection, undefined);
  assert.equal(c.events.at(-1).previous.code, 'WRONG_ROLE');
  assert.equal((await call({ type: 'candidate:queue', defId: 'Q01' })).queue.length, 1);
  // de volta à triagem, registrar a abordagem põe no funil normalmente
  assert.equal((await call({ type: 'event:log', url: urlOf('joao'), eventType: 'convite_enviado' })).promoted, true);
});

test('prospect:reopen devolve o contato arquivado à etapa em que estava e atualiza o card', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  await call({ type: 'event:log', url: urlOf('ana'), eventType: 'mensagem_recebida' }); // cria a task
  await call({ type: 'prospect:reject', url: urlOf('ana'), code: 'NO_TIMING' });
  fetchCalls = [];
  const r = await call({ type: 'prospect:reopen', url: urlOf('ana') });
  assert.equal(r.ok, true);
  assert.equal(r.estado, 'respondeu');
  assert.equal(r.clickup, 'ok');
  assert.equal(fetchCalls[0].url, 'https://api.clickup.com/api/v2/task/task1');
  assert.equal(storage.contacts[urlOf('ana')].archived, undefined);
  assert.equal((await call({ type: 'event:log', url: urlOf('ana'), eventType: 'reuniao_marcada' })).ok, true);
});

test('prospect:reopen recusa quem não está rejeitado nem arquivado', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  assert.equal((await call({ type: 'prospect:reopen', url: urlOf('ana') })).ok, false);
});

test('contact:add de quem foi rejeitado na triagem liga os registros (caso "Adicionar à fila" na aba Perfil)', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q02', profiles: [perfil('vitor')] });
  await call({ type: 'prospect:reject', url: urlOf('vitor'), code: 'WRONG_ROLE' });
  const r = await call({ type: 'contact:add', profile: perfil('vitor') });
  assert.equal(r.linked, true);
  const cand = storage.candidates[urlOf('vitor')];
  assert.equal(cand.status, 'prospected');
  assert.equal(cand.events.at(-1).type, 'candidate_linked');
  const contact = storage.contacts[urlOf('vitor')];
  assert.equal(contact.searchDefinitionId, 'Q02');
  assert.deepEqual(contact.tags, ['Q02', 'ICP-02', 'AI_INITIATIVE']);
});

test('ao recarregar a extensão, registros duplicados de versões anteriores são ligados', async () => {
  await call({ type: 'search:list' });
  await call({ type: 'candidate:capture', defId: 'Q02', profiles: [perfil('vitor')] });
  await call({ type: 'prospect:reject', url: urlOf('vitor'), code: 'WRONG_ROLE' });
  // estado deixado pela versão antiga: contato criado à parte, candidato ainda rejeitado
  storage.contacts = { [urlOf('vitor')]: { url: urlOf('vitor'), name: 'vitor', source: 'tool', events: [{ type: 'mensagem_enviada', ts: 1 }] } };
  onInstalled({ reason: 'update' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(storage.candidates[urlOf('vitor')].status, 'prospected');
  assert.equal(storage.contacts[urlOf('vitor')].searchDefinitionId, 'Q02');
});

test('ao recarregar a extensão, capturas antigas ganham a busca de origem como tag', async () => {
  storage.candidates = { [urlOf('bia')]: { url: urlOf('bia'), searchDefinitionId: 'Q04', status: 'pending', tags: [], events: [] } };
  storage.contacts = { [urlOf('caio')]: { url: urlOf('caio'), searchDefinitionId: 'Q03', tags: ['ICP-03'], events: [] } };
  onInstalled({ reason: 'update' });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(storage.candidates[urlOf('bia')].tags, ['Q04']);
  assert.deepEqual(storage.contacts[urlOf('caio')].tags, ['Q03', 'ICP-03']);
});

test('prospect:reject recusa motivo de query para quem já foi abordado', async () => {
  await call({ type: 'contact:add', profile: perfil('ana') });
  await call({ type: 'event:log', url: urlOf('ana'), eventType: 'convite_enviado' });
  const r = await call({ type: 'prospect:reject', url: urlOf('ana'), code: 'WRONG_ROLE' });
  assert.equal(r.ok, false);
});
