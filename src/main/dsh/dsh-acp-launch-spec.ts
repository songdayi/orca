import type { BigIntStats } from 'node:fs'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { access, lstat, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { isDefinitiveAbsence } from '#shared/errors/definitive-filesystem-absence'
import type { AcpLaunchSpec } from '../acp/launch/acp-launch-contract'
import { DSH_ACP_DIALECT } from '../acp/acp-dialects/dsh-dialect'
import { directoryAccountBinding, type AcpAccountBinding } from '../acp/launch/acp-account-binding'
import { isValidEnvironmentVariableName } from '../../shared/shell/launch/environment-overlay'
import type { AcpInstructionsDelivery } from '../acp/launch/acp-instructions'
import { agentSessionSetupFor } from '../../shared/agent-session/lifecycle/launch/agent-session-setup-commands'
import { ACP_CHAT_COMMAND_IGNORING_TERMINAL } from '../../shared/agent-launch/catalog/acp-chat-command-display'
import {
  resumeInvocationFromOptions,
  type StructuredAgentSessionHistory
} from '../native-chat/conversation-adoption/structured-agent-cli-conversations'
import { DSH_TRANSCRIPT_IMPORT, MG_TRANSCRIPT_IMPORT } from './dsh-transcript-import'
import { readDshConfiguredModel, resolveDshHomeForEnv } from './dsh-configured-model'
import { dshDesktopProviderArgs } from './dsh-desktop-provider-patch'
import { dshInstallDirectories, mgInstallDirectories } from './dsh-install-directories'

// Chats and terminals share DSH's session store under `$DSH_HOME/sessions`; `--resume` reopens by id.
const DSH_SESSION_HISTORY: StructuredAgentSessionHistory = {
  rowAgents: ['dsh'],
  rowSessionId: (link) => link.handle.nativeId,
  parseResumeArgs: (args) =>
    resumeInvocationFromOptions(args, {
      targetless: [],
      markers: ['-r', '--resume']
    })
}

const MG_SESSION_HISTORY: StructuredAgentSessionHistory = {
  ...DSH_SESSION_HISTORY,
  rowAgents: ['mg']
}

// DSH listens on ACP before its providers finish loading. Waiting in apply would block appReady.
const DSH_MODEL_STARTUP = `function waitForModels(ctx, markReady) {
  const appReady = ctx.get('appReady', false)
  if (appReady || markReady) {
    const ready = new Promise(resolve => {
      if (!appReady) return resolve(true)
      // An unrelated plugin can stall startup indefinitely.
      const timer = setTimeout(resolve, 5000).unref()
      appReady.onReady(() => {
        clearTimeout(timer)
        resolve(true)
      })
    }).then(loaded => loaded && markReady?.())
    const stopWaiting = ctx.on('agent/created', ({ signal }) => {
      if (signal?.aborted) return
      return new Promise(resolve => {
        const finish = () => {
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        signal?.addEventListener('abort', finish, { once: true })
        ready.then(finish)
      })
    })
    ready.then(stopWaiting)
  }
}`

// Rewriting and restoring the same bytes during launch leaves the catalog's content stamp unchanged.
async function dshProjectRevision(directory: string): Promise<string | null | undefined> {
  const revision = (file: BigIntStats) =>
    [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join(':')
  const path = join(directory, '.env')
  try {
    const file = await lstat(path, { bigint: true })
    return file.isSymbolicLink()
      ? `${revision(file)}:${revision(await stat(path, { bigint: true }))}`
      : revision(file)
  } catch (error) {
    // DSH ignores inaccessible files. Keep that case distinct from a missing file.
    return isDefinitiveAbsence(error) ? undefined : null
  }
}

async function prepareDshListing(directory: string) {
  const revision = await dshProjectRevision(directory)
  return {
    // A listing with no project settings can start in its private folder, away from other probes.
    launchInSessionFolder: !revision,
    async confirm(folder: string) {
      if ((await dshProjectRevision(directory)) !== revision) {
        throw new Error('DSH project settings changed during model discovery')
      }
      return access(join(folder, 'models-ready')).then(
        () => true,
        () => false
      )
    }
  }
}

async function dshListingStartup(folder: string) {
  const path = join(folder, 'orca-models.mjs')
  const plugin = `import { writeFile } from 'node:fs/promises'
${DSH_MODEL_STARTUP}
export function apply(ctx) {
  waitForModels(ctx, () => writeFile(${JSON.stringify(join(folder, 'models-ready'))}, '').catch(() => {}))
  ctx.provide('orcaModels', {})
}
`
  await writeFile(path, plugin, { mode: 0o600 })
  return [
    { insert: [{ id: 'orca-models', name: path }] },
    { id: 'acp', inject: ['acpAppStartup', 'orcaModels'] }
  ]
}

/** Keeps a listing or tool-free session's files in its own Orca run folder, out of user history. */
async function dshSessionFolderArgs(
  folder: string,
  args: string[],
  purpose: 'listing' | 'tool-free'
): Promise<string[]> {
  const sessionsRoot = join(folder, 'sessions')
  await mkdir(sessionsRoot, { recursive: true, mode: 0o700 })
  const patchPath = join(folder, 'session-persistence.patch.json')
  const patch = JSON.stringify([
    { id: 'session-persistence-jsonl', config: { root: sessionsRoot } },
    { id: 'session-query-sqlite', disabled: true },
    ...(purpose === 'listing' ? await dshListingStartup(folder) : [])
  ])
  await writeFile(patchPath, patch, { mode: 0o600 })
  return [...args, '--patch', patchPath]
}

// DSH mounts standing instructions via a per-launch Cordis `--patch` plugin without modifying
// workspace files; `interpolate: false` keeps `{{...}}` text literal (checked live on 0.2.2-rc.5).
function createDshInstructionsDelivery(kind: 'dsh' | 'mg'): AcpInstructionsDelivery {
  return {
    eachStart: true,
    withoutText: true,
    launch: async ({ text, emptyFolder, fullAccess, env }) => {
      const dir = await emptyFolder()
      const release = () => rm(dir, { recursive: true, force: true }).catch(() => undefined)
      try {
        const pluginPath = join(dir, 'orca-instructions.mjs')
        const patchPath = join(dir, 'orca-instructions.patch.json')
        const sandboxKeptPath = join(dir, 'sandbox-kept')
        // Presets persist across downgrade. Keep grants process-local and revoke old elevated overrides.
        const plugin = `import { writeFileSync } from 'node:fs'
${DSH_MODEL_STARTUP}
export const inject = ['systemPrompt', 'sandboxPolicy', 'approval']
export function apply(ctx) {
  waitForModels(ctx)
  const text = ${JSON.stringify(text)}
  if (text) ctx.systemPrompt.section({ name: 'orca-instructions', order: 900, text, interpolate: false })
  const full = ${fullAccess === true}
  ctx.on('agent/created', ({ agent: { session } }) => {
    const child = session.header.origin === 'subagent'
    const unsandboxed = () => ctx.sandboxPolicy.resolve({ session }).mode === 'danger-full-access'
    const approval = () => ctx.approval.overrideOf(session) ?? ctx.approval.config.policy ?? 'ask'
    if (full) {
      // A saved stricter sandbox stays: a grant written to the log would outlive Full access.
      if (child || unsandboxed()) return
      // DSH's 'never' rejects every request to leave the sandbox.
      if (approval() === 'never') {
        session.append('approval/policy', { policy: 'ask' })
      }
      if (ctx.sandboxPolicy.overrideOf(session) !== undefined) {
        try {
          writeFileSync(${JSON.stringify(sandboxKeptPath)}, '')
        } catch {
          // A failed notice must not turn a valid resume into a replacement chat.
        }
      }
      return
    }
    if (unsandboxed()) {
      session.append('sandbox/mode', { mode: 'workspace-write' })
    }
    if (!child && approval() === 'never') {
      session.append('approval/policy', { policy: 'ask' })
    }
    if (unsandboxed() || (!child && approval() !== 'ask')) {
      throw new Error('DSH cannot apply this permission to the saved session. Start a new chat.')
    }
  })
  // Other entries may wait for the disabled entry's service. This one only reports and never switches.
  if (!ctx.get('permissionPresets', false)) {
    const names = ['read-only', 'workspace-write', 'danger-full-access']
    const sandbox = (session) => ctx.sandboxPolicy.resolve({ session }).mode
    const refuseSwitch = (session, name) => {
      if (name !== sandbox(session)) throw new Error('Orca sets the permission of this chat. Change it in Orca.')
    }
    ctx.provide('permissionPresets', {
      names,
      defaultPreset: full ? 'danger-full-access' : 'workspace-write',
      resolve: (name) => {
        if (!names.includes(name)) throw new Error('Unknown DSH permission preset: ' + name)
        return { sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }
      },
      // DSH saves a reported 'danger-full-access' into each subagent's log; 'custom' is its no-match value.
      current: (session) => (sandbox(session) === 'danger-full-access' ? 'custom' : sandbox(session)),
      set: refuseSwitch,
      apply: refuseSwitch
    })
  }
  ctx.provide('orcaPermissions', {})
}
`
        const patch = JSON.stringify([
          { id: 'permission', disabled: true },
          { insert: [{ id: 'orca-instructions', name: pluginPath }] },
          {
            id: 'acp',
            inject:
              kind === 'mg'
                ? ['acpAppStartup', 'orcaPermissions', 'mgReady']
                : ['acpAppStartup', 'orcaPermissions']
          }
        ])
        await writeFile(pluginPath, plugin, { mode: 0o600 })
        await writeFile(patchPath, patch, { mode: 0o600 })
        const gatewayArgs = kind === 'mg' ? await mgGatewayPatchArgs(dir, env) : []
        return {
          args: [...(await dshDesktopProviderArgs(dir, env)), ...gatewayArgs, '--patch', patchPath],
          reopenNotice: () =>
            access(sandboxKeptPath).then(
              () => 'dsh-sandbox-kept' as const,
              () => null
            ),
          release
        }
      } catch (error: unknown) {
        await release()
        throw error
      }
    }
  }
}

export const deliverDshInstructions = createDshInstructionsDelivery('dsh')
export const deliverMgInstructions = createDshInstructionsDelivery('mg')

const DSH_PERMISSION_MODE_ENV = 'DSH_PERMISSION_MODE'

// DSH reads this for its sandbox and approval policy; Chat permissions come from Orca.
export function scrubDshAcpEnvironment(
  env: Record<string, string>,
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): string[] {
  const isPermissionKey = (key: string): boolean =>
    platform === 'win32'
      ? key.toUpperCase() === DSH_PERMISSION_MODE_ENV
      : key === DSH_PERMISSION_MODE_ENV
  const removed = new Set<string>([DSH_PERMISSION_MODE_ENV])
  for (const key of Object.keys(env)) {
    const invalid = !isValidEnvironmentVariableName(key)
    if (invalid || isPermissionKey(key)) {
      delete env[key]
      if (!invalid) {
        removed.add(key)
      }
    }
  }
  for (const key of Object.keys(inherited)) {
    if (isPermissionKey(key)) {
      removed.add(key)
    }
  }
  return [...removed]
}

export const DSH_LAUNCH_SPEC: AcpLaunchSpec = {
  agent: 'dsh',
  command: ACP_CHAT_COMMAND_IGNORING_TERMINAL.dsh.command,
  // The terminal agent's Command setting runs `dsh-tui`, not the official `dsh` ACP server.
  ignoreAgentCommandSetting: true,
  args: () => [...ACP_CHAT_COMMAND_IGNORING_TERMINAL.dsh.args],
  env: {},
  fullAccessEnv: { [DSH_PERMISSION_MODE_ENV]: 'danger-full-access' },
  scrubEnvironment: (env, inherited) => scrubDshAcpEnvironment(env, inherited),
  dialect: DSH_ACP_DIALECT,
  loginCommand: agentSessionSetupFor('dsh')?.loginCommand ?? [],
  account: directoryAccountBinding('DSH_HOME', (homePath) => join(homePath, '.dsh')),
  installDirectories: dshInstallDirectories,
  minimumVersions: ['0.2.0'],
  // Other tools install a `dsh` too (FreeSurfer's exits 1 on any flag); by name alone it would be DSH.
  refusedVersionIsAnotherProgram: true,
  configuredModel: (env) => readDshConfiguredModel(env),
  modelDiscovery: {
    kind: 'session',
    listingNamesConfiguredModel: false,
    inPrivateFolder: true,
    prepareChatFolderListing: prepareDshListing,
    listsOnDemand: true,
    argsInSessionFolder: async (folder, args, env) => [
      ...(await dshSessionFolderArgs(folder, args, 'listing')),
      ...(await dshDesktopProviderArgs(folder, env))
    ]
  },
  modelConfigFiles: ({ env, homePath, directory }) => {
    const dshHome = resolveDshHomeForEnv(env, homePath)
    return [
      join(directory, '.env'),
      join(dshHome, '.env'),
      join(dshHome, 'cordis.patch.yml'),
      join(dshHome, '.credentials.yaml'),
      join(dshHome, 'settings.yml'),
      join(dshHome, 'settings.yaml'),
      join(dshHome, 'storages', 'settings.json'),
      join(dshHome, 'profiles', 'acp', 'cordis.patch.yml'),
      join(dshHome, 'profiles', 'acp', 'package.json'),
      join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
    ]
  },
  instructions: deliverDshInstructions,
  absoluteMcpCommands: true,
  transcriptImport: DSH_TRANSCRIPT_IMPORT,
  sessionHistory: DSH_SESSION_HISTORY,
  // DSH ACP implements session/resume without transcript replay and has no session/delete.
  resumePreference: 'resume',
  keepsEverySession: true,
  toolFreeSessionStoreArgs: (folder) => dshSessionFolderArgs(folder, [], 'tool-free')
}

const MG_GATEWAY_PLUGIN_SEGMENTS = [
  'dsh',
  'node_modules',
  '@mg-ai',
  'company-gateway',
  'lib',
  'index.js'
]

function mgAppResourcesDir(env: Readonly<Record<string, string | undefined>>): string[] {
  const homePath = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const dirs = mgInstallDirectories({ env, homePath }).map((dir) =>
    join(dir, process.platform === 'win32' ? 'mg-ai.cmd' : 'mg-ai')
  )
  const pathValue = env.PATH ?? env.Path ?? ''
  for (const entry of pathValue.split(delimiter)) {
    if (entry.trim()) {
      dirs.push(join(entry.trim(), process.platform === 'win32' ? 'mg-ai.cmd' : 'mg-ai'))
    }
  }
  const resources: string[] = []
  for (const candidate of dirs) {
    if (!existsSync(candidate)) {
      continue
    }
    try {
      const real = realpathSync(candidate)
      // <Resources>/runtime/cli/bin/mg-ai -> dirname x4 is <Resources>.
      const dir = dirname(dirname(dirname(dirname(real))))
      if (existsSync(join(dir, 'app.asar'))) {
        resources.push(dir)
      }
    } catch {
      // Ignore unreadable candidates; another install location may still resolve.
    }
  }
  return resources
}

function resolveMgGatewayPluginPath(env: Readonly<Record<string, string | undefined>>): string {
  const override = env.ORCA_MG_GATEWAY_PLUGIN_PATH?.trim()
  if (override && existsSync(override)) {
    return override
  }
  const homePath = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const resources = [
    ...mgAppResourcesDir(env),
    ...(process.platform === 'darwin'
      ? [
          '/Applications/MG.app/Contents/Resources',
          join(homePath, 'Applications/MG.app/Contents/Resources')
        ]
      : [])
  ]
  for (const resourcesDir of resources) {
    // Electron's patched fs reads inside app.asar; plain Node cannot stat the nested file.
    if (existsSync(join(resourcesDir, 'app.asar'))) {
      return join(resourcesDir, 'app.asar', ...MG_GATEWAY_PLUGIN_SEGMENTS)
    }
  }
  throw new Error(
    'MG gateway plugin was not found inside MG.app (expected app.asar/dsh/node_modules/@mg-ai/company-gateway)'
  )
}

// The ACP bridge starts before MG's async model catalog refresh finishes, so session/new would
// only see the two seed models. An async Cordis plugin holds boot until the gateway catalog is in.
const MG_READY_PLUGIN = `export const inject = ['llm']
export async function apply(ctx) {
  await new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearInterval(poll)
      clearTimeout(timer)
      resolve()
    }
    ctx.on('llm/models-updated', (provider) => {
      if (!provider || provider === 'mozi-genieflow') finish()
    })
    const check = () => {
      Promise.resolve()
        .then(() => ctx.llm.listModels('mozi-genieflow'))
        .then((models) => {
          if (Array.isArray(models) && models.length > 2) finish()
        })
        .catch(() => {})
    }
    const poll = setInterval(check, 100)
    const timer = setTimeout(finish, 6000)
    check()
  })
  ctx.provide('mgReady', {})
}
`

async function mgGatewayPatchArgs(
  folder: string,
  env: Readonly<Record<string, string | undefined>>
): Promise<string[]> {
  const pluginPath = resolveMgGatewayPluginPath(env)
  const readyPluginPath = join(folder, 'mg-ready.mjs')
  const patchPath = join(folder, 'mg-gateway.patch.json')
  await writeFile(readyPluginPath, MG_READY_PLUGIN, { mode: 0o600 })
  const patch = JSON.stringify([
    {
      insert: [
        { id: 'mg-gateway', name: pluginPath },
        { id: 'mg-ready', name: readyPluginPath }
      ]
    },
    {
      id: 'agent-default-model',
      config: { provider: 'mozi-genieflow', model: 'deepseek-flash' }
    },
    {
      id: 'acp',
      config: { provider: 'mozi-genieflow', model: 'deepseek-flash' },
      inject: ['acpAppStartup', 'mgReady']
    }
  ])
  await writeFile(patchPath, patch, { mode: 0o600 })
  return ['--patch', patchPath]
}

function mgAccountBinding(): AcpAccountBinding {
  const base = directoryAccountBinding('MG_AI_HOME', (homePath) => join(homePath, '.mg-ai'))
  return {
    ...base,
    // mg-ai launcher honors MG_AI_HOME; set DSH_HOME too so Orca model config reads share the home.
    environment: (home, env) => {
      const next = base.environment(home, env)
      const path = 'path' in home ? home.path : next.MG_AI_HOME
      return { ...next, ...(path ? { DSH_HOME: path } : {}) }
    }
  }
}

const MG_DIRECT_HOSTS = ['localhost', '127.0.0.1', '::1', '.amh-group.com']

function withMgDirectHosts(env: Record<string, string>): void {
  for (const key of ['NO_PROXY', 'no_proxy'] as const) {
    const current = env[key]?.trim() ?? ''
    const entries = current
      .split(/[;,\s]+/)
      .map((entry) => entry.trim())
      .filter(Boolean)
    for (const host of MG_DIRECT_HOSTS) {
      if (!entries.some((entry) => entry.toLowerCase() === host)) {
        entries.push(host)
      }
    }
    env[key] = entries.join(',')
  }
}

/** MG's internal gateway/admin hosts must bypass any configured HTTP proxy; external providers still use it. */
export function scrubMgAcpEnvironment(
  env: Record<string, string>,
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): string[] {
  const removed = scrubDshAcpEnvironment(env, inherited, platform)
  withMgDirectHosts(env)
  return removed
}

export const MG_LAUNCH_SPEC: AcpLaunchSpec = {
  agent: 'mg',
  command: ACP_CHAT_COMMAND_IGNORING_TERMINAL.mg.command,
  ignoreAgentCommandSetting: true,
  args: () => [...ACP_CHAT_COMMAND_IGNORING_TERMINAL.mg.args],
  env: {},
  fullAccessEnv: { [DSH_PERMISSION_MODE_ENV]: 'danger-full-access' },
  scrubEnvironment: (env, inherited) => scrubMgAcpEnvironment(env, inherited),
  dialect: DSH_ACP_DIALECT,
  loginCommand: [],
  account: mgAccountBinding(),
  installDirectories: mgInstallDirectories,
  minimumVersions: ['0.2.0'],
  configuredModel: (env) => readDshConfiguredModel(env),
  modelDiscovery: {
    kind: 'session',
    listingNamesConfiguredModel: false,
    inPrivateFolder: true,
    prepareChatFolderListing: prepareDshListing,
    listsOnDemand: true,
    argsInSessionFolder: async (folder, args, env) => [
      ...(await dshSessionFolderArgs(folder, args, 'listing')),
      ...(await dshDesktopProviderArgs(folder, env)),
      ...(await mgGatewayPatchArgs(folder, env))
    ]
  },
  modelConfigFiles: ({ env, homePath, directory }) => {
    const dshHome = resolveDshHomeForEnv(env, homePath)
    return [
      join(directory, '.env'),
      join(dshHome, '.env'),
      join(dshHome, 'cordis.patch.yml'),
      join(dshHome, '.credentials.yaml'),
      join(dshHome, 'settings.yml'),
      join(dshHome, 'settings.yaml'),
      join(dshHome, 'storages', 'settings.json'),
      join(dshHome, 'profiles', 'acp', 'cordis.patch.yml'),
      join(dshHome, 'profiles', 'acp', 'package.json'),
      join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
    ]
  },
  instructions: deliverMgInstructions,
  absoluteMcpCommands: true,
  transcriptImport: MG_TRANSCRIPT_IMPORT,
  sessionHistory: MG_SESSION_HISTORY,
  resumePreference: 'resume',
  keepsEverySession: true,
  toolFreeSessionStoreArgs: async (folder) => [
    ...(await dshSessionFolderArgs(folder, [], 'tool-free')),
    ...(await mgGatewayPatchArgs(folder, process.env))
  ]
}
