// «عاجل», drawn instant by instant: the approved reel's own numbers, for any news, any outlet
// and any length. What the numbers say at 9:16 with the news it was approved with is that reel.
(() => {
  const $ = (id) => document.getElementById(id);
  const all = (selector) => [...document.querySelectorAll(selector)];

  // --- How things move. ---

  const bezier = (x1, y1, x2, y2) => (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let a = 0;
    let b = 1;
    let t = x;
    for (let i = 0; i < 40; i++) {
      t = (a + b) / 2;
      if (3 * (1 - t) ** 2 * t * x1 + 3 * (1 - t) * t * t * x2 + t ** 3 < x) a = t;
      else b = t;
    }
    return 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t * t * y2 + t ** 3;
  };
  const settle = bezier(0.16, 1, 0.3, 1);
  const glide = bezier(0.77, 0, 0.175, 1);
  const plunge = bezier(0.7, 0, 0.84, 0);
  const part = (t, from, to) => Math.min(1, Math.max(0, (t - from) / (to - from)));
  const mix = (a, b, k) => a + (b - a) * k;
  const lerp = (a, b, k) => a.map((value, i) => mix(value, b[i], k));
  const chance = (seed) => {
    const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
    return x - Math.floor(x);
  };

  /** When it happens, in seconds. The close is counted from the end: `close` is its start. */
  const HIT = 0.2;
  const FLY = [0.78, 1.42];
  const READ = 1.12;
  /** The bands open here whatever the news is: the sound has its blow at this instant. */
  const BAND = 1.8;
  const STEP = 0.05;
  const MOST_STEP = 0.12;
  const CLOSE_SEC = 2.15;
  /** In a long clip the news goes when it has been read, and the footage is seen clear. */
  const FREE = 9.4;

  // --- Where things stand. Places are [x, y, scale] or [x, y, width, height]. ---

  const PLACES = {
    "9x16": { logo: [90, 200], word: [555, 883.5, 1], news: [520, 1430], handle: 1462, room: 900, end: 620 },
    "4x5": { logo: [90, 84], word: [555, 590, 0.95], news: [286, 1178], handle: 1216, room: 900, end: 560 },
    "1x1": { logo: [80, 72], word: [552, 470, 0.86], news: [268, 944], handle: 966, room: 920, end: 500 },
    "16x9": { logo: [110, 84], word: [972, 460, 1], news: [286, 930], handle: 950, room: 1560, end: 620 },
  };
  /** The height of each language's word in its drawing, 456 wide. */
  const DRAWN = { ar: 196, tr: 70.22, en: 65.85 };
  const WORD_WIDTH = 760;
  const LOGO_WIDTH = 181;

  let tools;
  let W;
  let H;
  let plan;
  let when;

  /** The language's word: Arabic and Turkish have their own, every other language the English one. */
  const wordOf = (lang) => {
    const own = lang.toLowerCase().split("-")[0];
    return own === "ar" || own === "tr" ? own : "en";
  };

  // --- The news in lines. ---

  /** Words a line does not end with: they belong to what follows them. */
  const LEANS = new Set(
    "في من على إلى الى عن مع بين عند منذ حتى أن إن لا لم لن ما قد كل أو ثم بعد قبل ve ile için bu bir en the a an of in on at to for and or with by from".split(
      " ",
    ),
  );
  /** Who says it, before a colon: a line of its own, larger. */
  const SPEAKER = /^(\S+(?:\s+\S+){0,3}\s*:)\s+(?=\S)/u;

  const ruler = document.createElement("canvas").getContext("2d");
  const widthOf = (word, size) => {
    ruler.font = `700 ${size}px ${getComputedStyle($("news")).fontFamily}`;
    return ruler.measureText(word).width;
  };

  /**
   * Breaks words into lines no wider than `room`: as few as they take, of about one length,
   * and none that ends with a word that leans on the next. Undefined when a word is too wide.
   */
  function inLines(words, size, room) {
    const gap = size * 0.24;
    const widths = words.map((word) => widthOf(word, size));
    if (words.length === 0) return [];
    if (Math.max(...widths) > room) return undefined;
    const wide = (from, to) => {
      let sum = gap * (to - from - 1);
      for (let i = from; i < to; i++) sum += widths[i];
      return sum;
    };
    let least = 1;
    for (let from = 0, i = 1; i <= words.length; i++) {
      if (wide(from, i) <= room) continue;
      least++;
      from = i - 1;
    }
    const goal = wide(0, words.length) / least;
    const best = new Map();
    const from = (start, left) => {
      if (start === words.length) return left === 0 ? { cost: 0, lines: [] } : undefined;
      if (left === 0) return undefined;
      const key = `${start} ${left}`;
      if (best.has(key)) return best.get(key);
      let found;
      for (let end = start + 1; end <= words.length && wide(start, end) <= room; end++) {
        const rest = from(end, left - 1);
        if (rest === undefined) continue;
        const leans = end < words.length && LEANS.has(words[end - 1].toLowerCase());
        const cost = ((wide(start, end) - goal) / room) ** 2 + (leans ? 0.5 : 0) + rest.cost;
        if (found === undefined || cost < found.cost) {
          found = { cost, lines: [words.slice(start, end), ...rest.lines] };
        }
      }
      best.set(key, found);
      return found;
    };
    return from(0, least)?.lines;
  }

  const split = (text) => text.trim().split(/\s+/u).filter(Boolean);

  /** The news at one size: its rows, and how high it all is. Undefined when a word is too wide. */
  function newsAt(size, room) {
    const k = size / 104;
    const headline = String(tools.data.fields.headline ?? "").trim();
    const said = SPEAKER.exec(headline);
    const rows = [];
    let rest = headline;
    if (said && widthOf(said[1], 120 * k) <= room) {
      rows.push({ words: split(said[1]), lead: true });
      rest = headline.slice(said[0].length);
    }
    const plain = inLines(split(rest), size, room);
    const marked = inLines(split(String(tools.data.fields.highlight ?? "")), size, room);
    if (plain === undefined || marked === undefined) return undefined;
    rows.push(...plain.map((words) => ({ words })), ...marked.map((words) => ({ words, mark: true })));
    const high = rows.reduce((sum, row) => sum + (row.lead ? 166 : 142) * k, 0);
    return { size, k, rows, height: high + (marked.length > 0 ? 28 * k : 0) };
  }

  /** The largest size at which the news stands in its place. */
  function newsFor([top, bottom], room) {
    let found;
    for (let size = 104; size >= 44; size -= 1) {
      const news = newsAt(size, room);
      if (news === undefined) continue;
      found = news;
      if (news.height <= bottom - top) return { news, over: 1 };
    }
    return { news: found, over: found === undefined ? 2 : found.height / (bottom - top) };
  }

  const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u;
  const LETTER = /\p{L}/u;

  /** Whether a word reads against the page: by its letters or, without any, by its neighbours'. */
  function writtenAgainst(words, index, rtl) {
    const against = (word) => LETTER.test(word) && RTL.test(word) !== rtl;
    if (LETTER.test(words[index])) return against(words[index]);
    const before = words.slice(0, index).findLast((word) => LETTER.test(word));
    // A number goes with the name before it: "GPT 5" is one name.
    if (/^\p{N}/u.test(words[index]) && before !== undefined && before === words[index - 1])
      return against(before);
    const after = words.slice(index + 1).find((word) => LETTER.test(word));
    return before !== undefined && after !== undefined && against(before) && against(after);
  }

  const span = (name) => {
    const el = document.createElement("span");
    el.className = name;
    return el;
  };

  /** Puts the news on the page. Each word has its turn; lines are a little further apart. */
  function addNews(news, top, edge) {
    const box = $("news");
    const rtl = document.documentElement.dir === "rtl";
    box.style.top = `${top}px`;
    box.style[rtl ? "right" : "left"] = `${edge}px`;
    box.style.width = `${plan.room}px`;
    box.style.fontSize = `${news.size}px`;
    const words = [];
    const bands = [];
    let turn = 0;
    news.rows.forEach((row, index) => {
      const line = document.createElement("div");
      line.className = "ln";
      line.dataset.glyphsOf = row.mark ? "highlight" : "headline";
      line.style.height = `${(row.lead ? 166 : 142) * news.k}px`;
      if (row.lead) line.style.fontSize = `${120 * news.k}px`;
      if (row.mark) {
        if (bands.length === 0 && index > 0) line.style.marginTop = `${10 * news.k}px`;
        const band = document.createElement("div");
        band.className = "hl";
        band.style.height = `${(index === news.rows.length - 1 ? 160 : 143) * news.k}px`;
        band.style[rtl ? "right" : "left"] = `${-20 * news.k}px`;
        line.append(band);
        bands.push({ el: band, line, turn });
      }
      let run;
      row.words.forEach((text, i) => {
        // A name of several words in the other script keeps its own order inside the line.
        const other = writtenAgainst(row.words, i, rtl);
        if (i > 0) (other && run ? run : line).append(span("sp"));
        if (!other) run = undefined;
        else if (run === undefined) {
          run = span("run");
          run.dir = rtl ? "ltr" : "rtl";
          line.append(run);
        }
        const word = span("w");
        const inner = document.createElement("i");
        inner.dir = "auto";
        inner.textContent = text;
        word.append(inner);
        (run ?? line).append(word);
        words.push({ el: inner, turn: turn++, mark: row.mark === true });
      });
      turn += 0.9;
      box.append(line);
    });
    for (const band of bands) {
      const line = band.line.getBoundingClientRect();
      const last = [...band.line.querySelectorAll(".w")].at(-1).getBoundingClientRect();
      const reach = rtl ? line.right - last.left : last.right - line.left;
      band.el.style.width = `${reach + 40 * news.k - 16}px`;
    }
    const first = bands[0]?.turn ?? 0;
    return { words, bands, step: first > 0 ? Math.min(MOST_STEP, (BAND - READ) / first) : STEP };
  }

  // --- The logo's signals: a logo with a dot inside circles sends some more from it at the close. ---

  /** The dots of the logo that have at least two circles around them, as parts of its width and height. */
  function signalsOf(img) {
    const width = Math.min(1218, img.naturalWidth);
    const height = Math.round((width * img.naturalHeight) / img.naturalWidth);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    const solid = (x, y) =>
      x >= 0 && y >= 0 && x < width && y < height && data[(y * width + x) * 4 + 3] >= 128;
    const seen = new Uint8Array(width * height);
    const found = [];
    const stack = [];
    for (let start = 0; start < seen.length; start++) {
      if (seen[start] || data[start * 4 + 3] < 128) continue;
      let [count, left, right, top, bottom] = [0, width, 0, height, 0];
      seen[start] = 1;
      stack.push(start);
      while (stack.length > 0) {
        const at = stack.pop();
        const x = at % width;
        const y = (at - x) / width;
        count++;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
        for (const [nx, ny] of [
          [x + 1, y],
          [x - 1, y],
          [x, y + 1],
          [x, y - 1],
        ]) {
          if (!solid(nx, ny) || seen[ny * width + nx]) continue;
          seen[ny * width + nx] = 1;
          stack.push(ny * width + nx);
        }
      }
      const [w, h] = [right - left + 1, bottom - top + 1];
      const filled = count / (w * h);
      if (w < width * 0.02 || w > width * 0.12 || Math.abs(w / h - 1) > 0.08) continue;
      if (filled < 0.72 || filled > 0.84) continue;
      const [x, y] = [Math.round((left + right) / 2), Math.round((top + bottom) / 2)];
      if (circlesAround(data, width, height, x, y, w / 2) >= 2) found.push([x / width, y / width]);
    }
    return found;
  }

  /** How many circles lie around a dot: going out from it, how often clear ground is followed by ink. */
  function circlesAround(data, width, height, x, y, radius) {
    let circles = 0;
    let clear = false;
    for (let r = radius + 2; r < radius * 3.2; r += 1.5) {
      const around = Math.ceil(2 * Math.PI * r);
      let ink = 0;
      for (let i = 0; i < around; i++) {
        const angle = (i / around) * 2 * Math.PI;
        const px = Math.round(x + r * Math.cos(angle));
        const py = Math.round(y + r * Math.sin(angle));
        if (px >= 0 && py >= 0 && px < width && py < height) ink += data[(py * width + px) * 4 + 3];
      }
      const mean = ink / around;
      if (mean < 25) clear = true;
      else if (clear && mean > 60) {
        circles++;
        clear = false;
      }
    }
    return circles;
  }

  // --- Before the first instant. ---

  async function lay(given) {
    tools = given;
    const { data } = tools;
    const root = document.documentElement;
    const identity = data.identityOnly;
    W = data.size.width;
    H = data.size.height;
    for (const canvas of all("canvas")) {
      canvas.width = W;
      canvas.height = H;
    }
    const place = PLACES[data.size.slug];
    plan = { ...place, edge: place.logo[0] };

    const word = wordOf(root.lang);
    for (const svg of all("#word svg")) if (svg.dataset.word !== word) svg.remove();
    const high = word === "ar" ? 327 : (WORD_WIDTH * DRAWN[word]) / 456;
    const pictures = ["streak", "ghost"].map((name) => {
      $(name).src = `${name}-${word}.${word === "ar" ? "png" : "webp"}`;
      return $(name);
    });
    await Promise.all(pictures.map((img) => img.decode()));
    Object.assign($("word").style, { width: `${WORD_WIDTH}px`, height: `${high}px` });
    plan.middle = [WORD_WIDTH / 2, word === "ar" ? 170 : high / 2];

    // The logo in its corner, the tag under it, and both at the close.
    const logo = $("logo");
    const scale = Number(getComputedStyle(logo).getPropertyValue("--logo-scale")) || 1;
    const shape = logo.naturalHeight / logo.naturalWidth;
    const own = Math.round(LOGO_WIDTH * scale);
    const end = Math.min(place.end, 3.1 * own, 300 / shape);
    const endTop = Math.round(H * 0.4715 - (end * shape) / 2);
    plan.logo = { from: [...place.logo, own], to: [(W - end) / 2, endTop, end] };
    plan.signals = identity || !tools.plays ? [] : signalsOf(logo);
    const tag = { x: place.logo[0], y: Math.round(place.logo[1] + own * shape + 18.6), w: 200, h: 66 };
    // The word fills its tag as it does in Arabic; written lower, it is as wide as the tag lets it be.
    const small = word === "ar" ? 0.16 : 0.222;
    const [cx, cy, big] = place.word;
    plan.word = {
      from: [cx - (WORD_WIDTH / 2) * big, cy - (high / 2) * big, big],
      to: [
        word === "ar" ? tag.x + 39 : tag.x + (tag.w - WORD_WIDTH * small) / 2,
        word === "ar" ? tag.y + 7 : tag.y + (tag.h - high * small) / 2,
        small,
      ],
    };
    const lineAt = word === "ar" ? cy + 210.5 * big : cy + (high / 2 + 48) * big;
    const endLine = Math.round(endTop + end * shape + 57.4);
    plan.line = {
      from: [cx - 367 * big, lineAt, 730 * big, 12],
      tag: [tag.x, tag.y, tag.w, tag.h],
      to: [(W - end) / 2, endLine, end, 12],
    };

    // Everything below is measured: the reel's letters are there first.
    const texts = Object.values(data.fields).join(" ");
    const faces = ["--arabic", "--latin"].map((name) => getComputedStyle(root).getPropertyValue(name));
    await Promise.all(
      faces.flatMap((face) =>
        [400, 700].map((weight) => document.fonts.load(`${weight} 104px ${face}`, texts)),
      ),
    );

    const problems = [];
    const [top, bottom] = place.news;
    if (identity) {
      for (const id of ["news", "word", "line", "handle", "flash"]) $(id)?.remove();
      for (const el of all(".side")) el.remove();
      plan.news = { words: [], bands: [], step: STEP };
    } else {
      // What stands over the tag's foot, on a logo that is taller than most, goes down with it.
      const from = Math.max(top, tag.y + tag.h + 34);
      const handle = $("handle");
      const until = handle ? bottom : Math.min(bottom + 90, H - 64);
      // The corner's column is the logo's own where the picture is wide.
      const { news, over } = newsFor([from, until], plan.room);
      if (news === undefined || over > 1.001) {
        problems.push({ field: "headline", kind: "clipped", ratio: Math.round(over * 100) / 100 });
      }
      if (news !== undefined) {
        // A short news stands a little lower, nearer to the middle of its place.
        const down = Math.max(0, Math.min(from + 890, until) - from - news.height) * 0.4;
        plan.news = addNews(news, Math.round(from + down), plan.edge);
      } else {
        plan.news = { words: [], bands: [], step: STEP };
      }
      if (handle) layHandle(handle, endLine, problems);
    }

    // The times of the close, and of the news' leaving, for the length it plays.
    const duration = data.duration ?? 9.6;
    const close = duration - CLOSE_SEC;
    const full = tools.moving && data.motion === "full";
    when = { duration, close, full, leave: full ? FREE : close - 0.25 };
    return problems;
  }

  /** The account: its first part, between asterisks, is bold, as the outlet writes its name. */
  function layHandle(handle, endLine, problems) {
    const text = String(tools.data.fields.account).trim().replace(/^@/, "");
    const [, before, bold, after] = /^([^*]*)\*([^*]+)\*(.*)$/u.exec(text) ?? [undefined, text, "", ""];
    const name = handle.querySelector("span");
    const strong = document.createElement("b");
    strong.textContent = bold;
    name.replaceChildren(before, ...(bold === "" ? [] : [strong]), after.replaceAll("*", ""));
    const wide = handle.getBoundingClientRect().width;
    const small = Math.min(1.05, (W - 2 * plan.edge) / wide);
    const large = Math.min(1.22, (W - 120) / wide);
    if (small < 0.5) problems.push({ field: "account", kind: "clipped", ratio: 0.5 / small });
    plan.account = {
      from: [plan.edge, plan.handle, small],
      // In the middle by what is seen of it: the first sign has clear ground at its left.
      to: [Math.round((W - wide * large) / 2 + 4.95 * large), endLine + 56, large],
    };
  }

  // --- One instant. ---

  /** Embers over the fire, and a few large ones near the lens. */
  function embers(canvas, count, seed, near, t, strength) {
    const c = canvas.getContext("2d");
    c.clearRect(0, 0, W, H);
    if (strength <= 0) return;
    const [across, down] = [W / 1080, H / 1920];
    for (let i = 0; i < count; i++) {
      const r = (k) => chance(seed + i * 7.3 + k);
      const life = near ? 5 + r(1) * 4 : 3.5 + r(1) * 4;
      const u = (t / life + r(2)) % 1;
      const x0 = near ? r(3) * 1080 : 590 + (r(3) - 0.5) * 420;
      const y0 = near ? 2000 : 1330;
      const sway = Math.sin(t * (0.6 + r(4)) + r(5) * 6) * (near ? 50 : 34);
      const x = (x0 + sway + u * (near ? 120 : 210) * (r(6) + 0.2)) * across;
      const y = (y0 - u * (near ? 2100 : 900) * (0.6 + r(7) * 0.5)) * down;
      const size = near ? 2 + r(8) * 5 : 1 + r(8) * 2.1;
      const flicker = 0.45 + 0.55 * Math.sin(t * (7 + r(9) * 9) + r(1) * 9) ** 2;
      const a = Math.sin(Math.PI * u) * flicker * strength * (near ? 0.5 : 0.9);
      const g = c.createRadialGradient(x, y, 0, x, y, size * 3.2);
      g.addColorStop(0, `rgba(255,${(170 + r(3) * 50) | 0},110,${a})`);
      g.addColorStop(0.3, `rgba(255,96,44,${a * 0.6})`);
      g.addColorStop(1, "rgba(200,20,20,0)");
      c.fillStyle = g;
      c.beginPath();
      c.arc(x, y, size * 3.2, 0, 7);
      c.fill();
    }
  }

  async function showFootage(url) {
    const img = $("footage");
    if (url === undefined) {
      img.style.display = "none";
      return;
    }
    img.style.display = "";
    if (img.dataset.url === url) return;
    img.src = url;
    img.dataset.url = url;
    await img.decode();
  }

  async function draw(t, footage) {
    await showFootage(footage);
    const { close, leave, full, duration } = when;
    const identity = tools.data.identityOnly;
    const b = identity ? 0 : glide(part(t, ...FLY));
    const c = identity ? 0 : glide(part(t, close, close + 0.7));
    // How far the picture gives way to the words: in a long clip it comes back between them.
    const free = full ? glide(part(t, leave, leave + 0.6)) * (1 - c) : 0;
    const veil = b * (1 - free);
    const hit = Math.max(0, t - HIT);
    const struck = t >= HIT;

    // The camera: a long push, a knock on the strike, a step back for the text.
    const knock = struck && !identity ? Math.exp(-hit * 7.5) : 0;
    const [shakeX, shakeY] = [Math.sin(hit * 61) * 15 * knock, Math.cos(hit * 53) * 20 * knock];
    const first = identity ? 0 : 1 - settle(part(t, HIT, HIT + 1.6));
    const push = 1.06 + ((0.022 * t) / Math.max(9.6, duration)) * 3 + 0.1 * first + 0.05 * veil - 0.05 * c;
    const blur = 6 * veil * (1 - c * 0.35) + (identity ? 0 : 8 * (1 - settle(part(t, HIT, HIT + 0.7))));
    $("camera").style.transform = `translate(${shakeX}px,${shakeY}px)`;
    for (const el of [$("footage"), ...all(".photo, .ground")]) {
      el.style.transform = `scale(${identity ? 1 : push})`;
      el.style.filter = identity ? "" : `blur(${blur.toFixed(2)}px) brightness(${1.06 + 0.5 * knock})`;
    }
    if (identity) {
      for (const id of ["glow", "deep", "embers", "sparks"]) $(id).style.opacity = 0;
      const logo = $("logo").style;
      const [x, y, width] = plan.logo.from;
      Object.assign(logo, { left: `${x}px`, top: `${y}px`, width: `${width}px` });
      $("black").style.opacity = 0;
      return;
    }
    $("deep").style.opacity = mix(0.1, 0.85, veil) * (1 - 0.12 * c);
    $("glow").style.opacity =
      (0.34 + 0.3 * Math.sin(t * 2.6 - 0.6) ** 2) * (1 - 0.25 * b) * (1 - free) + 0.6 * knock;
    embers($("embers"), 60, 3, false, t, (1 - 0.6 * b) * (1 - free));
    embers($("sparks"), 16, 91, true, t, (0.55 + 0.3 * c) * (1 - free));

    // The word strikes, glides into its tag, and goes before the close.
    const landed = plunge(part(t, -0.06, HIT));
    const [wx, wy, ws] = lerp(plan.word.from, plan.word.to, b);
    const rings = 1 + 0.045 * Math.exp(-hit * 9) * Math.cos(hit * 26);
    const strike = mix(2.5, 1, landed) * (struck ? rings : 1);
    const [mx, my] = plan.middle;
    $("word").style.opacity = 1 - plunge(part(t, close - 0.15, close + 0.05));
    $("word").style.transform =
      `translate(${wx + shakeX * 0.5}px,${wy + shakeY * 0.5}px) scale(${ws}) translate(${mx}px,${my}px) scale(${strike}) translate(${-mx}px,${-my}px)`;
    const calm = settle(part(t, HIT, HIT + 1.5));
    const drift = Math.sin(t * 0.9) * 5;
    $("streak").style.opacity = (1 - calm) * 0.85 * (struck ? 1 : landed);
    $("streak").style.transform = `translate(${mix(46, 0, calm)}px,${mix(50, 0, calm)}px)`;
    $("ghost").style.opacity = mix(0.5, 0.4, calm) * (1 - b);
    $("ghost").style.transform = `translate(${18 + drift}px,${-14 + drift * 0.9}px)`;

    // The red line draws itself, becomes the tag, and ends under the logo.
    const line = b < 1 ? lerp(plan.line.from, plan.line.tag, b) : lerp(plan.line.tag, plan.line.to, c);
    Object.assign($("line").style, {
      left: `${line[0]}px`,
      top: `${line[1]}px`,
      width: `${line[2]}px`,
      height: `${line[3]}px`,
      transform: `scaleX(${settle(part(t, 0.3, 0.62))})`,
    });

    const logo = lerp(plan.logo.from, plan.logo.to, c);
    const come = settle(part(t, 0.05, 0.5));
    Object.assign($("logo").style, {
      left: `${logo[0]}px`,
      top: `${logo[1] - (1 - come) * 20}px`,
      width: `${logo[2]}px`,
      opacity: come,
    });

    if (plan.account) {
      const ends = t >= close + 0.25;
      const [x, y, scale] = ends ? plan.account.to : plan.account.from;
      const here = settle(ends ? part(t, close + 0.5, close + 1) : part(t, 2.3, 2.8));
      Object.assign($("handle").style, {
        transform: `translate(${x}px,${y + (1 - here) * 26}px) scale(${scale})`,
        opacity: ends ? here : here * (1 - part(t, leave + 0.05, leave + 0.3)),
      });
    }

    // The news, word by word, and out together.
    const gone = plunge(part(t, leave, leave + 0.3));
    $("news").style.opacity = 1 - gone;
    $("news").style.transform = `translateY(${-50 * gone}px)`;
    const { words, bands, step } = plan.news;
    for (const { el, turn, mark } of words) {
      const start = READ + turn * step;
      const late = mark ? 0.22 : 0;
      el.style.transform = `translateY(${(1 - settle(part(t, start + late, start + 0.62 + late))) * 125}%)`;
      el.style.opacity = part(t, start, start + 0.12);
    }
    bands.forEach(({ el }, i) => {
      const start = READ + bands[0].turn * step + 0.07 * Math.min(i, 3);
      el.style.transform = `scaleX(${glide(part(t, start, start + 0.5))})`;
    });

    drawSource(t, close);
    drawRings(t, close, logo);
    $("flash").style.opacity = struck ? 0.95 * Math.exp(-hit * 8.5) : 0;
    const dark = part(t, duration - 0.4, duration - 0.03) ** 1.5;
    $("black").style.opacity = Math.max(0.25 * (1 - part(t, 0, 0.15)), dark);
  }

  function drawSource(t, close) {
    for (const side of all(".side")) {
      side.style.opacity = t < 1.6 ? 0 : 1 - part(t, close, close + 0.3);
      const pops = (selector, start, long) => {
        const k = settle(part(t, start, start + long));
        Object.assign(side.querySelector(selector).style, {
          opacity: k,
          transform: `scale(${mix(0.5, 1, k)})`,
        });
      };
      pops(".side-light", 1.6, 0.25);
      pops(".side-lens", 2.05, 0.35);
      side.querySelector(".side-body").style.strokeDashoffset = 1 - glide(part(t, 1.7, 2.2));
      side.querySelector(".side-text").style.opacity = part(t, 2.1, 2.6);
    }
  }

  function drawRings(t, close, [x, y, width]) {
    const start = close + 0.6;
    const q = width / 1218;
    const made = [];
    for (const [dx, dy] of t > start ? plan.signals : []) {
      for (let i = 0; i < 2; i++) {
        const u = (t - start - i * 0.55) / 1.3;
        if (u <= 0 || u >= 1) continue;
        const radius = (54 + settle(u) * 120) * q;
        const ring = document.createElement("div");
        ring.className = "ring";
        ring.style.cssText = `left:${x + dx * width - radius}px;top:${y + dy * width - radius}px;width:${2 * radius}px;height:${2 * radius}px;opacity:${(1 - u) * 0.7}`;
        made.push(ring);
      }
    }
    $("rings").replaceChildren(...made);
  }

  /** The instant that stands for the whole of it: the news is there, and still. */
  const rest = () => Math.min(5.5, when.close - 1);

  window.RELSPOT_FILM = { lay, draw, rest };
})();
