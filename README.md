# Prospecção assistida

Uma extensão de Chrome para prospectar no LinkedIn **sem automatizar o que não merece confiança ainda**. Ela organiza buscas por hipótese, ajuda a triar perfis, rascunha a mensagem com Claude e registra o funil no ClickUp. Quem revisa e clica em Enviar é sempre a pessoa.

## O problema

Prospectar com LinkedIn, planilha e ChatGPT tem três custos:

- **Funcional:** cada etapa é manual e desconectada, e nada aprende com o resultado.
- **Aprendizado:** sem um circuito que ligue busca, triagem, mensagem e resposta, ninguém descobre qual combinação de público, mensagem e canal converte.
- **Emocional:** encarar o perfil de alguém bem-sucedido e se vender em 300 caracteres. Ferramentas de volume trocam esse desconforto por spam e pela reputação de quem envia.

## A escolha de produto: autonomia se conquista

O produto começa semi-assistido e só ganha autonomia numa etapa quando prova, com dados, que fala com a voz do usuário.

## Escada de autonomia

| Etapa | Hoje | Alvo | Critério para a IA assumir |
|---|---|---|---|
| Busca | Manual, por hipótese | Agendada | Precisão de triagem estável por busca |
| Triagem | Manual | IA sugere, usuário confirma, depois IA decide | Concordância IA × usuário ≥ 80% em 30 perfis |
| Mensagem | Rascunho com Claude | Rascunho aprovado sem edição | ≥ 80% dos últimos 20 rascunhos aprovados sem edição relevante |
| Envio | **Usuário clica** | Automático, no melhor horário | 5 dias úteis sem incidente de conta e conversão acima da linha de base |
| Follow-up | Registro manual | Sugestão de resposta | Só depois das etapas acima |

O experimento [`experiments/jev-replay`](experiments/jev-replay) mede o segundo degrau: refaz com IA a triagem que já foi feita à mão e calcula a concordância.

## O que a extensão faz

- **Painel lateral** que acompanha a aba ativa e reconhece o perfil aberto.
- **Buscas como hipóteses:** cada busca declara público, problema, gatilho e oferta, para que o resultado ensine algo.
- **Triagem com motivo de rejeição**, que alimenta o aprendizado da busca.
- **Rascunho de mensagem** com Claude, usando só fatos do perfil e da oferta. O texto vai para a caixa do LinkedIn; a pessoa revisa e envia.
- **Funil derivado de eventos** (convite, mensagem, resposta, reunião, fechamento) e sincronizado com o ClickUp.
- **Cadência com pausas** entre ações, para respeitar o ritmo de uma pessoa real.

## Instalar

1. Abra `chrome://extensions`, ative o **Modo do desenvolvedor** e clique em **Carregar sem compactação**, escolhendo a pasta `extension/`.
2. Nas **Opções**, preencha a chave da API da Anthropic, o token pessoal do ClickUp, o ID da lista do funil e duas ou três frases sobre a sua oferta.

## Testes

```bash
npm test
```

103 testes cobrindo funil, cadência, triagem, buscas, exportação e integração com o ClickUp.

---

Feito por [Diego Rosales](https://github.com/Djegao) para a Workshopee.
