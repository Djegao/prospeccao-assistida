import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byCurrentSearch, capture, linkAll, linkToContact, promote, queueOf, reject, reopen, searchPeople, setAnalysis, tag, tagWithOrigin } from '../extension/lib/candidates.js';
import { addProfile } from '../extension/lib/funnel.js';

const URL_A = 'https://www.linkedin.com/in/joao-silva';
const Q01 = { searchDefinitionId: 'Q01', searchVersion: 1 };
const perfil = { url: `${URL_A}/?trk=x`, name: 'João Silva', title: 'Head of Product', company: 'Acme' };

test('capture() aceita tags iniciais herdadas da hipótese da busca', () => {
  const { candidate } = capture({}, {}, perfil, { ...Q01, initialTags: ['ICP-01', 'NEW_ROLE'] }, 1000);
  assert.deepEqual(candidate.tags, ['ICP-01', 'NEW_ROLE']);
});

test('capture() guarda a página de resultados de origem (para "voltar aos resultados")', () => {
  const searchUrl = 'https://www.linkedin.com/search/results/people/?keywords=CPO&page=2';
  const { candidate } = capture({}, {}, perfil, { ...Q01, searchUrl }, 1000);
  assert.equal(candidate.searchUrl, searchUrl);
});

test('capture() cria candidato pendente com evento candidate_captured', () => {
  const { candidates, candidate, created } = capture({}, {}, perfil, Q01, 1000);
  assert.equal(created, true);
  assert.equal(candidate.status, 'pending');
  assert.equal(candidate.searchDefinitionId, 'Q01');
  assert.deepEqual(candidate.events, [{ type: 'candidate_captured', ts: 1000 }]);
  assert.equal(candidates[URL_A].url, URL_A);
});

test('capture() repetida não cria segundo registro', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  const r2 = capture(candidates, {}, perfil, Q01, 2000);
  assert.equal(r2.created, false);
  assert.equal(Object.keys(r2.candidates).length, 1);
});

test('recaptura corrige nome/cargo/empresa de pendente, preservando tags e análise', () => {
  const ruim = { url: URL_A, name: 'João Silva João Silva • 2ºHead', title: '', company: '' };
  let { candidates } = capture({}, {}, ruim, Q01, 1000);
  candidates = tag(candidates, URL_A, ['ICP-01']);
  candidates = setAnalysis(candidates, URL_A, { notes: 'nota' });
  const searchUrl = 'https://www.linkedin.com/search/results/people/?keywords=x';
  ({ candidates } = capture(candidates, {}, perfil, { ...Q01, searchUrl }, 2000));
  const c = candidates[URL_A];
  assert.deepEqual([c.name, c.title, c.company], ['João Silva', 'Head of Product', 'Acme']);
  assert.deepEqual(c.tags, ['ICP-01']);
  assert.equal(c.analysis.notes, 'nota');
  assert.equal(c.searchUrl, searchUrl);
  assert.equal(c.capturedAt, 1000); // mantém a posição original na fila
});

test('recaptura não mexe em candidato já decidido', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  ({ candidates } = reject(candidates, URL_A, {}, 2000));
  ({ candidates } = capture(candidates, {}, { ...perfil, name: 'Outro Nome' }, Q01, 3000));
  assert.equal(candidates[URL_A].name, 'João Silva');
});

test('capture() de alguém que já é Contact vira status duplicate', () => {
  const { contacts } = addProfile({}, perfil, 'tool', 500);
  const { candidate } = capture({}, contacts, perfil, Q01, 1000);
  assert.equal(candidate.status, 'duplicate');
  assert.equal(candidate.contactId, URL_A);
});

test('queueOf() só lista pendentes, mais antigo primeiro', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 2000);
  const outro = { url: 'https://www.linkedin.com/in/maria', name: 'Maria' };
  ({ candidates } = capture(candidates, {}, outro, Q01, 1000));
  const fila = queueOf(candidates);
  assert.equal(fila.length, 2);
  assert.equal(fila[0].url, 'https://www.linkedin.com/in/maria');
});

test('tag() e setAnalysis() atualizam o candidato existente', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  candidates = tag(candidates, URL_A, ['NEW_ROLE']);
  candidates = setAnalysis(candidates, URL_A, { confidence: 'high', trigger: 'NEW_ROLE' });
  assert.deepEqual(candidates[URL_A].tags, ['NEW_ROLE']);
  assert.equal(candidates[URL_A].analysis.confidence, 'high');
});

test('promote() cria o Contact com metadados da busca e a análise da triagem, e tira da fila', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  candidates = tag(candidates, URL_A, ['NEW_ROLE']);
  candidates = setAnalysis(candidates, URL_A, { confidence: 'high', notes: 'assumiu há 2 meses' });
  const r = promote(candidates, {}, URL_A, 2000);
  assert.equal(r.candidate.status, 'prospected');
  assert.equal(r.candidate.contactId, URL_A);
  assert.equal(r.candidate.events.at(-1).type, 'candidate_prospected');
  assert.equal(r.contact.source, 'search_capture');
  assert.equal(r.contact.searchDefinitionId, 'Q01');
  assert.deepEqual(r.contact.tags, ['NEW_ROLE']);
  assert.equal(r.contact.analysis.notes, 'assumiu há 2 meses');
  assert.equal(queueOf(r.candidates).length, 0);
});

test('promote() recusa candidato que não está pendente', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  ({ candidates } = promote(candidates, {}, URL_A, 2000));
  assert.throws(() => promote(candidates, {}, URL_A, 3000));
});

test('reject() na triagem usa motivo de query e preserva o histórico', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  const r = reject(candidates, URL_A, { code: 'NO_AUTHORITY', text: ' reporta ao CPO ' }, 2000);
  const esperado = { kind: 'query', code: 'NO_AUTHORITY', text: 'reporta ao CPO' };
  assert.equal(r.candidate.status, 'rejected');
  assert.deepEqual(r.candidate.rejection, esperado);
  assert.deepEqual(r.candidate.events.at(-1), { type: 'candidate_rejected', ts: 2000, ...esperado });
  assert.equal(queueOf(r.candidates).length, 0);
  assert.equal(r.candidates[URL_A].url, URL_A); // continua existindo, só fora da fila
});

test('reject() aceita rejeição sem motivo e recusa motivo de outra etapa ou inexistente', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  assert.deepEqual(reject(candidates, URL_A, undefined, 2000).candidate.rejection, { kind: 'query', code: null, text: null });
  assert.throws(() => reject(candidates, URL_A, { code: 'NAO_GOSTEI' }, 2000));
  assert.throws(() => reject(candidates, URL_A, { code: 'NO_BUDGET' }, 2000)); // motivo de pitch
});

test('searchPeople() ignora maiúsculas e acentos e aceita palavras em qualquer ordem', () => {
  let { candidates } = capture({}, {}, { url: 'https://www.linkedin.com/in/pmorita', name: 'Pedro H. Morita', title: 'CPO', company: 'Loja Íris' }, Q01, 1000);
  ({ candidates } = capture(candidates, {}, perfil, Q01, 1001));
  const nomes = (t) => searchPeople(candidates, {}, t).map((p) => p.name);
  assert.deepEqual(nomes('pedro morita'), ['Pedro H. Morita']);
  assert.deepEqual(nomes('MORITA pedro'), ['Pedro H. Morita']);
  assert.deepEqual(nomes('joao'), ['João Silva']); // sem acento acha com acento
  assert.deepEqual(nomes('iris'), ['Pedro H. Morita']); // empresa
  assert.deepEqual(nomes('head acme'), ['João Silva']); // cargo + empresa
  assert.deepEqual(nomes('p'), []); // termo curto demais
  assert.deepEqual(nomes('pedro silva'), []); // todas as palavras precisam casar
});

test('searchPeople() cobre todas as buscas e status; o Contact prevalece e pendentes vêm primeiro', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  const ana = { url: 'https://www.linkedin.com/in/ana-silva', name: 'Ana Silva' };
  const bia = { url: 'https://www.linkedin.com/in/bia-silva', name: 'Bia Silva' };
  ({ candidates } = capture(candidates, {}, ana, { searchDefinitionId: 'Q02', searchVersion: 1 }, 1001));
  ({ candidates } = capture(candidates, {}, bia, Q01, 1002));
  ({ candidates } = reject(candidates, bia.url, {}, 2000));
  const r = promote(candidates, {}, URL_A, 3000); // João entra no funil
  const found = searchPeople(r.candidates, r.contacts, 'silva');
  assert.deepEqual(found.map((p) => p.name), ['Ana Silva', 'João Silva', 'Bia Silva']); // pendente, contato, rejeitado
  assert.ok(found[1].contact && found[1].candidate);
});

test('byCurrentSearch() filtra a fila por Search Definition', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  const outro = { url: 'https://www.linkedin.com/in/maria' };
  ({ candidates } = capture(candidates, {}, outro, { searchDefinitionId: 'Q02', searchVersion: 1 }, 1000));
  assert.equal(byCurrentSearch(candidates, 'Q01').length, 1);
  assert.equal(byCurrentSearch(candidates, 'Q02').length, 1);
});

test('reopen() volta o rejeitado para pendente e guarda a rejeição no evento', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  ({ candidates } = reject(candidates, URL_A, { code: 'WRONG_ROLE' }, 2000));
  const { candidate } = reopen(candidates, URL_A, 3000);
  assert.equal(candidate.status, 'pending');
  assert.equal(candidate.rejection, undefined);
  assert.equal(candidate.events.at(-1).type, 'candidate_reopened');
  assert.equal(candidate.events.at(-1).previous.code, 'WRONG_ROLE');
  assert.throws(() => reopen({ [URL_A]: candidate }, URL_A, 4000), /não está rejeitado/);
});

test('linkToContact() liga candidato pendente ou rejeitado ao contato criado à parte', () => {
  let { candidates } = capture({}, {}, perfil, { ...Q01, initialTags: ['ICP-01'] }, 1000);
  ({ candidates } = reject(candidates, URL_A, { code: 'WRONG_ROLE' }, 2000));
  const { contacts } = addProfile({}, perfil, 'tool', 3000);
  const r = linkToContact(candidates, contacts, URL_A, 4000);
  assert.equal(r.linked, true);
  assert.equal(r.candidates[URL_A].status, 'prospected');
  assert.equal(r.candidates[URL_A].contactId, URL_A);
  assert.equal(r.contacts[URL_A].searchDefinitionId, 'Q01');
  assert.deepEqual(r.contacts[URL_A].tags, ['ICP-01']);
  // sem contato, ou candidato já no funil: nada muda
  assert.equal(linkToContact(candidates, {}, URL_A, 4000).linked, false);
  assert.equal(linkToContact(r.candidates, r.contacts, URL_A, 5000).linked, false);
});

test('linkAll() repara todos os pares de uma vez', () => {
  let { candidates } = capture({}, {}, perfil, Q01, 1000);
  const { contacts } = addProfile({}, perfil, 'tool', 2000);
  const r = linkAll(candidates, contacts, 3000);
  assert.equal(r.linked, 1);
  assert.equal(r.candidates[URL_A].status, 'prospected');
});

test('tagWithOrigin() põe a busca de origem nas tags de quem não a tem, sem duplicar', () => {
  const candidates = { a: { url: 'a', searchDefinitionId: 'Q01', tags: ['ICP-01'] }, b: { url: 'b', searchDefinitionId: 'Q01', tags: ['Q01'] } };
  const contacts = { c: { url: 'c', tags: ['X'] }, d: { url: 'd', searchDefinitionId: 'Q02' } };
  const r = tagWithOrigin(candidates, contacts);
  assert.equal(r.changed, 2);
  assert.deepEqual(r.candidates.a.tags, ['Q01', 'ICP-01']);
  assert.deepEqual(r.candidates.b.tags, ['Q01']);
  assert.deepEqual(r.contacts.c.tags, ['X']); // sem busca de origem (adicionado pela aba Perfil)
  assert.deepEqual(r.contacts.d.tags, ['Q02']);
});
