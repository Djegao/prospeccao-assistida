// Cliente mínimo da API v2 do ClickUp. Só o service worker importa este módulo.

const BASE = 'https://api.clickup.com/api/v2';

export const MSG_AUTH_CLICKUP = 'ClickUp não autenticado — verifique o token nas opções';
export const STATUS_REUNIAO_PADRAO = 'Reunião marcada';
export const STATUS_ARQUIVO_PADRAO = 'Arquivado';

export class ClickUpAuthError extends Error {}

async function call(token, path, method, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 || res.status === 403) throw new ClickUpAuthError(MSG_AUTH_CLICKUP);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`ClickUp HTTP ${res.status} ${detail.slice(0, 160)}`.trim());
  }
  return res.json();
}

const CONFIANCA = { low: 'Baixa', medium: 'Média', high: 'Alta' };

// Mesmos grupos do vocabulário de tags do painel; o que não casar vai para "Outras".
const TAG_GROUPS = [
  ['ICP', (t) => t.startsWith('ICP-')],
  ['Trigger', (t) => ['NEW_ROLE', 'PROMOTION', 'AI_INITIATIVE', 'GROWTH', 'HIRING', 'REORG', 'NEW_MANDATE', 'RECENT_POST'].includes(t)],
  ['Oferta', (t) => t.endsWith('_SPRINT') || ['PRODUCT_ORG_RECOVERY', 'EXECUTIVE_PRODUCT_PARTNER'].includes(t)],
  ['Problema', (t) => ['PRODUCT_LEADERSHIP', 'PRODUCT_ENGINEERING', 'ROADMAP', 'DISCOVERY', 'PRODUCT_STRATEGY', 'AI_TRANSFORMATION', 'ORG_SCALING', 'EXECUTIVE_BOTTLENECK'].includes(t)],
];

function groupTags(tags = []) {
  const groups = new Map([...TAG_GROUPS.map(([g]) => [g, []]), ['Outras', []]]);
  for (const t of tags) {
    const hit = TAG_GROUPS.find(([, match]) => match(t));
    groups.get(hit ? hit[0] : 'Outras').push(t);
  }
  return [...groups].filter(([, v]) => v.length);
}

// Descrição em markdown espelhando a estrutura da ferramenta: identificação,
// etapa do funil, tags por grupo e a análise humana. Reenviada a cada sync.
export function taskDescription(contact, estado) {
  const a = contact.analysis || {};
  const lines = [
    '## Identificação',
    `- **Empresa:** ${contact.company || '—'}`,
    `- **Cargo:** ${contact.title || '—'}`,
    `- **Perfil:** ${contact.url}`,
  ];
  if (estado) lines.push(`- **Etapa do funil:** ${estado}`);
  const groups = groupTags(contact.tags);
  if (groups.length) {
    lines.push('', '## Tags');
    for (const [g, ts] of groups) lines.push(`- **${g}:** ${ts.join(' · ')}`);
  }
  lines.push('', '## Análise', `- **Confiança:** ${CONFIANCA[a.confidence] || '—'}`);
  if (a.notes) lines.push('', a.notes);
  lines.push('', '_Sincronizado pela extensão Workshopee Prospecção._');
  return lines.join('\n');
}

const clickupTag = (t) => t.toLowerCase();

export async function createTask({ token, listId, contact, estado }) {
  const task = await call(token, `/list/${encodeURIComponent(listId)}/task`, 'POST', {
    name: contact.name || contact.url,
    markdown_content: taskDescription(contact, estado),
    tags: (contact.tags || []).map(clickupTag),
  });
  return task.id;
}

// Atualiza descrição (e status, se pedido) e acrescenta as tags atuais.
// Tags removidas na extensão não são removidas no ClickUp.
export async function updateTask({ token, taskId, contact, estado, status }) {
  const id = encodeURIComponent(taskId);
  const body = { markdown_content: taskDescription(contact, estado) };
  if (status) body.status = status;
  await call(token, `/task/${id}`, 'PUT', body);
  for (const t of contact.tags || []) {
    await call(token, `/task/${id}/tag/${encodeURIComponent(clickupTag(t))}`, 'POST');
  }
}
