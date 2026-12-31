/** Names of categories under a ticked category that are not ticked themselves, so their services are left out. */
export function excludedSubcategories(
  categories: Array<{ id: number; name: string; parentId?: number | null }>,
  selected: ReadonlySet<number>,
): string[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const underSelected = (id: number): boolean => {
    for (let parent = byId.get(id)?.parentId; parent != null; parent = byId.get(parent)?.parentId) {
      if (selected.has(parent)) return true;
    }
    return false;
  };
  return categories.filter((c) => !selected.has(c.id) && underSelected(c.id)).map((c) => c.name);
}
