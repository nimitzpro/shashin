const FETCH_TIMEOUT_MS = 8000;

/**
 * Create a DOM element with attributes, event listeners, and child nodes.
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);

  for (const [attributeName, attributeValue] of Object.entries(props ?? {})) {
    if (attributeValue == null || attributeValue === false) continue;

    if (attributeName === 'className' || attributeName === 'textContent' || attributeName === 'dateTime') {
      node[attributeName] = attributeValue;
    } else if (attributeName === 'dataset') {
      Object.assign(node.dataset, attributeValue);
    } else if (attributeName === 'disabled' || attributeName === 'hidden') {
      node[attributeName] = Boolean(attributeValue);
    } else if (attributeName.startsWith('on') && typeof attributeValue === 'function') {
      node.addEventListener(attributeName.slice(2).toLowerCase(), attributeValue);
    } else {
      node.setAttribute(attributeName, attributeValue === true ? '' : String(attributeValue));
    }
  }

  for (const child of children.flat()) {
    if (child != null && child !== false) {
      node.append(child);
    }
  }

  return node;
}

/**
 * Fetch JSON, text, or binary data with an automatic timeout and error cause.
 */
export async function fetchData(url, responseType = 'json', { signal, headers } = {}) {
  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetch(url, { signal: combinedSignal, headers });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} loading ${url}`);
    }
    return await response[responseType]();
  } catch (err) {
    throw new Error(`Failed to fetch ${url}`, { cause: err });
  }
}

/**
 * Render an accessible silver or gold star badge (or null when unrated).
 */
export function renderStar(tier) {
  if (tier === 'gold') {
    return el('span', { className: 'star-tier star-gold', 'aria-label': 'Gold star', textContent: '★' });
  }
  if (tier === 'silver') {
    return el('span', { className: 'star-tier star-silver', 'aria-label': 'Silver star', textContent: '★' });
  }
  return null;
}

/**
 * Bind the floating "Back to top" button and IntersectionObserver fallback.
 */
export function initBackToTop() {
  const button = document.querySelector('.back-to-top');
  if (!button) return;

  const brandLink = document.querySelector('.site-brand');

  button.addEventListener('click', () => {
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    window.scrollTo({ top: 0, behavior });
    brandLink?.focus({ preventScroll: true });
  });

  button.addEventListener('focusout', (event) => {
    if (!event.relatedTarget && (window.scrollY <= 1 || getComputedStyle(button).visibility === 'hidden')) {
      brandLink?.focus({ preventScroll: true });
    }
  });

  if (!CSS.supports('container-type', 'scroll-state')) {
    const sentinel = el('div', { className: 'scroll-sentinel', 'aria-hidden': 'true' });
    document.body.prepend(sentinel);

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        document.documentElement.classList.toggle('is-scrolled', !entry.isIntersecting);
      }
    });

    observer.observe(sentinel);
  }
}
