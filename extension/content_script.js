// Content script: apenas lê o DOM já renderizado do perfil e insere texto no campo de
// mensagem quando o painel lateral pede. Não desenha interface, não clica em nada e
// não tem acesso às credenciais.
//
// A leitura evita depender de nomes de classe (o LinkedIn os altera e às vezes usa
// nomes gerados): parte do nome, pega o primeiro texto relevante depois dele como
// cargo e procura links de /company/ para a empresa. Os campos seguem editáveis no
// painel, então uma falha aqui nunca impede o uso.

(() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
  const rootEl = () => document.querySelector('main') || document.body;

  const nomeDoTitulo = () =>
    clean(document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*[|\-–]\s*LinkedIn.*$/i, ''));

  // Elemento que contém o nome: o h1 quando existe; senão, o elemento cujo texto é o nome.
  function findAnchor(name) {
    const root = rootEl();
    const h1 = root.querySelector('h1');
    if (h1 && clean(h1.textContent)) return h1;
    if (!name) return null;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      const el = w.currentNode.parentElement;
      if (el && clean(w.currentNode.textContent) === name && !el.closest('nav, header, script, style')) return el;
    }
    return null;
  }

  // Textos (em ordem de leitura) que aparecem depois do elemento âncora.
  function textsAfter(anchor, root, limit) {
    const out = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (w.nextNode() && out.length < limit) {
      const n = w.currentNode;
      if (anchor.contains(n) || !(anchor.compareDocumentPosition(n) & FOLLOWING)) continue;
      const text = clean(n.textContent);
      if (text && !n.parentElement?.closest('script, style')) out.push({ node: n, text });
    }
    return out;
  }

  // Grau de conexão ("· 1º"), pronomes, separadores e rótulos que não são o cargo.
  const RUIDO = [
    /^[·•|\s]*$/,
    /^[·•\s]*[123]\s*(º|°|st|nd|rd|\.º)?[·•\s]*$/i,
    /^\(?\s*(ele|ela|elu|he|she|they)\s*\/\s*\w+\s*\)?$/i,
    /^(verificad[oa]|verified|premium)\b/i,
  ];
  const ehRuido = (t) => t.length < 3 || RUIDO.some((re) => re.test(t));

  function nomeDoLink(a) {
    const raw = clean(a.textContent) || clean(a.getAttribute('aria-label')) || clean(a.querySelector('img')?.alt);
    return raw
      .replace(/^(Current company|Empresa atual)\s*:\s*/i, '')
      .replace(/^Logotipo d[aeo]s?\s+/i, '')
      .replace(/\s+logo$/i, '')
      .slice(0, 120)
      .trim();
  }

  function companyFromLabel() {
    const label = document
      .querySelector('[aria-label*="Current company" i], [aria-label*="Empresa atual" i]')
      ?.getAttribute('aria-label');
    if (!label) return '';
    const m = label.match(/:\s*(.+?)\.\s+(?:Click|Clique)/i) || label.match(/:\s*([^.]+)/);
    return m ? clean(m[1]) : '';
  }

  // Primeiro link de empresa depois do nome, dentro do mesmo bloco do cartão de topo.
  // Devolve nome e URL (a URL alimenta a leitura da página da empresa no painel Rapport).
  function companyFromLinks(anchor, root) {
    const scopes = [anchor?.closest('section'), root].filter(Boolean);
    for (const scope of scopes) {
      for (const a of scope.querySelectorAll('a[href*="/company/"]')) {
        if (anchor && !(anchor.compareDocumentPosition(a) & FOLLOWING)) continue;
        const n = nomeDoLink(a);
        if (n) return { name: n, url: a.href };
      }
    }
    return { name: '', url: '' };
  }

  // "Diretor na Acme | Palestrante" → Acme. Só o primeiro trecho antes de "|", e só
  // "na/no/at/@": "em" e "-" geram falsos positivos ("Analista em RH").
  function companyFromHeadline(title) {
    const m = title.split('|')[0].match(/\s(?:na|no|at|@)\s+(.+)$/i);
    return m ? clean(m[1]) : '';
  }

  function readProfile() {
    const root = rootEl();
    const h1 = root.querySelector('h1');
    const name = clean(h1?.textContent) || nomeDoTitulo();
    const anchor = findAnchor(name);

    let title = clean(root.querySelector('.text-body-medium.break-words')?.textContent);
    if (!title && anchor) {
      title = textsAfter(anchor, root, 40).find((t) => !ehRuido(t.text) && t.text !== name)?.text ?? '';
    }
    const labelCompany = companyFromLabel();
    const linkCompany = companyFromLinks(anchor, root);
    const company = labelCompany || linkCompany.name || companyFromHeadline(title);
    return { name, title, company, companyUrl: linkCompany.url || '' };
  }

  // Leitura crua da página da empresa (aberta em segundo plano pelo painel
  // Rapport): sem parser estrutural dedicado — páginas de empresa variam muito
  // e o objetivo aqui é só dar contexto textual ao Opus, não extrair campos.
  function readCompany() {
    const root = rootEl();
    return clean(root.innerText).slice(0, 6000);
  }

  // Diagnóstico para ajustar a leitura quando o layout do LinkedIn mudar.
  // Só estrutura e trechos curtos de texto; o usuário decide se cola em algum lugar.
  function debugDump() {
    const root = rootEl();
    const name = clean(root.querySelector('h1')?.textContent) || nomeDoTitulo();
    const anchor = findAnchor(name);
    const tag = (el) =>
      el
        ? `<${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? ` class="${el.className.slice(0, 60)}"` : ''}>`
        : '(nenhum)';
    const lines = [
      `url: ${location.pathname}`,
      `main: ${!!document.querySelector('main')} · h1: ${!!root.querySelector('h1')} · title: ${document.title.slice(0, 60)}`,
      `nome lido: ${name.slice(0, 60)}`,
      `âncora: ${tag(anchor)}`,
      `leitura: ${JSON.stringify(readProfile())}`,
      '--- textos depois do nome (tag pai | texto) ---',
    ];
    if (anchor) {
      for (const { node, text } of textsAfter(anchor, root, 30)) {
        lines.push(`${tag(node.parentElement)} | ${text.slice(0, 70)}`);
      }
    }
    lines.push('--- links de empresa/escola e rótulos ---');
    for (const a of [...root.querySelectorAll('a[href*="/company/"], a[href*="/school/"]')].slice(0, 6)) {
      const href = (a.getAttribute('href') || '').replace(/^https?:\/\/[^/]+/, '').slice(0, 40);
      lines.push(`${href} | aria="${clean(a.getAttribute('aria-label')).slice(0, 60)}" | txt="${clean(a.textContent).slice(0, 60)}" | img="${clean(a.querySelector('img')?.alt).slice(0, 40)}"`);
    }
    for (const el of [...document.querySelectorAll('[aria-label*="company" i], [aria-label*="empresa" i]')].slice(0, 4)) {
      lines.push(`${tag(el)} aria="${clean(el.getAttribute('aria-label')).slice(0, 80)}"`);
    }
    return lines.join('\n');
  }

  // Lê um card de resultado de busca (link "a[href*='/in/']" + texto estrutural
  // depois dele, mesma lógica de readProfile — sem depender de classes CSS).
  // Padrão observado: nome, grau de conexão, cargo, localização, "Atual: <cargo>
  // na <empresa>", conexões em comum. ehRuido() já filtra o grau de conexão.
  function readCard(anchor) {
    let url;
    try {
      url = new URL(anchor.getAttribute('href'), location.href).href;
    } catch {
      return null;
    }
    if (!/\/in\/[^/?#]+/i.test(url)) return null;
    const card = anchor.closest('li') || anchor.parentElement;
    if (!card) return null;

    const name = clean(anchor.textContent);
    if (!name) return null;
    const texts = textsAfter(anchor, card, 60)
      .map((t) => t.text)
      .filter((t) => !ehRuido(t) && t !== name);

    const atualIdx = texts.findIndex((t) => /^Atual:/i.test(t));
    const before = atualIdx === -1 ? texts : texts.slice(0, atualIdx);
    const title = before[0] || '';
    const company = atualIdx === -1 ? '' : clean(texts[atualIdx].replace(/^Atual:\s*/i, '').split(/\sna\s/i).slice(-1)[0]);
    return { url, name, title, company };
  }

  const profileSlug = (href) => {
    try {
      const m = new URL(href, location.href).pathname.match(/^\/in\/([^/]+)/i);
      return m ? decodeURIComponent(m[1]).toLowerCase() : null;
    } catch {
      return null;
    }
  };

  // "Atual: CEO & Founder | RUBCRED na RubCred | Plataforma…" → "RubCred".
  function companyFromAtual(text) {
    const parts = text.replace(/^(Atual|Current)\s*:\s*/i, '').split(/\s(?:na|no|at)\s/i);
    if (parts.length < 2) return '';
    return clean(parts[parts.length - 1].split('|')[0]).replace(/…$/, '').trim();
  }

  // Layout atual (2026-09): o card inteiro é um <a href="/in/slug">, que contém
  // outro link para o mesmo perfil só no nome. Dentro do card, parágrafos em
  // ordem: nome + grau, headline, localização, "Atual: … na Empresa",
  // conexões em comum (com links de OUTRAS pessoas) e site pessoal.
  function wrappingCards() {
    return [...document.querySelectorAll('main a[href*="/in/"]')].filter((a) => {
      const slug = profileSlug(a.getAttribute('href'));
      return slug && [...a.querySelectorAll('a[href*="/in/"]')].some((i) => profileSlug(i.getAttribute('href')) === slug);
    });
  }

  function readWrappingCard(card) {
    const slug = profileSlug(card.getAttribute('href'));
    const nameLink = [...card.querySelectorAll('a[href*="/in/"]')].find((a) => profileSlug(a.getAttribute('href')) === slug);
    const name = clean(nameLink?.textContent);
    if (!name) return null;
    const ps = [...card.querySelectorAll('p')];
    const after = ps.slice(ps.indexOf(nameLink.closest('p')) + 1).map((p) => ({ p, t: clean(p.textContent) })).filter((x) => x.t);
    const atual = after.find((x) => /^(Atual|Current)\s*:/i.test(x.t))?.t ?? '';
    const plain = after.filter((x) => !/^(Atual|Current)\s*:/i.test(x.t) && !x.p.querySelector('a'));
    const title = plain[0]?.t ?? '';
    return { url: card.href, name, title, company: companyFromAtual(atual) || companyFromHeadline(title) };
  }

  // Cards visíveis de uma página de resultados de busca de pessoas. Só o que já
  // está renderizado na tela — sem paginação nem scroll automático.
  function readSearchResults() {
    const cards = wrappingCards();
    if (cards.length) return cards.map(readWrappingCard).filter(Boolean);
    return readSearchResultsLegacy();
  }

  // Layout anterior (link só no nome, card em <li>), mantido como plano B.
  function readSearchResultsLegacy() {
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll('a[href*="/in/"]')) {
      const card = a.closest('li') || a.parentElement;
      if (!card || seen.has(card)) continue;
      seen.add(card);
      const r = readCard(a);
      if (r) out.push(r);
    }
    return out;
  }

  // Coloca o texto no campo aberto (nota de convite ou caixa de mensagem). O envio é sempre manual.
  function insertIntoField(text) {
    const field = document.querySelector(
      'textarea[name="message"], textarea#custom-message, .msg-form__contenteditable[contenteditable="true"]',
    );
    if (!field) return false;
    field.focus();
    if (field.tagName === 'TEXTAREA') {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      document.execCommand('selectAll');
      document.execCommand('insertText', false, text);
    }
    return true;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'profile:read') {
      sendResponse({ ok: true, url: location.href, ...readProfile() });
    } else if (msg?.type === 'profile:debug') {
      sendResponse({ ok: true, text: debugDump() });
    } else if (msg?.type === 'field:insert') {
      sendResponse({ ok: insertIntoField(String(msg.text ?? '')) });
    } else if (msg?.type === 'search:read') {
      sendResponse({ ok: true, results: readSearchResults() });
    } else if (msg?.type === 'company:read') {
      sendResponse({ ok: true, text: readCompany() });
    }
  });
})();
