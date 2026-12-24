// Articles for Instapaper: download saved Instapaper articles as EPUB.
//
// Uses Instapaper API v2 with a personal access token: each user registers
// their own Instapaper application and generates a token for their own
// account. The article text endpoint is free for that "personal use" case.
//
// The card stores the token, and optionally a converter Worker's address, in
// config.json. device.json reads the same file, so with a converter the
// reader can list and download articles on its own.
//
// Sync lists one Instapaper section or folder and saves each new article to
// DEST_DIR. With a converter, the reader downloads the finished EPUB, images
// included, from the Worker. Without one, the page fetches the parsed text
// and builds a text-only EPUB itself (epub.js). Downloads go to the SD card
// through /api/fetch, because the relay holds a response in the reader's RAM
// and refuses anything over 32 KB.
(function () {
  const API_BASE = 'https://www.instapaper.com/api/2';
  const DEST_DIR = '/Instapaper';
  const DEFAULT_LIMIT = 10;
  const MAX_LIMIT = 50;
  // /api/plugin-fs accepts at most 256 KB per file; converter downloads go
  // through /api/fetch, which has no limit.
  const MAX_EPUB_BYTES = 256 * 1024;
  const SECTIONS = [
    { id: 'home', title: 'Home' },
    { id: 'archive', title: 'Archive' },
    { id: 'liked', title: 'Liked' },
  ];
  // Bookmark categories without text to read.
  const NO_TEXT_CATEGORIES = { 2: 'a video', 3: 'a PDF' };

  const utf8Encoder = new TextEncoder();

  // A converter address without a trailing slash, or '' when it is not one.
  function normalizeWorkerUrl(value) {
    const url = String(value || '').trim().replace(/\/+$/, '');
    return /^https?:\/\/[^/\s]+(\/\S*)?$/.test(url) ? url : '';
  }

  // GET / on the Worker answers with this text.
  const WORKER_BANNER = 'Articles for Instapaper converter';

  // config.json: `use_worker` is the switch, `worker_address` the address the
  // user entered, and `worker_url` the address in use ('' when off). The
  // reader's device.json reads `worker_url`. Older configs only had
  // `worker_url`.
  function converterSettings(cfg) {
    const address = cfg.worker_address || cfg.worker_url || '';
    const use = cfg.use_worker === undefined ? !!cfg.worker_url : !!cfg.use_worker;
    return { use_worker: use && !!address, worker_address: address, worker_url: use ? address : '' };
  }

  // Progress and archiving: the reader queues a reader.exit event when you
  // leave an Instapaper article and sends it on its next Wi-Fi connection.
  // The same request is bound to sleep.enter, which turns Wi-Fi on at sleep,
  // so sleeping in an article sends it at once. `require_meta` limits both to
  // books with the article ID in their sidecar (written at download time):
  // other books queue nothing, so sleeping in them never turns Wi-Fi on. The
  // converter archives an article left on its last page, which the reader
  // reports as end_percent 100 (worker/events.js). The handlers live in
  // device.json only while the option is on, because the firmware keeps
  // retrying events it cannot deliver.
  const EXIT_HANDLER = {
    request: {
      method: 'POST',
      url: '{cfg.worker_url}/events/exit',
      headers: { Authorization: 'Bearer {token}', 'Content-Type': 'application/json' },
      body: '{"instapaper_id":"{meta.instapaper_id}","percent":"{event.percent}","end_percent":"{event.end_percent}","ts":"{event.ts}"}',
    },
    require_meta: 'instapaper_id',
  };

  // `manifest` with the event handlers added or removed.
  function withExitEvents(manifest, enabled) {
    const out = Object.assign({}, manifest);
    if (enabled) out.events = { 'reader.exit': EXIT_HANDLER, 'sleep.enter': EXIT_HANDLER };
    else delete out.events;
    return out;
  }

  // Without the converter the reader can list articles but not download them:
  // the firmware only shows "Download failed". So Home, Archive and Liked
  // warn before they open, the description says so, and the folder lists,
  // whose entries come from Instapaper and cannot carry a notice, are left
  // out. The shipped device.json is the converter-on version.
  const DESCRIPTION = 'Read your saved Instapaper articles as EPUB.';
  const NO_CONVERTER_DESCRIPTION =
    "Downloading articles here needs the converter: set it up on the reader's web Plugins page.";
  const NO_CONVERTER_NOTICE = {
    title: 'Converter needed',
    message:
      "Downloading articles on the reader needs the converter. Set it up on the reader's web Plugins page, or use Sync now there.",
  };
  const FOLDER_LISTS = {
    lists_url: API_BASE + '/folders',
    lists_headers: { Authorization: 'Bearer {token}' },
    lists_items: 'folders',
  };

  // `manifest` with the lists and description for the converter on or off.
  function withConverter(manifest, on) {
    const browse = Object.assign({}, manifest.browse);
    browse.lists = (browse.lists || []).map((list) => {
      const out = Object.assign({}, list);
      if (on) delete out.notice;
      else out.notice = NO_CONVERTER_NOTICE;
      return out;
    });
    for (const key of Object.keys(FOLDER_LISTS)) delete browse[key];
    if (on) Object.assign(browse, FOLDER_LISTS);
    return Object.assign({}, manifest, { description: on ? DESCRIPTION : NO_CONVERTER_DESCRIPTION, browse });
  }

  // device.json as the saved settings need it.
  function manifestFor(manifest, cfg) {
    const converter = converterSettings(cfg);
    return withExitEvents(withConverter(manifest, converter.use_worker), converter.use_worker && !!cfg.archive);
  }

  // The article's ID next to the book ("<book>.meta.json"), for the event.
  function sidecarFor(file, bookmarkId) {
    return [file + '.meta.json', bytesToBase64(utf8Encoder.encode(JSON.stringify({ instapaper_id: String(bookmarkId) })))];
  }

  // The request the reader's device.json download makes.
  function workerArticleUrl(cfg, bookmark) {
    return (
      cfg.worker_url +
      '/bookmarks/' +
      bookmark.id +
      '.epub?lang=' +
      encodeURIComponent(cfg.lang || 'en') +
      '&title=' +
      encodeURIComponent(bookmark.title || '') +
      '&url=' +
      encodeURIComponent(bookmark.url || '')
    );
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  // --- Instapaper API -----------------------------------------------------------

  function authHeaders(cfg) {
    return { Authorization: 'Bearer ' + cfg.token };
  }

  function sectionQuery(section) {
    return section.indexOf('folder:') === 0
      ? 'folder_id=' + encodeURIComponent(section.slice(7))
      : 'section=' + encodeURIComponent(section);
  }

  function apiError(status, body) {
    let message = '';
    try {
      message = JSON.parse(body).error.message || '';
    } catch (e) {}
    let text;
    if (status === 401) text = 'Instapaper did not accept the access token';
    else if (status === 403) text = 'Instapaper refused: ' + (message || 'not allowed');
    else if (status === 429) text = 'Instapaper rate limit reached, try again later';
    else text = 'Instapaper answered HTTP ' + status + (message ? ': ' + message : '');
    const err = new Error(text);
    err.status = status;
    return err;
  }

  // Small responses (account, folders) come back through the relay.
  async function relayJson(api, cfg, path) {
    const r = await api.relay('GET', API_BASE + path, authHeaders(cfg), '');
    if (r.status !== 200) throw apiError(r.status, r.body);
    return JSON.parse(r.body);
  }

  // Large responses go to `tmpPath` on the SD card first. /api/fetch reports a
  // failed request without its body, so on failure the same request is sent
  // through the relay to learn the status; error bodies are small.
  async function fetchJson(api, cfg, io, path, tmpPath) {
    try {
      await api.fetchToSd(API_BASE + path, tmpPath, authHeaders(cfg));
    } catch (fetchError) {
      let r;
      try {
        r = await api.relay('GET', API_BASE + path, authHeaders(cfg), '');
      } catch (e) {
        throw fetchError;
      }
      throw r.status !== 200 ? apiError(r.status, r.body) : fetchError;
    }
    const value = await io.readJson(tmpPath);
    if (!value) throw new Error('could not read the download back from the SD card');
    return value;
  }

  async function account(api, cfg) {
    return relayJson(api, cfg, '/me');
  }

  async function listSections(api, cfg) {
    const { folders } = await relayJson(api, cfg, '/folders');
    return SECTIONS.concat((folders || []).map((f) => ({ id: 'folder:' + f.id, title: f.title })));
  }

  // --- Sync ----------------------------------------------------------------------------

  // The delete option; earlier versions of the card saved it as remove_gone.
  function removeArchived(cfg) {
    return cfg.remove_archived === undefined ? !!cfg.remove_gone : !!cfg.remove_archived;
  }

  // What happens to articles archived or deleted in Instapaper: 'keep',
  // 'delete', or 'move' (to READ_DIR, where the reader keeps finished books).
  function archivedAction(cfg) {
    if (!removeArchived(cfg)) return 'keep';
    return cfg.archived_to_read ? 'move' : 'delete';
  }

  function clampLimit(value) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_LIMIT) : DEFAULT_LIMIT;
  }

  // Each returns '' when the article is saved, a reason to skip it, or throws.

  // Builds a text-only EPUB in the page from Instapaper's parsed text.
  async function saveInPage(api, cfg, io, bookmark, file, tmpPath) {
    const { articleContent, articleDocumentHtml, articleFromParse, buildEpub } = await io.loadEpub();
    let parsed;
    try {
      parsed = await fetchJson(api, cfg, io, '/bookmarks/' + bookmark.id + '/parse', tmpPath);
    } catch (e) {
      if (e.status === 400) return 'Instapaper has no text for it';
      throw e;
    }
    if (!(parsed.content && parsed.content.body)) return 'Instapaper has no text for it';
    const article = articleFromParse(bookmark, parsed);
    const content = articleContent(io.parseHtml(articleDocumentHtml(parsed.content.body)), article.title, io.language);
    const epub = await buildEpub(article, content, io.now());
    if (epub.length > MAX_EPUB_BYTES) {
      return 'too large to save without the converter (' + Math.round(epub.length / 1024) + ' KB)';
    }
    await api.writeFile(file, bytesToBase64(epub));
    return '';
  }

  // Has the reader download the EPUB, images included, from the converter.
  // /api/fetch reports a failure without its body, so the request is repeated
  // through the relay to learn why; the Worker's error answers are short.
  async function saveWithWorker(api, cfg, bookmark, file) {
    const url = workerArticleUrl(cfg, bookmark);
    try {
      await api.fetchToSd(url, file, authHeaders(cfg));
      return '';
    } catch (fetchError) {
      let r;
      try {
        r = await api.relay('GET', url, authHeaders(cfg), '');
      } catch (e) {
        throw fetchError;
      }
      if (r.status === 200) throw fetchError;
      if (r.status === 422) return 'Instapaper has no text for it';
      // A converter with ALLOWED_TOKEN set refuses other tokens itself.
      if (r.status === 403 && /converter refuses/.test(r.body || '')) {
        const err = new Error('the converter refuses this access token; put the current token in its ALLOWED_TOKEN secret');
        err.status = 403;
        throw err;
      }
      if (r.status === 401 || r.status === 403 || r.status === 429) throw apiError(r.status, '');
      const err = new Error('the converter answered HTTP ' + r.status + (r.body ? ': ' + r.body.trim().slice(0, 120) : ''));
      err.status = r.status;
      throw err;
    }
  }

  // The reader keeps event handlers in a fixed table (PluginEvents.cpp) and
  // ignores a plugin whose folder name has 24 bytes or more, or whose path
  // has 64 or more. Such a folder gets no progress or archiving.
  function folderTooLongForEvents(dir) {
    const name = dir.slice(dir.lastIndexOf('/') + 1);
    return utf8Encoder.encode(name).length >= 24 || utf8Encoder.encode(dir).length >= 64;
  }

  // --- State -----------------------------------------------------------------
  // state.json in the plugin folder: `articles` (bookmark ID -> {file}) for
  // the Instapaper EPUBs on the card, `other_sidecars` (lower-case sidecar
  // paths of other books), `since` for the archive check, and
  // `highlights` (keys of highlights already sent). Sync and highlights both
  // update it, each keeping the other's fields.
  async function loadState(api, io) {
    return (await io.readJson(api.dir + '/state.json')) || {};
  }

  function saveState(api, state) {
    return api.writeFile(api.dir + '/state.json', bytesToBase64(utf8Encoder.encode(JSON.stringify(state))));
  }

  function bookmarkIdOf(meta) {
    const id = meta && String(meta.instapaper_id === undefined ? '' : meta.instapaper_id);
    return /^\d+$/.test(id || '') ? id : null;
  }

  // With "Move finished books to read folder" on, the reader moves a finished
  // book here, sidecar included.
  const READ_DIR = '/read';

  // Instapaper EPUBs on the card, whoever wrote them (this page or the
  // reader's catalog): every EPUB in DEST_DIR or READ_DIR with an
  // instapaper_id sidecar. `known` is the last list and `others` the
  // sidecars without an ID; only new sidecars are read. Returns the articles
  // by ID, the other sidecars, and the lower-case names of all files in
  // DEST_DIR.
  async function articlesOnCard(io, known, others) {
    const names = await io.listDir(DEST_DIR);
    const files = names.map((n) => DEST_DIR + '/' + n);
    for (const n of await io.listDir(READ_DIR)) files.push(READ_DIR + '/' + n);
    const present = new Set(files.map((f) => f.toLowerCase()));
    const articles = {};
    for (const id of Object.keys(known)) {
      const file = known[id].file;
      if (present.has(file.toLowerCase())) articles[id] = { file };
    }
    const listed = new Set(Object.values(articles).map((a) => a.file.toLowerCase()));
    const skip = new Set(others);
    const notArticles = [];
    for (const path of files) {
      if (!/\.epub\.meta\.json$/i.test(path)) continue;
      const file = path.slice(0, -'.meta.json'.length);
      if (listed.has(file.toLowerCase()) || !present.has(file.toLowerCase())) continue;
      // READ_DIR also holds other books; their sidecars are read once.
      if (skip.has(path.toLowerCase())) {
        notArticles.push(path.toLowerCase());
        continue;
      }
      const id = bookmarkIdOf(await io.readJson(path));
      if (id && !articles[id]) articles[id] = { file };
      else if (!id) notArticles.push(path.toLowerCase());
    }
    return { articles, others: notArticles, names: new Set(names.map((n) => n.toLowerCase())), paths: present };
  }

  // Moves an article and its sidecar to READ_DIR, under a name free in both
  // folders (the web /move refuses to replace a file). `paths` holds the
  // lower-case paths in use and is updated. Returns the new path.
  async function moveToRead(io, file, paths) {
    const slash = file.lastIndexOf('/');
    const dir = file.slice(0, slash);
    const name = file.slice(slash + 1);
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    const used = (d, n) => paths.has((d + '/' + n).toLowerCase()) || paths.has((d + '/' + n + '.meta.json').toLowerCase());
    // A new name must be free in both folders; the article's own is free here.
    const taken = (n) => used(READ_DIR, n) || (n !== name && used(dir, n));
    let target = name;
    for (let i = 2; taken(target); i++) target = base + ' (' + i + ')' + ext;
    await io.makeDir(READ_DIR);
    let from = file;
    if (target !== name) {
      await io.renameFile(file, target);
      await io.renameFile(file + '.meta.json', target + '.meta.json').catch(() => {});
      from = dir + '/' + target;
    }
    await io.moveFile(from, READ_DIR);
    await io.moveFile(from + '.meta.json', READ_DIR).catch(() => {});
    for (const p of [file, file + '.meta.json']) paths.delete(p.toLowerCase());
    const moved = READ_DIR + '/' + target;
    for (const p of [moved, moved + '.meta.json']) paths.add(p.toLowerCase());
    return moved;
  }

  // IDs among `ids` that Instapaper archived or deleted since `since`, from
  // its change feed (GET /bookmarks?since=, which pages by offset).
  async function archivedSince(api, cfg, io, since, ids, tmpPath) {
    const PAGE = 500;
    const gone = new Set();
    for (let offset = 0, page = 0; page < 20; page++) {
      const changes = await fetchJson(api, cfg, io, '/bookmarks?since=' + since + '&limit=' + PAGE + '&offset=' + offset, tmpPath);
      const bookmarks = changes.bookmarks || [];
      const deleted = changes.deleted_ids || [];
      for (const b of bookmarks) if (b.archived && ids.has(String(b.id))) gone.add(String(b.id));
      for (const id of deleted) if (ids.has(String(id))) gone.add(String(id));
      if (bookmarks.length + deleted.length < PAGE) break;
      offset += bookmarks.length + deleted.length;
    }
    return gone;
  }

  // `report(text, done, total)` follows the sync: `done` of `total` articles
  // handled so far; total is 0 while the list is loading.
  // `io` supplies the browser parts, so tests can run this in Node:
  //   loadEpub() -> the epub.js module, readJson(path) -> object or null,
  //   readBytes(path) -> Uint8Array or null, listDir(path) -> file names,
  //   deleteFile(path), makeDir(path), renameFile(path, name),
  //   moveFile(path, destDir), parseHtml(html) -> Document, language,
  //   now() -> ms.
  // The state is saved after each article, so an interrupted sync keeps what
  // it finished.
  async function syncArticles(cfg, api, io, report) {
    const { readerFileName, normalizeSpace } = await io.loadEpub();
    const section = cfg.section || 'home';
    const tmpPath = api.dir + '/download.json';
    const state = await loadState(api, io);
    const result = { added: [], skipped: [], removed: 0, moved: 0 };

    try {
      report('Listing articles...', 0, 0);
      const onCard = await articlesOnCard(io, state.articles || {}, state.other_sidecars || []);
      const articles = onCard.articles;
      state.articles = articles;
      state.other_sidecars = onCard.others;
      const listing = await fetchJson(api, cfg, io, '/bookmarks?' + sectionQuery(section) + '&limit=' + clampLimit(cfg.limit), tmpPath);
      const bookmarks = listing.bookmarks || [];
      const fresh = bookmarks.filter((b) => !articles[b.id]);

      const counts = () =>
        result.added.length || result.skipped.length
          ? ' (' + result.added.length + ' added, ' + result.skipped.length + ' skipped)'
          : '';
      if (!fresh.length) report('No new articles.', 1, 1);
      for (let i = 0; i < fresh.length; i++) {
        const bookmark = fresh[i];
        const title = normalizeSpace(bookmark.title) || 'Article ' + bookmark.id;
        if (NO_TEXT_CATEGORIES[bookmark.category]) {
          result.skipped.push({ title, reason: 'it is ' + NO_TEXT_CATEGORIES[bookmark.category] });
          report('Skipped ' + (i + 1) + ' of ' + fresh.length + counts() + ': ' + title, i + 1, fresh.length);
          continue;
        }
        report('Downloading ' + (i + 1) + ' of ' + fresh.length + counts() + ': ' + title, i, fresh.length);
        // The reader's own name for it; another file by that name (another
        // article, or one of yours) is never replaced.
        let name = readerFileName(bookmark.title);
        if (onCard.names.has(name.toLowerCase())) name = readerFileName(bookmark.title, ' (' + bookmark.id + ')');
        const file = DEST_DIR + '/' + name;
        let skipReason;
        try {
          skipReason = cfg.worker_url
            ? await saveWithWorker(api, cfg, bookmark, file)
            : await saveInPage(api, cfg, io, bookmark, file, tmpPath);
        } catch (e) {
          // These stop the whole sync; anything else only skips this article.
          if (e.status === 401 || e.status === 403 || e.status === 429) throw e;
          skipReason = e.message;
        }
        if (skipReason) {
          result.skipped.push({ title, reason: skipReason });
          report('Skipped ' + (i + 1) + ' of ' + fresh.length + counts() + ': ' + title, i + 1, fresh.length);
          continue;
        }
        await api.writeFile(...sidecarFor(file, bookmark.id));
        onCard.names.add(name.toLowerCase());
        articles[bookmark.id] = { file };
        await saveState(api, state);
        result.added.push(title);
        report('Saved ' + (i + 1) + ' of ' + fresh.length + counts() + ': ' + title, i + 1, fresh.length);
      }

      // Articles archived or deleted in Instapaper, including those archived
      // from the reader. The first check looks back 30 days. Articles in the
      // folder being synced stay (when syncing Archive, they are archived).
      const action = archivedAction(cfg);
      if (action !== 'keep') {
        report('Checking for archived articles...', fresh.length || 1, fresh.length || 1);
        const now = Math.floor(io.now() / 1000);
        const since = state.since || now - 30 * 24 * 3600;
        const listed = new Set(bookmarks.map((b) => String(b.id)));
        const inRead = (id) => articles[id].file.toLowerCase().startsWith(READ_DIR + '/');
        // Moving leaves what is already in READ_DIR where it is.
        const candidates = new Set(Object.keys(articles).filter((id) => !listed.has(id) && !(action === 'move' && inRead(id))));
        const gone = await archivedSince(api, cfg, io, since, candidates, tmpPath);
        for (const id of gone) {
          if (action === 'move') {
            articles[id] = { file: await moveToRead(io, articles[id].file, onCard.paths) };
            result.moved++;
          } else {
            await io.deleteFile(articles[id].file);
            await io.deleteFile(articles[id].file + '.meta.json').catch(() => {});
            delete articles[id];
            result.removed++;
          }
        }
        // A few minutes of overlap: the next check repeats rather than misses.
        state.since = now - 300;
      }
      await saveState(api, state);
    } finally {
      await io.deleteFile(tmpPath).catch(() => {});
    }
    return result;
  }

  // --- Highlights ----------------------------------------------------------------

  const CLIPPINGS_DIR = '/.crosspoint/clippings';
  const utf8Decoder = new TextDecoder();

  // Reads the reader's clipping store (src/ClippingStore.cpp, versions 1 to 4).
  // Values are little-endian; strings in the header have a 32-bit length.
  function parseClippingStore(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    const need = (count) => {
      if (pos + count > bytes.length) throw new Error('clipping file is truncated');
    };
    const u8 = () => {
      need(1);
      return view.getUint8(pos++);
    };
    const u16 = () => {
      need(2);
      pos += 2;
      return view.getUint16(pos - 2, true);
    };
    const u32 = () => {
      need(4);
      pos += 4;
      return view.getUint32(pos - 4, true);
    };
    const skip = (count) => {
      need(count);
      pos += count;
    };
    const text = (count) => {
      need(count);
      pos += count;
      return utf8Decoder.decode(bytes.subarray(pos - count, pos));
    };

    const version = u8();
    if (version < 1 || version > 4) throw new Error('unsupported clipping file version ' + version);
    const count = u16();
    const title = text(u32());
    text(u32()); // author
    const path = text(u32());
    const clippings = [];
    for (let i = 0; i < count; i++) {
      skip(2 + 14 + 4); // spine index; pages, word indices, word count, paragraph; timestamp
      if (version >= 3) skip(4); // layout signature
      if (version >= 4) skip(4 + 4 + 8 + 1 + 65); // offsets, sync revision, pending flag, id
      skip(48); // chapter title
      clippings.push(text(version === 1 ? u32() : u16()));
    }
    return { title, path, clippings };
  }

  // A short, stable key for a highlight already sent (FNV-1a of the text).
  function highlightKey(bookmarkId, text) {
    let h = 0x811c9dc5;
    for (const byte of utf8Encoder.encode(text)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
    return bookmarkId + ':' + h.toString(16);
  }

  // Sends highlights made on the reader in Instapaper articles (books with an
  // instapaper_id sidecar) to Instapaper. Instapaper answers 400 for a
  // highlight it already has, so a lost state only costs a few requests.
  // Without Premium it allows five a month and answers 403 after that.
  async function sendHighlights(cfg, api, io, report) {
    const state = await loadState(api, io);
    const sent = new Set(state.highlights || []);
    const result = { sent: 0, already: 0, books: 0, failed: [], limited: false };
    report('Reading highlights...', 0, 0);

    const pending = [];
    for (const name of await io.listDir(CLIPPINGS_DIR)) {
      if (!/^epub_\d+\.bin$/.test(name)) continue;
      const bytes = await io.readBytes(CLIPPINGS_DIR + '/' + name);
      let store;
      try {
        store = bytes && parseClippingStore(bytes);
      } catch (e) {
        continue;
      }
      if (!store) continue;
      const id = bookmarkIdOf(await io.readJson(store.path + '.meta.json'));
      if (!id) continue;
      result.books++;
      for (const raw of store.clippings) {
        const text = raw.trim();
        if (!text) continue;
        if (sent.has(highlightKey(id, text))) result.already++;
        else pending.push({ id, title: store.title, text });
      }
    }

    try {
      for (let i = 0; i < pending.length; i++) {
        const h = pending[i];
        report('Sending ' + (i + 1) + ' of ' + pending.length + ': ' + h.title, i, pending.length);
        const r = await api.relay(
          'POST',
          API_BASE + '/bookmarks/' + h.id + '/highlights',
          Object.assign({ 'Content-Type': 'application/json' }, authHeaders(cfg)),
          JSON.stringify({ text: h.text }),
        );
        if (r.status === 200 || r.status === 201) result.sent++;
        else if (r.status === 400) result.already++;
        else if (r.status === 403) {
          result.limited = true;
          break;
        } else if (r.status === 401 || r.status === 429) throw apiError(r.status, r.body);
        else {
          result.failed.push({ title: h.title, reason: 'Instapaper answered HTTP ' + r.status });
          continue;
        }
        sent.add(highlightKey(h.id, h.text));
      }
    } finally {
      // Keep the latest articles and since: a sync may have saved meanwhile.
      const latest = await loadState(api, io);
      latest.highlights = Array.from(sent);
      await saveState(api, latest);
    }
    report('Done.', 1, 1);
    return result;
  }

  function highlightSummary(result) {
    const parts = [result.sent ? 'Sent ' + result.sent + ' highlights.' : 'No new highlights.'];
    if (result.already) parts.push(result.already + ' were already in Instapaper.');
    if (result.limited) parts.push('Instapaper allows five highlights a month without Premium; the rest wait for next month.');
    if (!result.books) parts.push('No highlights found in Instapaper articles on the reader.');
    if (result.failed.length) parts.push('Not sent:');
    return parts.join(' ');
  }

  // The headline of a sync result; the card lists skipped articles below it.
  function summary(result) {
    const parts = [result.added.length ? 'Added ' + result.added.length + ' articles.' : 'No new articles.'];
    if (result.removed) parts.push('Removed ' + result.removed + '.');
    if (result.moved) parts.push('Moved ' + result.moved + ' to ' + READ_DIR + '.');
    if (result.skipped.length) parts.push('Skipped ' + result.skipped.length + ':');
    return parts.join(' ');
  }

  if (typeof __instapaperTest === 'object' && __instapaperTest) {
    Object.assign(__instapaperTest, {
      archivedAction,
      clampLimit,
      folderTooLongForEvents,
      normalizeWorkerUrl,
      converterSettings,
      withExitEvents,
      manifestFor,
      account,
      listSections,
      syncArticles,
      summary,
      sendHighlights,
      highlightSummary,
      parseClippingStore,
    });
  }

  // --- Settings card -------------------------------------------------------------------

  CrossPoint.registerPlugin(async (container, api) => {
    const CONFIG_PATH = api.dir + '/config.json';
    const link = (url, text) => '<a href="' + url + '" target="_blank" rel="noopener">' + text + '</a>';
    const code = (text) => '<code>' + text + '</code>';
    // A collapsible numbered list of setup steps.
    const steps = (id, summary, open, items, after) =>
      '<details id="' +
      id +
      '"' +
      (open ? ' open' : '') +
      ' style="margin:8px 0"><summary><b>' +
      summary +
      '</b></summary><ol style="padding-left:20px">' +
      items.map((item) => '<li style="margin:4px 0">' + item + '</li>').join('') +
      '</ol>' +
      (after ? '<p>' + after + '</p>' : '') +
      '</details>';

    const tokenHelp = steps('ip-token-help', 'How to get an access token (once, about a minute)', true, [
      'Sign in on ' + link('https://www.instapaper.com', 'instapaper.com') + '.',
      'Open ' +
        link('https://www.instapaper.com/developers/applications', 'instapaper.com/developers/applications') +
        ' and create an application. Any name works, for example "CrossPoint". You do not need callback URIs. ' +
        'Leave it in Owner Only mode; do not submit it for review.',
      'The client ID and client secret it shows are not needed here.',
      'Open the application and select <b>Generate access token</b>. Copy it right away: Instapaper shows it only once.',
      'Paste the token above and tap <b>Connect</b>.',
    ]);
    const converterHelp = steps(
      'ip-worker-help',
      'How to set up the converter (once, a few minutes)',
      false,
      [
        'Open ' +
          link('https://deploy.workers.cloudflare.com/?url=https://github.com/osteotek/instapaper.crosspoint-plugin', 'Deploy to Cloudflare') +
          '. Sign in to Cloudflare or create a free account, and connect your GitHub or GitLab account when asked.',
        'Keep the suggested names and select <b>Deploy</b>.',
        'When it finishes, open the Worker (<b>Workers &amp; Pages &gt; instapaper-epub</b>) and copy its address, for example ' +
          code('https://instapaper-epub.yourname.workers.dev') +
          '.',
        'Turn on the option above, paste the address and tap <b>Save converter</b>.',
      ],
      'Anyone who knows the address can use the converter with their own Instapaper token, which counts against ' +
        'your Cloudflare free plan, so keep it to yourself. ' +
        link('https://github.com/osteotek/instapaper.crosspoint-plugin', 'The full guide') +
        ' also shows how to deploy it from a computer.',
    );

    container.innerHTML =
      '<h2>Articles for Instapaper</h2>' +
      '<p id="ip-status">Loading...</p>' +
      '<p id="ip-folder-warning" style="color:#b00;display:none"></p>' +
      '<div id="ip-signin">' +
      '<div class="setting-row"><span class="setting-name">Access token</span>' +
      '<span class="setting-control"><input type="password" id="ip-token" autocomplete="off"></span></div>' +
      '<div class="setting-row"><button type="button" class="btn-small btn-add" id="ip-signin-btn">Connect</button></div>' +
      tokenHelp +
      '</div>' +
      '<div id="ip-sync" style="display:none">' +
      '<div class="setting-row"><span class="setting-name">Folder</span>' +
      '<span class="setting-control"><select id="ip-section"></select></span></div>' +
      '<div class="setting-row"><span class="setting-name">Newest articles to download</span>' +
      '<span class="setting-control"><input type="number" id="ip-limit" min="1" max="' +
      MAX_LIMIT +
      '"></span></div>' +
      '<div class="setting-row"><span class="setting-name">Articles archived or deleted in Instapaper</span>' +
      '<span class="setting-control"><select id="ip-remove">' +
      '<option value="keep">Keep on the card</option>' +
      '<option value="delete">Delete from the card</option>' +
      '<option value="move">Move to ' +
      READ_DIR +
      '</option></select></span></div>' +
      '<div class="setting-row">' +
      '<button type="button" class="btn-small btn-add" id="ip-sync-btn">Sync now</button> ' +
      '<button type="button" class="btn-small" id="ip-highlights-btn">Send highlights</button> ' +
      '<button type="button" class="btn-small" id="ip-signout">Disconnect</button>' +
      '</div>' +
      '<progress id="ip-progress" style="width:100%;display:none"></progress>' +
      '<div id="ip-sync-result"></div>' +
      '<p style="color:#666" id="ip-sync-note"></p>' +
      '<h3>Converter (optional)</h3>' +
      '<div class="setting-row"><span class="setting-name">Use a Cloudflare Worker converter</span>' +
      '<span class="setting-control"><input type="checkbox" id="ip-use-worker"></span></div>' +
      '<div class="setting-row"><span class="setting-name">Converter address</span>' +
      '<span class="setting-control"><input type="text" id="ip-worker" placeholder="https://….workers.dev"></span></div>' +
      '<div class="setting-row"><span class="setting-name">Send reading progress and archive finished articles</span>' +
      '<span class="setting-control"><input type="checkbox" id="ip-archive"></span></div>' +
      '<div class="setting-row"><button type="button" class="btn-small" id="ip-worker-btn">Save converter</button></div>' +
      '<p id="ip-worker-result"></p>' +
      '<p style="color:#666">The converter is a small Cloudflare Worker that runs on your own free Cloudflare account. ' +
      'With it, articles include their images, there is no size limit, and you can also download articles on the ' +
      'reader itself (Home &gt; Plugins). Your token is sent to it with each download. Without it, Sync saves text ' +
      'only.</p>' +
      '<p style="color:#666">With progress and archiving on, when you leave an Instapaper article on the reader, ' +
      'its reading position is sent to Instapaper. Leave an article on its last page and it moves to your ' +
      'Instapaper Archive. This is sent when you put the reader to sleep ' +
      'in the article (Wi-Fi turns on for a few seconds), or else the next time the reader connects to Wi-Fi. It ' +
      'works for articles downloaded after you turn it on.</p>' +
      converterHelp +
      '</div>';

    const el = (id) => document.getElementById(id);
    const status = (text) => {
      el('ip-status').textContent = text;
    };
    const showConverterResult = (text) => {
      el('ip-worker-result').textContent = text;
    };

    // Sync status under the Sync button: a progress bar while it runs, then
    // the summary with one line per skipped article.
    function showSyncProgress(text, done, total) {
      const bar = el('ip-progress');
      bar.style.display = '';
      if (total > 0) {
        bar.max = total;
        bar.value = done;
      } else {
        bar.removeAttribute('value'); // indeterminate while the list loads
      }
      el('ip-sync-result').textContent = text;
    }

    function showSyncResult(text, skipped) {
      el('ip-progress').style.display = 'none';
      const box = el('ip-sync-result');
      box.textContent = '';
      const line = document.createElement('p');
      line.textContent = text;
      box.appendChild(line);
      if (skipped && skipped.length) {
        const list = document.createElement('ul');
        for (const s of skipped) {
          const item = document.createElement('li');
          item.textContent = s.title + ': ' + s.reason;
          list.appendChild(item);
        }
        box.appendChild(list);
      }
    }

    async function readJson(path) {
      try {
        const r = await fetch('/download?path=' + encodeURIComponent(path));
        return r.ok ? JSON.parse(await r.text()) : null;
      } catch (e) {
        return null;
      }
    }

    async function deleteFile(path) {
      const r = await fetch('/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'path=' + encodeURIComponent(path),
      });
      if (!r.ok && r.status !== 404) throw new Error('could not delete ' + path + ' (HTTP ' + r.status + ')');
    }

    async function post(route, fields, ok) {
      const r = await fetch(route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
      if (!r.ok && !ok(r.status)) throw new Error(route.slice(1) + ' ' + fields.path + ' failed (HTTP ' + r.status + ')');
    }

    // A folder that already exists answers 400.
    const makeDir = (path) =>
      post('/mkdir', { path: path.slice(0, path.lastIndexOf('/')) || '/', name: path.slice(path.lastIndexOf('/') + 1) }, (s) => s === 400);
    const renameFile = (path, name) => post('/rename', { path, name }, () => false);
    const moveFile = (path, dest) => post('/move', { path, dest }, () => false);

    // File names in an SD folder; none when it does not exist.
    async function listDir(path) {
      try {
        const r = await fetch('/api/files?path=' + encodeURIComponent(path));
        return r.ok ? (await r.json()).filter((f) => !f.isDirectory).map((f) => f.name) : [];
      } catch (e) {
        return [];
      }
    }

    async function readBytes(path) {
      try {
        const r = await fetch('/download?path=' + encodeURIComponent(path));
        return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
      } catch (e) {
        return null;
      }
    }

    let epubModule = null;
    const io = {
      // Loaded on the first sync, not with the page: highlights, the
      // converter settings and the rest of the card do not need it.
      loadEpub: () =>
        epubModule ||
        (epubModule = import(api.pluginFile('epub.js')).catch((e) => {
          epubModule = null; // let the next sync try again
          throw e;
        })),
      readJson,
      readBytes,
      listDir,
      deleteFile,
      makeDir,
      renameFile,
      moveFile,
      parseHtml: (html) => new DOMParser().parseFromString(html, 'text/html'),
      language: (navigator.language || '').split('-')[0].toLowerCase(),
      now: () => Date.now(),
    };

    const writeConfig = (cfg) => api.writeFile(CONFIG_PATH, bytesToBase64(utf8Encoder.encode(JSON.stringify(cfg))));

    // Brings device.json in line with `cfg`. Returns whether the reader must
    // restart, as it reads event handlers at boot. Runs one at a time, since
    // the card also calls it when it loads.
    let manifestQueue = Promise.resolve();
    function syncManifest(cfg) {
      const run = manifestQueue.then(async () => {
        const r = await fetch(api.pluginFile('device.json'));
        if (!r.ok) throw new Error('could not read device.json (HTTP ' + r.status + ')');
        const before = JSON.parse(await r.text());
        const after = manifestFor(before, cfg);
        if (JSON.stringify(after) === JSON.stringify(before)) return false;
        const text = JSON.stringify(after, null, 2) + '\n';
        await api.writeFile(api.dir + '/device.json', bytesToBase64(utf8Encoder.encode(text)));
        return JSON.stringify(before.events) !== JSON.stringify(after.events);
      });
      manifestQueue = run.catch(() => {});
      return run;
    }

    function showConverter(cfg) {
      const converter = converterSettings(cfg);
      el('ip-use-worker').checked = converter.use_worker;
      el('ip-archive').checked = !!cfg.archive;
      el('ip-worker-help').open = !converter.use_worker;
      el('ip-worker').value = converter.worker_address;
      el('ip-sync-note').textContent =
        'Articles are saved as EPUB in ' +
        DEST_DIR +
        ' on the SD card, ' +
        (converter.use_worker ? 'with images, through the converter.' : 'as text only.');
    }

    function showSections(sections, selected) {
      const select = el('ip-section');
      select.innerHTML = '';
      for (const s of sections) {
        const option = document.createElement('option');
        option.value = s.id;
        option.textContent = s.title;
        select.appendChild(option);
      }
      select.value = sections.some((s) => s.id === selected) ? selected : 'home';
    }

    // Your own folders load in the background, so the buttons work at once.
    function showConnected(cfg) {
      el('ip-signin').style.display = 'none';
      el('ip-sync').style.display = '';
      el('ip-limit').value = clampLimit(cfg.limit);
      el('ip-remove').value = archivedAction(cfg);
      showConverter(cfg);
      showSections(SECTIONS, cfg.section);
      status('Connected as ' + cfg.username + '.');
      // A newly copied plugin version brings its default device.json.
      syncManifest(cfg).then(
        (restart) => restart && status('Connected as ' + cfg.username + '. Restart the reader once to apply your settings.'),
        (e) => status('Connected as ' + cfg.username + '. Could not update the reader settings: ' + e.message + '.'),
      );
      listSections(api, cfg).then(
        (sections) => showSections(sections, el('ip-section').value || cfg.section),
        (e) => status('Connected as ' + cfg.username + '. Could not load your folders: ' + e.message + '.'),
      );
    }

    function showDisconnected() {
      el('ip-signin').style.display = '';
      el('ip-sync').style.display = 'none';
      status('Not connected.');
    }

    if (folderTooLongForEvents(api.dir)) {
      const warning = el('ip-folder-warning');
      warning.textContent =
        'This plugin is in ' +
        api.dir +
        '. The reader ignores events from plugins in folders with long names, so reading progress and ' +
        'archiving do not work here. On the SD card, rename the folder to "instapaper" (your settings move ' +
        'with it), then restart the reader.';
      warning.style.display = '';
    }

    let saved = (await readJson(CONFIG_PATH)) || {};
    if (saved.token) showConnected(saved);
    else showDisconnected();

    el('ip-signin-btn').onclick = async () => {
      const token = el('ip-token').value.trim();
      if (!token) {
        status('Paste an access token first.');
        return;
      }
      status('Checking the token...');
      try {
        const user = await account(api, { token });
        const cfg = Object.assign(
          {
            token,
            username: user.username,
            user_id: user.id,
            section: 'home',
            limit: DEFAULT_LIMIT,
            remove_archived: false,
            lang: io.language || 'en',
          },
          converterSettings(saved),
        );
        await writeConfig(cfg);
        saved = cfg;
        el('ip-token').value = '';
        showConnected(cfg);
      } catch (e) {
        status('Could not connect: ' + e.message + '.');
      }
    };

    el('ip-signout').onclick = async () => {
      try {
        // Keep the converter settings; drop the token and account.
        saved = converterSettings(saved);
        await writeConfig(saved);
        showSyncResult('');
        showDisconnected();
      } catch (e) {
        status('Error: ' + e.message);
      }
    };

    // Sync and Send highlights both update state.json, so one runs at a time.
    async function runTask(buttonId, busyLabel, task) {
      const button = el(buttonId);
      const label = button.textContent;
      if (!saved.token) {
        showSyncResult('Connect first.');
        return;
      }
      const buttons = ['ip-sync-btn', 'ip-highlights-btn', 'ip-signout'].map(el);
      buttons.forEach((b) => (b.disabled = true));
      button.textContent = busyLabel;
      try {
        await task();
      } catch (e) {
        showSyncResult('Error: ' + e.message + '.');
      } finally {
        buttons.forEach((b) => (b.disabled = false));
        button.textContent = label;
      }
    }

    el('ip-sync-btn').onclick = () =>
      runTask('ip-sync-btn', 'Syncing...', async () => {
        const cfg = Object.assign({}, saved, {
          section: el('ip-section').value || 'home',
          limit: clampLimit(el('ip-limit').value),
          remove_archived: el('ip-remove').value !== 'keep',
          archived_to_read: el('ip-remove').value === 'move',
        });
        delete cfg.remove_gone;
        await writeConfig(cfg);
        saved = cfg;
        const result = await syncArticles(cfg, api, io, showSyncProgress);
        showSyncResult(summary(result), result.skipped);
      });

    el('ip-highlights-btn').onclick = () =>
      runTask('ip-highlights-btn', 'Sending...', async () => {
        const result = await sendHighlights(saved, api, io, showSyncProgress);
        showSyncResult(highlightSummary(result), result.failed);
      });

    el('ip-worker-btn').onclick = async () => {
      const use = el('ip-use-worker').checked;
      const typed = el('ip-worker').value.trim();
      const address = normalizeWorkerUrl(typed);
      if ((use || typed) && !address) {
        showConverterResult('Enter the converter address as https://name.account.workers.dev.');
        return;
      }
      try {
        if (use) {
          showConverterResult('Checking the converter...');
          let r;
          try {
            r = await api.relay('GET', address + '/', {}, '');
          } catch (e) {
            r = { status: 0, body: '' };
          }
          if (r.status !== 200 || r.body.indexOf(WORKER_BANNER) < 0) {
            showConverterResult('No converter answered at ' + address + (r.status ? ' (HTTP ' + r.status + ').' : '.'));
            return;
          }
        }
        const archive = el('ip-archive').checked;
        const cfg = Object.assign({}, saved, {
          use_worker: use,
          worker_address: address,
          worker_url: use ? address : '',
          lang: saved.lang || io.language || 'en',
          archive,
        });
        await writeConfig(cfg);
        saved = cfg;
        showConverter(cfg);
        const messages = [
          use
            ? 'Converter on. Sync now includes images, and Home > Plugins > Articles for Instapaper works on the reader.'
            : 'Converter off. Sync saves text only. The reader lists your articles but cannot download them, and says so before a list opens.',
        ];
        if (archive && !use) messages.push('Progress and archiving need the converter, so they are off.');
        if (await syncManifest(cfg)) {
          messages.push('Restart the reader once so it picks up the change to progress and archiving.');
        }
        showConverterResult(messages.join(' '));
      } catch (e) {
        showConverterResult('Error: ' + e.message + '.');
      }
    };

    // For /plugins-run jobs: syncs with the saved settings.
    api.registerAction('sync', async () => {
      const cfg = (await readJson(CONFIG_PATH)) || {};
      if (!cfg.token) throw new Error('not connected');
      const result = await syncArticles(Object.assign({}, cfg, { remove_archived: removeArchived(cfg) }), api, io, () => {});
      return { added: result.added.length, skipped: result.skipped.length, removed: result.removed, moved: result.moved };
    });

    api.registerAction('highlights', async () => {
      const cfg = (await readJson(CONFIG_PATH)) || {};
      if (!cfg.token) throw new Error('not connected');
      const result = await sendHighlights(cfg, api, io, () => {});
      return { sent: result.sent, already: result.already, limited: result.limited };
    });
  });
})();
