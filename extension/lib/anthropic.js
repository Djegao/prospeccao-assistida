// Geração de rascunho com Claude Haiku 4.5. Só o service worker importa este módulo.

export const MODEL = 'claude-haiku-4-5-20251001';
export const GOALS = ['primeiro_contato', 'follow_up', 'resposta'];
export const MSG_FALHA_IA =
  'Não foi possível gerar sugestão agora — escreva manualmente ou tente novamente';

const OBJETIVO = {
  primeiro_contato:
    'Primeiro contato: nota de conexão curta, com no máximo 280 caracteres, que desperte curiosidade sem vender nada.',
  follow_up:
    'Follow-up: retomar uma conversa sem resposta, sem cobrar, com no máximo 500 caracteres.',
  resposta:
    'Resposta: responder à mensagem recebida (informada no contexto) e conduzir com naturalidade para marcar uma conversa, com no máximo 500 caracteres.',
};

export function buildPrompt({ contact, goal, extra, offerContext }) {
  const system = [
    'Você escreve mensagens de LinkedIn em português do Brasil para um consultor que prospecta clientes.',
    'Tom profissional e humano, direto, sem clichês, sem emojis e sem prometer resultados.',
    'Use apenas os fatos fornecidos; nunca invente detalhes sobre a pessoa ou sobre a oferta.',
    'Responda somente com o texto da mensagem, sem aspas, sem título e sem explicações.',
  ].join(' ');

  const linhas = [
    `Objetivo: ${OBJETIVO[goal]}`,
    `Contato: ${contact.name || '(nome não capturado)'}`,
    `Cargo: ${contact.title || '(não informado)'}`,
    `Empresa: ${contact.company || '(não informada)'}`,
  ];
  if (offerContext?.trim()) linhas.push(`Sobre a oferta do remetente: ${offerContext.trim()}`);
  if (extra?.trim()) linhas.push(`Contexto adicional / mensagem recebida: ${extra.trim()}`);
  return { system, user: linhas.join('\n') };
}

export async function generateMessage({ apiKey, contact, goal, extra, offerContext, fetchImpl = fetch }) {
  if (!GOALS.includes(goal)) throw new Error(`Objetivo inválido: ${goal}`);
  if (!apiKey) throw new Error('Chave da Anthropic não configurada');
  const { system, user } = buildPrompt({ contact, goal, extra, offerContext });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25_000);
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
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 500,
        system,
        messages: [{ role: 'user', content: user }],
      }),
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
