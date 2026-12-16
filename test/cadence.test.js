import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAILY_REFERENCE,
  dailyRatio,
  dayKey,
  gradientColor,
  randomGapMs,
  registerInvite,
  usedToday,
  waitMs,
} from '../extension/lib/cadence.js';

const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();

test('referência padrão é 15/dia, só para o gradiente — não é um teto', () => {
  assert.equal(DAILY_REFERENCE, 15);
  assert.equal(dailyRatio(0), 0);
  assert.equal(dailyRatio(15), 1);
});

test('a proporção pode passar de 1 (sem bloqueio) e a cor satura em vermelho', () => {
  assert.equal(dailyRatio(30), 2);
  assert.equal(gradientColor(2), gradientColor(1)); // satura
  assert.equal(gradientColor(-1), gradientColor(0)); // satura do outro lado
});

test('gradiente vai de verde (0) a vermelho (1)', () => {
  assert.equal(gradientColor(0), 'hsl(132 72% 42%)');
  assert.equal(gradientColor(1), 'hsl(0 72% 42%)');
  assert.equal(gradientColor(0.5), 'hsl(66 72% 42%)');
});

test('contador acumula no mesmo dia e reinicia à meia-noite local, sem limite de contagem', () => {
  let c = null;
  for (let i = 0; i < 20; i++) c = registerInvite(c, at(2026, 9, 21, 9, i));
  assert.equal(usedToday(c, at(2026, 9, 21, 23, 59)), 20); // passa da referência de 15 sem ser barrado
  assert.equal(usedToday(c, at(2026, 9, 22, 0, 0)), 0);
  assert.equal(registerInvite(c, at(2026, 9, 22, 0, 1)).count, 1);
});

test('dayKey usa o fuso local', () => {
  assert.equal(dayKey(at(2026, 1, 5, 0, 0)), '2026-01-05');
  assert.equal(dayKey(at(2026, 12, 31, 23, 59)), '2026-12-31');
});

test('espaçamento sorteado fica entre 30 e 90 segundos', () => {
  assert.equal(randomGapMs(() => 0), 30_000);
  assert.equal(randomGapMs(() => 1), 90_000);
  for (let i = 0; i < 200; i++) {
    const g = randomGapMs();
    assert.ok(g >= 30_000 && g <= 90_000);
  }
});

test('waitMs devolve o que falta desde a última ação', () => {
  assert.equal(waitMs(0, 60_000, 1_000_000), 0);
  assert.equal(waitMs(1_000_000, 60_000, 1_020_000), 40_000);
  assert.equal(waitMs(1_000_000, 60_000, 1_100_000), 0);
});
