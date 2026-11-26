import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { SERVICES, type ValidatedVersions } from './lib/services.ts'
import { latestVersion, extractEnvNames, requiredPaths, diffSets, bumpKind } from './lib/versions.ts'
import { fetchTags, fetchFirstRepoFile } from './lib/registries.ts'
import { computeFindings, renderReport, type FileDiff } from './lib/drift.ts'
import { syncIssue } from './lib/github-issue.ts'

const root = resolve(import.meta.dirname, '..')
const vPath = resolve(root, 'validated-versions.json')
const validated: ValidatedVersions | null = existsSync(vPath) ? JSON.parse(await readFile(vPath, 'utf8')) : null

const latest: Record<string, string | null> = {}
const fileDiffs: Record<string, FileDiff[]> = {}

async function diffFile (repo: string, from: string, to: string, file: string | string[]): Promise<FileDiff> {
  const paths = typeof file === 'string' ? [file] : file
  const diff: FileDiff = { path: paths[0], missing: false, envAdded: [], envRemoved: [], requiredAdded: [] }
  try {
    const [beforeFile, afterFile] = await Promise.all([fetchFirstRepoFile(repo, from, paths), fetchFirstRepoFile(repo, to, paths)])
    if (afterFile === null) return { ...diff, missing: true }
    diff.path = afterFile.path
    const before = beforeFile?.content ?? null
    const after = afterFile.content
    if (diff.path.endsWith('.json')) {
      diff.requiredAdded = diffSets(before ? requiredPaths(JSON.parse(before)) : [], requiredPaths(JSON.parse(after))).added
    } else {
      const { added, removed } = diffSets(before ? extractEnvNames(before) : [], extractEnvNames(after))
      diff.envAdded = added
      diff.envRemoved = removed
    }
    return diff
  } catch (err: any) {
    // network errors, rate limits, unparsable files: reported, never fatal for the whole check
    return { ...diff, error: err.message }
  }
}

if (validated) {
  for (const s of SERVICES) {
    const current = validated.versions[s.key]
    try {
      latest[s.key] = latestVersion(await fetchTags(s, current), s.registry === 'dockerhub' ? current : undefined)
    } catch (err: any) {
      console.error(`${s.key}: ${err.message}`)
      latest[s.key] = null
    }
    const to = latest[s.key]
    if (!current || !to || !s.repo || bumpKind(current, to) === 'none') continue
    fileDiffs[s.key] = await Promise.all((s.configFiles ?? []).map(file => diffFile(s.repo!, current, to, file)))
  }
}

const findings = computeFindings({ validated, latest, fileDiffs })
console.log(renderReport(findings))

if (process.argv.includes('--github-issue')) {
  const token = process.env.GITHUB_TOKEN
  const repo = process.env.GITHUB_REPOSITORY
  if (!token || !repo) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required with --github-issue')
  const result = await syncIssue({ token, repo, title: 'Install docs drift', body: findings.length ? renderReport(findings) : null })
  console.log(`drift issue: ${result}`)
}
