# Changelog

## 0.2.0

Paste a folder straight into Manual Search.

- Manual Search shows a **Soulseek folder** field for slskd Manual Import. Paste `username: folder path` and the folder's files are listed, matching ones first, without saving it.
- **Soulseek folders** is now optional. Saved folders still feed automatic searches, whole albums and upgrades.
- The field needs an Aurral version that includes lklynet/aurral#2757 (after 3.3.1). Older versions ignore it, and saved folders work as before.

## 0.1.0

First release. Save Soulseek folders, copied from slskd, and Aurral can fill missing tracks, whole albums and quality upgrades from them through your slskd.

- Uses Aurral's own slskd connection and path mappings, so there's nothing else to set up.
- Manual Search lists the matching files from your saved folders, best match first. Folders with sparse names are listed in full, with the track's own number first and look-alike files numbered.
- Albums are offered only when every track matches by title, the folder names the same artist, it isn't a tribute or cover, and the lengths fit. Aurral then downloads only the tracks it needs.
- Quality upgrades are offered only when a file is better than your copy.
- Handles copied paths that lost repeated spaces, MP4 audio, and file names with the track number in the middle.

## 0.1.0-beta.6

- Reads file names that put the track number in the middle, like "Norah Jones - Come Away With Me - 01 - Don't Know Why.flac", a common Soulseek layout. Before, only names starting with the number were understood, so such folders matched only a few tracks.

## 0.1.0-beta.5

- Manual Search shows a file's track number ("20. Chopin 24 Preludes - Largo") when its folder's files are listed because no title matched, or when several files share a title, so they can be told apart. Aurral still matches the title without the number.

## 0.1.0-beta.4

- When no title matches and a folder's files are all listed, the file at the track's own number comes first, then files that share the title's words (all the "Largo" movements for a Largo), then the closest length when the peer reports it, then folder order.

## 0.1.0-beta.3

- A folder now credits each person named on a track separately, by full name or surname and ignoring accents. A track credited to "Frédéric Chopin", or to "Martha Argerich; Frédéric Chopin", now finds a saved folder whose path says "Chopin" or "Argerich". Before, Manual Search found nothing for tracks credited to a composer.
- Fixed a folder named "Queensryche" counting as crediting "Queen".

## 0.1.0-beta.2

- Finds a saved folder even when the copied path differs from the real name in repeated spaces, slash direction or capitals. Web pages show a run of spaces as one, so copied paths often lose them, and the peer then never answers. The plugin browses the user's share and uses the folder's exact name.
- Offers only the formats Aurral imports. MP4 audio files are offered as M4A and renamed when they're handed over.
- A saved folder that names the track's artist lists all its files in Manual Search when none of their titles match, so folders with sparse names like "01. Agitato" can still be picked.
- Guesses a folder's artist from its parent folder unless that's a container like "Music" or "FLAC".
- Clearer errors for offline peers and folders that aren't shared.

## 0.1.0-beta.1

First beta.

- Save Soulseek folders as `username: folder path`. The plugin uses Aurral's slskd connection, so there's nothing else to set up.
- Manual Search on a missing track lists the matching files from your saved folders, best match first.
- When Aurral looks for a whole album, the plugin offers a saved folder that matches every track by title, names the same artist, isn't a tribute or cover, and fits Aurral's length check. Aurral then downloads only the tracks it's missing.
- Offers better copies for quality upgrades, such as FLAC for a 320 kbps MP3.
- Downloads go through your slskd and are moved into Aurral's folder; finished transfers are cleared from slskd.
