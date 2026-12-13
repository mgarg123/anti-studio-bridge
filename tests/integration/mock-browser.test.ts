import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';
import {
  AiStudioClient,
  AiStudioModelManager,
  AiStudioNavigator,
  AiStudioSettingsManager,
  BrowserSessionManager,
  PromptSubmitter,
  ResponseExtractor,
  resolveChromeExecutable,
} from '@anti-studio-bridge/browser';

const fixturePath = path.resolve(process.cwd(), 'tests/fixtures/mock-aistudio.html');
const executablePath = resolveChromeExecutable() ?? undefined;

describe('browser automation against mock AI Studio fixture', () => {
  it('discovers models, applies settings, submits prompt, and extracts response', async () => {
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.goto(`file://${fixturePath}`);

      const navigator = new AiStudioNavigator();
      const navState = await navigator.inspectState(page);
      expect(navState.authState).toBe('authenticated');
      expect(navState.pageState).toBe('playground_ready');

      const modelManager = new AiStudioModelManager();
      const models = await modelManager.discoverModels(page);
      expect(models.map((m) => m.name)).toEqual(['Model Alpha', 'Model Beta', 'Model Gamma']);

      const settingsManager = new AiStudioSettingsManager();
      const levels = await settingsManager.discoverThinkingLevels(page);
      expect(levels).toEqual(['Low', 'Medium', 'High']);

      const discovered = await settingsManager.discoverRunSettings(page, 'Model Alpha');
      expect(discovered.tools.googleSearchGrounding.available).toBe(true);
      expect(discovered.advanced.maxOutputTokens.current).toBe(65536);
      expect(discovered.advanced.mediaResolution.options).toEqual([
        'Default',
        'Low',
        'Medium',
        'High',
      ]);
      expect(discovered.advanced.temperature.available).toBe(false);

      // Unsupported thinking level must fail explicitly without silent fallback
      await expect(
        settingsManager.applyThinkingLevel(page, 'Extra High'),
      ).rejects.toThrowError(AntiStudioBridgeError);

      // Unsupported advanced setting (temperature) must fail explicitly without silent fallback
      await expect(
        settingsManager.applyAdvancedSettings(page, { temperature: 0.5 }),
      ).rejects.toThrowError(AntiStudioBridgeError);

      const client = new AiStudioClient({ profileDir: '/tmp/unused' });
      let generatingObserved = false;
      const result = await client.executeOnPage(
        page,
        {
          taskId: 'task_mock_1',
          promptText: 'Hello mock AIStudio',
          requestedModel: 'Model Beta',
          thinkingLevel: 'High',
          systemInstructions: 'Be concise.',
          tools: { googleSearchGrounding: true, codeExecution: true },
          advanced: { mediaResolution: 'Low', maxOutputTokens: 8192 },
          timeoutMs: 10_000,
        },
        Date.now(),
        () => {
          generatingObserved = true;
        },
      );

      expect(generatingObserved).toBe(true);
      expect(result.modelUsed).toBe('Model Beta');
      expect(result.thinkingLevel).toBe('High');
      expect(result.appliedSettings.toolsApplied).toEqual({
        googleSearchGrounding: true,
        codeExecution: true,
      });
      expect(result.appliedSettings.advancedApplied.mediaResolution).toBe('Low');
      expect(result.appliedSettings.advancedApplied.maxOutputTokens).toBe(8192);
      expect(result.thinkingText).toContain('Thinking at High for Model Beta');
      expect(result.responseText).toContain('Mock response from Model Beta (sys=yes): Hello mock AIStudio');
    } finally {
      await browser.close();
    }
  }, 30_000);

  it('detects login_required and challenge_required states safely', async () => {
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      const navigator = new AiStudioNavigator();

      await page.setContent('<html><body><button>Sign in</button></body></html>');
      const loginState = await navigator.inspectState(page);
      expect(loginState.authState).toBe('login_required');

      await page.setContent(
        '<html><body><p>Please verify you are human before continuing.</p></body></html>',
      );
      const challengeState = await navigator.inspectState(page);
      expect(challengeState.authState).toBe('challenge_required');
    } finally {
      await browser.close();
    }
  }, 20_000);

  it('cancels in-flight execution when AbortSignal triggers', async () => {
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.goto(`file://${fixturePath}`);

      const client = new AiStudioClient({ profileDir: '/tmp/unused' });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);

      await expect(
        client.executeOnPage(page, {
          taskId: 'task_cancel_1',
          promptText: 'Cancel me',
          requestedModel: null,
          thinkingLevel: null,
          systemInstructions: null,
          signal: controller.signal,
          timeoutMs: 5000,
        }),
      ).rejects.toThrowError(AntiStudioBridgeError);
    } finally {
      await browser.close();
    }
  }, 20_000);

  it('rejects launching a persistent Chrome profile locked by a live SingletonLock PID', async () => {
    const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-lock-test-'));
    try {
      fs.symlinkSync(`${os.hostname()}-999999`, path.join(tmpProfile, 'SingletonLock'));
      // Fake lock for another live PID (parent pid or pid 1 is alive, while 999999 would not be unless unlucky; use process.ppid)
      fs.unlinkSync(path.join(tmpProfile, 'SingletonLock'));
      const livePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
      fs.symlinkSync(`${os.hostname()}-${livePid}`, path.join(tmpProfile, 'SingletonLock'));

      const session = new BrowserSessionManager({
        profileDir: tmpProfile,
        headless: true,
        lockWaitTimeoutMs: 200,
      });
      await expect(session.launch()).rejects.toMatchObject({
        code: 'BROWSER_NOT_AVAILABLE',
      });
    } finally {
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    }
  });

  it('injects large prompts (>8000 chars) rapidly without fill timeout or truncation', async () => {
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.goto(`file://${fixturePath}`);

      const largePrompt = 'A'.repeat(120_000);
      const submitter = new PromptSubmitter();
      const ctx = await submitter.submitPrompt(page, largePrompt);
      expect(ctx.previousTurnCount).toBe(0);

      const valueLength = await page
        .locator('#prompt-input')
        .evaluate((el) => (el as HTMLTextAreaElement).value.length);
      expect(valueLength).toBe(120_000);
    } finally {
      await browser.close();
    }
  }, 20_000);

  it('excludes Thought accordion DOM nodes when extracting visible model response', async () => {
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <ms-chat-turn data-turn-role="model">
          <ms-thought-chunk>auto_awesome\nThought\nInternal reasoning trace</ms-thought-chunk>
          <div class="answer">Here is the patch:\ncode Diffdownloadcontent_copyexpand_less--- a/src/file.cpp\n+++ b/src/file.cpp</div>
        </ms-chat-turn>
      `);
      const extractor = new ResponseExtractor();
      const extracted = await extractor.tryExtractLatestTurn(page, 0);
      expect(extracted).not.toBeNull();
      expect(extracted!.thinkingText).toContain('Internal reasoning trace');
      expect(extracted!.responseText).toBe('Here is the patch:\n--- a/src/file.cpp\n+++ b/src/file.cpp');

      // Also verify THINKING -> GENERATING live phase transition callback
      const phases: string[] = [];
      await page.setContent(`
        <button id="stop-btn" aria-label="Stop">Stop</button>
        <ms-chat-turn data-turn-role="model">
          <ms-thought-chunk>Reasoning...</ms-thought-chunk>
          <div id="ans"></div>
        </ms-chat-turn>
        <script>
          setTimeout(() => {
            document.getElementById('ans').textContent = 'Final generated code';
          }, 800);
          setTimeout(() => {
            document.getElementById('stop-btn').remove();
          }, 1100);
        </script>
      `);
      const finalExtracted = await extractor.waitForCompletionAndExtract(
        page,
        0,
        10_000,
        undefined,
        (phase) => phases.push(phase),
      );
      expect(phases).toEqual(['THINKING', 'GENERATING']);
      expect(finalExtracted.responseText).toBe('Final generated code');
    } finally {
      await browser.close();
    }
  });

  it('submits image-only and image+text prompts via PromptSubmitter', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-img-test-'));
    const imgPath = path.join(tmpDir, 'diagram.png');
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.goto(`file://${fixturePath}`);

      const client = new AiStudioClient({ profileDir: '/tmp/unused' });

      const imageOnlyRes = await client.executeOnPage(page, {
        taskId: 'task_img_only',
        promptText: '',
        attachments: [imgPath],
        requestedModel: null,
        thinkingLevel: null,
        systemInstructions: null,
        timeoutMs: 10_000,
      });
      expect(imageOnlyRes.responseText).toContain('[files=diagram.png]');

      const imageAndTextRes = await client.executeOnPage(page, {
        taskId: 'task_img_text',
        promptText: 'Summarize the diagram',
        attachments: [imgPath],
        requestedModel: null,
        thinkingLevel: null,
        systemInstructions: null,
        timeoutMs: 10_000,
      });
      expect(imageAndTextRes.responseText).toContain('Summarize the diagram [files=diagram.png]');
    } finally {
      await browser.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('handles Run Settings Close panel, identifier-to-label matching, and ms-model-carousel-row switching cleanly', async () => {
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>.hidden { display: none !important; }</style>
        <ms-model-selector>
          <button id="trigger" aria-label="Select model">Gemini 4 Neon</button>
        </ms-model-selector>
        <ms-run-settings>
          <button id="run-settings-close" aria-label="Close panel">close</button>
        </ms-run-settings>
        <ms-model-selector-modal id="picker" class="hidden">
          <button id="picker-close" aria-label="Close panel">close</button>
          <ms-model-carousel-row>
            <button id="model-carousel-row-models/gemini-4-neon">
              <div>Gemini 4 Neon</div>
              <div>gemini-4-neon</div>
            </button>
          </ms-model-carousel-row>
          <ms-model-carousel-row>
            <button id="model-carousel-row-models/gemini-4-hydrogen">
              <div>Gemini 4 Hydrogen</div>
              <div>gemini-4-hydrogen</div>
            </button>
          </ms-model-carousel-row>
        </ms-model-selector-modal>
        <script>
          const trigger = document.getElementById('trigger');
          const picker = document.getElementById('picker');
          trigger.addEventListener('click', () => picker.classList.toggle('hidden'));
          document.getElementById('picker-close').addEventListener('click', () => picker.classList.add('hidden'));
          document.getElementById('model-carousel-row-models/gemini-4-neon').addEventListener('click', () => {
            trigger.textContent = 'Gemini 4 Neon';
            picker.classList.add('hidden');
          });
          document.getElementById('model-carousel-row-models/gemini-4-hydrogen').addEventListener('click', () => {
            trigger.textContent = 'Gemini 4 Hydrogen';
            picker.classList.add('hidden');
          });
        </script>
      `);

      const modelManager = new AiStudioModelManager();

      // 1. Selecting "gemini-4-neon" when "Gemini 4 Neon" is already active short-circuits without opening modal
      const sameOutcome = await modelManager.selectModelWithDetails(page, 'gemini-4-neon');
      expect(sameOutcome.selectedModel).toBe('Gemini 4 Neon');
      expect(await page.locator('#picker').isVisible()).toBe(false);

      // 2. Selecting "gemini-4-hydrogen" ignores Run Settings' Close panel button, opens modal, clicks carousel row, and verifies
      const switchOutcome = await modelManager.selectModelWithDetails(page, 'gemini-4-hydrogen');
      expect(switchOutcome.selectedModel).toBe('Gemini 4 Hydrogen');
      expect(await modelManager.getSelectedModel(page)).toBe('Gemini 4 Hydrogen');
      expect(await page.locator('#run-settings-close').isVisible()).toBe(true);
    } finally {
      await browser.close();
    }
  }, 20_000);

  it('treats new_chat pages with visible error snackbars or leftover prompt text as dirty in isCleanNewChatPage', async () => {
    const navigator = new AiStudioNavigator();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      await page.route('https://aistudio.google.com/prompts/new_chat', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: `
            <textarea aria-label="Enter a prompt"></textarea>
            <div class="mat-mdc-snack-bar-container" style="display:none">Network error, try again.</div>
          `,
        });
      });
      await page.goto('https://aistudio.google.com/prompts/new_chat');
      expect(await navigator.isCleanNewChatPage(page)).toBe(true);

      // Leftover prompt text marks page dirty
      await page.locator('textarea').fill('stale prompt');
      expect(await navigator.isCleanNewChatPage(page)).toBe(false);

      // Visible snackbar marks page dirty even if textarea is empty
      await page.locator('textarea').fill('');
      await page.locator('.mat-mdc-snack-bar-container').evaluate((el) => {
        (el as HTMLElement).style.display = 'block';
      });
      expect(await navigator.isCleanNewChatPage(page)).toBe(false);
    } finally {
      await browser.close();
    }
  }, 20_000);
});
