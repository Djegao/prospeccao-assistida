// Motivos de rejeição/arquivamento em categorias, para se somarem nas análises.
// O conjunto depende da etapa: antes de qualquer ação de prospecção o motivo
// fala da QUERY (quem a busca trouxe); depois, da OFERTA/PITCH (como a pessoa
// reagiu). O texto livre guarda a nuance — no futuro, insumo para o Haiku.

export const QUERY_REASONS = {
  WRONG_ROLE: 'Cargo/função fora do ICP',
  NO_AUTHORITY: 'Sem autoridade para contratar',
  COMPANY_FIT: 'Empresa fora do perfil (porte, estágio, setor)',
  NO_TRIGGER: 'Sem sinal de momento (trigger)',
  LOCATION: 'Localização',
  COMPETITOR: 'Consultor ou concorrente',
  EXISTING_RELATIONSHIP: 'Já tenho relação com a pessoa',
};

export const PITCH_REASONS = {
  NO_RESPONSE: 'Não respondeu',
  NOT_INTERESTED: 'Sem interesse',
  NO_TIMING: 'Sem timing agora',
  NO_BUDGET: 'Sem orçamento',
  HAS_SOLUTION: 'Já tem solução ou fornecedor',
  NOT_DECISION_MAKER: 'Não é quem decide',
};

export const REASONS = { query: QUERY_REASONS, pitch: PITCH_REASONS };
export const ALL_REASONS = { ...QUERY_REASONS, ...PITCH_REASONS };

// Motivo e comentário são opcionais; o código precisa pertencer ao conjunto da etapa.
export function normalizeRejection({ code = null, text = '' } = {}, kind) {
  if (code !== null && !(code in REASONS[kind])) throw new Error(`Motivo desconhecido para esta etapa: ${code}`);
  return { kind, code, text: (text || '').trim() || null };
}
