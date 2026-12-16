import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPilotReport, extractDraft, extractInsights } from '../extension/lib/rapport.js';

test('extractInsights lê a lista numerada e ignora texto antes/depois', () => {
  const text = 'Aqui estão os insights:\n1. Primeiro ângulo\n2. Segundo ângulo\n3. Terceiro ângulo\nEspero que ajude.';
  assert.deepEqual(extractInsights(text), ['Primeiro ângulo', 'Segundo ângulo', 'Terceiro ângulo']);
});

test('extractInsights corta em 3 mesmo se vier mais', () => {
  const text = '1. A\n2. B\n3. C\n4. D';
  assert.deepEqual(extractInsights(text), ['A', 'B', 'C']);
});

test('extractInsights devolve [] sem linhas numeradas', () => {
  assert.deepEqual(extractInsights('só prosa, sem lista'), []);
});

test('extractDraft pega o texto entre os marcadores', () => {
  const text = 'Ideia inicial.\n---RASCUNHO---\nAssunto: Oi\n\nCorpo da mensagem.\n---FIM---\nMais alguma coisa.';
  assert.equal(extractDraft(text), 'Assunto: Oi\n\nCorpo da mensagem.');
});

test('extractDraft devolve null sem marcadores', () => {
  assert.equal(extractDraft('conversa comum, sem rascunho ainda'), null);
});

test('buildPilotReport lista cada sessão com insights e rascunho', () => {
  const sessions = {
    'https://www.linkedin.com/in/ana': {
      name: 'Ana',
      title: 'COO',
      company: 'Acme',
      insights: ['Ângulo 1'],
      draft: 'Texto final',
      history: [{ role: 'user', text: 'oi' }],
    },
  };
  const md = buildPilotReport(sessions, { title: 'Piloto Q05' });
  assert.match(md, /# Piloto Q05/);
  assert.match(md, /## Ana/);
  assert.match(md, /Ângulo 1/);
  assert.match(md, /Texto final/);
});

test('buildPilotReport com objeto vazio não quebra', () => {
  assert.match(buildPilotReport({}), /0 lead\(s\)/);
});
