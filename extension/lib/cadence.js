// Cadência e ritmo de segurança de conta. Funções puras.
//
// Não há mais teto diário bloqueante: qualquer quantidade de convites/mensagens pode
// ser registrada. DAILY_REFERENCE só serve de referência de ritmo saudável para colorir
// o alerta discreto na UI (verde → vermelho); ultrapassá-la não impede nada.

export const DAILY_REFERENCE = 15;
export const MIN_GAP_MS = 30_000;
export const MAX_GAP_MS = 90_000;

const pad = (n) => String(n).padStart(2, '0');

// Dia no fuso horário local do usuário: o contador reinicia à meia-noite local.
export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function usedToday(counter, now) {
  return counter && counter.date === dayKey(now) ? counter.count : 0;
}

export function registerInvite(counter, now) {
  return { date: dayKey(now), count: usedToday(counter, now) + 1 };
}

export function randomGapMs(rand = Math.random) {
  return Math.round(MIN_GAP_MS + rand() * (MAX_GAP_MS - MIN_GAP_MS));
}

// Quanto falta para poder executar a próxima ação, dado o espaçamento sorteado
// na última ação. Esta é a única pausa que ainda existe (30–90s), independente do volume do dia.
export function waitMs(lastActionAt, gapMs, now) {
  if (!lastActionAt) return 0;
  return Math.max(0, lastActionAt + gapMs - now);
}

// Proporção do dia já usada em relação à referência, para o gradiente do alerta.
// Sem teto: pode passar de 1 (a cor apenas satura em vermelho).
export function dailyRatio(used, reference = DAILY_REFERENCE) {
  return reference > 0 ? used / reference : 0;
}

// Verde (ritmo baixo) → vermelho (na referência ou acima), em HSL. Satura nas pontas.
export function gradientColor(ratio) {
  const t = Math.max(0, Math.min(1, ratio));
  const hue = Math.round(132 * (1 - t)); // 132 = verde, 0 = vermelho
  return `hsl(${hue} 72% 42%)`;
}
