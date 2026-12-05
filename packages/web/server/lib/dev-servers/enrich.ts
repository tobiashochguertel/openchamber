import os from 'node:os';

const DOCKER_TIMEOUT_MS = 2_000;
const PS_TIMEOUT_MS = 1_000;

export interface DockerContainerInfo {
  id: string;
  name: string;
  image: string;
  labels: Record<string, string>;
}

interface DockerPsEntry extends DockerContainerInfo {
  hostPorts: number[];
}

export interface SshForwardTarget {
  host: string;
  port: number;
}

export type DevServerSource = 'docker' | 'forward' | 'system' | 'process';

export interface DevServerEnrichment {
  source: DevServerSource;
  commandLine?: string;
  cwd?: string;
  docker?: DockerContainerInfo;
  forward?: SshForwardTarget;
  project?: string;
}

interface EnrichableDevServer {
  port: number;
  pid: number | null;
  command: string;
  directory?: string;
}

type RunCommand = (command: string, args: string[], timeoutMs: number) => Promise<string | null>;

export const parseDockerPortEntry = (entry: string): number | null => {
  const hostPart = entry.split('->')[0]?.trim();
  if (!hostPart) return null;
  const match = hostPart.match(/(\d+)(?:-\d+)?$/);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
};

export const parseDockerPsLine = (line: string): DockerPsEntry | null => {
  const fields = line.split('\t');
  if (fields.length < 4) return null;
  const [id, name, image, portsField = '', labelsField = ''] = fields;
  if (!id || !name || !image) return null;
  const labels: Record<string, string> = {};
  for (const pair of labelsField.split(',')) {
    const index = pair.indexOf('=');
    if (index > 0) labels[pair.slice(0, index)] = pair.slice(index + 1);
  }
  const hostPorts = portsField
    .split(',')
    .map((entry) => parseDockerPortEntry(entry))
    .filter((port): port is number => port !== null);
  return { id, name, image, labels, hostPorts };
};

export const parseDockerPorts = (text: string): Map<number, DockerContainerInfo> => {
  const ports = new Map<number, DockerContainerInfo>();
  for (const line of text.split('\n')) {
    const container = parseDockerPsLine(line.trim());
    if (!container) continue;
    const { hostPorts, ...info } = container;
    for (const port of hostPorts) ports.set(port, info);
  }
  return ports;
};

export const parseSshForwards = (args: string): Map<number, SshForwardTarget> => {
  const forwards = new Map<number, SshForwardTarget>();
  const tokens = args.split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    let spec: string | null = null;
    if (token === '-L') spec = tokens[i + 1] ?? null;
    else if (token?.startsWith('-L') && token.length > 2) spec = token.slice(2);
    if (!spec) continue;
    let rest = spec;
    if (rest.startsWith('[')) {
      const close = rest.indexOf(']');
      if (close === -1) continue;
      rest = rest.slice(close + 1).replace(/^:/, '');
    }
    const parts = rest.split(':').filter((part) => part !== '');
    if (parts.length < 3 || parts.length > 4) continue;
    const offset = parts.length - 3;
    const localPort = Number(parts[offset]);
    const remoteHost = parts[offset + 1];
    const remotePort = Number(parts[offset + 2]);
    if (
      Number.isInteger(localPort) && localPort > 0 && localPort <= 65535
      && remoteHost
      && Number.isInteger(remotePort) && remotePort > 0 && remotePort <= 65535
    ) {
      forwards.set(localPort, { host: remoteHost, port: remotePort });
    }
  }
  return forwards;
};

export const collectDockerPorts = async (runCommand: RunCommand): Promise<Map<number, DockerContainerInfo>> => {
  const output = await runCommand(
    'docker',
    ['ps', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Labels}}'],
    DOCKER_TIMEOUT_MS,
  );
  return output === null ? new Map() : parseDockerPorts(output);
};

export const collectProcessArgs = async (runCommand: RunCommand, pids: number[]): Promise<Map<number, string>> => {
  const args = new Map<number, string>();
  if (pids.length === 0) return args;
  const output = await runCommand('ps', ['-p', pids.join(','), '-o', 'pid=,args='], PS_TIMEOUT_MS);
  if (output === null) return args;
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    if (match && match[1] && match[2]) args.set(Number(match[1]), match[2]);
  }
  return args;
};

export const collectProcessCwds = async (runCommand: RunCommand, pids: number[]): Promise<Map<number, string>> => {
  const cwds = new Map<number, string>();
  if (pids.length === 0) return cwds;
  const output = await runCommand(
    'lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-F', 'pn'], PS_TIMEOUT_MS,
  );
  if (output === null) return cwds;
  let pid: number | null = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid !== null) cwds.set(pid, line.slice(1));
  }
  return cwds;
};

export const collectSshForwards = (processArgs: Map<number, string>): Map<number, SshForwardTarget> => {
  const forwards = new Map<number, SshForwardTarget>();
  for (const args of processArgs.values()) {
    for (const [localPort, target] of parseSshForwards(args)) {
      forwards.set(localPort, target);
    }
  }
  return forwards;
};

const SYSTEM_PATH_PATTERN = /^\/(System\/(Library|CoreServices)|usr\/(lib|sbin|libexec))\//;

const sourceOf = ({ docker, forward, argv }: {
  docker: DockerContainerInfo | null;
  forward: SshForwardTarget | null;
  argv: string | null;
}): DevServerSource => {
  if (docker) return 'docker';
  if (forward) return 'forward';
  if (argv && SYSTEM_PATH_PATTERN.test(argv)) return 'system';
  return 'process';
};

const projectOf = ({ docker, cwd }: {
  docker: DockerContainerInfo | null;
  cwd: string | null;
}): string | null => {
  if (docker) return docker.labels['com.docker.compose.project'] ?? null;
  if (!cwd || cwd === '/' || cwd === os.homedir()) return null;
  const base = cwd.replace(/\/+$/, '').split('/').pop();
  return base || null;
};

export const enrichServers = async <T extends EnrichableDevServer>(
  servers: T[],
  { runCommand }: { runCommand: RunCommand },
): Promise<Array<T & DevServerEnrichment>> => {
  const pids = [...new Set(servers.map((server) => server.pid).filter((pid) => pid !== null))];
  const cwdPids = [...new Set(
    servers.filter((server) => server.directory === undefined)
      .map((server) => server.pid).filter((pid) => pid !== null),
  )];
  const [dockerPorts, processArgs, processCwds] = await Promise.all([
    collectDockerPorts(runCommand),
    collectProcessArgs(runCommand, pids),
    collectProcessCwds(runCommand, cwdPids),
  ]);
  const forwards = collectSshForwards(processArgs);
  return servers.map((server) => {
    const docker = dockerPorts.get(server.port) ?? null;
    const forward = docker ? null : forwards.get(server.port) ?? null;
    const argv = server.pid === null ? null : processArgs.get(server.pid) ?? null;
    const cwd = server.directory ?? (server.pid === null ? null : processCwds.get(server.pid) ?? null);
    const enriched: T & DevServerEnrichment = {
      ...server,
      source: sourceOf({ docker, forward, argv }),
    };
    if (argv) enriched.commandLine = argv;
    if (cwd) enriched.cwd = cwd;
    if (docker) enriched.docker = docker;
    if (forward) enriched.forward = forward;
    const project = projectOf({ docker, cwd });
    if (project) enriched.project = project;
    return enriched;
  });
};
