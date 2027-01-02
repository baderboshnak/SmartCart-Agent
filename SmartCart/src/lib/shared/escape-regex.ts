/** Text as a pattern that matches exactly that text ("H. Cohen" has a dot). */
export const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
