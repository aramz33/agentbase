// Every store path derived from $HOME. Overriding HOME is the sandbox test seam.
import { join } from "node:path";
import { homedir } from "node:os";

export interface StorePaths {
  home: string;
  agentsSkills: string;
  skillLock: string;
  claudeSkills: string;
  pluginsDir: string;
  /** marketplace checkouts; `doctor` compares them against `known_marketplaces.json`. */
  marketplacesDir: string;
  installedPlugins: string;
  knownMarketplaces: string;
  claudeJson: string;
  /** agentbase's own per-machine state — never synced. */
  agentbaseHome: string;
  agentbaseConfig: string;
  /** the cloned env repo (source, in the chezmoi sense). */
  envRepo: string;
  mutexPath: string;
  /** what apply last wrote HERE — the fork baseline. Per-device, never synced. */
  resultManifest: string;
}

export function resolveStorePaths(env: NodeJS.ProcessEnv = process.env): StorePaths {
  const home = env.HOME ?? homedir();
  const agents = join(home, ".agents");
  const claude = join(home, ".claude");
  const plugins = join(claude, "plugins");
  const agentbase = join(home, ".agentbase");
  return {
    home,
    agentsSkills: join(agents, "skills"),
    skillLock: join(agents, ".skill-lock.json"),
    claudeSkills: join(claude, "skills"),
    pluginsDir: plugins,
    marketplacesDir: join(plugins, "marketplaces"),
    installedPlugins: join(plugins, "installed_plugins.json"),
    knownMarketplaces: join(plugins, "known_marketplaces.json"),
    claudeJson: join(home, ".claude.json"),
    agentbaseHome: agentbase,
    agentbaseConfig: join(agentbase, "config.json"),
    envRepo: join(agentbase, "env"),
    mutexPath: join(agentbase, "lock"),
    resultManifest: join(agentbase, "result-manifest.json"),
  };
}
