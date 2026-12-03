# slskd Manual Import for Aurral

Hand Aurral Soulseek folders you found yourself in slskd. The plugin adds them as a download source, downloads through your slskd, and Aurral checks, tags and files the audio as usual. Useful when Aurral's own search can't find a folder (different spelling, another script, inside a compilation).

## Install

Requires Aurral 3.2.0+ with slskd connected in Aurral's download settings.

1. In **Settings → Plugins**, install from `https://github.com/Collin12-bit/aurral-slskd-manual-import`.
2. Open **slskd Manual Import**, turn it on, and allow its **Download source** and **Aurral API** capabilities.
3. In slskd, find the folder you want and copy the username and folder path.
4. Paste into **Soulseek folders** as `username: folder path`, e.g. `someuser: @@abcde\Music\Artist\Album (2001)`. Separate up to 25 folders with semicolons.
5. Click **Test** to check each folder can be read.

The peer must be online. If the path doesn't match exactly, the plugin browses the user's share to find it (around 20 seconds the first time). Listings are cached for a day; unreadable folders are retried after 15 minutes.

## Usage

- **Missing tracks:** in **Wanted → Missing**, open **Manual Search**, choose **slskd Manual Import**, and pick a file. Best matches (by title, length or track number) come first.
- **Whole albums:** save the album's folder, then add the album or click **Search all**. The folder is offered as an album when every track matches by title, the artist matches, and lengths agree within 1.5 seconds. Otherwise tracks are matched one by one. For multi-disc albums, save each disc's folder.
- **Upgrades:** only files of a higher quality tier than yours are offered (e.g. FLAC for a 320 kbps MP3).
- **Automatic searches:** Aurral also searches the plugin on its own. Set **Priority** under **Advanced** to control the order; a lower number goes first.

Supported formats: FLAC, MP3, M4A/MP4, AAC, OGG, Opus, WAV, ALAC, APE and WMA.

Finished files are moved from slskd's downloads folder (through Aurral's slskd path mappings) into the folder Aurral expects, and finished transfers are cleared from slskd.

## License

[MIT](LICENSE)
