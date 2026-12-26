import { parseFrontmatter } from './frontmatter'
import { basename, dirname, join, normalize, relativeTo } from './paths'
import { type TrustTier, type Verification, currentEvents, trustTier, verifications } from './trust'

export type FsKind = 'file' | 'dir' | 'other'

/** The part of `$.fs` a scan needs, so lib code runs without the engine. */
export type FsLike = {
  exists(path: string): Promise<boolean>
  list(path: string): Promise<readonly { name: string; kind: FsKind; mtimeMs: number; isLink: boolean }[]>
  read(path: string): Promise<string>
  /** Follows links; `realPath` is where the path lands. */
  stat(path: string): Promise<{ kind: FsKind; mtimeMs: number; realPath?: string }>
}

export type Parameter = { name: string; type?: string; required?: boolean }

export type Concept = {
  /** OKF §2: the path within the bundle without `.md`. */
  id: string
  path: string
  mtimeMs: number
  type: string
  title: string
  description?: string
  tags: string[]
  /** OKF §5.4: absent means `stable`; a value outside the vocabulary is kept as written. */
  status: string
  staleAfter?: string
  /** Every event, current or not. */
  verified: Verification[]
  /** The events the trust tier counts. */
  current: Verification[]
  trust: TrustTier
  generated?: { by: string; at?: string }
  runtime?: string
  parameters: Parameter[]
  /** Path-valued frontmatter fields by name. */
  pathFields: Record<string, string>
  /** Body links first, then path-valued frontmatter. */
  refs: Ref[]
}

/** A link target or path field value as written. */
export type Ref = { raw: string; isPathField: boolean }

export type ResolvedLink = { raw: string; rel?: string; exists: boolean }

export type Bundle = {
  name: string
  root: string
  realRoot: string
  okfVersion?: string
  /** OKF §8.1, from the root index.md; `description` says when to use the bundle. */
  title?: string
  description?: string
  /** OKF §3.2: the `.md` files with a `type`, reserved names aside. */
  concepts: Map<string, Concept>
  /** Every file's path within the bundle, concept or not. */
  files: Set<string>
  /** Every directory's path within the bundle; '' is the root. */
  dirs: Set<string>
  /** Directory path within the bundle → its index.md's absolute path. */
  indexes: Map<string, string>
  /** Directory path within the bundle → its log.md. */
  logs: Map<string, { path: string; mtimeMs: number }>
  backlinks: Map<string, string[]>
  /** Entries the scan could not take in, with why; the rest of the bundle is still scanned. */
  skipped: { rel: string; reason: string }[]
  isTruncated: boolean
}

/** What a `.md` file holds: a concept, or none, with the problem when its frontmatter is broken. */
export type Parsed = { concept?: Concept; problem?: string }

export type ConceptCache = Map<string, Parsed & { mtimeMs: number }>

const SKIPPED_DIRS = new Set(['node_modules'])

/** Bundles are the directories, or links to directories, directly under `okfDir`. */
export async function discoverBundles(fs: FsLike, okfDir: string): Promise<{ name: string; root: string }[]> {
  if (!(await fs.exists(okfDir))) return []
  const found: { name: string; root: string }[] = []
  for (const entry of await fs.list(okfDir)) {
    if (entry.name.startsWith('.')) continue
    const root = join(okfDir, entry.name)
    const kind = entry.isLink ? await fs.stat(root).then(s => s.kind, () => 'other' as const) : entry.kind
    if (kind === 'dir') found.push({ name: entry.name, root })
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

export async function scanBundle(
  fs: FsLike,
  name: string,
  root: string,
  cache: ConceptCache,
  maxFiles = 20000,
): Promise<Bundle> {
  const realRoot = (await fs.stat(root)).realPath ?? root
  const bundle: Bundle = {
    name,
    root,
    realRoot,
    concepts: new Map(),
    files: new Set(),
    dirs: new Set(['']),
    indexes: new Map(),
    logs: new Map(),
    backlinks: new Map(),
    skipped: [],
    isTruncated: false,
  }
  const skip = (rel: string, error: unknown) =>
    bundle.skipped.push({ rel, reason: error instanceof Error ? error.message : String(error) })
  // Real paths of the directories walked, so a link back into the tree is not walked again.
  const walked = new Set([realRoot])

  const walk = async (dirRel: string, realDir: string): Promise<void> => {
    for (const entry of await fs.list(join(root, dirRel))) {
      if (bundle.isTruncated) return
      if (entry.name.startsWith('.')) continue
      const rel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
      try {
        await take(entry, dirRel, rel, realDir)
      } catch (error) {
        skip(rel, error)
      }
    }
  }

  const take = async (
    entry: { name: string; kind: FsKind; mtimeMs: number; isLink: boolean },
    dirRel: string,
    rel: string,
    realDir: string,
  ): Promise<void> => {
    const path = join(root, rel)
    let { kind, mtimeMs } = entry
    let realPath = join(realDir, entry.name)
    if (entry.isLink) {
      const target = await fs.stat(path)
      ;({ kind, mtimeMs } = target)
      realPath = target.realPath ?? realPath
    }

    if (kind === 'dir') {
      if (SKIPPED_DIRS.has(entry.name)) return
      if (relativeTo(realRoot, realPath) === undefined) throw new Error(`links to ${realPath}, outside the bundle`)
      if (walked.has(realPath)) throw new Error(`${realPath} is already walked through another path`)
      walked.add(realPath)
      bundle.dirs.add(rel)
      await walk(rel, realPath)
      return
    }
    if (kind !== 'file') return
    if (bundle.files.size >= maxFiles) {
      bundle.isTruncated = true
      return
    }
    bundle.files.add(rel)
    if (!rel.endsWith('.md')) return
    if (entry.name === 'index.md') {
      bundle.indexes.set(dirRel, path)
      return
    }
    if (entry.name === 'log.md') {
      bundle.logs.set(dirRel, { path, mtimeMs })
      return
    }

    const cached = cache.get(path)
    const parsed =
      cached !== undefined && cached.mtimeMs === mtimeMs
        ? cached
        : { mtimeMs, ...parseConcept(rel.slice(0, -'.md'.length), path, mtimeMs, await fs.read(path)) }
    cache.set(path, parsed)
    if (parsed.concept !== undefined) bundle.concepts.set(parsed.concept.id, parsed.concept)
    if (parsed.problem !== undefined) skip(rel, parsed.problem)
  }
  await walk('', realRoot)

  const rootIndex = bundle.indexes.get('')
  if (rootIndex !== undefined) {
    try {
      const { okf_version: version, title, description } = parseFrontmatter(await fs.read(rootIndex)).data
      if (version != null && version !== '') bundle.okfVersion = String(version)
      if (typeof title === 'string') bundle.title = oneLine(title)
      if (typeof description === 'string') bundle.description = oneLine(description)
    } catch (error) {
      skip('index.md', error)
    }
  }

  for (const concept of bundle.concepts.values()) {
    for (const link of resolveLinks(bundle, concept)) {
      if (link.rel === undefined || !link.rel.endsWith('.md')) continue
      const target = link.rel.slice(0, -'.md'.length)
      if (target === concept.id || !bundle.concepts.has(target)) continue
      const from = bundle.backlinks.get(target) ?? []
      if (!from.includes(concept.id)) from.push(concept.id)
      bundle.backlinks.set(target, from)
    }
  }
  return bundle
}

const PATH_FIELDS = ['resource', 'computation', 'executor.resource', 'attester.resource', 'superseded_by'] as const

export function parseConcept(id: string, path: string, mtimeMs: number, text: string): Parsed {
  const { data, body, problem } = parseFrontmatter(text)
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
  // A status or a stale_after of another type is unknown or malformed, not absent.
  const raw = (v: unknown): string | undefined => (v == null ? undefined : str(String(v)))
  const type = str(data.type)
  if (type === undefined) return { problem }
  const verified = verifications(data.verified)
  const current = currentEvents(verified, data.generated)
  const generated = data.generated as Record<string, unknown> | undefined
  const generatedBy = generated != null && typeof generated === 'object' ? str(generated.by) : undefined

  const pathFields: Record<string, string> = {}
  for (const field of PATH_FIELDS) {
    const [head, tail] = field.split('.') as [string, string | undefined]
    const owner = tail === undefined ? data : (data[head] as Record<string, unknown> | undefined)
    const value = owner != null && typeof owner === 'object' ? str(owner[tail ?? head]) : undefined
    if (value !== undefined) pathFields[field] = value
  }
  const sourceRefs = toList(data.sources).flatMap(s => {
    const resource = s != null && typeof s === 'object' ? str((s as Record<string, unknown>).resource) : undefined
    return resource === undefined ? [] : [resource]
  })

  const concept: Concept = {
    id,
    path,
    mtimeMs,
    type,
    title: str(data.title) ?? basename(id),
    description: str(data.description),
    tags: toStrings(data.tags),
    status: raw(data.status) ?? 'stable',
    staleAfter: raw(data.stale_after),
    verified,
    current,
    trust: trustTier(current),
    generated: generatedBy === undefined ? undefined : { by: generatedBy, at: str(generated?.at) },
    runtime: str(data.runtime),
    parameters: toParameters(data.parameters),
    pathFields,
    refs: [
      ...unique(bodyLinks(body)).map(raw => ({ raw, isPathField: false })),
      ...unique([...sourceRefs, ...Object.values(pathFields)]).map(raw => ({ raw, isPathField: true })),
    ],
  }
  return { concept }
}

/** OKF §6: where `ref`, written in the concept `fromId`, points within the bundle; no `rel` when it is external. */
export function resolveRef(bundle: Bundle, fromId: string, ref: Ref): { rel?: string; exists: boolean } {
  const clean = cleanTarget(ref.raw)
  if (clean === undefined) return { exists: false }
  const exists = (rel: string) => bundle.files.has(rel) || bundle.dirs.has(rel)
  const isInside = (rel: string) => rel !== '..' && !rel.startsWith('../')

  if (clean.startsWith('/')) {
    const rel = normalize(clean).slice(1)
    return { rel, exists: exists(rel) }
  }
  const rel = normalize(join(dirname(fromId), clean))
  if (isInside(rel) && exists(rel)) return { rel, exists: true }
  if (ref.isPathField && allowsRootFallback(bundle.okfVersion)) {
    const fromRoot = normalize(clean)
    if (isInside(fromRoot) && exists(fromRoot)) return { rel: fromRoot, exists: true }
  }
  return isInside(rel) ? { rel, exists: false } : { exists: false }
}

/** OKF §12.1: v0.2 examples wrote path fields from the bundle root, so bundles up to 0.2 or of no version may. */
function allowsRootFallback(okfVersion: string | undefined): boolean {
  if (okfVersion === undefined) return true
  const m = /^0\.(\d+)$/.exec(okfVersion.trim())
  return m !== null && Number(m[1]) <= 2
}

/** OKF §5.4: the concept that replaces a deprecated one, following a chain of `superseded_by` to its end. */
export function replacement(bundle: Bundle, concept: Concept): Concept | undefined {
  const seen = new Set([concept.id])
  let at = concept
  while (at.status === 'deprecated' && at.pathFields.superseded_by !== undefined) {
    const { rel } = resolveRef(bundle, at.id, { raw: at.pathFields.superseded_by, isPathField: true })
    const next = rel?.endsWith('.md') ? bundle.concepts.get(rel.slice(0, -'.md'.length)) : undefined
    if (next === undefined) break
    if (seen.has(next.id)) return undefined
    seen.add(next.id)
    at = next
  }
  return at === concept ? undefined : at
}

export function resolveLinks(bundle: Bundle, concept: Concept): ResolvedLink[] {
  const links = concept.refs.flatMap(ref => (isExternal(ref.raw) ? [] : [{ raw: ref.raw, ...resolveRef(bundle, concept.id, ref) }]))
  return links.filter((link, i) => links.findIndex(l => l.raw === link.raw && l.rel === link.rel) === i)
}

/** `target` as a path without its fragment and query, or undefined when external, empty or malformed. */
export function cleanTarget(target: string): string | undefined {
  if (isExternal(target)) return undefined
  const clean = decodeTarget(target.split('#')[0]?.split('?')[0] ?? '')
  return clean === '' ? undefined : clean
}

/** undefined for a malformed escape such as a bare `%`. */
function decodeTarget(target: string): string | undefined {
  try {
    return decodeURI(target)
  } catch {
    return undefined
  }
}

function isExternal(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//') || target.startsWith('#')
}

const FENCE = /^(```|~~~)[\s\S]*?^\1/gm
const LINK = /(!?)\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^)]*["'])?\s*\)/g

function bodyLinks(body: string): string[] {
  const prose = body.replace(FENCE, '')
  const out: string[] = []
  for (const m of prose.matchAll(LINK)) {
    if (m[1] === '!' || m[2] === undefined) continue
    out.push(m[2])
  }
  return out
}

function toStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return []
  return value.filter((v): v is string => typeof v === 'string')
}

function toParameters(value: unknown): Parameter[] {
  return toList(value).flatMap(item => {
    if (item == null || typeof item !== 'object') return []
    const { name, type, required } = item as Record<string, unknown>
    if (typeof name !== 'string') return []
    return [{ name, type: typeof type === 'string' ? type : undefined, required: required === true }]
  })
}

/** OKF §11.2: one item stands for a list of one. */
function toList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value == null ? [] : [value]
}

function oneLine(text: string): string | undefined {
  return text.replace(/\s+/g, ' ').trim() || undefined
}

function unique(items: string[]): string[] {
  return [...new Set(items)]
}
