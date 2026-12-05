# Shirabe Reader

Read Japanese across the web with offline dictionary lookup, furigana, and vocabulary mining for [Shirabe](https://shirabe.org).

Shirabe Reader supports Firefox and Chromium browsers from one source tree. Hover lookup works offline and without an account once a dictionary pack is installed. Connect a Shirabe account and Reader marks the words on each page with furigana and what you know, using Shirabe's parser while you are online. Saving words requires Pro.

The Reader works with ordinary pages, YouTube and Netflix subtitles, asbplayer, and Mokuro OCR text.

## Build and install

Use Node 24 or newer.

```sh
npm ci
npm run build:firefox
npm run build:chrome
```

In Firefox, open `about:debugging#/runtime/this-firefox`, select **Load Temporary Add-on**, and choose `dist/firefox/manifest.json`.

In Chrome or Brave, open the extensions page, enable **Developer mode**, select **Load unpacked**, and choose `dist/chrome`.

Open the toolbar popup, select **Dictionary**, and install the dictionary. You can then hover Japanese words without a network connection. Connect your account there to have pages marked with furigana and your study state.

## Develop

Start the Shirabe backend separately. Reader has its own `parcela.yaml` and starts only the extension watcher:

```sh
parcela up --detach
```

The first start installs npm dependencies if `node_modules` is absent. The default backend is `https://shirabe.localhost`. To select a different web checkout, pass its URL explicitly:

```sh
SHIRABE_API_URL="$(parcela -C ../shirabe url)" parcela up --detach
```

Use the path to the desired Shirabe worktree in place of `../shirabe`. When changing the backend of a running Reader environment, use `restart --detach` instead of `up --detach`. Keep the same `SHIRABE_API_URL` on later restarts if you use a non-default backend.

Load this checkout's `dist/chrome` once as an unpacked extension. Parcela allocates a reload port for this checkout. Its HTTPS URL exposes `/build.json` for watcher health, not the Rails API or an extension web page.

Later saves rebuild scripts and static assets, then publish a build stamp so the extension can reload itself. Refresh an open page to load its new content script. The watcher does not start the backend, jobs, an SDK watcher, or your browser.

Inspect and stop Reader independently:

```sh
parcela logs reader
parcela down
```

Without Parcela, run `npm run watch:chrome`. The standalone watcher uses reload port 4188. To select another backend:

```sh
npm run watch:chrome -- --api=https://shirabe.org
```

Run only one watcher per checkout. While a watcher is running, use `npm run verify:build:chrome` or `npm run verify:build:firefox` for separate one-shot builds. Regular builds overwrite `dist/<browser>`.

### Work on the SDK

The API client and word card come from the public [Shirabe SDK](https://github.com/lostcoords/shirabe-sdk). To test local SDK changes:

```sh
npm run sdk:link
```

The default checkout is `../shirabe-sdk`. Pass another checkout after `--` if needed. This builds and links both packages without changing the Reader manifest or lockfile. Run `parcela up --detach` from the SDK checkout with a Parcela build that supports watcher-only environments, or run `npm run watch` there directly, to rebuild after edits. The Reader watcher picks up those rebuilt modules. Run `npm ci` to restore published packages.

## Verify

```sh
npm run check
npm test
npm run build:firefox
npm run build:chrome
npm run lint:firefox
```

The ranking suites run against a committed slice of the real dictionary pack. To run against a full pack instead, set `SHIRABE_PACK` to the absolute path of its `.ndjson.gz` file. A test that needs a text the slice was not cut for names it; recut the slice with `npm run fixture-pack -- <full pack> <text>`.

For the installed Chromium checks:

```sh
npx playwright install chromium
npm run verify:installed:chrome
```

Shirabe's tokenizer is the only one that cuts page text into words: page marks, study colours and furigana come from `/api/v1/parse`. This extension never segments a page. Its hover lookup takes the longest dictionary word at the pointer, the way Yomitan does, and deinflects it with the language tables in `src/common/resources/`, which Shirabe writes from its daidai (`bin/reader export-resources` in Shirabe). A word Shirabe marked opens the entry Shirabe named for it.

The Firefox install check (`npm run verify:install:firefox -- <pack dir>`) compares offline lookups with the website's search through Shirabe's `script/export_search_parity.rb`, found at `SHIRABE_PATH` (default `../shirabe`).

## Release

Follow [the browser-store checklist](STORE_RELEASE.md). Set `POSTHOG_PROJECT_TOKEN` before building production packages. CI reads this public write-only project token from the repository variable of that name.

```sh
npm run package:firefox
npm run package:chrome
```

Upload the corresponding zip from `artifacts/<browser>/`. [Store listing copy](STORE_LISTING.md) contains descriptions and permission explanations. Publish the matching source tag for each distributed version.

## License

[GPL-3.0](LICENSE). [NOTICE](NOTICE) lists Yomitan and daidai attribution, and the sources and CC BY-SA 4.0 licence of the dictionary slice under `test/fixtures`. Downloaded dictionary packs carry their own licenses, separately from the extension.

The portable dictionary pack writer lives in [`tools/pack-builder`](tools/pack-builder). Rails supplies authorized dictionary records; this library owns Reader’s offline archive format.
