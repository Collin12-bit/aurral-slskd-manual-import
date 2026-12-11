import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import plugin, {
  credits, describeFolder, matchAlbumPlaylist, parseFileName, planAlbum, qualityRank, savedFolders,
} from "../plugins/slskd-manual-import/index.js";

const user = "peer";
const folderPath = "@@share\\Music\\Band\\Record (2001) [FLAC]";
const saved = `${user}: ${folderPath}`;
const api = { url: "http://aurral.test/api", key: "plugin-key" };
const listing = [
  ["01 - Song.flac", 201], ["02 - Other Song.flac", 240], ["03 - Closing Theme.flac", 180], ["cover.jpg", null],
];

// A fake Aurral and slskd. Transfers finish when `finish` is called, and a
// finished file appears in the fake slskd downloads folder.
async function fixture(t, { files = listing, path = folderPath, online = true, mapped = false } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "slskd-manual-import-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const dataFolder = join(folder, "data");
  const downloads = join(folder, "slskd-downloads");
  await mkdir(downloads);
  const calls = [];
  const transfers = new Map();
  let browses = 0;
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const { pathname, search } = new URL(url);
    const method = options.method ?? "GET";
    calls.push(`${method} ${pathname}${search}`);
    if (pathname === "/api/settings") {
      assert.equal(options.headers["X-Api-Key"], api.key);
      // With `mapped`, slskd reports its own view of the downloads folder,
      // and Aurral's path mapping points it at this machine's folder.
      return Response.json({ integrations: { slskd: { enabled: true, url: "http://slskd.test", apiKey: "slskd-key" } },
        pathMappings: mapped ? [{ source: "deemix", remote: "/remote/downloads", local: "/nowhere" },
          { source: "slskd", remote: "/remote/downloads", local: downloads }] : [] });
    }
    assert.equal(options.headers["X-API-Key"], "slskd-key");
    if (pathname === "/api/v0/application") return Response.json({ server: { isLoggedIn: true, isConnected: true } });
    if (pathname === "/api/v0/options") return Response.json({ directories: { downloads: mapped ? "/remote/downloads" : downloads } });
    const shared = () => files.map(([filename, length]) => ({
      filename, size: 1000 + filename.length, extension: "", ...(length && { length }),
    }));
    if (pathname === `/api/v0/users/${user}/directory` && method === "POST") {
      browses++;
      if (!online) return new Response("User peer appears to be offline", { status: 404 });
      // Like a real peer, it answers only for a folder it has, by exact name.
      if (JSON.parse(options.body).directory !== path) {
        return new Response('"The wait timed out after 5000 milliseconds"', { status: 500 });
      }
      return Response.json([{ name: path, fileCount: files.length, files: shared() }]);
    }
    if (pathname === `/api/v0/users/${user}/browse`) {
      browses++;
      if (!online) return new Response("User peer appears to be offline", { status: 404 });
      return Response.json({ directories: [{ name: "@@share\\Other", files: [] }, { name: path, files: shared() }],
        lockedDirectories: [] });
    }
    if (pathname === `/api/v0/transfers/downloads/${user}` && method === "POST") {
      const enqueued = JSON.parse(options.body).map(({ filename, size }) => {
        const id = `t${transfers.size + 1}`;
        transfers.set(id, { id, filename, size, state: "Queued, Remotely" });
        return { id, filename };
      });
      return Response.json({ enqueued, failed: [] }, { status: 201 });
    }
    const transfer = /^\/api\/v0\/transfers\/downloads\/peer\/(t\d+)$/.exec(pathname)?.[1];
    if (transfer && method === "GET") {
      return transfers.has(transfer) ? Response.json(transfers.get(transfer)) : new Response("", { status: 404 });
    }
    if (transfer && method === "DELETE") {
      transfers.delete(transfer);
      return new Response("", { status: 204 });
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  };
  t.after(() => { globalThis.fetch = fetchBefore; });
  const finish = async (state = "Completed, Succeeded", only = null) => {
    for (const transfer of transfers.values()) {
      if (only && !only(transfer.filename)) continue;
      transfer.state = state;
      if (state.includes("Succeeded")) {
        const parts = transfer.filename.split("\\");
        await mkdir(join(downloads, parts.at(-2)), { recursive: true });
        await writeFile(join(downloads, parts.at(-2), parts.at(-1)), "x".repeat(transfer.size));
      }
    }
  };
  return { folder, dataFolder, downloads, calls, transfers, finish, browses: () => browses };
}

const settings = { folders: saved };
const source = plugin.downloadSource;

test("saved folders are split, deduplicated and checked", () => {
  const { folders, invalid, extra } = savedFolders(`${saved}; ${saved}\nno-colon; other : C:\\Music\\Album\\ ; bad: ..\\up`);
  assert.deepEqual(folders.map(({ user: name, path }) => [name, path]),
    [[user, folderPath], ["other", "C:\\Music\\Album"]]);
  assert.deepEqual(invalid, ["no-colon", "bad: ..\\up"]);
  assert.equal(extra, 0);
  assert.equal(savedFolders(Array.from({ length: 27 }, (_, i) => `u${i}: Music\\A${i}`).join(";")).extra, 2);
});

test("folders name their artist and album, and files their number and title", () => {
  const read = (path, names) => describeFolder({ id: "x", user, path },
    { files: names.map((name) => ({ file: `${path}\\${name}`, size: 1, length: 100 })) });
  const record = read(folderPath, ["02 - Other Song.flac", "01 - Song.flac", "notes.txt"]);
  assert.deepEqual([record.artist, record.album], ["Band", "Record"]);
  assert.deepEqual(record.tracks.map(({ number, title, format }) => [number, title, format]),
    [[1, "Song", "flac"], [2, "Other Song", "flac"]]);
  const split = read("Music\\Band - Record (2001)", ["1-03 Band - Song.mp3"]);
  assert.deepEqual([split.artist, split.album, split.tracks[0].disc, split.tracks[0].number, split.tracks[0].title],
    ["Band", "Record", 1, 3, "Song"]);
  const disc = read("Music\\Band\\Record (2001) 3CD\\CD3", ["14. Song.flac"]);
  assert.deepEqual([disc.artist, disc.tracks[0].disc, disc.tracks[0].number], ["Band", 3, 14]);
});

test("file names are read in the common share layouts", () => {
  const read = (name) => parseFileName(name, "Norah Jones", "Come Away With Me");
  for (const [name, number, title] of [
    ["Norah Jones - Come Away With Me - 01 - Don't Know Why.flac", 1, "Don't Know Why"],
    ["Norah Jones - 02 - Seven Years.flac", 2, "Seven Years"],
    ["03 - Norah Jones - Cold Cold Heart.flac", 3, "Cold Cold Heart"],
    ["04. Feelin' the Same Way.flac", 4, "Feelin' the Same Way"],
    ["1-05 Come Away With Me.flac", 5, "Come Away With Me"],
    ["Shoot the Moon.flac", null, "Shoot the Moon"],
  ]) {
    assert.deepEqual([read(name).number, read(name).title], [number, title], name);
  }
  assert.equal(read("1-05 Come Away With Me.flac").disc, 1);
  // A dash inside the title stays when the part before it isn't the artist or album.
  assert.equal(parseFileName("09. Chopin 24 Preludes - Largo.mp4", "Martha Argerich", "Chopin 24 Prelude Op. 28").title,
    "Chopin 24 Preludes - Largo");
  assert.equal(parseFileName("07 - Song - Live.flac", "Band", "Record").title, "Song - Live");
});

test("track search offers matching files, caches listings and offers only better files for upgrades", async (t) => {
  const { dataFolder, browses } = await fixture(t);
  const find = (track, upgrade = null) => source.search({ settings, dataFolder, api, track, upgrade })
    .then((results) => results.map(({ title, format, data }) => [title, format, data.file.split("\\").at(-1)]));
  assert.deepEqual(await find({ title: "Other Song", artist: "Band" }), [["Other Song", "flac", "02 - Other Song.flac"]]);
  assert.deepEqual(await find({ title: "Nothing like it" }), []);
  // The file at the track's number on the same album, when lengths agree.
  assert.deepEqual(await find({ title: "Main Title", album: "Record", trackNumber: 3, durationMs: 180_400 }),
    [["Closing Theme", "flac", "03 - Closing Theme.flac"]]);
  assert.equal(browses(), 1);
  assert.equal((await find({ title: "Song" }, { currentTier: "mp3-320" })).length, 1);
  assert.deepEqual(await find({ title: "Song" }, { currentTier: "flac-standard" }), []);
  assert.equal(qualityRank("mp3", 320), 4);
  assert.equal(qualityRank("flac", null), 5);
});

const release = (titles, { artist = "Band", title = "Record", lengths = [] } = {}) => ({ artist, title,
  tracks: titles.map((name, i) => ({ title: name, trackNumber: i + 1, discNumber: 1, durationMs: lengths[i] ?? null })) });

test("a folder is offered only as the whole release, credited to the artist, in Aurral's length window", async (t) => {
  const { dataFolder } = await fixture(t);
  const offered = (album, upgrade = null) => source.searchAlbum({ settings, dataFolder, api, album, upgrade })
    .then((results) => results.map(({ artist, title, trackCount, format }) => [artist, title, trackCount, format]));
  const titles = ["Song", "Other Song", "Closing Theme"];
  assert.deepEqual(await offered(release(titles)), [["Band", "Record", 3, "flac"]]);
  assert.deepEqual(await offered(release([...titles, "Missing"])), []);
  assert.deepEqual(await offered(release(titles, { artist: "Somebody Else" })), []);
  assert.deepEqual(await offered(release(titles, { lengths: [201_000, 240_000, 183_000] })), []);
  assert.equal((await offered(release(titles), { currentTier: "mp3-320" })).length, 1);
  assert.deepEqual(await offered(release(titles), { currentTier: "flac-standard" }), []);
});

test("a tribute folder isn't offered as the original", () => {
  const tribute = describeFolder({ id: "x", user, path: "Music\\Band\\Record (A Tribute)" },
    { files: ["01 - Song.flac", "02 - Other Song.flac"].map((name) => ({ file: `Music\\Band\\Record (A Tribute)\\${name}`, size: 1 })) });
  assert.equal(planAlbum(tribute, release(["Song", "Other Song"])), null);
  assert.equal(planAlbum(tribute, release(["Song", "Other Song"], { title: "Record (A Tribute)" })).length, 2);
});

test("the shared matcher still keeps movements and repeated titles apart", () => {
  const entries = ["Suite No. 1, BWV 1007: I. Prélude", "Suite No. 3, BWV 1009: I. Prélude"]
    .map((title, i) => ({ title, id: `f${i}` }));
  const matched = matchAlbumPlaylist(entries, [
    { disc: 1, number: 1, title: "Suite For Cello Solo No.3 In C, BWV 1009, Prélude" },
    { disc: 1, number: 2, title: "Suite For Cello Solo No.1 In G, BWV 1007, Prélude" },
  ]);
  assert.deepEqual(matched.tracks.map(({ number, entry }) => [number, entry.id]), [[1, "f1"], [2, "f0"]]);
});

test("a single file downloads through slskd and is moved into Aurral's folder", async (t) => {
  const { folder, dataFolder, calls, transfers, finish, downloads } = await fixture(t);
  const [result] = await source.search({ settings, dataFolder, api, track: { title: "Song" }, upgrade: null });
  const { pending } = await source.download({ settings, dataFolder, api, result, directory: join(folder, "unused") });
  const directory = join(folder, "aurral");
  assert.deepEqual(await source.status({ dataFolder, api, id: pending, directory }), { done: false });
  assert.equal(transfers.size, 1);
  assert.deepEqual(await source.status({ dataFolder, api, id: pending, directory }), { done: false });
  await finish();
  assert.deepEqual(await source.status({ dataFolder, api, id: pending, directory }), { done: true, path: "01 - Song.flac" });
  assert.equal((await readFile(join(directory, "01 - Song.flac"), "utf8")).length, result.data.size);
  await assert.rejects(readdir(join(downloads, "Record (2001) [FLAC]")), { code: "ENOENT" });
  assert.ok(calls.includes("DELETE /api/v0/transfers/downloads/peer/t1?remove=true"));
  await assert.rejects(source.status({ dataFolder, api, id: pending, directory }), /no longer available/);
});

test("an album lists the real folder, downloads only the kept files, and hands over what arrived", async (t) => {
  const { folder, dataFolder, transfers, finish } = await fixture(t);
  const album = release(["Song", "Other Song", "Closing Theme"]);
  const [result] = await source.searchAlbum({ settings, dataFolder, api, album, upgrade: null });
  const { pending } = await source.downloadAlbum({ settings, dataFolder, api, result, album, directory: folder });
  const listed = await source.listFiles({ dataFolder, api, id: pending });
  assert.deepEqual(listed.map(({ path }) => path.split("\\").at(-1)), ["01 - Song.flac", "02 - Other Song.flac", "03 - Closing Theme.flac"]);
  assert.ok(listed.every(({ path, size }) => path.startsWith(folderPath) && size > 0));
  await source.keepFiles({ dataFolder, api, id: pending, paths: [listed[0].path, listed[2].path] });
  const directory = join(folder, "aurral");
  assert.deepEqual(await source.status({ dataFolder, api, id: pending, directory }), { done: false });
  assert.deepEqual([...transfers.values()].map(({ filename }) => filename), [listed[0].path, listed[2].path]);
  await finish("Completed, Succeeded", (name) => name.endsWith("01 - Song.flac"));
  await finish("Completed, Errored", (name) => name.endsWith("03 - Closing Theme.flac"));
  assert.deepEqual(await source.status({ dataFolder, api, id: pending, directory }), { done: true });
  assert.deepEqual(await readdir(join(directory, "Record (2001) [FLAC]")), ["01 - Song.flac"]);
});

test("a download fails when slskd couldn't get any file, and discard cancels queued transfers", async (t) => {
  const { folder, dataFolder, calls, finish } = await fixture(t);
  const [result] = await source.search({ settings, dataFolder, api, track: { title: "Song" }, upgrade: null });
  const directory = join(folder, "aurral");
  const first = (await source.download({ settings, dataFolder, api, result, directory })).pending;
  await source.status({ dataFolder, api, id: first, directory });
  await finish("Completed, Rejected");
  await assert.rejects(source.status({ dataFolder, api, id: first, directory }), /couldn't download the file: Completed, Rejected/);
  const second = (await source.download({ settings, dataFolder, api, result, directory })).pending;
  await source.status({ dataFolder, api, id: second, directory });
  await source.discard({ dataFolder, api, id: second });
  assert.ok(calls.includes("DELETE /api/v0/transfers/downloads/peer/t2?remove=true"));
  await assert.rejects(source.listFiles({ dataFolder, api, id: second }), /no longer available/);
});

test("finished files are found through Aurral's path mappings for slskd", async (t) => {
  const { folder, dataFolder, finish } = await fixture(t, { mapped: true });
  const [result] = await source.search({ settings, dataFolder, api, track: { title: "Song" }, upgrade: null });
  const directory = join(folder, "aurral");
  const { pending } = await source.download({ settings, dataFolder, api, result, directory });
  await source.status({ dataFolder, api, id: pending, directory });
  await finish();
  assert.deepEqual(await source.status({ dataFolder, api, id: pending, directory }), { done: true, path: "01 - Song.flac" });
});

test("Test reports the connection, bad entries, offline peers and ready folders", async (t) => {
  const { dataFolder } = await fixture(t);
  assert.match((await plugin.test({ settings: {}, dataFolder, api })).message, /^Connected to slskd\. Open Manual Search/);
  await assert.rejects(plugin.test({ settings: { folders: "no colon here" }, dataFolder, api }), /username: folder path/);
  assert.equal((await plugin.test({ settings, dataFolder, api })).message, "1 ready: Band – Record (3 audio files)");
  await assert.rejects(plugin.test({ settings, dataFolder, api: null }), /Turn on Aurral API access/);
});

test("an offline peer is reported and retried later, not on every search", async (t) => {
  const { dataFolder, browses } = await fixture(t, { online: false });
  await assert.rejects(plugin.test({ settings, dataFolder, api }), /peer is offline/);
  assert.deepEqual(await source.search({ settings, dataFolder, api, track: { title: "Song" }, upgrade: null }), []);
  assert.equal(browses(), 2);
});

test("a copied path with collapsed spaces or forward slashes still finds the folder by its real name", async (t) => {
  // A real case: the folder name had double spaces, and the copy had one.
  const real = "@@share\\Klassik\\Martha Argerich [lossy AAC]\\Chopin 24 Prelude Op. 28  in C - Konzert fÅr Klavier  - Argerich";
  const { folder, dataFolder, transfers, finish } = await fixture(t, { path: real,
    files: [["01. Chopin 24 Preludes - Agitato.mp4", 40], ["cover.aiff", 10]] });
  const copied = { folders: `${user}: @@share/Klassik\\Martha Argerich [lossy AAC]\\Chopin 24 Prelude Op. 28 in C - Konzert fÅr Klavier - Argerich` };
  assert.equal((await plugin.test({ settings: copied, dataFolder, api })).message,
    "1 ready: Martha Argerich – Chopin 24 Prelude Op. 28 in C - Konzert fÅr Klavier - Argerich (1 audio files)");
  const [result] = await source.search({ settings: copied, dataFolder, api, track: { title: "Chopin 24 Preludes - Agitato" }, upgrade: null });
  assert.equal(result.format, "m4a");
  assert.ok(result.data.file.startsWith(real));
  const directory = join(folder, "aurral");
  const { pending } = await source.download({ settings: copied, dataFolder, api, result, directory });
  await source.status({ dataFolder, api, id: pending, directory });
  assert.equal([...transfers.values()][0].filename, `${real}\\01. Chopin 24 Preludes - Agitato.mp4`);
  await finish();
  assert.deepEqual(await source.status({ dataFolder, api, id: pending, directory }),
    { done: true, path: "01. Chopin 24 Preludes - Agitato.m4a" });
});

test("a saved folder for the track's artist lists all its files when no title matches", async (t) => {
  const { dataFolder } = await fixture(t);
  const find = (track) => source.search({ settings, dataFolder, api, track, upgrade: null })
    .then((results) => results.map(({ title }) => title));
  assert.deepEqual(await find({ title: "Etude in E", artist: "Band", trackNumber: 2 }), ["02. Other Song", "01. Song", "03. Closing Theme"]);
  assert.deepEqual(await find({ title: "Etude in E", artist: "Somebody Else" }), []);
  assert.deepEqual(await find({ title: "Other Song", artist: "Band" }), ["Other Song"]);
});

test("a folder pasted into Manual Search is listed in full instead of the saved folders", async (t) => {
  const { dataFolder, browses } = await fixture(t);
  const find = (track, input) => source.search({ settings: {}, dataFolder, api, track, upgrade: null, input })
    .then((results) => results.map(({ title }) => title));
  // Matching files first, then the rest, whoever the folder credits.
  assert.deepEqual(await find({ title: "Other Song", artist: "Somebody Else" }, `  ${saved}  `),
    ["Other Song", "01. Song", "03. Closing Theme"]);
  assert.deepEqual(await find({ title: "Etude", artist: "Somebody Else", trackNumber: 3 }, saved),
    ["03. Closing Theme", "01. Song", "02. Other Song"]);
  assert.equal(browses(), 1);
  // Without the field, nothing is saved, so nothing is offered.
  assert.deepEqual(await find({ title: "Other Song", artist: "Band" }, undefined), []);
  await assert.rejects(find({ title: "Song" }, "just a path"), /Paste one Soulseek folder/);
  await assert.rejects(find({ title: "Song" }, `${saved}; other: @@x\\Album`), /Paste one Soulseek folder/);
});

test("a pasted folder that can't be read says why", async (t) => {
  const { dataFolder } = await fixture(t, { online: false });
  await assert.rejects(source.search({ settings: {}, dataFolder, api, track: { title: "Song" }, upgrade: null, input: saved }),
    /^Error: peer: /);
});

test("without a title match, the track's number comes first, then shared words, then the closest length", async (t) => {
  const files = [["01 - Agitato.mp4", null], ["04 - Largo.mp4", 120], ["09 - Largo.mp4", null], ["12 - Presto.mp4", null],
    ["20 - Largo.mp4", 95]];
  const { dataFolder } = await fixture(t, { files });
  const order = (track) => source.search({ settings, dataFolder, api, track, upgrade: null })
    .then((results) => results.map(({ data }) => data.file.split("\\").at(-1)));
  assert.deepEqual((await order({ title: "Prélude no. 9 in E major, op. 28: Largo", artist: "Band", trackNumber: 9, durationMs: 94_000 })).slice(0, 4),
    ["09 - Largo.mp4", "20 - Largo.mp4", "04 - Largo.mp4", "01 - Agitato.mp4"]);
  // Listed without a title match, or under a shared title, they show their number.
  const titles = (track) => source.search({ settings, dataFolder, api, track, upgrade: null })
    .then((results) => results.map(({ title }) => title));
  assert.deepEqual((await titles({ title: "Prélude no. 9: Largo", artist: "Band", trackNumber: 9 })).slice(0, 2),
    ["09. Largo", "04. Largo"]);
  assert.deepEqual(await titles({ title: "Largo", artist: "Band" }), ["04. Largo", "09. Largo", "20. Largo"]);
  assert.deepEqual(await titles({ title: "Presto", artist: "Band" }), ["Presto"]);
});

test("a share credits each named person by full name or surname, ignoring accents", () => {
  const argerich = "@@lqegl\\Klassik\\Martha Argerich [lossy AAC]\\Chopin 24 Prelude Op. 28 - Argerich";
  assert.ok(credits(argerich, "Frédéric Chopin"));
  assert.ok(credits(argerich, "Martha Argerich; Frédéric Chopin"));
  assert.ok(credits("Music\\Frederic Chopin\\Nocturnes", "Frédéric Chopin"));
  assert.ok(credits("Music\\Queen\\A Night at the Opera", "Queen"));
  assert.ok(credits("Music\\PinkFloyd\\Animals", "Pink Floyd"));
  assert.ok(!credits("Music\\Queensryche\\Empire", "Queen"));
  assert.ok(!credits("Music\\PinkFloydTribute\\Animals", "Pink Floyd"));
  assert.ok(!credits("Music\\Lang Lang\\Chopin", "Martha Argerich"));
});

test("a folder that isn't in the share says so", async (t) => {
  const { dataFolder } = await fixture(t);
  await assert.rejects(plugin.test({ settings: { folders: `${user}: @@share\\Not here` }, dataFolder, api }),
    /peer doesn't share that folder\. Copy its path from slskd again\./);
});
