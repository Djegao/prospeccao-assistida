// Candidate Queue: candidatos capturados de uma busca, aguardando análise e
// decisão humana antes de virarem Contact. Funções puras — orquestração e
// I/O ficam no service worker (background.js), como em funnel.js.

import { addProfile, normalizeProfileUrl } from './funnel.js';
import { normalizeRejection } from './rejection.js';

// Busca -> Candidate, nunca Busca -> Prospect direto (REQ do documento
// "Requisição Complementar v0.4", seção 10). Dedupe usa a mesma identidade do
// Contact (normalizeProfileUrl) — não cria uma segunda estratégia de chave.
//
// `ts` deve ser único e crescente na ordem em que os candidatos apareciam na
// página (não só "agora"): é o que queueOf() usa para ordenar a fila, e não
// dá para confiar na ordem de iteração de um objeto JS através do
// chrome.storage como critério de ordenação.
//
// `origin`: de qual busca o candidato veio. `initialTags` pré-preenche o
// mínimo herdado da hipótese (ex.: o ICP); `searchUrl` é a página de
// resultados efetivamente executada, usada para voltar a ela.
export function capture(candidates, contacts, profile, origin, ts) {
  const { searchDefinitionId, searchVersion, searchUrl = null, initialTags = [] } = origin;
  const url = normalizeProfileUrl(profile.url);
  if (!url) throw new Error('URL de perfil inválida');
  const existing = candidates[url];
  if (existing) {
    // Recaptura corrige a leitura de quem ainda está pendente (ex.: parser
    // melhorado); análise, tags e decisões humanas nunca são sobrescritas.
    if (existing.status !== 'pending') return { candidates, candidate: existing, created: false };
    const pick = (k) => (profile[k] || '').trim() || existing[k];
    const refreshed = { ...existing, name: pick('name'), title: pick('title'), company: pick('company') };
    if (!existing.searchUrl && searchUrl) refreshed.searchUrl = searchUrl;
    return { candidates: { ...candidates, [url]: refreshed }, candidate: refreshed, created: false };
  }

  const isDuplicateOfContact = !!contacts[url];
  const candidate = {
    url,
    name: profile.name || '',
    title: profile.title || '',
    company: profile.company || '',
    source: 'search_capture',
    searchDefinitionId,
    searchVersion,
    searchUrl,
    capturedAt: ts,
    status: isDuplicateOfContact ? 'duplicate' : 'pending',
    tags: [...initialTags],
    analysis: {},
    contactId: isDuplicateOfContact ? url : null,
    events: [{ type: 'candidate_captured', ts }],
  };
  return { candidates: { ...candidates, [url]: candidate }, candidate, created: true };
}

export function tag(candidates, url, tags) {
  const c = candidates[url];
  if (!c) throw new Error('Candidato não encontrado');
  return { ...candidates, [url]: { ...c, tags } };
}

export function setAnalysis(candidates, url, analysis) {
  const c = candidates[url];
  if (!c) throw new Error('Candidato não encontrado');
  return { ...candidates, [url]: { ...c, analysis: { ...c.analysis, ...analysis } } };
}

// Não há portão de "aprovar": o candidato entra no funil quando o humano
// registra a primeira ação de prospecção (convite/mensagem). Aqui só se cria o
// Contact (reaproveitando funnel.addProfile) com os metadados da busca e a
// análise feita na triagem; o evento de prospecção é anexado por quem chama.
export function promote(candidates, contacts, url, ts) {
  const c = candidates[url];
  if (!c) throw new Error('Candidato não encontrado');
  if (c.status !== 'pending') throw new Error(`Candidato não está pendente (status: ${c.status})`);

  const { contacts: nextContacts, contact } = addProfile(
    contacts,
    { url: c.url, name: c.name, title: c.title, company: c.company },
    'search_capture',
    ts
  );
  const enrichedContact = {
    ...contact,
    searchDefinitionId: c.searchDefinitionId,
    searchVersion: c.searchVersion,
    tags: c.tags,
    analysis: c.analysis,
  };
  const candidate = {
    ...c,
    status: 'prospected',
    contactId: c.url,
    events: [...c.events, { type: 'candidate_prospected', ts }],
  };
  return {
    contacts: { ...nextContacts, [c.url]: enrichedContact },
    candidates: { ...candidates, [url]: candidate },
    candidate,
    contact: enrichedContact,
  };
}

// Rejeição na triagem (antes de qualquer contato): o motivo fala da query.
// Preserva o histórico do candidato para análise do experimento — não apaga o
// registro, só tira da fila ativa (queueOf filtra por status "pending").
export function reject(candidates, url, rejection, ts) {
  const c = candidates[url];
  if (!c) throw new Error('Candidato não encontrado');
  if (c.status !== 'pending') throw new Error(`Candidato não está pendente (status: ${c.status})`);

  const r = normalizeRejection(rejection, 'query');
  const candidate = {
    ...c,
    status: 'rejected',
    rejection: r,
    events: [...c.events, { type: 'candidate_rejected', ts, ...r }],
  };
  return { candidates: { ...candidates, [url]: candidate }, candidate };
}

// Volta um candidato rejeitado para a fila de triagem. A rejeição anterior não
// some: fica no evento candidate_reopened.
export function reopen(candidates, url, ts) {
  const c = candidates[url];
  if (!c) throw new Error('Candidato não encontrado');
  if (c.status !== 'rejected') throw new Error(`Candidato não está rejeitado (status: ${c.status})`);
  const { rejection, ...rest } = c;
  const candidate = {
    ...rest,
    status: 'pending',
    events: [...c.events, { type: 'candidate_reopened', ts, previous: rejection ?? null }],
  };
  return { candidates: { ...candidates, [url]: candidate }, candidate };
}

// Contato criado fora da triagem (ex.: "Adicionar à fila" na aba Perfil) para
// quem já era candidato, pendente ou rejeitado: liga os dois registros. O
// candidato sai da triagem e o contato herda a busca de origem, as tags e a
// análise (o que já estiver no contato prevalece).
export function linkToContact(candidates, contacts, url, ts) {
  const c = candidates[url];
  const contact = contacts[url];
  if (!c || !contact || (c.status !== 'pending' && c.status !== 'rejected')) {
    return { candidates, contacts, linked: false };
  }
  const { rejection, ...rest } = c;
  const candidate = {
    ...rest,
    status: 'prospected',
    contactId: url,
    events: [...c.events, { type: 'candidate_linked', ts, from: c.status, ...(rejection ? { previous: rejection } : {}) }],
  };
  const enriched = {
    ...contact,
    searchDefinitionId: contact.searchDefinitionId ?? c.searchDefinitionId,
    searchVersion: contact.searchVersion ?? c.searchVersion,
    tags: [...new Set([...(contact.tags ?? []), ...(c.tags ?? [])])],
    analysis: { ...(c.analysis ?? {}), ...(contact.analysis ?? {}) },
  };
  return {
    candidates: { ...candidates, [url]: candidate },
    contacts: { ...contacts, [url]: enriched },
    linked: true,
  };
}

// Repara de uma vez os registros duplicados de versões anteriores.
export function linkAll(candidates, contacts, ts) {
  let acc = { candidates, contacts, linked: 0 };
  for (const url of Object.keys(candidates)) {
    const r = linkToContact(acc.candidates, acc.contacts, url, ts);
    if (r.linked) acc = { candidates: r.candidates, contacts: r.contacts, linked: acc.linked + 1 };
  }
  return acc;
}

// A busca de origem (ex.: "Q01") é a tag mínima de quem veio de uma busca.
// Completa registros antigos que não a têm; contatos herdam a do candidato.
export function tagWithOrigin(candidates, contacts) {
  let changed = 0;
  const withTag = (rec, id) => {
    if (!id || (rec.tags ?? []).includes(id)) return rec;
    changed++;
    return { ...rec, tags: [id, ...(rec.tags ?? [])] };
  };
  const nextCandidates = Object.fromEntries(
    Object.entries(candidates).map(([url, c]) => [url, withTag(c, c.searchDefinitionId)])
  );
  const nextContacts = Object.fromEntries(
    Object.entries(contacts).map(([url, c]) => [url, withTag(c, c.searchDefinitionId)])
  );
  return { candidates: nextCandidates, contacts: nextContacts, changed };
}

export function queueOf(candidates) {
  return Object.values(candidates)
    .filter((c) => c.status === 'pending')
    .sort((a, b) => a.capturedAt - b.capturedAt);
}

// Sem acento e em minúsculas: "Morita" = "morita", "João" = "joao".
const fold = (s) => (s || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

// Busca pessoas por nome, cargo ou empresa em candidatos (todas as buscas,
// qualquer status) e contatos do funil. Todas as palavras do termo precisam
// aparecer, em qualquer ordem. O Contact prevalece: é o estado mais atual.
export function searchPeople(candidates, contacts, term, limit = 30) {
  const words = fold(term).split(/\s+/).filter(Boolean);
  if (!words.length || fold(term).trim().length < 2) return [];
  const byUrl = new Map();
  for (const c of Object.values(candidates)) byUrl.set(c.url, { url: c.url, candidate: c, contact: null });
  for (const c of Object.values(contacts)) byUrl.set(c.url, { ...(byUrl.get(c.url) ?? { url: c.url, candidate: null }), contact: c });

  const rank = (p) => (p.contact ? 1 : p.candidate.status === 'pending' ? 0 : 2);
  return [...byUrl.values()]
    .map((p) => {
      const src = p.contact ?? p.candidate;
      return { ...p, name: src.name || '', title: src.title || '', company: src.company || '' };
    })
    .filter((p) => {
      const hay = fold(`${p.name} ${p.title} ${p.company}`);
      return words.every((w) => hay.includes(w));
    })
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'pt-BR'))
    .slice(0, limit);
}

export function byCurrentSearch(candidates, searchDefinitionId) {
  return queueOf(candidates).filter((c) => c.searchDefinitionId === searchDefinitionId);
}
