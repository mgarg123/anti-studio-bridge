import type { McpServer } from '@modelcontextprotocol/server';
import {
  ManagePresetsInputSchema,
  ManageProfilesInputSchema,
  SetSettingsInputSchema,
} from '@anti-studio-bridge/shared';
import { type AiStudioRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export function registerConfigTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'anti_studio_get_settings',
    {
      title: 'Get Anti-Studio Settings',
      description:
        'Retrieve current model, thinking level, system instruction profile IDs, and configuration presets.',
    },
    async () => {
      try {
        const settings = ctx.settingsStore.getSettings();
        const profiles = ctx.settingsStore.listSystemProfiles().map((p) => ({
          id: p.id,
          name: p.name,
          builtIn: p.builtIn,
        }));
        const presets = ctx.settingsStore.listPresets().map((p) => ({
          name: p.name,
          thinkingLevel: p.thinkingLevel,
          builtIn: p.builtIn,
        }));
        return jsonTextResult({
          currentSettings: settings,
          systemInstructionProfiles: profiles,
          presets,
          lastDiscoveredSettingsAt: ctx.settingsStore.getLastDiscoveredSettings()?.discoveredAt ?? null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_set_settings',
    {
      title: 'Set Anti-Studio Settings',
      description:
        'Update Anti-Studio Bridge model selection, thinking level, system instruction profile, preset, or tool/advanced settings.',
      inputSchema: SetSettingsInputSchema,
    },
    async (input) => {
      try {
        const updated = ctx.settingsStore.updateSettings({
          ...(input.selectedModel !== undefined ? { selectedModel: input.selectedModel } : {}),
          ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.systemProfileId !== undefined ? { systemProfileId: input.systemProfileId } : {}),
          ...(input.customSystemInstructions !== undefined
            ? { customSystemInstructions: input.customSystemInstructions }
            : {}),
          ...(input.presetName !== undefined ? { presetName: input.presetName } : {}),
          ...(input.tools !== undefined ? { tools: input.tools } : {}),
          ...(input.advanced !== undefined ? { advanced: input.advanced } : {}),
        });

        const appliedLive = input.applyImmediately
          ? await ctx.browserClient.applySettingsLive({
              requestedModel: updated.selectedModel,
              thinkingLevel: updated.thinkingLevel,
              systemInstructions: ctx.settingsStore.resolveEffectiveSystemInstructions(updated),
              tools: updated.tools,
              advanced: updated.advanced,
            })
          : null;

        return jsonTextResult({
          updated: true,
          settings: updated,
          ...(appliedLive ? { appliedLive } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_manage_profiles',
    {
      title: 'Manage System Instruction Profiles',
      description:
        'List, create, update, or delete persistent system instruction profiles.',
      inputSchema: ManageProfilesInputSchema,
    },
    async (input) => {
      try {
        switch (input.action) {
          case 'list':
            return jsonTextResult({ profiles: ctx.settingsStore.listSystemProfiles() });
          case 'create': {
            const created = ctx.settingsStore.createSystemProfile({
              id: input.id,
              name: input.name,
              description: input.description,
              instructions: input.instructions,
            });
            return jsonTextResult({ created });
          }
          case 'update': {
            const updated = ctx.settingsStore.updateSystemProfile(input.id, {
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.description !== undefined ? { description: input.description } : {}),
              ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
            });
            return jsonTextResult({ updated });
          }
          case 'delete':
            return jsonTextResult(ctx.settingsStore.deleteSystemProfile(input.id));
        }
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_manage_presets',
    {
      title: 'Manage Configuration Presets',
      description:
        'List, save/update, apply, or delete saved Run Settings configuration presets.',
      inputSchema: ManagePresetsInputSchema,
    },
    async (input) => {
      try {
        switch (input.action) {
          case 'list':
            return jsonTextResult({ presets: ctx.settingsStore.listPresets() });
          case 'save': {
            const saved = ctx.settingsStore.savePreset({
              name: input.name,
              description: input.description,
              preferredModel: input.preferredModel,
              thinkingLevel: input.thinkingLevel,
              systemProfileId: input.systemProfileId,
              tools: input.tools,
              advanced: input.advanced,
            });
            return jsonTextResult({ saved });
          }
          case 'apply': {
            const settings = ctx.settingsStore.applyPreset(input.name);
            return jsonTextResult({ appliedPreset: input.name, settings });
          }
          case 'delete':
            return jsonTextResult(ctx.settingsStore.deletePreset(input.name));
        }
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
