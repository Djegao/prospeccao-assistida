import { getAll, set } from './lib/store.js';

const $ = (id) => document.getElementById(id);
const PLAIN = ['clickupListId', 'clickupStatusAdicionado', 'clickupStatusMensagem', 'clickupStatusRespondeu',
  'clickupStatusReuniao', 'clickupStatusFechado', 'clickupStatusArquivo', 'offerContext'];
const SECRET = ['anthropicKey', 'clickupToken'];

async function load() {
  const { settings } = await getAll();
  for (const k of PLAIN) $(k).value = settings[k] ?? '';
  $('anthropicHint').textContent = settings.anthropicKey ? 'Chave salva.' : 'Nenhuma chave salva.';
  $('clickupHint').textContent = settings.clickupToken ? 'Token salvo.' : 'Nenhum token salvo.';
}

$('save').addEventListener('click', async () => {
  const { settings } = await getAll();
  const next = { ...settings };
  for (const k of PLAIN) next[k] = $(k).value.trim();
  for (const k of SECRET) {
    const v = $(k).value.trim();
    if (v) next[k] = v;
    $(k).value = '';
  }
  await set({ settings: next });
  $('saved').textContent = 'Salvo.';
  setTimeout(() => ($('saved').textContent = ''), 2500);
  load();
});

load();
