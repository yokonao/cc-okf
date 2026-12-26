import { type Bundle, type Concept, replacement } from './bundle'
import { type TrustTier, freshness, isCurrentStatus, trustRank } from './trust'

export type SearchQuery = {
  query?: string
  bundle?: string
  type?: string
  tags?: readonly string[]
  minTrust?: TrustTier
  includeStale?: boolean
  /** Also covers concepts whose status is unknown. */
  includeDeprecated?: boolean
  limit?: number
}

export type SearchHit = {
  bundle: Bundle
  concept: Concept
  score: number
  /** The deprecated concept that matched, when this hit is its replacement. */
  replaces?: Concept
}

/**
 * Every query word must match the concept's metadata; the body is Grep's job. A deprecated match that is
 * left out gives its replacement instead (OKF §5.4), which must pass the other filters itself.
 */
export function search(bundles: readonly Bundle[], q: SearchQuery, now: number): SearchHit[] {
  const terms = (q.query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const wantTags = (q.tags ?? []).map(t => t.toLowerCase())
  const hits = new Map<Concept, SearchHit>()
  const passes = (concept: Concept) => {
    if (q.type !== undefined && concept.type.toLowerCase() !== q.type.toLowerCase()) return false
    const tags = concept.tags.map(t => t.toLowerCase())
    if (!wantTags.every(t => tags.includes(t))) return false
    if (q.minTrust !== undefined && trustRank(concept.trust) < trustRank(q.minTrust)) return false
    if (q.includeStale === false && freshness(concept.staleAfter, now) !== 'fresh') return false
    return q.includeDeprecated === true || isCurrentStatus(concept.status)
  }

  for (const bundle of bundles) {
    if (q.bundle !== undefined && bundle.name !== q.bundle) continue
    for (const concept of bundle.concepts.values()) {
      const score = scoreConcept(concept, terms)
      if (score === undefined) continue
      if (passes(concept)) {
        hits.set(concept, { bundle, concept, score })
        continue
      }
      if (q.includeDeprecated === true) continue
      const next = replacement(bundle, concept)
      // A replacement that matches the words itself is listed as its own hit.
      if (next === undefined || !passes(next) || scoreConcept(next, terms) !== undefined) continue
      if (!hits.has(next)) hits.set(next, { bundle, concept: next, score, replaces: concept })
    }
  }

  return [...hits.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        trustRank(b.concept.trust) - trustRank(a.concept.trust) ||
        `${a.bundle.name}:${a.concept.id}`.localeCompare(`${b.bundle.name}:${b.concept.id}`),
    )
    .slice(0, q.limit ?? 20)
}

function scoreConcept(concept: Concept, terms: readonly string[]): number | undefined {
  const tags = concept.tags.map(t => t.toLowerCase())
  const title = concept.title.toLowerCase()
  const id = concept.id.toLowerCase()
  const description = concept.description?.toLowerCase() ?? ''
  const type = concept.type.toLowerCase()
  let score = 0
  for (const term of terms) {
    const s =
      (title.includes(term) ? 3 : 0) +
      (id.includes(term) ? 2 : 0) +
      (tags.some(t => t.includes(term)) ? 2 : 0) +
      (description.includes(term) ? 1 : 0) +
      (type.includes(term) ? 1 : 0)
    if (s === 0) return undefined
    score += s
  }
  return score
}
