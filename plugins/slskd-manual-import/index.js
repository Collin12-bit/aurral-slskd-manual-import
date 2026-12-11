import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";

const maxFolders = 25;
const maxResults = 50;
const minute = 60_000;
const hour = 60 * minute;
const listingAge = 24 * hour;
const failureAge = 15 * minute;
const downloadAge = 2 * 24 * hour;
const requestTimeout = 30_000;
// The formats Aurral imports from a download. MP4 audio is the same
// container as M4A, so .mp4 files are offered as M4A and renamed when they're
// handed over; Aurral would otherwise skip them.
const audioExtensions = new Set(["flac", "mp3", "m4a", "aac", "ogg", "opus", "wav", "alac", "ape", "wma", "mp4"]);
const browseTimeout = 55_000;

// --- Saved folders --------------------------------------------------------
// The setting holds Soulseek folders as "username: folder path", separated
// by semicolons or new lines, copied from slskd's search results. Invalid
// entries are reported by Test and skipped by searches.
export function savedFolders(value) {
  const folders = new Map();
  const invalid = [];
  for (const raw of String(value ?? "").split(/\s*[;\n]\s*/).filter(Boolean)) {
    const at = raw.indexOf(":");
    const user = at > 0 ? raw.slice(0, at).trim() : "";
    const path = at > 0 ? raw.slice(at + 1).trim().replace(/[\\/]+$/, "") : "";
    if (!user || !path || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) {
      invalid.push(raw);
      continue;
    }
    const id = `${user}\n${path}`;
    if (!folders.has(id)) folders.set(id, { id, user, path });
  }
  const kept = [...folders.values()].slice(0, maxFolders);
  return { folders: kept, invalid, extra: Math.max(0, folders.size - maxFolders) };
}

const savedIds = (settings) => savedFolders(settings?.folders).folders.map(({ id }) => id);

// --- slskd ----------------------------------------------------------------
// Aurral already knows how to reach slskd, so the plugin reads the address,
// key and path mappings from Aurral's settings, as Aurral's own slskd
// whitelist plugin does. That needs the plugin's Aurral API access.
export async function connect(api) {
  if (!api) throw new Error("Turn on Aurral API access for this plugin, so it can use your slskd connection.");
  let response;
  try {
    response = await fetch(`${api.url}/settings`, {
      headers: { "X-Api-Key": api.key }, redirect: "error", signal: AbortSignal.timeout(requestTimeout),
    });
  } catch {
    throw new Error("Could not reach Aurral.");
  }
  if (!response.ok) throw new Error(`Aurral answered HTTP ${response.status} when the plugin read its slskd settings.`);
  const settings = await response.json();
  const { url, apiKey, enabled } = settings?.integrations?.slskd ?? {};
  if (enabled === false || !url || !apiKey) throw new Error("Connect slskd in Aurral's download settings first.");
  const base = String(url).replace(/\/+$/, "");
  const slskd = async (path, { method = "GET", body, allowNotFound = false, timeout = requestTimeout } = {}) => {
    let reply;
    try {
      reply = await fetch(`${base}/api/v0${path}`, {
        method, headers: { "X-API-Key": apiKey, ...(body !== undefined && { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body), redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      throw new Error(error.name === "TimeoutError" ? "slskd didn't answer in time." : "Could not reach slskd.");
    }
    const text = await reply.text();
    if (allowNotFound && reply.status === 404) return null;
    if (!reply.ok) {
      const detail = text.replace(/\s+/g, " ").trim().slice(0, 200);
      throw new Error(`slskd answered HTTP ${reply.status}${detail ? `: ${detail}` : ""}.`);
    }
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return text;
    }
  };
  return { slskd, mappings: Array.isArray(settings.pathMappings) ? settings.pathMappings : [] };
}

const fileName = (remote) => String(remote ?? "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
const parentName = (remote) => String(remote ?? "").split(/[\\/]/).filter(Boolean).at(-2) ?? "";
const extensionOf = (name) => (/\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1] ?? "").toLowerCase();
const isAudio = (name) => audioExtensions.has(extensionOf(name));
// The name a file is handed to Aurral under: .mp4 audio as .m4a.
const handoverName = (name) => name.replace(/\.mp4$/i, ".m4a");

// Paths are compared without regard to case, slash direction or repeated
// spaces. Web pages, slskd's included, show a run of spaces as one, so a
// copied path often differs from the real folder name only there.
export const folderKey = (path) => String(path ?? "").normalize("NFC").replace(/\//g, "\\")
  .replace(/\s+/g, " ").replace(/\s*\\\s*/g, "\\").replace(/\\+$/, "").trim().toLowerCase();

function folderFiles(directory, name) {
  const files = Array.isArray(directory?.files) ? directory.files : [];
  return files.map((file) => {
    const fileNameOnly = String(file.filename ?? "");
    const full = /[\\/]/.test(fileNameOnly) ? fileNameOnly : `${name}\\${fileNameOnly}`;
    return { file: full, size: Number(file.size) || 0, bitRate: Number(file.bitRate) || null,
      length: Number(file.length) || null, locked: file.isLocked === true };
  });
}

// One folder of one user's share. The peer is asked for the folder by name.
// A peer doesn't answer for a folder it doesn't have, and slskd gives up
// after five seconds, so when that fails the plugin browses the whole share
// and finds the folder by its key. Files are always named from the folder's
// real name, so downloads ask for exactly what the peer shares.
async function fetchFolder(slskd, folder) {
  const user = encodeURIComponent(folder.user);
  let direct = null;
  try {
    direct = await slskd(`/users/${user}/directory`, {
      method: "POST", body: { directory: folder.path.replace(/\//g, "\\") }, allowNotFound: true,
    });
  } catch {
    direct = null;
  }
  const directories = Array.isArray(direct) ? direct : direct ? [direct] : [];
  const answered = directories.find((entry) => folderKey(entry?.name) === folderKey(folder.path)) ??
    (directories.length === 1 && directories[0]?.files?.length ? directories[0] : null);
  if (answered?.files?.length) {
    const name = String(answered.name || folder.path);
    return { path: name, files: folderFiles(answered, name) };
  }
  let share;
  try {
    share = await slskd(`/users/${user}/browse`, { allowNotFound: true, timeout: browseTimeout });
  } catch (error) {
    throw new Error(`${folder.user} didn't answer: ${error.message}`);
  }
  if (share === null) throw new Error(`${folder.user} is offline.`);
  const match = (share.directories ?? []).find((entry) => folderKey(entry?.name) === folderKey(folder.path));
  if (!match) throw new Error(`${folder.user} doesn't share that folder. Copy its path from slskd again.`);
  const files = folderFiles(match, String(match.name));
  if (!files.length) throw new Error(`${folder.user} shares no files in that folder.`);
  return { path: String(match.name), files };
}

// --- Describing a folder --------------------------------------------------

const comparable = (value) => String(value ?? "").normalize("NFKC").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const folderNote = /\s*[([](?:\d{4}|[^()[\]]*(?:flac|mp3|aac|m4a|alac|ogg|opus|wav|kbps|bit|khz|web|cd|vinyl|lossless|remaster(?:ed)?|deluxe|edition|\d{4})[^()[\]]*)[)\]]/gi;

// Folders that hold music rather than name an artist.
const containerWords = new Set(["music", "musik", "musique", "musica", "mp3", "mp3s", "flac", "lossless", "lossy",
  "audio", "albums", "album", "eps", "singles", "library", "share", "shared", "shares", "downloads", "download",
  "complete", "completed", "incoming", "new", "misc", "various", "compilations", "collection", "slsk", "soulseek",
  "data", "my", "klassik", "classical", "classic", "jazz", "rock", "pop", "metal", "electronic", "soundtracks"]);
const isContainer = (name) => {
  const words = comparable(name).split(" ").filter(Boolean);
  return !words.length || words.every((word) => containerWords.has(word) || /^\d+$/.test(word) || /^@@/.test(word));
};

// Reads a file name the common ways shares write them: "01 - Title",
// "1-03 Title", "01. Artist - Title", "Artist - Album - 01 - Title" and
// "Artist - 01 - Title". A track number starts the name or stands alone
// between " - " separators; parts before it, and leading parts that repeat
// the folder's artist or album, are dropped. The rest is the title, so
// "Chopin 24 Preludes - Largo" keeps its dash.
export function parseFileName(name, folderArtist = "", folderAlbum = "") {
  const base = String(name ?? "").replace(/\.[A-Za-z0-9]{1,5}$/, "").trim();
  const leading = /^(?:(\d{1,2})[-.](?=\d))?(\d{1,3})(?:\s*[-.)_]\s*|\s+)(.+)$/.exec(base);
  let disc = null;
  let number = null;
  let artist = null;
  let segments;
  if (leading) {
    disc = leading[1] ? Number(leading[1]) : null;
    number = Number(leading[2]);
    segments = leading[3].split(/\s+[-–—]\s+/);
  } else {
    segments = base.split(/\s+[-–—]\s+/);
    const numberPart = /^(?:(\d{1,2})[-.])?(\d{1,3})$/;
    const at = segments.findIndex((segment, index) => index > 0 && index < segments.length - 1 && numberPart.test(segment.trim()));
    if (at > 0) {
      const found = numberPart.exec(segments[at].trim());
      disc = found[1] ? Number(found[1]) : null;
      number = Number(found[2]);
      if (sameish(segments[0], folderArtist) || at > 1) artist = segments[0].trim();
      segments = segments.slice(at + 1);
    }
  }
  while (segments.length > 1) {
    const first = segments[0];
    if (!artist && sameish(first, folderArtist)) artist = first.trim();
    else if (!sameish(first, folderAlbum)) break;
    segments = segments.slice(1);
  }
  return { number, disc, title: segments.join(" - ").trim(), artist };
}

const sameish = (left, right) => {
  const a = comparable(left);
  const b = comparable(right);
  return Boolean(a && b && (a === b || a.includes(b) || b.includes(a)));
};

// Most shares are laid out Artist\Album, so the parent folder is the artist,
// unless it's a container like "Music" or "FLAC"; then "Artist - Album
// (2001) [FLAC]" names both. A disc folder ("CD2") sits inside the album.
export function describeFolder(folder, listing) {
  const parts = folder.path.split(/[\\/]/).filter(Boolean);
  const last = (parts.at(-1) ?? "").replace(folderNote, "").trim();
  const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(last);
  const discFolder = /^(?:cd|disc|disk)\s*\d+$/i.test(last);
  const folderDisc = discFolder ? Number(/\d+/.exec(last)[0]) : null;
  const albumPart = discFolder ? (parts.at(-2) ?? "").replace(folderNote, "").trim() : last;
  const albumSplit = /^(.+?)\s+[-–—]\s+(.+)$/.exec(albumPart);
  const parent = String((discFolder ? parts.at(-3) : parts.at(-2)) ?? "").replace(folderNote, "").trim();
  const named = discFolder ? albumSplit : split;
  const useParent = parent && !isContainer(parent);
  const artist = useParent ? parent : named?.[1] ?? parent;
  const album = useParent ? albumPart : named?.[2] ?? albumPart;
  const audio = listing.files.filter(({ file, locked }) => !locked && isAudio(fileName(file)))
    .sort((left, right) => fileName(left.file).localeCompare(fileName(right.file), undefined, { numeric: true }));
  return {
    id: folder.id, user: folder.user, path: folder.path,
    artist: String(artist).trim(), album: String(album).trim(), text: folder.path,
    tracks: audio.map((entry, index) => {
      const parsed = parseFileName(fileName(entry.file), String(artist), String(album));
      return {
        position: index + 1, number: parsed.number, disc: parsed.disc ?? folderDisc,
        title: parsed.title, artist: parsed.artist || String(artist).trim() || folder.user,
        durationMs: entry.length ? Math.round(entry.length * 1000) : null,
        id: entry.file, file: entry.file, size: entry.size,
        format: extensionOf(entry.file) === "mp4" ? "m4a" : extensionOf(entry.file), bitrate: entry.bitRate,
      };
    }),
  };
}

// --- Cache ----------------------------------------------------------------

const cacheFile = (dataFolder) => join(dataFolder, "folders.json");

async function readCache(dataFolder) {
  try {
    const cache = JSON.parse(await readFile(cacheFile(dataFolder), "utf8"));
    return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : {};
  } catch {
    return {};
  }
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(value));
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

const inflight = new Map();

// Automatic searches call the plugin for every wanted track, and browsing a
// peer is slow, so folder listings are kept for a day. A folder that can't be
// read is retried after 15 minutes. New listings are merged into the cache,
// and only folders that are no longer saved (`saved`) are dropped.
export async function lookupFolders(dataFolder, folders, connection, { refresh = false, saved = null } = {}) {
  const cache = await readCache(dataFolder);
  const now = Date.now();
  const fetched = {};
  const entries = await Promise.all(folders.map(async (folder) => {
    const cached = cache[folder.id];
    const age = now - Number(cached?.checkedAt || 0);
    const forced = typeof refresh === "function" ? refresh(cached, age) : refresh;
    if (!forced && (cached?.listing || cached?.error) && age < (cached.error ? failureAge : listingAge)) {
      return [folder.id, cached];
    }
    if (!inflight.has(folder.id)) {
      inflight.set(folder.id, (async () => fetchFolder((await connection()).slskd, folder))()
        .then((listing) => ({ checkedAt: Date.now(), listing }))
        .catch((error) => ({ checkedAt: Date.now(), error: error.message }))
        .finally(() => inflight.delete(folder.id)));
    }
    fetched[folder.id] = await inflight.get(folder.id);
    return [folder.id, fetched[folder.id]];
  }));
  const updated = Object.fromEntries(entries);
  const keep = saved && new Set(saved);
  const stale = keep ? Object.keys(cache).filter((id) => !keep.has(id)) : [];
  if (Object.keys(fetched).length || stale.length) {
    const merged = { ...(await readCache(dataFolder)), ...fetched };
    for (const id of Object.keys(merged)) {
      if (keep && !keep.has(id)) delete merged[id];
    }
    await writeJson(cacheFile(dataFolder), merged).catch((error) => {
      console.warn(`Could not save Soulseek folder listings: ${error.message}`);
    });
  }
  return folders.map((folder) => {
    const { listing, error } = updated[folder.id];
    return listing ? { ...folder, folder: describeFolder(folder, listing) } : { ...folder, error };
  });
}

// One connection per call, made only when a folder has to be read.
function lazyConnection(api) {
  let pending;
  return () => (pending ??= connect(api));
}

// --- Title matching -------------------------------------------------------
// Compares a file's title with the title Aurral has for a track. It
// tolerates composer prefixes, arrangement notes and spelling, and compares
// classical catalog numbers and movement names together, so "BWV 1007:
// I. Prélude" never matches "BWV 1009: I. Prélude".

function matchTitle(title) {
  return String(title ?? "").normalize("NFKC").toLowerCase()
    .replace(/\s*[([](?:official (?:music )?video|official audio|lyric video)[)\]]\s*$/i, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
}

const trackKey = ({ disc = 1, number }) => `${disc}:${number}`;

function titleShape(title) {
  const normalize = (value) => matchTitle(value).normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/\b(bwv|hwv|rv|k|kv|d|hob|woo|s|op|no|l|m|fp|r|th)(?=\d)/g, "$1 ");
  const normalized = normalize(title);
  const withoutArrangement = String(title ?? "").replace(
    /\s*[([](?:arr\.?|arranged|arrangement|version for)\b[^()[\]]*[)\]]/gi, "",
  );
  const bare = normalize(withoutArrangement);
  const prefix = /^([\p{L}\p{M}.'’&, -]{2,45}):\s+(.+)$/u.exec(withoutArrangement);
  const composer = prefix && normalize(prefix[1]);
  const body = prefix ? normalize(prefix[2]) : bare;
  const catalog = /\b(?:bwv|hwv|rv|k|kv|d|hob|woo|s|l|m|fp|r|th) \d+[a-z]?\b/.exec(body) ??
    /\bop \d+[a-z]?\b/.exec(body);
  const movement = catalog && body.slice(catalog.index + catalog[0].length).trim()
    .replace(/^(?:(?:major|minor) )?(?:[ivxlcdm]+|\d+)\s+(?=[a-z])|^(?:major|minor)\s+/, "");
  const work = catalog && new Set(body.slice(0, catalog.index).trim().split(" "));
  const words = new Set(body.split(" "));
  const versions = normalized.match(/\b(?:live|remix|remaster(?:ed)?|acoustic|demo|instrumental|karaoke|reprise|mono|stereo)\b/g);
  return {
    normalized, bare, body, composer, catalog: catalog?.[0], movement, work, words,
    numbers: [...words].filter((word) => /^\d/.test(word)).sort().join(" "),
    versions: [...new Set(versions)].sort().join(" "),
  };
}

// 4: same title, 3: same apart from a composer prefix or arrangement note,
// 2: same catalog number and movement, 1: mostly the same words, 0: different.
export function titleScore(left, right) {
  if (left.normalized === right.normalized) return 4;
  if (left.versions !== right.versions ||
      (left.composer && right.composer && left.composer !== right.composer)) return 0;
  if (left.bare && left.bare === right.bare) return 3;
  const sameBody = left.body === right.bare || left.bare === right.body || left.body === right.body;
  if (sameBody && !/^(?:[ivxlcdm]+|\d+)\s/.test(left.body) &&
      !/^(?:[ivxlcdm]+|\d+)\s/.test(right.body)) return 3;
  if (left.catalog && right.catalog) {
    if (left.catalog !== right.catalog) return 0;
    if (left.movement && right.movement) {
      const sameWork = !left.catalog.startsWith("op ") ||
        [...left.work].filter((word) => right.work.has(word)).length >= 2;
      return sameWork && left.movement === right.movement ? 2 : 0;
    }
  }
  if (left.numbers && right.numbers && left.numbers !== right.numbers) return 0;
  const shared = [...left.words].filter((word) => right.words.has(word)).length;
  return shared >= 3 &&
    shared / Math.min(left.words.size, right.words.size) >= 0.8 &&
    shared / Math.max(left.words.size, right.words.size) >= 0.55 ? 1 : 0;
}

function uniqueBest(scores) {
  let best = 0;
  let index = -1;
  for (const [candidate, score] of scores.entries()) {
    if (score > best) {
      best = score;
      index = candidate;
    } else if (score === best) {
      index = -1;
    }
  }
  return index;
}

// 1: lengths agree, 0: unknown or close, -1: too different to be the same recording.
function durationScore(source, target) {
  if (!(source > 0 && target > 0)) return 0;
  const difference = Math.abs(source - target);
  if (difference > Math.max(15_000, target * 0.15)) return -1;
  return difference <= Math.max(3_000, target * 0.035) ? 1 : 0;
}

function findGapMatches(candidates) {
  // Find the longest ordered alignment; keep only pairs present in every
  // optimal alignment. A skip on either side can leave a gap.
  function longest(excluded) {
    const best = [];
    for (const [index, [target, source]] of candidates.entries()) {
      if (index === excluded) { best.push(0); continue; }
      let length = 1;
      for (let previous = 0; previous < index; previous++) {
        const [earlierTarget, earlierSource] = candidates[previous];
        if (earlierTarget < target && earlierSource < source) length = Math.max(length, best[previous] + 1);
      }
      best.push(length);
    }
    return Math.max(0, ...best);
  }
  const length = longest(-1);
  return candidates.filter((_, index) => longest(index) < length);
}

function conflictsWithOrder(entry, track) {
  const opus = (title) => /\bop\.?\s*(\d+[a-z]?)/i.exec(title)?.[1]?.toLowerCase();
  const sourceOpus = opus(entry.title);
  const targetOpus = opus(track.title);
  const source = titleShape(entry.title);
  const target = titleShape(track.title);
  return Boolean(
    (sourceOpus && targetOpus && sourceOpus !== targetOpus) ||
    (source.catalog && target.catalog && source.catalog !== target.catalog &&
      !source.catalog.startsWith("op ") && !target.catalog.startsWith("op ")) ||
    source.versions !== target.versions,
  );
}

// Pairs an album's tracks (`reference`: disc, number, title and durationMs)
// with playlist entries (title, durationMs and an id when available). A track
// is filled only when one entry's title is clearly its best match, so
// ambiguous, missing or retitled tracks stay unfilled and Aurral searches for
// them separately. Position and length alone never fill a track: the album
// download names and tags each file with the release's title, which would
// hide a different song in the right place.
export function matchAlbumPlaylist(entries, reference) {
  const ordered = [...reference].sort((a, b) => a.disc - b.disc || a.number - b.number);
  const titles = ordered.map(({ title }) => titleShape(title));
  const titleScores = entries.map(({ title, id }) => {
    if (!id) return titles.map(() => 0);
    const shape = titleShape(title);
    return titles.map((candidate) => titleScore(shape, candidate));
  });
  const scores = titleScores.map((row, source) => row.map((score, target) => {
    const duration = durationScore(entries[source].durationMs, ordered[target].durationMs);
    return score > 0 && duration >= 0 ? score * 2 + duration : 0;
  }));
  const matches = new Map();
  const used = new Set();
  const preferred = scores.map(uniqueBest);
  const byTarget = ordered.map((_, target) => scores.map((row) => row[target]));
  for (const [target, column] of byTarget.entries()) {
    const source = uniqueBest(column);
    if (source >= 0 && preferred[source] === target) {
      matches.set(target, source);
      used.add(source);
    }
  }

  // Repeated titles: strong neighbors on both sides can place them.
  const contextual = new Set();
  const anchors = [...matches].sort(([a], [b]) => a - b);
  for (let index = 1; index < anchors.length; index++) {
    const [before, start] = anchors[index - 1];
    const [after, end] = anchors[index];
    if (scores[start][before] < 4 || scores[end][after] < 4 ||
        end <= start || after - before > 12 || end - start > 12 ||
        anchors.some(([target, source]) => (target < before && source > start) ||
          (target > after && source < end))) continue;
    const candidates = [];
    for (let target = before + 1; target < after; target++) {
      for (let source = start + 1; source < end; source++) {
        const score = scores[source][target];
        if (!used.has(source) && score >= 4 &&
            score === Math.max(...scores[source]) && score === Math.max(...byTarget[target])) {
          candidates.push([target, source]);
        }
      }
    }
    for (const [target, source] of findGapMatches(candidates)) {
      contextual.add(target);
      matches.set(target, source);
      used.add(source);
    }
  }

  return {
    tracks: ordered.flatMap((track, target) => {
      if (!matches.has(target)) return [];
      const source = matches.get(target);
      return [{
        ...track, entry: entries[source],
        reason: contextual.has(target) ? "neighboring tracks"
          : durationScore(entries[source].durationMs, track.durationMs) === 1 ? "title and duration" : "title",
      }];
    }),
    skipped: ordered.length - matches.size,
  };
}


// --- Track source ---------------------------------------------------------

function trackRelevance(entry, track) {
  if (!track?.title) return 0;
  const score = titleScore(titleShape(entry.title), titleShape(track.title));
  const duration = durationScore(entry.durationMs, track.durationMs);
  return score > 0 && duration >= 0 ? score * 2 + duration : 0;
}

// The file at the track's own number in a folder for the track's album, when
// nothing contradicts it.
function positionMatch(folder, track) {
  if (!track?.trackNumber || !track.album || !folder.album ||
      titleScore(titleShape(folder.album), titleShape(track.album)) < 3) return null;
  const disc = Number(track.discNumber ?? 1);
  const entry = folder.tracks.find((candidate) => candidate.number === track.trackNumber &&
    (candidate.disc ?? 1) === disc);
  return entry && durationScore(entry.durationMs, track.durationMs) === 1 &&
    !conflictsWithOrder(entry, track) ? entry : null;
}

const resultId = (user, file) => `${user}\n${file}`;

const minorWords = new Set(["no", "nr", "op", "in", "major", "minor", "dur", "moll", "the", "a", "of", "and", "for", "bwv", "k", "kv", "d", "s"]);

// Orders a folder's files when no title matches, all below any title match:
// the file at the track's own number first, then files sharing the title's
// words (the movement's "Largo" for "Prélude no. 9 in E major, op. 28:
// Largo"), then the closest length when the peer reports it, then folder
// order.
function fallbackScore(entry, track) {
  const words = (title) => new Set(fold(title).split(" ").filter((word) => word && !minorWords.has(word) && !/^\d+$/.test(word)));
  const wanted = words(track?.title);
  const shared = [...words(entry.title)].filter((word) => wanted.has(word)).length;
  const number = entry.number && entry.number === track?.trackNumber ? 1 : 0;
  const gap = entry.durationMs > 0 && track?.durationMs > 0 ? Math.abs(entry.durationMs - track.durationMs) : null;
  const length = gap === null ? 0 : Math.max(0, 1 - gap / 60_000);
  return 0.5 + number * 0.4 + Math.min(shared, 5) * 0.015 + length * 0.01 - entry.position / 1_000_000;
}

const lossless = new Set(["flac", "alac", "wav", "ape"]);

// Ranks a file the way Aurral's quality tiers do: lossless above 320 kbps,
// then 256, 192 and 128. A lossy file without a reported bitrate ranks lowest.
export function qualityRank(format, bitrate) {
  if (lossless.has(String(format ?? "").toLowerCase())) return 5;
  const rate = Number(bitrate) || 0;
  return rate >= 320 ? 4 : rate >= 256 ? 3 : rate >= 192 ? 2 : rate >= 128 ? 1 : 0;
}

function tierRank(tier) {
  const value = String(tier ?? "");
  if (value.startsWith("flac")) return 5;
  const rate = Number(/-(\d+)$/.exec(value)?.[1]) || 0;
  return rate >= 320 ? 4 : rate >= 256 ? 3 : rate >= 192 ? 2 : rate >= 128 ? 1 : 0;
}

// One folder pasted into Manual Search, written like a saved one. It isn't
// saved, and its listing is cached only until a search drops folders that
// aren't saved.
function pastedFolder(input) {
  const { folders, invalid } = savedFolders(input);
  if (folders.length !== 1 || invalid.length) {
    throw new Error('Paste one Soulseek folder as "username: folder path", copied from slskd.');
  }
  return folders[0];
}

async function search({ settings, dataFolder, api, track, upgrade, input }) {
  const pasted = typeof input === "string" && input.trim() ? pastedFolder(input) : null;
  const folders = pasted ? [pasted] : savedFolders(settings.folders).folders;
  if (!folders.length) return [];
  const found = await lookupFolders(dataFolder, folders, lazyConnection(api), pasted ? {} : { saved: savedIds(settings) });
  if (pasted && found[0].error) throw new Error(`${pasted.user}: ${found[0].error}`.slice(0, 450));
  const results = [];
  for (const { folder } of found) {
    if (!folder) continue;
    const position = positionMatch(folder, track);
    const scored = folder.tracks.map((entry) => ({
      entry, folder, score: trackRelevance(entry, track) + (entry === position ? 6 : 0),
    }));
    const matches = scored.filter(({ score }) => score > 0);
    if (pasted) {
      // The person chose this folder for the track: list all of it, matching
      // files first.
      results.push(...matches, ...scored.filter(({ score }) => score <= 0)
        .map(({ entry }) => ({ entry, folder, score: fallbackScore(entry, track) })));
    } else if (matches.length) {
      results.push(...matches);
    } else if (track?.artist && (credits(folder.text, track.artist) ||
        folder.tracks.some(({ artist }) => credits(artist, track.artist)))) {
      // A folder you saved for this artist, with no title that matches: list
      // all of it, so Manual Search can pick from sparse names like "01.
      // Agitato". Aurral's matcher still judges automatic searches.
      results.push(...scored.map(({ entry }) => ({ entry, folder, score: fallbackScore(entry, track) })));
    }
  }
  results.sort((left, right) => right.score - left.score);
  const [best] = results;
  if (best && best.score > 1) {
    console.info(`Track search for ${track?.artist ?? "?"} – ${track?.title ?? "?"}: offered ${Math.min(results.length, maxResults)}, ` +
      `best ${best.folder.user}: ${best.entry.file}.`);
  }
  // An upgrade search names the quality the track already has, and only
  // better files are offered.
  const better = upgrade ? results.filter(({ entry }) => qualityRank(entry.format, entry.bitrate) > tierRank(upgrade.currentTier)) : results;
  const offered = better.slice(0, maxResults);
  // Manual Search shows a result's title, artist and album. Files listed
  // because no title matched, or offered under the same title as another
  // file in their folder (three "Largo" movements), show their track number
  // so they can be told apart. "04. Chopin 24 Preludes - Largo" is still
  // matched by Aurral as "Largo".
  const sameTitle = new Map();
  for (const { entry, folder } of offered) {
    const key = `${folder.id}\n${fold(entry.title)}`;
    sameTitle.set(key, (sameTitle.get(key) ?? 0) + 1);
  }
  const shown = ({ entry, folder, score }) =>
    score < 1 || sameTitle.get(`${folder.id}\n${fold(entry.title)}`) > 1
      ? `${String(entry.number ?? entry.position).padStart(2, "0")}. ${entry.title}`
      : entry.title;
  return offered.map(({ entry, folder, score }) => ({
    id: resultId(folder.user, entry.file).slice(0, 500), title: shown({ entry, folder, score }), artist: entry.artist,
    album: folder.album || null, durationMs: entry.durationMs, format: entry.format || null,
    bitrate: entry.bitrate, data: { user: folder.user, file: entry.file, size: entry.size },
  }));
}

// --- Album source ---------------------------------------------------------
// Aurral asks album sources for a release when several of its tracks are
// missing, and accepts an album only as the whole release. A saved folder is
// offered when every track on the release matches one of its files by
// title, the folder names the requested artist, and nothing marks it as
// another performance. The listing is the folder's real Soulseek paths, so
// Aurral judges it as it judges any Soulseek folder, and only the files it
// keeps are downloaded.

const albumDurationGap = 1_500;
const otherPerformance = /\b(?:tribute|cover(?:s|ed)?|karaoke|made famous|in the style of|originally performed|sing ?along|backing tracks?|lullaby|8[ -]?bit|reimagined)\b/i;

// Each person credited on a track or album, as Aurral writes them:
// "Martha Argerich; Frédéric Chopin", "Simon & Garfunkel", "A feat. B".
function creditedNames(requested) {
  return String(requested ?? "")
    .split(/\s*(?:[;,&/+]|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\band\b)\s*/iu)
    .map((name) => name.trim()).filter(Boolean);
}

const fold = (value) => comparable(value).normalize("NFD").replace(/\p{M}/gu, "");

// A share credits someone when the folder path or file names say their full
// name or surname as whole words, ignoring accents: "Chopin" credits
// "Frédéric Chopin", and "Queen" credits Queen but not "Queensryche". A
// folder named without spaces, like "PinkFloyd", has to match the whole name.
export function credits(text, requested) {
  const credit = fold(text);
  if (!credit) return false;
  const segments = String(text).split(/[\\/]/).map((segment) => fold(segment).replaceAll(" ", ""));
  return creditedNames(requested).some((name) => {
    const full = fold(name);
    if (!full) return false;
    if (` ${credit} `.includes(` ${full} `) || segments.includes(full.replaceAll(" ", ""))) return true;
    const surname = full.split(" ").at(-1);
    return full.includes(" ") && surname.length >= 4 && ` ${credit} `.includes(` ${surname} `);
  });
}

function releaseReference(album) {
  return (Array.isArray(album?.tracks) ? album.tracks : []).flatMap((track) =>
    Number.isInteger(track?.trackNumber) && track.trackNumber > 0 && String(track.title ?? "").trim()
      ? [{ title: String(track.title), number: track.trackNumber,
        disc: Number.isInteger(track.discNumber) && track.discNumber > 0 ? track.discNumber : 1,
        durationMs: track.durationMs ?? null }]
      : []);
}

export function planAlbum(folder, album) {
  const reference = releaseReference(album);
  if (!reference.length || reference.length !== album.tracks.length) return null;
  const { tracks, skipped } = matchAlbumPlaylist(folder.tracks, reference);
  if (skipped || tracks.length !== reference.length) return null;
  const requested = `${album.artist} ${album.title}`;
  if ([folder.text, ...tracks.map(({ entry }) => entry.file)]
    .some((text) => otherPerformance.test(text) && !otherPerformance.test(requested))) return null;
  const credited = credits(folder.text, album.artist) ||
    tracks.filter(({ entry }) => credits(entry.artist, album.artist)).length >= tracks.length * 0.8;
  if (!credited) return null;
  const off = tracks.filter(({ entry, durationMs }) =>
    entry.durationMs > 0 && durationMs > 0 && Math.abs(entry.durationMs - durationMs) > albumDurationGap);
  if (off.length) {
    console.info(`${folder.user}: ${folder.path} matches every track of ${album.title}, but ${off.length} ` +
      `${off.length === 1 ? "is" : "are"} more than ${albumDurationGap / 1000}s from the release's length, so the ` +
      "folder isn't offered. Its files are still offered track by track.");
    return null;
  }
  return tracks.map(({ entry }) => entry);
}

async function searchAlbum({ settings, dataFolder, api, album, upgrade }) {
  const { folders } = savedFolders(settings.folders);
  if (!folders.length || !releaseReference(album).length) return [];
  const found = await lookupFolders(dataFolder, folders, lazyConnection(api), { saved: savedIds(settings) });
  return found.flatMap(({ folder }) => {
    const plan = folder && planAlbum(folder, album);
    if (!plan) return [];
    if (upgrade && !plan.every(({ format, bitrate }) => qualityRank(format, bitrate) > tierRank(upgrade.currentTier))) return [];
    const formats = new Set(plan.map(({ format }) => format));
    const rates = plan.map(({ bitrate }) => bitrate).filter(Boolean);
    return [{
      id: folder.id.slice(0, 500), title: String(album.title || folder.album), artist: String(album.artist || folder.artist),
      trackCount: plan.length, format: formats.size === 1 ? [...formats][0] : null,
      bitrate: rates.length ? Math.min(...rates) : null, data: { user: folder.user, path: folder.path },
    }];
  });
}

// --- Downloads ------------------------------------------------------------
// Both a single track and an album download through slskd. The plugin keeps
// a state file per download, so a restarted plugin carries on when Aurral
// next asks for its status.

const downloadFolder = (dataFolder) => join(dataFolder, "downloads");
const downloadState = (dataFolder, id) => join(downloadFolder(dataFolder), `${id}.json`);
const pendingId = /^[0-9a-f-]{36}$/;

async function readDownload(dataFolder, id) {
  if (!pendingId.test(String(id))) throw new Error("Unknown download.");
  try {
    return JSON.parse(await readFile(downloadState(dataFolder, id), "utf8"));
  } catch {
    throw new Error("This download is no longer available.");
  }
}

async function pruneDownloads(dataFolder) {
  const entries = await readdir(downloadFolder(dataFolder), { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - downloadAge;
  for (const entry of entries) {
    const file = join(downloadFolder(dataFolder), entry.name);
    if (entry.isFile() && (await stat(file).catch(() => null))?.mtimeMs < cutoff) await rm(file, { force: true });
  }
}

async function startDownload(dataFolder, state) {
  await pruneDownloads(dataFolder);
  const id = randomUUID();
  await writeJson(downloadState(dataFolder, id), { id, created: Date.now(), ...state });
  return id;
}

async function download({ dataFolder, result }) {
  const { user, file, size } = result?.data ?? {};
  if (!user || !file) throw new Error("This result has no Soulseek file.");
  const id = await startDownload(dataFolder, {
    kind: "track", user, files: [{ file, size: Number(size) || 0, path: handoverName(fileName(file)), state: "planned" }], kept: [file],
  });
  console.info(`Downloading ${user}: ${file}.`);
  return { pending: id };
}

async function downloadAlbum({ settings, dataFolder, api, result, album }) {
  const { user, path } = result?.data ?? {};
  if (!user || !path) throw new Error("This result has no Soulseek folder.");
  const folder = { id: `${user}\n${path}`, user, path };
  const [found] = await lookupFolders(dataFolder, [folder], lazyConnection(api));
  if (!found.folder) throw new Error(found.error || "The Soulseek folder couldn't be read.");
  const plan = planAlbum(found.folder, album);
  if (!plan) throw new Error("The saved folder no longer matches every track of this release.");
  void settings;
  // Aurral lists every audio file in the folder, so its own folder judge sees
  // what a Soulseek search would show.
  const files = found.folder.tracks.map((entry) => ({
    file: entry.file, size: entry.size,
    path: [parentName(entry.file), handoverName(fileName(entry.file))].filter(Boolean).join("/"), state: "planned",
  }));
  const id = await startDownload(dataFolder, { kind: "album", user, folder: path, files, kept: null });
  console.info(`Album download ${id}: ${files.length} files of ${user}: ${path} listed.`);
  return { pending: id };
}

async function listFiles({ dataFolder, id }) {
  const state = await readDownload(dataFolder, id);
  return state.files.map(({ file, size }) => ({ path: file, size }));
}

async function keepFiles({ dataFolder, id, paths }) {
  const state = await readDownload(dataFolder, id);
  const keep = new Set(Array.isArray(paths) ? paths : []);
  state.kept = state.files.filter(({ file }) => keep.has(file)).map(({ file }) => file);
  await writeJson(downloadState(dataFolder, id), state);
  console.info(`Album download ${id}: downloading ${state.kept.length} of ${state.files.length} files.`);
}

function transferState(transfer) {
  const value = String(transfer?.state ?? "").toLowerCase();
  if (!value) return "pending";
  if (/error|fail|cancel|abort|reject|timeout|timedout/.test(value)) return "failed";
  if (/succeeded|completed/.test(value)) return "done";
  return "pending";
}

function mapPath(path, mappings) {
  const normalized = String(path ?? "").replace(/\\/g, "/");
  for (const mapping of mappings) {
    const source = String(mapping?.source ?? "all").toLowerCase();
    if (source !== "all" && source !== "slskd") continue;
    const remote = String(mapping?.remote ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (remote && (normalized === remote || normalized.startsWith(`${remote}/`))) {
      return resolve(String(mapping.local), ...normalized.slice(remote.length).split("/").filter(Boolean));
    }
  }
  return resolve(normalized);
}

async function sizedFile(path, size) {
  const found = await stat(path).catch(() => null);
  return found?.isFile() && (!size || found.size === size) ? path : null;
}

async function findFile(root, name, size, depth = 0) {
  if (depth > 4) return null;
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name === name && await sizedFile(join(root, entry.name), size)) return join(root, entry.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = await findFile(join(root, entry.name), name, size, depth + 1);
    if (found) return found;
  }
  return null;
}

// slskd saves a download in its downloads folder under the remote file's
// parent folder. That folder is read from slskd and mapped to this machine
// with Aurral's path mappings, as Aurral does for its own slskd downloads.
async function locateDownload(connection, file, size) {
  const { slskd, mappings } = await connection();
  const options = await slskd("/options");
  const root = options?.directories?.downloads;
  if (!root) throw new Error("slskd didn't report its downloads folder.");
  const local = mapPath(root, mappings);
  for (const candidate of [join(local, parentName(file), fileName(file)), join(local, fileName(file))]) {
    if (await sizedFile(candidate, size)) return candidate;
  }
  const found = await findFile(local, fileName(file), size);
  if (!found) throw new Error(`slskd finished ${fileName(file)}, but it isn't in ${local}. Check Aurral's path mappings for slskd.`);
  return found;
}

async function moveInto(source, target) {
  await mkdir(dirname(target), { recursive: true });
  try {
    await rename(source, target);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    await copyFile(source, target);
    await rm(source, { force: true });
  }
  // slskd makes a folder per remote folder; leave none behind empty.
  await rmdir(dirname(source)).catch(() => {});
}

async function enqueue(slskd, user, files) {
  const reply = await slskd(`/transfers/downloads/${encodeURIComponent(user)}`, {
    method: "POST", body: files.map(({ file, size }) => ({ filename: file, size })),
  });
  const enqueued = Array.isArray(reply?.enqueued) ? reply.enqueued : [];
  return new Map(enqueued.map((transfer) => [String(transfer.filename), String(transfer.id)]));
}

async function status({ dataFolder, api, id, directory }) {
  const state = await readDownload(dataFolder, id);
  const connection = lazyConnection(api);
  const kept = new Set(state.kept ?? state.files.map(({ file }) => file));
  const files = state.files.filter(({ file }) => kept.has(file));
  const { slskd } = await connection();
  // Queue the kept files that haven't been queued yet.
  const waiting = files.filter(({ transfer, state: progress }) => !transfer && progress === "planned");
  if (waiting.length) {
    const queued = await enqueue(slskd, state.user, waiting);
    for (const file of waiting) {
      const transfer = queued.get(file.file);
      if (transfer) file.transfer = transfer;
      else Object.assign(file, { state: "failed", error: "slskd didn't queue it" });
    }
    await writeJson(downloadState(dataFolder, id), state);
    return { done: false };
  }
  let changed = false;
  for (const file of files.filter(({ state: progress, transfer }) => progress === "planned" && transfer)) {
    const transfer = await slskd(`/transfers/downloads/${encodeURIComponent(state.user)}/${encodeURIComponent(file.transfer)}`,
      { allowNotFound: true });
    const outcome = transfer ? transferState(transfer) : "failed";
    if (outcome === "pending") continue;
    changed = true;
    if (outcome === "failed") {
      Object.assign(file, { state: "failed", error: transfer?.state ?? "removed from slskd" });
      console.warn(`${state.user}: ${file.file} failed in slskd (${file.error}).`);
      continue;
    }
    const local = await locateDownload(connection, file.file, file.size);
    await moveInto(local, join(directory, ...file.path.split("/")));
    await slskd(`/transfers/downloads/${encodeURIComponent(state.user)}/${encodeURIComponent(file.transfer)}?remove=true`,
      { method: "DELETE", allowNotFound: true }).catch(() => {});
    file.state = "done";
    const ready = files.filter(({ state: progress }) => progress === "done").length;
    console.info(`${state.kind === "album" ? `Album download ${id}` : "Download"}: ${ready} of ${files.length} ready (${file.path}).`);
  }
  if (changed) await writeJson(downloadState(dataFolder, id), state);
  if (files.some(({ state: progress }) => progress === "planned")) return { done: false };
  const done = files.filter(({ state: progress }) => progress === "done");
  if (!done.length) throw new Error(`slskd couldn't download ${files.length === 1 ? "the file" : "any file"}: ${files[0]?.error ?? "unknown"}.`);
  // Files that failed are left out. Aurral imports what arrived and searches
  // for the rest on their own.
  await rm(downloadState(dataFolder, id), { force: true });
  console.info(`${state.kind === "album" ? `Album download ${id}: handed` : "Handed"} ${done.length} of ${files.length} to Aurral.`);
  return state.kind === "track" ? { done: true, path: done[0].path } : { done: true };
}

async function discard({ dataFolder, api, id }) {
  if (!pendingId.test(String(id))) return;
  const state = await readDownload(dataFolder, id).catch(() => null);
  if (state) {
    const { slskd } = await connect(api).catch(() => ({}));
    for (const file of state.files.filter(({ transfer, state: progress }) => transfer && progress === "planned")) {
      await slskd?.(`/transfers/downloads/${encodeURIComponent(state.user)}/${encodeURIComponent(file.transfer)}?remove=true`,
        { method: "DELETE", allowNotFound: true }).catch(() => {});
    }
  }
  await rm(downloadState(dataFolder, id), { force: true });
}

// --- Test -----------------------------------------------------------------

async function test({ settings, dataFolder, api }) {
  const { slskd } = await connect(api);
  const application = await slskd("/application");
  const server = application?.server ?? {};
  if (server.isLoggedIn === false || server.isConnected === false) {
    throw new Error("slskd isn't logged in to Soulseek.");
  }
  const { folders, invalid, extra } = savedFolders(settings.folders);
  if (invalid.length) {
    throw new Error(`Write each folder as "username: folder path": ${invalid.slice(0, 2).join("; ").slice(0, 300)}`);
  }
  if (extra) throw new Error(`Save up to ${maxFolders} folders at a time. Remove ${extra}.`);
  if (!folders.length) {
    return { message: "Connected to slskd. Open Manual Search on a missing track, choose slskd Manual Import and paste a folder, or save folders here for automatic searches." };
  }
  // Test has 30 seconds and browsing a share can take 20, so it re-reads only
  // folders that failed or were read more than an hour ago.
  const found = await lookupFolders(dataFolder, folders, async () => ({ slskd }), {
    refresh: (cached, age) => !cached?.listing || age > hour, saved: savedIds(settings),
  });
  const failed = found.filter(({ error }) => error);
  if (failed.length) {
    throw new Error(`${failed.length} of ${found.length} folders can't be read. ${failed[0].user}: ${failed[0].error}`.slice(0, 450));
  }
  const ready = found.map(({ folder }) => `${folder.artist || "?"} – ${folder.album || folder.path} (${folder.tracks.length} audio files)`);
  return { message: `${ready.length} ready: ${ready.join("; ")}`.slice(0, 500) };
}

export default {
  test,
  downloadSource: {
    search, download, searchAlbum, downloadAlbum, listFiles, keepFiles, status, discard,
  },
};
