/**
 * Everything that knows what ChatGPT's page looks like.
 *
 * This is the only file that will break when ChatGPT changes, which is why it is the
 * only file allowed to contain a selector. Every function returns a safe empty value
 * instead of throwing, so a redesign degrades the companion to "records nothing new"
 * rather than breaking the page the user is working in.
 *
 * Anchors used, in order of how directly the live page exposes them:
 *   · turn/message data-* attributes when present (data-turn-id, data-message-id,
 *     data-message-author-role, data-interrupted, data-testid)
 *   · `.markdown` for assistant prose when the current renderer supplies no assistant
 *     data-message-id; progress markdown under data-interrupted is excluded
 *   · the id #prompt-textarea on the composer, and the send/stop/dictation buttons beside
 *     it, which is where our own composer control is anchored
 *   · one structural tool-message class substring, plus a display-contents row shape that
 *     is confirmed structurally (short header line, no prose) before it is believed
 *
 * None of these are a public ChatGPT API. In the live 2026-08-15 page one logical
 * assistant request can also be split into several sections sharing data-turn-id, so
 * turns are grouped before messages, progress or tool blocks are counted. Hashed
 * CSS-module class names are never matched because they are intentionally ephemeral.
 */

var CLF_DOM = (() => {
  // @ehkogh/#318: an alternate exchange contains both roles. Keep the native
  // structure intact; the MAIN reader supplies exact message ids on its slots.
  const LEGACY_TURN = 'section[data-testid^="conversation-turn"]';
  const SHELL_TURN = ':is([data-app-shell-main-surface], [data-app-shell-focus-area="main"]) [data-thread-find-target="conversation"] [data-turn-key]';
  const SHELL_UNIT = '[data-content-search-unit-key]';
  // September 2026 search-unit rollout: the user/assistant rows are direct children of a
  // data-turn-key container rather than section[data-testid] or data-content-search units.
  const SEARCH_TURN = '[data-chatgpt-search-unit-key]';
  const TURN = `${LEGACY_TURN}, ${SHELL_TURN}, ${SEARCH_TURN}`;
  const PICKER = '[data-testid="composer-intelligence-picker-content"], [data-model-picker-view]';
  // ChatGPT has used both shapes in the live renderer: the older tool-message span
  // and, as of 2026-08-15, a display-contents row wrapping the visible tool label.
  // Keep both explicit structural anchors; hashed CSS-module names remain off limits.
  const TOOL_LEGACY = 'span[class*="tool-message"]';
  const STATUS_V5 = 'div:has(> [data-testid="cot-v5-tool-icon-pile"])';
  const TOOL = `${TOOL_LEGACY}, div.pointer-events-none.contents, ${STATUS_V5}`;
  // MAIN-world scan stamps only a row whose own message group proves api_tool.
  // A translated label or a generic built-in tool button never establishes identity.
  const CONNECTOR = '[data-clf-fiber]';
  const STOP =
    'button[data-testid="stop-button"], button[data-testid="composer-stop-button"], ' +
    'button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label="Stop answering"]';
  /**
   * ChatGPT's current composer (measured on a Russian page, #2631) marks its Send control with
   * `data-composer-primary-action` and `type="submit"`, on a form without `data-chatgpt-composer`
   * and with a translated label. Neither the label nor the form mark is needed: the control is
   * identified by what it is. `sendControls` keeps Stop out of it, and voice is `type="button"`.
   */
  const SEND_PRIMARY = 'form button[type="submit"][data-composer-primary-action]';
  const SEND = 'button[data-testid="send-button"], form button[aria-label^="Send" i], form[data-chatgpt-composer] button[type="submit"], ' +
    SEND_PRIMARY;
  /** The composer's own trailing controls, where the send and dictation buttons live. */
  const TRAILING =
    '[data-testid="composer-trailing-actions"], [data-testid="composer-footer-actions"], ' +
    '[class~="[grid-area:trailing]"]';
  const SPEECH =
    'button[data-testid="composer-speech-button"], button[data-testid="composer-dictate-button"], ' +
    'button[aria-label^="Dictate" i], button[aria-label^="Voice" i], ' +
    'button[aria-label="Start dictation" i], button[aria-label="Start Voice" i]';
  /**
   * The provider's name for a sprite glyph, from a `<use>` reference: the part after `#`, without
   * the `codex-icon-` prefix the ids gained on 2026-11-02 (`#codex-icon-microphone-light-20`). Read
   * both ways, so neither the old nor the new sprite sheet loses the anchors built on them.
   */
  const spriteName = use => {
    const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
    const hash = href.lastIndexOf('#');
    return hash < 0 ? '' : href.slice(hash + 1).replace(/^codex-icon-/, '');
  };
  const safe = (fn, fallback) => {
    try {
      const value = fn();
      return value === undefined || value === null ? fallback : value;
    } catch {
      return fallback;
    }
  };

  const text = (node, cap = 256_000) =>
    node ? (node.textContent || '').replace(/ /g, ' ').trim().slice(0, cap) : '';

  // A ChatGPT app mention renders as an inline chip (#861). It is how a message attached the app,
  // not what its author wrote, so readers comparing authored text never count it.
  const APP_MENTION_CHIP = '[data-prompt-link-href^="app://"], [app-mention-path]';
  /**
   * Nodes ChatGPT puts inside the editor that are not prompt text (#1792). A URL turned into a
   * rich-link preview carries its own <style>; its CSS is part of `textContent`, so an untouched
   * prompt read as changed and Compact & Resume never sent its handoff. Literal "<style>" typed into
   * a prompt is text, not an element, and stays.
   */
  const NOT_PROMPT = 'style, script, noscript, template';
  /** The editor's text as written: everything but those nodes. The common case reads it directly. */
  const editorText = (node) => {
    if (!node || node.matches?.(NOT_PROMPT)) return '';
    if (!node.querySelector?.(NOT_PROMPT) || typeof node.cloneNode !== 'function') return node.textContent ?? '';
    const clone = node.cloneNode(true);
    for (const injected of clone.querySelectorAll(NOT_PROMPT)) injected.remove();
    return clone.textContent ?? '';
  };
  /**
   * The editor's text with its line breaks (#2074): each paragraph its own line, and a <br> a line
   * break, which textContent drops. Only for comparisons that must see lines; composerText stays as is.
   */
  const editorLines = (node) => {
    if (!node || node.matches?.(NOT_PROMPT) || typeof node.cloneNode !== 'function') return editorText(node);
    const clone = node.cloneNode(true);
    for (const injected of clone.querySelectorAll(NOT_PROMPT)) injected.remove();
    for (const br of clone.querySelectorAll('br')) br.replaceWith('\n');
    const blocks = [...clone.children].some(child => /^(P|DIV|LI|PRE|BLOCKQUOTE|H[1-6])$/.test(child.tagName));
    return blocks ? [...clone.childNodes].map(child => child.textContent ?? '').join('\n') : clone.textContent ?? '';
  };
  const authoredText = (node) => {
    if (!node?.querySelector?.(APP_MENTION_CHIP) || typeof node.cloneNode !== 'function') return text(node);
    const clone = node.cloneNode(true);
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
    return text(clone);
  };
  /**
   * The composer's raw text without app mention chips (#900). A send receipt is compared with the
   * message ChatGPT renders, which readers take without its chip; capturing the chip made the two
   * differ and the first question of a mentioned send never opened its turn.
   */
  const composerAuthoredText = () => {
    const box = composer();
    if (!box?.querySelector?.(APP_MENTION_CHIP) || typeof box.cloneNode !== 'function') return editorText(box);
    const clone = box.cloneNode(true);
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
    return editorText(clone);
  };

  function searchUnitRole(node) {
    const key = node?.getAttribute?.('data-chatgpt-search-unit-key') ||
      node?.getAttribute?.('data-content-search-unit-key') || '';
    return /:(user|assistant)$/.exec(key)?.[1] || '';
  }

  // Wire framing matches shared/user-prompt.ts; neither reader changes provider text.
  const promptContinuation = value => /^\[\[CLF-(?:HANDOFF|RESUME):[A-Za-z0-9_-]{16,64}\]\]\n\n/.exec(value)?.[0] ?? '';
  // The composer treats what it is given as Markdown source and escapes it on readback: a
  // backslash before ASCII punctuation, and one before a newline for a hard line break. The
  // frame is punctuation and newlines almost entirely, so an escaped readback matches none of
  // it — and the declared length stops matching too, because escaping adds characters. Read
  // exactly first, as everywhere else; only a frame that cannot be read as sent is read as one
  // the page escaped. It also writes an indented line's first space as `&#x20;` (#821).
  // Keep in sync with asTyped() in shared/user-prompt.ts.
  const promptAsTyped = value => value.replace(/\\\n/g, '\n').replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/(^|\n)&#x20;/g, '$1 ');
  function readPromptFrame(value) {
    const identity = promptContinuation(value);
    const header = /^\[\[COS_CONTEXT:(\d{1,6})\]\]\n/.exec(value.slice(identity.length));
    if (!header) return null;
    const end = identity.length + header[0].length + Number(header[1]);
    const boundary = '\n[[/COS_CONTEXT]]\n\n';
    return value.startsWith(boundary, end) ? identity + value.slice(end + boundary.length) : null;
  }
  function userPromptText(value) {
    value = value.replace(/\r\n?/g, '\n');
    const exact = readPromptFrame(value);
    if (exact !== null) return exact;
    const typed = promptAsTyped(value);
    return typed === value ? null : readPromptFrame(typed);
  }
  function presentUserPrompts(readUserText) {
    return safe(() => {
      for (const raw of document.querySelectorAll(`[data-message-author-role="user"] :is(.whitespace-pre-wrap, .markdown):not([data-clf-user-text]), ${SHELL_TURN} [data-content-search-unit-key$=":user"] [data-user-message-bubble] .whitespace-pre-wrap:not([data-clf-user-text])`)) {
        // Both native renderers can consume Markdown bytes. Parse the same
        // exact-id source used by receipts/recording, never reconstructed HTML.
        const classic = raw.closest('[data-message-author-role="user"]');
        const holder = classic || raw.closest(SHELL_UNIT), id = messageIdOf(holder);
        const source = !classic && (!id || !readUserText) ? null : readUserText ? readUserText({ role: 'user', id,
          node: classic ? raw.closest(TURN) : holder, text: messageText(holder, 'user') }) : raw.textContent;
        // The native editor can prepend a blank paragraph to the exact provider
        // source. Ignore that outer whitespace only for display; the frame's
        // internal length/boundary and all receipt/recording bytes stay exact.
        const authored = typeof source === 'string' ? userPromptText(source.trimStart()) : null;
        let display = raw.nextElementSibling?.matches('[data-clf-user-text]') ? raw.nextElementSibling : null;
        if (authored === null) {
          raw.removeAttribute('data-clf-prompt-hidden'); display?.remove(); continue;
        }
        if (!display) {
          display = document.createElement('div');
          display.setAttribute('data-clf-user-text', '');
          display.className = 'whitespace-pre-wrap';
          display.dir = 'auto';
          raw.after(display);
        }
        if (display.textContent !== authored) display.textContent = authored;
        if (!raw.hasAttribute('data-clf-prompt-hidden')) raw.setAttribute('data-clf-prompt-hidden', '');
      }
    });
  }

  /**
   * Visible page text with every CLF-owned surface removed first.
   *
   * The synthetic stream is mounted inside an assistant turn. On the live page ChatGPT's
   * reasoning container can later expand/reparent around that mount, so reading the outer
   * container's textContent naively feeds our own rendered transcript back into the recorder.
   * That is the exact loop that produced twenty copies of the same assistant update. Clone
   * and strip our nodes before extracting page text. Unknown/fake DOMs fall back safely.
   */
  const OWN_SURFACES = '.clf-stream, .clf-stage, .clf-composer, .clf-boot, [data-clf-user-text]';
  // ChatGPT's tool approval card, as of 2026-10-06. See approvalWaiting().
  const APPROVAL_CARD = '[data-codex-approval-surface="true"]';

  /**
   * Removes this extension's own rendered surfaces from a clone, in place.
   *
   * Every read of assistant DOM has to do this, not just pageText: our stream is mounted
   * inside the turn, so anything that reads the turn and feeds the result back into the
   * stream compounds on each repaint — one copy, then two, then three.
   */
  function stripOwn(clone) {
    if (!clone || typeof clone.querySelectorAll !== 'function') return clone;
    for (const own of clone.querySelectorAll(OWN_SURFACES)) own.remove();
    return clone;
  }

  function pageText(node, cap = 256_000) {
    return safe(() => {
      if (!node) return '';
      if (typeof node.cloneNode !== 'function') return text(node, cap);
      return text(stripOwn(node.cloneNode(true)), cap);
    }, '');
  }

  /** How an accessible page hides a live region from sight while keeping it announced. */
  const SCREEN_READER_ONLY = '.sr-only, .visually-hidden, [data-testid="visually-hidden"]';
  // Both native renderers use one of these shapes for authored assistant prose.
  // Keep message extraction and Retry-card exclusion on the same selector contract.
  const AUTHORED_ASSISTANT_PROSE = '.markdown, [data-markdown-text-style="assistant-message"]';

  function authoredAssistantProse(node) {
    return [...node.querySelectorAll(AUTHORED_ASSISTANT_PROSE)]
      .filter(part => !(part.closest && part.closest('[data-interrupted]')))
      .filter(part => !(part.closest && part.closest(TOOL)));
  }

  /**
   * Whether a node is rendered for a person to read, rather than only announced.
   *
   * The one thing this separates is a visible banner from a screen-reader-only live region.
   * Both are `role="alert"`; only one of them is an error the user saw.
   *
   * Two independent signals, because either alone is brittle: the conventional hiding class,
   * and a box clipped to the couple of pixels that hiding leaves behind.
   *
   * Anything else counts as displayed, including a box of zero size — that is what a DOM
   * with no layout engine reports for every node, and a DOM that cannot answer must not be
   * able to delete evidence of a real transport failure. The turn-outcome check reads this
   * same list, and silently losing an error there turns a failed turn into a completed one.
   */
  function displayed(node) {
    return safe(() => {
      if (!node) return true;
      if (typeof node.closest === 'function' && node.closest(SCREEN_READER_ONLY)) return false;
      if (typeof node.getBoundingClientRect !== 'function') return true;
      const rect = node.getBoundingClientRect();
      if (!rect) return true;
      const clipped = (size) => size > 0 && size <= 8;
      return !(clipped(rect.width) || clipped(rect.height));
    }, true);
  }
  /**
   * ChatGPT sometimes renders transport failures inside the same `.markdown` shape as
   * a final assistant answer. Treating "Message delivery timed out … Retry" as model
   * prose makes a broken/reloaded turn look completed. role=alert remains the primary
   * signal; these are narrow fallbacks for failure copy observed on the live site.
   */
  /**
   * Authored message text, without ChatGPT's controls around it.
   *
   * Reading the whole `[data-message-id].textContent` also captures UI chrome. The live
   * page reproduced stored messages ending `Show moreShow less`, which polluted session
   * history and compaction. Prefer ChatGPT's content subtrees; strip controls only as a
   * fallback for an unfamiliar renderer shape.
   */
  function messageText(node, role) {
    return safe(() => {
      if (!node) return '';
      if (role === 'user') {
        // Only blocks that nothing else here already contains. `querySelectorAll` also
        // returns a match nested inside an earlier match, and `text()` reads a whole
        // subtree, so an inner block was read twice: once as part of its container and
        // once on its own. The recorded message then carried that passage twice, and every
        // reader comparing authored text against what was submitted saw a message longer
        // than the one it sent. `node` itself never counts as a container: the query cannot
        // return it, and treating it as one would empty this preferred path.
        const parts = [...node.querySelectorAll('.whitespace-pre-wrap')]
          .filter((part) => {
            const outer = part.parentElement && part.parentElement.closest &&
              part.parentElement.closest('.whitespace-pre-wrap');
            return !outer || outer === node || !(node.contains && node.contains(outer));
          })
          .filter(part => !part.hasAttribute?.('data-clf-user-text'))
          .map((part) => authoredText(part))
          .filter(Boolean);
        if (parts.length > 0) return parts.join('\n');
      }
      if (role === 'assistant') {
        const parts = authoredAssistantProse(node)
          .map((part) => text(part))
          .filter(Boolean);
        if (parts.length > 0) return parts.join('\n\n');
      }
      // Structural test fakes and a future partial DOM shim may not implement cloneNode.
      // The live browser always does, but falling back to the node's own text is safer than
      // turning an otherwise valid authored message into an empty string. Real ChatGPT
      // still takes the clone/remove path, which is what strips Show more / Show less.
      if (typeof node.cloneNode !== 'function') return role === 'assistant' ? '' : text(node);
      const clone = node.cloneNode(true);
      // Our own surfaces first, and this is not defensive tidying. A live assistant
      // container with no authored `.markdown` fell through to here and returned the whole
      // node — which contains the stream this extension drew into that very turn. The
      // recorder stored `▣Listed open windows … ›_Ran …` as the assistant's final answer.
      // Anything that reads a turn and feeds the result back into the stream compounds on
      // every repaint, so the strip has to happen before any fallback, not only in
      // pageText().
      stripOwn(clone);
      for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
      for (const control of clone.querySelectorAll('button, [role="button"], [data-testid*="copy"], [data-testid*="feedback"], [data-testid="assistant-message-reaction"]')) {
        control.remove();
      }
      // Everything the preferred path above excludes, excluded here too — otherwise the
      // fallback is not a fallback, it is a different and much laxer rule that fires
      // exactly when the strict one found nothing.
      //
      // Tool rows are ChatGPT's chrome, not its prose, and are reported separately as
      // page_tool activity; reading them here turned one answer into a transcript of its
      // own tool labels. Commentary is not the answer either: a turn that narrated its
      // work and then produced no prose would otherwise have its narration promoted to
      // `final: true`, which is what closes a turn and what a recovery later trusts.
      //
      // Nothing authored left is the honest record. An assistant final is the one thing a
      // reader takes as "what it said", so absence beats a plausible-looking invention.
      if (role === 'assistant') {
        for (const row of clone.querySelectorAll(TOOL)) row.remove();
        for (const commentary of clone.querySelectorAll('[data-interrupted]')) commentary.remove();
      }
      return text(clone);
    }, '');
  }

  /**
   * What ChatGPT itself has put into a section, as a value comparable with a later reading.
   *
   * Deliberately not `textContent`. content.js uses "this section's text changed since the
   * baseline" as evidence that the generation now running is writing into it — and this
   * extension rewrites the visible label of tool rows *inside assistant sections* as steps
   * land (`applyLabel`, `applyPageLabel`). Raw text therefore changes in sections ChatGPT
   * has not touched, and our own relabel of an old row was enough to bind a finished
   * section to the new generation and file this turn's work under the previous answer.
   *
   * So it is built only from signals this extension does not write: authored prose, and how
   * many tool rows the page is showing. A relabel moves neither. New prose or a new row
   * moves one, which is precisely the page-authored activity the caller is asking about.
   */
  function sectionSignature(node) {
    return safe(() => {
      if (!node || typeof node.querySelectorAll !== 'function') return '0|0|';
      // Structural, so it survives a relabel: this extension rewrites what a row *says*,
      // never how many there are. A row appearing is page activity; "Inspecting" becoming
      // "Inspected" is ours.
      const rows = [...node.querySelectorAll(TOOL)].filter(
        (row) => !(row.closest && row.closest(OWN_SURFACES))
      ).length;
      let authored = '';
      if (typeof node.cloneNode === 'function') {
        // Everything ChatGPT put here, with the two things this extension writes taken out:
        // its own surfaces, and the tool rows whose labels it rewrites. Commentary counts —
        // it is usually the *first* thing a new generation writes, and a signature made of
        // final prose and rows alone stayed identical through the whole commentary phase,
        // so a generation writing into an already-mounted section could not be recognised
        // and its visible commentary was never recorded at all.
        const clone = stripOwn(node.cloneNode(true));
        for (const row of clone.querySelectorAll(TOOL)) row.remove();
        authored = text(clone);
      } else {
        authored = [...node.querySelectorAll('.markdown')]
          .filter((part) => !(part.closest && (part.closest(TOOL) || part.closest(OWN_SURFACES))))
          .map((part) => text(part))
          .join('\n');
      }
      return `${rows}|${authored.length}|${authored.slice(-96)}`;
    }, '0|0|');
  }

  // The newer shell's wording, measured live after failed stream recovery: "A network error
  // occurred. Please check your connection and try again.", "Resume stream unavailable", and
  // "Stream cache expired" (2026-10-05).
  function turkishTransportFailure(value) {
    const line = String(value || '').replace(/\s+/g, ' ').trim();
    return /^mesaj akışında hata oluştu\.?$/.test(line.normalize('NFKC').toLocaleLowerCase('tr-TR'));
  }

  function transportFailure(value, surface = 'authored') {
    const line = String(value || '').replace(/\s+/g, ' ').trim();
    // The same failures on a pt-BR account, as measured 2026-10-12 (a send that never reached the
    // model, and its dropped answer). Only observed wording; other languages stay unrecognised.
    if (/^(?:a entrega da mensagem atingiu o tempo limite(?:\. tente novamente\.?)?|conexão interrompida\.? aguardando a resposta completa\.?)(?: tentar novamente)?$/i.test(line)) return true;
    // The same two on a German account, as measured 2026-10-14 after a long answer's stream broke.
    if (/^(?:zeitüberschreitung bei der übermittlung der nachricht(?:\. bitte versuche es erneut\.?)?|verbindung unterbrochen\.? warten auf die vollständige antwort\.?)(?: erneut versuchen)?$/i.test(line)) return true;
    // Turkish stream-error notice reported by an operator. Turkish casing maps I/ı
    // differently from default Unicode lowercasing; normalize the whole line first
    // while keeping the exact wording separate from account-change/access-limit notices.
    // This exact Turkish sentence is also ordinary assistant prose (for example, a
    // translation request). Only classify it when read from a provider notice surface.
    if (surface === 'provider-notice' && turkishTransportFailure(line)) return true;
    return /^(?:message delivery timed out(?:\. please try again\.?)?|connection interrupted\.? waiting for the complete answer\.?|chatgpt stream recovery polling timed out\.?|stream cache expired\.?|unknown error occurred\.?|there was an error generating (?:a|the) response\.?|error in message stream\.?|network error\.?|a network error occurred\.?(?: please check your connection and try again\.?)?|resume stream unavailable\.?|something went wrong\.?|something went wrong while generating the response(?:\. if this issue persists please contact us through our help center at help\.openai\.com\.?)?\.?)(?: retry)?$/i.test(line);
  }

  /**
   * A visible transport-failure card whose wrapper carries no alert role.
   *
   * The live 2026-09-03 renderer put the full help-center failure beside an exact Retry
   * button, outside assistant markdown and without `role="alert"`. The accessible live
   * region announced unrelated toast text instead, so the real failure never reached the
   * session and recovery waited for the two-minute silence fallback. Start from the page's
   * semantic control and climb only to the nearest whole recognised notice; never search
   * arbitrary page prose for error wording.
   */
  function retryFailure(button) {
    return safe(() => {
      // Exclude navigation/composer controls before rendered-text reads on each recorder tick.
      // An exact English Retry keeps its earlier reach: its card was never tied to one region.
      const quick = (button.textContent || '').replace(/\s+/g, ' ').trim();
      if (!/^retry$/i.test(quick) && button.closest('nav, aside, header, form, [role="navigation"], [role="menu"]')) return null;
      const label = (button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim();
      // A transport card can keep its English message while localizing its button; this was
      // observed with "Reintentar". The label cannot be the anchor. Another language's
      // button counts only as the single labelled control that ends a notice whose
      // remaining text is, whole, a known transport failure; the wording check still decides.
      const english = /^retry$/i.test(label);
      if (!label || !displayed(button)) return null;
      if (!english && button.closest(`${OWN_SURFACES}, .markdown, [data-message-author-role], [hidden], [inert]`)) return null;
      const authoredMarkdownHasNotice = (candidate, notice) => authoredAssistantProse(candidate).some(prose =>
        (prose.innerText || prose.textContent || '').replace(/\s+/g, ' ').trim() === notice);
      let node = button.parentElement;
      for (let up = 0; node && up < 8 && node !== document.body; up++, node = node.parentElement) {
        if (node.closest && node.closest(OWN_SURFACES)) return null;
        const content = node.textContent || '';
        if (content.length >= 500) return null;
        const value = (node.innerText || content).replace(/\s+/g, ' ').trim();
        if (value.length >= 500) return null;
        if (!displayed(node)) continue;
        if (english) {
          if (transportFailure(value, 'provider-notice')) return { text: value, node };
          // The generic English matcher has always accepted its own Retry suffix. Turkish is
          // exact, so strip this English control label before trying only that new wording.
          const notice = value.endsWith(label) ? value.slice(0, -label.length).trim() : '';
          if (notice && !authoredMarkdownHasNotice(node, notice) && turkishTransportFailure(notice)) return { text: notice, node };
          continue;
        }
        if (!value.endsWith(label) || [...node.querySelectorAll('button')].filter(displayed).length !== 1) continue;
        const notice = value.slice(0, -label.length).trim();
        if (notice && !authoredMarkdownHasNotice(node, notice) && transportFailure(notice, 'provider-notice')) return { text: notice, node };
      }
      return null;
    }, null);
  }

  /**
   * The conversation a ChatGPT path names, or null when it names none.
   *
   * A conversation inside a Project is routed as `/g/<project>/c/<id>`, so anchoring at
   * `/c/` recognised only chats at the site root. Everything downstream — the app session,
   * the ownership registry, caller attribution — is keyed on this id, so in a Project the
   * page was never recognised as being on a conversation at all.
   *
   * Deliberately not a loose `/c/<id>` search anywhere in the path: `/share/c/<id>` is a
   * public read-only snapshot of someone's conversation, not a conversation this document
   * can own, record or bind. One optional `/g/<slug>` segment is the whole exception.
   */
  function conversationFromPath(pathname) {
    return safe(() => {
      const match = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})(?:\/|$)/i.exec(String(pathname || ''));
      return match ? match[1] : null;
    }, null);
  }

  /** The conversation this tab is on, or null for a chat that has not been sent yet. */
  function conversationId() {
    return safe(() => conversationFromPath(location.pathname), null);
  }

  /** Human ChatGPT title when one has actually been generated; never conversation identity. */
  function conversationTitle() {
    return safe(() => {
      let value = (document.title || '').trim();
      if (!value) return '';
      value = value.replace(/\s*(?:[-|·]\s*)ChatGPT\s*$/i, '').trim();
      if (!value || /^(?:ChatGPT|New chat)$/i.test(value)) return '';
      // A project chat reads "ChatGPT - <project>" until ChatGPT names the conversation.
      // That is the project, not this chat's title.
      if (/^ChatGPT\s*[-|·–]\s*/i.test(value)) return '';
      return value.slice(0, 200);
    }, '');
  }

  const CHAT_TITLE_LINK = 'a[data-sidebar-item="true"][href], nav a[href], [role="navigation"] a[href], a[aria-current="page"][href]';

  function chatTitleLinkId(link) {
    const url = new URL(link.href, location.href);
    return url.origin === location.origin ? conversationFromPath(url.pathname) : null;
  }

  function chatTitleVisible(node) {
    return node.getClientRects().length > 0 && !node.closest('[hidden],[aria-hidden="true"],[inert]');
  }

  function sidebarLinkTitle(link) {
    if (link.querySelector('input,textarea,[contenteditable="true"]')) return null;
    const label = link.querySelector('[dir="auto"]') ?? link;
    const visibleTitle = label.textContent?.trim();
    const attributeTitle = link.getAttribute('title')?.trim();
    if (visibleTitle && attributeTitle && visibleTitle !== attributeTitle) return null;
    return visibleTitle || attributeTitle || null;
  }

  /** Confirm the current page title against the sidebar link for this exact chat. */
  function confirmedConversationTitle(expected) {
    return safe(() => {
      // The worker already verifies the browser's active tab. An app window covering Chrome
      // can make the document hidden without invalidating its exact navigation links.
      if (conversationId() !== expected) return null;
      const title = conversationTitle();
      if (!title) return null;
      const rows = [...document.querySelectorAll(CHAT_TITLE_LINK)].filter(link =>
        chatTitleLinkId(link) === expected && chatTitleVisible(link));
      if (!rows.length || !rows.every(link => sidebarLinkTitle(link) === title)) return null;
      return title;
    }, null);
  }

  /** undefined for older sidebar markup, null for an ambiguous or inactive marked row. */
  function nativeRenameSidebarLink(expected) {
    const rows = [...document.querySelectorAll('[role="group"][data-sidebar-archive-chatgpt-id]')]
      .filter(row => row.getAttribute('data-sidebar-archive-chatgpt-id') === expected && chatTitleVisible(row));
    if (!rows.length) return undefined;
    if (rows.length !== 1) return null;
    const links = [...rows[0].querySelectorAll('a[href]')].filter(chatTitleVisible);
    return links.length === 1 && links[0].getAttribute('aria-current') === 'page' &&
      chatTitleLinkId(links[0]) === expected ? links[0] : null;
  }

  /** Read the active native row's title even when the tab caption still describes another chat. */
  function nativeConversationTitle(expected) {
    return safe(() => {
      if (conversationId() !== expected) return null;
      const link = nativeRenameSidebarLink(expected);
      if (link === undefined) return confirmedConversationTitle(expected);
      const title = link && sidebarLinkTitle(link);
      return title && title.length <= 200 ? title : null;
    }, null);
  }

  const CHAT_RENAME_LABELS = new Set([
    'rename', 'cambiar nombre', 'cambiar el nombre', 'renombrar', 'umbenennen', 'renommer', '名前を変更', '이름 바꾸기',
    '이름 변경', 'renomear', 'переименовать', 'yeniden adlandır', 'đổi tên', '重命名', '重新命名'
  ]);

  function nativeChatRenameControl(expected, oldTitle) {
    if (nativeConversationTitle(expected) !== oldTitle) return null;
    const nativeLink = nativeRenameSidebarLink(expected);
    const links = nativeLink ? [nativeLink] : document.querySelectorAll(CHAT_TITLE_LINK);
    const eligible = new Map();
    for (const link of links) {
      if (!chatTitleVisible(link) || chatTitleLinkId(link) !== expected) continue;
      // Some sidebars put the options inside the link. Others put it next to the link in
      // the row wrapper, which can also outlive the link when the editor replaces it.
      const rows = new Set([link, link.parentElement, link.parentElement?.parentElement, link.closest('[role="group"]')]);
      for (const row of rows) {
        if (!row || row.matches('nav,[role="navigation"],body')) continue;
        const links = row === link ? [link] : [...row.querySelectorAll('a[href]')].filter(chatTitleVisible);
        if (links.length !== 1 || links[0] !== link) continue;
        const triggers = [...row.querySelectorAll('button[aria-haspopup="menu"],[role="button"][aria-haspopup="menu"],button[data-testid^="history-item-"][data-testid$="-options"]')]
          .filter(button => !button.disabled && button.getAttribute('aria-disabled') !== 'true' &&
            button.getAttribute('aria-expanded') !== 'true' && chatTitleVisible(button));
        if (triggers.length === 1) eligible.set(triggers[0], { trigger: triggers[0], row });
      }
    }
    return eligible.size === 1 ? eligible.values().next().value : null;
  }

  function nativeChatRenameItem(trigger) {
    const menuId = trigger.getAttribute('aria-controls');
    if (!trigger.isConnected) return null;
    const menus = [...document.querySelectorAll('[role="menu"]')].filter(menu =>
      chatTitleVisible(menu) && (menuId && menu.id === menuId ||
        trigger.id && menu.getAttribute('aria-labelledby') === trigger.id));
    if (menus.length !== 1) return null;
    const [menu] = menus;
    const items = [...menu.querySelectorAll('[role="menuitem"]')].filter(item => {
      if (item.closest('[role="menu"]') !== menu || item.getAttribute('aria-disabled') === 'true' ||
          item.disabled || !chatTitleVisible(item)) return false;
      if (item.matches('[data-testid="rename-chat"],[data-testid="rename-chat-menu-item"]')) return true;
      // Some native menus expose no action id. Keep the localized caption fallback limited
      // to the exact row's menu and require a unique match (covered with Spanish captions).
      const label = item.cloneNode(true);
      label.querySelectorAll('[aria-hidden="true"],kbd').forEach(node => node.remove());
      return CHAT_RENAME_LABELS.has(label.textContent.trim().replace(/\s+/g, ' ').toLowerCase());
    });
    return items.length === 1 ? items[0] : null;
  }

  function nativeChatRenameInput(row, expected, oldTitle, previousInputs) {
    if (!row.isConnected || conversationId() !== expected) return null;
    const marked = row.getAttribute('data-sidebar-archive-chatgpt-id');
    if (marked === null ? conversationTitle() !== oldTitle : marked !== expected) return null;
    const inputs = [...row.querySelectorAll('input:not([type]),input[type="text"]')].filter(input =>
      !previousInputs.has(input) && !input.disabled && !input.readOnly && chatTitleVisible(input));
    const active = document.activeElement;
    return inputs.length === 1 && inputs[0].value === oldTitle &&
      (active === inputs[0] || active === document.body || row.contains(active)) ? inputs[0] : null;
  }

  function readRenameAccount(conversation) {
    return new Promise(resolve => {
      const nonce = crypto.randomUUID();
      const finish = proof => {
        clearTimeout(timer);
        window.removeEventListener('message', receive);
        resolve(proof);
      };
      const receive = event => {
        const data = event.data;
        if (event.source !== window || event.origin !== location.origin ||
            data?.source !== 'clf-rename-account-reply' || data.nonce !== nonce) return;
        const key = data.proof?.accountKey;
        if (typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) finish({ accountKey: key });
        else {
          const reason = data.proof?.reason;
          finish({ reason: reason === 'account-mismatch' || reason === 'workspace-chat' ? reason : 'account-unconfirmed' });
        }
      };
      const timer = setTimeout(() => finish({ reason: 'account-unconfirmed' }), 1000);
      window.addEventListener('message', receive);
      window.postMessage({ source: 'clf-rename-account-ask', nonce, conversationId: conversation }, location.origin);
    });
  }

  /**
   * Logical conversation turns, newest last.
   *
   * ChatGPT can render one assistant request as several sibling `section` elements
   * carrying the same data-turn-id. Treating each section as a turn makes a five-call
   * request look like several partial requests, so every one fails content.js's
   * one-block-per-call safety check and the page is left with a wall of "Called tool".
   * Group only consecutive sections that explicitly share role + id. A user question
   * separates responses even when ChatGPT reuses the same page id. Recording and
   * presentation must agree on that boundary; otherwise one final descriptor is joined
   * to both the old and current local generation and loses its completion owner.
   * Id-less sections stay independent because merging those would be a guess.
   */
  /**
   * What this layer has already read out of a section, kept until the section changes.
   *
   * The content script reads the whole transcript once a second, and several times over: the
   * recorder's message scan, the presentation pass per assistant turn, the progress and tool
   * row lookups. Each of those walked every section and took the text of every message on the
   * page again — six to eight full walks a second, on a page that only ever changes in one
   * place. On a 300-turn chat that was most of a second of main thread per second, and the
   * 2026-09-03 prime, over 300k tokens, sat unresponsive for three minutes after every reload.
   *
   * A section's rows, tool blocks and progress boxes are therefore read once and kept on the
   * element. A MutationObserver of our own drops the entry for any section whose subtree or
   * relevant attributes change, and — because a test, or React inside one frame, can mutate
   * and read back before the observer's microtask runs — its pending records are drained
   * synchronously before every cached read. Sections we never see mutate cost nothing after
   * their first read; the one being streamed into is re-read as it grows, as it always was.
   */
  const sectionCache = new WeakMap();
  let cacheObserver = null;
  let cacheObserverFailed = false;
  const CACHE_ATTRIBUTES = [
    'class',
    'data-interrupted',
    'data-message-id',
    'data-message-author-role',
    'data-turn',
    'data-turn-id',
    'data-testid',
    'aria-label', 'data-turn-key', 'data-content-search-turn-key', 'data-content-search-unit-key',
    'data-chatgpt-search-message-ids', 'data-chatgpt-search-unit-key', 'data-chatgpt-selection-message-id',
    'data-clf-fiber-turn', 'data-clf-fiber-message'
  ];

  function invalidateFrom(record) {
    const target = record && record.target;
    if (!target) return;
    const element = target.nodeType === 1 ? target : target.parentElement;
    const section = element && typeof element.closest === 'function' ? element.closest(TURN) : null;
    if (section) sectionCache.delete(section);
    const slot = element?.closest?.(SHELL_UNIT);
    if (slot) sectionCache.delete(slot);
  }

  function ensureCacheObserver() {
    if (cacheObserver) return true;
    if (cacheObserverFailed) return false;
    try {
      if (typeof MutationObserver !== 'function' || !document.body) return false;
      cacheObserver = new MutationObserver((records) => {
        for (const record of records) invalidateFrom(record);
      });
      cacheObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: CACHE_ATTRIBUTES
      });
      return true;
    } catch {
      cacheObserverFailed = true;
      cacheObserver = null;
      return false;
    }
  }

  /** The memo for one section, valid as of now. Null when caching is unavailable. */
  function memoOf(section) {
    if (!section || !ensureCacheObserver()) return null;
    for (const record of cacheObserver.takeRecords()) invalidateFrom(record);
    let memo = sectionCache.get(section);
    if (!memo) {
      memo = { rows: null, parts: null, blocks: null, boxes: null, interrupted: null, answers: null };
      sectionCache.set(section, memo);
    }
    return memo;
  }

  /** The explicit messages of one section: id, the role attribute, text. */
  function sectionRows(section) {
    const memo = memoOf(section);
    if (memo && memo.rows) return memo.rows;
    const rows = [];
    const directHolder = section.matches?.(`[data-message-id], ${SHELL_UNIT}, [data-chatgpt-search-message-ids], [data-chatgpt-selection-message-id]`);
    const holders = [
      ...(directHolder ? [section] : []),
      ...section.querySelectorAll(`[data-message-id], ${SHELL_UNIT}, [data-chatgpt-search-message-ids], [data-chatgpt-selection-message-id]`)
    ];
    const seen = new Set();
    for (const node of holders) {
      const id = messageIdOf(node);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const roleAttr = node.getAttribute('data-message-author-role') || searchUnitRole(node);
      const readable = roleAttr === 'user' || roleAttr === 'assistant';
      rows.push({ id, roleAttr, text: readable ? messageText(node, roleAttr) : null, node });
    }
    if (memo) memo.rows = rows;
    return rows;
  }

  /** The authored markdown blocks of one section, for a turn without explicit messages. */
  function sectionParts(section) {
    const memo = memoOf(section);
    if (memo && memo.parts) return memo.parts;
    const parts = [];
    for (const markdown of section.querySelectorAll('.markdown')) {
      if (markdown.closest && markdown.closest('[data-interrupted]')) continue;
      if (markdown.closest && markdown.closest(TOOL)) continue;
      if (markdown.closest && markdown.closest(OWN_SURFACES)) continue;
      const value = text(markdown);
      if (value && parts[parts.length - 1] !== value) parts.push(value);
    }
    if (memo) memo.parts = parts;
    return parts;
  }

  const shellRole = searchUnitRole;
  /**
   * A shell exchange's identity, preferring the key that is one.
   *
   * `data-content-search-turn-key` is the search index's key, and on the current shell it has
   * degraded to a position: measured on the live page on 2026-09-26, three consecutive exchanges
   * carried `fallback-turn-0`, `fallback-turn-1` and `fallback-turn-2` while their own
   * `data-turn-key` held real UUIDs — the same UUIDs `messages()` reports for those turns' user
   * items. A position is not an identity: it renumbers when history virtualizes or an exchange is
   * inserted, so every join keyed on it silently moves to a different turn.
   *
   * `data-turn-key` is read first for that reason, and the search key stays as the fallback so a
   * shell that supplies a real one there keeps working unchanged.
   */
  function turnIdOf(section) {
    if (!section?.matches?.(SHELL_TURN)) {
      if (section?.matches?.(SEARCH_TURN)) {
        return section.closest?.('[data-turn-key]')?.getAttribute?.('data-turn-key') || messageIdOf(section) || null;
      }
      return section?.getAttribute?.('data-turn-id') || null;
    }
    const key = section.getAttribute('data-turn-key');
    if (key && !/^fallback-turn-\d+$/.test(key)) return key;
    return section.querySelector('[data-content-search-turn-key]')?.getAttribute('data-content-search-turn-key') || null;
  }
  function messageIdOf(node) {
    const explicit = node?.getAttribute?.('data-message-id');
    if (explicit) return explicit;
    const selected = node?.getAttribute?.('data-chatgpt-selection-message-id') ||
      node?.querySelector?.('[data-chatgpt-selection-message-id]')?.getAttribute?.('data-chatgpt-selection-message-id');
    if (selected) return selected;
    const listed = node?.getAttribute?.('data-chatgpt-search-message-ids') || '';
    const listedId = listed.trim().split(/\s+/).find(Boolean);
    if (listedId) return listedId;
    // The slot's layout key is not a message UUID. Only a current same-exchange
    // MAIN stamp can join it to the actual typed item; stale stamps fail closed.
    const section = node?.closest?.(SHELL_TURN), turn = section?.getAttribute('data-clf-fiber-turn');
    const stamp = node?.getAttribute?.('data-clf-fiber-message');
    if (!turn || node.getAttribute('data-clf-fiber-turn') !== turn || !stamp?.startsWith(`${turn}:`)) return null;
    try { return decodeURIComponent(stamp.slice(turn.length + 1)) || null; } catch { return null; }
  }
  /**
   * The exact page-model user id of a shell exchange whose user slot is not rendered.
   *
   * MAIN names it with `data-clf-fiber-user` (fiber.js) only when the page model holds exactly
   * one user message for the exchange. It counts only under the exchange's current turn stamp,
   * like every other MAIN stamp: a stale or foreign one reads as no user message at all.
   */
  function unrenderedUserIdOf(section) {
    const turn = section?.getAttribute?.('data-clf-fiber-turn'), stamp = section?.getAttribute?.('data-clf-fiber-user');
    if (!turn || !stamp?.startsWith(`${turn}:`)) return null;
    try { return decodeURIComponent(stamp.slice(turn.length + 1)) || null; } catch { return null; }
  }
  /**
   * Whether the page shows exactly one exchange, the chat's first, running without its question
   * (fiber.js `data-clf-fiber-first`), and no user message anywhere. The stamp counts only under
   * the exchange's current turn stamp, like every other MAIN stamp; a stale one is no evidence.
   */
  function firstQuestionPending() {
    return safe(() => {
      const all = turns();
      if (all.length !== 1 || all[0].role !== 'assistant' || messages().some(message => message.role === 'user')) return false;
      const section = all[0].node;
      if (!section?.matches?.(SHELL_TURN)) return false;
      const turn = section.getAttribute('data-clf-fiber-turn'), stamp = section.getAttribute('data-clf-fiber-first');
      return !!turn && stamp === turn;
    }, false);
  }
  function turns() {
    return safe(() => {
      const out = [];
      let previous = null;
      for (const node of document.querySelectorAll(TURN)) {
        if (node.closest?.(`${OWN_SURFACES},.markdown,[data-markdown-text-style],[data-content-search-unit-key],[contenteditable]`)) continue;
        // An earlier page kept undisplayed in this tab (the source chat after a Project resume)
        // holds another conversation's turns; they are not this page's.
        if (onKeptPage(node)) continue;
        if (node.matches?.(SEARCH_TURN) && (node.closest?.(LEGACY_TURN) || node.closest?.(SHELL_TURN))) continue;
        const id = turnIdOf(node);
        if (node.matches?.(SHELL_TURN)) {
          const users = [...node.querySelectorAll('[data-content-search-unit-key$=":user"]')].filter(slot => slot.closest('[data-turn-key]') === node);
          const answered = [...node.querySelectorAll(
            '[data-chatgpt-agent-turn-start], [data-content-search-unit-key$=":assistant"], [class~="group/imagegen-image"], [class~="group/generated-image-preview"], [data-clf-fiber-image]'
          )].find(el => el.closest('[data-turn-key]') === node && !el.closest('[data-content-search-unit-key$=":user"]') && !el.closest(OWN_SURFACES));
          // Two slots with the same key in one exchange are ambiguous and stay unread. Slots with
          // their own keys are not: in a chat's later turns ChatGPT keeps a message sent into the
          // running answer in the question's exchange, as its own slot (#1662). Skipping such an
          // exchange hid the fresh turn's answer, and that turn never ended. A missing slot is not
          // ambiguous either: ChatGPT unmounts the question while its answer stays (#900), and
          // skipping the whole exchange then hid that answer's final, so its turn never ended (#910).
          // The answer keeps the exchange's own key; nothing here is joined by text or position.
          const keys = users.map(slot => slot.getAttribute('data-content-search-unit-key'));
          const unrendered = users.length ? null : unrenderedUserIdOf(node);
          if (new Set(keys).size !== keys.length || !id || (!users.length && !answered && !unrendered)) continue;
          if (users.length) for (const slot of users) out.push({ node: slot, nodes: [slot], id, role: 'user' });
          else if (unrendered) out.push({ node, nodes: [node], id, role: 'user', unrenderedUserId: unrendered });
          if (answered) out.push({ node, nodes: [node], id, role: 'assistant' });
          previous = null; continue;
        }
        const role = node.getAttribute('data-turn') || searchUnitRole(node) || null;
        if (previous && id && previous.id === id && previous.role === role) {
          previous.nodes.push(node);
          continue;
        }
        previous = { node, nodes: [node], id, role };
        out.push(previous);
      }
      return out;
    }, []);
  }

  // Shell exchanges contain both sides. The normal presentation owner still
  // requires the exact user/message stamps before mounting recorded activity.
  const presentationTurns = () => turns();

  const turnNodes = (turn) =>
    turn && Array.isArray(turn.nodes) && turn.nodes.length > 0 ? turn.nodes : turn && turn.node ? [turn.node] : [];

  /**
   * Visible messages, newest last.
   *
   * textContent rather than innerText on purpose: a long user message is visually
   * clamped by ChatGPT, and the clamped part is exactly the part a five-hour session
   * cannot afford to lose.
   */
  // Read only the native badge beneath its exact stable user-message node. A
  // neighbouring assistant, quoted markup or recycled turn id cannot own it.
  const reactionSegments = new Intl.Segmenter('en', { granularity: 'grapheme' });
  function userMessageReaction(message) {
    if (message.role !== 'user' || !message.id || !message.node) return undefined;
    const holders = [...message.node.querySelectorAll('[data-message-author-role="user"][data-message-id]')];
    if (message.node.matches?.('[data-message-author-role="user"][data-message-id]')) holders.push(message.node);
    const owned = holders.filter(node => node.getAttribute('data-message-id') === message.id);
    if (owned.length !== 1) return undefined;
    const badges = [...owned[0].querySelectorAll('[data-testid="assistant-message-reaction"][role="img"]')]
      .filter(node => node.closest('[data-message-id]') === owned[0] && !node.closest('.markdown, .whitespace-pre-wrap'));
    if (!badges.length) return null;
    if (badges.length !== 1) return undefined;
    const emoji = badges[0].textContent?.trim() || '';
    // Keep aligned with shared/message-reaction.ts (extension ships unbundled).
    return emoji.length <= 32 && /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[\u200d\ufe0f\u20e3\u{e0020}-\u{e007f}0-9#*])+$/u.test(emoji) &&
      /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(emoji) &&
      [...reactionSegments.segment(emoji)].length === 1 ? emoji : undefined;
  }

  function messages() {
    return safe(() => {
      const out = [];
      const seen = new Set();
      for (const [index, turn] of turns().entries()) out.push(...messagesIn(turn, index, seen));
      return out;
    }, []);
  }

  /**
   * The messages of exactly one turn.
   *
   * Split out of messages() rather than duplicated because callers that need turn-scoped
   * evidence — "did *this* turn produce an answer" — must read the page the same way the
   * whole-conversation scan does, including the no-data-message-id fallback below. Asking
   * that question by filtering messages() on `turnId` is not the same thing: sections
   * ChatGPT renders without a turn id all report `turnId: null`, so the filter silently
   * merges every id-less turn into one.
   *
   * `seen` is shared by the whole-conversation scan so a message id rendered in two
   * sections is reported once. On its own each turn gets a fresh one.
   */
  function messagesIn(turn, index = 0, seen = new Set()) {
    return safe(() => {
      const out = [];
      const nodes = turnNodes(turn);
      let explicit = 0;
      // No slot to read: the id is the page model's, and content.js takes the exact text from
      // that same page model (userMessageSource), never from what happens to be on screen.
      if (turn.role === 'user' && turn.unrenderedUserId) {
        if (seen.has(turn.unrenderedUserId)) return out;
        seen.add(turn.unrenderedUserId);
        return [{ id: turn.unrenderedUserId, role: 'user', text: '', turnId: turn.id, node: nodes[0], interrupted: false }];
      }
      for (const section of nodes) {
        for (const row of sectionRows(section)) {
          if (seen.has(row.id)) continue;
          const role = row.roleAttr || turn.role;
          if (role !== 'user' && role !== 'assistant') continue;
          if (section.closest?.(SHELL_TURN) && role !== turn.role) continue;
          seen.add(row.id);
          explicit++;
          out.push({
            id: row.id,
            role,
            // Read with the section's own role attribute when it has one; a node that carries
            // none is read under the turn's role, which the cache cannot know in advance.
            text: row.text !== null ? row.text : messageText(row.node, role),
            turnId: turn.id,
            node: section,
            interrupted: interrupted(turn)
          });
        }
      }

      // The current ChatGPT renderer no longer gives streaming assistant prose a
      // data-message-id. Final prose is still exposed as `.markdown`; live progress
      // prose is also `.markdown`, but lives under `[data-interrupted]`. Only use the
      // fallback when there is no explicit assistant message and only collect
      // markdown outside progress/tool containers. content.js itself waits until the
      // turn has stopped generating before recording this as the final answer.
      if (turn.role === 'assistant' && explicit === 0 && !nodes[0]?.matches?.(SHELL_TURN)) {
        const parts = [];
        for (const section of nodes) {
          for (const value of sectionParts(section)) {
            if (parts[parts.length - 1] !== value) parts.push(value);
          }
        }
        if (parts.length > 0) {
          // The live renderer can leave several assistant-authored markdown blocks in one
          // logical turn: interim commentary messages followed by the actual final answer.
          // Joining them all promoted the whole visible work log to one "final answer" and
          // later re-recorded those interim messages under an older reused page turn id.
          // The final answer is the last authored markdown block. Canonical transcript
          // identity/content is captured from ChatGPT's message model by fiber.js; this DOM
          // fallback is used only for local lifecycle/compaction decisions.
          const value = parts[parts.length - 1];
          if (!transportFailure(value)) {
            out.push({
              id: `assistant:${turn.id || index}`,
              role: 'assistant',
              text: value,
              turnId: turn.id,
              node: nodes[0] || null,
              interrupted: interrupted(turn)
            });
          }
        }
      }
      return out;
    }, []);
  }

  /** A pre-Send draft lease lasts only for this operation and these exact DOM nodes. */
  function captureComposerDraft(value, stillCurrent = () => true) {
    let box = composer(), host = composerBox() || composerActions()?.host;
    let rebound = false, withdrawRebound = false;
    // Native rich-text normalization moves line breaks into paragraph structure.
    // Keep the same text comparison used by send receipts; editor identity and
    // trusted edits still revoke the lease even when a user only changes spacing.
    const compact = text => String(text || '').replace(/\s+/g, '');
    const insertedText = compact(editorText(box));
    let touched = false;
    let files = [];
    const events = ['input', 'change', 'keydown', 'pointerdown', 'paste', 'drop'];
    const changed = event => { if (event.isTrusted) touched = true; };
    for (const name of events) host?.addEventListener(name, changed, true);
    // Keep the existing refusal conditions, but distinguish them in upload diagnostics.
    // These fixed codes never include draft text, file names or event contents.
    const untouchedFailure = () => {
      if (touched) return 'attachment-draft-changed-trusted-interaction';
      if (!stillCurrent()) return 'attachment-draft-changed-target-revoked';
      const current = composer();
      if (current !== box) return current ? 'attachment-draft-changed-editor-replaced' : 'attachment-draft-changed-editor-missing';
      if (!box?.isConnected) return 'attachment-draft-changed-editor-missing';
      if (compact(editorText(box)) !== insertedText) return 'attachment-draft-changed-text';
      return null;
    };
    const same = () => !untouchedFailure();
    const ownsAttachments = () => {
      if (!same() || !host) return false;
      const current = [...host.querySelectorAll('button[aria-label]')].filter(node => composerFileName(node));
      return current.length === files.length && current.every(node => files.includes(node)) &&
        !host.querySelector('[aria-busy="true"], [role="progressbar"], [data-inline-file-uploading]');
    };
    return {
      attachments(nodes) { if (same()) files = [...nodes]; },
      untouched: same,
      untouchedFailure,
      current: ownsAttachments,
      async clear() {
        if (!ownsAttachments() || !host) return false;
        const current = [...host.querySelectorAll('button[aria-label]')].filter(node => composerFileName(node));
        if (current.length !== files.length || current.some(node => !files.includes(node)) ||
            host.querySelector('[aria-busy="true"], [role="progressbar"], [data-inline-file-uploading]')) return false;
        for (const node of current) {
          if (!same() || !node.isConnected) return false;
          node.click();
        }
        if (current.length) await new Promise(resolve => {
          let observer, timer;
          const finish = () => { observer?.disconnect(); clearTimeout(timer); resolve(); };
          const check = () => { if (!same() || !hasComposerAttachments()) finish(); };
          observer = new MutationObserver(check);
          observer.observe(host, { childList: true, subtree: true, attributes: true });
          timer = setTimeout(finish, 1500); check();
        });
        return same() && !hasComposerAttachments() && clearPromptExact(value);
      },
      /*
       * #744: React can remount the composer between insertion and Send and keep the exact text.
       * The lease follows that replacement once, and only when nothing else could have written
       * it: no trusted edit, no attachment on either side, the same compact text. Callers allow
       * this only before Send authorization, where a fresh press cannot deliver twice.
       */
      rebind() {
        if (rebound || touched || files.length || !stillCurrent() || same()) return false;
        const next = composer(), nextHost = composerBox() || composerActions()?.host;
        if (!next?.isConnected || next === box || compact(editorText(next)) !== insertedText || hasComposerAttachments()) return false;
        for (const name of events) host?.removeEventListener(name, changed, true);
        box = next; host = nextHost; rebound = true;
        for (const name of events) host?.addEventListener(name, changed, true);
        return same();
      },
      /**
       * Withdraw text this lease inserted after its send authority was revoked. Unlike clear(),
       * this does not require the old operation predicate to remain current: losing that authority
       * is exactly why recovery must stop. It still requires exact untouched app-owned text, no
       * attachments, and follows at most one React composer remount before deleting anything.
       */
      withdraw() {
        if (touched || files.length || hasComposerAttachments()) return false;
        let current = composer();
        if (!current?.isConnected || compact(editorText(current)) !== insertedText) return false;
        if (current !== box) {
          if (withdrawRebound) return false;
          const nextHost = composerBox() || composerActions()?.host;
          for (const name of events) host?.removeEventListener(name, changed, true);
          box = current; host = nextHost; withdrawRebound = true;
          for (const name of events) host?.addEventListener(name, changed, true);
        }
        current = composer();
        if (touched || current !== box || !box?.isConnected || compact(editorText(box)) !== insertedText || hasComposerAttachments()) return false;
        return clearPromptExact(value);
      },
      dispose() { for (const name of events) host?.removeEventListener(name, changed, true); }
    };
  }

  /** A native control must belong to the rendered composer, never quoted history or a stale hidden tree. */
  function renderedComposerNode(node) {
    if (!node?.isConnected || node.closest(`${OWN_SURFACES}, ${TURN}, [data-message-author-role], [hidden], [aria-hidden="true"], [inert]`)) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    }
    return true;
  }

  function nativeComposerControls(selector) {
    const form = composer()?.closest('form');
    return [...(form || document).querySelectorAll(selector)].filter(button =>
      renderedComposerNode(button) && (!form || button.closest('form') === form));
  }

  /**
   * ChatGPT's own tool approval card ("Allow ChatGPT to use …?") is waiting for a person.
   *
   * While it stands the turn cannot move: no call reaches the app, nothing streams, and only a
   * person can answer it. Measured on the live page on 2026-10-06 (German UI): the card root
   * carries `data-codex-approval-surface="true"` and holds the Deny and Allow once buttons, while
   * the composer shows voice rather than stop. No label is read, so every language counts. A
   * card on a kept (undisplayed) page, or one without an enabled button, is not waiting.
   */
  function approvalWaiting() {
    return safe(() => waitingApprovalCard() !== null, false);
  }

  function waitingApprovalCard() {
    return [...document.querySelectorAll(APPROVAL_CARD)].find(card =>
      !onKeptPage(card) && card.getClientRects().length > 0 && card.querySelector('button:not([disabled])') !== null) ?? null;
  }

  /**
   * The waiting card as the app shows it to the person (2.1.38): its words, line by line, without
   * its buttons and key hints, and whether ChatGPT lets Allow once be pressed. In a chat with
   * external app access switched off, ChatGPT shows the card with Allow once disabled and only
   * Deny enabled (2026-10-14), so the app must not offer Allow there. Only text leaves the page.
   */
  function approvalCard() {
    return safe(() => {
      const node = waitingApprovalCard();
      if (!node) return null;
      const clone = node.cloneNode(true);
      for (const drop of clone.querySelectorAll('button, kbd, svg, script, style, [aria-hidden="true"]')) drop.remove();
      const lines = [];
      // The shared data is a <dl> (2026-10-25): a label and its value share one grid row, so each
      // term and definition is a block of its own, and a value follows its label as "label: value".
      // A term or value keeps what it wraps (a div inside a dd), so it is chosen before a plain block.
      const block = element => element.closest('dt, dd') || element.closest('div, p, li, h1, h2, h3, h4, h5, h6');
      const groups = new Map();
      // Inside one term or value, text from two separate block wrappers stays two words.
      const wrapper = new Map();
      const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const owner = node.parentElement && block(node.parentElement);
        if (!owner) continue;
        const inner = node.parentElement.closest('div, p, li, h1, h2, h3, h4, h5, h6');
        const part = owner.contains(inner) ? inner : owner;
        const gap = wrapper.has(owner) && wrapper.get(owner) !== part ? ' ' : '';
        wrapper.set(owner, part);
        groups.set(owner, (groups.get(owner) || '') + gap + node.textContent);
      }
      const push = line => { if (line && lines.at(-1) !== line && lines.length < 8) lines.push(line); };
      // A label waits for the value of its own row; a second label, another row or any other block
      // shows it alone. A pair longer than a line keeps label and value on lines of their own.
      let term = null;
      let altered = false;
      for (const [owner, text] of groups) {
        // Inside a command, `a  b` and `a b` are different words. Collapsing them makes two requests
        // read alike, so a line that collapsing changed (a run of spaces, a tab, a newline) says the
        // card is not fully shown, and the app never answers it for the person.
        if (/[^\S ]| {2}/.test(text.trim())) altered = true;
        const line = text.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (!line) continue;
        const pairs = owner.tagName === 'DD' && term && term.row === owner.parentElement;
        if (term && !pairs) push(term.line);
        if (owner.tagName === 'DT') { term = { line, row: owner.parentElement }; continue; }
        if (pairs && term.line.length + 2 + line.length <= 300) push(`${term.line}: ${line}`);
        else { if (pairs) push(term.line); push(line); }
        term = null;
      }
      if (term) push(term.line);
      return { node, lines, allow: approvalButton(node, 'allow') !== null, more: altered || approvalHidesDetail(node) };
    }, null);
  }

  /**
   * Whether the card holds anything besides Deny, Allow once and the options menu beside it (a
   * "Details" button, a disclosure): then part of the request is not in the text the app shows, and
   * the app must not allow it for a whole chat (#2393). No label is read: the buttons are told
   * apart by their key hints and `aria-haspopup`, so every language counts.
   */
  function approvalHidesDetail(card) {
    const hinted = new Set(['Esc', '\u23CE']);
    return [...card.querySelectorAll('button, summary, details, [role="button"]')].some(control =>
      control.tagName !== 'BUTTON' || (control.getAttribute('aria-haspopup') !== 'menu' &&
        ![...control.querySelectorAll('kbd')].some(kbd => hinted.has(kbd.textContent.trim()))));
  }

  /** Deny carries an Esc key hint and Allow once a Return hint (2026-10-14); no label is read. */
  function approvalButton(card, choice) {
    const hint = choice === 'deny' ? 'Esc' : choice === 'allow' ? '\u23CE' : null;
    if (!hint) return null;
    const buttons = [...card.querySelectorAll('button')].filter(button =>
      [...button.querySelectorAll('kbd')].some(kbd => kbd.textContent.trim() === hint));
    const button = buttons.length === 1 ? buttons[0] : null;
    return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' ? button : null;
  }

  /**
   * Presses Deny or Allow once on exactly the card the person answered in the app. A card that is
   * gone or replaced is never answered through an old reference, and the options menu beside
   * Allow once (where "always" lives) is never touched.
   */
  function answerApprovalCard(card, choice) {
    return safe(() => {
      if (!card || !card.isConnected || waitingApprovalCard() !== card) return 'card_changed';
      const button = approvalButton(card, choice);
      if (!button) return 'unavailable';
      button.click();
      return 'clicked';
    }, 'unavailable');
  }

  /** Stop is a busy hint only; the exact provider terminal still owns turn completion. */
  function generating() {
    return safe(() => {
      if (stopControls().length > 0) return true;
      // Historical interrupted exchanges can retain in_progress forever. Only the
      // latest native response can describe this composer's current generation.
      const latest = [...document.querySelectorAll(SHELL_TURN)].filter(node =>
        !node.closest(`${OWN_SURFACES},.markdown,[data-markdown-text-style],[data-content-search-unit-key],[contenteditable]`) &&
        !onKeptPage(node)).at(-1);
      if (latest?.getAttribute('data-clf-shell-running') !== location.pathname) return false;
      /*
       * The stamp alone is not enough, and the comment above understates why: `in_progress` is
       * React's own word, it outlives an interrupted exchange, and the "latest turn only" guard
       * does not help when the latest turn *is* the interrupted one.
       *
       * Measured on the live page on 2026-09-26, in the chat this was found in: all three shell
       * turns carried `data-clf-shell-running` for the current pathname at once, hours after the
       * generation had died. Three turns cannot be running. `generating()` therefore answered yes
       * for the rest of the chat's life, `nowGenerating` never went false, and the observer's whole
       * outcome branch — the only path that can end a turn — was unreachable. The turn stayed open
       * for nine hours, and with it the compaction handoff and every queued follow-up behind it.
       *
       * The composer settles it without a label or a clock: voice, send and stop are one button in
       * one slot on this shell, so a slot occupied by anything that is not the stop square is a
       * page that is not generating, whatever React still says. An empty slot proves nothing and is
       * left to the stamp.
       */
      const primary = primarySlotControls();
      if (primary.length > 0 && !primary.some(isStopSquare)) return false;
      return true;
    }, false);
  }

  /**
   * The stop control on a composer whose buttons carry nothing but a translated label.
   *
   * `STOP` is a list of English labels and two test ids. ChatGPT's newer composer has neither:
   * voice, send and stop are the same `type="button"` in the same slot, and only the label and
   * the icon change. On a localised install the label is translated — `aria-label="Durdur"`
   * measured on a Turkish page on 2026-09-25 — so stop was never found, `generating()` never
   * said yes, and nothing could end a turn through the page.
   *
   * What is not translated is the icon. Stop is a rounded square: one `path`, its `d` beginning
   * `M4.5 5.75`. The dictation control in the same slot draws four paths and carries
   * `data-state`; send draws an arrow. Matching the square is therefore both locale-free and
   * narrow, and narrow is what matters here: a send button mistaken for stop would report a
   * generation that never ends.
   *
   * Tried second, never first. Where the labels do match they stay authoritative.
   */
  const STOP_SQUARE = /^\s*M4\.5 5\.75/;
  /**
   * The composer's primary-action slot: the one button that is voice, send or stop by turn.
   *
   * Named separately because who occupies it is evidence in its own right — see `generating`.
   */
  function primarySlotControls() {
    const form = composer()?.closest('form');
    if (!form) return [];
    return [...form.querySelectorAll('button[class*="size-token-button-composer"][class*="bg-composer-primary"]')]
      .filter(button => renderedComposerNode(button) && button.closest('form') === form);
  }

  /** The rounded square, which is the one thing about stop that nobody translates. */
  function isStopSquare(button) {
    // The dictation control keeps a popover state on itself; stop never does.
    if (!button || button.hasAttribute('data-state')) return false;
    const paths = button.querySelectorAll('svg path');
    return paths.length === 1 && STOP_SQUARE.test(paths[0].getAttribute('d') || '');
  }

  function localeFreeStopControls() {
    return primarySlotControls().filter(isStopSquare);
  }

  function stopControls() {
    const labelled = nativeComposerControls(STOP);
    return labelled.length > 0 ? labelled : localeFreeStopControls();
  }

  /**
   * Send, found without a label, for the same composer and the same reason as the square above.
   *
   * All three of `SEND`'s strategies fail on ChatGPT's newer composer: the `data-testid` is gone,
   * `aria-label^="Send"` is translated, and nothing in that slot is `type="submit"` any more —
   * voice, send and stop are one `type="button"`. Measured on a Turkish page on 2026-09-25 and
   * reported in #415 on an English one: a new chat opened, the prompt was typed, and nothing was
   * ever submitted, because `submitDraft` waits on `sendButton()` and deliberately has no Enter
   * fallback ("neither a guessed Enter nor an unrelated Stop/composer-clear is evidence that this
   * draft was submitted").
   *
   * Send has no icon signature of its own worth trusting — an arrow's path data is not a contract
   * — so this identifies it by the state it is the only non-stop, non-voice occupant of. With text
   * standing in the composer, the candidate cannot be stop (which draws the rounded square or
   * matches `STOP`) and cannot be voice (which the composer replaces as soon as it holds text, and
   * which carries `data-state` regardless). Both are excluded explicitly, including while a turn is
   * generating (#1231), and one candidate is still required, so an unexpected control refuses
   * rather than being clicked.
   */
  function localeFreeSendControls() {
    const box = composer();
    const form = box?.closest('form');
    if (!form) return [];
    // Read the editor here rather than reusing the submitter's own `draftText`, which is a local
    // closure over its captured box. Only "the composer holds something" is needed, not equality.
    const drafted = (typeof box.innerText === 'string' ? box.innerText : editorText(box)).trim();
    if (drafted === '') return [];
    const stops = new Set(stopControls());
    return [...form.querySelectorAll('button[class*="size-token-button-composer"][class*="bg-composer-primary"]')]
      .filter(button => {
        if (!renderedComposerNode(button) || button.closest('form') !== form || stops.has(button)) return false;
        // Dictation keeps a popover state on itself; send never does.
        if (button.hasAttribute('data-state')) return false;
        const paths = button.querySelectorAll('svg path');
        // Not the stop square, and not the four-path microphone.
        if (paths.length === 1 && STOP_SQUARE.test(paths[0].getAttribute('d') || '')) return false;
        return paths.length >= 1 && paths.length <= 2;
      });
  }

  function sendControls() {
    // The structural control is never Stop or voice, whatever its label says: a Stop control that
    // happened to share its marks must refuse here rather than be clicked as Send.
    const stops = new Set(stopControls());
    const labelled = nativeComposerControls(SEND).filter(button =>
      !(button.matches(SEND_PRIMARY) && (stops.has(button) || isStopSquare(button) || button.matches(SPEECH))));
    return labelled.length > 0 ? labelled : localeFreeSendControls();
  }

  function stopButton() {
    return safe(() => {
      const buttons = stopControls();
      return buttons.length === 1 ? buttons[0] : null;
    }, null);
  }

  /** Only a visible, enabled native Stop control may end a proven turn. */
  function stopGeneration(stillCurrent) {
    if (typeof stillCurrent !== 'function' || !stillCurrent()) return false;
    const button = stopButton();
    if (!button || !button.isConnected || button.disabled || button.getAttribute('aria-disabled') === 'true' ||
        button.hidden || button.closest('[hidden],[inert]') || button.getClientRects().length === 0) return false;
    const style = getComputedStyle(button);
    if (style.display === 'none' || style.visibility === 'hidden' || !stillCurrent()) return false;
    button.click();
    return true;
  }

  /** The page-owned Send control, exposed so content.js can witness an actual submission. */
  function sendButton() {
    return safe(() => {
      const buttons = sendControls();
      return buttons.length === 1 ? buttons[0] : null;
    }, null);
  }

  // File tiles can appear while ChatGPT is still processing them and disables Send
  // through ARIA only. Upload readiness and the final click must use the same gate.
  function sendButtonEnabled(button) {
    return !!button && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  }

  /**
   * The live progress line of a turn.
   *
   * ChatGPT keeps its running commentary inside the block it also marks with
   * data-interrupted, so that attribute doubles as the anchor for both.
   */
  function progressLine(turn) {
    return safe(() => {
      const parts = [];
      for (const section of turnNodes(turn)) {
        // Outermost containers only. These boxes nest, and reading whichever one came last
        // in document order made this value flip between the whole reasoning block and
        // whatever inner box was newest. A shrink is not a prefix of what came before, so
        // the delta below could only report it as brand-new text — which is exactly how the
        // same commentary line came to be printed two and three times.
        for (const box of progressRoots(section)) {
          const lines = pageText(box, 32_000)
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);
          if (lines.length > 0) parts.push(lines.join('\n'));
        }
      }
      return parts.length > 0 ? parts.join('\n').slice(0, 8000) : null;
    }, null);
  }

  /**
   * The outermost commentary containers of one section, in document order.
   *
   * Outermost only. These boxes nest, and a scan that returns the inner ones too reports
   * the same sentence under two identities — which is how one caption came to be recorded,
   * and drawn, several times over.
   */
  /**
   * The identity a commentary root inherits from the prose block it swallowed, if any.
   *
   * The two families of item here are told apart by where the text sits: prose blocks are
   * `.markdown` *outside* a `[data-interrupted]` container, commentary is what is inside
   * one. ChatGPT moves text across that line mid-answer — it mounts the markdown first and
   * wraps it a moment later — and the same visible words were then reported twice, once
   * under each family's stamp. The commentary chain revises itself correctly, so what the
   * user saw was a frozen truncated prefix of their answer sitting above the answer:
   * "Yeah bro, I'll stay on the **current" and then the whole paragraph, in one turn.
   *
   * It is one block of text, so it gets one identity: the stamp the prose block already
   * carries from this same generation. Only when the root has exactly one stamped block —
   * two would make the inheritance a guess, and a guess here merges two different things
   * into one row.
   */
  function adoptedProseId(box, namespace) {
    if (!box || !box.querySelectorAll) return '';
    let found = '';
    for (const node of box.querySelectorAll('[data-clf-assistant-prose-id]')) {
      const stamp = node.getAttribute('data-clf-assistant-prose-id') || '';
      if (stamp.indexOf(`${namespace}#`) !== 0) continue;
      if (found) return '';
      found = stamp;
    }
    return found;
  }

  function progressRoots(section) {
    return [...section.querySelectorAll('[data-interrupted]')].filter(
      (node) => !(node.parentElement && node.parentElement.closest && node.parentElement.closest('[data-interrupted]'))
    );
  }

  /**
   * Stamps a list of nodes with per-generation identities, reusing a stamp only within the
   * generation that minted it.
   *
   * The namespace is the caller's generation key, and that is the whole point. Stamping
   * with ChatGPT's `data-turn-id` looked equivalent and was not: live, the page reuses the
   * id `request-<conversation>-0` for turn after turn, and it reuses the commentary
   * container node itself across turns as well. So a stamp minted on turn one was still
   * sitting on the node during turn four, every turn's commentary was recorded under one
   * identity, and the recorder folded four different captions into one row at the position
   * of the first. A stamp from another generation is therefore treated as absent.
   *
   * Within a generation the stamp is what ties identity to the node's own lifecycle: React
   * keeping the node — including reparenting it — keeps the id, and a container ChatGPT
   * genuinely replaces gets a new one. The ordinal is only how an unstamped node is *named*;
   * two nodes carrying the same stamp (React cloned a subtree) are separated rather than
   * merged, because merging them would put two different things in one row.
   */
  function stampIdentities(nodes, attribute, key, letter) {
    const namespace = `${key}#`;
    const taken = new Set();
    const ids = [];
    for (const node of nodes) {
      const stamp = node && node.getAttribute ? node.getAttribute(attribute) : null;
      if (stamp && stamp.indexOf(namespace) === 0 && !taken.has(stamp)) {
        taken.add(stamp);
        ids.push(stamp);
      } else {
        ids.push(null);
      }
    }
    let next = 0;
    for (let at = 0; at < nodes.length; at++) {
      if (ids[at]) continue;
      let id = `${namespace}${letter}${next++}`;
      while (taken.has(id)) id = `${namespace}${letter}${next++}`;
      taken.add(id);
      ids[at] = id;
      try {
        nodes[at].setAttribute(attribute, id);
      } catch {
        // A DOM that will not take the stamp still gets a usable id for this pass; it
        // simply cannot keep it across a redraw. One row per redraw is the old failure,
        // so the caller's own per-id state is what actually holds the line here.
      }
    }
    return ids;
  }

  /**
   * One commentary container's text, with the streaming double-write collapsed.
   *
   * `textContent` of a live commentary container is not the sentence on screen. While
   * ChatGPT streams, the container holds the raw markdown buffer *and* the parsed render of
   * the same words at the same time, so reading it naively returns
   * `…**that screenshot basically confirms` immediately followed by
   * `…that screenshot basically confirms the gate theory`. That is a real duplication in
   * what the page exposes, not a bug in how it is read, and every layer downstream that
   * tried to reconcile snapshots against each other was reconciling text that already said
   * everything twice.
   *
   * Two collapses, because the page produces the duplication in two shapes.
   *
   * Within a line, because there is very often no newline between the two copies at all.
   * The recorded example is a single line reading
   * `Yep bro, **that screenshot basically confirmsYep bro, that screenshot basically
   * confirms the gate theory` — the raw buffer runs straight into the rendered copy, and a
   * deduper that only looks across lines cannot see it. So a line that begins with a long
   * prefix which then starts again immediately is cut back to the second copy, which is the
   * complete one: the buffer is always the shorter, earlier half.
   *
   * Then across lines, where a block contained in one already kept — or containing one —
   * collapses to the longer of the two.
   *
   * Markdown punctuation is ignored for both comparisons; the text kept is always the
   * page's own, never a rewritten one. The prefix has to be long to count, because prose
   * legitimately repeats short openings and this must never eat a real sentence.
   */
  const MARKDOWN_CHAR = /[*_`#>~[\]()]/;
  const SPACE_CHAR = /\s/;
  const bareText = (value) => value.replace(/[*_`#>~[\]()]/g, '').replace(/\s+/g, ' ').trim();

  /** Shortest repeated opening that is taken as a streaming double-write rather than prose. */
  const MIN_ECHO_CHARS = 12;

  /**
   * Where the segment starting at `from` is immediately restated, or -1.
   *
   * A restatement has to be exact and back-to-back — `plain.slice(from, cut)` repeated at
   * `cut` — so this never fires on prose that merely opens the same way twice. The candidate
   * positions are the places the segment's own opening occurs again, which is a handful of
   * indices rather than every one; a commentary line can be thousands of characters long and
   * this runs on every container on every tick. The nearest candidate wins, because the
   * shortest restated segment is the one that was interrupted earliest.
   */
  function echoCut(plain, from) {
    const probe = plain.slice(from, from + MIN_ECHO_CHARS);
    if (probe.length < MIN_ECHO_CHARS) return -1;
    for (let at = plain.indexOf(probe, from + MIN_ECHO_CHARS); at > from; at = plain.indexOf(probe, at + 1)) {
      const width = at - from;
      if (at + width > plain.length) break;
      // Two words at minimum. A repeated single long word is a word, not a double-write.
      if (plain.slice(from, at).indexOf(' ') < 0) continue;
      if (plain.slice(from, at) === plain.slice(at, at + width)) return at;
    }
    return -1;
  }

  /**
   * A line the page wrote over itself while streaming, reduced to its last and fullest pass.
   *
   * Measured live: ChatGPT's commentary container briefly holds the paragraph it is replacing
   * alongside the replacement, and `innerText` runs the two together without a newline. The
   * result is not `A + A` but a chain of ever-longer prefixes — `**Schritt 3 erled` then
   * `Schritt 3 erledigt: Die ersten 15 Zeilen` then the same sentence carried further — all on
   * one line, which is how a single interim message came to be stored reading itself three and
   * four times over. Only `A + A` was recognised before, so none of that chain was caught.
   *
   * Each pass is a prefix of the one after it, so stripping the restated segment repeatedly
   * peels the chain from the front and leaves the last pass. Markdown punctuation is ignored
   * for the comparison; the text kept is always the page's own, never a rewritten one, and a
   * line the page did not double is returned untouched.
   */
  function dropEcho(line) {
    // React can briefly mount the old streaming buffer immediately beside the new one with
    // no separator at all. The smallest live reproducer was `I’veI’ve gotI’ve got ...`:
    // the old long-echo guard intentionally ignored the four-character first pass, so the
    // corruption survived and every later snapshot compounded it. Peel only *immediate*
    // duplicate prefixes whose join has no whitespace; normal prose such as `ha ha` keeps
    // its separating space and is therefore untouched. Repeating this also handles the
    // growing-prefix chain: A + AB + ABC -> AB + ABC -> ABC.
    let compact = line;
    for (;;) {
      let cut = -1;
      const max = Math.min(200, Math.floor(compact.length / 2));
      for (let width = 3; width <= max; width++) {
        const prefix = compact.slice(0, width);
        if (/\s$/.test(prefix) || /^\s/.test(compact.slice(width))) continue;
        if (compact.slice(width).startsWith(prefix)) {
          cut = width;
          break;
        }
      }
      if (cut < 0) break;
      compact = compact.slice(cut);
    }
    line = compact;
    if (line.length < MIN_ECHO_CHARS * 2) return line;
    const chars = [];
    const origin = [];
    for (let at = 0; at < line.length; at++) {
      const ch = line[at];
      if (MARKDOWN_CHAR.test(ch)) continue;
      if (SPACE_CHAR.test(ch)) {
        if (chars.length === 0 || chars[chars.length - 1] === ' ') continue;
        chars.push(' ');
        origin.push(at);
        continue;
      }
      chars.push(ch);
      origin.push(at);
    }
    const plain = chars.join('');
    let from = 0;
    for (let cut = echoCut(plain, from); cut > from; cut = echoCut(plain, from)) from = cut;
    return from === 0 ? line : line.slice(origin[from]).trim();
  }

  function commentaryText(node) {
    const blocks = pageText(node, 32_000)
      .split('\n')
      .map((line) => dropEcho(line.trim()))
      .filter(Boolean);
    const kept = [];
    for (const block of blocks) {
      const plain = bareText(block);
      if (!plain) continue;
      let merged = false;
      for (let at = 0; at < kept.length; at++) {
        const held = bareText(kept[at]);
        if (held.indexOf(plain) >= 0) {
          merged = true;
          break;
        }
        if (plain.indexOf(held) >= 0) {
          kept[at] = block;
          merged = true;
          break;
        }
      }
      if (!merged) kept.push(block);
    }
    return kept.join('\n').slice(0, 8000);
  }

  /**
   * This turn's visible commentary, as identified items rather than as one blob of text.
   *
   * `progressLine()` answers "what does the whole reasoning area say right now", which is
   * the wrong question for recording. ChatGPT grows one caption block in place, reparents
   * it, shrinks it during a re-layout and grows it again; a caller comparing consecutive
   * blobs can only see "the text changed" and has to guess whether that is new commentary
   * or the same commentary redrawn. It guessed wrong, repeatedly, and every wrong guess
   * became another stored event and another row on screen.
   *
   * `key` is the caller's generation key — see stampIdentities for why it may not be
   * ChatGPT's turn id.
   */
  function progressItems(turn, key) {
    return safe(() => {
      const namespace = key || (turn && turn.id) || 'turn';
      const boxes = [];
      for (const section of turnNodes(turn)) boxes.push(...progressRoots(section));
      const ids = stampIdentities(boxes, 'data-clf-progress-id', namespace, 'p');

      const out = [];
      for (let at = 0; at < boxes.length; at++) {
        const value = commentaryText(boxes[at]);
        if (value) out.push({ id: adoptedProseId(boxes[at], namespace) || ids[at], text: value });
      }
      return out;
    }, []);
  }

  function interrupted(turn) {
    return safe(
      () =>
        turnNodes(turn).some((section) => {
          const memo = memoOf(section);
          if (memo && memo.interrupted !== null) return memo.interrupted;
          const value = section.querySelector('[data-interrupted="true"]') !== null;
          if (memo) memo.interrupted = value;
          return value;
        }),
      false
    );
  }

  /** Marks ChatGPT's own progress/reasoning containers so our CSS can make them legible. */
  function markProgress(turn) {
    return safe(() => {
      let marked = 0;
      for (const section of turnNodes(turn)) {
        for (const box of section.querySelectorAll('[data-interrupted]')) {
          if (!box.hasAttribute('data-clf-progress')) marked++;
          box.setAttribute('data-clf-progress', '1');
        }
      }
      return marked;
    }, 0);
  }

  /**
   * Is this candidate really one tool row?
   *
   * `div.pointer-events-none.contents` is a layout shape, not a semantic one: ChatGPT uses
   * display-contents wrappers in several places, and matching the class alone once counted
   * containers that hold a whole answer. A tool row is a short header line — no prose, no
   * nested tool row — so require that shape rather than trusting the class.
   *
   * A block we have already relabelled is always accepted. Expanding one puts its output
   * inside, which would otherwise make our own row stop looking like a tool row and let
   * its call be handed to a different block on the next repaint.
   */
  function isToolBlock(node) {
    if (node.hasAttribute && node.hasAttribute('data-clf-call')) return true;
    // A row that carries the tool-call control is a tool row whatever its size. Expanding
    // one puts its result — markdown and all — inside it, and the length/markdown test
    // below would then stop recognising it. Judging by the control instead of by the body
    // is what keeps an expanded connector result out of the chronology as prose.
    if (node.querySelector && node.querySelector(CONNECTOR)) return true;
    if (node.closest && node.closest(CONNECTOR)) return true;
    if (node.querySelector && node.querySelector('.markdown')) return false;
    // The semantic icon pile owns the new status row even before its caption arrives.
    if (node.matches?.(STATUS_V5)) return true;
    const label = (node.textContent || '').replace(/\s+/g, ' ').trim();
    return label.length > 0 && label.length <= 200;
  }

  /**
   * Collapse nested selector matches without comparing every node with every other node.
   * Long chats can contain hundreds of activity rows; the old `filter(...some(...))`
   * shape turned every transcript pass into quadratic containment work.
   */
  function collapseNested(found, keepInnermost) {
    if (found.length < 2) return found;
    const candidates = new Set(found);
    if (keepInnermost) {
      const containsCandidate = new Set();
      for (const node of found) {
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          if (candidates.has(parent)) containsCandidate.add(parent);
        }
      }
      return found.filter((node) => !containsCandidate.has(node));
    }
    return found.filter((node) => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (candidates.has(parent)) return false;
      }
      return true;
    });
  }

  /** The tool-call blocks of one logical turn, across every split section, in DOM order. */
  function toolBlocks(turn) {
    return safe(
      () =>
        turnNodes(turn).flatMap((section) => {
          const memo = memoOf(section);
          if (memo && memo.blocks) return memo.blocks;
          const current = [...section.querySelectorAll(TOOL)];
          const found = (current.length > 0 ? current : [...section.querySelectorAll(TOOL_LEGACY)]).filter(
            isToolBlock
          );
          // The two shapes nest — the display-contents wrapper can sit inside the legacy
          // span — and relabelling both would put our icon and title inside our own row.
          // Keep the innermost, which is the element that actually carries the label.
          const blocks = collapseNested(found, true);
          if (memo) memo.blocks = blocks;
          return blocks;
        }),
      []
    );
  }

  /**
   * Whether this block is a connector (API tool) row rather than a built-in one.
   *
   * Structural, not textual: the row carries the control named by CONNECTOR, and built-in
   * rows — "Searched the web", canvas, image generation — do not. That makes it stable
   * across locales and immune to the label games a name-frequency guess is open to.
   *
   * It says "a connector", not "this connector". The provider's identity — the account
   * name, the tool name, the request path — exists in ChatGPT's client state and appears
   * in the expanded card and the side panel, but nothing in the collapsed row carries it,
   * so a Gmail or Calendar row is indistinguishable from this app's from here. Callers
   * that use this as evidence must treat it as narrowing, not as proof of provider.
   */
  /**
   * Visible assistant activity in the exact DOM order ChatGPT drew it.
   *
   * Chat On Steroids remains authoritative for its own call labels/results. This only supplies
   * the missing chronology: a visible commentary paragraph can sit between two calls, and
   * the recorder clock cannot recover that after a fast turn. ChatGPT's completed DOM can.
   */
  function activityItems(turn) {
    return safe(() => {
      const out = [];
      let markerBase = 0;
      for (const section of turnNodes(turn)) {
        const roots = [...section.querySelectorAll('[data-interrupted]')].filter((node) => {
          const parent = node.parentElement && node.parentElement.closest
            ? node.parentElement.closest('[data-interrupted]')
            : null;
          return !parent;
        });

        for (const root of roots) {
          // ChatGPT's reasoning is one outer data-interrupted container. Its inner
          // display-contents activity rows are the *actual chronology slots*; plain text
          // between them is the visible commentary. Replacing those rows with sentinels in
          // a clone gives us the ordering without having to depend on hashed prose classes.
          // Strip our own stream before reading a single character of this subtree. Without
          // it, every repaint reads back what we rendered last time and republishes it.
          const clone = stripOwn(root.cloneNode(true));
          const found = [...clone.querySelectorAll(TOOL)].filter(isToolBlock);
          const slots = collapseNested(found, true);
          if (slots.length === 0) {
            const value = (clone.innerText || clone.textContent || '').trim();
            if (value) out.push({ kind: 'progress', text: value });
            continue;
          }

          const markers = [];
          slots.forEach((node, index) => {
            const token = `\n[[CLF_ACTIVITY_${markerBase + index}]]\n`;
            markers.push(token.trim());
            node.replaceWith(document.createTextNode(token));
          });
          markerBase += slots.length;

          const text = (clone.innerText || clone.textContent || '').replace(/\u00a0/g, ' ');
          const pattern = /\[\[CLF_ACTIVITY_(\d+)\]\]/g;
          let at = 0;
          let match;
          while ((match = pattern.exec(text)) !== null) {
            const prose = text.slice(at, match.index).trim();
            if (prose) out.push({ kind: 'progress', text: prose });
            out.push({ kind: 'tool' });
            at = match.index + match[0].length;
          }
          const tail = text.slice(at).trim();
          if (tail) out.push({ kind: 'progress', text: tail });
        }
      }
      return out;
    }, []);
  }

  /**
   * Whether this row is one of our own connector calls rather than something ChatGPT did.
   *
   * The answer is remembered on the row once it is known, and that is the point. The only
   * live marker is the control ChatGPT puts in a connector row, and it does not survive
   * everything the page does to that row: a collapse, a relabel, a React replacement of the
   * button can all take it away. A row that loses its marker then reads as ChatGPT-native,
   * and the call this app already recorded first-hand — with its arguments, outcome and
   * duration — gets written down a second time as an anonymous page caption.
   *
   * Being wrong in this direction is cheap and the other direction is not: a row wrongly
   * remembered as ours is one missing native caption, while a row wrongly read as native is
   * a duplicate of work already in the log.
   */
  function isConnectorBlock(node) {
    return safe(() => {
      if (!node) return false;
      if (node.getAttribute && node.getAttribute('data-clf-local') === '1') return true;
      const found = !!node.querySelector(CONNECTOR) || !!node.closest(CONNECTOR);
      if (found) markLocalBlock(node);
      return found;
    }, false);
  }

  /**
   * Records that a row belongs to this connector, for callers who know it from elsewhere.
   *
   * The Fiber pass can prove it — a request whose resource path is this app's — and that
   * proof outlives the DOM control, so it is worth keeping on the row.
   */
  function markLocalBlock(node) {
    return safe(() => {
      if (!node || !node.setAttribute) return false;
      node.setAttribute('data-clf-local', '1');
      return true;
    }, false);
  }

  /**
   * Whether this node is a connector row or contains one.
   *
   * Separate from isConnectorBlock because the questions are different: that one asks what
   * a known tool row is, and answers upwards as well, while this one asks whether an
   * arbitrary node that just appeared brought any evidence with it. React inserts whole
   * subtrees, so the row is as often a descendant of what was added as it is the node
   * itself, and only looking at the node would miss it.
   */
  function hasConnectorRow(node) {
    return safe(() => !!node && node.nodeType === 1 && (node.matches(CONNECTOR) || !!node.querySelector(CONNECTOR)), false);
  }

  /**
   * The connector rows inside a root, outermost first and counted once each.
   *
   * The evidence path asks this rather than filtering toolBlocks(), and that is deliberate.
   * toolBlocks() exists for *relabelling*, so it has to find the element that carries the
   * visible title, which means the display-contents/tool-message shapes and a heuristic
   * about what a row looks like. Attribution needs none of that: it only needs to know how
   * many connector calls this page has shown, and the one anchor that says so is CONNECTOR.
   * Depending on the relabelling shapes for it meant a renderer change that moved the title
   * silently turned every call in the browser into an unplaceable one.
   *
   * Nested matches are collapsed to the outermost, so a row whose control is labelled twice
   * — the wrapper and the button inside it — is still one call.
   */
  function connectorRows(root) {
    return safe(() => {
      const scope = root || document;
      const found = [...scope.querySelectorAll(CONNECTOR)];
      if (scope.nodeType === 1 && scope.matches(CONNECTOR)) found.unshift(scope);
      return collapseNested(found, false);
    }, []);
  }

  /**
   * The exact MAIN-world scan reference stamped on this block's connector row, or null.
   *
   * An index alone is not identity: React can leave a row stamped `0` from an earlier scan
   * while the next scan also has a completely different descriptor at index 0. The helper
   * therefore stamps `{scanToken,index}` and callers must match both. Numeric/legacy stamps
   * deliberately fail closed rather than being reinterpreted against a newer frame.
   */
  function fiberRef(block) {
    return safe(() => {
      if (!block) return null;
      const marked =
        (block.closest && block.closest('[data-clf-fiber]')) ||
        (block.querySelector && block.querySelector('[data-clf-fiber]'));
      if (!marked) return null;
      const value = marked.getAttribute('data-clf-fiber');
      if (!value) return null;
      const split = value.lastIndexOf(':');
      if (split <= 0 || split === value.length - 1) return null;
      const scanToken = value.slice(0, split);
      const rawIndex = value.slice(split + 1);
      if (scanToken.length > 64 || !/^\d+$/.test(rawIndex)) return null;
      const index = Number(rawIndex);
      if (!Number.isInteger(index) || index < 0) return null;
      return { scanToken, index };
    }, null);
  }

  /**
   * The single text node inside a tool block that reads "Called tool".
   *
   * Found structurally — the first text-bearing leaf of the block's header button —
   * rather than by matching the English string, so it also works in other languages.
   */
  function toolLabel(block) {
    return safe(() => {
      const marked = block.querySelector('[data-clf-label]');
      if (marked) return marked;
      const header = block.querySelector('button') || block;
      for (const node of header.querySelectorAll('*')) {
        if (node.children.length === 0 && (node.textContent || '').trim().length > 0) {
          node.setAttribute('data-clf-label', '1');
          return node;
        }
      }
      return null;
    }, null);
  }

  /**
   * Visible error banners plus narrowly recognised transport-failure markdown.
   *
   * Occurrences, not strings. The same wording failing twice is two failures, and the
   * caller has to be able to tell them apart: keyed on text alone, "Message delivery timed
   * out" on turn nine was indistinguishable from the same banner on turn three, so the
   * second one was never recorded and — because the outcome check consults the same
   * filter — the failed turn could be written down as completed instead.
   *
   * What gives an occurrence its identity is the node it is rendered in, plus the turn it
   * belongs to when it is inside one. A toast lives outside every turn, so it has no
   * turnId; its node is still its identity.
   *
   * "Visible" is load-bearing and used to be assumed rather than checked. ChatGPT announces
   * ordinary UI state through screen-reader-only `role="alert"` live regions, so a session
   * accumulated "Reasoning details opened", "Actions refreshed." and "Dictation is active
   * and in use" as recorded chat errors — 60 of them against 5 real transport failures in
   * one run — and every error count the app showed was inflated by them. An offscreen
   * announcement is not a banner. Neither is this extension's own surface, which was
   * recording "Chat On Steroids Desktop is now connected" as a ChatGPT failure.
   */
  const acknowledgedAccessNotices = new WeakSet();
  // The last access-limit notice read, kept past its acknowledgement: one read and closed while the
  // model picker ran is still the reason a delivery stopped (CodeRabbit on #1900).
  let lastAccessNotice = null;
  /** The access-limit notice read at or after `since` (ms), or '' when none was. */
  function accessNoticeSince(since) {
    return lastAccessNotice && lastAccessNotice.at >= since ? lastAccessNotice.text : '';
  }
  /**
   * ChatGPT's notice for a conversation that reached its length limit (#2284): one sentence and a
   * "Start new chat" button. The chat takes no more messages and no reload changes that, so it is not a
   * transport failure to retry. Matched as the whole sentence only, English as measured, and only around
   * its own button, never in authored prose.
   */
  const MAXIMUM_LENGTH_NOTICE = /^You['\u2019]ve reached the maximum length for this conversation, but you can keep talking by starting a new chat\.?$/i;
  function maximumLengthNotice(button) {
    return safe(() => {
      if (!/^start new chat$/i.test((button.textContent || '').replace(/\s+/g, ' ').trim())) return null;
      if (!displayed(button) || onKeptPage(button) || button.getClientRects().length === 0 ||
          button.closest(`${OWN_SURFACES}, .markdown, [data-message-author-role], [hidden], [inert], [aria-hidden="true"]`)) return null;
      // A box size does not show that CSS hides the card: visibility is inherited, and display:none
      // on an ancestor leaves no box in a browser but keeps one in a test page. Read every ancestor.
      for (let parent = button; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return null;
      }
      const label = (button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim();
      let node = button.parentElement;
      for (let up = 0; node && up < 6 && node !== document.body; up++, node = node.parentElement) {
        if (node.closest && node.closest(OWN_SURFACES)) return null;
        if ((node.textContent || '').length >= 500) return null;
        const value = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!displayed(node) || !value.endsWith(label)) continue;
        const notice = value.slice(0, -label.length).trim();
        if (MAXIMUM_LENGTH_NOTICE.test(notice)) return { text: notice, node };
      }
      return null;
    }, null);
  }
  function errors() {
    return safe(() => {
      const out = [];
      const texts = new Set();
      // Live provider access throttling is a dialog, not a broken transport. Match
      // its semantic heading and notice together; quoted assistant prose is not it.
      for (const node of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
        if (node.closest(OWN_SURFACES) || node.closest('[hidden],[inert],[aria-hidden="true"]') || !node.getClientRects().length) continue;
        const heading = node.querySelector('h1,h2,h3,[role="heading"]');
        const headingText = (heading?.textContent || '').trim();
        const value = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        const english = /^too many requests$/i.test(headingText) && /temporarily limited.*access/i.test(value) && /few minutes/i.test(value);
        const korean = headingText === '요청이 너무 많습니다' && value.includes('데이터를 보호하기 위해 대화에 대한 액세스가 일시적으로 제한되었습니다.') && value.includes('몇 분 후 다시 시도해 주세요.');
        if (value.length >= 500 || (!english && !korean)) continue;
        const notice = value.startsWith(headingText) ? `${headingText} ${value.slice(headingText.length).trim()}` : value;
        out.push({ text: notice, node, turnId: null, recoverable: false, blocking: true });
        lastAccessNotice = { text: notice, at: Date.now() };
        texts.add(value);
        // Acknowledge this identified informational notice once. The returned
        // blocking diagnostic survives the click; it grants no retry authority.
        const buttons = [...node.querySelectorAll('button')].filter(button =>
          displayed(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true' &&
          (korean ? button.textContent.trim() === '알겠습니다' : /^got it$/i.test(button.textContent.trim())));
        if (!acknowledgedAccessNotices.has(node) && buttons.length === 1) {
          acknowledgedAccessNotices.add(node); buttons[0].click();
        }
      }
      for (const node of document.querySelectorAll('[role="alert"]')) {
        if (node.closest('[aria-hidden="true"]')) continue;
        if (out.some(error => error.blocking && error.node.contains(node))) continue;
        if (node.closest && node.closest(OWN_SURFACES)) continue;
        if (!displayed(node)) continue;
        const value = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        if (value.length <= 2 || value.length >= 500) continue;
        // Provider live regions also announce successful settings/actions changes. Only the
        // existing transport classifier makes an announcement a chat error. A failed send
        // can precede an assistant section, so recognized failures still need no turn id.
        if (!transportFailure(value, 'provider-notice')) continue;
        out.push({ text: value, node, turnId: null, recoverable: true });
        texts.add(value);
      }
      // The current full-width failure card has no alert role. Its exact Retry control is
      // the stable semantic anchor; retryFailure() accepts only the nearest complete notice
      // whose whole text is already in the narrow transport-failure vocabulary above.
      for (const button of document.querySelectorAll('button')) {
        const failure = retryFailure(button);
        if (!failure || texts.has(failure.text)) continue;
        texts.add(failure.text);
        out.push({ ...failure, turnId: null, recoverable: true });
      }
      // Each visible card is its own occurrence, as for the other failures below: two cards with one
      // sentence are two notices, and only the same card read twice is one.
      const noticeCards = new Set();
      for (const button of document.querySelectorAll('button')) {
        const full = maximumLengthNotice(button);
        if (!full || noticeCards.has(full.node)) continue;
        noticeCards.add(full.node);
        out.push({ ...full, turnId: null, recoverable: false, fullConversation: true });
      }
      for (const turn of turns()) {
        if (turn.role !== 'assistant') continue;
        for (const section of turnNodes(turn)) {
          // Native Pro failure header observed in Chrome, 2026-09-12: an
          // expandable button outside authored markdown, not an alert/Retry card.
          // Keep every occurrence's node identity; old failed turns remain rendered.
          for (const button of section.querySelectorAll('button[aria-expanded]')) {
            if (button.closest(`${OWN_SURFACES}, .markdown, [data-message-author-role="user"], [hidden], [inert], [aria-hidden="true"]`) ||
                button.closest(TURN) !== section || !displayed(button) ||
                (button.textContent || '').trim() !== 'Thinking failed') continue;
            let hidden = false;
            for (let parent = button; parent; parent = parent.parentElement) {
              const style = getComputedStyle(parent);
              if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') { hidden = true; break; }
            }
            if (hidden) continue;
            out.push({ text: 'Thinking failed', node: button, turnId: turn.id, turn,
              reason: 'thinking_failed', recoverable: false });
          }
          for (const markdown of section.querySelectorAll('.markdown')) {
            const value = text(markdown, 500).replace(/\s+/g, ' ').trim();
            if (!value || !transportFailure(value) || texts.has(value)) continue;
            texts.add(value);
            out.push({ text: value, node: markdown, turnId: turn.id, turn, recoverable: true });
          }
        }
      }
      return out;
    }, []);
  }

  /**
   * Whether a node belongs to an earlier page ChatGPT keeps mounted but undisplayed. Its workspace
   * keeps each step of a redirect as such a page: a tab opened on /c/<id> and moved into the chat's
   * Project holds the chat two more times, editor, header and turns included (measured 2026-10-01).
   */
  function onKeptPage(node) {
    for (let page = node?.closest?.('[data-app-shell-page-surface]'); page;
      page = page.parentElement?.closest('[data-app-shell-page-surface]')) {
      if (getComputedStyle(page).display === 'none') return true;
    }
    return false;
  }

  /** Reject stale transition editors that are hidden only by CSS. */
  function composerCssVisible(node) {
    return safe(() => {
      if (!node || onKeptPage(node)) return false;
      for (let parent = node; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      }
      return true;
    }, false);
  }

  function composer() {
    return safe(() => {
      const classic = [...document.querySelectorAll('#prompt-textarea')].filter(composerCssVisible);
      if (classic.length) return classic.length === 1 ? classic[0] : null;
      // The current rich editor can remount before its surrounding form regains
      // data-chatgpt-composer. Accept that stable editor identity, but only while
      // the visible candidate remains unique.
      const candidates = [...document.querySelectorAll(
        'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"], ' +
        'form [data-composer-markdown][contenteditable="true"][role="textbox"]'
      )]
        .filter(node => !node.closest(`${OWN_SURFACES},[data-turn-key],.markdown,[hidden],[aria-hidden="true"],[inert]`) &&
          composerCssVisible(node));
      return candidates.length === 1 ? candidates[0] : null;
    }, null);
  }

  /**
   * ChatGPT's own "this conversation could not be loaded" surface, as its retry button, or null.
   *
   * Measured 2026-09-26 on the new shell after a tab reload landed mid-turn: the main area held
   * one centred message and one "Retry" button, with no composer and no turn. Nothing about it
   * is identified — no test id, role or stable class — so the recognition is structural and
   * locale-free: a /c/ route whose main area has no composer, no turn, no editable host, little
   * text and exactly one rendered button. The page stayed that way indefinitely while the turn
   * kept running server-side, so every later observation of that chat was blind.
   */
  function conversationLoadFailure() {
    return safe(() => {
      if (!conversationId() || composer() || document.querySelector(`${TURN},[data-turn-key]`)) return null;
      const area = document.querySelector('[data-app-shell-focus-area="main"]') || document.querySelector('main');
      if (!area || area.querySelector('[contenteditable="true"],textarea,[role="textbox"],form')) return null;
      const text = (area.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 300) return null;
      const buttons = [...area.querySelectorAll('button')].filter(button =>
        !button.closest(`${OWN_SURFACES},[hidden],[inert],[aria-hidden="true"]`) && button.getClientRects().length > 0);
      if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute('aria-disabled') === 'true') return null;
      return buttons[0];
    }, null);
  }

  /**
   * Whether ChatGPT's editing host is presently safe to receive a new user message.
   *
   * This deliberately says nothing about whether *our* recorder still considers the previous
   * turn open; content.js owns that stronger lifecycle state. It is the page-native half of the
   * same proof: a connected/editable composer, no Stop/generation control, and no user draft.
   * Keeping the emptiness check here also makes it impossible for a revival waiter to "reserve"
   * the composer by inserting its text before the page is actually ready.
   */
  function composerSubmitReady() {
    return safe(() => {
      const box = composer();
      if (!composerWritable()) return false;
      if (generating() || stopButton()) return false;
      if (editorText(box).trim() !== '') return false;
      return true;
    }, false);
  }

  /**
   * The closing sentence every worker wake ends with (src/main/agents.ts planRevivalText), compared
   * without whitespace: ProseMirror's textContent drops the paragraph break before it.
   */
  const REVIVAL_RESIDUE = new RegExp('\\(ChatOnSteroids:youarestill[A-Za-z0-9_-]{1,40}inthesamerun,' +
    'andthisistheprimeagenttalkingtoyouagaininthechatyoualreadyknow\\.' +
    'Pickupfromwhatyoudidherebeforeratherthanstartingover\\.' +
    // With a connector suffix the sentence names this computer's Core: "the agents tool of … (Windows): ".
    'Reportwith(?:agents|theagentstoolof[^:]{1,160}:)action=messageto="prime"asyougoandaction=finishwhenthispieceisdone\\.\\)$');

  /**
   * Empties an editor that holds only an earlier worker wake (#882).
   *
   * ChatGPT keeps unsent editor text as the chat's draft and restores it when the chat opens
   * again. A wake whose Send never landed therefore came back in every reopened worker tab, and
   * each later wake waited for an empty editor until its deadline: "the browser did not claim
   * this command", then the worker failed. Only text that ends with the app's own wake sentence
   * is reclaimed; anything a person added after it, an attachment, or a busy page keeps it.
   */
  function clearRevivalResidue() {
    return clearOwnResidue(REVIVAL_RESIDUE);
  }

  /**
   * How every Compact & Resume brief begins (src/main/session/handoff.ts resumeBootstrapText),
   * compared without whitespace: its marker, then the fixed first sentence.
   */
  const RESUME_RESIDUE = /^\[\[CLF-RESUME:[A-Za-z0-9_-]{8,64}\]\]ContinuingaChatOnSteroidssessionthatwascompacted\./;
  /**
   * How the app's first message of a chat begins: its context block (src/main/agents.ts). ChatGPT keeps
   * this one on a Project home too after it was sent from there, with the connector mention's label
   * after it (2026-11-12): the app's own text, recognised like a brief.
   */
  const FIRST_MESSAGE_RESIDUE = /^\[\[COS_CONTEXT:\d{1,9}\]\]/;
  /**
   * How the app's handoff request begins (its marker, then the instruction). ChatGPT puts the text of a message it
   * just sent back into that chat's composer as a draft too (2026-11-14: the source chat of a second Compact &
   * Resume in one Project), so it is the app's own text like a brief.
   */
  const HANDOFF_RESIDUE = /^\[\[CLF-HANDOFF:[A-Za-z0-9_-]{16,64}\]\]/;
  const OWN_RESIDUE = new RegExp(`${RESUME_RESIDUE.source}|${FIRST_MESSAGE_RESIDUE.source}|${HANDOFF_RESIDUE.source}`);

  /**
   * Empties a Project home editor that holds only an earlier Compact & Resume brief (#2068).
   *
   * Within one tab ChatGPT keeps the Project home's editor text after it was sent and the page moved
   * to the new chat. The next Compact & Resume in that Project found the brief already there,
   * waited for an empty editor and gave up ("could not open the source Project"), every time,
   * until the person cleared or sent it by hand. Only a brief this page typed itself, unchanged, is
   * taken (a page reloaded since has none of its own); an attachment or a busy page keeps it.
   */
  function clearResumeResidue() {
    // Only a brief the app typed itself, word for word, here or on an earlier page of this tab: one a person
    // added to stays (CodeRabbit on #2069). The page that typed it may be gone (#2115), so the record is stored.
    return clearOwnResidue(OWN_RESIDUE, text => ownBrief(text), ownMentionFreeText);
  }

  /** An app mention chip's app id ("app://asdk_app_…"), or null. */
  function chipAppId(chip) {
    const href = chip.getAttribute('app-mention-path') || chip.getAttribute('data-prompt-link-href') || '';
    const match = /^app:\/\/(asdk_app_[A-Za-z0-9_-]{1,160})$/.exec(href);
    return match ? match[1] : null;
  }

  /**
   * The editor's words without the mention chips of this installation's own apps, compacted. The chip a restored
   * draft ends with names the app as it is called now, so an app renamed in ChatGPT shows under a name the app does
   * not list; the chip's id is what the app proved to be its own (#2159). Another app's chip stays in the text.
   */
  function ownMentionFreeText(box) {
    if (!box?.querySelector?.(APP_MENTION_CHIP) || typeof box.cloneNode !== 'function') return null;
    const own = new Set(ownApps.map(app => app.appId));
    const clone = box.cloneNode(true);
    let removed = 0;
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) {
      const id = chipAppId(chip);
      if (id && own.has(id)) { chip.remove(); removed++; }
    }
    // Another app's chip left in the text: its label must not pass for a connector name once ours is gone (CodeRabbit on #2185).
    if (!removed || clone.querySelector(APP_MENTION_CHIP)) return null;
    return compactDraft(editorLines(clone));
  }

  /**
   * Why the editor is not ready, in a few words and no text of it (#2159): the reason a Project entry gives when
   * it times out. Nothing here can say what a person wrote, only what kind of draft it is and whether the app
   * knows it.
   */
  const residueKind = text => RESUME_RESIDUE.test(text) ? 'brief' : FIRST_MESSAGE_RESIDUE.test(text) ? 'context' : HANDOFF_RESIDUE.test(text) ? 'handoff' : null;
  function draftEvidence() {
    return safe(() => {
      const box = composer();
      if (!box?.isConnected) return 'no-editor';
      if (!composerWritable()) return 'readonly';
      if (generating() || stopButton()) return 'busy';
      if (hasComposerAttachments()) return 'attachment';
      const text = compactDraft(editorLines(box));
      if (!text) return 'empty';
      const kind = residueKind(text);
      if (!kind) return 'other';
      const bare = ownMentionFreeText(box);
      return `${kind}-${ownBrief(text) || (bare !== null && ownBrief(bare)) ? 'own' : 'foreign'}`;
    }, 'unknown');
  }
  const mentionChipCount = () => safe(() => composer()?.querySelectorAll?.(APP_MENTION_CHIP).length ?? 0, 0);
  /**
   * What a draft the app keeps is measured against (#2159, 2026-11-23): a brief the page did not recognise is either
   * one it never typed (another window or an emptied storage: `typed=0`, or lengths that are not this draft's) or
   * one ChatGPT gave back changed (a length close to a typed one). Only numbers: the length of the draft as drafts are
   * compared (compactDraft: without whitespace and without the escape backslashes ChatGPT adds), how many briefs this
   * page remembers typing, and the lengths of the four newest of them, which are measured the same way. Clues, not
   * proof: briefs older than the four newest are not listed. Only a draft of the app's kinds gets numbers, never a read-only, busy or
   * attachment reason.
   */
  function draftSize() {
    return safe(() => {
      if (!/^(brief|context|handoff)-/.test(draftEvidence())) return '';
      const box = composer();
      const text = box?.isConnected ? compactDraft(editorText(box)) : '';
      if (!text || !residueKind(text)) return '';
      const known = [...new Set([...storedBriefs(), ...typedBriefs])];
      const lengths = known.slice(-4).reverse().map(fingerprint => Number(fingerprint.split(':')[0])).filter(length => Number.isInteger(length) && length > 0);
      return `:len=${text.length}:typed=${known.length}${lengths.length ? `:lens=${lengths.join('/')}` : ''}`;
    }, '');
  }

  /**
   * The Compact & Resume briefs the app typed, as short fingerprints of their compacted text. They are kept in
   * the page's storage, not only in memory: ChatGPT keeps the text across a reload, an app restart and other
   * tabs, and a page that reloaded since no longer remembered typing it, so every later Compact & Resume in the
   * Project waited for an empty editor until it gave up (#2115). A fingerprint, not the text: a brief is tens
   * of thousands of characters.
   */
  const TYPED_BRIEFS_KEY = 'clf-typed-briefs-v1';
  // Each Compact & Resume types two of the app's own texts, the handoff request and the brief.
  const MAX_TYPED_BRIEFS = 48;
  const typedBriefs = [];
  function briefFingerprint(text) {
    // cyrb53: a fast 53-bit hash. Identity, not security; two briefs sharing one is not a concern.
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${text.length}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
  }
  function storedBriefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(TYPED_BRIEFS_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter(value => typeof value === 'string').slice(-MAX_TYPED_BRIEFS) : [];
    } catch { return []; }
  }
  function ownBrief(text) {
    const known = [...typedBriefs, ...storedBriefs()];
    if (known.includes(briefFingerprint(text))) return true;
    // A typed first message plus the label of the mention that was added after it: exactly one of this
    // installation's connector names, nothing else (a person's note after it keeps the text theirs).
    const labels = connectorNames().map(compactDraft);
    return known.some(fingerprint => {
      const length = Number(fingerprint.split(':')[0]);
      return Number.isInteger(length) && length > 0 && length < text.length &&
        labels.includes(text.slice(length)) && briefFingerprint(text.slice(0, length)) === fingerprint;
    });
  }
  function rememberTypedBrief(value) {
    const text = compactDraft(value);
    if (!OWN_RESIDUE.test(text)) return;
    const fingerprint = briefFingerprint(text);
    // A brief typed again is the newest one again: the order is what #2159's diagnostic lists.
    const known = typedBriefs.indexOf(fingerprint);
    if (known !== -1) typedBriefs.splice(known, 1);
    typedBriefs.push(fingerprint);
    if (typedBriefs.length > MAX_TYPED_BRIEFS) typedBriefs.shift();
    try {
      const stored = storedBriefs().filter(value => value !== fingerprint);
      stored.push(fingerprint);
      localStorage.setItem(TYPED_BRIEFS_KEY, JSON.stringify(stored.slice(-MAX_TYPED_BRIEFS)));
    } catch { /* Storage can be unavailable or full: this page's own memory still works. */ }
  }

  /**
   * Editor text as residue is compared: without the escapes ChatGPT adds to stored text (a hard
   * line break's backslash too, CodeRabbit on #2069) and without whitespace.
   */
  function compactDraft(value) {
    return String(value).replace(/\\(?=\r?\n)/g, '').replace(/\\(?=[!-/:-@[-`{-~])/g, '').replace(/\s+/g, '');
  }

  function clearOwnResidue(pattern, owned = () => true, withoutOwnMentions = () => null) {
    return safe(() => {
      const box = composer();
      if (!composerWritable() || generating() || stopButton() || hasComposerAttachments()) return false;
      // With its line breaks, as the brief was typed (#2379): compactDraft drops a backslash only when a line
      // break follows it, and textContent has none, so a line ending in a backslash (a shell continuation)
      // read as a different text and the app's own handoff counted as foreign.
      const text = compactDraft(editorLines(box));
      if (!text || !pattern.test(text)) return false;
      if (!owned(text)) {
        const bare = withoutOwnMentions(box);
        if (bare === null || !pattern.test(bare) || !owned(bare)) return false;
      }
      box.focus();
      const selection = document.getSelection();
      if (!selection || document.activeElement !== box) return false;
      selection.selectAllChildren(box);
      document.execCommand('delete', false);
      return editorText(box).trim() === '';
    }, false);
  }

  /** A visible editor can still be read-only while the provider mounts or changes models. */
  function composerWritable() {
    const box = composer();
    return !!box?.isConnected && box.getAttribute('aria-disabled') !== 'true' &&
      box.getAttribute('contenteditable') !== 'false';
  }

  /** The composer as a whole, used as the root to watch for React replacing it. */
  function composerBox() {
    return safe(() => {
      const box = composer();
      if (!box) return null;
      return box.closest('form') || box.parentElement || null;
    }, null);
  }

  /** A mounted editor behind Settings is not an available model-discovery surface. */
  function composerVisible() {
    const box = composer();
    return !!box && !box.closest('[hidden],[aria-hidden="true"],[inert]') && box.getClientRects().length > 0;
  }

  /**
   * Whether the page is currently drawn light or dark: `'light'` or `'dark'`.
   *
   * Not `prefers-color-scheme`. ChatGPT's appearance setting is its own — it can be pinned
   * to Light on a dark Windows and the other way round — so asking the operating system
   * gives our injected menu the opposite surface from the page it is sitting on. Not the
   * `html` class either: the theme classes are ChatGPT's and would be one more name to
   * break. What is asked instead is the paint: the composer's own background, which is the
   * surface our control physically sits on, climbing until an ancestor is actually opaque
   * (the composer's inner layers are transparent over the one that carries the colour).
   */
  function pageTheme() {
    return safe(() => {
      for (let node = composerBox() || document.body; node; node = node.parentElement) {
        const found = luminance(getComputedStyle(node).backgroundColor);
        if (found !== null) return found < 0.5 ? 'dark' : 'light';
      }
      const declared = getComputedStyle(document.documentElement).colorScheme || '';
      return declared.indexOf('dark') >= 0 ? 'dark' : 'light';
    }, 'dark');
  }

  /** Perceived brightness of a painted colour, or null if it paints nothing at all. */
  function luminance(color) {
    const parts = String(color).match(/[\d.]+/g);
    if (!parts || parts.length < 3) return null;
    // A transparent layer shows what is behind it, so it is not this node's answer.
    if (parts.length > 3 && Number(parts[3]) === 0) return null;
    const [red, green, blue] = parts.slice(0, 3).map(Number);
    return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
  }

  /**
   * Where a control of ours belongs in the composer: `{ host, before }`.
   *
   * ChatGPT gives its trailing button row no stable id, so the anchor is the send button
   * (or the stop button that replaces it while generating, or the dictation button when
   * the composer is empty and there is no send button at all). Our control goes *before*
   * that anchor, so send stays the rightmost thing in the composer — moving the primary
   * action of the page is not ours to do.
   */
  function composerActions() {
    return safe(() => {
      // The current provider microphone has no stable button test id; its sprite inside the
      // composer's own form identifies it without interpreting a translated label. Neither the
      // trailing row marker nor the sprite's weight is stable: on 2026-10-17 the row had no
      // marker and the glyph was microphone-light-20, so an empty German composer had no anchor
      // and the app's composer control never appeared.
      const anchor = sendButton() || stopButton() || nativeComposerControls(SPEECH)[0] ||
        nativeComposerControls('button')
        .find(button => !button.closest(OWN_SURFACES) &&
          [...button.querySelectorAll('svg use')].some(use => spriteName(use).startsWith('microphone-')));
      const explicit = anchor ? anchor.closest(TRAILING) : [...(composerBox() || document).querySelectorAll(TRAILING)].find(renderedComposerNode);
      if (!anchor) return explicit ? { host: explicit, before: null } : null;

      // The row that holds several controls, not the wrapper around this one button.
      // Capped: climbing all the way to <body> because every ancestor happens to have one
      // child would put our control somewhere it has no business being.
      // The native trailing area owns both the model picker and submit controls.
      // Voice now has a nested wrapper with two children (button + description),
      // so child count alone would stop below the model picker and never find it.
      let host = explicit || anchor.parentElement;
      for (let up = 0; up < 3 && host && host !== explicit && host.children.length < 2 && host.parentElement; up++) {
        host = host.parentElement;
      }
      if (!host) return null;
      let before = anchor;
      while (before && before.parentElement !== host) before = before.parentElement;
      return { host, before: before || null };
    }, null);
  }

  /**
   * The node holding the text of the chat's first user message, if there is one.
   *
   * Only ever asked for on a chat this app opened, where the first user message is the
   * instruction the app typed. Returns the message element itself, so the caller folds
   * away the text and nothing structural around it.
   */
  function firstUserMessage() {
    return safe(() => {
      for (const turn of turns()) {
        for (const section of turnNodes(turn)) {
          if (section.matches?.(SHELL_UNIT) && shellRole(section) === 'user' && messageIdOf(section)) return section;
          for (const node of section.querySelectorAll('[data-message-id]')) {
            const role = node.getAttribute('data-message-author-role') || turn.role;
            if (role === 'assistant') return null;
            if (role === 'user') return node;
          }
        }
      }
      return null;
    }, null);
  }

  /**
   * Where a panel of ours belongs *above* the composer: `{ host, before }`.
   *
   * Outside the composer's own container rather than inside it. A block element inside
   * ChatGPT's input row fights the row's layout, and a click that lands anywhere in there
   * is turned into "focus the textarea" — so a panel with text to read and scroll cannot
   * live there.
   */
  function composerStack() {
    return safe(() => {
      const box = composerBox();
      if (!box || !box.parentElement) return null;
      return { host: box.parentElement, before: box };
    }, null);
  }

  const ACTIVITY_CONTROL = 'button, [role="button"], a[href], input, select, textarea';
  const hiddenActivityBySection = new WeakMap();

  /** Native answer/media and React controls are never represented by local activity.
   * Re-evaluate on each existing paint: a once-empty container may gain output. */
  function canHideActivity(node) {
    return safe(() => {
      if (!node || node.matches?.('.clf-stream') || node.querySelector?.('.clf-stream')) return false;
      const protectedOutput = '[class~="group/imagegen-image"], canvas, video, audio, summary, [role="toolbar"], [data-message-author-role], [data-clf-fiber-message]';
      if (node.matches?.(protectedOutput) || node.querySelector?.(protectedOutput)) return false;
      // Logos in connector controls are not answer images. Images outside those
      // controls, native downloads and generated-output actions stay usable.
      for (const image of node.querySelectorAll('img')) {
        if (!image.closest('button, [role="button"]') || image.closest('[class~="group/imagegen-image"]')) return false;
      }
      if (node.querySelector?.('a[download], button[aria-label="Edit image"], button[aria-label="Share this image"]')) return false;
      if ([...node.querySelectorAll('.markdown')].some(part =>
        !part.closest(OWN_SURFACES) && text(part).length > 0)) return false;
      // The live renderer does not wrap every public/interim line in `.markdown`.
      // Text belonging to the tool leaf is replaceable; any other text (including
      // Worked summaries) makes this an answer/progress owner and stops the climb.
      const pending = [node];
      while (pending.length) {
        const current = pending.pop();
        for (const child of current.childNodes || []) {
          if (child.nodeType === 3) {
            const parent = child.parentElement;
            if (String(child.nodeValue || '').trim() &&
                !parent?.closest?.(TOOL) && !parent?.closest?.(TOOL_LEGACY) &&
                !parent?.closest?.(OWN_SURFACES)) return false;
          } else if (child.nodeType === 1) pending.push(child);
        }
      }
      return true;
    }, false);
  }

  /** Noninteractive native status captions have no result or action to preserve.
   * The caller checks current native response identity and the Overwrite setting. */
  function activitySummaryRows(turn) {
    return safe(() => {
      const interactive = `${ACTIVITY_CONTROL}, [tabindex]:not([tabindex="-1"]), [contenteditable="true"], [aria-expanded], [aria-controls]`;
      return toolBlocks(turn).filter(row => !row.closest(`${OWN_SURFACES}, ${interactive}, ${CONNECTOR}, [data-clf-fiber-thought]`) &&
        !row.querySelector('[data-clf-fiber-thought]') &&
        !row.querySelector(`${interactive}, ${CONNECTOR}, pre, code, table, details`) && canHideActivity(row));
    }, []);
  }

  /** Exact current typed-thought rows stamped by the matching MAIN-world scan. */
  function thoughtActivityRows(turn, scanToken, turnIndex, messageIds) {
    return safe(() => {
      if (typeof scanToken !== 'string' || !scanToken || scanToken.length > 64 ||
          !Number.isInteger(turnIndex) || turnIndex < 0 || !Array.isArray(messageIds) || messageIds.length > 200) return [];
      const wanted = new Set();
      for (const messageId of messageIds) {
        if (typeof messageId !== 'string' || !messageId || messageId.length > 200) return [];
        wanted.add(`${scanToken}:${turnIndex}:${encodeURIComponent(messageId)}`);
      }
      if (!wanted.size) return [];
      const out = [];
      for (const section of turnNodes(turn)) {
        for (const row of section.querySelectorAll('[data-clf-fiber-thought]')) {
          if (row.closest(OWN_SURFACES)) continue;
          if (wanted.has(row.getAttribute('data-clf-fiber-thought'))) out.push(row);
        }
      }
      return out;
    }, []);
  }

  /** Controls structurally owned by one tool disclosure.
   *
   * A generated-output action can sit beside a tool row in the same native branch. Treating
   * every sibling button as part of the tool made localized Edit/Share actions disappear when
   * the duplicate native tool row was hidden. Keep controls inside the row, plus the observed
   * sibling disclosure whose semantic label exactly matches the row itself. Anything else is
   * unrelated native UI and therefore stops the hide climb without reading translated labels.
   */
  function activityControls(block) {
    const own = new Set(block.querySelectorAll?.(ACTIVITY_CONTROL) || []);
    const label = text(block, 240);
    for (const control of block.parentElement?.querySelectorAll?.(ACTIVITY_CONTROL) || []) {
      const semantics = [control.getAttribute?.('aria-label'), control.getAttribute?.('title'), text(control, 240)]
        .map(value => String(value || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (label && semantics.includes(label)) own.add(control);
    }
    return own;
  }

  /**
   * Find the layout child whose removal also removes its flex/grid gap. Never cross the
   * turn section, a native fold/progress owner, an uncovered row, or unrelated controls.
   */
  function activityHideTarget(block, section, blocks, covered, allowedControls) {
    if (!canHideActivity(block)) return null;
    let target = block;
    for (let parent = target.parentElement; parent && parent !== section; parent = parent.parentElement) {
      if (parent.matches?.('[data-interrupted], [data-clf-progress]') || !canHideActivity(parent)) break;
      if (blocks.some(other => !covered.has(other) && parent.contains(other))) break;
      if ([...parent.querySelectorAll(ACTIVITY_CONTROL)].some(control => !allowedControls.has(control))) break;
      target = parent;
    }
    return target;
  }

  /** Publish one desired marker set without removing/readding unchanged targets every paint. */
  function syncHiddenActivity(turn, desiredBySection) {
    return safe(() => {
      for (const section of turnNodes(turn)) {
        const desired = desiredBySection.get(section) || new Set();
        const prior = new Set(hiddenActivityBySection.get(section) || []);
        for (const marked of section.querySelectorAll('[data-clf-native-hidden]')) prior.add(marked);
        for (const target of prior) if (!desired.has(target)) target.removeAttribute('data-clf-native-hidden');
        for (const target of desired) if (!prior.has(target)) target.setAttribute('data-clf-native-hidden', '1');
        hiddenActivityBySection.set(section, desired);
      }
    }, undefined);
  }

  function progressHideTargets(section, blocks) {
    const targets = [];
    for (const box of section.querySelectorAll('[data-interrupted], [data-clf-progress]')) {
      if (!canHideActivity(box)) continue;
      const localBlocks = blocks.filter(block => box.contains(block));
      const allowed = new Set(localBlocks.flatMap(block => [...activityControls(block)]));
      if ([...box.querySelectorAll(ACTIVITY_CONTROL)].some(control => !allowed.has(control))) continue;
      targets.push(box);
    }
    return targets;
  }

  function hideActivity(turn, coveredBlocks, typedThoughtBlocks = [], summaryBlocks = [], presentation = null) {
    const sections = turnNodes(turn);
    const blocks = toolBlocks(turn);
    const candidates = [...new Set([...blocks, ...(Array.isArray(typedThoughtBlocks) ? typedThoughtBlocks : [])])];
    const desired = new Map(sections.map(section => [section, new Set()]));
    const covered = new Set([
      ...(Array.isArray(coveredBlocks) ? coveredBlocks : []),
      ...(Array.isArray(typedThoughtBlocks) ? typedThoughtBlocks : []),
      ...(Array.isArray(summaryBlocks) ? summaryBlocks : [])
    ]);
    const summaries = new Set(Array.isArray(summaryBlocks) ? summaryBlocks : []);
    const allowedControls = new Set(candidates.filter(block => covered.has(block) && !summaries.has(block))
      .flatMap(block => [...activityControls(block)]));
    if (covered.size > 0) {
      for (const block of candidates) {
        if (!covered.has(block)) continue;
        const section = sections.find(candidate => candidate.contains(block));
        const target = section && activityHideTarget(block, section, candidates, covered, allowedControls);
        if (target) {
          desired.get(section).add(target);
          // When unrelated native UI keeps the shared parent visible, retire only this
          // tool row's own sibling disclosure controls. This avoids leaving an orphaned
          // chevron while preserving adjacent localized output actions.
          if (!summaries.has(block)) for (const control of activityControls(block)) {
            if (control !== target && !target.contains(control)) desired.get(section).add(control);
          }
        }
      }
    }
    syncHiddenActivity(turn, desired);
    syncActivityLayout(turn, presentation);
  }

  /**
   * The native activity disclosure owns an immediately adjacent clipped height box.
   * Its translated caption and React's hashed classes are not identity. Public message
   * anchors or a mounted canonical projection must separately prove the content we reveal.
   */
  function activityFold(turn) {
    return safe(() => {
      const candidates = [];
      for (const section of turnNodes(turn)) {
        for (const button of section.querySelectorAll('button[aria-expanded="false"], button[aria-expanded="true"]')) {
          if (button.closest(`${OWN_SURFACES}, .markdown, ${CONNECTOR}`)) continue;
          const clip = button.nextElementSibling;
          if (!clip || !clip.matches('div[data-item-anchor="start"][data-clip="true"][data-dimension="height"]')) continue;
          candidates.push({ button, clip, section });
        }
      }
      return candidates.length === 1 ? candidates[0] : null;
    }, null);
  }

  function collapsedActivityFold(turn) {
    const fold = activityFold(turn);
    if (!fold || fold.button.getAttribute('aria-expanded') !== 'false' ||
        [...fold.clip.childNodes].some(node => node.nodeType === 1 || String(node.nodeValue || '').trim())) return null;
    return fold;
  }

  /** Presentation markers are rebuilt with the same paint as native suppression. Nothing
   * clicks the disclosure, moves React children or changes its remembered open state. */
  function syncActivityLayout(turn, presentation) {
    const desired = new Map();
    if (presentation) {
      const fold = presentation.fold || activityFold(turn);
      if (fold && (presentation.fold || (presentation.anchors || []).some(anchor => fold.clip.contains(anchor)))) {
        desired.set(fold.button, 'header');
        const hasContent = [...fold.clip.childNodes].some(node => node.nodeType === 1 || String(node.nodeValue || '').trim());
        desired.set(fold.clip, hasContent ? 'clip' : 'empty-clip');
      }
      for (const gap of presentation.chunks || []) {
        if (!gap.interim || gap.before || !gap.anchor?.isConnected) continue;
        const section = turnNodes(turn).find(node => node.contains(gap.anchor));
        if (!section) continue;
        let step = null;
        // A tool chunk is a sibling of its exact native interim. That message's trailing
        // wrappers still carry native spacing after the chunk, producing the reported gap.
        // Stop before another message, the activity clip or any native action container.
        for (let parent = gap.anchor.parentElement; parent && parent !== section && parent !== fold?.clip; parent = parent.parentElement) {
          const messages = [...parent.querySelectorAll('[data-clf-fiber-message]')].filter(node => !node.closest(OWN_SURFACES));
          if (messages.length !== 1 || messages[0] !== gap.anchor ||
              [...parent.querySelectorAll('button, summary, [role="toolbar"], [data-message-author-role="user"]')]
                .some(node => !node.closest(OWN_SURFACES))) break;
          desired.set(parent, 'step');
          step = parent;
        }
        // Only the native list directly grouping these proven message wrappers loses its
        // large inter-item gap. Paragraphs, code blocks and the final answer keep their CSS.
        const stack = step?.parentElement;
        if (stack && stack !== section && stack !== fold?.clip && !stack.closest('.markdown')) {
          const style = getComputedStyle(stack);
          if (style.display === 'flex' && style.flexDirection === 'column') desired.set(stack, 'stack');
        }
      }
    }
    for (const section of turnNodes(turn)) {
      for (const node of section.querySelectorAll('[data-clf-activity-part]')) {
        if (!desired.has(node)) node.removeAttribute('data-clf-activity-part');
      }
    }
    for (const [node, value] of desired) {
      if (node.getAttribute('data-clf-activity-part') !== value) node.setAttribute('data-clf-activity-part', value);
    }
  }

  /** Keep the native folded progress owner whenever it contains prose/media/chunks. */
  function hideProgress(turn, hidden) {
    const sections = turnNodes(turn);
    const blocks = toolBlocks(turn);
    const desired = new Map(sections.map(section => [section, new Set()]));
    if (hidden) {
      for (const section of sections) {
        for (const target of progressHideTargets(section, blocks)) desired.get(section).add(target);
      }
    }
    syncHiddenActivity(turn, desired);
  }

  /** Place only our chunk beside its proven native anchor; never reparent React nodes. */
  function replaceActivity(turn, root, replaced, placement = null) {
    return safe(() => {
      const sections = turnNodes(turn);
      if (!sections.length) return false;
      for (const section of sections) {
        // Only on a change: the once-a-second render reaches here for every rendered turn.
        if (replaced) { if (section.getAttribute('data-clf-turn-replaced') !== '1') section.setAttribute('data-clf-turn-replaced', '1'); }
        else if (section.hasAttribute('data-clf-turn-replaced')) section.removeAttribute('data-clf-turn-replaced');
      }
      if (replaced && root) {
        const anchor = placement && placement.anchor;
        if (anchor) {
          if (!anchor.isConnected || !sections.some(section => section.contains(anchor)) || !anchor.parentElement) return false;
          if (!placement.before && anchor.nextSibling === root) return true;
          const before = placement.before ? anchor : anchor.nextSibling;
          if (root.parentElement !== anchor.parentElement || root.nextSibling !== before) anchor.parentElement.insertBefore(root, before);
        } else {
          const first = sections[0];
          if (first.matches?.(SHELL_TURN)) {
            const users = [...first.querySelectorAll('[data-content-search-unit-key$=":user"]')]
              .filter(node => node.closest('[data-turn-key]') === first && messageIdOf(node));
            if (users.length !== 1 || !users[0].parentElement) return false;
            const user = users[0];
            if (root.parentElement !== user.parentElement || user.nextSibling !== root) user.parentElement.insertBefore(root, user.nextSibling);
            return true;
          }
          if (!first.parentElement) return false;
          // A tool-only response has no authored separator. Keep the existing
          // response sibling stable through React's temporary host moves.
          if (!root.isConnected || sections.includes(root.parentElement)) first.parentElement.insertBefore(root, first);
        }
      }
      return true;
    }, false);
  }

  /** Types into the composer; dedicated fresh-chat automation may replace an autosaved draft. */
  /**
   * Puts `value` in the composer.
   *
   * `mode` says what to do with text already there: `false` refuses, `true` replaces it, and
   * `'append'` writes after it on a new line — a stray character somebody left in the box is
   * not a reason to hold a finished Goal reply at "sending" (2026-09-03: one letter did).
   */
  function insertPrompt(value, mode = false, failure = () => undefined) {
    const inserted = insertIntoEditor(composer(), value, mode, failure, box => composer() === box);
    if (inserted) safe(() => rememberTypedBrief(value), undefined);
    return inserted;
  }

  /**
   * One native insertion into a ChatGPT editor: the composer, or the inline editor ChatGPT opens to
   * edit a question (#365). `stillOwned` says the editor is still the one this insertion was for.
   */
  function insertIntoEditor(box, value, mode, failure, stillOwned) {
    const reject = reason => {
      // A bounded predicate survives tab retirement without exposing authored data.
      safe(() => failure(reason), undefined);
      return false;
    };
    try {
      if (!box) return reject('composer_missing');
      const existing = editorText(box).trim();
      if (value === '' && mode !== true) return false;
      // Text this same value already put there is not a draft to protect: inserting it again would
      // produce exactly what is on screen. The residue of an attempt whose Send never landed used to
      // refuse every later attempt by the same delivery — one recovery ticket spent thirteen hours
      // that way on 2026-09-26, blocked by its own 352 characters. Compared with the same whitespace
      // normalisation the send receipt uses, so both agree on "the same message".
      const sameAsValue = String(existing).replace(/\s+/g, '') === String(value || '').replace(/\s+/g, '');
      if (existing !== '' && mode === false && !sameAsValue) return reject('existing_draft');
      box.focus();
      const selection = document.getSelection();
      if (!selection) return reject('selection_missing');
      if (existing !== '') {
        selection.selectAllChildren(box);
        if (mode === 'append') {
          selection.collapseToEnd();
          value = `\n${value}`;
        }
      } else selection.selectAllChildren(box);
      if (!box.isConnected || !stillOwned(box)) return reject('editor_replaced');
      if (document.activeElement !== box) return reject('composer_not_focused');
      if (!selection.rangeCount || !box.contains(selection.anchorNode) || !box.contains(selection.focusNode)) return reject('selection_changed');
      // One native HTML edit uses the actual browser selection, including on a
      // freshly mounted editor whose custom paste handler can consume and drop
      // synthetic clipboard events. Insert inline content into the editor's own
      // paragraph: an extra block wrapper is not part of the authored prompt.
      // Text nodes keep markup literal; there is no paste fallback.
      const paragraph = document.createElement('p');
      // @ehkogh/#318: the shell's Markdown serializer otherwise escapes text and
      // hard breaks. Its native literalPaste mark preserves the submitted bytes.
      const host = box.matches('[data-composer-markdown]') && box.closest('form[data-chatgpt-composer]')
        ? document.createElement('span') : paragraph;
      if (host !== paragraph) {
        host.setAttribute('data-prompt-literal-paste', '');
        paragraph.append(host);
      }
      value.split('\n').forEach((line, index) => {
        if (index) host.append(document.createElement('br'));
        host.append(document.createTextNode(line));
      });
      if (value === '') host.append(document.createElement('br'));
      if (!document.execCommand('insertHTML', false, paragraph.innerHTML)) return reject('native_edit_rejected');
      const compact = text => String(text || '').replace(/\s+/g, '');
      const expected = mode === 'append' ? existing + value : value;
      if (!box.isConnected || !stillOwned(box)) return reject('editor_replaced');
      if (compact(editorText(box)) !== compact(expected)) return reject('text_mismatch');
      return true;
    } catch {
      return reject('insertion_exception');
    }
  }

  /** Clears only app-owned text that still exactly matches the value it inserted. */
  function clearPromptExact(value) {
    return safe(() => {
      const box = composer();
      const compact = (text) => String(text || '').replace(/\s+/g, '');
      if (!box || compact(editorText(box)) !== compact(value)) return false;
      box.focus();
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
      return editorText(box).trim() === '';
    }, false);
  }

  /** The composer's words without app mention tokens and without whitespace. */
  function promptWithoutMentions(box) {
    const clone = box.cloneNode(true);
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
    return String(clone.textContent || '').replace(/\s+/g, '');
  }

  /**
   * Mentions the Core app at the end of an app-owned prompt, right before Send (#861).
   *
   * On some accounts ChatGPT attaches a connector to a message only when the message mentions
   * it, so a worker or Loop prompt arrived with no CoS tools at all. The editor turns this
   * element into its own non-editable token, exactly what picking the app from its @ menu
   * produces. Returns the token, null when the editor did not take it and the prompt is back to
   * exactly what was approved (send it unchanged), or false when the prompt could not be
   * restored (do not send).
   */
  function addAppMention(box, mention) {
    // Not safe(): it maps null, which means "send unchanged" here, to its fallback.
    try {
      const path = typeof mention?.path === 'string' && /^app:\/\/asdk_app_[A-Za-z0-9_-]{1,160}$/.test(mention.path) ? mention.path : null;
      const name = typeof mention?.name === 'string' ? mention.name.trim() : '';
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (!path || !name || name.length > 80 || !slug) return null;
      const plain = () => promptWithoutMentions(box);
      const token = document.createElement('span');
      token.setAttribute('app-mention-name', slug);
      token.setAttribute('app-mention-display-name', name);
      token.setAttribute('app-mention-path', path);
      token.setAttribute('data-prompt-link-href', path);
      token.setAttribute('data-prompt-link-label', `$${slug}`);
      token.textContent = name;
      // Compared with itself before and after the edit, never with Send's rendered-text reading:
      // the editor can hold text that one measure counts and the other does not, and that
      // difference alone must never stop a prompt that was already approved.
      const expected = plain();
      const before = new Set(box.querySelectorAll('[app-mention-path]'));
      box.focus();
      const selection = document.getSelection();
      if (!selection || document.activeElement !== box) return null;
      selection.selectAllChildren(box);
      selection.collapseToEnd();
      if (!document.execCommand('insertHTML', false, ` ${token.outerHTML}`)) return plain() === expected ? null : false;
      const added = [...box.querySelectorAll('[app-mention-path]')].find(node => !before.has(node) && node.getAttribute('app-mention-path') === path);
      if (added && plain() === expected) return added;
      // The editor kept the markup as text, or changed the prompt: take the edit back and send
      // the prompt as it was. Only a prompt that cannot be restored is not sent.
      document.execCommand('undo', false);
      const left = [...box.querySelectorAll(`[app-mention-path="${path}"]`)].filter(node => !before.has(node));
      for (const node of left) node.remove();
      return plain() === expected ? null : false;
    } catch {
      return null;
    }
  }

  /** Runs `run` on a later task. A message is not throttled like a timer in a background tab. */
  function nextTask(run) {
    if (typeof MessageChannel !== 'function') return void setTimeout(run, 0);
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); run(); };
    channel.port2.postMessage(null);
  }

  async function send({ acceptanceTimeoutMs = 30000, stillCurrent = () => true, stillCurrentAfterClick = null, matchesUser = null, observeEvidence = null, clearAcceptedDraft = true, beforeSend = null, acceptUserReceipt = null, receiptTimeoutMs = null, mention = null, explain = null, sentRequest = null, whileGenerating = false, beforeClick = null } = {}) {
    // Why a Send ended without acceptance, as one short code for the caller's diagnostics (#820).
    // It names the first refusal only and never changes what Send does.
    const refused = (why) => { try { explain?.(why); } catch { /* Diagnostics never change Send. */ } return false; };
    try {
      const box = composer();
      if (!box || !box.isConnected) return refused('editor-missing');
      if (!stillCurrent()) return refused('chat-changed');
      // A message for the running turn goes out while ChatGPT works: its composer offers Send once it
      // holds text, and ChatGPT folds the message into that turn (#1231). Only the exact new user row
      // below accepts it, so this never relies on Stop or a cleared composer.
      const busy = () => !whileGenerating && generating();
      if (whileGenerating ? !acceptUserReceipt : generating() || stopButton()) return refused('page-busy');
      if (box.getAttribute('aria-disabled') === 'true' || box.getAttribute('contenteditable') === 'false') return refused('editor-disabled');
      // Rich editors use adjacent paragraphs for newlines; textContent concatenates
      // their words. Preserve those boundaries when matching the rendered user message.
      const draftText = () => (typeof box.innerText === 'string' ? box.innerText : [...box.childNodes]
        .map((node) => editorText(node) + (/^(P|DIV|BR)$/.test(node.nodeName) ? '\n' : '')).join('')).trim();
      const submitted = draftText();
      if (!submitted) return refused('draft-empty');
      const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const expected = compact(submitted);
      const beforeConversation = conversationId();
      const beforeGenerating = generating();
      const beforeStop = stopButton();
      const priorUsers = messages().filter((message) => message.role === 'user');
      const priorUserNodes = new Set(priorUsers.map((message) => message.node));
      const priorUserIds = new Set(priorUsers.map((message) => message.id).filter(Boolean));
      let submittedMessageObserved = false;
      let clickedAt = null;

      // click()/dispatchEvent() only prove that JavaScript ran, not that ChatGPT accepted a
      // prompt. Observe for a page-owned consequence instead of sleeping and re-sampling on a
      // clock. Composer clear and a freshly rendered matching user message are direct submit
      // evidence. Navigation alone is not acceptance: the user can open an unrelated chat
      // while an already-clicked submit is still pending. A fresh chat's assigned id is
      // accepted only with the exact new user message, not a Stop button in another chat.
      const accepted = () => {
        const currentConversation = conversationId();
        if (beforeConversation && currentConversation !== beforeConversation) return false;
        const visible = messages();
        for (let at = visible.length - 1; at >= 0; at--) {
          const message = visible[at];
          if (message.role !== 'user') continue;
          if (!priorUserNodes.has(message.node) && !priorUserIds.has(message.id) && (matchesUser ? matchesUser(message, submitted) : compact(message.text) === expected)) {
            if (acceptUserReceipt && !acceptUserReceipt(message, currentConversation)) continue;
            submittedMessageObserved = true;
            return true;
          }
        }
        // A new chat's shell can redraw its first exchange without the question before any read
        // of the page sees it (#942). ChatGPT's own Send request, the first one after this click,
        // still names that question exactly; the caller decides whether to take its id.
        if (acceptUserReceipt && sentRequest && clickedAt !== null) {
          const sent = safe(() => sentRequest(clickedAt), null);
          if (sent && !priorUserIds.has(sent.id) && acceptUserReceipt({ id: sent.id, role: 'user', sentRequest: true }, currentConversation)) {
            return true;
          }
        }
        // Receipt-owned delivery must settle on this exact native row. Composer clear
        // or Stop alone cannot hand off a receipt, and a later DOM read can lose it.
        if (acceptUserReceipt || currentConversation !== beforeConversation) return false;
        const current = composer();
        if (current === box && box.isConnected && editorText(current).trim() === '') return true;
        if (!beforeGenerating && generating()) return true;
        if (!beforeStop && stopButton()) return true;
        return false;
      };

      return await new Promise((resolve) => {
        let done = false;
        let attempted = false;
        let authorizing = false;
        let observer = null;
        let timer = null;
        let unsubscribeEvidence = null;
        // Core mention state (#861): added by the authorized click, which resumes only after the
        // editor has taken the token into its own document. Never before authorization: the
        // caller's draft lease reads any edit of the prompt as someone else's.
        let mentionTried = false;
        let resumeClick = null;
        let mentionAdded = false;
        let mentioning = false;
        let mentionTicked = false;
        let mentionTimers = [];
        let mentionedDraft = null;
        let mentionPlain = '';
        let priorMentions = new Set();
        const ownMentions = () => mentionAdded ? [...box.querySelectorAll(`[app-mention-path="${mention.path}"]`)].filter(node => !priorMentions.has(node)) : [];
        const finish = (value, why = attempted ? 'not-accepted' : 'send-not-ready') => {
          if (done) return;
          if (!value) refused(why);
          done = true;
          // A Send that was not accepted leaves the prompt as it was approved, without our token.
          // The editor may have drawn its own token in place of the one we inserted.
          const own = value ? [] : safe(ownMentions, []);
          if (own.length) {
            safe(() => { for (const node of own) node.remove(); box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null })); }, undefined);
          }
          if (observer) observer.disconnect();
          if (unsubscribeEvidence) unsubscribeEvidence();
          if (timer !== null) clearTimeout(timer);
          for (const pending of mentionTimers) clearTimeout(pending);
          // A fresh matching user row proves this text was accepted. Some provider
          // transitions retain that same draft; leaving it lets the next Loop append
          // to and resend the entire bootstrap. Preserve replaced editors/new drafts.
          if (clearAcceptedDraft && value && submittedMessageObserved && stillCurrent() && composer() === box)
            clearPromptExact(submitted);
          resolve(value);
        };
        // ChatGPT's editor reads the inserted token on a later task and draws it again. A click
        // before that sends the prompt without the mention, so ChatGPT never attaches Core. Wait
        // at least one task, then for the editor's token; the last pass accepts that it was dropped.
        const settleMention = (last = false) => {
          if (done || !mentioning || !mentionTicked) return;
          const own = ownMentions().filter(node => node.isConnected);
          if (!own.length && !last) return;
          mentioning = false;
          for (const pending of mentionTimers) clearTimeout(pending);
          mentionTimers = [];
          // Only the prompt as it was approved may be sent, with or without the token. Named apart
          // from a user's edit: four worker wakes failed this way at once in #1086, all reported
          // as draft-changed, so the log could not say which step refused them.
          if (promptWithoutMentions(box) !== mentionPlain) return finish(false, 'mention-changed');
          mentionedDraft = draftText();
          const resume = resumeClick;
          resumeClick = null;
          if (resume) resume();
        };
        const check = () => {
          if (done) return;
          // A caller's deadline may forbid the click without disowning a click already made: its
          // receipt is evidence the caller still has to report (#1086 worker starts).
          const owned = attempted && stillCurrentAfterClick ? stillCurrentAfterClick : stillCurrent;
          if (!owned() || (beforeConversation && conversationId() !== beforeConversation)) return finish(false, 'chat-changed');
          if (attempted) {
            if (accepted()) finish(true);
            return;
          }
          if (mentioning) return settleMention();
          // React can enable/mount Send after accepting our editor input. Observe that
          // readiness through this same bounded operation; neither a guessed Enter nor
          // an unrelated Stop/composer-clear is evidence that this draft was submitted.
          if (conversationId() !== beforeConversation || composer() !== box || !box.isConnected ||
              draftText() !== (mentionedDraft ?? submitted) || busy()) return finish(false, busy() ? 'page-busy' : 'draft-changed');
          if (box.getAttribute('aria-disabled') === 'true' || box.getAttribute('contenteditable') === 'false') return;
          const button = sendButton();
          if (!sendButtonEnabled(button)) return;
          if (authorizing) return;
          const click = (resumed = false) => {
            if (done) return;
            // After our own mention the editor may have drawn its Send control again.
            const control = resumed ? sendButton() : button;
            // Authorization can await the app. The exact editor, text and native control
            // must still be the ones it authorized; a late answer cannot revive this send.
            if (!stillCurrent() || conversationId() !== beforeConversation || composer() !== box ||
                !box.isConnected || draftText() !== (mentionedDraft ?? submitted) || busy() || sendButton() !== control ||
                !sendButtonEnabled(control) || box.getAttribute('aria-disabled') === 'true' ||
                box.getAttribute('contenteditable') === 'false') return finish(false, 'send-not-ready');
            if (mention && !mentionTried) {
              mentionTried = true;
              priorMentions = new Set(box.querySelectorAll('[app-mention-path]'));
              mentionPlain = promptWithoutMentions(box);
              const added = addAppMention(box, mention);
              if (added === false) return finish(false, 'mention-not-restored');
              if (added) {
                mentionAdded = true;
                mentioning = true;
                resumeClick = () => click(true);
                // One task later by a message, not a 0 ms timer: Firefox held that timer 25 s in
                // the minimized window of app-opened chats (2026-10-15). The 1.5 s fallback for a
                // dropped token may run late there; it only matters when the editor draws nothing.
                nextTask(() => { mentionTicked = true; settleMention(); });
                mentionTimers = [setTimeout(() => { mentionTicked = true; settleMention(true); }, 1500)];
                return;
              }
            }
            if (beforeClick && !beforeClick()) return finish(false, 'model-unconfirmed');
            attempted = true;
            // The deadline bounds readiness, not an already-dispatched receipt.
            // Keep this same observer and exact send lifetime until the provider
            // publishes its identity; never click again because that is delayed.
            if (acceptUserReceipt && timer !== null) {
              clearTimeout(timer); timer = null;
              // A caller may still bound the wait itself. Expiry never clicks again: it only
              // ends this wait, so a row the page cannot recognise cannot hold its caller for
              // the life of the document (#821). One last check keeps a receipt that is there.
              if (Number.isFinite(receiptTimeoutMs) && receiptTimeoutMs > 0)
                timer = setTimeout(() => { check(); finish(false); }, receiptTimeoutMs);
            }
            clickedAt = Date.now();
            try { control.click(); } catch { return finish(false); }
            check(); // Synchronous navigation/cancellation during click also re-proves ownership.
          };
          if (!beforeSend) return click();
          authorizing = true;
          // Claim/dispatch authority belongs at readiness, not before a possibly long
          // disabled-Send wait. This is still one attempt under the existing deadline.
          try { Promise.resolve(beforeSend(() => !done && stillCurrent())).then(allowed => allowed === true ? click() : finish(false, 'not-authorized'), () => finish(false, 'not-authorized')); }
          catch { finish(false, 'not-authorized'); }
        };

        observer = new MutationObserver(check);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true
        });
        if (observeEvidence) unsubscribeEvidence = observeEvidence(check);
        // Readiness and acceptance share one deadline below the app's command lease.
        const timeout = Number.isFinite(acceptanceTimeoutMs) ? Math.max(1, Math.min(30000, acceptanceTimeoutMs)) : 30000;
        timer = setTimeout(() => { if (attempted) check(); if (!attempted || !acceptUserReceipt) finish(false); }, timeout);
        check();
      });
    } catch {
      return false;
    }
  }

  /** Native attachment identity from the composer's exact tile/remove control. */
  function composerFileName(button) {
    // Current shell: a filename-labelled open button and a translated remove button share a
    // span tile, without role/group/default-action. Count only that exact remove control;
    // treating both buttons as attachments prevents the upload receipt from reaching Send.
    const attachmentHost = button.closest('[data-composer-attachments]');
    const tileParent = button.parentElement;
    if (attachmentHost && tileParent && tileParent !== attachmentHost) {
      const actions = [...tileParent.querySelectorAll('button')];
      if (actions.length === 2 && actions[1] === button) {
        const open = actions[0], label = open.getAttribute('aria-label');
        const removal = (button.getAttribute('aria-label') || '').trim();
        const shownNames = [...tileParent.querySelectorAll('span')].filter(node => !node.children.length).map(node => node.textContent);
        // The name the tile shows, which its open button's label must be. On some accounts that label is
        // the name twice ("a.htmla.html", Spanish ChatGPT, #1986): every file waited out its 10 minutes.
        // Only that exact doubling is accepted besides the name itself.
        const name = label && shownNames.includes(label) ? label
          : label ? shownNames.find(shown => !!shown && label === shown + shown) : undefined;
        // The tile's structure is the proof, not the remove label's wording: "Remove notes.zip" in
        // English, "notes.zip entfernen" in German (#1942), and a label naming no file at all.
        if (name && removal && removal !== label.trim() && removal !== name.trim() &&
            open.closest('[data-composer-attachments]') === attachmentHost) return name;
      }
    }
    const tile = button.closest('[data-composer-attachments] [role="button"][aria-label]');
    if (tile && tile !== button) {
      const name = tile.getAttribute('aria-label');
      const actions = [...tile.querySelectorAll('button')];
      if (name && actions.length === 1 && actions[0] === button &&
          [...tile.querySelectorAll('img[alt]')].some(image => image.getAttribute('alt') === name)) return name;
    }
    const group = button.closest('[role="group"][aria-label]');
    if (group?.querySelector('[data-default-action="true"] button')) {
      const actions = [...group.querySelectorAll('button')].filter(node => !node.closest('[data-default-action="true"]'));
      return actions.length === 1 && actions[0] === button ? group.getAttribute('aria-label') : undefined;
    }
    return /^Remove file(?: \d+)?: (.+)$/.exec(button.getAttribute('aria-label') || '')?.[1];
  }
  function hasComposerAttachments() {
    const host = composerBox() || composerActions()?.host;
    return !!host && (!!host.querySelector('[data-inline-file-uploading], [role="progressbar"]') ||
      [...host.querySelectorAll('button[aria-label]')].some(button => composerFileName(button)));
  }
  function composerAttachmentNames() {
    const host = composerBox() || composerActions()?.host;
    return host ? [...host.querySelectorAll('button[aria-label]')].map(composerFileName).filter(Boolean).slice(0, 20).sort() : [];
  }
  // The provider can publish a collision-renamed filename on the very first tile.
  // Accept the precise numeric suffix only for an untouched, isolated upload with
  // a unique one-to-one match. Timestamped PNGs still require the byte proof below.
  function collisionRenamedFile(original, observed) {
    const dot = original.lastIndexOf('.');
    if (dot <= 0 || !observed || !observed.startsWith(original.slice(0, dot)) || !observed.endsWith(original.slice(dot))) return false;
    return /^\([1-9]\d{0,5}\)$/.test(observed.slice(dot, observed.length - (original.length - dot)));
  }
  /**
   * This install's connector names in ChatGPT (core, desktop, plugins), as the app reports them.
   *
   * A computer that shares its ChatGPT account with another names its connectors with a suffix,
   * "Chat On Steroids Core (Windows)", and recognizes exactly its own names; the other computer's
   * calls run there. Null until the app has said, which keeps the plain names. Every ask to the
   * page-world helper carries them, so it never judges traffic by names it was not told.
   */
  const PLAIN_CONNECTORS = ['Chat On Steroids Core', 'Chat On Steroids Desktop', 'Chat On Steroids Plugins'];
  const SUFFIXED_CONNECTOR = /^Chat On Steroids (Core|Desktop|Plugins) \([\p{L}\p{N} ._-]{1,32}\)$/u;
  let ownConnectors = null;
  function setConnectorNames(names) {
    if (!names || typeof names !== 'object') return false;
    const list = [names.core, names.desktop, names.plugins];
    const words = ['Core', 'Desktop', 'Plugins'];
    if (!list.every((name, at) => typeof name === 'string' && (name === PLAIN_CONNECTORS[at] || SUFFIXED_CONNECTOR.exec(name)?.[1] === words[at]))) return false;
    ownConnectors = list;
    return true;
  }
  /** This install's proven connector apps ({ surface, appId, linkId, name }), from the app's status. */
  let ownApps = [];
  function setConnectorApps(value) {
    const list = [];
    for (const surface of ['core', 'desktop', 'plugins']) {
      for (const app of (value && Array.isArray(value[surface]) ? value[surface] : []).slice(0, 4)) {
        if (!app || typeof app.appId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(app.appId)) continue;
        list.push({ surface, appId: app.appId, linkId: typeof app.linkId === 'string' ? app.linkId : null,
          name: typeof app.name === 'string' ? app.name : null });
      }
    }
    const changed = JSON.stringify(list) !== JSON.stringify(ownApps);
    ownApps = list;
    return changed;
  }
  const connectorApps = () => ownApps.map(app => ({ ...app }));
  /** Configured and learned names select one surface; renames never discard its proven IDs. */
  function provenAppsFor(connectorName) {
    const at = connectorNames().indexOf(connectorName);
    const surfaces = new Set(ownApps.filter(app => app.name === connectorName).map(app => app.surface));
    if (at >= 0) surfaces.add(['core', 'desktop', 'plugins'][at]);
    // A learned name can collide with another surface's learned or configured name.
    // That ambiguity is not permission to fall back to name-only enrollment.
    if (surfaces.size > 1) return null;
    const surface = [...surfaces][0];
    return ownApps.filter(app => app.surface === surface);
  }
  /** This install's three names, or the plain ones while the app has not said. */
  const connectorNames = () => [...(ownConnectors || PLAIN_CONNECTORS)];
  /** The Plugins connector of any computer: it only selects that connector's larger action limits. */
  const pluginsConnectorName = (name) => name === PLAIN_CONNECTORS[2] || SUFFIXED_CONNECTOR.exec(typeof name === 'string' ? name : '')?.[1] === 'Plugins';
  /** Multi-app Core enrollment: undefined means one/no proven ID; null means ambiguous. */
  function firstEnrollmentAppId(proven, connectorName) {
    if (proven.length <= 1) return undefined;
    const named = proven.filter(app => app.name === connectorName);
    if (named.length !== 1 || ownApps.filter(app => app.appId === named[0].appId).length !== 1) return null;
    return named[0].appId;
  }

  /** Observed ChatGPT Plugins settings surface. Missing/ambiguous structure is not proof. */
  async function pluginRefreshView(connectorName, expectedTools = [], expectedAppId = null, expectedSurface = null, onDiagnostic = () => {}) {
    // Keep the last completed diagnostic until a new observation settles.
    // A wait deadline may arrive while this page-world request is still pending.
    // A durable exact-ID request already identifies its connector even when names collide.
    // Use that ID's proven surface for limits too, rather than borrowing another surface's name.
    const identified = expectedAppId ? ownApps.filter(app => app.appId === expectedAppId) : [];
    const proven = identified.length ? identified : provenAppsFor(connectorName);
    const surfaceAt = ['core', 'desktop', 'plugins'].indexOf(expectedSurface);
    const nativeRoute = !location.hash && /^\/settings\/plugins-settings\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(location.pathname);
    const nativeInspection = surfaceAt >= 0 && !!nativeRoute &&
      (expectedAppId !== null || connectorNames()[surfaceAt] === connectorName);
    if (proven === null && !expectedAppId && !nativeInspection) { onDiagnostic(null); return null; }
    const snapshot = await new Promise(resolve => {
      const nonce = crypto.randomUUID();
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source === window && event.origin === location.origin && data?.source === 'clf-plugin-reply' && data.nonce === nonce && data.v === 1) {
          onDiagnostic(!data.plugin && ['schema_bound', 'schema_shape', 'schema_accessor'].includes(data.diagnostic) ? data.diagnostic : null);
          finish(data.plugin);
        }
      };
      const timer = setTimeout(() => finish(null), 1500);
      window.addEventListener('message', receive); window.postMessage({ source: 'clf-plugin-ask', nonce, apps: connectorNames(), appIds: connectorApps(),
        refresh: nativeInspection ? { appId: expectedAppId ?? nativeRoute[1], surface: expectedSurface } : null }, location.origin);
    });
    const route = /^#settings\/Plugins\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(location.hash) ||
      (!location.hash ? /^\/(?:settings\/plugins-settings|plugins)\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(location.pathname) : null);
    // The helper may inspect the native tunnel even when older call-derived aliases collide.
    // This only reads a card: main verifies this tunnel against the requested surface before
    // granting Current/Claim. Never substitute these aliases for that stronger proof.
    const tunnelInspection = nativeInspection && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(snapshot?.tunnelId || '') &&
      (expectedAppId ? snapshot?.appId === expectedAppId : snapshot?.connectorName === connectorName);
    const conflictingNativeIdentity = nativeInspection && ownApps.some(app => app.appId === snapshot?.appId && app.surface !== expectedSurface);
    const externalPlugins = tunnelInspection ? expectedSurface === 'plugins'
      : proven?.length ? proven.every(app => app.surface === 'plugins') : pluginsConnectorName(connectorName);
    if (!snapshot || snapshot.appId !== route?.[1] || (!tunnelInspection && (conflictingNativeIdentity || (expectedAppId ? snapshot.appId !== expectedAppId : !ownSnapshot(snapshot, connectorName)))) ||
        !Array.isArray(snapshot.tools) || (snapshot.tools.length < 1 && !externalPlugins) || snapshot.tools.length > (externalPlugins ? 257 : 64) || JSON.stringify(snapshot.tools).length > 300000 ||
        snapshot.tools.some(tool => !tool || typeof tool.name !== 'string' || !(externalPlugins ? /^[a-z0-9_.-]{1,64}$/i : /^[a-z][a-z0-9_]{0,79}$/).test(tool.name) || typeof tool.description !== 'string' || tool.inputSchema?.type !== 'object') ||
        new Set(snapshot.tools.map(tool => tool.name)).size !== snapshot.tools.length) return null;
    const buttons = [...document.querySelectorAll('button[data-clf-plugin-refresh]')].filter(button => button.getAttribute('data-clf-plugin-refresh') === snapshot.appId && button.getClientRects().length > 0);
    return typeof snapshot.refreshAvailable === 'boolean' && buttons.length === (snapshot.refreshAvailable ? 1 : 0) ? { appId: snapshot.appId, connectorName: snapshot.connectorName, versionId: typeof snapshot.versionId === 'string' ? snapshot.versionId.slice(0, 200) : null,
      tools: snapshot.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), refresh: buttons[0] || null,
      tunnelId: typeof snapshot.tunnelId === 'string' && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(snapshot.tunnelId) ? snapshot.tunnelId : null, settled: snapshot.settled === true } : null;
  }
  /**
   * Whether a plugin settings page shows this connector: by a proven app id when one exists (a
   * same-named app with another id is somebody else's), otherwise by the configured name as before.
   */
  function ownSnapshot(snapshot, connectorName) {
    const proven = provenAppsFor(connectorName);
    if (proven === null) return false;
    // The detail page must retain the same unique first-enrollment target elected in the
    // installed list. Otherwise an unbound request could accept a different proven Core ID.
    const target = firstEnrollmentAppId(proven, connectorName);
    return target !== null && (target ? snapshot.appId === target : proven.length
      ? proven.some(app => app.appId === snapshot.appId) : snapshot.connectorName === connectorName);
  }
  function pluginInstalledButtons(connectorName, expectedAppId = null, expectedSurface = null, inspectTunnel = false, manualRecreation = false) {
    // Native links name their exact App Id, even when a fresh provider rename has not reached
    // the learned name yet. Legacy buttons still need names; the destination proves identity.
    // A scoped enrolled observation keeps its App Id; other proven aliases cannot replace it.
    if (expectedAppId !== null && (typeof expectedAppId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(expectedAppId))) return null;
    let proven = provenAppsFor(connectorName);
    const nativeInspection = inspectTunnel && ['core', 'desktop', 'plugins'].includes(expectedSurface) &&
      location.pathname === '/settings/plugins-settings' && !location.hash &&
      (expectedAppId !== null || connectorNames()[['core', 'desktop', 'plugins'].indexOf(expectedSurface)] === connectorName);
    // Keep unambiguous proven-ID discovery through a provider rename. When aliases collide,
    // inspect only the configured-name row or durable exact ID instead. The destination's
    // tunnel still needs main's validation; none of these navigation choices grants Refresh.
    if (nativeInspection && (expectedAppId !== null || proven === null || firstEnrollmentAppId(proven, connectorName) === null)) proven = [];
    if (!nativeInspection && expectedAppId !== null && expectedSurface !== null) {
      const surfaceAt = ['core', 'desktop', 'plugins'].indexOf(expectedSurface);
      if (surfaceAt < 0) return null;
      const identified = ownApps.filter(app => app.appId === expectedAppId);
      if (identified.length) {
        // The durable exact ID and its requested surface survive colliding renames.
        // An ID associated with another surface cannot borrow this row's authority.
        if (identified.some(app => app.surface !== expectedSurface)) return null;
        proven = identified;
      } else if (proven !== null && (proven.some(app => app.surface !== expectedSurface) ||
          (!proven.length && connectorNames()[surfaceAt] !== connectorName))) return null;
    }
    if (proven === null) return null;
    // A surface can retain several real, still-installed App IDs (for example an older Core,
    // this Mac's Core and a separately named OCX). All are valid sightings, but they are not
    // interchangeable refresh targets. The caller's current connector name must identify one
    // proven App ID; only a previously enrolled exact ID can bypass this first-enrollment rule.
    const namedTargetId = expectedAppId === null ? firstEnrollmentAppId(proven, connectorName) : undefined;
    if (namedTargetId === null) return null;
    const names = [connectorName, ...proven.map(app => app.name).filter(Boolean)];
    const named = node => names.includes(text(node));
    return safe(() => {
      // The newer shell lists installed plugins on the /settings/plugins-settings page itself.
      if (location.pathname === '/settings/plugins-settings' && !location.hash) {
        const main = document.querySelector('main');
        if (!main || (!nativeInspection && !proven.length && !connectorNames().includes(connectorName))) return null;
        // Measured 2026-10-11: installed rows became links to exact management pages.
        // Catalog and external links cannot identify an installed connector.
        const installed = [...main.querySelectorAll('button,a[href]')].filter(button => button.isConnected && !button.closest(`${OWN_SURFACES}, ${TURN}`));
        const visible = installed.filter(button => !button.disabled && button.getClientRects().length > 0 && composerCssVisible(button));
        const installedId = button => {
          if (button.tagName !== 'A') return null;
          const url = new URL(button.href, location.href);
          return url.origin === location.origin && !url.hash
            ? /^\/settings\/plugins-settings\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(url.pathname)?.[1] ?? null : null;
        };
        if (nativeInspection) {
          const ids = expectedAppId !== null ? [expectedAppId] : namedTargetId !== undefined ? [namedTargetId] : proven.map(app => app.appId);
          const exact = visible.filter(button => ids.includes(installedId(button)));
          if (exact.length || (expectedAppId !== null && !manualRecreation)) return exact.length ? exact : null;
          if (installed.some(button => ids.includes(installedId(button)))) return [];
          // A recreated connector has a new ID. In a manual recovery round,
          // require a native link and the absence of the previous installed ID.
          // Ordinary bound observations cannot borrow this path.
          const configured = installed.filter(button => (manualRecreation ? !!installedId(button) : button.tagName !== 'A' || installedId(button)) &&
            [...button.querySelectorAll('*')].some(node => !node.children.length && text(node) === connectorName));
          const visibleConfigured = configured.filter(button => visible.includes(button));
          return !configured.length ? null : configured.length === visibleConfigured.length ? visibleConfigured : [];
        }
        const rows = visible.filter(button => {
          if (button.tagName === 'A') {
            const appId = installedId(button);
            if (!appId || (expectedAppId !== null && appId !== expectedAppId)) return false;
            if (namedTargetId !== undefined) return appId === namedTargetId;
            if (proven.length) return proven.some(app => app.appId === appId);
            if (expectedAppId !== null) return true;
          }
          if (expectedAppId !== null || namedTargetId !== undefined) return false; // Once an exact ID is known, name-only buttons cannot prove its identity.
          return [...button.querySelectorAll('*')].some(node => !node.children.length && named(node));
        });
        return rows.length ? rows : null;
      }
      if (expectedAppId !== null || namedTargetId !== undefined) return null; // Legacy rows cannot prove an exact installed App Id.
      const panels = [...document.querySelectorAll('[role="tabpanel"]')].filter(panel => panel.getClientRects().length > 0 &&
        (panel.querySelector('[data-testid="plugin-icon-wrapper"]') || panel.querySelector('a[href="/plugins"]')));
      if (panels.length !== 1) return null;
      // Installed settings rows are buttons, not the links in the /plugins catalog.
      // Match the name's own leaf so adjacent permission text cannot alter identity.
      const rows = [...panels[0].querySelectorAll('button')].filter(button => !button.disabled && button.getClientRects().length > 0 &&
        button.querySelector('[data-testid="plugin-icon-wrapper"]'));
      if (!rows.length) return null;
      return rows.filter(button => [...button.querySelectorAll('*')].some(node => !node.children.length && named(node)));
    }, null);
  }
  function pluginManagementIdle() {
    return safe(() => ![...document.querySelectorAll('textarea,input:not([type="hidden"]),[contenteditable="true"]')].some(node => node.getClientRects().length > 0 && String(node.value || node.textContent || '').trim()), false);
  }
  // The one preview of a lone new tile named `<stem>(YYYYMMDD-HHMMSS)<extension>`, or null.
  function timestampedTilePreview(host, button, stem, extension) {
    const name = composerFileName(button);
    if (!name?.startsWith(stem) || !name.endsWith(extension) ||
        !/^\(\d{8}-\d{6}\)$/.test(name.slice(stem.length, name.length - extension.length))) return null;
    const tile = button.closest('[data-composer-attachments] [role="button"][aria-label]');
    const areas = host.querySelectorAll('[data-composer-attachments]');
    if (!tile || areas.length !== 1 || areas[0].querySelectorAll('button').length !== 1) return null;
    const previews = areas[0].querySelectorAll('img');
    if (previews.length !== 1 || !tile.contains(previews[0]) || previews[0].getAttribute('alt') !== name) return null;
    return previews[0];
  }
  function renamedPngPreview(host, button, file) {
    const preview = timestampedTilePreview(host, button, file.name.slice(0, -4), file.name.slice(-4));
    const source = preview?.getAttribute('src');
    const header = 'data:image/png;base64,';
    return source?.startsWith(header) && source.length === header.length + Math.ceil(file.size / 3) * 4 ? source : null;
  }
  // ChatGPT can re-encode a pasted PNG to WebP and name the tile `<stem>(YYYYMMDD-HHMMSS).webp` (#2474).
  // The bytes are no longer the original's, so the proof is the one tile, the original's stem and
  // exactly the original's pixel size, on a draft the person has not touched.
  function reencodedPngPreview(host, button, file) {
    const preview = timestampedTilePreview(host, button, file.name.slice(0, -4), '.webp');
    return preview && /^data:image\/(?:webp|png);base64,/.test(preview.getAttribute('src') || '') ? preview : null;
  }
  // Width and height from a PNG's IHDR chunk (the first 24 bytes), or null if the bytes are not a PNG.
  function pngSizeOf(buffer) {
    if (Object.prototype.toString.call(buffer) !== '[object ArrayBuffer]' || buffer.byteLength < 24) return null;
    const view = new DataView(buffer);
    if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(12) !== 0x49484452) return null;
    const width = view.getUint32(16), height = view.getUint32(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  async function uploadImages(images, stillCurrent = () => true, draft = null, files = [], onFailure = () => {}) {
    // Only fixed reason codes leave the DOM; never file names or page content.
    const refuse = reason => { onFailure(reason); return false; };
    if (files.length) images = [...(images || []), ...files];
    if (!images?.length) return true;
    if (!Array.isArray(images) || images.length > 20) return refuse('attachment-count-invalid');
    if (!stillCurrent()) return refuse('attachment-target-changed');
    if (hasComposerAttachments()) return refuse('attachment-draft-occupied');
    const png = files.length === 1 && images.length === 1 && files[0].type === 'image/png' &&
      /\.png$/i.test(files[0].name) ? files[0] : null;
    // The current shell uses React-generated ids. Elect by the native upload kind
    // inside this exact composer's form; a second matching input is ambiguous.
    const host = composerBox();
    const candidates = [...(host?.querySelectorAll('input[type="file"]') || [])].filter(node =>
      !node.disabled && (files.length ? !node.accept : node.accept === 'image/*'));
    const input = candidates.length === 1 ? candidates[0] : null;
    if (!input) return refuse('attachment-input-unavailable');
    const priorTiles = new Set((composerBox() || composerActions()?.host)?.querySelectorAll('button[aria-label]') || []);
    const transfer = new DataTransfer();
    try {
      for (const image of images) {
        if (image instanceof File) { transfer.items.add(image); continue; }
        if (typeof image.name !== 'string' || !/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/.test(image.dataUrl) || image.dataUrl.length > 512100) return refuse('attachment-data-invalid');
        const raw = atob(image.dataUrl.split(',')[1]);
        const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
        transfer.items.add(new File([bytes], image.name, { type: 'image/webp' }));
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch { return refuse('attachment-input-rejected'); }
    return new Promise((resolve) => {
      let observer, timer, reader, sizeReader;
      let pngSize; // undefined until read; null when the original is not a readable PNG
      let watchedPreview = null;
      let ownedTiles = null;
      let finished = false;
      let waitingFor = 'attachment-tile-unconfirmed';
      const finish = (ok, reason) => {
        if (finished) return;
        finished = true;
        observer?.disconnect();
        clearTimeout(timer);
        if (reader?.readyState === FileReader.LOADING) reader.abort();
        if (sizeReader?.readyState === FileReader.LOADING) sizeReader.abort();
        resolve(ok ? true : refuse(reason));
      };
      const check = () => {
        if (finished) return;
        if (!stillCurrent()) return finish(false, 'attachment-target-changed');
        const draftFailure = draft?.untouchedFailure ? draft.untouchedFailure() :
          draft?.untouched && !draft.untouched() ? 'attachment-draft-changed' : null;
        if (draftFailure) return finish(false, draftFailure);
        const host = composerBox() || composerActions()?.host;
        if (!host) { waitingFor = 'attachment-composer-unavailable'; return; }
        waitingFor = 'attachment-tile-unconfirmed';
        // ChatGPT's remove control names the complete filename. Each requested image
        // needs its own new tile; a substring or an old same-name tile is no upload ACK.
        const tiles = [...host.querySelectorAll('button[aria-label]')].filter((button) => !priorTiles.has(button) && composerFileName(button));
        // Every attached file must belong to this input. A newly added user attachment
        // cannot be silently included just because the requested subset finished uploading.
        if (tiles.length > images.length) return finish(false, 'attachment-extra-tiles');
        if (!ownedTiles) {
          const unmatched = [...tiles];
          if (images.every((image) => {
            const index = unmatched.findIndex((button) => composerFileName(button) === image.name);
            if (index < 0) return false;
            unmatched.splice(index, 1);
            return true;
          })) ownedTiles = tiles;
        }
        if (!ownedTiles && draft?.untouched?.() && tiles.length === images.length) {
          const matches = images.map(image => tiles.filter(tile => {
            const name = composerFileName(tile);
            return name === image.name || collisionRenamedFile(image.name, name);
          }));
          if (matches.every(group => group.length === 1) && new Set(matches.map(group => group[0])).size === images.length) ownedTiles = tiles;
        }
        if (!ownedTiles && (!png || tiles.length !== 1)) return;
        const ready = !host.querySelector('[aria-busy="true"], [role="progressbar"], [data-inline-file-uploading]') &&
          sendButtonEnabled(sendButton());
        if (!ownedTiles && ready) {
          // ChatGPT can timestamp a pasted PNG before it exposes the first tile. The
          // new tile must contain the original image bytes, even if its name looks right.
          const preview = renamedPngPreview(host, tiles[0], png);
          if (preview && !reader) {
            reader = new FileReader();
            reader.addEventListener('load', check, { once: true });
            reader.readAsDataURL(png);
          }
          if (preview && preview === reader?.result) ownedTiles = tiles;
        }
        if (!ownedTiles && ready && draft?.untouched?.()) {
          // A re-encoded copy has other bytes: accept it only at the original's exact pixel size.
          const image = reencodedPngPreview(host, tiles[0], png);
          if (image) {
            if (pngSize === undefined && !sizeReader) {
              sizeReader = new FileReader();
              sizeReader.addEventListener('load', () => { pngSize = pngSizeOf(sizeReader.result); check(); }, { once: true });
              sizeReader.addEventListener('error', () => { pngSize = null; }, { once: true });
              sizeReader.readAsArrayBuffer(png.slice(0, 24));
            }
            // A data URL decodes after it is set, with no DOM change to wake this check.
            if (!image.complete) {
              if (watchedPreview !== image) { watchedPreview = image; image.addEventListener('load', check, { once: true }); }
            }
            else if (pngSize && image.naturalWidth === pngSize.width && image.naturalHeight === pngSize.height) ownedTiles = tiles;
          }
        }
        if (!ownedTiles) return;
        // The provider can rename report.md to report(1).md during processing.
        // Bind once by exact original names, then retain those exact remove controls.
        if (tiles.length !== ownedTiles.length || tiles.some(node => !ownedTiles.includes(node))) return finish(false, 'attachment-tile-ownership-changed');
        waitingFor = 'attachment-not-ready';
        if (ready) {
          draft?.attachments(ownedTiles);
          finish(true);
        }
      };
      observer = new MutationObserver(check);
      // A file tile can reveal its filename by changing an existing text node.
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      timer = setTimeout(() => finish(false, waitingFor), files.length ? 600000 : 60000);
      check();
    });
  }

  /**
   * Branch in new chat (#482): runs ChatGPT's own action on one reply's turn, without its labels.
   *
   * The reply's "More actions" menu (ellipsis icon) holds a Branch entry (branch icon) whose
   * submenu offers a new chat and, on some plans, Work mode. The page world tells the two apart by
   * handler (fiber.js). Returns 'clicked' once the new-chat entry was chosen; any missing or
   * ambiguous step returns 'branch_unavailable' after closing what it opened. `isCurrent` fences
   * every wait, so a page that changed meanwhile is never acted on.
   */
  async function branchInNewChat(turnNode, isCurrent = () => true) {
    const shown = node => !!node && node.getClientRects().length > 0;
    const close = () => {
      for (let i = 0; i < 3 && document.querySelector('[role="menu"]'); i++) {
        (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      }
    };
    const press = node => {
      const init = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0 };
      node.dispatchEvent(new PointerEvent('pointerdown', init)); node.dispatchEvent(new PointerEvent('pointerup', init)); node.click();
    };
    const until = async (read, ms = 3000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
        if (!isCurrent()) return null;
        const value = read();
        if (value) return value;
      }
      return null;
    };
    const icon = (node, name) => [...node.querySelectorAll('svg use')].some(use => (use.getAttribute('href') || use.getAttribute('xlink:href') || '').includes(`#${name}`));
    const unavailable = () => { close(); return 'branch_unavailable'; };
    if (!turnNode || !isCurrent()) return 'branch_unavailable';
    const triggers = [...turnNode.querySelectorAll('button[aria-haspopup="menu"]')]
      .filter(button => !button.closest(OWN_SURFACES) && shown(button) && icon(button, 'ellipsis-horizontal'));
    if (triggers.length !== 1) return 'branch_unavailable';
    press(triggers[0]);
    const branch = await until(() => {
      const items = [...document.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]')].filter(item => shown(item) && icon(item, 'branch'));
      return items.length === 1 ? items[0] : null;
    });
    if (!branch) return unavailable();
    branch.focus();
    branch.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const submenu = await until(() => {
      const menu = document.getElementById(branch.getAttribute('aria-controls') || '');
      return shown(menu) && menu.querySelector('[role="menuitem"]') ? menu : null;
    });
    if (!submenu) return unavailable();
    const nonce = crypto.randomUUID();
    const marked = await new Promise(resolve => {
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source === window && event.origin === location.origin && data?.source === 'clf-branch-reply' && data.nonce === nonce && data.v === 1) finish(data.marked);
      };
      const timer = setTimeout(() => finish(0), 1500);
      window.addEventListener('message', receive);
      window.postMessage({ source: 'clf-branch-ask', nonce }, location.origin);
    });
    const choice = [...submenu.querySelectorAll('[role="menuitem"]')].filter(item => item.getAttribute('data-clf-branch-new-chat') === nonce);
    if (marked !== 1 || choice.length !== 1 || !isCurrent()) return unavailable();
    press(choice[0]);
    return 'clicked';
  }

  /**
   * Edit & resubmit (#365): opens ChatGPT's own editor on one question, without reading a label.
   *
   * The page world marks that question's Edit control by handler (fiber.js); pressing it puts an
   * editor into that same turn, inside a form whose submit button resubmits the question and whose
   * other button cancels. Returns a handle once the editor is there, or 'edit_message_missing' /
   * 'edit_unavailable' after closing anything it opened. `isCurrent` fences every wait.
   */
  async function openQuestionEdit(messageId, isCurrent = () => true) {
    const shown = node => !!node && node.isConnected && node.getClientRects().length > 0;
    const until = async (read, ms = 3000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
        if (!isCurrent()) return null;
        const value = read();
        if (value) return value;
      }
      return null;
    };
    const turnOf = () => {
      const keyed = [...document.querySelectorAll('[data-turn-key]')].filter(node => node.getAttribute('data-turn-key') === messageId);
      const legacy = [...document.querySelectorAll('[data-message-id]')].filter(node => node.getAttribute('data-message-id') === messageId)
        .map(node => node.closest('[data-testid^="conversation-turn"], article'));
      const turns = [...new Set([...keyed, ...legacy].filter(Boolean))];
      return turns.length === 1 ? turns[0] : null;
    };
    if (!isCurrent()) return { failure: 'edit_unavailable' };
    const turn = turnOf();
    if (!turn) return { failure: 'edit_message_missing' };
    const nonce = crypto.randomUUID();
    const marked = await new Promise(resolve => {
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source === window && event.origin === location.origin && data?.source === 'clf-edit-reply' && data.nonce === nonce && data.v === 1) finish(data.marked);
      };
      const timer = setTimeout(() => finish(0), 1500);
      window.addEventListener('message', receive);
      window.postMessage({ source: 'clf-edit-ask', nonce, messageId }, location.origin);
    });
    const control = [...turn.querySelectorAll('button')].filter(button => button.getAttribute('data-clf-edit') === nonce);
    if (marked !== 1 || control.length !== 1 || !isCurrent()) return { failure: 'edit_unavailable' };
    control[0].removeAttribute('data-clf-edit');
    control[0].click();
    const opened = await until(() => {
      const editors = [...turn.querySelectorAll('.ProseMirror[contenteditable="true"]')].filter(node => shown(node) && node.closest('form'));
      if (editors.length !== 1) return null;
      const form = editors[0].closest('form');
      const submits = [...form.querySelectorAll('button[type="submit"]')].filter(shown);
      const cancels = [...form.querySelectorAll('button[type="button"]')].filter(shown);
      return submits.length === 1 && cancels.length === 1 ? { editor: editors[0], form, submit: submits[0], cancel: cancels[0] } : null;
    });
    if (!opened) return { failure: 'edit_unavailable' };
    return {
      editor: opened.editor,
      /** The editor is still the one opened here, in the same turn. */
      current: () => opened.editor.isConnected && turn.isConnected && opened.form.contains(opened.editor) && isCurrent(),
      write: (value, failure = () => undefined) => insertIntoEditor(opened.editor, value, true, failure,
        box => box === opened.editor && opened.form.contains(box)),
      submit: () => { if (!opened.submit.isConnected || opened.submit.disabled) return false; opened.submit.click(); return true; },
      // Closing without sending restores the question as it was; a closed editor needs nothing.
      cancel: () => { if (opened.cancel.isConnected) opened.cancel.click(); }
    };
  }

  /**
   * The model-picker drift canary (read-only). A picker read that comes back empty has a reason, a closed word
   * from the MAIN-world reader. Only a structural reason seen on two reads at least five seconds apart, with no
   * success between them, counts as drift: a page still loading, a Free account, the Work surface and a read
   * that merely timed out look the same as a changed ChatGPT shape in one read, and are not drift.
   */
  const PICKER_READ_REASONS = ['no-trigger', 'no-owner', 'no-models-data', 'over-bounds', 'no-version', 'no-choice', 'no-current', 'selection-mismatch'];
  const PICKER_STRUCTURAL_REASONS = ['no-owner', 'no-models-data', 'over-bounds', 'no-version', 'no-choice', 'selection-mismatch', 'invalid-reply'];
  const PICKER_DRIFT_CONFIRM_MS = 5000;
  let pickerLastRead = null, pickerWatch = null;
  /** One drift episode is one watch: the page's own id and a count. The app logs an episode once; a tab that recovers and drifts again starts the next. */
  let pickerPage = null, pickerEpisodes = 0;
  /** Made when the first episode starts, not when the script loads: a bare sandbox that only loads the script has no `crypto`. */
  const pickerPageId = () => pickerPage ??= crypto.randomUUID().slice(0, 8);
  /** Counts page lifetimes: a read or a watch belongs to the one it started in (an SPA move to another chat is a new one). */
  let pickerOwner = 0;
  /** The page moved to another chat: what an earlier lifetime saw is not evidence about this one, and its late answers are dropped. */
  function resetPickerWatch() { pickerOwner++; pickerWatch = null; pickerLastRead = null; }
  /** The Work surface has its own picker; a read taken while it is selected says nothing about the Chat picker. */
  const workSurfaceSelected = () => [...document.querySelectorAll('[role="radio"][data-tpp-toggle-value="work"]')]
    .some(node => node.getAttribute('aria-checked') === 'true' && !node.closest(OWN_SURFACES));
  function notePickerRead(reason, now = Date.now()) {
    if (!reason) return;
    if (workSurfaceSelected()) reason = 'no-trigger';
    pickerLastRead = reason;
    if (reason === 'ok' || reason === 'no-trigger') { pickerWatch = null; return; }
    if (!PICKER_STRUCTURAL_REASONS.includes(reason)) return;
    if (pickerWatch?.reason === reason) { if (now - pickerWatch.firstAt >= PICKER_DRIFT_CONFIRM_MS) pickerWatch.confirmed = true; }
    else pickerWatch = { reason, firstAt: now, confirmed: false, id: `${pickerPageId()}.${++pickerEpisodes}` };
  }
  /** The id of the drift episode the last reads confirmed, or null. */
  const pickerEpisode = () => pickerWatch?.confirmed ? pickerWatch.id : null;
  /** `ok`, `not-shown`, `hydrating`, `unknown` or `drift:<reason>`: the picker as the last reads saw it. */
  function pickerShapeNow() {
    if (pickerWatch?.confirmed) return `drift:${pickerWatch.reason}`;
    if (pickerLastRead === 'ok') return 'ok';
    if (pickerLastRead === 'no-trigger') return 'not-shown';
    return pickerLastRead ? 'hydrating' : 'unknown';
  }
  /** Reads the picker now; one structural miss is read again after five seconds before it is called drift. */
  async function pickerShape(options = {}) {
    const wait = options.wait || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const owner = pickerOwner;
    if (workSurfaceSelected()) return 'not-shown';
    await readPickerState();
    if (owner !== pickerOwner) return 'unknown';
    if (pickerWatch && !pickerWatch.confirmed && pickerLastRead === pickerWatch.reason) {
      await wait(PICKER_DRIFT_CONFIRM_MS + 100);
      // The person may have gone to another chat, or to the Work surface, while this waited.
      if (owner !== pickerOwner) return 'unknown';
      if (workSurfaceSelected()) { resetPickerWatch(); notePickerRead('no-trigger'); return 'not-shown'; }
      await readPickerState();
      if (owner !== pickerOwner) return 'unknown';
    }
    return pickerShapeNow();
  }
  const normalizeModelLabel = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}.]/gu, '');
  /** One bounded read through the existing MAIN-world helper; no provider API or setters. */
  function readPickerState() {
    return new Promise(resolve => {
      const nonce = crypto.randomUUID();
      const owner = pickerOwner;
      // A read that finishes after the page moved to another chat is not noted: it describes the old page.
      const noteIfCurrent = reason => { if (owner === pickerOwner) notePickerRead(reason); };
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source !== window || event.origin !== location.origin || data?.source !== 'clf-picker-reply' || data.nonce !== nonce || data.v !== 1) return;
        const state = data.picker;
        const reasonWord = typeof data.reason === 'string' && PICKER_READ_REASONS.includes(data.reason) ? data.reason : null;
        const groupId = value => typeof value === 'string' && value.length <= 80 && /^[\p{L}\p{N}._: -]+$/u.test(value) && value.trim() === value && value.trim();
        const valid = state && typeof state.version === 'string' && Number.isInteger(state.currentBucket) &&
          Array.isArray(state.versions) && state.versions.length > 0 && state.versions.length <= 48 &&
          state.versions.every(v => groupId(v.id) && typeof v.label === 'string' && v.label.length > 0 && v.label.length <= 80) &&
          Array.isArray(state.choices) && state.choices.length > 0 && state.choices.length <= 48 &&
          state.choices.every(c => Number.isInteger(c.bucket) && typeof c.id === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(c.id) && typeof c.label === 'string' && c.label.length > 0 && c.label.length <= 80 &&
            groupId(c.familyId) && typeof c.familyLabel === 'string' && c.familyLabel.length > 0 && c.familyLabel.length <= 80 &&
            ['none','minimal','low','medium','high','xhigh','max','ultra','pro'].includes(c.effort) && typeof c.available === 'boolean') &&
          new Set(state.versions.map(v => v.id)).size === state.versions.length && new Set(state.choices.map(c => c.bucket)).size === state.choices.length &&
          state.versions.some(v => v.id === state.version) && state.choices.some(c => c.bucket === state.currentBucket);
        // The slider's order is only a navigation aid: one that does not hold every readable lane is dropped, not trusted.
        if (valid && state.lanes !== undefined && !(Array.isArray(state.lanes) && state.lanes.length <= 48 && state.lanes.every(Number.isInteger) &&
          new Set(state.lanes).size === state.lanes.length && state.choices.every(c => state.lanes.includes(c.bucket)))) delete state.lanes;
        // The drift canary: why the read came back empty, as one word of a closed set (never page text).
        noteIfCurrent(valid ? 'ok' : state ? 'invalid-reply' : reasonWord);
        finish(valid ? state : null);
      };
      const timer = setTimeout(() => { noteIfCurrent('timeout'); finish(null); }, 1500);
      window.addEventListener('message', receive);
      window.postMessage({ source: 'clf-picker-ask', nonce, apps: connectorNames(), appIds: connectorApps() }, location.origin);
    });
  }
  /** UI only transports a requested selection. Provider state proves identity and availability. */
  /**
   * Which of ChatGPT's controls this page still has, for the diagnostics report (2026-10-15):
   * after ChatGPT changes its page, a report says what the extension no longer finds. Booleans
   * and the page's language tag only, never text from the page.
   */
  function pageChecks() {
    return safe(() => {
      const language = document.documentElement.getAttribute('lang') || '';
      const chat = conversationId(), title = chat && nativeConversationTitle(chat);
      return {
        composer: Boolean(composer()),
        sendArea: Boolean(composerActions()),
        modelMenu: Boolean(modelPickerTrigger()),
        // The October 2026 composer marks it only as its add-context navigation target.
        plusMenu: Boolean(document.querySelector('[data-composer-navigation-target="add-context"],#composer-plus-btn,[data-testid="composer-plus-btn"]')),
        ...(chat ? { renameControl: Boolean(title && nativeChatRenameControl(chat, title)) } : {}),
        language: /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language) ? language : null
      };
    }, { composer: false, sendArea: false, modelMenu: false, plusMenu: false, language: null });
  }

  function modelPickerTrigger() {
    const reported = '[data-codex-intelligence-trigger],[data-composer-navigation-target="reasoning"]';
    const candidates = [...new Set([...(composer()?.closest('form')?.querySelectorAll('button[aria-haspopup="menu"]') || []),
      ...document.querySelectorAll(reported)])]
      .filter(node => node.matches('button,[role="button"]') && !node.closest(`${OWN_SURFACES},[data-testid^="conversation-turn"],[data-message-author-role],.markdown,[contenteditable],[hidden],[aria-hidden="true"],[inert]`) && node.getClientRects().length > 0 &&
        node.id !== 'composer-plus-btn' && node.getAttribute('data-testid') !== 'composer-plus-btn');
    const observed = candidates.filter(node => node.getAttribute('data-clf-picker-route') === location.pathname);
    // Alternate native anchors are actionable only after MAIN identified their
    // model owner. A quoted attribute or an effort value alone cannot authorize it.
    return observed.length === 1 ? observed[0] : candidates.length === 1 && !candidates[0].matches(reported) ? candidates[0] : null;
  }
  /** Match the row's leading name, excluding secondary captions and decorations. */
  function pickerVersionNamed(row, expected) {
    const text = node => String(node.textContent || '').replace(/\s+/g, ' ').trim();
    const name = expected.replace(/\s+/g, ' ').trim();
    for (let node = row, depth = 0; node && depth < 8; depth++) {
      if (text(node) === name) return true;
      node = [...node.childNodes].find(child => text(child) &&
        (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.ELEMENT_NODE &&
          !child.matches('svg,[hidden],[aria-hidden="true"],[inert]')));
    }
    return false;
  }
  function modelPickerAccess(stillCurrent, observe = () => {}, progress = () => {}) {
    const read = async () => { const value = await readPickerState(); observe(value); return value; };
    const shown = node => node && !node.closest('[hidden],[aria-hidden="true"],[inert]') && node.getClientRects().length > 0;
    const picker = () => document.querySelector(PICKER);
    const trigger = modelPickerTrigger;
    let motion = null, openingRefusal = null, retainedRows = false;
    const submenus = new Map();
    const openPicker = () => {
      const panel = picker();
      return panel && panel.closest('[role="menu"],[role="dialog"]')?.getAttribute('data-state') !== 'closed' ? panel : null;
    };
    const wait = (read, timeout = 3000, pollMs = 0) => new Promise(resolve => {
      let reading = false, dirty = false, done = false;
      const finish = value => { if (done) return; done = true; observer.disconnect(); clearTimeout(timer); if (poller !== null) clearInterval(poller); resolve(value); };
      const check = async () => {
        if (done) return;
        if (!stillCurrent()) return finish(null);
        if (reading) { dirty = true; return; }
        reading = true;
        try { let value = read(); if (value?.then) value = await value; if (stillCurrent() && value) finish(value); }
        catch { finish(null); }
        finally { reading = false; if (dirty && !done) { dirty = false; void check(); } }
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      const poller = pollMs > 0 ? setInterval(check, pollMs) : null;
      const timer = setTimeout(() => finish(null), timeout); void check();
    });
    // Fiber metadata can hydrate after the menu DOM mounted without a further DOM mutation.
    const state = predicate => wait(async () => { const value = await read(); return value && (!predicate || predicate(value)) ? value : null; }, 3000, 250);
    // The shell trigger needs MAIN ownership proof. A cold account can hydrate
    // after the first reply, so DOM readiness must refresh that proof as well.
    const readyTrigger = () => wait(async () => { await read(); return trigger(); }, 15000);
    const key = (node, value) => { if (!node || !stillCurrent()) return false; node.focus(); node.dispatchEvent(new KeyboardEvent('keydown', { key: value, code: value, bubbles: true, cancelable: true })); return true; };
    return {
      state,
      openingRefusal: () => openingRefusal,
      async open() {
        openingRefusal = null;
        if (!stillCurrent()) return null;
        // Native Presence waits for the menu's exit animation. Chrome can suspend
        // that animation in a hidden window, retaining a closed picker and its
        // focus scope indefinitely. Suppress only this owned picker animation for
        // this operation; native state still closes/unmounts it and proves release.
        if (!motion?.isConnected) {
          motion = document.createElement('style');
          motion.textContent = '[role="menu"]:has(> [data-testid="composer-intelligence-picker-content"]),[role="dialog"]:has([data-testid="composer-intelligence-picker-content"]),[role="menu"]:has([data-model-picker-view]),[role="menu"][data-model-picker-view]{animation:none!important}';
          document.head.append(motion);
        }
        // The read-only helper identifies the exact native owner when another menu
        // shares the composer. Never select by translated captions or button order.
        // A cold home editor mounts before its native Chat/Work picker. Workers
        // enter here directly, without the New Chat reuse/catalog preparation.
        // Wait for that surface, then use the same owned Chat transition before
        // interpreting account choices. Work's picker is not a denied Chat model.
        progress('trigger');
        if (!await readyTrigger()) return null;
        progress('chat-surface');
        if (!await prepareChatModelSurface(stillCurrent)) return null;
        // A retained exit-animation node is not an open native menu.
        if (!openPicker()) {
          progress('open');
          const button = await readyTrigger();
          const beforeEnter = await read();
          const selectedBefore = beforeEnter?.choices.find(choice => choice.bucket === beforeEnter.currentBucket);
          const nativeBefore = button?.getAttribute('data-selected-reasoning-effort');
          if (!key(button, 'Enter')) return null;
          if (!await wait(openPicker, 1500)) {
            if (!stillCurrent()) return null;
            // A cold or background button may remount during hydration or ignore synthetic Enter
            // without window focus; re-acquire the trigger and fall back once before failing.
            const retryButton = await readyTrigger();
            if (!retryButton) return null;
            // A native Enter can change effort without mounting the menu.
            // Do not toggle a changed selection again with a fallback Enter/click.
            const afterEnter = await read();
            const selectedAfter = afterEnter?.choices.find(choice => choice.bucket === afterEnter.currentBucket);
            const changedSelection = selectedBefore && selectedAfter &&
              (beforeEnter.version !== afterEnter.version || selectedBefore.id !== selectedAfter.id ||
                selectedBefore.effort !== selectedAfter.effort);
            if (changedSelection || nativeBefore !== retryButton.getAttribute('data-selected-reasoning-effort')) {
              openingRefusal = 'changed'; return null;
            }
            if (!openPicker()) {
              const reopened = retryButton !== button && key(retryButton, 'Enter') && await wait(openPicker, 1000);
              if (!stillCurrent()) return null;
              if (!reopened && !openPicker()) {
                // A second Enter on a remounted trigger can change the selected
                // effort without opening a portal, just like the first Enter.
                const afterRetry = await read();
                if (!stillCurrent()) return null;
                const selectedRetry = afterRetry?.choices.find(choice => choice.bucket === afterRetry.currentBucket);
                const retryChanged = selectedAfter && selectedRetry &&
                  (afterEnter.version !== afterRetry.version || selectedAfter.id !== selectedRetry.id ||
                    selectedAfter.effort !== selectedRetry.effort);
                if (retryChanged || nativeBefore !== retryButton.getAttribute('data-selected-reasoning-effort')) {
                  openingRefusal = 'changed'; return null;
                }
                retryButton.click();
                if (!await wait(openPicker, 1500)) return null;
              }
            }
          }
        }
        progress('read'); return state();
      },
      async close() {
        try {
        if (!stillCurrent()) return false;
        const panel = picker();
        if (!panel) return true;
        const dialog = panel.closest('[role="dialog"]'), active = document.activeElement;
        if (!shown(panel) && !shown(dialog)) return true;
        // Escape belongs inside the picker focus trap, not to its outside trigger.
        // A dispatched key is only an attempt: native unmount/animation owns closure.
        if (!key(panel.contains(active) || dialog?.contains(active) ? active : panel, 'Escape')) return false;
        const closed = Boolean(await wait(() => !shown(picker()) && (!dialog?.isConnected || !shown(dialog))));
        // Rebind passive selection proof to the closed trigger, not the removed
        // menu node. Reading metadata never reopens or changes the picker.
        if (closed && stillCurrent()) await read();
        return closed && stillCurrent();
        } finally { motion?.remove(); motion = null; }
      },
      // `home` is the version to come back to: with no row for it in the list there is no way back, so the
      // list is not used to leave it (#2305: a version in the "Older models" submenu has no row at all).
      hasRetainedRows: () => retainedRows,
      submenus,
      async version(version, home) {
        const before = await state(); if (!before || !stillCurrent()) return null;
        const subToggle = () => {
          const nodes = [...(picker()?.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]') || [])].filter(shown);
          return nodes.length === 1 && nodes[0].getAttribute('aria-disabled') !== 'true' ? nodes[0] : null;
        };
        // Radix portals the older-model menu beside its parent. Only follow the
        // native controller relationship, never an unrelated open menu.
        const submenu = () => {
          const button = subToggle(); if (button?.getAttribute('aria-expanded') !== 'true') return null;
          const linked = button.getAttribute('aria-controls') && document.getElementById(button.getAttribute('aria-controls'));
          const byLabel = button.id && [...document.querySelectorAll('[role="menu"][aria-labelledby]')].filter(n => n.getAttribute('aria-labelledby') === button.id && shown(n));
          const menu = linked || (byLabel?.length === 1 && byLabel[0]);
          return menu && menu.getAttribute('role') === 'menu' && shown(menu) ? menu : null;
        };
        const versionRows = () => [...new Set([picker(), submenu()].flatMap(root => [...(root?.querySelectorAll('[role="menuitemradio"]') || [])]))].filter(shown);
        const label = before.versions.find(v => v.id === version)?.label;
        if (!label) return null;
        const rowProof = () => {
          const rows = versionRows(), checked = rows.filter(node => node.getAttribute('aria-checked') === 'true');
          if (!rows.length) return true; // legacy view transitioned to its slider
          if (checked.length !== 1 || checked[0].getAttribute('aria-disabled') === 'true' ||
              !pickerVersionNamed(checked[0], label)) return false;
          retainedRows = true;
          return true;
        };
        if (before.version === version && rowProof()) return before;
        // The picker may already show the version list (including a checked row).
        // Select that row to return to its effort view; never assume the slider is open.
        // A list that is already on screen has every row it will have: a version with none is not waited for
        // as long as a list still opening (#2305: older models sit in a submenu and have no row here).
        const listWasOpen = versionRows().length > 0;
        if (!listWasOpen) {
          const toggle = [...(picker()?.querySelectorAll('[role="menuitem"][aria-expanded], [role="menuitem"][data-model-picker-view-toggle]') || [])].filter(shown);
          if (toggle.length !== 1 || !stillCurrent()) return null;
          toggle[0].click();
        }
        const homeLabel = home && home !== version ? before.versions.find(v => v.id === home)?.label : undefined;
        if (home && home !== version && !homeLabel) return null;
        if (!listWasOpen && !await wait(() => versionRows().length > 0)) return null;
        const matching = text => versionRows().filter(node => pickerVersionNamed(node, text));
        if ((!matching(label).length || (homeLabel && !matching(homeLabel).length)) && subToggle() && !submenu()) {
          if (!key(subToggle(), 'ArrowRight') || !await wait(submenu, 600)) return null;
        }
        const option = await wait(() => {
          const rows = versionRows().filter(node => pickerVersionNamed(node, label) && node.getAttribute('aria-disabled') !== 'true');
          // The way back must be as usable as the way out: exactly one enabled row, as restoring requires.
          const back = homeLabel ? versionRows().filter(node => pickerVersionNamed(node, homeLabel) && node.getAttribute('aria-disabled') !== 'true') : [];
          return rows.length === 1 && (!homeLabel || back.length === 1) ? rows[0] : null;
        }, listWasOpen ? 600 : 3000);
        const nested = submenu();
        if (nested) {
          const caption = String(subToggle()?.getAttribute('aria-label') || subToggle()?.textContent || 'Older models').trim().slice(0, 80);
          for (const v of before.versions) {
            const matches = versionRows().filter(node => pickerVersionNamed(node,v.label));
            if (matches.length === 1 && nested.contains(matches[0])) submenus.set(v.id,caption || 'Older models');
          }
        }
        // Some native row lists switch to the reasoning slider even for an
        // explicit row. Remember row identity only when the checked source and
        // the selected destination are both proven; a bare legacy list is not proof.
        const checkedBefore = versionRows().filter(n => n.getAttribute('aria-checked') === 'true');
        const originLabel = before.versions.find(v => v.id === before.version)?.label;
        const identifiedList = originLabel && checkedBefore.length === 1 &&
          checkedBefore[0].getAttribute('aria-disabled') !== 'true' && pickerVersionNamed(checkedBefore[0], originLabel);
        if (!key(option, 'Enter')) return null;
        const selected = await state(next => next.version === version && rowProof());
        if (selected && identifiedList && shown(picker()?.querySelector('[data-reasoning-slider] [role="slider"]')?.parentElement))
          retainedRows = true;
        return selected;
      },
      // Capture the website's own translated, currently visible lane name. Never use
      // display text as an execution identity or touch a locked/unreadable step.
      async laneCaptions(initial) {
        const choices = initial.choices, order = initial.lanes ?? choices.map(c => c.bucket);
        if (order.length < 2 || order.length !== choices.length || order.length > 12 || choices.some(c => !c.available)) return;
        const caption = bucket => {
          const panel = picker();
          const control = panel?.querySelector('[role="menuitem"][data-reasoning-slider] [role="slider"]');
          if (!control || Number(control.getAttribute('aria-valuemin')) !== 0 ||
              Number(control.getAttribute('aria-valuemax')) !== order.length - 1 ||
              Number(control.getAttribute('aria-valuenow')) !== order.indexOf(bucket)) return '';
          const nodes = [...panel.querySelectorAll('[role="menuitem"][aria-label]')].filter(n =>
            shown(n) && !n.hasAttribute('data-reasoning-slider') && !n.hasAttribute('aria-keyshortcuts') && !n.hasAttribute('aria-haspopup'));
          if (nodes.length !== 1) return '';
          const name = String(nodes[0].innerText ?? nodes[0].textContent ?? '').replace(/\s+/g,' ').trim();
          return name && name.length <= 80 && name !== nodes[0].getAttribute('aria-label') ? name : '';
        };
        if (!caption(initial.currentBucket)) return; // Different layout: use observed model name + app effort translation.
        const captions = new Map();
        try {
          for (const bucket of order) {
            if (!stillCurrent()) throw new Error('inspection interrupted');
            const state = await this.bucket(bucket);
            const expected = choices.find(c => c.bucket === bucket);
            const actual = state?.choices.find(c => c.bucket === state.currentBucket);
            if (state?.version !== initial.version || actual?.bucket !== bucket || actual.id !== expected.id ||
                actual.effort !== expected.effort || !actual.available) throw new Error('lane changed');
            const name = caption(bucket);
            if (!name) break;
            captions.set(bucket,name);
          }
        } finally {
          if (!stillCurrent()) throw new Error('inspection interrupted');
          const restored = await this.bucket(initial.currentBucket);
          if (restored?.version !== initial.version || restored.currentBucket !== initial.currentBucket)
            throw new Error('lane restore failed');
        }
        // A stale header cannot label two different stops. Fall back instead of guessing.
        if (captions.size === order.length && new Set(captions.values()).size === captions.size)
          for (const c of choices) c.pickerCaption = captions.get(c.bucket);
      },
      async bucket(bucket) {
        let current = await state();
        const press = direction => {
          const controls = [...(picker()?.querySelectorAll('[role="menuitem"][aria-keyshortcuts]') || [])].filter(node => shown(node) && node.getAttribute('aria-keyshortcuts').includes('ArrowRight'));
          return controls.length === 1 && key(controls[0], direction);
        };
        for (let count = 0; current && count < 48; count++) {
          if (current.currentBucket === bucket) return current;
          // The slider moves through every native lane, also those the reader skipped (#1905).
          const order = current.lanes ?? current.choices.map(c => c.bucket);
          const from = order.indexOf(current.currentBucket), to = order.indexOf(bucket);
          if (from < 0 || to < 0) return null;
          const step = to > from ? 1 : -1, direction = step > 0 ? 'ArrowRight' : 'ArrowLeft';
          let at = from + step;
          if (!press(direction)) {
            const panel = picker(), checked = [...(panel?.querySelectorAll('[role="menuitemradio"][aria-checked="true"]') || [])].filter(shown);
            const label = current.versions.find(v => v.id === current.version)?.label;
            if (checked.length !== 1 || !label || !pickerVersionNamed(checked[0], label) ||
                checked[0].getAttribute('aria-disabled') === 'true' || !key(checked[0], 'Escape') ||
                !await wait(() => !openPicker()) || !stillCurrent()) return null;
            // Some direct rows have no effort slider at all. Never move a
            // different control or infer an effort from a matching caption.
            const reopened = await this.open();
            if (reopened?.version !== current.version || reopened.currentBucket !== current.currentBucket || !press(direction)) return null;
          }
          // On a lane it cannot read the picker reads as nothing: that proves the move, and the
          // next key goes on toward a lane it can read. Nothing is selected on the way.
          while (at !== to && !current.choices.some(c => c.bucket === order[at])) {
            if (!await wait(async () => !await read()) || !press(direction)) return null;
            at += step;
          }
          const version = current.version, expected = order[at];
          current = await state(next => next.version === version && next.currentBucket === expected);
        }
        return null;
      }
    };
  }
  // The current native picker or closed trigger carries the MAIN-world snapshot.
  // The route stamp prevents a retained composer from lending another chat proof.
  function visibleModelSelection(includeRow = false, refresh = false) {
    // Don't trust an earlier passive stamp while the app was authorizing, inserting a
    // mention, or opening an editor. The MAIN helper answers in this JS turn or fails closed.
    if (refresh && window.dispatchEvent(new Event('clf-picker-check', { cancelable: true }))) return null;
    const node = document.querySelector(PICKER) || modelPickerTrigger();
    if (node?.getAttribute('data-clf-selected-route') !== location.pathname) return null;
    const model = node?.getAttribute('data-clf-selected-model'), reasoningEffort = node?.getAttribute('data-clf-selected-effort');
    return model && /^[a-zA-Z0-9._-]{1,80}$/.test(model) && ['none','minimal','low','medium','high','xhigh','max','ultra','pro'].includes(reasoningEffort)
      ? { model, reasoningEffort, ...(includeRow && node.getAttribute('data-clf-selected-row') ? { pickerRow: node.getAttribute('data-clf-selected-row') } : {}) } : null;
  }
  /**
   * Whether a borrowed chat can serve account model discovery. A chat still set to a model the
   * account no longer lists (GPT-5.6 Sol after GPT-6, VM 2026-10-08) has no selected version and no
   * effort lanes, so the reader rightly refuses it; discovery elected that tab anyway and timed out
   * with picker_unavailable. The Chat/Work toggle changes the picker first, so it defers to it.
   */
  async function modelPickerReadable() {
    if ([...document.querySelectorAll('[role="radio"][data-tpp-toggle-value]')].some(node => !node.closest(OWN_SURFACES) && node.getClientRects().length > 0)) return true;
    return Boolean(await readPickerState());
  }
  /** Account model discovery belongs to Chat; Work mounts a different picker.
   * The caller owns one idle document and verifies draft/epoch before and after this transition. */
  async function prepareChatModelSurface(stillCurrent = () => true) {
    const radios = () => [...document.querySelectorAll('[role="radio"][data-tpp-toggle-value]')]
      .filter(node => !node.closest(OWN_SURFACES) && node.getClientRects().length > 0);
    const state = () => {
      const nodes = radios(), chat = nodes.filter(node => node.getAttribute('data-tpp-toggle-value') === 'chatgpt'),
        work = nodes.filter(node => node.getAttribute('data-tpp-toggle-value') === 'work');
      return chat.length === 1 && work.length === 1 ? { chat: chat[0], work: work[0] } : null;
    };
    if (!stillCurrent()) return false;
    const before = state();
    // Existing ordinary conversations do not expose the new-chat surface toggle.
    if (!before) return radios().length === 0;
    if (before.chat.getAttribute('aria-checked') === 'true') return true;
    if (before.work.getAttribute('aria-checked') !== 'true' || before.chat.disabled || before.chat.getAttribute('aria-disabled') === 'true') return false;
    return new Promise(resolve => {
      let done = false;
      const finish = value => { if (done) return; done = true; observer.disconnect(); clearTimeout(timer); resolve(value); };
      const check = () => {
        if (!stillCurrent()) return finish(false);
        const next = state();
        if (next?.chat.getAttribute('aria-checked') === 'true' && next.work.getAttribute('aria-checked') === 'false') finish(true);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      const timer = setTimeout(() => finish(false), 5000);
      before.chat.click(); check();
    });
  }
  // This is a local picker-row key, never a provider slug. Resolve it only
  // against the account's current native version IDs; collisions fail closed.
  function pickerRowId(version) {
    let n = 2166136261;
    for (let i = 0; i < version.length; i++) n = Math.imul(n ^ version.charCodeAt(i), 16777619);
    return 'cos-row-' + (n >>> 0).toString(16).padStart(8, '0');
  }
  function uniqueRow(state, key) {
    const matches = state?.versions.filter(v => pickerRowId(v.id) === key.slice(0, 16));
    return matches?.length === 1 ? matches[0] : null;
  }
  function rowCatalog(states, submenus, complete) {
    const rows = [];
    for (const state of states.values()) {
      const key = pickerRowId(state.version), row = uniqueRow(state, key);
      if (!row) continue;
      const parent = submenus.get(state.version);
      const section = parent ? {pickerSubmenu: parent} : {};
      const available = state.choices.filter(c => c.available);
      const describe = (lanes, efforts) => lanes.filter(c => efforts.includes(c.effort)).map(c => ({effort: c.effort, name: c.label, providerModel: c.id, ...(c.pickerCaption ? {caption: c.pickerCaption} : {}), order: (state.lanes ?? state.choices.map(x => x.bucket)).indexOf(c.bucket)}));
      // A repeated effort under the same row cannot identify a unique lane.
      if (state.choices.some(c => state.choices.some(other => other.effort === c.effort && other.id !== c.id))) {
        for (const id of new Set(available.map(c => c.id))) {
          const lanes = available.filter(c => c.id === id);
          const efforts = lanes.filter(c => lanes.filter(other => other.effort === c.effort).length === 1).map(c => c.effort);
          if (efforts.length) if (key.length + 1 + id.length <= 80) rows.push({...section, id: key + '-' + id, label: (row.label + ' · ' + lanes[0].familyLabel).slice(0, 80), efforts, aliases: [],
            pickerLanes: describe(lanes, efforts)});
        }
        continue;
      }
      const efforts = available.filter(c => available.filter(other => other.effort === c.effort).length === 1).map(c => c.effort);
      if (efforts.length) rows.push({...section, id: key, label: row.label, efforts, aliases: [], pickerLanes: describe(available, efforts)});
    }
    // A previous release recorded provider slugs, not row IDs. Only recover a slug
    // when the COMPLETE native account (even its locked lanes) gives it one owner
    // and that slug offers every effort exposed by the destination. Never equate
    // Standard/Instant with the explicit Sol row just because the slugs agree.
    if (complete) {
      const owners = new Map(), modelIds = new Set(rows.map(r => r.id));
      for (const state of states.values()) for (const c of state.choices) {
        if (!owners.has(c.id)) owners.set(c.id,new Set());
        owners.get(c.id).add(state.version);
      }
      for (const row of rows) {
        const owner = [...states.values()].find(s => pickerRowId(s.version) === row.id.slice(0,16));
        if (!owner) continue;
        const offered = owner.choices.filter(c => c.available && (row.id.length === 16 || row.id.slice(17) === c.id));
        const ids = new Set(offered.map(c => c.id));
        if (ids.size !== 1) continue;
        const id = offered[0].id;
        if (!modelIds.has(id) && owners.get(id)?.size === 1 &&
            row.efforts.every(e => offered.filter(c => c.effort === e).length === 1)) row.aliases = [id];
      }
    }
    return rows;
  }
  function collectModelChoices(result, state) {
    // Legacy pickers still display families. Keep the specific native rows and
    // lanes actually observed beneath them for restoring scoped selections.
    const rows = rowCatalog(new Map([[state.version, state]]), new Map(), false);
    for (const choice of state.choices.filter(c => c.available)) {
      const entry = result.get(choice.familyId) || { id: choice.familyId, label: choice.familyLabel, efforts: [], aliases: [] };
      if (!entry.efforts.includes(choice.effort)) entry.efforts.push(choice.effort);
      if (!entry.aliases.includes(choice.id)) entry.aliases.push(choice.id);
      for (const row of rows) {
        if (!row.pickerLanes.some(l => l.providerModel === choice.id && l.effort === choice.effort)) continue;
        const lanes = entry.legacyPickerRows ??= [];
        if (lanes.length < 128 && !lanes.some(l => l.row === row.id && l.effort === choice.effort)) {
          lanes.push({ row: row.id, label: row.label, providerModel: choice.id, effort: choice.effort });
        }
      }
      result.set(choice.familyId, entry);
    }
  }
  // A separately reported native reasoning trigger is additional proof only
  // when MAIN has stamped it as the owner of this route. Legacy pickers have
  // no such control, and do not require one.
  function nativeReasoningOwned() {
    const trigger = modelPickerTrigger();
    return trigger?.getAttribute('data-composer-navigation-target') === 'reasoning' &&
      trigger.getAttribute('data-clf-picker-route') === location.pathname;
  }
  // With the shared allowance used up, ChatGPT forces the account onto its Instant fallback and shows it
  // locked. The native reasoning control then keeps the saved preference (Medium) instead of the effective
  // effort, so its value says nothing about this lane (#2571: model slug gpt-instant-fallback, effort none,
  // native medium). Only this one slug on the Instant lane is excused from the value comparison, and only
  // while the control is still route-owned. Elsewhere nothing changes: the comparison still runs for none/low/
  // medium/high on a route-owned control, and still passes without one for legacy layouts and other efforts.
  const INSTANT_FALLBACK_MODEL = /^gpt-instant-fallback$/;
  function nativeReasoningMatches(choice, nativeOwned, onFallback) {
    // Fiber can retain High while the separate native control says Medium or
    // disappears. Preserve the old layout and non-standard effort mappings.
    const effort = choice?.effort;
    const native = nativeOwned ? modelPickerTrigger() : null;
    const owned = native?.getAttribute('data-composer-navigation-target') === 'reasoning' &&
      native.getAttribute('data-clf-picker-route') === location.pathname;
    if (owned && effort === 'none' && INSTANT_FALLBACK_MODEL.test(choice.id || '') &&
        native.getAttribute('data-selected-reasoning-effort') !== 'none') {
      if (typeof onFallback === 'function') onFallback();
      return true;
    }
    return !nativeOwned || !['none', 'low', 'medium', 'high'].includes(effort) ||
      (owned && native.getAttribute('data-selected-reasoning-effort') === effort);
  }
  async function inspectModelSettings(stillCurrent = () => true, failure = () => {}, cleanupCurrent = stillCurrent, scopedCatalog = true) {
    let interrupted = false, cleaning = false, ownershipLost = false, inspectedPanel = null;
    const route = location.pathname;
    const interrupt = event => { if (event.isTrusted) ownershipLost = true; };
    const owned = () => {
      const panel = cleaning && document.querySelector(PICKER);
      if (location.pathname !== route || !cleanupCurrent() || (panel && inspectedPanel && panel !== inspectedPanel)) ownershipLost = true;
      return !ownershipLost;
    };
    const inspecting = () => {
      if (!owned() || !stillCurrent()) interrupted = true;
      return !interrupted;
    };
    const canTouch = () => {
      const active = inspecting();
      if (!cleaning) return active;
      // Busy/expiry can revoke inspection, not cleanup of this same picker.
      // A replacement panel or a person's native input revokes ownership instead.
      return owned();
    };
    if (!inspecting()) return null;
    let nativeOwned = nativeReasoningOwned();
    const ui = modelPickerAccess(canTouch, () => { nativeOwned = nativeOwned || nativeReasoningOwned(); });
    const result = new Map(), observedRows = new Map();
    let original = null, previous = null, restored = false, closed = false, skipped = 0, fallback = false;
    const onFallback = () => { fallback = true; };
    document.addEventListener('pointerdown', interrupt, true);
    document.addEventListener('keydown', interrupt, true);
    try {
      // Opening the native picker can itself change a conversation's model.
      // Capture the closed trigger first; never adopt that changed row as home.
      const inExistingChat = /\/c\/[^/]+/.test(location.pathname);
      const beforeOpen = inExistingChat ? await readPickerState() : null;
      if (inExistingChat && !beforeOpen) { failure('picker_unavailable'); return null; }
      original = beforeOpen;
      previous = original?.choices.find(c => c.bucket === original.currentBucket);
      const opened = await ui.open();
      inspectedPanel = document.querySelector(PICKER);
      if (!opened) { failure(ui.openingRefusal() === 'changed' ? 'restore_failed' : 'picker_unavailable'); return null; }
      if (!original) { original = opened; previous = original.choices.find(c => c.bucket === original.currentBucket); }
      const entered = opened.choices.find(c => c.bucket === opened.currentBucket);
      if (opened.version !== original.version || opened.currentBucket !== original.currentBucket ||
          entered?.id !== previous?.id || entered?.effort !== previous?.effort) { failure('model_unconfirmed'); return null; }
      if (!nativeReasoningMatches(previous, nativeOwned, onFallback)) { failure('restore_failed'); return null; }
      // One observation per version, not one mutation per effort. Computed choices
      // include account/workspace denials which the raw global preset list does not prove.
      // A version that cannot be read (#2305: ChatGPT's older models sit in a submenu with no row in the
      // version list) is skipped and named; one such version used to fail the whole catalog.
      // The version the picker opened on is read as it stands. Leaving it needs a row to come back to: a
      // current version with none (also in the submenu) is never left, so the picker is not moved off it.
      await ui.laneCaptions(original);
      observedRows.set(original.version, original);
      collectModelChoices(result, original);
      for (const version of original.versions) {
        if (!inspecting()) break;
        if (version.id === original.version) continue;
        const state = await ui.version(version.id, original.version);
        if (!inspecting()) break;
        if (!state) { skipped += 1; continue; }
        inspectedPanel = document.querySelector(PICKER);
        await ui.laneCaptions(state);
        observedRows.set(state.version, state);
        collectModelChoices(result, state);
      }
      if (!result.size) throw new Error('model_unconfirmed');
    } catch { failure('model_unconfirmed'); result.clear(); }
    finally {
      cleaning = true;
      const matchesOriginal = state => {
        const selected = state?.choices.find(c => c.bucket === state.currentBucket);
        return state?.version === original?.version && selected && previous &&
          selected.id === previous.id && selected.familyId === previous.familyId && selected.effort === previous.effort;
      };
      try {
        if (original && canTouch()) {
          const at = await ui.state();
          // A picker that never left the opening version is already home. If it
          // has been closed externally, never reopen it to repair the selection.
          if (matchesOriginal(at)) restored = true;
          else if (document.querySelector(PICKER) && canTouch() &&
              (at?.version === original.version || await ui.version(original.version))) {
            restored = Boolean(matchesOriginal(await ui.bucket(original.currentBucket)));
          }
        }
      } catch { restored = false; }
      finally {
        try { closed = await ui.close(); }
        catch { closed = false; }
        try {
          // Escape itself can change the selection (#2085). Verify the closed
          // native state before allowing any catalog to replace the saved one.
          if (restored && closed) restored = Boolean(canTouch() && matchesOriginal(await readPickerState()) && canTouch() &&
            nativeReasoningMatches(previous, nativeOwned || nativeReasoningOwned(), onFallback));
        } catch { restored = false; }
        finally {
          document.removeEventListener('pointerdown', interrupt, true);
          document.removeEventListener('keydown', interrupt, true);
        }
      }
    }
    if (!restored) failure('restore_failed');
    if (!closed) failure('picker_close_failed');
    if (!inspecting()) { failure('inspection_failed'); return null; }
    if (!restored || !closed || !result.size) return null;
    if (skipped) failure('versions_skipped');
    // The catalog is the account's own: the Instant fallback only, named so the app logs why (#2571).
    if (fallback) failure('instant_fallback');
    return scopedCatalog && ui.hasRetainedRows() ? rowCatalog(observedRows, ui.submenus, !skipped && observedRows.size === original.versions.length) : [...result.values()];
  }
  /**
   * Why the last model/effort selection was not confirmed, in a few words for the log and the failure
   * text (#2085): a report said "could not be confirmed" for 40 workers and nothing said which step
   * had failed or what the picker offered. Reset by every selection; empty after a success.
   */
  let modelSelectionWhy = '';
  /** The models and efforts the picker offered, from every version read, as one short line (capped). */
  const offeredSummary = choices => safe(() => {
    const byFamily = new Map();
    for (const choice of choices ?? []) {
      if (choice.available === false) continue;
      const key = choice.familyId || choice.id; const efforts = byFamily.get(key) ?? new Set(); if (choice.effort) efforts.add(choice.effort); byFamily.set(key, efforts);
    }
    return [...byFamily].slice(0, 6).map(([key, efforts]) => `${String(key).slice(0, 24)}:${[...efforts].join('/')}`).join(' ').slice(0, 160);
  }, '');
  async function selectModelSettings(model, effort, stillCurrent = () => true, diagnostic, onCatalog) {
    modelSelectionWhy = '';
    const started = Date.now(), pair = choice => choice ? { model: choice.id, effort: choice.effort } : null;
    const trace = { attempt: 1, phase: 'passive', outcome: 'pending', failure: null, failedPhase: null, failedVersion: null,
      requested: { model: model || null, effort: effort || null }, resolved: null,
      before: null, selected: null, after: null, targetVersion: null, observedVersion: null,
      restore: 'not-needed', closed: null, offered: [], offeredTruncated: false, elapsedMs: 0,
      visibility: document.visibilityState === 'hidden' ? 'hidden' : 'visible' };
    const publish = () => {
      trace.elapsedMs = Math.min(600000, Math.max(0, Date.now() - started));
      // A diagnostic receiver cannot change selection state or turn a report failure into a Send failure.
      if (typeof diagnostic === 'function') try { diagnostic(JSON.parse(JSON.stringify(trace))); } catch {}
    };
    const phase = (value, version = null) => { trace.phase = value; trace.targetVersion = version; publish(); };
    const observe = state => {
      if (!state) return;
      const now = pair(state.choices.find(choice => choice.bucket === state.currentBucket));
      if (now) trace.after = now;
      if (!trace.before && trace.after) trace.before = trace.after;
      trace.observedVersion = state.version;
      for (const choice of state.choices) {
        if (trace.offered.some(prior => prior.model === choice.id && prior.effort === choice.effort && prior.available === choice.available)) continue;
        if (trace.offered.length === 16) { trace.offeredTruncated = true; continue; }
        trace.offered.push({ ...pair(choice), available: choice.available });
      }
    };
    const selectionFailed = (reason, code) => {
      modelSelectionWhy = reason;
      if (trace.failedPhase === null) { trace.failedPhase = trace.phase; trace.failedVersion = trace.targetVersion; trace.failure = !stillCurrent() ? 'owner-lost' : code || 'unknown'; }
      return false;
    };
    // The shown Instant fallback was accepted although the native control kept another value (#2571).
    const onFallback = () => { trace.lockedFallback = true; };
    const confirmAfterClose = async (expected, version, nativeOwned) => {
      if (!stillCurrent()) return selectionFailed('the chat changed meanwhile', 'owner-lost');
      const after = await readPickerState(); observe(after);
      const current = after?.choices.find(choice => choice.bucket === after.currentBucket);
      if (!stillCurrent()) return selectionFailed('the chat changed meanwhile', 'owner-lost');
      return after?.version === version && current?.available === true &&
        current.id === expected.id && current.familyId === expected.familyId &&
        current.effort === expected.effort && (!scoped || selectedModelMatches(after, current)) && nativeReasoningMatches(current, nativeOwned || nativeReasoningOwned(), onFallback) ||
        selectionFailed('the model or reasoning effort changed after closing the picker', 'changed');
    };
    let result = false, discovered = null;
    const scoped = /^cos-row-[0-9a-f]{8}(?:-[a-zA-Z0-9._-]+)?$/.test(model || '');
    const selectedModelMatches = (state, choice) => scoped
      ? uniqueRow(state, model)?.id === state?.version && (!model.slice(17) || model.slice(17) === choice.id) &&
        state.choices.filter(l => l.available && l.effort === choice.effort && (!model.slice(17) || l.id === model.slice(17))).length === 1
      : !model || choice.id === model || choice.familyId === model;
    const choose = async () => {
      if (!model && !effort) return true;
      let nativeOwned = nativeReasoningOwned();
      // The page's own picker state, read without opening anything. A worker tab opens with its model
      // in the address and ChatGPT applies it; opening the picker only to prove that left its closing
      // animation unfinished in a hidden, throttled tab, its focus scope hid the composer, and every
      // worker failed "after model selection" (#1086). The same account-evaluated proof as below.
      if (!document.querySelector(PICKER)) {
        const passive = await readPickerState(); observe(passive);
        const now = passive?.choices.find(choice => choice.bucket === passive.currentBucket);
        nativeOwned = nativeOwned || nativeReasoningOwned();
        if (!stillCurrent()) return selectionFailed('the chat changed meanwhile', 'owner-lost');
        if (now?.available && selectedModelMatches(passive, now) &&
            (!effort || now.effort === effort) && nativeReasoningMatches(now, nativeOwned, onFallback)) {
          trace.resolved = pair(now); trace.selected = pair(now); return stillCurrent();
        }
      }
      phase('open');
      const ui = modelPickerAccess(stillCurrent, state => { observe(state); nativeOwned = nativeOwned || nativeReasoningOwned(); }, phase), original = await ui.open();
      if (!original) {
        // A native Enter on the trigger can move the effort without mounting the menu, and the
        // guard rightly refuses a second Enter after that. When the move landed exactly on what was
        // asked for, the page already shows the request: the same passive proof as before opening
        // confirms it, and the wake or worker start is not reported as an unreadable picker (#2298).
        if (ui.openingRefusal() === 'changed') {
          const passive = await readPickerState(); observe(passive);
          const now = passive?.choices.find(choice => choice.bucket === passive.currentBucket);
          nativeOwned = nativeOwned || nativeReasoningOwned();
          if (stillCurrent() && now?.available && selectedModelMatches(passive, now) &&
              (!effort || now.effort === effort) && nativeReasoningMatches(now, nativeOwned, onFallback)) {
            trace.resolved = pair(now); trace.selected = pair(now);
            phase('close'); const closed = trace.closed = await ui.close();
            if (!closed) return selectionFailed('the picker did not close', 'close-failed');
            return confirmAfterClose(now, passive.version, nativeOwned);
          }
        }
        // Keep the existing user-visible failure wording; the structured log
        // distinguishes a guarded selection drift from an unreadable picker.
        selectionFailed('the picker did not open or could not be read', ui.openingRefusal() || 'unreadable');
        phase('close'); trace.closed = await ui.close(); return false;
      }
      nativeOwned = nativeOwned || nativeReasoningOwned();
      // Account-evaluated exact selection is already proof; visiting unrelated
      // versions can reset it or fail unnecessarily. Captions and denied choices
      // do not qualify, and native closure still has to succeed.
      const current = original.choices.find(choice => choice.bucket === original.currentBucket);
      if (current?.available && (model && selectedModelMatches(original, current)) &&
          (!effort || current.effort === effort)) {
        trace.resolved = pair(current); trace.selected = pair(current);
        phase('close'); const closed = trace.closed = await ui.close();
        if (!closed) return selectionFailed('the picker did not close', 'close-failed');
        return confirmAfterClose(current, original.version, nativeOwned);
      }
      // A native control observed before selection must still be corroborated at close,
      // even if provider transitions remove its ownership marker in the meantime.
      let selected = false, closed = false, expectedChoice = null, expectedVersion = null;
      try {
        // Exact provider slug is preferred. Existing saved display slugs may resolve
        // only to an actually observed, available pair; never to an account default.
        const requestedRow = scoped ? uniqueRow(original, model) : null;
        if (scoped && !requestedRow) return selectionFailed('the requested native model row is unavailable', 'not-offered');
        const name = normalizeModelLabel(model);
        // Effort only keeps the current model: its efforts, never another model's (CodeRabbit on #1972).
        // An unreadable current model offers nothing, so the request stays unconfirmed.
        const modelRank = choice => scoped ? (!model.slice(17) || choice.id === model.slice(17) ? 2 : 0) : !model ? (current?.familyId && choice.familyId === current.familyId ? 2 : 0)
          : choice.familyId === model || choice.id === model ? 2
          : name && normalizeModelLabel(choice.familyLabel) === name ? 1 : 0;
        // Every available choice of the requested model, read once across versions, so the effort
        // can be resolved against what the account actually offers before anything is moved.
        const offered = [], seen = [], skipped = [];
        const catalog = typeof onCatalog === 'function' ? new Map() : null;
        const versions = original.versions.map(v => v.id).sort().join('\u0000');
        let complete = true;
        // The opening version first, as it stands and without opening the version list: an exact request that it
        // already offers (a model id and effort it holds) is selected right there. Opening the list is the step that
        // can leave the picker with no row to come back by (#2305), so it is only taken when the request needs it.
        // A model-only request takes the opening version's choices of that one model; the later rules still pick
        // among them (the current lane first) and keep the ambiguity checks.
        const exactHere = scoped && original.version !== requestedRow.id ? [] : original.choices.filter(choice => choice.available && modelRank(choice) === 2);
        const direct = effort ? exactHere.filter(choice => choice.effort === effort)
          : model && new Set(exactHere.map(choice => choice.familyId)).size === 1 ? exactHere : [];
        if (direct.length === 1 || (!effort && direct.length > 1)) {
          seen.push(...original.choices);
          for (const choice of direct) offered.push({ version: original.version, choice, rank: 2 });
        } else
        for (const version of [original.versions.find(v => v.id === original.version), ...original.versions.filter(v => v.id !== original.version)].filter(Boolean)) {
          if (scoped && version.id !== requestedRow.id) continue;
          phase('enumerate-version', version.id);
          // A version with no row to open (#2305: older models sit in a submenu) is skipped and named, not fatal.
          // The opening version is read as it stands, never opened: with no usable row for it there would be no way
          // back. Another version is entered only while the opening version's row can bring the picker back, so a
          // request that fails after leaving can still restore the chat's model. When it cannot, a model that lives
          // elsewhere is refused as unreadable instead of moving the picker (Haz and CodeRabbit on #2307).
          const state = version.id === original.version ? original : await ui.version(version.id, original.version);
          if (!state) { skipped.push(version.id); continue; }
          if (catalog) {
            complete = complete && state.versions.map(v => v.id).sort().join('\u0000') === versions;
            collectModelChoices(catalog, state);
          }
          for (const choice of state.choices) {
            seen.push(choice);
            const rank = choice.available ? modelRank(choice) : 0;
            if (rank) offered.push({ version: version.id, choice, rank });
          }
        }
        // A successful selection can still have read only part of the account catalog (#2305).
        if (catalog && !scoped && !ui.hasRetainedRows() && complete && !skipped.length && catalog.size) discovered = [...catalog.values()];
        /*
         * An effort the account no longer offers resolves to the nearest one it does.
         *
         * ChatGPT's newer model picker replaced its effort ladder: measured on 2026-09-26, the thinking
         * models offer `medium`, `high` and `max`, and the step the UI now labels "Sehr hoch" is `max`.
         * `xhigh` is simply gone. A saved `multiAgent.defaultReasoning = xhigh` therefore matched no
         * choice at all, and every worker spawn failed outright with "The requested model or reasoning
         * is unavailable" — worker-11, -12 and -13 in one homelab run, each one work the prime then had
         * to do itself or abandon.
         *
         * Nearest by position in the shared vocabulary, ties upward: the request asked for at least
         * this much reasoning, so the step above honours it better than the step below. Only within the
         * requested model — a missing model still refuses, because picking a different model is not a
         * rounding decision.
         */
        // What a version that could not be read holds is unknown: a model found nowhere may be in it, and an
        // effort missing from the readable ones may be in it, so neither is refused as absent or rounded.
        const unreadable = () => { phase('enumerate-version', skipped[0]); return selectionFailed('a model version could not be read', 'unreadable'); };
        if (skipped.length) trace.skippedVersions = skipped.slice(0, 16);
        if (skipped.length && !offered.length) return unreadable();
        phase('resolve');
        let wantedEffort = effort;
        if (!scoped && effort && offered.length && !offered.some(entry => entry.choice.effort === effort)) {
          if (skipped.length) return unreadable();
          const ladder = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
          const target = ladder.indexOf(effort);
          const efforts = [...new Set(offered.map(entry => entry.choice.effort))].filter(value => ladder.includes(value));
          if (target >= 0 && efforts.length) {
            efforts.sort((a, b) => {
              const da = Math.abs(ladder.indexOf(a) - target), db = Math.abs(ladder.indexOf(b) - target);
              return da - db || ladder.indexOf(b) - ladder.indexOf(a);
            });
            wantedEffort = efforts[0];
          }
        }
        const candidates = offered.filter(entry => !wantedEffort || entry.choice.effort === wantedEffort);
        // An earlier version's display name cannot shadow a later exact execution id.
        // Captions such as High are effort labels, never model-name aliases. Repeated
        // Latest/version entries may describe the same pair; distinct families may not.
        const rank = Math.max(0, ...candidates.map(candidate => candidate.rank));
        const matches = candidates.filter(candidate => candidate.rank === rank);
        // An exact match may sit in a version that could not be read, and a display-name match must not stand in for it.
        if (model && skipped.length && rank < 2) return unreadable();
        if (!matches.length) return selectionFailed(`${model ? `model ${String(model).slice(0, 30)}` : 'the current model'}${wantedEffort ? ` with ${wantedEffort}` : ''} is not offered; the picker offers ${offeredSummary(seen) || 'nothing readable'}`, 'not-offered');
        if (scoped && matches.length !== 1 && wantedEffort) return selectionFailed('more than one lane matches the requested row and effort', 'ambiguous-choice');
        if (!scoped && model && new Set(matches.map(candidate => candidate.choice.familyId)).size !== 1) return selectionFailed('more than one model matches the request', 'ambiguous-model');
        if (model && wantedEffort && new Set(matches.map(candidate => `${candidate.choice.id}\u0000${candidate.choice.effort}`)).size !== 1) return selectionFailed('more than one choice matches the request', 'ambiguous-choice');
        const wanted = matches.find(candidate => candidate.version === original.version && candidate.choice.bucket === original.currentBucket) || matches[0];
        const choice = wanted.choice; trace.resolved = pair(choice);
        phase('select-version', wanted.version);
        const state = await ui.version(wanted.version, original.version);
        // Versions can change while traversing the UI. Revalidate before moving its slider.
        if (!state?.choices.some(next => next.bucket === choice.bucket && next.available && next.id === choice.id && next.effort === choice.effort)) return selectionFailed('the picker changed while it was read', 'changed');
        phase('select-effort', wanted.version);
        const after = await ui.bucket(choice.bucket);
        const confirmed = after?.choices.find(c => c.bucket === after.currentBucket);
        trace.selected = pair(confirmed);
        selected = stillCurrent() && after?.version === wanted.version && confirmed?.available === true && confirmed.id === choice.id && confirmed.effort === choice.effort;
        if (selected) { expectedChoice = choice; expectedVersion = wanted.version; }
        if (!selected) selectionFailed(!stillCurrent() ? 'the chat changed meanwhile'
          : `the picker showed ${confirmed ? `${String(confirmed.id).slice(0, 24)}/${confirmed.effort}` : 'nothing readable'} after choosing ${String(choice.id).slice(0, 24)}/${choice.effort}`, !stillCurrent() ? 'owner-lost' : 'mismatch');
      } finally {
        if (!selected) {
          trace.restore = 'skipped';
          if (stillCurrent()) {
            trace.restore = 'failed'; phase('restore-version', original.version);
            // A picker that never left the opening version is already home, whichever view it shows.
            const at = await ui.state();
            if (at?.version === original.version || await ui.version(original.version)) {
              phase('restore-effort', original.version);
              const restored = await ui.bucket(original.currentBucket);
              const prior = original.choices.find(choice => choice.bucket === original.currentBucket);
              const actual = restored?.choices.find(choice => choice.bucket === restored.currentBucket);
              if (actual?.id === prior?.id && actual?.effort === prior?.effort) trace.restore = 'confirmed';
            }
          }
        }
        if (selected) nativeOwned = nativeOwned || nativeReasoningOwned();
        phase('close'); closed = trace.closed = await ui.close();
      }
      if (selected && !closed) return selectionFailed('the picker did not close', 'close-failed');
      return selected && closed && confirmAfterClose(expectedChoice, expectedVersion, nativeOwned);
    };
    try {
      result = await choose();
      if (result && discovered && stillCurrent()) try { onCatalog(discovered); } catch { /* Catalog collection never controls Send. */ }
      return result;
    }
    finally {
      if (!result && !modelSelectionWhy) selectionFailed(!stillCurrent() ? 'the chat changed meanwhile' : 'the selection was not confirmed', !stillCurrent() ? 'owner-lost' : 'unknown');
      trace.outcome = result ? 'confirmed' : 'failed';
      publish();
    }
  }

  /**
   * Whether ChatGPT's sidebar lists this Project (#1759): true or false only when its Projects
   * section is open, the section that holds the New project control. Every Project has a row there,
   * collapsed or not, naming its id (measured 2026-10-23). A closed sidebar or a collapsed section
   * lists nothing and proves nothing, so the answer is then null.
   */
  function sidebarListsProject(id) {
    return safe(() => {
      const wanted = String(id || '').toLowerCase();
      const sections = [...document.querySelectorAll('[data-app-action-sidebar-section]')]
        .filter(section => section.querySelector('[data-app-action-sidebar-project-create]'));
      if (sections.length !== 1 || sections[0].getAttribute('data-app-action-sidebar-section-collapsed') !== 'false') return null;
      return [...sections[0].querySelectorAll('[data-app-action-sidebar-project-id]')]
        .some(row => row.getAttribute('data-app-action-sidebar-project-id').toLowerCase() === wanted);
    }, null);
  }

  function projectHomeId(pathname = location.pathname) {
    return /^\/g\/(g-p-[0-9a-f]{32})(?:-[^/]+)?\/project\/?$/i.exec(pathname)?.[1]?.toLowerCase() || null;
  }

  /**
   * How long the source chat may take to finish loading before the one native click. A large
   * Project chat is exactly the one Compact & Resume moves, and it hydrates slowly: #212 measured
   * handoffs failing at ~600k tokens with "could not open the source Project", and the published
   * reproduction fails when the source is ready at 13 s against the old shared 12 s budget.
   * User input still cancels at once; only the native transition keeps the short deadline.
   */
  const PROJECT_SOURCE_READY_MS = 60_000;
  const PROJECT_TRANSITION_MS = 12_000;
  /** Clicks again after ChatGPT's own route rewrite drops the first one; two rewrites are seen. */
  const PROJECT_RECLICKS = 2;

  /**
   * Enter a Project through its source chat's native Project control. Cold /project loads can error.
   * The failure callback reports only which existing fail-closed boundary ended the attempt; it
   * does not change navigation, retry, ownership or Send behavior.
   */
  async function enterProject(entry, stillCurrent = () => true, failure = () => {}) {
    const reportFailure = reason => { try { failure(reason); } catch {} };
    if (!entry || !/^g-p-[0-9a-f]{32}$/.test(entry.id) || conversationId() !== entry.sourceConversationId) {
      reportFailure('invalid-entry');
      return false;
    }
    const available = node => !node.closest(`${OWN_SURFACES}, ${TURN}, [hidden], [aria-hidden="true"], [inert], [aria-disabled="true"]`) &&
      composerCssVisible(node);
    const unique = controls => ({ control: controls.length === 1 ? controls[0] : null, count: controls.length });
    const projectControl = () => {
      // Older shells have an exact same-origin Project-home link, not necessarily in a header.
      // A duplicate link remains ambiguous even when a sidebar action is available.
      const links = [...document.querySelectorAll('a[href]')].filter(link =>
        available(link) && new URL(link.href, location.href).origin === location.origin &&
        projectHomeId(new URL(link.href, location.href).pathname) === entry.id);
      if (links.length) return unique(links);

      // 2026-12-09: the chat header is a menu, and the sidebar Project row owns a native
      // new-chat action instead of a home link. Bind to the provider's exact Project id, not
      // the localized label (different Projects can have the same name). In that row the
      // new-chat button is the named, uniform action without a popup; the other action opens
      // the Project menu. The new-chat action is hover-revealed, so opacity alone is not hidden.
      const rowSelector = '[data-app-action-sidebar-project-row][data-sidebar-project-mode="chatgpt"][role="button"]';
      const rows = [...document.querySelectorAll(rowSelector)].filter(row =>
        available(row) && row.getAttribute('data-app-action-sidebar-project-id') === entry.id);
      if (rows.length !== 1) return { control: null, count: rows.length };
      const row = rows[0], label = row.getAttribute('data-app-action-sidebar-project-label')?.trim();
      const buttons = [...row.querySelectorAll('button[type="button"][data-uniform][aria-label]:not([aria-haspopup]):not([aria-expanded]):not([aria-controls]):not([aria-pressed])')].filter(button => {
        const name = button.getAttribute('aria-label')?.trim();
        return button.closest(rowSelector) === row && available(button) && !button.disabled &&
          label && name && name !== label && name.includes(label);
      });
      return unique(buttons);
    };
    const collapsedProjectsControl = () => {
      // The heading attribute holds a fixed key, not the localized heading: a Chinese layout
      // shows "项目" but still reports "Projects" here (checked in #2438).
      const sections = [...document.querySelectorAll('[data-app-action-sidebar-section][data-app-action-sidebar-section-heading="Projects"][data-app-action-sidebar-section-collapsed="true"]')].filter(available);
      if (sections.length !== 1) return null;
      return unique([...sections[0].querySelectorAll('button[data-app-action-sidebar-section-toggle][aria-expanded="false"]')]
        .filter(button => available(button) && !button.disabled)).control;
    };
    return new Promise(resolve => {
      let clicked = false, done = false, lastObservation = 'source-not-ready', residueClears = 0, sourceResidueClears = 0;
      let sidebarOpened = false, projectsOpened = false;
      // Where the source chat was when the control was clicked, and how many times its own route
      // rewrite has since taken that click away.
      let clickedPath = '', reclicks = 0;
      const interrupt = event => { if (event.isTrusted) finish(false, 'user-interrupted'); };
      const finish = (result, reason = 'unknown') => {
        if (done) return;
        done = true; observer.disconnect(); clearTimeout(timer); clearInterval(routeWatch);
        document.removeEventListener('pointerdown', interrupt, true);
        document.removeEventListener('keydown', interrupt, true);
        if (!result) reportFailure(reason);
        resolve(result);
      };
      const check = () => {
        if (done) return;
        if (!stillCurrent()) return finish(false, 'current-lost');
        // Since October 2026 ChatGPT keeps the same editor element from the chat to the Project
        // home, so a new editor is no evidence. The Project route with the source's turns gone and
        // an empty, writable editor is; the caller still refuses to send while a chat id remains.
        // Turns of the earlier pages ChatGPT keeps mounted, undisplayed, are not on this page.
        if (clicked && projectHomeId() === entry.id) {
          if (!composer()?.isConnected || !composerSubmitReady()) {
            // An earlier brief of the app's own that ChatGPT kept in this Project home (#2068).
            // ChatGPT can restore the draft after it was emptied, so this may happen again, a few times only.
            if (residueClears < 3 && clearResumeResidue()) { residueClears++; return check(); }
            lastObservation = `composer-not-ready:draft=${draftEvidence()}:clears=${residueClears}:chips=${mentionChipCount()}${draftSize()}`;
            return;
          }
          if (turns().some(turn => !onKeptPage(turn.node))) {
            lastObservation = 'source-turns-remain';
            return;
          }
          return finish(true);
        }
        if (conversationId() !== entry.sourceConversationId) {
          if (projectHomeId() !== entry.id) finish(false, clicked ? 'wrong-route-after-click' : 'wrong-route-before-click');
          return;
        }
        if (clicked) {
          // A replacement tab opens the source at /c/<id>, and ChatGPT then rewrites that route
          // twice (/g/<project>/c/<id>, then the same with the Project's name). A click that lands
          // between the two is taken by the router and then dropped by its own second rewrite: the
          // tab stays on the source chat and the entry timed out (measured 2026-10-10, 8 of 14
          // Compact & resume attempts in a Project). The source route changing under the click is
          // that drop, so the same exact Project's control is clicked again.
          if (location.pathname !== clickedPath && reclicks < PROJECT_RECLICKS) {
            const { control } = projectControl();
            if (control) {
              reclicks++;
              clickedPath = location.pathname;
              lastObservation = 'source-route-rewritten';
              control.click();
              return check();
            }
          }
          lastObservation = 'source-route';
          return;
        }
        // The native Project chrome can arrive before the source chat finishes loading. Its control
        // alone is not readiness: an early click can be swallowed during hydration.
        // Preserve the source draft/generation and spend our one click only once its
        // actual editor is mounted and ready.
        const source = composer();
        if (!source?.isConnected || !composerSubmitReady() || hasComposerAttachments()) {
          // The source chat's composer can hold the app's own text that ChatGPT put back as a draft (the handoff
          // request it just sent): emptied like the Project home's, never a person's.
          if (source?.isConnected && sourceResidueClears < 3 && clearResumeResidue()) { sourceResidueClears++; return check(); }
          lastObservation = `source-not-ready:draft=${draftEvidence()}:clears=${sourceResidueClears}:chips=${mentionChipCount()}${draftSize()}`;
          return;
        }
        const { control, count } = projectControl();
        if (!control) {
          lastObservation = 'candidate-count-' + count;
          // The new shell has no header link when the sidebar is collapsed. Reveal its native
          // navigation once per attempt, within the existing source-readiness budget.
          if (count === 0) {
            if (!sidebarOpened && revealSidebar()) { sidebarOpened = true; return check(); }
            const toggle = !projectsOpened && collapsedProjectsControl();
            if (toggle) { projectsOpened = true; toggle.click(); return check(); }
          }
          return;
        }
        clicked = true;
        clickedPath = location.pathname;
        lastObservation = 'source-route';
        // Loading the source and entering its Project are separate page transitions.
        // Reuse the same deadline timer; source loading must not consume the budget
        // for observing the replacement editor after the one permitted click.
        clearTimeout(timer);
        timer = setTimeout(
          () => finish(false, 'transition-timeout:last=' + lastObservation),
          PROJECT_TRANSITION_MS
        );
        control.click();
        check();
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      // A route rewrite through history.replaceState changes no DOM by itself.
      const routeWatch = setInterval(check, 250);
      let timer = setTimeout(
        () => finish(false, 'source-ready-timeout:last=' + lastObservation),
        PROJECT_SOURCE_READY_MS
      );
      document.addEventListener('pointerdown', interrupt, true);
      document.addEventListener('keydown', interrupt, true);
      check();
    });
  }

  /**
   * ChatGPT's native Project creation control, independent of the account's language.
   * The Projects index now owns Create (2026-10-19). Older layouts put the action in the sidebar.
   * Only an unambiguous visible control in the matching surface is eligible.
   */
  function projectCreateControl() {
    return safe(() => {
      const selector = location.pathname === '/projects' && document.querySelector('#projects-index-search')
        ? '[data-chatgpt-project-conversation-drop-target] > button[type="button"][data-color="primary"][data-variant="solid"]'
        : 'button[data-app-action-sidebar-project-create]';
      const shown = [...document.querySelectorAll(selector)]
        .filter(node => !node.closest(`${OWN_SURFACES},[hidden],[aria-hidden="true"],[inert]`) && node.getClientRects().length > 0 && !node.disabled);
      return shown.length === 1 ? shown[0] : null;
    }, null);
  }

  /**
   * Opens ChatGPT's collapsed sidebar once so its New project control can show. A narrow window
   * unmounts the sidebar, and the control lives only there.
   */
  function revealSidebar() {
    return safe(() => {
      const toggles = [...document.querySelectorAll('button[data-testid="open-sidebar-button"][aria-expanded="false"]')]
        .filter(node => !node.closest(`${OWN_SURFACES},[hidden],[aria-hidden="true"],[inert]`) && node.getClientRects().length > 0 && !node.disabled);
      if (toggles.length !== 1) return false;
      toggles[0].click();
      return true;
    }, false);
  }

  /** Every Project the page links to right now, by id: the account's Projects ChatGPT lists. */
  function projectIdsShown() {
    return safe(() => [...new Set([...document.querySelectorAll('a[href]')]
      .map(link => projectHomeId(new URL(link.href, location.href).pathname)).filter(Boolean))], []);
  }

  /**
   * The Projects ChatGPT's sidebar lists right now, in its order (#1756). Each Project row carries
   * its id and label as attributes, collapsed or not (measured 2026-10-21:
   * `data-app-action-sidebar-project-id`, `-label`); an expanded one also links to its home, which
   * older pages only have. A collapsed sidebar lists none, which says nothing about the account.
   */
  function projectsShown() {
    return safe(() => {
      const out = [];
      const add = (rawId, rawName) => {
        const id = String(rawId || '').toLowerCase();
        const name = String(rawName || '').split('\n').map(part => part.trim()).find(Boolean) || '';
        if (/^g-p-[0-9a-f]{32}$/.test(id) && name && !out.some(project => project.id === id) && out.length < 200) out.push({ id, name: name.slice(0, 200) });
      };
      for (const row of document.querySelectorAll('[data-app-action-sidebar-project-id]')) {
        add(row.getAttribute('data-app-action-sidebar-project-id'), row.getAttribute('data-app-action-sidebar-project-label'));
      }
      for (const link of document.querySelectorAll('nav a[href], aside a[href]')) {
        add(projectHomeId(new URL(link.href, location.href).pathname), link.innerText || link.textContent);
      }
      return out;
    }, []);
  }

  /**
   * ChatGPT's own announcements over a page. On 2026-10-30 one ("Premium seats just got better")
   * covered a new chat: Compact & Resume found no message box and gave up, and a worker could not
   * choose its model. Closed here: a modal dialog this extension did not open, that is not the
   * access-limit notice `errors()` reads, and that has nothing to type into, so a Settings dialog,
   * a form or the model picker is never touched. Closed only by Escape, the way a person dismisses
   * it: no button in it is pressed, so nothing is chosen. Returns the headings it closed.
   */
  async function dismissAnnouncements(stillCurrent = () => true, waitMs = 1500) {
    const notices = new Set(errors().map(error => error.node));
    const open = () => safe(() => [...document.querySelectorAll('[role="dialog"]')].filter(node =>
      !node.closest(OWN_SURFACES) && !node.closest('[hidden],[inert],[aria-hidden="true"]') && node.getClientRects().length > 0 &&
      node.getAttribute('data-state') !== 'closed' && !notices.has(node) &&
      !node.querySelector('[data-testid="composer-intelligence-picker-content"]') &&
      !node.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea, select, ' +
        '[contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"], [role="searchbox"]')), []);
    const closed = [];
    for (const dialog of open()) {
      if (!stillCurrent()) break;
      const heading = ((dialog.querySelector('h1,h2,h3,[role="heading"]')?.textContent || dialog.getAttribute('aria-label') || '')
        .replace(/\s+/g, ' ').trim()).slice(0, 80);
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      const until = Date.now() + waitMs;
      while (dialog.isConnected && dialog.getClientRects().length > 0 && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!dialog.isConnected || dialog.getClientRects().length === 0) closed.push(heading);
    }
    return closed;
  }

  /** ChatGPT's open "Create project" dialog: its name field and its one submit button. */
  function projectCreateForm() {
    return safe(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
        .filter(node => node.querySelector('input#chatgpt-project-name') && node.getClientRects().length > 0);
      if (dialogs.length !== 1) return null;
      const input = dialogs[0].querySelector('input#chatgpt-project-name');
      const submits = [...dialogs[0].querySelectorAll('button[type="submit"]')];
      return input && submits.length === 1 ? { dialog: dialogs[0], input, submit: submits[0] } : null;
    }, null);
  }

  /** Sets a native text input the way React sees a person typing it. */
  function fillNativeTextInput(input, value) {
    return safe(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!setter) return false;
      input.focus();
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value === value;
    }, false);
  }

  async function newChatControl(stillCurrent = () => true) {
    const shown = node => node && !node.closest(OWN_SURFACES) && !node.closest('[hidden],[aria-hidden="true"],[inert]') && node.getClientRects().length > 0;
    const link = (root = document) => [...root.querySelectorAll('a[data-testid="create-new-chat-button"][data-sidebar-item="true"][href="/"]')].find(shown) || null;
    if (!stillCurrent()) return null;
    if (link()) return link();
    // Compact ChatGPT unmounts navigation when its sidebar is closed. Reveal the
    // actual native control before concluding that this document cannot be reused.
    const toggles = [...document.querySelectorAll('button[data-testid="open-sidebar-button"][aria-expanded="false"][aria-controls]')].filter(shown);
    if (toggles.length !== 1 || toggles[0].disabled) return null;
    const toggle = toggles[0], sidebarId = toggle.getAttribute('aria-controls');
    return new Promise(resolve => {
      let done = false;
      const finish = value => { if (done) return; done = true; observer.disconnect(); clearTimeout(timer); resolve(value); };
      const check = () => {
        if (!stillCurrent()) return finish(null);
        const sidebar = document.getElementById(sidebarId), control = sidebar && link(sidebar);
        if (toggle.getAttribute('aria-expanded') === 'true' && control) finish(control);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      const timer = setTimeout(() => finish(null), 3000);
      toggle.click(); check();
    });
  }
  return {
    TURN_SELECTOR: TURN,
    AUTHORED_SELECTOR: '[data-message-author-role="assistant"], .markdown, [data-content-search-unit-key], [data-markdown-text-style="assistant-message"]',
    turnIdOf,
    messageIdOf,
    composerAuthoredText,
    /** The composer's prompt text, without nodes ChatGPT injects for presentation (#1792). */
    composerText: (box = composer()) => editorText(box),
    composerLines: (box = composer()) => editorLines(box),
    pageChecks,
    pickerShape,
    pickerEpisode,
    resetPickerWatch,
    userPromptText,
    userMessageReaction,
    presentUserPrompts,
    composerVisible,
    conversationLoadFailure,
    prepareChatModelSurface,
    modelPickerReadable,
    newChatControl,
    branchInNewChat,
    openQuestionEdit,
    projectCreateControl,
    projectCreateForm,
    revealSidebar,
    projectIdsShown,
    projectsShown,
    fillNativeTextInput,
    projectHomeId,
    sidebarListsProject,
    enterProject,
    visibleModelSelection,
    inspectModelSettings,
    uploadImages,
    captureComposerDraft,
    hasComposerAttachments,
    composerAttachmentNames,
    pluginRefreshView,
    setConnectorNames,
    setConnectorApps,
    connectorApps,
    connectorNames,
    pluginInstalledButtons,
    pluginManagementIdle,
    selectModelSettings,
    modelSelectionFailure: () => modelSelectionWhy,
    temporaryChatReady: () => safe(() => {
      // The page's own state, where a mounted turn has published it. The glyph below is the only
      // evidence an empty document has, and a layout that stops drawing it stops proving the
      // mode at all; React holds the answer either way. The stamp carries the pathname it was
      // made on, so one left behind by another route cannot answer for this one.
      if ([...document.querySelectorAll(`${SHELL_TURN}[data-clf-temporary-chat]`)]
        .some(node => node.getAttribute('data-clf-temporary-chat') === location.pathname)) return true;
      // An empty document: the header toggle's own state, stamped by fiber.js on each scan.
      if (document.documentElement.getAttribute('data-clf-temporary-page') === location.pathname) return true;
      return [...document.querySelectorAll('button')].some(button => {
        if (button.closest(`${OWN_SURFACES}, [data-message-author-role], [data-testid^="conversation-turn-"]`) || !button.getClientRects().length) return false;
        // The current toolbar stopped using the checked sprite. The same 20x20 icon is three
        // paths while Temporary Chat is off and gains this exact fourth path when it is on.
        // React state above remains primary; this is a measured rendered fallback only.
        const paths = [...button.querySelectorAll('svg path')];
        if (paths.length === 4 && /^\s*M16\.8525 7\.06128/.test(paths[0].getAttribute('d') || '') &&
            /^\s*M9\.99902 2\.25171/.test(paths[3].getAttribute('d') || '')) return true;
        // The provider renders both icons at once. Only the visible checked glyph proves
        // the mode; translated labels and the requested URL are not activation receipts.
        return [...button.querySelectorAll('svg use')].some(use => {
          if (spriteName(use) !== 'chat-temp-checked') return false;
          for (let node = use; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
          }
          return true;
        });
      });
    }, false),
    confirmTemporaryChatIntroduction: () => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].find(node =>
        [...node.querySelectorAll('h1,h2,[role="heading"]')].some(heading => /^Temporary chat$/i.test(text(heading, 100))) &&
        /(?:Not in history|won['’]t appear in history)/i.test(text(node, 2000)));
      const button = dialog && [...dialog.querySelectorAll('button')].find(node => /^Continue$/i.test(text(node, 100)));
      if (button) button.click();
    },
    conversationId,
    conversationFromPath,
    conversationTitle,
    confirmedConversationTitle,
    nativeConversationTitle,
    nativeChatRenameControl,
    nativeChatRenameItem,
    nativeChatRenameInput,
    readRenameAccount,
    turns,
    presentationTurns,
    messages,
    firstQuestionPending,
    messagesIn,
    sectionSignature,
    generating,
    approvalWaiting,
    approvalCard,
    answerApprovalCard,
    stopButton,
    stopGeneration,
    sendButton,
    progressLine,
    progressItems,
    interrupted,
    markProgress,
    toolBlocks,
    activityItems,
    isConnectorBlock,
    markLocalBlock,
    hasConnectorRow,
    connectorRows,
    fiberRef,
    activitySummaryRows,
    thoughtActivityRows,
    toolLabel,
    errors,
    dismissAnnouncements,
    accessNoticeSince,
    composer,
    composerSubmitReady,
    clearRevivalResidue,
    clearResumeResidue,
    composerWritable,
    composerBox,
    pageTheme,
    composerActions,
    composerStack,
    firstUserMessage,
    hideProgress,
    hideActivity,
    activityFold,
    collapsedActivityFold,
    canHideActivity,
    replaceActivity,
    insertPrompt,
    clearPromptExact,
    send
  };
})();
