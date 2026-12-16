// Service worker: fila, cadência e chamadas às APIs externas.
// Único contexto que lê as credenciais; o content script só troca mensagens com ele.

import * as store from './lib/store.js';
import {
  ARQUIVADO,
  EVENTOS_DE_ETAPA,
  addProfile,
  appendEvent,
  archive,
  estadoFunil,
  normalizeProfileUrl,
  queueOf,
  reopen as reopenContactModel,
  updateContact,
} from './lib/funnel.js';
import { DAILY_REFERENCE, randomGapMs, registerInvite, usedToday, waitMs } from './lib/cadence.js';
import { GOALS, MSG_FALHA_IA, generateMessage } from './lib/anthropic.js';
import { buildPilotReport, continueConversation, generateInsights } from './lib/rapport.js';
import {
  ClickUpAuthError,
  MSG_AUTH_CLICKUP,
  STATUS_ARQUIVO_PADRAO,
  createTask,
  updateTask,
} from './lib/clickup.js';

// Status do ClickUp correspondente a cada etapa; null = mantém o status atual do card.
function statusDaEtapa(estado, settings) {
  const map = {
    adicionado: settings.clickupStatusAdicionado,
    mensagem_enviada: settings.clickupStatusMensagem,
    respondeu: settings.clickupStatusRespondeu,
    reuniao_marcada: settings.clickupStatusReuniao,
    fechado: settings.clickupStatusFechado,
  };
  return map[estado] || null;
}
import { buildSearchUrl, currentVersion, seed as seedSearchDefinitions } from './lib/searchDefinitions.js';
import {
  byCurrentSearch,
  capture as captureCandidateModel,
  linkAll as linkAllCandidates,
  linkToContact,
  promote as promoteCandidate,
  tagWithOrigin,
  queueOf as candidateQueueOf,
  reject as rejectCandidateModel,
  reopen as reopenCandidateModel,
  setAnalysis as setCandidateAnalysisModel,
  tag as tagCandidateModel,
} from './lib/candidates.js';

// A chave de API nunca chega ao content script: só contextos confiáveis
// (service worker, popup, opções) enxergam chrome.storage.local.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

// Clicar no ícone da extensão abre o painel lateral.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

// Repara registros de versões anteriores: candidato que seguiu pendente ou
// rejeitado depois de a pessoa virar contato pela aba Perfil, e candidatos e
// contatos capturados antes de a busca de origem virar tag.
chrome.runtime.onInstalled.addListener(() => {
  store
    .withLock(async () => {
      const s = await store.getAll();
      const linked = linkAllCandidates(s.candidates, s.contacts, Date.now());
      const tagged = tagWithOrigin(linked.candidates, linked.contacts);
      if (linked.linked || tagged.changed) await store.set({ candidates: tagged.candidates, contacts: tagged.contacts });
    })
    .catch(console.error);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

async function handle(msg) {
  switch (msg?.type) {
    case 'contact:get':
      return getContact(msg.url);
    case 'contact:add':
      return addContact(msg.profile);
    case 'event:log':
      return logEvent(msg.url, msg.eventType);
    case 'draft:generate':
      return draft(msg);
    case 'queue:next':
      return nextInQueue();
    case 'summary':
      return summary();
    case 'clickup:flush':
      return flushPending();
    case 'search:list':
      return listSearches();
    case 'search:open':
      return openSearch(msg.id);
    case 'candidate:capture':
      return captureCandidates(msg.defId, msg.profiles, msg.searchUrl);
    case 'candidate:queue':
      return candidateQueue(msg.defId);
    case 'candidate:tag':
      return tagCandidateMsg(msg.url, msg.tags);
    case 'candidate:analysis':
      return setCandidateAnalysisMsg(msg.url, msg.analysis);
    case 'contact:update':
      return updateContactMsg(msg.url, { tags: msg.tags, analysis: msg.analysis });
    case 'prospect:reject':
      return rejectProspect(msg.url, { code: msg.code ?? null, text: msg.text ?? '' });
    case 'prospect:reopen':
      return reopenProspect(msg.url);
    case 'rapport:get':
      return getRapportSession(msg.url);
    case 'rapport:insights':
      return rapportInsights(msg);
    case 'rapport:reply':
      return rapportReply(msg);
    case 'rapport:save':
      return saveRapportSession(msg.url, msg.patch);
    case 'rapport:report':
      return rapportReport(msg.urls);
    default:
      return { ok: false, error: 'Mensagem desconhecida' };
  }
}

function capInfo(s, now) {
  return { used: usedToday(s.counter, now), reference: DAILY_REFERENCE };
}

async function getContact(rawUrl) {
  const url = normalizeProfileUrl(rawUrl);
  if (!url) return { ok: false, error: 'URL de perfil inválida' };
  const s = await store.getAll();
  const contact = s.contacts[url] ?? null;
  return { ok: true, url, contact, estado: contact ? estadoFunil(contact) : null, ...capInfo(s, Date.now()) };
}

function addContact(profile) {
  return store.withLock(async () => {
    const s = await store.getAll();
    const now = Date.now();
    const added = addProfile(s.contacts, profile, 'tool', now);
    // Se a pessoa já era candidato de uma busca (inclusive rejeitado), liga os registros.
    const { candidates, contacts, linked } = linkToContact(s.candidates, added.contacts, added.contact.url, now);
    await store.set(linked ? { contacts, candidates } : { contacts });
    const contact = contacts[added.contact.url];
    return { ok: true, created: added.created, linked, contact, estado: estadoFunil(contact) };
  });
}

// Registra um evento e dispara as integrações quando o estado muda.
async function logEvent(rawUrl, eventType) {
  const url = normalizeProfileUrl(rawUrl);
  if (!url) return { ok: false, error: 'URL de perfil inválida' };

  const result = await store.withLock(async () => {
    const s = await store.getAll();
    const now = Date.now();
    const prev = s.contacts[url];
    const patch = {};
    let baseContacts = s.contacts;
    let promoted = false;
    // Arquivar tem motivo e regra de ClickUp próprios: só via prospect:reject.
    if (eventType === 'arquivado') return { ok: false, error: 'Use Rejeitar para arquivar' };
    if (!prev) {
      // Candidato da busca entra no funil pela primeira etapa registrada.
      const cand = s.candidates[url];
      if (cand?.status !== 'pending' || !EVENTOS_DE_ETAPA.includes(eventType)) {
        return { ok: false, error: 'Adicione o contato à fila antes de registrar eventos' };
      }
      const r = promoteCandidate(s.candidates, s.contacts, url, now);
      baseContacts = r.contacts;
      patch.candidates = r.candidates;
      promoted = true;
    }

    // Sem teto: todo convite é aceito e contado, só para alimentar o alerta de ritmo.
    if (eventType === 'convite_enviado') patch.counter = registerInvite(s.counter, now);
    if (eventType === 'convite_enviado' || eventType === 'mensagem_enviada') {
      patch.lastActionAt = now;
      patch.nextGapMs = randomGapMs();
    }

    const { contacts, contact } = appendEvent(baseContacts, url, eventType, now);
    await store.set({ contacts, ...patch });
    return {
      ok: true,
      promoted,
      estadoAnterior: prev ? estadoFunil(prev) : null,
      estado: estadoFunil(contact),
      ...capInfo({ counter: patch.counter ?? s.counter }, now),
    };
  });
  if (!result.ok) return result;

  // Integração fora da trava para não segurar o storage durante a rede.
  let clickup = 'skipped';
  if (result.estado !== result.estadoAnterior) {
    // O card nasce na conexão (1ª etapa do funil); as etapas seguintes atualizam dados e status.
    if (result.estado !== ARQUIVADO) {
      const s = await store.getAll();
      clickup = await syncClickUp(url, statusDaEtapa(result.estado, s.settings));
    }
  }
  return { ...result, clickup };
}

async function draft({ url: rawUrl, goal, extra }) {
  const url = normalizeProfileUrl(rawUrl);
  const s = await store.getAll();
  // Candidato da busca também pode ter rascunho: a nota de convite vem antes de entrar no funil.
  const contact = url && (s.contacts[url] ?? s.candidates[url]);
  if (!contact) return { ok: false, error: MSG_FALHA_IA, detail: 'Contato não está na fila' };
  if (!GOALS.includes(goal)) return { ok: false, error: MSG_FALHA_IA, detail: 'Objetivo inválido' };
  try {
    const text = await generateMessage({
      apiKey: s.settings.anthropicKey,
      contact,
      goal,
      extra,
      offerContext: s.settings.offerContext,
    });
    return { ok: true, text };
  } catch (err) {
    const detail = /não configurada/.test(err.message) ? 'Configure a chave da Anthropic nas opções' : err.message;
    return { ok: false, error: MSG_FALHA_IA, detail };
  }
}

async function nextInQueue() {
  const s = await store.getAll();
  const now = Date.now();
  const wait = waitMs(s.lastActionAt, s.nextGapMs, now);
  if (wait > 0) {
    return { ok: false, code: 'wait', waitMs: wait, error: `Aguarde ${Math.ceil(wait / 1000)}s — espaçamento de segurança entre ações` };
  }
  const [next] = queueOf(s.contacts);
  if (!next) return { ok: false, code: 'empty', error: 'Fila vazia' };
  return { ok: true, url: next.url };
}

async function summary() {
  const s = await store.getAll();
  const now = Date.now();
  const queue = queueOf(s.contacts).map((c) => ({ url: c.url, name: c.name, company: c.company }));
  return {
    ok: true,
    ...capInfo(s, now),
    waitMs: waitMs(s.lastActionAt, s.nextGapMs, now),
    queue,
    pending: s.pendingClickUp.length + withoutCard(s).length,
    alerts: s.alerts,
  };
}

// ---- ClickUp -------------------------------------------------------------

const pendingKey = (p) => `${p.url}|${p.status ?? ''}`;

// Contatos do funil sem card no ClickUp e ainda não enfileirados como pendência.
const withoutCard = (s) =>
  Object.values(s.contacts).filter(
    (c) =>
      !c.clickupTaskId &&
      estadoFunil(c) !== ARQUIVADO &&
      !s.pendingClickUp.some((p) => p.url === c.url),
  );

async function markPending(url, status, message) {
  await store.withLock(async () => {
    const s = await store.getAll();
    const entry = { url, status };
    const pending = s.pendingClickUp.some((p) => pendingKey(p) === pendingKey(entry))
      ? s.pendingClickUp
      : [...s.pendingClickUp, entry];
    await store.set({ pendingClickUp: pending, alerts: { ...s.alerts, clickup: message } });
  });
}

async function clearPending(url, status) {
  await store.withLock(async () => {
    const s = await store.getAll();
    const pending = s.pendingClickUp.filter((p) => pendingKey(p) !== pendingKey({ url, status }));
    const alerts = { ...s.alerts };
    if (!pending.length) delete alerts.clickup;
    await store.set({ pendingClickUp: pending, alerts });
  });
}

// Cria a task se ainda não existe e, se pedido, atualiza o status.
// Falhou (token, rede, status inexistente): fica pendente e o alerta aparece no popup.
async function syncClickUp(url, status) {
  const s = await store.getAll();
  const contact = s.contacts[url];
  const { clickupToken: token, clickupListId: listId } = s.settings;
  try {
    if (!contact) throw new Error('Contato não encontrado');
    if (!token) throw new ClickUpAuthError(MSG_AUTH_CLICKUP);

    const estado = estadoFunil(contact);
    let taskId = contact.clickupTaskId;
    if (!taskId) {
      taskId = await createTask({ token, listId, contact, estado });
      await store.withLock(async () => {
        const cur = await store.getAll();
        if (!cur.contacts[url]) return;
        cur.contacts[url] = { ...cur.contacts[url], clickupTaskId: taskId };
        await store.set({ contacts: cur.contacts });
      });
    }
    // Sempre reenvia os dados; na criação isso também aplica o status da etapa.
    await updateTask({ token, taskId, contact, estado, status });
    await clearPending(url, status);
    return 'ok';
  } catch (err) {
    const message =
      err instanceof ClickUpAuthError
        ? MSG_AUTH_CLICKUP
        : `ClickUp: não foi possível sincronizar (${err.message}) — ficou pendente`;
    await markPending(url, status, message);
    return 'pending';
  }
}

async function flushPending() {
  // Backfill: contatos do funil que ainda não têm card (anteriores à regra de criar na conexão).
  await store.withLock(async () => {
    const s = await store.getAll();
    const missing = withoutCard(s).map((c) => ({
      url: c.url,
      status: statusDaEtapa(estadoFunil(c), s.settings),
    }));
    if (missing.length) await store.set({ pendingClickUp: [...s.pendingClickUp, ...missing] });
  });
  const { pendingClickUp } = await store.getAll();
  let ok = 0;
  for (const p of pendingClickUp) {
    if ((await syncClickUp(p.url, p.status)) === 'ok') ok++;
  }
  return { ok: true, synced: ok, remaining: pendingClickUp.length - ok };
}

// ---- Query Engine + Candidate Queue --------------------------------------

// Semeia Q01–Q04 na primeira leitura; depois disso o usuário edita/versiona.
async function listSearches() {
  const searchDefinitions = await store.withLock(async () => {
    const s = await store.getAll();
    if (Object.keys(s.searchDefinitions).length) return s.searchDefinitions;
    const seeded = seedSearchDefinitions({}, Date.now());
    await store.set({ searchDefinitions: seeded });
    return seeded;
  });
  return { ok: true, searchDefinitions };
}

async function openSearch(id) {
  const s = await store.getAll();
  const def = s.searchDefinitions[id];
  if (!def) return { ok: false, error: 'Search Definition não encontrada' };
  const version = currentVersion(def);
  return { ok: true, url: buildSearchUrl(version.filters), version: version.version };
}

// Busca -> Candidate, nunca Busca -> Prospect direto: o candidato só entra no
// funil quando o humano registra a primeira ação de prospecção (event:log).
function captureCandidates(defId, profiles, searchUrl) {
  return store.withLock(async () => {
    const s = await store.getAll();
    const def = s.searchDefinitions[defId];
    if (!def) return { ok: false, error: 'Search Definition não encontrada' };
    const current = currentVersion(def);
    const hypothesis = current.hypothesis || {};
    const origin = {
      searchDefinitionId: defId,
      searchVersion: current.version,
      searchUrl: searchUrl || null,
      // Tag mínima: a busca de origem e o que vem da hipótese — o humano completa o resto ao analisar.
      initialTags: [defId, hypothesis.icp, hypothesis.trigger].filter(Boolean),
    };
    const now = Date.now();
    let candidates = s.candidates;
    let novos = 0;
    // ts += i para preservar a ordem de aparição na página: não dá para confiar
    // na ordem de iteração de um objeto JS após um round-trip pelo chrome.storage.
    (profiles ?? []).forEach((profile, i) => {
      const r = captureCandidateModel(candidates, s.contacts, profile, origin, now + i);
      candidates = r.candidates;
      if (r.created) novos++;
    });
    await store.set({ candidates });
    return { ok: true, captured: novos, total: (profiles ?? []).length };
  });
}

async function candidateQueue(defId) {
  const s = await store.getAll();
  const fila = defId ? byCurrentSearch(s.candidates, defId) : candidateQueueOf(s.candidates);
  return { ok: true, queue: fila };
}

function tagCandidateMsg(url, tags) {
  return store.withLock(async () => {
    const s = await store.getAll();
    if (!s.candidates[url]) return { ok: false, error: 'Candidato não encontrado' };
    const candidates = tagCandidateModel(s.candidates, url, tags ?? []);
    await store.set({ candidates });
    return { ok: true, candidate: candidates[url] };
  });
}

function setCandidateAnalysisMsg(url, analysis) {
  return store.withLock(async () => {
    const s = await store.getAll();
    if (!s.candidates[url]) return { ok: false, error: 'Candidato não encontrado' };
    const candidates = setCandidateAnalysisModel(s.candidates, url, analysis ?? {});
    await store.set({ candidates });
    return { ok: true, candidate: candidates[url] };
  });
}

async function updateContactMsg(rawUrl, patch) {
  const url = normalizeProfileUrl(rawUrl);
  const result = await store.withLock(async () => {
    const s = await store.getAll();
    try {
      const { contacts, contact } = updateContact(s.contacts, url, patch);
      await store.set({ contacts });
      return { ok: true, contact };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  // Tags/análise editadas sobem para o card que já existe (fora da trava).
  if (!result.ok || !result.contact.clickupTaskId) return result;
  return { ...result, clickup: await syncClickUp(url, null) };
}

// Rejeitar vale em qualquer etapa. Já no funil (Contact): arquiva, com motivo
// de query ou de pitch conforme a etapa, e move a task do ClickUp para o status
// de arquivo — só se a task já existir (não se cria task só para arquivar).
// Ainda na triagem (Candidate): rejeição local, com motivo de query.
async function rejectProspect(rawUrl, rejection) {
  const url = normalizeProfileUrl(rawUrl);
  if (!url) return { ok: false, error: 'URL de perfil inválida' };
  const result = await store.withLock(async () => {
    const s = await store.getAll();
    const now = Date.now();
    try {
      if (s.contacts[url]) {
        const r = archive(s.contacts, url, rejection, now);
        await store.set({ contacts: r.contacts });
        return { ok: true, archived: true, contact: r.contact };
      }
      if (s.candidates[url]) {
        const r = rejectCandidateModel(s.candidates, url, rejection, now);
        await store.set({ candidates: r.candidates });
        return { ok: true, archived: false, candidate: r.candidate };
      }
      return { ok: false, error: 'Contato não encontrado' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  if (!result.ok || !result.contact?.clickupTaskId) return { ...result, clickup: 'skipped' };
  const s = await store.getAll();
  const clickup = await syncClickUp(url, s.settings.clickupStatusArquivo || STATUS_ARQUIVO_PADRAO);
  return { ...result, clickup };
}

// Reabrir desfaz uma saída sem apagar a história. Contato arquivado volta à
// etapa em que estava, e o card do ClickUp volta junto (se existir; não se
// cria card só por reabrir). Candidato rejeitado volta para a triagem.
async function reopenProspect(rawUrl) {
  const url = normalizeProfileUrl(rawUrl);
  if (!url) return { ok: false, error: 'URL de perfil inválida' };
  const result = await store.withLock(async () => {
    const s = await store.getAll();
    const now = Date.now();
    try {
      if (s.contacts[url]) {
        const r = reopenContactModel(s.contacts, url, now);
        await store.set({ contacts: r.contacts });
        return { ok: true, reopened: 'contact', contact: r.contact, estado: estadoFunil(r.contact) };
      }
      if (s.candidates[url]) {
        const r = reopenCandidateModel(s.candidates, url, now);
        await store.set({ candidates: r.candidates });
        return { ok: true, reopened: 'candidate', candidate: r.candidate };
      }
      return { ok: false, error: 'Contato não encontrado' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  if (!result.ok || !result.contact?.clickupTaskId) return { ...result, clickup: 'skipped' };
  const s = await store.getAll();
  return { ...result, clickup: await syncClickUp(url, statusDaEtapa(result.estado, s.settings)) };
}

// ---- Painel Rapport (experiment/auto-inmail) -----------------------------
// Bucket isolado (rapportSessions) em vez de mexer no contato/candidato: o
// experimento não deve alterar o modelo de dados do funil já validado.

async function getRapportSession(url) {
  const s = await store.getAll();
  return { ok: true, session: s.rapportSessions[url] ?? null };
}

function emptySession(contact) {
  return {
    name: contact?.name || '',
    title: contact?.title || '',
    company: contact?.company || '',
    companyText: '',
    offerContext: '',
    insights: [],
    history: [],
    draft: '',
  };
}

async function rapportInsights({ url: rawUrl, contact, companyText, offerContext }) {
  const url = normalizeProfileUrl(rawUrl);
  if (!url) return { ok: false, error: 'URL de perfil inválida' };
  const s = await store.getAll();
  try {
    const { text, insights } = await generateInsights({
      apiKey: s.settings.anthropicKey,
      contact,
      companyText,
      offerContext,
    });
    await store.withLock(async () => {
      const cur = await store.getAll();
      const prev = cur.rapportSessions[url] ?? emptySession(contact);
      const session = { ...prev, ...contact, companyText, offerContext, insights, history: [{ role: 'assistant', text }] };
      await store.set({ rapportSessions: { ...cur.rapportSessions, [url]: session } });
    });
    return { ok: true, text, insights };
  } catch (err) {
    const detail = /não configurada/.test(err.message) ? 'Configure a chave da Anthropic nas opções' : err.message;
    return { ok: false, error: MSG_FALHA_IA, detail };
  }
}

async function rapportReply({ url: rawUrl, contact, offerContext, userMessage }) {
  const url = normalizeProfileUrl(rawUrl);
  if (!url) return { ok: false, error: 'URL de perfil inválida' };
  const s = await store.getAll();
  const prev = s.rapportSessions[url] ?? emptySession(contact);
  try {
    const { text, draft } = await continueConversation({
      apiKey: s.settings.anthropicKey,
      contact,
      offerContext,
      insights: prev.insights,
      history: prev.history,
      userMessage,
    });
    const history = [...prev.history, { role: 'user', text: userMessage }, { role: 'assistant', text }];
    const session = { ...prev, ...contact, offerContext, history, draft: draft || prev.draft };
    await store.withLock(async () => {
      const cur = await store.getAll();
      await store.set({ rapportSessions: { ...cur.rapportSessions, [url]: session } });
    });
    return { ok: true, text, draft: session.draft };
  } catch (err) {
    const detail = /não configurada/.test(err.message) ? 'Configure a chave da Anthropic nas opções' : err.message;
    return { ok: false, error: MSG_FALHA_IA, detail };
  }
}

function saveRapportSession(rawUrl, patch) {
  const url = normalizeProfileUrl(rawUrl);
  if (!url) return { ok: false, error: 'URL de perfil inválida' };
  return store.withLock(async () => {
    const s = await store.getAll();
    const prev = s.rapportSessions[url] ?? emptySession(null);
    const session = { ...prev, ...patch };
    await store.set({ rapportSessions: { ...s.rapportSessions, [url]: session } });
    return { ok: true, session };
  });
}

async function rapportReport(urls) {
  const s = await store.getAll();
  const all = s.rapportSessions;
  const wanted = urls?.length ? urls.filter((u) => all[u]) : Object.keys(all);
  const subset = Object.fromEntries(wanted.map((u) => [u, all[u]]));
  return { ok: true, markdown: buildPilotReport(subset), count: wanted.length };
}
