import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ResponseExtractor, resolveChromeExecutable } from '@anti-studio-bridge/browser';

const executablePath = resolveChromeExecutable() ?? undefined;

describe('P1.1 Lossless Copy-as-Markdown clipboard spy extraction', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
  });

  it('captures lossless markdown via navigator.clipboard.writeText on direct Copy-as-Markdown button', async () => {
    const page = await browser.newPage();
    try {
      const expectedMarkdown = [
        '# Patch',
        '',
        '```diff',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,1 +1,1 @@',
        '-export const x = 1;',
        '+export const x = 2;',
        '```',
      ].join('\n');

      await page.setContent(`
        <html>
          <body>
            <ms-chat-turn data-turn-role="model">
              <div class="answer">
                <h1>Patch</h1>
                <ms-code-block>
                  <div class="toolbar">diff<button aria-label="Copy">Copy code</button></div>
                  <pre>--- a/src/a.ts\n+++ b/src/a.ts</pre>
                </ms-code-block>
              </div>
              <div class="turn-actions">
                <button id="copy-md" aria-label="Copy as markdown">Copy as markdown</button>
              </div>
            </ms-chat-turn>
            <script>
              const md = ${JSON.stringify(expectedMarkdown)};
              document.getElementById('copy-md').addEventListener('click', () => {
                navigator.clipboard.writeText(md);
              });
            </script>
          </body>
        </html>
      `);

      const extractor = new ResponseExtractor();
      const result = await extractor.waitForCompletionAndExtract(page, 0, 5_000);

      expect(result.extractionSource).toBe('clipboard_markdown');
      expect(result.responseText).toBe(expectedMarkdown);
    } finally {
      await page.close();
    }
  }, 15_000);

  it('captures lossless markdown via turn overflow menu and document.execCommand("copy") fallback', async () => {
    const page = await browser.newPage();
    try {
      const expectedMarkdown = '## Findings\n\n- **Critical**: Avoid raw innerText scraping.';

      await page.setContent(`
        <html>
          <body>
            <ms-chat-turn data-turn-role="model">
              <div class="answer">Findings: Avoid raw innerText scraping.</div>
              <button id="more-btn" aria-label="Open options">more_vert</button>
            </ms-chat-turn>
            <div id="menu" role="menu" style="display:none">
              <button id="menu-copy-md" role="menuitem">Copy as markdown</button>
            </div>
            <script>
              const md = ${JSON.stringify(expectedMarkdown)};
              document.getElementById('more-btn').addEventListener('click', () => {
                document.getElementById('menu').style.display = 'block';
              });
              document.getElementById('menu-copy-md').addEventListener('click', () => {
                const ta = document.createElement('textarea');
                ta.value = md;
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                document.execCommand('copy');
                ta.remove();
                document.getElementById('menu').style.display = 'none';
              });
            </script>
          </body>
        </html>
      `);

      const extractor = new ResponseExtractor();
      const result = await extractor.waitForCompletionAndExtract(page, 0, 5_000);

      expect(result.extractionSource).toBe('clipboard_markdown');
      expect(result.responseText).toBe(expectedMarkdown);
    } finally {
      await page.close();
    }
  }, 15_000);

  it('ignores code-block Copy buttons and transparently falls back to DOM extraction', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`
        <html>
          <body>
            <ms-chat-turn data-turn-role="model">
              <p>Explanation before snippet.</p>
              <ms-code-block>
                <button id="code-copy" aria-label="Copy">Copy code</button>
                <pre>const onlySnippet = true;</pre>
              </ms-code-block>
              <p>Explanation after snippet.</p>
            </ms-chat-turn>
            <script>
              document.getElementById('code-copy').addEventListener('click', () => {
                navigator.clipboard.writeText('const onlySnippet = true;');
              });
            </script>
          </body>
        </html>
      `);

      const extractor = new ResponseExtractor();
      const result = await extractor.waitForCompletionAndExtract(page, 0, 5_000);

      expect(result.extractionSource).toBe('dom_fallback');
      expect(result.responseText).toContain('Explanation before snippet.');
      expect(result.responseText).toContain('Explanation after snippet.');
    } finally {
      await page.close();
    }
  }, 15_000);

  it('falls back to DOM cleanly when Copy button writes nothing or writes a truncated fragment', async () => {
    const page = await browser.newPage();
    try {
      const longDomAnswer =
        'Detailed architectural analysis covering module boundaries, failure modes, caching trade-offs, and safe patch verification across packages.';

      // Case 1: Copy button triggers no clipboard write -> short timeout -> dom_fallback
      await page.setContent(`
        <html>
          <body>
            <ms-chat-turn data-turn-role="model">
              <div>${longDomAnswer}</div>
              <button id="broken-copy" aria-label="Copy as markdown">Copy as markdown</button>
            </ms-chat-turn>
          </body>
        </html>
      `);

      const extractor = new ResponseExtractor();
      const timedOutCopy = await extractor.tryExtractTurnViaClipboard(page, 0, longDomAnswer, 200);
      expect(timedOutCopy).toBeNull();

      // Case 2: Copy button writes suspiciously tiny fragment (<25% of DOM text) -> rejected -> dom_fallback
      await page.setContent(`
        <html>
          <body>
            <ms-chat-turn data-turn-role="model">
              <div>${longDomAnswer}</div>
              <button id="tiny-copy" aria-label="Copy as markdown">Copy as markdown</button>
            </ms-chat-turn>
            <script>
              document.getElementById('tiny-copy').addEventListener('click', () => {
                navigator.clipboard.writeText('tiny');
              });
            </script>
          </body>
        </html>
      `);

      const fullResult = await extractor.waitForCompletionAndExtract(page, 0, 5_000);
      expect(fullResult.extractionSource).toBe('dom_fallback');
      expect(fullResult.responseText).toBe(longDomAnswer);
    } finally {
      await page.close();
    }
  }, 15_000);
});
