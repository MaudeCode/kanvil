export const operationLimit = 15;

export function searchOperations<T extends { name: string; description: string }>(
  catalog: readonly T[],
  query: string,
) {
  const terms = query.toLowerCase().match(/\S+/g) ?? [];
  const matches = catalog
    .map((row) => {
      const name = row.name.toLowerCase();
      const description = row.description.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (name.includes(term)) score += 2;
        else if (description.includes(term)) score += 1;
      }
      return { row, score };
    })
    .filter(({ score }) => terms.length === 0 || score > 0)
    .toSorted((a, b) => b.score - a.score || a.row.name.localeCompare(b.row.name));
  return {
    operations: matches.slice(0, operationLimit).map(({ row }) => row),
    total: matches.length,
  };
}
