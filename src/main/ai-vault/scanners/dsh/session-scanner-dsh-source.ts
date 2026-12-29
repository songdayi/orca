import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDshSessionLogPath, selectDshCanonicalGenerationFiles } from '#shared/dsh-session-log'
import { getDshHome } from '../../../dsh/dsh-home'
import { resolveAbsoluteDirOverride } from '../../../../shared/file-access/absolute-dir-override'
import type { AiVaultAgentSource } from '../../discovery/ai-vault-agent-source'

function dshSessionRootDirs(
  overrideDir: string | undefined,
  wslHomeDirs: readonly string[]
): string[] {
  const localRoot = overrideDir ?? join(getDshHome(), 'sessions')
  const defaultHomeRoot = join(homedir(), '.dsh', 'sessions')
  const roots = [localRoot]
  if (!overrideDir && defaultHomeRoot !== localRoot) {
    roots.push(defaultHomeRoot)
  }
  for (const wslHome of wslHomeDirs) {
    roots.push(join(wslHome, '.dsh', 'sessions'))
  }
  return roots
}

/** Scans `$DSH_HOME/sessions/<cwd-slug>/<session-id>/session(.vN)?.jsonl(.zstd)?`, selecting the highest canonical generation per session. */
export const DSH_AGENT_SOURCE: AiVaultAgentSource = {
  rootDirs: (options, wslHomeDirs) => dshSessionRootDirs(options.dshSessionsDir, wslHomeDirs),
  extensions: ['.jsonl', '.zstd'],
  filePredicate: isDshSessionLogPath,
  selectFiles: selectDshCanonicalGenerationFiles,
  dedupeRealRootDirs: true
}

function mgSessionRootDirs(wslHomeDirs: readonly string[]): string[] {
  const home = resolveAbsoluteDirOverride(process.env.MG_AI_HOME, join(homedir(), '.mg-ai'))
  const roots = [join(home, 'sessions')]
  const defaultRoot = join(homedir(), '.mg-ai', 'sessions')
  if (defaultRoot !== roots[0]) {
    roots.push(defaultRoot)
  }
  for (const wslHome of wslHomeDirs) {
    roots.push(join(wslHome, '.mg-ai', 'sessions'))
  }
  return roots
}

/** Scans MG's `$MG_AI_HOME/sessions/<cwd-slug>/<session-id>/...` DSH session logs. */
export const MG_AGENT_SOURCE: AiVaultAgentSource = {
  rootDirs: (_options, wslHomeDirs) => mgSessionRootDirs(wslHomeDirs),
  extensions: ['.jsonl', '.zstd'],
  filePredicate: isDshSessionLogPath,
  selectFiles: selectDshCanonicalGenerationFiles,
  dedupeRealRootDirs: true
}
