import fs from 'node:fs';
import path from 'node:path';
import {
  type ConfigurationPreset,
  ConfigurationPresetSchema,
  DefaultsConfigSchema,
  type DiscoveredModel,
  type DiscoveredRunSettings,
  AntiStudioBridgeError,
  type AntiStudioPaths,
  ProfilesConfigSchema,
  type RunSettings,
  RunSettingsSchema,
  type SystemInstructionProfile,
  SystemInstructionProfileSchema,
} from '@anti-studio-bridge/shared';
import type { TaskStore } from './sqlite.js';

const RUNTIME_SETTINGS_KEY = 'run_settings';
const SYSTEM_PROFILES_KEY = 'system_instruction_profiles';
const CONFIG_PRESETS_KEY = 'configuration_presets';
const DISCOVERED_SETTINGS_KEY = 'discovered_run_settings';

export interface DefaultsConfig {
  aiStudioUrl: string;
  chromeExecutablePath: string | null;
  headless: boolean;
  browserIdleTimeoutMs?: number;
  navigationTimeoutMs: number;
  actionTimeoutMs: number;
  generationTimeoutMs: number;
  defaultContextBudgetTokens: number;
  contextUploadThresholdTokens?: number;
  defaultMaxPullRounds?: number | null;
  maxTotalPullTokens?: number | null;
  maxTransientRetries?: number;
  selectedModel: string | null;
  selectedPreset: string | null;
  selectedSystemProfileId: string | null;
  thinkingLevel: RunSettings['thinkingLevel'];
}

export class SettingsStore {
  private readonly defaults: DefaultsConfig;
  private readonly seedProfiles: {
    systemInstructionProfiles: SystemInstructionProfile[];
    presets: ConfigurationPreset[];
  };

  constructor(
    private readonly paths: AntiStudioPaths,
    private readonly taskStore: TaskStore,
  ) {
    this.defaults = this.loadDefaults();
    this.seedProfiles = this.loadSeedProfiles();
  }

  private loadDefaults(): DefaultsConfig {
    const filePath = path.join(this.paths.configDir, 'defaults.json');
    if (!fs.existsSync(filePath)) {
      return {
        aiStudioUrl: 'https://aistudio.google.com/prompts/new_chat',
        chromeExecutablePath: null,
        headless: false,
        browserIdleTimeoutMs: 120_000,
        navigationTimeoutMs: 45_000,
        actionTimeoutMs: 15_000,
        generationTimeoutMs: 300_000,
        defaultContextBudgetTokens: 64_000,
        contextUploadThresholdTokens: 35_000,
        defaultMaxPullRounds: null,
        maxTotalPullTokens: null,
        maxTransientRetries: 2,
        selectedModel: 'auto:best-pro',
        selectedPreset: 'Best Quality',
        selectedSystemProfileId: 'senior-software-engineer',
        thinkingLevel: 'High',
      };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return DefaultsConfigSchema.parse(raw);
  }

  private loadSeedProfiles(): {
    systemInstructionProfiles: SystemInstructionProfile[];
    presets: ConfigurationPreset[];
  } {
    const filePath = path.join(this.paths.configDir, 'profiles.json');
    if (!fs.existsSync(filePath)) {
      return { systemInstructionProfiles: [], presets: [] };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return ProfilesConfigSchema.parse(raw);
  }

  public getDefaults(): DefaultsConfig {
    const rawHeadless = process.env['ANTI_STUDIO_HEADLESS'];
    const parsedHeadless =
      rawHeadless !== undefined
        ? ['true', '1', 'yes'].includes(rawHeadless.trim().toLowerCase())
        : this.defaults.headless;

    const rawIdleTimeout = process.env['ANTI_STUDIO_BROWSER_IDLE_TIMEOUT_MS'];
    const parsedIdleTimeout =
      rawIdleTimeout !== undefined && /^\d+$/.test(rawIdleTimeout.trim())
        ? Number(rawIdleTimeout.trim())
        : this.defaults.browserIdleTimeoutMs;

    return {
      ...this.defaults,
      chromeExecutablePath:
        process.env['ANTI_STUDIO_CHROME_PATH'] ?? this.defaults.chromeExecutablePath,
      headless: parsedHeadless,
      ...(parsedIdleTimeout !== undefined ? { browserIdleTimeoutMs: parsedIdleTimeout } : {}),
    };
  }

  public getSettings(): RunSettings {
    const saved = this.taskStore.getSetting<RunSettings>(RUNTIME_SETTINGS_KEY);
    if (saved) {
      return RunSettingsSchema.parse(saved);
    }

    return {
      selectedModel: this.defaults.selectedModel,
      thinkingLevel: this.defaults.thinkingLevel,
      systemProfileId: this.defaults.selectedSystemProfileId,
      customSystemInstructions: null,
      presetName: this.defaults.selectedPreset,
      tools: {},
      advanced: {},
    };
  }

  public updateSettings(patch: Partial<RunSettings>): RunSettings {
    const current = this.getSettings();
    let next: RunSettings = {
      ...current,
      ...patch,
      tools: { ...current.tools, ...(patch.tools ?? {}) },
      advanced: { ...current.advanced, ...(patch.advanced ?? {}) },
    };

    if (patch.presetName && patch.presetName !== 'Custom') {
      const preset = this.listPresets().find((p) => p.name === patch.presetName);
      if (!preset) {
        throw new AntiStudioBridgeError('NOT_FOUND', `Unknown configuration preset: ${patch.presetName}`);
      }
      next = {
        ...next,
        ...(patch.selectedModel === undefined && preset.preferredModel !== undefined
          ? { selectedModel: preset.preferredModel }
          : {}),
        ...(patch.systemProfileId === undefined && preset.systemProfileId !== undefined
          ? { systemProfileId: preset.systemProfileId }
          : {}),
        thinkingLevel:
          patch.thinkingLevel !== undefined ? patch.thinkingLevel : preset.thinkingLevel,
        tools: { ...preset.tools, ...(patch.tools ?? {}) },
        advanced: { ...(preset.advanced ?? {}), ...(patch.advanced ?? {}) },
      };
    } else if (
      patch.presetName === undefined &&
      next.presetName &&
      next.presetName !== 'Custom' &&
      (patch.thinkingLevel !== undefined || patch.tools !== undefined || patch.advanced !== undefined)
    ) {
      const activePreset = this.listPresets().find((p) => p.name === next.presetName);
      if (activePreset) {
        const thinkingDiverged =
          patch.thinkingLevel !== undefined && next.thinkingLevel !== activePreset.thinkingLevel;
        const toolsDiverged =
          patch.tools !== undefined &&
          Object.entries(next.tools).some(
            ([k, v]) =>
              v !== undefined &&
              Boolean(v) !== Boolean(activePreset.tools[k as keyof typeof activePreset.tools]),
          );
        const advancedDiverged =
          patch.advanced !== undefined && Object.keys(patch.advanced).length > 0;
        if (thinkingDiverged || toolsDiverged || advancedDiverged) {
          next = { ...next, presetName: 'Custom' };
        }
      }
    }

    if (next.systemProfileId) {
      const exists = this.listSystemProfiles().some((p) => p.id === next.systemProfileId);
      if (!exists) {
        throw new AntiStudioBridgeError(
          'NOT_FOUND',
          `Unknown system instruction profile: ${next.systemProfileId}`,
        );
      }
    }

    const validated = RunSettingsSchema.parse(next);
    this.taskStore.setSetting(RUNTIME_SETTINGS_KEY, validated);
    return validated;
  }

  public listSystemProfiles(): SystemInstructionProfile[] {
    const stored = this.taskStore.getSetting<SystemInstructionProfile[]>(SYSTEM_PROFILES_KEY);
    if (!stored || stored.length === 0) {
      return [...this.seedProfiles.systemInstructionProfiles];
    }

    const storedById = new Map(stored.map((p) => [p.id, p]));
    const merged: SystemInstructionProfile[] = [];
    for (const seed of this.seedProfiles.systemInstructionProfiles) {
      const existing = storedById.get(seed.id);
      merged.push(existing?.customized ? existing : seed);
      storedById.delete(seed.id);
    }
    for (const extra of storedById.values()) {
      merged.push(extra);
    }
    return merged;
  }

  public getSystemProfile(id: string): SystemInstructionProfile | null {
    return this.listSystemProfiles().find((p) => p.id === id) ?? null;
  }

  public createSystemProfile(input: {
    id: string;
    name: string;
    description: string;
    instructions: string;
  }): SystemInstructionProfile {
    const profiles = this.listSystemProfiles();
    if (profiles.some((p) => p.id === input.id)) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `System instruction profile "${input.id}" already exists.`,
      );
    }

    const created = SystemInstructionProfileSchema.parse({
      ...input,
      builtIn: false,
    });
    this.taskStore.setSetting(SYSTEM_PROFILES_KEY, [...profiles, created]);
    return created;
  }

  public updateSystemProfile(
    id: string,
    patch: { name?: string; description?: string; instructions?: string },
  ): SystemInstructionProfile {
    const profiles = this.listSystemProfiles();
    const index = profiles.findIndex((p) => p.id === id);
    if (index === -1) {
      throw new AntiStudioBridgeError('NOT_FOUND', `System instruction profile not found: ${id}`);
    }

    const existing = profiles[index]!;
    const updated = SystemInstructionProfileSchema.parse({
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
      customized: true,
    });

    const next = [...profiles];
    next[index] = updated;
    this.taskStore.setSetting(SYSTEM_PROFILES_KEY, next);
    return updated;
  }

  public deleteSystemProfile(id: string): { deletedId: string } {
    const profiles = this.listSystemProfiles();
    const target = profiles.find((p) => p.id === id);
    if (!target) {
      throw new AntiStudioBridgeError('NOT_FOUND', `System instruction profile not found: ${id}`);
    }
    if (target.builtIn) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `Cannot delete built-in system instruction profile "${id}". You may edit it or create a custom profile.`,
      );
    }

    const remaining = profiles.filter((p) => p.id !== id);
    this.taskStore.setSetting(SYSTEM_PROFILES_KEY, remaining);

    const current = this.getSettings();
    if (current.systemProfileId === id) {
      this.updateSettings({
        systemProfileId: this.defaults.selectedSystemProfileId,
      });
    }

    return { deletedId: id };
  }

  public listPresets(): ConfigurationPreset[] {
    const stored = this.taskStore.getSetting<ConfigurationPreset[]>(CONFIG_PRESETS_KEY);
    if (stored && stored.length > 0) {
      return stored;
    }
    return [...this.seedProfiles.presets];
  }

  public savePreset(input: {
    name: string;
    description: string;
    preferredModel?: string | null;
    thinkingLevel: RunSettings['thinkingLevel'];
    systemProfileId?: string | null;
    tools: RunSettings['tools'];
    advanced?: RunSettings['advanced'];
  }): ConfigurationPreset {
    if (input.systemProfileId && !this.getSystemProfile(input.systemProfileId)) {
      throw new AntiStudioBridgeError(
        'NOT_FOUND',
        `Unknown system instruction profile: ${input.systemProfileId}`,
      );
    }

    const presets = this.listPresets();
    const index = presets.findIndex((p) => p.name === input.name);
    const existing = index >= 0 ? presets[index] : undefined;

    const saved = ConfigurationPresetSchema.parse({
      name: input.name,
      description: input.description,
      preferredModel: input.preferredModel ?? existing?.preferredModel ?? null,
      thinkingLevel: input.thinkingLevel,
      systemProfileId: input.systemProfileId ?? existing?.systemProfileId ?? null,
      tools: input.tools,
      advanced: input.advanced ?? existing?.advanced ?? {},
      builtIn: existing?.builtIn ?? false,
    });

    const next = [...presets];
    if (index >= 0) {
      next[index] = saved;
    } else {
      next.push(saved);
    }
    this.taskStore.setSetting(CONFIG_PRESETS_KEY, next);
    return saved;
  }

  public applyPreset(name: string): RunSettings {
    return this.updateSettings({ presetName: name });
  }

  public deletePreset(name: string): { deletedName: string } {
    const presets = this.listPresets();
    const target = presets.find((p) => p.name === name);
    if (!target) {
      throw new AntiStudioBridgeError('NOT_FOUND', `Configuration preset not found: ${name}`);
    }
    if (target.builtIn) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `Cannot delete built-in preset "${name}". You may edit it or save a new custom preset.`,
      );
    }

    const remaining = presets.filter((p) => p.name !== name);
    this.taskStore.setSetting(CONFIG_PRESETS_KEY, remaining);

    const current = this.getSettings();
    if (current.presetName === name) {
      this.updateSettings({ presetName: 'Custom' });
    }
    return { deletedName: name };
  }

  public resolveEffectiveSystemInstructions(settings?: RunSettings): string | null {
    const effective = settings ?? this.getSettings();
    if (effective.customSystemInstructions && effective.customSystemInstructions.trim().length > 0) {
      return effective.customSystemInstructions.trim();
    }
    if (effective.systemProfileId) {
      const profile = this.getSystemProfile(effective.systemProfileId);
      if (profile) {
        return profile.instructions;
      }
    }
    return null;
  }

  public saveDiscoveredModels(models: DiscoveredModel[]): void {
    const modelsPath = path.join(this.paths.configDir, 'models.json');
    const payload = {
      lastDiscoveredAt: new Date().toISOString(),
      discoveredModels: models,
      notes: 'Populated dynamically from the visible Google AI Studio interface via anti_studio_config(action="list_models").',
    };
    fs.writeFileSync(modelsPath, JSON.stringify(payload, null, 2), 'utf8');
  }

  public getCachedDiscoveredModels(): {
    lastDiscoveredAt: string | null;
    discoveredModels: DiscoveredModel[];
  } {
    const modelsPath = path.join(this.paths.configDir, 'models.json');
    if (!fs.existsSync(modelsPath)) {
      return { lastDiscoveredAt: null, discoveredModels: [] };
    }
    const raw = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as {
      lastDiscoveredAt?: string | null;
      discoveredModels?: DiscoveredModel[];
    };
    return {
      lastDiscoveredAt: raw.lastDiscoveredAt ?? null,
      discoveredModels: raw.discoveredModels ?? [],
    };
  }

  public saveDiscoveredSettings(discovered: DiscoveredRunSettings): void {
    this.taskStore.setSetting(DISCOVERED_SETTINGS_KEY, discovered);
  }

  public getLastDiscoveredSettings(): DiscoveredRunSettings | null {
    return this.taskStore.getSetting<DiscoveredRunSettings>(DISCOVERED_SETTINGS_KEY);
  }
}
