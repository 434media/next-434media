/**
 * The dropdown lists the system-of-record seed may hold in `enums.json`. The loader writes each list to the Firestore
 * collection of the same name, so the names are fixed here: a list with any other name refuses the whole load. A new
 * list is added here first, in a pull request to this repository.
 */
export const ENUM_COLLECTIONS: ReadonlySet<string> = new Set([
  "commercial_models",
  "production_categories",
  "credit_roles",
  "operating_statuses",
  "request_types",
  "threshold_subjects",
])

export function unknownEnumCollections(names: string[]): string[] {
  return names.filter((name) => !ENUM_COLLECTIONS.has(name))
}
