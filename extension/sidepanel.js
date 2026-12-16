// Painel lateral: acompanha a aba ativa do LinkedIn e concentra captura, mensagem,
// fila e funil. Conversa com o service worker por mensagens e com o content script
// (só leitura de perfil e inserção de texto) por chrome.tabs.sendMessage.

import { DAILY_REFERENCE, dailyRatio, gradientColor } from './lib/cadence.js';
import { ARQUIVADO, ESTADOS, estadoFunil, funnelMetrics, normalizeProfileUrl, reasonKindFor, semConfirmacao } from './lib/funnel.js';
import { getAll } from './lib/store.js';
import { ALL_REASONS, REASONS } from './lib/rejection.js';
import { searchPeople } from './lib/candidates.js';
import { buildExport, exportFileName } from './lib/export.js';

const $ = (id) => document.getElementById(id);
// Em extensão sem compactação, o painel relê os arquivos ao reabrir, mas o
// service worker só atualiza com "Recarregar" em chrome://extensions. Um
// comando novo que ele ainda não conhece indica esse descompasso.
const send = async (msg) => {
  const res = await chrome.runtime.sendMessage(msg);
  if (res?.error === 'Mensagem desconhecida') {
    return { ...res, error: 'A extensão foi atualizada só em parte. Recarregue-a em chrome://extensions e tente de novo — nada foi gravado.' };
  }
  return res;
};

const ESTADO_LABEL = {
  adicionado: 'Adicionado',
  mensagem_enviada: 'Mensagem enviada',
  respondeu: 'Respondeu',
  reuniao_marcada: 'Reunião marcada',
  fechado: 'Fechado',
  arquivado: 'Arquivado',
};
const EVENTOS = [
  ['convite_enviado', 'Convite enviado'],
  ['mensagem_enviada', 'Mensagem enviada'],
  ['mensagem_recebida', 'Recebi resposta'],
  ['reuniao_marcada', 'Reunião marcada'],
  ['fechado', 'Negócio fechado'],
];
const EVENTO_LABEL = {
  visita_perfil: 'Perfil visitado',
  convite_enviado: 'Convite enviado',
  mensagem_enviada: 'Mensagem enviada',
  mensagem_recebida: 'Resposta recebida',
  reuniao_marcada: 'Reunião marcada',
  fechado: 'Negócio fechado',
  arquivado: 'Arquivado',
  reaberto: 'Reaberto',
};
const LIMITE_NOTA_CONVITE = 300;

// ---- painel de motivos (triagem e funil) -------------------------------------

const REASON_HINT = {
  query: 'opcional: ajuda a refinar a query',
  pitch: 'opcional: ajuda a refinar a oferta e o pitch',
};

// Um clique no motivo já rejeita. `onReject` devolve true se deu certo.
function openReasonPanel(panel, kind, { onReject, hideWhileOpen, onClose }) {
  panel.onClose = onClose;
  const head = el('div');
  head.append(el('b', '', 'Por que rejeitar?'), document.createTextNode(' '), el('span', 'muted small', REASON_HINT[kind]));
  const text = document.createElement('input');
  text.placeholder = 'Comentário (opcional)';
  text.autocomplete = 'off';
  const chips = el('div', 'reason-chips');
  chips.setAttribute('role', 'group');
  chips.setAttribute('aria-label', 'Motivo');
  const run = async (code) => {
    panel.querySelectorAll('button').forEach((b) => (b.disabled = true));
    const ok = await onReject({ code, text: text.value });
    panel.querySelectorAll('button').forEach((b) => (b.disabled = false));
    if (ok) closeReasonPanel(panel, hideWhileOpen);
  };
  for (const [code, label] of Object.entries(REASONS[kind])) {
    const b = el('button', 'btn', label);
    b.addEventListener('click', () => run(code));
    chips.append(b);
  }
  const none = el('button', 'linklike', 'Rejeitar sem motivo →');
  none.addEventListener('click', () => run(null));
  const cancel = el('button', 'linklike cancel', 'Cancelar');
  cancel.addEventListener('click', () => closeReasonPanel(panel, hideWhileOpen));
  const row = el('div', 'row between');
  row.append(none, cancel);
  panel.replaceChildren(head, text, chips, row);
  panel.hidden = false;
  if (hideWhileOpen) hideWhileOpen.hidden = true;
}

function closeReasonPanel(panel, hidden) {
  panel.hidden = true;
  panel.replaceChildren();
  if (hidden) hidden.hidden = false;
  const cb = panel.onClose;
  panel.onClose = null;
  cb?.();
}

const CONFIDENCE = ['low', 'medium', 'high'];
const CONFIDENCE_LABEL = { low: 'Baixa', medium: 'Média', high: 'Alta' };
const TAG_GROUPS = {
  ICP: ['ICP-01', 'ICP-02', 'ICP-03', 'ICP-04'],
  Trigger: ['NEW_ROLE', 'PROMOTION', 'AI_INITIATIVE', 'GROWTH', 'HIRING', 'REORG', 'NEW_MANDATE', 'RECENT_POST'],
  Problema: [
    'PRODUCT_LEADERSHIP', 'PRODUCT_ENGINEERING', 'ROADMAP', 'DISCOVERY', 'PRODUCT_STRATEGY',
    'AI_TRANSFORMATION', 'ORG_SCALING', 'EXECUTIVE_BOTTLENECK',
  ],
  Oferta: [
    'PRODUCT_LEADERSHIP_SPRINT', 'AI_TRANSFORMATION_SPRINT', 'PRODUCT_ORG_RECOVERY', 'EXECUTIVE_PRODUCT_PARTNER',
    'NETWORKING_VAGA',
  ],
};
// Tag livre no mesmo formato do vocabulário, para não virar variante ("new role" ≠ "NEW_ROLE").
const normalizeTag = (t) => t.trim().toUpperCase().replace(/\s+/g, '_');

const S = {
  tab: null, // aba ativa
  url: null, // URL normalizada do perfil aberto (null se a aba não é um perfil)
  info: null, // resposta de contact:get
  goal: 'primeiro_contato',
  drafts: new Map(), // rascunho por perfil, para não perder ao trocar de aba
  summary: null,
  waitUntil: 0,
  searchDefinitions: {},
  currentDefId: null,
  candidateQueue: [],
  analysisUrl: null, // candidato aberto na tela de análise (null = tela de lista)
  tags: [], // tags em edição do candidato aberto
  companyUrl: '', // link /company/ achado na última leitura do perfil (para o painel Rapport)
  rapport: null, // sessão do painel Rapport (experiment/auto-inmail) para o perfil aberto
  defaultOffer: '', // settings.offerContext, usado como valor inicial da oferta no Rapport
};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

let toastTimer;
function toast(text, kind = '') {
  const t = $('toast');
  clearTimeout(toastTimer);
  t.hidden = !text;
  if (!text) return;
  t.textContent = text;
  t.className = `toast ${kind}`;
  toastTimer = setTimeout(() => (t.hidden = true), kind === 'err' ? 9000 : 4500);
}

async function copyText(text, okMessage) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMessage, 'ok');
  } catch {
    toast('Não foi possível copiar — selecione o texto e use Ctrl+C.', 'err');
  }
}

// ---- abas do painel --------------------------------------------------------

function showTab(name) {
  for (const b of document.querySelectorAll('.tabs [role="tab"]')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === name));
  }
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${name}`;
  if (name === 'funil') renderFunnel();
  if (name === 'busca') refreshCandidateQueue();
  if (name === 'rapport') renderRapport();
  try {
    localStorage.setItem('wsp-tab', name);
  } catch {}
}

const visibleTab = () => document.querySelector('.tabs [aria-selected="true"]').dataset.tab;

// ---- cabeçalho, alerta e fila ---------------------------------------------

async function refreshSummary() {
  const s = await send({ type: 'summary' });
  if (!s?.ok) return;
  S.summary = s;
  S.waitUntil = Date.now() + s.waitMs;

  // Alerta discreto de ritmo: sem teto que bloqueie, só a cor (verde → vermelho)
  // conforme o dia se aproxima da referência configurada.
  const ratio = dailyRatio(s.used, s.reference);
  const color = gradientColor(ratio);
  $('used').textContent = String(s.used);
  $('used').style.color = color;
  $('meter').style.width = `${Math.min(100, ratio * 100)}%`;
  $('meter').style.background = color;
  $('capBox').title = `${s.used} ${s.used === 1 ? 'prospecção' : 'prospecções'} hoje — referência de ritmo: ${DAILY_REFERENCE}/dia`;

  const alerts = Object.values(s.alerts || {});
  // O botão mora dentro do alerta: com pendências (ou cards a criar) o bloco aparece mesmo sem erro.
  $('alert').hidden = !alerts.length && !s.pending;
  $('alertText').textContent = alerts.length
    ? alerts.join(' · ')
    : `ClickUp: ${s.pending} ${s.pending === 1 ? 'contato' : 'contatos'} a sincronizar`;
  $('flush').hidden = !s.pending;
  $('flush').textContent = s.pending > 1 ? `Reenviar (${s.pending})` : 'Reenviar';

  $('qn').textContent = s.queue.length;
  $('queue').replaceChildren(
    ...s.queue.map((c, i) => {
      const li = el('li');
      const who = el('div', 'grow');
      who.append(el('div', 'trunc', c.name || c.url), el('div', 'sub trunc', c.company || '—'));
      li.append(el('span', 'rank', String(i + 1)), who);
      return li;
    }),
  );
  $('queueEmpty').hidden = s.queue.length > 0;
  tickWait();
}

// Contagem regressiva do espaçamento de segurança e estado do botão "próximo".
function tickWait() {
  const s = S.summary;
  if (!s) return;
  const wait = Math.max(0, S.waitUntil - Date.now());
  // Na triagem o espaçamento é um aviso: o envio é feito por você no LinkedIn.
  $('anWait').hidden = wait <= 0;
  if (wait > 0) $('anWait').textContent = `Espaçamento de segurança: aguarde ${Math.ceil(wait / 1000)}s antes do próximo envio no LinkedIn.`;
  const blocked = wait > 0 || !s.queue.length;
  $('next').disabled = blocked;
  $('emptyNext').disabled = blocked;
  $('nextMsg').textContent =
    wait > 0
      ? `Próxima ação liberada em ${Math.ceil(wait / 1000)}s (espaçamento de segurança).`
      : s.queue.length
        ? 'Pronto para o próximo perfil.'
        : 'Fila vazia.';
}

async function openNext() {
  const r = await send({ type: 'queue:next' });
  await refreshSummary();
  if (!r.ok) return toast(r.error, 'err');
  const t = await getActiveTab();
  if (t?.id && /^https:\/\/([^/]+\.)?linkedin\.com\//.test(t.url || '')) {
    await chrome.tabs.update(t.id, { url: r.url });
  } else {
    await chrome.tabs.create({ url: r.url });
  }
  showTab('perfil');
}

// ---- aba ativa e perfil ------------------------------------------------------

async function getActiveTab() {
  let [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!t) [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t;
}

function saveDraft() {
  if (!S.url) return;
  S.drafts.set(S.url, { draft: $('draft').value, extra: $('extra').value, goal: S.goal });
}

function setGoal(goal) {
  S.goal = goal;
  for (const b of document.querySelectorAll('#goal button')) {
    b.setAttribute('aria-pressed', String(b.dataset.goal === goal));
  }
  updateCount();
}

function updateCount() {
  const n = $('draft').value.length;
  const over = S.goal === 'primeiro_contato' && n > LIMITE_NOTA_CONVITE;
  $('count').textContent = over
    ? `${n} caracteres — acima de ${LIMITE_NOTA_CONVITE} (limite da nota de convite)`
    : `${n} caracteres`;
  $('count').style.color = over ? 'var(--err)' : '';
}

function updateAvatar() {
  const parts = $('name').value.trim().split(/\s+/).filter(Boolean);
  $('avatar').textContent = parts.length
    ? (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase()
    : '?';
}

let checking = false;
async function checkTab() {
  if (checking) return;
  checking = true;
  try {
    S.tab = (await getActiveTab()) ?? null;
    const url = normalizeProfileUrl(S.tab?.url || '');
    if (url === S.url) return;
    saveDraft();
    S.url = url;
    S.companyUrl = '';
    await loadProfile();
    await loadRapport();
  } finally {
    checking = false;
  }
}

async function loadProfile() {
  const forUrl = S.url;
  $('empty').hidden = !!forUrl;
  $('profile').hidden = !forUrl;
  if (!forUrl) {
    S.info = null;
    return;
  }

  closeReasonPanel($('pfRejectPanel'), $('pfReject'));
  const saved = S.drafts.get(forUrl);
  $('draft').value = saved?.draft ?? '';
  $('extra').value = saved?.extra ?? '';
  setGoal(saved?.goal ?? 'primeiro_contato');

  const info = await send({ type: 'contact:get', url: forUrl });
  if (S.url !== forUrl) return; // o usuário já mudou de perfil
  S.info = info;
  const c = info.contact;
  for (const k of ['name', 'title', 'company']) {
    $(k).value = c?.[k] ?? '';
    $(k).dataset.auto = c ? '0' : '1'; // '1' = pode ser sobrescrito pela leitura da página
  }
  updateAvatar();
  renderProfile();

  // O LinkedIn desenha o perfil aos poucos: lê de novo enquanto os campos são "automáticos".
  if (!c) for (const delay of [600, 1800, 4000, 8000]) setTimeout(() => readDom(forUrl, delay === 8000), delay);
}

// Copia um diagnóstico da leitura da página, para ajustar os seletores se o LinkedIn mudar o layout.
async function copyDiagnostic() {
  if (!S.tab) return;
  let r;
  try {
    r = await chrome.tabs.sendMessage(S.tab.id, { type: 'profile:debug' });
  } catch {
    return toast('Não consegui falar com a página. Recarregue a aba do LinkedIn (F5).', 'err');
  }
  if (!r?.ok) return toast('Diagnóstico indisponível.', 'err');
  await copyText(r.text, 'Diagnóstico copiado — cole no chat.');
}

async function rereadPage() {
  if (!S.url) return;
  for (const k of ['name', 'title', 'company']) if (!$(k).value.trim()) $(k).dataset.auto = '1';
  await readDom(S.url, true);
  toast($('title').value || $('company').value ? 'Leitura atualizada.' : 'A página não trouxe cargo/empresa — preencha manualmente.', $('title').value || $('company').value ? 'ok' : 'err');
}

async function readDom(forUrl, lastTry = false) {
  if (S.url !== forUrl || !S.tab) return;
  let r;
  try {
    r = await chrome.tabs.sendMessage(S.tab.id, { type: 'profile:read' });
  } catch {
    if (lastTry && !$('name').value) {
      toast('Não consegui ler a página. Recarregue a aba do LinkedIn (F5) ou preencha os campos.', 'err');
    }
    return;
  }
  if (S.url !== forUrl || !r?.ok || normalizeProfileUrl(r.url) !== forUrl) return;
  for (const k of ['name', 'title', 'company']) {
    if ($(k).dataset.auto === '1' && r[k]) $(k).value = r[k];
  }
  if (r.companyUrl) S.companyUrl = r.companyUrl;
  updateAvatar();
}

// Próximo passo sugerido, a partir do estado e do histórico do contato.
function recommended(contact) {
  const estado = estadoFunil(contact);
  const teveConvite = contact.events.some((e) => e.type === 'convite_enviado');
  if (estado === 'adicionado') return teveConvite ? 'mensagem_enviada' : 'convite_enviado';
  if (estado === 'mensagem_enviada') return 'mensagem_recebida';
  if (estado === 'respondeu') return 'reuniao_marcada';
  if (estado === 'reuniao_marcada') return 'fechado';
  return null;
}

const fmtDate = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// Card "Registrar", igual na aba Perfil e no card da pessoa na aba Busca.
// Três estados distintos: ✓ realizado e ● atual ficam inativos; → próximo
// sugerido é destacado; etapas adiante seguem clicáveis (pular etapas).
// Sem contato ainda (candidato): o próximo sugerido é o convite.
// `locked` (rejeitado na triagem) ou arquivado: tudo inativo.
function renderEventButtons(container, contact, { locked = false, onClick }) {
  const archived = !!contact && estadoFunil(contact) === ARQUIVADO;
  const inactive = locked || archived;
  const next = inactive ? null : contact ? recommended(contact) : 'convite_enviado';
  const stage = contact
    ? contact.events.filter((e) => e.type !== 'visita_perfil' && e.type !== ARQUIVADO && e.type !== 'reaberto')
    : [];
  const last = stage.reduce((acc, e) => (!acc || e.ts >= acc.ts ? e : acc), null);
  const currentIdx = last ? EVENTOS.findIndex(([t]) => t === last.type) : -1;
  container.replaceChildren(
    ...EVENTOS.map(([type, label], i) => {
      let state = i < currentIdx ? 'done' : i === currentIdx ? 'current' : type === next ? 'next' : 'future';
      if (archived && state === 'current') state = 'done';
      const text = { done: `✓ ${label}`, current: `● ${label}`, next: `${label} →`, future: label }[state];
      const b = el('button', `btn ev-${state}`, text);
      b.disabled = inactive || state === 'done' || state === 'current';
      b.title = { done: 'Etapa realizada', current: 'Estado atual', next: 'Próximo passo sugerido', future: '' }[state];
      b.addEventListener('click', () => onClick(type, label, b));
      return b;
    }),
  );
}

// "Arquivado em 22/09, 17:42 — Não respondeu · “comentário”"
function closedNote(prefix, r = {}) {
  const motivo = r.code ? ALL_REASONS[r.code] : 'sem motivo informado';
  const quando = r.ts ? ` em ${fmtDate.format(r.ts)}` : '';
  return `${prefix}${quando} — ${motivo}${r.text ? ` · “${r.text}”` : ''}`;
}

function renderProfile() {
  const info = S.info;
  if (!info?.ok) return;
  const c = info.contact;
  const exists = !!c;

  $('chip').textContent = exists ? ESTADO_LABEL[info.estado] || info.estado : 'Novo';
  $('chip').dataset.estado = exists ? info.estado : 'novo';
  $('add').textContent = exists ? 'Atualizar dados' : 'Adicionar à fila';
  $('add').classList.toggle('primary', !exists);
  $('lockNote').hidden = exists;
  $('msgCard').classList.toggle('locked', !exists);
  $('evCard').classList.toggle('locked', !exists);

  const archived = exists && info.estado === ARQUIVADO;
  renderEventButtons($('events'), exists ? c : null, { onClick: logEvent });

  $('archivedNote').hidden = !archived;
  if (archived) $('archivedNote').textContent = closedNote('Arquivado', c.archived);
  $('pfReopen').hidden = !archived;
  $('pfReject').hidden = !exists || archived || !$('pfRejectPanel').hidden;
  $('hist').replaceChildren(
    ...(c ? [...c.events].reverse() : []).map((e) => el('li', '', `${EVENTO_LABEL[e.type] || e.type} — ${fmtDate.format(e.ts)}`)),
  );
}

async function reloadInfo() {
  if (!S.url) return;
  const forUrl = S.url;
  const info = await send({ type: 'contact:get', url: forUrl });
  if (S.url !== forUrl) return;
  S.info = info;
  renderProfile();
}

// ---- ações -------------------------------------------------------------------

async function addContact() {
  if (!S.url || !S.tab) return;
  if (!$('name').value.trim()) return toast('Informe o nome do contato.', 'err');
  $('add').disabled = true;
  const res = await send({
    type: 'contact:add',
    profile: { url: S.tab.url, name: $('name').value, title: $('title').value, company: $('company').value },
  });
  $('add').disabled = false;
  if (!res.ok) return toast(res.error, 'err');
  for (const k of ['name', 'title', 'company']) $(k).dataset.auto = '0';
  await reloadInfo();
  await refreshSummary();
  const ligado = res.linked ? ' Ligado ao candidato da busca (origem e tags mantidas).' : '';
  toast(`${res.created ? 'Adicionado à fila.' : 'Dados atualizados.'}${ligado}`, 'ok');
}

async function generate() {
  const forUrl = S.url;
  if (!forUrl || !S.tab) return;
  toast('Gerando…');
  $('gen').disabled = true;
  const res = await send({ type: 'draft:generate', url: S.tab.url, goal: S.goal, extra: $('extra').value });
  $('gen').disabled = !S.info?.contact;
  if (!res.ok) {
    toast(res.detail ? `${res.error} (${res.detail})` : res.error, 'err');
    if (S.url === forUrl) $('draft').focus(); // o campo segue livre para escrita manual
    return;
  }
  if (S.url !== forUrl) {
    S.drafts.set(forUrl, { ...(S.drafts.get(forUrl) || { extra: '', goal: 'primeiro_contato' }), draft: res.text });
    return toast('Rascunho gerado para o perfil anterior — volte a ele para revisar.', 'ok');
  }
  $('draft').value = res.text;
  updateCount();
  saveDraft();
  toast('Rascunho gerado — revise antes de enviar.', 'ok');
}

async function insertDraft() {
  const text = $('draft').value.trim();
  if (!text) return toast('Nada para inserir.', 'err');
  try {
    const r = await chrome.tabs.sendMessage(S.tab.id, { type: 'field:insert', text });
    if (r?.ok) return toast('Inserido. Revise e envie você mesmo.', 'ok');
  } catch {}
  await copyText(text, 'Campo não encontrado — texto copiado, cole no campo.');
}

async function archiveCurrent({ code, text }) {
  if (!S.tab) return false;
  const res = await send({ type: 'prospect:reject', url: S.tab.url, code, text });
  await reloadInfo();
  await refreshSummary();
  if (!res.ok) {
    toast(res.error, 'err');
    return false;
  }
  const nota = res.clickup === 'pending' ? ' ClickUp: pendente.' : res.clickup === 'ok' ? ' Task arquivada no ClickUp.' : '';
  toast(`Arquivado${code ? ` (${ALL_REASONS[code]})` : ''}.${nota}`, res.clickup === 'pending' ? 'err' : 'ok');
  return true;
}

async function reopenCurrent() {
  if (!S.tab) return;
  const res = await send({ type: 'prospect:reopen', url: S.tab.url });
  await reloadInfo();
  await refreshSummary();
  if (!res.ok) return toast(res.error, 'err');
  toast(reopenedMessage(res), res.clickup === 'pending' ? 'err' : 'ok');
}

function reopenedMessage(res) {
  const nota = res.clickup === 'pending' ? ' ClickUp: pendente.' : res.clickup === 'ok' ? ' ClickUp atualizado.' : '';
  const destino = res.reopened === 'contact' ? ESTADO_LABEL[res.estado] || res.estado : 'a triagem';
  return `Reaberto: voltou para ${destino}.${nota}`;
}

async function logEvent(type, label, button) {
  button.disabled = true;
  const res = await send({ type: 'event:log', url: S.tab.url, eventType: type });
  await reloadInfo();
  await refreshSummary();
  if (!res.ok) return toast(res.error, 'err');
  const nota =
    res.clickup === 'pending' ? ' ClickUp: pendente.' : res.clickup === 'ok' ? ' ClickUp atualizado.' : '';
  toast(`Registrado: ${label}.${nota}`, res.clickup === 'pending' ? 'err' : 'ok');
}

// ---- busca: Query Engine + Candidate Queue --------------------------------

async function loadSearches() {
  const r = await send({ type: 'search:list' });
  if (!r?.ok) return;
  S.searchDefinitions = r.searchDefinitions;
  let saved;
  try {
    saved = localStorage.getItem('wsp-def');
  } catch {}
  S.currentDefId = saved && S.searchDefinitions[saved] ? saved : Object.keys(S.searchDefinitions)[0] || null;

  $('searchDef').replaceChildren(
    ...Object.values(S.searchDefinitions).map((def) => {
      const o = document.createElement('option');
      o.value = def.id;
      o.textContent = `${def.id} — ${def.name}`;
      return o;
    }),
  );
  if (S.currentDefId) $('searchDef').value = S.currentDefId;
  renderHypothesis();
}

function renderHypothesis() {
  const def = S.searchDefinitions[S.currentDefId];
  if (!def) return ($('searchHypothesis').textContent = '');
  const v = def.versions[def.versions.length - 1];
  const h = v.hypothesis || {};
  $('searchHypothesis').textContent =
    `v${v.version} · ${h.icp || '—'} · trigger ${h.trigger || '—'} · oferta ${h.offer || '—'} · status ${v.status}`;
  $('searchUrl').value = '';
  $('openSearch').disabled = true;
}

function onSearchDefChange() {
  S.currentDefId = $('searchDef').value;
  try {
    localStorage.setItem('wsp-def', S.currentDefId);
  } catch {}
  S.analysisUrl = null;
  showBuscaView('lista');
  renderHypothesis();
  refreshCandidateQueue();
}

async function genSearch() {
  if (!S.currentDefId) return;
  const r = await send({ type: 'search:open', id: S.currentDefId });
  if (!r.ok) return toast(r.error, 'err');
  $('searchUrl').value = r.url;
  $('openSearch').disabled = false;
}

async function openSearchTab() {
  const url = $('searchUrl').value;
  if (!url) return;
  await chrome.tabs.create({ url });
}

// Lê os resultados visíveis na aba ativa (content script) e manda capturar.
// Não abre nem navega nada sozinho — o usuário já precisa estar na página de busca.
async function captureCandidates() {
  if (!S.currentDefId) return toast('Escolha uma Search Definition.', 'err');
  const t = await getActiveTab();
  if (!t?.id || !/linkedin\.com\/search\/results\/people/i.test(t.url || '')) {
    return toast('Abra a busca no LinkedIn e deixe os resultados carregarem antes de capturar.', 'err');
  }
  let r;
  try {
    r = await chrome.tabs.sendMessage(t.id, { type: 'search:read' });
  } catch {
    return toast('Não consegui ler a página. Recarregue a aba do LinkedIn (F5).', 'err');
  }
  if (!r?.ok || !r.results.length) return toast('Nenhum candidato encontrado nesta página.', 'err');

  const res = await send({ type: 'candidate:capture', defId: S.currentDefId, profiles: r.results, searchUrl: t.url });
  if (!res.ok) return toast(res.error, 'err');
  await refreshCandidateQueue();
  toast(`${res.captured} candidato${res.captured === 1 ? '' : 's'} novo${res.captured === 1 ? '' : 's'} capturado${res.captured === 1 ? '' : 's'} (${res.total} na página).`, 'ok');
}

// A fila é sempre a da busca selecionada. Ao abrir o painel já na aba Busca,
// as buscas ainda não foram carregadas: sem esperar, a fila vinha com os
// pendentes de todas as buscas. Respostas atrasadas (troca rápida de busca)
// são descartadas.
let queueSeq = 0;
async function refreshCandidateQueue() {
  if (!S.currentDefId) await loadSearches();
  const defId = S.currentDefId;
  const seq = ++queueSeq;
  const r = defId ? await send({ type: 'candidate:queue', defId }) : null;
  if (seq !== queueSeq || defId !== S.currentDefId) return;
  S.candidateQueue = r?.ok ? r.queue : [];
  $('cqn').textContent = String(S.candidateQueue.length);
  $('cqCount').textContent = String(S.candidateQueue.length);
  $('candidateEmpty').hidden = S.candidateQueue.length > 0;
  $('candidateQueue').replaceChildren(...S.candidateQueue.map(renderCandidateRow));
}

// Linha compacta da fila: a análise acontece no card da pessoa, não aqui.
function renderCandidateRow(c, i) {
  const li = el('li');
  const who = el('div', 'grow');
  const open = el('button', 'linklike trunc', c.name || c.url);
  open.addEventListener('click', () => {
    const def = S.searchDefinitions[S.currentDefId];
    openFromList(S.candidateQueue.map((x) => x.url), c.url, {
      source: 'queue',
      label: def ? `${def.id} — ${def.name}` : 'Fila de candidatos',
    });
  });
  who.append(open, el('div', 'sub trunc', `${c.title || '—'} · ${c.company || '—'}`));
  if (c.tags?.length) who.append(el('div', 'tag-line trunc', c.tags.join(' · ')));
  li.append(el('span', 'rank', String(i + 1)), who);
  return li;
}

// ---- busca de pessoas (nome, cargo ou empresa; sem diferenciar maiúsculas/acentos) ----

let peopleSearchTimer;
async function runPeopleSearch() {
  const term = $('peopleSearch').value;
  const active = term.trim().length >= 2;
  $('buscaHome').hidden = active;
  $('searchResultsBox').hidden = !active;
  if (!active) return;
  const { candidates, contacts } = await getAll();
  if ($('peopleSearch').value !== term) return; // já digitou outra coisa
  const found = searchPeople(candidates, contacts, term);
  S.searchFound = found;
  $('srCount').textContent = String(found.length);
  $('srEmpty').hidden = found.length > 0;
  $('searchResults').replaceChildren(...found.map(renderPersonRow));
}

function clearPeopleSearch() {
  $('peopleSearch').value = '';
  $('buscaHome').hidden = false;
  $('searchResultsBox').hidden = true;
}

// Onde a pessoa está: o Contact prevalece (é o estado mais atual do funil).
function personStatus(p) {
  if (p.contact) {
    const e = estadoFunil(p.contact);
    return { label: ESTADO_LABEL[e] || 'No funil', estado: e || '' };
  }
  const c = p.candidate;
  if (!c) return { label: '—', estado: '' };
  if (c.status === 'pending') return { label: `Pendente · ${c.searchDefinitionId}`, estado: 'pendente' };
  if (c.status === 'rejected') return { label: `Rejeitado · ${c.searchDefinitionId}`, estado: 'rejeitado' };
  return { label: c.status, estado: '' };
}

function renderPersonRow(p) {
  const li = el('li');
  const who = el('div', 'grow');
  const open = el('button', 'linklike trunc', p.name || p.url);
  open.addEventListener('click', () => {
    const term = $('peopleSearch').value.trim();
    openFromList(S.searchFound.map((x) => x.url), p.url, { source: 'search', term, label: `Resultados “${term}”` });
  });
  who.append(open, el('div', 'sub trunc', `${p.title || '—'} · ${p.company || '—'}`));
  const rej = !p.contact && p.candidate?.status === 'rejected' ? p.candidate.rejection : null;
  if (rej) who.append(el('div', 'warn trunc', rej.code ? ALL_REASONS[rej.code] : 'Rejeitado sem motivo'));
  const st = personStatus(p);
  const chip = el('span', 'chip', st.label);
  chip.dataset.estado = st.estado;
  li.append(who, chip);
  return li;
}

// ---- card da pessoa: navegação -------------------------------------------------
//
// Anterior/Próximo andam pela lista de onde a pessoa foi aberta (fila ou
// resultados da busca de pessoas), CONGELADA no momento do clique: agir sobre
// alguém não o tira da lista nem muda a posição dos outros — voltar ao
// anterior mostra exatamente quem você acabou de tratar, com o estado novo.

function showBuscaView(view) {
  $('buscaLista').hidden = view !== 'lista';
  $('buscaAnalise').hidden = view !== 'analise';
}

const navIndex = () => (S.nav ? S.nav.urls.indexOf(S.analysisUrl) : -1);

async function openFromList(urls, url, ctx) {
  S.nav = { ...ctx, urls: [...urls] };
  await openAnalysis(url);
}

// Abre o card e, por padrão, o perfil no LinkedIn: clicar numa pessoa já é a
// intenção de lê-la. Salva antes o que foi digitado no card anterior.
async function openAnalysis(url, { navigate = true } = {}) {
  await saveAnalysisDraft();
  S.analysisUrl = url;
  showBuscaView('analise');
  await loadCard();
  if (navigate) await navigateLinkedIn(url);
}

// Lê a pessoa do armazenamento (candidato e/ou contato) e redesenha o card.
async function loadCard() {
  const url = S.analysisUrl;
  if (!url) return;
  const { candidates, contacts } = await getAll();
  if (S.analysisUrl !== url) return; // já navegou para outra pessoa
  S.person = { url, candidate: candidates[url] ?? null, contact: contacts[url] ?? null };
  renderCard();
}

// Registro principal da pessoa: o Contact, se já entrou no funil; senão o candidato.
const personRecord = (p) => p?.contact ?? p?.candidate ?? null;
const isRejectedCandidate = (p) => !p.contact && p.candidate?.status === 'rejected';

function draftGoal(contact) {
  if (!contact) return 'primeiro_contato';
  const e = estadoFunil(contact);
  if (e === 'respondeu' || e === 'reuniao_marcada') return 'resposta';
  return contact.events.some((ev) => ev.type !== 'visita_perfil') ? 'follow_up' : 'primeiro_contato';
}
const GOAL_LABEL = { primeiro_contato: 'Nota de convite', follow_up: 'Mensagem · follow-up', resposta: 'Mensagem · resposta' };

function renderCard() {
  const p = S.person;
  const rec = personRecord(p);
  if (!p || !rec) return;
  const i = navIndex();
  const total = S.nav?.urls.length ?? 1;

  $('crumbDef').textContent = S.nav?.label ?? 'Lista';
  $('crumbCand').textContent = rec.name || p.url;
  $('candPos').textContent = i >= 0 ? `${i + 1} de ${total}` : '';
  $('candPrev').disabled = i <= 0;
  $('candNext').disabled = i < 0 || i >= total - 1;

  $('anName').textContent = rec.name || p.url;
  $('anRole').textContent = `${rec.title || '—'} · ${rec.company || '—'}`;
  const st = personStatus(p);
  $('anChip').textContent = st.label;
  $('anChip').dataset.estado = st.estado;
  const searchUrl = p.candidate?.searchUrl;
  $('anBack').disabled = !searchUrl;
  $('anBack').title = searchUrl
    ? 'Leva a aba do LinkedIn à página de resultados de onde esta pessoa veio'
    : 'Sem página de resultados registrada para esta pessoa';

  // Campos editáveis: só recarregam ao trocar de pessoa, para não apagar o
  // que está sendo digitado quando o card é redesenhado.
  if (S.renderedAnalysisUrl !== p.url) {
    S.renderedAnalysisUrl = p.url; // antes de fechar o painel: ele redesenha o card
    S.tags = [...(rec.tags || [])];
    $('anTagInput').value = '';
    hideTagSuggest();
    renderTagChips();
    $('anConfidence').value = rec.analysis?.confidence || '';
    $('anNotes').value = rec.analysis?.notes || '';
    $('anDraft').value = S.drafts.get(p.url)?.draft ?? '';
    closeRejectPanel();
  }

  const goal = draftGoal(p.contact);
  $('anMsgLabel').textContent = GOAL_LABEL[goal];
  updateAnCount();

  const rejected = isRejectedCandidate(p);
  const archived = !!p.contact && estadoFunil(p.contact) === ARQUIVADO;
  const closed = rejected || archived;
  $('anMsgBlock').hidden = closed;
  renderEventButtons($('anEvents'), p.contact, { locked: rejected, onClick: cardEvent });
  $('anNote').hidden = !closed;
  if (rejected) $('anNote').textContent = closedNote('Rejeitado na triagem', rejectionOf(p.candidate));
  if (archived) $('anNote').textContent = closedNote('Arquivado', p.contact.archived);
  $('anReopen').hidden = !closed;
  $('anReject').hidden = closed || !$('rejectPanel').hidden;
}

// A data da rejeição fica no evento candidate_rejected.
function rejectionOf(candidate) {
  const ev = [...candidate.events].reverse().find((e) => e.type === 'candidate_rejected');
  return { ...candidate.rejection, ts: ev?.ts };
}

function openRejectPanel() {
  const p = S.person;
  if (!p) return;
  openReasonPanel($('rejectPanel'), p.contact ? reasonKindFor(p.contact) : 'query', {
    onReject: cardReject,
    hideWhileOpen: $('anReject'),
    onClose: renderCard,
  });
}

const closeRejectPanel = () => closeReasonPanel($('rejectPanel'), $('anReject'));

// ---- nota de convite na triagem ----

function updateAnCount() {
  const n = $('anDraft').value.length;
  const over = draftGoal(S.person?.contact) === 'primeiro_contato' && n > LIMITE_NOTA_CONVITE;
  $('anCount').textContent = over ? `${n} caracteres — acima de ${LIMITE_NOTA_CONVITE} (limite do convite)` : `${n} caracteres`;
  $('anCount').style.color = over ? 'var(--err)' : '';
}

// Guarda no mesmo mapa da aba Perfil: ao entrar no funil, o rascunho continua lá.
function saveAnDraft() {
  const p = S.person;
  if (!p) return;
  const prev = S.drafts.get(p.url) || { extra: '' };
  S.drafts.set(p.url, { ...prev, goal: draftGoal(p.contact), draft: $('anDraft').value });
  syncPerfilDraft(p.url);
}

// A aba Perfil pode estar aberta no mesmo perfil (o LinkedIn já navegou até ele):
// espelha o rascunho lá, senão a caixa vazia dela sobrescreve este ao trocar de perfil.
function syncPerfilDraft(url) {
  if (S.url !== url) return;
  $('draft').value = S.drafts.get(url)?.draft ?? '';
  updateCount();
}

async function generateAnDraft() {
  const p = S.person;
  if (!p) return;
  const forUrl = p.url;
  const goal = draftGoal(p.contact);
  $('anGen').disabled = true;
  toast('Gerando…');
  await saveAnalysisDraft();
  const res = await send({ type: 'draft:generate', url: forUrl, goal, extra: $('anNotes').value });
  $('anGen').disabled = false;
  if (!res.ok) return toast(res.detail ? `${res.error} (${res.detail})` : res.error, 'err');
  S.drafts.set(forUrl, { extra: '', goal, draft: res.text });
  syncPerfilDraft(forUrl);
  if (S.analysisUrl === forUrl) {
    $('anDraft').value = res.text;
    updateAnCount();
  }
  toast('Rascunho gerado — revise antes de enviar.', 'ok');
}

async function insertAnDraft() {
  const text = $('anDraft').value.trim();
  if (!text) return toast('Nada para inserir.', 'err');
  const t = await getActiveTab();
  try {
    const r = await chrome.tabs.sendMessage(t.id, { type: 'field:insert', text });
    if (r?.ok) return toast('Inserido. Revise e envie você mesmo.', 'ok');
  } catch {}
  await copyText(text, 'Campo não encontrado — texto copiado, cole no campo.');
}

// ---- tags em chips ----
// O termo ainda digitado (sem Enter) também conta, para não se perder ao decidir.
const readTags = () => {
  const pending = normalizeTag($('anTagInput').value.replace(/,/g, ''));
  return pending && !S.tags.includes(pending) ? [...S.tags, pending] : [...S.tags];
};

function renderTagChips() {
  const box = $('anTagBox');
  const input = $('anTagInput');
  box.replaceChildren(
    ...S.tags.map((t) => {
      const chip = el('span', 'tag-chip', t);
      const x = el('button', 'tag-x', '×');
      x.type = 'button';
      x.setAttribute('aria-label', `Remover ${t}`);
      x.addEventListener('click', () => removeTag(t));
      chip.append(x);
      return chip;
    }),
    input,
  );
}

function addTag(raw) {
  const t = normalizeTag(raw);
  $('anTagInput').value = '';
  if (t && !S.tags.includes(t)) {
    S.tags.push(t);
    renderTagChips();
    saveAnalysisDraft();
  }
  showTagSuggest();
  $('anTagInput').focus();
}

function removeTag(t) {
  S.tags = S.tags.filter((x) => x !== t);
  renderTagChips();
  saveAnalysisDraft();
  $('anTagInput').focus();
}

function hideTagSuggest() {
  $('anTagSuggest').hidden = true;
}

// Sugestões pelo termo em digitação, agrupadas por categoria, sem as já aplicadas.
function showTagSuggest() {
  const term = normalizeTag($('anTagInput').value);
  const groups = Object.entries(TAG_GROUPS)
    .map(([name, tags]) => [name, tags.filter((t) => !S.tags.includes(t) && (!term || t.includes(term)))])
    .filter(([, tags]) => tags.length);
  const known = Object.values(TAG_GROUPS).flat();
  const nodes = [];
  for (const [name, tags] of groups) {
    nodes.push(el('div', 'tag-group', name));
    for (const t of tags) nodes.push(suggestion(t, t));
  }
  if (term && !known.includes(term) && !S.tags.includes(term)) nodes.push(suggestion(term, `Criar tag “${term}”`));
  $('anTagSuggest').replaceChildren(...nodes);
  $('anTagSuggest').hidden = !nodes.length;
}

function suggestion(tag, label) {
  const b = el('button', 'tag-opt', label);
  b.type = 'button';
  // mousedown: dispara antes do blur do campo, que fecharia a lista.
  b.addEventListener('mousedown', (e) => {
    e.preventDefault();
    addTag(tag);
  });
  return b;
}

// Salva tags e análise do card aberto, no registro principal da pessoa:
// no contato, se já está no funil; senão, no candidato.
async function saveAnalysisDraft() {
  const p = S.person;
  const rec = personRecord(p);
  if (!p || !rec || S.renderedAnalysisUrl !== p.url) return;
  const confidence = $('anConfidence').value || undefined;
  const notes = $('anNotes').value;
  const tags = readTags();
  const tagsChanged = tags.join('|') !== (rec.tags || []).join('|');
  const analysisChanged = confidence !== rec.analysis?.confidence || notes !== (rec.analysis?.notes || '');
  if (!tagsChanged && !analysisChanged) return;
  const analysis = { confidence, notes };
  if (p.contact) {
    await send({ type: 'contact:update', url: p.url, tags, analysis });
  } else {
    if (tagsChanged) await send({ type: 'candidate:tag', url: p.url, tags });
    if (analysisChanged) await send({ type: 'candidate:analysis', url: p.url, analysis });
  }
  rec.tags = tags;
  rec.analysis = { ...(rec.analysis || {}), ...analysis };
}

async function stepAnalysis(delta) {
  const target = S.nav?.urls[navIndex() + delta];
  if (target) await openAnalysis(target);
}

// Ações no card: registram e FICAM no card, mostrando o estado novo.
// Para seguir para outra pessoa, o usuário usa Próximo.
async function cardEvent(type, label, button) {
  const p = S.person;
  if (!p) return;
  button.disabled = true;
  await saveAnalysisDraft();
  const res = await send({ type: 'event:log', url: p.url, eventType: type });
  await loadCard();
  await refreshSummary();
  await refreshCandidateQueue();
  if (!res.ok) return toast(res.error, 'err');
  const nota = res.clickup === 'pending' ? ' ClickUp: pendente.' : res.clickup === 'ok' ? ' ClickUp atualizado.' : '';
  const entrou = res.promoted ? ' Entrou no funil.' : '';
  toast(`Registrado: ${label}.${entrou}${nota}`, res.clickup === 'pending' ? 'err' : 'ok');
}

// Devolve true se deu certo (o painel de motivos só fecha nesse caso).
async function cardReject({ code, text }) {
  const p = S.person;
  if (!p) return false;
  await saveAnalysisDraft();
  const res = await send({ type: 'prospect:reject', url: p.url, code, text });
  await loadCard();
  await refreshSummary();
  await refreshCandidateQueue();
  if (!res.ok) {
    toast(res.error, 'err');
    return false;
  }
  const motivo = code ? ` (${ALL_REASONS[code]})` : '';
  const nota = res.clickup === 'pending' ? ' ClickUp: pendente.' : res.clickup === 'ok' ? ' Task arquivada no ClickUp.' : '';
  toast(`${res.archived ? 'Arquivado' : 'Rejeitado na triagem'}${motivo}.${nota}`, res.clickup === 'pending' ? 'err' : 'ok');
  return true;
}

async function cardReopen() {
  const p = S.person;
  if (!p) return;
  const res = await send({ type: 'prospect:reopen', url: p.url });
  await loadCard();
  await refreshSummary();
  await refreshCandidateQueue();
  if (!res.ok) return toast(res.error, 'err');
  toast(reopenedMessage(res), res.clickup === 'pending' ? 'err' : 'ok');
}

// Breadcrumb: "Busca" volta ao início da aba; o item do meio volta à lista
// de onde a pessoa foi aberta (a fila ou os resultados da busca de pessoas).
async function backToList({ toOrigin = false } = {}) {
  await saveAnalysisDraft();
  S.analysisUrl = null;
  S.person = null;
  S.renderedAnalysisUrl = null;
  closeRejectPanel();
  showBuscaView('lista');
  await refreshCandidateQueue();
  if (toOrigin && S.nav?.source === 'search') {
    $('peopleSearch').value = S.nav.term;
    await runPeopleSearch();
    return;
  }
  clearPeopleSearch();
  if (toOrigin) $('queueTitle').scrollIntoView({ block: 'start' });
  else window.scrollTo({ top: 0 });
}

async function backToResults() {
  const searchUrl = S.person?.candidate?.searchUrl;
  if (!searchUrl) return;
  await saveAnalysisDraft();
  await navigateLinkedIn(searchUrl);
}

// ---- funil -------------------------------------------------------------------

const pct = (r) => (r === null ? '—' : `${Math.round(r * 100)}%`);

async function renderFunnel() {
  const { contacts } = await getAll();
  const m = funnelMetrics(contacts);

  $('bars').replaceChildren(
    ...ESTADOS.map((estado, i) => {
      const row = el('div', 'bar-row');
      const head = el('div', 'bar-head');
      head.append(el('span', '', ESTADO_LABEL[estado]), el('b', '', String(m.counts[estado])));
      const bar = el('div', 'bar');
      const fill = document.createElement('i');
      fill.style.width = `${m.reached[0] ? (m.reached[i] / m.reached[0]) * 100 : 0}%`;
      bar.append(fill);
      const sub = i === 0 ? `${m.total} contato${m.total === 1 ? '' : 's'} na prospecção ativa` : `${pct(m.conversions[i - 1].rate)} da etapa anterior`;
      row.append(head, bar, el('div', 'sub', sub));
      return row;
    }),
    el('p', 'muted small', `Arquivados: ${m.counts[ARQUIVADO]} (saíram do funil em alguma etapa; continuam contando na conversão até onde chegaram).`),
  );

  const now = Date.now();
  const list = Object.values(contacts).sort(
    (a, b) => Math.max(...b.events.map((e) => e.ts)) - Math.max(...a.events.map((e) => e.ts)),
  );
  $('contactsEmpty').hidden = list.length > 0;
  $('contacts').replaceChildren(
    ...list.map((c) => {
      const li = el('li');
      const who = el('div', 'grow');
      const open = el('button', 'linklike trunc', c.name || c.url);
      open.addEventListener('click', () => openProfile(c.url));
      who.append(open, el('div', 'sub trunc', `${c.company || '—'} · ${c.source === 'organic' ? 'orgânica' : 'ativa'}`));
      if (semConfirmacao(c, now)) who.append(el('div', 'warn', 'sem confirmação de leitura/resposta'));
      const chip = el('span', 'chip', ESTADO_LABEL[estadoFunil(c)] || '—');
      chip.dataset.estado = estadoFunil(c) || '';
      li.append(who, chip);
      return li;
    }),
  );
}

// Leva a aba do LinkedIn (a ativa, se for do LinkedIn; senão uma nova) até a URL.
async function navigateLinkedIn(url) {
  const t = await getActiveTab();
  if (t?.id && /^https:\/\/([^/]+\.)?linkedin\.com\//.test(t.url || '')) await chrome.tabs.update(t.id, { url });
  else await chrome.tabs.create({ url });
}

async function openProfile(url) {
  await navigateLinkedIn(url);
  showTab('perfil');
}

// ---- rapport (experiment/auto-inmail) -----------------------------------
// Trabalha no perfil da aba ativa, como a aba Perfil — mas o rascunho nasce de
// uma conversa com o Opus (insights de rapport + refinamento), não de um botão
// de um clique só. Sessão isolada em rapportSessions (não é o funil).

async function loadRapport() {
  const forUrl = S.url;
  $('rpEmpty').hidden = !!forUrl;
  $('rpBody').hidden = !forUrl;
  if (!forUrl) {
    S.rapport = null;
    return;
  }
  if (!S.defaultOffer) {
    const { settings } = await getAll();
    S.defaultOffer = settings.offerContext || '';
  }
  const r = await send({ type: 'rapport:get', url: forUrl });
  if (S.url !== forUrl) return;
  S.rapport = r?.ok ? r.session : null;
  $('rpName').textContent = $('name').value || forUrl;
  $('rpRole').textContent = `${$('title').value || '—'} · ${$('company').value || '—'}`;
  renderRapport();
}

function renderRapport() {
  const s = S.rapport;
  $('rpInsightsList').replaceChildren(...(s?.insights || []).map((i) => el('li', '', i)));
  $('rpChat').replaceChildren(
    ...(s?.history || []).map((h) => el('div', `chat-msg ${h.role === 'user' ? 'user' : 'assistant'}`, h.text)),
  );
  $('rpChat').scrollTop = $('rpChat').scrollHeight;
  if (document.activeElement !== $('rpCompanyText')) $('rpCompanyText').value = s?.companyText || '';
  if (document.activeElement !== $('rpOffer')) $('rpOffer').value = s?.offerContext || S.defaultOffer || '';
  if (document.activeElement !== $('rpDraft')) $('rpDraft').value = s?.draft || '';
}

function rapportContact() {
  return { name: $('name').value, title: $('title').value, company: $('company').value };
}

let rpSaveTimer;
function saveRapportField(field, value) {
  if (!S.url) return;
  clearTimeout(rpSaveTimer);
  rpSaveTimer = setTimeout(() => send({ type: 'rapport:save', url: S.url, patch: { [field]: value } }), 400);
}

async function waitAndReadCompany(tabId) {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 400));
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t || t.status === 'complete') break;
  }
  let r;
  try {
    r = await chrome.tabs.sendMessage(tabId, { type: 'company:read' });
  } catch {
    r = null;
  }
  await chrome.tabs.remove(tabId).catch(() => {});
  return r?.ok ? r.text : '';
}

async function readCompanyPage() {
  if (!S.companyUrl) return toast('Não achei o link da empresa nesta página — cole o texto manualmente.', 'err');
  $('rpReadCompany').disabled = true;
  toast('Abrindo a página da empresa em segundo plano…');
  try {
    const tab = await chrome.tabs.create({ url: S.companyUrl, active: false });
    const text = await waitAndReadCompany(tab.id);
    if (!text) {
      toast('Não consegui ler a página da empresa.', 'err');
    } else {
      $('rpCompanyText').value = text;
      saveRapportField('companyText', text);
      toast('Página da empresa lida.', 'ok');
    }
  } catch {
    toast('Não consegui abrir a página da empresa.', 'err');
  } finally {
    $('rpReadCompany').disabled = false;
  }
}

async function generateRapportInsights() {
  if (!S.url) return;
  $('rpInsights').disabled = true;
  toast('Gerando insights (Opus)…');
  const res = await send({
    type: 'rapport:insights',
    url: S.url,
    contact: rapportContact(),
    companyText: $('rpCompanyText').value,
    offerContext: $('rpOffer').value,
  });
  $('rpInsights').disabled = false;
  if (!res.ok) return toast(res.detail ? `${res.error} (${res.detail})` : res.error, 'err');
  await loadRapport();
  toast('Insights gerados — revise na conversa abaixo.', 'ok');
}

async function sendRapportMessage() {
  const text = $('rpChatInput').value.trim();
  if (!text || !S.url) return;
  $('rpChatSend').disabled = true;
  $('rpChatInput').value = '';
  toast('Opus está respondendo…');
  const res = await send({ type: 'rapport:reply', url: S.url, contact: rapportContact(), offerContext: $('rpOffer').value, userMessage: text });
  $('rpChatSend').disabled = false;
  if (!res.ok) {
    $('rpChatInput').value = text; // devolve o texto para não perder o que foi digitado
    return toast(res.detail ? `${res.error} (${res.detail})` : res.error, 'err');
  }
  await loadRapport();
  toast(res.draft ? 'Rascunho atualizado.' : 'Resposta recebida.', 'ok');
}

async function insertRapportDraft() {
  const text = $('rpDraft').value.trim();
  if (!text) return toast('Nada para inserir.', 'err');
  try {
    const r = await chrome.tabs.sendMessage(S.tab.id, { type: 'field:insert', text });
    if (r?.ok) return toast('Inserido. Revise e envie você mesmo.', 'ok');
  } catch {}
  await copyText(text, 'Campo não encontrado — texto copiado, cole no campo.');
}

// Compila as sessões do Rapport (todas, por padrão) num .md e baixa pelo navegador.
async function generatePilotReport() {
  const res = await send({ type: 'rapport:report' });
  if (!res.ok) return toast('Não foi possível gerar o relatório.', 'err');
  const blob = new Blob([res.markdown], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pilot-q05-${new Date().toISOString().slice(0, 10)}.md`;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast(`Relatório gerado (${res.count} sessão${res.count === 1 ? '' : 'ões'}).`, 'ok');
}

// ---- ligações ------------------------------------------------------------------

for (const b of document.querySelectorAll('.tabs [role="tab"]')) b.addEventListener('click', () => showTab(b.dataset.tab));
for (const b of document.querySelectorAll('#goal button')) {
  b.addEventListener('click', () => {
    setGoal(b.dataset.goal);
    saveDraft();
  });
}
for (const k of ['name', 'title', 'company']) {
  $(k).addEventListener('input', () => {
    $(k).dataset.auto = '0'; // o que você digitou não é sobrescrito pela leitura da página
    if (k === 'name') updateAvatar();
  });
}
$('draft').addEventListener('input', () => {
  updateCount();
  saveDraft();
});
$('extra').addEventListener('input', saveDraft);
$('add').addEventListener('click', addContact);
$('diag').addEventListener('click', copyDiagnostic);
$('reread').addEventListener('click', rereadPage);
$('gen').addEventListener('click', generate);
$('insert').addEventListener('click', insertDraft);
$('copy').addEventListener('click', () => {
  const text = $('draft').value.trim();
  return text ? copyText(text, 'Copiado.') : toast('Nada para copiar.', 'err');
});
$('next').addEventListener('click', openNext);
$('emptyNext').addEventListener('click', openNext);
$('searchDef').addEventListener('change', onSearchDefChange);
$('genSearch').addEventListener('click', genSearch);
$('openSearch').addEventListener('click', openSearchTab);
$('captureCand').addEventListener('click', captureCandidates);
$('peopleSearch').addEventListener('input', () => {
  clearTimeout(peopleSearchTimer);
  peopleSearchTimer = setTimeout(runPeopleSearch, 120);
});
$('peopleSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') clearPeopleSearch();
});
$('anConfidence').append(new Option('—', ''), ...CONFIDENCE.map((k) => new Option(CONFIDENCE_LABEL[k], k)));
$('crumbBusca').addEventListener('click', () => backToList());
$('crumbDef').addEventListener('click', () => backToList({ toOrigin: true }));
$('candPrev').addEventListener('click', () => stepAnalysis(-1));
$('candNext').addEventListener('click', () => stepAnalysis(1));
$('anOpen').addEventListener('click', () => {
  if (S.person) navigateLinkedIn(S.person.url);
});
$('anBack').addEventListener('click', backToResults);
for (const id of ['anConfidence', 'anNotes']) $(id).addEventListener('change', saveAnalysisDraft);
$('anTagInput').addEventListener('focus', showTagSuggest);
$('anTagInput').addEventListener('input', () => {
  if ($('anTagInput').value.includes(',')) return addTag($('anTagInput').value.replace(/,/g, ''));
  showTagSuggest();
});
$('anTagInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    addTag($('anTagInput').value);
  } else if (e.key === 'Backspace' && !$('anTagInput').value && S.tags.length) {
    removeTag(S.tags[S.tags.length - 1]);
  } else if (e.key === 'Escape') {
    hideTagSuggest();
  }
});
$('anTagInput').addEventListener('blur', hideTagSuggest);
$('anTagBox').addEventListener('click', (e) => {
  if (e.target === $('anTagBox')) $('anTagInput').focus();
});
// Rejeitar abre os motivos; um clique no motivo já rejeita (sem trocar de pessoa).
$('anReject').addEventListener('click', openRejectPanel);
$('anReopen').addEventListener('click', cardReopen);
$('pfReopen').addEventListener('click', reopenCurrent);
$('anGen').addEventListener('click', generateAnDraft);
$('anInsert').addEventListener('click', insertAnDraft);
$('anCopy').addEventListener('click', () => {
  const text = $('anDraft').value.trim();
  return text ? copyText(text, 'Copiado.') : toast('Nada para copiar.', 'err');
});
$('anDraft').addEventListener('input', () => {
  updateAnCount();
  saveAnDraft();
});
$('gear').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('pfReject').addEventListener('click', () => {
  const c = S.info?.contact;
  if (!c) return;
  openReasonPanel($('pfRejectPanel'), reasonKindFor(c), {
    onReject: archiveCurrent,
    hideWhileOpen: $('pfReject'),
    onClose: renderProfile,
  });
});
$('rpReadCompany').addEventListener('click', readCompanyPage);
$('rpCompanyText').addEventListener('input', () => saveRapportField('companyText', $('rpCompanyText').value));
$('rpOffer').addEventListener('input', () => saveRapportField('offerContext', $('rpOffer').value));
$('rpInsights').addEventListener('click', generateRapportInsights);
$('rpChatSend').addEventListener('click', sendRapportMessage);
$('rpChatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    sendRapportMessage();
  }
});
$('rpDraft').addEventListener('input', () => saveRapportField('draft', $('rpDraft').value));
$('rpInsert').addEventListener('click', insertRapportDraft);
$('rpCopy').addEventListener('click', () => {
  const text = $('rpDraft').value.trim();
  return text ? copyText(text, 'Copiado.') : toast('Nada para copiar.', 'err');
});
$('rpReport').addEventListener('click', generatePilotReport);
// Baixa um JSON com candidatos, contatos, buscas e Rapport (nunca credenciais).
async function exportData() {
  const now = Date.now();
  const data = buildExport(await getAll(), now);
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = exportFileName(now);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  const { candidates, contacts } = data.counts;
  toast(`Exportado: ${candidates} candidatos e ${contacts} contatos (pasta Downloads).`, 'ok');
}

$('exportData').addEventListener('click', exportData);
$('flush').addEventListener('click', async () => {
  $('flush').disabled = true;
  const r = await send({ type: 'clickup:flush' });
  $('flush').disabled = false;
  toast(r.remaining ? `Ainda pendentes: ${r.remaining}` : 'ClickUp sincronizado.', r.remaining ? 'err' : 'ok');
  refreshSummary();
});

// Mudanças de aba/URL: eventos do Chrome + verificação periódica (o LinkedIn é SPA).
chrome.tabs.onActivated.addListener(checkTab);
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (!tab.active) return;
  if (change.url) checkTab();
  if (change.status === 'complete' && S.url) readDom(S.url);
});
setInterval(checkTab, 1000);
setInterval(tickWait, 1000);

// Qualquer gravação no storage (feita por este painel ou pelo service worker) atualiza a tela.
let refreshTimer;
chrome.storage.onChanged.addListener(() => {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshSummary();
    reloadInfo();
    if (visibleTab() === 'funil') renderFunnel();
    if (visibleTab() === 'rapport') loadRapport();
    if (S.analysisUrl) loadCard(); // mesma pessoa: campos em edição são preservados
  }, 150);
});

(async () => {
  let saved = 'perfil';
  try {
    saved = localStorage.getItem('wsp-tab') || 'perfil';
  } catch {}
  showTab(['perfil', 'fila', 'busca', 'rapport', 'funil'].includes(saved) ? saved : 'perfil');
  await checkTab();
  await refreshSummary();
  await loadSearches();
})();
