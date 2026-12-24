# Changelog

Each section becomes the GitHub Release notes for that version. Plugin Hub
offers the update; your token and settings stay.

## 1.1.5

- The card and README no longer ask you to restart the reader after you
  change progress and archiving, set up the converter or update the plugin.
  The reader picks up these changes when you leave File Transfer.

## 1.1.4

- Each article shows its reading time under the title, after the author and
  site, such as "12 min read". Redeploy your converter to get this for
  articles downloaded through it.
- Articles archived or deleted in Instapaper can now be moved to `/read/`
  instead of deleted. The card's checkbox is now a choice: keep them, delete
  them, or move them to `/read/`. Your current setting stays.

## 1.1.3

- Sync finds articles the reader moved to `/read/` (**Move finished books to
  read folder**): it no longer downloads them again, and deletes them once
  they are archived in Instapaper (thanks, dividemeby0).
- The card warns when the plugin's folder name is too long for the reader's
  events, which turns off reading progress and archiving. This happens when
  the plugin is copied by hand into a folder named
  `instapaper.crosspoint-plugin`; name the folder `instapaper`.

## 1.1.2

- Without the converter, downloading on the reader can only fail with
  "Download failed". The reader now says why: Home, Archive and Liked show a
  notice that downloading on the reader needs the converter, the plugin's
  description says so, and your folders are listed only with the converter.
  Open the reader's web **Plugins** page once after updating to apply this.
- When a converter with the `ALLOWED_TOKEN` secret refuses your token, Sync
  now says so, instead of "Instapaper refused: not allowed".
- The converter can refuse other people's tokens: set the optional
  `ALLOWED_TOKEN` secret to your access token (thanks, gmcz). Redeploy your
  converter to get this.

## 1.1.1

Needs CrossPoint firmware 2.0.0 or newer.

- Plugin Hub no longer offers the plugin on firmware older than 2.0.0, where
  downloads and the folder list do not work.
- The setup steps point to the reader's web **Plugins** page, where the
  card now lives (**Settings** on older firmware).

## 1.1.0

Needs CrossPoint firmware from 30 October 2026 or newer (newer than
2.0.0rc). Firmware from 27 October on works without the folders and
last-page archiving below.

- The reader lists your own folders after Home, Archive and Liked, also
  without the converter. The reader gets them from Instapaper with the token
  in a header; the converter's `/lists` address, which carried the token in
  the URL, is gone.
- Leaving an article on its last page archives it. New articles no longer
  end with an "End of article" page; older ones still archive from that page.
  Update your converter for this (`npm run deploy`, or redeploy it from the
  Cloudflare dashboard).
- With progress and archiving on, putting the reader to sleep in an
  Instapaper article sends its progress (and archives it if you finished it)
  right away, instead of on the next Wi-Fi connection.
- Only Instapaper articles queue progress events; sleeping in other books
  never turns on Wi-Fi.
- Articles fetched on the reader use the title Instapaper lists, like
  articles from Sync now.

## 1.0.3

- Plugin Hub shows a details page for the plugin before you install it.
- The converter can be deployed with a Deploy to Cloudflare button, with no
  command line needed.
- Author names no longer end with a publication date stuck to them.

## 1.0.2

- The plugin's JavaScript is minified: about 31 KB instead of 62 KB on the SD
  card, so the reader's Settings page and Plugin Hub installs load faster. The
  readable source is in `src/`.

## 1.0.1

- The reader's Settings page loads faster: the EPUB builder is loaded on the
  first sync instead of every time the page opens.
- The README installed on the SD card is now a short summary that links to the
  full guide.

## 1.0.0

First release.

- Sync saved Instapaper articles to the reader as EPUB from its web Settings
  page.
- Optional Cloudflare Worker converter, deployed to your own account: images
  and covers sized for the reader, browsing your folders and downloading on the
  reader itself, reading progress sync, and archiving articles you finish.
- Send highlights made on the reader to Instapaper.
