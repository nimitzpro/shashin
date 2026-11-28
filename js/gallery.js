import { createLightbox } from './lightbox.js';
import { el, fetchData, initBackToTop, renderStar } from './site.js';

const STAR_RANK = { gold: 2, silver: 1, none: 0 };
const VALID_STAR_FILTERS = new Set(['all', 'gold', 'silver', 'starred']);

const galleryEl = document.getElementById('gallery');
const filterBarEl = document.getElementById('filter-bar');
const ratingSelectEl = document.getElementById('rating-select');
const sortSelectEl = document.getElementById('sort-select');
const statusEl = document.getElementById('gallery-status');
const lightbox = createLightbox(document.getElementById('lightbox'));

function compareByTitle(a, b) {
  return a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });
}

const SORT_COMPARATORS = {
  'date-desc': (a, b) => a.orderIndex - b.orderIndex,
  'date-asc': (a, b) => b.orderIndex - a.orderIndex,
  'rating-desc': (a, b) => (STAR_RANK[b.star] - STAR_RANK[a.star]) || (a.orderIndex - b.orderIndex),
  'title-asc': compareByTitle,
  'title-desc': (a, b) => compareByTitle(b, a),
};

function normalizePhoto(entry, index) {
  const raw = typeof entry === 'string' ? { file: entry } : (entry ?? {});
  const rawPath = raw.src ?? raw.file ?? '';
  const src = rawPath.includes('/') ? rawPath : `photos/${rawPath}`;
  const stem = (src.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
  const title = raw.title || stem;
  const tags = Array.isArray(raw.tags) ? raw.tags.map((tag) => String(tag).trim()).filter(Boolean) : [];
  const star = raw.star === 'gold' || raw.star === 'silver' ? raw.star : 'none';

  return {
    src,
    title,
    desc: String(raw.desc ?? raw.caption ?? '').trim(),
    location: String(raw.location ?? '').trim(),
    alt: raw.alt || title,
    tags,
    star,
    orderIndex: index,
  };
}

function countTags(photos) {
  const counts = new Map();
  for (const photo of photos) {
    for (const tag of photo.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return counts;
}

function updateQueryParams(tag, starFilter, sort) {
  const url = new URL(window.location.href);

  for (const [key, value, defaultValue] of [
    ['tag', tag, 'all'],
    ['star', starFilter, 'all'],
    ['sort', sort, 'rating-desc'],
  ]) {
    if (value === defaultValue) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }

  window.history.replaceState({}, '', url);
}

function buildTagPills(tagNames, tagCounts, totalCount, activeTag, onSelect) {
  if (tagNames.length === 0) return [];

  const entries = [
    ['All', 'all', totalCount],
    ...tagNames.map((name) => [name, name, tagCounts.get(name)]),
  ];

  return entries.map(([label, value, count]) =>
    el('button', {
      type: 'button',
      className: 'filter-btn',
      'aria-pressed': String(activeTag === value),
      textContent: `${label} (${count})`,
      onClick: () => onSelect(value),
    }),
  );
}

function buildPhotoCard(photo, index, visiblePhotos) {
  const priorityProps = index < 2 ? { fetchpriority: 'high' } : { loading: 'lazy' };
  const hasOverlayMeta = photo.tags.length > 0 || photo.star !== 'none';

  const overlayMeta = hasOverlayMeta
    ? el(
        'div',
        { className: 'photo-card-meta' },
        photo.tags.length > 0 && el('span', { className: 'photo-card-tags', textContent: photo.tags.join(' · ') }),
        renderStar(photo.star),
      )
    : null;

  return el(
    'li',
    { className: 'photo-card' },
    el(
      'button',
      {
        type: 'button',
        className: 'photo-trigger',
        'aria-label': `Open ${photo.title}`,
        onClick: () => lightbox.open(visiblePhotos, index),
      },
      el('img', {
        src: photo.src,
        alt: photo.alt,
        decoding: 'async',
        ...priorityProps,
      }),
      overlayMeta,
    ),
  );
}

async function initGallery() {
  initBackToTop();

  try {
    const rawList = await fetchData('data/photos.json');
    const photos = Array.isArray(rawList) ? rawList.map(normalizePhoto) : [];
    const tagCounts = countTags(photos);
    const tagNames = [...tagCounts.keys()].toSorted(
      (a, b) => (tagCounts.get(b) - tagCounts.get(a)) || a.localeCompare(b),
    );

    const params = new URLSearchParams(window.location.search);
    const requestedTag = params.get('tag');
    const requestedStar = params.get('star');
    const requestedSort = params.get('sort');

    let activeTag = requestedTag && tagCounts.has(requestedTag) ? requestedTag : 'all';
    let activeStar = requestedStar && VALID_STAR_FILTERS.has(requestedStar) ? requestedStar : 'all';
    let activeSort = requestedSort && Object.hasOwn(SORT_COMPARATORS, requestedSort) ? requestedSort : 'rating-desc';

    function syncAndRender() {
      updateQueryParams(activeTag, activeStar, activeSort);
      render();
    }

    if (ratingSelectEl) {
      ratingSelectEl.value = activeStar;
      ratingSelectEl.addEventListener('change', () => {
        if (!VALID_STAR_FILTERS.has(ratingSelectEl.value)) return;
        activeStar = ratingSelectEl.value;
        syncAndRender();
      });
    }

    if (sortSelectEl) {
      sortSelectEl.value = activeSort;
      sortSelectEl.addEventListener('change', () => {
        if (!Object.hasOwn(SORT_COMPARATORS, sortSelectEl.value)) return;
        activeSort = sortSelectEl.value;
        syncAndRender();
      });
    }

    function selectTag(tag) {
      activeTag = tag;
      syncAndRender();
    }

    function matchesStarFilter(photo) {
      if (activeStar === 'all') return true;
      if (activeStar === 'starred') return photo.star !== 'none';
      return photo.star === activeStar;
    }

    function render() {
      const pills = buildTagPills(tagNames, tagCounts, photos.length, activeTag, selectTag);
      filterBarEl.replaceChildren(...pills);

      const visiblePhotos = photos
        .filter((photo) => (activeTag === 'all' || photo.tags.includes(activeTag)) && matchesStarFilter(photo))
        .toSorted(SORT_COMPARATORS[activeSort]);

      const noun = visiblePhotos.length === 1 ? 'photograph' : 'photographs';
      statusEl.textContent = `${visiblePhotos.length} ${noun}`;

      const cards = visiblePhotos.map((photo, index) => buildPhotoCard(photo, index, visiblePhotos));
      galleryEl.replaceChildren(...cards);
    }

    render();
  } catch (err) {
    galleryEl.replaceChildren(
      el('li', {
        className: 'error-note',
        textContent: 'Unable to load photographs. Serve this directory over HTTP (e.g. python3 -m http.server).',
      }),
    );
    console.error(err);
  }
}

initGallery();
