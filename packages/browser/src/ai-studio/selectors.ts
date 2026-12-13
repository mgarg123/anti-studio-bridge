import type { Locator, Page } from 'playwright';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';

export interface DomDiagnostics {
  url: string;
  title: string;
  buttons: string[];
  comboboxes: string[];
  textboxes: string[];
  headings: string[];
}

export const AI_STUDIO_SELECTORS = {
  // Prompt editor / input candidates (visible playground)
  promptInputCandidates: [
    'textarea[aria-label="Enter a prompt"]',
    'textarea[aria-label*="Enter a prompt" i]',
    'textarea[aria-label*="Type something" i]',
    'textarea[aria-label*="prompt" i]',
    'textarea[placeholder*="Type something" i]',
    'textarea[placeholder*="Start typing" i]',
    'ms-prompt-input-wrapper textarea',
    'ms-autosize-textarea textarea',
    'div[contenteditable="true"][aria-label*="prompt" i]',
    'div[contenteditable="true"][role="textbox"]',
    'main textarea',
  ],

  // Attachment / file upload controls (prefer general file inputs before image-only inputs)
  attachmentInputCandidates: [
    'ms-prompt-input-wrapper input[type="file"]:not([accept^="image"])',
    'ms-prompt-input-wrapper input[type="file"]',
    'input[type="file"]:not([accept^="image"])',
    'input[type="file"][accept*="image" i]',
    'input[type="file"]',
  ],
  attachmentButtonCandidates: [
    'button[aria-label*="Insert images" i]',
    'button[aria-label*="Add media" i]',
    'button[aria-label*="Insert" i]',
    'button[aria-label*="Attach" i]',
    'button[aria-label*="Upload" i]',
    'ms-add-media-button button',
    'ms-prompt-input-wrapper button:has(mat-icon:text-is("add_circle"))',
    'ms-prompt-input-wrapper button:has(mat-icon:text-is("add"))',
  ],
  attachmentMenuUploadCandidates: [
    '.cdk-overlay-container [role="menuitem"]:has-text("Upload File")',
    '.cdk-overlay-container [role="menuitem"]:has-text("Upload")',
    '.cdk-overlay-container button:has-text("Upload")',
    '.cdk-overlay-container [role="menuitem"]:has-text("Image")',
  ],
  attachmentUploadingCandidates: [
    'ms-prompt-input-wrapper mat-spinner',
    'ms-prompt-input-wrapper [role="progressbar"]',
    'ms-prompt-media-preview [role="progressbar"]',
  ],
  mediaAcknowledgeButtonCandidates: [
    'mat-dialog-container button:has-text("Acknowledge")',
    '.cdk-overlay-container [role="dialog"] button:has-text("Acknowledge")',
    '[role="dialog"] button:has-text("Acknowledge")',
    'button:has-text("Acknowledge")',
  ],

  // Run / Submit button candidates
  runButtonCandidates: [
    'button[aria-label="Run"]',
    'button[aria-label*="Run prompt" i]',
    'ms-run-button button',
    'button:has-text("Run")',
  ],

  // Stop / Cancel generation button candidates
  stopButtonCandidates: [
    'button[aria-label*="Stop" i]',
    'ms-run-button button:has-text("Stop")',
    'button:has-text("Stop")',
  ],

  // Model selector trigger button/combobox candidates
  modelSelectorCandidates: [
    'ms-model-selector button',
    'ms-model-selector [role="combobox"]',
    'button[aria-label*="Select model" i]',
    'button[aria-label*="Model" i]',
    '[data-test-id="model-selector"]',
    '[role="combobox"][aria-label*="model" i]',
  ],

  // Model options inside opened picker/menu/dialog/drawer (prefer scoped modal/overlay before bare carousel)
  modelPickerOpenCandidates: [
    'ms-model-selector-modal',
    '.cdk-overlay-container [role="listbox"]',
    '.cdk-overlay-container ms-model-carousel-row',
    '[role="dialog"] ms-model-carousel-row',
    '[role="listbox"]',
  ],
  modelOptionCandidates: [
    'ms-model-selector-modal ms-model-carousel-row button:not([aria-label="Star model"]):not([aria-label="Copy to clipboard"]):not([aria-label*="Info" i]):not([aria-label*="Learn more" i])',
    'ms-model-selector-modal [role="option"]',
    '.cdk-overlay-container ms-model-carousel-row button:not([aria-label="Star model"]):not([aria-label="Copy to clipboard"]):not([aria-label*="Info" i]):not([aria-label*="Learn more" i])',
    '.cdk-overlay-container [role="option"]',
    '.cdk-overlay-container [role="menuitem"]',
    '[role="listbox"] [role="option"]',
    'mat-option',
    'ms-model-carousel-row button:not([aria-label="Star model"]):not([aria-label="Copy to clipboard"]):not([aria-label*="Info" i]):not([aria-label*="Learn more" i])',
    'ms-model-selector-modal button:not([aria-label="Close panel"]):not([aria-label="Star model"]):not([aria-label="Copy to clipboard"])',
  ],
  modelSelectorCloseCandidates: [
    'ms-model-selector-modal button[aria-label="Close panel"]',
    '.cdk-overlay-container button[aria-label="Close panel"]',
    '[role="dialog"] button[aria-label="Close panel"]',
  ],

  // Run settings drawer/panel toggle & container
  runSettingsToggleCandidates: [
    'button[aria-label*="Run settings" i]',
    'button[aria-label*="Toggle run settings" i]',
    'button[aria-label*="Settings" i]',
  ],
  runSettingsContainerCandidates: [
    'ms-run-settings',
    '[aria-label*="Run settings" i]',
    'aside',
  ],

  // System instructions trigger & textarea
  systemInstructionsButtonCandidates: [
    'button[aria-label*="System instructions" i]',
    'button:has-text("System instructions")',
    'ms-system-instructions button',
  ],
  systemInstructionsInputCandidates: [
    'textarea[aria-label*="System instructions" i]',
    'textarea[placeholder*="System instructions" i]',
    'ms-system-instructions textarea',
    '[aria-label*="System instructions" i] textarea',
    '[aria-label*="System instructions" i][contenteditable="true"]',
  ],

  // Thinking level controls
  thinkingControlCandidates: [
    'ms-thinking-level [role="combobox"]',
    'ms-thinking-level mat-select',
    'mat-select[aria-label*="Thinking Level" i]',
    '[aria-label*="Thinking level" i]',
    'button[aria-label*="Thinking" i]',
    '[role="radiogroup"][aria-label*="Thinking" i]',
  ],

  // Tools toggles
  toolsExpandCandidates: [
    'button[aria-label="Expand or collapse tools"]',
  ],
  toolSwitchCandidates: {
    structuredOutputs: [
      'button[role="switch"][aria-label="Structured outputs"]',
      'button[role="switch"][aria-label*="Structured output" i]',
    ],
    codeExecution: [
      'button[role="switch"][aria-label="Code execution"]',
      'button[role="switch"][aria-label*="Code execution" i]',
    ],
    functionCalling: [
      'button[role="switch"][aria-label="Function calling"]',
      'button[role="switch"][aria-label*="Function calling" i]',
    ],
    googleSearchGrounding: [
      'button[role="switch"][aria-label="Grounding with Google Search"]',
      'button[role="switch"][aria-label*="Google Search" i]',
    ],
    urlContext: [
      'button[role="switch"][aria-label="Browse the url context"]',
      'button[role="switch"][aria-label*="url context" i]',
    ],
  },

  // Advanced settings controls
  advancedExpandCandidates: [
    'button[aria-label="Expand or collapse advanced settings"]',
  ],
  mediaResolutionCandidates: [
    'mat-select[aria-label="Media resolution"]',
    '[role="combobox"][aria-label*="Media resolution" i]',
  ],
  maxOutputTokensCandidates: [
    'input[aria-label="Maximum output tokens"]',
    'input[aria-label*="output tokens" i]',
  ],
  stopSequenceInputCandidates: [
    'input[aria-label="Add stop sequence"]',
    'input[placeholder*="Add stop" i]',
  ],
  safetySettingsButtonCandidates: [
    'button[aria-label="Edit safety settings"]',
  ],
  safetySettingsCloseCandidates: [
    'button[aria-label="Close Run Safety Settings"]',
  ],
  temperatureCandidates: [
    'input[aria-label="Temperature"]',
    'input[type="number"][aria-label*="Temperature" i]',
    '[role="slider"][aria-label*="Temperature" i]',
  ],

  // Chat turn / response containers
  modelTurnCandidates: [
    'ms-chat-turn[data-turn-role="model"]',
    'ms-chat-turn:has([data-turn-role="model"])',
    '[data-turn-role="model"]',
    '.model-prompt-container',
    'ms-chat-turn',
  ],

  // Thought / thinking block inside a model turn
  thoughtBlockCandidates: [
    'ms-thought-chunk',
    '[data-testid*="thought" i]',
    'details:has-text("Thought")',
    '.thought-container',
  ],

  // Conversation token counter badge in AI Studio top toolbar or Run Settings panel
  tokenCountCandidates: [
    'ms-token-count',
    'ms-token-counter',
    '[data-test-id="token-count"]',
    '[data-testid="token-count"]',
    '[data-test-id*="token-count" i]',
    '[data-testid*="token-count" i]',
    '[class*="token-count" i]',
    '[aria-label*="token count" i]',
    '[aria-label*="token" i]:has-text("tokens")',
    '[aria-label*="token" i]:has-text("/")',
    'header :text-matches("^[\\\\d,.]+[kKmM]?\\\\s*(?:/\\\\s*[\\\\d,.]+[kKmM]?\\\\s*)?tokens?$", "i")',
    'ms-toolbar :text-matches("^[\\\\d,.]+[kKmM]?\\\\s*(?:/\\\\s*[\\\\d,.]+[kKmM]?\\\\s*)?tokens?$", "i")',
    'ms-run-settings :text-matches("^[\\\\d,.]+[kKmM]?\\\\s*/\\\\s*[\\\\d,.]+[kKmM]?(?:\\\\s*tokens?)?$", "i")',
    'aside :text-matches("^[\\\\d,.]+[kKmM]?\\\\s*/\\\\s*[\\\\d,.]+[kKmM]?(?:\\\\s*tokens?)?$", "i")',
  ],

  // Login / Sign-in indicators
  loginIndicatorCandidates: [
    'a:has-text("Sign in")',
    'button:has-text("Sign in")',
    'button:has-text("Sign in to Google AI Studio")',
  ],

  // Anti-bot / CAPTCHA / Challenge indicators
  challengeIndicatorCandidates: [
    'iframe[src*="recaptcha"]',
    'iframe[title*="reCAPTCHA" i]',
    'iframe[src*="turnstile"]',
    '[id*="captcha" i]',
    'text=/verify you are human|unusual traffic|confirm you.re not a robot/i',
  ],

  // Google Drive persistence / Save prompt controls
  driveNudgeCandidates: [
    'div.enable-drive-nudge',
    'button:has-text("Enable Google Drive")',
  ],
  viewMoreActionsCandidates: [
    'button[aria-label="View more actions"]',
    'div.overflow-menu-wrapper button[aria-haspopup="menu"]',
  ],
  savePromptMenuItemCandidates: [
    'button[data-test-manual-save]',
    'button[role="menuitem"][aria-label="Save prompt"]',
  ],
  savePromptDialogInputCandidates: [
    'mat-dialog-container input[type="text"]',
    'mat-dialog-container input',
    '.cdk-overlay-container [role="dialog"] input[type="text"]',
    '.cdk-overlay-container [role="dialog"] input',
    '[role="dialog"] input[type="text"]',
  ],
  savePromptDialogConfirmCandidates: [
    'mat-dialog-container button:has-text("Save")',
    '.cdk-overlay-container [role="dialog"] button:has-text("Save")',
    '[role="dialog"] button:has-text("Save")',
    'mat-dialog-container button[type="submit"]',
    '.cdk-overlay-container [role="dialog"] button[type="submit"]',
  ],
} as const;

export async function findFirstVisibleLocator(
  page: Page,
  selectors: readonly string[],
  timeoutMs = 1500,
): Promise<Locator | null> {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    try {
      const visible = await locator.isVisible({ timeout: Math.min(timeoutMs, 400) });
      if (visible) {
        return locator;
      }
    } catch {
      // Ignore invalid or detached locator and continue to next candidate
    }
  }
  return null;
}

export async function collectDomDiagnostics(page: Page): Promise<DomDiagnostics> {
  try {
    return await page.evaluate(() => {
      const collectText = (selector: string, limit: number): string[] => {
        const els = Array.from(document.querySelectorAll(selector));
        return els
          .slice(0, limit)
          .map((el) => {
            const aria = el.getAttribute('aria-label') ?? '';
            const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
            const tag = el.tagName.toLowerCase();
            return aria ? `${tag}[aria-label="${aria}"] (${text})` : `${tag}: ${text}`;
          })
          .filter(Boolean);
      };

      return {
        url: window.location.href,
        title: document.title,
        buttons: collectText('button', 25),
        comboboxes: collectText('[role="combobox"], select, mat-select', 15),
        textboxes: collectText('textarea, [contenteditable="true"], [role="textbox"]', 15),
        headings: collectText('h1, h2, h3', 10),
      };
    });
  } catch {
    return {
      url: page.url(),
      title: '',
      buttons: [],
      comboboxes: [],
      textboxes: [],
      headings: [],
    };
  }
}

export async function buildSelectorDriftError(
  page: Page,
  what: string,
  triedSelectors: readonly string[],
): Promise<AntiStudioBridgeError> {
  const diagnostics = await collectDomDiagnostics(page);
  return new AntiStudioBridgeError(
    'SELECTOR_DRIFT',
    `Could not locate ${what} in Google AI Studio UI`,
    {
      details: {
        what,
        triedSelectors: [...triedSelectors],
        diagnostics,
      },
      remediation:
        'Google AI Studio UI may have changed or did not finish loading. Inspect diagnostics to update selectors.',
    },
  );
}
