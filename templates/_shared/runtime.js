// The part of relspot that runs inside every template page. It fills the page from
// window.RELSPOT, waits until fonts and pictures are drawn, fits the text, and then
// says the page is ready. templates/README.md describes the contract.
(() => {
  const data = window.RELSPOT;
  const root = document.documentElement;
  const report = { overflow: [], lowRes: [], timeline: [], videoSlots: [] };
  /** The page is drawn in time: it lies over a clip whose length it was told. */
  const moving = data && data.mode === "overlay" && typeof data.duration === "number";
  const TOLERANCE = 1;
  const RTL = /^(ar|he|fa|ur|ps|sd|ug|yi|dv|ckb)(-|$)/i;
  const LETTER = /\p{L}/u;
  /** Letters written right to left: Hebrew, Arabic and their relatives. */
  const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

  window.RELSPOT_READY = false;
  window.RELSPOT_REPORT = () => report;
  /** The blur the page asks of the footage under it, in page pixels. */
  const videoBlur = () => Number.parseFloat(getComputedStyle(root).getPropertyValue("--video-blur")) || 0;
  // A page that does not move looks the same at every instant.
  window.RELSPOT_SEEK = () => ({ videoBlur: videoBlur() });

  const kebab = (key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  const percent = (fraction) => `${Number((fraction * 100).toFixed(2))}%`;

  function describeRoot() {
    root.lang = data.lang;
    root.dir = RTL.test(data.lang) ? "rtl" : "ltr";
    root.dataset.size = data.size.slug;
    root.dataset.mode = data.mode;
    if (moving) {
      // Which form of its motion the template plays in a clip of this length, and the length.
      root.dataset.motion = data.motion || "full";
      root.style.setProperty("--duration", `${data.duration}s`);
    }
    // A slide that carries the brand only: the template hides its text parts by this mark.
    if (data.identityOnly) root.dataset.identityOnly = "";
    for (const [key, value] of Object.entries(data.fields)) {
      const type = data.fieldTypes[key];
      if (type === "enum" || type === "boolean") root.setAttribute(`data-f-${kebab(key)}`, String(value));
      if (type === "color" || type === "number") root.style.setProperty(`--f-${kebab(key)}`, String(value));
    }
  }

  /** True when the named field has a value, or the named slot has media. */
  function present(name) {
    const items = data.media[name];
    if (items) return items.length > 0;
    if (data.identityOnly) return false;
    const value = data.fields[name];
    if (value === undefined || value === null || value === false) return false;
    return typeof value !== "string" || value.trim() !== "";
  }

  function applyConditions() {
    // Parts of the motion only: a page that does not play carries no trace of them.
    const plays = moving && data.motion !== "still";
    if (!plays) for (const el of document.querySelectorAll("[data-motion-only]")) el.remove();
    for (const el of document.querySelectorAll("[data-if]")) if (!present(el.dataset.if)) el.remove();
    for (const el of document.querySelectorAll("[data-if-not]")) if (present(el.dataset.ifNot)) el.remove();
  }

  /** True when the line reads in the page's direction: it has a letter of it, or no letter at all. */
  function followsPage(line, pageRtl) {
    let rtl = false;
    let ltr = false;
    for (const letter of line) {
      if (!LETTER.test(letter)) continue;
      if (RTL_LETTER.test(letter)) rtl = true;
      else ltr = true;
    }
    return pageRtl ? rtl || !ltr : ltr || !rtl;
  }

  /**
   * A field reads in the direction of the piece's language, so an Arabic sentence that opens
   * with a Latin name still starts at the right. A line written wholly in the other direction
   * is set in an element of that direction: it keeps its own order and stays aligned with the
   * page. Nothing is added to the text itself.
   */
  function directed(text) {
    const pageRtl = root.dir === "rtl";
    const parts = [];
    let plain = "";
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      const end = index < lines.length - 1 ? "\n" : "";
      if (followsPage(line, pageRtl)) {
        plain += line + end;
        return;
      }
      if (plain !== "") parts.push(plain);
      const apart = document.createElement("span");
      apart.dir = pageRtl ? "ltr" : "rtl";
      apart.textContent = line;
      parts.push(apart);
      plain = end;
    });
    if (plain !== "") parts.push(plain);
    return parts;
  }

  function fillFields() {
    for (const el of document.querySelectorAll("[data-field]")) {
      const value = data.identityOnly ? "" : data.fields[el.dataset.field];
      el.replaceChildren(...directed(value === undefined || value === null ? "" : String(value)));
    }
  }

  function addPicture(slot, item, fit, blurred) {
    const img = document.createElement("img");
    img.alt = "";
    img.decoding = "sync";
    img.style.objectFit = fit;
    if (fit === "cover") img.style.objectPosition = `${percent(item.focusX)} ${percent(item.focusY)}`;
    if (blurred) img.className = "rs-blur";
    img.src = item.url;
    slot.append(img);
    return { img, what: `media "${item.id}"`, slot, item, fit, blurred };
  }

  const videoSlots = [];

  /** "rgb(0, 0, 255)" as "#0000ff". A colour that is not solid counts as black. */
  function hex(color) {
    const parts =
      /^rgba?\(([^)]+)\)$/
        .exec(color)?.[1]
        .split(/[,\s/]+/)
        .filter(Boolean) ?? [];
    if (parts.length < 3 || (parts.length > 3 && Number.parseFloat(parts[3]) < 1)) return "#000000";
    return `#${parts
      .slice(0, 3)
      .map((part) => Math.round(Number.parseFloat(part)).toString(16).padStart(2, "0"))
      .join("")}`;
  }

  function fillSlots() {
    const pictures = [];
    for (const slot of document.querySelectorAll("[data-slot]")) {
      const item = (data.media[slot.dataset.slot] || [])[Number(slot.dataset.index || 0)];
      if (item?.kind === "video") {
        // The clip is laid under the page later. Its place is noted, with the slot's own
        // colour, and then made see-through.
        videoSlots.push({ el: slot, item, background: hex(getComputedStyle(slot).backgroundColor) });
        slot.setAttribute("data-video", "");
        slot.style.background = "transparent";
        continue;
      }
      if (item?.kind !== "image") continue;
      if (item.fit === "contain-blur") pictures.push(addPicture(slot, item, "cover", true));
      pictures.push(addPicture(slot, item, item.fit === "cover" ? "cover" : "contain", false));
    }
    return pictures;
  }

  function setLogos() {
    const pictures = [];
    for (const img of document.querySelectorAll("img[data-logo]")) {
      img.src = img.dataset.logo === "on-dark" ? data.brand.logoOnDarkUrl : data.brand.logoUrl;
      pictures.push({ img, what: "the logo" });
    }
    return pictures;
  }

  async function drawn(pictures) {
    await Promise.all(
      pictures.map(({ img, what }) =>
        img.decode().catch(() => {
          throw new Error(`${what} could not be drawn`);
        }),
      ),
    );
  }

  /** Fonts load only once text needs them, so lay the page out and wait until none is pending. */
  async function fontsLoaded() {
    for (let round = 0; round < 5; round++) {
      void document.body.offsetHeight;
      await document.fonts.ready;
      if (document.fonts.status === "loaded") return;
    }
  }

  const overflows = (el) =>
    el.scrollHeight > el.clientHeight + TOLERANCE || el.scrollWidth > el.clientWidth + TOLERANCE;

  /** Sets the largest whole font size in [min, max] at which the element holds its text. */
  function fitText() {
    for (const el of document.querySelectorAll("[data-fit]")) {
      // A range written for the size being drawn (data-fit-16x9="…") replaces the general one.
      const range = el.getAttribute(`data-fit-${data.size.slug}`) ?? el.dataset.fit;
      const [min, max] = range.split(",").map(Number);
      if (!(min > 0 && max >= min)) throw new Error(`data-fit="${range}" must be "min,max"`);
      let low = min;
      let high = max;
      let best = min;
      while (low <= high) {
        const size = Math.floor((low + high) / 2);
        el.style.fontSize = `${size}px`;
        if (overflows(el)) {
          high = size - 1;
        } else {
          best = size;
          low = size + 1;
        }
      }
      el.style.fontSize = `${best}px`;
    }
  }

  /** How many times its own box the element's content needs. 1 when it fits or has no box. */
  function excess(el) {
    if (!el || el.clientHeight <= 0 || el.clientWidth <= 0) return 1;
    return Math.max(el.scrollHeight / el.clientHeight, el.scrollWidth / el.clientWidth);
  }

  /** How many times the part an ancestor leaves visible the element's box is. 1 when nothing is cut. */
  function cutExcess(el) {
    const box = el.getBoundingClientRect();
    let worst = 1;
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const frame = parent.getBoundingClientRect();
      const seenAcross = Math.min(box.right, frame.right) - Math.max(box.left, frame.left);
      const seenDown = Math.min(box.bottom, frame.bottom) - Math.max(box.top, frame.top);
      if (seenAcross > 0 && box.width > 0) worst = Math.max(worst, box.width / seenAcross);
      if (seenDown > 0 && box.height > 0) worst = Math.max(worst, box.height / seenDown);
    }
    return worst;
  }

  /** True when an ancestor that hides its overflow cuts into the element's box. */
  function cutByAncestor(el) {
    const box = el.getBoundingClientRect();
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const frame = parent.getBoundingClientRect();
      if (
        box.left < frame.left - TOLERANCE ||
        box.top < frame.top - TOLERANCE ||
        box.right > frame.right + TOLERANCE ||
        box.bottom > frame.bottom + TOLERANCE
      ) {
        return true;
      }
    }
    return false;
  }

  function findOverflow() {
    const seen = new Map();
    const add = (field, kind, ratio) => {
      const known = seen.get(`${field}|${kind}`);
      if (known) {
        // The same field in two places: the worse of the two is what must be shortened.
        if (ratio !== undefined && ratio > known.ratio) known.ratio = ratio;
        return;
      }
      const issue = ratio === undefined ? { field, kind } : { field, kind, ratio };
      seen.set(`${field}|${kind}`, issue);
      report.overflow.push(issue);
    };
    for (const el of document.querySelectorAll("[data-field]")) {
      if (el.textContent.trim() === "") continue;
      const fitted = el.closest("[data-fit]");
      if (overflows(el) || (fitted && overflows(fitted)) || cutByAncestor(el)) {
        // By how much: what a shorter text must make up. Never less than a hundredth over.
        const ratio = Math.max(1.01, excess(el), excess(fitted), cutExcess(el));
        add(el.dataset.field, "clipped", Math.round(ratio * 100) / 100);
      }
      const box = el.getBoundingClientRect();
      if (
        box.left < -TOLERANCE ||
        box.top < -TOLERANCE ||
        box.right > window.innerWidth + TOLERANCE ||
        box.bottom > window.innerHeight + TOLERANCE
      ) {
        add(el.dataset.field, "outside");
      }
    }
  }

  /**
   * Lists pictures with fewer pixels than their place in the published picture, which
   * shows as softness. The published picture is `outputScale` times the page's size.
   */
  function findLowRes(pictures) {
    const density = data.outputScale || 1;
    for (const { img, slot, item, fit, blurred } of pictures) {
      if (blurred) continue;
      const across = (slot.clientWidth * density) / img.naturalWidth;
      const down = (slot.clientHeight * density) / img.naturalHeight;
      const scale = fit === "cover" ? Math.max(across, down) : Math.min(across, down);
      if (scale > 1.0001 && !report.lowRes.includes(item.id)) report.lowRes.push(item.id);
    }
  }

  /** Where each clip goes: its slot's box in page pixels, and how it fills the box. */
  function findVideoSlots() {
    for (const { el, item, background } of videoSlots) {
      const box = el.getBoundingClientRect();
      report.videoSlots.push({
        slot: el.dataset.slot,
        mediaId: item.id,
        x: box.left,
        y: box.top,
        width: box.width,
        height: box.height,
        fit: item.fit,
        focusX: item.focusX,
        focusY: item.focusY,
        background,
      });
    }
  }

  /** Writes the box of every element marked data-rect="name" on the page, as --rect-name-x, -y, -w and -h. */
  function measureRects() {
    for (const el of document.querySelectorAll("[data-rect]")) {
      const box = el.getBoundingClientRect();
      const name = el.dataset.rect;
      root.style.setProperty(`--rect-${name}-x`, `${box.left}px`);
      root.style.setProperty(`--rect-${name}-y`, `${box.top}px`);
      root.style.setProperty(`--rect-${name}-w`, `${box.width}px`);
      root.style.setProperty(`--rect-${name}-h`, `${box.height}px`);
    }
  }

  /**
   * Takes the page's time into the renderer's hands: every animation is paused, and
   * RELSPOT_SEEK sets them all to an instant. The stretches in which anything moves are
   * reported, merged and in order.
   */
  function holdTime() {
    void document.body.offsetHeight;
    const animations = document.getAnimations();
    const spans = [];
    const last = data.duration * 1000;
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = 0;
      const timing = animation.effect.getComputedTiming();
      const from = Math.max(0, Math.round(timing.delay));
      const to = Math.min(last, Math.round(timing.endTime));
      if (from <= last && to >= from) spans.push([from, to]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    for (const [from, to] of spans) {
      const before = report.timeline.at(-1);
      if (before && from <= before[1] * 1000) before[1] = Math.max(before[1], to / 1000);
      else report.timeline.push([from / 1000, to / 1000]);
    }
    window.RELSPOT_SEEK = (seconds) => {
      for (const animation of animations) animation.currentTime = seconds * 1000;
      return { videoBlur: videoBlur() };
    };
  }

  async function main() {
    if (!data) throw new Error("the page was opened without its data");
    // Everything is measured at rest: no animation plays until the page has been measured.
    const rest = document.createElement("style");
    rest.textContent = "*, *::before, *::after { animation: none !important; }";
    if (moving) document.head.append(rest);
    describeRoot();
    applyConditions();
    fillFields();
    const pictures = fillSlots();
    await drawn([...pictures, ...setLogos()]);
    await fontsLoaded();
    fitText();
    await fontsLoaded();
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    findOverflow();
    findLowRes(pictures);
    findVideoSlots();
    measureRects();
    if (moving) {
      rest.remove();
      holdTime();
    }
    window.RELSPOT_READY = true;
  }

  main().catch((error) => {
    window.RELSPOT_ERROR = error instanceof Error ? error.message : String(error);
  });
})();
