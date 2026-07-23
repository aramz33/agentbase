// Every store path derived from $HOME. Overriding HOME is the sandbox test seam.
import { join } from "node:path";
import { homedir } from "node:os";

export interface StorePaths {
  home: string;
  agentsSkills: string;
  skillLock: string;
  claudeSkills: string;
  pluginsDir: string;
  installedPlugins: string;
  knownMarketplaces: string;
  claudeJson: string;
}

export function resolveStorePaths(env: NodeJS.ProcessEnv = process.env): StorePaths {
  const home = env.HOME ?? homedir();
  const agents = join(home, ".agents");
  const claude = join(home, ".claude");
  const plugins = join(claude, "plugins");
  return {
    home,
    agentsSkills: join(agents, "skills"),
    skillLock: join(agents, ".skill-lock.json"),
    claudeSkills: join(claude, "skills"),
    pluginsDir: plugins,
    installedPlugins: join(plugins, "installed_plugins.json"),
    knownMarketplaces: join(plugins, "known_marketplaces.json"),
    claudeJson: join(home, ".claude.json"),
  };
}
