import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addProfile,
  appendEvent,
  archive,
  estadoFunil,
  funnelMetrics,
  normalizeProfileUrl,
  queueOf,
  reopen,
  semConfirmacao,
} from '../extension/lib/funnel.js';

const URL_A = 'https://www.linkedin.com/in/maria-silva';
const perfil = { url: `${URL_A}/?trk=abc`, name: 'Maria Silva', title: 'CEO', company: 'Acme' };

test('normaliza a URL do perfil (chave única)', () => {
  assert.equal(normalizeProfileUrl('https://br.linkedin.com/in/Maria-Silva/?x=1'), URL_A);
  assert.equal(normalizeProfileUrl('https://www.linkedin.com/company/acme'), null);
  assert.equal(normalizeProfileUrl('https://evil.com/in/maria-silva'), null);
  assert.equal(normalizeProfileUrl('lixo'), null);
});

test('contato adicionado pela extensão tem source "tool" e evento visita_perfil', () => {
  const { contacts, contact, created } = addProfile({}, perfil, 'tool', 1000);
  assert.equal(created, true);
  assert.equal(contact.source, 'tool');
  assert.deepEqual(contact.events, [{ type: 'visita_perfil', ts: 1000 }]);
  assert.equal(estadoFunil(contacts[URL_A]), 'adicionado');
  assert.equal(queueOf(contacts).length, 1);
});

test('captura duplicada anexa evento e não cria outro registro', () => {
  let { contacts } = addProfile({}, perfil, 'tool', 1000);
  ({ contacts } = addProfile(contacts, perfil, 'tool', 2000));
  assert.equal(Object.keys(contacts).length, 1);
  assert.equal(contacts[URL_A].events.length, 2);
});

test('mensagem_enviada + mensagem_recebida => respondeu', () => {
  let { contacts } = addProfile({}, perfil, 'tool', 1000);
  ({ contacts } = appendEvent(contacts, URL_A, 'mensagem_enviada', 2000));
  assert.equal(estadoFunil(contacts[URL_A]), 'mensagem_enviada');
  ({ contacts } = appendEvent(contacts, URL_A, 'mensagem_recebida', 3000));
  assert.equal(estadoFunil(contacts[URL_A]), 'respondeu');
});

test('revisitar o perfil não rebaixa o estado', () => {
  let { contacts } = addProfile({}, perfil, 'tool', 1000);
  ({ contacts } = appendEvent(contacts, URL_A, 'mensagem_recebida', 2000));
  ({ contacts } = addProfile(contacts, perfil, 'tool', 3000));
  assert.equal(estadoFunil(contacts[URL_A]), 'respondeu');
  assert.equal(queueOf(contacts).length, 0);
});

test('enviar convite ou mensagem tira o contato da fila', () => {
  let { contacts } = addProfile({}, perfil, 'tool', 1000);
  ({ contacts } = appendEvent(contacts, URL_A, 'convite_enviado', 2000));
  assert.equal(queueOf(contacts).length, 0);
});

test('evento desconhecido e contato inexistente são recusados', () => {
  const { contacts } = addProfile({}, perfil, 'tool', 1000);
  assert.throws(() => appendEvent(contacts, URL_A, 'x', 1));
  assert.throws(() => appendEvent(contacts, 'https://www.linkedin.com/in/outro', 'fechado', 1));
});

test('métricas contam só source "tool" e calculam conversão por etapa alcançada', () => {
  let contacts = {};
  const mk = (slug, source) => {
    const url = `https://www.linkedin.com/in/${slug}`;
    contacts = addProfile(contacts, { url, name: slug }, source, 1).contacts;
    return url;
  };
  const a = mk('a', 'tool');
  const b = mk('b', 'tool');
  mk('c', 'tool');
  mk('org', 'organic');
  for (const u of [a, b]) contacts = appendEvent(contacts, u, 'mensagem_enviada', 2).contacts;
  contacts = appendEvent(contacts, a, 'mensagem_recebida', 3).contacts;

  const m = funnelMetrics(contacts);
  assert.equal(m.total, 3);
  assert.deepEqual(m.counts, {
    adicionado: 1,
    mensagem_enviada: 1,
    respondeu: 1,
    reuniao_marcada: 0,
    fechado: 0,
    arquivado: 0,
  });
  assert.equal(m.conversions[0].rate, 2 / 3); // adicionado -> mensagem_enviada
  assert.equal(m.conversions[1].rate, 1 / 2); // mensagem_enviada -> respondeu
  assert.equal(m.conversions[2].rate, 0); // respondeu -> reuniao_marcada
  assert.equal(m.conversions[3].rate, null); // ninguém chegou em reuniao_marcada
});

test('arquivar antes de qualquer prospecção usa motivo de query', () => {
  let { contacts } = addProfile({}, perfil, 'tool', 1000);
  const r = archive(contacts, URL_A, { code: 'WRONG_ROLE' }, 2000);
  assert.equal(estadoFunil(r.contact), 'arquivado');
  assert.deepEqual(r.contact.archived, { kind: 'query', code: 'WRONG_ROLE', text: null, ts: 2000, fromStage: 'adicionado' });
  assert.throws(() => archive(contacts, URL_A, { code: 'NO_BUDGET' }, 2000)); // motivo de pitch não vale aqui
});

test('arquivar depois de conversar usa motivo de pitch e preserva o histórico da conversão', () => {
  let { contacts } = addProfile({}, perfil, 'tool', 1000);
  ({ contacts } = appendEvent(contacts, URL_A, 'mensagem_enviada', 2000));
  ({ contacts } = appendEvent(contacts, URL_A, 'mensagem_recebida', 3000));
  const r = archive(contacts, URL_A, { code: 'NO_TIMING', text: 'volta a falar em março' }, 4000);
  assert.equal(r.contact.archived.kind, 'pitch');
  assert.equal(r.contact.archived.fromStage, 'respondeu');
  assert.deepEqual(r.contact.events.at(-1), { type: 'arquivado', ts: 4000, kind: 'pitch', code: 'NO_TIMING', text: 'volta a falar em março' });

  const m = funnelMetrics(r.contacts);
  assert.equal(m.counts.arquivado, 1);
  assert.equal(m.counts.respondeu, 0);
  assert.equal(m.reached[2], 1); // chegou a "respondeu" — continua contando na conversão
  assert.throws(() => appendEvent(r.contacts, URL_A, 'reuniao_marcada', 5000), /arquivado/);
});

test('contatos vindos da busca entram nas métricas; orgânicos não', () => {
  let contacts = addProfile({}, perfil, 'search_capture', 1).contacts;
  contacts = addProfile(contacts, { url: 'https://www.linkedin.com/in/org' }, 'organic', 1).contacts;
  assert.equal(funnelMetrics(contacts).total, 1);
});

test('sem confirmação só após 48h em mensagem_enviada', () => {
  let { contacts } = addProfile({}, perfil, 'tool', 0);
  ({ contacts } = appendEvent(contacts, URL_A, 'mensagem_enviada', 1000));
  const h = 3600 * 1000;
  assert.equal(semConfirmacao(contacts[URL_A], 1000 + 47 * h), false);
  assert.equal(semConfirmacao(contacts[URL_A], 1000 + 48 * h), true);
  ({ contacts } = appendEvent(contacts, URL_A, 'mensagem_recebida', 2000));
  assert.equal(semConfirmacao(contacts[URL_A], 1000 + 72 * h), false);
});

test('reopen() devolve o contato arquivado à etapa de onde saiu, mantendo o arquivamento no histórico', () => {
  const url = 'https://www.linkedin.com/in/ana';
  let { contacts } = addProfile({}, { url, name: 'Ana' }, 'tool', 1);
  ({ contacts } = appendEvent(contacts, url, 'mensagem_enviada', 2));
  ({ contacts } = archive(contacts, url, { code: 'NO_RESPONSE' }, 3));
  const { contacts: next, contact } = reopen(contacts, url, 4);
  assert.equal(estadoFunil(contact), 'mensagem_enviada');
  assert.equal(contact.archived, undefined);
  assert.deepEqual(contact.events.at(-1), { type: 'reaberto', ts: 4, toStage: 'mensagem_enviada', previous: { kind: 'pitch', code: 'NO_RESPONSE', text: null, ts: 3, fromStage: 'mensagem_enviada' } });
  // segue o funil normalmente e pode ser arquivado de novo
  const { contact: c2 } = appendEvent(next, url, 'mensagem_recebida', 5);
  assert.equal(estadoFunil(c2), 'respondeu');
  assert.throws(() => reopen(next, url, 6), /não está arquivado/);
});

test('funnelMetrics() ignora o evento reaberto ao calcular a etapa alcançada', () => {
  const url = 'https://www.linkedin.com/in/ana';
  let { contacts } = addProfile({}, { url, name: 'Ana' }, 'tool', 1);
  ({ contacts } = appendEvent(contacts, url, 'mensagem_enviada', 2));
  ({ contacts } = archive(contacts, url, {}, 3));
  ({ contacts } = reopen(contacts, url, 4));
  const m = funnelMetrics(contacts);
  assert.equal(m.counts.mensagem_enviada, 1);
  assert.equal(m.counts.arquivado, 0);
});
