# slskd Manual Import for Aurral

Fill missing tracks, whole albums or quality upgrades from Soulseek folders you choose. The plugin adds the folders you save to Aurral's download sources and downloads them through your slskd, and Aurral checks, tags and files the audio like it does for any other source.

In Manual Search, Aurral builds the Soulseek search itself, so a folder you found by hand in slskd (spelled differently, in another script, or inside a compilation) can't be picked there. This plugin lets you hand Aurral that folder.

## Install

You need Aurral 3.2.0 or later with slskd connected in Aurral's download settings. The plugin uses that connection, so there's nothing else to set up.

1. In **Settings → Plugins**, install from `https://github.com/Collin12-bit/aurral-slskd-manual-import`.
2. Open **slskd Manual Import**, turn it on, and allow its **Download source** and **Aurral API** capabilities. API access lets it read your slskd address, key and path mappings from Aurral.
3. In slskd, search for the music and find the folder you want. Copy the username and the folder path from the result.
4. Paste it into **Soulseek folders** as `username: folder path`, for example `someuser: @@abcde\Music\Artist\Album (2001)`. Separate several folders with semicolons, up to 25.
5. Click **Test** to check that each folder can be read.

The peer has to be online and sharing the folder. If the path you copied doesn't match the folder's real name exactly (slskd's web page shows repeated spaces as one), the plugin browses the user's share to find it, which can take 20 seconds or so the first time. Listings are kept for a day, and a folder that can't be read is retried after 15 minutes.

## Fill a missing track

In **Wanted → Missing**, open **Manual Search** on the track, choose **slskd Manual Import**, and pick a file. The list shows the files from your saved folders that could be the track, best match first: a matching title (and length, when the peer reports it), or the file at the track's own number in a folder for the same album. When no title matches but the folder names the track's artist, all its files are listed, so you can still pick from folders with sparse names: the file at the track's own number first, then files that share words with the title (such as the other "Largo" movements), then the closest length when the peer reports it. Those files, and files that share a title, show their track number, like "20. Largo".

The plugin offers the formats Aurral imports: FLAC, MP3, M4A, AAC, OGG, Opus, WAV, ALAC, APE and WMA. MP4 audio is offered as M4A.

## Fill a whole album

Save the album's folder, then add the album in Aurral, or click **Search all** in **Wanted → Missing**. Aurral asks album sources for the whole release before it searches track by track, and the plugin offers the folder when:

- **Every track matches a file by title.** The matcher allows for spelling differences and composer prefixes, and keeps classical catalog numbers and movements apart.
- **The folder names the same artist,** and isn't marked as a tribute, cover or karaoke version.
- **Every track is within 1.5 seconds of the release's length,** when the peer reports lengths.

The plugin lists the folder's real files, so Aurral judges it as it would a Soulseek search result, and only the tracks it's missing are downloaded. Otherwise the folder isn't offered, and Aurral searches for each track on its own, where the plugin offers the matching files. A multi-disc album split into disc folders is offered track by track; save each disc's folder.

## Upgrades

Aurral also asks the plugin for better copies of tracks you already have. It offers only files of a higher quality tier than yours, such as FLAC for a 320 kbps MP3, and Aurral checks every file before it replaces anything. When several tracks of one album are upgraded together, Aurral asks for them as an album, and the plugin downloads only the files it picks.

## Automatic searches

Aurral also searches this plugin automatically, and its matcher decides whether a file fits. Sources with a lower **Priority** number, under **Advanced** on the plugin's page, are asked first.

Aurral can also fetch the same track through its own slskd source while the plugin's download is still running, and it keeps whichever copy arrives first. The plugin's copy is then left unused. That's Aurral's choice, not an error; give the plugin a lower Priority number than slskd if you'd rather it go first.

## How downloads work

The plugin queues the files in your slskd, follows them until they finish, and moves each finished file from slskd's downloads folder into the folder Aurral gave it. It finds that folder the way Aurral does for its own slskd downloads: slskd's downloads path, through Aurral's path mappings for slskd. Finished transfers are removed from slskd's list, and failed files are left for Aurral to search for elsewhere.

## License

[MIT](LICENSE)

## AI disclosure

AI tools helped write, review and document this plugin. Automated tests cover the main workflows with fixtures. On a live Aurral and slskd with real Soulseek peers, Manual Search imports, album listings, partial album downloads and quality upgrades (YouTube AAC to FLAC) were tested end to end. Behavior can vary with your versions of Aurral, slskd and the peers' Soulseek clients.
