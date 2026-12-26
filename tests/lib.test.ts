import { describe, expect, test } from 'claude-code/testing'
import { discoverBundles, parseConcept, replacement, resolveLinks, scanBundle } from '../lib/bundle'
import { parseFrontmatter } from '../lib/frontmatter'
import { normalize, relativeTo } from '../lib/paths'
import { renderConceptNote, renderBundles, renderDirectory, renderSearch, renderToc, synthesizeIndex } from '../lib/render'
import { search } from '../lib/search'
import { currentEvents, freshness, parseTimestamp, trustTier, verifications } from '../lib/trust'
import { NOW, memfs, shopTree } from './memfs'

const ROOT = '/home/u/.claude/okf/shop'

async function shop() {
  return scanBundle(memfs({ files: shopTree(ROOT) }), 'shop', ROOT, new Map())
}

describe('paths', () => {
  test('normalize folds dots and keeps absolute', () => {
    expect(normalize('/a/./b/../c/')).toBe('/a/c')
    expect(normalize('a/../../b')).toBe('../b')
    expect(relativeTo('/a/b', '/a/b/c/d.md')).toBe('c/d.md')
    expect(relativeTo('/a/b', '/a/bc')).toBeUndefined()
  })
})

describe('frontmatter', () => {
  test('timestamps stay strings', () => {
    const { data } = parseFrontmatter('---\ngenerated: { by: x/1, at: 2026-06-20T22:53:05Z }\n---\nbody')
    expect((data.generated as { at: unknown }).at).toBe('2026-06-20T22:53:05Z')
  })
  test('missing, empty and broken blocks', () => {
    expect(parseFrontmatter('# Title')).toEqual({ data: {}, body: '# Title' })
    expect(parseFrontmatter('---\n---\nbody')).toEqual({ data: {}, body: 'body' })
    expect(parseFrontmatter('---\na: [\n---\n').problem).toMatch(/not valid YAML/)
  })
})

describe('trust', () => {
  test('tiers follow OKF §5.3, a bare mapping counts as a list', () => {
    expect(trustTier(verifications(undefined))).toBe('unverified')
    const at = '2026-07-01'
    expect(trustTier(verifications({ by: 'process:n', at }))).toBe('machine-confirmed')
    expect(trustTier(verifications([{ by: 'process:n', at }, { by: 'human:a', at }]))).toBe('human-reviewed')
  })
  test('an event without `by` or `at` is ignored', () => {
    expect(verifications([{ by: 'human:a' }, { at: '2026-07-01' }, { by: 'human:a', at: '' }, 'human:a'])).toEqual([])
  })
  test('only events at or after generated.at are current', () => {
    const human = { by: 'human:a', at: '2026-07-01T09:00:00+09:00' }
    const nightly = { by: 'process:n', at: '2026-07-02T00:00:00Z' }
    const events = [human, nightly]
    expect(currentEvents(events, undefined)).toEqual(events)
    expect(currentEvents(events, { by: 'x/1', at: '2026-07-01T00:00:00Z' })).toEqual(events)
    expect(currentEvents(events, { by: 'x/1', at: '2026-07-01T00:00:01Z' })).toEqual([nightly])
    expect(currentEvents(events, { by: 'x/1' })).toEqual([])
    expect(currentEvents(events, { by: 'x/1', at: 'yesterday' })).toEqual([])
    expect(currentEvents([{ by: 'human:a', at: 'today' }], { by: 'x/1', at: '2026-07-01' })).toEqual([])
  })
  test('timestamps are RFC 3339 date-times with an offset, or UTC dates', () => {
    expect(parseTimestamp('2026-07-01')).toBe(Date.parse('2026-07-01T00:00:00Z'))
    expect(parseTimestamp('2026-07-01T09:00:00.5+09:00')).toBe(Date.parse('2026-07-01T00:00:00.5Z'))
    for (const bad of ['2026-07-01T09:00:00', '2026-07-01T09:00Z', '2026-02-30', '2026-13-01', '2026', 'July 1, 2026', '', 2026, undefined]) {
      expect(parseTimestamp(bad)).toBeUndefined()
    }
  })
  test('stale once now reaches stale_after, and never fresh when it does not parse', () => {
    expect(freshness(undefined, NOW)).toBe('fresh')
    expect(freshness('2026-10-31T00:00:00Z', NOW)).toBe('stale')
    expect(freshness('2026-10-31', NOW)).toBe('stale')
    expect(freshness('2026-11-01', NOW)).toBe('fresh')
    expect(freshness('2026-11-01T00:00:00', NOW)).toBe('malformed')
    expect(freshness('not a date', NOW)).toBe('malformed')
  })
})

describe('scan', () => {
  test('reserved files and files without a type are not concepts', async () => {
    const b = await shop()
    expect([...b.concepts.keys()].sort()).toEqual([
      'computations/revenue',
      'metrics/legacy',
      'metrics/revenue',
      'policies/recognition',
      'skills/run',
      'tables/orders',
    ])
    expect(b.okfVersion).toBe('0.2')
    expect(b.files.has('README.md')).toBe(true)
    expect(b.skipped).toEqual([])
    expect(b.concepts.get('metrics/legacy')?.trust).toBe('machine-confirmed')
  })

  test('broken frontmatter is reported as skipped, also from the cache', async () => {
    const files = { ...shopTree(ROOT), [`${ROOT}/broken.md`]: '---\ntype: [\n---\n', [`${ROOT}/untyped.md`]: '---\ntitle: X\n---\n' }
    const cache = new Map()
    for (let i = 0; i < 2; i++) {
      const b = await scanBundle(memfs({ files }), 'shop', ROOT, cache)
      expect(b.concepts.size).toBe(6)
      expect(b.skipped.map(s => s.rel)).toEqual(['broken.md'])
      expect(b.skipped[0]!.reason).toMatch(/not valid YAML/)
    }
  })

  test('links resolve from the concept, v0.2 path fields also from the bundle root; fences are skipped', async () => {
    const b = await shop()
    const links = resolveLinks(b, b.concepts.get('metrics/revenue')!)
    expect(links).toEqual([
      { raw: '../computations/revenue.md', rel: 'computations/revenue.md', exists: true },
      { raw: '/tables/orders.md', rel: 'tables/orders.md', exists: true },
      { raw: '/nowhere.md', rel: 'nowhere.md', exists: false },
      { raw: 'policies/recognition.md', rel: 'policies/recognition.md', exists: true },
    ])
    expect(b.backlinks.get('metrics/revenue')).toEqual(['policies/recognition'])
  })

  test('the bundle-root fallback covers only path fields, and only up to v0.2', async () => {
    const at = async (version: string) => {
      const files = {
        [`${ROOT}/index.md`]: `---\n${version}\n---\n`,
        [`${ROOT}/a/x.md`]: '---\ntype: X\nresource: b/field.md\n---\n[l](b/link.md) [up](../b/link.md)\n',
        [`${ROOT}/b/field.md`]: '---\ntype: X\n---\n',
        [`${ROOT}/b/link.md`]: '---\ntype: X\n---\n',
      }
      const b = await scanBundle(memfs({ files }), 'shop', ROOT, new Map())
      return resolveLinks(b, b.concepts.get('a/x')!).map(l => l.rel)
    }
    const old = ['a/b/link.md', 'b/link.md', 'b/field.md']
    const strict = ['a/b/link.md', 'b/link.md', 'a/b/field.md']
    for (const v of ['title: none', 'okf_version: ""', 'okf_version: "0.1"', 'okf_version: 0.2']) expect(await at(v)).toEqual(old)
    for (const v of ['okf_version: "0.3"', 'okf_version: "0.10"', 'okf_version: "1.0"', 'okf_version: next']) expect(await at(v)).toEqual(strict)
  })

  test('a link leaving the bundle is external, even into a sibling bundle', async () => {
    const files = { '/okf/dev/a.md': '---\ntype: X\n---\n[s](../shop/b.md)\n', '/okf/shop/b.md': '---\ntype: X\n---\n' }
    const b = await scanBundle(memfs({ files }), 'dev', '/okf/dev', new Map())
    expect(resolveLinks(b, b.concepts.get('a')!)).toEqual([{ raw: '../shop/b.md', exists: false }])
    expect(renderConceptNote(b, b.concepts.get('a')!, NOW)).toMatch(/- \.\.\/shop\/b\.md → \(outside the bundle\)$/m)
  })

  test('unchanged files come from the cache', async () => {
    const files = shopTree(ROOT)
    const cache = new Map()
    await scanBundle(memfs({ files }), 'shop', ROOT, cache)
    files[`${ROOT}/metrics/revenue.md`] = '---\ntype: Changed\n---\n'
    const same = await scanBundle(memfs({ files }), 'shop', ROOT, cache)
    expect(same.concepts.get('metrics/revenue')?.type).toBe('Metric')
    const fresh = await scanBundle(memfs({ files, mtimeMs: { [`${ROOT}/metrics/revenue.md`]: 2 } }), 'shop', ROOT, cache)
    expect(fresh.concepts.get('metrics/revenue')?.type).toBe('Changed')
  })

  test('bundles are directories or links to them under the okf dir', async () => {
    const fs = memfs({
      files: { ...shopTree('/data/shop'), '/home/u/.claude/okf/notes.txt': 'x', '/home/u/.claude/okf/.hidden/a.md': '' },
      links: { '/home/u/.claude/okf/shop': '/data/shop' },
    })
    const found = await discoverBundles(fs, '/home/u/.claude/okf')
    expect(found).toEqual([{ name: 'shop', root: '/home/u/.claude/okf/shop' }])
    const b = await scanBundle(fs, 'shop', found[0]!.root, new Map())
    expect(b.realRoot).toBe('/data/shop')
    expect(b.concepts.size).toBe(6)
    expect(await discoverBundles(fs, '/nowhere')).toEqual([])
  })
})

describe('scan survives bad entries', () => {
  test('a dangling link, a bare % and a link cycle are skipped, the rest is scanned', async () => {
    const files = { ...shopTree(ROOT), [`${ROOT}/pct.md`]: '---\ntype: Note\n---\nsee [half](50%.md)\n' }
    const links = { [`${ROOT}/dangling`]: '/nonexistent', [`${ROOT}/metrics/loop`]: ROOT }
    const b = await scanBundle(memfs({ files, links }), 'shop', ROOT, new Map())
    expect(b.concepts.size).toBe(7)
    expect(resolveLinks(b, b.concepts.get('pct')!)).toEqual([{ raw: '50%.md', exists: false }])
    expect(b.skipped.map(s => s.rel)).toEqual(['dangling', 'metrics/loop'])
    expect(b.skipped[0]!.reason).toMatch(/ENOENT/)
    expect(b.skipped[1]!.reason).toMatch(/already walked/)
  })

  test('a directory link leaving the bundle is not followed', async () => {
    const files = { ...shopTree(ROOT), '/home/u/diary.md': '---\ntype: Note\n---\nprivate\n' }
    const b = await scanBundle(memfs({ files, links: { [`${ROOT}/notes`]: '/home/u' } }), 'shop', ROOT, new Map())
    expect(b.concepts.size).toBe(6)
    expect(b.dirs.has('notes')).toBe(false)
    expect(b.skipped).toEqual([{ rel: 'notes', reason: 'links to /home/u, outside the bundle' }])
  })

  test('a dangling link among bundles is not a bundle', async () => {
    const fs = memfs({ files: shopTree('/okf/shop'), links: { '/okf/gone': '/nonexistent' } })
    expect(await discoverBundles(fs, '/okf')).toEqual([{ name: 'shop', root: '/okf/shop' }])
  })
})

describe('search', () => {
  test('all words must match; deprecated is left out unless asked', async () => {
    const b = await shop()
    expect(search([b], { query: 'revenue' }, NOW).map(h => h.concept.id)).toEqual([
      'metrics/revenue',
      'computations/revenue',
    ])
    expect(search([b], { query: 'revenue', includeDeprecated: true }, NOW).map(h => h.concept.id)).toContain('metrics/legacy')
    expect(search([b], { query: 'revenue nope' }, NOW)).toEqual([])
  })
  test('an unknown status is not current, a malformed stale_after is not fresh', async () => {
    const files = {
      [`${ROOT}/draft.md`]: '---\ntype: Note\nstatus: draft\n---\n',
      [`${ROOT}/odd.md`]: '---\ntype: Note\nstatus: archived\n---\n',
      [`${ROOT}/when.md`]: '---\ntype: Note\nstale_after: 2027\n---\n',
    }
    const b = await scanBundle(memfs({ files }), 'shop', ROOT, new Map())
    const ids = (q: Parameters<typeof search>[1]) => search([b], q, NOW).map(h => h.concept.id)
    expect(ids({})).toEqual(['draft', 'when'])
    expect(ids({ includeDeprecated: true })).toEqual(['draft', 'odd', 'when'])
    expect(ids({ includeStale: false })).toEqual(['draft'])
    expect(renderConceptNote(b, b.concepts.get('odd')!, NOW)).toContain('Unknown status "archived"')
    const when = renderConceptNote(b, b.concepts.get('when')!, NOW)
    expect(when).toContain('Malformed stale_after "2027"')
    expect(when).not.toContain('Fresh until')
    expect(synthesizeIndex(b, '', NOW)).toContain('[Note · unverified · unknown status "archived"]')
    expect(renderToc([b], new Map(), '/okf', 100_000, NOW)).toContain('1 malformed stale_after, 1 draft, 1 unknown status')
  })
  test('a deprecated match gives its replacement', async () => {
    const dep = (to: string, title = 'x') => `---\ntype: Metric\ntitle: ${title}\nstatus: deprecated\nsuperseded_by: ${to}\n---\n`
    const files = {
      [`${ROOT}/m/oldest.md`]: dep('old.md', 'ancient'),
      [`${ROOT}/m/old.md`]: dep('/m/new.md'),
      [`${ROOT}/m/new.md`]: '---\ntype: Metric\n---\n',
      [`${ROOT}/m/loop.md`]: dep('loop2.md'),
      [`${ROOT}/m/loop2.md`]: dep('loop.md'),
      [`${ROOT}/m/lost.md`]: dep('/gone.md'),
      [`${ROOT}/m/live.md`]: '---\ntype: Metric\nsuperseded_by: new.md\n---\n',
    }
    const b = await scanBundle(memfs({ files }), 'shop', ROOT, new Map())
    const to = (id: string) => replacement(b, b.concepts.get(id)!)?.id
    expect(['m/oldest', 'm/old', 'm/new', 'm/loop', 'm/lost', 'm/live'].map(to)).toEqual(['m/new', 'm/new', undefined, undefined, undefined, undefined])

    const found = search([b], { query: 'ancient' }, NOW)
    expect(found.map(h => [h.concept.id, h.replaces?.id])).toEqual([['m/new', 'm/oldest']])
    expect(renderSearch(found, NOW)).toContain(`${ROOT}/m/new.md\n  replaces the deprecated shop:m/oldest`)
    expect(search([b], { query: 'ancient', minTrust: 'human-reviewed' }, NOW)).toEqual([])
    expect(search([b], {}, NOW).map(h => h.concept.id)).toEqual(['m/live', 'm/new'])
    const all = search([b], { query: 'ancient', includeDeprecated: true }, NOW)
    expect(renderSearch(all, NOW)).toContain('superseded by shop:m/new')
    expect(renderConceptNote(b, b.concepts.get('m/oldest')!, NOW)).toContain(`Superseded by shop:m/new [unverified]: ${ROOT}/m/new.md`)
    expect(b.backlinks.get('m/new')).toEqual(['m/live', 'm/old'])
  })
  test('filters by type, tags, trust and staleness', async () => {
    const b = await shop()
    expect(search([b], { type: 'metric' }, NOW).map(h => h.concept.id)).toEqual(['metrics/revenue'])
    expect(search([b], { tags: ['finance'] }, NOW).map(h => h.concept.id)).toEqual(['metrics/revenue'])
    expect(search([b], { minTrust: 'human-reviewed' }, NOW).map(h => h.concept.id)).toEqual(['metrics/revenue'])
    expect(search([b], { type: 'Metric', includeStale: false }, NOW)).toEqual([])
  })
})

describe('render', () => {
  test('the concept note carries trust, staleness and resolved links', async () => {
    const b = await shop()
    const note = renderConceptNote(b, b.concepts.get('metrics/revenue')!, NOW)
    expect(note).toContain('cc-okf: OKF concept shop:metrics/revenue')
    expect(note).toContain('trust: human-reviewed (human:ana 2026-07-01T09:00:00Z)')
    expect(note).toContain('Stale since 2026-09-30T00:00:00Z')
    expect(note).toContain(`- /tables/orders.md → ${ROOT}/tables/orders.md`)
    expect(note).toContain(`- /nowhere.md → ${ROOT}/nowhere.md (not in the bundle)`)
    expect(note).toContain('Referenced by: policies/recognition')
  })

  test('a review older than the content is shown but gives no trust', async () => {
    const text = (at: string) =>
      `---\ntype: Note\ngenerated: { by: x/1, at: 2026-07-02T00:00:00Z }\nverified: { by: human:ana, at: ${at} }\n---\n`
    const files = { [`${ROOT}/old.md`]: text('2026-07-01T00:00:00Z'), [`${ROOT}/new.md`]: text('2026-07-03T00:00:00Z') }
    const b = await scanBundle(memfs({ files }), 'shop', ROOT, new Map())
    const old = renderConceptNote(b, b.concepts.get('old')!, NOW)
    expect(old).toContain('trust: unverified ·')
    expect(old).toContain('changed after it was verified: human:ana 2026-07-01T00:00:00Z.')
    expect(renderConceptNote(b, b.concepts.get('new')!, NOW)).not.toContain('Not counted')
    expect(search([b], { minTrust: 'human-reviewed' }, NOW).map(h => h.concept.id)).toEqual(['new'])
  })

  test('an Attested Computation names its parameters and the files it points at', async () => {
    const b = await shop()
    const note = renderConceptNote(b, b.concepts.get('computations/revenue')!, NOW)
    expect(note).toContain('supply values only for the declared parameters (year: integer (required))')
    expect(note).toContain(`executor.resource: ${ROOT}/skills/run.md`)
    expect(note).toContain(`attester.resource: ${ROOT}/attesters/check.py`)
  })

  test('the table of contents stays within its budget', async () => {
    const b = await shop()
    const full = renderToc([b], new Map([['shop', undefined]]), '/okf', 100_000, NOW)
    expect(full).toContain('## shop')
    expect(full).toContain('* [metrics](metrics/) - 2 concepts')
    const small = renderToc([b], new Map([['shop', undefined]]), '/okf', 1200, NOW)
    expect(small.length).toBeLessThanOrEqual(1200)
    expect(small).toContain('truncated; call mcp__cc-okf__okf_index')
  })

  test('the root index.md title and description head the bundle', async () => {
    const index = '---\nokf_version: "0.3"\ntitle: Acme\ndescription: >-\n  Use it for\n  sales.\n---\n# Areas\n'
    const b = await scanBundle(memfs({ files: { [`${ROOT}/index.md`]: index } }), 'shop', ROOT, new Map())
    expect(renderToc([b], new Map([['shop', '# Areas']]), '/okf', 100_000, NOW)).toContain('· OKF 0.3\nAcme: Use it for sales.\n\n# Areas')
    expect(renderBundles([b], '/okf', NOW)).toContain(`${ROOT}\n  Acme: Use it for sales.`)
  })

  test('a synthesized index flags what is not plainly trusted', async () => {
    const b = await shop()
    expect(synthesizeIndex(b, 'metrics', NOW)).toContain('* [Legacy revenue](legacy.md) [Metric · machine-confirmed · deprecated]')
    expect(renderDirectory(b, 'metrics', '# Metrics', NOW)).toContain('* legacy.md: machine-confirmed · deprecated')
  })

  test('parseConcept defaults', () => {
    const c = parseConcept('a/b', '/r/a/b.md', 1, '---\ntype: X\n---\n').concept
    expect(c).toMatchObject({ title: 'b', status: 'stable', trust: 'unverified', tags: [] })
  })

  test('a single source, parameter or tag counts as a list of one', () => {
    const text = '---\ntype: X\ntags: a, b\nsources: { resource: /p.md }\nparameters: { name: year, type: integer }\n---\n'
    expect(parseConcept('c', '/r/c.md', 1, text).concept).toMatchObject({
      tags: ['a, b'],
      refs: [{ raw: '/p.md', isPathField: true }],
      parameters: [{ name: 'year', type: 'integer', required: false }],
    })
  })
})

describe('toc budget with many bundles', () => {
  test('every bundle keeps its header and the whole stays within budget', async () => {
    const bundles = await Promise.all(
      Array.from({ length: 30 }, (_, i) => scanBundle(memfs({ files: shopTree(`/okf/b${i}`) }), `b${i}`, `/okf/b${i}`, new Map())),
    )
    const indexes = new Map(bundles.map(b => [b.name, undefined]))
    for (const budget of [16_000, 8_000, 3_000]) {
      const toc = renderToc(bundles, indexes, '/okf', budget, NOW)
      expect(toc.length).toBeLessThanOrEqual(budget)
    }
    expect(renderToc(bundles, indexes, '/okf', 16_000, NOW)).toContain('## b29')
    const short = renderToc(bundles, indexes, '/okf', 3_000, NOW)
    expect(short).toContain('tables of contents left out')
    expect(short).toContain('- b29: /okf/b29')
    expect(renderToc(bundles, indexes, '/okf', 1_500, NOW)).toMatch(/- … \d+ more; call mcp__cc-okf__okf_index/)
    for (const budget of [1_200, 1_500]) {
      expect(renderToc(bundles, indexes, '/okf', budget, NOW).length).toBeLessThanOrEqual(budget)
    }
  })
})
