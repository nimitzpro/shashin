import { marked } from './vendor/marked.esm.js';
import { el } from './site.js';

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
let domPurifyPromise;

async function sanitizeHtmlToFragment(rawHtml) {
  if ('setHTML' in Element.prototype) {
    const container = document.createElement('div');
    container.setHTML(rawHtml);
    const fragment = document.createDocumentFragment();
    fragment.append(...container.childNodes);
    return fragment;
  }

  domPurifyPromise ??= import('./vendor/purify.es.mjs').then((mod) => mod.default ?? mod);
  const DOMPurify = await domPurifyPromise;
  return DOMPurify.sanitize(rawHtml, { RETURN_DOM_FRAGMENT: true });
}

function enhanceImages(fragment) {
  for (const img of Array.from(fragment.querySelectorAll('img'))) {
    img.loading = 'lazy';
    img.decoding = 'async';

    const parent = img.parentElement;
    const isStandalone =
      parent?.tagName === 'P' &&
      Array.from(parent.childNodes).every(
        (node) => node === img || (node.nodeType === Node.TEXT_NODE && !node.textContent.trim()),
      );

    if (!isStandalone) continue;

    const alt = img.getAttribute('alt') || '';
    const title = img.getAttribute('title') || '';
    if (title) img.removeAttribute('title');

    const figure = el('figure');
    parent.replaceWith(figure);
    figure.append(img);
    if (title || alt) {
      figure.append(el('figcaption', { textContent: title || alt }));
    }
  }
}

/**
 * Render Markdown to sanitized DOM nodes using marked + native Sanitizer/DOMPurify.
 */
export async function renderMarkdownToNodes(markdownText) {
  const body = markdownText.replace(FRONTMATTER_RE, '');
  const fragment = await sanitizeHtmlToFragment(marked.parse(body));
  enhanceImages(fragment);
  return fragment;
}
