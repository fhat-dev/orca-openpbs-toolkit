// How jobs are grouped by Orca project, shared by the worker (which filters snapshots before
// sending them) and the dashboard. Pure: no Node or DOM APIs.
import type { Job } from './types.ts'

export interface ProjectCount {
  key: string
  name: string
  count: number
}

/** Orca-project filter values: a project key, every job, or the jobs no Orca project submitted. */
export const ALL_PROJECTS = '*'
export const NO_PROJECT = '-'

/**
 * The key an Orca project is filtered by: its id; a workspace Orca files under no project is
 * its own group (by workspace id: two such folders may share a name).
 */
export const projectKey = (o: { projectId: string | null; workspaceId: string }) => o.projectId ?? `ws:${o.workspaceId}`

export function orcaKey(j: Pick<Job, 'orca'>): string {
  return j.orca ? projectKey(j.orca) : NO_PROJECT
}

/** The Orca projects among these jobs, by name, with job counts. */
export function orcaProjects(jobs: Pick<Job, 'orca'>[]): ProjectCount[] {
  const m = new Map<string, ProjectCount>()
  for (const j of jobs) {
    if (!j.orca) continue
    const key = orcaKey(j)
    const e = m.get(key) ?? { key, name: j.orca.project, count: 0 }
    e.count++
    m.set(key, e)
  }
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function inOrcaProject(j: Pick<Job, 'orca'>, key: string): boolean {
  return key === ALL_PROJECTS || orcaKey(j) === key
}

/** The project list and the counts the dashboard's dropdown shows, from a whole snapshot. */
export interface ProjectSummary {
  projects: ProjectCount[]
  all: number
  /** Jobs no Orca project submitted. */
  none: number
}

export function summarizeProjects(jobs: Pick<Job, 'orca'>[]): ProjectSummary {
  return { projects: orcaProjects(jobs), all: jobs.length, none: jobs.filter((j) => !j.orca).length }
}
