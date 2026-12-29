/**
 * How the admin's searches match what someone types: the top search (components/admin/CommandPalette.tsx) and the lists
 * on the People page (components/admin/people/PeopleWorkspace.tsx). Every word typed has to be found. Capitals and
 * accents don't count, a common short name finds the full one and the reverse (Charlie, Charles), and a name typed
 * without its space finds it (SampleWorks, The Sample Works). No imports, so the pages and the tests share it.
 */

/** Full first names and their usual short forms. */
const SHORT_FORMS: Record<string, string> = {
  alejandro: "alex alejo", alexander: "alex", alexandra: "alex", andrew: "andy drew", anthony: "tony", antonio: "tony tono",
  barbara: "barb", benjamin: "ben", charles: "charlie chuck", christina: "chris tina", christopher: "chris",
  daniel: "dan danny", david: "dave", deborah: "deb debbie", donald: "don", eduardo: "eddie lalo", edward: "ed eddie",
  elizabeth: "liz beth", enrique: "kike", francisco: "frank paco pancho", frederick: "fred", gabriel: "gabe",
  gregory: "greg", guadalupe: "lupe", guillermo: "memo", ignacio: "nacho", james: "jim jimmy", jeffrey: "jeff",
  jennifer: "jen jenny", jessica: "jess", jesus: "chuy", john: "johnny jack", jonathan: "jon", jose: "pepe",
  joseph: "joe joey", joshua: "josh", katherine: "kate kathy katie", kenneth: "ken kenny", lawrence: "larry",
  leonard: "leo", margaret: "maggie peggy", matthew: "matt", michael: "mike", nicholas: "nick", patricia: "pat patty",
  patrick: "pat", philip: "phil", phillip: "phil", raymond: "ray", rebecca: "becky", ricardo: "rick", richard: "rick rich",
  robert: "bob bobby rob", roberto: "beto", ronald: "ron", samantha: "sam", samuel: "sam", stephen: "steve",
  steven: "steve", susan: "sue", theodore: "ted", thomas: "tom tommy", timothy: "tim", victoria: "vicky",
  vincent: "vince", william: "will bill billy", zachary: "zach",
}

const OTHER_FORMS = new Map<string, string[]>()
for (const [full, shorts] of Object.entries(SHORT_FORMS)) {
  for (const short of shorts.split(" ")) {
    OTHER_FORMS.set(short, [...(OTHER_FORMS.get(short) ?? []), full])
    OTHER_FORMS.set(full, [...(OTHER_FORMS.get(full) ?? []), short])
  }
}

/** Shorter than this, a query with its spaces taken out would match by accident. */
const JOINED_MIN = 4

const plain = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
const joined = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "")

interface Indexed {
  text: string
  words: Set<string>
  /** Each field without its spaces and punctuation: never two fields run together. */
  joined: string[]
}

function indexFields(fields: unknown[]): Indexed {
  const texts = fields.filter((f): f is string => typeof f === "string" && f !== "").map(plain)
  const text = texts.join("\n")
  return { text, words: new Set(text.split(/[^\p{L}\p{N}]+/u)), joined: texts.map(joined) }
}

function matcherFor(query: string): (index: Indexed) => boolean {
  const q = plain(query).trim()
  if (!q) return () => true
  const words = q.split(/\s+/)
  const whole = joined(q)
  return (index) =>
    words.every((w) => index.text.includes(w) || (OTHER_FORMS.get(w) ?? []).some((name) => index.words.has(name))) ||
    (whole.length >= JOINED_MIN && index.joined.some((field) => field.includes(whole)))
}

/** A test for `query` over a record's fields. An empty query matches everything. */
export function searchMatcher(query: string): (fields: unknown[]) => boolean {
  const matches = matcherFor(query)
  return (fields) => matches(indexFields(fields))
}

export interface SearchItem {
  label: string
  section: string
  /** The fields to search beside the label. */
  search: string | string[]
  /** The record's short reference (TSK-142). A query that is exactly this puts the record first. */
  ref?: string
  /** Listed only once something is typed. */
  typedOnly?: boolean
}

const indexes = new WeakMap<SearchItem, Indexed>()
function indexOf(item: SearchItem): Indexed {
  let index = indexes.get(item)
  if (!index) indexes.set(item, (index = indexFields([item.label].concat(item.search))))
  return index
}

/**
 * The matches, grouped by section in the order given. Every record is searched; a section then lists its first `limit`
 * and says how many `more` there are, so a match is never dropped without a word.
 */
export function searchSections<T extends SearchItem>(
  items: T[],
  query: string,
  opts: { limit: number; ref?: string | null },
): Array<{ section: T["section"]; items: T[]; more: number }> {
  const matches = matcherFor(query)
  const typed = query.trim() !== ""
  const sections = new Map<T["section"], T[]>()
  for (const item of items) {
    if ((item.typedOnly && !typed) || !matches(indexOf(item))) continue
    const list = sections.get(item.section)
    if (!list) sections.set(item.section, [item])
    else if (opts.ref && item.ref === opts.ref) list.unshift(item)
    else list.push(item)
  }
  return [...sections].map(([section, list]) => ({
    section,
    items: list.slice(0, opts.limit),
    more: Math.max(0, list.length - opts.limit),
  }))
}
