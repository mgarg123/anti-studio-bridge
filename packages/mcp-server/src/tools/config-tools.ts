import type { McpServer } from '@modelcontextprotocol/server';
import {
  AntiStudioBridgeError,
  type ConfigToolInput,
  ConfigToolInputSchema,
  DiscoverSettingsInputSchema,
  ManagePresetsInputSchema,
  ManageProfilesInputSchema,
  SetSettingsInputSchema,
} from '@anti-studio-bridge/shared';
import { type AiStudioRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export async function executeConfigTool(
  ctx: Pick<AiStudioRuntimeContext, 'settingsStore' | 'browserClient'>,
  input: ConfigToolInput,
): Promise<unknown> {
  switch (input.action) {
    case 'get_settings': {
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
      return {
        currentSettings: settings,
        systemInstructionProfiles: profiles,
        presets,
        lastDiscoveredSettingsAt: ctx.settingsStore.getLastDiscoveredSettings()?.discoveredAt ?? null,
      };
    }

    case 'set_settings': {
      const raw = input as Record<string, unknown>;
      const misplacedKeys = [
        'operation',
        'id',
        'name',
        'description',
        'instructions',
        'preferredModel',
        'preferred_model',
        'use_cache',
        'include_descriptions',
      ].filter((key) => raw[key] !== undefined);
      if (misplacedKeys.length > 0) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Unsupported parameter(s) for action "set_settings": ${misplacedKeys.join(', ')}.`,
        );
      }

      const explicitSelectedModel =
        input.selectedModel !== undefined
          ? input.selectedModel
          : raw.selected_model !== undefined
            ? (raw.selected_model as string | null)
            : undefined;
      const aliasModel = input.model !== undefined ? input.model : undefined;
      if (
        explicitSelectedModel !== undefined &&
        aliasModel !== undefined &&
        explicitSelectedModel !== aliasModel
      ) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Conflicting model parameters for set_settings: selectedModel="${explicitSelectedModel}" vs model="${aliasModel}".`,
        );
      }
      const selectedModel = explicitSelectedModel !== undefined ? explicitSelectedModel : aliasModel;
      const thinkingLevel = input.thinkingLevel ?? (raw.thinking_level as string | null | undefined);
      const systemProfileId = input.systemProfileId ?? (raw.system_profile_id as string | undefined);
      const customSystemInstructions =
        input.customSystemInstructions ?? (raw.custom_system_instructions as string | null | undefined);
      const presetName = input.presetName ?? (raw.preset_name as string | undefined);
      const applyImmediately = input.applyImmediately ?? (raw.apply_immediately as boolean | undefined);

      const hasAnySettingField =
        selectedModel !== undefined ||
        thinkingLevel !== undefined ||
        systemProfileId !== undefined ||
        customSystemInstructions !== undefined ||
        presetName !== undefined ||
        input.tools !== undefined ||
        input.advanced !== undefined ||
        applyImmediately !== undefined;
      if (!hasAnySettingField) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          'set_settings requires at least one setting parameter (e.g. selectedModel / selected_model / model, thinkingLevel / thinking_level, systemProfileId, presetName, tools, advanced, or applyImmediately).',
        );
      }

      const parsed = SetSettingsInputSchema.safeParse({
        ...(selectedModel !== undefined ? { selectedModel } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(systemProfileId !== undefined ? { systemProfileId } : {}),
        ...(customSystemInstructions !== undefined ? { customSystemInstructions } : {}),
        ...(presetName !== undefined ? { presetName } : {}),
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
        ...(input.advanced !== undefined ? { advanced: input.advanced } : {}),
        ...(applyImmediately !== undefined ? { applyImmediately } : {}),
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
      }
      const data = parsed.data;
      const updated = ctx.settingsStore.updateSettings({
        ...(data.selectedModel !== undefined ? { selectedModel: data.selectedModel } : {}),
        ...(data.thinkingLevel !== undefined ? { thinkingLevel: data.thinkingLevel } : {}),
        ...(data.systemProfileId !== undefined ? { systemProfileId: data.systemProfileId } : {}),
        ...(data.customSystemInstructions !== undefined
          ? { customSystemInstructions: data.customSystemInstructions }
          : {}),
        ...(data.presetName !== undefined ? { presetName: data.presetName } : {}),
        ...(data.tools !== undefined ? { tools: data.tools } : {}),
        ...(data.advanced !== undefined ? { advanced: data.advanced } : {}),
      });

      const appliedLive = data.applyImmediately
        ? await ctx.browserClient.applySettingsLive({
            requestedModel: updated.selectedModel,
            thinkingLevel: updated.thinkingLevel,
            systemInstructions: ctx.settingsStore.resolveEffectiveSystemInstructions(updated),
            tools: updated.tools,
            advanced: updated.advanced,
          })
        : null;

      return {
        updated: true,
        settings: updated,
        ...(appliedLive ? { appliedLive } : {}),
      };
    }

    case 'list_models': {
      const formatModels = (
        models: Array<{
          name: string;
          identifier?: string;
          description?: string;
          selected?: boolean;
        }>,
      ) =>
        models.map((m) => ({
          name: m.name,
          ...(m.identifier ? { identifier: m.identifier } : {}),
          ...(m.selected !== undefined ? { selected: m.selected } : {}),
          ...(input.include_descriptions && m.description ? { description: m.description } : {}),
        }));

      if (input.use_cache) {
        const cached = ctx.settingsStore.getCachedDiscoveredModels();
        return {
          source: 'cache',
          lastDiscoveredAt: cached.lastDiscoveredAt,
          count: cached.discoveredModels.length,
          models: formatModels(cached.discoveredModels),
        };
      }

      const models = await ctx.browserClient.listModels();
      ctx.settingsStore.saveDiscoveredModels(models);

      return {
        source: 'live_ui',
        discoveredAt: new Date().toISOString(),
        count: models.length,
        models: formatModels(models),
      };
    }

    case 'discover_settings': {
      const raw = input as Record<string, unknown>;
      const requestedModel =
        input.model ??
        input.selectedModel ??
        (raw.selected_model as string | null | undefined) ??
        undefined;
      const parsed = DiscoverSettingsInputSchema.safeParse({
        ...(requestedModel !== undefined && requestedModel !== null ? { model: requestedModel } : {}),
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
      }
      const discovered = await ctx.browserClient.discoverRunSettings(parsed.data.model);
      ctx.settingsStore.saveDiscoveredSettings(discovered);
      return {
        ...discovered,
        persistedSettings: ctx.settingsStore.getSettings(),
      };
    }

    case 'manage_profiles': {
      const parsed = ManageProfilesInputSchema.safeParse({
        action: input.operation ?? 'list',
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
      }
      const op = parsed.data;
      switch (op.action) {
        case 'list':
          return { profiles: ctx.settingsStore.listSystemProfiles() };
        case 'create': {
          const created = ctx.settingsStore.createSystemProfile({
            id: op.id,
            name: op.name,
            description: op.description,
            instructions: op.instructions,
          });
          return { created };
        }
        case 'update': {
          const updated = ctx.settingsStore.updateSystemProfile(op.id, {
            ...(op.name !== undefined ? { name: op.name } : {}),
            ...(op.description !== undefined ? { description: op.description } : {}),
            ...(op.instructions !== undefined ? { instructions: op.instructions } : {}),
          });
          return { updated };
        }
        case 'delete':
          return ctx.settingsStore.deleteSystemProfile(op.id);
      }
    }

    case 'manage_presets': {
      const raw = input as Record<string, unknown>;
      const preferredModel =
        input.preferredModel ??
        (raw.preferred_model as string | null | undefined) ??
        input.model;
      const thinkingLevel = input.thinkingLevel ?? (raw.thinking_level as string | null | undefined);
      const systemProfileId = input.systemProfileId ?? (raw.system_profile_id as string | null | undefined);
      const parsed = ManagePresetsInputSchema.safeParse({
        action: input.operation ?? 'list',
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(preferredModel !== undefined ? { preferredModel } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(systemProfileId !== undefined ? { systemProfileId } : {}),
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
        ...(input.advanced !== undefined ? { advanced: input.advanced } : {}),
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
      }
      const op = parsed.data;
      switch (op.action) {
        case 'list':
          return { presets: ctx.settingsStore.listPresets() };
        case 'save': {
          const saved = ctx.settingsStore.savePreset({
            name: op.name,
            description: op.description,
            preferredModel: op.preferredModel,
            thinkingLevel: op.thinkingLevel,
            systemProfileId: op.systemProfileId,
            tools: op.tools,
            advanced: op.advanced,
          });
          return { saved };
        }
        case 'apply': {
          const settings = ctx.settingsStore.applyPreset(op.name);
          return { appliedPreset: op.name, settings };
        }
        case 'delete':
          return ctx.settingsStore.deletePreset(op.name);
      }
    }
  }
}

export function registerConfigTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'anti_studio_config',
    {
      title: 'Anti-Studio Bridge Configuration & Discovery',
      description:
        'Action-dispatched settings, model/Run Settings discovery, profile management, and preset management (action: get_settings | set_settings | list_models | discover_settings | manage_profiles | manage_presets).',
      inputSchema: ConfigToolInputSchema,
    },
    async (input) => {
      try {
        const result = await executeConfigTool(ctx, input);
        return jsonTextResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
