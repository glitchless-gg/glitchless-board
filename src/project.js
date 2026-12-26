// What a game already holds, for the board: the files in the folders the config names, grouped into
// sections, and what the game's own logs say about how each was made.
//
// The game folder is only read. Files are found fresh each time (with a short memory, so a burst of calls
// scans once), because agents make new takes while the board runs.
//
// A big game holds tens of thousands of pictures, most of them frames of a render. So a long numbered run in
// one folder is one item, an "ignore" list leaves folders out, and what was left out is counted. Whatever
// the record already speaks of stays an item of its own, so no verdict or note loses the thing it is about.

import fs from 'node:fs';
import path from 'node:path';
import { FRAMES, MEDIA, extensionsFor, ignorer, loadConfig, pageOf } from './config.js';
import { byName, isInside, realPath, toPosix } from './util.js';

const MAX_DEPTH = 8;
const MAX_ITEMS = 20000; // per section
const NEVER = new Set(['node_modules']); // never searched, and not counted
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_PROMPT_BYTES = 256 * 1024;
const PROMPT_EXT = ['.txt', '.md'];
const FIELD_CHARS = 2000;

// ─── Reading logs ───

/** A small CSV reader: quoted fields, and commas and line breaks inside quotes. Returns { head, rows }. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const head = (rows.shift() || []).map((h) => h.replace(/^﻿/, '').trim());
  return { head, rows: rows.filter((r) => r.some((v) => v.trim())).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? '']))) };
}

function readLog(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_LOG_BYTES) return null;
  const text = fs.readFileSync(file, 'utf8');
  if (/\.jsonl$/i.test(file)) {
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object' && !Array.isArray(o)) rows.push(o);
      } catch {}
    }
    return { head: rows.length ? Object.keys(rows[0]) : [], rows };
  }
  return parseCsv(text);
}

const ID_COLUMNS = ['file', 'path', 'asset', 'id', 'name'];

// ─── Finding files ───

// The scan is one generator that asks for what it needs from the disk: { dir } for a folder's entries,
// { stat } for the times of some files, or nothing, to say this is a good place to pause. Two drivers answer
// it: `drive` at once, and `driveAsync` without holding the process, which is how a served board scans.

function drive(scan) {
  let step = scan.next();
  while (!step.done) {
    const { dir, stat } = step.value || {};
    let got;
    if (dir) {
      try {
        got = fs.readdirSync(dir, { withFileTypes: true });
      } catch {}
    } else if (stat) got = stat.map((f) => fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs || 0);
    step = scan.next(got);
  }
  return step.value;
}

const SLICE_MS = 8;

async function driveAsync(scan) {
  let since = performance.now();
  let step = scan.next();
  while (!step.done) {
    const { dir, stat } = step.value || {};
    let got;
    if (dir) got = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => undefined);
    else if (stat) got = await Promise.all(stat.map((f) => fs.promises.stat(f).then((x) => x.mtimeMs, () => 0)));
    else if (performance.now() - since > SLICE_MS) await new Promise((r) => setImmediate(r));
    else {
      step = scan.next();
      continue;
    }
    since = performance.now();
    step = scan.next(got);
  }
  return step.value;
}

/**
 * Splits the picture names of one folder into single files and runs of frames: at least `least` names that
 * differ only in their last number, evenly counted. Timestamps and scattered numbers are not a run.
 */
function splitRuns(names, least) {
  if (names.length < least) return { singles: names, runs: [] };
  const groups = new Map();
  const singles = [];
  for (const name of names) {
    const m = /^(.*?)(\d{1,15})(\D*)$/.exec(name.slice(0, name.length - path.extname(name).length));
    if (!m) {
      singles.push(name);
      continue;
    }
    const ext = path.extname(name);
    const key = `${m[1]}\0${m[3]}\0${ext.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { before: m[1], after: m[3], ext, frames: [] });
    groups.get(key).frames.push({ name, digits: m[2], n: Number(m[2]) });
  }
  const runs = [];
  for (const run of groups.values()) {
    run.frames.sort((a, b) => a.n - b.n);
    const steps = new Map();
    for (let i = 1; i < run.frames.length; i++) {
      const by = run.frames[i].n - run.frames[i - 1].n;
      steps.set(by, (steps.get(by) || 0) + 1);
    }
    const even = run.frames.length >= least && Math.max(...steps.values()) >= (run.frames.length - 1) * 0.8;
    if (even) runs.push(run);
    else for (const f of run.frames) singles.push(f.name);
  }
  return { singles, runs };
}

const realFolder = (folder) => {
  const real = realPath(folder);
  return real && fs.statSync(real).isDirectory() ? real : null;
};

/** The real paths of the configured folders that exist now: the only places media is served from. */
export function mediaRoots(config) {
  return [...new Set(config.sections.map((s) => realFolder(s.folder)).filter(Boolean))];
}

/**
 * Reads the project. `ids` are the items the record speaks of: each stays an item if its file is there.
 * Returns:
 *   roots     the real paths of the configured folders that exist: the only places media is served from
 *   sections  [{ title, kind, folder, items: [{ id, name, file, at?, caption?, frames? }], left }]
 *             left = { frames, runs, ignored, over }: what is not shown as an item of its own, counted
 *   context   (id) => what is known about a file the project holds, or null
 *   stats     counts, with the log rows that matched nothing
 */
export function scanProject(config, { ids = new Set() } = {}) {
  return drive(scan(config, ids));
}

function* scan(config, ids) {
  const rootReal = realPath(config.root) || config.root;
  const roots = [];
  const sections = [];
  const missing = [];
  const byId = new Map();
  const byFile = new Map();
  const frameOf = new Map(); // a frame's file -> its run's id, for the logs
  const wanted = config.sections;

  const open = (title, kind, folder, extra) => {
    const section = { title, kind, folder, items: [], left: { frames: 0, runs: 0, ignored: 0, over: 0 }, ...extra };
    sections.push(section);
    return section;
  };
  // An id has to name one thing. Two sections that reach the same file under the same id keep the first.
  const add = (section, item) => {
    if (byId.has(item.id)) return;
    Object.assign(item, { section: section.title, kind: section.kind });
    byId.set(item.id, item);
    if (!item.frames && !byFile.has(item.file)) byFile.set(item.file, item.id);
    section.items.push(item);
  };
  const single = (section, base, file) => {
    const rel = toPosix(path.relative(base, file));
    return { id: `${section.title}/${rel}`, name: rel.replace(/\.[^./]+$/, ''), file };
  };

  /** Reads one folder and those inside it into a section. `base` is the folder its ids start from. */
  function* walk(section, s, base, dir, depth, { deep = true, skipping = false } = {}) {
    if (depth > MAX_DEPTH) return;
    const entries = (yield { dir }) || [];
    const here = [];
    const names = [];
    const inGame = toPosix(path.relative(rootReal, dir));
    const prefix = toPosix(path.relative(base, dir));
    const idOf = (name) => `${section.title}/${prefix ? `${prefix}/` : ''}${name}`;
    let seen = 0;
    for (const e of entries) {
      if (++seen % 500 === 0) yield;
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue; // a link could point anywhere: left out
      const folder = e.isDirectory();
      if (folder ? !deep || NEVER.has(e.name) : !e.isFile() || !s.exts.includes(path.extname(e.name).toLowerCase())) continue;
      if (!folder && config.hidden?.(path.join(dir, e.name))) continue;
      const ignored = skipping || s.ignored(inGame ? `${inGame}/${e.name}` : e.name);
      if (folder) here.push({ name: e.name, folder, ignored });
      else if (ignored && !(ids.size && ids.has(idOf(e.name)))) section.left.ignored++;
      else names.push(e.name);
    }
    const { singles, runs } = splitRuns(names, s.frames);
    for (const name of singles) here.push({ name });
    for (const run of runs) {
      yield;
      here.push({ name: run.frames[0].name, run });
      if (ids.size) for (const f of run.frames) if (ids.has(idOf(f.name))) here.push({ name: f.name });
    }
    here.sort((a, b) => byName(a.name, b.name));
    for (const h of here) {
      const full = path.join(dir, h.name);
      if (h.folder) yield* walk(section, s, base, full, depth + 1, { skipping: h.ignored });
      else if (section.items.length >= MAX_ITEMS) section.left.over += h.run ? h.run.frames.length : 1;
      else if (h.run) {
        const { frames, before, after, ext } = h.run;
        const id = idOf(`${before}####${after}${ext}`);
        const first = frames[0];
        const last = frames[frames.length - 1];
        const name = `${prefix ? `${prefix}/` : ''}${before}${first.digits}${after} to ${last.digits} (${frames.length} frames)`;
        // The middle one stands for the run: a render often starts and ends on black.
        add(section, { id, name, file: path.join(dir, frames[frames.length >> 1].name), frames: { count: frames.length, first: path.join(dir, first.name), last: path.join(dir, last.name) } });
        section.left.frames += frames.length;
        section.left.runs++;
        if (config.logs.length) for (const f of frames) frameOf.set(path.join(dir, f.name), id);
      } else add(section, single(section, base, full));
    }
  }

  const ready = (s) => ({ ...s, exts: extensionsFor(s.kind), ignored: ignorer(s.ignore), frames: s.kind === 'sounds' ? Infinity : s.frames ?? FRAMES });
  for (const given of wanted) {
    const s = ready(given);
    const real = realFolder(s.folder);
    if (!real) {
      missing.push(s.folder);
      open(s.title, s.kind, s.folder, { missing: true });
      continue;
    }
    if (!roots.includes(real)) roots.push(real);
    if (!s.split) {
      yield* walk(open(s.title, s.kind, real), s, real, real, 0);
      continue;
    }
    const before = sections.length;
    const here = open(s.title, s.kind, real);
    yield* walk(here, s, real, real, 0, { deep: false });
    const inside = ((yield { dir: real }) || []).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !NEVER.has(e.name));
    for (const e of inside.sort((a, b) => byName(a.name, b.name))) {
      const base = path.join(real, e.name);
      const section = open(`${s.title}: ${e.name}`, s.kind, base);
      yield* walk(section, s, base, base, 1, { skipping: s.ignored(toPosix(path.relative(rootReal, base))) });
      if (!section.items.length && !section.left.ignored) sections.pop();
    }
    if (!here.items.length && !here.left.ignored && sections.length > before + 1) sections.splice(before, 1);
  }

  // Both take the sections as they are now, because a folder may be newer than this scan.
  /** The item for a file inside a configured folder, added if the scan left it out. Returns its id, or null. */
  function place(file, now) {
    if (byFile.has(file)) return byFile.get(file);
    if (config.hidden?.(file)) return null;
    for (const s of now) {
      const real = realFolder(s.folder);
      if (!real || file === real || !isInside(real, file) || !extensionsFor(s.kind).includes(path.extname(file).toLowerCase())) continue;
      const [sub, ...rest] = path.relative(real, file).split(path.sep);
      const split = s.split && rest.length > 0;
      const title = split ? `${s.title}: ${sub}` : s.title;
      const base = split ? path.join(real, sub) : real;
      const section = sections.find((x) => x.title === title) || open(title, s.kind, base);
      const item = single(section, base, file);
      add(section, { ...item, at: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs || 0 });
      return item.id;
    }
    return null;
  }

  /** Puts back an item the record speaks of, if its file is still where its id says. */
  function restore(id, now) {
    const cut = id.indexOf('/');
    if (cut < 0 || byId.has(id)) return;
    const title = id.slice(0, cut);
    for (const s of now) {
      const sub = s.split && title.startsWith(`${s.title}: `) ? title.slice(s.title.length + 2) : null;
      if (sub == null && title !== s.title) continue;
      const real = realFolder(s.folder);
      if (!real) continue;
      const file = path.join(real, sub || '', id.slice(cut + 1));
      // Its own real path, so neither "..", nor a link, reaches anything the scan would not have listed.
      if (allowedMedia([real], file) === file && !path.relative(real, file).split(path.sep).some((part) => part.startsWith('.'))) place(file, now);
    }
  }
  for (const id of ids) {
    if (byId.has(id)) continue;
    yield;
    restore(id, wanted);
  }

  // A long section shows its newest items first, so the times are read for those sections only.
  for (const s of sections) {
    if (s.items.length <= pageOf(s.kind)) continue;
    for (let i = 0; i < s.items.length; i += 64) {
      const some = s.items.slice(i, i + 64);
      const times = yield { stat: some.map((it) => it.file) };
      some.forEach((it, n) => (it.at = times[n]));
    }
  }

  // How each thing was made, from the game's own logs. A row is matched to a file by the value in its id
  // column: a path from the game's root or from the log's own folder, an item id, a file name, or a file
  // name without its extension. A row that matches nothing, or more than one file, is counted, not guessed at.
  const byBase = new Map();
  const byStem = new Map();
  const push = (map, key, id) => (map.has(key) ? map.get(key).push(id) : map.set(key, [id]));
  for (const [id, it] of config.logs.length ? byId : []) {
    if (it.frames) continue;
    push(byBase, path.basename(it.file), id);
    push(byStem, path.basename(it.file, path.extname(it.file)), id);
  }
  const made = new Map(); // id -> [{ log, ...row }]
  const logStats = [];
  for (const log of config.logs) {
    const rel = toPosix(path.relative(config.root, log.file));
    const stat = { log: rel, rows: 0, matched: 0, unmatched: 0, ambiguous: 0 };
    logStats.push(stat);
    let parsed = null;
    try {
      parsed = readLog(log.file);
    } catch {}
    if (!parsed) {
      stat.problem = 'not found, not a file, or larger than 5 MB';
      continue;
    }
    const column = log.id || ID_COLUMNS.find((c) => parsed.head.includes(c));
    if (!column || !parsed.head.includes(column)) {
      stat.problem = `no "${log.id || ID_COLUMNS.join('", "')}" column`;
      continue;
    }
    for (const row of parsed.rows) {
      if (++stat.rows % 50 === 0) yield;
      const value = String(row[column] ?? '').trim();
      if (!value) {
        stat.unmatched++;
        continue;
      }
      let id = null;
      for (const candidate of [path.resolve(config.root, value), path.resolve(path.dirname(log.file), value)]) {
        const real = byFile.has(candidate) || frameOf.has(candidate) ? candidate : realPath(candidate);
        id = (real && (byFile.get(real) || frameOf.get(real))) || null;
        if (id) break;
      }
      if (!id && byId.has(value)) id = value;
      if (!id) {
        const hits = byBase.get(value) || byStem.get(value) || [];
        if (hits.length === 1) id = hits[0];
        else if (hits.length > 1) {
          stat.ambiguous++;
          continue;
        }
      }
      if (!id) {
        stat.unmatched++;
        continue;
      }
      stat.matched++;
      const entry = { log: rel };
      for (const [k, v] of Object.entries(row)) {
        if (v == null || v === '') continue;
        entry[k] = typeof v === 'string' ? v.slice(0, FIELD_CHARS) : v;
      }
      // A prompt kept in its own file: read only if it is a small text file inside the game's folder.
      if (log.prompt_file && typeof row[log.prompt_file] === 'string' && row[log.prompt_file].trim()) {
        const text = readPrompt(rootReal, [path.resolve(path.dirname(log.file), row[log.prompt_file]), path.resolve(config.root, row[log.prompt_file])]);
        if (text != null) entry.prompt = text;
      }
      const list = made.get(id) || [];
      // The last row for a thing in one log is the one kept; earlier rows are counted.
      const earlier = list.findIndex((m) => m.log === rel);
      if (earlier >= 0) {
        entry.earlier_rows = (list[earlier].earlier_rows || 0) + 1;
        list.splice(earlier, 1);
      }
      list.push(entry);
      made.set(id, list);
      if (log.caption && typeof row[log.caption] === 'string' && row[log.caption].trim()) {
        const it = byId.get(id);
        it.caption = row[log.caption].trim().slice(0, 200);
      }
    }
  }

  return {
    name: config.name,
    root: rootReal,
    roots,
    sections,
    missing,
    get size() {
      return byId.size;
    },
    has: (id) => byId.has(id),
    item: (id) => byId.get(id) || null,
    idOfFile: (file) => byFile.get(file) || null,
    place,
    restore,
    context(id) {
      const it = byId.get(id);
      if (!it) return null;
      const out = { section: it.section, kind: it.kind, file: it.file };
      if (it.caption) out.caption = it.caption;
      if (it.frames) out.frames = it.frames;
      if (made.has(id)) out.made = made.get(id);
      return out;
    },
    stats: { sections: sections.length, items: byId.size, logs: logStats },
  };
}

function readPrompt(rootReal, candidates) {
  for (const candidate of candidates) {
    const real = realPath(candidate);
    if (!real || !isInside(rootReal, real) || !PROMPT_EXT.includes(path.extname(real).toLowerCase())) continue;
    try {
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size > MAX_PROMPT_BYTES) continue;
      return fs.readFileSync(real, 'utf8').slice(0, FIELD_CHARS);
    } catch {}
  }
  return null;
}

/**
 * A project that is scanned again when asked after `ms`, so new files show without a restart, and whose
 * config is read again when its file changes.
 *
 * `get` answers at once. A served board calls `ready` first, which scans without holding the process: from
 * then on `get` hands out the last scan and never touches the disk. `ids(after)` names the items the record
 * speaks of since that seq, and `reload` reads the config again.
 */
export function liveProject(config, { ms = 1500, ids = () => new Set(), seq = () => 0, reload = () => loadConfig(config.file, { port: config.port, record: config.stateDir }) } = {}) {
  let last = null;
  let at = 0;
  let every = ms;
  let running = null;
  let served = false;
  let problem = null;
  const stamp = () => {
    const stat = config.file && fs.statSync(config.file, { throwIfNoEntry: false });
    return stat ? `${stat.mtimeMs}:${stat.size}` : '';
  };
  let read = stamp();

  /** Reads the config again if its file changed. One that cannot be used leaves the last good one in place. */
  function check() {
    const now = stamp();
    if (now === read && !problem) return;
    read = now;
    if (!config.file) return;
    try {
      const next = reload();
      if (next.root !== config.root) throw new Error('"root" changed. Restart the board to move it to another folder.');
      config = next;
      problem = null;
      at = 0;
    } catch (err) {
      problem = `The board still uses its last good settings. ${err.message}`;
    }
  }
  const keep = (project, started) => {
    last = project;
    at = Date.now();
    every = Math.max(ms, (at - started) * 5); // a slow disk is not read without a rest
    return last;
  };
  async function scanNow() {
    const started = Date.now();
    const using = config;
    const from = seq();
    const project = await driveAsync(scan(using, ids(0)));
    const recorded = ids(from);
    const now = recorded.size ? config.sections : [];
    for (const id of recorded) project.restore(id, now); // recorded while the scan ran
    keep(project, started);
    if (using !== config) at = 0;
  }

  return {
    get config() {
      check();
      return config;
    },
    get problem() {
      return problem;
    },
    get() {
      if (last && served) return last;
      check();
      if (!last || Date.now() - at > ms) keep(scanProject(config, { ids: ids(0) }), Date.now());
      return last;
    },
    /** Resolves when `get` has something recent to give. With `any`, whatever was scanned last will do. */
    async ready({ any = false } = {}) {
      served = true;
      check();
      while (!last || (!any && Date.now() - at > every)) {
        running ??= scanNow().finally(() => (running = null));
        await running;
      }
    },
  };
}

/**
 * The real path of a picture or sound inside one of the project's media folders, or null.
 * This is the only gate media passes: the page's files and the files an agent posts both go through it.
 */
export function allowedMedia(roots, file) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return null;
  const real = realPath(file);
  if (!real || !MEDIA[path.extname(real).toLowerCase()]) return null;
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return roots.some((r) => isInside(r, real) && real !== r) ? real : null;
}
