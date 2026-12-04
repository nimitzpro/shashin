import { readExif } from './exif.js';
import { el, renderStar } from './site.js';

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const CLICK_ZOOM_SCALE = 2.5;
const ZOOM_STEPS = [1, 1.5, 2, 3, 4];
const DRAG_THRESHOLD_PX = 5;
const SWIPE_THRESHOLD_PX = 50;
const DISMISS_SWIPE_PX = 72;
const KEYBOARD_PAN_STEP_PX = 80;

function createExifNodes(exif) {
  if (!exif) {
    return [el('dt', { textContent: 'Metadata' }), el('dd', { textContent: 'No embedded EXIF header' })];
  }

  const rows = [
    ['Camera', exif.camera],
    ['Lens', exif.lens],
    ['Focal length', exif.focalLength],
    ['Aperture', exif.aperture],
    ['Shutter', exif.shutterSpeed],
    ['ISO', exif.iso],
  ];

  return rows
    .filter(([, value]) => Boolean(value))
    .flatMap(([label, value]) => [el('dt', { textContent: label }), el('dd', { textContent: value })]);
}

function queryLightboxElements(dialogEl) {
  return {
    shellEl: dialogEl.querySelector('.lightbox-shell'),
    counterEl: dialogEl.querySelector('[data-counter]'),
    zoomOutBtn: dialogEl.querySelector('[data-zoom-out]'),
    zoomResetBtn: dialogEl.querySelector('[data-zoom-reset]'),
    zoomInBtn: dialogEl.querySelector('[data-zoom-in]'),
    infoToggleBtn: dialogEl.querySelector('[data-info-toggle]'),
    prevBtn: dialogEl.querySelector('[data-prev]'),
    nextBtn: dialogEl.querySelector('[data-next]'),
    closeBtn: dialogEl.querySelector('[data-close]'),
    mediaEl: dialogEl.querySelector('[data-media]'),
    imgEl: dialogEl.querySelector('[data-img]'),
    titleEl: dialogEl.querySelector('[data-title]'),
    ratingEl: dialogEl.querySelector('[data-rating]'),
    metaEl: dialogEl.querySelector('[data-meta]'),
    locationEl: dialogEl.querySelector('[data-location]'),
    locationTextEl: dialogEl.querySelector('[data-location-text]'),
    capturedEl: dialogEl.querySelector('[data-captured]'),
    capturedTimeEl: dialogEl.querySelector('[data-captured-time]'),
    descEl: dialogEl.querySelector('[data-desc]'),
    tagsEl: dialogEl.querySelector('[data-tags]'),
    exifEl: dialogEl.querySelector('[data-exif]'),
  };
}

/**
 * Bind an accessible modal <dialog> lightbox with zoom, pan, and EXIF loading.
 */
export function createLightbox(dialogEl) {
  const ui = queryLightboxElements(dialogEl);

  let currentPhotos = [];
  let currentIndex = 0;
  let exifAbortController = null;

  let scale = MIN_ZOOM;
  let tx = 0;
  let ty = 0;
  const activePointers = new Map();
  let dragState = null;
  let pinchState = null;
  let pullState = null;
  let suppressNextClick = false;
  let infoHidden = true;

  function clampOffsets(nextScale, nextTx, nextTy) {
    const baseW = ui.imgEl.offsetWidth;
    const baseH = ui.imgEl.offsetHeight;
    const vpW = ui.mediaEl.clientWidth;
    const vpH = ui.mediaEl.clientHeight;
    const maxX = Math.max(0, (baseW * nextScale - vpW) / 2);
    const maxY = Math.max(0, (baseH * nextScale - vpH) / 2);

    return {
      tx: Math.max(-maxX, Math.min(maxX, nextTx)),
      ty: Math.max(-maxY, Math.min(maxY, nextTy)),
    };
  }

  function applyTransform({ animate = false } = {}) {
    ui.mediaEl.toggleAttribute('data-interacting', !animate);
    ui.mediaEl.toggleAttribute('data-zoomed', scale > MIN_ZOOM);
    ui.imgEl.style.transform = scale === MIN_ZOOM ? '' : `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;

    ui.zoomResetBtn.textContent = `${Math.round(scale * 100)}%`;
    ui.zoomResetBtn.disabled = scale <= MIN_ZOOM;
    ui.zoomOutBtn.disabled = scale <= MIN_ZOOM;
    ui.zoomInBtn.disabled = scale >= MAX_ZOOM;
  }

  function setZoom(targetScale, { clientX = null, clientY = null, animate = true } = {}) {
    let nextScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetScale));
    if (nextScale <= 1.01) nextScale = MIN_ZOOM;

    let rawTx = 0;
    let rawTy = 0;
    if (nextScale > MIN_ZOOM) {
      const ratio = nextScale / scale;
      if (clientX != null && clientY != null) {
        const rect = ui.mediaEl.getBoundingClientRect();
        const px = clientX - (rect.left + rect.width / 2);
        const py = clientY - (rect.top + rect.height / 2);
        rawTx = px - (px - tx) * ratio;
        rawTy = py - (py - ty) * ratio;
      } else {
        rawTx = tx * ratio;
        rawTy = ty * ratio;
      }
    }

    const clamped = clampOffsets(nextScale, rawTx, rawTy);
    scale = nextScale;
    tx = clamped.tx;
    ty = clamped.ty;
    applyTransform({ animate });
  }

  function resetPull({ animate = false } = {}) {
    pullState = null;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    ui.shellEl.style.transition = animate && !reducedMotion
      ? 'transform 0.2s ease-out, opacity 0.2s ease-out'
      : '';
    ui.shellEl.style.transform = '';
    ui.shellEl.style.opacity = '';
  }

  function resetZoom({ animate = false } = {}) {
    activePointers.clear();
    dragState = null;
    pinchState = null;
    suppressNextClick = false;
    ui.mediaEl.removeAttribute('data-dragging');
    scale = MIN_ZOOM;
    tx = 0;
    ty = 0;
    applyTransform({ animate });
  }

  function stepZoom(direction) {
    if (direction > 0) {
      const nextStep = ZOOM_STEPS.find((step) => step > scale + 0.05) ?? MAX_ZOOM;
      setZoom(nextStep, { animate: true });
    } else {
      const prevStep = [...ZOOM_STEPS].reverse().find((step) => step < scale - 0.05) ?? MIN_ZOOM;
      setZoom(prevStep, { animate: true });
    }
  }

  function panBy(deltaX, deltaY) {
    if (scale <= MIN_ZOOM) return;
    const clamped = clampOffsets(scale, tx + deltaX, ty + deltaY);
    tx = clamped.tx;
    ty = clamped.ty;
    applyTransform({ animate: true });
  }

  function reclamp() {
    if (!dialogEl.open || scale <= MIN_ZOOM) return;
    const clamped = clampOffsets(scale, tx, ty);
    tx = clamped.tx;
    ty = clamped.ty;
    applyTransform({ animate: false });
  }

  function applyInfoState() {
    ui.shellEl.toggleAttribute('data-info-hidden', infoHidden);
    ui.infoToggleBtn.setAttribute('aria-pressed', String(!infoHidden));
  }

  function toggleInfoPanel() {
    infoHidden = !infoHidden;
    applyInfoState();
    requestAnimationFrame(reclamp);
  }

  function syncMetaVisibility() {
    ui.metaEl.hidden = ui.locationEl.hidden && ui.capturedEl.hidden;
  }

  function updateLocation(locationText) {
    ui.locationEl.hidden = !locationText;
    ui.locationTextEl.textContent = locationText || '';
    syncMetaVisibility();
  }

  function updateCaptured(exif) {
    const rawIso = exif?.dateTime ?? exif?.date ?? '';
    const displayText = exif?.dateTime ? exif.dateTime.replace('T', ' ') : exif?.date ?? '';
    ui.capturedEl.hidden = !displayText;
    ui.capturedTimeEl.dateTime = rawIso;
    ui.capturedTimeEl.textContent = displayText;
    syncMetaVisibility();
  }

  async function showIndex(index) {
    if (currentPhotos.length === 0) return;
    currentIndex = (index + currentPhotos.length) % currentPhotos.length;
    const photo = currentPhotos[currentIndex];

    resetZoom({ animate: false });
    resetPull({ animate: false });

    ui.imgEl.src = photo.src;
    ui.imgEl.alt = photo.alt;

    ui.titleEl.textContent = photo.title;
    const starNode = renderStar(photo.star);
    ui.ratingEl.hidden = !starNode;
    ui.ratingEl.replaceChildren(...(starNode ? [starNode] : []));

    updateLocation(photo.location);
    updateCaptured(null);

    ui.descEl.textContent = photo.desc;
    ui.descEl.hidden = !photo.desc;

    ui.tagsEl.hidden = photo.tags.length === 0;
    ui.tagsEl.replaceChildren(...photo.tags.map((tag) => el('span', { className: 'lightbox-tag', textContent: tag })));

    ui.counterEl.textContent = `${currentIndex + 1} / ${currentPhotos.length}`;
    const hasMultiplePhotos = currentPhotos.length > 1;
    ui.prevBtn.disabled = !hasMultiplePhotos;
    ui.nextBtn.disabled = !hasMultiplePhotos;

    // Cancel any previous in-flight EXIF request when flipping rapidly
    exifAbortController?.abort();
    exifAbortController = new AbortController();
    ui.exifEl.replaceChildren(el('dt', { textContent: 'EXIF' }), el('dd', { textContent: 'Reading image header…' }));

    try {
      const exif = await readExif(photo.src, { signal: exifAbortController.signal });
      if (!exifAbortController.signal.aborted) {
        updateCaptured(exif);
        ui.exifEl.replaceChildren(...createExifNodes(exif));
      }
    } catch {
      if (!exifAbortController.signal.aborted) {
        updateCaptured(null);
        ui.exifEl.replaceChildren(...createExifNodes(null));
      }
    }
  }

  function close() {
    exifAbortController?.abort();
    dialogEl.close();
  }

  ui.zoomOutBtn.addEventListener('click', () => stepZoom(-1));
  ui.zoomResetBtn.addEventListener('click', () => resetZoom({ animate: true }));
  ui.zoomInBtn.addEventListener('click', () => stepZoom(1));
  ui.infoToggleBtn.addEventListener('click', toggleInfoPanel);
  ui.prevBtn.addEventListener('click', () => showIndex(currentIndex - 1));
  ui.nextBtn.addEventListener('click', () => showIndex(currentIndex + 1));
  ui.closeBtn.addEventListener('click', close);

  ui.mediaEl.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    try {
      ui.mediaEl.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer ID
    }

    if (activePointers.size === 1) {
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTx: tx,
        startTy: ty,
        moved: false,
      };
    } else if (activePointers.size === 2) {
      const [p1, p2] = Array.from(activePointers.values());
      const startDist = Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);
      pinchState = {
        startDist,
        startScale: scale,
        lastMidX: (p1.clientX + p2.clientX) / 2,
        lastMidY: (p1.clientY + p2.clientY) / 2,
      };
      dragState = null;
      suppressNextClick = true;
      ui.mediaEl.removeAttribute('data-dragging');
    }
  });

  ui.mediaEl.addEventListener('pointermove', (event) => {
    if (!activePointers.has(event.pointerId)) return;
    activePointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });

    if (activePointers.size === 2 && pinchState) {
      if (pinchState.startDist <= 0) return;
      const [p1, p2] = Array.from(activePointers.values());
      const dist = Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);
      const midX = (p1.clientX + p2.clientX) / 2;
      const midY = (p1.clientY + p2.clientY) / 2;

      tx += midX - pinchState.lastMidX;
      ty += midY - pinchState.lastMidY;
      pinchState.lastMidX = midX;
      pinchState.lastMidY = midY;

      setZoom(pinchState.startScale * (dist / pinchState.startDist), {
        clientX: midX,
        clientY: midY,
        animate: false,
      });
      return;
    }

    if (dragState && dragState.pointerId === event.pointerId) {
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      if (!dragState.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        dragState.moved = true;
        if (scale > MIN_ZOOM) {
          ui.mediaEl.setAttribute('data-dragging', '');
        }
      }

      if (dragState.moved && scale > MIN_ZOOM) {
        const clamped = clampOffsets(scale, dragState.startTx + dx, dragState.startTy + dy);
        tx = clamped.tx;
        ty = clamped.ty;
        applyTransform({ animate: false });
      }
    }
  });

  function handlePointerFinish(event, isCancel) {
    if (!activePointers.has(event.pointerId)) return;
    activePointers.delete(event.pointerId);

    try {
      if (ui.mediaEl.hasPointerCapture(event.pointerId)) {
        ui.mediaEl.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore if capture was already released
    }

    if (!isCancel && dragState && dragState.pointerId === event.pointerId) {
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      const isHorizontalSwipe =
        scale === MIN_ZOOM &&
        event.pointerType === 'touch' &&
        currentPhotos.length > 1 &&
        Math.abs(dx) >= SWIPE_THRESHOLD_PX &&
        Math.abs(dx) > Math.abs(dy) * 1.5;

      if (isHorizontalSwipe && !suppressNextClick) {
        showIndex(currentIndex + (dx < 0 ? 1 : -1));
      } else if (!dragState.moved && !suppressNextClick) {
        if (scale > MIN_ZOOM) {
          resetZoom({ animate: true });
        } else {
          setZoom(CLICK_ZOOM_SCALE, { clientX: event.clientX, clientY: event.clientY, animate: true });
        }
      }
      dragState = null;
      ui.mediaEl.removeAttribute('data-dragging');
    }

    if (activePointers.size < 2) {
      pinchState = null;
    }
    if (activePointers.size === 0) {
      suppressNextClick = false;
    }
  }

  ui.mediaEl.addEventListener('pointerup', (event) => handlePointerFinish(event, false));
  ui.mediaEl.addEventListener('pointercancel', (event) => handlePointerFinish(event, true));

  ui.mediaEl.addEventListener(
    'touchstart',
    (event) => {
      if (event.touches.length !== 1 || scale > MIN_ZOOM || dialogEl.scrollTop > 2) {
        pullState = null;
        return;
      }
      const touch = event.touches[0];
      pullState = { startX: touch.clientX, startY: touch.clientY, dy: 0, active: false };
    },
    { passive: true },
  );

  ui.mediaEl.addEventListener(
    'touchmove',
    (event) => {
      if (!pullState || event.touches.length !== 1 || scale > MIN_ZOOM) return;
      const touch = event.touches[0];
      const dx = touch.clientX - pullState.startX;
      const dy = touch.clientY - pullState.startY;

      if (!pullState.active) {
        if (Math.abs(dx) > 10 || dy < -6 || dialogEl.scrollTop > 2) {
          pullState = null;
          return;
        }
        if (dy > 10 && dy > Math.abs(dx) * 1.4) {
          pullState.active = true;
          dragState = null;
          suppressNextClick = true;
          ui.shellEl.style.transition = 'none';
        }
      }

      if (pullState.active) {
        event.preventDefault();
        pullState.dy = Math.max(0, dy);
        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        ui.shellEl.style.transform = reducedMotion ? '' : `translate3d(0, ${pullState.dy}px, 0)`;
        ui.shellEl.style.opacity = String(Math.max(0.35, 1 - pullState.dy / 320));
      }
    },
    { passive: false },
  );

  function finishPull() {
    if (!pullState) return;
    const shouldClose = pullState.active && pullState.dy >= DISMISS_SWIPE_PX;
    if (shouldClose) {
      resetPull({ animate: false });
      close();
    } else if (pullState.active) {
      resetPull({ animate: true });
    } else {
      pullState = null;
    }
  }

  ui.mediaEl.addEventListener('touchend', finishPull, { passive: true });
  ui.mediaEl.addEventListener('touchcancel', () => resetPull({ animate: true }), { passive: true });

  ui.mediaEl.addEventListener(
    'wheel',
    (event) => {
      const canScrollDialog = dialogEl.scrollHeight > dialogEl.clientHeight + 2;
      if (!event.ctrlKey && scale <= MIN_ZOOM && canScrollDialog) return;

      event.preventDefault();
      const sensitivity = event.ctrlKey ? 0.01 : 0.0025;
      const factor = Math.exp(-event.deltaY * sensitivity);
      setZoom(scale * factor, { clientX: event.clientX, clientY: event.clientY, animate: false });
    },
    { passive: false },
  );

  ui.imgEl.addEventListener('load', reclamp);
  window.addEventListener('resize', reclamp);

  // Fallback light-dismiss for Safari and browsers without <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    dialogEl.addEventListener('click', (event) => {
      if (event.target !== dialogEl) return;
      const rect = dialogEl.getBoundingClientRect();
      const clickedInsideDialog =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!clickedInsideDialog) close();
    });
  }

  dialogEl.addEventListener('keydown', (event) => {
    if (!dialogEl.open || event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      stepZoom(1);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      stepZoom(-1);
    } else if (event.key === '0') {
      event.preventDefault();
      resetZoom({ animate: true });
    } else if (event.key === 'i' || event.key === 'I') {
      event.preventDefault();
      toggleInfoPanel();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (scale > MIN_ZOOM && !event.shiftKey) {
        panBy(KEYBOARD_PAN_STEP_PX, 0);
      } else {
        showIndex(currentIndex - 1);
      }
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (scale > MIN_ZOOM && !event.shiftKey) {
        panBy(-KEYBOARD_PAN_STEP_PX, 0);
      } else {
        showIndex(currentIndex + 1);
      }
    } else if (event.key === 'ArrowUp' && scale > MIN_ZOOM) {
      event.preventDefault();
      panBy(0, KEYBOARD_PAN_STEP_PX);
    } else if (event.key === 'ArrowDown' && scale > MIN_ZOOM) {
      event.preventDefault();
      panBy(0, -KEYBOARD_PAN_STEP_PX);
    }
  });

  dialogEl.addEventListener('close', () => {
    exifAbortController?.abort();
    resetZoom({ animate: false });
    resetPull({ animate: false });
  });

  applyInfoState();
  applyTransform({ animate: false });

  return {
    open(photos, index) {
      currentPhotos = photos;
      if (!dialogEl.open) dialogEl.showModal();
      showIndex(index);
    },
  };
}
