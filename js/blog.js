import { renderMarkdownToNodes } from './markdown.js';
import { el, fetchData, initBackToTop } from './site.js';

const blogRootEl = document.getElementById('blog-root');

function buildPostCard(post) {
  const postHref = `blog.html?post=${encodeURIComponent(post.slug)}`;

  return el(
    'li',
    { className: 'post-card' },
    el('time', { className: 'post-date', dateTime: post.date, textContent: post.date }),
    el('h2', {}, el('a', { href: postHref, textContent: post.title })),
    el('p', { className: 'post-card-summary', textContent: post.summary }),
  );
}

function renderIndex(posts) {
  const indexSection = el(
    'section',
    {},
    el('h1', { textContent: 'Journal' }),
    el('ul', { className: 'post-list' }, posts.map(buildPostCard)),
  );

  blogRootEl.replaceChildren(indexSection);
}

async function renderPost(post) {
  document.title = `${post.title} — しゃしん - shashin`;
  const markdown = await fetchData(post.file, 'text');

  const articleHeader = el(
    'header',
    {},
    el('time', { className: 'post-date', dateTime: post.date, textContent: post.date }),
    el('h1', { textContent: post.title }),
  );

  const contentNodes = await renderMarkdownToNodes(markdown);
  const article = el('article', { className: 'post-article' }, articleHeader, contentNodes);
  const backLink = el('a', { className: 'post-back', href: 'blog.html', textContent: '← All journal entries' });

  blogRootEl.replaceChildren(backLink, article);
}

function renderNotFound(slug) {
  blogRootEl.replaceChildren(
    el(
      'section',
      {},
      el('h1', { textContent: 'Entry not found' }),
      el('p', { className: 'error-note', textContent: `No journal entry matched "${slug}".` }),
      el('a', { className: 'post-back', href: 'blog.html', textContent: '← Return to all journal entries' }),
    ),
  );
}

function renderError() {
  blogRootEl.replaceChildren(
    el('p', {
      className: 'error-note',
      textContent: 'Unable to load journal entries. Serve this directory over HTTP (e.g. python3 -m http.server).',
    }),
  );
}

async function initBlog() {
  initBackToTop();

  try {
    const posts = await fetchData('data/posts.json');
    const slug = new URLSearchParams(window.location.search).get('post');

    if (!slug) {
      renderIndex(posts);
      return;
    }

    const matchingPost = posts.find((post) => post.slug === slug);
    if (matchingPost) {
      await renderPost(matchingPost);
    } else {
      renderNotFound(slug);
    }
  } catch (err) {
    renderError();
    console.error(err);
  }
}

initBlog();
