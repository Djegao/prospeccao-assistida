# Experimento — replay da triagem no Jev

Passo 0 da [escada de autonomia](../../README.md#escada-de-autonomia). Pergunta: **o Jev concorda com a triagem que Diego já fez, a ponto de assumir essa etapa?**

- **Rótulo humano:** candidato abordado (1ª ação registrada) = encaixa; rejeitado na triagem = não encaixa.
- **O que o Jev vê:** só a hipótese da busca (Search Definition) + cargo e empresa. Nome, tags e análise ficam de fora: tags e análise são feitas na própria triagem e entregariam a resposta.
- **Perguntas (`triage_fit@v1`, uma chamada por perfil):** `fit` (Noul: encaixa ou não) e `reason` (Choice: motivo principal, com os motivos de rejeição de query da extensão).
- **Critério da visão:** ≥ 80% de concordância nos casos de confiança alta, cobrindo ao menos 30% dos perfis. O limiar sai dos dados, não de um valor fixo.
- **Fora da métrica:** pendentes, duplicados e rejeições por localização ou relação prévia, que o Jev não tem como ver.

- **Regras gerais de outbound (`criteria.json`, v2):** valem para toda busca. Hoje: multinacional não entra (deve vir por inbound); ex-empregadores de Diego não entram.
- **Gabarito (`data/labels.json`, opcional e fora do git):** `{"exclude": {"<url>": "motivo"}}` tira do gabarito decisões que não refletem o critério, como abordagens feitas só para testar o canal.

Não toca o LinkedIn nem altera nada na extensão.

## 1. Exportar a triagem da extensão

Na aba **Funil** do painel, clique em **Exportar dados**. O arquivo `workshopee-export-AAAA-MM-DD-HHmm.json` vai para a pasta Downloads, com candidatos, contatos, buscas e Rapport. Credenciais nunca saem.

Use o arquivo direto com `--data` (ou copie para `experiments/jev-replay/data/storage.json`, fora do git):

```powershell
node experiments/jev-replay/replay.js --data "$env:USERPROFILE\Downloads\workshopee-export-AAAA-MM-DD-HHmm.json"
```

**Lote de teste:** `--since AAAA-MM-DD` avalia só candidatos capturados a partir da data. Use para medir o Jev em decisões que não serviram para ajustar os critérios.

## 2. Conferir o que será enviado (sem gastar)

```bash
node experiments/jev-replay/replay.js --dry-run
```

Mostra quantos perfis entram no replay, quantos foram excluídos e o pedido exato do primeiro perfil.

## 3. Rodar

No PowerShell, na raiz do repo:

```powershell
$env:TYPESAFE_API_KEY = "<sua chave>"
node experiments/jev-replay/replay.js
```

Opções: `--limit 20` para um lote pequeno primeiro; `--concurrency 4` (padrão). Requer Node 20+.

## 4. Ler o resultado

Em `experiments/jev-replay/results/` (também fora do git):

- `replay-<data>.md`: o veredito do critério, a curva concordância × confiança, a matriz de confusão, a concordância por busca, o acerto do motivo, custo e latência, e as 15 divergências mais confiantes para revisão.
- `replay-<data>.json`: pedido e resposta de cada perfil, para reanálise.

Leia a concordância geral sempre contra a **linha de base "classe majoritária"** do relatório. Se 80% dos candidatos foram rejeitados, acertar 80% não prova nada.

## Próximos passos, se passar

1. Comparar com o Haiku na mesma tarefa (custo, latência, concordância).
2. Levar `jev.js` e o catálogo de decisões para a extensão (`lib/jev.js`) e para o servidor MCP, conforme a Visão de Produto.
