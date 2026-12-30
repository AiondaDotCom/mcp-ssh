/**
 * Discovery of SSH hosts from ~/.ssh/config (including Include directives) and
 * ~/.ssh/known_hosts.
 */
import { homedir } from 'node:os';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import SSHConfig from 'ssh-config';

import { debugLog, isWindows } from './platform.js';
import { configValueTokens, configValueToString, hostMatchesAlias } from './config-values.js';
import type { ConfigValue } from './config-values.js';
import { includeLines, matchesHostPatterns } from './include-lines.js';
import { listMatches, resolveIncludePattern } from './include-paths.js';
import type { HostInfo } from './types.js';

/** Shape of a parsed ssh-config line, narrowed to what we consume. */
interface ConfigLine {
  type?: number;
  param?: string;
  value?: ConfigValue;
  content?: string;
  config?: ConfigLine[];
}

const LINE_TYPE_COMMENT = 2;

/** Upper bound on files pulled in through Include, as a guard against pathological nesting. */
const MAX_INCLUDE_FILES = 1000;

/** State shared by one walk through a config file and everything it includes. */
interface IncludeWalk {
  /** The user's main config. Relative Include paths start in its directory. */
  root: string;
  /** Files currently being read, from the root down. Breaks Include cycles. */
  active: Set<string>;
  filesRead: number;
}

export class SSHConfigParser {
  configPath: string;
  knownHostsPath: string;
  /** Config files that carry `# @password:` annotations, for the permission check. */
  _configsWithPasswords?: Set<string>;

  constructor() {
    const homeDir = homedir();
    this.configPath = join(homeDir, '.ssh', 'config');
    this.knownHostsPath = join(homeDir, '.ssh', 'known_hosts');
  }

  async parseConfig(): Promise<HostInfo[]> {
    try {
      const content = await readFile(this.configPath, 'utf-8');
      const config = SSHConfig.parse(content) as unknown as ConfigLine[];
      return this.extractHostsFromConfig(config, this.configPath);
    } catch (error) {
      debugLog(`Error reading SSH config: ${errorMessage(error)}\n`);
      return [];
    }
  }

  /**
   * Hosts of a config file and its includes, in the order ssh reads them: the
   * first block that matches an alias wins, for its password too.
   *
   * An Include inside a block only applies to that block's hosts, so any other
   * host found there is dropped. ssh would not use those settings for it.
   */
  async processIncludeDirectives(
    configPath: string,
    walk: IncludeWalk = { root: configPath, active: new Set(), filesRead: 0 },
  ): Promise<HostInfo[]> {
    if (walk.active.has(configPath)) return [];
    if (walk.filesRead >= MAX_INCLUDE_FILES) {
      debugLog(`Skipping ${configPath}: more than ${MAX_INCLUDE_FILES} config files\n`);
      return [];
    }
    walk.active.add(configPath);
    walk.filesRead++;
    try {
      const content = await this.readConfigFile(configPath);
      const config = SSHConfig.parse(content) as unknown as ConfigLine[];
      const includes = includeLines(content);
      const hosts: HostInfo[] = [];

      const addIncludesUpTo = async (block: number): Promise<void> => {
        while (includes[0] && includes[0].block <= block) {
          const include = includes.shift()!;
          for (const pattern of include.paths) {
            for (const includePath of this.expandIncludePath(pattern, walk.root)) {
              const found = await this.processIncludeDirectives(includePath, walk);
              addNewHosts(hosts, restrictToPatterns(found, include.hosts));
            }
          }
        }
      };

      let block = 0;
      await addIncludesUpTo(block);
      for (const section of config) {
        if (!/^(?:host|match)$/i.test(section.param ?? '')) continue;
        hosts.push(...this.extractHostsFromConfig([section], configPath));
        await addIncludesUpTo(++block);
      }
      // In case the two parsers count blocks differently: later is safer than lost.
      await addIncludesUpTo(Infinity);
      return hosts;
    } catch (error) {
      debugLog(`Error processing config file ${configPath}: ${errorMessage(error)}\n`);
      return [];
    } finally {
      walk.active.delete(configPath);
    }
  }

  /**
   * Absolute patterns of every file the config includes, directly or through
   * another file, whatever block the Include stands in and whether or not the
   * file exists yet. Used to protect those files from being overwritten.
   */
  async collectIncludePatterns(): Promise<string[]> {
    const patterns = new Set<string>();
    const files = new Set([this.configPath]);
    // A Set also visits entries added while it is iterated.
    for (const file of files) {
      let content: string;
      try {
        content = await this.readConfigFile(file);
      } catch {
        continue; // Missing or unreadable: ssh reads nothing from it either.
      }
      for (const path of includeLines(content).flatMap(include => include.paths)) {
        const pattern = resolveIncludePattern(path, this.configPath, true);
        if (!pattern) continue;
        patterns.add(pattern);
        for (const match of listMatches(pattern)) files.add(match);
      }
    }
    return [...patterns];
  }

  /**
   * Windows editors may write a byte order mark. ssh-config ignores it, but the
   * Include scan would miss the first line, so remove it for both.
   */
  private async readConfigFile(path: string): Promise<string> {
    return (await readFile(path, 'utf-8')).replace(/^\uFEFF/, '');
  }

  /** Existing files an Include path names, in the order ssh reads them. */
  expandIncludePath(includePath: string, rootConfigPath: string): string[] {
    try {
      const pattern = resolveIncludePattern(includePath, rootConfigPath);
      return pattern ? listMatches(pattern).filter(path => existsSync(path)) : [];
    } catch (error) {
      debugLog(`Error expanding include path ${includePath}: ${errorMessage(error)}\n`);
      return [];
    }
  }

  async checkFilePermissions(filePath: string): Promise<void> {
    // Windows has no Unix permission bits - skip check
    if (isWindows) return;
    try {
      const fileStat = await stat(filePath);
      const mode = fileStat.mode & 0o777;
      if (mode !== 0o600) {
        throw new Error(
          `SSH config file ${filePath} contains @password annotations but has insecure permissions (${mode.toString(8)}). ` +
          `Required: 600. Fix with: chmod 600 ${filePath}`
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  extractHostsFromConfig(config: ConfigLine[], configPath: string): HostInfo[] {
    const hosts: HostInfo[] = [];
    let hasPasswords = false;

    for (const section of config) {
      // Keywords are case-insensitive. Include lines are processed separately.
      if (section.param?.toLowerCase() !== 'host') continue;

      const aliases = configValueTokens(section.value);
      const [firstAlias] = aliases;

      // Skip blocks that only carry defaults (`Host *`, `Host * !bastion`):
      // they are not connectable hosts. A multi-token Host value is an array,
      // so a plain `value !== '*'` check could never match these. An empty
      // value (no alias at all) is skipped by the same guard.
      if (!firstAlias || aliases.every(a => a === '*' || a.startsWith('!'))) {
        continue;
      }

      const hostInfo: HostInfo = {
        hostname: '',
        alias: firstAlias,   // first alias — keeps the existing output shape
        aliases,             // full list — used for matching
        configFile: configPath,
      };

      for (const param of section.config ?? []) {
        // Parse @password annotation from comments
        if (param.type === LINE_TYPE_COMMENT && param.content) {
          const match = /^#\s*@password:\s*(.+)$/.exec(param.content);
          if (match?.[1]) {
            hostInfo._password = match[1];
            hasPasswords = true;
            continue;
          }
        }

        // Comments that are not @password annotations, and anything else
        // without a directive name, carry nothing we can store.
        if (!param.param) continue;

        // Multi-token directives (ProxyCommand, SendEnv, IPQoS, …) arrive as
        // arrays of token objects; flatten so the JSON we hand back is readable.
        const value = configValueToString(param.value);

        switch (param.param.toLowerCase()) {
          case 'hostname':
            hostInfo.hostname = value;
            break;
          case 'user':
            hostInfo.user = value;
            break;
          case 'port':
            hostInfo.port = parseInt(value, 10);
            break;
          case 'identityfile':
            hostInfo.identityFile = value;
            break;
          default:
            hostInfo[param.param.toLowerCase()] = value;
        }
      }

      // Only add hosts with complete information
      if (hostInfo.hostname) hosts.push(hostInfo);
    }

    if (hasPasswords) {
      this._configsWithPasswords ??= new Set<string>();
      this._configsWithPasswords.add(configPath);
    }

    return hosts;
  }

  async parseKnownHosts(): Promise<string[]> {
    try {
      const content = await readFile(this.knownHostsPath, 'utf-8');
      return content
        .split('\n')
        .filter(line => line.trim() !== '')
        // Format: hostname[,hostname2...] key-type public-key
        // Both splits are guaranteed to yield at least one element, so the
        // assertions cannot fail — a `?? ''` fallback here would be dead code.
        .map(line => line.split(' ')[0]!.split(',')[0]!);
    } catch (error) {
      debugLog(`Error reading known_hosts file: ${errorMessage(error)}\n`);
      return [];
    }
  }

  async getAllKnownHosts(): Promise<HostInfo[]> {
    // Config hosts are prioritized, including everything pulled in via Include
    const configHosts = await this.processIncludeDirectives(this.configPath);

    // Check file permissions for configs that contain @password annotations
    if (this._configsWithPasswords) {
      for (const configPath of this._configsWithPasswords) {
        await this.checkFilePermissions(configPath);
      }
    }

    const knownHostnames = await this.parseKnownHosts();
    const allHosts: HostInfo[] = [...configHosts];

    // Add hosts from known_hosts that aren't already in the config
    for (const hostname of knownHostnames) {
      if (!configHosts.some(host => hostMatchesAlias(host, hostname))) {
        allHosts.push({ hostname, source: 'known_hosts' });
      }
    }

    configHosts.forEach(host => {
      host.source = 'ssh_config';
    });

    return allHosts;
  }
}

/** Keep only the aliases an enclosing block applies to, and drop hosts left without one. */
function restrictToPatterns(hosts: HostInfo[], patterns: string[]): HostInfo[] {
  return hosts.flatMap(host => {
    // extractHostsFromConfig always sets the alias list.
    const aliases = host.aliases!.filter(alias => matchesHostPatterns(alias, patterns));
    const alias = aliases.find(name => !name.startsWith('!'));
    return alias ? [{ ...host, alias, aliases }] : [];
  });
}

/** Append hosts, except blocks already listed because their file is included twice. */
function addNewHosts(hosts: HostInfo[], found: HostInfo[]): void {
  const key = (host: HostInfo): string => JSON.stringify([host.configFile, host.aliases]);
  const known = new Set(hosts.map(key));
  hosts.push(...found.filter(host => !known.has(key(host))));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
