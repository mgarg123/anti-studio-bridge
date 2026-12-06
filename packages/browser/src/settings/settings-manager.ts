import type { Page } from 'playwright';
import {
  type AdvancedRunSettings,
  type AppliedBrowserSettings,
  type DiscoveredRunSettings,
  type ThinkingLevel,
  type ToolKey,
  type ToolToggles,
} from '@anti-studio-bridge/shared';
import { ensureRunSettingsOpen } from './settings-helpers.js';
import { ThinkingAndSystemManager } from './thinking-and-system.js';
import { ToolsAndAdvancedManager } from './tools-and-advanced.js';

export interface ApplySettingsRequest {
  thinkingLevel: ThinkingLevel | null;
  systemInstructions: string | null;
  selectedModel: string | null;
  tools?: ToolToggles;
  advanced?: AdvancedRunSettings;
}

export class AiStudioSettingsManager {
  private readonly thinkingAndSystem = new ThinkingAndSystemManager();
  private readonly toolsAndAdvanced = new ToolsAndAdvancedManager();

  public async ensureRunSettingsOpen(page: Page): Promise<boolean> {
    return ensureRunSettingsOpen(page);
  }

  public async discoverThinkingLevels(page: Page): Promise<string[]> {
    return this.thinkingAndSystem.discoverThinkingLevels(page);
  }

  public async getCurrentThinkingLevel(page: Page): Promise<string | null> {
    return this.thinkingAndSystem.getCurrentThinkingLevel(page);
  }

  public async discoverRunSettings(
    page: Page,
    selectedModel: string | null,
  ): Promise<DiscoveredRunSettings> {
    await ensureRunSettingsOpen(page);
    const thinkingLevel = await this.thinkingAndSystem.getCurrentThinkingLevel(page);
    const availableThinkingLevels = await this.thinkingAndSystem.discoverThinkingLevels(page);
    const tools = await this.toolsAndAdvanced.discoverTools(page);
    const advanced = await this.toolsAndAdvanced.discoverAdvanced(page);

    return {
      selectedModel,
      thinkingLevel,
      availableThinkingLevels,
      tools,
      advanced,
      discoveredAt: new Date().toISOString(),
    };
  }

  public async applyThinkingLevel(
    page: Page,
    requestedLevel: ThinkingLevel,
  ): Promise<{ applied: ThinkingLevel; available: string[] }> {
    return this.thinkingAndSystem.applyThinkingLevel(page, requestedLevel);
  }

  public async applyToolToggles(
    page: Page,
    tools: ToolToggles,
  ): Promise<Partial<Record<ToolKey, boolean>>> {
    return this.toolsAndAdvanced.applyToolToggles(page, tools);
  }

  public async applyAdvancedSettings(
    page: Page,
    advanced: AdvancedRunSettings,
  ): Promise<AppliedBrowserSettings['advancedApplied']> {
    return this.toolsAndAdvanced.applyAdvancedSettings(page, advanced);
  }

  public async applySystemInstructions(page: Page, instructions: string): Promise<boolean> {
    return this.thinkingAndSystem.applySystemInstructions(page, instructions);
  }

  public async applySettings(
    page: Page,
    request: ApplySettingsRequest,
  ): Promise<AppliedBrowserSettings> {
    const warnings: string[] = [];
    let appliedThinking: ThinkingLevel | null = null;
    let availableThinkingLevels: string[] = [];

    if (request.thinkingLevel) {
      const res = await this.applyThinkingLevel(page, request.thinkingLevel);
      appliedThinking = res.applied;
      availableThinkingLevels = res.available;
    } else {
      availableThinkingLevels = await this.discoverThinkingLevels(page).catch(() => []);
    }

    let systemInstructionsApplied = false;
    if (request.systemInstructions && request.systemInstructions.trim().length > 0) {
      systemInstructionsApplied = await this.applySystemInstructions(
        page,
        request.systemInstructions,
      );
      if (!systemInstructionsApplied) {
        warnings.push(
          'System instructions input could not be located; submitted without system instructions.',
        );
      }
    }

    const toolsApplied = request.tools
      ? await this.applyToolToggles(page, request.tools)
      : {};

    const advancedApplied = request.advanced
      ? await this.applyAdvancedSettings(page, request.advanced)
      : {};

    return {
      selectedModel: request.selectedModel,
      thinkingLevel: appliedThinking,
      availableThinkingLevels,
      systemInstructionsApplied,
      toolsApplied,
      advancedApplied,
      warnings,
    };
  }
}
