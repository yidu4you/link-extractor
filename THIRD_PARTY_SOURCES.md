# Third-party source references

The application source is available at https://github.com/yidu4you/link-extractor. Its MIT license does not replace the licenses of bundled components. The references below identify upstream sources and binary build inputs; they are not a claim that those projects endorse this app.

## JavaScript runtime packages

Exact installed versions, upstream repositories, and original license text are recorded in THIRD_PARTY_NOTICES.txt. package-lock.json records the corresponding npm archives and integrity hashes. Source for these MIT packages is included in those npm archives and is available in their listed upstream repositories.

## Electron / Chromium / Node.js

- Electron 45.5.0 source: https://github.com/electron/electron/tree/v45.5.0
- Source archive: https://github.com/electron/electron/archive/refs/tags/v45.5.0.tar.gz
- Exact Chromium / Node revisions and source locations: https://github.com/electron/electron/blob/v45.5.0/DEPS
- Build instructions: https://github.com/electron/electron/blob/v45.5.0/docs/development/build-instructions-gn.md
- LICENSE.electron.txt and LICENSES.chromium.html shipped with Electron are preserved. The latter contains component-specific terms, including FFmpeg and other third-party libraries. Follow the pinned DEPS revisions to locate their matching upstream source rather than substituting an unrelated latest version.

Electron binaries and shared libraries are redistributed without modifications; no app term restricts rights granted for those libraries by their own licenses. Consult their component-specific notices for source, relinking, and other obligations.

## Portable executable wrapper

- Builder inputs: electron-builder 26.18.0, recorded in package-lock.json. https://github.com/electron-userland/electron-builder/tree/v26.18.0
- NSIS compiler bundle 3.0.4.1: https://github.com/electron-userland/electron-builder-binaries/releases/tag/nsis-3.0.4.1
- NSIS resource bundle 3.4.1: https://github.com/electron-userland/electron-builder-binaries/releases/tag/nsis-resources-3.4.1
- NSIS source and build material: https://nsis.sourceforge.io/Development_Files
- Nsis7z plugin source: https://nsis.sourceforge.io/Nsis7z_plug-in (19.00 download, including the plugin sources); the distributed plugin reports version 19.00.0.0, copyright Igor Pavlov, Nik Medved, Marek Mizanin, Stuart Welch.
- 7-Zip source downloads: https://www.7-zip.org/download.html ; plugin 19.00 should be matched to its corresponding source, not the version of the separate archive creation tool.
- Original NSIS COPYING, 7-Zip license summary, and LGPL 2.1 text are retained in third-party-licenses/. The compression executable used during builds is a development tool; it is not itself bundled as an app feature. The portable wrapper does contain extraction components with their own licenses.

The wrapper is generated using upstream tools without modifications to their binaries. These references are provided so that redistribution conditions can be evaluated for the actual components. They do not substitute for a required corresponding-source delivery or other obligation where a component's license requires one.
