// Painel "Rapport" (experiment/auto-inmail): em vez de gerar a mensagem com um
// clique só (ver lib/anthropic.js), conduz uma conversa com o Opus — ele lê
// perfil + empresa, propõe até 3 insights de rapport, e refina o rascunho do
// InMail junto com o usuário. Prioriza qualidade sobre custo (decisão do
// usuário): modelo Opus, não o Haiku usado no resto da extensão.

export const MODEL = 'claude-opus-5-5';

const DRAFT_OPEN = '---RASCUNHO---';
const DRAFT_CLOSE = '---FIM---';

const SYSTEM_BASE = [
  'Você é um estrategista de vendas que ajuda um consultor a prospectar no LinkedIn via InMail.',
  'Tom profissional e humano, direto, sem clichês, sem emojis e sem prometer resultados.',
  'Use apenas os fatos fornecidos (perfil, empresa, oferta); nunca invente detalhes.',
  'Responda em português do Brasil.',
].join(' ');

function contactBlock(contact) {
  return [
    `Contato: ${contact.name || '(nome não capturado)'}`,
    `Cargo: ${contact.title || '(não informado)'}`,
    `Empresa: ${contact.company || '(não informada)'}`,
  ].join('\n');
}

export function buildInsightsPrompt({ contact, companyText, offerContext }) {
  const system = [
    SYSTEM_BASE,
    'Sua tarefa agora: propor até 3 insights de rapport — ângulos específicos e genuínos para abrir a conversa,',
    'cada um em 1-2 frases, nada genérico ("vi seu perfil e achei interessante" não vale).',
    'Não escreva o InMail ainda, só os insights, numerados 1. 2. 3.',
  ].join(' ');
  const lines = [contactBlock(contact)];
  if (companyText?.trim()) lines.push('', 'Sobre a empresa (texto capturado da página no LinkedIn):', companyText.trim().slice(0, 4000));
  if (offerContext?.trim()) lines.push('', `Sobre a oferta do remetente: ${offerContext.trim()}`);
  return { system, user: lines.join('\n') };
}

// Extrai as linhas numeradas 1./2./3., preservando a ordem; robusto a texto
// antes/depois (o modelo às vezes acrescenta uma frase de abertura).
export function extractInsights(text) {
  const out = [];
  for (const line of (text || '').split('\n')) {
    const m = line.match(/^\s*\d+[.)]\s*(.+)$/);
    if (m) out.push(m[1].trim());
  }
  return out.slice(0, 3);
}

export function buildReplyPrompt({ contact, offerContext, insights }) {
  const system = [
    SYSTEM_BASE,
    'Você já propôs insights de rapport e agora conversa com o usuário para fechar o texto do InMail.',
    'O usuário pode comentar, limitar ângulos, pedir mudanças ou aprovar. Responda à mensagem dele com naturalidade.',
    `Quando o texto do InMail estiver pronto para revisão, inclua-o (assunto + corpo, sem aspas) entre as linhas exatas ${DRAFT_OPEN} e ${DRAFT_CLOSE}, sem repetir o rascunho fora desse bloco.`,
    'InMail: mais longo que uma nota de convite (até ~800 caracteres no corpo), sem exigir que a pessoa aceite conexão antes.',
    'Só inclua o bloco de rascunho quando fizer sentido nesse ponto da conversa — nem toda resposta precisa de um.',
  ].join(' ');
  const contextLines = [contactBlock(contact)];
  if (offerContext?.trim()) contextLines.push(`Oferta: ${offerContext.trim()}`);
  if (insights?.length) contextLines.push('Insights propostos:', ...insights.map((i, n) => `${n + 1}. ${i}`));
  return { system, context: contextLines.join('\n') };
}

export function extractDraft(text) {
  const start = (text || '').indexOf(DRAFT_OPEN);
  const end = text.indexOf(DRAFT_CLOSE);
  if (start === -1 || end === -1 || end <= start) return null;
  return text.slice(start + DRAFT_OPEN.length, end).trim();
}

// Chamada de baixo nível ao Messages API, com histórico multi-turno (em vez do
// single-shot de generateMessage em anthropic.js).
async function callOpus({ apiKey, system, messages, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('Chave da Anthropic não configurada');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 1200, system, messages }),
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
    const data = await res.json();
    const text = data.content?.find((b) => b.type === 'text')?.text?.trim();
    if (!text) throw new Error('Resposta vazia');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export async function generateInsights({ apiKey, contact, companyText, offerContext, fetchImpl }) {
  const { system, user } = buildInsightsPrompt({ contact, companyText, offerContext });
  const text = await callOpus({ apiKey, system, messages: [{ role: 'user', content: user }], fetchImpl });
  return { text, insights: extractInsights(text) };
}

// history: [{role: 'user'|'assistant', text}], já sem a nova mensagem do usuário.
export async function continueConversation({ apiKey, contact, offerContext, insights, history, userMessage, fetchImpl }) {
  const { system, context } = buildReplyPrompt({ contact, offerContext, insights });
  const messages = [
    { role: 'user', content: context },
    { role: 'assistant', content: 'Entendido — pode me dizer o que ajustar ou perguntar.' },
    ...(history || []).map((h) => ({ role: h.role, content: h.text })),
    { role: 'user', content: userMessage },
  ];
  const text = await callOpus({ apiKey, system, messages, fetchImpl });
  return { text, draft: extractDraft(text) };
}

// Relatório .md do piloto: uma sessão por lead, com insights, últimas trocas e
// o rascunho fechado — para revisar o copy e replicar às outras 4 queries.
export function buildPilotReport(sessions, { title = 'Piloto Rapport — Q05' } = {}) {
  const entries = Object.entries(sessions || {});
  const lines = [`# ${title}`, '', `Gerado em ${new Date().toISOString()} · ${entries.length} lead(s).`, ''];
  for (const [url, s] of entries) {
    lines.push(`## ${s.name || url}`, '', `- Perfil: ${url}`, `- Cargo/empresa: ${s.title || '—'} · ${s.company || '—'}`);
    if (s.insights?.length) lines.push('- Insights propostos:', ...s.insights.map((i) => `  - ${i}`));
    if (s.draft) lines.push('', '**Rascunho final:**', '', '> ' + s.draft.replace(/\n/g, '\n> '));
    if (s.history?.length) {
      lines.push('', '<details><summary>Conversa completa</summary>', '');
      for (const h of s.history) lines.push(`**${h.role === 'user' ? 'Usuário' : 'Opus'}:** ${h.text}`, '');
      lines.push('</details>');
    }
    lines.push('', '---', '');
  }
  return lines.join('\n');
}
