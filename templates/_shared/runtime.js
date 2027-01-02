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
  /**
   * What a built-in template that draws its videos whole brings with it, in a script before this
   * one: `lay(tools)` puts its parts in their places once the page's texts are in it, and returns
   * the texts that do not fit; `draw(seconds, footage)` shows one instant over a frame of the
   * footage, and `rest()` is the instant that stands for the whole in a picture. With `blur(seconds)`
   * it says how much it blurs its footage, in page pixels: where that is much, the frame it is given
   * is blurred already, and `footage.soft` says so. With `moves(from, to)` it says how many page
   * pixels anything goes between two instants: what hardly moves needs no long exposure.
   */
  const film = window.RELSPOT_FILM;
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
    // A blank clip is there to be drawn over: its slot is empty.
    if (items) return items.some((item) => !item.blank);
    if (data.identityOnly) return false;
    const value = data.fields[name];
    if (value === undefined || value === null || value === false) return false;
    return typeof value !== "string" || value.trim() !== "";
  }

  /** The page plays its motion: it lies over a clip, and the clip is long enough for it. */
  const plays = moving && data.motion !== "still";

  function applyConditions() {
    // Parts of the motion only: a page that does not play carries no trace of them.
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

  /** Puts a text in its place. data-high-marks: in capitals, it has a mark over a letter (İ, Ğ, Ö, Ü). */
  function write(el, text) {
    el.replaceChildren(...directed(text));
    const capitals = text.toLocaleUpperCase(root.lang || undefined).normalize("NFD");
    el.toggleAttribute("data-high-marks", /[\u0300-\u0314]/.test(capitals));
  }

  function fillFields() {
    for (const el of document.querySelectorAll("[data-field]")) {
      const value = data.identityOnly ? "" : data.fields[el.dataset.field];
      write(el, value === undefined || value === null ? "" : String(value));
    }
  }

  /**
   * Puts the text of each scene of a montage on the page: a copy of the <template> marked
   * data-scene-text with its kind, standing where the <template> stood. Its time is in --from
   * and --to, and the text goes into data-scene="text" and data-scene="detail".
   */
  function addScenes() {
    const made = [];
    for (const shape of document.querySelectorAll("template[data-scene-text]")) {
      const kinds = shape.dataset.sceneText.split(/\s+/);
      for (const scene of data.scenes ?? []) {
        if (!kinds.includes(scene.kind)) continue;
        const copy = shape.content.cloneNode(true);
        for (const el of copy.querySelectorAll("[data-scene-if]")) {
          if (!scene[el.dataset.sceneIf]) el.remove();
        }
        for (const el of copy.querySelectorAll("[data-scene]")) {
          write(el, scene[el.dataset.scene] ?? "");
        }
        for (const el of [...copy.children]) {
          el.dataset.sceneId = scene.id;
          el.style.setProperty("--from", `${scene.from}s`);
          el.style.setProperty("--to", `${scene.to}s`);
          shape.before(el);
          made.push(el);
        }
      }
      shape.remove();
    }
    return made;
  }

  /** What a viewer is told of a voice that no person spoke, by the language of the piece. */
  const GENERATED_VOICE = { ar: "صوت مولّد", tr: "Yapay ses" };

  /** Says on the page that the voice in the clip was made by a machine. No template can leave it out. */
  function addVoiceMark() {
    if (!data.generatedVoice) return;
    const mark = document.createElement("div");
    mark.className = "rs-voice";
    const wave = document.createElement("span");
    wave.className = "rs-voice-wave";
    wave.append(...[0, 1, 2, 3].map(() => document.createElement("i")));
    const words = document.createElement("span");
    words.textContent = GENERATED_VOICE[data.lang.toLowerCase().split("-")[0]] ?? "AI voice";
    mark.append(wave, words);
    document.body.append(mark);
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
  /** The looks of the clips under the page: pictures that are judged by and never shown. */
  const looks = [];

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
        if (item.look) {
          const img = new Image();
          img.src = item.look.url;
          looks.push({ img, what: `the look of media "${item.id}"`, slot, item });
        }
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
      // The largest size first, exactly as written; below it, whole pixels.
      el.style.fontSize = `${max}px`;
      if (!overflows(el)) continue;
      let low = min;
      let high = Math.ceil(max) - 1;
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
    for (const el of document.querySelectorAll("[data-field], [data-scene]")) {
      if (el.textContent.trim() === "") continue;
      const name = el.dataset.field ?? `scene:${el.closest("[data-scene-id]").dataset.sceneId}`;
      const fitted = el.closest("[data-fit]");
      if (overflows(el) || (fitted && overflows(fitted)) || cutByAncestor(el)) {
        // By how much: what a shorter text must make up. Never less than a hundredth over.
        const ratio = Math.max(1.01, excess(el), excess(fitted), cutExcess(el));
        add(name, "clipped", Math.round(ratio * 100) / 100);
      }
      const box = el.getBoundingClientRect();
      if (
        box.left < -TOLERANCE ||
        box.top < -TOLERANCE ||
        box.right > window.innerWidth + TOLERANCE ||
        box.bottom > window.innerHeight + TOLERANCE
      ) {
        add(name, "outside");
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

  /** Any colour CSS can write, as red, green, blue and alpha from 0 to 255. */
  function colourOf(written) {
    const dot = document.createElement("canvas");
    dot.width = 1;
    dot.height = 1;
    const ctx = dot.getContext("2d");
    ctx.fillStyle = written;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  }

  const brandColour = (name) =>
    colourOf(getComputedStyle(root).getPropertyValue(`--brand-${name}`).trim() || "#000");

  /** What subtitles.js draws and when, for a piece that has subtitles. */
  let subtitles;

  /**
   * Gives subtitles.js the template's place for the clip's subtitles. The renderer puts that
   * script in the page with them; its style goes before the template's own.
   */
  async function addSubtitles() {
    const place = document.querySelector("[data-subtitles]");
    if (!data.subtitles) {
      place?.remove();
      return;
    }
    if (!place) throw new Error("the template has no place for subtitles: an element with data-subtitles");
    const sheet = document.createElement("link");
    sheet.rel = "stylesheet";
    sheet.href = "/shared/subtitles.css";
    const loaded = new Promise((done, failed) => {
      sheet.onload = done;
      sheet.onerror = () => failed(new Error("the style of subtitles could not be loaded"));
    });
    const base = document.querySelector('link[href="/shared/base.css"]');
    if (base) base.after(sheet);
    else document.head.prepend(sheet);
    await loaded;
    // White letters stand on the band of a key: an accent too light for them goes darker.
    const [accent, dark, letters] = ["accent", "primary", "on-primary"].map(brandColour);
    const band = mixed(accent, dark, needOf(accent, letters, dark, LEAST_BAND)).map(Math.round);
    subtitles = window.RELSPOT_SUBTITLES(place, data.subtitles, `rgb(${band.join(" ")})`);
  }

  /** Writes a box on the page, as --rect-name-x, -y, -w and -h. */
  function writeRect(name, x, y, width, height) {
    root.style.setProperty(`--rect-${name}-x`, `${x}px`);
    root.style.setProperty(`--rect-${name}-y`, `${y}px`);
    root.style.setProperty(`--rect-${name}-w`, `${width}px`);
    root.style.setProperty(`--rect-${name}-h`, `${height}px`);
  }

  /** Writes the box of every element marked data-rect="name". */
  function measureRects() {
    for (const el of document.querySelectorAll("[data-rect]")) {
      const box = el.getBoundingClientRect();
      writeRect(el.dataset.rect, box.left, box.top, box.width, box.height);
    }
  }

  /** Part of a text's ground that may stay as it is: a lamp behind one letter darkens no picture. */
  const SPARED = 0.1;
  /** The ground is judged in squares of this many page pixels. */
  const GRAIN = 12;
  /** The most that is ever asked for, and the least that is worth it. */
  const MOST_NEED = 0.92;
  const LEAST_NEED = 0.04;
  /** The least contrast of the large letters of a subtitle with the band behind their foot. */
  const LEAST_BAND = 2.4;

  /** The relative luminance of a colour, as WCAG counts it. */
  function luminance([r, g, b]) {
    const part = (v) => (v <= 10.31475 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * part(r) + 0.7152 * part(g) + 0.0722 * part(b);
  }

  function contrast(one, other) {
    const [a, b] = [luminance(one), luminance(other)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  const mixed = (under, over, part) => [0, 1, 2].map((i) => under[i] * (1 - part) + over[i] * part);

  /** The least part of the shade to lay on a ground for a text to stand out from it `wanted` to 1. */
  function needOf(ground, text, shade, wanted) {
    for (let part = 0; part < MOST_NEED; part += 0.02) {
      const under = mixed(ground, shade, part);
      if (contrast(mixed(under, text, text[3] / 255), under) >= wanted) return part;
    }
    return MOST_NEED;
  }

  /**
   * Judges the ground of every text marked data-legible="name contrast" that lies on a picture
   * or a clip. Where it is too bright for the text (or too dark), --need-name on the page says
   * how much of the brand's dark colour must lie between them, and data-needs names it. Over a
   * ground that serves, neither is written: the page stays as it was designed. A template says
   * in --laid-name how much of that colour its design lays there already.
   */
  function judgeGround(pictures) {
    const marked = [...document.querySelectorAll("[data-legible]")];
    const laid = [
      ...pictures.filter(({ slot }) => slot),
      ...looks.flatMap((look) =>
        look.item.fit === "contain-blur"
          ? [
              { ...look, fit: "cover", blurred: true },
              { ...look, fit: "contain" },
            ]
          : [{ ...look, fit: look.item.fit }],
      ),
    ];
    if (marked.length === 0 || laid.length === 0) return;

    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(window.innerWidth / GRAIN);
    canvas.height = Math.ceil(window.innerHeight / GRAIN);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    const clear = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
    const shade = brandColour("primary");

    /** Draws a picture, or one moment of a clip, as it lies in its slot. */
    const draw = ({ img, slot, item, fit, blurred }, moment) => {
      const box = slot.getBoundingClientRect();
      const frames = item.look?.frames ?? 1;
      const width = img.naturalWidth / frames;
      const height = img.naturalHeight;
      if (!(box.width > 0 && box.height > 0 && width > 0 && height > 0)) return;
      const [across, down] = [box.width / width, box.height / height];
      const scale = fit === "cover" ? Math.max(across, down) : Math.min(across, down);
      const placed = item.look ? [] : getComputedStyle(img).objectPosition.split(" ").map(Number.parseFloat);
      const focus =
        item.look && !blurred && fit === "cover" ? [item.focusX * 100, item.focusY * 100] : placed;
      const at = (i) => (Number.isFinite(focus[i]) ? focus[i] / 100 : 0.5);
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.left, box.top, box.width, box.height);
      ctx.clip();
      const left = box.left + (box.width - width * scale) * at(0);
      const top = box.top + (box.height - height * scale) * at(1);
      ctx.drawImage(
        img,
        (moment % frames) * width,
        0,
        width,
        height,
        left,
        top,
        width * scale,
        height * scale,
      );
      if (blurred) {
        // .rs-blur takes a quarter of its light away.
        ctx.fillStyle = "rgb(0 0 0 / 0.25)";
        ctx.fillRect(box.left, box.top, box.width, box.height);
      }
      ctx.restore();
    };

    const texts = marked.flatMap((el) => {
      const [name, wanted] = el.dataset.legible.split(/\s+/);
      if (!name || !(Number(wanted) >= 1)) {
        throw new Error(`data-legible="${el.dataset.legible}" must be "name contrast"`);
      }
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects =
        el instanceof HTMLImageElement ? [el.getBoundingClientRect()] : [...range.getClientRects()];
      const seen = rects.filter((rect) => rect.width > 0 && rect.height > 0);
      if (seen.length === 0) return [];
      return [{ name, wanted: Number(wanted), rects: seen, text: colourOf(getComputedStyle(el).color) }];
    });

    const needs = new Map();
    const moments = Math.max(...laid.map(({ item }) => item.look?.frames ?? 1));
    for (let moment = 0; moment < moments; moment++) {
      clear();
      ctx.setTransform(1 / GRAIN, 0, 0, 1 / GRAIN, 0, 0);
      for (const one of laid) draw(one, moment);
      const { data: pixels } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      for (const { name, wanted, rects, text } of texts) {
        const found = [];
        for (const rect of rects) {
          const last = (edge, most) => Math.min(most, Math.ceil(edge / GRAIN));
          for (let y = Math.max(0, Math.floor(rect.top / GRAIN)); y < last(rect.bottom, canvas.height); y++) {
            for (
              let x = Math.max(0, Math.floor(rect.left / GRAIN));
              x < last(rect.right, canvas.width);
              x++
            ) {
              const i = (y * canvas.width + x) * 4;
              // Where no picture lies, the design's own ground does.
              found.push(pixels[i + 3] < 128 ? 0 : needOf(pixels.subarray(i, i + 3), text, shade, wanted));
            }
          }
        }
        found.sort((a, b) => a - b);
        const need = found[Math.ceil(found.length * (1 - SPARED)) - 1] ?? 0;
        if (need >= LEAST_NEED) needs.set(name, Math.max(need, needs.get(name) ?? 0));
      }
    }
    const design = getComputedStyle(root);
    for (const [name, need] of needs) {
      const laid = (Number.parseFloat(design.getPropertyValue(`--laid-${name}`)) || 0) / 100;
      if (need <= laid) needs.delete(name);
      else root.style.setProperty(`--need-${name}`, percent(need));
    }
    if (needs.size > 0) root.dataset.needs = [...needs.keys()].join(" ");
  }

  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  /** The text nodes of an element, in order. */
  function textNodes(el) {
    const nodes = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) nodes.push(walker.currentNode);
    return nodes;
  }

  /** The boxes of an element's lines as they stand, from the first to the last: a padded line's box has its padding. */
  function lineBoxes(el) {
    const lines = [];
    const range = document.createRange();
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) range.selectNodeContents(node);
      else if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const parts = node.nodeType === Node.TEXT_NODE ? range.getClientRects() : node.getClientRects();
      for (const part of parts) {
        if (part.width <= 0 || part.height <= 0) continue;
        const middle = (part.top + part.bottom) / 2;
        const line = lines.find(
          (known) =>
            Math.abs((known.top + known.bottom) / 2 - middle) < Math.min(part.height, known.height) / 2,
        );
        if (!line) {
          const { left, top, right, bottom, height } = part;
          lines.push({ left, top, right, bottom, height });
          continue;
        }
        line.left = Math.min(line.left, part.left);
        line.top = Math.min(line.top, part.top);
        line.right = Math.max(line.right, part.right);
        line.bottom = Math.max(line.bottom, part.bottom);
        line.height = line.bottom - line.top;
      }
    }
    return lines.sort((a, b) => a.top - b.top);
  }

  /**
   * For each text node of the element, its text cut where a line ends: [text, line] pairs. The
   * space that ends a line opens the piece after it: it has no width in either, and a piece
   * that ended with it would set an Arabic line in a padded box apart by that padding.
   */
  function lineRuns(el, lines) {
    const range = document.createRange();
    let line = 0;
    return textNodes(el).map((node) => {
      const runs = [];
      for (const { segment, index } of segmenter.segment(node.data)) {
        range.setStart(node, index);
        range.setEnd(node, index + segment.length);
        const box = [...range.getClientRects()].findLast((part) => part.width > 0 && part.height > 0);
        if (box) {
          // A space that ends a line has no width: it is read with the line before it.
          const middle = (box.top + box.bottom) / 2;
          let nearest = Number.POSITIVE_INFINITY;
          lines.forEach((known, i) => {
            const away = Math.abs((known.top + known.bottom) / 2 - middle);
            if (away < nearest) [nearest, line] = [away, i];
          });
        }
        const last = runs.at(-1);
        if (last && last[1] === line) {
          last[0] += segment;
          continue;
        }
        const words = last ? last[0].trimEnd() : "";
        const space = last ? last[0].slice(words.length) : "";
        if (space !== "" && words !== "") last[0] = words;
        runs.push([words === "" ? segment : space + segment, line]);
      }
      return runs;
    });
  }

  const span = (name) => {
    const el = document.createElement("span");
    el.className = name;
    return el;
  };

  /**
   * Splits the text of every element marked data-lines into its lines as they stand, so that
   * a template can move each one by itself. A line is drawn by a whole copy of the text, laid
   * out as the text is, in which only that line shows: at rest the page looks as it did. The
   * element keeps its place and hides its own text. A name given to data-lines writes the
   * first line's box on the page, as data-rect does.
   *
   * Marked data-words too, each word of a line is a .rs-word with its number in --word, counted
   * on through the page; a line has the number of its first one. It stays in the run of its
   * line: a box of its own would put the words of a Latin name in an Arabic line out of order.
   */
  function splitLines() {
    let words = 0;
    const inWords = (part) =>
      part.split(/(\s+)/).map((word) => {
        if (word.trim() === "") return word;
        const one = span("rs-word");
        one.textContent = word;
        one.style.setProperty("--word", String(words++));
        return one;
      });
    const split = [...document.querySelectorAll("[data-lines]")].map((el) => {
      const lines = lineBoxes(el);
      return {
        el,
        lines,
        runs: lineRuns(el, lines),
        box: el.getBoundingClientRect(),
        style: getComputedStyle(el),
      };
    });
    for (const { el, lines, runs, box, style } of split) {
      if (lines.length === 0) continue;
      const side = (name) => Number.parseFloat(style[name]) || 0;
      const frame = { x: box.left + side("borderLeftWidth"), y: box.top + side("borderTopWidth") };
      const content = {
        x: frame.x + side("paddingLeft"),
        y: frame.y + side("paddingTop"),
        width:
          box.width -
          side("borderLeftWidth") -
          side("borderRightWidth") -
          side("paddingLeft") -
          side("paddingRight"),
      };
      const layer = span("rs-lines");
      lines.forEach((line, index) => {
        const width = line.right - line.left;
        const own = span("rs-line");
        own.style.cssText = `left:${line.left - frame.x}px;top:${line.top - frame.y}px;width:${width}px;height:${line.height}px`;
        own.style.setProperty("--line", String(index));
        own.style.setProperty("--line-w", `${width}px`);
        own.style.setProperty("--line-h", `${line.height}px`);
        if (el.hasAttribute("data-words")) own.style.setProperty("--word", String(words));
        const mask = span("rs-line-mask");
        const text = span("rs-line-text");
        text.style.cssText = `left:${content.x - line.left}px;top:${content.y - line.top}px;width:${content.width}px`;
        for (const node of el.childNodes) text.append(node.cloneNode(true));
        for (const copy of text.querySelectorAll("*")) {
          // The copy is a picture of the text, not a second field.
          for (const { name } of [...copy.attributes]) {
            if (name === "id" || name.startsWith("data-")) copy.removeAttribute(name);
          }
        }
        textNodes(text).forEach((node, i) => {
          node.replaceWith(
            ...runs[i].flatMap(([part, at]) => {
              if (at === index) return el.hasAttribute("data-words") ? inWords(part) : part;
              const rest = span("rs-line-rest");
              rest.textContent = part;
              return rest;
            }),
          );
        });
        mask.append(text);
        own.append(mask);
        layer.append(own);
      });
      if (style.position === "static") el.style.position = "relative";
      el.style.setProperty("--lines", String(lines.length));
      el.setAttribute("data-split", "");
      el.append(layer);
      if (el.dataset.lines) {
        const [first] = lines;
        writeRect(el.dataset.lines, first.left, first.top, first.right - first.left, first.height);
      }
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
    for (const [from, to] of subtitles?.stretches() ?? []) {
      if (from * 1000 <= last) spans.push([from * 1000, Math.min(last, to * 1000)]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    for (const [from, to] of spans) {
      const before = report.timeline.at(-1);
      if (before && from <= before[1] * 1000) before[1] = Math.max(before[1], to / 1000);
      else report.timeline.push([from / 1000, to / 1000]);
    }
    window.RELSPOT_SEEK = (seconds) => {
      for (const animation of animations) animation.currentTime = seconds * 1000;
      subtitles?.draw(seconds);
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
    const scenes = addScenes();
    addVoiceMark();
    await addSubtitles();
    const pictures = fillSlots();
    await drawn([...pictures, ...looks, ...setLogos()]);
    await fontsLoaded();
    fitText();
    if (subtitles) {
      // A template may say where they stand by the place of its own parts.
      measureRects();
      subtitles.lay();
    }
    await fontsLoaded();
    if (film) report.overflow.push(...(await film.lay({ data, present, moving, plays, write })));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    findOverflow();
    if (subtitles) report.overflow.push(...subtitles.overflow);
    // A page that does not play has them to say whether they fit, and not to show.
    if (!plays) for (const el of scenes) el.remove();
    findLowRes(pictures);
    findVideoSlots();
    measureRects();
    judgeGround(pictures);
    if (film) {
      rest.remove();
      report.restSec = film.rest();
      if (moving) report.timeline.push([0, data.duration]);
      window.RELSPOT_BLUR = (instants) => instants.map((seconds) => film.blur?.(seconds) ?? 0);
      window.RELSPOT_MOVES = (spans) => spans.map(([from, to]) => film.moves?.(from, to) ?? null);
      window.RELSPOT_SEEK = async (seconds, footage) => {
        await film.draw(seconds, footage ?? undefined);
        return { videoBlur: 0 };
      };
      await film.draw(moving ? 0 : report.restSec);
      window.RELSPOT_READY = true;
      return;
    }
    if (plays) splitLines();
    if (moving) {
      rest.remove();
      holdTime();
    } else {
      subtitles?.rest(data.subtitles.atSec ?? 0);
    }
    window.RELSPOT_READY = true;
  }

  main().catch((error) => {
    window.RELSPOT_ERROR = error instanceof Error ? error.message : String(error);
  });
})();
