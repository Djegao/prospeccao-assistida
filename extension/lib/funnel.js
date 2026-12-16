// Modelo de contato e funil. Funções puras: recebem e devolvem dados, sem I/O.

import { normalizeRejection } from './rejection.js';

export const EVENTOS = [
  'visita_perfil',
  'convite_enviado',
  'mensagem_enviada',
  'mensagem_recebida',
  'reuniao_marcada',
  'fechado',
  'arquivado',
  'reaberto',
];

// Etapas lineares do funil. "arquivado" é uma saída possível de qualquer etapa,
// não uma etapa da sequência.
export const ESTADOS = ['adicionado', 'mensagem_enviada', 'respondeu', 'reuniao_marcada', 'fechado'];
export const ARQUIVADO = 'arquivado';

// Etapas que o humano registra. Registrar qualquer uma é o sinal que põe um
// candidato no funil (não há portão de "aprovar"); etapas adiante podem ser
// registradas direto (ex.: a pessoa respondeu a um post e já marcou reunião).
export const EVENTOS_DE_ETAPA = ['convite_enviado', 'mensagem_enviada', 'mensagem_recebida', 'reuniao_marcada', 'fechado'];

const ESTADO_DO_EVENTO = {
  visita_perfil: 'adicionado',
  convite_enviado: 'adicionado',
  mensagem_enviada: 'mensagem_enviada',
  mensagem_recebida: 'respondeu',
  reuniao_marcada: 'reuniao_marcada',
  fechado: 'fechado',
  arquivado: ARQUIVADO,
};

export const JANELA_SEM_CONFIRMACAO_MS = 48 * 60 * 60 * 1000;

// A URL do perfil é a chave única do contato.
export function normalizeProfileUrl(raw) {
  try {
    const u = new URL(raw);
    if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/in\/([^/?#]+)/i);
    if (!m) return null;
    return `https://www.linkedin.com/in/${decodeURIComponent(m[1]).toLowerCase()}`;
  } catch {
    return null;
  }
}

const stageEvents = (c) => c.events.filter((e) => e.type !== 'visita_perfil');

function latest(events) {
  return events.reduce((acc, e) => (!acc || e.ts >= acc.ts ? e : acc), null);
}

// Estado derivado do último evento. Revisitar o perfil (visita_perfil) não
// rebaixa um contato que já avançou no funil.
export function estadoFunil(contact) {
  if (!contact.events.length) return null;
  const last = latest(stageEvents(contact));
  if (last?.type === 'reaberto') return last.toStage;
  return last ? ESTADO_DO_EVENTO[last.type] : 'adicionado';
}

// Cria o contato ou, se a URL já existe, anexa o evento ao registro existente.
export function addProfile(contacts, profile, source, ts) {
  const url = normalizeProfileUrl(profile.url);
  if (!url) throw new Error('URL de perfil inválida');
  const prev = contacts[url];
  const pick = (k) => (profile[k] || '').trim() || prev?.[k] || '';
  const contact = {
    ...prev,
    url,
    name: pick('name'),
    title: pick('title'),
    company: pick('company'),
    source: prev ? prev.source : source,
    events: [...(prev?.events ?? []), { type: 'visita_perfil', ts }],
  };
  if (!prev || stageEvents(prev).length === 0) {
    contact.queued = true;
    contact.queuedAt = prev?.queuedAt ?? ts;
  }
  return { contacts: { ...contacts, [url]: contact }, contact, created: !prev };
}

export function appendEvent(contacts, url, type, ts, extra = {}) {
  if (!EVENTOS.includes(type)) throw new Error(`Evento desconhecido: ${type}`);
  const prev = contacts[url];
  if (!prev) throw new Error('Contato não encontrado');
  if (type !== 'visita_perfil' && estadoFunil(prev) === ARQUIVADO) throw new Error('Contato arquivado');
  const contact = { ...prev, events: [...prev.events, { type, ts, ...extra }] };
  if (type !== 'visita_perfil') contact.queued = false; // qualquer avanço no funil tira da fila
  return { contacts: { ...contacts, [url]: contact }, contact };
}

// Tags e análise humana (confiança, notas) também vivem no contato depois que
// ele entra no funil; a análise é mesclada, as tags substituídas.
export function updateContact(contacts, url, { tags, analysis } = {}) {
  const prev = contacts[url];
  if (!prev) throw new Error('Contato não encontrado');
  const contact = { ...prev };
  if (tags) contact.tags = [...tags];
  if (analysis) contact.analysis = { ...(prev.analysis || {}), ...analysis };
  return { contacts: { ...contacts, [url]: contact }, contact };
}

// Antes de qualquer ação de prospecção, o motivo fala da query; depois, do pitch.
export const reasonKindFor = (contact) => (contact && stageEvents(contact).length ? 'pitch' : 'query');

// Saída do funil em qualquer etapa, com motivo e histórico preservados.
export function archive(contacts, url, rejection, ts) {
  const prev = contacts[url];
  if (!prev) throw new Error('Contato não encontrado');
  const r = normalizeRejection(rejection, reasonKindFor(prev));
  const { contacts: next, contact } = appendEvent(contacts, url, 'arquivado', ts, r);
  const archived = { ...contact, archived: { ...r, ts, fromStage: estadoFunil(prev) } };
  return { contacts: { ...next, [url]: archived }, contact: archived };
}

// Desfaz o arquivamento: o contato volta à etapa em que estava. O
// arquivamento continua no histórico (evento reaberto guarda o motivo).
export function reopen(contacts, url, ts) {
  const prev = contacts[url];
  if (!prev) throw new Error('Contato não encontrado');
  if (estadoFunil(prev) !== ARQUIVADO) throw new Error('Contato não está arquivado');
  const { archived, ...rest } = prev;
  const toStage = archived?.fromStage || 'adicionado';
  const contact = { ...rest, events: [...prev.events, { type: 'reaberto', ts, toStage, previous: archived ?? null }] };
  return { contacts: { ...contacts, [url]: contact }, contact };
}

export function queueOf(contacts) {
  return Object.values(contacts)
    .filter((c) => c.queued)
    .sort((a, b) => a.queuedAt - b.queuedAt);
}

// Contagem por estado atual e conversão entre etapas, só para prospecção ativa
// (tudo que não é orgânico: adicionado pela aba Perfil ou vindo de uma busca).
// A conversão usa a etapa mais avançada já alcançada, para que reverter o
// estado atual — ou arquivar — não apague o histórico do funil.
export function funnelMetrics(contacts) {
  const tool = Object.values(contacts).filter((c) => c.source !== 'organic');
  const counts = { ...Object.fromEntries(ESTADOS.map((e) => [e, 0])), [ARQUIVADO]: 0 };
  const reached = ESTADOS.map(() => 0);
  for (const c of tool) {
    const estado = estadoFunil(c);
    if (!estado) continue;
    counts[estado]++;
    const top = Math.max(...c.events.map((e) => ESTADOS.indexOf(ESTADO_DO_EVENTO[e.type])));
    for (let i = 0; i <= top; i++) reached[i]++;
  }
  const conversions = ESTADOS.slice(1).map((to, i) => ({
    from: ESTADOS[i],
    to,
    rate: reached[i] ? reached[i + 1] / reached[i] : null,
  }));
  return { total: tool.length, counts, reached, conversions };
}

// Contato em "mensagem_enviada" há 48h ou mais sem resposta registrada:
// mostrado como "sem confirmação", não como "sem resposta".
export function semConfirmacao(contact, now) {
  if (estadoFunil(contact) !== 'mensagem_enviada') return false;
  const last = latest(contact.events.filter((e) => e.type === 'mensagem_enviada'));
  return !!last && now - last.ts >= JANELA_SEM_CONFIRMACAO_MS;
}
