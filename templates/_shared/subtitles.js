// The subtitles of a clip, drawn over it as part of the page. runtime.js loads this file when
// the piece has any, and asks it for what they look like at an instant. Nothing here moves by
// itself: the same instant always gives the same picture.
(() => {
  const clamp = (x) => Math.min(1, Math.max(0, x));
  const soft = (x) => 1 - (1 - x) ** 3;
  const settle = (x) => 1 - (1 - x) ** 5;
  const px = (value) => `${Number(value.toFixed(3))}px`;
  /** The most and the least of the type, for one row of a cue, for two and for three. */
  const LINE_STEPS = [
    [1, 1],
    [1, 0.8],
    [0.8, 0.6],
  ];
  const KEY_STEPS = [
    [1, 0.7],
    [0.9, 0.55],
    [0.75, 0.45],
  ];
  /** Cues this close follow each other without a pause between them. */
  const JOINED = 0.06;
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  const make = (name, into, tag = "div") => {
    const el = document.createElement(tag);
    el.className = name;
    into?.append(el);
    return el;
  };

  /** A sentence's full stop is not written: the bar, or the band, ends it. */
  const unstopped = (text) => text.trim().replace(/(?<![.\s])\.$/, "");

  /** Where the line of writing runs in an element, from its top. */
  function baselineOf(el) {
    const mark = document.createElement("span");
    mark.style.cssText = "display:inline-block;width:0;height:0";
    el.prepend(mark);
    const from = mark.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
    mark.remove();
    return from;
  }

  /** A row ends well after one of these, and begins well with one of those. */
  const PAUSE = /[,;:.!?…،؛؟–—][»"”’)\]]*$/;
  const OPENS = new Set(
    [
      "ve veya ya ama fakat ancak çünkü ile",
      "and or but because that who which when while where if as of in on at for with from by to",
      "لكن لأن الذي التي الذين حيث عندما حتى ثم أو في من على إلى عن مع",
    ].flatMap((words) => words.split(" ")),
  );

  /**
   * The best way to cut words into so many rows: the widest row as narrow as can be, save that a
   * cut where the sentence pauses, or before a word that opens a phrase, is worth some width.
   * `after` is what stands after the last word. Widths are in the unit of `room`.
   */
  function rowsOf(words, widths, { space, room, after = 0 }, count) {
    let best;
    const width = (from, to) =>
      widths.slice(from, to).reduce((sum, one) => sum + one, 0) +
      space * (to - from - 1) +
      (to === words.length ? after : 0);
    const opens = (word) => OPENS.has(word.toLowerCase());
    const worth = (at) => {
      if (PAUSE.test(words[at - 1])) return 0.3;
      // A number, like a word that opens a phrase, belongs to the word after it.
      const held = opens(words[at - 1]) || /\p{Nd}$/u.test(words[at - 1]);
      return (opens(words[at]) ? 0.16 : 0) - (held ? 0.16 : 0);
    };
    const cut = (from, left, rows, widest, gained) => {
      if (left === 1) {
        const most = Math.max(widest, width(from, words.length));
        const cost = most / room - gained;
        // A cut that reads well is no reason for a row that does not fit.
        if (best && (most > room ? most >= best.most : best.most <= room && cost >= best.cost)) return;
        best = { most, cost, rows: [...rows, [from, words.length]] };
        return;
      }
      for (let to = from + 1; to <= words.length - left + 1; to++) {
        cut(to, left - 1, [...rows, [from, to]], Math.max(widest, width(from, to)), gained + worth(to));
      }
    };
    if (count <= words.length) cut(0, count, [], 0, 0);
    return best;
  }

  /**
   * The rows of a text and the part of the full type they are set in. `steps` says, for one row,
   * for two and for three, the most and the least of the type. A text too long for the last of
   * them comes back with `over`: by how much.
   */
  function setIn(steps, words, widths, measures) {
    let set;
    for (const [index, [most, least]] of steps.entries()) {
      const cut = rowsOf(words, widths, { ...measures, room: measures.room / most }, index + 1);
      if (cut === undefined) break;
      const last = index + 1 === Math.min(steps.length, words.length);
      // Words that can be cut no further go as small as anything does.
      const floor = last ? Math.min(least, steps.at(-1)[1]) : least;
      const fit = measures.room / cut.most;
      set = { rows: cut.rows, part: Math.min(most, Math.max(floor, fit)) };
      if (fit >= floor) break;
      if (last) set.over = Number(Math.max(1.01, floor / fit).toFixed(2));
    }
    return set;
  }

  /**
   * `place` is the template's element for them. `subtitles` has the look, the cues, and the
   * second until which they stand higher. `band` is the colour of the band under a key.
   */
  window.RELSPOT_SUBTITLES = (place, subtitles, band) => {
    const { look, raisedUntilSec = 0 } = subtitles;
    const root = document.documentElement;
    const rtl = root.dir === "rtl";
    root.dataset.subs = look;
    place.style.setProperty("--band", band);
    const overflow = [];
    make("rs-subs-shade", place);
    const raised = subtitles.cues.some((cue) => cue.fromSec < raisedUntilSec);
    const high = raised ? make("rs-subs-shade", place) : undefined;
    if (high) high.dataset.raised = "";
    const layer = make("rs-cues", place);

    const cues = subtitles.cues.map((cue) => ({ ...cue, text: unstopped(cue.text) }));
    cues.forEach((cue, index) => {
      const before = cues[index - 1];
      const after = cues[index + 1];
      cue.up = cue.fromSec < raisedUntilSec;
      cue.key = cue.key === undefined ? undefined : unstopped(cue.key);
      cue.follows = before !== undefined && cue.fromSec - before.toSec <= JOINED;
      cue.followed = after !== undefined && after.fromSec - cue.toSec <= JOINED;
      // The same name over two cues that follow each other stays where it is.
      cue.nameStays = cue.follows && cue.speaker !== undefined && cue.speaker === before.speaker;
      if (before) before.nameGoesOn = cue.nameStays;
    });

    /** Every character of a text once, in the face that draws it. */
    const probe = (name, texts) => {
      const all = new Set(texts.flatMap((text) => [...graphemes.segment(text)].map((one) => one.segment)));
      all.delete(" ");
      if (all.size === 0) return;
      const el = make(`rs-cue-glyphs ${name}`, place);
      el.dataset.glyphsOf = "subtitles";
      el.textContent = [...all].join(" ");
    };
    const parts = (cue) => {
      if (cue.key === undefined) return { lead: "", key: cue.text };
      return { lead: cue.text.slice(0, cue.text.length - cue.key.length).trim(), key: cue.key };
    };
    if (look === "line") {
      probe(
        "rs-cue-line",
        cues.map((cue) => cue.text),
      );
    } else {
      probe(
        "rs-cue-lead",
        cues.map((cue) => parts(cue).lead),
      );
      probe(
        "rs-cue-row",
        cues.map((cue) => parts(cue).key),
      );
    }
    probe(
      "rs-cue-who",
      cues.map((cue) => cue.speaker ?? ""),
    );

    // ----- "line"

    /** One line of a cue: how far it reaches once so many of its letters are written. */
    function reach(line) {
      if (line.ends === undefined) {
        const box = line.el.getBoundingClientRect();
        const range = document.createRange();
        const node = line.el.firstChild;
        let far = 0;
        line.ends = [0];
        for (const { segment, index } of graphemes.segment(node.data)) {
          range.setStart(node, index);
          range.setEnd(node, index + segment.length);
          for (const part of range.getClientRects()) {
            far = Math.max(far, rtl ? box.right - part.left : part.right - box.left);
          }
          line.ends.push(far);
        }
      }
      return line.ends;
    }

    /** The widths of a text's words, and of a space, as an element like those of its look sets them. */
    function measure(words, like, size) {
      const trial = make(like, layer, "span");
      trial.style.cssText = `position:absolute;width:max-content;padding:0;font-size:${px(size)}`;
      const wide = (text) => {
        trial.textContent = text;
        return trial.getBoundingClientRect().width;
      };
      const widths = words.map(wide);
      const space = wide("n n") - wide("nn");
      trial.remove();
      return { widths, space };
    }

    const lineHeightOf = (el) => Number.parseFloat(getComputedStyle(el).lineHeight);
    const typeOf = (name) => Number.parseFloat(getComputedStyle(root).getPropertyValue(name));

    /** What stands after the last letter: the gap to the bar, and the bar. */
    const GAP = 0.183;
    const BAR = 0.95;

    function layLine(cue) {
      const box = make("rs-cue", layer);
      if (cue.up) box.dataset.raised = "";
      const words = cue.text.split(/\s+/);
      const type = typeOf("--subs-line");
      const { widths, space } = measure(words, "rs-cue-line", type);
      const { rows, part, over } = setIn(LINE_STEPS, words, widths, {
        space,
        room: box.clientWidth,
        after: (GAP + BAR) * type,
      });
      if (over) overflow.push({ field: `cue:${cue.id}`, kind: "clipped", ratio: over });
      const size = type * part;
      box.style.fontSize = px(size);
      cue.lines = rows.map(([from, to]) => {
        const el = make("rs-cue-line", box, "p");
        el.textContent = words.slice(from, to).join(" ");
        return { el, letters: [...graphemes.segment(el.textContent)].length };
      });
      const { top } = box.getBoundingClientRect();
      for (const line of cue.lines) {
        line.ground = line.el.getBoundingClientRect().top - top + baselineOf(line.el) - size * 0.15;
      }
      cue.letters = cue.lines.reduce((sum, line) => sum + line.letters, 0);
      cue.bar = make("rs-cue-bar", box, "i");
      cue.gap = size * GAP;
      const long = Math.min(1.15, 0.45 + cue.letters * 0.0135);
      cue.types = Math.min(long, (cue.toSec - cue.fromSec) * 0.6);
      cue.fades = cue.followed ? 0.08 : 0.18;
      return box;
    }

    function drawLine(cue, past, gone) {
      const x = past(0.04, cue.types);
      const written = cue.letters * (x + (1 - x) * x * 0.35);
      const left = 1 - gone(cue.fades);
      cue.fade = left;
      let before = 0;
      cue.lines.forEach((line, index) => {
        const own = Math.min(line.letters, Math.max(0, written - before));
        const ends = reach(line);
        const whole = Math.floor(own);
        const done = own >= line.letters;
        const seen = ends[whole];
        const hidden = `calc(100% - ${px(seen)})`;
        line.el.style.opacity = left;
        line.el.style.clipPath = done
          ? "none"
          : whole === 0
            ? "inset(0 100% 0 0)"
            : rtl
              ? `inset(-20% -2% -20% ${hidden})`
              : `inset(-20% ${hidden} -20% -2%)`;
        // The bar leads the words, and stays where they end.
        const lastLine = index === cue.lines.length - 1;
        if ((index === 0 || written > before) && (!done || lastLine)) {
          const next = ends[Math.min(line.letters, whole + 1)];
          const edge = done ? ends[line.letters] : seen + (next - seen) * (own - whole);
          cue.bar.style[rtl ? "right" : "left"] = px(edge + (own > 0 ? cue.gap : 0));
          cue.bar.style.top = px(line.ground);
        }
        before += line.letters;
      });
      cue.bar.style.opacity = left * soft(past(0, 0.08));
    }

    // ----- "headline"

    /** The space at each side of a key, inside its band, as the style sets it. */
    const PADDING = 0.2157;
    /** More rows than these over a key would be a text, and not what leads to it. */
    const LEAD_ROWS = 3;

    function layHeadline(cue) {
      const { lead, key } = parts(cue);
      const box = make("rs-cue", layer);
      if (cue.up) box.dataset.raised = "";
      if (cue.speaker !== undefined) cue.who = make("rs-cue-who", box);
      if (lead !== "") {
        cue.lead = make("rs-cue-lead", box, "p");
        cue.lead.textContent = lead;
      }
      const words = key.split(/\s+/);
      const type = typeOf("--subs-key");
      const { widths, space } = measure(words, "rs-cue-row", type);
      const { rows, part, over } = setIn(KEY_STEPS, words, widths, {
        space,
        room: box.clientWidth - 2 * PADDING * type,
      });
      if (over) overflow.push({ field: `cue:${cue.id}`, kind: "clipped", ratio: over });
      const size = type * part;
      if (cue.lead) {
        const high = cue.lead.getBoundingClientRect().height / lineHeightOf(cue.lead);
        const ratio = Math.max(cue.lead.scrollWidth / cue.lead.clientWidth, high / LEAD_ROWS);
        if (ratio > 1.005) {
          overflow.push({ field: `cue:${cue.id}`, kind: "clipped", ratio: Number(ratio.toFixed(2)) });
        }
      }
      cue.words = [];
      cue.bands = [];
      for (const [from, to] of rows) {
        const row = make("rs-cue-row", box);
        row.style.fontSize = px(size);
        const strip = make("rs-cue-band", row, "i");
        const rise = make("rs-cue-rise", row, "span");
        for (let i = from; i < to; i++) {
          const word = make("rs-cue-word", rise, "span");
          word.textContent = words[i];
          if (i < to - 1) rise.append(" ");
          cue.words.push(word);
        }
        const height = row.getBoundingClientRect().height;
        strip.style.top = px(baselineOf(rise) - size * 0.211);
        cue.bands.push({ el: strip, late: from * 0.06 });
        cue.rise = height * 1.22;
      }
      cue.fades = 0.1;
      cue.moves = Math.max(
        0.24 + 0.5 + (cue.bands.at(-1)?.late ?? 0),
        0.07 + (cue.words.length - 1) * 0.06 + 0.42,
      );
      return box;
    }

    function drawHeadline(cue, past, gone) {
      const left = 1 - gone(cue.fades);
      cue.box.style.opacity = left;
      cue.fade = 1;
      if (cue.lead) {
        cue.lead.style.opacity = soft(past(0, 0.16));
        cue.lead.style.transform = `translateY(${px(14 * (1 - settle(past(0, 0.32))))})`;
      }
      for (const { el, late } of cue.bands) {
        el.style.transform = `scaleX(${settle(past(0.24 + late, 0.5)).toFixed(4)})`;
      }
      cue.words.forEach((word, index) => {
        const x = past(0.07 + index * 0.06, 0.42);
        word.style.transform = `translateY(${px(cue.rise * (1 - settle(x)))})`;
        word.style.visibility = x > 0 ? "inherit" : "hidden";
      });
    }

    // ----- both

    /** Lays every cue out, once the fonts are there. */
    function lay() {
      const ceiling = Number.parseFloat(getComputedStyle(root).getPropertyValue("--subs-ceiling"));
      let inTheWay = 0;
      for (const [index, cue] of cues.entries()) {
        cue.box = look === "line" ? layLine(cue) : layHeadline(cue);
        if (cue.speaker !== undefined) {
          cue.who ??= make("rs-cue-who", cue.box);
          cue.who.textContent = cue.speaker;
        }
        cue.top = cue.box.getBoundingClientRect().top;
        const head = Math.min(cue.top, cue.who?.getBoundingClientRect().top ?? cue.top);
        if (head < -1) overflow.push({ field: `cue:${cue.id}`, kind: "outside" });
        else if (cue.up && head < ceiling - 1) inTheWay = Math.max(inTheWay, ceiling - head);
        cue.movedFrom = cue.nameStays ? cues[index - 1].top : cue.top;
      }
      for (const cue of cues) cue.box.style.display = "none";
      if (high) high.style.opacity = "0";
      if (inTheWay > 0) overflow.push(mustGive(inTheWay));
    }

    /**
     * Where the raised ones have no room over the template's own text, that text has to be
     * shorter: the first of the fields it names in data-subtitles that the piece has.
     */
    function mustGive(missing) {
      const names = place.dataset.subtitles.split(/\s+/).filter(Boolean);
      const texts = names.map((name) => [name, document.querySelector(`[data-field="${name}"]`)]);
      const [field, text] = texts.find(([, el]) => el) ?? [`cue:${cues.find((cue) => cue.up).id}`];
      if (!text) return { field, kind: "outside" };
      const { height } = text.getBoundingClientRect();
      const ratio = Math.min(3, height / Math.max(1, height - missing));
      return { field, kind: "clipped", ratio: Number(Math.max(1.05, ratio).toFixed(2)) };
    }

    let shown;
    /** One cue at an instant; at rest, with everything of it in its place. */
    function show(cue, sec, resting) {
      if (shown !== cue) {
        if (shown) shown.box.style.display = "none";
        if (cue) cue.box.style.display = "";
        shown = cue;
      }
      if (!cue) return;
      const past = (from, lasts) => (resting ? 1 : clamp((sec - cue.fromSec - from) / lasts));
      const gone = (lasts) => (resting ? 0 : clamp((sec - cue.toSec + lasts) / lasts));
      if (look === "line") drawLine(cue, past, gone);
      else drawHeadline(cue, past, gone);
      if (!cue.who) return;
      const come = cue.nameStays ? 1 : soft(past(0, 0.3));
      cue.who.style.opacity = come * (cue.nameGoesOn && !resting ? 1 : cue.fade);
      const way = look === "line" && cue.nameStays ? cue.movedFrom - cue.top : 0;
      cue.who.style.transform = `translateY(${px(way * (1 - settle(past(0, 0.3))))})`;
    }

    /** The darkness that goes with the cues that stand higher. */
    const lastHigh = cues.filter((cue) => cue.up).at(-1);
    const firstHigh = cues.find((cue) => cue.up);
    const DARKENS = 0.3;

    return {
      lay,
      overflow,
      /** The stretches in which something of them moves, in seconds. */
      stretches: () => [
        ...cues.flatMap((cue) => {
          const comes = look === "line" ? 0.04 + cue.types : cue.moves;
          return [
            [cue.fromSec, Math.min(cue.toSec, cue.fromSec + Math.max(comes, cue.who ? 0.3 : 0))],
            [Math.max(cue.fromSec, cue.toSec - cue.fades), cue.toSec],
          ];
        }),
        ...(high
          ? [
              [Math.max(0, firstHigh.fromSec - DARKENS), firstHigh.fromSec],
              [lastHigh.toSec, lastHigh.toSec + DARKENS],
            ]
          : []),
      ],
      draw(sec) {
        show(
          cues.find((cue) => sec >= cue.fromSec && sec < cue.toSec),
          sec,
          false,
        );
        if (high) {
          const comes = clamp((sec - firstHigh.fromSec + DARKENS) / DARKENS);
          high.style.opacity = String(comes * (1 - clamp((sec - lastHigh.toSec) / DARKENS)));
        }
      },
      /** The cue that stands at this second, or the next one to come, at rest. */
      rest(sec) {
        const cue = cues.find((one) => sec < one.toSec) ?? cues.at(-1);
        show(cue, sec, true);
        if (high) high.style.opacity = cue.up ? "1" : "0";
      },
    };
  };
})();
