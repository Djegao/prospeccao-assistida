// Exportação dos dados da extensão para um arquivo JSON: backup e insumo do
// replay do Jev (experiments/jev-replay). Função pura; o download fica no painel.
//
// Provisório: quando as decisões forem registradas direto no servidor de
// decisão (Visão de Produto), o replay deixa de depender deste arquivo.

export const EXPORT_FORMAT = 'workshopee-export@1';

// Só dados de trabalho. Credenciais (settings) e estado interno de cadência e
// sincronização nunca saem.
const KEYS = ['candidates', 'contacts', 'searchDefinitions', 'rapportSessions'];

export function buildExport(all, now) {
  const data = Object.fromEntries(KEYS.map((k) => [k, all[k] ?? {}]));
  return {
    format: EXPORT_FORMAT,
    exportedAt: new Date(now).toISOString(),
    counts: Object.fromEntries(KEYS.map((k) => [k, Object.keys(data[k]).length])),
    ...data,
  };
}

// workshopee-export-2026-10-08-1530.json (horário local)
export function exportFileName(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `workshopee-export-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
}
