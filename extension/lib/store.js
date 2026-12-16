// Persistência em chrome.storage.local, com exclusão mútua para leitura-modificação-escrita.

export const DEFAULT_CLICKUP_LIST_ID = ''; // preencha nas Opções da extensão

const DEFAULTS = {
  contacts: {},
  searchDefinitions: {},
  candidates: {},
  counter: null,
  lastActionAt: 0,
  nextGapMs: 0,
  pendingClickUp: [],
  alerts: {},
  settings: {},
  // Sessões do painel Rapport (experimento experiment/auto-inmail), por URL de
  // perfil: insights, histórico da conversa e rascunho fechado. Bucket isolado
  // do funil/candidatos para não misturar o experimento com o produto validado.
  rapportSessions: {},
};

export async function getAll() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const all = { ...DEFAULTS, ...stored };
  all.settings = {
    clickupListId: DEFAULT_CLICKUP_LIST_ID,
    clickupStatusAdicionado: 'Adicionado',
    clickupStatusMensagem: 'Mensagem enviada',
    clickupStatusRespondeu: 'Respondeu',
    clickupStatusReuniao: 'Reunião marcada',
    clickupStatusFechado: 'Fechado',
    clickupStatusArquivo: 'Arquivado',
    ...all.settings,
  };
  return all;
}

export const set = (values) => chrome.storage.local.set(values);

let chain = Promise.resolve();
export function withLock(fn) {
  const run = chain.then(() => fn());
  chain = run.catch(() => {});
  return run;
}
