// Type declarations for scripts/install-doc-run.mjs (C5).
export interface GuideBlock {
  name: string;
  body: string;
}

export interface RunnerOptions {
  /** Where the download block copies docker-compose.yml from (CI checkout). */
  fileSrc?: string;
  ciOverlay?: string;
  digest?: string;
  guide?: string;
  also?: string;
  workdir?: string;
  only?: string;
  from?: string;
  until?: string;
  skip?: string[];
  dryRun?: boolean;
}

export function parseGuideBlocks(md: string): GuideBlock[];
export function substitute(block: string, opts: RunnerOptions): string;
export function composeFileChain(opts: RunnerOptions): string[];
export function digestOverlay(digest: string): string;
export function buildKeptEnv(
  opts: RunnerOptions,
  processEnv: Record<string, string | undefined>,
): { kept: Record<string, string | undefined>; dockerKeys: string[] };
