import { ARQUIVADO, ESTADOS, estadoFunil, funnelMetrics, semConfirmacao } from './lib/funnel.js';
import { getAll } from './lib/store.js';

const $ = (id) => document.getElementById(id);
const LABEL = {
  adicionado: 'Adicionado',
  mensagem_enviada: 'Mensagem enviada',
  respondeu: 'Respondeu',
  reuniao_marcada: 'Reunião marcada',
  fechado: 'Fechado',
  arquivado: 'Arquivado',
};
const pct = (r) => (r === null ? '—' : `${Math.round(r * 100)}%`);

function cell(text, cls) {
  const td = document.createElement('td');
  td.textContent = text;
  if (cls) td.className = cls;
  return td;
}

function row(...cells) {
  const tr = document.createElement('tr');
  tr.append(...cells);
  return tr;
}

async function render() {
  const { contacts, pendingClickUp, alerts } = await getAll();
  const now = Date.now();

  const alertText = Object.values(alerts).join(' · ');
  $('alert').hidden = !alertText;
  $('alert').textContent = alertText;
  // Conta pendências + contatos ainda sem card (o flush faz o backfill deles).
  const pending = (await chrome.runtime.sendMessage({ type: 'summary' }))?.pending ?? pendingClickUp.length;
  $('flush').hidden = !pending;
  $('flush').textContent = `Reenviar pendências do ClickUp (${pending})`;

  const m = funnelMetrics(contacts);
  $('funnel').replaceChildren(
    ...ESTADOS.map((estado, i) =>
      row(
        cell(LABEL[estado]),
        cell(m.counts[estado], 'num'),
        cell(i === 0 ? '—' : pct(m.conversions[i - 1].rate), 'num'),
      ),
    ),
    row(cell(LABEL[ARQUIVADO]), cell(m.counts[ARQUIVADO], 'num'), cell('—', 'num')),
  );

  const list = Object.values(contacts).sort((a, b) => {
    const last = (c) => Math.max(...c.events.map((e) => e.ts));
    return last(b) - last(a);
  });
  $('empty').hidden = list.length > 0;
  $('contacts').replaceChildren(
    ...list.map((c) => {
      const nameTd = document.createElement('td');
      const a = document.createElement('a');
      a.href = c.url;
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.textContent = c.name || c.url;
      nameTd.append(a);
      return row(
        nameTd,
        cell(c.company || '—'),
        cell(LABEL[estadoFunil(c)] || '—'),
        cell(c.source === 'organic' ? 'Orgânica' : 'Ativa'),
        cell(semConfirmacao(c, now) ? 'sem confirmação de leitura/resposta' : '', 'muted'),
      );
    }),
  );
}

$('flush').addEventListener('click', async () => {
  $('flush').disabled = true;
  const r = await chrome.runtime.sendMessage({ type: 'clickup:flush' });
  $('msg').textContent = r.remaining ? `Ainda pendentes: ${r.remaining}` : 'ClickUp sincronizado.';
  $('flush').disabled = false;
  render();
});

render();
