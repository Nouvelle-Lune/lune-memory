# Third-party notices

Some files of `@lune_99/lune-memory` are adapted from the Pi coding agent
(`@earendil-works/pi-coding-agent`, https://github.com/earendil-works/pi), which is
licensed under the MIT License. The adapted code reads and checks `models.json`, resolves its
values and builds the providers of custom endpoints, so lune-memory reads the same file format
as Pi.

| File                                     | Adapted from                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| `src/dreaming/providers/models-json.ts`  | `src/core/model-config.ts`, `src/core/pi-ai-schemas.ts`, `src/utils/json.ts` |
| `src/dreaming/providers/config-value.ts` | `src/core/resolve-config-value.ts`                                           |
| `src/dreaming/providers/compose.ts`      | `src/core/provider-composer.ts`                                              |

The license of the upstream repository follows.

---

MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

The published web console bundle `dist/ui/vendor/d3-force.js` bundles `d3-force` and its
dependencies (`d3-dispatch`, `d3-quadtree`, `d3-timer`, https://d3js.org/d3-force), which are
licensed under the ISC License.

ISC License

Copyright 2010-2026 Mike Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
