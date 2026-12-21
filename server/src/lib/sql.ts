/** A LIKE pattern matching `text` anywhere, with LIKE's wildcards escaped (use with `ESCAPE '\'`). */
export const containsPattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** `(col1 LIKE ? ESCAPE '\' OR col2 LIKE ? ...)`; pass containsPattern(q) once per column. */
export const likeAny = (columns: string[]) => `(${columns.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
