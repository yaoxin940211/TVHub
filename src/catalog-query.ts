import type { DatabaseSync } from 'node:sqlite'
import { findFilms, previewWords } from './vod-rules.ts'
import type { RulePage, RuleSearch } from './shared/vod-rules.ts'
import { searchTerms } from './search-index.ts'
import type { Route } from './vod.ts'
import { episodeIssues, versionOf } from './quality.ts'
import { adultTabName, type Film } from './shared/vod.ts'

export type TitleQuery = {
  where: string[]
  args: string[]
  search: string
  order: string
  limit: number
  offset: number
}
export type WebQuery = Partial<
  Record<'q' | 'year' | 'category' | 'area' | 'ids' | 'page' | 'view' | 'sort', string>
>
export type CatalogRequests = {
  ruleFilms: RuleSearch
  preview: string[]
  web: WebQuery
  titles: TitleQuery
  stats: null
  quality: null
}
const fields = 'SELECT film,name,category,year,area,genre,remark,sources,updated FROM vod_titles '
type Card = Film & { updated: string }
type Cards = { items: Card[]; total: number }
export type QualitySample = {
  sample: number
  incomplete: number
  extra: number
  duplicate: number
  unsorted: number
  poster: number
}
export type CatalogResults = {
  ruleFilms: RulePage
  preview: number
  quality: Record<string, QualitySample>
  titles: Cards
  web: Cards & {
    adultTab: boolean
    years: string[]
    areas: string[]
    pages: number
    feature?: Film
    featuredMovies?: Film[]
  }
  stats: {
    titles: number
    multiple: number
    pending: number
    indexed: boolean
    categories: Record<string, number>
  }
}
export function reader(db: DatabaseSync) {
  const indexed = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='vod_terms'").get()
  const tooManyEdits = indexed && db.prepare('SELECT 1 FROM vod_documents WHERE dirty=1 LIMIT 1 OFFSET 8192')
  const clean = indexed && db.prepare('SELECT 1 FROM vod_documents WHERE dirty=1 LIMIT 1')
  const visibility = db.prepare('SELECT show_adult,rules_version FROM vod_settings WHERE id=1')
  const hasAdult = db.prepare('SELECT 1 FROM vod_titles WHERE adult=1 LIMIT 1')
  type Scope = 'adult=1' | 'adult=0' | ''
  const facetsByTab = new Map<Scope, { years: string[]; areas: string[]; at: number; revision: string }>()
  function facets(scope: Scope, revision: string) {
    let options = facetsByTab.get(scope)
    if (!options || options.revision !== revision || Date.now() - options.at > 30000) {
      const filter = scope ? ' AND ' + scope : ''
      const years = db
        .prepare(`SELECT DISTINCT year FROM vod_titles WHERE year<>''${filter} ORDER BY year DESC`)
        .all()
        .map((r) => String(r.year))
      const areas = db
        .prepare(
          `SELECT region FROM vod_titles WHERE region<>''${filter} GROUP BY region ORDER BY count(*) DESC LIMIT 20`,
        )
        .all()
        .map((r) => String(r.region))
      options = { years, areas, at: Date.now(), revision }
      facetsByTab.set(scope, options)
    }
    return { years: options.years, areas: options.areas }
  }
  // All SQL fragments originate in this module or emby-library. User input
  // travels only as bound parameters, including FTS terms and sort filters.
  function titles(query: TitleQuery): Cards {
    const { search, order, offset, limit } = query
    const args = [...query.args],
      where = [...query.where]
    let exactCount: number | undefined
    if (search) {
      const terms = searchTerms(search)
      // One- and two-character searches are each represented by exactly
      // one FTS trigram. With a clean index no title join is needed to count.
      if (
        terms &&
        clean &&
        !where.length &&
        Array.from(search).length <= 2 &&
        !/\s/.test(search) &&
        !clean.get()
      ) {
        exactCount = Number(
          db.prepare('SELECT count(*) n FROM vod_terms WHERE vod_terms MATCH ?').get(terms)?.n,
        )
        if (exactCount <= offset) return { total: exactCount, items: [] }
        if (
          exactCount > 1500 &&
          offset + limit < exactCount / 4 &&
          ['updated DESC', 'sources DESC,updated DESC'].includes(order)
        ) {
          // Broad matches: walk the requested order until the first page
          // is full, instead of random-reading and sorting every match.
          const exact = db
            .prepare(fields + 'WHERE name=? ORDER BY ' + order + ',film')
            .all(search) as unknown as Card[]
          const items = exact.slice(offset, offset + limit)
          if (items.length < limit) {
            const rest = db
              .prepare(
                fields +
                  'WHERE name<>? AND instr(searchable,lower(?)) ORDER BY ' +
                  order +
                  ',film LIMIT ? OFFSET ?',
              )
              .all(
                search,
                search,
                limit - items.length,
                Math.max(0, offset - exact.length),
              ) as unknown as Card[]
            items.push(...rest)
          }
          return { total: exactCount, items }
        }
      }
      if (terms && tooManyEdits && !tooManyEdits.get()) {
        where.push(`film IN (
          SELECT d.film FROM vod_terms JOIN vod_documents d ON d.id=vod_terms.rowid WHERE vod_terms MATCH ?
          UNION ALL SELECT film FROM vod_documents WHERE dirty=1)`)
        args.push(terms)
      }
      where.push('instr(searchable,lower(?))')
      args.push(search)
    }
    const filter = where.length ? ' WHERE ' + where.join(' AND ') : ''
    const total =
      exactCount ?? Number(db.prepare('SELECT count(*) n FROM vod_titles' + filter).get(...args)?.n)
    const items =
      total <= offset
        ? []
        : (db
            .prepare(
              fields +
                filter +
                ' ORDER BY ' +
                (search ? '(name=?) DESC,' : '') +
                order +
                ',film LIMIT ? OFFSET ?',
            )
            .all(...args, ...(search ? [search] : []), limit, offset) as unknown as Card[])
    return { items, total }
  }
  function web(req: WebQuery): CatalogResults['web'] {
    const where: string[] = [],
      args: string[] = []
    const state = visibility.get()!
    const hasAdultTitles = !!hasAdult.get()
    const adultTab = state.show_adult === 1 || hasAdultTitles
    const adult = req.category === adultTabName
    const search = (req.q || '').trim().slice(0, 80)
    for (const key of ['category', 'year'] as const) {
      if (req[key] && !(adult && key === 'category')) {
        where.push(key + '=?')
        args.push(req[key])
      }
    }
    if (req.area) {
      where.push("region=replace(?,'中国','')")
      args.push(req.area)
    }
    if (req.ids) {
      const ids = req.ids
        .split(',')
        .filter((x) => /^[0-9a-f]{24}$/.test(x))
        .slice(0, 100)
      where.push('film IN (' + ids.map(() => '?').join(',') + ')')
      args.push(...ids)
    }
    const page = Math.max(1, Math.min(100000, Math.floor(Number(req.page) || 1)))
    const limit = req.ids ? 100 : 24
    const home = !adult && !req.view && !req.ids && (Boolean(search) || (page === 1 && !where.length))
    // Preserve the covering facet indexes and short-query FTS fast path when nothing needs excluding.
    const scope = adult ? 'adult=1' : hasAdultTitles ? 'adult=0' : ''
    if (scope) where.push(scope)
    const result = titles({
      where,
      args,
      search,
      order: (req.sort === 'sources' ? 'sources DESC,' : '') + 'updated DESC',
      limit,
      offset: (page - 1) * limit,
    })
    const feature = home
      ? (db.prepare(fields + "WHERE adult=0 AND name='流浪地球2' AND year='2023' LIMIT 1").get() as
          Film | undefined)
      : undefined
    let featuredMovies: Film[] | undefined
    if (home) {
      // Bound the number of poster lookups even for an imported library
      // without images. Results stay independent from the search filter.
      featuredMovies = db
        .prepare(
          `SELECT * FROM (${fields} WHERE adult=0 AND category='电影'
        ORDER BY sources DESC,updated DESC,film LIMIT 64) AS candidate
        ORDER BY EXISTS (SELECT 1 FROM vod_visible v JOIN sources s ON v.source=s.id
          WHERE s.enabled=1 AND v.film=candidate.film AND v.poster<>'') DESC,
        sources DESC,updated DESC,film LIMIT 5`,
        )
        .all() as unknown as Film[]
      if (!featuredMovies.length)
        featuredMovies = db
          .prepare(fields + 'WHERE adult=0 ORDER BY sources DESC,updated DESC,film LIMIT 5')
          .all() as unknown as Film[]
    }
    return {
      ...result,
      adultTab,
      ...facets(scope, state.show_adult + '/' + state.rules_version),
      feature,
      featuredMovies,
      pages: Math.ceil(result.total / limit),
    }
  }
  function stats(): CatalogResults['stats'] {
    const row = db.prepare('SELECT count(*) n,coalesce(sum(sources>1),0) m FROM vod_titles').get()!
    const pending = indexed
      ? Number(db.prepare('SELECT count(*) n FROM vod_documents WHERE dirty=1').get()?.n)
      : 0
    const categories = Object.fromEntries(
      db
        .prepare('SELECT category,count(*) n FROM vod_titles GROUP BY category')
        .all()
        .map((x) => [String(x.category), Number(x.n)]),
    )
    return { titles: Number(row.n), multiple: Number(row.m), indexed, pending, categories }
  }
  function quality(): CatalogResults['quality'] {
    const result: CatalogResults['quality'] = {}
    // Keep expensive route JSON out of normal stats and dashboard refreshes.
    const sample = db.prepare('SELECT name,remark,poster,routes FROM vod WHERE source=? LIMIT 100')
    for (const { id } of db
      .prepare("SELECT id FROM sources WHERE enabled=1 AND kind='vod' ORDER BY id LIMIT 100")
      .all()) {
      const counts = { sample: 0, incomplete: 0, extra: 0, duplicate: 0, unsorted: 0, poster: 0 }
      for (const row of sample.iterate(id)) {
        const routes = JSON.parse(String(row.routes)) as Route[]
        const issues = routes.map((r) => r.issues || episodeIssues(r.episodes))
        const special = routes.every(
          (r) =>
            (r.version || versionOf(String(row.name), String(row.remark), r.code)).kind ||
            r.episodes.every((e) => versionOf(e.label).kind),
        )
        counts.sample++
        if (row.poster) counts.poster++
        if (special) counts.extra++
        if (issues.some((i) => i.missing.length)) counts.incomplete++
        if (issues.some((i) => i.duplicates)) counts.duplicate++
        if (issues.some((i) => i.unsorted)) counts.unsorted++
      }
      result[String(id)] = counts
    }
    return result
  }
  return {
    stats,
    web,
    titles,
    quality,
    ruleFilms: (query: RuleSearch) => findFilms(db, query),
    preview: (words: string[]) => previewWords(db, words),
  }
}
