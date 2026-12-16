// Cliente mínimo da API System One (TypeSafe), sem dependências. Usa o HTTP
// direto em vez do SDK para ser o mesmo código que a extensão (MV3, sem build)
// poderá usar depois.

export const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const RETRYABLE = new Set([429, 529, 500, 502, 503]);

export async function systemOne(body, { apiKey, fetchImpl = fetch, maxAttempts = 5, sleep = defaultSleep } = {}) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (!RETRYABLE.has(res.status) || attempt >= maxAttempts) {
      const detail = await res.text().catch(() => '');
      const err = new Error(`TypeSafe HTTP ${res.status}: ${detail.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    await sleep(2 ** attempt * 500);
  }
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
