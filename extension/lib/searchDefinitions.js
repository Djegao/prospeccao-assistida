// Search Definitions: hipótese de ICP transformada em busca reproduzível e
// versionável. Funções puras: recebem e devolvem dados, sem I/O.

export const STATUS = ['draft', 'running', 'promising', 'needs_revision', 'paused', 'validated'];

export function create(searchDefinitions, id, name, hypothesis, filters, ts) {
  if (searchDefinitions[id]) throw new Error(`Search Definition já existe: ${id}`);
  const def = {
    id,
    name,
    versions: [version(1, hypothesis, filters, ts)],
  };
  return { ...searchDefinitions, [id]: def };
}

// Uma edição nunca sobrescreve a versão anterior — sempre acrescenta.
export function addVersion(searchDefinitions, id, hypothesis, filters, ts) {
  const def = searchDefinitions[id];
  if (!def) throw new Error(`Search Definition não encontrada: ${id}`);
  const next = version(def.versions.length + 1, hypothesis, filters, ts);
  return { ...searchDefinitions, [id]: { ...def, versions: [...def.versions, next] } };
}

function version(n, hypothesis, filters, ts) {
  return { version: n, hypothesis, filters, keywords: filters.keywords ?? [], status: 'draft', createdAt: ts };
}

export function currentVersion(def) {
  return def.versions[def.versions.length - 1];
}

export function setStatus(searchDefinitions, id, versionNumber, status, ts) {
  if (!STATUS.includes(status)) throw new Error(`Status desconhecido: ${status}`);
  const def = searchDefinitions[id];
  if (!def) throw new Error(`Search Definition não encontrada: ${id}`);
  const versions = def.versions.map((v) =>
    v.version === versionNumber ? { ...v, status, statusUpdatedAt: ts } : v
  );
  return { ...searchDefinitions, [id]: { ...def, versions } };
}

// Gera uma URL de busca de pessoas no LinkedIn a partir dos filtros. Geografia,
// senioridade e headcount ficam para o usuário refinar na própria UI do
// LinkedIn (browser-assisted) — o objetivo é o ponto de partida da busca, não
// reproduzir toda a máquina de filtros do LinkedIn.
export function buildSearchUrl(filters) {
  const terms = [...(filters.title?.include ?? []), ...(filters.keywords ?? [])];
  const params = new URLSearchParams({
    keywords: terms.join(' OR '),
    origin: 'GLOBAL_SEARCH_HEADER',
  });
  return `https://www.linkedin.com/search/results/people/?${params.toString()}`;
}

// Biblioteca inicial de hipóteses (Requisição Complementar v0.4, seção 7).
export const SEED = [
  {
    id: 'Q01',
    name: 'New Product Leader',
    hypothesis: {
      icp: 'ICP-01',
      problem: 'PRODUCT_LEADERSHIP',
      trigger: 'NEW_ROLE',
      offer: 'PRODUCT_LEADERSHIP_SPRINT',
    },
    filters: {
      geography: ['São Paulo'],
      function: ['Product Management'],
      seniority: ['Director', 'VP', 'CXO'],
      title: {
        include: [
          'Head of Product',
          'Director of Product',
          'VP Product',
          'VP of Product',
          'Chief Product Officer',
          'CPO',
        ],
      },
      company_headcount: { min: 50, max: 500 },
      years_in_current_position: { max: 1 },
      keywords: [],
    },
  },
  {
    id: 'Q02',
    name: 'Product × AI Transformation',
    hypothesis: {
      icp: 'ICP-02',
      problem: 'AI_TRANSFORMATION',
      trigger: 'AI_INITIATIVE',
      offer: 'AI_TRANSFORMATION_SPRINT',
    },
    filters: {
      geography: ['São Paulo'],
      function: ['Product Management'],
      seniority: ['Director', 'VP', 'CXO'],
      title: { include: ['Head of Product', 'VP Product', 'Director of Product'] },
      keywords: ['AI', 'IA', 'inteligência artificial'],
    },
  },
  {
    id: 'Q03',
    name: 'Scaling Product Organization',
    hypothesis: {
      icp: 'ICP-03',
      problem: 'ORG_SCALING',
      trigger: 'GROWTH',
      offer: 'PRODUCT_ORG_RECOVERY',
    },
    filters: {
      geography: ['São Paulo'],
      function: ['Product Management'],
      seniority: ['Director', 'VP', 'CXO'],
      title: { include: ['Head of Product', 'VP Product', 'Director of Product'] },
      keywords: [],
    },
  },
  {
    id: 'Q04',
    name: 'Founder/CEO × Product Bottleneck',
    hypothesis: {
      icp: 'ICP-04',
      problem: 'EXECUTIVE_BOTTLENECK',
      trigger: 'NEW_MANDATE',
      offer: 'EXECUTIVE_PRODUCT_PARTNER',
    },
    filters: {
      geography: ['São Paulo'],
      function: ['Founder', 'CEO'],
      seniority: ['CXO'],
      title: { include: ['Founder', 'CEO', 'Co-founder'] },
      keywords: [],
    },
  },
];

export function seed(searchDefinitions, ts) {
  return SEED.reduce((acc, s) => {
    if (acc[s.id]) return acc;
    return create(acc, s.id, s.name, s.hypothesis, s.filters, ts);
  }, searchDefinitions);
}
