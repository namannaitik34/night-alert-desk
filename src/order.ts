/** The default sort order of strings (UTF-16 code units), the same in every locale. */
export const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);
