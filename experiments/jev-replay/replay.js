// Uso: node experiments/jev-replay/replay.js [--data caminho] [--since AAAA-MM-DD] [--limit N] [--concurrency N] [--dry-run]
// --data aceita o arquivo do botão "Exportar dados" (aba Funil) direto da pasta Downloads.
// --since: só candidatos capturados a partir da data (lote de teste que o Jev nunca viu).
// Chave: variável de ambiente TYPESAFE_API_KEY (não é lida de arquivo nem gravada).

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildDataset, buildRequest, computeMetrics, readAnswer, renderReport } from './lib.js';
import { systemOne } from './jev.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODEL = 'jev-1.13.0'; // fixo para o replay ser reproduzível

const { values: args } = parseArgs({
  options: {
    data: { type: 'string', default: join(HERE, 'data', 'storage.json') },
    limit: { type: 'string' },
    since: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    'dry-run': { type: 'boolean', default: false },
  },
});

const storage = JSON.parse(await readFile(args.data, 'utf8'));
if (storage.settings) {
  console.error('O arquivo exportado contém "settings" (chaves de API). Refaça a exportação com o comando do README, que deixa as credenciais de fora.');
  process.exit(1);
}

const criteria = JSON.parse(await readFile(join(HERE, 'criteria.json'), 'utf8'));
const labelsPath = join(HERE, 'data', 'labels.json');
const labels = existsSync(labelsPath) ? JSON.parse(await readFile(labelsPath, 'utf8')) : {};
const { items: labeled, excluded } = buildDataset(storage, labels);
const sinceTs = args.since ? new Date(`${args.since}T00:00:00`).getTime() : null;
if (args.since && Number.isNaN(sinceTs)) {
  console.error('--since deve ser uma data AAAA-MM-DD.');
  process.exit(1);
}
const all = sinceTs == null ? labeled : labeled.filter((i) => i.capturedAt != null && i.capturedAt >= sinceTs);
const items = args.limit ? all.slice(0, Number(args.limit)) : all;
if (!items.length) {
  console.error('Nenhum perfil com decisão humana para avaliar (confira --since e o arquivo).');
  process.exit(1);
}
console.log(`${all.length} perfis com decisão humana; avaliando ${items.length}.`, excluded);

if (args['dry-run']) {
  console.log(JSON.stringify(buildRequest(items[0], MODEL, criteria), null, 2));
  process.exit(0);
}

const apiKey = process.env.TYPESAFE_API_KEY;
if (!apiKey) {
  console.error('Defina TYPESAFE_API_KEY antes de rodar.');
  process.exit(1);
}

const results = new Array(items.length);
let next = 0;
async function worker() {
  while (next < items.length) {
    const i = next++;
    const item = items[i];
    const request = buildRequest(item, MODEL, criteria);
    const started = performance.now();
    try {
      const response = await systemOne(request, { apiKey });
      results[i] = { ...item, answer: readAnswer(response), latencyMs: Math.round(performance.now() - started), response };
    } catch (error) {
      results[i] = { ...item, error: error.message };
      if (error.status === 401) throw error;
    }
    process.stdout.write(`\r${results.filter(Boolean).length}/${items.length}`);
  }
}
await Promise.all(Array.from({ length: Number(args.concurrency) }, worker));
process.stdout.write('\n');

const date = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const metrics = computeMetrics(results);
const outDir = join(HERE, 'results');
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, `replay-${date}.json`), JSON.stringify({ model: MODEL, excluded, metrics, results }, null, 2));
const reportPath = join(outDir, `replay-${date}.md`);
await writeFile(reportPath, renderReport(metrics, results, { date, model: MODEL, excluded }));
console.log(`Relatório: ${reportPath}`);
