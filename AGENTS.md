# Shirabe Reader

Shirabe Reader is the GPL-3.0 browser extension for Shirabe. Source lives here. The Rails backend lives in `lostcoords/shirabe`; API and card packages live in `lostcoords/shirabe-sdk`.

Use Jujutsu when `.jj/` exists. Use dav-mode only when the user explicitly requests it. Preserve other agents' work.

## Commands

- `npm ci` installs pinned dependencies.
- `npm run check` checks browser source and test types.
- `npm test` runs the Node suites and watcher checks in parallel.
- `npm run build:firefox` and `npm run build:chrome` build production packages.
- `npm run watch:chrome` watches source without launching or controlling a browser.
- `npm run verify:installed:chrome` runs the installed-extension harness in headless Chromium.
- `npm run package:firefox` and `npm run package:chrome` verify and package production output. Set `POSTHOG_PROJECT_TOKEN` for production packaging.

## Boundaries

Consume released `@shirabe-org/api` and `@shirabe-org/card` packages. `npm run sdk:link` temporarily links a sibling SDK for local work; `npm ci` restores registry packages.

Shirabe's tokenizer (`app/models/tokenizer.rb`) is the single source of truth for cutting text into words. Reader never segments a page: marks, study state, furigana and word wrapping come from `/api/v1/parse`, only for a signed-in reader who shares page text. Hover lookup is Yomitan-style, the longest dictionary match from the caret plus deinflection, and needs no account. Do not add a local segmenter, merge rules or a parity corpus back.

The language tables in `src/common/resources/` (deinflection transforms, irregular forms, inflection labels, romaji) and `test/fixtures/irregular-parity.json` are copies Shirabe writes from the daidai it runs, so hover deinflects the way search does. Refresh them after a daidai release with `bin/reader export-resources <this checkout>` in Shirabe, then `ruby script/deinflection-parity.rb <that daidai checkout>` for `test/fixtures/deinflection-parity.json.gz`, and commit them here; nothing checks that they are current. A deinflection fix belongs in daidai; a fix to how page text is cut belongs in Shirabe's tokenizer.

Ranking suites run against a committed slice of the real dictionary pack. Set `SHIRABE_PACK` to a full pack's absolute path to run against it instead; `npm run fixture-pack -- <full pack> [text…]` recuts the slice.

## Shared desktop

Prefer APIs, CLIs, and headless tests. Do not activate native apps or send system-wide input without explicit permission. Preserve the user's clipboard and do not play test audio. Use the configured browser skill for visible browser work and stay in its owned session.

`tools/pack-builder` owns the Ruby offline pack writer. Run its standalone tests with `BUNDLE_GEMFILE=tools/pack-builder/Gemfile bundle exec ruby -Itools/pack-builder/lib tools/pack-builder/test/builder_test.rb`. Rails owns source queries and permissions; this library must not import Rails or ActiveRecord.
